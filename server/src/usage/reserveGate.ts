import {
  decideReserve,
  worstUsedPercent,
  type FailoverCandidate,
  type FailoverGuard,
} from '../providers/claude/accountFailover.js';
import { worstCodexUsedPercent } from '../providers/codex/accountFailover.js';
import type { ProviderUsage } from './contract.js';
import { reserveCeilingFor, reserveRefusalMessage } from './accountReserve.js';

/**
 * Keeps owner reserves (accountReserve.ts) at spawn time. Before a turn starts
 * on the globally active account, and whenever new Claude usage arrives, a
 * reserved active account at its ceiling is switched off; with nowhere to go
 * the turn is refused instead of spending the reserve.
 *
 * Adapters resolve the account synchronously, so the check decides from the
 * cached reading and refreshes a reading older than a minute in the background
 * for the next check. Turns bound to a specific account (spare allowance) are
 * gated by their own eligibility policy, not here.
 */
const USAGE_MAX_AGE_MS = 60_000;

interface Account { id: string; label: string; email: string | null }

export interface ReserveGateOptions {
  claude: {
    list(): Account[];
    activeId(): string | null;
    setActive(id: string): boolean;
    /** Cached per-account snapshots. */
    usage(): Array<{ accountId: string; snapshots: Array<{ rateLimitType: string; utilization: number; capturedAt: string }> }>;
    refresh?(maxAgeMs: number): Promise<unknown>;
    guard?: FailoverGuard;
  };
  codex: {
    list(): Array<Account & { connected: boolean }>;
    activeId(): string | null;
    setActive(id: string): boolean;
    read(): Promise<ProviderUsage | null>;
    guard?: FailoverGuard;
  };
  log?: Pick<Console, 'log' | 'warn'>;
  now?: () => number;
}

export interface ReserveGate {
  /** Null to proceed (possibly after switching accounts), else the refusal notice. */
  check(provider: 'claude' | 'codex'): string | null;
}

export function createReserveGate(opts: ReserveGateOptions): ReserveGate {
  const log = opts.log ?? console;
  const now = opts.now ?? Date.now;
  let codexUsage: { at: number; value: ProviderUsage | null } | null = null;
  let codexReading: Promise<void> | null = null;

  function refreshCodex(): void {
    if (codexReading || (codexUsage && now() - codexUsage.at < USAGE_MAX_AGE_MS)) return;
    codexReading = opts.codex.read()
      .then((value) => { codexUsage = { at: now(), value }; })
      .catch(() => undefined)
      .finally(() => { codexReading = null; });
  }

  function apply(
    provider: 'claude' | 'codex',
    candidates: FailoverCandidate[],
    activeId: string | null,
    guard: FailoverGuard | undefined,
    setActive: (id: string) => boolean,
  ): string | null {
    const decision = decideReserve(candidates, activeId, guard?.exhausted(now()) ?? new Set());
    if (decision.action === 'stay') return null;
    const from = candidates.find((c) => c.id === activeId)?.label ?? 'the active account';
    if (decision.action === 'switch') {
      if (setActive(decision.to.id)) {
        log.log(`[reserve] ${provider}: ${from} reached its reserve; switched to ${decision.to.label}`);
        return null;
      }
      log.warn(`[reserve] ${provider}: could not switch off ${from}`);
    }
    const reserve = decision.action === 'refuse' ? decision.reserve : 100 - (candidates.find((c) => c.id === activeId)?.ceiling ?? 100);
    log.warn(`[reserve] ${provider}: refusing a turn to keep the ${reserve}% reserve on ${from}`);
    return reserveRefusalMessage(from, reserve);
  }

  function checkClaude(): string | null {
    const accounts = opts.claude.list();
    const activeId = opts.claude.activeId();
    const usageById = new Map(opts.claude.usage().map((entry) => [entry.accountId, entry]));
    const active = accounts.find((a) => a.id === activeId);
    if (!active || reserveCeilingFor(active.email, active.label) >= 100) return null;
    const newest = Math.max(0, ...(usageById.get(active.id)?.snapshots ?? []).map((s) => Date.parse(s.capturedAt) || 0));
    if (now() - newest > USAGE_MAX_AGE_MS) void opts.claude.refresh?.(USAGE_MAX_AGE_MS)?.catch(() => null);
    const candidates = accounts.map((account) => ({
      id: account.id,
      label: account.label,
      usedPercent: worstUsedPercent(usageById.get(account.id)?.snapshots ?? []),
      ceiling: reserveCeilingFor(account.email, account.label),
    }));
    return apply('claude', candidates, activeId, opts.claude.guard, (id) => opts.claude.setActive(id));
  }

  function checkCodex(): string | null {
    const accounts = opts.codex.list().filter((a) => a.connected);
    const activeId = opts.codex.activeId();
    const active = accounts.find((a) => a.id === activeId);
    if (!active || reserveCeilingFor(active.email, active.label) >= 100) return null;
    refreshCodex();
    const usageById = new Map((codexUsage?.value?.accounts ?? []).map((entry) => [entry.accountId, entry]));
    const candidates = accounts.map((account) => {
      const block = usageById.get(account.id);
      return {
        id: account.id,
        label: account.label,
        usedPercent: block && !block.error ? worstCodexUsedPercent(block.windows) : null,
        ceiling: reserveCeilingFor(account.email, account.label),
      };
    });
    return apply('codex', candidates, activeId, opts.codex.guard, (id) => opts.codex.setActive(id));
  }

  return {
    check(provider) {
      try {
        return provider === 'claude' ? checkClaude() : checkCodex();
      } catch (err) {
        log.warn(`[reserve] ${provider} check failed: ${(err as Error).message}`);
        return null;
      }
    },
  };
}
