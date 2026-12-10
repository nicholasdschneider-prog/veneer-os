import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bridgeNodeOptions,
  codexMcpServers,
  codexThreadConfig,
  MCP_REMOTE_STARTUP_TIMEOUT_SEC,
} from '../src/providers/agentsMcp.js';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  markInitializeUncacheable,
  MCP_REMOTE_VERSION,
  parseBridgeArgs,
  RemoteMcpBridge,
  resolveMcpRemoteProxy,
} from '../src/mcp/mcpRemoteBridge.js';

const BRIDGE_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/mcp/mcpRemoteBridge.ts');
const CACHE_FLAG = 'codex/tool-catalog-cache';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-mcp-bridge-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConfig(servers: Record<string, unknown>): string {
  const configPath = path.join(tmpDir(), 'mcp.json');
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: servers }));
  return configPath;
}

describe('codexMcpServers mcp-remote bridge shaping', () => {
  it('launches the pinned bridge with node, header values in env and a startup timeout', () => {
    const servers = codexMcpServers(
      writeConfig({
        'gmail-help': {
          type: 'http',
          url: 'https://backend.composio.dev/v3/mcp/abc',
          headers: { 'x-api-key': 'secret-value', 'x-user-id': 'user-1' },
        },
      }),
    );
    const bridge = servers['gmail-help']!;
    expect(bridge.command).toBe(process.execPath);
    const args = bridge.args as string[];
    expect(path.basename(args[0]!)).toBe('mcpRemoteBridge.js');
    expect(args.slice(1)).toEqual([
      'https://backend.composio.dev/v3/mcp/abc',
      '--header',
      'x-api-key:${MCP_HEADER_0}',
      '--header',
      'x-user-id:${MCP_HEADER_1}',
    ]);
    expect(JSON.stringify(args)).not.toContain('secret-value');
    expect(JSON.stringify(bridge)).not.toContain('npx');
    const env = bridge.env as Record<string, string>;
    expect(env.MCP_HEADER_0).toBe('secret-value');
    expect(env.MCP_HEADER_1).toBe('user-1');
    expect(env.NODE_OPTIONS).toContain('--network-family-autoselection-attempt-timeout=2000');
    expect(bridge.startup_timeout_sec).toBe(MCP_REMOTE_STARTUP_TIMEOUT_SEC);
  });

  it('merges the connect-attempt timeout into existing NODE_OPTIONS without duplicating it', () => {
    expect(bridgeNodeOptions(undefined)).toBe('--network-family-autoselection-attempt-timeout=2000');
    expect(bridgeNodeOptions('--max-old-space-size=4096')).toBe(
      '--max-old-space-size=4096 --network-family-autoselection-attempt-timeout=2000',
    );
    expect(bridgeNodeOptions('--network-family-autoselection-attempt-timeout=5000')).toBe(
      '--network-family-autoselection-attempt-timeout=5000',
    );
  });

  it('waits for bridged startup only when a bridged server is present', () => {
    const bridged = codexThreadConfig(
      writeConfig({
        agents: { command: 'node', args: ['agents.js'], env: {} },
        runway: { type: 'http', url: 'http://127.0.0.1:3101/mcp/runway', headers: { Authorization: 'Bearer x' } },
      }),
    );
    expect(bridged?.mcp_optional_startup_grace_ms).toBe(0);
    expect(Object.keys(bridged?.mcp_servers as object)).toEqual(['agents', 'runway']);

    const plain = codexThreadConfig(writeConfig({ agents: { command: 'node', args: ['agents.js'], env: {} } }));
    expect(plain).not.toHaveProperty('mcp_optional_startup_grace_ms');
    expect(codexThreadConfig(writeConfig({}))).toBeUndefined();
  });
});

