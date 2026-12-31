import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { getThread, listThreads } from '../src/jamesLink/registry.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { createJamesNotifyRouter } from '../src/jamesLink/notifyRoutes.js';
import { jamesThreadNote, linkedPaths } from '../src/jamesLink/outcomes.js';
import { JamesLink } from '../src/jamesLink/service.js';

/** Build #1503 step 1: bots state the outcome, nothing is hidden, and archived means archived. */
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const T = '234ee8bd-0000-4000-8000-000000000001';
const LANE = '234ee8bd-0000-4000-8000-000000000002';
const NICK = '234ee8bd-0000-4000-8000-000000000003';
const RUN = '234ee8bd-0000-4000-8000-000000000004';
let db: Database.Database;
let clock = Date.parse('2026-12-31T18:00:00Z');
let link: JamesLink;
let server: Server;
let base: string;
let dir: string;
const webhook = vi.fn();
const items = () => webhook.mock.calls.flatMap((c) => JSON.parse(c[1].body).items ?? []);
const kinds = () => items().map((i: { kind: string }) => i.kind);
let n = 0;

function chat(id: string, title: string, extra: { side?: string; channel?: string } = {}) {
  db.prepare("INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, side_chat_of, channel) VALUES (?, 1, 1, ?, 'claude', ?, ?, ?)")
    .run(id, title, `${id}-n`, extra.side ?? null, extra.channel ?? 'web');
}
function start(id: string, kind?: 'wakeup' | 'build') {
  n += 1;
  link.onEvent(id, { type: 'turn_started', turnId: `t${n}`, role: 'user', text: 'carry on', at: new Date(clock).toISOString(), via: 'web', ...(kind ? { origin: { kind, from: id, to: id } } : {}) } as never);
  return `t${n}`;
}
async function finish(id: string, turnId: string, markdown: string) {
  link.onEvent(id, { type: 'text_final', turnId, markdown, at: new Date(clock).toISOString() } as never);
  link.onEvent(id, { type: 'turn_done', turnId, outcome: 'completed' } as never);
  await link.flush();
}
const mark = async (agent: string, body: Record<string, unknown>, lane?: string) => {
  const res = await fetch(`${base}/notify/mark`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent': agent, ...(lane ? { 'x-lane': lane } : {}) }, body: JSON.stringify(body) });
  return { http: res.status, ...(await res.json() as Record<string, any>) };
};
const api = (p: string) => fetch(`${base}/api/james${p}`, { headers: { authorization: 'Bearer k' } });
const wake = () => db.prepare("INSERT INTO conversation_wakeups (id, conversation_id, wake_key, reason, scheduled_for, status) VALUES (?, ?, ?, 'later', ?, 'pending')").run(`w${n}`, T, `k${n}`, '2027-01-01T00:00:00Z');
const card = (id: string, extra: Record<string, unknown>) => db.prepare(
  "INSERT INTO bot_decisions (id, conversation_id, source_key, proposal_key, proposal_json, assignee_id, created_at, updated_at) VALUES (?, ?, ?, 'p', ?, 1, ?, ?)",
).run(id, T, id, JSON.stringify({ question: 'May I approve the app request?', ...extra }), new Date(clock).toISOString(), new Date(clock).toISOString());
const choices = { choices: [{ id: 'yes', label: 'Approve it', action: 'approve it', answer: 'approve', recommended: true }, { id: 'no', label: 'Leave it', action: 'leave it', answer: 'decline' }], recommendation: 'It is view only.' };

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'james-outcomes-'));
  fs.writeFileSync(path.join(dir, 'all (1).png'), 'png-bytes');
  fs.writeFileSync(path.join(dir, 'other.png'), 'x');
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'o@example.com', 'Owner', 'owner')").run();
  chat(T, 'Address check'); chat(LANE, 'Bot coordination', { side: T }); chat(NICK, 'Nick chat'); chat(RUN, 'Sweep', { channel: 'automation' });
  link = new JamesLink({
    db, getSecret: (name) => ({ JAMES_WEBHOOK_URL: 'https://g.example.com/h', JAMES_WEBHOOK_KEY: 'h', VENEER_JAMES_API_KEY: 'k' } as Record<string, string>)[name] ?? null,
    fetch: webhook as unknown as typeof fetch,
    mailer: { async send() { return { messageId: 'm' }; }, async search() { return []; } },
    now: () => clock, publicOrigin: 'https://v.example.com', postToChat: async () => ({}), statusOf: async () => 'idle', sleep: async () => undefined,
    fileInfo: (file) => (file.startsWith(dir) && fs.existsSync(file) ? { name: path.basename(file), size: fs.statSync(file).size } : null),
    fileRefusal: async () => null,
  });
  await link.tick();
  db.prepare("UPDATE james_threads SET started_by = 'james', followed = 1 WHERE conversation_id = ?").run(T);
  const app = express();
  app.use('/api/james', createJamesRouter(db, link, () => 'k'));
  app.use(express.json());
  app.use((req, _res, next) => { req.agentConversationId = req.get('x-agent'); req.agentExecutionConversationId = req.get('x-lane') ?? req.get('x-agent'); next(); });
  app.use('/notify', createJamesNotifyRouter(() => link));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { clock += 11 * 60_000; webhook.mockReset(); webhook.mockImplementation(async () => new Response('{}', { status: 200 })); });

