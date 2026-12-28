import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hudSocketUrl, openHudSocket, retryDelay } from './callHudSocket';

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void; onerror?: () => void;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(text: string) { this.sent.push(text); }
  close() { this.readyState = 3; }
}
beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('window', { location: { protocol: 'https:', host: 'veneer.test' } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('call socket', () => {
  it('uses the page host and scheme', () => {
    expect(hudSocketUrl('a b', 7, { protocol: 'http:', host: 'h:1' })).toBe('ws://h:1/ws/call-hud?call=a%20b&after=7');
  });
  it('resumes after the last segment, backing off until the server speaks', () => {
    let last = 0;
    const status: string[] = [];
    const close = openHudSocket({ callId: 'c', lastSeq: () => last, onFrame: () => { last = 12; }, onStatus: (s) => status.push(s) });
    const first = FakeSocket.all[0]!;
    first.onopen?.();
    first.onmessage?.({ data: '{"t":"pong"}' });
    first.onclose?.();
    first.onerror?.();
    expect(status).toEqual(['connecting', 'open', 'reconnecting']);
    vi.advanceTimersByTime(retryDelay(0));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).toBe('wss://veneer.test/ws/call-hud?call=c&after=12');
    FakeSocket.all[1]!.onclose?.();
    vi.advanceTimersByTime(retryDelay(1) - 1);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(3);
    close();
    FakeSocket.all[2]!.onclose?.();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(3);
  });
  it('pings, and replaces a connection that has gone silent', () => {
    openHudSocket({ callId: 'c', lastSeq: () => 0, onFrame: () => undefined, onStatus: () => undefined });
    FakeSocket.all[0]!.onopen?.();
    vi.advanceTimersByTime(20_000);
    expect(FakeSocket.all[0]!.sent).toEqual(['{"t":"ping"}']);
    vi.advanceTimersByTime(41_000);
    expect(FakeSocket.all).toHaveLength(2);
  });
});
