import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveBackgroundChats, cleanupCounts, cleanupEnabled } from '../src/conversations/backgroundCleanup.js';
import { migrate } from '../src/db/migrate.js';
import { jamesThreadNote } from '../src/jamesLink/outcomes.js';
import { getThread } from '../src/jamesLink/registry.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { JamesLink } from '../src/jamesLink/service.js';
import { setWork } from '../src/jamesLink/work.js';

/** Build #1505 steps 3 and 4: promises, stall timers and the background cleanup. */
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const cid = (n: number) => `15053000-0000-4000-8000-00000000000${n}`;
const [J, N, BOT] = [cid(1), cid(2), cid(3)] as const;
const MIN = 60_000;
let db: Database.Database;
let clock = Date.parse('2027-01-05T15:00:00Z'); // 10 AM ET
let link: JamesLink;
let server: Server;
let base: string;
let dir: string;
let n = 0;
const posted: string[] = [];
const webhook = vi.fn();
const items = () => webhook.mock.calls.flatMap((c) => JSON.parse(c[1].body).items ?? []);
const at = (ms: number) => new Date(ms).toISOString();
const wakes = (id: string) => (db.prepare("SELECT wake_key, reason FROM conversation_wakeups WHERE conversation_id = ? AND status = 'pending'").all(id) as { wake_key: string; reason: string }[]);
const api = async (method: string, p: string, body?: unknown) => {
  const res = await fetch(`${base}/api/james${p}`, { method, headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { http: res.status, ...(await res.json() as Record<string, any>) };
};
function begin(c: string) {
  n += 1;
  link.onEvent(c, { type: 'turn_started', turnId: `t${n}`, role: 'user', text: 'go on', at: at(clock), via: 'web', origin: { kind: 'wakeup', from: c, to: c } } as never);
  return `t${n}`;
}
async function end(c: string, turnId: string, markdown = 'Report.') {
  link.onEvent(c, { type: 'text_final', turnId, markdown, at: at(clock) } as never);
  link.onEvent(c, { type: 'turn_done', turnId, outcome: 'completed' } as never);
  await link.flush();
}
const mark = (c: string, input: Record<string, unknown>) => link.markUpdate({ conversationId: c, ...input } as never);
const later = async (minutes: number) => { clock += minutes * MIN; await link.tick(); };

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'james-ft-'));
  fs.writeFileSync(path.join(dir, 'mock.png'), 'png');
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'o@example.com', 'Owner', 'owner')").run();
  for (const [id, title] of [[J, 'James work'], [N, 'Nick work'], [BOT, 'Tess']]) db.prepare("INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id) VALUES (?, 1, 1, ?, 'claude', ?)").run(id, title, `${id}n`);
  db.prepare("INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, 'Tess', 1)").run(BOT);
  link = new JamesLink({
    db, getSecret: (name) => ({ JAMES_WEBHOOK_URL: 'https://g.example.com/h', JAMES_WEBHOOK_KEY: 'h' } as Record<string, string>)[name] ?? null,
    fetch: webhook as never, mailer: { async send() { return { messageId: 'm' }; }, async search() { return []; } },
    now: () => clock, publicOrigin: 'https://v.example.com', postToChat: async (_id, text) => { posted.push(text); return {}; }, statusOf: async () => 'idle', sleep: async () => undefined,
    fileInfo: (file) => (fs.existsSync(file) ? { name: path.basename(file), size: 3 } : null), fileRefusal: async () => null,
  });
  await link.tick();
  db.prepare("UPDATE james_threads SET started_by = 'james', followed = 1 WHERE conversation_id = ?").run(J);
  db.prepare("UPDATE james_threads SET started_by = 'nick' WHERE conversation_id = ?").run(N);
  const app = express();
  app.use('/api/james', createJamesRouter(db, link, () => 'k'));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  clock = Math.ceil((clock + 24 * 60 * MIN) / (24 * 60 * MIN)) * 24 * 60 * MIN + 15 * 60 * MIN; // 10 AM ET the next day
  db.prepare("UPDATE conversation_wakeups SET status = 'cancelled'").run();
  db.prepare('UPDATE james_push_events SET push_id = 0 WHERE push_id IS NULL').run();
  db.prepare('DELETE FROM james_promises').run(); db.prepare('DELETE FROM bot_tasks').run(); db.prepare('DELETE FROM james_pushes').run();
  db.prepare("UPDATE james_threads SET nudged_at = NULL, stall_pushed_at = NULL, status = 'open', last_activity = ?, quiet_pushed_at = ?").run(at(clock), at(clock));
  for (const c of [J, N]) setWork(db, c, { work_state: null }, 'test', clock);
  webhook.mockReset(); webhook.mockImplementation(async () => new Response('{}', { status: 200 })); posted.length = 0;
});