describe('the three address-check messages the old gate hid (thread 234ee8bd)', () => {
  it('turn 8: built and deployed, with "Needs Nick" in the middle and a wake-up pending', async () => {
    const t = start(T, 'build'); wake();
    await finish(T, t, 'The address check is built and deployed.\n\n## Needs Nick: a fee\n\n**May I submit it?** Until then the old one stays.\n\n## Tests\nAll passed.\n\nAt 5:30 PM I will post the first results.');
    expect(kinds()).toEqual(['update']);
    expect(items()[0]).toMatchObject({ marked: null, text: expect.stringContaining('May I submit it?') });
  });
  it('turn 14: "I need one yes from Nick first"', async () => {
    const t = start(T, 'build');
    await finish(T, t, 'The registration is not submitted yet. I need one yes from Nick first.\n\nTomorrow\'s go-live is still on track.');
    expect(kinds()).toEqual(['update']);
  });
  it('turn 24: the go-live report with mockups, written in a wake-up turn', async () => {
    const image = path.join(dir, 'all (1).png');
    const t = start(T, 'wakeup');
    await finish(T, t, `The address check went live at 1:00 PM ET.\n\n![Yes, change, no reply](${image})\n\n${'Detail. '.repeat(900)}`);
    expect(kinds()).toEqual(['update']);
    const [item] = items();
    expect(item.text.length).toBeGreaterThan(7_000);
    expect(item.attachments).toEqual([{ name: 'all (1).png', label: 'Yes, change, no reply', size: 9, url: `https://v.example.com/api/james/threads/${T}/files?path=${encodeURIComponent(image)}` }]);
    const file = await api(new URL(item.attachments[0].url).pathname.replace('/api/james', '') + new URL(item.attachments[0].url).search);
    expect([file.status, file.headers.get('content-type'), await file.text()]).toEqual([200, 'image/png', 'png-bytes']);
    // Not named in the thread: not served.
    expect((await api(`/threads/${T}/files?path=${encodeURIComponent(path.join(dir, 'other.png'))}`)).status).toBe(404);
  });
});

