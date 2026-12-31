import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { getThread, listThreads } from '../src/jamesLink/registry.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { JamesLink } from '../src/jamesLink/service.js';
import { agenda, backlog, setWork } from '../src/jamesLink/work.js';
import { taskRequester } from '../src/tasks/service.js';

/** Build #1505 step 2: one work record per real conversation, and James's agenda over it. */
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const id = (n: number) => `15050000-0000-4000-8000-00000000000${n}`;
const [J, N, BOT, LANE, RUN] = [id(1), id(2), id(3), id(4), id(5)] as const;
let db: Database.Database;
let clock = Date.parse('2027-01-04T15:00:00Z');
let link: JamesLink;
let server: Server;
let base: string;
let turns = 0;
const H = 3_600_000;
const work = (c: string) => { const t = getThread(db, c)!; return { state: t.work_state, next: t.next_action, due: t.due_at, by: t.work_by }; };
const at = (ms: number) => new Date(ms).toISOString();

function begin(c: string, text = 'please do it', kind?: string) {
  turns += 1;
  link.onEvent(c, { type: 'turn_started', turnId: `t${turns}`, role: 'user', text, at: at(clock), via: 'web', ...(kind ? { origin: { kind, from: c, to: c } } : {}) } as never);
  return `t${turns}`;
}
function end(c: string, turnId: string, markdown = 'Report.') {
  link.onEvent(c, { type: 'text_final', turnId, markdown, at: at(clock) } as never);
  link.onEvent(c, { type: 'turn_done', turnId, outcome: 'completed' } as never);
}
const mark = (c: string, input: Record<string, unknown>) => link.markUpdate({ conversationId: c, ...input } as never);
const api = async (method: string, p: string, body?: unknown) => {
  const res = await fetch(`${base}/api/james${p}`, { method, headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { http: res.status, ...(await res.json() as Record<string, any>) };
};
const reasons = async () => (await api('GET', '/agenda')).items.map((i: { reason: string }) => i.reason);

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'o@example.com', 'Owner', 'owner'), (2, 'a@example.com', 'Ali', 'member')").run();
  const add = db.prepare("INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, side_chat_of, channel) VALUES (?, 1, 1, ?, 'claude', ?, ?, ?)");
  add.run(J, 'James work', 'n1', null, 'web'); add.run(N, 'Nick work', 'n2', null, 'web'); add.run(BOT, 'Tess', 'n3', null, 'web');
  add.run(LANE, 'Bot coordination', 'n4', J, 'web'); add.run(RUN, 'Sweep', 'n5', null, 'automation');
  db.prepare("INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, 'Tess', 1)").run(BOT);
  link = new JamesLink({
    db, getSecret: () => null, fetch: (async () => new Response('{}')) as never,
    mailer: { async send() { return { messageId: 'm' }; }, async search() { return []; } },
    now: () => clock, publicOrigin: 'https://v.example.com', postToChat: async () => ({}), statusOf: async () => 'idle', sleep: async () => undefined,
  });
  await link.tick();
  db.prepare("UPDATE james_threads SET started_by = 'james', followed = 1 WHERE conversation_id = ?").run(J);
  db.prepare("UPDATE james_threads SET started_by = 'nick' WHERE conversation_id = ?").run(N);
  const app = express();
  app.use('/api/james', createJamesRouter(db, link, () => 'k'));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); db.close(); });
beforeEach(() => {
  clock += H;
  db.prepare('DELETE FROM james_agenda_acks').run();
  db.prepare('DELETE FROM conversation_wakeups').run();
  db.prepare("UPDATE james_threads SET status = 'open', done_when = NULL").run();
  for (const c of [J, N, BOT]) setWork(db, c, { work_state: null }, 'test', clock);
});

describe('the work record', () => {
  it('starts with a person\'s message and ends with what the bot marked', async () => {
    const t = begin(N);
    expect(work(N)).toEqual({ state: 'working', next: 'Answer the latest message from a person', due: at(clock + 24 * H), by: 'server' });
    expect(await mark(N, { outcome: 'still_working' })).toMatchObject({ ok: false, error: 'next_action_required' });
    expect(await mark(N, { outcome: 'still_working', nextAction: 'Quote from Acme', dueAt: at(clock - H) })).toMatchObject({ ok: false, error: 'due_in_the_past' });
    await mark(N, { outcome: 'still_working', nextAction: 'Quote from Acme', dueAt: at(clock + 48 * H), waitingOn: 'outside', doneWhen: 'Price agreed' });
    end(N, t);
    expect(work(N)).toEqual({ state: 'waiting_outside', next: 'Quote from Acme', due: at(clock + 48 * H), by: 'bot' });
    expect(getThread(db, N)!.done_when).toBe('Price agreed');
  });
  it('without a mark counts only hard facts, and says so when there are none', () => {
    end(N, begin(N), 'All done, nothing left to do!');
    expect(work(N)).toMatchObject({ state: null, next: null });
    expect(listThreads(db, { noNextStep: true }).threads.map((t) => t.conversation_id).sort()).toEqual([J, N].sort());
    const t = begin(N);
    db.prepare("INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status) VALUES ('w', ?, 'k', 'look at the order', ?, 'pending')").run(N, at(clock + 5 * H));
    end(N, t);
    expect(work(N)).toEqual({ state: 'working', next: 'Scheduled check: look at the order', due: at(clock + 6 * H), by: 'server' });
  });
  it('closes finished work Nick started, but leaves James to close his own', async () => {
    for (const c of [N, J]) { const t = begin(c); await mark(c, { outcome: 'finished' }); end(c, t); }
    expect([getThread(db, N)!.status, getThread(db, J)!.status]).toEqual(['done', 'open']);
    expect((await api('GET', '/agenda')).items).toEqual([expect.objectContaining({ reason: 'finished', thread_id: J })]);
    begin(N);
    expect(getThread(db, N)).toMatchObject({ status: 'waiting_on_veneer', work_state: 'working' });
  });
  it('is not kept for standing bots or background chats', () => {
    begin(BOT); begin(LANE);
    expect([work(BOT).state, work(LANE).state]).toEqual([null, null]);
    expect(backlog(db, clock)).toMatchObject({ real_conversations: { open: 3, standing_bots: 1, no_next_step: 2 }, background_chats: 2 });
  });
});

