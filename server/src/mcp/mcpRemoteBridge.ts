import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SseError, SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * Stdio ⇄ streamable-HTTP MCP bridge for Codex chats.
 *
 * Codex cannot send arbitrary headers to a streamable-HTTP MCP server, so a
 * headered remote connector (mostly Composio) runs as this stdio server:
 * `node mcpRemoteBridge.js <url> --header 'Name:${MCP_HEADER_0}' ...`, with the
 * header VALUES in env and interpolated here so secrets never sit in argv.
 * Each newline-delimited JSON-RPC message from Codex is forwarded with the
 * SDK's StreamableHTTPClientTransport (JSON or SSE responses, Mcp-Session-Id,
 * the standalone GET stream for server-initiated messages); everything the
 * server sends comes back out on stdout.
 *
 * This replaced a child `mcp-remote` proxy (0.14.3, ~81 MB each, ~10 per
 * Codex thread). What it kept from mcp-remote's default behavior:
 * - fallback to the legacy HTTP+SSE transport when the first POST (the
 *   initialize) is refused with 404/405, as mcp-remote's `http-first` does;
 * - re-initializing a session the server expired (404 with a session id) by
 *   replaying the last initialize, then retrying the message;
 * - a small cookie jar, so load-balancer stickiness survives;
 * - `${VAR}` interpolation of --header values from env.
 * What it deliberately dropped: OAuth discovery, dynamic client registration
 * and the browser sign-in (a 401 becomes a JSON-RPC error instead; these
 * connectors authenticate with static headers), keep-alive pings (off by
 * default in mcp-remote too), and its experimental modern-era negotiation
 * (`--protocol auto`, also off by default).
 *
 * Codex 0.162 keeps a process-wide cache of each MCP server's tool catalog and,
 * while an optional server is still starting, binds those cached tools with no
 * live client. When the bridge then times out or the connection set is rebuilt
 * (cancelling the startup), the model holds tools it cannot call ("… is not a
 * function" / "not available to the model"). A server opts out of that cache
 * by advertising `capabilities.experimental["codex/tool-catalog-cache"]
 * .cacheable = false` in its initialize result (codex-mcp rmcp_client.rs), so
 * Codex either waits for the live connection or omits the server. Composio
 * does not send that flag, so this bridge adds it to the initialize response.
 *
 * Never logs headers or bodies.
 */

/** The mcp-remote release this bridge replaced; kept for the dependency pin check. */
export const MCP_REMOTE_VERSION = '0.14.3';

const require = createRequire(import.meta.url);

/** Path of the pinned mcp-remote install (no longer spawned; kept for the pin check). */
export function resolveMcpRemoteProxy(): string | null {
  try {
    return require.resolve('mcp-remote/dist/proxy.js');
  } catch {
    return null;
  }
}

/** Mark an initialize result as not cacheable; any other line comes back unchanged. */
export function markInitializeUncacheable(line: string): string {
  if (!line.includes('"protocolVersion"')) return line;
  let message: { id?: unknown; result?: { protocolVersion?: unknown; capabilities?: Record<string, unknown> } };
  try {
    message = JSON.parse(line) as typeof message;
  } catch {
    return line;
  }
  const result = message.result;
  if (!result || typeof result !== 'object' || typeof result.protocolVersion !== 'string' || message.id === undefined) {
    return line;
  }
  const capabilities = result.capabilities && typeof result.capabilities === 'object' ? result.capabilities : {};
  const experimental =
    capabilities.experimental && typeof capabilities.experimental === 'object'
      ? (capabilities.experimental as Record<string, unknown>)
      : {};
  result.capabilities = {
    ...capabilities,
    experimental: { ...experimental, 'codex/tool-catalog-cache': { cacheable: false } },
  };
  return JSON.stringify(message);
}

export interface BridgeArgs {
  url: string;
  headers: Record<string, string>;
}

/**
 * Parse `<url> [--header 'Name:value']...` the way mcp-remote did: values may
 * carry `${VAR}` placeholders resolved from env (left as-is when unset).
 */
export function parseBridgeArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, warn: (msg: string) => void = () => undefined): BridgeArgs {
  const headers: Record<string, string> = {};
  let url = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--header' && i + 1 < argv.length) {
      const match = argv[++i]!.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!match) {
        warn('ignoring a --header argument that is not in Name:Value form');
        continue;
      }
      const name = match[1]!;
      headers[name] = match[2]!.replace(/\$\{([^}]+)\}/g, (placeholder, varName: string) => {
        if (Object.hasOwn(env, varName)) return env[varName] ?? '';
        warn(`environment variable ${varName} for header ${name} is not set`);
        return placeholder;
      });
    } else if (arg.startsWith('--')) {
      warn(`ignoring unsupported option ${arg}`);
    } else if (!url) {
      url = arg;
    }
  }
  return { url, headers };
}

