import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { migrate } from '../src/db/migrate.js';
import { createBotService, proposalSchema, type Actor } from '../src/bots/service.js';
import { retainEvidenceBytes } from '../src/bots/decisionEvidence.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { createJamesDecisionRouter } from '../src/jamesLink/decisionRoutes.js';
import { JamesLink } from '../src/jamesLink/service.js';
import type { AppContext } from '../src/context.js';
import type { UserRow } from '../src/db/db.js';

const MIGRATIONS = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZEAAAAAASUVORK5CYII=', 'base64');
const KEY = 'james-key-for-tests';

describe('James decision cards', () => {
  let db: Database.Database, dir: string, ctx: AppContext, nick: Actor, sage: Actor, clock: number, link: JamesLink, base: string, server: Server;
  let posts: Array<Record<string, any>>;
  const items = () => posts.flatMap((p) => p.items as Array<Record<string, any>>);
  const svc = () => createBotService(db);

  function seed(target: Database.Database) {
    target.prepare("INSERT INTO users(id,email,display_name,role) VALUES(1,'owner@test.invalid','Nick','owner')").run();
    target.prepare("INSERT INTO users(id,email,display_name,role) VALUES(2,'mack@test.invalid','Mackenzie','member')").run();
    target.prepare("INSERT INTO business_teams(id,name,owner_id) VALUES('team','Team',1)").run();
    target.prepare("INSERT INTO business_team_members(team_id,user_id,role) VALUES('team',2,'member')").run();
    for (const [id, name] of [['sage-chat', 'Sage'], ['piper-chat', 'Piper']] as const) {
      target.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,visibility,business_team_id) VALUES(?,1,1,?,'claude',?,'team','team')").run(id, name, id);
      target.prepare('INSERT INTO bot_registrations(conversation_id,name,registered_by) VALUES(?,?,1)').run(id, name);
      target.prepare("INSERT INTO business_bot_members(conversation_id,team_id,role) VALUES(?,'team','bot')").run(id);
    }
  }
  async function start() {
    nick = { user: db.prepare('SELECT * FROM users WHERE id=1').get() as UserRow };
    sage = { ...nick, conversationId: 'sage-chat' };
    ctx = { db, config: { dataDir: dir, appPublicOrigin: 'https://example.test' }, manager: { listSessionFiles: vi.fn(async () => []) } } as unknown as AppContext;
    const secret = (n: string) => ({ VENEER_JAMES_API_KEY: KEY, JAMES_WEBHOOK_URL: 'https://grok.example.test/hook', JAMES_WEBHOOK_KEY: 'hook' } as Record<string, string>)[n] ?? null;
    link = new JamesLink({
      db, getSecret: secret, now: () => clock, publicOrigin: 'https://example.test', sleep: async () => undefined,
      fetch: (async (_u: unknown, init: RequestInit) => { posts.push(JSON.parse(String(init.body))); return new Response('{}'); }) as unknown as typeof fetch,
      mailer: { send: async () => ({ messageId: 'm' }), search: async () => [] },
      postToChat: async () => ({ disposition: 'running' }), statusOf: async () => 'idle',
    });
    const app = express();
    app.use('/api/james', createJamesRouter(db, link, secret, undefined, createJamesDecisionRouter(ctx, { fetchAttachment: async () => ({ error: 'none', status: 404 }) })));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/james`;
  }
  beforeEach(async () => {
    posts = []; clock = Date.parse('2027-01-05T15:00:00Z');
    dir = mkdtempSync(join(tmpdir(), 'james-decisions-'));
    db = new Database(':memory:'); db.pragma('foreign_keys=ON');
    migrate(db, MIGRATIONS); seed(db);
    await start();
  });
  afterEach(async () => { await new Promise<void>((r) => server.close(() => r())); db.close(); rmSync(dir, { recursive: true, force: true }); });

  const proposal = (extra: Record<string, unknown> = {}) => proposalSchema.parse({
    question: 'Release eight shades to Irvine for $381?', recommendation: 'Release them.', consequence: 'Spends $381.',
    blocked_action: 'Send revised PO 1218638 for $381.', assignee_id: 1,
    choices: [{ id: 'release', label: 'Release eight shades for $381', action: 'approve', answer: '381.00', recommended: true }, { id: 'hold', label: 'Hold the release', action: 'defer' }],
    ...extra,
  });
  const raise = (extra: Record<string, unknown> = {}, actor = sage) => svc().raise(actor, { source_key: 's', proposal_key: crypto.randomUUID(), proposal: proposal(extra) });
  const get = async (p: string, key = KEY) => { const r = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${key}` } }); return { status: r.status, body: await r.json() as any }; };
  const post = async (p: string, body: unknown, idem: string | null = crypto.randomUUID()) => {
    const r = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(idem ? { 'idempotency-key': idem } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, replay: r.headers.get('idempotent-replay'), body: await r.json() as any };
  };
  const stored = (id: string) => db.prepare('SELECT * FROM bot_decisions WHERE id=?').get(id) as { state: string; version: number; answer_json: string | null };
  const wake = (id: string) => (db.prepare("SELECT w.reason FROM conversation_wakeups w JOIN bot_decision_events e ON e.id=w.id WHERE e.decision_id=? ORDER BY w.rowid DESC LIMIT 1").get(id) as { reason: string } | undefined)?.reason ?? '';
  const pass = async (ms = 61_000) => { clock += ms; link.syncCards(); await link.flush(); };

  it('lists open cards for Nick by default and filters by bot, assignee and state', async () => {
    const mine = raise(); const theirs = raise({ assignee_id: 2 }); const piper = raise({}, { ...nick, conversationId: 'piper-chat' });
    expect((await get('/decisions', 'wrong')).status).toBe(401);
    const all = await get('/decisions');
    expect(all.body.decisions.map((d: any) => d.decision_id).sort()).toEqual([mine.id, piper.id].sort());
    expect(all.body).toMatchObject({ total: 2, next_offset: null });
    expect((await get('/decisions?bot=piper')).body.decisions.map((d: any) => d.decision_id)).toEqual([piper.id]);
    expect((await get('/decisions?assignee=Mackenzie')).body.decisions[0]).toMatchObject({ decision_id: theirs.id, can_answer: false, assignee: 'Mackenzie' });
    expect((await get('/decisions?assignee=all&limit=2')).body).toMatchObject({ total: 3, next_offset: 2 });
    expect((await get('/decisions?state=answered')).body.total).toBe(0);
    expect((await get('/decisions?state=bogus')).status).toBe(400);
    expect((await get('/decisions?bot=nobody')).status).toBe(404);
  });

  it('shows one card with its options, evidence, discussion and files behind the key', async () => {
    const sha256 = retainEvidenceBytes(ctx, png, 'image/png');
    const d = raise({ evidence_items: [
      { kind: 'image', label: 'shade.png', source: { system: 'chat_file', conversation_id: 'sage-chat', path: '/x/shade.png' }, sha256, retained: true },
      { kind: 'record', label: 'PO', source: { system: 'shopify', order_id: '1' }, text: 'PO total $381.' },
    ] });
    svc().reply(sage, d.id, 'note-1', 'Irvine confirmed the price.');
    const { body } = await get(`/decisions/${d.id.slice(0, 8)}`);
    expect(body.decision).toMatchObject({
      decision_id: d.id, version: 1, can_answer: true, recommended_option: 'release', consequence: 'Spends $381.',
      bot: { name: 'Sage', thread_id: 'sage-chat' }, facts: [{ label: 'PO', text: 'PO total $381.' }],
      discussion: [{ author: 'Sage', by_bot: true, text: 'Irvine confirmed the price.' }],
    });
    expect(body.decision.options[0]).toMatchObject({ id: 'release', value: '381.00', action: 'approve' });
    const url = (body.decision.files[0].url as string).replace('https://example.test/api/james', base);
    expect((await fetch(url)).status).toBe(401);
    const file = await fetch(url, { headers: { authorization: `Bearer ${KEY}` } });
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await file.arrayBuffer()).equals(png)).toBe(true);
    expect((await get(`/decisions/${d.id}/files/1/ev-9`)).status).toBe(404);
    expect((await get('/decisions/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('answers a money card as Nick with his words, wakes the bot with a build pass, and replays once', async () => {
    const d = raise();
    const body = { expected_version: 1, choice_id: 'release', nick_quote: 'Yeah, release them' };
    const first = await post(`/decisions/${d.id}/answer`, body, 'answer-key-0001');
    expect(first.body).toMatchObject({ ok: true, decision: { state: expect.stringMatching(/decided|action_pending/), can_answer: false, answer: { outcome: 'answered', action: 'approve', value: '381.00', answered_by: 'Nick', answered_via: 'james_api', relayed_by: { name: 'James', quote: 'Yeah, release them' } } } });
    expect(JSON.parse(stored(d.id).answer_json!)).toMatchObject({ action: 'approve', choice_id: 'release', actor_id: 1, relayed_by: { name: 'James', quote: 'Yeah, release them' } });
    expect(wake(d.id)).toContain('Yeah, release them');
    expect(wake(d.id)).toContain('passed on by James');
    expect(wake(d.id)).toContain('[Build pass');
    const events = () => (db.prepare("SELECT COUNT(*) n FROM bot_decision_events WHERE decision_id=? AND kind='answered'").get(d.id) as { n: number }).n;
    const again = await post(`/decisions/${d.id}/answer`, body, 'answer-key-0001');
    expect(again).toMatchObject({ status: 200, replay: 'true' });
    // The stored response is lost (a crash): the card's own history still answers the retry without a second answer.
    db.prepare('DELETE FROM james_idempotency').run();
    expect((await post(`/decisions/${d.id}/answer`, body, 'answer-key-0001')).status).toBe(200);
    expect(events()).toBe(1);
    expect((await post(`/decisions/${d.id}/answer`, body, 'answer-key-0002'))).toMatchObject({ status: 409, body: { error: 'already_answered', card: { answer: { value: '381.00' } } } });
  });

  it('records a typed answer without turning it into an approval', async () => {
    const d = raise();
    expect((await post(`/decisions/${d.id}/answer`, { expected_version: 1, text: 'Release six, hold two', nick_quote: 'do six, hold two' })).status).toBe(200);
    expect(JSON.parse(stored(d.id).answer_json!)).toMatchObject({ action: 'custom', answer: 'Release six, hold two', relayed_by: { quote: 'do six, hold two' } });
  });

  it('refuses an answer without a key, a quote or exactly one choice', async () => {
    const d = raise(); const url = `/decisions/${d.id}/answer`;
    expect((await post(url, { expected_version: 1, choice_id: 'release', nick_quote: 'yes' }, null)).body.error).toBe('idempotency_key_required');
    for (const body of [{ expected_version: 1, choice_id: 'release' }, { expected_version: 1, choice_id: 'release', nick_quote: '  ' }, { expected_version: 1, nick_quote: 'yes' },
      { expected_version: 1, choice_id: 'release', text: 'x', nick_quote: 'yes' }, { choice_id: 'release', nick_quote: 'yes' }]) {
      expect(await post(url, body)).toMatchObject({ status: 400, body: { error: 'invalid_body' } });
    }
    expect((await post(url, { expected_version: 1, choice_id: 'nope', nick_quote: 'yes' }))).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(stored(d.id).state).toBe('needs_input');
  });

  it('refuses an old version, a stale card and a card that is not Nick\'s', async () => {
    const d = raise();
    svc().revise(sage, d.id, 1, 'rev-1', proposal({ question: 'Release eight shades for $402?' }));
    expect(await post(`/decisions/${d.id}/answer`, { expected_version: 1, choice_id: 'release', nick_quote: 'yes' })).toMatchObject({ status: 409, body: { error: 'version_mismatch', card: { version: 2, question: 'Release eight shades for $402?' } } });
    db.prepare('UPDATE bot_decisions SET stale_json=? WHERE id=?').run(JSON.stringify({ reason: 'customer_replied', detail: 'The customer replied', since: new Date(clock).toISOString() }), d.id);
    expect(await post(`/decisions/${d.id}/answer`, { expected_version: 2, choice_id: 'release', nick_quote: 'yes' })).toMatchObject({ status: 409, body: { error: 'stale', card: { can_answer: false } } });
    const theirs = raise({ assignee_id: 2 });
    expect(await post(`/decisions/${theirs.id}/answer`, { expected_version: 1, choice_id: 'release', nick_quote: 'yes' })).toMatchObject({ status: 403, body: { error: 'not_allowed' } });
    expect([stored(d.id).state, stored(theirs.id).state]).toEqual(['needs_input', 'needs_input']);
  });

  it('claims an exclusive shared question before answering, and leaves a colleague\'s claim alone', async () => {
    db.prepare("INSERT INTO employee_workspaces(user_id) VALUES(2)").run();
    db.prepare("INSERT INTO employee_bot_access(user_id,conversation_id) VALUES(2,'sage-chat')").run();
    db.prepare("INSERT INTO shared_bot_queues(conversation_id) VALUES('sage-chat')").run();
    const d = raise();
    expect((await post(`/decisions/${d.id}/answer`, { expected_version: 1, choice_id: 'release', nick_quote: 'yes' })).status).toBe(200);
    const held = raise();
    svc().handle({ user: db.prepare('SELECT * FROM users WHERE id=2').get() as UserRow }, held.id, 1, 'claim-m', 'claim', 0);
    expect(await post(`/decisions/${held.id}/answer`, { expected_version: 1, choice_id: 'release', nick_quote: 'yes' })).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(stored(held.id).state).toBe('needs_input');
  });

  it('lets a discussion message decide the card only when it carries Nick\'s words', async () => {
    const d = raise();
    const mine = await post(`/decisions/${d.id}/discuss`, { expected_version: 1, text: 'Approve this please' });
    expect(mine.body.decision.discussion.at(-1).text).toContain("not Nick's decision");
    const message = () => (db.prepare('SELECT id FROM bot_decision_threads WHERE decision_id=? ORDER BY rowid DESC LIMIT 1').get(d.id) as { id: string }).id;
    expect(() => svc().recordDiscussionDecision(sage, d.id, message(), 1, 'approve')).toThrow(/version-bound human/);
    expect(stored(d.id).state).toBe('needs_input');
    expect((await post(`/decisions/${d.id}/discuss`, { expected_version: 7, text: 'hello' })).body.error).toBe('version_mismatch');
    expect((await post(`/decisions/${d.id}/discuss`, { expected_version: 1, text: 'He is sure.', nick_quote: 'Go ahead' })).status).toBe(200);
    svc().recordDiscussionDecision(sage, d.id, message(), 1, 'approve');
    expect(stored(d.id).state).not.toBe('needs_input');
  });

  it('dismisses only an answered card', async () => {
    const d = raise();
    expect((await post(`/decisions/${d.id}/dismiss`, { expected_version: 1 })).status).toBe(409);
    await post(`/decisions/${d.id}/answer`, { expected_version: 1, choice_id: 'hold', nick_quote: 'not now' });
    expect((await post(`/decisions/${d.id}/dismiss`, { expected_version: 1 })).body.decision.dismissed).toBe(true);
  });

  it('pushes each card once as it opens, changes and closes, without following the bot', async () => {
    const d = raise(); raise({ assignee_id: 2 });
    await pass();
    expect(items()).toEqual([expect.objectContaining({ kind: 'decision_for_nick', decision_event: 'opened', question: 'Release eight shades to Irvine for $381?', decisions: [expect.objectContaining({ decision_id: d.id, version: 1, bot: 'Sage' })], answer: expect.objectContaining({ url: `https://example.test/api/james/decisions/${d.id}/answer` }) })]);
    await pass(); await pass();
    expect(posts).toHaveLength(1);
    svc().revise(sage, d.id, 1, 'rev-1', proposal({ question: 'Release eight shades for $402?' }));
    await pass();
    expect(items().at(-1)).toMatchObject({ kind: 'decision_for_nick', decision_event: 'changed', question: 'Release eight shades for $402?' });
    svc().choose(nick, d.id, 2, 'web-1', 'hold', '', 'this_case');
    await pass();
    expect(items().at(-1)).toMatchObject({ kind: 'decision_closed', decision_event: 'answered', answer: null, outcome: { action: 'defer', choice_label: 'Hold the release', answered_by: 'Nick', answered_via: 'veneer' } });
    const w = raise(); await pass();
    svc().withdraw(sage, w.id, 1, 'wd', { reason: 'Shipped', evidence: 'read' });
    await pass();
    expect(items().at(-1)).toMatchObject({ decision_event: 'withdrawn' });
    expect(posts).toHaveLength(5);
  });

  it('reports a stale card once, does not echo James\'s own answer, and skips a card answered before the push', async () => {
    const s = raise(); const j = raise(); await pass();
    db.prepare('UPDATE bot_decisions SET stale_json=? WHERE id=?').run(JSON.stringify({ reason: 'customer_replied', detail: 'The customer replied', since: new Date(clock - 9e8).toISOString() }), s.id);
    await post(`/decisions/${j.id}/answer`, { expected_version: 1, choice_id: 'hold', nick_quote: 'no' });
    await pass();
    expect(items().slice(2)).toEqual([expect.objectContaining({ decision_event: 'stale', outcome: { detail: 'The customer replied' } })]);
    svc().withdrawStaleQuestions(1, clock);
    await pass();
    expect(items()).toHaveLength(3);
    const quick = raise();
    svc().choose(nick, quick.id, 1, 'web-q', 'hold', '', 'this_case');
    await pass();
    expect(items()).toHaveLength(3);
  });

  it('sends cards and replies past the daily cap, holds other items, and releases them the next ET day', async () => {
    for (let i = 0; i < 12; i += 1) db.prepare("INSERT INTO james_pushes(kind,payload_json,status,created_at,urgent) VALUES('batch','{}','sent',?,0)").run(new Date(clock - (i + 2) * 600_000).toISOString());
    const calm = () => link.systemNotice({ conversationId: 'sage-chat', text: `Recovered ${clock}.`, kind: 'brock_relay_recovered' });
    expect(await calm()).toMatchObject({ status: 'queued', push_id: null });
    await pass(11 * 60_000);
    expect(posts).toHaveLength(0);
    const held = (await get('/inbox?limit=200')).body.items;
    expect(held).toEqual([expect.objectContaining({ kind: 'final_result', pushed: false, held: true })]);
    // Midnight ET passes: it goes out by itself.
    clock = Date.parse('2027-01-06T05:01:00Z');
    await link.flush();
    expect(items()).toEqual([expect.objectContaining({ kind: 'final_result' })]);
    // Capped again: a card still goes, carries the held item along, and is not counted.
    for (let i = 0; i < 12; i += 1) db.prepare("INSERT INTO james_pushes(kind,payload_json,status,created_at,urgent) VALUES('batch','{}','sent',?,0)").run(new Date(clock).toISOString());
    clock += 120_000; await calm(); raise(); await pass();
    expect(items().slice(1).map((i) => i.kind)).toEqual(['final_result', 'decision_for_nick']);
    expect(db.prepare('SELECT cap_exempt FROM james_pushes ORDER BY id DESC LIMIT 1').get()).toEqual({ cap_exempt: 1 });
    db.prepare("INSERT INTO james_threads(conversation_id,started_by,last_activity) VALUES('piper-chat','james',?) ON CONFLICT(conversation_id) DO UPDATE SET started_by='james'").run(new Date(clock).toISOString());
    clock += 61_000;
    link.onEvent('piper-chat', { type: 'text_final', turnId: 't1', markdown: 'The page is fixed.', at: new Date(clock).toISOString() });
    link.onEvent('piper-chat', { type: 'turn_done', turnId: 't1', outcome: 'completed' });
    await link.flush();
    expect(items().at(-1)).toMatchObject({ kind: 'final_result', text: 'The page is fixed.' });
  });

  it('starts silently for cards that were already open when the update arrives', async () => {
    const old = mkdtempSync(join(tmpdir(), 'james-migrations-'));
    try {
      for (const f of readdirSync(MIGRATIONS).filter((n) => n < '0210')) cpSync(join(MIGRATIONS, f), join(old, f));
      await new Promise<void>((r) => server.close(() => r())); db.close();
      db = new Database(':memory:'); db.pragma('foreign_keys=ON');
      migrate(db, old); seed(db); await start();
      const d = raise();
      migrate(db, MIGRATIONS);
      await pass();
      expect(posts).toHaveLength(0);
      svc().choose(nick, d.id, 1, 'web-1', 'hold', '', 'this_case');
      await pass();
      expect(items()).toEqual([expect.objectContaining({ decision_event: 'answered' })]);
    } finally { rmSync(old, { recursive: true, force: true }); }
  });

  it('documents the current version', async () => {
    const { body } = await get('/docs');
    expect(body.version).toBe(10);
    expect(body.endpoints.filter((e: any) => e.path.startsWith('/decisions'))).toHaveLength(6);
  });
});
