import type { HudFrame } from './callHudTypes';

export type SocketStatus = 'connecting' | 'open' | 'reconnecting';
const PING_MS = 20_000;
/** No frame, not even a pong, for this long means the connection is dead. */
const SILENT_MS = 45_000;
export const retryDelay = (attempt: number) => Math.min(10_000, 500 * 2 ** attempt);

export function hudSocketUrl(callId: string, after: number, location: { protocol: string; host: string }): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/call-hud?call=${encodeURIComponent(callId)}&after=${after}`;
}

/** Follows one call until closed, resuming after the last segment received. Returns the close function. */
export function openHudSocket(options: {
  callId: string;
  lastSeq: () => number;
  onFrame: (frame: HudFrame) => void;
  onStatus: (status: SocketStatus) => void;
}): () => void {
  let closed = false;
  let attempt = 0;
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;

  const open = () => {
    options.onStatus(attempt ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(hudSocketUrl(options.callId, options.lastSeq(), window.location));
    socket = ws;
    let heardAt = Date.now();
    let done = false;
    const lost = () => {
      if (done || closed) return;
      done = true;
      clearInterval(ping);
      ws.close();
      options.onStatus('reconnecting');
      retry = setTimeout(open, retryDelay(attempt));
      attempt += 1;
    };
    ws.onopen = () => {
      heardAt = Date.now();
      ping = setInterval(() => {
        if (Date.now() - heardAt > SILENT_MS) lost();
        else if (ws.readyState === 1) ws.send('{"t":"ping"}');
      }, PING_MS);
    };
    ws.onmessage = (event) => {
      if (done || closed) return;
      heardAt = Date.now();
      let frame: HudFrame;
      try { frame = JSON.parse(String(event.data)) as HudFrame; } catch { return; }
      // Counted as connected only once the server speaks, so an endpoint that
      // accepts and drops keeps backing off.
      attempt = 0;
      options.onStatus('open');
      options.onFrame(frame);
    };
    ws.onclose = lost;
    ws.onerror = lost;
  };
  open();
  return () => {
    closed = true;
    clearTimeout(retry);
    clearInterval(ping);
    socket?.close();
  };
}
