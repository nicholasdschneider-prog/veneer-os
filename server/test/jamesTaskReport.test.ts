import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { surfacedRows } from '../src/coordination/botLane.js';
import { getThread, stampMessage } from '../src/jamesLink/registry.js';
import { createJamesNotifyRouter } from '../src/jamesLink/notifyRoutes.js';
import { JamesLink } from '../src/jamesLink/service.js';

/** report_to_james from a flagged scheduled task's run chat (build #1439). Fake sender only. */
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const COPY = '261560a1-74fa-4d2b-a541-007f8e53fe9d';
let db: Database.Database;
let link: JamesLink;
let server: Server;
let base: string;
let clock = Date.parse('2027-01-06T15:00:00Z');
let n = 0;
let order: string[] = [];
const webhook = vi.fn();
const emails: string[] = [];
const posted: string[] = [];
const shown: { chat: string; message: string }[] = [];

const chat = (id: string, channel = 'web') => db.prepare(
  `INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, channel) VALUES (?, 1, 1, ?, 'claude', ?, ?)`,
).run(id, `Chat ${id}`, `${id}-native`, channel);
const task = (id: string, flag: number, opts: { enabled?: number; copy?: string | null } = {}) => db.prepare(
  `INSERT INTO scheduled_tasks (id, user_id, assistant_id, name, prompt, schedule_json, timezone, provider, enabled, report_to_james, report_copy_thread_id)
   VALUES (?, 1, 1, ?, 'check', '{"type":"cron","expression":"20 * * * *"}', 'America/New_York', 'claude', ?, ?, ?)`,
).run(id, `Task ${id}`, opts.enabled ?? 1, flag, opts.copy ?? null);
/** A fresh run chat, started `ageMs` ago, with its first turn live. */
function run(taskId: string, ageMs = 60_000) {
  n += 1;
  const id = `run-chat-${n}`;
  chat(id, 'automation');
  const started = new Date(clock - ageMs).toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(`INSERT INTO scheduled_task_runs (id, scheduled_task_id, conversation_id, scheduled_for, trigger, status, started_at) VALUES (?, ?, ?, ?, 'scheduled', 'running', ?)`)
    .run(`run-${n}`, taskId, id, `${started}-${n}`, started);
  turn(id);
  return id;
}
function turn(id: string, origin?: { kind: 'agent' | 'wakeup' | 'build_queue'; from: string; to: string }, text = 'This is the scheduled run of X') {
  n += 1;
  link.onEvent(id, { type: 'turn_started', turnId: `t-${n}`, role: 'user', text, at: new Date(clock).toISOString(), via: 'automation', origin });
  return `t-${n}`;
}
const report = async (agent: string, body: Record<string, unknown>, lane?: string) => {
  const res = await fetch(`${base}/report`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': agent, ...(lane ? { 'x-lane': lane } : {}) }, body: JSON.stringify({ category: 'failure', case_key: String(body.idempotency_key), ...body }) });
  return { http: res.status, ...(await res.json()) as Record<string, any> };
};
const posts = () => webhook.mock.calls.map((c) => JSON.parse(c[1].body));

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'owner@example.com', 'Owner', 'owner')").run();
  chat(COPY);
  task('flag', 1, { copy: COPY });
  task('nocopy', 1);
  task('plain', 0);
  task('paused', 1, { enabled: 0 });
  task('gone', 1, { copy: 'deleted-chat' });
  link = new JamesLink({
    db,
    getSecret: (name) => (name === 'JAMES_WEBHOOK_URL' ? 'https://grok.example.com/hook' : name === 'JAMES_WEBHOOK_KEY' ? 'hook-key' : null),
    fetch: webhook as unknown as typeof fetch,
    mailer: { async send(to, subject) { order.push('email'); emails.push(`${to} ${subject}`); return { messageId: 'm' }; }, async search() { return []; } },
    now: () => clock,
    publicOrigin: 'https://veneer.example.com',
    postToChat: async (id) => { posted.push(id); return {}; },
    statusOf: async () => 'idle',
    showNotice: (id, notice) => { order.push('copy'); shown.push({ chat: id, message: (notice as { message: string }).message }); },
    sleep: async () => undefined,
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.agentConversationId = req.get('x-agent');
    req.agentExecutionConversationId = req.get('x-lane') ?? req.get('x-agent');
    next();
  });
  app.use(createJamesNotifyRouter(() => link));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); db.close(); });
beforeEach(() => {
  clock += 11 * 60_000;
  order = [];
  emails.length = 0; posted.length = 0; shown.length = 0;
  webhook.mockReset();
  webhook.mockImplementation(async () => { order.push('webhook'); return new Response('{}', { status: 200 }); });
});

