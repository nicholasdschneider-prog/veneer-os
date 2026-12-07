import type Database from 'better-sqlite3';
import { getState, setState } from '../jamesLink/registry.js';
import { BROCK_KEYS, type GetSecret } from './relay.js';

/**
 * Brock relay health (docs/brock-relay.md): James owns the relay's health, so
 * failures are pushed to him through the James link as a message in the relay
 * thread, which then waits on him.
 *
 * - One alert per outage: an event still undelivered after the 10-minute retry
 *   (3 attempts), or an event dropped. A follow-up when delivery recovers.
 * - A daily check at 9 AM ET: undelivered events older than 30 minutes, or the
 *   relay not live. Quiet when healthy.
 *
 * State lives in james_link_state, so a restart never repeats an alert.
 */
export const ALERT_THREAD_KEY = 'BROCK_RELAY_ALERT_THREAD_ID';
export const DEFAULT_ALERT_THREAD = '8dea5b0f-91a4-4e6e-badf-631f8a06ec23';
const OUTAGE_KEY = 'brock_relay_outage';
const DEAD_SEEN_KEY = 'brock_relay_dead_seen';
const DAILY_KEY = 'brock_relay_daily_check';
/** Attempts at 0, +30 s, +2 min, then the retry 10 minutes later: alert only when that one fails too (about 12.5 min). */
export const ALERT_AFTER_ATTEMPTS = 4;
const STALE_MS = 30 * 60_000;
const DAILY_HOUR_ET = 9;

export type Notify = (input: { conversationId: string; text: string; kind: string; data?: Record<string, unknown> }) =>
  Promise<{ ok: boolean; push_id: number | null; status: string; last_error: string | null }>;
interface OutboxRow { id: number; event_type: string; decision_id: string; version: number; status: string; attempts: number; last_error: string | null; created_at: string; next_attempt_at: string }
interface Outage { event_id: number; since: string; alerted_push_id: number | null }

export interface AlertFacts {
  test?: boolean;
  kind: 'undelivered' | 'dropped';
  event_id: string; card_id: string; event_type: string; card_version: number;
  attempts: number; last_error: string | null; queued_behind: number; first_queued_at: string;
}

export function alertText(f: AlertFacts): string {
  const head = f.test ? 'TEST ONLY (forced, no real card or delivery affected): ' : '';
  const what = f.kind === 'dropped'
    ? `Brock relay DROPPED event ${f.event_id} after ${f.attempts} attempt(s), so Brock never received it.`
    : `Brock relay delivery is failing: event ${f.event_id} is still undelivered after ${f.attempts} attempts, including the 10-minute retry.`;
  return [
    `${head}${what}`,
    `Event: ${f.event_type} for card ${f.card_id} v${f.card_version}, queued ${f.first_queued_at}.`,
    `Last error: ${f.last_error ?? 'unknown'}.`,
    `Events queued behind it: ${f.queued_behind}.`,
    f.kind === 'dropped'
      ? 'Brock can resync from GET /api/james/brock/cards (the cards open now).'
      : 'Veneer keeps retrying in order (30 min, 2 h, 6 h, then every 12 h, up to 12 attempts).',
    'This is the only alert for this outage; you will get one more message when delivery recovers.',
  ].join('\n');
}

const etParts = (ms: number) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
};

