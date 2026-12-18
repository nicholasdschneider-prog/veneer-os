import { describe, expect, it } from 'vitest';
import { reserveCeilingFor, reservePercentFor } from '../src/usage/accountReserve.js';
import { decideReserve, pickFailoverAccount, type FailoverCandidate } from '../src/providers/claude/accountFailover.js';
import { createReserveGate } from '../src/usage/reserveGate.js';
import { eligibility, type SpareAccount } from '../src/spareAllowance/policy.js';

const MARK = 'DocMark@schneiderclinic.com';
const silent = { log: () => undefined, warn: () => undefined };

describe('owner reserves', () => {
  it('reserves 5% on both of Mark Schneider\'s subscriptions, case-insensitively', () => {
    expect(reservePercentFor(MARK)).toBe(5);
    expect(reservePercentFor(' DRMARK@mphealth.net ')).toBe(5);
    expect(reserveCeilingFor(null, 'drmark@mphealth.net')).toBe(95);
    expect(reservePercentFor('nick@mphealth.net')).toBe(0);
    expect(reserveCeilingFor(null, undefined)).toBe(100);
  });
});

describe('failover ranking with reserves', () => {
  const mark = (usedPercent: number | null): FailoverCandidate => ({ id: 'mark', label: MARK, usedPercent, ceiling: 95 });
  it('skips a reserved account at its ceiling or with no reading', () => {
    expect(pickFailoverAccount([mark(95)])).toBeNull();
    expect(pickFailoverAccount([mark(null)])).toBeNull();
    expect(pickFailoverAccount([mark(40)])?.id).toBe('mark');
  });
  it('keeps the 90% cutoff and null-usage behavior for unreserved accounts', () => {
    expect(pickFailoverAccount([{ id: 'nick', label: 'Nick', usedPercent: null }])?.id).toBe('nick');
    expect(pickFailoverAccount([{ id: 'nick', label: 'Nick', usedPercent: 91 }])).toBeNull();
  });
});

describe('reserve decision before a turn', () => {
  const nick = (usedPercent: number | null): FailoverCandidate => ({ id: 'nick', label: 'Nick', usedPercent, ceiling: 100 });
  const mark = (usedPercent: number | null): FailoverCandidate => ({ id: 'mark', label: MARK, usedPercent, ceiling: 95 });
  it('stays on an unreserved account or a reserved one under its ceiling', () => {
    expect(decideReserve([nick(99), mark(10)], 'nick')).toEqual({ action: 'stay' });
    expect(decideReserve([nick(10), mark(94)], 'mark')).toEqual({ action: 'stay' });
  });
  it('switches off a reserved account at its ceiling, even to an account past the failover cutoff', () => {
    expect(decideReserve([nick(20), mark(95)], 'mark')).toMatchObject({ action: 'switch', to: { id: 'nick' } });
    expect(decideReserve([nick(97), mark(96)], 'mark')).toMatchObject({ action: 'switch', to: { id: 'nick' } });
  });
  it('refuses the turn when no other account can take it', () => {
    expect(decideReserve([nick(20), mark(95)], 'mark', new Set(['nick']))).toEqual({ action: 'refuse', account: mark(95), reserve: 5 });
    expect(decideReserve([nick(100), mark(99)], 'mark')).toMatchObject({ action: 'refuse', reserve: 5 });
    expect(decideReserve([mark(95)], 'mark')).toMatchObject({ action: 'refuse' });
  });
  it('moves off an unread reserved account when it can, and otherwise stays', () => {
    expect(decideReserve([nick(30), mark(null)], 'mark')).toMatchObject({ action: 'switch', to: { id: 'nick' } });
    expect(decideReserve([mark(null)], 'mark')).toEqual({ action: 'stay' });
  });
});

describe('reserve gate', () => {
  function claudeGate(markUtilization: number, nickExhausted = false) {
    let active = 'mark';
    const capturedAt = new Date().toISOString();
    const gate = createReserveGate({
      claude: {
        list: () => [
          { id: 'nick', label: 'nick@mphealth.net', email: 'nick@mphealth.net' },
          { id: 'mark', label: MARK, email: MARK },
        ],
        activeId: () => active,
        setActive: (id) => { active = id; return true; },
        usage: () => [
          { accountId: 'nick', snapshots: [{ rateLimitType: 'five_hour', utilization: 0.3, capturedAt }] },
          { accountId: 'mark', snapshots: [{ rateLimitType: 'seven_day_fable', utilization: markUtilization, capturedAt }] },
        ],
        guard: { exhausted: () => new Set(nickExhausted ? ['nick'] : []), canSwitch: () => true, noteSwitch: () => undefined, markExhausted: () => undefined },
      },
      codex: { list: () => [], activeId: () => null, setActive: () => false, read: async () => null },
      log: silent,
    });
    return { gate, active: () => active };
  }
  it('switches the active Claude account off Mark at 95% and lets the turn run', () => {
    const { gate, active } = claudeGate(0.95);
    expect(gate.check('claude')).toBeNull();
    expect(active()).toBe('nick');
  });
  it('leaves Mark active below his ceiling', () => {
    const { gate, active } = claudeGate(0.94);
    expect(gate.check('claude')).toBeNull();
    expect(active()).toBe('mark');
  });
  it('refuses the turn when every other account is exhausted', () => {
    const { gate, active } = claudeGate(0.96, true);
    expect(gate.check('claude')).toMatch(/5% reserve/);
    expect(active()).toBe('mark');
  });
});

describe('spare allowance with reserves', () => {
  const NOW = Date.parse('2026-10-09T22:00:00Z');
  const account = (usedPercent: number, email: string): SpareAccount => ({
    provider: 'claude', accountId: 'a', label: email, email, connected: true, paidUsageDisabled: true, source: 'oauth',
    capturedAt: new Date(NOW).toISOString(),
    windows: [{ id: 'weekly', label: 'Weekly', usedPercent, windowMinutes: 10080, resetsAt: '2026-10-10T04:00:00.000Z', status: null }],
  });
  it('stops Mark at his 5% reserve and still runs Nick at 94%', () => {
    expect(eligibility(account(95, MARK), NOW).reason).toBe('5% reserve reached');
    expect(eligibility(account(94, MARK), NOW).reason).toBe('Allowance too close to reserve for another batch');
    expect(eligibility(account(94, 'nick@mphealth.net'), NOW).reason).toBe('Eligible');
    expect(eligibility(account(99, 'nick@mphealth.net'), NOW).reason).toBe('1% reserve reached');
  });
});

describe('adapter refusal', () => {
  it('a refused Claude turn fails with the reserve notice and never spawns', async () => {
    const { createClaudeAdapter } = await import('../src/providers/claude/adapter.js');
    const adapter = createClaudeAdapter({
      claudeBin: '/nonexistent/claude',
      turnTimeoutMs: 10_000,
      reserveGate: () => 'Usage limit: kept the 5% reserve',
    });
    const events: Array<{ type: string; message?: string; outcome?: string }> = [];
    const handle = adapter.runTurn(
      { cwd: '/tmp', nativeSessionId: 's', firstTurn: true, prompt: 'hi', turnId: 't1' } as never,
      (e) => events.push(e as never),
    );
    await handle.done;
    expect(events).toEqual([
      { type: 'error', message: 'Usage limit: kept the 5% reserve', fatal: true },
      { type: 'turn_done', turnId: 't1', outcome: 'failed' },
    ]);
  });
});