describe('promises', () => {
  it('travels with James\'s message, blocks finishing, then goes out ready to send and is chased until delivered', async () => {
    const sent = await api('POST', `/threads/${J}/reply`, { expected_turn: getThread(db, J)!.turn, text: 'Go live.', promise: { deliverable: 'Mockup images at go-live' } });
    const id = sent.promise_id as string;
    expect(posted[0]).toContain(`[Promise ${id}: James promised Nick "Mockup images at go-live"`);
    expect(jamesThreadNote(db, J)).toContain(id);
    const t = begin(J);
    expect(await mark(J, { outcome: 'finished' })).toMatchObject({ ok: false, error: 'promise_open' });
    expect(await mark(J, { outcome: 'finished', promiseIds: [id] })).toMatchObject({ ok: false, error: 'nick_message_required' });
    expect(await mark(J, { outcome: 'finished', promiseIds: ['p-nope'], nickMessage: 'x' })).toMatchObject({ ok: false, error: 'promise_not_found' });
    expect(await mark(J, { outcome: 'finished', promiseIds: [id], nickMessage: 'It is live. Mockups attached.', attachments: [{ path: path.join(dir, 'mock.png') }] })).toMatchObject({ ok: true, promises_ready: [id] });
    await end(J, t, 'Live.');
    expect(items()).toEqual([expect.objectContaining({
      kind: 'promise_ready', reminder: false, promises: [expect.objectContaining({ id, record_delivered: expect.objectContaining({ url: `https://v.example.com/api/james/promises/${id}/delivered` }) })],
      nick_handoff: expect.objectContaining({ message: 'It is live. Mockups attached.', attachments: [expect.objectContaining({ name: 'mock.png' })] }),
    })]);
    expect((await api('GET', '/agenda?reason=promise_ready')).items).toEqual([expect.objectContaining({ promise_id: id, nick_handoff: 'It is live. Mockups attached.' })]);
    webhook.mockClear();
    await later(31); await later(31);
    expect(items().filter((i: { kind: string }) => i.kind === 'promise_ready')).toEqual([expect.objectContaining({ reminder: true, nick_handoff: expect.objectContaining({ message: 'It is live. Mockups attached.' }) })]);
    expect(await api('POST', `/promises/${id}/delivered`, {})).toMatchObject({ http: 400 });
    expect(await api('POST', `/promises/${id}/delivered`, { message_id: 'm-9' })).toMatchObject({ promise: { state: 'delivered', delivered_message_id: 'm-9' } });
    expect(await api('POST', `/promises/${id}/delivered`, { nick_reply: 'Looks good' })).toMatchObject({ promise: { state: 'confirmed', nick_reply: 'Looks good' } });
    expect((await api('GET', '/agenda?reason=promise_ready')).total).toBe(0);
  });
  it('can be made by the bot, in Nick\'s own thread too', async () => {
    const t = begin(N);
    const made = await mark(N, { outcome: 'still_working', nextAction: 'Build it', dueAt: at(clock + 60 * MIN), promise: { deliverable: 'Final photo' } }) as { promise_id: string };
    await end(N, t);
    expect(items()).toEqual([]);
    const t2 = begin(N);
    await mark(N, { outcome: 'finished', promiseIds: [made.promise_id], nickMessage: 'Here is the photo.' });
    await end(N, t2);
    expect(items()).toEqual([expect.objectContaining({ kind: 'promise_ready', nick_handoff: expect.objectContaining({ message: 'Here is the photo.' }) })]);
  });
});

