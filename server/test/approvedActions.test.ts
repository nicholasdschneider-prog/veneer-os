import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { backfillThreads } from '../src/jamesLink/registry.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { createApprovedActionRouter } from '../src/jamesLink/approvedActionRoutes.js';
import { JamesLink } from '../src/jamesLink/service.js';
import { detectApproval, FOLLOW_UP_MS } from '../src/jamesLink/approvedActions.js';

// Fixture data only: made-up bots, chats, orders and tickets. No Shopify, OrderOps or webhook is reached.
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const KEY = 'test-james-key';
const TESS = 'aaaaaaaa-0000-4000-8000-000000000001';
const SAGE = 'aaaaaaaa-0000-4000-8000-000000000002';
const PLAIN = 'aaaaaaaa-0000-4000-8000-000000000003';
const TASK = 'aaaaaaaa-0000-4000-8000-000000000004';
const TICKET_CHAT = 'aaaaaaaa-0000-4000-8000-000000000005';
const ORDER = '199900001'; // fictional order number
const MINUTE = 60_000;

let db: Database.Database;
let clock = Date.parse('2026-12-14T16:00:00Z');
const posted: Array<{ id: string; text: string }> = [];
const fetchMock = vi.fn();
let failPost = false;
let link: JamesLink;
let server: Server;
let base: string;
let agentConversation = TESS;

function addConversation(id: string, title: string) {
  db.prepare(
    `INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id) VALUES (?, 1, 1, ?, 'codex', ?)`,
  ).run(id, title, `${id}-native`);
}
const api = (p: string, init: RequestInit = {}) =>
  fetch(`${base}/api/james${p}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers ?? {}) } });
const agent = (p: string, init: RequestInit = {}, as = TESS) => {
  agentConversation = as;
  return fetch(`${base}/api/approved-actions${p}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
};
const advance = (ms: number) => { clock += ms; };
const pushes = () => db.prepare("SELECT * FROM james_push_events WHERE reason = 'notify' ORDER BY id").all() as Array<{ conversation_id: string; detail_json: string }>;

async function sendApproved(bot: string, text: string, extra: Record<string, unknown> = {}) {
  const res = await api(`/bots/${bot}/message`, { method: 'POST', body: JSON.stringify({ text, ...extra }) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'owner@example.com', 'Owner', 'owner')").run();
  for (const [id, title] of [[TESS, 'Tess'], [SAGE, 'Sage'], [PLAIN, 'Plain chat'], [TASK, 'Tess task'], [TICKET_CHAT, 'Tess ticket']] as const) addConversation(id, title);
  db.prepare('INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, ?, 1), (?, ?, 1)').run(TESS, 'Tess', SAGE, 'Sage');
  db.prepare("INSERT INTO bot_tasks (id, owner_conversation_id, title, task_conversation_id) VALUES ('task-1', ?, 'Fixture task', ?)").run(TESS, TASK);
  link = new JamesLink({
    db,
    getSecret: (name) => (name === 'VENEER_JAMES_API_KEY' ? KEY : null),
    fetch: fetchMock as unknown as typeof fetch,
    mailer: { async send() { return { messageId: 'm' }; }, async search() { return []; } },
    now: () => clock,
    publicOrigin: 'https://veneer.example.com',
    postToChat: async (id, text) => {
      if (failPost) throw new Error('runner down');
      posted.push({ id, text });
      return { disposition: 'running' };
    },
    statusOf: async () => 'idle',
    sleep: async () => undefined,
  });
  backfillThreads(db, clock);
  const app = express();
  app.use('/api/james', createJamesRouter(db, link, (name) => (name === 'VENEER_JAMES_API_KEY' ? KEY : null)));
  app.use('/api/approved-actions', express.json(), (req, _res, next) => { req.agentConversationId = agentConversation; next(); }, createApprovedActionRouter(() => link));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => { server?.close(); db?.close(); });

beforeEach(() => {
  posted.length = 0;
  failPost = false;
  // The webhook is not configured in tests, so a push is recorded and fails delivery without any network call.
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('no network in tests'));
  db.prepare("UPDATE approved_actions SET state = 'cancelled', next_check_at = NULL").run();
});

describe('detectApproval', () => {
  it('finds Nick\'s quoted approval, the order and the ticket', () => {
    expect(detectApproval(`Nick approved the replacement label for #${ORDER} on ticket ABC123: “print it today”. Please do it.`)).toEqual({
      approval_quote: 'print it today', order_ref: ORDER, ticket_ref: 'ABC123',
    });
  });
  it('falls back to the sentence when the approval is paraphrased', () => {
    expect(detectApproval('Nick OK\'d the refund. Go.')?.approval_quote).toBe('Nick OK\'d the refund.');
  });
  it('ignores messages without an approval from Nick', () => {
    expect(detectApproval('Please check the order status for 199900002.')).toBeNull();
    expect(detectApproval('Sage approved "the label".')).toBeNull();
  });
});

