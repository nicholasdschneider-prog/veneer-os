import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HudFrame, HudSegment } from '../src/callHud/contract.js';
import { CallService, type CallServiceOptions } from '../src/callHud/service/calls.js';
import { createCallServer } from '../src/callHud/service/server.js';
import { ProviderRefused, type BridgeOptions, type HudPhone } from '../src/callHud/twilio.js';
import { hudCall, hudSegments, type HudCallRow } from '../src/callHud/view.js';
import { migrate } from '../src/db/migrate.js';
import { ensurePhoneReservation, phoneBusy, reservePhone } from '../src/voice/phoneReservation.js';

vi.mock('../src/callHud/matcher.js', () => ({
  createCardMatcher: (cards: { id: string; title: string }[]) => {
    const shown = new Set<string>();
    return { push: (_speaker: string, text: string) => cards.filter((c) => text.includes(c.title) && !shown.has(c.id) && shown.add(c.id)).map((c) => ({ cardId: c.id, term: c.title })) };
  },
  packVocabulary: (cards: { title: string }[]) => cards.map((c) => c.title),
}));

const SECRET = 'ipc-secret';
const KEY = 'soniox-test-key';
const TO = '+15745550100';
let db: Database.Database;
let cleanup: (() => unknown)[] = [];
let logs: string[];

beforeEach(() => {
  logs = [];
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, fileURLToPath(new URL('../src/db/migrations', import.meta.url)));
  db.prepare("INSERT INTO users(id,email,display_name,role) VALUES(1,'n@example.test','Nick','owner')").run();
  db.prepare("INSERT INTO projects(id,name,slug) VALUES('p1','Project','project')").run();
});
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
  db.close();
  // Whatever a test did, the log never names a number, a key or a word from the call.
  expect(logs.join('\n')).not.toMatch(/5550100|soniox-test-key|wss?:|widget/);
});

const until = async (check: () => unknown, what = 'condition', ms = 4_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const listen = (server: http.Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

/** The provider as the service sees it. Tests set what a poll would read. */
function fakePhone() {
  const state = { status: 'ringing', answeredBy: null as string | null, child: null as { sid: string; status: string } | null, bridged: [] as BridgeOptions[], rings: 0, hangups: 0, found: null as string | null, configured: true };
  const phone: HudPhone = {
    configured: () => state.configured,
    ring: async () => { state.rings += 1; return 'CAparent'; },
    bridge: async (_sid, options) => { state.bridged.push(options); state.child = { sid: 'CAchild', status: 'ringing' }; },
    status: async () => ({ status: state.status, answeredBy: state.answeredBy }),
    child: async () => state.child,
    findRing: async () => state.found,
    hangUp: async () => { state.hangups += 1; state.status = 'completed'; },
  };
  return { state, phone };
}

type SonioxSession = { ws: WebSocket; authorization?: string; config: string; audio: Buffer; ended: boolean };
/** Answers every 100 ms of audio with one final word naming the first byte heard, then an endpoint. */
async function fakeSoniox() {
  const server = http.createServer();
  const sessions: SonioxSession[] = [];
  const control = { answer: true };
  new WebSocketServer({ server }).on('connection', (ws, req) => {
    const session: SonioxSession = { ws, authorization: req.headers.authorization, config: '', audio: Buffer.alloc(0), ended: false };
    sessions.push(session);
    let heard = 0;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        session.audio = Buffer.concat([session.audio, data as Buffer]);
        while (control.answer && session.audio.length - heard >= 800) {
          const word = `w${session.audio[heard]}`;
          ws.send(JSON.stringify({ tokens: [{ text: ` ${word}`, is_final: false, start_ms: heard / 8, end_ms: heard / 8 + 100 }] }));
          ws.send(JSON.stringify({ tokens: [{ text: ` ${word}`, is_final: true, start_ms: heard / 8, end_ms: heard / 8 + 100 }, { text: '<end>', is_final: true }] }));
          heard += 800;
        }
        return;
      }
      const text = String(data);
      if (text === '') { session.ended = true; ws.send('{"tokens":[],"finished":true}'); }
      else if (!session.config) session.config = text;
      else if (text.includes('"ping"')) ws.send('{"type":"pong"}');
    });
  });
  const port = await listen(server);
  cleanup.push(() => { for (const s of sessions) s.ws.terminate(); server.close(); });
  return { url: `ws://127.0.0.1:${port}`, sessions, control };
}