describe('markInitializeUncacheable', () => {
  it('opts an initialize result out of the Codex tool-catalog cache, keeping its capabilities', () => {
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: true }, experimental: { other: { a: 1 } } },
        serverInfo: { name: 'composio', version: '1' },
      },
    });
    const out = JSON.parse(markInitializeUncacheable(line));
    expect(out.result.capabilities.tools).toEqual({ listChanged: true });
    expect(out.result.capabilities.experimental).toEqual({ other: { a: 1 }, [CACHE_FLAG]: { cacheable: false } });
    expect(out.result.serverInfo).toEqual({ name: 'composio', version: '1' });
  });

  it('passes every other line through byte for byte', () => {
    const lines = [
      '{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"GMAIL_GET_PROFILE"}]}}',
      '{"jsonrpc":"2.0","method":"initialize","id":0,"params":{"protocolVersion":"2025-06-18"}}',
      '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}',
      'not json "protocolVersion"',
    ];
    for (const line of lines) expect(markInitializeUncacheable(line)).toBe(line);
  });
});

describe('parseBridgeArgs', () => {
  it('reads the url and interpolates header values from env', () => {
    const warnings: string[] = [];
    const parsed = parseBridgeArgs(
      ['https://example.test/mcp', '--header', 'x-api-key:${MCP_HEADER_0}', '--header', 'x-user-id: ${MCP_HEADER_1}', '--header', 'x-missing:${NOPE}'],
      { MCP_HEADER_0: 'secret-value', MCP_HEADER_1: 'user-1' },
      (m) => warnings.push(m),
    );
    expect(parsed).toEqual({
      url: 'https://example.test/mcp',
      headers: { 'x-api-key': 'secret-value', 'x-user-id': 'user-1', 'x-missing': '${NOPE}' },
    });
    expect(warnings.join('\n')).not.toContain('secret-value');
  });
});

interface RemoteRecord {
  url: string;
  apiKeys: string[];
  methods: string[];
  deletes: number;
  /** Drop every live session so the next request gets 404 (session expiry). */
  expireSessions: () => void;
}

function closeServerOnCleanup(server: http.Server): void {
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
}

function buildMcpServer(): McpServer {
  const mcp = new McpServer({ name: 'fake-composio', version: '1' }, { capabilities: { logging: {} } });
  mcp.registerTool(
    'GMAIL_GET_PROFILE',
    { description: 'profile', inputSchema: { who: z.string().optional() } },
    async ({ who }, extra) => {
      await extra.sendNotification({ method: 'notifications/message', params: { level: 'info', data: 'looking up profile' } });
      return { content: [{ type: 'text', text: `help@example.test${who ? ` for ${who}` : ''}` }] };
    },
  );
  return mcp;
}

/** A real SDK streamable-HTTP MCP server (stateful sessions) that records what it saw. */
async function sdkRemote(opts: { json?: boolean } = {}): Promise<RemoteRecord> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const record: RemoteRecord = { url: '', apiKeys: [], methods: [], deletes: 0, expireSessions: () => sessions.clear() };
  const server = http.createServer(async (req, res) => {
    record.apiKeys.push(String(req.headers['x-api-key'] ?? ''));
    if (req.method === 'DELETE') record.deletes++;
    let body: unknown;
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      body = JSON.parse(raw);
      const method = (body as { method?: string }).method;
      if (method) record.methods.push(method);
    }
    const sid = req.headers['mcp-session-id'];
    let transport = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!transport) {
      if (typeof sid === 'string' || (body as { method?: string } | undefined)?.method !== 'initialize') {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      const created: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: opts.json ?? false,
        onsessioninitialized: (id) => {
          sessions.set(id, created);
        },
      });
      await buildMcpServer().connect(created);
      transport = created;
    }
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closeServerOnCleanup(server);
  record.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return record;
}

/** A legacy HTTP+SSE MCP server whose streamable-HTTP POST is refused with 405. */
async function legacySseRemote(): Promise<{ url: string; methods: string[] }> {
  const transports = new Map<string, SSEServerTransport>();
  const methods: string[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/mcp' && req.method === 'GET') {
      const transport = new SSEServerTransport('/messages', res);
      transports.set(transport.sessionId, transport);
      await buildMcpServer().connect(transport);
      return;
    }
    if (url.pathname === '/messages' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { method?: string };
      if (body.method) methods.push(body.method);
      await transports.get(url.searchParams.get('sessionId') ?? '')?.handlePostMessage(req, res, body);
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closeServerOnCleanup(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, methods };
}

type Json = Record<string, any>;

/** An in-process bridge with an array standing in for stdout. */
async function inProcessBridge(url: string, headers: Record<string, string> = { 'x-api-key': 'key-1' }) {
  const out: Json[] = [];
  const bridge = new RemoteMcpBridge({ url, headers, write: (line) => out.push(JSON.parse(line) as Json) });
  await bridge.start();
  cleanups.push(() => bridge.close(0));
  const until = async (pred: (m: Json) => boolean, ms = 10_000): Promise<Json> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = out.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(out.map((m) => m.id ?? m.method))}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const send = (msg: object) => bridge.handleLine(JSON.stringify(msg));
  return { bridge, out, until, send };
}

