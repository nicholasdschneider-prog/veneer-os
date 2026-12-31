import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { asksQuestion, backfillThreads, ensureThread, getThread, guessStartedBy, JAMES_MARKER } from '../src/jamesLink/registry.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { createBuildQueueCoordinator, type BuildQueueCoordinator } from '../src/buildQueue/coordinator.js';
import { EventEmitter } from 'node:events';
import { INLINE_TEXT_MAX, JamesLink, parseEmailCommand, PUSH_GAP_MS, quietThresholdMs } from '../src/jamesLink/service.js';
import type { MailMessage } from '../src/jamesLink/mail.js';
import { classifyCheckTurn } from '../src/jamesLink/checks.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const KEY = 'test-james-key';

let db: Database.Database;
let clock = Date.parse('2026-10-12T16:30:00Z'); // 12:30 ET, after the heartbeat window
const secrets: Record<string, string | null> = {};
const fetchMock = vi.fn();
const sent: Array<{ to: string; subject: string; body: string }> = [];
let failEmailTo: string | null = null;
let inbox: MailMessage[] = [];
const savedFiles: Array<{ name: string; text: string }> = [];
const posted: Array<{ id: string; text: string }> = [];
let liveStatus = 'idle';
let link: JamesLink;
let buildQueue: BuildQueueCoordinator;
let server: Server;
let base: string;

function addConversation(id: string, title: string, extra: { origin?: string; archived?: number } = {}) {
  db.prepare(
    `INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, origin_conversation_id, archived)
     VALUES (?, 1, 1, ?, 'claude', ?, ?, ?)`,
  ).run(id, title, `${id}-native`, extra.origin ?? null, extra.archived ?? 0);
}
function addDoc(conversationId: string, kind: string, body: string, at: string) {
  db.prepare('INSERT INTO bot_search_documents (id, conversation_id, kind, body, at, href) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`${conversationId}-${kind}-${at}`, conversationId, kind, body, at, '#');
}
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';

function userTurn(id: string, turnId: string, text: string, origin?: { kind: 'agent'; from: string; to: string }) {
  link.onEvent(id, { type: 'turn_started', turnId, role: 'user', text, at: new Date(clock).toISOString(), via: 'web', origin });
}
function veneerReply(id: string, turnId: string, markdown: string) {
  link.onEvent(id, { type: 'text_final', turnId, markdown, at: new Date(clock).toISOString() });
  link.onEvent(id, { type: 'turn_done', turnId, outcome: 'completed' });
}
async function settle() { await link.flush(); }
const api = (p: string, init: RequestInit = {}, key = KEY) =>
  fetch(`${base}${p}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(init.headers ?? {}) } });

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  // Stall timers have their own suite (jamesFollowThrough.test.ts); these fixtures leave threads unanswered on purpose.
  db.exec("CREATE TRIGGER no_stalls AFTER INSERT ON james_threads BEGIN UPDATE james_threads SET work_owner = 'james' WHERE conversation_id = NEW.conversation_id; END");
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'owner@example.com', 'Owner', 'owner')").run();
  addConversation(A, 'James REM costs');
  addDoc(A, 'user', 'From James for Nick (Oct 12): load REM costs', '2026-10-12T14:00:00Z');
  addDoc(A, 'assistant', 'Done. Should I also update retail?', '2026-10-12T14:05:00Z');
  addConversation(B, 'Nick misc');
  addDoc(B, 'user', 'Check the shipping report', '2026-10-10T14:00:00Z');
  addConversation(C, 'Bot handoff', { origin: B });
  addDoc(C, 'user', 'Please run the import', '2026-10-11T14:00:00Z');
  addConversation(D, 'Old archived', { archived: 1 });
  link = new JamesLink({
    db,
    getSecret: (name) => secrets[name] ?? null,
    fetch: fetchMock as unknown as typeof fetch,
    mailer: {
      async send(to, subject, body) {
        if (to === failEmailTo) throw new Error('smtp down');
        sent.push({ to, subject, body });
        return { messageId: `m${sent.length}` };
      },
      async search() { return inbox; },
    },
    now: () => clock,
    publicOrigin: 'https://veneer.example.com',
    postToChat: async (id, text) => { posted.push({ id, text }); return { disposition: 'running' }; },
    saveText: (name, text) => { savedFiles.push({ name, text }); return `/data/uploads/x/${name}`; },
    statusOf: async () => liveStatus,
    sleep: async () => undefined,
  });
  backfillThreads(db, clock);
  const app = express();
  buildQueue = createBuildQueueCoordinator({
    db,
    manager: { bus: new EventEmitter(), dispatchBuild() {}, postMessage() {}, isLive: () => false, queueSnapshot: () => ({ messages: [] }) },
    canDispatch: () => false,
  });
  app.use('/api/james', createJamesRouter(db, link, (name) => secrets[name] ?? null, {
    list: async () => buildQueue.list(),
    move: async (jobId, target, actor) => buildQueue.move(jobId, target, actor),
    ownerId: () => 1,
  }));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); db.close(); });
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
  sent.length = 0;
  failEmailTo = null;
  secrets.JAMES_WEBHOOK_URL = 'https://grok.example.com/hook';
  secrets.JAMES_WEBHOOK_KEY = 'hook-key';
  secrets.VENEER_JAMES_API_KEY = KEY;
});

describe('heuristics', () => {
  it('guesses who started a thread', () => {
    expect(guessStartedBy('From James for Nick (Oct 12)', false)).toBe('james');
    expect(guessStartedBy('BUILD the link. James asked for this for Nick', true)).toBe('james');
    expect(guessStartedBy('Please run the import', true)).toBe('bot');
    expect(guessStartedBy('[Build queue #1: x]', false)).toBe('bot');
    expect(guessStartedBy('Check the shipping report', false)).toBe('nick');
  });
  it('detects a closing question but not one inside code or links', () => {
    expect(asksQuestion('Done.\n\nShould I also update retail?')).toBe(true);
    expect(asksQuestion('Done. See https://x.test/?a=1 and `a?b`.')).toBe(false);
  });
  it('parses email commands', () => {
    expect(parseEmailCommand(`Re: [VENEER thread ${A}] x`, 'CLOSE\n> quoted')).toEqual({ command: 'CLOSE', threadRef: A });
    expect(parseEmailCommand('Re: hi', `ARCHIVE ${B} please`)).toEqual({ command: 'ARCHIVE', threadRef: B });
    expect(parseEmailCommand('x', 'Close call yesterday')).toBeNull();
  });
  it('uses 2 quiet hours by day and 12 overnight (ET)', () => {
    expect(quietThresholdMs(Date.parse('2026-10-12T15:00:00Z'))).toBe(2 * 3_600_000);
    expect(quietThresholdMs(Date.parse('2026-10-13T04:00:00Z'))).toBe(12 * 3_600_000);
  });
});

describe('backfill', () => {
  it('registers every chat with a best-guess owner, status and turn', () => {
    expect(getThread(db, A)).toMatchObject({ started_by: 'james', followed: 1, status: 'waiting_on_james', turn: 2 });
    expect(getThread(db, B)).toMatchObject({ started_by: 'nick', status: 'waiting_on_veneer', turn: 1 });
    expect(getThread(db, C)).toMatchObject({ started_by: 'bot' });
    expect(getThread(db, D)).toMatchObject({ status: 'archived' });
  });
});

describe('API', () => {
  it('rejects a missing or wrong key and refuses when unconfigured', async () => {
    expect((await api('/api/james/threads', {}, 'nope')).status).toBe(401);
    secrets.VENEER_JAMES_API_KEY = null;
    expect((await api('/api/james/threads')).status).toBe(503);
  });

  it('lists with started_by and waiting_on_james filters', async () => {
    const james = await (await api('/api/james/threads?started_by=james')).json();
    expect(james.threads.map((t: { thread_id: string }) => t.thread_id)).toEqual([A]);
    const waiting = await (await api('/api/james/threads?waiting_on_james=1')).json();
    expect(waiting.threads.map((t: { thread_id: string }) => t.thread_id)).toEqual([A]);
    expect(waiting.threads[0]).toMatchObject({ turn: 2, url: `https://veneer.example.com/#/chat/${A}` });
    const all = await (await api('/api/james/threads')).json();
    expect(all.total).toBe(3); // archived excluded by default
  });

  it('posts a reply at the expected turn and rejects a stale one', async () => {
    const stale = await api(`/api/james/threads/${A}/reply`, { method: 'POST', body: JSON.stringify({ expected_turn: 1, text: 'old' }) });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: 'stale_turn', current_turn: 2 });
    const ok = await api(`/api/james/threads/${A}/reply`, { method: 'POST', body: JSON.stringify({ expected_turn: 2, text: 'Yes, update retail.' }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ turn: 3, thread: { status: 'waiting_on_veneer' } });
    expect(posted.at(-1)).toEqual({ id: A, text: `${JAMES_MARKER} · thread ${A} · turn 3]\nFrom James (direct, no Nick relay): Yes, update retail.` });
    // The runner echoes the marked prompt back; it must not count twice.
    userTurn(A, 'echo-1', posted.at(-1)!.text);
    expect(getThread(db, A)!.turn).toBe(3);
    const replay = await api(`/api/james/threads/${A}/reply`, { method: 'POST', body: JSON.stringify({ expected_turn: 2, text: 'dup' }) });
    expect(replay.status).toBe(409);
  });
});