async function setup(options: Partial<CallServiceOptions> = {}, startTimeoutMs = 300) {
  const { state, phone } = fakePhone();
  const soniox = await fakeSoniox();
  const make = () => new CallService({
    db, phone, publicOrigin: 'https://os.example.test', sonioxKey: () => KEY, log: (m) => logs.push(m), ...options,
    timing: { pollMs: 5, connectedPollMs: 5, verdictMs: 60, connectTimeoutMs: 80, bridgeMs: 80, audioGoneMs: 60, drainMs: 300, writeRetryMs: 5, findRingMs: [10], ...options.timing },
    soniox: { url: soniox.url, reconnectDelaysMs: [5, 5, 5], pingMs: 50, ...options.soniox },
  });
  const calls = make();
  const server = createCallServer({ calls, ipcSecret: SECRET, accountSid: () => 'ACtest', startTimeoutMs });
  const port = await listen(server);
  cleanup.push(() => { calls.shutdown(); server.closeAllConnections(); server.close(); });
  const insert = (columns: Partial<HudCallRow> = {}) => {
    const row = { id: 'c1', user_id: 1, project_id: 'p1', to_name: 'Pat', to_phone: TO, disclosure: 'self', transcribe: 1, state: 'queued', created_ms: Date.now(), ...columns };
    db.prepare(`INSERT INTO hud_calls(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
    return row.id;
  };
  const row = (id = 'c1') => hudCall(db, id)!;
  const reach = (value: string) => until(() => row().state === value, value);
  const post = (action: string, headers: Record<string, string> = { 'x-vp-ipc-secret': SECRET }) => fetch(`http://127.0.0.1:${port}/ipc/calls/c1/${action}`, { method: 'POST', headers });
  const media = async (token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/callhud/media/${token}`);
    const received: unknown[] = [];
    ws.on('message', (m) => received.push(m));
    const outcome = await new Promise<string>((resolve) => { ws.on('open', () => resolve('open')); ws.on('error', (e) => resolve(e.message)); });
    const start = (change: Record<string, unknown> = {}) => ws.send(JSON.stringify({ event: 'start', start: { accountSid: 'ACtest', callSid: 'CAparent', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, ...change } }));
    /** One 20 ms frame whose bytes all carry `mark`. */
    const frame = (track: string, ts: number, mark: number) => ws.send(JSON.stringify({ event: 'media', media: { track, timestamp: String(ts), payload: Buffer.alloc(160, mark).toString('base64') } }));
    return { ws, outcome, received, start, frame };
  };
  const events = async (after = 0) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ipc/events?call=c1&after=${after}`, { headers: { 'x-vp-ipc-secret': SECRET } });
    const frames: HudFrame[] = [];
    ws.on('message', (m) => frames.push(JSON.parse(String(m)) as HudFrame));
    await until(() => frames.length, 'first event');
    return { ws, frames, segments: () => frames.flatMap((f) => (f.t === 'segment' ? [f.segment] : [])) };
  };
  /** A call that is ringing the other party, with its audio token. */
  const dialing = async () => {
    insert();
    calls.start('c1');
    Object.assign(state, { status: 'in-progress', answeredBy: 'human' });
    await reach('dialing_other');
    await until(() => state.bridged.length, 'bridge');
    return state.bridged[0]!.streamToken!;
  };
  const answer = () => { state.child = { sid: 'CAchild', status: 'in-progress' }; return reach('connected'); };
  return { state, phone, soniox, calls, make, port, insert, row, reach, post, media, events, dialing, answer };
}

describe('call states', () => {
  it('dials the other party only after a person answers, once', async () => {
    const h = await setup();
    h.insert();
    expect((await h.post('start')).status).toBe(202);
    expect((await h.post('start')).status).toBe(409);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.state.bridged).toHaveLength(0);
    Object.assign(h.state, { status: 'in-progress', answeredBy: 'human' });
    await h.reach('dialing_other');
    await h.answer();
    expect(h.row()).toMatchObject({ parent_sid: 'CAparent', child_sid: 'CAchild', end_reason: null });
    h.state.status = 'completed';
    await h.reach('ended');
    expect(h.row()).toMatchObject({ end_reason: 'hung_up', notes_state: 'none' });
    expect(h.row().ended_ms).toBeGreaterThan(0);
    expect(h.state.rings).toBe(1);
    expect(h.state.bridged).toHaveLength(1);
  });
  it.each(['machine_end_beep', 'fax'])('hangs up on %s without dialing anyone', async (answeredBy) => {
    const h = await setup();
    h.insert();
    h.calls.start('c1');
    Object.assign(h.state, { status: 'in-progress', answeredBy });
    await h.reach('failed');
    expect(h.row().end_reason).toBe('voicemail');
    expect(h.state).toMatchObject({ hangups: 1, bridged: [] });
  });
  it.each(['unknown', null])('waits for the owner when the verdict is %s, then connects on request', async (answeredBy) => {
    const h = await setup({ timing: { connectTimeoutMs: 5_000 } });
    h.insert();
    h.calls.start('c1');
    expect((await h.post('connect')).status).toBe(409);
    Object.assign(h.state, { status: 'in-progress', answeredBy });
    await h.reach('awaiting_connect');
    expect(h.state.bridged).toHaveLength(0);
    await Promise.all([h.post('connect'), h.post('connect')]);
    await h.reach('dialing_other');
    await until(() => h.state.bridged.length);
    expect(h.state.bridged).toHaveLength(1);
  });
  it('gives up when nobody confirms', async () => {
    const h = await setup();
    h.insert();
    h.calls.start('c1');
    Object.assign(h.state, { status: 'in-progress', answeredBy: 'unknown' });
    await h.reach('failed');
    expect(h.row().end_reason).toBe('connect_timeout');
    expect(h.state).toMatchObject({ hangups: 1, bridged: [] });
  });
  it('never rings again after an uncertain ring, and only looks for it', async () => {
    const h = await setup();
    h.phone.ring = async () => { h.state.rings += 1; throw new Error('timeout'); };
    h.state.found = 'CAlost';
    h.insert();
    h.calls.start('c1');
    await until(() => h.row().parent_sid === 'CAlost', 'lookup');
    expect(h.row()).toMatchObject({ state: 'failed', end_reason: 'uncertain' });
    expect(h.state).toMatchObject({ rings: 1, hangups: 0, bridged: [] });
  });
  it('reports a refused ring, a missed ring, and a busy other party', async () => {
    const h = await setup();
    const ring = h.phone.ring;
    h.phone.ring = async () => { throw new ProviderRefused('Phone provider error (400).'); };
    h.insert({ id: 'c0' });
    h.calls.start('c0');
    await until(() => h.row('c0').state === 'failed');
    expect(h.row('c0').end_reason).toBe('provider_error');
    h.phone.ring = ring;
    h.state.status = 'no-answer';
    h.insert({ id: 'c2' });
    h.calls.start('c2');
    await until(() => h.row('c2').state === 'failed');
    expect(h.row('c2').end_reason).toBe('owner_no_answer');
    h.state.status = 'ringing';
    await h.dialing();
    h.state.child = { sid: 'CAchild', status: 'busy' };
    h.state.status = 'completed';
    await h.reach('failed');
    expect(h.row().end_reason).toBe('busy');
  });
  it('an unclear bridge is never repeated; it ends if no second leg appears', async () => {
    const h = await setup();
    let bridges = 0;
    h.phone.bridge = async () => { bridges += 1; throw new Error('timeout'); };
    h.insert();
    h.calls.start('c1');
    Object.assign(h.state, { status: 'in-progress', answeredBy: 'human' });
    await h.reach('failed');
    expect(h.row().end_reason).toBe('uncertain');
    expect(bridges).toBe(1);
    expect(h.state.hangups).toBe(1);
  });
  it('hangs up on request, even while the ring is still being placed', async () => {
    const h = await setup();
    let placed!: (sid: string) => void;
    h.phone.ring = () => new Promise((resolve) => { placed = resolve; });
    h.insert();
    h.calls.start('c1');
    expect((await h.post('hangup')).status).toBe(202);
    placed('CAparent');
    await h.reach('ended');
    expect(h.state).toMatchObject({ hangups: 1, bridged: [] });
  });
  it('a plain call sends no audio copy', async () => {
    const h = await setup();
    h.insert({ transcribe: 0 });
    h.calls.start('c1');
    Object.assign(h.state, { status: 'in-progress', answeredBy: 'human' });
    await until(() => h.state.bridged.length);
    expect(h.state.bridged[0]!.streamToken).toBeNull();
    await h.answer();
    await new Promise((r) => setTimeout(r, 90));
    expect(h.row()).toMatchObject({ transcription: 'off', stream_token_hash: null });
  });
  it('fails cleanly when calling is not set up', async () => {
    const h = await setup();
    h.state.configured = false;
    h.insert();
    expect((await h.post('start')).status).toBe(503);
    expect(h.row()).toMatchObject({ state: 'failed', end_reason: 'not_configured' });
    expect(h.state.rings).toBe(0);
  });
});

