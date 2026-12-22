// The outcome contract shared by scripts/restart.mjs and scripts/restart-once.mjs.
// docs/restart-outcomes.md explains each outcome to people.
import fs from 'node:fs';
import path from 'node:path';

/** Exit 1 (crash or failed preflight) and 2 (usage) deliberately mean nothing here. */
export const EXIT_CODE = { ready: 0, gated: 10, readiness_pending: 11, partial_unknown: 12 };

/** Per-service states that need nothing further. */
const SETTLED = new Set(['ready', 'skipped']);
const UNTOUCHED = new Set(['gated', 'not_attempted', 'skipped']);

/**
 * One overall outcome. `effectAt` is recorded before the first signal or pointer
 * move, so anything that happened after it can never be reported as gated.
 */
export function overallOutcome({ services, effectAt, healthy }) {
  const states = Object.values(services).map((s) => s.state);
  if (!effectAt) {
    if (states.some((s) => s === 'gated') && states.every((s) => UNTOUCHED.has(s))) return 'gated';
    // Nothing needed a signal (for example an uninstalled service) and all is well.
    if (states.every((s) => SETTLED.has(s)) && healthy === true) return 'ready';
    return 'partial_unknown';
  }
  if (states.every((s) => SETTLED.has(s))) return healthy === true ? 'ready' : 'readiness_pending';
  if (states.every((s) => SETTLED.has(s) || s === 'readiness_pending')) return 'readiness_pending';
  return 'partial_unknown';
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * What a finished restart.mjs process really tells us. Only a matching exit code
 * AND a complete result written by that same run counts; everything else is
 * uncertain, and an uncertain restart must never be repeated.
 */
export function interpretResult({ code, result, runId }) {
  const complete = result && result.run_id === runId && result.phase === 'finished';
  if (!complete || EXIT_CODE[result.outcome] !== code) return 'partial_unknown';
  if (result.outcome === 'gated' && result.effect_at) return 'partial_unknown';
  return result.outcome;
}