describe('intake', () => {
  it('tracks a detected approval to a bot, tells the bot its id, and is idempotent per James message', async () => {
    const text = `Nick approved the replacement label for ${ORDER}: "send the replacement today".`;
    const first = await sendApproved('Tess', text, {});
    expect(first.status).toBe(200);
    expect(first.body.approved_action).toMatchObject({ state: 'open', created: true, detected: true });
    const id = first.body.approved_action.id as string;
    expect(posted.at(-1)!.text).toContain(`[Approved action ${id}`);
    const row = link.approved.get(id)!;
    expect(row).toMatchObject({ conversation_id: TESS, order_ref: ORDER, approval_quote: 'send the replacement today', push_count: 0 });
    expect(Date.parse(row.next_check_at!)).toBe(clock + FOLLOW_UP_MS);

    // Same Idempotency-Key replays without a second record or post.
    const keyed = { method: 'POST', headers: { 'Idempotency-Key': 'james-fixture-key-1' }, body: JSON.stringify({ text: `${text} (keyed)` }) };
    const a = await (await api('/bots/Sage/message', keyed)).json() as Record<string, any>;
    const before = posted.length;
    const b = await (await api('/bots/Sage/message', keyed)).json() as Record<string, any>;
    expect(b.approved_action.id).toBe(a.approved_action.id);
    expect(posted.length).toBe(before);

    // James re-sending the same approval for the same order reuses the open record.
    const again = await sendApproved('Tess', text);
    expect(again.body.approved_action).toMatchObject({ id, created: false });
    expect(link.approved.list({ conversationId: TESS, states: ['open'] })).toHaveLength(1);
  });

  it('takes an explicit approved_action and refuses it for a chat that is not a bot', async () => {
    const explicit = await sendApproved('Sage', 'Please buy the part for the fixture order.', { approved_action: { approval_quote: 'buy it', order_ref: '199900003' } });
    expect(explicit.body.approved_action).toMatchObject({ created: true, detected: false });
    expect(link.approved.get(explicit.body.approved_action.id)!.order_ref).toBe('199900003');

    const res = await api(`/threads/${PLAIN}/reply`, { method: 'POST', body: JSON.stringify({ expected_turn: 0, text: 'x', approved_action: { approval_quote: 'do it' } }) });
    expect(res.status).toBe(400);
    expect((await res.json() as Record<string, unknown>).error).toBe('not_a_bot');
  });

  it('does not track ordinary James messages', async () => {
    const res = await sendApproved('Tess', 'How many tickets are open?');
    expect(res.body.approved_action).toBeUndefined();
  });

  it('removes the record when the message never reached the bot', async () => {
    failPost = true;
    const res = await sendApproved('Tess', 'Nick approved it: "refund 199900009".');
    expect(res.status).toBe(502);
    expect(db.prepare("SELECT COUNT(*) AS n FROM approved_actions WHERE order_ref = '199900009'").get()).toEqual({ n: 0 });
  });
});