describe('public surface', () => {
  it('serves the notice and health, hides everything else, and keeps commands off the tunnel', async () => {
    const h = await setup();
    const at = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${h.port}${path}`, init);
    for (const method of ['GET', 'POST']) expect(await (await at('/api/callhud/media/notice', { method })).text()).toContain('<Say>');
    expect((await at('/healthz')).status).toBe(200);
    for (const path of ['/', '/api/callhud/media', '/api/callhud/media/x', '/ipc/events?call=c1', '//']) expect((await at(path)).status).toBe(404);
    h.insert();
    expect((await h.post('start', {})).status).toBe(404);
    expect((await h.post('start', { 'x-vp-ipc-secret': SECRET, 'cf-connecting-ip': '1.2.3.4' })).status).toBe(404);
    expect(h.row().state).toBe('queued');
    const outside = new WebSocket(`ws://127.0.0.1:${h.port}/ipc/events?call=c1&after=0`, { headers: { 'x-vp-ipc-secret': SECRET, 'cf-ray': 'x' } });
    expect(await new Promise((resolve) => outside.on('error', (e) => resolve(e.message)))).toContain('404');
  });
  it('stores only a hash, and accepts a token once', async () => {
    const h = await setup();
    const token = await h.dialing();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.row().stream_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.row().stream_token_expires_ms! - Date.now()).toBeLessThanOrEqual(60_000);
    expect((await h.media('A'.repeat(43))).outcome).toContain('404');
    const first = await h.media(token);
    expect(first.outcome).toBe('open');
    expect(h.row().stream_token_hash).toBeNull();
    expect((await h.media(token)).outcome).toContain('404');
    expect(logs.join('\n')).not.toContain(token);
  });
  it('refuses an expired token', async () => {
    const h = await setup();
    const token = await h.dialing();
    db.prepare('UPDATE hud_calls SET stream_token_expires_ms=?').run(Date.now() - 1);
    expect((await h.media(token)).outcome).toContain('404');
  });
  it.each([
    ['wrong account', { accountSid: 'ACother' }], ['wrong call', { callSid: 'CAother' }],
    ['wrong format', { mediaFormat: { encoding: 'audio/x-l16', sampleRate: 8000, channels: 1 } }], ['no start frame', null],
  ])('closes the audio socket on %s; the call goes on without a transcript', async (_name, change) => {
    const h = await setup();
    const socket = await h.media(await h.dialing());
    if (change) socket.start(change);
    await until(() => socket.ws.readyState === WebSocket.CLOSED, 'close');
    await h.answer();
    await until(() => h.row().transcription === 'lost');
    expect(h.row().state).toBe('connected');
    expect(h.soniox.sessions).toHaveLength(0);
  });
  it('closes on an oversized frame', async () => {
    const h = await setup();
    const socket = await h.media(await h.dialing());
    socket.ws.on('error', () => {});
    socket.start();
    socket.ws.send('x'.repeat(20_000));
    await until(() => socket.ws.readyState === WebSocket.CLOSED, 'close');
  });
});

