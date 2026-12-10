import { describe, expect, it, vi } from 'vitest';
import {
  createRunwayUsageReader,
  normalizeRunwayCredits,
  parseMcpResponse,
  type RunwayMcpPost,
} from '../src/usage/runway.js';

const NOW = Date.UTC(2026, 11, 10, 21);

const STRUCTURED = {
  kind: 'plans_and_credits',
  planName: 'Max',
  isFreePlan: false,
  credits: { unlimited: false, plan: 9305, purchased: 691, total: 9996 },
  allowance: 10900,
};

function rpc(result: unknown, sse = false): Response {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 2, result });
  return new Response(sse ? `event: message\ndata: ${body}\n\n` : body, {
    status: 200,
    headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' },
  });
}

/** A fake upstream: answers initialize, the notification and the tool call. */
function fakeRunway(callResult: () => Response): { post: RunwayMcpPost; calls: unknown[] } {
  const calls: unknown[] = [];
  const post: RunwayMcpPost = async (body) => {
    calls.push(body);
    const method = (body as { method: string }).method;
    if (method === 'initialize') return rpc({ protocolVersion: '2025-06-18', capabilities: {} });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    return callResult();
  };
  return { post, calls };
}

describe('normalizeRunwayCredits', () => {
  it('reads plan, purchased, total and allowance', () => {
    expect(normalizeRunwayCredits(STRUCTURED)).toEqual({
      planName: 'Max',
      credits: { plan: 9305, purchased: 691, total: 9996, unlimited: false },
      allowance: 10900,
    });
  });

  it('returns null when the balance is absent (no homeRefresh)', () => {
    expect(normalizeRunwayCredits({ kind: 'plans_and_credits', planName: 'Max' })).toBeNull();
    expect(normalizeRunwayCredits(null)).toBeNull();
  });

  it('derives total and drops a missing allowance', () => {
    expect(normalizeRunwayCredits({ credits: { plan: 10, purchased: 5 } })).toEqual({
      planName: null,
      credits: { plan: 10, purchased: 5, total: 15, unlimited: false },
      allowance: null,
    });
  });
});

describe('parseMcpResponse', () => {
  it('handles JSON and SSE bodies', () => {
    expect(parseMcpResponse('{"jsonrpc":"2.0","id":2,"result":{"a":1}}')).toMatchObject({ result: { a: 1 } });
    expect(parseMcpResponse('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"a":2}}\n\n')).toMatchObject({
      result: { a: 2 },
    });
    expect(parseMcpResponse('nonsense')).toBeNull();
  });
});

describe('Runway usage reader', () => {
  it('reports not connected without calling anything', async () => {
    const reader = createRunwayUsageReader({ getConnection: () => null, now: () => NOW });
    await expect(reader.read()).resolves.toMatchObject({ connected: false, credits: null, error: null });
  });

  it('calls show_plans_and_credits with homeRefresh and returns the balance', async () => {
    const fake = fakeRunway(() => rpc({ content: [], structuredContent: STRUCTURED }, true));
    const reader = createRunwayUsageReader({ getConnection: () => fake.post, now: () => NOW });
    const usage = await reader.read();
    expect(usage).toEqual({
      connected: true,
      capturedAt: new Date(NOW).toISOString(),
      planName: 'Max',
      credits: { plan: 9305, purchased: 691, total: 9996, unlimited: false },
      allowance: 10900,
      error: null,
    });
    const toolCall = fake.calls[2] as { method: string; params: { name: string; arguments: Record<string, unknown> } };
    expect(toolCall.method).toBe('tools/call');
    expect(toolCall.params.name).toBe('show_plans_and_credits');
    expect(toolCall.params.arguments.homeRefresh).toBe(true);
  });

  it('caches for five minutes, dedupes concurrent reads, and refresh bypasses the cache', async () => {
    let t = NOW;
    const fake = fakeRunway(() => rpc({ structuredContent: STRUCTURED }));
    const spy = vi.fn(fake.post);
    const reader = createRunwayUsageReader({ getConnection: () => spy, now: () => t });
    await Promise.all([reader.read(), reader.read()]);
    expect(spy).toHaveBeenCalledTimes(3);
    t += 60_000;
    await reader.read();
    expect(spy).toHaveBeenCalledTimes(3);
    await reader.read(true);
    expect(spy).toHaveBeenCalledTimes(6);
    t += 6 * 60_000;
    await reader.read();
    expect(spy).toHaveBeenCalledTimes(9);
  });

  it('turns an upstream failure into a plain error without leaking details', async () => {
    const reader = createRunwayUsageReader({
      getConnection: () => async () => {
        throw new Error('secret-token-xyz refused');
      },
      now: () => NOW,
    });
    const usage = await reader.read();
    expect(usage.connected).toBe(true);
    expect(usage.credits).toBeNull();
    expect(usage.error).toMatch(/Runway credits could not be loaded/);
    expect(usage.error).not.toContain('secret');
  });

  it('reports a missing balance and HTTP failures', async () => {
    const noBalance = fakeRunway(() => rpc({ structuredContent: { planName: 'Max' } }));
    const a = createRunwayUsageReader({ getConnection: () => noBalance.post, now: () => NOW });
    await expect(a.read()).resolves.toMatchObject({ error: 'Runway did not return a credit balance.' });

    const failing = fakeRunway(() => new Response('nope', { status: 502 }));
    const b = createRunwayUsageReader({ getConnection: () => failing.post, now: () => NOW });
    await expect(b.read()).resolves.toMatchObject({ error: 'Runway returned 502' });
  });

  it('times out a hung upstream', async () => {
    const reader = createRunwayUsageReader({
      getConnection: () => () => new Promise<Response>(() => {}),
      now: () => NOW,
      requestTimeoutMs: 20,
    });
    await expect(reader.read()).resolves.toMatchObject({ error: 'Runway did not answer in time.' });
  });
});