describe('follow-through', () => {
  async function fresh(order: string, bot = 'Tess') {
    const res = await sendApproved(bot, `Nick approved the label for ${order}: "print the label for ${order}".`);
    posted.length = 0;
    return res.body.approved_action.id as string;
  }

  it('re-sends after 15 quiet minutes, then pushes James exactly once 15 minutes later', async () => {
    const id = await fresh('199900010');
    advance(14 * MINUTE);
    expect((await link.approved.sweep()).repushed).not.toContain(id);
    advance(MINUTE);
    expect((await link.approved.sweep()).repushed).toEqual([id]);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.id).toBe(TESS);
    expect(posted[0]!.text).toContain(`[Approved action follow-up · ${id}]`);
    expect(posted[0]!.text).toContain("Nick's approval: “print the label for 199900010”");
    expect(link.approved.get(id)!.push_count).toBe(1);

    advance(14 * MINUTE);
    expect((await link.approved.sweep()).escalated).toEqual([]);
    const before = pushes().length;
    advance(MINUTE);
    expect((await link.approved.sweep()).escalated).toEqual([id]);
    const notices = pushes().slice(before);
    expect(notices).toHaveLength(1);
    const detail = JSON.parse(notices[0]!.detail_json);
    expect(detail.system).toBe('approved_action_stuck');
    expect(detail.data).toMatchObject({ approved_action_id: id, order_ref: '199900010', bot: 'Tess' });
    expect(detail.text).toContain('Tess has not done an approved action after a second push');
    expect(link.approved.get(id)).toMatchObject({ state: 'escalated', next_check_at: null });

    // Nothing more, ever: no further bot re-sends or James pushes.
    advance(120 * MINUTE);
    const later = await link.approved.sweep();
    expect(later).toEqual({ repushed: [], escalated: [], cancelled: [] });
    expect(posted).toHaveLength(1);
    expect(pushes().length).toBe(before + 1);
  });

  it('progress resets the 15-minute clock', async () => {
    const id = await fresh('199900011');
    advance(10 * MINUTE);
    const res = await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'progress', note: 'Rate shopping the replacement label' }) });
    expect(res.status).toBe(200);
    advance(10 * MINUTE); // 20 minutes since James, 10 since progress
    expect((await link.approved.sweep()).repushed).toEqual([]);
    advance(5 * MINUTE);
    expect((await link.approved.sweep()).repushed).toEqual([id]);
    expect(posted[0]!.text).toContain('Rate shopping the replacement label');
  });

  it('a blocker re-sends at once with the reason, and a second blocker goes to James', async () => {
    const id = await fresh('199900012');
    await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'blocked', note: 'ShipStation session expired' }) });
    expect((await link.approved.sweep()).repushed).toEqual([id]);
    expect(posted[0]!.text).toContain('You reported a blocker: “ShipStation session expired”');
    const before = pushes().length;
    await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'blocked', note: 'Still cannot sign in' }) });
    expect((await link.approved.sweep()).escalated).toEqual([id]);
    expect(pushes().length).toBe(before + 1);
    expect(JSON.parse(pushes().at(-1)!.detail_json).text).toContain('Still cannot sign in');
  });

  it('done requires evidence and the ticket note, and stops all follow-up', async () => {
    const id = await fresh('199900013');
    const noEvidence = await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'done', ticket_note: 'Replacement label printed and sent.' }) });
    expect(noEvidence.status).toBe(400);
    expect((await noEvidence.json() as Record<string, string>).code).toBe('evidence_required');
    const noNote = await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'done', evidence: 'FIXTURE-TRACK-1' }) });
    expect((await noNote.json() as Record<string, string>).code).toBe('ticket_note_required');

    // The bot may confirm from its own task chat.
    const done = await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'done', evidence: 'FIXTURE-TRACK-1', ticket_note: 'Replacement label printed, tracking FIXTURE-TRACK-1.' }) }, TASK);
    expect(done.status).toBe(200);
    expect(link.approved.get(id)).toMatchObject({ state: 'done', evidence: 'FIXTURE-TRACK-1', next_check_at: null });
    advance(60 * MINUTE);
    expect(await link.approved.sweep()).toEqual({ repushed: [], escalated: [], cancelled: [] });
    expect(posted).toHaveLength(0);
  });

  it('done on a ticket owned inside Veneer needs a note on that ticket', async () => {
    db.prepare("INSERT OR IGNORE INTO business_teams (id, name, owner_id) VALUES ('team-fixture', 'Fixture', 1)").run();
    db.prepare(`INSERT INTO cs_tickets (id, team_id, orderops_ticket_id, owner_conversation_id, ticket_conversation_id) VALUES ('tk-1', 'team-fixture', 'FIX001', ?, ?)`).run(TESS, TICKET_CHAT);
    const res = await sendApproved('Tess', 'Nick approved the reship on ticket FIX001: "reship it".');
    const id = res.body.approved_action.id as string;
    expect(link.approved.get(id)!.ticket_ref).toBe('FIX001');
    const body = { id, status: 'done', evidence: 'FIXTURE-TRACK-2', ticket_note: 'Reship label printed, tracking FIXTURE-TRACK-2.' };
    const missing = await agent('/confirm', { method: 'POST', body: JSON.stringify(body) }, TICKET_CHAT);
    expect(missing.status).toBe(409);
    db.prepare("INSERT INTO cs_ticket_messages (id, ticket_id, direction, author, body, at) VALUES ('n1', 'tk-1', 'note', 'bot', ?, ?)").run(body.ticket_note, new Date(clock + 1000).toISOString());
    const ok = await agent('/confirm', { method: 'POST', body: JSON.stringify(body) }, TICKET_CHAT);
    expect(ok.status).toBe(200);
    expect(link.approved.get(id)!.state).toBe('done');
  });

  it('another bot cannot confirm, and a failed re-send is retried by the next sweep', async () => {
    const id = await fresh('199900014');
    const foreign = await agent('/confirm', { method: 'POST', body: JSON.stringify({ id, status: 'done', evidence: 'x12', ticket_note: 'not my action at all' }) }, SAGE);
    expect(foreign.status).toBe(404);
    advance(FOLLOW_UP_MS);
    failPost = true;
    await link.approved.sweep();
    expect(link.approved.get(id)!.push_count).toBe(0);
    failPost = false;
    expect((await link.approved.sweep()).repushed).toEqual([id]);
    expect(posted).toHaveLength(1);
  });

  it('James can list and cancel; a cancelled action is never pushed', async () => {
    const id = await fresh('199900015');
    const list = await (await api('/approved-actions?state=open')).json() as Record<string, any>;
    expect(list.approved_actions.map((a: { id: string }) => a.id)).toContain(id);
    const cancelled = await (await api(`/approved-actions/${id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'Fixture done by hand' }) })).json() as Record<string, any>;
    expect(cancelled.approved_action.state).toBe('cancelled');
    advance(60 * MINUTE);
    expect((await link.approved.sweep()).repushed).toEqual([]);
  });

  it('the minute tick runs the sweep', async () => {
    const id = await fresh('199900016', 'Sage');
    advance(FOLLOW_UP_MS);
    await link.tick();
    expect(link.approved.get(id)!.push_count).toBe(1);
    expect(posted.some((p) => p.id === SAGE && p.text.includes(id))).toBe(true);
  });
});
