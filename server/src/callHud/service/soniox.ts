import { WebSocket } from 'ws';

/**
 * One phone track to Soniox: raw 8 kHz mulaw up, timed words down. Audio that is not yet covered by
 * final words stays in memory (at most 10 s) and is sent again after a dropped connection.
 */

export const SONIOX_WS_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
export const MULAW_BYTES_PER_MS = 8;
const MAX_HELD_BYTES = 10_000 * MULAW_BYTES_PER_MS;
const MAX_CONTEXT_CHARS = 6_000;
/** Long speech without a pause is still saved in pieces, split between words. */
const LONG_PHRASE_CHARS = 240;
const RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000];
const PING_MS = 5_000;
/** Bad key, no credit or a refused request: trying again cannot help. */
const FATAL_CODES = new Set([400, 401, 402, 403]);

export interface AudioChunk { ts: number; data: Buffer }
export interface Phrase { text: string; startMs: number; endMs: number }
export interface SonioxTrackOptions {
  apiKey: () => string | null; terms: readonly string[];
  onOpen(): void; onPhrase(phrase: Phrase): void; onPartial(text: string): void; onLost(): void;
  url?: string; reconnectDelaysMs?: readonly number[]; pingMs?: number;
}
interface Token { text?: unknown; is_final?: unknown; start_ms?: unknown; end_ms?: unknown }

export function phoneConfigFrame(terms: readonly string[]): string {
  let room = MAX_CONTEXT_CHARS;
  return JSON.stringify({
    model: 'stt-rt-v5', audio_format: 'mulaw', sample_rate: 8000, num_channels: 1,
    language_hints: ['en'], language_hints_strict: true,
    context: { general: [{ key: 'setting', value: 'One side of a business phone call in English' }], terms: terms.filter((term) => (room -= term.length) >= 0) },
    enable_endpoint_detection: true, max_endpoint_delay_ms: 1500,
  });
}

export class SonioxTrack {
  private ws: WebSocket | null = null;
  private ready = false;
  private closed = false;
  private held: AudioChunk[] = [];
  private heldBytes = 0;
  /** Where this connection's audio clock sits on the phone stream's clock. */
  private anchors: { audioMs: number; ts: number }[] = [];
  private sentMs = 0;
  private phrase: Phrase | null = null;
  private partial = '';
  private failures = 0;
  private retry: NodeJS.Timeout | null = null;
  private readonly ping: NodeJS.Timeout;
  private heardAt = 0;
  private finished: (() => void) | null = null;

  constructor(private readonly options: SonioxTrackOptions) {
    const pingMs = options.pingMs ?? PING_MS;
    // A ping both keeps a quiet stream open and shows a silently dead connection.
    this.ping = setInterval(() => {
      if (!this.ready) return;
      if (Date.now() - this.heardAt > pingMs * 2.5) this.ws?.terminate();
      else this.ws?.send('{"type":"ping"}');
    }, pingMs);
    this.ping.unref();
    this.connect();
  }

  push(chunk: AudioChunk): void {
    if (this.closed || this.finished) return;
    this.held.push(chunk);
    this.heldBytes += chunk.data.length;
    while (this.heldBytes > MAX_HELD_BYTES) this.heldBytes -= this.held.shift()!.data.length;
    if (this.ready) this.transmit(chunk);
  }