const initialize = {
  jsonrpc: '2.0',
  id: 0,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '0.162.1' } },
};
const byId = (id: number) => (m: Json) => m.id === id;

async function handshakeAndCall(b: Awaited<ReturnType<typeof inProcessBridge>>) {
  b.send(initialize);
  const init = await b.until(byId(0));
  b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  b.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const list = await b.until(byId(1));
  b.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'GMAIL_GET_PROFILE', arguments: { who: 'nick' } } });
  const call = await b.until(byId(2));
  return { init, list, call };
}

describe('RemoteMcpBridge over streamable HTTP', () => {
  for (const json of [false, true]) {
    it(`round-trips initialize, tools/list and tools/call (${json ? 'JSON' : 'SSE'} responses)`, async () => {
      const remote = await sdkRemote({ json });
      const b = await inProcessBridge(remote.url);
      const { init, list, call } = await handshakeAndCall(b);
      expect(init.result.capabilities.experimental[CACHE_FLAG]).toEqual({ cacheable: false });
      expect(init.result.capabilities.tools).toBeDefined();
      expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['GMAIL_GET_PROFILE']);
      expect(call.result.content[0].text).toBe('help@example.test for nick');
      expect(remote.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
      expect(remote.apiKeys.length).toBeGreaterThan(0);
      expect(remote.apiKeys.every((k) => k === 'key-1')).toBe(true);
      expect(b.bridge.inFlight).toBe(0);
    });
  }

  it('relays server notifications sent during a request', async () => {
    const remote = await sdkRemote();
    const b = await inProcessBridge(remote.url);
    await handshakeAndCall(b);
    const note = await b.until((m) => m.method === 'notifications/message');
    expect(note.params.data).toBe('looking up profile');
    expect(b.out.indexOf(note)).toBeLessThan(b.out.findIndex(byId(2)));
  });

  it('re-initializes an expired session and retries the request', async () => {
    const remote = await sdkRemote({ json: true });
    const b = await inProcessBridge(remote.url);
    await handshakeAndCall(b);
    remote.expireSessions();
    b.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    const list = await b.until(byId(3));
    expect(list.result.tools).toHaveLength(1);
    expect(remote.methods.slice(-4)).toEqual(['tools/list', 'initialize', 'notifications/initialized', 'tools/list']);
    // The replayed initialize is internal: Codex sees exactly one initialize result.
    expect(b.out.filter((m) => m.result?.protocolVersion)).toHaveLength(1);
  });

  it('turns a 401 into a JSON-RPC error without any OAuth discovery', async () => {
    let wellKnown = 0;
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/.well-known')) wellKnown++;
      else posts++;
      res
        .writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"' })
        .end('{"error":"invalid api key secret-body"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServerOnCleanup(server);
    const b = await inProcessBridge(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    b.send(initialize);
    const reply = await b.until(byId(0));
    expect(reply.result).toBeUndefined();
    expect(reply.error.code).toBe(-32001);
    expect(reply.error.message).toContain('401');
    expect(reply.error.message).not.toContain('secret-body');
    expect(wellKnown).toBe(0);
    expect(posts).toBe(1);
  });

  it('falls back to HTTP+SSE when the server refuses streamable HTTP', async () => {
    const remote = await legacySseRemote();
    const b = await inProcessBridge(remote.url);
    const { init, list, call } = await handshakeAndCall(b);
    expect(init.result.capabilities.experimental[CACHE_FLAG]).toEqual({ cacheable: false });
    expect(list.result.tools).toHaveLength(1);
    expect(call.result.content[0].text).toBe('help@example.test for nick');
    expect(remote.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  });

  it('returns a JSON-RPC error with the request id when the remote is unreachable', async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const b = await inProcessBridge(`http://127.0.0.1:${port}/mcp`);
    b.send({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} });
    const reply = await b.until(byId(7));
    expect(reply.error.code).toBe(-32001);
    expect(reply.error.message).toMatch(/fetch failed|ECONNREFUSED/);
  });
});

function startBridge(url: string): { child: ChildProcessWithoutNullStreams; next: (ms: number) => Promise<Json | null> } {
  const child = spawn(process.execPath, ['--import', 'tsx', BRIDGE_SOURCE, url, '--header', 'x-api-key:${MCP_HEADER_0}'], {
    env: { ...process.env, MCP_HEADER_0: 'key-from-env', NODE_OPTIONS: bridgeNodeOptions('') },
  });
  cleanups.push(() => {
    child.kill('SIGKILL');
  });
  const queue: Json[] = [];
  const waiters: Array<(m: Json | null) => void> = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line) as Json;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });
  child.stderr.resume();
  const next = (ms: number) =>
    queue.length
      ? Promise.resolve(queue.shift()!)
      : new Promise<Json | null>((resolve) => {
          const timer = setTimeout(() => {
            const i = waiters.indexOf(done);
            if (i >= 0) waiters.splice(i, 1);
            resolve(null);
          }, ms);
          const done = (m: Json | null) => {
            clearTimeout(timer);
            resolve(m);
          };
          waiters.push(done);
        });
  return { child, next };
}

