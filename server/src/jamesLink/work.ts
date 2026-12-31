import type Database from 'better-sqlite3';
import { decisionBrief } from '../brockRelay/relay.js';
import type { Decision } from '../bots/service.js';
import { excerpt, iso } from './registry.js';
import type { OutcomeRow } from './outcomes.js';
import { listPromises } from './followThrough.js';

/**
 * The one record of work per real conversation, and James's agenda over it
 * (build #1505). Everything here is SQL over fields a bot, James or the server
 * wrote, or over hard facts such as a pending wake-up. No model turn, no
 * reading of prose.
 */
export const WORK_STATES = ['working', 'waiting_outside', 'waiting_james', 'waiting_nick', 'finished'] as const;
export type WorkState = (typeof WORK_STATES)[number];
export const DEFAULT_DUE_MS = 24 * 3_600_000;
const NEXT_MAX = 300;

/** A conversation a person reads: not a coordination, lane, task or helper chat, and not an automation run. */
const REAL = "c.archived = 0 AND c.side_chat_of IS NULL AND c.channel <> 'automation'";
/** A registered bot's standing chat is a permanent desk, not one piece of work. */
const STANDING = 'EXISTS (SELECT 1 FROM bot_registrations r WHERE r.conversation_id = c.id AND r.active = 1)';
/** Something is set to happen, or a person has been asked, whether or not a bot wrote it down. */
const HARD_NEXT = `(EXISTS (SELECT 1 FROM conversation_wakeups w WHERE w.conversation_id = c.id AND w.status = 'pending')
  OR EXISTS (SELECT 1 FROM build_queue b WHERE b.conversation_id = c.id AND b.status IN ('queued', 'running', 'failed', 'stopped'))
  OR EXISTS (SELECT 1 FROM pending_turns p WHERE p.conversation_id = c.id AND p.status = 'pending')
  OR EXISTS (SELECT 1 FROM queued_messages q WHERE q.conversation_id = c.id)
  OR EXISTS (SELECT 1 FROM questions q WHERE q.conversation_id = c.id AND q.status = 'pending')
  OR EXISTS (SELECT 1 FROM bot_decisions d WHERE d.conversation_id = c.id AND d.state IN ('needs_input', 'action_pending', 'running', 'blocked')))`;
const FROM = 'FROM james_threads t JOIN conversations c ON c.id = t.conversation_id';
export const NO_NEXT_STEP = `${REAL} AND NOT ${STANDING} AND t.work_state IS NULL AND t.status <> 'done' AND NOT ${HARD_NEXT}`;

export interface WorkRow {
  work_state: WorkState | null; work_owner: 'veneer' | 'james' | 'nick'; next_action: string | null; due_at: string | null; done_when: string | null;
  work_since: string | null; work_by: string | null; work_question: string | null; work_answer: string | null; work_nick_message: string | null;
}

const isTracked = (db: Database.Database, id: string) => !!db.prepare(`SELECT 1 FROM conversations c WHERE c.id = ? AND ${REAL} AND NOT ${STANDING}`).get(id);
const line = (text: string) => excerpt(text.replace(/\s+/g, ' '), NEXT_MAX);

export function setWork(db: Database.Database, id: string, patch: Partial<WorkRow> & { work_state: WorkState | null }, by: string, nowMs: number) {
  const before = db.prepare('SELECT work_state FROM james_threads WHERE conversation_id = ?').get(id) as { work_state: WorkState | null } | undefined;
  if (!before) return;
  const next = {
    next_action: null, due_at: null, work_question: null, work_answer: null, work_nick_message: null, ...patch,
    work_by: patch.work_state ? by : null,
    ...(patch.work_state === before.work_state && patch.work_state ? {} : { work_since: patch.work_state ? iso(nowMs) : null }),
  } as Record<string, unknown>;
  const keys = Object.keys(next);
  db.prepare(`UPDATE james_threads SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE conversation_id = @id`).run({ ...next, id });
}

/** A message arrived: answering it is the next step. A wake-up or build continues what was already recorded. */
export function workStarted(db: Database.Database, id: string, from: 'James' | 'a person' | 'bot', nowMs: number) {
  if (from === 'bot' || !isTracked(db, id)) return;
  setWork(db, id, { work_state: 'working', next_action: `Answer the latest message from ${from}`, due_at: iso(nowMs + DEFAULT_DUE_MS) }, 'server', nowMs);
}