  /** Send what is left, wait briefly for the last words, then close. */
  async finish(timeoutMs: number): Promise<void> {
    if (this.closed) return;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      this.finished = resolve;
      timer = setTimeout(resolve, timeoutMs);
      if (this.ready) this.sendEnd();
      else if (!this.held.length) resolve();
    });
    clearTimeout(timer);
    this.close(true);
  }

  /** keepWords saves words that are already final; otherwise they are dropped with the audio. */
  close(keepWords: boolean): void {
    if (this.closed) return;
    if (keepWords) this.commit();
    this.closed = true;
    this.held = [];
    clearInterval(this.ping);
    if (this.retry) clearTimeout(this.retry);
    this.ws?.terminate();
    this.finished?.();
  }

  private connect(): void {
    const key = this.options.apiKey();
    if (!key) { this.retry = setTimeout(() => this.lose(), 0); return; }
    const ws = this.ws = new WebSocket(this.options.url ?? SONIOX_WS_URL, { headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 5_000 });
    ws.on('open', () => {
      if (this.closed) return;
      ws.send(phoneConfigFrame(this.options.terms));
      this.ready = true;
      this.heardAt = Date.now();
      this.sentMs = 0;
      this.anchors = [];
      for (const chunk of this.held) this.transmit(chunk);
      if (this.finished) this.sendEnd();
      this.options.onOpen();
    });
    ws.on('message', (data) => { if (!this.closed) this.receive(String(data)); });
    ws.on('error', () => { /* close follows */ });
    ws.on('close', () => {
      this.ready = false;
      if (this.closed) return;
      if (this.finished) { this.finished(); return; }
      // Audio behind these words is no longer held, so they are saved now.
      this.commit();
      this.showPartial('');
      const delay = (this.options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS)[this.failures++];
      if (delay === undefined) this.lose();
      else this.retry = setTimeout(() => this.connect(), delay);
    });
  }

  private lose(): void {
    if (this.closed) return;
    this.close(true);
    this.options.onLost();
  }

  private transmit(chunk: AudioChunk): void {
    const last = this.anchors.at(-1);
    if (!last || Math.abs(last.ts + this.sentMs - last.audioMs - chunk.ts) > 200) this.anchors.push({ audioMs: this.sentMs, ts: chunk.ts });
    this.ws!.send(chunk.data, { binary: true });
    this.sentMs += chunk.data.length / MULAW_BYTES_PER_MS;
  }

  private sendEnd(): void {
    this.ws!.send('{"type":"finalize"}');
    this.ws!.send('');
  }

  private streamMs(audioMs: unknown): number | null {
    if (typeof audioMs !== 'number' || !Number.isFinite(audioMs)) return null;
    const anchor = this.anchors.findLast((a) => a.audioMs <= audioMs) ?? this.anchors[0];
    return anchor ? Math.round(anchor.ts + audioMs - anchor.audioMs) : null;
  }

  private receive(raw: string): void {
    this.heardAt = Date.now();
    let response: { tokens?: unknown; finished?: unknown; error_code?: unknown } | null;
    try { response = JSON.parse(raw); } catch { return; }
    if (!response || typeof response !== 'object') return;
    if (response.error_code !== undefined && response.error_code !== null) {
      if (FATAL_CODES.has(Number(response.error_code)) && !this.finished) this.lose();
      else this.ws?.terminate();
      return;
    }
    if (Array.isArray(response.tokens)) this.words(response.tokens as Token[]);
    if (response.finished === true) this.ws?.terminate();
  }

  private words(tokens: Token[]): void {
    let changing = '';
    for (const token of tokens) {
      if (typeof token?.text !== 'string') continue;
      if (token.text === '<end>' || token.text === '<fin>') { this.commit(); continue; }
      if (token.is_final !== true) { changing += token.text; continue; }
      this.failures = 0;
      if (this.phrase && this.phrase.text.length > LONG_PHRASE_CHARS && token.text.startsWith(' ')) this.commit();
      const endMs = this.streamMs(token.end_ms);
      const startMs = this.streamMs(token.start_ms) ?? endMs;
      this.phrase ??= { text: '', startMs: startMs ?? 0, endMs: endMs ?? startMs ?? 0 };
      this.phrase.text += token.text;
      if (endMs !== null) {
        this.phrase.endMs = Math.max(this.phrase.endMs, endMs);
        while (this.held.length && this.held[0]!.ts + this.held[0]!.data.length / MULAW_BYTES_PER_MS <= endMs) this.heldBytes -= this.held.shift()!.data.length;
      }
    }
    this.showPartial(`${this.phrase?.text ?? ''}${changing}`.trim());
  }

  private commit(): void {
    const phrase = this.phrase;
    this.phrase = null;
    if (phrase?.text.trim()) this.options.onPhrase({ ...phrase, text: phrase.text.trim() });
  }

  private showPartial(text: string): void {
    if (text === this.partial) return;
    this.partial = text;
    this.options.onPartial(text);
  }
}
