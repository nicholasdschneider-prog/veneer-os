import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ThreadRow } from './registry.js';
import type { Outcome } from './outcomes.js';

/**
 * The one push-eligibility gate for James's webhook (build #1350, Nick approved
 * 2026-12-21). It is an allowlist: an event is POSTed only when it is
 *
 *   decision_for_nick   any bot's card for Nick that opened or changed (decisionCards.ts,
 *                       not this function: it needs no thread or follow);
 *   decision_closed     such a card was answered, withdrawn, expired, reassigned or
 *                       went stale (James's own answers are not echoed);
 *   question_for_james  the reply to James's own message (or a scheduled check)
 *                       that asks him something;
 *   final_result        the reply to James's own message, or the end of work in
 *                       a thread he started;
 *   update              a reply in a thread he started that the bot did not mark
 *                       and that has work pending: pushed, never hidden;
 *   promise_ready       something promised to Nick is ready to send, and once more if it was not delivered;
 *   overdue             work James or Nick asked for stalled and the bot did not fix it after a nudge;
 *   failure             something broke (approved action blocked, Brock relay
 *                       down, an unknown system notice) — always urgent;
 *   notify              a notify_james a human in that chat directed;
 *   routine_alert       report_to_james from a run of a routine or scheduled task set to report to James,
 *                       for a real failure, a stuck customer send, an address problem or a promised milestone;
 *   test                James's own test push.
 *
 * In a James thread the bot states the outcome (mark_james_update, outcomes.ts)
 * and that decides; wording and pending work are only a fallback for unmarked
 * messages, and the fallback pushes (build #1503).
 *
 * Everything else is an inbox row James can pull (GET /api/james/inbox) and the
 * 8:30 AM ET digest summarizes. Urgent items (money, customer, phone, order or
 * outage notices, and anything that breaks) go at once. Thread replies and card
 * events go within a minute and never count toward the 12-per-day cap (Nick,
 * 2026-12-23). Other items past the cap stay pending for the next POST.
 */