const wakeTime = (value: string) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);

/** What is already set to happen in this chat. */
export function hardNext(db: Database.Database, id: string, nowMs: number): { next_action: string; due_at: string } | null {
  const wake = db.prepare("SELECT reason, scheduled_for FROM conversation_wakeups WHERE conversation_id = ? AND status = 'pending' ORDER BY datetime(scheduled_for) LIMIT 1").get(id) as { reason: string; scheduled_for: string } | undefined;
  // An hour of grace: a due check is late only when it did not run.
  if (wake) return { next_action: line(`Scheduled check: ${wake.reason}`), due_at: iso(Math.max(wakeTime(wake.scheduled_for), nowMs) + 3_600_000) };
  const build = db.prepare("SELECT id, title FROM build_queue WHERE conversation_id = ? AND status = 'queued' ORDER BY id LIMIT 1").get(id) as { id: number; title: string } | undefined;
  return build ? { next_action: line(`Build #${build.id}: ${build.title}`), due_at: iso(nowMs + DEFAULT_DUE_MS) } : null;
}

/** The turn ended: the bot's mark decides; without one only hard facts count, and with neither the chat has no next step. */
export function workEnded(db: Database.Database, id: string, mark: OutcomeRow | null, nowMs: number) {
  if (!isTracked(db, id)) return;
  const kept = mark?.done_when ? { done_when: mark.done_when } : {};
  const hard = hardNext(db, id, nowMs);
  if (!mark) { setWork(db, id, hard ? { work_state: 'working', ...hard } : { work_state: null }, 'server', nowMs); return; }
  const due_at = mark.due_at ?? iso(nowMs + DEFAULT_DUE_MS);
  if (mark.outcome === 'finished') {
    setWork(db, id, { work_state: 'finished', work_nick_message: mark.nick_message, ...kept }, 'bot', nowMs);
    // James closes the threads he started; the others close themselves and archive after 7 quiet days.
    db.prepare("UPDATE james_threads SET status = 'done', done_at = ?, question_since = NULL WHERE conversation_id = ? AND started_by <> 'james' AND followed = 0 AND status <> 'archived'").run(iso(nowMs), id);
  } else if (mark.outcome === 'needs_nick' || mark.outcome === 'needs_james') {
    const nick = mark.outcome === 'needs_nick';
    setWork(db, id, {
      work_state: nick ? 'waiting_nick' : 'waiting_james', next_action: mark.next_action ?? (nick ? 'Get Nick\'s answer' : 'James answers'), due_at,
      work_question: mark.question, work_answer: mark.recommended_answer, work_nick_message: mark.nick_message, ...kept,
    }, 'bot', nowMs);
  } else {
    setWork(db, id, {
      work_state: mark.waiting_on === 'outside' ? 'waiting_outside' : 'working', next_action: mark.next_action ?? hard?.next_action ?? null,
      due_at: mark.due_at ?? hard?.due_at ?? due_at, ...kept,
    }, 'bot', nowMs);
  }
}

export interface Backlog {
  real_conversations: { open: number; standing_bots: number; no_next_step: number; overdue: number; stale_14_days: number };
  background_chats: number;
  tasks_untouched_7_days: number;
}
/** The two numbers that must shrink, kept apart. */
export function backlog(db: Database.Database, nowMs: number): Backlog {
  const n = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
  return {
    real_conversations: {
      open: n(`SELECT COUNT(*) AS n ${FROM} WHERE ${REAL}`),
      standing_bots: n(`SELECT COUNT(*) AS n ${FROM} WHERE ${REAL} AND ${STANDING}`),
      no_next_step: n(`SELECT COUNT(*) AS n ${FROM} WHERE ${NO_NEXT_STEP}`),
      overdue: n(`SELECT COUNT(*) AS n ${FROM} WHERE ${REAL} AND NOT ${STANDING} AND t.work_state <> 'finished' AND t.due_at < ?`, iso(nowMs)),
      stale_14_days: n(`SELECT COUNT(*) AS n ${FROM} WHERE ${NO_NEXT_STEP} AND c.last_active_at < datetime(?, '-14 days')`, iso(nowMs)),
    },
    background_chats: n("SELECT COUNT(*) AS n FROM conversations c WHERE c.archived = 0 AND (c.side_chat_of IS NOT NULL OR c.channel = 'automation')"),
    tasks_untouched_7_days: n("SELECT COUNT(*) AS n FROM bot_tasks WHERE status <> 'done' AND updated_at < datetime(?, '-7 days')", iso(nowMs)),
  };
}

