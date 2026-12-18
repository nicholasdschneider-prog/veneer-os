/**
 * Subscription allowance Veneer must never spend.
 *
 * Some subscriptions that power Veneer belong to people who also use them
 * themselves. Nick's standing rule (2026-12-18): always leave Mark Schneider
 * 5% on his subscriptions. A reserved account is never chosen, kept active, or
 * bound once any headroom window (5-hour or weekly, including model-scoped
 * weeklies) reaches its ceiling. Matched by account email, case-insensitive.
 */
const RESERVES: Readonly<Record<string, number>> = {
  'docmark@schneiderclinic.com': 5, // Mark Schneider, Claude Max 20x
  'drmark@mphealth.net': 5, // Mark Schneider, Codex
};

/** Percent of every window to leave unused; 0 for an unreserved account. */
export function reservePercentFor(...identities: Array<string | null | undefined>): number {
  let reserve = 0;
  for (const identity of identities) {
    const key = identity?.trim().toLowerCase();
    if (key && RESERVES[key] !== undefined) reserve = Math.max(reserve, RESERVES[key]!);
  }
  return reserve;
}

/** Highest whole percent Veneer may use on any window of this account. */
export function reserveCeilingFor(...identities: Array<string | null | undefined>): number {
  return 100 - reservePercentFor(...identities);
}

/** Notice shown when a turn is refused rather than spend a reserve. */
export function reserveRefusalMessage(label: string, reserve: number): string {
  return `Usage limit: ${label} is at its ${reserve}% reserve kept for its owner, and no other account has room. `
    + 'Veneer will not spend the reserve; try again after a limit resets.';
}