describe('push', () => {
  it('pushes finished work in a James thread as a self-contained v2 item and batches the next within a minute', async () => {
    veneerReply(A, 'turn-a1', 'Retail updated. FYI the cover-only SKU had no cost.');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://grok.example.com/hook');
    expect(init.headers.authorization).toBe('Bearer hook-key');
    expect(init.headers['x-veneer-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    const payload = JSON.parse(init.body);
    expect(payload).toMatchObject({ type: 'veneer.push', version: 2, urgent: false });
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      kind: 'final_result', no_reread: true, text: 'Retail updated. FYI the cover-only SKU had no cost.',
      thread: { id: A, turn: 4, status: 'open' }, reply: { method: 'POST', body_template: { expected_turn: 4 } },
    });

    clock += 30_000;
    veneerReply(A, 'turn-a2', 'Also checked the 24in width?');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1); // inside the one-minute window
    clock += 60_000;
    await link.tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(second.items.map((i: { kind: string }) => i.kind)).toEqual(['question_for_james']);
    expect(second.items[0]).toMatchObject({ question: 'Also checked the 24in width?', thread: { turn: 5, status: 'waiting_on_james' } });
    // No 15-minute question re-push any more.
    clock += 3_600_000;
    await link.tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not push replies in threads James neither started nor follows', async () => {
    veneerReply(B, 'turn-b1', 'Report checked.');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getThread(db, B)!.turn).toBe(2);
  });

  it('emails the alert after two webhook failures, falling back to the second address', async () => {
    fetchMock.mockResolvedValue(new Response('no', { status: 500 }));
    const res = await api('/api/james/test-push', { method: 'POST', body: JSON.stringify({ thread_id: A }) });
    expect((await res.json()).push).toMatchObject({ status: 'emailed', attempts: 2, emailed_to: 'nicks@mail.grokbot.com' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent[0]!.subject).toBe(`[VENEER URGENT thread ${A}] James REM costs`);
    failEmailTo = 'nicks@mail.grokbot.com';
    const res2 = await api('/api/james/test-push', { method: 'POST', body: JSON.stringify({ thread_id: A, simulate_webhook_failure: true }) });
    expect((await res2.json()).push).toMatchObject({ status: 'emailed', emailed_to: 'nick@elkhartrvparts.com' });
  });

  it('keeps the receiver error body and request id in last_error with the key redacted', async () => {
    const reason = '{"success":false,"error":"Automation run rate limit exceeded: grok bot limit 10000 per minute, current_count=10001","echo":"Bearer hook-key"}';
    fetchMock.mockImplementation(async () => new Response(reason, { status: 400, headers: { 'x-request-id': 'req-123' } }));
    const res = await api('/api/james/test-push', { method: 'POST', body: JSON.stringify({ thread_id: A }) });
    const push = (await res.json()).push;
    expect(push).toMatchObject({ status: 'emailed', attempts: 2 });
    const row = db.prepare('SELECT last_error FROM james_pushes ORDER BY id DESC LIMIT 1').get() as { last_error: string };
    expect(row.last_error).toContain('webhook returned HTTP 400 (x-request-id req-123): {"success":false,"error":"Automation run rate limit exceeded');
    expect(row.last_error).toContain('Bearer [REDACTED]');
    expect(row.last_error).not.toContain('hook-key');
  });

  it('records quiet James threads once per quiet period without pushing them', async () => {
    const quietEvents = () => db.prepare("SELECT push_id, disposition FROM james_push_events WHERE conversation_id = ? AND reason = 'quiet'").all(A);
    clock += 3 * 3_600_000;
    await link.tick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(quietEvents()).toEqual([{ push_id: 0, disposition: 'suppressed' }]);
    clock += PUSH_GAP_MS + 60_000;
    await link.tick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(quietEvents()).toHaveLength(1);
  });

  it('posts no heartbeat; the 8:30 AM ET digest is one email carrying the inbox', async () => {
    clock = Date.parse('2026-10-13T12:31:00Z'); // 8:31 ET
    await link.tick();
    await link.tick();
    expect(fetchMock.mock.calls.filter((c) => JSON.parse(c[1].body).type === 'veneer.heartbeat')).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'nicks@mail.grokbot.com', subject: '[VENEER] Daily digest 2026-10-13' });
    expect(sent[0]!.body).toContain('Inbox, not pushed (1;');
    expect(sent[0]!.body).toContain('quiet (1):');
    const beat = link.heartbeatPayload(clock, '2026-10-12T00:00:00Z');
    expect(beat.waiting_on_james.map((t: { thread_id: string }) => t.thread_id)).toContain(A);
  });
});

describe('close, archive and email commands', () => {
  it('closes, refuses archiving a working thread, archives, and never deletes', async () => {
    expect((await (await api(`/api/james/threads/${A}/close`, { method: 'POST' })).json()).thread.status).toBe('done');
    liveStatus = 'working';
    expect((await api(`/api/james/threads/${A}/archive`, { method: 'POST' })).status).toBe(409);
    liveStatus = 'idle';
    expect((await (await api(`/api/james/threads/${A}/archive`, { method: 'POST' })).json()).thread.status).toBe('archived');
    expect(db.prepare('SELECT archived FROM conversations WHERE id = ?').get(A)).toEqual({ archived: 1 });
    expect((await api(`/api/james/threads/${A}/reply`, { method: 'POST', body: JSON.stringify({ expected_turn: 5, text: 'x' }) })).status).toBe(409);
    expect((await (await api(`/api/james/threads/${A}/reopen`, { method: 'POST' })).json()).thread.status).toBe('open');
    expect(db.prepare('SELECT archived FROM conversations WHERE id = ?').get(A)).toEqual({ archived: 0 });
  });

  it('auto-archives done threads after 7 quiet days', async () => {
    await api(`/api/james/threads/${B}/close`, { method: 'POST' });
    db.prepare("INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for) VALUES ('w-review', ?, 'review', '30-day review', '2027-06-01T00:00:00Z')").run(B);
    clock += 8 * 24 * 3_600_000;
    await link.tick();
    expect(getThread(db, B)!.status).toBe('done'); // a review is still to come
    db.prepare("UPDATE conversation_wakeups SET status = 'cancelled' WHERE id = 'w-review'").run();
    await link.tick();
    expect(getThread(db, B)!.status).toBe('archived');
  });

  it('applies CLOSE and ARCHIVE email replies only from allowed senders', async () => {
    inbox = [
      { messageId: 'e1', sender: 'James Bot <nicks@mail.grokbot.com>', subject: `Re: [VENEER thread ${C}] Bot handoff`, text: 'CLOSE\n\n> old' },
      { messageId: 'e2', sender: 'stranger@example.com', subject: `Re: [VENEER thread ${A}] x`, text: 'ARCHIVE' },
    ];
    await link.pollEmailCommands();
    expect(getThread(db, C)!.status).toBe('done');
    expect(getThread(db, A)!.status).toBe('open');
    expect(sent.some((m) => m.to === 'nicks@mail.grokbot.com' && m.subject.includes('CLOSE done'))).toBe(true);
    await link.pollEmailCommands();
    expect(db.prepare('SELECT COUNT(*) AS n FROM james_email_commands').get()).toEqual({ n: 2 });
  });

  it('does not auto-follow registered bot chats or wait on James in threads he is not part of', async () => {
    const E = '55555555-5555-4555-8555-555555555555';
    addConversation(E, 'Avery triage');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1)').run(E, 'Avery');
    userTurn(E, 'e-1', 'Nick-approved via James: handle ticket 5');
    veneerReply(E, 'e-2', 'Handled. Should I refund too?');
    await settle();
    expect(getThread(db, E)).toMatchObject({ followed: 0, status: 'open' });
    expect(fetchMock.mock.calls.filter((c) => JSON.parse(c[1].body).thread?.thread_id === E)).toHaveLength(0);
  });

  it('marks a bot-sent message as bot-authored, and a James mention no longer follows', () => {
    userTurn(B, 'b-2', 'Nick-approved via James: archive the old report', { kind: 'agent', from: 'x', to: 'y' });
    expect(getThread(db, B)).toMatchObject({ followed: 0 });
    const last = db.prepare('SELECT author FROM james_thread_messages WHERE conversation_id = ? ORDER BY turn DESC LIMIT 1').get(B);
    expect(last).toEqual({ author: 'bot' });
  });
});

describe('thread messages and waiting_on filter', () => {
  it('returns indexed history before the ledger, then stamped messages, without overlap', async () => {
    const body = await (await api(`/api/james/threads/${B}`)).json();
    expect(body.messages[0]).toMatchObject({ source: 'history', role: 'user', direction: 'to_veneer', text: 'Check the shipping report', turn: null });
    const ledger = body.messages.filter((m: { source: string }) => m.source === 'ledger');
    expect(ledger.map((m: { role: string }) => m.role)).toEqual(['veneer', 'bot']);
    expect(ledger[1]).toMatchObject({ text: 'Nick-approved via James: archive the old report', direction: 'to_veneer' });
    const times = body.messages.map((m: { at: string }) => m.at);
    expect([...times].sort()).toEqual(times);
    expect(body.next_before).toBeNull();
  });

  it('pages older messages with limit and before', async () => {
    const first = await (await api(`/api/james/threads/${B}/messages?limit=2`)).json();
    expect(first.messages.map((m: { role: string }) => m.role)).toEqual(['veneer', 'bot']);
    expect(first.next_before).toBe(first.messages[0].at);
    const older = await (await api(`/api/james/threads/${B}/messages?limit=2&before=${encodeURIComponent(first.next_before)}`)).json();
    expect(older.messages.map((m: { text: string }) => m.text)).toEqual(['Check the shipping report']);
    expect(older.next_before).toBeNull();
    expect((await api(`/api/james/threads/${B}/messages?limit=500`)).status).toBe(400);
  });

  it('filters by waiting_on=james|veneer alongside started_by', async () => {
    const F = '66666666-6666-4666-8666-666666666666';
    addConversation(F, 'James asks');
    userTurn(F, 'f-1', 'From James: please check the Irvine order');
    const veneer = await (await api('/api/james/threads?waiting_on=veneer&started_by=james')).json();
    expect(veneer.threads.map((t: { thread_id: string }) => t.thread_id)).toContain(F);
    expect(veneer.threads.every((t: { status: string; started_by: string }) => t.status === 'waiting_on_veneer' && t.started_by === 'james')).toBe(true);
    veneerReply(F, 'f-2', 'Checked. Should I email the customer?');
    const james = await (await api('/api/james/threads?waiting_on=james')).json();
    expect(james.threads.map((t: { thread_id: string }) => t.thread_id)).toContain(F);
    const legacy = await (await api('/api/james/threads?waiting_on_james=1')).json();
    expect(legacy.total).toBe(james.total);
    expect((await api('/api/james/threads?waiting_on=nick')).status).toBe(400);
  });
});