export function workView(t: WorkRow) {
  return { state: t.work_state, owner: t.work_owner, next_action: t.next_action, due_at: t.due_at, done_when: t.done_when, since: t.work_since, set_by: t.work_by };
}

type AgendaThread = WorkRow & { conversation_id: string; title: string | null; started_by: string; followed: number; turn: number; last_activity: string };

/** Only what needs James now. Acked items stay away until they change or their time is up. */
export const AGENDA_PAGE = 20;
export function agenda(db: Database.Database, nowMs: number, api: string, page: { limit?: number; offset?: number; reason?: string } = {}) {
  const now = iso(nowMs);
  const acked = new Set((db.prepare('SELECT item_id FROM james_agenda_acks WHERE until > ?').all(now) as { item_id: string }[]).map((r) => r.item_id));
  const items: Array<Record<string, unknown> & { id: string; rank: number; due_at: string | null }> = [];
  const post = (url: string, body: Record<string, unknown>) => ({ method: 'POST', url: `${api}${url}`, body });
  const threads = db.prepare(
    `SELECT t.*, c.title ${FROM} WHERE ${REAL} AND NOT ${STANDING}
        AND (t.work_state IN ('waiting_james', 'waiting_nick') OR (t.work_state = 'finished' AND (t.started_by = 'james' OR t.followed = 1))
          OR (t.work_state IN ('working', 'waiting_outside') AND t.due_at < ?))`,
  ).all(now) as AgendaThread[];
  for (const t of threads) {
    const late = t.work_state === 'working' || t.work_state === 'waiting_outside';
    const reason = late ? 'overdue' : t.work_state === 'finished' ? 'finished' : t.work_state === 'waiting_nick' ? 'needs_nick' : 'needs_james';
    const reply = post(`/threads/${t.conversation_id}/reply`, { expected_turn: t.turn, text: reason === 'needs_nick' ? '<Nick\'s exact words>' : '<your message>' });
    const message = t.work_nick_message ?? (t.work_state === 'waiting_nick' && t.work_question ? `${t.work_question}${t.work_answer ? `\n\nRecommended: ${t.work_answer}` : ''}` : null);
    items.push({
      id: `thread:${t.conversation_id}:${t.turn}:${reason}${late ? `:${t.due_at}` : ''}`, rank: { needs_nick: 1, needs_james: 2, overdue: 3, finished: 4 }[reason], reason,
      thread_id: t.conversation_id, title: t.title ?? '(untitled)', started_by: t.started_by, ...workView(t), due_at: t.due_at,
      question: t.work_question, recommended_answer: t.work_answer, nick_handoff: message,
      act: reason === 'finished' ? (message ? [post('/agenda/ack', { item_id: '<id>', note: '<the message id you sent Nick>' }), post(`/threads/${t.conversation_id}/close`, {})] : [post(`/threads/${t.conversation_id}/close`, {}), reply])
        : late ? [reply, post(`/threads/${t.conversation_id}/work`, { due_at: '<new time>', next_action: '<optional>' })] : [reply],
    });
  }
  const cards = db.prepare(
    `SELECT d.* FROM bot_decisions d JOIN conversations c ON c.id = d.conversation_id
      WHERE d.state = 'needs_input' AND d.stale_json IS NULL AND c.archived = 0 AND d.assignee_id IN (SELECT id FROM users WHERE role = 'owner') ORDER BY d.created_at LIMIT 100`,
  ).all() as Decision[];
  for (const d of cards) {
    let brief: ReturnType<typeof decisionBrief>;
    try { brief = decisionBrief(db, d); } catch { continue; }
    const pick = brief.options.find((o) => o.recommended);
    const answer = pick?.label ?? brief.recommendation ?? null;
    items.push({
      id: `card:${d.id}:${d.version}`, rank: 0, reason: 'needs_nick', decision_id: d.id, thread_id: d.conversation_id, title: brief.title ?? line(brief.question), bot: brief.bot?.name ?? null,
      state: 'waiting_nick', due_at: brief.deadline, question: brief.question, recommended_answer: answer, options: brief.options.map((o) => ({ id: o.id, label: o.label })),
      nick_handoff: `${brief.question}${answer ? `\n\nRecommended: ${answer}` : ''}`,
      act: [post(`/decisions/${d.id}/answer`, { expected_version: d.version, choice_id: '<option id, or send text instead>', nick_quote: '<Nick\'s exact words>' })],
    });
  }
  const tasks = db.prepare(
    `SELECT k.id, k.title, k.status, k.status_line, k.requested_by, k.due_at, k.updated_at, k.owner_conversation_id, r.name AS bot FROM bot_tasks k LEFT JOIN bot_registrations r ON r.conversation_id = k.owner_conversation_id
      WHERE k.status <> 'done' AND k.requested_by IN ('nick', 'james') AND k.due_at < ? ORDER BY k.due_at LIMIT 100`,
  ).all(now) as Array<{ id: string; title: string; status: string; status_line: string; requested_by: string; due_at: string; updated_at: string; owner_conversation_id: string; bot: string | null }>;
  for (const k of tasks) {
    items.push({
      id: `task:${k.id}:${k.due_at}`, rank: 3, reason: 'overdue', task_id: k.id, thread_id: k.owner_conversation_id, title: k.title, bot: k.bot, requested_by: k.requested_by,
      state: k.status, next_action: k.status_line, due_at: k.due_at, act: k.bot ? [post(`/bots/${encodeURIComponent(k.bot)}/message`, { text: `<ask about the task "${k.title}">` })] : [],
    });
  }
  for (const p of listPromises(db, ['ready'])) {
    items.push({
      id: `promise:${p.id}:${p.ready_at}`, rank: -1, reason: 'promise_ready', promise_id: p.id, thread_id: p.conversation_id, title: p.deliverable, state: p.state, due_at: p.due_at,
      nick_handoff: p.message, attachments: (JSON.parse(p.attachments_json) as { path: string; label: string | null }[]).map((f) => ({ label: f.label, url: `${api}/threads/${p.conversation_id}/files?path=${encodeURIComponent(f.path)}` })),
      act: [post(`/promises/${p.id}/delivered`, { message_id: '<the id of the message you sent>' })],
    });
  }
  const open = items.filter((i) => !acked.has(i.id)).sort((a, b) => a.rank - b.rank || String(a.due_at ?? '9').localeCompare(String(b.due_at ?? '9')));
  const wanted = page.reason ? open.filter((i) => i.reason === page.reason) : open;
  const from = page.offset ?? 0;
  const shown = wanted.slice(from, from + (page.limit ?? AGENDA_PAGE));
  const by_reason: Record<string, number> = {};
  for (const i of open) by_reason[String(i.reason)] = (by_reason[String(i.reason)] ?? 0) + 1;
  return {
    as_of: now, total: wanted.length, by_reason, next_offset: from + shown.length < wanted.length ? from + shown.length : null, acked: items.length - open.length,
    items: shown.map(({ rank: _rank, ...item }) => ({ ...item, ack: post('/agenda/ack', { item_id: item.id, hours: 24 }) })),
    backlog: backlog(db, nowMs),
  };
}

export function ackAgenda(db: Database.Database, itemId: string, hours: number, note: string | null, nowMs: number) {
  const until = iso(nowMs + hours * 3_600_000);
  db.prepare('DELETE FROM james_agenda_acks WHERE until < ?').run(iso(nowMs - 7 * 24 * 3_600_000));
  db.prepare('INSERT INTO james_agenda_acks (item_id, until, note, acked_at) VALUES (?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET until = excluded.until, note = COALESCE(excluded.note, note), acked_at = excluded.acked_at')
    .run(itemId, until, note, iso(nowMs));
  return { item_id: itemId, until };
}