describe('report_to_james from a scheduled task run', () => {
  it('sends an urgent alert first, then a labelled copy, with no turn and no second push', async () => {
    const id = run('flag');
    const text = 'Checkout is down.\n\nOrder GF-1 paid but has no label.';
    const result = await report(id, { text, idempotency_key: 'gf-urgent-1', urgent_for_nick: 'order' });
    expect(result).toMatchObject({ ok: true, status: 'sent', replay: false, thread_id: id, copy: { thread_id: COPY, status: 'posted', error: null } });
    expect(order).toEqual(['webhook', 'copy']);
    expect(posts()[0]).toMatchObject({ urgent: true });
    expect(posts()[0].items).toEqual([expect.objectContaining({
      kind: 'routine_alert', urgent: true, urgent_for_nick: 'order', text,
      routine: { id: 'flag', name: 'Task flag', schedule: { type: 'cron', expression: '20 * * * *' }, timezone: 'America/New_York', kind: 'scheduled_task' },
    })]);
    expect(shown).toEqual([{ chat: COPY, message: expect.stringMatching(/^Digest from automation Task flag:\n\nCopy of an urgent \(order\) report to James.*Alert status: sent\.\n\nCheckout is down\.\n\nOrder GF-1/s) }]);
    expect(posted).toEqual([]);

    // The same key sends and copies nothing again; other text under it is refused.
    expect(await report(id, { text, idempotency_key: 'gf-urgent-1', urgent_for_nick: 'order' })).toMatchObject({ replay: true, push_id: result.push_id });
    expect((await report(id, { text: 'other', idempotency_key: 'gf-urgent-1' })).http).toBe(409);
    // The run's own final reply, and later ticks, push nothing more.
    const last = turn(id);
    link.onEvent(id, { type: 'text_final', turnId: last, markdown: 'Reported to James.', at: new Date(clock).toISOString() });
    link.onEvent(id, { type: 'turn_done', turnId: last, outcome: 'completed' });
    clock += 11 * 60_000;
    await link.flush();
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(surfacedRows(db, COPY)).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS c FROM james_push_events WHERE conversation_id = ?').get(COPY)).toEqual({ c: 0 });
    expect(await (await fetch(`${base}/gf-urgent-1`, { headers: { 'x-agent': id } })).json()).toMatchObject({ ok: true, status: 'sent' });
  });

  it('keeps what the copy thread was waiting on and its follow state', async () => {
    stampMessage(db, { conversationId: COPY, direction: 'to_veneer', author: 'james', via: 'james_api', sourceRef: 'j1', text: 'From James: status' }, clock);
    stampMessage(db, { conversationId: COPY, direction: 'from_veneer', author: 'veneer', via: 'agent', sourceRef: 'v1', text: 'Which route do you approve?' }, clock);
    const before = getThread(db, COPY)!;
    expect(before.status).toBe('waiting_on_james');
    await report(run('flag'), { text: 'Is checkout broken?', idempotency_key: 'gf-keep-1', urgent_for_nick: 'order' });
    expect(getThread(db, COPY)).toMatchObject({ status: before.status, followed: before.followed, question_since: before.question_since, turn: before.turn + 1 });
  });

  it('refuses unflagged, paused, old and unrelated chats with a reason', async () => {
    const tryIt = async (id: string, lane?: string) => report(id, { text: 'x', idempotency_key: `refused-${n += 1}`, urgent_for_nick: 'order' }, lane);
    expect(await tryIt(run('plain'))).toMatchObject({ http: 403, error: 'not_a_reporting_task', detail: expect.stringContaining('not set to report') });
    expect(await tryIt(run('paused'))).toMatchObject({ http: 403, detail: expect.stringContaining('paused') });
    const old = run('flag', 3 * 3_600_000 + 60_000);
    expect(await tryIt(old)).toMatchObject({ http: 403, detail: expect.stringContaining('more than 3 hours') });
    turn(old, { kind: 'wakeup', from: old, to: old });
    expect((await tryIt(old)).http).toBe(403);
    expect(await tryIt(COPY)).toMatchObject({ http: 403, error: 'not_a_reporting_routine' });
    const live = run('flag');
    expect((await tryIt(live, 'some-lane')).http).toBe(403);
    turn(live, { kind: 'agent', from: 'other', to: live }, 'tell James this');
    expect((await tryIt(live)).http).toBe(403);
    expect(webhook).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
  });

  it('accepts a wake-up or queued build inside the run chat', async () => {
    const id = run('nocopy', 3_600_000);
    turn(id, { kind: 'wakeup', from: id, to: id });
    const first = await report(id, { text: 'Still broken', idempotency_key: 'gf-wake-1', urgent_for_nick: 'order' });
    expect(first).toMatchObject({ ok: true, status: 'sent' });
    expect(first).not.toHaveProperty('copy');
    turn(id, { kind: 'build_queue', from: 'Build queue', to: id });
    expect(await report(id, { text: 'Fix failed', idempotency_key: 'gf-build-1', urgent_for_nick: 'order' })).toMatchObject({ ok: true, status: 'sent' });
  });

  it('emails at once when the webhook fails, before the copy', async () => {
    webhook.mockImplementation(async () => { order.push('webhook'); return new Response('no', { status: 500 }); });
    const result = await report(run('flag'), { text: 'Webhook is down too', idempotency_key: 'gf-email-1', urgent_for_nick: 'outage' });
    expect(result).toMatchObject({ ok: true, status: 'emailed', copy: { status: 'posted' } });
    expect(emails).toHaveLength(1);
    expect(order.at(-1)).toBe('copy');
    expect(order.at(-2)).toBe('email');
  });

  it('still counts the alert as sent when the copy fails', async () => {
    const result = await report(run('gone'), { text: 'No label', idempotency_key: 'gf-gone-1', urgent_for_nick: 'order' });
    expect(result).toMatchObject({ ok: true, status: 'sent', last_error: null, copy: { thread_id: 'deleted-chat', status: 'failed', error: expect.any(String) } });
    expect(webhook).toHaveBeenCalledTimes(1);
  });
});
