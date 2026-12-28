import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliverServerFrame, WsBus, type SubscriptionHandlers } from './ws';

describe('conversation WebSocket activity', () => {
  it('keeps presence markers out of normal chat transcripts during subscription changes', () => {
    const onEvent = vi.fn();
    const frame = { kind: 'presence' as const, event: { type: 'text_delta', text: '…' } };
    deliverServerFrame(frame, { onEvent });
    expect(onEvent).not.toHaveBeenCalled();
    deliverServerFrame(frame, { onEvent, presenceOnly: true });
    expect(onEvent).toHaveBeenCalledOnce();
  });
  it('restores compaction from snapshots and clears it from live status', () => {
    const onSnapshot = vi.fn<NonNullable<SubscriptionHandlers['onSnapshot']>>();
    const onStatus = vi.fn<NonNullable<SubscriptionHandlers['onStatus']>>();

    deliverServerFrame(
      {
        kind: 'snapshot',
        conversationId: 'chat-1',
        events: [],
        status: 'working',
        activity: 'compacting',
        queue: { revision: 1, messages: [], failedTurn: null },
      },
      { onSnapshot, onStatus },
    );
    expect(onSnapshot).toHaveBeenCalledWith(
      [],
      'working',
      { revision: 1, messages: [], failedTurn: null },
      'compacting',
      [],
      undefined,
    );

    deliverServerFrame(
      { kind: 'status', conversationId: 'chat-1', status: 'idle', activity: null },
      { onSnapshot, onStatus },
    );
    expect(onStatus).toHaveBeenCalledWith('idle', null);
  });
});

describe('the stage subscription', () => {
  class FakeSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
    static all: FakeSocket[] = [];
    readyState = 0;
    sent: unknown[] = [];
    constructor() { super(); FakeSocket.all.push(this); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    up() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    frame(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  }
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { protocol: 'https:', host: 'x' } }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('opens the socket, delivers, and reconnects with no chat open', () => {
    const bus = new WsBus();
    const handler = vi.fn();
    bus.subscribeStage(handler);
    expect(FakeSocket.all).toHaveLength(1);
    FakeSocket.all[0]!.up();
    expect(handler).toHaveBeenCalledTimes(1);
    FakeSocket.all[0]!.frame({ kind: 'stage_updated', revision: 2, thread_id: null });
    FakeSocket.all[0]!.frame({ kind: 'usage_updated' });
    expect(handler).toHaveBeenCalledTimes(2);
    FakeSocket.all[0]!.close();
    vi.advanceTimersByTime(800);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1]!.up();
    expect(handler).toHaveBeenCalledTimes(3);
  });
  it('stops cleanly', () => {
    const bus = new WsBus();
    const handler = vi.fn();
    const stop = bus.subscribeStage(handler);
    FakeSocket.all[0]!.up();
    FakeSocket.all[0]!.close();
    stop();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(1);
    bus.subscribeStage(handler);
    expect(FakeSocket.all).toHaveLength(2);
  });
  it('leaves chat subscriptions and the passive listener as they were', () => {
    const bus = new WsBus();
    const passive = vi.fn();
    bus.subscribeGlobal(passive);
    expect(FakeSocket.all).toHaveLength(0);
    const stopChat = bus.subscribe('c1', { presenceOnly: true });
    FakeSocket.all[0]!.up();
    expect(FakeSocket.all[0]!.sent).toEqual([{ kind: 'observe', conversationId: 'c1' }]);
    const stopStage = bus.subscribeStage(vi.fn());
    expect(FakeSocket.all).toHaveLength(1);
    FakeSocket.all[0]!.frame({ kind: 'stage_updated' });
    expect(passive).not.toHaveBeenCalled();
    stopStage();
    FakeSocket.all[0]!.close();
    vi.advanceTimersByTime(800);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1]!.up();
    stopChat();
    FakeSocket.all[1]!.close();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });
});
