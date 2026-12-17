import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ConversationWakeupRow } from '../db/db.js';

/**
 * Wake-up chains (build #1299, Dec 17 2026): no silent re-check loops.
 *
 * A chain is a run of schedule_wakeup calls where each wake turn reschedules
 * the same key, or the same reason, from inside its own wake turn. The
 * platform, not the prompt, decides whether each run changed anything:
 *
 * A run CHANGED when, after its wake was delivered, any of these happened:
 *  1. the chat made a mutating Veneer API call with a side effect (send_message,
 *     handoff, raise/update/withdraw a decision, a message draft or delivery,
 *     notify_james, surface_to_human, ask_user, a task created, an approved
 *     action confirmed, ...). Internal notes and housekeeping do not count:
 *     add_cs_ticket_note, wake-up scheduling, memory, skills, spare allowance.
 *  2. a task or ticket status was set to a value this chain had not seen.
 *  3. a human, James or another bot sent the chat a message (a non-wake turn,
 *     or a huddle / task / decision / message-thread delivery).
 *  4. the bot passed outcome "changed" with a change description that is not a
 *     repeat of its previous one (digits and punctuation ignored).
 * Otherwise the run is UNCHANGED. After UNCHANGED_LIMIT consecutive unchanged
 * runs the next schedule_wakeup is refused and James gets one escalation.
 */
export const UNCHANGED_LIMIT = 3;
export const CHAIN_STOPPED_ERROR = `wake-up chain stopped after ${UNCHANGED_LIMIT} unchanged runs; escalated to James`;

export interface WakeChainRow {
  id: string;
  conversation_id: string;
  wake_key: string;
  reason: string;
  reason_fingerprint: string;
  status: 'active' | 'stopped' | 'ended';
  runs: number;
  unchanged_runs: number;
  last_wakeup_id: string | null;
  last_counted_wakeup_id: string | null;
  last_run_at: string | null;
  last_change: string | null;
  last_outcome: string | null;
  who_must_act: string | null;
  status_signatures: string;
  stop_reason: 'unchanged_limit' | 'dead_chat' | null;
  stop_detail: string | null;
  stopped_at: string | null;
  escalation_status: 'pending' | 'sending' | 'sent' | 'failed' | null;
  escalation_push_id: number | null;
  escalation_error: string | null;
  escalation_text: string | null;
  escalated_at: string | null;
  created_at: string;
  updated_at: string;
}

type WakeRow = ConversationWakeupRow & { chain_id?: string | null };

// ── Side-effect signal ──────────────────────────────────────────────────────

/** Housekeeping and internal notes: never a change. Paths are relative to /api. */
const IGNORED_PATHS: RegExp[] = [
  /^\/conversations\/[^/]+\/wakeups(?:\/|$)/,
  /^\/conversations\/[^/]+\/wake-chains(?:\/|$)/,
  /^\/cs-tickets\/current\/notes$/,
  /^\/memory(?:\/|$)/,
  /^\/skills(?:\/|$)/,
  /^\/spare-allowance(?:\/|$)/,
  /^\/build-queue\/recover$/,
  /^\/search(?:\/|$)/,
  /^\/bots\/decisions\/[^/]+\/inspect/,
];
/** Status records: a change only when the value is new for the chain. */
const STATUS_PATHS: RegExp[] = [/^\/tasks\/current\/status$/, /^\/cs-tickets\/current\/status$/];

export type EffectClass = 'ignore' | 'effect' | 'status';

export function classifyEffect(method: string, path: string): EffectClass {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'ignore';
  if (IGNORED_PATHS.some((re) => re.test(path))) return 'ignore';
  if (STATUS_PATHS.some((re) => re.test(path))) return 'status';
  return 'effect';
}

