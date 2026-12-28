import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { IPC_SECRET_HEADER, ipcSecretMatches } from '../../runner/ipcSecret.js';
import { MEDIA_PATH, NOTICE_PATH, type HudFrame } from '../contract.js';
import { noticeTwiml } from '../twilio.js';
import { CallError, type CallService } from './calls.js';

/**
 * Listener of the call service. Two audiences share the loopback port: the web service (/ipc, with the
 * install's IPC secret and never through the tunnel) and the phone provider, which the tunnel lets reach
 * only the notice text and the receive-only audio socket. Everything else is 404.
 */

const MAX_FRAME_BYTES = 16 * 1024;
const START_TIMEOUT_MS = 5_000;
/** Two tracks of 20 ms frames are 100 a second; a delayed burst may run far ahead of that briefly. */
const FRAME_WINDOW_MS = 10_000;
const MAX_FRAMES_PER_WINDOW = 3_000;
/** 250 ms of mulaw in one frame; the provider sends 20 ms. */
const MAX_AUDIO_BYTES = 2_000;
const MAX_EVENT_BACKLOG_BYTES = 1_000_000;
const TOKEN_PATH = new RegExp(`^${MEDIA_PATH}/([A-Za-z0-9_-]{43})$`);
const COMMAND_PATH = /^\/ipc\/calls\/([A-Za-z0-9_-]{1,100})\/(start|connect|stop|hangup)$/;

export interface CallServerOptions {
  calls: CallService; ipcSecret: string;
  /** The provider account whose streams are accepted. Read at use time. */
  accountSid: () => string | null;
  startTimeoutMs?: number;
}
type ProviderFrame = {
  event?: unknown;
  start?: { accountSid?: unknown; callSid?: unknown; mediaFormat?: { encoding?: unknown; sampleRate?: unknown; channels?: unknown } };
  media?: { track?: unknown; timestamp?: unknown; payload?: unknown };
} | null;

export function createCallServer({ calls, ipcSecret, accountSid, startTimeoutMs = START_TIMEOUT_MS }: CallServerOptions): http.Server {
  const mediaSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const eventSockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });

  const trusted = (req: http.IncomingMessage) =>
    !Object.keys(req.headers).some((name) => name.startsWith('cf-')) && ipcSecretMatches(ipcSecret, req.headers[IPC_SECRET_HEADER]);
  const parse = (req: http.IncomingMessage) => { try { return new URL(req.url ?? '/', 'http://localhost'); } catch { return null; } };

  const server = http.createServer((req, res) => {
    req.resume();
    const path = parse(req)?.pathname ?? '';
    const reply = (status: number, type: string, body: string) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
    if (req.method === 'GET' && path === '/healthz') return reply(200, 'text/plain', 'ok');
    if ((req.method === 'GET' || req.method === 'POST') && path === NOTICE_PATH) return reply(200, 'text/xml', noticeTwiml());
    const command = COMMAND_PATH.exec(path);
    if (!command || req.method !== 'POST' || !trusted(req)) return reply(404, 'text/plain', '');
    const [, id, action] = command as unknown as [string, string, 'start' | 'connect' | 'stop' | 'hangup'];
    void (async () => calls[action](id))().then(
      () => reply(202, 'application/json', '{"ok":true}'),
      (error: unknown) => reply(error instanceof CallError ? error.status : 500, 'application/json', JSON.stringify({ error: error instanceof CallError ? error.message : 'The call service could not do that. Try again.' })),
    );
  });

  server.on('upgrade', (req, socket: Duplex, head) => {
    // A reset during the handshake must not become an uncaught exception.
    socket.on('error', () => socket.destroy());
    const refuse = () => { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); };
    try {
      const url = parse(req);
      if (url?.pathname === '/ipc/events' && trusted(req)) {
        const id = url.searchParams.get('call') ?? '';
        const after = Number(url.searchParams.get('after') ?? 0);
        eventSockets.handleUpgrade(req, socket, head, (ws) => events(ws, id, Number.isSafeInteger(after) && after > 0 ? after : 0));
        return;
      }
      const token = TOKEN_PATH.exec(url?.pathname ?? '')?.[1];
      const id = token && calls.redeem(token);
      if (!id) return refuse();
      mediaSockets.handleUpgrade(req, socket, head, (ws) => media(ws, id));
    } catch { refuse(); }
  });

  function events(ws: WebSocket, id: string, after: number): void {
    ws.on('error', () => ws.terminate());
    const send = (frame: HudFrame) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // A reader this far behind reconnects and replays from its last segment.
      if (ws.bufferedAmount > MAX_EVENT_BACKLOG_BYTES) ws.terminate();
      else ws.send(JSON.stringify(frame));
    };
    let leave: () => void;
    try { leave = calls.subscribe(id, after, send); }
    catch { ws.close(1008); return; }
    ws.on('close', leave);
    ws.on('message', () => send({ t: 'pong' }));
  }

  /** Receive-only: nothing is ever sent on this socket. */
  function media(ws: WebSocket, id: string): void {
    let started = false;
    let frames = 0;
    let windowStart = Date.now();
    const deadline = setTimeout(() => ws.terminate(), startTimeoutMs);
    ws.on('close', () => clearTimeout(deadline));
    ws.on('error', () => ws.terminate());
    ws.on('message', (data: RawData, isBinary) => {
      if (Date.now() - windowStart > FRAME_WINDOW_MS) { windowStart = Date.now(); frames = 0; }
      if (isBinary || ++frames > MAX_FRAMES_PER_WINDOW) return ws.terminate();
      let frame: ProviderFrame;
      try { frame = JSON.parse(String(data)) as ProviderFrame; } catch { return ws.terminate(); }
      if (frame?.event === 'start') {
        const start = frame.start; const format = start?.mediaFormat; const account = accountSid();
        if (started || !account || start?.accountSid !== account || typeof start.callSid !== 'string'
          || format?.encoding !== 'audio/x-mulaw' || Number(format.sampleRate) !== 8000 || Number(format.channels) !== 1
          || !calls.attach(id, start.callSid, ws)) return ws.terminate();
        started = true;
        clearTimeout(deadline);
      } else if (frame?.event === 'media') {
        const { track, timestamp, payload } = frame.media ?? {};
        const ts = Number(timestamp);
        if (!started || (track !== 'inbound' && track !== 'outbound') || typeof payload !== 'string' || !Number.isFinite(ts) || ts < 0) return ws.terminate();
        const audio = Buffer.from(payload, 'base64');
        if (audio.length > MAX_AUDIO_BYTES) return ws.terminate();
        if (audio.length) calls.audio(id, track, { ts, data: audio });
      } else if (frame?.event === 'stop') ws.close();
    });
  }

  return server;
}