describe('GET /agenda', () => {
  it('is empty when nothing needs James', async () => {
    setWork(db, J, { work_state: 'working', next_action: 'x', due_at: at(clock + H) }, 'bot', clock);
    expect(await api('GET', '/agenda')).toMatchObject({ http: 200, total: 0, items: [], by_reason: {}, next_offset: null, backlog: { background_chats: 2 } });
  });
  it('gives a needs-Nick question one ready message, and an ack holds until it changes', async () => {
    const t = begin(J);
    await mark(J, { outcome: 'needs_nick', question: 'Buy the sample?', recommendedAnswer: 'Yes, $40.' });
    end(J, t);
    const [item] = (await api('GET', '/agenda')).items;
    expect(item).toMatchObject({ reason: 'needs_nick', nick_handoff: 'Buy the sample?\n\nRecommended: Yes, $40.', act: [{ method: 'POST', url: `https://v.example.com/api/james/threads/${J}/reply`, body: { expected_turn: getThread(db, J)!.turn } }] });
    expect(await api('POST', '/agenda/ack', { item_id: item.id, note: 'msg 1' })).toMatchObject({ ok: true });
    expect(await api('GET', '/agenda')).toMatchObject({ total: 0, acked: 1 });
    clock += 25 * H;
    expect(await reasons()).toEqual(['needs_nick']);
  });
  it('lists open cards for Nick from any bot with the call that answers them', async () => {
    db.prepare("INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id, created_at, updated_at) VALUES ('card', ?, 's', 'p', ?, 1, ?, ?)")
      .run(BOT, JSON.stringify({ question: 'Refund $12?', recommendation: 'It is owed.', choices: [{ id: 'y', label: 'Refund it', action: 'refund', recommended: true }] }), at(clock), at(clock));
    const { items } = await api('GET', '/agenda');
    expect(items).toEqual([expect.objectContaining({ id: 'card:card:1', bot: 'Tess', recommended_answer: 'Refund it', nick_handoff: 'Refund $12?\n\nRecommended: Refund it' })]);
    expect(items[0].act[0].url).toContain('/decisions/card/answer');
    db.prepare("UPDATE bot_decisions SET state = 'decided' WHERE id = 'card'").run();
  });
  it('lists overdue work and bot tasks a person asked for, never old tasks without a due time', async () => {
    setWork(db, N, { work_state: 'working', next_action: 'x', due_at: at(clock - H) }, 'bot', clock);
    const task = db.prepare("INSERT INTO bot_tasks (id, owner_conversation_id, title, status, requested_by, due_at) VALUES (?, ?, ?, 'working', ?, ?)");
    task.run('k1', BOT, 'Late for Nick', 'nick', at(clock - H)); task.run('k2', BOT, 'Bot\'s own', 'bot', at(clock - H)); task.run('k3', BOT, 'Old', null, null);
    expect((await api('GET', '/agenda')).items.map((i: { title: string }) => i.title).sort()).toEqual(['Late for Nick', 'Nick work']);
    db.prepare('DELETE FROM bot_tasks').run();
  });
  it('lets James set a new due time or correct the record', async () => {
    setWork(db, J, { work_state: 'working', next_action: 'Send the quote', due_at: at(clock - H) }, 'bot', clock);
    expect(await reasons()).toEqual(['overdue']);
    expect(await api('POST', `/threads/${J}/work`, { due_at: '2027-02-01T10:00:00-05:00', owner: 'james' })).toMatchObject({ thread: { work: { next_action: 'Send the quote', due_at: '2027-02-01T15:00:00.000Z', owner: 'james', set_by: 'james' } } });
    expect(await reasons()).toEqual([]);
    expect((await api('POST', `/threads/${J}/work`, { due_at: '5 PM' })).http).toBe(400);
    expect((await api('POST', `/threads/${LANE}/work`, { next_action: 'x' })).http).toBe(409);
    expect((await api('POST', `/threads/${N}/work`, { state: 'working' })).http).toBe(400);
  });
  it('costs a handful of reads however many chats there are', () => {
    const add = db.prepare("INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, side_chat_of) VALUES (?, 1, 1, 'Bot coordination', 'claude', ?, ?)");
    db.transaction(() => { for (let i = 0; i < 5_000; i += 1) add.run(`bulk-${i}`, `b${i}`, J); })();
    const started = performance.now();
    agenda(db, clock, '');
    expect(performance.now() - started).toBeLessThan(500);
    db.prepare("DELETE FROM conversations WHERE id LIKE 'bulk-%'").run();
  });
});

it('knows who asked for a bot task', () => {
  const run = db.prepare('INSERT OR REPLACE INTO pending_turns (conversation_id, prompt, actor_user_id, origin_json) VALUES (?, ?, ?, ?)');
  const who = (prompt: string, user: number, origin: string | null = null) => { run.run(BOT, prompt, user, origin); return taskRequester(db, BOT); };
  expect([who('[James link · thread x] From James', 1), who('do this', 1), who('do this', 2), who('wake', 1, '{"kind":"wakeup"}')]).toEqual(['james', 'nick', 'person', 'bot']);
  db.prepare('DELETE FROM pending_turns').run();
});
