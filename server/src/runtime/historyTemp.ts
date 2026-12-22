import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Folder prefix for the disposable chat history copies HistoryPages writes. */
export const HISTORY_TEMP_PREFIX = 'veneer-ui-history-';
const OWNER_FILE = '.owner.json';
/** A folder without an owner record is removed only after this long without a change. */
const UNOWNED_MAX_AGE_MS = 24 * 3_600_000;

/** Start time of each requested process, or null when `ps` could not be read. */
function startTimes(): Map<number, string> | null {
  try {
    const output = execFileSync('/bin/ps', ['-axo', 'pid=,lstart='], {
      encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
    });
    const times = new Map<number, string>();
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (match) times.set(Number(match[1]), match[2]!);
    }
    return times.size ? times : null;
  } catch {
    return null;
  }
}

/** Create a private folder recording which process owns it. */
export function createHistoryTemp(base = os.tmpdir()): string {
  const root = fs.mkdtempSync(path.join(base, HISTORY_TEMP_PREFIX));
  fs.chmodSync(root, 0o700);
  const owner = { pid: process.pid, started: startTimes()?.get(process.pid) ?? null };
  fs.writeFileSync(path.join(root, OWNER_FILE), JSON.stringify(owner), { mode: 0o600 });
  return root;
}

/** Null for a folder written before owners were recorded, or whose owner died while writing it. */
function readOwner(dir: string): { pid?: unknown; started?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8')) as { pid?: unknown; started?: unknown } | null;
  } catch {
    return null;
  }
}

function newestChange(dir: string): number {
  let newest = fs.lstatSync(dir).mtimeMs;
  for (const name of fs.readdirSync(dir)) newest = Math.max(newest, fs.lstatSync(path.join(dir, name)).mtimeMs);
  return newest;
}

/**
 * Remove history copies left behind by processes that crashed. A folder whose
 * owner is running, or whose owner cannot be determined, is always kept.
 */
export function removeAbandonedHistoryTemps(base = os.tmpdir(), now = Date.now()): number {
  let names: string[];
  try {
    names = fs.readdirSync(base).filter((name) => name.startsWith(HISTORY_TEMP_PREFIX));
  } catch {
    return 0;
  }
  if (!names.length) return 0;
  const running = startTimes();
  if (!running) return 0;
  let removed = 0;
  for (const name of names) {
    const dir = path.join(base, name);
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
      const owner = readOwner(dir);
      if (typeof owner?.pid === 'number') {
        const started = running.get(owner.pid);
        // A different start time means the pid was reused by another process.
        if (started !== undefined && (typeof owner.started !== 'string' || owner.started === started)) continue;
      } else if (now - newestChange(dir) < UNOWNED_MAX_AGE_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* Best effort: one unreadable folder must not stop the rest. */ }
  }
  return removed;
}