export function createRelayHealth(deps: { db: Database.Database; getSecret: GetSecret; notify: Notify; now: () => number; log: (m: string) => void }) {
  const { db } = deps;
  const thread = () => deps.getSecret(ALERT_THREAD_KEY) ?? DEFAULT_ALERT_THREAD;
  const queuedBehind = (id: number) => (db.prepare("SELECT COUNT(*) n FROM brock_relay_outbox WHERE status='pending' AND id>?").get(id) as { n: number }).n;
  const facts = (e: OutboxRow, kind: AlertFacts['kind']): AlertFacts => ({
    kind, event_id: `veneer-brock-evt-${e.id}`, card_id: e.decision_id, event_type: e.event_type, card_version: e.version,
    attempts: e.attempts, last_error: e.last_error, queued_behind: queuedBehind(e.id), first_queued_at: e.created_at,
  });
  const outage = (): Outage | null => { const v = getState(db, OUTAGE_KEY); return v ? JSON.parse(v) as Outage : null; };

  async function send(kind: string, text: string, data: Record<string, unknown>) {
    const result = await deps.notify({ conversationId: thread(), text, kind, data });
    deps.log(`[brock-relay] health ${kind} pushed to James (push ${result.push_id ?? 'none'}, ${result.status})`);
    return result;
  }

  /** After each dispatch pass: alert once when an outage starts, once when it ends. */
  async function check() {
    const current = outage();
    const lastDead = Number(getState(db, DEAD_SEEN_KEY) ?? 0);
    const dead = db.prepare("SELECT * FROM brock_relay_outbox WHERE status='dead' AND id>? ORDER BY id").all(lastDead) as OutboxRow[];
    if (dead.length) setState(db, DEAD_SEEN_KEY, String(dead.at(-1)!.id));
    const failing = db.prepare("SELECT * FROM brock_relay_outbox WHERE status='pending' AND attempts>=? ORDER BY id LIMIT 1").get(ALERT_AFTER_ATTEMPTS) as OutboxRow | undefined;
    if (!current) {
      const e = dead[0] ?? failing;
      if (!e) return;
      const f = facts(e, dead[0] ? 'dropped' : 'undelivered');
      // Claim the outage before the push, so a crash or restart never sends it twice.
      const since = new Date(deps.now()).toISOString();
      setState(db, OUTAGE_KEY, JSON.stringify({ event_id: e.id, since, alerted_push_id: null } satisfies Outage));
      let r: Awaited<ReturnType<Notify>>;
      // The James link itself was unavailable: release the claim so the next pass tries again.
      try { r = await send('brock_relay_alert', alertText(f), { ...f }); } catch (err) { setState(db, OUTAGE_KEY, null); setState(db, DEAD_SEEN_KEY, lastDead ? String(lastDead) : null); throw err; }
      setState(db, OUTAGE_KEY, JSON.stringify({ event_id: e.id, since, alerted_push_id: r.push_id } satisfies Outage));
      return;
    }
    // Recovered: something was delivered after the outage began and nothing is still failing.
    const stillFailing = db.prepare("SELECT 1 FROM brock_relay_outbox WHERE status='pending' AND last_error IS NOT NULL LIMIT 1").get();
    const delivered = db.prepare("SELECT id, sent_at FROM brock_relay_outbox WHERE status='sent' AND sent_at>? ORDER BY id LIMIT 1").get(current.since) as { id: number; sent_at: string } | undefined;
    if (stillFailing || !delivered) return;
    setState(db, OUTAGE_KEY, null);
    const pending = (db.prepare("SELECT COUNT(*) n FROM brock_relay_outbox WHERE status='pending'").get() as { n: number }).n;
    await send('brock_relay_recovered',
      `Brock relay delivery recovered: event veneer-brock-evt-${delivered.id} was delivered at ${delivered.sent_at}. The outage began ${current.since} (alert was about veneer-brock-evt-${current.event_id}). Events still queued: ${pending}.`,
      { kind: 'recovered', outage_since: current.since, alerted_event_id: `veneer-brock-evt-${current.event_id}`, recovered_event_id: `veneer-brock-evt-${delivered.id}`, recovered_at: delivered.sent_at, queued: pending });
  }

  /** Once a day from 9 AM ET: stale undelivered events or the relay not live. Quiet when healthy. */
  async function daily() {
    const { date, hour } = etParts(deps.now());
    if (hour < DAILY_HOUR_ET || getState(db, DAILY_KEY) === date) return;
    setState(db, DAILY_KEY, date);
    const mode = (deps.getSecret(BROCK_KEYS.mode) ?? 'off').toLowerCase();
    const cutoff = new Date(deps.now() - STALE_MS).toISOString();
    const stale = db.prepare("SELECT * FROM brock_relay_outbox WHERE status='pending' AND created_at<? ORDER BY id").all(cutoff) as OutboxRow[];
    const problems: string[] = [];
    if (mode !== 'live') problems.push(`BROCK_RELAY_MODE is "${mode}", not live, so Tess's cards are not reaching Brock.`);
    if (stale.length) problems.push(`${stale.length} event(s) undelivered for over 30 minutes; oldest veneer-brock-evt-${stale[0]!.id} (${stale[0]!.event_type}, card ${stale[0]!.decision_id}) queued ${stale[0]!.created_at}, ${stale[0]!.attempts} attempt(s), last error: ${stale[0]!.last_error ?? 'none yet'}.`);
    if (!problems.length) return;
    await send('brock_relay_daily_check', `Brock relay daily check (${date}): needs attention.\n${problems.join('\n')}`,
      { kind: 'daily_check', date, mode, stale_events: stale.length, oldest_event_id: stale[0] ? `veneer-brock-evt-${stale[0].id}` : null });
  }

  /** The exact alert, clearly marked TEST, sent through the same push path; touches no outbox row or outage state. */
  async function testAlert() {
    const f: AlertFacts = {
      test: true, kind: 'undelivered', event_id: 'veneer-brock-evt-TEST', card_id: '00000000-0000-4000-8000-000000000000', event_type: 'card.raised',
      card_version: 1, attempts: ALERT_AFTER_ATTEMPTS, last_error: 'HTTP 503: forced test failure', queued_behind: 0, first_queued_at: new Date(deps.now()).toISOString(),
    };
    const text = alertText(f);
    const r = await send('brock_relay_alert_test', text, { ...f });
    return { ...r, text, data: f };
  }

  return { check, daily, testAlert, outage };
}
export type RelayHealth = ReturnType<typeof createRelayHealth>;