describe('transcription', () => {
  const texts = (segments: HudSegment[], speaker: string) => segments.filter((s) => s.speaker === speaker).map((s) => s.text);

  it('labels each side, keeps the two seconds before the answer, and sends the key only with the connection', async () => {
    db.prepare("INSERT INTO hud_packs VALUES('p1','','f',?,1)").run(JSON.stringify([{ id: 'k1', title: 'w7', aliases: [], facts: [], links: [] }]));
    const h = await setup();
    const socket = await h.media(await h.dialing());
    socket.start();
    // Five seconds of ringing: only the last two may be used, once someone answers.
    for (let i = 0; i < 250; i += 1) { socket.frame('inbound', i * 20, i < 150 ? 1 : 7); socket.frame('outbound', i * 20, i < 150 ? 2 : 9); }
    await new Promise((r) => setTimeout(r, 60));
    expect(h.soniox.sessions).toHaveLength(0);
    await h.answer();
    await until(() => hudSegments(db, 'c1').length === 40, 'segments');
    const segments = hudSegments(db, 'c1');
    expect(new Set(texts(segments, 'owner'))).toEqual(new Set(['w7']));
    expect(new Set(texts(segments, 'other'))).toEqual(new Set(['w9']));
    expect(segments.map((s) => s.seq)).toEqual(segments.map((_, i) => i + 1));
    // Times are on the phone stream's clock, not the transcriber's.
    expect(segments.find((s) => s.speaker === 'owner')).toMatchObject({ startMs: 3000, endMs: 3100 });
    expect(h.row().transcription).toBe('live');
    expect(h.soniox.sessions).toHaveLength(2);
    for (const session of h.soniox.sessions) {
      expect(session.authorization).toBe(`Bearer ${KEY}`);
      expect(session.config).not.toContain(KEY);
      expect(JSON.parse(session.config)).toMatchObject({ audio_format: 'mulaw', sample_rate: 8000, num_channels: 1, language_hints: ['en'], enable_endpoint_detection: true, context: { terms: ['w7'] } });
    }
    expect(db.prepare('SELECT card_id,term FROM hud_card_hits').all()).toEqual([{ card_id: 'k1', term: 'w7' }]);
    expect(socket.received).toEqual([]);
    h.state.status = 'completed';
    await h.reach('ended');
    expect(h.row().notes_state).toBe('pending');
    expect(h.soniox.sessions.every((s) => s.ended)).toBe(true);
  });

  it('a subscriber that drops mid-call and returns has every segment once', async () => {
    const h = await setup();
    const socket = await h.media(await h.dialing());
    socket.start();
    await h.answer();
    const steady = await h.events();
    let viewer = await h.events();
    const seen: HudSegment[] = [];
    for (let block = 0; block < 60; block += 1) {
      for (let i = 0; i < 5; i += 1) { socket.frame('inbound', block * 100 + i * 20, block + 1); socket.frame('outbound', block * 100 + i * 20, block + 101); }
      if (block === 20) { await until(() => viewer.segments().length > 5); seen.push(...viewer.segments()); viewer.ws.terminate(); }
      if (block === 40) { await until(() => hudSegments(db, 'c1').length > seen.length + 5); viewer = await h.events(seen.at(-1)!.seq); }
      await new Promise((r) => setTimeout(r, 2));
    }
    await until(() => hudSegments(db, 'c1').length === 120 && viewer.segments().at(-1)?.seq === 120 && steady.segments().length === 120, 'all segments');
    seen.push(...viewer.segments());
    expect(seen).toEqual(hudSegments(db, 'c1'));
    expect(steady.segments()).toEqual(seen);
    expect(viewer.frames[0]).toMatchObject({ t: 'state', call: { state: 'connected' } });
    expect(JSON.stringify(viewer.frames)).not.toMatch(/CAparent|token/i);
    expect(steady.frames.some((f) => f.t === 'partial')).toBe(true);
  });

  it('a dropped transcriber connection resumes with the audio it had not answered', async () => {
    const h = await setup();
    const socket = await h.media(await h.dialing());
    socket.start();
    await h.answer();
    const say = (from: number, to: number) => { for (let b = from; b < to; b += 1) for (let i = 0; i < 5; i += 1) socket.frame('inbound', b * 100 + i * 20, b + 1); };
    say(0, 3);
    await until(() => hudSegments(db, 'c1').length === 3);
    h.soniox.control.answer = false;
    say(3, 6);
    await until(() => h.soniox.sessions.some((s) => s.audio.length === 4800));
    h.soniox.control.answer = true;
    for (const session of [...h.soniox.sessions]) session.ws.terminate();
    say(6, 8);
    await until(() => hudSegments(db, 'c1').length === 8, 'recovered segments');
    expect(hudSegments(db, 'c1').map((s) => s.text)).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8']);
    expect(hudSegments(db, 'c1').at(-1)).toMatchObject({ startMs: 700, endMs: 800 });
    expect(h.row().transcription).toBe('live');
  });

  it('an unreachable transcriber loses the transcript, not the call', async () => {
    const h = await setup({ soniox: { url: 'ws://127.0.0.1:1' } });
    const socket = await h.media(await h.dialing());
    socket.start();
    await h.answer();
    await until(() => h.row().transcription === 'lost');
    await new Promise((r) => setTimeout(r, 30));
    expect(h.row().state).toBe('connected');
    expect(h.state.hangups).toBe(0);
  });

  it('stop is one way', async () => {
    const h = await setup();
    const socket = await h.media(await h.dialing());
    socket.start();
    await h.answer();
    for (let i = 0; i < 5; i += 1) socket.frame('inbound', i * 20, 1);
    await until(() => hudSegments(db, 'c1').length === 1);
    expect((await h.post('stop')).status).toBe(202);
    for (let i = 5; i < 20; i += 1) if (socket.ws.readyState === WebSocket.OPEN) socket.frame('inbound', i * 20, 2);
    await until(() => h.soniox.sessions.every((s) => s.ws.readyState === WebSocket.CLOSED) && socket.ws.readyState === WebSocket.CLOSED);
    await new Promise((r) => setTimeout(r, 90));
    expect(hudSegments(db, 'c1')).toHaveLength(1);
    expect(h.row()).toMatchObject({ state: 'connected', transcription: 'stopped' });
    expect(h.state.hangups).toBe(0);
  });

  it('stop before the answer means no audio copy is ever requested', async () => {
    const h = await setup();
    h.insert();
    h.calls.start('c1');
    await h.post('stop');
    Object.assign(h.state, { status: 'in-progress', answeredBy: 'human' });
    await until(() => h.state.bridged.length);
    expect(h.state.bridged[0]!.streamToken).toBeNull();
    expect(h.row().transcription).toBe('stopped');
  });

  it('a busy database delays words instead of dropping them', async () => {
    const h = await setup();
    const socket = await h.media(await h.dialing());
    socket.start();
    await h.answer();
    const prepare = db.prepare.bind(db);
    let busy = 3;
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('INSERT INTO hud_call_segments') && busy-- > 0) throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
      return prepare(sql);
    }) as typeof db.prepare);
    for (let b = 0; b < 3; b += 1) for (let i = 0; i < 5; i += 1) socket.frame('inbound', b * 100 + i * 20, b + 1);
    await until(() => hudSegments(db, 'c1').length === 3);
    spy.mockRestore();
    expect(hudSegments(db, 'c1').map((s) => s.text)).toEqual(['w1', 'w2', 'w3']);
  });
});