describe('stall timers', () => {
  const working = (c: string, patch: Record<string, unknown> = {}, by = 'bot') => setWork(db, c, { work_state: 'working', next_action: 'Send the quote', due_at: at(clock + 24 * 60 * MIN), ...patch }, by, clock);
  it('nudges once when nothing is scheduled, then tells James once an hour later', async () => {
    working(J);
    await later(29);
    expect(wakes(J)).toEqual([]);
    await later(2);
    expect(wakes(J)).toEqual([expect.objectContaining({ wake_key: expect.stringMatching(/^stall:/), reason: expect.stringContaining('"Send the quote" is the next step, but nothing is scheduled') })]);
    db.prepare("UPDATE conversation_wakeups SET status = 'delivered' WHERE status = 'pending'").run();
    await later(59);
    expect(items()).toEqual([]);
    await later(2); await later(11); await later(60);
    expect(items()).toEqual([expect.objectContaining({ kind: 'overdue', thread: expect.objectContaining({ id: J }), work: expect.objectContaining({ next_action: 'Send the quote' }) })]);
    expect(wakes(J)).toEqual([]);
  });
  it('leaves scheduled, running, outside and James-owned work alone until it is due', async () => {
    working(J); db.prepare("INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status) VALUES (?, ?, 'k', 'r', ?, 'pending')").run(`w${n}x`, J, at(clock + 600 * MIN));
    setWork(db, N, { work_state: 'waiting_outside', next_action: 'Vendor replies', due_at: at(clock + 120 * MIN) }, 'bot', clock);
    await later(60);
    expect([wakes(J).length, wakes(N).length]).toEqual([1, 0]);
    await later(61);
    expect(wakes(N)).toEqual([expect.objectContaining({ reason: expect.stringContaining('Past due: "Vendor replies"') })]);
    db.prepare("UPDATE conversation_wakeups SET status = 'cancelled'").run();
    working(J, { due_at: at(clock - MIN), work_owner: 'james' });
    await later(200);
    expect(wakes(J)).toEqual([]);
    db.prepare("UPDATE james_threads SET work_owner = 'veneer'").run();
  });
  it('drops the push when the bot fixes it, and never nudges a thread twice in a day', async () => {
    working(J, { due_at: at(clock - MIN) });
    await later(31);
    db.prepare("UPDATE conversation_wakeups SET status = 'delivered' WHERE status = 'pending'").run();
    const t = begin(J); await mark(J, { outcome: 'still_working', nextAction: 'Quote on Friday', dueAt: at(clock + 2 * 60 * MIN), waitingOn: 'outside' }); await end(J, t);
    await later(90);
    expect(items()).toEqual([]);
    await later(120);
    expect(wakes(J)).toEqual([]);
    expect(items()).toEqual([expect.objectContaining({ kind: 'overdue' })]);
  });
  it('holds overdue news from 9 PM to 8 AM ET but lets other pushes go', async () => {
    clock += 11 * 60 * MIN; // 9 PM ET
    db.prepare('UPDATE james_threads SET last_activity = ?').run(at(clock - 60 * MIN));
    working(J, { due_at: at(clock - MIN) });
    await later(1);
    db.prepare("UPDATE conversation_wakeups SET status = 'delivered' WHERE status = 'pending'").run();
    await later(61); await later(30);
    expect(items()).toEqual([]);
    const t = begin(N); await mark(N, { outcome: 'still_working', nextAction: 'x', promise: { deliverable: 'A photo' } }); await end(N, t);
    const id = (db.prepare('SELECT id FROM james_promises').get() as { id: string }).id;
    const t2 = begin(N); await mark(N, { outcome: 'finished', promiseIds: [id], nickMessage: 'Photo.' }); await end(N, t2);
    expect(items().map((i: { kind: string }) => i.kind)).toEqual(['promise_ready']);
    await later(10 * 60); // past 8 AM ET
    expect(items().map((i: { kind: string }) => i.kind)).toContain('overdue');
  });
  it('chases bot tasks a person asked for in the task\'s own chat', async () => {
    db.prepare("INSERT INTO bot_tasks (id, owner_conversation_id, title, status, requested_by, due_at) VALUES ('k1', ?, 'Late', 'working', 'nick', ?), ('k2', ?, 'Own', 'working', 'bot', ?), ('k3', ?, 'Asked', 'needs_input', 'nick', ?)").run(BOT, at(clock - MIN), BOT, at(clock - MIN), BOT, at(clock - MIN));
    await later(1);
    expect(wakes(BOT).map((w) => w.wake_key.split(':').slice(0, 3).join(':'))).toEqual(['bot-task:k1:stall']);
    await later(61); await later(11);
    expect(items()).toEqual([expect.objectContaining({ kind: 'overdue', task: expect.objectContaining({ title: 'Late' }) })]);
  });
});

