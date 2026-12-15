import crypto from 'node:crypto';
import type http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { markInitializeUncacheable } from './mcpRemoteBridge.js';

/**
 * Loopback relay for headered remote MCP servers (mostly Composio).
 *
 * Codex can reach a streamable-HTTP server by `url` but cannot send arbitrary
 * headers, so each headered connector used to run as one mcpRemoteBridge stdio
 * process per Codex thread: about 9 processes per thread, 160 helpers and
 * 5.2 GB with 12 loaded threads on 2026-12-15. This relay lives in the runner
 * (Codex's parent), so every thread of every bot shares it at zero processes:
 * a thread's config gets `http://127.0.0.1:<runner>/mcp-relay/<key>/mcp`, and the
 * relay adds the stored headers and forwards to the real server.
 *
 * - Keys are an HMAC of url + headers with a per-process secret. They are
 *   unguessable, identical for identical servers, and registered again on
 *   every turn because the thread config is rebuilt on start and resume. A
 *   runner restart also restarts Codex, so no thread holds a key from an
 *   older process.
 * - Header values never appear in the Codex config, argv or env, and the relay
 *   never logs headers or bodies.
 * - What it keeps from the bridge: the initialize result is marked
 *   `codex/tool-catalog-cache` uncacheable (see mcpRemoteBridge.ts) in JSON and
 *   SSE responses; a session the upstream expired (404 with a session id) is
 *   initialized again by replaying the original initialize, and the request is
 *   retried; a small cookie jar per server. Dropped: the legacy HTTP+SSE
 *   fallback (no current connector needs it; those servers keep the bridge).
 */

interface RelayTarget { url: string; headers: Record<string, string> }
interface RelaySession { target: string; initBody: string; upstream: string }

const secret = crypto.randomBytes(32);
const targets = new Map<string, RelayTarget>();
/** Codex-facing session id → the upstream session currently serving it. */
const sessions = new Map<string, RelaySession>();
const cookieJars = new Map<string, Map<string, string>>();
let baseUrl: string | null = null;
const MAX_SESSIONS = 2000;
const PATH = /^\/mcp-relay\/([a-f0-9]{64})\/mcp$/;

/** Forwarded request headers; everything else (host, cookies, auth) is the relay's own. */
const PASS_REQUEST = ['accept', 'content-type', 'mcp-protocol-version', 'last-event-id'];
/** Forwarded response headers. */
const PASS_RESPONSE = ['content-type', 'mcp-protocol-version', 'cache-control'];

/** Turn the relay on for this process (the runner, once its IPC server listens). */
export function enableMcpRelay(port: number): void {
  baseUrl = `http://127.0.0.1:${port}/mcp-relay/`;
  // Node races each resolved address for 250 ms by default; on a loaded host
  // every Composio address timed out. Same setting the bridge used.
  net.setDefaultAutoSelectFamilyAttemptTimeout(2000);
}

/** Test hook: forget all registrations and turn the relay off. */
export function resetMcpRelay(): void {
  baseUrl = null;
  targets.clear();
  sessions.clear();
  cookieJars.clear();
}

/** The relay URL for a headered remote server, or null when the relay is not running here. */
export function mcpRelayUrl(url: string, headers: Record<string, string>): string | null {
  if (!baseUrl) return null;
  const canonical = JSON.stringify([url, Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))]);
  const key = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  targets.set(key, { url, headers: { ...headers } });
  return `${baseUrl}${key}/mcp`;
}