/** fetch with a per-origin cookie jar (name=value only), like mcp-remote's. */
export function withCookieJar(base: typeof fetch): typeof fetch {
  const jar = new Map<string, Map<string, string>>();
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    const cookies = jar.get(target.origin);
    let request = init;
    if (cookies?.size) {
      const headers = new Headers(init?.headers);
      if (!headers.has('cookie')) headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      request = { ...init, headers };
    }
    const response = await base(input, request);
    for (const setCookie of response.headers.getSetCookie?.() ?? []) {
      const [pair = '', ...attrs] = setCookie.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
      const bucket = jar.get(target.origin) ?? new Map<string, string>();
      if (expired || !value) bucket.delete(name);
      else bucket.set(name, value);
      jar.set(target.origin, bucket);
    }
    return response;
  };
}

/** HTTP status behind a transport error, if there is one. */
export function httpStatusOf(err: unknown): number | undefined {
  if (err instanceof StreamableHTTPError || err instanceof SseError) {
    return typeof err.code === 'number' && err.code > 0 ? err.code : undefined;
  }
  const match = err instanceof Error ? err.message.match(/\(HTTP (\d{3})\)/) : null;
  return match ? Number(match[1]) : undefined;
}

/** A log/client-safe description: status codes and network causes, never bodies. */
export function describeError(err: unknown): string {
  const status = httpStatusOf(err);
  if (status === 401) return 'HTTP 401 Unauthorized: the remote MCP server rejected the connector credentials (no OAuth sign-in is attempted)';
  if (status !== undefined) return `HTTP ${status}`;
  if (!(err instanceof Error)) return 'unknown error';
  if (err.name === 'ZodError' || err instanceof SyntaxError) return 'unparseable message from the remote MCP server';
  const cause = (err as Error & { cause?: { code?: unknown } }).cause;
  const code = cause && typeof cause.code === 'string' ? ` (${cause.code})` : '';
  // SDK messages may append a response body after a colon; keep only the head.
  const head = err.message.split(/:\s/, 1)[0]!.slice(0, 160);
  return `${head}${code}`;
}

type Id = string | number;
type Message = JSONRPCMessage & { id?: Id | null; method?: string; result?: Record<string, unknown>; error?: unknown };
type RemoteTransport = Transport & { terminateSession?: () => Promise<void> };

const ERROR_CODE = -32001;
const INTERNAL_PREFIX = 'veneer-bridge-';
const REINIT_TIMEOUT_MS = 30_000;
const INITIALIZED_BARRIER_MS = 10_000;

export interface BridgeOptions extends BridgeArgs {
  /** Receives each JSON-RPC line for stdout (no trailing newline). */
  write: (line: string) => void;
  log?: (msg: string) => void;
  fetch?: typeof fetch;
}

const isRequest = (m: Message): m is Message & { id: Id; method: string } =>
  typeof m.method === 'string' && m.id !== undefined && m.id !== null;