describe('background cleanup', () => {
  const now = new Date('2027-03-01T12:00:00Z');
  const add = (id: string, extra: { side?: string; channel?: string; days: number; lane?: boolean; title?: string }) => {
    db.prepare("INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, side_chat_of, channel, last_active_at) VALUES (?, 1, 1, ?, 'claude', ?, ?, ?, datetime(?, ?))")
      .run(id, extra.title ?? 'Bot coordination', `${id}n`, extra.side ?? null, extra.channel ?? 'web', now.toISOString(), `-${extra.days} days`);
    if (extra.lane !== false && extra.side) {
      const [l, r] = [extra.side, id].sort();
      db.prepare('INSERT INTO coordination_threads (id, left_id, right_id) VALUES (?, ?, ?)').run(`th-${id}`, l, r);
      db.prepare('INSERT INTO coordination_lanes (conversation_id, thread_id, owner_id) VALUES (?, ?, ?)').run(id, `th-${id}`, extra.side);
    }
  };
  it('archives only quiet, finished background chats, in batches, and is off by default', () => {
    expect(cleanupEnabled(db)).toBe(false);
    add('old-lane', { side: J, days: 4 }); add('new-lane', { side: J, days: 2 }); add('old-run', { channel: 'automation', days: 3 }); add('new-run', { channel: 'automation', days: 1 });
    add('human-side', { side: J, days: 90, lane: false, title: 'My side chat' });
    for (const id of ['wake', 'task', 'botlane', 'card', 'promise', 'pending', 'build']) add(`live-${id}`, { side: J, days: 30 });
    db.prepare("INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status) VALUES ('lw', 'live-wake', 'k', 'r', '2027-04-01T00:00:00Z', 'pending')").run();
    db.prepare("INSERT INTO bot_tasks (id, owner_conversation_id, title, status, task_conversation_id) VALUES ('lt', ?, 'x', 'needs_input', 'live-task')").run(BOT);
    db.prepare("INSERT INTO bot_lanes (owner_id, thread_id) VALUES (?, 'th-live-botlane')").run(BOT);
    db.prepare("INSERT INTO bot_registrations (conversation_id, name, registered_by, active) VALUES ('live-card', 'x', 1, 0)").run();
    db.prepare("INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id, created_at, updated_at, state) VALUES ('ld', 'live-card', 's', 'p', '{}', 1, '2027', '2027', 'blocked')").run();
    db.prepare("INSERT INTO james_promises (id, conversation_id, deliverable, created_by, created_at, updated_at) VALUES ('lp', 'live-promise', 'x', 'bot', '2027', '2027')").run();
    db.prepare("INSERT INTO pending_turns (conversation_id, prompt) VALUES ('live-pending', 'x')").run();
    db.prepare("INSERT INTO build_queue (user_id, conversation_id, title, brief, status) VALUES (1, 'live-build', 't', 'b', 'failed')").run();
    expect(cleanupCounts(db, now)).toEqual({ total: 2, coordination: 1, automation: 1 });
    expect(archiveBackgroundChats(db, now, 1)).toEqual(['old-lane']);
    expect(archiveBackgroundChats(db, now)).toEqual(['old-run']);
    expect(archiveBackgroundChats(db, now)).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE archived = 1').get() as { n: number }).n).toBe(2);
    expect(getThread(db, J)!.conversation_archived).toBe(0);
  });
});
