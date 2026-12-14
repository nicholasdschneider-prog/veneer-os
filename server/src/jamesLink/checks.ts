import type Database from 'better-sqlite3';
import { excerpt, getThread, threadMessages } from './registry.js';

/**
 * Scheduled checks (scheduled-task runs, bot routines and wake-ups) report on
 * a timer. Their replies reach James only when they need action: a question
 * waiting on James or a new decision needing Nick. Status-only runs go to the
 * 8:30 AM ET digest instead (Nick's Oct 14 rule, enforced Dec 14, 2026).
 */

export type CheckKind = 'scheduled_task' | 'routine' | 'wakeup';

export interface CheckInfo {
  kind: CheckKind;
  /** Stable grouping key for the digest: the task or routine id, else the conversation. */
  key: string;
  name: string;
  schedule: unknown;
  purpose: string | null;
  task_id: string | null;
  run_id: string | null;
}

export interface CheckTurn {
  via?: string | null;
  originKind?: string | null;
  text?: string | null;
}

const PURPOSE_MAX = 400;
/** Platform prompts for timed work open with one of these. */
const CHECK_TAG = /^\s*(?:\[(?:scheduled|routine|wake)|This is the scheduled run of\b)/i;

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return value; }
}

/**
 * Whether this turn is a scheduled check, and which one. `turn` is what the
 * runner said about the prompt; when it is unknown (a restart between start
 * and finish) the conversation itself decides: automation chats are checks.
 */
export function classifyCheckTurn(db: Database.Database, conversationId: string, turn: CheckTurn | null): CheckInfo | null {
  const conv = db.prepare('SELECT title, channel FROM conversations WHERE id = ?').get(conversationId) as
    | { title: string | null; channel: string } | undefined;
  if (!conv) return null;
  const isWake = turn?.originKind === 'wakeup';
  const tagged = !!turn?.text && CHECK_TAG.test(turn.text);
  const automation = turn ? turn.via === 'automation' : conv.channel === 'automation';
  if (!isWake && !tagged && !automation) return null;

  if (!isWake) {
    const run = db.prepare(
      `SELECT r.id AS run_id, t.id AS task_id, t.name, t.prompt, t.schedule_json, t.timezone
         FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id = r.scheduled_task_id
        WHERE r.conversation_id = ? ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
    ).get(conversationId) as { run_id: string; task_id: string; name: string; prompt: string; schedule_json: string; timezone: string } | undefined;
    if (run) {
      return {
        kind: 'scheduled_task', key: `task:${run.task_id}`, name: run.name,
        schedule: { spec: parseJson(run.schedule_json), timezone: run.timezone },
        purpose: excerpt(run.prompt, PURPOSE_MAX), task_id: run.task_id, run_id: run.run_id,
      };
    }
  }
  if (isWake) {
    const wake = db.prepare(
      `SELECT id, wake_key, reason FROM conversation_wakeups
        WHERE conversation_id = ? AND status = 'delivered' ORDER BY delivered_at DESC, id DESC LIMIT 1`,
    ).get(conversationId) as { id: number | string; wake_key: string; reason: string | null } | undefined;
    const routineId = wake?.wake_key.match(/^bot-routine:([^:]+):/)?.[1];
    const routine = routineId
      ? db.prepare('SELECT id, name, instructions, schedule_json, timezone FROM bot_routines WHERE id = ?').get(routineId) as
        | { id: string; name: string; instructions: string; schedule_json: string | null; timezone: string | null } | undefined
      : undefined;
    if (routine) {
      return {
        kind: 'routine', key: `routine:${routine.id}`, name: routine.name,
        schedule: { spec: parseJson(routine.schedule_json), timezone: routine.timezone },
        purpose: excerpt(routine.instructions, PURPOSE_MAX), task_id: routine.id, run_id: wake ? String(wake.id) : null,
      };
    }
    return {
      kind: 'wakeup', key: `wakeup:${conversationId}`, name: `Wake-up in ${conv.title ?? '(untitled)'}`,
      schedule: null, purpose: wake?.reason ? excerpt(wake.reason, PURPOSE_MAX) : null, task_id: null, run_id: wake ? String(wake.id) : null,
    };
  }
  // A run chat whose task row is gone: group by the title without its date suffix.
  const name = (conv.title ?? '(untitled)').replace(/\s+—\s+[A-Z][a-z]{2} \d{1,2}, \d{4}$/, '');
  return {
    kind: 'scheduled_task', key: `title:${name}`, name, schedule: null,
    purpose: turn?.text ? excerpt(turn.text, PURPOSE_MAX) : null, task_id: null, run_id: null,
  };
}

const CONTEXT_EXCERPT_MAX = 500;
const CONTEXT_EXCHANGES = 4;

export interface OpenDecision { decision_id: string; question: string | null; waiting_since: string }

/** Decisions in this chat still waiting on a human, with their questions. */
export function openDecisions(db: Database.Database, conversationId: string): OpenDecision[] {
  return (db.prepare(
    "SELECT id, proposal_json, created_at FROM bot_decisions WHERE conversation_id = ? AND state = 'needs_input' ORDER BY created_at, id LIMIT 10",
  ).all(conversationId) as { id: string; proposal_json: string | null; created_at: string }[]).map((d) => {
    const proposal = (parseJson(d.proposal_json) ?? {}) as { question?: unknown; review_summary?: { action_title?: unknown } };
    const question = typeof proposal.question === 'string' ? proposal.question
      : typeof proposal.review_summary?.action_title === 'string' ? proposal.review_summary.action_title : null;
    return { decision_id: d.id, question: question ? excerpt(question, 300) : null, waiting_since: d.created_at };
  });
}

/**
 * The background a reader needs to answer without opening the chat (Nick's
 * standing instruction, Dec 14, 2026): how the thread started, what was tried
 * recently and what is still open.
 */
export function threadContext(db: Database.Database, conversationId: string, check: CheckInfo | null = null) {
  const thread = getThread(db, conversationId);
  const opener = db.prepare(
    "SELECT excerpt, at, author FROM james_thread_messages WHERE conversation_id = ? AND direction = 'to_veneer' ORDER BY turn LIMIT 1",
  ).get(conversationId) as { excerpt: string; at: string; author: string } | undefined;
  const recent = threadMessages(db, conversationId, { limit: CONTEXT_EXCHANGES }).messages;
  const decisions = openDecisions(db, conversationId);
  return {
    how_we_got_here: {
      started_by: thread?.started_by ?? null,
      opened_at: opener?.at ?? null,
      opener: opener ? excerpt(opener.excerpt, CONTEXT_EXCERPT_MAX) : null,
      ...(check ? { check: { kind: check.kind, name: check.name, schedule: check.schedule, purpose: check.purpose } } : {}),
    },
    what_was_tried: recent.map((m) => ({ at: m.at, from: m.direction === 'from_veneer' ? 'veneer' : m.role, text: excerpt(m.text, CONTEXT_EXCERPT_MAX) })),
    still_open: {
      status: thread?.status ?? null,
      waiting_on_james_since: thread?.status === 'waiting_on_james' ? thread.question_since ?? null : null,
      decisions_needing_nick: decisions,
    },
  };
}