/** One stdio client ⇄ one remote MCP server. */
export class RemoteMcpBridge {
  private transport: RemoteTransport;
  private mode: 'http' | 'sse' = 'http';
  private readonly url: URL;
  private readonly fetch: typeof fetch;
  private readonly log: (msg: string) => void;
  /** Client request ids still owed a response. */
  private readonly pending = new Set<Id>();
  private readonly initializeIds = new Set<Id>();
  private readonly internal = new Map<string, (m: Message) => void>();
  private lastInitialize: (Message & { id: Id; method: string }) | null = null;
  /** Initialize and notifications/initialized go out before anything queued after them. */
  private gate: Promise<void> = Promise.resolve();
  private reinit: Promise<void> | null = null;
  private seq = 0;
  private closing = false;
  private drainWaiters: Array<() => void> = [];

  constructor(private readonly opts: BridgeOptions) {
    this.url = new URL(opts.url);
    this.fetch = withCookieJar(opts.fetch ?? fetch);
    this.log = opts.log ?? (() => undefined);
    this.transport = this.wire(
      new StreamableHTTPClientTransport(this.url, { requestInit: { headers: opts.headers }, fetch: this.fetch }),
    );
  }

  async start(): Promise<void> {
    await this.transport.start();
  }

  get inFlight(): number {
    return this.pending.size;
  }

