import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { WebSocket } from 'ws';
import { HUD_LIVE_STATES, MAX_CALL_SECONDS, STREAM_TOKEN_TTL_MS, type CardMatcher, type HudCallState, type HudCard, type HudFrame, type HudSegment, type Speaker } from '../contract.js';
import { createCardMatcher, packVocabulary } from '../matcher.js';
import { LEG_ENDED, ProviderRefused, type HudPhone } from '../twilio.js';
import { hudCall, hudCallView, hudCardHits, hudSegments, type HudCallRow } from '../view.js';
import { MULAW_BYTES_PER_MS, SonioxTrack, type AudioChunk, type Phrase } from './soniox.js';

/** Audio from before the other party answers: only this much is remembered, in memory. */
const PRE_CONNECT_BYTES = 2_000 * MULAW_BYTES_PER_MS;
export const DEFAULT_TIMING = {
  pollMs: 1_000, connectedPollMs: 2_000,
  /** How long an answered call may go without a human/machine verdict before asking the owner. */
  verdictMs: 6_000, connectTimeoutMs: 60_000,
  /** No leg to the other party this long after bridging means the instructions never took effect. */
  bridgeMs: 15_000,
  /** Connected without an audio copy for this long: transcription is lost. */
  audioGoneMs: 8_000, drainMs: 2_000, writeRetryMs: 250,
  findRingMs: [2_000, 5_000, 15_000] as readonly number[],
};
export type CallTiming = typeof DEFAULT_TIMING;

export interface CallServiceOptions {
  db: Database.Database; phone: HudPhone; publicOrigin: string | null; sonioxKey: () => string | null;
  timing?: Partial<CallTiming>; soniox?: { url?: string; reconnectDelaysMs?: readonly number[]; pingMs?: number };
  log?: (message: string) => void;
}
export class CallError extends Error { constructor(readonly status: number, message: string) { super(message); } }

interface Session {
  id: string; sid: string | null; createdMs: number; timer: NodeJS.Timeout | null; done: boolean;
  /** Taken over after a service restart: watched only, never bridged. */
  resumed: boolean;
  hangup: boolean; answeredMs: number | null; awaitingMs: number; bridgedMs: number; connected: boolean;
  media: WebSocket | null; mediaGoneMs: number; clockMs: number; stopped: boolean;
  early: Record<Speaker, AudioChunk[]>; tracks: Record<Speaker, SonioxTrack> | null; opened: Set<Speaker>; matcher: CardMatcher | null;
}
type Columns = Partial<Pick<HudCallRow, 'state' | 'end_reason' | 'transcription' | 'parent_sid' | 'child_sid' | 'stream_token_hash' | 'stream_token_expires_ms' | 'connected_ms'>>;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const LIVE_SQL = HUD_LIVE_STATES.map((state) => `'${state}'`).join(',');

/**
 * Owns live calls: rings the owner, dials the other party only after a person is confirmed, turns the
 * audio copy into text and cards, and closes the row. A failure here loses transcript, never the call.
 */