let effectInserts = 0;
/** Records one successful mutating agent API call (path and status value only, never bodies). */
export function recordAgentEffect(
  db: Database.Database,
  input: { conversationId: string; method: string; path: string; status?: unknown; now?: Date },
): void {
  const kind = classifyEffect(input.method, input.path);
  if (kind === 'ignore') return;
  const detail = kind === 'status' && typeof input.status === 'string' ? input.status.slice(0, 60) : null;
  const at = (input.now ?? new Date()).toISOString();
  db.prepare('INSERT INTO agent_turn_effects (conversation_id, method, path, detail, at) VALUES (?, ?, ?, ?, ?)')
    .run(input.conversationId, input.method.toUpperCase(), input.path.slice(0, 300), detail, at);
  if (++effectInserts % 500 === 0) {
    db.prepare('DELETE FROM agent_turn_effects WHERE at < ?').run(new Date(Date.parse(at) - 30 * 86_400_000).toISOString());
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Same reason for the same case: ignore dates, times, counts and punctuation. */
export function reasonFingerprint(reason: string): string {
  const norm = reason
    .toLowerCase()
    .replace(/#?\d+/g, (m) => (m.length >= 6 ? m : ' ')) // keep order/ticket numbers, drop times and counts
    .replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g, ' ')
    .replace(/\b(am|pm|et|utc|today|tomorrow|morning|afternoon|evening|tonight|again|still)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 160);
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

function normalizeChange(text: string | null | undefined): string {
  return (text ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
}

function excerpt(text: string | null | undefined, max: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** Wake keys whose delivery is a message to the chat (a person or another bot), not a timer. */
const MESSAGE_WAKE = /^(?:huddle|bot-task|bot-decision|message-thread|team-room|result-reply|cs-ticket)[:-]/;

function getChain(db: Database.Database, id: string): WakeChainRow | undefined {
  return db.prepare('SELECT * FROM wake_chains WHERE id = ?').get(id) as WakeChainRow | undefined;
}

/** The wake-up that started the turn now running in this chat, if any. */
export function currentWakeOfTurn(db: Database.Database, conversationId: string): WakeRow | null {
  const turn = db
    .prepare("SELECT origin_json FROM pending_turns WHERE conversation_id = ? AND status = 'pending'")
    .get(conversationId) as { origin_json: string | null } | undefined;
  if (!turn?.origin_json) return null;
  let origin: { kind?: string; wakeupId?: string };
  try { origin = JSON.parse(turn.origin_json) as typeof origin; } catch { return null; }
  if (origin.kind !== 'wakeup' || typeof origin.wakeupId !== 'string') return null;
  return (db.prepare('SELECT * FROM conversation_wakeups WHERE id = ?').get(origin.wakeupId) as WakeRow | undefined) ?? null;
}

interface RunEvidence { changed: boolean; why: string[]; newSignatures: string[] }

function evaluateRun(
  db: Database.Database,
  chain: WakeChainRow,
  wake: WakeRow,
  conversationId: string,
  outcome: 'changed' | 'unchanged' | undefined,
  change: string | undefined,
): RunEvidence {
  const why: string[] = [];
  const since = wake.delivered_at ?? wake.scheduled_for;
  const ids = [...new Set([conversationId, chain.conversation_id])];
  const ph = ids.map(() => '?').join(',');
  const effects = db
    .prepare(`SELECT method, path, detail FROM agent_turn_effects WHERE conversation_id IN (${ph}) AND at >= ? ORDER BY id`)
    .all(...ids, since) as { method: string; path: string; detail: string | null }[];
  const known = new Set<string>(JSON.parse(chain.status_signatures || '[]') as string[]);
  const newSignatures: string[] = [];
  for (const e of effects) {
    const kind = classifyEffect(e.method, e.path);
    if (kind === 'effect') why.push(`effect ${e.method} ${e.path}`);
    else if (kind === 'status') {
      const sig = `${e.path}=${e.detail ?? ''}`;
      if (!known.has(sig)) { known.add(sig); newSignatures.push(sig); why.push(`status ${sig}`); }
    }
  }
  const lastRun = chain.last_run_at ?? chain.created_at;
  const messages = db
    .prepare(
      `SELECT COUNT(*) AS n FROM james_thread_messages
        WHERE conversation_id IN (${ph}) AND direction = 'to_veneer' AND at > ?
          AND COALESCE(via, '') NOT IN ('wakeup', 'automation', 'build_queue')`,
    )
    .get(...ids, lastRun) as { n: number };
  if (messages.n > 0) why.push(`${messages.n} new message(s) to the chat`);
  const delivered = db
    .prepare(
      `SELECT wake_key FROM conversation_wakeups
        WHERE conversation_id IN (${ph}) AND status = 'delivered' AND chain_id IS NULL AND delivered_at > ?`,
    )
    .all(...ids, lastRun) as { wake_key: string }[];
  const messageWakes = delivered.filter((w) => MESSAGE_WAKE.test(w.wake_key)).length;
  if (messageWakes > 0) why.push(`${messageWakes} bot or human delivery(ies) to the chat`);
  if (outcome === 'changed') {
    const now = normalizeChange(change);
    if (now && now !== normalizeChange(chain.last_change)) why.push(`bot reported: ${excerpt(change, 160)}`);
  }
  return { changed: why.length > 0, why, newSignatures };
}

// ── Scheduling decision ─────────────────────────────────────────────────────

export interface WakeScheduleInput {
  conversationId: string;
  key: string;
  reason: string;
  outcome?: 'changed' | 'unchanged';
  change?: string;
  whoMustAct?: string;
  now?: Date;
}

export type WakeScheduleDecision =
  | { ok: true; chain: WakeChainRow; continued: boolean; changed: boolean | null; why: string[] }
  | { ok: false; error: 'wake_chain_stopped'; message: string; chain: WakeChainRow; newlyStopped: boolean };

/**
 * Decide whether this schedule_wakeup may proceed. Continues the chain of the
 * wake that started the current turn when the key or the reason matches;
 * otherwise starts a new chain (any non-wake turn is a fresh start).
 */
export function evaluateWakeSchedule(db: Database.Database, input: WakeScheduleInput): WakeScheduleDecision {
  const now = (input.now ?? new Date()).toISOString();
  const fp = reasonFingerprint(input.reason);
  const who = input.whoMustAct?.trim() ? input.whoMustAct.trim().slice(0, 300) : null;
  return db.transaction((): WakeScheduleDecision => {
    const wake = currentWakeOfTurn(db, input.conversationId);
    const prior = wake?.chain_id ? getChain(db, wake.chain_id) : undefined;
    const sameCase = !!prior && (prior.wake_key === input.key || wake!.wake_key === input.key || prior.reason_fingerprint === fp);
    if (prior && sameCase && prior.status === 'stopped') {
      return { ok: false, error: 'wake_chain_stopped', message: CHAIN_STOPPED_ERROR, chain: prior, newlyStopped: false };
    }
    if (!prior || !sameCase || prior.status !== 'active') {
      // A fresh chain. An active chain for the same key here is superseded.
      db.prepare("UPDATE wake_chains SET status = 'ended', updated_at = ? WHERE conversation_id = ? AND wake_key = ? AND status = 'active'")
        .run(now, input.conversationId, input.key);
      const id = crypto.randomUUID();
      db.prepare(
        `INSERT INTO wake_chains (id, conversation_id, wake_key, reason, reason_fingerprint, who_must_act, last_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, input.conversationId, input.key, input.reason, fp, who, now, now, now);
      return { ok: true, chain: getChain(db, id)!, continued: false, changed: null, why: [] };
    }
    // Same run calling schedule_wakeup twice: count the run once.
    if (prior.last_counted_wakeup_id === wake!.id) {
      db.prepare('UPDATE wake_chains SET wake_key = ?, reason = ?, reason_fingerprint = ?, who_must_act = COALESCE(?, who_must_act), updated_at = ? WHERE id = ?')
        .run(input.key, input.reason, fp, who, now, prior.id);
      return { ok: true, chain: getChain(db, prior.id)!, continued: true, changed: null, why: [] };
    }
    const evidence = evaluateRun(db, prior, wake!, input.conversationId, input.outcome, input.change);
    const unchanged = evidence.changed ? 0 : prior.unchanged_runs + 1;
    const signatures = JSON.stringify([...(JSON.parse(prior.status_signatures || '[]') as string[]), ...evidence.newSignatures].slice(-50));
    db.prepare(
      `UPDATE wake_chains SET wake_key = ?, reason = ?, reason_fingerprint = ?, runs = runs + 1, unchanged_runs = ?,
         last_counted_wakeup_id = ?, last_run_at = ?, last_outcome = ?, last_change = COALESCE(?, last_change),
         who_must_act = COALESCE(?, who_must_act), status_signatures = ?, updated_at = ? WHERE id = ?`,
    ).run(
      input.key, input.reason, fp, unchanged, wake!.id, now, evidence.changed ? 'changed' : 'unchanged',
      input.outcome === 'changed' && input.change ? input.change.slice(0, 1000) : null, who, signatures, now, prior.id,
    );
    if (unchanged >= UNCHANGED_LIMIT) {
      const stopped = stopChain(db, prior.id, 'unchanged_limit', `${unchanged} consecutive runs with no change`, now);
      return { ok: false, error: 'wake_chain_stopped', message: CHAIN_STOPPED_ERROR, chain: stopped, newlyStopped: true };
    }
    return { ok: true, chain: getChain(db, prior.id)!, continued: true, changed: evidence.changed, why: evidence.why };
  })();
}

export function attachWakeToChain(db: Database.Database, chainId: string, wakeupId: string): void {
  db.transaction(() => {
    db.prepare('UPDATE conversation_wakeups SET chain_id = ? WHERE id = ?').run(chainId, wakeupId);
    db.prepare('UPDATE wake_chains SET last_wakeup_id = ?, updated_at = ? WHERE id = ?').run(wakeupId, new Date().toISOString(), chainId);
  })();
}

/** Pending wake-ups of a chain (to cancel when it stops). */
export function pendingChainWakeups(db: Database.Database, chainId: string): { id: string; conversation_id: string }[] {
  return db.prepare("SELECT id, conversation_id FROM conversation_wakeups WHERE chain_id = ? AND status = 'pending'").all(chainId) as {
    id: string; conversation_id: string;
  }[];
}

function stopChain(db: Database.Database, chainId: string, reason: 'unchanged_limit' | 'dead_chat', detail: string, now: string): WakeChainRow {
  const changed = db.prepare(
    `UPDATE wake_chains SET status = 'stopped', stop_reason = ?, stop_detail = ?, stopped_at = ?, updated_at = ?,
       escalation_status = CASE WHEN escalation_status IS NULL THEN 'pending' ELSE escalation_status END
     WHERE id = ? AND status = 'active'`,
  ).run(reason, detail, now, now, chainId).changes;
  const chain = getChain(db, chainId)!;
  if (changed) {
    db.prepare('UPDATE wake_chains SET escalation_text = ? WHERE id = ?').run(escalationText(db, chain, new Date(now)), chainId);
  }
  return getChain(db, chainId)!;
}

/**
 * Rule 4: a chain wake whose target chat is failed or usage-limited is not
 * delivered; the chain stops and James is told once.
 */
export function stopChainForDeadTarget(
  db: Database.Database,
  wake: WakeRow,
  target: { id: string; title: string | null },
  detail: string,
  now = new Date(),
): WakeChainRow | null {
  if (!wake.chain_id) return null;
  return db.transaction(() => {
    db.prepare("UPDATE conversation_wakeups SET status = 'cancelled', cancelled_at = datetime('now') WHERE id = ? AND status = 'pending'").run(wake.id);
    const label = target.title ? `"${target.title}" (${target.id})` : target.id;
    return stopChain(db, wake.chain_id!, 'dead_chat', `target chat ${label} is ${detail}`, now.toISOString());
  })();
}

/** Why a chat cannot take a polling wake: null when it is alive. */
export function deadChatDetail(db: Database.Database, conversationId: string, statusFailed: boolean): string | null {
  const failed = db
    .prepare("SELECT error FROM pending_turns WHERE conversation_id = ? AND status = 'failed'")
    .get(conversationId) as { error: string | null } | undefined;
  if (!failed && !statusFailed) return null;
  const error = failed?.error ?? '';
  return /usage limit|rate limit|quota|too many requests|\b429\b/i.test(error) ? 'usage-limited' : 'failed';
}

// ── Escalation ──────────────────────────────────────────────────────────────

function duration(ms: number): string {
  const h = Math.max(0, Math.round(ms / 3_600_000));
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  return `${Math.round(h / 24)} days`;
}

export function escalationText(db: Database.Database, chain: WakeChainRow, now = new Date()): string {
  const conv = db.prepare('SELECT title FROM conversations WHERE id = ?').get(chain.conversation_id) as { title: string | null } | undefined;
  const history = db
    .prepare(
      `SELECT MIN(created_at) AS first, COUNT(*) AS n FROM conversation_wakeups
        WHERE conversation_id = ? AND (wake_key = ? OR chain_id = ?) AND status = 'delivered'`,
    )
    .get(chain.conversation_id, chain.wake_key, chain.id) as { first: string | null; n: number };
  const firstRaw = history.first ?? chain.created_at;
  const firstMs = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(firstRaw) ? firstRaw : `${firstRaw.replace(' ', 'T')}Z`);
  const last = db
    .prepare(
      `SELECT excerpt FROM james_thread_messages WHERE conversation_id = ? AND direction = 'from_veneer'
        ORDER BY turn DESC LIMIT 1`,
    )
    .get(chain.conversation_id) as { excerpt: string } | undefined;
  const why = chain.stop_reason === 'dead_chat'
    ? `Wake-up chain stopped: ${chain.stop_detail ?? 'the target chat is failed'}, so it was no longer polled.`
    : `Wake-up chain stopped after ${UNCHANGED_LIMIT} runs in a row with no change; the bot's next re-check was refused.`;
  return [
    why,
    `Chat: ${conv?.title ?? '(untitled)'} (${chain.conversation_id})`,
    `Wake key: ${chain.wake_key}`,
    `Case: ${excerpt(chain.reason, 500)}`,
    `Looping: ${history.n} wake-up${history.n === 1 ? '' : 's'} with this key over ${duration(now.getTime() - (Number.isFinite(firstMs) ? firstMs : now.getTime()))} (since ${firstRaw.slice(0, 16).replace('T', ' ')} UTC); this chain ${chain.runs} run${chain.runs === 1 ? '' : 's'}, ${chain.unchanged_runs} unchanged.`,
    `Last result: ${last ? excerpt(last.excerpt, 600) : '(none recorded)'}`,
    `Who must act: ${chain.who_must_act ?? 'not stated by the bot'}`,
    'The chain restarts only when a person or bot messages that chat about the case, or the bot reports a real change.',
  ].join('\n');
}

export interface NoticeResult { ok: boolean; push_id: number | null; status: string; last_error: string | null }

/** Send each pending escalation exactly once (claimed before the send; an interrupted send is never repeated). */
export async function sendPendingEscalations(
  db: Database.Database,
  notice: (input: { conversationId: string; text: string; kind: string; data?: Record<string, unknown> }) => Promise<NoticeResult>,
  log: (message: string) => void = () => {},
): Promise<number> {
  const due = db.prepare("SELECT * FROM wake_chains WHERE escalation_status = 'pending' ORDER BY stopped_at LIMIT 20").all() as WakeChainRow[];
  let sent = 0;
  for (const chain of due) {
    const claimed = db.prepare("UPDATE wake_chains SET escalation_status = 'sending' WHERE id = ? AND escalation_status = 'pending'").run(chain.id).changes;
    if (!claimed) continue;
    const text = chain.escalation_text ?? escalationText(db, chain);
    try {
      const result = await notice({
        conversationId: chain.conversation_id,
        text,
        kind: 'wake_chain_stopped',
        data: {
          chain_id: chain.id, conversation_id: chain.conversation_id, wake_key: chain.wake_key, stop_reason: chain.stop_reason,
          runs: chain.runs, unchanged_runs: chain.unchanged_runs, who_must_act: chain.who_must_act,
        },
      });
      db.prepare('UPDATE wake_chains SET escalation_status = ?, escalation_push_id = ?, escalation_error = ?, escalated_at = ?, escalation_text = ? WHERE id = ?')
        .run(result.ok ? 'sent' : 'failed', result.push_id, result.ok ? result.last_error : result.status, new Date().toISOString(), text, chain.id);
      if (result.ok) sent += 1;
      log(`[wake-chain] escalated ${chain.id} conversation=${chain.conversation_id} push=${result.push_id ?? '-'} status=${result.status}`);
    } catch (err) {
      db.prepare("UPDATE wake_chains SET escalation_status = 'failed', escalation_error = ?, escalated_at = ? WHERE id = ?")
        .run((err as Error).message.slice(0, 500), new Date().toISOString(), chain.id);
      log(`[wake-chain] escalation failed ${chain.id}: ${(err as Error).message}`);
    }
  }
  return sent;
}

// ── Visibility ──────────────────────────────────────────────────────────────

export function chainView(chain: WakeChainRow) {
  return {
    id: chain.id,
    conversation_id: chain.conversation_id,
    wake_key: chain.wake_key,
    reason: chain.reason,
    status: chain.status,
    runs: chain.runs,
    unchanged_runs: chain.unchanged_runs,
    limit: UNCHANGED_LIMIT,
    runs_left: chain.status === 'active' ? Math.max(0, UNCHANGED_LIMIT - chain.unchanged_runs) : 0,
    last_outcome: chain.last_outcome,
    last_run_at: chain.last_run_at,
    who_must_act: chain.who_must_act,
    stop_reason: chain.stop_reason,
    stop_detail: chain.stop_detail,
    stopped_at: chain.stopped_at,
    escalation_status: chain.escalation_status,
    escalation_push_id: chain.escalation_push_id,
    created_at: chain.created_at,
  };
}

/** This chat's active chains (most at risk first) and its recently stopped ones. */
export function listChatChains(db: Database.Database, conversationId: string, now = new Date()) {
  const rows = db
    .prepare(
      `SELECT * FROM wake_chains WHERE conversation_id = ? AND (status = 'active' OR (status = 'stopped' AND stopped_at >= ?))
        ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, unchanged_runs DESC, updated_at DESC LIMIT 50`,
    )
    .all(conversationId, new Date(now.getTime() - 14 * 86_400_000).toISOString()) as WakeChainRow[];
  return rows.map(chainView);
}

/** Admin read-only list of stopped chains across every bot. */
export function listStoppedChains(db: Database.Database, limit = 100) {
  const rows = db
    .prepare(
      `SELECT w.*, c.title AS title FROM wake_chains w LEFT JOIN conversations c ON c.id = w.conversation_id
        WHERE w.status = 'stopped' ORDER BY w.stopped_at DESC LIMIT ?`,
    )
    .all(Math.min(Math.max(limit, 1), 500)) as (WakeChainRow & { title: string | null })[];
  return rows.map((row) => ({ ...chainView(row), title: row.title, escalation_text: row.escalation_text, escalation_error: row.escalation_error }));
}