describe('API v2: docs, projects, new threads, bots, idempotency', () => {
  const P = 'project-ervp';
  const G = '77777777-7777-4777-8777-777777777777';
  beforeAll(() => {
    db.prepare("INSERT INTO projects (id, slug, name) VALUES (?, 'ervp', 'ERVP')").run(P);
    addConversation(G, 'Sage standing chat');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1)').run(G, 'Sage');
  });

  it('serves docs and lists projects', async () => {
    const docs = await (await api('/api/james/docs')).json();
    expect(docs.endpoints.map((e: { method: string; path: string }) => `${e.method} ${e.path}`)).toEqual(expect.arrayContaining([
      'GET /projects', 'POST /threads', 'GET /bots', 'POST /bots/{bot}/message', 'GET /threads/{id}/messages', 'POST /threads/{id}/follow',
    ]));
    const projects = await (await api('/api/james/projects')).json();
    expect(projects.projects).toEqual([expect.objectContaining({ project_id: P, name: 'ERVP', open_threads: 0 })]);
  });

  it('starts a James thread in a project at turn 1, followed, and replays an idempotent retry', async () => {
    const before = posted.length;
    const init = { method: 'POST', body: JSON.stringify({ project_id: P, title: 'Check Irvine', text: 'Please check the Irvine order.' }), headers: { 'idempotency-key': 'new-thread-0001' } };
    const first = await api('/api/james/threads', init);
    expect(first.status).toBe(201);
    const created = await first.json();
    expect(created).toMatchObject({ ok: true, turn: 1, thread: { title: 'Check Irvine', started_by: 'james', followed: true, status: 'waiting_on_veneer' } });
    const conv = db.prepare('SELECT project_id, title, archived, assistant_id FROM conversations WHERE id = ?').get(created.thread_id);
    expect(conv).toMatchObject({ project_id: P, title: 'Check Irvine', archived: 0 });
    expect(posted.at(-1)).toEqual({ id: created.thread_id, text: `${JAMES_MARKER} · thread ${created.thread_id} · turn 1]\nFrom James (direct, no Nick relay): Please check the Irvine order.` });
    const replay = await api('/api/james/threads', init);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    expect((await replay.json()).thread_id).toBe(created.thread_id);
    expect(posted.length).toBe(before + 1);
    const conflict = await api('/api/james/threads', { ...init, body: JSON.stringify({ title: 'Other', text: 'x' }) });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toBe('idempotency_conflict');
    expect((await api('/api/james/threads', { method: 'POST', body: JSON.stringify({ project_id: 'nope', title: 't', text: 'x' }) })).status).toBe(400);
    expect(created.thread).toMatchObject({ project_id: P, project: { id: P, name: 'ERVP', slug: 'ervp' } });
    const missing = await api('/api/james/threads', { method: 'POST', body: JSON.stringify({ title: 'No project', text: 'x' }) });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe('project_id_required');
    expect((await api('/api/james/threads', { method: 'POST', body: JSON.stringify({ project_id: null, title: 'No project', text: 'x' }) })).status).toBe(400);
    const one = await (await api(`/api/james/threads/${created.thread_id}`)).json();
    expect(one.thread).toMatchObject({ project_id: P, project: { name: 'ERVP', slug: 'ervp' } });
  });

  it('creates, lists, renames and deletes sidebar folders, and moves threads between them', async () => {
    const send = async (method: string, p: string, body?: unknown) => {
      const res = await api(`/api/james${p}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const made = await send('POST', `/projects/${P}/folders`, { name: ' Impression_Vibe ' });
    expect(made).toMatchObject({ status: 201, body: { created: true, folder: { name: 'Impression_Vibe' } } });
    const folder = made.body.folder.folder_id as string;
    expect(await send('POST', `/projects/${P}/folders`, { name: 'impression_vibe' })).toMatchObject({ status: 200, body: { created: false, folder: { folder_id: folder } } });
    expect((await send('POST', '/projects/nope/folders', { name: 'X' })).status).toBe(404);
    expect((await send('POST', `/projects/${P}/folders`, { name: ' ' })).status).toBe(400);
    const second = (await send('POST', `/projects/${P}/folders`, { name: 'Salem' })).body.folder.folder_id as string;
    expect(await send('PATCH', `/projects/${P}/folders/${second}`, { name: 'IMPRESSION_VIBE' })).toMatchObject({ status: 409, body: { error: 'folder_name_taken' } });
    expect(await send('PATCH', `/projects/${P}/folders/${second}`, { name: 'Salem_Wildwood' })).toMatchObject({ status: 200, body: { folder: { name: 'Salem_Wildwood' } } });

    expect(await send('POST', '/threads', { project_id: P, folder_id: 'nope', title: 't', text: 'x' })).toMatchObject({ status: 400, body: { error: 'folder_not_in_project' } });
    const started = await send('POST', '/threads', { project_id: P, folder_id: folder, title: 'Doug Acker', text: 'Start' });
    expect(started).toMatchObject({ status: 201, body: { thread: { project_id: P, folder_id: folder, folder: { name: 'Impression_Vibe' } } } });
    const id = started.body.thread_id as string;
    expect(await send('POST', `/threads/${id}/folder`, { folder_id: second })).toMatchObject({ status: 200, body: { changed: true, previous_folder_id: folder, thread: { project_id: P, folder_id: second } } });
    expect((await send('POST', `/threads/${id}/folder`, { folder_id: second })).body.changed).toBe(false);
    expect((await send('POST', `/threads/${id}/folder`, {})).status).toBe(400);
    expect(await send('POST', `/threads/${B}/folder`, { folder_id: second })).toMatchObject({ status: 400, body: { error: 'folder_not_in_project' } });
    const project = (await send('GET', '/projects')).body.projects.find((p: { project_id: string }) => p.project_id === P);
    expect(project.folders).toEqual([
      { folder_id: folder, name: 'Impression_Vibe', open_threads: 0 },
      { folder_id: second, name: 'Salem_Wildwood', open_threads: 1 },
    ]);
    expect((await send('DELETE', `/projects/${P}/folders/${second}`)).body).toEqual({ ok: true, unfiled_threads: 1 });
    expect((await send('DELETE', `/projects/${P}/folders/${second}`)).status).toBe(404);
    expect((await send('GET', `/threads/${id}`)).body.thread).toMatchObject({ project_id: P, folder_id: null, folder: null });
  });

  it('moves an unfiled thread into a project, idempotently, and lists its project', async () => {
    const listed = await (await api('/api/james/threads?status=open,waiting_on_james,waiting_on_veneer,done,archived&limit=500')).json();
    expect(listed.threads.find((t: { thread_id: string }) => t.thread_id === B)).toMatchObject({ project_id: null, project: null });
    expect((await api(`/api/james/threads/${B}/project`, { method: 'POST', body: JSON.stringify({ project_id: 'nope' }) })).status).toBe(400);
    expect((await api('/api/james/threads/99999999-9999-4999-8999-999999999999/project', { method: 'POST', body: JSON.stringify({ project_id: P }) })).status).toBe(404);
    expect((await api(`/api/james/threads/${B}/project`, { method: 'POST', body: '{}' })).status).toBe(400);
    liveStatus = 'working';
    expect((await api(`/api/james/threads/${B}/project`, { method: 'POST', body: JSON.stringify({ project_id: P }) })).status).toBe(409);
    liveStatus = 'idle';
    const init = { method: 'POST', body: JSON.stringify({ project_id: P }), headers: { 'idempotency-key': 'move-thread-0001' } };
    const moved = await (await api(`/api/james/threads/${B}/project`, init)).json();
    expect(moved).toMatchObject({ ok: true, changed: true, previous_project_id: null, thread: { thread_id: B, project_id: P, project: { name: 'ERVP' } } });
    expect(db.prepare('SELECT project_id, instruction_snapshot_json FROM conversations WHERE id = ?').get(B)).toEqual({ project_id: P, instruction_snapshot_json: null });
    const replay = await api(`/api/james/threads/${B}/project`, init);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    const again = await (await api(`/api/james/threads/${B}/project`, { method: 'POST', body: JSON.stringify({ project_id: P }) })).json();
    expect(again).toMatchObject({ ok: true, changed: false });
  });

  it('replays an idempotent reply instead of posting twice', async () => {
    const before = posted.length;
    const turn = getThread(db, A)!.turn;
    const init = { method: 'POST', body: JSON.stringify({ expected_turn: turn, text: 'once only' }), headers: { 'idempotency-key': 'reply-key-0001' } };
    const one = await (await api(`/api/james/threads/${A}/reply`, init)).json();
    const two = await (await api(`/api/james/threads/${A}/reply`, init)).json();
    expect(two).toEqual(one);
    expect(posted.length).toBe(before + 1);
  });

  it('lists bots and messages one by name, pushing only the reply to James', async () => {
    const bots = await (await api('/api/james/bots')).json();
    expect(bots.bots.map((b: { name: string }) => b.name)).toEqual(expect.arrayContaining(['Avery', 'Sage']));
    expect(bots.bots.find((b: { name: string }) => b.name === 'Sage')).toMatchObject({ thread_id: G, followed: false });
    const sent = await (await api('/api/james/bots/sage/message', { method: 'POST', body: JSON.stringify({ text: 'Test ping, no action needed.' }) })).json();
    expect(sent).toMatchObject({ ok: true, thread_id: G, turn: 1 });
    // Unrelated bot traffic first: not pushed.
    userTurn(G, 'g-cs', 'Customer ticket 55 arrived');
    veneerReply(G, 'g-cs', 'Ticket 55 handled.');
    // Then the turn that answers James: pushed once.
    userTurn(G, 'g-james', posted.at(-1)!.text);
    veneerReply(G, 'g-james', 'Pong, James. Nothing needed.');
    veneerReply(G, 'g-later', 'Ticket 56 handled.');
    await link.flush({ force: true });
    const pushes = fetchMock.mock.calls.flatMap((c) => JSON.parse(c[1].body).items ?? []).filter((i: { thread: { id: string } | null }) => i.thread?.id === G);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ kind: 'final_result', text: 'Pong, James. Nothing needed.' });
    expect(getThread(db, G)).toMatchObject({ followed: 0, james_pending_since: null });
    expect((await api('/api/james/bots/Nobody/message', { method: 'POST', body: JSON.stringify({ text: 'x' }) })).status).toBe(404);
  });
});

describe('API v3: build queue', () => {
  const P2 = 'project-builds';
  const Q1 = '88888888-8888-4888-8888-888888888881';
  const Q2 = '88888888-8888-4888-8888-888888888882';
  const Q3 = '88888888-8888-4888-8888-888888888883';
  beforeAll(() => {
    db.prepare("INSERT INTO projects (id, slug, name) VALUES (?, 'builds', 'Builds')").run(P2);
    for (const [id, title] of [[Q1, 'Chat one'], [Q2, 'Chat two'], [Q3, 'Chat three']] as const) {
      addConversation(id, title);
      db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(P2, id);
    }
  });

  it('lists the queue with positions and moves a queued build by position, before and after', async () => {
    const one = buildQueue.enqueue(Q1, 'First', 'one');
    const two = buildQueue.enqueue(Q2, 'Second', 'two');
    const three = buildQueue.enqueue(Q3, 'Third', 'three');
    if (!one.ok || !two.ok || !three.ok) throw new Error('enqueue failed');
    expect((await api('/api/james/builds', {}, 'wrong')).status).toBe(401);
    const listed = await (await api(`/api/james/builds?project_id=${P2}`)).json();
    expect(listed.builds.map((b: { id: number; position: number; status: string; project: string }) => [b.id, b.position, b.status, b.project])).toEqual([
      [one.job.id, 1, 'queued', 'Builds'], [two.job.id, 2, 'queued', 'Builds'], [three.job.id, 3, 'queued', 'Builds'],
    ]);
    expect(listed.builds[0]).toMatchObject({ title: 'First', scope: `project:${P2}`, project_id: P2, thread_id: Q1 });

    const bad = await api(`/api/james/builds/${three.job.id}/move`, { method: 'POST', body: JSON.stringify({ position: 1, after: 2 }) });
    expect(bad.status).toBe(400);
    const moved = await api(`/api/james/builds/${three.job.id}/move`, { method: 'POST', body: JSON.stringify({ after: one.job.id }) });
    expect(moved.status).toBe(200);
    const body = await moved.json();
    expect(body).toMatchObject({ ok: true, old_position: 3, new_position: 2, changed: true, build: { id: three.job.id, position: 2 } });
    expect(body.queue.map((b: { id: number }) => b.id)).toEqual([one.job.id, three.job.id, two.job.id]);
    const byPosition = await (await api(`/api/james/builds/${two.job.id}/move`, { method: 'POST', body: JSON.stringify({ position: 1 }) })).json();
    expect(byPosition.queue.map((b: { id: number }) => b.id)).toEqual([two.job.id, one.job.id, three.job.id]);
    const before = await (await api(`/api/james/builds/${three.job.id}/move`, { method: 'POST', body: JSON.stringify({ before: one.job.id }) })).json();
    expect(before.queue.map((b: { id: number }) => b.id)).toEqual([two.job.id, three.job.id, one.job.id]);
    expect((await api(`/api/james/builds/${three.job.id}/move`, { method: 'POST', body: JSON.stringify({ before: 999999 }) })).status).toBe(404);
    expect((await api('/api/james/builds/999999/move', { method: 'POST', body: JSON.stringify({ position: 1 }) })).status).toBe(404);

    db.prepare("UPDATE build_queue SET status = 'running' WHERE id = ?").run(two.job.id);
    const running = await api(`/api/james/builds/${two.job.id}/move`, { method: 'POST', body: JSON.stringify({ position: 3 }) });
    expect(running.status).toBe(409);
    await expect(running.json()).resolves.toMatchObject({ error: 'not_movable' });

    const history = db.prepare('SELECT job_id, actor_user_id, actor_label, via, old_position, new_position FROM build_queue_reorders ORDER BY id').all();
    expect(history).toEqual([
      { job_id: three.job.id, actor_user_id: 1, actor_label: 'James (API)', via: 'james_api', old_position: 3, new_position: 2 },
      { job_id: two.job.id, actor_user_id: 1, actor_label: 'James (API)', via: 'james_api', old_position: 3, new_position: 1 },
      { job_id: three.job.id, actor_user_id: 1, actor_label: 'James (API)', via: 'james_api', old_position: 3, new_position: 2 },
    ]);
    const docs = await (await api('/api/james/docs')).json();
    expect(docs.endpoints.map((e: { method: string; path: string }) => `${e.method} ${e.path}`)).toEqual(expect.arrayContaining(['GET /builds', 'POST /builds/{id}/move']));
  });
});

describe('notify_james: a human-directed bot message to James', () => {
  const H = '88888888-8888-4888-8888-888888888888';
  const OTHER = '99999999-9999-4999-8999-999999999999';
  let notifyBase: string;
  let notifyServer: Server;
  beforeAll(async () => {
    addConversation(H, 'Piper standing chat');
    addConversation(OTHER, 'Other chat');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1)').run(H, 'Piper');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.agentConversationId = req.get('x-test-agent') ?? undefined; next(); });
    const { createJamesNotifyRouter } = await import('../src/jamesLink/notifyRoutes.js');
    app.use('/api/james-notify', createJamesNotifyRouter(() => link));
    await new Promise<void>((resolve) => { notifyServer = app.listen(0, '127.0.0.1', resolve); });
    notifyBase = `http://127.0.0.1:${(notifyServer.address() as AddressInfo).port}`;
  });
  afterAll(() => { notifyServer?.close(); });
  const turnOf = (id: string) => getThread(db, id)!.turn;
  const notify = (agent: string | null, body: Record<string, unknown>) => fetch(`${notifyBase}/api/james-notify`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(agent ? { 'x-test-agent': agent } : {}) }, body: JSON.stringify(body),
  });

  it('refuses without a recent human message in this chat that names James', async () => {
    userTurn(H, 'h-bot', 'Wake: tell James the job finished', { kind: 'agent', from: 'x', to: 'y' });
    const botTurn = turnOf(H);
    expect((await (await notify(H, { text: 'hi', authority_turn: botTurn, idempotency_key: 'k-bot-0001' })).json()).error).toBe('authority_not_human');
    userTurn(H, 'h-james', 'From James: are you good?');
    expect((await (await notify(H, { text: 'hi', authority_turn: turnOf(H), idempotency_key: 'k-james-0001' })).json()).error).toBe('authority_not_human');
    expect((await (await notify(H, { text: 'hi', idempotency_key: 'k-none-0001' })).json()).error).toBe('authority_not_found');
    userTurn(H, 'h-plain', 'thanks for fixing it');
    expect((await (await notify(H, { text: 'hi', authority_turn: turnOf(H), idempotency_key: 'k-plain-0001' })).json()).error).toBe('authority_does_not_name_james');
    userTurn(OTHER, 'o-1', 'tell James we are done');
    expect((await (await notify(H, { text: 'hi', authority_turn: 99_999, idempotency_key: 'k-other-0001' })).json()).error).toBe('authority_not_found');
    expect((await notify(null, { text: 'hi', idempotency_key: 'k-noagent-01' })).status).toBe(403);
  });

  it('sends once on a human direction, replays by key, conflicts on new text, and never follows', async () => {
    fetchMock.mockClear();
    userTurn(H, 'h-nick', 'i fixed the setting. tell James you are good now');
    const nickTurn = turnOf(H);
    const first = await (await notify(H, { text: 'James: rates are good now.', idempotency_key: 'piper-test-0001' })).json();
    expect(first).toMatchObject({ ok: true, replay: false, thread_id: H, authority_turn: nickTurn, ledger_turn: nickTurn + 1, status: 'sent', attempts: 1, emailed_to: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(payload).toMatchObject({ type: 'veneer.push', push_id: first.push_id });
    expect(payload.items[0]).toMatchObject({ kind: 'notify', urgent: false, text: 'James: rates are good now.', thread: { id: H } });
    expect(fetchMock.mock.calls[0]![1].headers['idempotency-key']).toBe(`veneer-james-push-${first.push_id}`);
    const replay = await (await notify(H, { text: 'James: rates are good now.', idempotency_key: 'piper-test-0001' })).json();
    expect(replay).toMatchObject({ ok: true, replay: true, push_id: first.push_id, status: 'sent' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await notify(H, { text: 'different', idempotency_key: 'piper-test-0001' })).status).toBe(409);
    expect((await notify(OTHER, { text: 'James: rates are good now.', idempotency_key: 'piper-test-0001' })).status).toBe(409);
    const read = await (await fetch(`${notifyBase}/api/james-notify/piper-test-0001`, { headers: { 'x-test-agent': H } })).json();
    expect(read).toMatchObject({ push_id: first.push_id, status: 'sent' });
    expect((await fetch(`${notifyBase}/api/james-notify/piper-test-0001`, { headers: { 'x-test-agent': OTHER } })).status).toBe(404);
    expect(getThread(db, H)).toMatchObject({ followed: 0 });
    const ledger = db.prepare('SELECT direction, author, via, excerpt FROM james_thread_messages WHERE conversation_id = ? AND turn = ?').get(H, nickTurn + 1);
    expect(ledger).toEqual({ direction: 'from_veneer', author: 'veneer', via: 'notify_james', excerpt: 'James: rates are good now.' });
  });

  it('holds a failed notify for the digest without emailing or resending, and reads it back', async () => {
    fetchMock.mockImplementation(async () => new Response('bad', { status: 400 }));
    const deferred = await (await notify(H, { text: 'second note', idempotency_key: 'piper-test-0002' })).json();
    expect(deferred).toMatchObject({ status: 'deferred_digest', attempts: 2, emailed_to: null });
    expect(deferred.last_error).toContain('HTTP 400');
    expect(sent).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const again = await (await notify(H, { text: 'second note', idempotency_key: 'piper-test-0002' })).json();
    expect(again).toMatchObject({ replay: true, push_id: deferred.push_id, status: 'deferred_digest' });
    await link.tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('emails an urgent money or customer notice at once when the webhook fails', async () => {
    fetchMock.mockImplementation(async () => new Response('bad', { status: 400 }));
    expect((await notify(H, { text: 'x', idempotency_key: 'piper-test-0003', urgent_for_nick: 'maybe' })).status).toBe(400);
    const urgent = await (await notify(H, { text: 'Refund of $412 needs Nick today.', idempotency_key: 'piper-test-0004', urgent_for_nick: 'money' })).json();
    expect(urgent).toMatchObject({ status: 'emailed', attempts: 2, emailed_to: 'nicks@mail.grokbot.com' });
    expect(sent.map((m) => m.to)).toEqual(['nicks@mail.grokbot.com']);
    expect(sent[0]!.body).toContain('Refund of $412 needs Nick today.');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).items[0]).toMatchObject({ urgent_for_nick: 'money', urgent: true });
  });
});

describe('usage reduction: only actionable pushes, one daily digest', () => {
  const F = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // followed by James, started by Nick
  const G = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // a bot's standing chat James follows
  const J = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // a bot's standing chat James does not follow
  const posts = () => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
  beforeAll(async () => {
    clock = Date.parse('2026-10-22T18:00:00Z'); // 14:00 ET, after the earlier tests' clock
    for (const [id, title] of [[F, 'Nick shipping fix'], [G, 'Sage standing chat'], [J, 'Finn standing chat']] as const) {
      addConversation(id, title);
      await link.tick();
    }
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1), (?, ?, 1)').run(G, 'Sage', J, 'Finn');
    expect((await api(`/api/james/threads/${F}/follow`, { method: 'POST', body: JSON.stringify({ follow: true }) })).status).toBe(200);
    expect((await api(`/api/james/threads/${G}/follow`, { method: 'POST', body: JSON.stringify({ follow: true }) })).status).toBe(200);
  });

  it('never pushes a thread Nick started, even a followed one with a question', async () => {
    userTurn(F, 'f-1', 'Check the label printer');
    veneerReply(F, 'f-2', 'Progress: 40 of 120 labels reprinted.');
    veneerReply(F, 'f-3', 'All reprinted.\n\nShould I void the old batch?');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.prepare("SELECT push_id, disposition, kind, json_extract(detail_json, '$.actionable') AS actionable FROM james_push_events WHERE conversation_id = ? AND reason = 'reply'").all(F))
      .toEqual([
        { push_id: 0, disposition: 'suppressed', kind: 'nick_thread', actionable: null },
        { push_id: 0, disposition: 'suppressed', kind: 'nick_thread', actionable: null },
      ]);
    expect(getThread(db, F)).toMatchObject({ turn: 3, status: 'waiting_on_james' });
  });

  it('pushes a reply that carries a new decision for Nick once, with the question and options', async () => {
    db.prepare("UPDATE james_threads SET started_by = 'bot' WHERE conversation_id = ?").run(G);
    db.prepare(`INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id, created_at, updated_at)
                VALUES ('dec-1', ?, 'case-1', 'p-1', ?, 1, ?, ?)`).run(G, JSON.stringify({
      question: 'Refund $40 on order 100200300?', recommendation: 'Refund it', consequence: 'Customer waits', blocked_action: 'refund',
      choices: [{ id: 'yes', label: 'Refund $40', action: 'approve', answer: 'refund 40.00', recommended: true }, { id: 'no', label: 'Decline', action: 'reject' }],
      evidence_items: [{ kind: 'record', label: 'Order total', text: 'Order 100200300 total $40.00', source: { system: 'shopify' } }],
      as_of: { captured_at: '2026-10-22T17:59:00Z' },
    }), new Date(clock).toISOString(), new Date(clock).toISOString());
    veneerReply(G, 'g-1', 'Raised a refund decision for Nick.');
    await settle();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].items[0]).toMatchObject({
      kind: 'decision_for_nick', question: 'Refund $40 on order 100200300?', recommended_option: 'yes', consequence: 'Customer waits',
      options: [{ id: 'yes', label: 'Refund $40', value: 'refund 40.00', recommended: true }, { id: 'no', label: 'Decline', value: null, recommended: false }],
      facts: [{ label: 'Order total', text: 'Order 100200300 total $40.00', source: 'shopify', as_of: '2026-10-22T17:59:00Z' }],
      decisions: [{ decision_id: 'dec-1' }],
    });
    clock += PUSH_GAP_MS + 1;
    veneerReply(G, 'g-2', 'Still waiting on that decision.');
    await settle();
    expect(posts()).toHaveLength(1);
  });

  it('pushes a card even when Nick already wrote in that chat', async () => {
    clock += PUSH_GAP_MS + 1;
    db.prepare(`INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id, created_at, updated_at)
                VALUES ('dec-2', ?, 'case-2', 'p-2', ?, 1, ?, ?)`).run(G, JSON.stringify({ question: 'Reship?' }), new Date(clock - 60_000).toISOString(), new Date(clock - 60_000).toISOString());
    userTurn(G, 'g-nick', 'I see the reship question, give me a minute');
    veneerReply(G, 'g-nick', 'Okay, waiting on your reship answer.');
    await settle();
    expect(posts()[0].items).toEqual([expect.objectContaining({ kind: 'decision_for_nick', decision_event: 'opened', question: 'Reship?' })]);
  });

  it('pushes the answer to James in a chat he does not follow', async () => {
    clock += PUSH_GAP_MS + 1;
    const turn = getThread(db, J)!.turn;
    const res = await api(`/api/james/bots/Finn/message`, { method: 'POST', body: JSON.stringify({ text: 'Is the feed fixed?', expected_turn: turn }) });
    expect(res.status).toBe(200);
    userTurn(J, 'j-1', posted.at(-1)!.text);
    veneerReply(J, 'j-1', 'Yes, the feed is fixed and verified.');
    await settle();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].items[0]).toMatchObject({ kind: 'final_result', thread: { id: J } });
    veneerReply(J, 'j-2', 'Routine sweep: nothing new.');
    await settle();
    expect(posts()).toHaveLength(1);
  });

  it('holds a failed push for one digest email per day and never resends it', async () => {
    const K = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    addConversation(K, 'James label reprint');
    addDoc(K, 'user', 'From James for Nick: reprint the labels', new Date(clock).toISOString());
    await link.tick();
    expect(getThread(db, K)).toMatchObject({ started_by: 'james', followed: 0 });
    fetchMock.mockImplementation(async () => new Response('limit', { status: 400 }));
    clock += PUSH_GAP_MS + 1;
    veneerReply(K, 'k-4', 'Voided.\n\nAlso reprint the 24in batch?');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const held = db.prepare("SELECT id, status, emailed_to FROM james_pushes WHERE conversation_id = ? ORDER BY id DESC LIMIT 1").get(K) as { id: number; status: string; emailed_to: string | null };
    expect(held).toMatchObject({ status: 'deferred_digest', emailed_to: null });
    expect(sent).toEqual([]);
    clock += 3 * 3_600_000;
    await link.tick();
    expect(posts().filter((p) => p.push_id === held.id)).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2); // no question re-push
    // The webhook has been failing for 2+ hours: Nick is told once per outage.
    veneerReply(K, 'k-5', 'Done.\n\nShall I close this?');
    await link.tick();
    clock += PUSH_GAP_MS + 1;
    veneerReply(K, 'k-6', 'Ready.\n\nClose now?');
    await link.tick();
    expect(sent.map((m) => [m.to, m.subject])).toEqual([['nick@elkhartrvparts.com', '[VENEER] James webhook down for 2+ hours']]);
    sent.length = 0;

    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
    clock = Date.parse('2026-10-23T12:31:00Z'); // 8:31 ET
    const before = posts().length;
    await link.tick();
    expect(posts().filter((p) => p.type === 'veneer.heartbeat')).toHaveLength(0);
    expect(posts()).toHaveLength(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'nicks@mail.grokbot.com', subject: '[VENEER] Daily digest 2026-10-23' });
    expect(sent[0]!.body).toContain(`push ${held.id}`);
    expect(sent[0]!.body).toContain('Also reprint the 24in batch?');
    expect(sent[0]!.body).toContain('nick_thread (2):');
    expect(db.prepare('SELECT status, emailed_to, digest_date FROM james_pushes WHERE id = ?').get(held.id))
      .toEqual({ status: 'emailed', emailed_to: 'nicks@mail.grokbot.com', digest_date: '2026-10-23' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM james_pushes WHERE status = 'deferred_digest'").get()).toEqual({ n: 0 });
    clock += 60_000;
    await link.tick();
    clock += 3_600_000;
    await link.tick();
    expect(sent).toHaveLength(1);
  });
});