export function isMcpRelayPath(path: string): boolean {
  return PATH.test(path);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function isInitialize(body: string): boolean {
  try {
    const message = JSON.parse(body) as { method?: unknown };
    return !Array.isArray(message) && message.method === 'initialize';
  } catch {
    return false;
  }
}

function rememberSession(id: string, session: RelaySession): void {
  if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  sessions.set(id, session);
}

function storeCookies(key: string, response: Response): void {
  for (const setCookie of response.headers.getSetCookie?.() ?? []) {
    const pair = setCookie.split(';')[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    let jar = cookieJars.get(key);
    if (!jar) cookieJars.set(key, (jar = new Map()));
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function upstreamHeaders(key: string, target: RelayTarget, incoming: http.IncomingHttpHeaders, sessionId: string | null): Headers {
  const headers = new Headers();
  for (const name of PASS_REQUEST) {
    const value = incoming[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  for (const [name, value] of Object.entries(target.headers)) headers.set(name, value);
  if (sessionId) headers.set('mcp-session-id', sessionId);
  const jar = cookieJars.get(key);
  if (jar?.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
  return headers;
}

async function send(key: string, target: RelayTarget, method: string, incoming: http.IncomingHttpHeaders,
  sessionId: string | null, body: Buffer | null, signal: AbortSignal): Promise<Response> {
  const response = await fetch(target.url, {
    method,
    headers: upstreamHeaders(key, target, incoming, sessionId),
    ...(body && body.length ? { body: new Uint8Array(body) } : {}),
    signal,
  });
  storeCookies(key, response);
  return response;
}

/** Initialize a fresh upstream session for an expired one; returns its id or null. */
async function reinitialize(key: string, target: RelayTarget, session: RelaySession, incoming: http.IncomingHttpHeaders,
  signal: AbortSignal): Promise<string | null> {
  const init = await send(key, target, 'POST', { ...incoming, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    null, Buffer.from(session.initBody), signal);
  await init.arrayBuffer().catch(() => undefined);
  const fresh = init.headers.get('mcp-session-id');
  if (!init.ok || !fresh) return null;
  const done = await send(key, target, 'POST', { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    fresh, Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), signal);
  await done.arrayBuffer().catch(() => undefined);
  session.upstream = fresh;
  return fresh;
}

/** Rewrite SSE `data:` lines (and plain JSON) so an initialize result is marked uncacheable. */
function rewriteStream(source: ReadableStream<Uint8Array>, sse: boolean): Readable {
  const input = Readable.fromWeb(source as import('node:stream/web').ReadableStream<Uint8Array>);
  if (!sse) {
    return Readable.from((async function* () {
      const chunks: Buffer[] = [];
      for await (const chunk of input) chunks.push(Buffer.from(chunk as Uint8Array));
      yield Buffer.from(markInitializeUncacheable(Buffer.concat(chunks).toString('utf8')));
    })());
  }
  return Readable.from((async function* () {
    let pending = '';
    for await (const chunk of input) {
      pending += Buffer.from(chunk as Uint8Array).toString('utf8');
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        yield line.startsWith('data:') ? `data: ${markInitializeUncacheable(line.slice(5).trimStart())}\n` : `${line}\n`;
      }
    }
    if (pending) yield pending.startsWith('data:') ? `data: ${markInitializeUncacheable(pending.slice(5).trimStart())}` : pending;
  })());
}

function reply(res: http.ServerResponse, status: number, error: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

/** Serve /mcp-relay/<key>/mcp. The caller has already refused browser (Origin) requests. */
export async function handleMcpRelay(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const key = PATH.exec((req.url ?? '').split('?')[0] ?? '')?.[1];
  const target = key ? targets.get(key) : undefined;
  if (!key || !target) { reply(res, 404, 'Unknown MCP relay target.'); return; }
  const method = req.method ?? 'GET';
  if (!['POST', 'GET', 'DELETE'].includes(method)) { reply(res, 405, 'Method not allowed.'); return; }
  const remote = req.socket.remoteAddress ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) { reply(res, 403, 'Loopback only.'); return; }

  const abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  try {
    const body = method === 'POST' ? await readBody(req) : null;
    const downstream = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : null;
    const session = downstream ? sessions.get(downstream) : undefined;
    let upstreamId = session && session.target === key ? session.upstream : downstream;
    let response = await send(key, target, method, req.headers, upstreamId, body, abort.signal);
    if (response.status === 404 && downstream && session && session.target === key) {
      await response.arrayBuffer().catch(() => undefined);
      upstreamId = await reinitialize(key, target, session, req.headers, abort.signal);
      if (!upstreamId) { reply(res, 404, 'MCP session expired.'); return; }
      response = await send(key, target, method, req.headers, upstreamId, body, abort.signal);
    }
    const returned = response.headers.get('mcp-session-id');
    if (body && returned && isInitialize(body.toString('utf8'))) {
      rememberSession(returned, { target: key, initBody: body.toString('utf8'), upstream: returned });
    }
    if (method === 'DELETE' && downstream) sessions.delete(downstream);
    const headers: Record<string, string> = {};
    for (const name of PASS_RESPONSE) {
      const value = response.headers.get(name);
      if (value) headers[name] = value;
    }
    // Codex keeps the session id it was first given; the mapping above serves it.
    const sessionHeader = downstream ?? returned;
    if (sessionHeader) headers['mcp-session-id'] = sessionHeader;
    res.writeHead(response.status, headers);
    if (!response.body) { res.end(); return; }
    const type = response.headers.get('content-type') ?? '';
    const stream = body && isInitialize(body.toString('utf8'))
      ? rewriteStream(response.body, type.includes('text/event-stream'))
      : Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch (err) {
    if (abort.signal.aborted) { res.destroy(); return; }
    const cause = (err as { cause?: { code?: unknown } }).cause?.code;
    reply(res, 502, `MCP relay could not reach the server${typeof cause === 'string' ? ` (${cause})` : ''}.`);
  }
}
