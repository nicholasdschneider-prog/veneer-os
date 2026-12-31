import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ConversationEvent } from '../runtime/events.js';
import { surfacedNotice, surfaceToHuman } from '../coordination/botLane.js';
import type { Mailer } from './mail.js';
import { createJamesConversation, UnknownProjectError } from './create.js';
import { moveConversationToProject } from '../conversations/moveToProject.js';
import { FolderError, setConversationFolder } from '../conversations/folders.js';
import { pruneIdempotency } from './idempotency.js';
import { classifyCheckTurn, openDecisions, threadContext, type CheckInfo, type CheckTurn } from './checks.js';
import { ApprovedActions, type ApprovedActionInput } from './approvedActions.js';
import { linkedPaths, nickCard, saveOutcome, takeOutcome, type Outcome, type OutcomeAttachment } from './outcomes.js';
import { addPromise, getPromise, openPromises, readyPromise, sweepStalls } from './followThrough.js';
import { hardNext, workEnded, workStarted, workView } from './work.js';
import { capExempt, COALESCE_MS, DAILY_PUSH_CAP, FAST_COALESCE_MS, heldOvernight, isDuplicate, pushEligibility, sha, type GateEvent, type GateResult, type ReportCategory } from './pushGate.js';
import { syncDecisionCards, type CardEvent } from './decisionCards.js';
import { decisionBrief } from '../brockRelay/relay.js';
import type { Decision } from '../bots/service.js';
import {
  JAMES_MARKER, isRegisteredBotChat, ensureThread, excerpt, getState, getThread, iso, isJamesThread, listThreads, resolveThreadId, setState, setStatus,
  stampMessage, StaleTurnError, type ThreadRow,
} from './registry.js';

/**
 * Push side of the James link. Every thread event, system notice and
 * notify_james goes through one allowlist gate (pushGate.ts). Allowed items
 * are coalesced into one v2 webhook POST ('veneer.push', items[]) per 10
 * minutes, at most 12 non-urgent POSTs per ET day (the 12th carries a
 * cap_reached item; later items stay pending and ride the next POST, at the
 * latest the first one after midnight ET). Thread replies and card events go
 * within a minute, and urgent items (money, customer, phone, order, outage and
 * anything that breaks) at once; neither counts against the cap. Everything else is an inbox row (GET /api/james/inbox) summarized in the
 * 8:30 AM ET digest email. A push whose two POSTs fail is held for that day's
 * digest email, except an urgent or test push, which is emailed at once.
 */

/** The batch window (kept under its old name for callers). */
export const PUSH_GAP_MS = COALESCE_MS;
export const QUIET_DAY_MS = 2 * 3_600_000;
export const QUIET_NIGHT_MS = 12 * 3_600_000;
export const AUTO_ARCHIVE_MS = 7 * 24 * 3_600_000;
/** Quiet pushes only for threads active in the last week, so old threads never storm. */
const QUIET_HORIZON_MS = 7 * 24 * 3_600_000;
const WEBHOOK_ESCALATE_MS = 2 * 3_600_000;
export const ALERT_EMAILS = ['nicks@mail.grokbot.com', 'nick@elkhartrvparts.com'] as const;
export const NICK_EMAIL = 'nick@elkhartrvparts.com';
/** notify_james matters that may bypass the daily digest when the webhook fails. */
export const URGENT_FOR_NICK = ['money', 'customer', 'phone', 'order', 'outage'] as const;
export type UrgentForNick = (typeof URGENT_FOR_NICK)[number];
const INBOX_MAX = 200;
/** Per-event excerpt cap inside the digest, so a day of deferred pushes stays readable. */
const DIGEST_EXCERPT_MAX = 600;
const DIGEST_MAX_PUSHES = 150;
/** A reply longer than this is cut in the push; the thread has all of it. */
const ITEM_TEXT_MAX = 12_000;
const NEXT_STEP: Record<string, string> = {
  decision_for_nick: 'Send nick_handoff.message to Nick, then record his exact words with answer.',
  question_for_james: 'Answer with reply. Take it to Nick only if it is a decision, money or policy.',
  final_result: 'Read the result. Close the thread if nothing is left, or reply with the next step.',
  update: 'The bot did not mark this message. Act only if it asks for you or Nick; the work continues on its own.',
  promise_ready: 'Send nick_handoff.message to Nick with its attachments now, then call record_delivered on each promise.',
  overdue: 'Reply with direction, or set a new due time with POST /threads/{id}/work. Take it to Nick only if it needs a decision, money or policy.',
  failure: 'Check that a fix is underway; reply with direction if it is not.',
};
/** Most recent lines per inbox kind in the digest email. */
const DIGEST_KIND_LINES = 8;
export const EMAIL_COMMAND_SENDERS = ['nicks@mail.grokbot.com', 'nick@elkhartrvparts.com'];
const MAX_LIST = 50;
/**
 * A longer message reaches the agent as a file with its start inline: Codex
 * refuses input over about a million characters, and one message should not fill
 * a model's context. The ledger always keeps the whole text.
 */
export const INLINE_TEXT_MAX = 150_000;
const INLINE_HEAD = 20_000;

export interface JamesLinkDeps {
  db: Database.Database;
  /** Doppler values at use time; never logged. */
  getSecret(name: string): string | null;
  fetch: typeof fetch;
  mailer: Mailer;
  now(): number;
  publicOrigin: string | null;
  /** Post James's text into the chat as an ordinary human message. */
  postToChat(conversationId: string, text: string): Promise<{ disposition?: string }>;
  /** The same, but handed to the reply being written now when there is one. */
  steerToChat?(conversationId: string, text: string): Promise<{ disposition?: string }>;
  /** Save text as a file the chat's agent can read, as a composer upload is. Returns its path. */
  saveText?(name: string, text: string): string;
  statusOf(conversationId: string): Promise<string>;
  /** Stop the chat's browser before a project move drops its project-scoped profile binding. */
  stopBrowser?(conversationId: string): Promise<unknown>;
  /** Show an already saved notice live in an open chat; starts no turn. */
  showNotice?(conversationId: string, notice: ConversationEvent): void;
  /** A file James may be offered (name and size), or null when it is missing or off limits by path. */
  fileInfo?(path: string): { name: string; size: number } | null;
  /** Why James may not open this file, after looking inside it, or null. */
  fileRefusal?(path: string): Promise<string | null>;
  sleep?(ms: number): Promise<void>;
  log?(message: string): void;
}

export type PushReason = 'reply' | 'question_unanswered' | 'quiet' | 'heartbeat' | 'status_changed' | 'test' | 'notify';

interface EventRow { id: number; conversation_id: string | null; reason: PushReason; turn: number | null; detail_json: string; push_id: number | null; created_at: string; kind: string | null; dedupe_key: string | null; urgent: number; gate: string | null }

/** How long a human's "tell James" direction stays usable for notify_james. */
export const NOTIFY_AUTHORITY_MS = 24 * 3_600_000;
/** report_to_james must come from a routine run delivered this recently. */
export const REPORT_WINDOW_MS = 3 * 3_600_000;

/** The readable copy of a scheduled task's report in the chat set on the task. */
export interface ReportCopy { thread_id: string; status: 'posted' | 'failed'; error: string | null }

interface ReportSource { id: string; name: string; schedule: unknown; timezone: string | null; scheduledTask?: { copyThreadId: string | null } }

export type NotifyResult =
  | { ok: true; replay: boolean; idempotency_key: string; thread_id: string; authority_turn: number; ledger_turn: number | null; push_id: number | null; status: string; attempts: number; emailed_to: string | null; last_error: string | null; copy?: ReportCopy }
  | { ok: false; status: number; error: string; detail?: string };