describe('scheduled checks push James only when action is needed', () => {
  const TASK = 'task-vendor-watch';
  const RUN1 = '55555555-5555-4555-8555-555555555501';
  const RUN2 = '55555555-5555-4555-8555-555555555502';
  const RUN3 = '55555555-5555-4555-8555-555555555503';
  const BOT = '55555555-5555-4555-8555-555555555504';
  const PROMPT = 'You are the test vendor reply watch (James for Nick, Oct 12): read the fixture inbox and alert on new vendor replies.';
  const pushesFor = (id: string) => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body)).filter((p) => p.type === 'veneer.push')
    .flatMap((p) => p.items).filter((i: { thread: { id: string } | null }) => i.thread?.id === id);
  const runText = (title: string) => `This is the scheduled run of “${title}”, due Monday, December 14, 2026 at 9:00 AM (America/New_York).\n\n${PROMPT}`;
  function addRun(id: string, runId: string) {
    addConversation(id, 'Test vendor reply watch — Dec 14, 2026');
    db.prepare("UPDATE conversations SET channel = 'automation' WHERE id = ?").run(id);
    db.prepare(`INSERT INTO scheduled_task_runs (id, scheduled_task_id, conversation_id, scheduled_for, trigger, status, started_at)
                VALUES (?, ?, ?, ?, 'scheduled', 'running', ?)`).run(runId, TASK, id, new Date(clock).toISOString(), new Date(clock).toISOString());
    link.onEvent(id, { type: 'turn_started', turnId: `${id}-t1`, role: 'user', text: runText('Test vendor reply watch'), at: new Date(clock).toISOString(), via: 'automation' });
  }
  let since: string;

  beforeAll(() => {
    clock = Date.parse('2026-12-14T14:00:00Z');
    since = new Date(clock - 1).toISOString();
    db.prepare(`INSERT INTO scheduled_tasks (id, user_id, assistant_id, name, prompt, schedule_json, timezone, provider)
                VALUES (?, 1, 1, 'Test vendor reply watch', ?, '{"kind":"interval","minutes":30}', 'America/New_York', 'claude')`).run(TASK, PROMPT);
  });

  it('classifies a scheduled run, a routine wake-up and an ordinary turn', () => {
    addRun(RUN1, 'run-1');
    expect(classifyCheckTurn(db, RUN1, { via: 'automation', originKind: null, text: runText('x') })).toMatchObject({
      kind: 'scheduled_task', name: 'Test vendor reply watch', task_id: TASK, run_id: 'run-1',
    });
    expect(classifyCheckTurn(db, RUN1, null)).toMatchObject({ kind: 'scheduled_task', task_id: TASK });
    expect(classifyCheckTurn(db, A, { via: 'web', originKind: null, text: 'From James: hi' })).toBeNull();
  });

  it('records a status-only run for the digest without pushing and closes its chat', async () => {
    expect(getThread(db, RUN1)!.started_by).toBe('james'); // the prompt mentions James, as live
    link.onEvent(RUN1, { type: 'text_final', turnId: `${RUN1}-t1`, markdown: 'No new qualifying vendor replies, so no alerts sent.', at: new Date(clock).toISOString() });
    link.onEvent(RUN1, { type: 'turn_done', turnId: `${RUN1}-t1`, outcome: 'completed' });
    await settle();
    expect(pushesFor(RUN1)).toHaveLength(0);
    const ev = db.prepare("SELECT disposition, detail_json FROM james_push_events WHERE conversation_id = ? AND reason = 'reply'").get(RUN1) as { disposition: string; detail_json: string };
    expect(ev.disposition).toBe('suppressed');
    expect(JSON.parse(ev.detail_json)).toMatchObject({ actionable: null, check: { kind: 'scheduled_task', name: 'Test vendor reply watch', task_id: TASK, run_id: 'run-1' } });
    expect(getThread(db, RUN1)!.status).toBe('done');
  });

  it('pushes a run that asks James a question, with context, and keeps it open', async () => {
    clock += 60_000;
    addRun(RUN2, 'run-2');
    veneerReply(RUN2, `${RUN2}-t1`, 'Fixture vendor replied with a new price for test SKU TEST-1.\n\nShould I forward it to purchasing?');
    await settle();
    const pushes = pushesFor(RUN2);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ kind: 'question_for_james', check: { task_id: TASK } });
    expect(pushes[0].context.how_we_got_here).toMatchObject({
      started_by: 'james',
      check: { kind: 'scheduled_task', name: 'Test vendor reply watch', purpose: PROMPT, schedule: { timezone: 'America/New_York' } },
    });
    expect(pushes[0].context.what_was_tried.at(-1)).toMatchObject({ from: 'veneer' });
    expect(pushes[0].context.what_was_tried.at(-1).text).toContain('TEST-1');
    expect(pushes[0].context.still_open).toMatchObject({ status: 'waiting_on_james', decisions_needing_nick: [] });
    expect(getThread(db, RUN2)!.status).toBe('waiting_on_james');
  });

  it('pushes a run that raised a decision for Nick, carrying the question', async () => {
    clock += PUSH_GAP_MS + 1;
    addRun(RUN3, 'run-3');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1)').run(RUN3, 'TestWatch');
    db.prepare(`INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id)
                VALUES ('dec-check-1', ?, 'test-case', 'p-1', ?, 1)`).run(RUN3, JSON.stringify({ question: 'Approve the fixture vendor credit of $0.00 for TEST-1?' }));
    veneerReply(RUN3, `${RUN3}-t1`, 'Raised a decision for Nick on the fixture vendor credit.');
    await settle();
    const pushes = pushesFor(RUN3);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ kind: 'decision_for_nick', question: 'Approve the fixture vendor credit of $0.00 for TEST-1?', decisions: [{ decision_id: 'dec-check-1', bot: 'TestWatch' }] });
    expect(pushes[0].context.still_open.decisions_needing_nick).toEqual([
      expect.objectContaining({ decision_id: 'dec-check-1', question: 'Approve the fixture vendor credit of $0.00 for TEST-1?' }),
    ]);
    expect(getThread(db, RUN3)!.status).toBe('open'); // an open decision keeps the run chat open
  });

  it('holds a routine wake-up in a followed standing chat for the digest without closing the chat', async () => {
    clock += 60_000;
    addConversation(BOT, 'Test standing bot');
    userTurn(BOT, 'bot-0', 'From James: please follow this chat');
    veneerReply(BOT, 'bot-0r', 'Following.');
    fetchMock.mockClear();
    db.prepare(`INSERT INTO bot_routines (id, conversation_id, created_by, name, instructions, kind, schedule_json, timezone, enabled)
                VALUES ('routine-1', ?, 1, 'Test inbox sweep', 'Sweep the fixture inbox every 30 minutes.', 'schedule', '{}', 'UTC', 1)`).run(BOT);
    db.prepare(`INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status, delivered_at)
                VALUES ('wake-r1', ?, 'bot-routine:routine-1:occ-1', 'Run your routine "Test inbox sweep".', ?, 'delivered', ?)`)
      .run(BOT, new Date(clock).toISOString(), new Date(clock).toISOString());
    link.onEvent(BOT, { type: 'turn_started', turnId: 'bot-w1', role: 'user', text: 'Hey, can you pick this back up for me?', at: new Date(clock).toISOString(), via: 'web', origin: { kind: 'wakeup', from: 'x', to: 'x' } });
    veneerReply(BOT, 'bot-w1', 'Sweep done; nothing new.');
    await settle();
    expect(pushesFor(BOT)).toHaveLength(0);
    const ev = db.prepare("SELECT detail_json FROM james_push_events WHERE conversation_id = ? AND reason = 'reply' ORDER BY id DESC LIMIT 1").get(BOT) as { detail_json: string };
    expect(JSON.parse(ev.detail_json).check).toMatchObject({ kind: 'routine', name: 'Test inbox sweep', task_id: 'routine-1' });
    expect(getThread(db, BOT)!.status).toBe('open');
  });

  it('still pushes James the answer to his own message in a run chat', async () => {
    clock += PUSH_GAP_MS + 1;
    const res = await api(`/api/james/threads/${RUN1}/reply`, { method: 'POST', body: JSON.stringify({ expected_turn: getThread(db, RUN1)!.turn, text: 'Why no alerts?' }) });
    expect(res.status).toBe(200);
    userTurn(RUN1, 'run1-james', posted.at(-1)!.text);
    veneerReply(RUN1, 'run1-james', 'The fixture inbox had no vendor mail since the last run.');
    await settle();
    expect(pushesFor(RUN1)).toHaveLength(1);
    expect(pushesFor(RUN1)[0]).toMatchObject({ kind: 'final_result', check: null });
  });

  it('groups check runs in the digest with their context', () => {
    const beat = link.heartbeatPayload(clock, since);
    const check = (beat.scheduled_checks as Array<Record<string, any>>).find((c) => c.check === `task:${TASK}`)!;
    expect(check).toMatchObject({
      name: 'Test vendor reply watch', kind: 'scheduled_task', runs: 3, pushed: 1, held_for_digest: 2,
      how_we_got_here: { purpose: PROMPT },
      last_run: { thread_id: RUN3 },
      last_actionable: { thread_id: RUN2, reason: 'question_for_james' },
    });
    expect(check.still_open.map((o: { thread_id: string }) => o.thread_id).sort()).toEqual([RUN2, RUN3].sort());
    expect((beat.scheduled_checks as Array<Record<string, any>>).find((c) => c.check === 'routine:routine-1')).toMatchObject({ runs: 1, pushed: 0 });
    const email = link.digestEmail(beat, []);
    expect(email.text).toContain('Scheduled checks (2):');
    expect(email.text).toContain('Test vendor reply watch · 3 run(s), 1 pushed, 2 held for this digest');
    expect(email.text).toContain('Nick: Approve the fixture vendor credit of $0.00 for TEST-1?');
  });
});

