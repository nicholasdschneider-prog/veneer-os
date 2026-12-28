import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { AppContext } from '../context.js';
import { findUserByEmail } from '../context.js';
import { ensureIpcSecret, IPC_SECRET_HEADER } from '../runner/ipcSecret.js';
import { BROWSER_WS_PATH, ipcPaths } from './contract.js';
import { hudCall } from './view.js';

/**
 * Live call frames for the owner's screens. The web process checks who is asking and passes frames
 * from the call service straight through. Nothing from the browser goes the other way: commands use
 * the HTTP routes. Never log a frame; it is somebody's conversation.
 */

const HIGH_WATER = 1024 * 1024;

export function attachCallHud(server: Server, ctx: AppContext, heartbeatMs = 20_000): { shutdown(): void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const relays = new Set<() => void>();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== BROWSER_WS_PATH) return;
    socket.on('error', () => socket.destroy());
    const refuse = (status: string) => { socket.write(`HTTP/1.1 ${status}\r\n\r\n`); socket.destroy(); };
    void (async () => {
      const identity = await ctx.resolveIdentity(req);
      const user = identity && !identity.agentConversationId && !identity.agentExecutionConversationId && !req.headers['x-vp-agent-token'] ? findUserByEmail(ctx.db, identity.email) : undefined;
      if (!user || user.status !== 'active' || user.role !== 'owner') return refuse('403 Forbidden');
      const id = url.searchParams.get('call') ?? '';
      if (hudCall(ctx.db, id)?.user_id !== user.id) return refuse('404 Not Found');
      const after = Number(url.searchParams.get('after') ?? 0);
      wss.handleUpgrade(req, socket, head, (client) => relay(client, id, Number.isSafeInteger(after) && after > 0 ? after : 0));
    })().catch(() => socket.destroy());
  });

  const relay = (client: WebSocket, id: string, after: number) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${ctx.config.callPort}${ipcPaths.events(id, after)}`, { headers: { [IPC_SECRET_HEADER]: ensureIpcSecret(ctx.config.dataDir) }, handshakeTimeout: 10_000 });
    const alive = new Map([[client, true], [upstream, true]]);
    let closed = false;
    // A plain close with no error frame: the browser reconnects and asks for what it missed.
    const close = () => {
      if (closed) return;
      closed = true;
      relays.delete(close);
      clearInterval(heartbeat);
      for (const ws of [client, upstream]) { try { ws.close(); } catch { /* already closing */ } }
      setTimeout(() => { client.terminate(); upstream.terminate(); }, 2000).unref();
    };
    const heartbeat = setInterval(() => {
      for (const [ws, answered] of alive) {
        if (ws.readyState === WebSocket.CONNECTING) continue;
        if (!answered) { ws.terminate(); return close(); }
        alive.set(ws, false);
        try { ws.ping(); } catch { return close(); }
      }
    }, heartbeatMs);
    heartbeat.unref();
    relays.add(close);
    for (const ws of [client, upstream]) { ws.on('pong', () => alive.set(ws, true)); ws.on('close', close); ws.on('error', close); }
    upstream.on('message', (data) => {
      if (client.readyState !== WebSocket.OPEN) return;
      // A screen that stopped reading is dropped rather than buffered; it catches up on reconnect.
      if (client.bufferedAmount > HIGH_WATER) return close();
      client.send(String(data));
    });
    client.on('message', (data) => {
      alive.set(client, true);
      if (/"t"\s*:\s*"ping"/.test(String(data)) && client.readyState === WebSocket.OPEN) client.send('{"t":"pong"}');
    });
  };

  return { shutdown() { for (const close of [...relays]) close(); } };
}
