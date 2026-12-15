import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enableMcpRelay, handleMcpRelay, isMcpRelayPath, mcpRelayUrl, resetMcpRelay } from '../src/mcp/mcpRelay.js';
import { codexThreadConfig, MCP_REMOTE_BRIDGE_PATH } from '../src/providers/agentsMcp.js';

const SECRET = 'composio-key-DO-NOT-LEAK';
type Seen = { method: string; headers: http.IncomingHttpHeaders; body: string };

let upstream: http.Server;
let relay: http.Server;
let upstreamUrl: string;
let seen: Seen[];
let liveSessions: Set<string>;
let sessionCounter: number;
let sse: boolean;

function listen(server: http.Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

beforeEach(async () => {
  seen = []; liveSessions = new Set(); sessionCounter = 0; sse = false;
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method!, headers: req.headers, body });
      if (req.headers['x-api-key'] !== SECRET) { res.writeHead(401).end(); return; }
      const message = body ? JSON.parse(body) as { id?: number; method?: string } : {};
      if (message.method === 'initialize') {
        const id = `s${++sessionCounter}`;
        liveSessions.add(id);
        const result = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'up', version: '1' } } });
        if (sse) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': id, 'set-cookie': 'lb=one; Path=/' });
          res.write('event: message\n');
          res.end(`data: ${result}\n\n`);
        } else {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': id, 'set-cookie': 'lb=one; Path=/' });
          res.end(result);
        }
        return;
      }
      const session = String(req.headers['mcp-session-id'] ?? '');
      if (!liveSessions.has(session)) { res.writeHead(404).end(); return; }
      if (message.id === undefined) { res.writeHead(202).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'GMAIL_GET_PROFILE', session }] } }));
    });
  });
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}/tool_router/x/mcp`;
  relay = http.createServer((req, res) => {
    if (isMcpRelayPath((req.url ?? '').split('?')[0] ?? '')) void handleMcpRelay(req, res);
    else res.writeHead(418).end();
  });
  enableMcpRelay(await listen(relay));
});

afterEach(async () => {
  resetMcpRelay();
  await new Promise(r => relay.close(r));
  await new Promise(r => upstream.close(r));
});

async function post(url: string, body: unknown, session?: string) {
  return fetch(url, { method: 'POST', body: JSON.stringify(body), headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}),
  } });
}
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '0' } } };

describe('MCP relay', () => {
  it('injects stored headers, marks initialize uncacheable and relays the session', async () => {
    const url = mcpRelayUrl(upstreamUrl, { 'x-api-key': SECRET })!;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp-relay\/[a-f0-9]{64}\/mcp$/);
    expect(url).not.toContain(SECRET);
    expect(mcpRelayUrl(upstreamUrl, { 'x-api-key': SECRET })).toBe(url); // shared by every thread
    const first = await post(url, init);
    expect(first.status).toBe(200);
    const session = first.headers.get('mcp-session-id')!;
    const result = await first.json() as { result: { capabilities: { experimental: Record<string, unknown> } } };
    expect(result.result.capabilities.experimental['codex/tool-catalog-cache']).toEqual({ cacheable: false });
    const list = await (await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session)).json() as { result: { tools: { name: string }[] } };
    expect(list.result.tools[0]!.name).toBe('GMAIL_GET_PROFILE');
    expect(seen.every(s => s.headers['x-api-key'] === SECRET)).toBe(true);
    expect(seen.at(-1)!.headers.cookie).toBe('lb=one');
  });

  it('rewrites an SSE initialize response', async () => {
    sse = true;
    const url = mcpRelayUrl(upstreamUrl, { 'x-api-key': SECRET })!;
    const response = await post(url, init);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = await response.text();
    expect(text).toContain('event: message');
    expect(text).toContain('"codex/tool-catalog-cache":{"cacheable":false}');
  });

  it('initializes an expired upstream session again and keeps the caller on its session id', async () => {
    const url = mcpRelayUrl(upstreamUrl, { 'x-api-key': SECRET })!;
    const session = (await post(url, init)).headers.get('mcp-session-id')!;
    liveSessions.clear(); // the server forgot the session
    const response = await post(url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, session);
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBe(session);
    const body = await response.json() as { result: { tools: { session: string }[] } };
    expect(body.result.tools[0]!.session).toBe('s2');
    expect(seen.some(s => s.body.includes('notifications/initialized'))).toBe(true);
  });

  it('refuses unknown keys and reports when the relay is off', async () => {
    const port = (relay.address() as AddressInfo).port;
    expect((await post(`http://127.0.0.1:${port}/mcp-relay/${'a'.repeat(64)}/mcp`, init)).status).toBe(404);
    resetMcpRelay();
    expect(mcpRelayUrl(upstreamUrl, { 'x-api-key': SECRET })).toBeNull();
  });

  it('gives Codex a relay url instead of a bridge process, without header values', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-config-'));
    try {
      const file = path.join(dir, 'mcp-config.json');
      fs.writeFileSync(file, JSON.stringify({ mcpServers: {
        gmail: { url: upstreamUrl, headers: { 'x-api-key': SECRET } },
        open: { url: 'https://example.com/mcp' },
      } }));
      const config = codexThreadConfig(file)!;
      const servers = config.mcp_servers as Record<string, { url?: string; args?: string[] }>;
      expect(servers.gmail!.url).toMatch(/\/mcp-relay\/[a-f0-9]{64}\/mcp$/);
      expect(servers.gmail!.args).toBeUndefined();
      expect(servers.open).toEqual({ url: 'https://example.com/mcp' });
      expect(config.mcp_optional_startup_grace_ms).toBe(0);
      expect(JSON.stringify(config)).not.toContain(SECRET);
      resetMcpRelay();
      const bridged = codexThreadConfig(file)!.mcp_servers as Record<string, { args?: string[] }>;
      expect(bridged.gmail!.args![0]).toBe(MCP_REMOTE_BRIDGE_PATH);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