export function etClock(ms: number): { date: string; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

export function quietThresholdMs(ms: number): number {
  const { hour } = etClock(ms);
  return hour >= 7 && hour < 21 ? QUIET_DAY_MS : QUIET_NIGHT_MS;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** First line of a reply, ignoring quoted history. */
export function parseEmailCommand(subject: string, text: string): { command: 'CLOSE' | 'ARCHIVE'; threadRef: string | null } | null {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('>')) ?? '';
  const match = first.match(/^(CLOSE|ARCHIVE)\b(.*)$/);
  if (!match) return null;
  const ref = match[2]!.match(UUID)?.[0] ?? subject.match(UUID)?.[0] ?? match[2]!.trim().match(/^[0-9a-f]{8,}/i)?.[0] ?? null;
  return { command: match[1] as 'CLOSE' | 'ARCHIVE', threadRef: ref };
}

export class JamesLink {
  private flushing: Promise<void> | null = null;
  private lastText = new Map<string, { turnId: string; markdown: string }>();
  /** What started the turn now running in each chat, so turn_done can tell a scheduled check apart. */
  private turnMeta = new Map<string, { turnId: string; james: boolean } & CheckTurn>();
  private ticks = 0;
  /** Approved-action follow-through: re-send a stalled bot once, then push James once. */
  readonly approved: ApprovedActions;

  constructor(private readonly deps: JamesLinkDeps) {
    this.approved = new ApprovedActions({
      db: deps.db,
      now: () => deps.now(),
      postToChat: (id, text) => deps.postToChat(id, text),
      notifyJames: async (id, text, data) => {
        const result = await this.systemNotice({ conversationId: id, text, kind: 'approved_action_stuck', data });
        return { push_id: result.push_id, status: result.status };
      },
      log: (message) => this.log(message),
    });
  }

  private get db() { return this.deps.db; }
  private log(message: string) { this.deps.log?.(`[james-link] ${message}`); }

  threadUrl(id: string) {
    return this.deps.publicOrigin ? `${this.deps.publicOrigin.replace(/\/$/, '')}/#/chat/${encodeURIComponent(id)}` : null;
  }

  summary(t: ThreadRow) {
    return {
      thread_id: t.conversation_id,
      title: t.title ?? '(untitled)',
      started_by: t.started_by,
      followed: t.followed === 1,
      status: t.status,
      background: t.background === 1,
      work: t.background === 1 ? null : workView(t),
      turn: t.turn,
      last_activity: t.last_activity,
      project_id: t.project_id ?? null,
      project: t.project_id ? { id: t.project_id, name: t.project_name, slug: t.project_slug } : null,
      folder_id: t.folder_id ?? null,
      folder: t.folder_id ? { id: t.folder_id, name: t.folder_name } : null,
      url: this.threadUrl(t.conversation_id),
    };
  }

  // ── Inbound events from the runner bus ────────────────────────────────────
  onEvent(conversationId: string, event: ConversationEvent) {
    try {
      if (event.type === 'turn_started') {
        if (event.text.startsWith(JAMES_MARKER)) {
          this.turnMeta.set(conversationId, { turnId: event.turnId, james: true });
          // Stamped by the API when James posted it; this turn is the answer to him.
          this.db.prepare('UPDATE james_threads SET james_answer_turn_id = ? WHERE conversation_id = ? AND james_pending_since IS NOT NULL')
            .run(event.turnId, conversationId);
          return;
        }
        const origin = event.origin;
        this.turnMeta.set(conversationId, { turnId: event.turnId, james: false, via: event.via, originKind: origin?.kind ?? null, text: event.text.slice(0, 2000) });
        const author = /^\s*(?:\*\*)?(?:from james\b|james for nick\b)/i.test(event.text)
          ? 'james'
          : origin && origin.kind !== 'result_reply' ? 'bot' : 'human';
        stampMessage(this.db, {
          conversationId, direction: 'to_veneer', author, via: origin?.kind ?? event.via,
          sourceRef: `turn:${event.turnId}`, text: event.text, botOrigin: author === 'bot',
        }, this.deps.now());
        workStarted(this.db, conversationId, author === 'human' ? 'a person' : author === 'james' ? 'James' : 'bot', this.deps.now());
      } else if (event.type === 'text_final') {
        this.lastText.set(conversationId, { turnId: event.turnId, markdown: event.markdown });
      } else if (event.type === 'turn_done') {
        // A card raised, revised or withdrawn in this turn goes in the same POST as the reply.
        if (this.syncCards()) queueMicrotask(() => void this.flush());
        const last = this.lastText.get(conversationId);
        this.lastText.delete(conversationId);
        const meta = this.turnMeta.get(conversationId);
        this.turnMeta.delete(conversationId);
        const turnMeta = meta?.turnId === event.turnId ? meta : null;
        // The turn answering James in a chat he does not follow (a bot's standing chat) is pushed once.
        const answersJames = this.db.prepare(
          'UPDATE james_threads SET james_pending_since = NULL, james_answer_turn_id = NULL WHERE conversation_id = ? AND james_answer_turn_id = ?',
        ).run(conversationId, event.turnId).changes > 0;
        if (!last || last.turnId !== event.turnId || !last.markdown.trim()) return;
        const stamped = stampMessage(this.db, {
          conversationId, direction: 'from_veneer', author: 'veneer', via: 'agent',
          sourceRef: `turn:${event.turnId}`, text: last.markdown,
        }, this.deps.now());
        if (!stamped?.inserted) return;
        // A scheduled check (scheduled-task run, bot routine, wake-up) never answers James itself.
        const check = answersJames || turnMeta?.james ? null : classifyCheckTurn(this.db, conversationId, turnMeta);
        const forJames = isJamesThread(stamped.thread) || answersJames;
        const mark = takeOutcome(this.db, conversationId, event.turnId, this.deps.now());
        workEnded(this.db, conversationId, mark, this.deps.now());
        const promiseIds = JSON.parse(mark?.promises_json ?? '[]') as string[];
        if (!forJames && !promiseIds.length) { if (check) this.closeStatusOnlyRun(conversationId, check, false); return; }
        const gate = pushEligibility(this.db, {
          source: 'reply', conversationId, thread: stamped.thread, answersJames, asked: stamped.asked, check: check?.kind ?? false, text: last.markdown,
          outcome: mark?.outcome ?? null, decisionId: mark?.decision_id ?? null, promiseIds,
        }, this.deps.now());
        if (mark) this.applyOutcome(conversationId, mark.outcome);
        const attachments = [...JSON.parse(mark?.attachments_json ?? '[]') as OutcomeAttachment[], ...linkedPaths(last.markdown)];
        const verdict = this.enqueueGated(conversationId, 'reply', stamped.turn, {
          author: 'veneer', asks_question: stamped.asked, excerpt: excerpt(last.markdown), answers_james: answersJames,
          ...(mark ? { outcome_marked: mark.outcome, nick_message: mark.nick_message, question: mark.question, recommended_answer: mark.recommended_answer } : {}),
          ...(mark?.outcome === 'needs_nick' && mark.decision_id ? { needs_nick: [mark.decision_id], decision_version: this.cardVersion(mark.decision_id) } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(promiseIds.length ? { promise_ids: promiseIds } : {}),
          ...(check ? { check: { kind: check.kind, key: check.key, name: check.name, task_id: check.task_id, run_id: check.run_id } } : {}),
        }, gate);
        if (check) this.closeStatusOnlyRun(conversationId, check, verdict.push);
        if (verdict.push) void this.flush();
      }
    } catch (err) {
      this.log(`event handling failed for ${conversationId}: ${(err as Error).message}`);
    }
  }

  private cardVersion(id: string): number | undefined {
    return (this.db.prepare('SELECT version FROM bot_decisions WHERE id = ?').get(id) as { version: number } | undefined)?.version;
  }

  /** The marked outcome, not a question mark in the text, says who the thread waits on. Carrying a card to Nick is James's step. */
  private applyOutcome(conversationId: string, outcome: Outcome) {
    const status = outcome === 'needs_james' || outcome === 'needs_nick' ? 'waiting_on_james' : outcome === 'still_working' ? 'waiting_on_veneer' : 'open';
    this.db.prepare(
      "UPDATE james_threads SET status = ?, question_since = CASE WHEN ? = 'waiting_on_james' THEN COALESCE(question_since, last_activity) ELSE NULL END WHERE conversation_id = ? AND status NOT IN ('archived', 'done')",
    ).run(status, status, conversationId);
  }

  /** mark_james_update: the bot says where a James thread stands before its final message. */
  async markUpdate(input: { conversationId: string; executionConversationId?: string; outcome: Outcome; nickMessage?: string; question?: string; recommendedAnswer?: string; decisionId?: string; attachments?: { path: string; label?: string }[]; nextAction?: string; dueAt?: string; doneWhen?: string; waitingOn?: 'outside'; promiseIds?: string[]; promise?: { deliverable: string; dueAt?: string } }) {
    const { conversationId } = input;
    const thread = getThread(this.db, conversationId);
    if (!thread || (input.executionConversationId && input.executionConversationId !== conversationId)) {
      return { ok: false as const, status: 403, error: 'not_a_james_thread', detail: 'Mark an update only from the chat James reads, not from a coordination, task or lane chat.' };
    }
    const meta = this.turnMeta.get(conversationId);
    const forJames = isJamesThread(thread) || !!meta?.james;
    const promiseIds = [...new Set(input.promiseIds ?? [])];
    const pending = openPromises(this.db, conversationId);
    if (thread.background || (!forJames && !promiseIds.length && isRegisteredBotChat(this.db, conversationId))) {
      return { ok: false as const, status: 403, error: 'not_a_james_thread', detail: 'James neither started nor follows this chat and did not start this turn; just reply as usual.' };
    }
    if (input.dueAt && Date.parse(input.dueAt) < this.deps.now()) return { ok: false as const, status: 400, error: 'due_in_the_past', detail: `due_at is before now (${iso(this.deps.now())}).` };
    if (input.outcome === 'still_working' && !input.nextAction && !hardNext(this.db, conversationId, this.deps.now()) && !isRegisteredBotChat(this.db, conversationId)) {
      return { ok: false as const, status: 409, error: 'next_action_required', detail: 'Nothing is scheduled or queued here, so say what happens next: next_action (one plain sentence) and due_at. If nothing is left to do, the outcome is finished.' };
    }
    const unknown = promiseIds.find((id) => { const p = getPromise(this.db, id); return p?.conversation_id !== conversationId || !['pending', 'ready'].includes(p.state); });
    if (unknown) return { ok: false as const, status: 404, error: 'promise_not_found', detail: `${unknown} is not an open promise in this chat.` };
    if (promiseIds.length && !input.nickMessage) return { ok: false as const, status: 409, error: 'nick_message_required', detail: 'A ready promise needs nick_message, one message James can send as it is, and its files in attachments.' };
    const left = pending.filter((p) => !promiseIds.includes(p.id));
    if (input.outcome === 'finished' && (left.length || input.promise)) {
      return { ok: false as const, status: 409, error: 'promise_open', detail: left.length ? `Not finished: still promised: ${left.map((p) => `${p.id} (${p.deliverable})`).join('; ')}. Include it in promise_ids with nick_message and attachments, or mark still_working.` : 'A new promise cannot be made in a finished update; mark still_working.' };
    }
    let decisionId: string | null = null;
    if (input.outcome === 'needs_nick' && !this.db.prepare('SELECT 1 FROM bot_registrations WHERE conversation_id = ? AND active = 1').get(conversationId)) {
      // An ordinary chat cannot raise a card, so the question and the recommended answer travel with the mark.
      if (!input.question || !input.recommendedAnswer) {
        return { ok: false as const, status: 409, error: 'question_required', detail: 'needs_nick needs question (one plain question Nick can answer) and recommended_answer (what you recommend and why).' };
      }
    } else if (input.outcome === 'needs_nick') {
      const card = nickCard(this.db, conversationId, input.decisionId ?? null);
      if ('error' in card) return { ok: false as const, status: 409, error: 'decision_card_required', detail: card.error };
      decisionId = card.decision.id;
    }
    const attachments: OutcomeAttachment[] = [];
    for (const file of input.attachments ?? []) {
      const refused = this.deps.fileInfo?.(file.path) ? await (this.deps.fileRefusal?.(file.path) ?? null) : 'it does not exist or is outside the folders James may open';
      if (refused) return { ok: false as const, status: 400, error: 'attachment_refused', detail: `${file.path}: ${refused}` };
      attachments.push({ path: file.path, label: file.label ?? null });
    }
    saveOutcome(this.db, { conversationId, turnId: meta?.turnId ?? null, outcome: input.outcome, nickMessage: input.nickMessage ?? null, question: input.question ?? null, recommendedAnswer: input.recommendedAnswer ?? null, decisionId, attachments,
      nextAction: input.nextAction ?? null, dueAt: input.dueAt ? iso(Date.parse(input.dueAt)) : null, doneWhen: input.doneWhen ?? null, waitingOn: input.waitingOn ?? null, promiseIds }, this.deps.now());
    for (const id of promiseIds) readyPromise(this.db, id, input.nickMessage!, attachments, this.deps.now());
    const promised = input.promise ? addPromise(this.db, { conversationId, deliverable: input.promise.deliverable, dueAt: input.promise.dueAt, by: 'bot' }, this.deps.now()) : null;
    return {
      ok: true as const, outcome: input.outcome, decision_id: decisionId, attachments: attachments.length, ...(promised ? { promise_id: promised.id } : {}), ...(promiseIds.length ? { promises_ready: promiseIds } : {}),
      next: promiseIds.length ? 'Recorded. Write your final message now; James is pushed that the promise is ready to send.' : !forJames ? 'Recorded. Write your final message now; nothing is pushed.' : input.outcome === 'still_working' ? 'Recorded. James is not pushed for your next message.' : 'Recorded. Write your final message now; it is pushed to James with this outcome.',
    };
  }

  private fileUrl(threadId: string, file: string) { return `${this.origin()}/api/james/threads/${threadId}/files?path=${encodeURIComponent(file)}`; }

  /** Files as https links James can fetch with his API key; Mac paths mean nothing to him. */
  private attachmentLinks(threadId: string, files: OutcomeAttachment[]) {
    const seen = new Set<string>();
    return files.flatMap((file) => {
      if (seen.has(file.path)) return [];
      seen.add(file.path);
      const info = this.deps.fileInfo?.(file.path);
      return info ? [{ name: info.name, label: file.label, size: info.size, url: this.fileUrl(threadId, file.path) }] : [];
    });
  }

  /** Only a file this thread's own messages or marks name, and only if James may open it. */
  async openFile(threadId: string, file: string) {
    const named = file.startsWith('/') && !!this.db.prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM james_thread_messages WHERE conversation_id = ? AND direction = 'from_veneer' AND instr(excerpt, ?) > 0)
          OR EXISTS (SELECT 1 FROM james_turn_outcomes o, json_each(o.attachments_json) f WHERE o.conversation_id = ? AND json_extract(f.value, '$.path') = ?)`,
    ).get(threadId, file, threadId, file);
    const info = named ? this.deps.fileInfo?.(file) : null;
    if (!info) return { ok: false as const, status: 404, error: 'file_not_found', detail: 'No message in this thread links to that file, or it is gone.' };
    const refused = await (this.deps.fileRefusal?.(file) ?? null);
    if (refused) return { ok: false as const, status: 403, error: 'refused', detail: refused };
    return { ok: true as const, path: file, name: info.name };
  }

  /**
   * A scheduled-task run chat whose reply needs nothing is done; it archives
   * after 7 quiet days like any closed thread. Routines and wake-ups run in
   * standing chats, which stay as they are.
   */
  private closeStatusOnlyRun(conversationId: string, check: CheckInfo, actionable: boolean) {
    if (actionable || check.kind !== 'scheduled_task') return;
    const conv = this.db.prepare('SELECT channel FROM conversations WHERE id = ?').get(conversationId) as { channel: string } | undefined;
    if (conv?.channel !== 'automation') return;
    const thread = getThread(this.db, conversationId);
    if (!thread || thread.status === 'done' || thread.status === 'archived' || thread.status === 'waiting_on_james') return;
    if (openDecisions(this.db, conversationId).length) return;
    setStatus(this.db, conversationId, 'done', this.deps.now());
  }

  /**
   * Record one event. A suppressed (inbox) event has push_id 0 and is never
   * POSTed; a pending one (push_id NULL) waits for the next flush. Without a
   * gate verdict the row has no kind (legacy callers: quiet, status_changed).
   */
  enqueue(conversationId: string | null, reason: PushReason, turn: number | null, detail: Record<string, unknown> = {},
    opts: { suppressed?: boolean; kind?: string; dedupeKey?: string | null; urgent?: boolean; gate?: 'push' | 'inbox' } = {}): number {
    const actionable = opts.gate === 'push' ? opts.kind ?? null : null;
    return Number(this.db.prepare(
      `INSERT INTO james_push_events (conversation_id, reason, turn, detail_json, push_id, disposition, created_at, kind, dedupe_key, urgent, gate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      conversationId, reason, turn, JSON.stringify(opts.gate ? { ...detail, actionable } : detail),
      opts.suppressed ? 0 : null, opts.suppressed ? 'suppressed' : null, iso(this.deps.now()),
      opts.kind ?? null, opts.dedupeKey ?? null, opts.urgent ? 1 : 0, opts.gate ?? null,
    ).lastInsertRowid);
  }

  /** Record an event with the gate's verdict; a push-eligible repeat within 24 hours becomes an inbox duplicate. */
  private enqueueGated(conversationId: string | null, reason: PushReason, turn: number | null, detail: Record<string, unknown>, gate: GateResult) {
    let verdict: GateResult = gate;
    if (gate.push && !gate.urgent && isDuplicate(this.db, gate.dedupeKey, this.deps.now(), gate.dedupeMs)) {
      verdict = { push: false, kind: 'duplicate', urgent: false, dedupeKey: gate.dedupeKey, why: gate.dedupeMs ? 'this problem was already pushed in the last 7 days' : `same ${gate.kind} already pushed in the last 24 hours` };
    }
    const id = this.enqueue(conversationId, reason, turn, { ...detail, gate_why: verdict.why, ...(verdict.kind === 'duplicate' && gate.push ? { duplicate_of_kind: gate.kind } : {}) }, {
      suppressed: !verdict.push, kind: verdict.kind, dedupeKey: verdict.dedupeKey, urgent: verdict.urgent, gate: verdict.push ? 'push' : 'inbox',
    });
    return { ...verdict, eventId: id };
  }

  // ── Cards waiting on Nick ─────────────────────────────────────────────────
  /** Record every change to a card waiting on Nick since the last pass. Returns how many were recorded. */
  syncCards(): number {
    try {
      return syncDecisionCards(this.db, iso(this.deps.now()), (event) => this.recordCard(event));
    } catch (err) {
      this.log(`decision card sync failed: ${(err as Error).message}`);
      return 0;
    }
  }

  private recordCard({ decision: d, event, outcome }: CardEvent) {
    ensureThread(this.db, d.conversation_id);
    const open = event === 'opened' || event === 'changed';
    const question = (JSON.parse(d.proposal_json) as { question?: string }).question ?? '';
    const how = open ? (event === 'opened' ? 'New card for Nick' : 'Card for Nick changed') : `Card ${event}`;
    this.enqueueGated(d.conversation_id, 'notify', null, {
      author: 'veneer', excerpt: excerpt(`${how}: ${question}`), needs_nick: [d.id], decision_event: event, decision_version: d.version,
      ...(outcome ? { outcome } : {}),
    }, {
      push: true, kind: open ? 'decision_for_nick' : 'decision_closed', urgent: false,
      dedupeKey: sha(`card|${d.id}|${d.version}|${event}`), why: `${how} (version ${d.version})`,
    });
  }

  // ── James's actions ───────────────────────────────────────────────────────
  async postReply(idOrPrefix: string, expectedTurn: number | undefined, text: string, via = 'james_api', approvedAction?: ApprovedActionInput | null, steer = false, promise?: { deliverable: string; due_at?: string }) {
    const id = resolveThreadId(this.db, idOrPrefix);
    const thread = id ? getThread(this.db, id) : undefined;
    if (!id || !thread) return { ok: false as const, status: 404, error: 'thread_not_found' };
    if (thread.status === 'archived' || thread.conversation_archived) {
      return { ok: false as const, status: 409, error: 'thread_archived', current_turn: thread.turn };
    }
    const ref = `${via}:${crypto.randomUUID()}`;
    let stamped;
    try {
      stamped = stampMessage(this.db, {
        conversationId: id, direction: 'to_veneer', author: 'james', via, sourceRef: ref, text, expectedTurn,
      }, this.deps.now())!;
    } catch (err) {
      if (err instanceof StaleTurnError) {
        return { ok: false as const, status: 409, error: 'stale_turn', current_turn: err.currentTurn, expected_turn: expectedTurn };
      }
      throw err;
    }
    // A James message to a registered bot that carries Nick's approval is tracked until done.
    workStarted(this.db, id, 'James', this.deps.now());
    let tracked: ReturnType<ApprovedActions['intake']> = null;
    try {
      tracked = this.approved.intake({ conversationId: id, text, sourceRef: ref, sourceTurn: stamped.turn, explicit: approvedAction ?? null });
    } catch (err) {
      this.log(`approved-action intake failed for ${id}: ${(err as Error).message}`);
    }
    if (approvedAction && !tracked) {
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM james_thread_messages WHERE conversation_id = ? AND source_ref = ?').run(id, ref);
        this.db.prepare('UPDATE james_threads SET turn = turn - 1 WHERE conversation_id = ? AND turn = ?').run(id, stamped.turn);
      })();
      return { ok: false as const, status: 400, error: 'not_a_bot', detail: 'approved_action is tracked only for an active registered bot\'s chat.', current_turn: stamped.turn - 1 };
    }
    const body = (message: string) => `${JAMES_MARKER} · thread ${id} · turn ${stamped.turn}]\nFrom James (direct, no Nick relay): ${message}${promised ? `\n\n[Promise ${promised.id}: James promised Nick "${promised.deliverable}"${promised.due_at ? `, due ${promised.due_at}` : ''}. When it is done, call mark_james_update with promise_ids ["${promised.id}"], a ready-to-send nick_message and the files in attachments.]` : ''}${tracked ? this.approved.footer(tracked.row) : ''}`;
    const promised = promise ? addPromise(this.db, { conversationId: id, deliverable: promise.deliverable, dueAt: promise.due_at, by: 'james' }, this.deps.now()) : null;
    const approved = tracked ? { id: tracked.row.id, state: tracked.row.state, created: tracked.created, detected: tracked.row.detected === 1, next_check_at: tracked.row.next_check_at } : null;
    try {
      this.db.prepare('UPDATE james_threads SET james_pending_since = ?, james_answer_turn_id = NULL WHERE conversation_id = ?')
        .run(iso(this.deps.now()), id);
      const message = body(this.deliverable(text, stamped.turn));
      const posted = await (steer && this.deps.steerToChat ? this.deps.steerToChat(id, message) : this.deps.postToChat(id, message));
      return { ok: true as const, thread_id: id, turn: stamped.turn, thread: this.summary(getThread(this.db, id)!), disposition: posted.disposition ?? 'posted', ...(promised ? { promise_id: promised.id } : {}), ...(approved ? { approved_action: approved } : {}) };
    } catch (err) {
      // Undo the stamp so James can retry at the same turn.
      if (tracked?.created) this.approved.discard(tracked.row.id);
      if (promised) this.db.prepare('DELETE FROM james_promises WHERE id = ?').run(promised.id);
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM james_thread_messages WHERE conversation_id = ? AND source_ref = ?').run(id, ref);
        this.db.prepare('UPDATE james_threads SET turn = turn - 1 WHERE conversation_id = ? AND turn = ?').run(id, stamped.turn);
      })();
      return { ok: false as const, status: 502, error: 'post_failed', detail: (err as Error).message, current_turn: stamped.turn - 1 };
    }
  }

  private deliverable(text: string, turn: number): string {
    if (text.length <= INLINE_TEXT_MAX || !this.deps.saveText) return text;
    const file = this.deps.saveText(`james-message-turn-${turn}.md`, text);
    // Not between the two halves of an emoji.
    const head = text.slice(0, INLINE_HEAD).replace(/[\uD800-\uDBFF]$/, '');
    return `${head}\n\n[This message is ${text.length.toLocaleString('en-US')} characters. Only its first ${head.length.toLocaleString('en-US')} are above; the attached file has all of it. Read the whole file before you act or answer.]\n\nAttached files (saved on this server — read them from these paths):\n- ${file}`;
  }

  /** Start a new thread under James's name; he follows it for pushes. */
  async createThread(input: { projectId: string; folderId?: string | null; title: string; text: string; doneWhen?: string; dueAt?: string; promise?: { deliverable: string; due_at?: string } }) {
    let id: string;
    try {
      id = createJamesConversation(this.db, { projectId: input.projectId, folderId: input.folderId, title: input.title });
    } catch (err) {
      if (err instanceof UnknownProjectError) return { ok: false as const, status: 400, error: 'unknown_project' };
      if (err instanceof FolderError) return { ok: false as const, status: err.status, error: err.code, detail: err.message };
      throw err;
    }
    ensureThread(this.db, id, `From James: ${input.text}`);
    this.db.prepare(
      "UPDATE james_threads SET started_by = 'james', started_by_source = 'james', followed = 1, quiet_pushed_at = NULL WHERE conversation_id = ?",
    ).run(id);
    const posted = await this.postReply(id, 0, input.text, 'james_api', null, false, input.promise);
    if (!posted.ok) return posted;
    this.db.prepare('UPDATE james_threads SET done_when = ?, due_at = COALESCE(?, due_at) WHERE conversation_id = ?').run(input.doneWhen ?? null, input.dueAt ? iso(Date.parse(input.dueAt)) : null, id);
    return { ...posted, thread: this.summary(getThread(this.db, id)!), status_code: 201 as const };
  }

  bots() {
    return (this.db.prepare(
      `SELECT r.name, r.conversation_id, p.name AS project, b.name AS business_team
         FROM bot_registrations r
         JOIN conversations c ON c.id = r.conversation_id
         LEFT JOIN projects p ON p.id = c.project_id
         LEFT JOIN business_teams b ON b.id = c.business_team_id
        WHERE r.active = 1 AND c.archived = 0
        ORDER BY r.name COLLATE NOCASE`,
    ).all() as { name: string; conversation_id: string; project: string | null; business_team: string | null }[]).map((bot) => {
      const thread = getThread(this.db, bot.conversation_id) ?? ensureThread(this.db, bot.conversation_id);
      // project stays the project name here, as before; project_id comes from the thread.
      return { ...(thread ? this.summary(thread) : { thread_id: bot.conversation_id }), name: bot.name, project: bot.project, business_team: bot.business_team };
    });
  }

  resolveBot(ref: string): string | null {
    const value = decodeURIComponent(ref).trim();
    const byName = this.db.prepare(
      `SELECT r.conversation_id FROM bot_registrations r JOIN conversations c ON c.id = r.conversation_id
        WHERE r.active = 1 AND c.archived = 0 AND (r.name = ? COLLATE NOCASE OR r.conversation_id = ?)`,
    ).all(value, value) as { conversation_id: string }[];
    if (byName.length === 1) return byName[0]!.conversation_id;
    const id = resolveThreadId(this.db, value);
    return id && this.db.prepare('SELECT 1 FROM bot_registrations WHERE conversation_id = ? AND active = 1').get(id) ? id : null;
  }

  /** Move a thread (and its side chats) into a Workspace project, the same way the web chat menu does. */
  async moveToProject(idOrPrefix: string, projectId: string) {
    const id = resolveThreadId(this.db, idOrPrefix);
    const thread = id ? getThread(this.db, id) : undefined;
    if (!id || !thread) return { ok: false as const, status: 404, error: 'thread_not_found' };
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) return { ok: false as const, status: 400, error: 'unknown_project' };
    const side = this.db.prepare('SELECT side_chat_of FROM conversations WHERE id = ?').get(id) as { side_chat_of: string | null };
    if (side.side_chat_of) return { ok: false as const, status: 400, error: 'side_chat', detail: 'Side chats move with their parent thread.' };
    if (thread.project_id === projectId) return { ok: true as const, changed: false, thread: this.summary(thread) };
    const live = await this.deps.statusOf(id).catch(() => 'idle');
    if (live === 'working' || live === 'needs_you') {
      return { ok: false as const, status: 409, error: 'thread_working', detail: 'Veneer is mid-reply; move it after the reply lands.' };
    }
    await (this.deps.stopBrowser?.(id) ?? Promise.resolve()).catch(() => null);
    moveConversationToProject(this.db, id, projectId);
    return { ok: true as const, changed: true, previous_project_id: thread.project_id ?? null, thread: this.summary(getThread(this.db, id)!) };
  }

  /** File a thread in a sidebar folder of its project (null takes it out). Safe mid-reply: only the list grouping changes. */
  moveToFolder(idOrPrefix: string, folderId: string | null) {
    const id = resolveThreadId(this.db, idOrPrefix);
    const thread = id ? getThread(this.db, id) : undefined;
    if (!id || !thread) return { ok: false as const, status: 404, error: 'thread_not_found' };
    const previous = thread.folder_id ?? null;
    try {
      if (previous !== folderId) setConversationFolder(this.db, id, folderId);
    } catch (err) {
      if (err instanceof FolderError) return { ok: false as const, status: err.status, error: err.code, detail: err.message };
      throw err;
    }
    return { ok: true as const, changed: previous !== folderId, previous_folder_id: previous, thread: this.summary(getThread(this.db, id)!) };
  }

  async changeStatus(idOrPrefix: string, action: 'close' | 'archive' | 'reopen', expectedTurn?: number) {
    const id = resolveThreadId(this.db, idOrPrefix);
    const thread = id ? getThread(this.db, id) : undefined;
    if (!id || !thread) return { ok: false as const, status: 404, error: 'thread_not_found' };
    if (expectedTurn !== undefined && expectedTurn !== thread.turn) {
      return { ok: false as const, status: 409, error: 'stale_turn', current_turn: thread.turn, expected_turn: expectedTurn };
    }
    if (action === 'archive') {
      const live = await this.deps.statusOf(id).catch(() => 'idle');
      if (live === 'working') return { ok: false as const, status: 409, error: 'thread_working', detail: 'Veneer is mid-reply; close it now and archive after the reply lands.' };
    }
    // Archived already means closed; marking it done would make it look open.
    if (action === 'close' && thread.conversation_archived) return { ok: true as const, thread: this.summary(thread) };
    setStatus(this.db, id, action === 'close' ? 'done' : action === 'archive' ? 'archived' : 'open', this.deps.now());
    return { ok: true as const, thread: this.summary(getThread(this.db, id)!) };
  }

  // ── Periodic work ─────────────────────────────────────────────────────────
  async tick() {
    const now = this.deps.now();
    this.ticks += 1;
    this.syncNewConversations();
    this.queueQuietThreads(now);
    await this.autoArchive(now);
    await this.approved.sweep().catch((err: Error) => this.log(`approved-action sweep failed: ${err.message}`));
    try {
      sweepStalls(this.db, now, {
        push: (id, kind, dedupe, detail) => {
          this.enqueueGated(id, 'notify', null, { author: 'veneer', ...detail }, { push: true, kind, urgent: false, dedupeKey: sha(dedupe), why: kind === 'overdue' ? 'stalled, and a nudge did not fix it' : 'ready for 30 minutes and not recorded as delivered' });
        },
      });
    } catch (err) { this.log(`stall sweep failed: ${(err as Error).message}`); }
    if (this.ticks % 60 === 1) pruneIdempotency(this.db, now);
    if (this.ticks % 2 === 1) await this.pollEmailCommands().catch((err: Error) => this.log(`email poll failed: ${err.message}`));
    this.syncCards();
    await this.flush();
    await this.maybeSendDigestEmail(now);
  }

  /** Chats created since the last tick get a row even before their first event. */
  private syncNewConversations() {
    const missing = this.db.prepare(
      `SELECT c.id FROM conversations c WHERE NOT EXISTS (SELECT 1 FROM james_threads t WHERE t.conversation_id = c.id) LIMIT 200`,
    ).all() as { id: string }[];
    const now = iso(this.deps.now());
    for (const { id } of missing) {
      const first = this.db.prepare(
        "SELECT body FROM bot_search_documents WHERE conversation_id = ? AND kind = 'user' ORDER BY at, rowid LIMIT 1",
      ).get(id) as { body: string } | undefined;
      ensureThread(this.db, id, first?.body ?? null);
      this.db.prepare('UPDATE james_threads SET quiet_pushed_at = COALESCE(quiet_pushed_at, ?) WHERE conversation_id = ?').run(now, id);
    }
  }

  private jamesThreads(where: string, ...params: unknown[]): ThreadRow[] {
    return this.db.prepare(
      `SELECT t.*, c.title AS title, c.archived AS conversation_archived
         FROM james_threads t JOIN conversations c ON c.id = t.conversation_id
        WHERE (t.started_by = 'james' OR t.followed = 1) AND ${where}`,
    ).all(...params) as ThreadRow[];
  }

  private queueQuietThreads(now: number) {
    const threshold = quietThresholdMs(now);
    const due = this.jamesThreads(
      "t.status IN ('open', 'waiting_on_james', 'waiting_on_veneer') AND t.last_activity <= ? AND t.last_activity >= ? AND (t.quiet_pushed_at IS NULL OR t.quiet_pushed_at < t.last_activity)",
      iso(now - threshold), iso(now - QUIET_HORIZON_MS),
    );
    for (const t of due) {
      // Quiet is status only: recorded for the digest, not POSTed.
      this.enqueue(t.conversation_id, 'quiet', t.turn, { quiet_since: t.last_activity, quiet_hours: threshold / 3_600_000 }, { suppressed: true, kind: 'quiet', gate: 'inbox' });
      this.db.prepare('UPDATE james_threads SET quiet_pushed_at = ? WHERE conversation_id = ?').run(iso(now), t.conversation_id);
    }
  }

  private async autoArchive(now: number) {
    const due = this.db.prepare(
      `SELECT conversation_id FROM james_threads
        WHERE status = 'done' AND last_activity <= ? AND COALESCE(done_at, last_activity) <= ?
          -- Archiving cancels wake-ups, so a chat with something still to come stays (a 30-day review was nearly lost, Dec 31, 2026).
          AND NOT EXISTS (SELECT 1 FROM conversation_wakeups w WHERE w.conversation_id = james_threads.conversation_id AND w.status = 'pending')
          AND NOT EXISTS (SELECT 1 FROM queued_messages q WHERE q.conversation_id = james_threads.conversation_id)
          AND NOT EXISTS (SELECT 1 FROM build_queue b WHERE b.conversation_id = james_threads.conversation_id AND b.status IN ('queued', 'running', 'failed', 'stopped'))
          AND NOT EXISTS (SELECT 1 FROM bot_decisions d WHERE d.conversation_id = james_threads.conversation_id AND d.state IN ('needs_input', 'action_pending', 'running', 'blocked'))
          AND NOT EXISTS (SELECT 1 FROM james_promises p WHERE p.conversation_id = james_threads.conversation_id AND p.state IN ('pending', 'ready'))`,
    ).all(iso(now - AUTO_ARCHIVE_MS), iso(now - AUTO_ARCHIVE_MS)) as { conversation_id: string }[];
    for (const { conversation_id: id } of due) {
      if ((await this.deps.statusOf(id).catch(() => 'idle')) === 'working') continue;
      setStatus(this.db, id, 'archived', now);
      this.log(`auto-archived ${id} after 7 quiet days as done`);
    }
  }

  async pollEmailCommands() {
    const senders = EMAIL_COMMAND_SENDERS.map((s) => `from:${s}`).join(' OR ');
    const messages = await this.deps.mailer.search(`in:inbox newer_than:3d subject:VENEER (${senders})`, 25);
    for (const msg of messages) {
      if (this.db.prepare('SELECT 1 FROM james_email_commands WHERE message_id = ?').get(msg.messageId)) continue;
      const sender = (msg.sender.match(/<([^>]+)>/)?.[1] ?? msg.sender).trim().toLowerCase();
      const parsed = EMAIL_COMMAND_SENDERS.includes(sender) ? parseEmailCommand(msg.subject, msg.text) : null;
      let result = 'ignored';
      let id: string | null = null;
      if (parsed) {
        id = parsed.threadRef ? resolveThreadId(this.db, parsed.threadRef) : null;
        if (!id) result = 'thread_not_found';
        else {
          const changed = await this.changeStatus(id, parsed.command === 'CLOSE' ? 'close' : 'archive');
          result = changed.ok ? (parsed.command === 'CLOSE' ? 'closed' : 'archived') : changed.error;
          // James made this change himself; it is recorded, not POSTed back to him.
          if (changed.ok) this.enqueue(id, 'status_changed', changed.thread.turn, { status: changed.thread.status, via: 'email', email_message_id: msg.messageId }, { suppressed: true, kind: 'status_changed', gate: 'inbox' });
        }
        await this.deps.mailer.send(
          sender,
          `[VENEER thread ${id ?? 'unknown'}] ${parsed.command} ${result === 'closed' || result === 'archived' ? 'done' : 'not applied'}`,
          `Your email command ${parsed.command} was ${result === 'closed' || result === 'archived' ? 'applied' : `not applied (${result})`}${id ? ` to thread ${id}` : ''}.`,
        ).catch((err: Error) => this.log(`email command confirmation failed: ${err.message}`));
      }
      this.db.prepare('INSERT OR IGNORE INTO james_email_commands (message_id, conversation_id, command, sender, result) VALUES (?, ?, ?, ?, ?)')
        .run(msg.messageId, id, parsed?.command ?? null, sender, result);
    }
  }

  // ── Bot-to-James notification (notify_james) ─────────────────────────────
  /** Readback of a notify_james key for the calling chat only. */
  notification(conversationId: string, key: string): NotifyResult {
    const row = this.db.prepare('SELECT * FROM james_notifications WHERE idempotency_key = ?').get(key) as
      { conversation_id: string; authority_turn: number; ledger_turn: number | null; push_id: number | null } | undefined;
    if (!row || row.conversation_id !== conversationId) return { ok: false, status: 404, error: 'notification_not_found' };
    const push = row.push_id === null ? undefined : this.db.prepare('SELECT status, attempts, emailed_to, last_error FROM james_pushes WHERE id = ?').get(row.push_id) as
      { status: string; attempts: number; emailed_to: string | null; last_error: string | null } | undefined;
    return {
      ok: true, replay: true, idempotency_key: key, thread_id: conversationId, authority_turn: row.authority_turn, ledger_turn: row.ledger_turn, push_id: row.push_id,
      status: push?.status ?? 'not_started', attempts: push?.attempts ?? 0, emailed_to: push?.emailed_to ?? null, last_error: push?.last_error ?? null,
    };
  }

  /**
   * Tell James something from a chat that he does not follow (a bot's standing
   * chat), once, because that chat's own human said to. The cited turn must be
   * a recent human message in this same chat that names James. Delivery is
   * immediate through the webhook; if it fails the push waits for the daily
   * digest email, unless the caller marked it urgent_for_nick (money or
   * customer), which is emailed at once. James is not made a follower. A
   * repeated key returns the first result.
   */
  async notifyJames(input: { conversationId: string; text: string; authorityTurn?: number; idempotencyKey: string; urgentForNick?: UrgentForNick }): Promise<NotifyResult> {
    const { conversationId, idempotencyKey: key } = input;
    const text = input.text.trim();
    const textHash = crypto.createHash('sha256').update(text).digest('hex');
    const existing = this.db.prepare('SELECT conversation_id, text_hash FROM james_notifications WHERE idempotency_key = ?').get(key) as
      { conversation_id: string; text_hash: string } | undefined;
    if (existing) {
      if (existing.conversation_id !== conversationId || existing.text_hash !== textHash) {
        return { ok: false, status: 409, error: 'idempotency_conflict', detail: 'This idempotency_key was already used with a different message or chat.' };
      }
      return this.notification(conversationId, key);
    }
    // Without an explicit turn, the latest recent human message in this chat that names James.
    const authorityTurn = input.authorityTurn ?? (this.db.prepare(
      `SELECT turn, excerpt FROM james_thread_messages
        WHERE conversation_id = ? AND direction = 'to_veneer' AND author = 'human' AND at >= ?
        ORDER BY turn DESC LIMIT 50`,
    ).all(conversationId, iso(this.deps.now() - NOTIFY_AUTHORITY_MS)) as { turn: number; excerpt: string }[])
      .find((row) => /\bjames\b/i.test(row.excerpt))?.turn;
    if (authorityTurn === undefined) {
      return { ok: false, status: 403, error: 'authority_not_found', detail: 'No human message in this chat from the last 24 hours names James.' };
    }
    const authority = this.db.prepare(
      'SELECT direction, author, excerpt, at FROM james_thread_messages WHERE conversation_id = ? AND turn = ?',
    ).get(conversationId, authorityTurn) as { direction: string; author: string; excerpt: string; at: string } | undefined;
    if (!authority) return { ok: false, status: 403, error: 'authority_not_found', detail: `Turn ${authorityTurn} is not a message in this chat.` };
    if (authority.direction !== 'to_veneer' || authority.author !== 'human') {
      return { ok: false, status: 403, error: 'authority_not_human', detail: `Turn ${authorityTurn} was written by ${authority.author}; only a human message in this chat can direct telling James.` };
    }
    if (Date.parse(authority.at) < this.deps.now() - NOTIFY_AUTHORITY_MS) {
      return { ok: false, status: 403, error: 'authority_stale', detail: `Turn ${authorityTurn} is older than 24 hours.` };
    }
    if (!/\bjames\b/i.test(authority.excerpt)) {
      return { ok: false, status: 403, error: 'authority_does_not_name_james', detail: `Turn ${authorityTurn} does not mention James.` };
    }
    const now = iso(this.deps.now());
    // Claim the key before any external effect, so a concurrent retry cannot send twice.
    const claimed = this.db.prepare(
      'INSERT OR IGNORE INTO james_notifications (idempotency_key, conversation_id, text_hash, authority_turn, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(key, conversationId, textHash, authorityTurn, now).changes > 0;
    if (!claimed) return this.notifyJames(input);
    const followedBefore = getThread(this.db, conversationId)?.followed ?? 0;
    const stamped = stampMessage(this.db, {
      conversationId, direction: 'from_veneer', author: 'veneer', via: 'notify_james', sourceRef: `notify:${key}`, text,
    }, this.deps.now());
    if (!stamped) return { ok: false, status: 404, error: 'thread_not_found' };
    // Never widen following as a side effect.
    this.db.prepare('UPDATE james_threads SET followed = ? WHERE conversation_id = ?').run(followedBefore, conversationId);
    // A human directed this send, so it goes now (not after the batch window); non-urgent still counts toward the daily cap.
    const gate = pushEligibility(this.db, { source: 'notify', conversationId, urgent: !!input.urgentForNick, idempotencyKey: key }, this.deps.now());
    const verdict = this.enqueueGated(conversationId, 'notify', stamped.turn, {
      author: 'veneer', excerpt: excerpt(text), text, authority_turn: authorityTurn, idempotency_key: key,
      ...(input.urgentForNick ? { urgent_for_nick: input.urgentForNick } : {}),
    }, gate);
    this.db.prepare('UPDATE james_notifications SET ledger_turn = ? WHERE idempotency_key = ?').run(stamped.turn, key);
    if (verdict.push) await this.flush({ immediate: true });
    const pushId = (this.db.prepare('SELECT push_id FROM james_push_events WHERE id = ?').get(verdict.eventId) as { push_id: number | null }).push_id;
    if (pushId) this.db.prepare('UPDATE james_notifications SET push_id = ? WHERE idempotency_key = ?').run(pushId, key);
    const result = this.notification(conversationId, key);
    if (result.ok && !pushId) return { ...result, replay: false, status: pushId === 0 ? 'inbox' : 'queued' };
    return result.ok ? { ...result, replay: false } : result;
  }

  /**
   * The routine whose run is the current turn in this chat, when that routine
   * belongs to this chat, is enabled and is set to report to James. A turn the
   * runner did not mark as a wake-up is refused; if the turn start was not seen
   * (web restart mid-turn), the latest delivered bot-routine wake-up from the
   * last 3 hours decides.
   */
  private reportingRoutine(conversationId: string): ({ ok: true } & ReportSource) | { ok: false; detail: string } {
    const meta = this.turnMeta.get(conversationId);
    if (meta && (meta.james || meta.originKind !== 'wakeup')) return { ok: false, detail: 'The current turn is not a run of one of this bot\'s routines.' };
    const wake = this.db.prepare(
      "SELECT wake_key, delivered_at FROM conversation_wakeups WHERE conversation_id = ? AND status = 'delivered' ORDER BY delivered_at DESC, rowid DESC LIMIT 1",
    ).get(conversationId) as { wake_key: string; delivered_at: string | null } | undefined;
    const routineId = wake?.wake_key.match(/^bot-routine:([^:]+):/)?.[1];
    if (!wake || !routineId) return { ok: false, detail: 'The current turn is not a run of one of this bot\'s routines.' };
    const at = wake.delivered_at ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(wake.delivered_at) ? wake.delivered_at : `${wake.delivered_at.replace(' ', 'T')}Z`) : NaN;
    if (!Number.isFinite(at) || at < this.deps.now() - REPORT_WINDOW_MS) return { ok: false, detail: 'The latest routine run here is more than 3 hours old.' };
    const routine = this.db.prepare('SELECT id, conversation_id, name, schedule_json, timezone, enabled, report_to_james FROM bot_routines WHERE id = ?').get(routineId) as
      { id: string; conversation_id: string; name: string; schedule_json: string | null; timezone: string | null; enabled: number; report_to_james: number } | undefined;
    if (!routine || routine.conversation_id !== conversationId) return { ok: false, detail: 'The running routine does not belong to this bot.' };
    if (!routine.enabled) return { ok: false, detail: `Routine "${routine.name}" is paused.` };
    if (!routine.report_to_james) return { ok: false, detail: `Routine "${routine.name}" is not set to report to James (save_bot_routine report_to_james true, only when the owner or James relaying the owner asked).` };
    let schedule: unknown = null;
    try { schedule = routine.schedule_json ? JSON.parse(routine.schedule_json) : null; } catch { schedule = routine.schedule_json; }
    return { ok: true, id: routine.id, name: routine.name, schedule, timezone: routine.timezone };
  }

  /**
   * The flagged scheduled task this run chat belongs to (build #1439), or null
   * when the chat is no task's run. Every turn of the run counts, including its
   * own wake-ups and queued builds, for 3 hours from the run's start; a turn
   * started by James or by another bot does not.
   */
  private reportingTask(conversationId: string, executionConversationId?: string): ({ ok: true } & ReportSource) | { ok: false; detail: string } | null {
    const run = this.db.prepare(
      `SELECT r.started_at, t.id, t.name, t.schedule_json, t.timezone, t.enabled, t.report_to_james, t.report_copy_thread_id
         FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id = r.scheduled_task_id
        WHERE r.conversation_id = ? ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
    ).get(conversationId) as {
      started_at: string; id: string; name: string; schedule_json: string; timezone: string; enabled: number;
      report_to_james: number; report_copy_thread_id: string | null;
    } | undefined;
    if (!run) return null;
    if (!run.report_to_james) return { ok: false, detail: `Automation "${run.name}" is not set to report to James (update_scheduled_task report_to_james true, only by the owner or James relaying the owner).` };
    if (!run.enabled) return { ok: false, detail: `Automation "${run.name}" is paused.` };
    const kind = this.turnMeta.get(conversationId);
    if ((executionConversationId && executionConversationId !== conversationId) || kind?.james || kind?.originKind === 'agent') {
      return { ok: false, detail: 'The current turn was started by a message to this run chat, not by the automation run itself.' };
    }
    // started_at is SQLite UTC without a zone.
    const at = Date.parse(/[zZ]$/.test(run.started_at) ? run.started_at : `${run.started_at.replace(' ', 'T')}Z`);
    if (!Number.isFinite(at) || at < this.deps.now() - REPORT_WINDOW_MS) return { ok: false, detail: `This run of "${run.name}" started more than 3 hours ago.` };
    let schedule: unknown;
    try { schedule = JSON.parse(run.schedule_json); } catch { schedule = run.schedule_json; }
    return { ok: true, id: run.id, name: run.name, schedule, timezone: run.timezone, scheduledTask: { copyThreadId: run.report_copy_thread_id } };
  }

  /**
   * The readable copy of a report in the chat set on the task. Called only
   * after the alert was handed off; it is a saved notice plus a ledger row
   * (so James's API shows it), never a turn, a push or a change to what that
   * thread is waiting on. Any failure is reported and leaves the alert alone.
   */
  private copyReport(input: { threadId: string; taskName: string; key: string; text: string; urgentForNick?: UrgentForNick; alertStatus: string }): ReportCopy {
    const { threadId } = input;
    try {
      const head = `Copy of ${input.urgentForNick ? `an urgent (${input.urgentForNick})` : 'a'} report to James from this automation. Alert status: ${input.alertStatus}.`;
      const row = this.db.transaction(() => {
        const before = getThread(this.db, threadId);
        const surfaced = surfaceToHuman(this.db, {
          ownerId: threadId, laneConversationId: null, threadId: null, kind: 'digest',
          sourceLabel: `automation ${input.taskName}`, summary: `${head}\n\n${input.text}`, requestKey: `james-report:${input.key}`,
        });
        const stamped = stampMessage(this.db, {
          conversationId: threadId, direction: 'from_veneer', author: 'veneer', via: 'automation_report_copy', sourceRef: `report-copy:${input.key}`,
          text: `[From automation "${input.taskName}"] ${head}\n\n${input.text}`,
        }, this.deps.now());
        if (!stamped) throw new Error('chat not found');
        this.db.prepare('UPDATE james_threads SET status = ?, followed = ?, question_since = ?, question_pushed_at = ? WHERE conversation_id = ?')
          .run(before?.status ?? 'open', before?.followed ?? 0, before?.question_since ?? null, before?.question_pushed_at ?? null, threadId);
        return surfaced.duplicate ? null : surfaced.row;
      })();
      // Saved already; a chat that is not open live simply shows it on the next load.
      if (row) {
        try { this.deps.showNotice?.(threadId, surfacedNotice(row)); } catch (err) { this.log(`report copy saved but not shown live in ${threadId}: ${(err as Error).message}`); }
      }
      return { thread_id: threadId, status: 'posted', error: null };
    } catch (err) {
      const message = (err as Error).message;
      this.log(`report copy into ${threadId} failed: ${message}`);
      return { thread_id: threadId, status: 'failed', error: /FOREIGN KEY/i.test(message) ? 'the copy chat does not exist' : message };
    }
  }

  /**
   * report_to_james (build #1351): what a routine run, or (build #1439) a
   * scheduled task's run, set to report to James
   * found. Pushed as a routine_alert item; urgent_for_nick makes it urgent
   * (POSTed at once past the batch window and daily cap, emailed at once if the
   * webhook fails). Idempotent by key like notify_james; never follows.
   */
  async reportToJames(input: { conversationId: string; executionConversationId?: string; text: string; idempotencyKey: string; category: ReportCategory; caseKey?: string; urgentForNick?: UrgentForNick }): Promise<NotifyResult> {
    const { conversationId, idempotencyKey: key } = input;
    const text = input.text.trim();
    const textHash = crypto.createHash('sha256').update(text).digest('hex');
    const existing = this.db.prepare('SELECT conversation_id, text_hash FROM james_notifications WHERE idempotency_key = ?').get(key) as
      { conversation_id: string; text_hash: string } | undefined;
    if (existing) {
      if (existing.conversation_id !== conversationId || existing.text_hash !== textHash) {
        return { ok: false, status: 409, error: 'idempotency_conflict', detail: 'This idempotency_key was already used with a different message or chat.' };
      }
      return this.notification(conversationId, key);
    }
    const task = this.reportingTask(conversationId, input.executionConversationId);
    const routine = task ?? this.reportingRoutine(conversationId);
    if (!routine.ok) return { ok: false, status: 403, error: task ? 'not_a_reporting_task' : 'not_a_reporting_routine', detail: routine.detail };
    const claimed = this.db.prepare(
      'INSERT OR IGNORE INTO james_notifications (idempotency_key, conversation_id, text_hash, authority_turn, created_at) VALUES (?, ?, ?, 0, ?)',
    ).run(key, conversationId, textHash, iso(this.deps.now())).changes > 0;
    if (!claimed) return this.reportToJames(input);
    const followedBefore = getThread(this.db, conversationId)?.followed ?? 0;
    const stamped = stampMessage(this.db, {
      conversationId, direction: 'from_veneer', author: 'veneer', via: 'report_to_james', sourceRef: `report:${key}`, text,
    }, this.deps.now());
    if (!stamped) return { ok: false, status: 404, error: 'thread_not_found' };
    this.db.prepare('UPDATE james_threads SET followed = ? WHERE conversation_id = ?').run(followedBefore, conversationId);
    const gate = pushEligibility(this.db, { source: 'routine_report', conversationId, urgent: !!input.urgentForNick, idempotencyKey: key, routineId: routine.id, scheduledTask: !!routine.scheduledTask, category: input.category, caseKey: input.caseKey }, this.deps.now());
    const verdict = this.enqueueGated(conversationId, 'notify', stamped.turn, {
      author: 'veneer', excerpt: excerpt(text), text, idempotency_key: key, category: input.category, case_key: input.caseKey ?? null,
      routine: { id: routine.id, name: routine.name, schedule: routine.schedule, timezone: routine.timezone, ...(routine.scheduledTask ? { kind: 'scheduled_task' } : {}) },
      ...(input.urgentForNick ? { urgent_for_nick: input.urgentForNick } : {}),
    }, gate);
    this.db.prepare('UPDATE james_notifications SET ledger_turn = ? WHERE idempotency_key = ?').run(stamped.turn, key);
    // Urgent goes now; otherwise it joins the next batch (10-minute window, daily cap).
    if (verdict.push) await this.flush({ immediate: verdict.urgent });
    const row = this.db.prepare('SELECT push_id FROM james_push_events WHERE id = ?').get(verdict.eventId) as { push_id: number | null };
    if (row.push_id) this.db.prepare('UPDATE james_notifications SET push_id = ? WHERE idempotency_key = ?').run(row.push_id, key);
    const result = this.notification(conversationId, key);
    if (!result.ok) return result;
    const sent = { ...result, replay: false, ...(row.push_id ? {} : { status: row.push_id === 0 ? 'inbox' : 'queued' }) };
    // The alert always goes first; the copy cannot change its outcome.
    const copyThreadId = routine.scheduledTask?.copyThreadId;
    if (!copyThreadId) return sent;
    return { ...sent, copy: this.copyReport({ threadId: copyThreadId, taskName: routine.name, key, text, urgentForNick: input.urgentForNick, alertStatus: sent.status }) };
  }

  /**
   * A Veneer-originated notice (Brock relay health, a stopped wake-up chain, a
   * stuck approved action) into a thread. It needs no human authority turn. It
   * is stamped into the thread's ledger once per kind, text and ET day, then
   * goes through the push gate: wake_chain_stopped and a slow (not blocked)
   * approved action are inbox only; a blocked action or a break is urgent and
   * POSTed at once (emailed at once if the webhook fails). `data` is
   * structured detail James's side can read without parsing text.
   */
  async systemNotice(input: { conversationId: string; text: string; kind: string; data?: Record<string, unknown> }): Promise<{ ok: boolean; push_id: number | null; status: string; last_error: string | null }> {
    const { conversationId } = input;
    const text = input.text.trim();
    const followedBefore = getThread(this.db, conversationId)?.followed ?? 0;
    const contentRef = crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
    const stamped = stampMessage(this.db, {
      conversationId, direction: 'from_veneer', author: 'veneer', via: 'notify_james', sourceRef: `system:${input.kind}:${etClock(this.deps.now()).date}:${contentRef}`, text,
    }, this.deps.now());
    if (!stamped) return { ok: false, push_id: null, status: 'thread_not_found', last_error: null };
    // The same notice already went into this thread today: nothing new to record or send.
    if (!stamped.inserted) return { ok: true, push_id: null, status: 'duplicate', last_error: null };
    this.db.prepare('UPDATE james_threads SET followed = ? WHERE conversation_id = ?').run(followedBefore, conversationId);
    const gate = pushEligibility(this.db, { source: 'system', conversationId, systemKind: input.kind, data: input.data, text }, this.deps.now());
    const verdict = this.enqueueGated(conversationId, 'notify', stamped.turn, {
      author: 'veneer', excerpt: excerpt(text), text, system: input.kind, ...(input.data ? { data: input.data } : {}),
    }, gate);
    if (!verdict.push) return { ok: true, push_id: null, status: 'inbox', last_error: null };
    await this.flush({ immediate: verdict.urgent });
    const row = this.db.prepare('SELECT push_id FROM james_push_events WHERE id = ?').get(verdict.eventId) as { push_id: number | null };
    if (!row.push_id) return { ok: true, push_id: null, status: row.push_id === 0 ? 'inbox' : 'queued', last_error: null };
    const push = this.db.prepare('SELECT status, last_error FROM james_pushes WHERE id = ?').get(row.push_id) as { status: string; last_error: string | null };
    return { ok: true, push_id: row.push_id, status: push.status, last_error: push.last_error };
  }

  // ── Delivery ──────────────────────────────────────────────────────────────
  /**
   * Send what the gate allowed. Urgent items (or `force`, a test push) go at
   * once with everything else pending. Otherwise one batch per 10 minutes
   * (`immediate` skips the wait for a human-directed notify), at most
   * DAILY_PUSH_CAP non-urgent POSTs per ET day; past the cap items stay pending
   * and ride the next POST. Replies and card events wait at most a minute. Stale items (decision answered, James already replied) are dropped
   * to the inbox before sending.
   */
  flush(options: { force?: boolean; immediate?: boolean; simulateWebhookFailure?: boolean } = {}): Promise<void> {
    const run = async () => {
      if (this.flushing) await this.flushing.catch(() => undefined);
      const job = this.flushOnce(options);
      this.flushing = job;
      try { await job; } finally { if (this.flushing === job) this.flushing = null; }
    };
    return run();
  }

  private toInbox(ids: number[], kind: 'stale' | 'merged', why: string) {
    if (!ids.length) return;
    const update = this.db.prepare(
      `UPDATE james_push_events SET push_id = 0, disposition = 'suppressed', kind = ?, gate = 'inbox', urgent = 0,
              detail_json = json_set(detail_json, '$.gate_why', ?, '$.actionable', NULL) WHERE id = ? AND push_id IS NULL`,
    );
    this.db.transaction(() => { for (const id of ids) update.run(kind, why, id); })();
  }

  /** A stall the bot fixed, or a promise already delivered, is not news. */
  private settled(e: EventRow): string | null {
    const detail = JSON.parse(e.detail_json) as { promise_ids?: string[]; task?: { id: string; due_at: string } };
    if (e.kind === 'promise_ready' && detail.promise_ids?.length && detail.promise_ids.every((id) => getPromise(this.db, id)?.state !== 'ready')) return 'the promise was already delivered or cancelled';
    if (e.kind !== 'overdue') return null;
    if (detail.task) return this.db.prepare("SELECT 1 FROM bot_tasks WHERE id = ? AND due_at = ? AND status IN ('up_next', 'working')").get(detail.task.id, detail.task.due_at) ? null : 'the task moved on';
    return this.db.prepare('SELECT 1 FROM james_threads WHERE conversation_id = ? AND last_activity > ?').get(e.conversation_id, e.created_at) ? 'the thread moved on' : null;
  }

  /** A pending item that no longer needs James: the decision was answered, or he already replied in the thread. */
  private staleReason(e: EventRow): string | null {
    if (!e.conversation_id) return null;
    const settled = this.settled(e);
    if (settled) return settled;
    const detail = JSON.parse(e.detail_json) as { needs_nick?: string[] };
    if (e.kind === 'decision_for_nick' && detail.needs_nick?.length) {
      const open = detail.needs_nick.filter((id) => this.db.prepare("SELECT 1 FROM bot_decisions WHERE id = ? AND state = 'needs_input'").get(id));
      if (!open.length) return 'the decision was answered before the push went out';
      const version = (detail as { decision_version?: number }).decision_version;
      if (version && !this.db.prepare('SELECT 1 FROM bot_decisions WHERE id = ? AND version = ? AND stale_json IS NULL').get(detail.needs_nick[0], version)) return 'the card changed before the push went out';
    }
    if ((e.kind === 'question_for_james' || e.kind === 'final_result' || e.kind === 'update' || (e.kind === 'decision_for_nick' && !detail.needs_nick?.length)) && e.turn !== null) {
      const replied = this.db.prepare("SELECT 1 FROM james_thread_messages WHERE conversation_id = ? AND author = 'james' AND turn > ? LIMIT 1").get(e.conversation_id, e.turn);
      if (replied) return 'James already replied in this thread';
    }
    return null;
  }

  /**
   * One item per thread per POST: the latest reply, carrying the earlier ones
   * whole, and the card event it is about. Nothing is dropped.
   */
  private mergeByThread(pending: EventRow[]): EventRow[] {
    const gone = new Set<number>();
    for (const last of pending) {
      if (last.reason !== 'reply' || pending.some((e) => e.reason === 'reply' && e.conversation_id === last.conversation_id && e.id > last.id)) continue;
      const detail = JSON.parse(last.detail_json) as Record<string, unknown> & { needs_nick?: string[] };
      const earlier = pending.filter((e) => e.reason === 'reply' && e.conversation_id === last.conversation_id && e.id < last.id);
      const card = last.kind === 'decision_for_nick' && detail.needs_nick?.length
        ? pending.find((e) => e.reason === 'notify' && e.kind === 'decision_for_nick' && (JSON.parse(e.detail_json) as { needs_nick?: string[] }).needs_nick?.[0] === detail.needs_nick?.[0]) : undefined;
      if (!earlier.length && !card) continue;
      if (card) detail.decision_event = (JSON.parse(card.detail_json) as { decision_event?: string }).decision_event;
      if (earlier.length) {
        detail.earlier_updates = earlier.map((e) => ({ event_id: e.id, turn: e.turn, kind: e.kind }));
        detail.attachments = [...(detail.attachments as OutcomeAttachment[] ?? []), ...earlier.flatMap((e) => (JSON.parse(e.detail_json) as { attachments?: OutcomeAttachment[] }).attachments ?? [])];
      }
      last.detail_json = JSON.stringify(detail);
      this.db.prepare('UPDATE james_push_events SET detail_json = ? WHERE id = ?').run(last.detail_json, last.id);
      const merged = [...earlier, ...(card ? [card] : [])].map((e) => e.id);
      this.toInbox(merged, 'merged', `sent inside item ${last.id}`);
      merged.forEach((id) => gone.add(id));
    }
    return pending.filter((e) => !gone.has(e.id));
  }

  /** The whole message as the ledger keeps it; the event row holds only a short copy. */
  private ledgerText(conversationId: string | null, turn: number | null): string | null {
    if (!conversationId || turn === null) return null;
    return (this.db.prepare('SELECT excerpt FROM james_thread_messages WHERE conversation_id = ? AND turn = ?').get(conversationId, turn) as { excerpt: string } | undefined)?.excerpt ?? null;
  }

  private nonUrgentBatchesToday(now: number): { count: number; last: string | null } {
    const today = etClock(now).date;
    const rows = this.db.prepare(
      "SELECT created_at, cap_exempt FROM james_pushes WHERE kind = 'batch' AND urgent = 0 AND created_at >= ? ORDER BY created_at, id",
    ).all(iso(now - 26 * 3_600_000)) as { created_at: string; cap_exempt: number }[];
    const todays = rows.filter((r) => !r.cap_exempt && etClock(Date.parse(r.created_at)).date === today);
    return { count: todays.length, last: rows.at(-1)?.created_at ?? null };
  }

  private async flushOnce(options: { force?: boolean; immediate?: boolean; simulateWebhookFailure?: boolean }) {
    const now = this.deps.now();
    let pending = this.db.prepare('SELECT * FROM james_push_events WHERE push_id IS NULL ORDER BY id').all() as EventRow[];
    if (!pending.length) return;
    // Rows with no thread left are dropped.
    const orphan = pending.filter((e) => e.conversation_id && !getThread(this.db, e.conversation_id));
    if (orphan.length) this.db.prepare(`UPDATE james_push_events SET push_id = 0 WHERE id IN (${orphan.map(() => '?').join(',')})`).run(...orphan.map((e) => e.id));
    pending = pending.filter((e) => !orphan.includes(e));
    for (const e of pending) {
      const why = this.staleReason(e);
      if (why) this.toInbox([e.id], 'stale', why);
    }
    pending = this.db.prepare('SELECT * FROM james_push_events WHERE push_id IS NULL ORDER BY id').all() as EventRow[];
    const hour = etClock(now).hour;
    pending = pending.filter((e) => !heldOvernight(e, hour));
    if (!pending.length) return;
    const test = pending.some((e) => e.reason === 'test');
    const urgent = test || options.force || pending.some((e) => e.urgent === 1);
    const exempt = !urgent && pending.some(capExempt);
    let capReached = false;
    if (!urgent) {
      const { count, last } = this.nonUrgentBatchesToday(now);
      // Past the cap, items stay pending: they ride the next exempt or urgent POST, or the first one after midnight ET.
      if (!exempt && count >= DAILY_PUSH_CAP) return;
      if (!options.immediate && last && Date.parse(last) > now - (exempt ? FAST_COALESCE_MS : COALESCE_MS)) return;
      capReached = !exempt && count === DAILY_PUSH_CAP - 1;
    }
    pending = this.mergeByThread(pending);
    const threads = [...new Set(pending.map((e) => e.conversation_id))];
    const pushId = Number(this.db.prepare(
      "INSERT INTO james_pushes (conversation_id, kind, payload_json, status, created_at, urgent, item_count, cap_exempt) VALUES (?, 'batch', '{}', 'sending', ?, ?, ?, ?)",
    ).run(threads.length === 1 ? threads[0] : null, iso(now), urgent ? 1 : 0, pending.length, exempt ? 1 : 0).lastInsertRowid);
    const payload = this.batchPayload(pushId, pending, { urgent: !!urgent, capReached, now });
    this.db.transaction(() => {
      this.db.prepare('UPDATE james_pushes SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), pushId);
      this.db.prepare(`UPDATE james_push_events SET push_id = ? WHERE id IN (${pending.map(() => '?').join(',')})`).run(pushId, ...pending.map((e) => e.id));
    })();
    await this.deliver(pushId, payload, {
      simulateFailure: options.simulateWebhookFailure || pending.some((e) => e.reason === 'test' && JSON.parse(e.detail_json).simulate_webhook_failure === true),
      // Urgent items and James's own test push are emailed at once if the webhook fails; never held for the morning digest.
      immediateEmail: !!urgent,
    });
  }

  /** The v2 webhook body: one POST, every item self-contained. */
  private batchPayload(pushId: number, events: EventRow[], opts: { urgent: boolean; capReached: boolean; now: number }) {
    const items = events.map((e) => this.item(e, true));
    if (opts.capReached) {
      items.push({
        kind: 'cap_reached', event_id: null, dedupe_key: null, urgent: false, created_at: iso(opts.now), thread: null,
        text: `This is the ${DAILY_PUSH_CAP}th capped push today (ET). Further items of that kind wait for the next push, at the latest the first one after midnight ET, and show in GET /api/james/inbox meanwhile; thread replies, decision cards and urgent items still push.`,
        no_reread: true,
      } as unknown as ReturnType<JamesLink['item']>);
    }
    return {
      type: 'veneer.push',
      version: 2,
      push_id: pushId,
      sent_at: iso(opts.now),
      urgent: opts.urgent,
      items,
      inbox_url: `${this.origin()}/api/james/inbox`,
    } as Record<string, unknown> & { push_id: number };
  }

  nowMs() { return this.deps.now(); }
  apiBase() { return `${this.origin()}/api/james`; }
  private origin() { return this.deps.publicOrigin?.replace(/\/$/, '') ?? ''; }

  /**
   * One self-contained item: what happened, the exact question and options
   * with values, verified facts with source and as_of, orders, customer, and a
   * ready reply call, so James needs no re-read. Built fresh at send/read time.
   */
  item(e: EventRow, pushed: boolean) {
    const detail = JSON.parse(e.detail_json) as Record<string, unknown> & {
      excerpt?: string; text?: string; needs_nick?: string[]; decision_event?: string; outcome?: Record<string, unknown>; system?: string; data?: Record<string, unknown>; gate_why?: string;
      urgent_for_nick?: string; check?: Record<string, unknown>; routine?: Record<string, unknown>; category?: string;
      outcome_marked?: Outcome; nick_message?: string | null; question?: string | null; recommended_answer?: string | null; attachments?: OutcomeAttachment[]; earlier_updates?: { event_id: number; turn: number | null; kind: string }[]; promise_ids?: string[]; reminder?: boolean; stalled?: string; task?: Record<string, unknown>;
    };
    const whole = e.reason === 'reply' ? this.ledgerText(e.conversation_id, e.turn) : null;
    const thread = e.conversation_id ? getThread(this.db, e.conversation_id) : undefined;
    const origin = this.origin();
    const base = {
      kind: e.kind ?? e.reason,
      event_id: e.id,
      dedupe_key: e.dedupe_key,
      urgent: e.urgent === 1,
      pushed,
      /** Waiting for the next POST (the batch window or the daily cap). */
      held: e.push_id === null && !pushed,
      created_at: e.created_at,
      why: detail.gate_why ?? null,
      thread: thread ? { id: thread.conversation_id, title: thread.title ?? '(untitled)', started_by: thread.started_by, status: thread.status, turn: thread.turn, url: this.threadUrl(thread.conversation_id) } : null,
      text: whole ? excerpt(whole, ITEM_TEXT_MAX) : detail.text ?? detail.excerpt ?? null,
      /** What the bot marked: finished, needs_james or needs_nick; null when it marked nothing. */
      marked: detail.outcome_marked ?? null,
      category: detail.category ?? null,
      earlier_updates: (detail.earlier_updates ?? []).map((u) => ({ ...u, text: excerpt(this.ledgerText(e.conversation_id, u.turn) ?? '', ITEM_TEXT_MAX) })),
      attachments: thread ? this.attachmentLinks(thread.conversation_id, detail.attachments ?? []) : [],
      /** One message ready for Nick, or null when nothing here is for him. */
      nick_handoff: null as { message: string; question: string | null; recommended_answer: string | null; attachments: Array<{ name: string; url: string }>; record_answer: Record<string, unknown> | null } | null,
      next_step: NEXT_STEP[e.kind ?? ''] ?? null,
      promises: [] as Array<{ id: string; deliverable: string; promised_to: string; record_delivered: Record<string, unknown> }>,
      reminder: detail.reminder === true,
      work: thread && thread.background !== 1 ? workView(thread) : null,
      task: detail.task ?? null,
      turn: e.turn,
      system: detail.system ?? null,
      data: detail.data ?? null,
      urgent_for_nick: detail.urgent_for_nick ?? null,
      check: detail.check ?? null,
      routine: detail.routine ?? null,
      question: null as string | null,
      options: [] as Array<{ id: string; label: string; value: string | null; recommended: boolean; action?: string; description?: string | null }>,
      recommended_option: null as string | null,
      recommendation: null as string | null,
      consequence: null as string | null,
      deadline: null as string | null,
      facts: [] as Array<{ label: string; text: string; source: string; as_of: string }>,
      order_numbers: [] as string[],
      customer: null as { name: string | null; email: string | null; phone: string | null } | null,
      decisions: [] as Array<{ decision_id: string; version: number; question: string; bot: string | null }>,
      /** Card events only: opened, changed, answered, withdrawn, expired, stale or reassigned, with how it closed. */
      decision_event: detail.decision_event ?? null,
      outcome: detail.outcome ?? null,
      answer: null as Record<string, unknown> | null,
      context: thread ? threadContext(this.db, thread.conversation_id, this.checkOf(thread.conversation_id, [e])) : null,
      reply: thread ? {
        method: 'POST',
        url: `${origin}/api/james/threads/${thread.conversation_id}/reply`,
        body_template: { expected_turn: thread.turn, text: '<your reply, or Nick\'s choice with its exact value>' },
        idempotency_key: `james-reply-${thread.conversation_id}-${thread.turn}`,
      } : null,
      no_reread: true,
    };
    if (e.kind === 'decision_for_nick' || e.kind === 'decision_closed' || detail.needs_nick?.length) {
      const get = this.db.prepare('SELECT * FROM bot_decisions WHERE id = ?');
      for (const id of detail.needs_nick ?? []) {
        const d = get.get(id) as Decision | undefined;
        if (!d) continue;
        try {
          const brief = decisionBrief(this.db, d);
          base.decisions.push({ decision_id: d.id, version: d.version, question: brief.question, bot: brief.bot?.name ?? null });
          if (base.question === null) {
            base.question = brief.question;
            base.options = brief.options.map((o) => ({ id: o.id, label: o.label, value: o.value, recommended: o.recommended, action: o.action, description: o.description }));
            base.recommended_option = brief.recommended_option;
            base.recommendation = brief.recommendation;
            base.consequence = brief.consequence;
            base.deadline = brief.deadline;
            base.facts = brief.facts;
            base.order_numbers = brief.orders;
            base.customer = brief.customer;
            if (e.kind === 'decision_for_nick') {
              if (base.reply) base.reply.body_template.text = '<a message to the bot; it does not answer the card>';
              base.answer = {
                method: 'POST', url: `${origin}/api/james/decisions/${d.id}/answer`, idempotency_key_required: true,
                body_template: { expected_version: d.version, choice_id: '<option id, or send text instead>', nick_quote: '<Nick\'s exact words>' },
                details_url: `${origin}/api/james/decisions/${d.id}`,
              };
            }
          }
        } catch (err) {
          this.log(`decision brief failed for ${id}: ${(err as Error).message}`);
        }
      }
    } else if ((e.kind === 'question_for_james') && base.text) {
      base.question = base.text;
    }
    const recommended = base.options.find((o) => o.id === base.recommended_option || o.recommended);
    if (e.kind === 'decision_for_nick' && base.question === null && detail.question) {
      base.question = detail.question;
      base.recommendation = detail.recommended_answer ?? null;
      base.next_step = 'Send nick_handoff.message to Nick, then post his exact words with reply.';
    }
    if (e.kind === 'decision_for_nick' && base.question) {
      const answer = recommended?.label ?? base.recommendation;
      base.nick_handoff = {
        message: detail.nick_message ?? [base.question, answer ? `Recommended: ${answer}${base.recommendation && base.recommendation !== answer ? `. ${base.recommendation}` : ''}` : null].filter(Boolean).join('\n\n'),
        question: base.question, recommended_answer: answer ?? null, attachments: base.attachments, record_answer: base.answer,
      };
    } else if (detail.nick_message) {
      base.nick_handoff = { message: detail.nick_message, question: null, recommended_answer: null, attachments: base.attachments, record_answer: null };
    }
    if (detail.promise_ids?.length && thread) {
      const rows = detail.promise_ids.flatMap((id) => getPromise(this.db, id) ?? []);
      base.promises = rows.map((p) => ({ id: p.id, deliverable: p.deliverable, promised_to: p.promised_to, record_delivered: { method: 'POST', url: `${origin}/api/james/promises/${p.id}/delivered`, body_template: { message_id: '<the id of the message you sent>', nick_reply: '<optional: his reply>' } } }));
      const files = this.attachmentLinks(thread.conversation_id, [...(detail.attachments ?? []), ...rows.flatMap((p) => JSON.parse(p.attachments_json) as OutcomeAttachment[])]);
      base.attachments = files;
      base.nick_handoff = { message: rows.map((p) => p.message).filter((m, i, all) => m && all.indexOf(m) === i).join('\n\n'), question: null, recommended_answer: null, attachments: files, record_answer: null };
    }
    if (base.nick_handoff && e.kind !== 'decision_for_nick' && e.kind !== 'promise_ready') base.next_step = 'Send nick_handoff.message to Nick with its attachments.';
    return base;
  }

  /** The check behind a batch of events, with its schedule and purpose, or null when none came from a check. */
  private checkOf(id: string, events: { detail_json: string }[]): CheckInfo | null {
    const kind = events.map((e) => (JSON.parse(e.detail_json) as { check?: { kind?: string } }).check?.kind).filter(Boolean).at(-1);
    if (!kind) return null;
    return classifyCheckTurn(this.db, id, kind === 'scheduled_task' ? null : { originKind: 'wakeup' });
  }

  /**
   * Scheduled-check replies since the last digest, grouped by check: how many
   * ran, how many needed James, the latest result and what is still open.
   */
  scheduledChecksSince(since: string) {
    const rows = this.db.prepare(
      `SELECT e.conversation_id, e.turn, e.detail_json, e.disposition, e.created_at
         FROM james_push_events e
        WHERE e.reason = 'reply' AND e.created_at > ? AND json_extract(e.detail_json, '$.check.key') IS NOT NULL
        ORDER BY e.id`,
    ).all(since) as { conversation_id: string; turn: number | null; detail_json: string; disposition: string | null; created_at: string }[];
    const groups = new Map<string, { name: string; kind: string; runs: number; pushed: number; last: typeof rows[number]; last_actionable: typeof rows[number] | null; threads: Set<string> }>();
    for (const row of rows) {
      const detail = JSON.parse(row.detail_json) as { check: { key: string; name: string; kind: string }; actionable?: string | null };
      const g = groups.get(detail.check.key) ?? { name: detail.check.name, kind: detail.check.kind, runs: 0, pushed: 0, last: row, last_actionable: null, threads: new Set<string>() };
      g.runs += 1;
      g.last = row;
      g.threads.add(row.conversation_id);
      if (detail.actionable) { g.pushed += 1; g.last_actionable = row; }
      groups.set(detail.check.key, g);
    }
    return [...groups.entries()].sort((a, b) => b[1].runs - a[1].runs).slice(0, MAX_LIST).map(([key, g]) => {
      const lastDetail = JSON.parse(g.last.detail_json) as { excerpt?: string; actionable?: string | null };
      const check = classifyCheckTurn(this.db, g.last.conversation_id, g.kind === 'scheduled_task' ? null : { originKind: 'wakeup' });
      const stillOpen = [...g.threads].flatMap((id) => {
        const t = getThread(this.db, id);
        const decisions = openDecisions(this.db, id);
        if (!t || (t.status !== 'waiting_on_james' && !decisions.length)) return [];
        return [{ thread_id: id, status: t.status, waiting_on_james_since: t.status === 'waiting_on_james' ? t.question_since : null, decisions_needing_nick: decisions, url: this.threadUrl(id) }];
      });
      return {
        check: key,
        name: g.name,
        kind: g.kind,
        how_we_got_here: { schedule: check?.schedule ?? null, purpose: check?.purpose ?? null },
        runs: g.runs,
        pushed: g.pushed,
        held_for_digest: g.runs - g.pushed,
        last_run: { thread_id: g.last.conversation_id, at: g.last.created_at, result: excerpt(lastDetail.excerpt ?? '', DIGEST_EXCERPT_MAX), url: this.threadUrl(g.last.conversation_id) },
        last_actionable: g.last_actionable
          ? { thread_id: g.last_actionable.conversation_id, at: g.last_actionable.created_at, reason: (JSON.parse(g.last_actionable.detail_json) as { actionable: string }).actionable, url: this.threadUrl(g.last_actionable.conversation_id) }
          : null,
        still_open: stillOpen,
      };
    });
  }

  /** The daily 8:30 AM ET heartbeat, which is also the digest of what was suppressed or undelivered since the last one. */
  heartbeatPayload(now: number, since = iso(now - 24 * 3_600_000)) {
    const pick = (status: string) => listThreads(this.db, { james: true, statuses: [status as never], limit: MAX_LIST });
    const waitingJames = pick('waiting_on_james');
    const waitingVeneer = pick('waiting_on_veneer');
    const open = pick('open');
    const done = pick('done');
    const allOpen = listThreads(this.db, { limit: 1 });
    return {
      type: 'veneer.heartbeat',
      version: 1,
      push_id: 0,
      sent_at: iso(now),
      date: etClock(now).date,
      counts: {
        james_waiting_on_james: waitingJames.total,
        james_waiting_on_veneer: waitingVeneer.total,
        james_open: open.total,
        james_done: done.total,
        all_unarchived_threads: allOpen.total,
      },
      waiting_on_james: waitingJames.threads.map((t) => this.summary(t)),
      waiting_on_veneer: waitingVeneer.threads.map((t) => this.summary(t)),
      open: open.threads.map((t) => this.summary(t)),
      since,
      suppressed: this.suppressedSince(since),
      scheduled_checks: this.scheduledChecksSince(since),
      undelivered: this.undeliveredPushes().map((p) => ({
        push_id: p.id, thread_id: p.conversation_id, title: p.title, kind: p.kind, reasons: p.reasons, created_at: p.created_at, status: p.status, last_error: p.last_error,
      })),
    } as Record<string, unknown> & { push_id: number };
  }

  /** Events recorded but not POSTed since the last digest: counts by reason and the threads they came from. */
  suppressedSince(since: string) {
    const byReason = Object.fromEntries((this.db.prepare(
      "SELECT reason, COUNT(*) AS n FROM james_push_events WHERE disposition = 'suppressed' AND created_at > ? GROUP BY reason ORDER BY reason",
    ).all(since) as { reason: string; n: number }[]).map((r) => [r.reason, r.n]));
    const threads = this.db.prepare(
      `SELECT e.conversation_id AS thread_id, COALESCE(c.title, '(untitled)') AS title, COUNT(*) AS events, MAX(e.turn) AS last_turn,
              GROUP_CONCAT(DISTINCT e.reason) AS reasons
         FROM james_push_events e LEFT JOIN conversations c ON c.id = e.conversation_id
        WHERE e.disposition = 'suppressed' AND e.created_at > ?
        GROUP BY e.conversation_id ORDER BY events DESC, thread_id LIMIT ?`,
    ).all(since, MAX_LIST) as { thread_id: string; title: string; events: number; last_turn: number | null; reasons: string }[];
    return {
      total: Object.values(byReason).reduce((a, b) => a + b, 0),
      by_reason: byReason,
      threads: threads.map((t) => ({ ...t, reasons: t.reasons.split(','), url: this.threadUrl(t.thread_id) })),
    };
  }

  /** Pushes held for the digest email (webhook failed), oldest first. */
  private undeliveredPushes() {
    return (this.db.prepare(
      `SELECT p.id, p.conversation_id, COALESCE(c.title, '(untitled)') AS title, p.kind, p.status, p.payload_json, p.last_error, p.created_at
         FROM james_pushes p LEFT JOIN conversations c ON c.id = p.conversation_id
        WHERE p.status = 'deferred_digest' ORDER BY p.id`,
    ).all() as { id: number; conversation_id: string | null; title: string; kind: string; status: string; payload_json: string; last_error: string | null; created_at: string }[])
      .map((p) => {
        const payload = JSON.parse(p.payload_json) as Record<string, unknown>;
        return { ...p, payload, reasons: (payload.reasons as string[] | undefined) ?? [p.kind] };
      });
  }

  private async postWebhook(body: string, pushId: number, simulateFailure: boolean): Promise<void> {
    if (simulateFailure) throw new Error('simulated webhook failure (test)');
    const url = this.deps.getSecret('JAMES_WEBHOOK_URL');
    const key = this.deps.getSecret('JAMES_WEBHOOK_KEY');
    if (!url || !key) throw new Error('JAMES_WEBHOOK_URL / JAMES_WEBHOOK_KEY are not in Doppler');
    let target: URL;
    try { target = new URL(url.trim()); } catch { throw new Error('JAMES_WEBHOOK_URL is not a valid URL'); }
    if (target.protocol !== 'https:') throw new Error('JAMES_WEBHOOK_URL must be https');
    const signature = crypto.createHmac('sha256', key).update(body).digest('hex');
    const response = await this.deps.fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-veneer-signature': `sha256=${signature}`,
        'idempotency-key': `veneer-james-push-${pushId}`,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      // Keep the receiver's own reason (e.g. its rate limit) so last_error explains the failure.
      let detail = '';
      try { detail = (await response.text()).split(key).join('[REDACTED]').replace(/\s+/g, ' ').trim().slice(0, 300); } catch { /* body unreadable */ }
      const requestId = response.headers.get('x-request-id');
      throw new Error(`webhook returned HTTP ${response.status}${requestId ? ` (x-request-id ${requestId})` : ''}${detail ? `: ${detail}` : ''}`);
    }
  }

  /**
   * Two webhook attempts. On failure the push is held as deferred_digest for
   * the next daily digest email, or, with immediateEmail, emailed now (first
   * address, then the second). Never retried after that.
   */
  private async deliver(pushId: number, payload: Record<string, unknown>, opts: { simulateFailure?: boolean; immediateEmail?: boolean }) {
    const body = JSON.stringify(payload);
    const errors: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      this.db.prepare('UPDATE james_pushes SET attempts = ? WHERE id = ?').run(attempt, pushId);
      try {
        await this.postWebhook(body, pushId, !!opts.simulateFailure);
        this.db.prepare("UPDATE james_pushes SET status = 'sent', last_error = NULL, finished_at = ? WHERE id = ?").run(iso(this.deps.now()), pushId);
        setState(this.db, 'webhook_failing_since', null);
        setState(this.db, 'webhook_escalated_at', null);
        return;
      } catch (err) {
        errors.push((err as Error).message);
        if (attempt === 1) await (this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(3_000);
      }
    }
    const lastError = errors.join(' | ').slice(0, 500);
    if (!opts.simulateFailure && !getState(this.db, 'webhook_failing_since')) setState(this.db, 'webhook_failing_since', iso(this.deps.now()));
    if (!opts.immediateEmail) {
      this.db.prepare("UPDATE james_pushes SET status = 'deferred_digest', last_error = ?, finished_at = ? WHERE id = ?")
        .run(lastError, iso(this.deps.now()), pushId);
      await this.maybeEscalate(lastError);
      return;
    }
    const { subject, text } = this.alertEmail(payload, lastError);
    for (const to of ALERT_EMAILS) {
      try {
        await this.deps.mailer.send(to, subject, text);
        this.db.prepare("UPDATE james_pushes SET status = 'emailed', last_error = ?, emailed_to = ?, finished_at = ? WHERE id = ?")
          .run(lastError, to, iso(this.deps.now()), pushId);
        await this.maybeEscalate(lastError);
        return;
      } catch (err) {
        errors.push(`email to ${to}: ${(err as Error).message}`);
      }
    }
    this.db.prepare("UPDATE james_pushes SET status = 'failed', last_error = ?, finished_at = ? WHERE id = ?")
      .run(errors.join(' | ').slice(0, 1000), iso(this.deps.now()), pushId);
    this.log(`push ${pushId} undeliverable: webhook and both alert emails failed`);
  }

  /** A webhook down for two hours is a real blocker: tell Nick once. */
  private async maybeEscalate(lastError: string) {
    const since = getState(this.db, 'webhook_failing_since');
    if (!since || getState(this.db, 'webhook_escalated_at')) return;
    if (Date.parse(since) > this.deps.now() - WEBHOOK_ESCALATE_MS) return;
    setState(this.db, 'webhook_escalated_at', iso(this.deps.now()));
    await this.deps.mailer.send(
      NICK_EMAIL,
      '[VENEER] James webhook down for 2+ hours',
      `Veneer has not been able to reach James's Grok Bot webhook since ${since}.\nLast error: ${lastError}\nUndelivered pushes are held for the 8:30 AM ET daily digest email to nicks@mail.grokbot.com (urgent money or customer notices are emailed at once). Check JAMES_WEBHOOK_URL / JAMES_WEBHOOK_KEY in Doppler (main/prd) or the Grok Bot side.`,
    ).catch((err: Error) => this.log(`escalation email failed: ${err.message}`));
  }

  // ── Inbox (pull) ─────────────────────────────────────────────────────────
  /**
   * Everything the gate decided since `since` (an event id cursor; default:
   * what James last acked), oldest first, in the same item shape as a push.
   * Pushed items are included with pushed=true unless pushed=0.
   */
  inbox(opts: { since?: number; kinds?: string[]; limit?: number; includePushed?: boolean } = {}) {
    const acked = Number(getState(this.db, 'inbox_acked_through') ?? 0);
    const since = opts.since ?? acked;
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), INBOX_MAX);
    const where = ['kind IS NOT NULL', 'id > ?'];
    const params: unknown[] = [since];
    if (opts.kinds?.length) { where.push(`kind IN (${opts.kinds.map(() => '?').join(',')})`); params.push(...opts.kinds); }
    if (opts.includePushed === false) where.push('COALESCE(push_id, 0) = 0');
    const rows = this.db.prepare(`SELECT * FROM james_push_events WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...params, limit + 1) as EventRow[];
    const page = rows.slice(0, limit);
    const counts = Object.fromEntries((this.db.prepare(
      'SELECT kind, COUNT(*) AS n FROM james_push_events WHERE kind IS NOT NULL AND push_id = 0 AND id > ? GROUP BY kind ORDER BY kind',
    ).all(acked) as { kind: string; n: number }[]).map((r) => [r.kind, r.n]));
    return {
      items: page.map((e) => this.item(e, (e.push_id ?? 0) > 0)),
      next_cursor: page.at(-1)?.id ?? since,
      more: rows.length > limit,
      acked_through: acked,
      unacked_inbox_by_kind: counts,
    };
  }

  /** James read the inbox through this event id; the cursor only moves forward. */
  ackInbox(through: number) {
    const max = (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM james_push_events').get() as { n: number }).n;
    const next = Math.min(Math.max(Number(getState(this.db, 'inbox_acked_through') ?? 0), through), max);
    setState(this.db, 'inbox_acked_through', String(next));
    return { acked_through: next };
  }

  /**
   * The one daily email at 8:30 AM ET (no webhook POST): the heartbeat
   * summary, unacked inbox items since the last digest, and pushes whose
   * webhook failed. Sent only when something is in it. The date is claimed in
   * james_link_state before the send, so a date is emailed at most once and an
   * unclear send is never repeated.
   */
  async maybeSendDigestEmail(now: number) {
    const et = etClock(now);
    const minutes = et.hour * 60 + et.minute;
    if (minutes < 8 * 60 + 30 || getState(this.db, 'digest_email_date') === et.date) return;
    setState(this.db, 'digest_email_date', et.date);
    setState(this.db, 'heartbeat_date', et.date);
    const since = getState(this.db, 'digest_since') ?? iso(now - 24 * 3_600_000);
    const heartbeat = this.heartbeatPayload(now, since);
    setState(this.db, 'digest_since', iso(now));
    const held = this.undeliveredPushes();
    const acked = Number(getState(this.db, 'inbox_acked_through') ?? 0);
    const inboxRows = this.db.prepare(
      'SELECT * FROM james_push_events WHERE kind IS NOT NULL AND push_id = 0 AND id > ? AND created_at >= ? ORDER BY id',
    ).all(acked, since) as EventRow[];
    if (!held.length && !inboxRows.length) { setState(this.db, 'digest_email_result', `${et.date} not_needed`); return; }
    const { subject, text } = this.digestEmail(heartbeat, held, inboxRows);
    const mark = this.db.prepare("UPDATE james_pushes SET status = ?, emailed_to = ?, digest_date = ?, last_error = COALESCE(?, last_error) WHERE id = ? AND status = 'deferred_digest'");
    const errors: string[] = [];
    for (const to of ALERT_EMAILS) {
      try {
        await this.deps.mailer.send(to, subject, text);
        this.db.transaction(() => { for (const p of held) mark.run('emailed', to, et.date, null, p.id); })();
        setState(this.db, 'digest_email_result', `${et.date} sent to ${to} (${held.length} pushes, ${inboxRows.length} inbox items)`);
        return;
      } catch (err) {
        errors.push(`digest email to ${to}: ${(err as Error).message}`);
      }
    }
    const error = errors.join(' | ').slice(0, 1000);
    this.db.transaction(() => { for (const p of held) mark.run('failed', null, et.date, error, p.id); })();
    setState(this.db, 'digest_email_result', `${et.date} failed`);
    this.log(`digest email for ${et.date} undeliverable: ${error}`);
  }

  digestEmail(heartbeat: Record<string, unknown>, held: ReturnType<JamesLink['undeliveredPushes']>, inboxRows: EventRow[] = []) {
    const date = String(heartbeat.date ?? '');
    const lines: string[] = [`Veneer daily digest for ${date} (since ${String(heartbeat.since ?? '')}).`, '', `Counts: ${JSON.stringify(heartbeat.counts)}`, ''];
    for (const key of ['waiting_on_james', 'waiting_on_veneer', 'open'] as const) {
      const list = (heartbeat[key] as ReturnType<JamesLink['summary']>[]) ?? [];
      lines.push(`${key} (${list.length}):`);
      for (const t of list) lines.push(`  ${t.thread_id} · turn ${t.turn} · ${t.title}`);
      lines.push('');
    }
    const suppressed = heartbeat.suppressed as ReturnType<JamesLink['suppressedSince']> | undefined;
    if (suppressed) {
      lines.push(`Recorded but not pushed (status only): ${suppressed.total} ${JSON.stringify(suppressed.by_reason)}`);
      for (const t of suppressed.threads) lines.push(`  ${t.thread_id} · ${t.events} · ${t.reasons.join(', ')} · ${t.title}`);
      lines.push('');
    }
    const checks = heartbeat.scheduled_checks as ReturnType<JamesLink['scheduledChecksSince']> | undefined;
    if (checks?.length) {
      lines.push(`Scheduled checks (${checks.length}):`);
      for (const c of checks) {
        lines.push(`  ${c.name} · ${c.runs} run(s), ${c.pushed} pushed, ${c.held_for_digest} held for this digest`);
        if (c.how_we_got_here.purpose) lines.push(`    Purpose: ${excerpt(c.how_we_got_here.purpose.replace(/\s+/g, ' '), 300)}`);
        lines.push(`    Latest (${c.last_run.at}): ${c.last_run.result.replace(/\s+/g, ' ')}`);
        lines.push(`    Last needing action: ${c.last_actionable ? `${c.last_actionable.at} (${c.last_actionable.reason}) ${c.last_actionable.url ?? c.last_actionable.thread_id}` : 'none'}`);
        for (const o of c.still_open) {
          lines.push(`    Still open: ${o.url ?? o.thread_id} · ${o.status}${o.decisions_needing_nick.map((d) => ` · Nick: ${d.question ?? d.decision_id}`).join('')}`);
        }
      }
      lines.push('');
    }
    if (inboxRows.length) {
      const byKind = new Map<string, EventRow[]>();
      for (const e of inboxRows) byKind.set(e.kind ?? e.reason, [...(byKind.get(e.kind ?? e.reason) ?? []), e]);
      lines.push(`Inbox, not pushed (${inboxRows.length}; full items at GET /api/james/inbox):`);
      for (const [kind, rows] of [...byKind.entries()].sort((a, b) => b[1].length - a[1].length)) {
        lines.push(`  ${kind} (${rows.length}):`);
        for (const e of rows.slice(-DIGEST_KIND_LINES)) {
          const d = JSON.parse(e.detail_json) as { excerpt?: string };
          const title = e.conversation_id ? getThread(this.db, e.conversation_id)?.title ?? '(untitled)' : '';
          lines.push(`    ${e.created_at.slice(0, 16).replace('T', ' ')}Z · ${title} · ${excerpt((d.excerpt ?? '').replace(/\s+/g, ' '), 200)}`);
        }
        if (rows.length > DIGEST_KIND_LINES) lines.push(`    …and ${rows.length - DIGEST_KIND_LINES} earlier`);
      }
      lines.push('');
    }
    lines.push(`Not delivered to the webhook (${held.length}):`, '');
    for (const p of held.slice(0, DIGEST_MAX_PUSHES)) {
      const thread = p.payload.thread as ReturnType<JamesLink['summary']> | undefined;
      lines.push(`— push ${p.id} · ${p.created_at} · ${p.reasons.join(', ')}${thread ? ` · thread ${thread.thread_id} turn ${thread.turn} · ${thread.title}` : ` · ${p.kind}`}`);
      for (const e of (p.payload.events as Array<Record<string, unknown>> | undefined) ?? []) {
        if (typeof e.excerpt === 'string') lines.push(e.excerpt.length > DIGEST_EXCERPT_MAX ? `${e.excerpt.slice(0, DIGEST_EXCERPT_MAX)}…` : e.excerpt);
      }
      for (const it of (p.payload.items as Array<{ kind: string; thread: { id: string; title: string } | null; text: string | null; question: string | null }> | undefined) ?? []) {
        const body = it.question ?? it.text ?? '';
        lines.push(`  [${it.kind}]${it.thread ? ` ${it.thread.title} (${it.thread.id})` : ''}: ${body.length > DIGEST_EXCERPT_MAX ? `${body.slice(0, DIGEST_EXCERPT_MAX)}…` : body}`);
      }
      const ctx = p.payload.context as ReturnType<typeof threadContext> | undefined;
      if (ctx?.how_we_got_here.opener) lines.push(`How we got here: ${excerpt(ctx.how_we_got_here.opener.replace(/\s+/g, ' '), 300)}`);
      for (const d of ctx?.still_open.decisions_needing_nick ?? []) lines.push(`Still open for Nick: ${d.question ?? d.decision_id} (since ${d.waiting_since})`);
      if (p.last_error) lines.push(`(webhook: ${p.last_error})`);
      lines.push('');
    }
    if (held.length > DIGEST_MAX_PUSHES) lines.push(`…and ${held.length - DIGEST_MAX_PUSHES} more; read them with GET /api/james/threads.`, '');
    lines.push('Reply via the James API with each thread\'s expected_turn, or reply to this email with CLOSE <thread_id> or ARCHIVE <thread_id> as the first line.');
    return { subject: `[VENEER] Daily digest ${date}`, text: lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n') };
  }

  alertEmail(payload: Record<string, unknown>, error: string) {
    const thread = payload.thread as ReturnType<JamesLink['summary']> | undefined;
    const lines: string[] = [];
    let subject: string;
    const items = payload.items as Array<ReturnType<JamesLink['item']>> | undefined;
    if (items) {
      const first = items.find((i) => i.thread);
      subject = `[VENEER${payload.urgent ? ' URGENT' : ''}${first?.thread ? ` thread ${first.thread.id}` : ''}] ${first?.thread?.title ?? `${items.length} item(s)`}`;
      for (const it of items) {
        lines.push(`— ${it.kind}${it.urgent ? ' (urgent)' : ''}${it.thread ? ` · ${it.thread.title} · thread ${it.thread.id} turn ${it.thread.turn}` : ''}`);
        if (it.question) lines.push(`Question: ${it.question}`);
        for (const o of it.options ?? []) lines.push(`  ${o.recommended ? '*' : '-'} ${o.label}${o.value ? `: ${o.value}` : ''}`);
        if (it.text && it.text !== it.question) lines.push(it.text);
        if (it.thread?.url) lines.push(`Open: ${it.thread.url}`);
        lines.push('');
      }
      lines.push('Reply via the James API with each thread\'s expected_turn, or reply to this email with CLOSE or ARCHIVE then the thread id as the first line.');
    } else if (thread) {
      subject = `[VENEER thread ${thread.thread_id}] ${thread.title}`;
      lines.push(
        `Thread: ${thread.title}`,
        `thread_id: ${thread.thread_id}   turn: ${thread.turn}   status: ${thread.status}   started_by: ${thread.started_by}`,
        `Why: ${(payload.reasons as string[]).join(', ')}`,
        thread.url ? `Open: ${thread.url}` : '',
        '',
      );
      for (const e of payload.events as Array<Record<string, unknown>>) {
        lines.push(`— ${e.reason} (turn ${e.turn ?? '-'}, ${e.at})`);
        if (typeof e.excerpt === 'string') lines.push(e.excerpt);
        lines.push('');
      }
      lines.push(`Reply with expected_turn ${thread.turn} via the James API, or reply to this email with CLOSE or ARCHIVE as the first word.`);
    } else {
      subject = `[VENEER] Heartbeat ${String(payload.date ?? '')}`;
      lines.push(`Counts: ${JSON.stringify(payload.counts)}`, '');
      for (const key of ['waiting_on_james', 'waiting_on_veneer', 'open'] as const) {
        const list = (payload[key] as ReturnType<JamesLink['summary']>[]) ?? [];
        lines.push(`${key} (${list.length}):`);
        for (const t of list) lines.push(`  ${t.thread_id} · turn ${t.turn} · ${t.title}`);
        lines.push('');
      }
    }
    lines.push('', `(Sent by email because James's webhook failed twice: ${error})`, '', 'JSON payload:', JSON.stringify(payload, null, 2));
    return { subject, text: lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n') };
  }
}