describe('push gate (build #1350): allowlist, batching, cap, urgent bypass, inbox', () => {
  const T = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'; // James-started thread
  const W = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2'; // a bot's chat with stopped wake chains and approved actions
  const items = () => fetchMock.mock.calls.flatMap((c) => JSON.parse(c[1].body).items ?? []);
  const batch = (at: number, urgent = 0) => db.prepare(
    "INSERT INTO james_pushes (kind, payload_json, status, created_at, urgent) VALUES ('batch', '{}', 'sent', ?, ?)",
  ).run(new Date(at).toISOString(), urgent);
  const notice = (kind: string, text: string, data?: Record<string, unknown>) => link.systemNotice({ conversationId: W, text, kind, data });
  beforeAll(async () => {
    clock = Date.parse('2027-01-05T15:00:00Z'); // 10:00 ET
    addConversation(T, 'James phone system');
    addDoc(T, 'user', 'From James for Nick: build the phone system', new Date(clock).toISOString());
    addConversation(W, 'Finn warehouse');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1)').run(W, 'FinnGate');
    await link.tick();
    await link.flush({ force: true });
    db.prepare('DELETE FROM james_pushes').run();
  });
  beforeEach(() => { clock += PUSH_GAP_MS + 1; });

  it('keeps build acks in the inbox, pushes an unmarked update even with work pending, and pushes the finished build', async () => {
    veneerReply(T, 't-ack', 'Build #1348 queued at position 2. I will report when it is done.');
    db.prepare(`INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status)
                VALUES ('gate-w1', ?, 'k', 'check later', ?, 'pending')`).run(T, new Date(clock + 3_600_000).toISOString());
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    veneerReply(T, 't-prog', 'Twilio number provisioned; wiring the IVR next.');
    await settle();
    expect(items()).toEqual([expect.objectContaining({ kind: 'update', marked: null, text: 'Twilio number provisioned; wiring the IVR next.' })]);
    await link.markUpdate({ conversationId: T, outcome: 'still_working' });
    veneerReply(T, 't-prog2', 'Still wiring the IVR.');
    await settle();
    expect(items()).toHaveLength(1);
    expect(db.prepare("SELECT kind FROM james_push_events WHERE conversation_id = ? AND reason = 'reply' ORDER BY id").all(T))
      .toEqual([{ kind: 'build_ack' }, { kind: 'update' }, { kind: 'progress' }]);
    fetchMock.mockClear();
    clock += PUSH_GAP_MS + 1;
    db.prepare("UPDATE conversation_wakeups SET status = 'delivered' WHERE id = 'gate-w1'").run();
    const job = db.prepare("INSERT INTO build_queue (user_id, conversation_id, title, brief, status) VALUES (1, ?, 'Phone', 'b', 'running')").run(T);
    veneerReply(T, 't-done', 'Build #1348 is done and committed; deployment pending a restart.');
    await settle();
    expect(items()).toEqual([expect.objectContaining({ kind: 'final_result', text: 'Build #1348 is done and committed; deployment pending a restart.' })]);
    db.prepare("UPDATE build_queue SET status = 'done' WHERE id = ?").run(job.lastInsertRowid);
  });

  it('drops a repeat of the same item within 24 hours to the inbox', async () => {
    veneerReply(T, 't-r1', 'Phone tree is live.');
    await settle();
    clock += PUSH_GAP_MS + 1;
    veneerReply(T, 't-r2', 'Phone tree is live.');
    await settle();
    expect(items().map((i: { kind: string }) => i.kind)).toEqual(['final_result']);
    expect(db.prepare("SELECT kind FROM james_push_events WHERE conversation_id = ? ORDER BY id DESC LIMIT 1").get(T)).toEqual({ kind: 'duplicate' });
  });

  it('never pushes a stopped wake chain or a slow approved action; pushes a blocked one urgently, unless Nick is active', async () => {
    expect(await notice('wake_chain_stopped', 'Wake-up chain stopped after 3 runs.')).toMatchObject({ ok: true, push_id: null, status: 'inbox' });
    expect(await notice('approved_action_stuck', 'Finn has not done it (open).', { state_before: 'open' })).toMatchObject({ status: 'inbox' });
    expect(fetchMock).not.toHaveBeenCalled();
    // Same notice again the same day: nothing new.
    expect(await notice('wake_chain_stopped', 'Wake-up chain stopped after 3 runs.')).toMatchObject({ status: 'duplicate' });
    // Blocked, and inside the batch window of a fresh push: still goes at once.
    batch(clock - 60_000);
    const blocked = await notice('approved_action_stuck', 'Finn is blocked: forklift down.', { state_before: 'blocked' });
    expect(blocked).toMatchObject({ ok: true, status: 'sent' });
    expect(items()).toEqual([expect.objectContaining({ kind: 'failure', urgent: true, system: 'approved_action_stuck' })]);
    // Nick is on the floor working this chat: no push.
    userTurn(W, 'w-nick', 'I am loading the Irvine pickup myself');
    expect(await notice('approved_action_stuck', 'Finn is blocked: pallet missing.', { state_before: 'blocked' })).toMatchObject({ status: 'inbox' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps other pushes at 12 per ET day with one cap_reached item; replies and urgent items bypass the cap', async () => {
    db.prepare('DELETE FROM james_pushes').run();
    for (let i = 0; i < 11; i += 1) batch(clock - (i + 3) * 5 * 60_000);
    // 11 earlier today (all after midnight ET): the next is the 12th and carries cap_reached.
    await notice('brock_relay_recovered', 'Brock relay recovered: first.');
    await settle();
    expect(items().map((i: { kind: string }) => i.kind)).toEqual(['final_result', 'cap_reached']);
    clock += PUSH_GAP_MS + 1;
    expect(await notice('brock_relay_recovered', 'Brock relay recovered: second.')).toMatchObject({ status: 'queued' });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT kind, push_id FROM james_push_events WHERE conversation_id = ? ORDER BY id DESC LIMIT 1").get(W)).toEqual({ kind: 'final_result', push_id: null });
    veneerReply(T, 't-c2', 'Call recording retention set to 30 days.');
    await settle();
    expect(items().slice(2).map((i: { text: string }) => i.text)).toEqual(['Brock relay recovered: second.', 'Call recording retention set to 30 days.']);
    // A break still goes at once, past the cap and inside the window.
    expect(await notice('brock_relay_alert', 'Brock relay down: 3 events undelivered.')).toMatchObject({ status: 'sent' });
    expect(items().at(-1)).toMatchObject({ kind: 'failure', urgent: true });
  });

  it('serves the inbox in the push item shape with a forward-only ack cursor', async () => {
    const all = await (await api('/api/james/inbox?limit=200')).json();
    expect(all.ok).toBe(true);
    const kinds = all.items.map((i: { kind: string }) => i.kind);
    expect(kinds).toEqual(expect.arrayContaining(['build_ack', 'progress', 'duplicate', 'wake_chain_stopped', 'approved_action_stuck', 'final_result']));
    expect(all.items.find((i: { kind: string }) => i.kind === 'build_ack')).toMatchObject({ pushed: false, no_reread: true, thread: { id: T } });
    const firstAck = (db.prepare("SELECT MIN(id) AS id FROM james_push_events WHERE conversation_id = ? AND kind = 'build_ack'").get(T) as { id: number }).id;
    const page = await (await api(`/api/james/inbox?since=${firstAck - 1}&limit=2&pushed=0&kinds=build_ack,progress`)).json();
    expect(page.items.map((i: { kind: string }) => i.kind)).toEqual(['build_ack', 'progress']);
    expect(page.more).toBe(false);
    const ack = await (await api('/api/james/inbox/ack', { method: 'POST', body: JSON.stringify({ through: page.next_cursor }) })).json();
    expect(ack).toMatchObject({ ok: true, acked_through: page.next_cursor });
    await api('/api/james/inbox/ack', { method: 'POST', body: JSON.stringify({ through: 1 }) });
    const after = await (await api('/api/james/inbox?kinds=build_ack,progress')).json();
    expect(after).toMatchObject({ acked_through: page.next_cursor, items: [] });
    expect((await api('/api/james/inbox?limit=0')).status).toBe(400);
  });

  it('drops a pending decision that was answered before the batch went out', async () => {
    const D2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3';
    addConversation(D2, 'Bot decision chat');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1)').run(D2, 'GateBot');
    await link.tick();
    db.prepare("UPDATE james_threads SET started_by = 'bot', followed = 1 WHERE conversation_id = ?").run(D2);
    db.prepare("DELETE FROM james_pushes WHERE kind = 'batch'").run();
    batch(clock - 30_000); // a push just went out: the card waits out the minute
    db.prepare(`INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id, created_at, updated_at)
                VALUES ('dec-gate', ?, 'c', 'p', '{"question":"Reorder?"}', 1, ?, ?)`).run(D2, new Date(clock).toISOString(), new Date(clock).toISOString());
    veneerReply(D2, 'd2-1', 'Raised a reorder decision.');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    db.prepare("UPDATE bot_decisions SET state = 'decided' WHERE id = 'dec-gate'").run();
    clock += PUSH_GAP_MS + 1;
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.prepare("SELECT kind, push_id FROM james_push_events WHERE conversation_id = ? AND reason = 'reply'").get(D2)).toEqual({ kind: 'progress', push_id: 0 });
    expect(db.prepare("SELECT kind, push_id FROM james_push_events WHERE conversation_id = ? AND reason = 'notify'").get(D2)).toEqual({ kind: 'stale', push_id: 0 });
  });
});