export class CallService {
  private readonly db: Database.Database;
  private readonly phone: HudPhone;
  private readonly timing: CallTiming;
  private readonly log: (message: string) => void;
  private readonly sessions = new Map<string, Session>();
  private readonly subscribers = new Map<string, Set<(frame: HudFrame) => void>>();
  /** Writes from live audio, in order. A busy database delays them instead of dropping words. */
  private writes: (() => void)[] = [];
  private writeTimer: NodeJS.Timeout | null = null;
  private readonly lookups = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly options: CallServiceOptions) {
    this.db = options.db;
    this.phone = options.phone;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.log = options.log ?? ((message) => console.log(`[veneer-pro-call] ${message}`));
  }

  // Commands ---------------------------------------------------------------

  start(id: string): void {
    const row = this.row(id);
    if (row.state !== 'queued' || this.sessions.has(id)) throw new CallError(409, 'This call was already started.');
    if (!this.phone.configured() || (row.disclosure === 'notice' && !this.options.publicOrigin)) {
      this.db.prepare("UPDATE hud_calls SET state='failed',end_reason='not_configured',ended_ms=? WHERE id=? AND state='queued'").run(Date.now(), id);
      this.sendState(id);
      throw new CallError(503, 'Phone calling is not set up.');
    }
    // Claimed before the provider is asked, so no path can ring twice for one row.
    const claimed = this.db.prepare("UPDATE hud_calls SET state='ringing_owner',transcription=CASE transcribe WHEN 1 THEN 'waiting' ELSE 'off' END WHERE id=? AND state='queued'").run(id);
    if (!claimed.changes) throw new CallError(409, 'This call was already started.');
    const session = this.track(row);
    this.sendState(id);
    void this.ring(session);
  }

  connect(id: string): void {
    const session = this.live(id);
    const { state } = this.row(id);
    if (session.resumed || !session.sid || !(state === 'awaiting_connect' || (state === 'ringing_owner' && session.answeredMs !== null))) throw new CallError(409, 'This call is not waiting to connect.');
    void this.bridge(session).catch((error) => this.logError(id, 'bridge', error));
  }

  /** One way: nothing said after this is transcribed. */
  stop(id: string): void {
    const session = this.live(id);
    this.silence(session);
    if (this.row(id).transcribe) this.update(id, { transcription: 'stopped', stream_token_hash: null, stream_token_expires_ms: null });
  }

  async hangup(id: string): Promise<void> {
    const session = this.live(id);
    session.hangup = true;
    if (!session.sid) return; // ring() hangs up as soon as it knows the call id
    try { await this.phone.hangUp(session.sid); }
    catch (error) {
      this.logError(id, 'hang up', error);
      // Refused usually means the call is already over; the next check says how.
      if (error instanceof ProviderRefused) { this.schedule(session, 0); return; }
      throw new CallError(502, 'The phone provider did not confirm the hang up. Try again or hang up on your phone.');
    }
    void this.finish(session, 'ended', 'hung_up');
  }

  subscribe(id: string, after: number, send: (frame: HudFrame) => void): () => void {
    const row = this.row(id);
    send({ t: 'state', call: hudCallView(this.db, row) });
    for (const segment of hudSegments(this.db, id, after)) send({ t: 'segment', segment });
    for (const hit of hudCardHits(this.db, id)) send({ t: 'card', hit });
    const set = this.subscribers.get(id) ?? new Set();
    this.subscribers.set(id, set.add(send));
    return () => { set.delete(send); if (!set.size && this.subscribers.get(id) === set) this.subscribers.delete(id); };
  }

  /** Rows left live by an earlier process. Provider reads only: never dials, bridges or hangs up. */
  reconcile(): void {
    for (const row of this.db.prepare(`SELECT * FROM hud_calls WHERE state IN (${LIVE_SQL})`).all() as HudCallRow[]) {
      if (!row.parent_sid) {
        this.close(row.id, 'failed', row.state === 'queued' ? 'not_started' : 'uncertain');
        if (row.state !== 'queued') this.findRing(row.id, row.created_ms);
        continue;
      }
      this.update(row.id, { stream_token_hash: null, stream_token_expires_ms: null, ...(['waiting', 'live'].includes(row.transcription) ? { transcription: 'lost' as const } : {}) });
      const session = this.track(row);
      Object.assign(session, { resumed: true, stopped: true, connected: row.state === 'connected' });
      this.schedule(session, 0);
    }
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      if (session.timer) clearTimeout(session.timer);
      for (const track of Object.values(session.tracks ?? {})) track.close(true);
      session.media?.terminate();
    }
    this.flushWrites();
    this.closed = true;
    if (this.writeTimer) clearTimeout(this.writeTimer);
    for (const timer of this.lookups) clearTimeout(timer);
  }

  // Phone state ------------------------------------------------------------

  private track(row: HudCallRow): Session {
    const session: Session = {
      id: row.id, sid: row.parent_sid, createdMs: row.created_ms, timer: null, done: false, resumed: false, hangup: false, answeredMs: null, awaitingMs: 0, bridgedMs: 0, connected: false,
      media: null, mediaGoneMs: 0, clockMs: 0, stopped: !row.transcribe, early: { owner: [], other: [] }, tracks: null, opened: new Set(), matcher: null,
    };
    this.sessions.set(row.id, session);
    return session;
  }

  private async ring(session: Session): Promise<void> {
    const startedMs = Date.now();
    try { session.sid = await this.phone.ring(); }
    catch (error) {
      this.logError(session.id, 'ring', error);
      const refused = error instanceof ProviderRefused;
      await this.finish(session, 'failed', refused ? 'provider_error' : 'uncertain');
      // It may be ringing anyway. Never dial again; only find out which call it was.
      if (!refused) this.findRing(session.id, startedMs);
      return;
    }
    if (this.closed) return;
    const sid = session.sid;
    this.write(() => this.update(session.id, { parent_sid: sid }));
    if (session.hangup) await this.end(session, 'ended', 'hung_up');
    this.schedule(session);
  }

  private findRing(id: string, sinceMs: number): void {
    for (const delay of this.timing.findRingMs) {
      const timer = setTimeout(() => {
        this.lookups.delete(timer);
        void (async () => {
          if (this.row(id).parent_sid) return;
          const sid = await this.phone.findRing(sinceMs);
          if (sid && !this.closed) this.update(id, { parent_sid: sid });
        })().catch((error) => this.logError(id, 'look up the ring', error));
      }, delay);
      this.lookups.add(timer);
    }
  }

  private schedule(session: Session, delay = session.connected ? this.timing.connectedPollMs : this.timing.pollMs): void {
    if (session.done || this.closed) return;
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      void this.poll(session).catch((error) => this.logError(session.id, 'check', error)).then(() => this.schedule(session));
    }, delay);
  }

  private async poll(session: Session): Promise<void> {
    const { id } = session; const sid = session.sid!;
    // Longer than any call can last: stop watching even if the provider cannot be read.
    if (Date.now() - session.createdMs > (MAX_CALL_SECONDS + 900) * 1_000) return this.finish(session, 'failed', 'provider_error');
    const parent = await this.phone.status(sid);
    if (session.done || this.closed) return;
    const { state } = this.row(id);
    if (LEG_ENDED.includes(parent.status)) return this.settle(session, state, parent.status);
    if (session.hangup) return this.end(session, 'ended', 'hung_up');
    if (state === 'dialing_other') return this.watchOther(session);
    if (state === 'connected') {
      if (!session.stopped && !session.media && Date.now() - session.mediaGoneMs > this.timing.audioGoneMs) {
        await this.drain(session);
        session.stopped = true;
        this.lost(session);
      }
      return;
    }
    // After a restart the hold instructions end an unbridged call by themselves.
    if (parent.status !== 'in-progress' || session.resumed) return;
    session.answeredMs ??= Date.now();
    if (/^(machine|fax)/.test(parent.answeredBy ?? '')) return this.end(session, 'failed', 'voicemail');
    if (parent.answeredBy === 'human') return this.bridge(session);
    if (state === 'ringing_owner' && (parent.answeredBy === 'unknown' || Date.now() - session.answeredMs >= this.timing.verdictMs)) {
      session.awaitingMs = Date.now();
      this.update(id, { state: 'awaiting_connect' });
    } else if (state === 'awaiting_connect' && Date.now() - session.awaitingMs >= this.timing.connectTimeoutMs) {
      await this.end(session, 'failed', 'connect_timeout');
    }
  }

  private async watchOther(session: Session): Promise<void> {
    const child = await this.phone.child(session.sid!);
    if (session.done || this.closed) return;
    if (child?.status === 'in-progress') {
      session.connected = true;
      session.mediaGoneMs = Date.now();
      this.update(session.id, { state: 'connected', connected_ms: Date.now(), child_sid: child.sid });
      this.openTracks(session);
    } else if (!child && !session.resumed && Date.now() - session.bridgedMs > this.timing.bridgeMs) {
      await this.end(session, 'failed', 'uncertain');
    }
  }

  /** The owner's leg is over: say why. */
  private async settle(session: Session, state: HudCallState, status: string): Promise<void> {
    if (state === 'connected') return this.finish(session, 'ended', 'hung_up');
    if (state === 'dialing_other') {
      const child = await this.phone.child(session.sid!);
      if (session.done || this.closed) return;
      if (child) this.update(session.id, { child_sid: child.sid, ...(['in-progress', 'completed'].includes(child.status) ? { connected_ms: Date.now() } : {}) });
      const failure = ({ busy: 'busy', 'no-answer': 'no_answer', failed: 'provider_error' } as Record<string, string>)[child?.status ?? ''];
      return this.finish(session, failure ? 'failed' : 'ended', failure ?? 'hung_up');
    }
    if (status === 'completed') return this.finish(session, session.resumed ? 'failed' : 'ended', session.resumed ? 'interrupted' : 'hung_up');
    return this.finish(session, 'failed', status === 'failed' ? 'provider_error' : 'owner_no_answer');
  }

  private async bridge(session: Session): Promise<void> {
    if (session.done || session.hangup) return;
    const row = this.row(session.id);
    const wanted = row.transcribe === 1 && !session.stopped;
    const token = wanted && this.options.publicOrigin && this.options.sonioxKey() ? crypto.randomBytes(32).toString('base64url') : null;
    // This one-row transition is the only door to the other party, so they are dialed at most once.
    const claimed = this.db.prepare("UPDATE hud_calls SET state='dialing_other',transcription=?,stream_token_hash=?,stream_token_expires_ms=? WHERE id=? AND state IN ('ringing_owner','awaiting_connect')")
      .run(wanted && !token ? 'lost' : row.transcription, token && sha256(token), token && Date.now() + STREAM_TOKEN_TTL_MS, session.id);
    if (!claimed.changes) return;
    session.bridgedMs = Date.now();
    if (!token) session.stopped = true;
    this.sendState(session.id);
    try { await this.phone.bridge(session.sid!, { to: row.to_phone, disclosure: row.disclosure, publicOrigin: this.options.publicOrigin, streamToken: token }); }
    catch (error) {
      this.logError(session.id, 'bridge', error);
      // Refused: nobody was dialed. Anything else may have worked; polling finds out.
      if (error instanceof ProviderRefused) await this.end(session, 'failed', 'provider_error');
    }
  }

  /** Hang up, then close the row. If the provider cannot confirm, the next poll tries again. */
  private async end(session: Session, state: 'ended' | 'failed', reason: string): Promise<void> {
    try { await this.phone.hangUp(session.sid!); }
    catch (error) { this.logError(session.id, 'hang up', error); return; }
    await this.finish(session, state, reason);
  }

  private async finish(session: Session, state: 'ended' | 'failed', reason: string): Promise<void> {
    if (session.done) return;
    session.done = true;
    if (session.timer) clearTimeout(session.timer);
    session.media?.close();
    await this.drain(session);
    while (!this.closed) {
      this.flushWrites();
      if (!this.writes.length) {
        try { this.close(session.id, state, reason); break; } catch (error) { this.logError(session.id, 'close', error); }
      }
      await new Promise((resolve) => setTimeout(resolve, this.timing.writeRetryMs));
    }
    this.sessions.delete(session.id);
  }

  private close(id: string, state: 'ended' | 'failed', reason: string): void {
    this.db.prepare(`UPDATE hud_calls SET state=?,end_reason=?,ended_ms=?,stream_token_hash=NULL,stream_token_expires_ms=NULL,
      notes_state=CASE WHEN EXISTS(SELECT 1 FROM hud_call_segments WHERE call_id=hud_calls.id) THEN 'pending' ELSE notes_state END WHERE id=? AND state IN (${LIVE_SQL})`).run(state, reason, Date.now(), id);
    this.log(`call ${id} ${state}: ${reason}`);
    this.sendState(id);
  }

  // Audio ------------------------------------------------------------------

  /** Trades a single-use token for its call. The token is spent even if the socket then fails its checks. */
  redeem(token: string): string | null {
    const row = this.db.prepare(`UPDATE hud_calls SET stream_token_hash=NULL,stream_token_expires_ms=NULL
      WHERE stream_token_hash=? AND stream_token_expires_ms>? AND state IN ('dialing_other','connected') RETURNING id`).get(sha256(token), Date.now()) as { id: string } | undefined;
    return row && this.sessions.has(row.id) ? row.id : null;
  }

  /** The provider's start frame matched this call: accept its audio. */
  attach(id: string, callSid: string, socket: WebSocket): boolean {
    const session = this.sessions.get(id);
    if (!session || session.done || session.stopped || session.media || session.sid !== callSid) return false;
    session.media = socket;
    socket.on('close', () => {
      session.media = null;
      session.mediaGoneMs = Date.now();
      // Usually the call just ended; find out now rather than at the next poll.
      if (!session.done && session.connected) this.schedule(session, 0);
    });
    this.openTracks(session);
    return true;
  }

  /** On the owner's leg, inbound is what the owner says and outbound is what they hear. */
  audio(id: string, track: 'inbound' | 'outbound', chunk: AudioChunk): void {
    const session = this.sessions.get(id);
    if (!session || session.stopped || session.done) return;
    const speaker: Speaker = track === 'inbound' ? 'owner' : 'other';
    session.clockMs = Math.max(session.clockMs, chunk.ts);
    if (session.tracks) { session.tracks[speaker].push(chunk); return; }
    const early = session.early[speaker];
    early.push(chunk);
    let bytes = early.reduce((sum, c) => sum + c.data.length, 0);
    while (bytes > PRE_CONNECT_BYTES) bytes -= early.shift()!.data.length;
  }

  /** Transcription begins only once the other party is on the line. */
  private openTracks(session: Session): void {
    if (!session.connected || !session.media || session.tracks || session.stopped) return;
    const cards = this.cards(session.id);
    session.matcher = createCardMatcher(cards);
    const terms = packVocabulary(cards);
    const open = (speaker: Speaker) => new SonioxTrack({
      ...this.options.soniox, apiKey: this.options.sonioxKey, terms,
      onOpen: () => {
        session.opened.add(speaker);
        if (session.opened.size === 2) this.write(() => { if (this.row(session.id).transcription === 'waiting') this.update(session.id, { transcription: 'live' }); });
      },
      onPhrase: (phrase) => this.phrase(session, speaker, phrase),
      onPartial: (text) => { this.send(session.id, { t: 'partial', speaker, text }); this.match(session, speaker, text); },
      onLost: () => this.lost(session),
    });
    session.tracks = { owner: open('owner'), other: open('other') };
    for (const speaker of ['owner', 'other'] as const) for (const chunk of session.early[speaker].splice(0)) session.tracks[speaker].push(chunk);
  }

  private cards(id: string): HudCard[] {
    const row = this.row(id);
    const pack = this.db.prepare("SELECT cards_json FROM hud_packs WHERE project_id=? AND contact_id IN (?,'') ORDER BY contact_id='' LIMIT 1").get(row.project_id, row.contact_id ?? '') as { cards_json: string } | undefined;
    try { return pack ? (JSON.parse(pack.cards_json) as HudCard[]) : []; }
    catch (error) { this.logError(id, 'read the cards', error); return []; }
  }

  private phrase(session: Session, speaker: Speaker, phrase: Phrase): void {
    this.write(() => {
      const { seq } = this.db.prepare(`INSERT INTO hud_call_segments(call_id,seq,speaker,start_ms,end_ms,text)
        SELECT ?,COALESCE(MAX(seq),0)+1,?,?,?,? FROM hud_call_segments WHERE call_id=? RETURNING seq`).get(session.id, speaker, phrase.startMs, phrase.endMs, phrase.text, session.id) as { seq: number };
      const segment: HudSegment = { seq, speaker, ...phrase };
      this.send(session.id, { t: 'segment', segment });
    });
    this.match(session, speaker, phrase.text);
  }

  private match(session: Session, speaker: Speaker, text: string): void {
    if (!text || !session.matcher) return;
    for (const { cardId, term } of session.matcher.push(speaker, text, Date.now())) {
      const atMs = session.clockMs;
      this.write(() => {
        const { seq } = this.db.prepare(`INSERT INTO hud_card_hits(call_id,seq,card_id,term,at_ms)
          SELECT ?,COALESCE(MAX(seq),0)+1,?,?,? FROM hud_card_hits WHERE call_id=? RETURNING seq`).get(session.id, cardId, term, atMs, session.id) as { seq: number };
        this.send(session.id, { t: 'card', hit: { seq, cardId, term, atMs } });
      });
    }
  }

  private lost(session: Session): void {
    this.log(`call ${session.id} transcription lost`);
    this.write(() => { if (this.row(session.id).transcription !== 'stopped') this.update(session.id, { transcription: 'lost' }); });
  }

  private silence(session: Session): void {
    session.stopped = true;
    session.early = { owner: [], other: [] };
    for (const track of Object.values(session.tracks ?? {})) track.close(false);
    session.media?.close();
  }

  private async drain(session: Session): Promise<void> {
    await Promise.all(Object.values(session.tracks ?? {}).map((track) => track.finish(this.timing.drainMs)));
  }

  // Rows and frames --------------------------------------------------------

  private live(id: string): Session {
    this.row(id);
    const session = this.sessions.get(id);
    if (!session) throw new CallError(409, 'This call is not live.');
    return session;
  }

  private row(id: string): HudCallRow {
    const row = hudCall(this.db, id);
    if (!row) throw new CallError(404, 'Call not found.');
    return row;
  }

  private update(id: string, columns: Columns): void {
    const names = Object.keys(columns);
    this.db.prepare(`UPDATE hud_calls SET ${names.map((name) => `${name}=?`).join(',')} WHERE id=?`).run(...Object.values(columns), id);
    if (columns.state) this.log(`call ${id} ${columns.state}`);
    this.sendState(id);
  }

  private write(job: () => void): void {
    this.writes.push(job);
    this.flushWrites();
  }

  private flushWrites(): void {
    while (this.writes.length && !this.closed) {
      try { this.writes[0]!(); }
      catch (error) {
        if (!/^SQLITE_(BUSY|LOCKED)/.test((error as { code?: string }).code ?? '')) {
          // A deleted call has nothing left to write to; retrying would block the others.
          this.logError('-', 'save', error);
          this.writes.shift();
          continue;
        }
        this.writeTimer ??= setTimeout(() => { this.writeTimer = null; this.flushWrites(); }, this.timing.writeRetryMs);
        return;
      }
      this.writes.shift();
    }
  }

  private sendState(id: string): void {
    if (this.subscribers.has(id)) this.send(id, { t: 'state', call: hudCallView(this.db, this.row(id)) });
  }

  private send(id: string, frame: HudFrame): void {
    for (const send of this.subscribers.get(id) ?? []) send(frame);
  }

  /** Names the step and a safe message only: no numbers, tokens, addresses or words from the call. */
  private logError(id: string, step: string, error: unknown): void {
    const safe = error instanceof ProviderRefused || /^Phone provider /.test((error as Error)?.message ?? '');
    this.log(`call ${id} could not ${step}: ${safe ? (error as Error).message : ((error as { code?: string })?.code ?? (error as Error)?.name ?? 'error')}`);
  }
}