describe('after a restart', () => {
  it('watches a live call without dialing, bridging or transcribing, and closes it', async () => {
    const h = await setup();
    h.insert({ state: 'connected', transcription: 'live', parent_sid: 'CAparent' });
    db.prepare("INSERT INTO hud_call_segments VALUES('c1',1,'owner',0,1,'hello')").run();
    h.state.status = 'in-progress';
    h.calls.reconcile();
    expect(h.row()).toMatchObject({ state: 'connected', transcription: 'lost' });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.row().state).toBe('connected');
    h.state.status = 'completed';
    await h.reach('ended');
    expect(h.row().notes_state).toBe('pending');
    expect(h.state).toMatchObject({ rings: 0, bridged: [], hangups: 0 });
  });
  it('does not bridge a call it had not bridged before', async () => {
    const h = await setup();
    h.insert({ state: 'awaiting_connect', transcription: 'waiting', parent_sid: 'CAparent' });
    Object.assign(h.state, { status: 'in-progress', answeredBy: 'human' });
    h.calls.reconcile();
    expect((await h.post('connect')).status).toBe(409);
    await new Promise((r) => setTimeout(r, 40));
    h.state.status = 'completed';
    await h.reach('failed');
    expect(h.row().end_reason).toBe('interrupted');
    expect(h.state).toMatchObject({ rings: 0, bridged: [], hangups: 0 });
  });
  it('fails rows that never got a call id', async () => {
    const h = await setup();
    h.insert();
    h.calls.reconcile();
    expect(h.row()).toMatchObject({ state: 'failed', end_reason: 'not_started' });
    h.insert({ id: 'c2', state: 'ringing_owner' });
    h.calls.reconcile();
    expect(h.row('c2')).toMatchObject({ state: 'failed', end_reason: 'uncertain' });
    expect(h.state.rings).toBe(0);
  });
});

it('bots cannot ring a person who is on a HUD call', async () => {
  const h = await setup();
  const log = reservePhone(db, 1, TO, null);
  db.prepare('DELETE FROM phone_call_locks').run();
  h.insert({ state: 'connected' });
  expect(phoneBusy(db, 1)).toBe(true);
  expect(phoneBusy(db, 2)).toBe(false);
  expect(() => reservePhone(db, 1, TO, null)).toThrow(/HUD call/);
  expect(() => ensurePhoneReservation(db, 1, TO, log)).toThrow(/HUD call/);
  db.prepare("UPDATE hud_calls SET state='ended'").run();
  expect(phoneBusy(db, 1)).toBe(false);
  expect(() => ensurePhoneReservation(db, 1, TO, log)).not.toThrow();
});