describe('mark_james_update', () => {
  it('finished carries one ready message for Nick with links', async () => {
    const t = start(T, 'wakeup');
    expect(await mark(T, { outcome: 'finished', nick_message: 'The address check is live. Mockups attached.', attachments: [{ path: path.join(dir, 'other.png'), label: 'Mockups' }] })).toMatchObject({ ok: true, attachments: 1 });
    await finish(T, t, 'Live since 1:00 PM.');
    expect(items()).toEqual([expect.objectContaining({
      kind: 'final_result', marked: 'finished', next_step: expect.stringContaining('nick_handoff'),
      nick_handoff: expect.objectContaining({ message: 'The address check is live. Mockups attached.', attachments: [expect.objectContaining({ name: 'other.png', label: 'Mockups' })] }),
    })]);
    expect(getThread(db, T)!.status).toBe('open');
  });
  it('needs_nick from an ordinary chat carries its question and recommended answer', async () => {
    const t = start(T, 'build');
    expect(await mark(T, { outcome: 'needs_nick' })).toMatchObject({ http: 409, error: 'question_required' });
    expect(await mark(T, { outcome: 'needs_nick', question: 'May I approve the app request?', recommended_answer: 'Yes; it is view only.' })).toMatchObject({ ok: true, decision_id: null });
    await finish(T, t, 'One yes needed from Nick; everything else is ready.');
    expect(items()).toEqual([expect.objectContaining({
      kind: 'decision_for_nick', marked: 'needs_nick', decisions: [], text: 'One yes needed from Nick; everything else is ready.', next_step: expect.stringContaining('with reply'),
      nick_handoff: expect.objectContaining({ message: 'May I approve the app request?\n\nRecommended: Yes; it is view only.', recommended_answer: 'Yes; it is view only.', record_answer: null }),
    })]);
    expect(getThread(db, T)!.status).toBe('waiting_on_james');
  });
  it('needs_nick from a registered bot needs a card with a recommendation, and goes as one item with it', async () => {
    db.prepare("INSERT INTO bot_registrations (conversation_id, name, registered_by) VALUES (?, 'CheckBot', 1)").run(T);
    const t = start(T, 'build');
    expect(await mark(T, { outcome: 'needs_nick', question: 'q', recommended_answer: 'a' })).toMatchObject({ http: 409, error: 'decision_card_required' });
    card('bare', {});
    expect(await mark(T, { outcome: 'needs_nick' })).toMatchObject({ http: 409, detail: expect.stringContaining('no recommended answer') });
    db.prepare("UPDATE bot_decisions SET state = 'decided' WHERE id = 'bare'").run();
    card('good', choices);
    expect(await mark(T, { outcome: 'needs_nick' })).toMatchObject({ ok: true, decision_id: 'good' });
    await finish(T, t, 'The card is up.');
    const cards = items().filter((i: { decisions: { decision_id: string }[] }) => i.decisions.some((d) => d.decision_id === 'good'));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      kind: 'decision_for_nick', marked: 'needs_nick', decision_event: 'opened', text: 'The card is up.',
      nick_handoff: { message: 'May I approve the app request?\n\nRecommended: Approve it. It is view only.', record_answer: expect.objectContaining({ method: 'POST' }) },
    });
    db.prepare("UPDATE bot_decisions SET state = 'decided' WHERE id = 'good'").run();
    link.syncCards(); await link.flush({ force: true });
    db.prepare('UPDATE bot_registrations SET active = 0 WHERE conversation_id = ?').run(T);
  });
  it('still_working is recorded only, and a mark never leaks into the next turn', async () => {
    let t = start(T, 'wakeup');
    await mark(T, { outcome: 'still_working', next_action: 'Check the first order' });
    await finish(T, t, 'Checked; nothing yet. Is it late?');
    expect(kinds().filter((k: string) => k !== 'decision_closed')).toEqual([]);
    expect(getThread(db, T)!.status).toBe('waiting_on_veneer');
    clock += 11 * 60_000;
    t = start(T, 'wakeup');
    await finish(T, t, 'First order went through.');
    expect(kinds()).toContain('update');
  });
  it('only works in the chat James reads', async () => {
    start(NICK);
    expect(await mark(NICK, { outcome: 'finished' })).toMatchObject({ ok: true, next: expect.stringContaining('nothing is pushed') });
    expect(await mark(T, { outcome: 'finished' }, LANE)).toMatchObject({ http: 403 });
    expect(await mark(T, { outcome: 'finished', attachments: [{ path: '/etc/hosts' }] })).toMatchObject({ http: 400, error: 'attachment_refused' });
    expect(await mark(T, { outcome: 'maybe' })).toMatchObject({ http: 400 });
    expect(jamesThreadNote(db, T)).toContain('mark_james_update');
    expect(jamesThreadNote(db, NICK)).toContain('nothing is pushed');
    expect([LANE, RUN].map((id) => jamesThreadNote(db, id))).toEqual([null, null]);
  });
  it('sends one item per thread, the latest, with earlier messages inside it', async () => {
    await finish(T, start(T), 'Part one is in.');
    webhook.mockClear();
    clock += 1_000;
    await finish(T, start(T), 'Part two is in.');
    clock += 1_000;
    await finish(T, start(T), 'Part three is in.');
    expect(webhook).not.toHaveBeenCalled();
    clock += 61_000;
    await link.flush();
    expect(items()).toEqual([expect.objectContaining({ text: 'Part three is in.', earlier_updates: [expect.objectContaining({ text: 'Part two is in.' })] })]);
  });
});

describe('archived means archived', () => {
  const ids = (filter: Parameters<typeof listThreads>[1]) => listThreads(db, { limit: 500, ...filter }).threads.map((t) => t.conversation_id);
  it('follows conversations.archived whoever changes it', () => {
    db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(NICK);
    expect(getThread(db, NICK)).toMatchObject({ status: 'archived', archived_at: expect.any(String) });
    expect(ids({})).not.toContain(NICK);
    expect(ids({ statuses: ['open', 'waiting_on_veneer'] })).not.toContain(NICK);
    expect(ids({ statuses: ['archived'] })).toContain(NICK);
    db.prepare('UPDATE conversations SET archived = 0 WHERE id = ?').run(NICK);
    expect(getThread(db, NICK)).toMatchObject({ status: 'open', archived_at: null });
  });
  it('keeps an archived chat archived when James closes it', async () => {
    db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(NICK);
    expect(await link.changeStatus(NICK, 'close')).toMatchObject({ ok: true, thread: { status: 'archived' } });
    expect(await link.changeStatus(NICK, 'reopen')).toMatchObject({ ok: true, thread: { status: 'open' } });
  });
  it('separates real conversations from background', async () => {
    expect(ids({ background: false }).sort()).toEqual([T, NICK].sort());
    expect(ids({ background: true }).sort()).toEqual([LANE, RUN].sort());
    const body = await (await api('/threads?background=0')).json() as { total: number; threads: { background: boolean }[] };
    expect([body.total, body.threads.every((t) => !t.background)]).toEqual([2, true]);
  });
});

it('finds linked files, with spaces and parentheses, but not web links or code', () => {
  expect(linkedPaths('[a](/x/My File.md) ![b](</y/z 1.png>) [c](https://e.com/q) `n` [d](/p/all (1).png)\n```\n[e](/no.md)\n```').map((f) => f.path))
    .toEqual(['/x/My File.md', '/y/z 1.png', '/p/all (1).png']);
});