  /** Handle one line read from stdin. */
  handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || this.closing) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.opts.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (message && typeof message === 'object') this.handleMessage(message as Message);
    }
  }

  private handleMessage(message: Message): void {
    if (isRequest(message)) this.pending.add(message.id);
    if (isRequest(message) && message.method === 'initialize') {
      this.lastInitialize = message;
      this.initializeIds.add(message.id);
      this.gate = this.gate.then(() => this.forward(message));
      return;
    }
    if (message.method === 'notifications/initialized') {
      const delivered = this.gate.then(() => this.forward(message));
      this.gate = Promise.race([delivered, new Promise<void>((r) => setTimeout(r, INITIALIZED_BARRIER_MS).unref())]);
      return;
    }
    void this.gate.then(() => this.forward(message));
  }

  private async forward(message: Message): Promise<void> {
    try {
      if (this.reinit) await this.reinit.catch(() => undefined);
      await this.transport.send(message);
    } catch (err) {
      await this.recover(message, err);
    }
  }

  private async recover(message: Message, err: unknown): Promise<void> {
    const status = httpStatusOf(err);
    try {
      if (message.method === 'initialize' && this.mode === 'http' && !this.transport.sessionId && (status === 404 || status === 405)) {
        this.log(`remote refused streamable HTTP (HTTP ${status}); falling back to HTTP+SSE`);
        await this.switchToSse();
        await this.transport.send(message);
        return;
      }
      if (status === 404 && this.transport.sessionId !== undefined && message.method !== 'initialize') {
        this.log('remote session expired; re-initializing');
        await this.reinitialize();
        await this.transport.send(message);
        return;
      }
      throw err;
    } catch (finalErr) {
      this.fail(message, finalErr);
    }
  }

  private fail(message: Message, err: unknown): void {
    const reason = describeError(err);
    this.log(`${message.method ?? 'response'} failed: ${reason}`);
    if (isRequest(message)) this.reply({ jsonrpc: '2.0', id: message.id, error: { code: ERROR_CODE, message: `Remote MCP server error: ${reason}` } } as Message);
  }

  private reinitialize(): Promise<void> {
    if (!this.reinit) {
      this.reinit = this.doReinitialize().finally(() => {
        this.reinit = null;
      });
    }
    return this.reinit;
  }

  private async doReinitialize(): Promise<void> {
    if (!this.lastInitialize) throw new Error('no initialize to replay');
    (this.transport as unknown as { _sessionId?: string })._sessionId = undefined;
    const id = `${INTERNAL_PREFIX}reinit-${++this.seq}`;
    const response = await new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.internal.delete(id);
        reject(new Error('timed out re-initializing the remote session'));
      }, REINIT_TIMEOUT_MS);
      this.internal.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      this.transport.send({ ...this.lastInitialize!, id } as JSONRPCMessage).catch((err: unknown) => {
        clearTimeout(timer);
        this.internal.delete(id);
        reject(err);
      });
    });
    if (response.error !== undefined) throw new Error('remote rejected the re-initialize');
    this.applyProtocolVersion(response);
    await this.transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  private async switchToSse(): Promise<void> {
    const old = this.transport;
    old.onclose = undefined;
    await old.close().catch(() => undefined);
    this.mode = 'sse';
    this.transport = this.wire(
      new SSEClientTransport(this.url, { requestInit: { headers: this.opts.headers }, fetch: this.fetch }),
    );
    await this.transport.start();
  }

  private wire(transport: RemoteTransport): RemoteTransport {
    transport.onmessage = (message) => this.onRemoteMessage(message as Message);
    transport.onerror = (err) => {
      if (!this.closing) this.log(`transport: ${describeError(err)}`);
    };
    return transport;
  }

  private onRemoteMessage(message: Message): void {
    const id = message.id;
    if (typeof id === 'string' && id.startsWith(INTERNAL_PREFIX) && message.method === undefined) {
      const settle = this.internal.get(id);
      this.internal.delete(id);
      settle?.(message);
      return;
    }
    if (message.method === undefined && id !== undefined && id !== null && this.initializeIds.delete(id)) {
      this.applyProtocolVersion(message);
    }
    this.reply(message);
  }

  private applyProtocolVersion(message: Message): void {
    const version = message.result?.protocolVersion;
    if (typeof version === 'string') this.transport.setProtocolVersion?.(version);
  }

  private reply(message: Message): void {
    if (message.method === undefined && message.id !== undefined && message.id !== null) {
      this.pending.delete(message.id);
      this.initializeIds.delete(message.id);
    }
    this.opts.write(markInitializeUncacheable(JSON.stringify(message)));
    if (this.pending.size === 0) for (const wake of this.drainWaiters.splice(0)) wake();
  }

  /**
   * Stop reading, give in-flight requests up to `drainMs` to finish, end the
   * remote session (DELETE, best effort) and close the transport.
   */
  async close(drainMs: number): Promise<void> {
    this.closing = true;
    if (this.pending.size && drainMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, drainMs);
        timer.unref();
        this.drainWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (this.transport.terminateSession && this.transport.sessionId) {
      await Promise.race([
        this.transport.terminateSession().catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 2_000).unref()),
      ]);
    }
    await this.transport.close().catch(() => undefined);
  }
}

/** How long stdin close waits for in-flight requests before ending the session. */
const STDIN_CLOSE_DRAIN_MS = 10_000;

async function main(): Promise<void> {
  const log = (msg: string) => process.stderr.write(`[mcp-remote-bridge] ${msg}\n`);
  const { url, headers } = parseBridgeArgs(process.argv.slice(2), process.env, log);
  if (!url) {
    log('usage: mcpRemoteBridge <url> [--header Name:value]...');
    process.exit(2);
  }
  let bridge: RemoteMcpBridge;
  try {
    bridge = new RemoteMcpBridge({ url, headers, log, write: (line) => process.stdout.write(`${line}\n`) });
  } catch {
    log('invalid server URL');
    process.exit(2);
  }
  await bridge.start();
  process.stdout.on('error', () => process.exit(0));

  let exiting = false;
  const finish = (drainMs: number, code: number) => {
    if (exiting) return;
    exiting = true;
    void bridge.close(drainMs).finally(() => process.exit(code));
  };
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => bridge.handleLine(line));
  lines.on('close', () => finish(STDIN_CLOSE_DRAIN_MS, 0));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => finish(0, 0));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`[mcp-remote-bridge] fatal: ${describeError(err)}\n`);
    process.exit(1);
  });
}
