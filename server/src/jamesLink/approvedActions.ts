import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { iso } from './registry.js';

/**
 * Approved-action follow-through (fleet retro Dec 7-14 item 5; Nick approved
 * 2026-12-14). When James sends a registered bot an action with Nick's
 * approval quoted, the action is tracked until the bot confirms it done:
 *
 * - no progress for 15 minutes, or the bot reports a blocker, re-wakes the
 *   bot once with the approval quoted;
 * - still not done 15 minutes after that (or blocked again), James is told
 *   exactly once through the James link, and nothing else is sent. Since
 *   build #1350 the push gate makes that an urgent push only when the bot
 *   reported it blocked and Nick has not worked in that chat for 2 hours;
 *   otherwise it waits in James's inbox;
 * - done needs confirmation evidence and the ticket note the bot logged, read
 *   back. A ticket owned inside Veneer must also have a note on it.
 */

export const FOLLOW_UP_MS = 15 * 60_000;
export const APPROVED_ACTION_STATES = ['open', 'progress', 'done', 'blocked', 'escalated', 'cancelled'] as const;
export type ApprovedActionState = (typeof APPROVED_ACTION_STATES)[number];
export const CONFIRM_STATUSES = ['progress', 'done', 'blocked'] as const;
export type ConfirmStatus = (typeof CONFIRM_STATUSES)[number];

export interface ApprovedActionRow {
  id: string;
  conversation_id: string;
  action: string;
  approval_quote: string;
  ticket_ref: string | null;
  order_ref: string | null;
  source_ref: string;
  source_turn: number | null;
  detected: number;
  state: ApprovedActionState;
  push_count: number;
  last_progress_at: string | null;
  next_check_at: string | null;
  last_note: string | null;
  evidence: string | null;
  ticket_note: string | null;
  repushed_at: string | null;
  escalated_at: string | null;
  escalation_push_id: number | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
}

/** What James named explicitly in the API call (approved_action). */
export interface ApprovedActionInput {
  action?: string;
  approval_quote: string;
  ticket_ref?: string;
  order_ref?: string;
}

export interface ApprovedActionDeps {
  db: Database.Database;
  now(): number;
  /** Wake the bot with a message in its own chat. */
  postToChat(conversationId: string, text: string): Promise<unknown>;
  /** One push to James; returns the push id. */
  notifyJames(conversationId: string, text: string, data: Record<string, unknown>): Promise<{ push_id: number | null; status: string }>;
  log?(message: string): void;
}