export const PUSH_KINDS = ['decision_for_nick', 'decision_closed', 'question_for_james', 'final_result', 'update', 'promise_ready', 'overdue', 'failure', 'notify', 'routine_alert', 'test'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export const INBOX_KINDS = [
  'progress', 'build_ack', 'nick_thread', 'wake_chain_stopped', 'approved_action_stuck', 'status_check',
  // 'capped' only on rows from before 2026-12-23; the cap now holds items instead.
  'duplicate', 'quiet', 'status_changed', 'stale', 'capped',
  // An earlier message carried inside a later item of the same POST, and a routine's log-only report.
  'merged', 'routine_log',
] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

/** What a routine or automation may push for (Nick, 2026-12-31); log_only is recorded, not pushed. */
export const REPORT_CATEGORIES = ['failure', 'customer_send_stuck', 'address_problem', 'promised_milestone', 'log_only'] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

export const COALESCE_MS = 10 * 60_000;
export const DAILY_PUSH_CAP = 12;
/** Replies and card events share one POST per minute. */
export const FAST_COALESCE_MS = 60_000;

/** Thread replies and card events neither wait for the batch window nor count toward the daily cap. */
export const capExempt = (e: { reason: string; kind: string | null }) =>
  e.reason === 'reply' || e.kind === 'promise_ready' || e.kind === 'decision_for_nick' || e.kind === 'decision_closed';
/** One routine alert per problem in this long, unless it turns urgent. */
export const REPORT_CASE_MS = 7 * 24 * 3_600_000;
export const DEDUPE_MS = 24 * 3_600_000;
/** Nick worked in the chat this recently: an approved-action stall is not news to him. */
export const NICK_ACTIVE_MS = 2 * 3_600_000;

/** Overdue work and reminders wait for the day: nothing between 9 PM and 8 AM ET. */
export const heldOvernight = (e: { kind: string | null; urgent: number; detail_json: string }, etHour: number) =>
  e.urgent !== 1 && (etHour >= 21 || etHour < 8) && (e.kind === 'overdue' || (e.kind === 'promise_ready' && (JSON.parse(e.detail_json) as { reminder?: boolean }).reminder === true));

export type GateResult =
  | { push: true; kind: PushKind; urgent: boolean; dedupeKey: string; dedupeMs?: number; why: string }
  | { push: false; kind: InboxKind; urgent: false; dedupeKey: string | null; why: string };

export type GateEvent =
  | {
    source: 'reply';
    conversationId: string;
    thread: Pick<ThreadRow, 'started_by' | 'followed'>;
    answersJames: boolean;
    asked: boolean;
    check: false | 'scheduled_task' | 'routine' | 'wakeup';
    text: string;
    /** What the bot marked in this turn, if it did. */
    outcome?: Outcome | null;
    decisionId?: string | null;
    /** Promises this message makes ready. */
    promiseIds?: string[];
  }
  | { source: 'system'; conversationId: string; systemKind: string; data?: Record<string, unknown>; text: string }
  | { source: 'notify'; conversationId: string; urgent: boolean; idempotencyKey: string }
  /** report_to_james from a run of a routine (build #1351) or scheduled task (build #1439) the owner set to report to James. */
  | { source: 'routine_report'; conversationId: string; urgent: boolean; idempotencyKey: string; routineId: string; scheduledTask?: boolean; category: ReportCategory; caseKey?: string };

/** System notices that are never pushed: James reads them in the inbox or digest. */
const INBOX_SYSTEM = new Set(['wake_chain_stopped']);
/** System notices that are good news: pushed, but not urgent. */
const CALM_SYSTEM = new Set(['brock_relay_recovered']);

export const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').replace(/\d{4}-\d\d-\d\dt[\d:.]+z/g, '').trim().slice(0, 4000);

/** A short status reply that only says a build was queued, started or is running. */
export function isBuildAck(text: string): boolean {
  const t = text.trim();
  if (t.length > 900) return false;
  const build = /\b(?:build|slot)\b/i.test(t);
  const ack = /\b(?:queued|enqueued|in (?:the )?queue|position \d+|started|is running|now running|in progress|waiting for (?:the|a|its) (?:build )?slot)\b/i.test(t);
  // "I will report when it is done" is still an ack: drop future clauses before looking for a finished result.
  const settled = t.replace(/\b(?:when|once|after|until|as soon as)\b[^.!?\n]*/gi, ' ');
  const finished = /\b(?:done|finished|complete[d]?|deployed|live|pushed|committed|failed|blocked)\b/i.test(settled);
  return build && ack && !finished;
}

/** A human message in this chat (or a task chat it owns) since `sinceIso`. */
export function humanActiveSince(db: Database.Database, conversationId: string, sinceIso: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM james_thread_messages m
      WHERE m.direction = 'to_veneer' AND m.author = 'human' AND m.at > ?
        AND (m.conversation_id = ? OR m.conversation_id IN (SELECT task_conversation_id FROM bot_tasks WHERE owner_conversation_id = ?))
      LIMIT 1`,
  ).get(sinceIso, conversationId, conversationId);
}

/** The turn that just ended was this chat's build turn (its build is still marked running). */
export function isBuildTurn(db: Database.Database, conversationId: string): boolean {
  return !!db.prepare("SELECT 1 FROM build_queue WHERE conversation_id = ? AND status = 'running'").get(conversationId);
}

/**
 * A queued build, pending wake-up or open decision in this chat: the work is
 * not finished yet. A running build is not counted: a reply that ends while
 * its build runs is that build's own turn finishing.
 */
export function hasPendingWork(db: Database.Database, conversationId: string): boolean {
  return !!db.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM build_queue WHERE conversation_id = ? AND status = 'queued')
        OR EXISTS (SELECT 1 FROM conversation_wakeups WHERE conversation_id = ? AND status = 'pending')
        OR EXISTS (SELECT 1 FROM bot_decisions WHERE conversation_id = ? AND state = 'needs_input')`,
  ).get(conversationId, conversationId, conversationId);
}