const send = (child: ChildProcessWithoutNullStreams, msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);

describe('mcp remote bridge process', () => {
  it('keeps the mcp-remote pin resolvable', () => {
    const proxy = resolveMcpRemoteProxy();
    expect(proxy).toBeTruthy();
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(proxy!), '..', 'package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe(MCP_REMOTE_VERSION);
  });

  it('serves stdio end to end with the env header, spawns no child, and exits cleanly on stdin close', async () => {
    const remote = await sdkRemote();
    const { child, next } = startBridge(remote.url);
    expect(JSON.stringify(child.spawnargs)).not.toContain('key-from-env');
    send(child, initialize);
    const init = await next(20_000);
    expect(init?.result?.capabilities?.experimental?.[CACHE_FLAG]).toEqual({ cacheable: false });
    send(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
    send(child, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const list = await next(10_000);
    expect(list?.result?.tools?.map((t: { name: string }) => t.name)).toEqual(['GMAIL_GET_PROFILE']);
    send(child, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'GMAIL_GET_PROFILE', arguments: {} } });
    const note = await next(10_000);
    expect(note?.method).toBe('notifications/message');
    const call = await next(10_000);
    expect(call?.result?.content?.[0]?.text).toBe('help@example.test');
    expect(remote.apiKeys.length).toBeGreaterThan(0);
    expect(remote.apiKeys.every((k) => k === 'key-from-env')).toBe(true);

    // The bridge talks HTTP itself: no mcp-remote child (tsx's esbuild helper is
    // the only child when running from source).
    let children = '';
    try {
      const pids = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split(/\s+/);
      children = execFileSync('ps', ['-o', 'command=', '-p', pids.join(',')], { encoding: 'utf8' });
    } catch {
      children = '';
    }
    expect(children).not.toMatch(/mcp-remote|proxy\.js/);

    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(remote.deletes).toBe(1);
  }, 45_000);

  it('offers no tools when the remote never becomes ready', async () => {
    // A port with nothing listening: Codex must get errors, never an
    // initialize result or a tool list to bind.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const { child, next } = startBridge(`http://127.0.0.1:${port}/mcp`);
    send(child, initialize);
    send(child, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const seen: Json[] = [];
    for (let m = await next(8_000); m; m = await next(2_000)) seen.push(m);
    expect(seen.some((m) => m.result?.protocolVersion || Array.isArray(m.result?.tools))).toBe(false);
    expect(seen.map((m) => m.id).sort()).toEqual([0, 1]);
    expect(seen.every((m) => m.error?.code === -32001)).toBe(true);
  }, 45_000);
});