describe('report_to_james (build #1351): routine runs set to report to James', () => {
  const TB = 'ffffffff-ffff-4fff-8fff-fffffffffff1'; // a bot with reporting routines
  const OB = 'ffffffff-ffff-4fff-8fff-fffffffffff2'; // another bot
  let rBase: string;
  let rServer: Server;
  const items = () => fetchMock.mock.calls.flatMap((c) => JSON.parse(c[1].body).items ?? []);
  const report = (agent: string, body: Record<string, unknown>) => fetch(`${rBase}/api/james-notify/report`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-agent': agent }, body: JSON.stringify({ category: 'failure', case_key: String(body.idempotency_key), ...body }),
  });
  const routine = (id: string, chat: string, flag: number, enabled = 1) => db.prepare(
    `INSERT INTO bot_routines (id, conversation_id, created_by, name, instructions, kind, schedule_json, timezone, enabled, report_to_james)
     VALUES (?, ?, 1, ?, 'watch', 'schedule', '{"type":"daily","time":"10:00"}', 'America/New_York', ?, ?)`,
  ).run(id, chat, `Routine ${id}`, enabled, flag);
  let n = 0;
  function routineRun(chat: string, routineId: string) {
    n += 1;
    db.prepare(`INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status, delivered_at)
                VALUES (?, ?, ?, 'Run your routine', ?, 'delivered', ?)`)
      .run(`rw-${n}`, chat, `bot-routine:${routineId}:occ-${n}`, new Date(clock).toISOString(), new Date(clock).toISOString());
    link.onEvent(chat, { type: 'turn_started', turnId: `rt-${n}`, role: 'user', text: 'Run your routine', at: new Date(clock).toISOString(), via: 'web', origin: { kind: 'wakeup', from: chat, to: chat } });
    return `rt-${n}`;
  }
  beforeAll(async () => {
    clock = Date.parse('2027-01-06T15:00:00Z');
    addConversation(TB, 'Tess standing chat');
    addConversation(OB, 'Other bot');
    db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1), (?, ?, 1)').run(TB, 'TessR', OB, 'OtherR');
    routine('r-flag', TB, 1);
    routine('r-plain', TB, 0);
    routine('r-other', OB, 1);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.agentConversationId = req.get('x-test-agent') ?? undefined; next(); });
    const { createJamesNotifyRouter } = await import('../src/jamesLink/notifyRoutes.js');
    app.use('/api/james-notify', createJamesNotifyRouter(() => link));
    await new Promise<void>((resolve) => { rServer = app.listen(0, '127.0.0.1', resolve); });
    rBase = `http://127.0.0.1:${(rServer.address() as AddressInfo).port}`;
    await link.tick();
    db.prepare('DELETE FROM james_pushes').run();
  });
  afterAll(() => { rServer?.close(); });
  beforeEach(() => { clock += PUSH_GAP_MS + 1; });

  it('is refused outside a flagged routine run of this bot', async () => {
    userTurn(TB, 'tb-human', 'Please check the backlog');
    let res = await report(TB, { text: 'x', idempotency_key: 'rep-ordinary-1' });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('not_a_reporting_routine');
    routineRun(TB, 'r-plain');
    res = await report(TB, { text: 'x', idempotency_key: 'rep-plain-01' });
    expect((await res.json()).detail).toContain('not set to report to James');
    routineRun(TB, 'r-other');
    expect((await (await report(TB, { text: 'x', idempotency_key: 'rep-other-01' })).json()).detail).toContain('does not belong');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pushes a report from a flagged run as a routine_alert, obeying the window, and replays by key', async () => {
    routineRun(TB, 'r-flag');
    const first = await (await report(TB, { text: 'Caller 574-555-0101 asked for a callback at 9:10 and got none; root cause: intake saved no callback task; fix in motion.', idempotency_key: 'rep-flag-0001' })).json();
    expect(first).toMatchObject({ ok: true, status: 'sent' });
    expect(items()).toEqual([expect.objectContaining({ kind: 'routine_alert', urgent: false, routine: expect.objectContaining({ id: 'r-flag', name: 'Routine r-flag' }), thread: expect.objectContaining({ id: TB }) })]);
    expect((await (await report(TB, { text: 'Caller 574-555-0101 asked for a callback at 9:10 and got none; root cause: intake saved no callback task; fix in motion.', idempotency_key: 'rep-flag-0001' })).json())).toMatchObject({ replay: true, push_id: first.push_id });
    expect((await report(TB, { text: 'changed', idempotency_key: 'rep-flag-0001' })).status).toBe(409);
    // A second non-urgent report inside the window waits for the next batch.
    clock += 60_000;
    routineRun(TB, 'r-flag');
    expect(await (await report(TB, { text: 'Second finding.', idempotency_key: 'rep-flag-0002' })).json()).toMatchObject({ status: 'queued', push_id: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getThread(db, TB)).toMatchObject({ followed: 0 });
  });

  it('sends an urgent report at once inside the window and past the daily cap', async () => {
    await link.flush();
    db.prepare('DELETE FROM james_pushes').run();
    for (let i = 0; i < 12; i += 1) db.prepare("INSERT INTO james_pushes (kind, payload_json, status, created_at, urgent) VALUES ('batch', '{}', 'sent', ?, 0)").run(new Date(clock - (i + 1) * 60_000).toISOString());
    fetchMock.mockClear();
    routineRun(TB, 'r-flag');
    const urgent = await (await report(TB, { text: 'Phone line down: 3 calls dropped at greeting since 9:40.', idempotency_key: 'rep-urgent-01', urgent_for_nick: 'phone' })).json();
    expect(urgent).toMatchObject({ ok: true, status: 'sent' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(payload.urgent).toBe(true);
    expect(payload.items.at(-1)).toMatchObject({ kind: 'routine_alert', urgent: true, urgent_for_nick: 'phone' });
  });
});

describe('long messages', () => {
  const E = 'ffffffff-1465-4555-8555-555555555555';
  const brief = 'Meeting “brief” – naïve café 会议 😀. ';
  const long = (n: number) => brief.repeat(Math.floor(n / brief.length)).padEnd(n, '.');
  const post = async (p: string, body: unknown, key?: string) => { const res = await api(p, { method: 'POST', body: JSON.stringify(body) }, key); return { status: res.status, body: await res.json() as any }; };
  beforeAll(() => {
    addConversation(E, 'Sage'); ensureThread(db, E);
    db.prepare("INSERT INTO projects (id, slug, name) VALUES ('long-p', 'long-p', 'Long')").run();
    db.prepare("INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, 'LongBot', 1)").run(E);
  });
  beforeEach(() => { posted.length = 0; savedFiles.length = 0; });

  it('delivers 89,710 characters inline and reads them back whole', async () => {
    const text = long(89_710);
    const created = await post('/api/james/threads', { project_id: 'long-p', title: 'Meeting', text });
    expect(created.status).toBe(201);
    expect(posted[0]!.text.endsWith(text)).toBe(true);
    expect(savedFiles).toEqual([]);
    const read = await (await api(`/api/james/threads/${created.body.thread_id}`)).json() as any;
    expect(read.messages.at(-1).text === text).toBe(true);
  });

  it.each(['thread', 'reply', 'bot'])('attaches the whole text of 600,000 characters: %s', async (kind) => {
    const text = long(600_000);
    let result;
    if (kind === 'thread') result = await post('/api/james/threads', { project_id: 'long-p', title: 'Huge', text });
    else if (kind === 'bot') result = await post('/api/james/bots/LongBot/message', { text });
    else result = await post(`/api/james/threads/${E}/reply`, { expected_turn: getThread(db, E)?.turn ?? 0, text });
    expect(result.body.ok).toBe(true);
    expect(savedFiles).toHaveLength(1);
    expect(savedFiles[0]!.text === text).toBe(true);
    expect(posted[0]!.text).toContain(`- /data/uploads/x/${savedFiles[0]!.name}`);
    expect(posted[0]!.text.length).toBeLessThan(INLINE_TEXT_MAX);
    const row = db.prepare("SELECT excerpt FROM james_thread_messages WHERE conversation_id = ? AND author = 'james' ORDER BY turn DESC LIMIT 1").get(result.body.thread_id) as { excerpt: string };
    expect(row.excerpt === text).toBe(true);
  });

  it('checks the key before the body and says when a request is too large', async () => {
    const huge = { text: 'x'.repeat(33 * 1024 * 1024) };
    expect((await post('/api/james/bots/LongBot/message', huge)).status).toBe(413);
    const res = await api('/api/james/threads', { method: 'POST', body: '{broken' }, 'wrong-key');
    expect(res.status).toBe(401);
    expect((await api('/api/james/threads', { method: 'POST', body: '{broken' })).status).toBe(400);
  });
});
