/**
 * Runway credit balance for Settings → Usage. Runway has no public balance API
 * for subscription workspaces, so this asks the signed-in Runway MCP connector
 * (the same remote_mcp install chats use) for `show_plans_and_credits` with
 * `homeRefresh`, which carries the balance in `structuredContent.credits`.
 * Tokens stay inside RemoteMcp; nothing here logs request or response bodies.
 */

export interface RunwayCredits {
  /** Credits left from the monthly plan allowance. */
  plan: number;
  /** One-time purchased credits left. */
  purchased: number;
  /** plan + purchased, as Runway reports it. */
  total: number;
  unlimited: boolean;
}

export interface RunwayUsage {
  connected: boolean;
  capturedAt: string | null;
  planName: string | null;
  credits: RunwayCredits | null;
  /** Monthly plan credit allowance (the denominator for `credits.plan`). */
  allowance: number | null;
  error: string | null;
}

export interface RunwayUsageReader {
  read(refresh?: boolean): Promise<RunwayUsage>;
}

/** Sends one MCP JSON-RPC POST upstream for the install (RemoteMcp.forward). */
export type RunwayMcpPost = (
  body: unknown,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<Response>;

export interface RunwayUsageReaderOptions {
  /** Returns a poster for the connected Runway install, or null when none is connected. */
  getConnection: () => RunwayMcpPost | null;
  now?: () => number;
  cacheTtlMs?: number;
  requestTimeoutMs?: number;
}

const CACHE_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const PROTOCOL_VERSION = '2025-06-18';

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Normalize the tool's `structuredContent`. Returns null when it carries no balance. */
export function normalizeRunwayCredits(structured: unknown): Pick<RunwayUsage, 'planName' | 'credits' | 'allowance'> | null {
  if (!structured || typeof structured !== 'object') return null;
  const s = structured as Record<string, unknown>;
  const planName = typeof s.planName === 'string' && s.planName.trim() ? s.planName.trim() : null;
  const raw = s.credits && typeof s.credits === 'object' ? (s.credits as Record<string, unknown>) : null;
  const allowance = finiteNumber(s.allowance);
  if (!raw) return null;
  const plan = finiteNumber(raw.plan) ?? 0;
  const purchased = finiteNumber(raw.purchased) ?? 0;
  const total = finiteNumber(raw.total) ?? plan + purchased;
  return {
    planName,
    credits: { plan, purchased, total, unlimited: raw.unlimited === true },
    allowance: allowance != null && allowance > 0 ? allowance : null,
  };
}

/** Pull the JSON-RPC message out of a JSON or single-event SSE response body. */
export function parseMcpResponse(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const candidates = trimmed.startsWith('{')
    ? [trimmed]
    : trimmed
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim());
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* try the next data line */
    }
  }
  return null;
}

/** The not-connected shape, for installs without a Runway reader. */
export function emptyRunwayUsage(): RunwayUsage {
  return base(false);
}

function base(connected: boolean): RunwayUsage {
  return { connected, capturedAt: null, planName: null, credits: null, allowance: null, error: null };
}

export function createRunwayUsageReader(opts: RunwayUsageReaderOptions): RunwayUsageReader {
  const now = opts.now ?? Date.now;
  const cacheTtl = opts.cacheTtlMs ?? CACHE_TTL_MS;
  const timeout = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  let cache: { expiresAt: number; value: RunwayUsage } | null = null;
  let inFlight: Promise<RunwayUsage> | null = null;

  const load = async (rawPost: RunwayMcpPost): Promise<RunwayUsage> => {
    const output = base(true);
    output.capturedAt = new Date(now()).toISOString();
    const signal = AbortSignal.timeout(timeout);
    // The relay cannot take a signal everywhere, so also race every request against it.
    const timedOut = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error('Runway did not answer in time.'));
      signal.addEventListener('abort', () => reject(new Error('Runway did not answer in time.')), { once: true });
    });
    timedOut.catch(() => {});
    const post: RunwayMcpPost = (body, headers, s) => Promise.race([rawPost(body, headers, s), timedOut]);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    try {
      const init = await post(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'veneer-usage', version: '1' } },
        },
        headers,
        signal,
      );
      if (!init.ok) throw new Error(`Runway returned ${init.status}`);
      await Promise.race([init.text(), timedOut]);
      const session = init.headers.get('mcp-session-id');
      const next = { ...headers, 'mcp-protocol-version': PROTOCOL_VERSION, ...(session ? { 'mcp-session-id': session } : {}) };
      const ack = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, next, signal);
      await Promise.race([ack.text(), timedOut]).catch(() => '');
      const call = await post(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'show_plans_and_credits', arguments: { homeRefresh: true, rationale: 'Veneer usage monitor balance check' } },
        },
        next,
        signal,
      );
      if (!call.ok) throw new Error(`Runway returned ${call.status}`);
      const message = parseMcpResponse(await Promise.race([call.text(), timedOut]));
      const result = message?.result as { structuredContent?: unknown; isError?: unknown } | undefined;
      if (!result || result.isError === true) throw new Error('Runway did not return a credit balance.');
      const normalized = normalizeRunwayCredits(result.structuredContent);
      if (!normalized) throw new Error('Runway did not return a credit balance.');
      Object.assign(output, normalized);
    } catch (err) {
      output.error =
        err instanceof Error && /^Runway /.test(err.message)
          ? err.message
          : 'Runway credits could not be loaded. Check the Runway sign-in under Connectors.';
    }
    return output;
  };

  return {
    async read(refresh = false): Promise<RunwayUsage> {
      const post = opts.getConnection();
      if (!post) {
        cache = null;
        return base(false);
      }
      if (!refresh && cache && cache.expiresAt > now()) return cache.value;
      if (inFlight) return inFlight;
      const promise = load(post).then((value) => {
        cache = { expiresAt: now() + cacheTtl, value };
        return value;
      });
      inFlight = promise;
      try {
        return await promise;
      } finally {
        if (inFlight === promise) inFlight = null;
      }
    },
  };
}
