import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { OutcomeAttachment } from './outcomes.js';
import { iso } from './registry.js';

/**
 * Promises to Nick, and the timers that catch stalled work (build #1505, step
 * 3). Plain SQL on a one-minute tick. The only model turn is the single nudge
 * to the bot that owns the stalled work.
 */
export const STALL_MS = 30 * 60_000;
export const TELL_JAMES_MS = 60 * 60_000;
export const REMIND_MS = 30 * 60_000;
/** A chat is nudged at most once in this long, however often it stalls. */
const NUDGE_EVERY_MS = 24 * 3_600_000;

export interface PromiseRow {
  id: string; conversation_id: string; promised_to: 'nick' | 'james'; deliverable: string; due_at: string | null;
  state: 'pending' | 'ready' | 'delivered' | 'confirmed' | 'cancelled'; message: string | null; attachments_json: string;
  ready_at: string | null; reminded_at: string | null; delivered_at: string | null; delivered_message_id: string | null; nick_reply: string | null; note: string | null;
  created_by: 'james' | 'bot'; created_at: string; updated_at: string;
}

export function addPromise(db: Database.Database, input: { conversationId: string; deliverable: string; dueAt?: string | null; promisedTo?: 'nick' | 'james'; by: 'james' | 'bot' }, nowMs: number): PromiseRow {
  const id = `p-${crypto.randomBytes(5).toString('hex')}`;
  db.prepare('INSERT INTO james_promises (id, conversation_id, promised_to, deliverable, due_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.conversationId, input.promisedTo ?? 'nick', input.deliverable, input.dueAt ? iso(Date.parse(input.dueAt)) : null, input.by, iso(nowMs), iso(nowMs));
  return getPromise(db, id)!;
}
export const getPromise = (db: Database.Database, id: string) => db.prepare('SELECT * FROM james_promises WHERE id = ?').get(id) as PromiseRow | undefined;
export const openPromises = (db: Database.Database, conversationId: string) =>
  db.prepare("SELECT * FROM james_promises WHERE conversation_id = ? AND state = 'pending' ORDER BY created_at, id").all(conversationId) as PromiseRow[];
export function listPromises(db: Database.Database, states: string[], conversationId?: string): PromiseRow[] {
  return db.prepare(`SELECT * FROM james_promises WHERE state IN (${states.map(() => '?').join(',')}) ${conversationId ? 'AND conversation_id = ?' : ''} ORDER BY created_at DESC LIMIT 200`)
    .all(...states, ...(conversationId ? [conversationId] : [])) as PromiseRow[];
}
export function readyPromise(db: Database.Database, id: string, message: string, attachments: OutcomeAttachment[], nowMs: number) {
  db.prepare("UPDATE james_promises SET state = 'ready', message = ?, attachments_json = ?, ready_at = ?, reminded_at = NULL, updated_at = ? WHERE id = ? AND state IN ('pending', 'ready')")
    .run(message, JSON.stringify(attachments), iso(nowMs), iso(nowMs), id);
}
/** James's receipt: the message he sent, and Nick's reply when there is one. */
export function deliverPromise(db: Database.Database, id: string, input: { messageId?: string; nickReply?: string }, nowMs: number): PromiseRow | { error: string } {
  const row = getPromise(db, id);
  if (!row) return { error: 'promise_not_found' };
  if (row.state === 'cancelled') return { error: 'promise_cancelled' };
  if (!row.delivered_message_id && !input.messageId) return { error: 'message_id_required' };
  db.prepare('UPDATE james_promises SET state = ?, delivered_message_id = COALESCE(?, delivered_message_id), delivered_at = COALESCE(delivered_at, ?), nick_reply = COALESCE(?, nick_reply), updated_at = ? WHERE id = ?')
    .run(input.nickReply || row.nick_reply ? 'confirmed' : 'delivered', input.messageId ?? null, iso(nowMs), input.nickReply ?? null, iso(nowMs), id);
  return getPromise(db, id)!;
}
export function cancelPromise(db: Database.Database, id: string, note: string, nowMs: number): PromiseRow | undefined {
  db.prepare("UPDATE james_promises SET state = 'cancelled', note = ?, updated_at = ? WHERE id = ? AND state IN ('pending', 'ready')").run(note, iso(nowMs), id);
  return getPromise(db, id);
}

export interface TimerHooks {
  /** Tell James once: overdue work, or a ready promise he has not delivered. */
  push(conversationId: string, kind: 'overdue' | 'promise_ready', dedupe: string, detail: Record<string, unknown>): void;
  log?(message: string): void;
}

const IDLE = `NOT EXISTS (SELECT 1 FROM pending_turns p WHERE p.conversation_id = c.id AND p.status = 'pending')
  AND NOT EXISTS (SELECT 1 FROM queued_messages q WHERE q.conversation_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM build_queue b WHERE b.conversation_id = c.id AND b.status IN ('queued', 'running'))`;

/** Wake the owner through the ordinary wake-up path, so limits, quiet machines and restarts are handled as usual. */
function nudge(db: Database.Database, conversationId: string, key: string, reason: string, nowMs: number) {
  const user = db.prepare('SELECT user_id FROM conversations WHERE id = ?').get(conversationId) as { user_id: number };
  db.prepare('INSERT INTO conversation_wakeups (id, conversation_id, actor_user_id, wake_key, reason, scheduled_for) VALUES (?, ?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), conversationId, user.user_id, key, reason, iso(nowMs));
}

/** One pass. Only conversations and bot tasks that James or Nick asked for. */
export function sweepStalls(db: Database.Database, nowMs: number, hooks: TimerHooks) {
  const now = iso(nowMs);
  const done = { nudged: 0, told: 0, reminded: 0 };
  const threads = db.prepare(
    `SELECT t.conversation_id, t.work_state, t.next_action, t.due_at, t.work_by, t.last_activity, t.nudged_at, t.stall_pushed_at,
            (SELECT p.deliverable FROM james_promises p WHERE p.conversation_id = c.id AND p.state = 'pending' AND p.due_at < @now ORDER BY p.due_at LIMIT 1) AS late_promise,
            EXISTS (SELECT 1 FROM conversation_wakeups w WHERE w.conversation_id = c.id AND w.status = 'pending') AS waking
       FROM james_threads t JOIN conversations c ON c.id = t.conversation_id
      WHERE c.archived = 0 AND c.side_chat_of IS NULL AND c.channel <> 'automation' AND t.status <> 'done' AND t.work_owner = 'veneer'
        AND (t.started_by IN ('james', 'nick') OR t.followed = 1) AND t.last_activity < @idle AND ${IDLE}
        AND (t.work_state IN ('working', 'waiting_outside') OR EXISTS (SELECT 1 FROM james_promises p WHERE p.conversation_id = c.id AND p.state = 'pending' AND p.due_at < @now))`,
  ).all({ now, idle: iso(nowMs - STALL_MS) }) as Array<{
    conversation_id: string; work_state: string; next_action: string | null; due_at: string | null; work_by: string | null; last_activity: string;
    nudged_at: string | null; stall_pushed_at: string | null; late_promise: string | null; waking: number;
  }>;
  for (const t of threads) {
    const late = (t.due_at !== null && t.due_at < now) || t.late_promise !== null;
    // Work that says it goes on, with nothing set to make it happen. A time James set, or one filled in by hand, waits for its due time.
    const stopped = t.work_state === 'working' && !t.waking && (t.work_by === 'bot' || t.work_by === 'server');
    if (!late && !stopped) continue;
    if (t.waking && !late) continue;
    const what = t.late_promise ? `the promise "${t.late_promise}"` : t.next_action ? `"${t.next_action}"` : 'this work';
    if (!t.nudged_at || Date.parse(t.nudged_at) < nowMs - NUDGE_EVERY_MS) {
      db.transaction(() => {
        db.prepare('UPDATE james_threads SET nudged_at = ?, stall_pushed_at = NULL WHERE conversation_id = ?').run(now, t.conversation_id);
        nudge(db, t.conversation_id, `stall:${now}`, `${late ? `Past due: ${what}${t.due_at && !t.late_promise ? ` was due ${t.due_at}` : ''}.` : `Stopped: ${what} is the next step, but nothing is scheduled to do it.`} Do it now if you can. If it has to wait, schedule a wake-up for the real time. Then call mark_james_update with the true state. If it is still stalled in an hour, James is told.`, nowMs);
      })();
      done.nudged += 1;
    } else if (!t.stall_pushed_at && Date.parse(t.nudged_at) <= nowMs - TELL_JAMES_MS) {
      db.prepare('UPDATE james_threads SET stall_pushed_at = ? WHERE conversation_id = ?').run(now, t.conversation_id);
      hooks.push(t.conversation_id, 'overdue', `overdue|${t.conversation_id}|${t.nudged_at}`, { excerpt: `${late ? 'Past due' : 'Stopped with nothing scheduled'}: ${what}. The bot was nudged at ${t.nudged_at} and has not fixed it.`, stalled: late ? 'overdue' : 'stopped' });
      done.told += 1;
    }
  }
  const tasks = db.prepare(
    `SELECT k.id, k.title, k.status_line, k.due_at, k.nudged_at, k.stall_pushed_at, k.owner_conversation_id, k.requested_by, k.task_conversation_id FROM bot_tasks k JOIN conversations c ON c.id = k.owner_conversation_id
      WHERE k.status IN ('up_next', 'working') AND k.requested_by IN ('nick', 'james') AND k.due_at < ? AND c.archived = 0
        AND NOT EXISTS (SELECT 1 FROM pending_turns p WHERE p.conversation_id = k.task_conversation_id AND p.status = 'pending')`,
  ).all(now) as Array<{ id: string; title: string; status_line: string; due_at: string; nudged_at: string | null; stall_pushed_at: string | null; owner_conversation_id: string; requested_by: string; task_conversation_id: string | null }>;
  for (const k of tasks) {
    if (!k.nudged_at || Date.parse(k.nudged_at) < nowMs - NUDGE_EVERY_MS) {
      db.transaction(() => {
        db.prepare('UPDATE bot_tasks SET nudged_at = ?, stall_pushed_at = NULL WHERE id = ?').run(now, k.id);
        // bot-task: keys are delivered to the task's own chat.
        nudge(db, k.owner_conversation_id, `bot-task:${k.id}:stall:${now}`, `Task "${k.title}", which ${k.requested_by === 'nick' ? 'Nick' : 'James'} asked for, is past due (${k.due_at}). Do the next step now, or call set_task_status with the true state and a new due_at. If it is still late in an hour, James is told.`, nowMs);
      })();
      done.nudged += 1;
    } else if (!k.stall_pushed_at && Date.parse(k.nudged_at) <= nowMs - TELL_JAMES_MS) {
      db.prepare('UPDATE bot_tasks SET stall_pushed_at = ? WHERE id = ?').run(now, k.id);
      hooks.push(k.owner_conversation_id, 'overdue', `overdue-task|${k.id}|${k.nudged_at}`, { excerpt: `Past due task for ${k.requested_by === 'nick' ? 'Nick' : 'James'}: "${k.title}". Last status: ${k.status_line || 'none'}.`, stalled: 'overdue', task: { id: k.id, title: k.title, due_at: k.due_at } });
      done.told += 1;
    }
  }
  const ready = db.prepare("SELECT * FROM james_promises WHERE state = 'ready' AND reminded_at IS NULL AND ready_at < ?").all(iso(nowMs - REMIND_MS)) as PromiseRow[];
  for (const p of ready) {
    db.prepare('UPDATE james_promises SET reminded_at = ? WHERE id = ?').run(now, p.id);
    hooks.push(p.conversation_id, 'promise_ready', `promise-again|${p.id}`, { excerpt: `Still to deliver: ${p.deliverable}`, promise_ids: [p.id], reminder: true });
    done.reminded += 1;
  }
  return done;
}