const NICK = /\b(?:nick|nicholas)\b/i;
const APPROVAL = /\b(?:approv\w*|ok(?:ay)?(?:'d|ed)|sign(?:ed)? off|green[- ]?light\w*|go[- ]ahead|said|says|authori[sz]\w*)\b/i;
const QUOTED = /[“"]([^”"\n]{3,400})[”"]/;
const ORDER_REF = /#?\b(1\d{8})\b/;
const TICKET_REF = /\b(?:ticket|case)\s*#?\s*([A-Z0-9]{6})\b/i;

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * A James message carries Nick's approval when one sentence names Nick and an
 * approval word. The quote is the first quoted passage after that mention, or
 * the sentence itself when James paraphrased.
 */
export function detectApproval(text: string): { approval_quote: string; order_ref: string | null; ticket_ref: string | null } | null {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  const index = sentences.findIndex((s) => NICK.test(s) && APPROVAL.test(s));
  if (index < 0) return null;
  const rest = sentences.slice(index).join(' ');
  const quote = QUOTED.exec(rest)?.[1]?.trim() || sentences[index]!.trim();
  return {
    approval_quote: clip(quote, 400),
    order_ref: ORDER_REF.exec(text)?.[1] ?? null,
    ticket_ref: TICKET_REF.exec(text)?.[1]?.toUpperCase() ?? null,
  };
}

export class ApprovedActionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export class ApprovedActions {
  constructor(private readonly deps: ApprovedActionDeps) {}

  private get db() { return this.deps.db; }
  private nowIso(offset = 0) { return iso(this.deps.now() + offset); }

  get(id: string): ApprovedActionRow | undefined {
    return this.db.prepare('SELECT * FROM approved_actions WHERE id = ?').get(id) as ApprovedActionRow | undefined;
  }

  isActiveBot(conversationId: string): boolean {
    return !!this.db.prepare(
      'SELECT 1 FROM bot_registrations r JOIN conversations c ON c.id = r.conversation_id WHERE r.conversation_id = ? AND r.active = 1 AND c.archived = 0',
    ).get(conversationId);
  }

  /** A task, ticket or lane chat acts for its owning bot. */
  home(conversationId: string): string {
    const row = (this.db.prepare('SELECT owner_conversation_id AS owner FROM bot_tasks WHERE task_conversation_id = ?').get(conversationId)
      ?? this.db.prepare('SELECT owner_conversation_id AS owner FROM cs_tickets WHERE ticket_conversation_id = ?').get(conversationId)
      ?? this.db.prepare('SELECT owner_id AS owner FROM coordination_lanes WHERE conversation_id = ?').get(conversationId)) as { owner: string } | undefined;
    return row?.owner ?? conversationId;
  }

  /**
   * Record an approved action for a James message to a registered bot. Returns
   * null when the chat is not an active bot or the message carries no
   * approval. One record per James message; a repeat of the same approval for
   * the same order or ticket while it is still open returns the open record.
   */
  intake(input: { conversationId: string; text: string; sourceRef: string; sourceTurn: number | null; explicit?: ApprovedActionInput | null }): { row: ApprovedActionRow; created: boolean } | null {
    const { conversationId, text, sourceRef } = input;
    if (!this.isActiveBot(conversationId)) return null;
    const existing = this.db.prepare('SELECT * FROM approved_actions WHERE source_ref = ?').get(sourceRef) as ApprovedActionRow | undefined;
    if (existing) return { row: existing, created: false };
    const detected = input.explicit ? null : detectApproval(text);
    if (!input.explicit && !detected) return null;
    const quote = clip((input.explicit?.approval_quote ?? detected!.approval_quote).trim(), 400);
    const orderRef = input.explicit?.order_ref?.trim() || (input.explicit ? ORDER_REF.exec(text)?.[1] ?? null : detected!.order_ref);
    const ticketRef = input.explicit?.ticket_ref?.trim() || (input.explicit ? null : detected!.ticket_ref);
    const action = clip((input.explicit?.action ?? text).trim(), 2_000);
    if (orderRef || ticketRef) {
      const open = this.db.prepare(
        `SELECT * FROM approved_actions WHERE conversation_id = ? AND approval_quote = ? AND state IN ('open', 'progress', 'blocked')
           AND COALESCE(order_ref, '') = ? AND COALESCE(ticket_ref, '') = ? ORDER BY created_at DESC LIMIT 1`,
      ).get(conversationId, quote, orderRef ?? '', ticketRef ?? '') as ApprovedActionRow | undefined;
      if (open) return { row: open, created: false };
    }
    const id = crypto.randomUUID();
    const now = this.nowIso();
    this.db.prepare(
      `INSERT INTO approved_actions (id, conversation_id, action, approval_quote, ticket_ref, order_ref, source_ref, source_turn, detected, state, next_check_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    ).run(id, conversationId, action, quote, ticketRef, orderRef, sourceRef, input.sourceTurn, input.explicit ? 0 : 1, this.nowIso(FOLLOW_UP_MS), now, now);
    return { row: this.get(id)!, created: true };
  }

  /** Undo an intake whose James message never reached the chat. */
  discard(id: string) {
    this.db.prepare("DELETE FROM approved_actions WHERE id = ? AND state = 'open' AND push_count = 0").run(id);
  }

  /** The line appended to James's message so the bot knows the id and the rule. */
  footer(row: ApprovedActionRow): string {
    return `\n\n[Approved action ${row.id} — Veneer tracks this. Confirm with confirm_approved_action: progress as you work, done with the confirmation evidence and the ticket note you logged (read back), or blocked with the concrete reason. No progress within 15 minutes re-sends it to you with Nick's approval quoted; still not done 15 minutes after that, James is told.]`;
  }

  list(filter: { conversationId?: string; states?: ApprovedActionState[]; limit?: number } = {}): ApprovedActionRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.conversationId) { where.push('conversation_id = ?'); params.push(filter.conversationId); }
    if (filter.states?.length) { where.push(`state IN (${filter.states.map(() => '?').join(', ')})`); params.push(...filter.states); }
    return this.db.prepare(
      `SELECT * FROM approved_actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, filter.limit ?? 100) as ApprovedActionRow[];
  }

  /** The bot reports on its approved action. The caller is always the bot's own chat (or one of its task, ticket or lane chats). */
  confirm(callerConversationId: string, input: { id?: string; status: ConfirmStatus; note?: string; evidence?: string; ticket_note?: string }): ApprovedActionRow {
    const owner = this.home(callerConversationId);
    let row: ApprovedActionRow | undefined;
    if (input.id) {
      row = this.get(input.id);
      if (!row || row.conversation_id !== owner) throw new ApprovedActionError(404, 'approved_action_not_found', `No approved action ${input.id} belongs to this bot.`);
    } else {
      const live = this.list({ conversationId: owner, states: ['open', 'progress', 'blocked', 'escalated'] });
      if (live.length !== 1) {
        throw new ApprovedActionError(400, 'id_required', live.length
          ? `Pass id; this bot has ${live.length} approved actions open: ${live.map((r) => `${r.id} (${clip(r.action, 60)})`).join('; ')}.`
          : 'This bot has no open approved action.');
      }
      row = live[0]!;
    }
    if (row.state === 'done') return row;
    if (row.state === 'cancelled') throw new ApprovedActionError(409, 'approved_action_cancelled', 'James cancelled this approved action; nothing to confirm.');
    const note = input.note?.trim() ?? '';
    const now = this.nowIso();
    if (input.status === 'progress') {
      if (note.length < 3) throw new ApprovedActionError(400, 'note_required', 'Say what progress you made in note.');
      this.db.prepare(
        `UPDATE approved_actions SET state = CASE WHEN state = 'escalated' THEN state ELSE 'progress' END, last_progress_at = ?, last_note = ?,
                next_check_at = CASE WHEN state = 'escalated' THEN NULL ELSE ? END, updated_at = ? WHERE id = ?`,
      ).run(now, note, this.nowIso(FOLLOW_UP_MS), now, row.id);
    } else if (input.status === 'blocked') {
      if (note.length < 3) throw new ApprovedActionError(400, 'note_required', 'Give the concrete reason in note.');
      // The next sweep re-sends it (first time) or tells James (after the re-send).
      this.db.prepare(
        `UPDATE approved_actions SET state = CASE WHEN state = 'escalated' THEN state ELSE 'blocked' END, last_note = ?,
                next_check_at = CASE WHEN state = 'escalated' THEN NULL ELSE ? END, updated_at = ? WHERE id = ?`,
      ).run(note, now, now, row.id);
    } else {
      const evidence = input.evidence?.trim() ?? '';
      const ticketNote = input.ticket_note?.trim() ?? '';
      if (evidence.length < 3) throw new ApprovedActionError(400, 'evidence_required', 'Done needs the confirmation evidence (for example the tracking number of the printed label).');
      if (ticketNote.length < 10) throw new ApprovedActionError(400, 'ticket_note_required', 'Done needs the ticket note you logged, read back from the ticket after saving it.');
      this.requireVeneerTicketNote(row, owner);
      this.db.prepare(
        "UPDATE approved_actions SET state = 'done', evidence = ?, ticket_note = ?, last_note = COALESCE(NULLIF(?, ''), last_note), done_at = ?, next_check_at = NULL, updated_at = ? WHERE id = ?",
      ).run(evidence, ticketNote, note, now, now, row.id);
    }
    return this.get(row.id)!;
  }

  /** A ticket owned inside Veneer must carry a note added since the action began. */
  private requireVeneerTicketNote(row: ApprovedActionRow, owner: string) {
    if (!row.ticket_ref) return;
    const ticket = this.db.prepare(
      'SELECT id FROM cs_tickets WHERE owner_conversation_id = ? AND (id = ? OR orderops_ticket_id = ?) LIMIT 1',
    ).get(owner, row.ticket_ref, row.ticket_ref) as { id: string } | undefined;
    if (!ticket) return;
    const note = this.db.prepare(
      "SELECT 1 FROM cs_ticket_messages WHERE ticket_id = ? AND direction = 'note' AND julianday(at) >= julianday(?) LIMIT 1",
    ).get(ticket.id, row.created_at);
    if (!note) throw new ApprovedActionError(409, 'ticket_note_missing', `Ticket ${row.ticket_ref} has no note since this action began. Log it with add_cs_ticket_note, read it back, then confirm done.`);
  }

  cancel(id: string, reason: string): ApprovedActionRow {
    const row = this.get(id);
    if (!row) throw new ApprovedActionError(404, 'approved_action_not_found', 'No such approved action.');
    if (row.state === 'done' || row.state === 'cancelled') return row;
    const now = this.nowIso();
    this.db.prepare("UPDATE approved_actions SET state = 'cancelled', last_note = ?, next_check_at = NULL, updated_at = ? WHERE id = ?")
      .run(clip(reason || 'Cancelled by James', 500), now, row.id);
    return this.get(id)!;
  }

  /** Every minute: one re-send to the bot, then one push to James, never more. */
  async sweep(): Promise<{ repushed: string[]; escalated: string[]; cancelled: string[] }> {
    const result = { repushed: [] as string[], escalated: [] as string[], cancelled: [] as string[] };
    const due = this.db.prepare(
      "SELECT * FROM approved_actions WHERE state IN ('open', 'progress', 'blocked') AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at",
    ).all(this.nowIso()) as ApprovedActionRow[];
    for (const row of due) {
      try {
        if (!this.isActiveBot(row.conversation_id)) {
          this.cancel(row.id, 'The bot is no longer an active registered bot.');
          result.cancelled.push(row.id);
        } else if (row.push_count === 0) {
          if (await this.repush(row)) result.repushed.push(row.id);
        } else if (await this.escalate(row)) {
          result.escalated.push(row.id);
        }
      } catch (err) {
        this.deps.log?.(`[approved-actions] ${row.id} follow-up failed: ${(err as Error).message}`);
      }
    }
    return result;
  }

  private async repush(row: ApprovedActionRow): Promise<boolean> {
    const now = this.nowIso();
    // Claim first so two sweeps can never both send.
    const claimed = this.db.prepare(
      'UPDATE approved_actions SET push_count = 1, repushed_at = ?, next_check_at = ?, updated_at = ? WHERE id = ? AND push_count = 0 AND state = ?',
    ).run(now, this.nowIso(FOLLOW_UP_MS), now, row.id, row.state).changes > 0;
    if (!claimed) return false;
    const minutes = Math.max(1, Math.round((this.deps.now() - Date.parse(row.created_at)) / 60_000));
    const why = row.state === 'blocked' && row.last_note
      ? `You reported a blocker: “${clip(row.last_note, 400)}”. Work around it with the tools and skills you have; Nick already approved this, so do not ask again.`
      : `It has had no confirmed progress for 15 minutes${row.last_note ? ` (last note: “${clip(row.last_note, 300)}”)` : ''}.`;
    const text = [
      `[Approved action follow-up · ${row.id}]`,
      `James sent you this action ${minutes} minutes ago with Nick's approval, and it is not confirmed done. ${why}`,
      `Nick's approval: “${row.approval_quote}”`,
      `${row.order_ref ? `Order ${row.order_ref}. ` : ''}${row.ticket_ref ? `Ticket ${row.ticket_ref}. ` : ''}Action: ${clip(row.action, 1_200)}`,
      `Do it now. Then call confirm_approved_action with id ${row.id}: done with the confirmation evidence and the ticket note you logged (read back), progress, or blocked with the concrete reason. If it is still not done in 15 minutes, James is told.`,
    ].join('\n');
    try {
      await this.deps.postToChat(row.conversation_id, text);
    } catch (err) {
      // Nothing reached the chat; release the claim so the next sweep tries again.
      this.db.prepare('UPDATE approved_actions SET push_count = 0, repushed_at = NULL, next_check_at = ?, updated_at = ? WHERE id = ? AND push_count = 1')
        .run(now, now, row.id);
      throw err;
    }
    return true;
  }

  private async escalate(row: ApprovedActionRow): Promise<boolean> {
    const now = this.nowIso();
    const claimed = this.db.prepare(
      "UPDATE approved_actions SET state = 'escalated', escalated_at = ?, next_check_at = NULL, updated_at = ? WHERE id = ? AND state = ? AND escalated_at IS NULL",
    ).run(now, now, row.id, row.state).changes > 0;
    if (!claimed) return false;
    const bot = (this.db.prepare('SELECT name FROM bot_registrations WHERE conversation_id = ?').get(row.conversation_id) as { name: string } | undefined)?.name ?? 'The bot';
    const minutes = Math.round((this.deps.now() - Date.parse(row.created_at)) / 60_000);
    const text = [
      `${bot} has not done an approved action after a second push (${minutes} minutes since you sent it).`,
      `${row.order_ref ? `Order ${row.order_ref}. ` : ''}${row.ticket_ref ? `Ticket ${row.ticket_ref}. ` : ''}Action: ${clip(row.action, 600)}`,
      `Nick's approval: “${row.approval_quote}”`,
      `Status: ${row.state}${row.last_note ? `; last note from ${bot}: “${clip(row.last_note, 400)}”` : '; no note from the bot'}.`,
      `Veneer will not push ${bot} again. Reply here to direct it, or cancel with POST /api/james/approved-actions/${row.id}/cancel.`,
    ].join('\n');
    // At most one push to James: the claim above is never released.
    const push = await this.deps.notifyJames(row.conversation_id, text, {
      approved_action_id: row.id, bot, state_before: row.state, order_ref: row.order_ref, ticket_ref: row.ticket_ref,
      approval_quote: row.approval_quote, last_note: row.last_note, created_at: row.created_at, repushed_at: row.repushed_at,
    });
    this.db.prepare('UPDATE approved_actions SET escalation_push_id = ? WHERE id = ?').run(push.push_id, row.id);
    return true;
  }
}

/** The public view of a record, for James and the bot. */
export function approvedActionView(row: ApprovedActionRow) {
  return {
    id: row.id, thread_id: row.conversation_id, state: row.state, action: row.action, approval_quote: row.approval_quote,
    order_ref: row.order_ref, ticket_ref: row.ticket_ref, detected: row.detected === 1, push_count: row.push_count,
    last_progress_at: row.last_progress_at, next_check_at: row.next_check_at, last_note: row.last_note, evidence: row.evidence,
    ticket_note: row.ticket_note, repushed_at: row.repushed_at, escalated_at: row.escalated_at, escalation_push_id: row.escalation_push_id,
    done_at: row.done_at, created_at: row.created_at, updated_at: row.updated_at,
  };
}