export function pushEligibility(db: Database.Database, event: GateEvent, nowMs: number): GateResult {
  const inbox = (kind: InboxKind, why: string, dedupeKey: string | null = null): GateResult => ({ push: false, kind, urgent: false, dedupeKey, why });
  const push = (kind: PushKind, why: string, dedupeKey: string, urgent = false): GateResult => ({ push: true, kind, urgent, dedupeKey, why });
  const id = event.conversationId;

  if (event.source === 'routine_report') {
    if (event.category === 'log_only') return inbox('routine_log', 'the run marked this log only');
    const why = `${event.scheduledTask ? 'scheduled task' : 'routine'} ${event.routineId} reported to James`;
    return event.caseKey
      ? { ...push('routine_alert', why, sha(`routine-case|${event.routineId}|${event.caseKey.toLowerCase()}`), event.urgent), dedupeMs: REPORT_CASE_MS } as GateResult
      : push('routine_alert', why, sha(`routine|${event.routineId}|${event.idempotencyKey}`), event.urgent);
  }
  if (event.source === 'notify') {
    return push('notify', 'a human in this chat directed telling James', sha(`notify|${id}|${event.idempotencyKey}`), event.urgent);
  }

  if (event.source === 'system') {
    const key = sha(`system|${event.systemKind}|${id}|${normalize(event.text)}`);
    if (INBOX_SYSTEM.has(event.systemKind)) return inbox('wake_chain_stopped', 'a stopped wake-up chain is for the inbox; the bot raises a decision when Nick must act', key);
    if (event.systemKind === 'approved_action_stuck') {
      if (event.data?.state_before !== 'blocked') return inbox('approved_action_stuck', 'not blocked, only slow; see the inbox', key);
      if (humanActiveSince(db, id, new Date(nowMs - NICK_ACTIVE_MS).toISOString())) {
        return inbox('approved_action_stuck', 'Nick worked in this chat in the last 2 hours', key);
      }
      return push('failure', 'an approved action is blocked', key, true);
    }
    if (CALM_SYSTEM.has(event.systemKind)) return push('final_result', 'a reported outage recovered', key);
    return push('failure', `system notice ${event.systemKind}`, key, true);
  }

  // A reply in a thread James started, follows, or the answer to his own message.
  const text = normalize(event.text);
  if (event.promiseIds?.length) return push('promise_ready', 'something promised is ready to send', sha(`promise|${event.promiseIds.join(',')}|${text}`));
  switch (event.outcome) {
    case 'finished': return push('final_result', 'the bot marked this finished', sha(`result|${id}|${text}`));
    case 'needs_james': return push('question_for_james', 'the bot marked this as needing James', sha(`question|${id}|${text}`));
    case 'needs_nick': return push('decision_for_nick', 'the bot marked this as needing Nick', sha(`needs-nick|${id}|${event.decisionId ?? ''}|${text}`));
    case 'still_working': return inbox('progress', 'the bot marked this still working');
    default: break;
  }
  if (event.thread.started_by === 'nick' && !event.answersJames) return inbox('nick_thread', 'Nick started this thread and sees it in Veneer');
  // A wake-up in a thread James started carries his work forward; only timed runs are checks there.
  if (event.check && !(event.check === 'wakeup' && event.thread.started_by === 'james')) {
    return event.asked
      ? push('question_for_james', 'a scheduled check asks James', sha(`question|${id}|${text}`))
      : inbox('status_check', 'status-only scheduled check');
  }
  if (event.answersJames) {
    if (event.asked) return push('question_for_james', 'the reply to James asks him something', sha(`question|${id}|${text}`));
    if (isBuildAck(event.text)) return inbox('build_ack', 'build queued/started acknowledgement', sha(`ack|${id}|${text}`));
    return push('final_result', 'the reply to James\'s message', sha(`result|${id}|${text}`));
  }
  if (event.thread.started_by === 'james') {
    if (isBuildAck(event.text)) return inbox('build_ack', 'build queued/started acknowledgement', sha(`ack|${id}|${text}`));
    if (isBuildTurn(db, id)) {
      return event.asked
        ? push('question_for_james', 'a finished build asks James something', sha(`question|${id}|${text}`))
        : push('final_result', 'a build James asked for finished its turn', sha(`result|${id}|${text}`));
    }
    if (event.asked) return push('question_for_james', 'the message asks James something', sha(`question|${id}|${text}`));
    return hasPendingWork(db, id)
      ? push('update', 'the bot did not mark this update and more work is pending here; read it for anything James or Nick must do', sha(`update|${id}|${text}`))
      : push('final_result', 'work James asked for is finished', sha(`result|${id}|${text}`));
  }
  return inbox('progress', 'progress in a followed thread');
}

/** An earlier push-eligible event with the same key in the last 24 hours. */
export function isDuplicate(db: Database.Database, dedupeKey: string, nowMs: number, windowMs = DEDUPE_MS): boolean {
  return !!db.prepare(
    `SELECT 1 FROM james_push_events WHERE dedupe_key = ? AND created_at >= ? AND gate = 'push' LIMIT 1`,
  ).get(dedupeKey, new Date(nowMs - windowMs).toISOString());
}
