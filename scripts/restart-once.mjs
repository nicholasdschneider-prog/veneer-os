#!/usr/bin/env node
// One approved restart, at most once, with honest reporting. Replaces hand-written
// waiter scripts. See docs/restart-outcomes.md.
//
//   node scripts/restart-once.mjs --id=build1400 --chat=<chat id> \
//     --approval="Nick, 2026-12-22: restart in the next idle moment" \
//     [--wait-minutes=10] [--delay-seconds=45] [--allow-active-turns] [--detach] veneer-pro veneer-pro-runner
//
// - It retries only while restart.mjs proves nothing was touched (gated).
// - `attempted` is written before every try and removed only after a proven gated
//   result. If it exists, this job never restarts anything again, even after a
//   crash: a rerun only probes health, read-only, and finishes the report.
// - `done` is written only after every target was replaced and health is verified.
// - It never turns a wait into a forced restart. --allow-active-turns applies from
//   the first try and needs a person's explicit approval for that interruption.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { interpretResult, readJson, writeJsonAtomic } from './restart-outcome.mjs';
import { ID_PATTERN, writeNotice } from './restart-notices.mjs';

const script = fileURLToPath(import.meta.url);
const restartScript = path.join(path.dirname(script), 'restart.mjs');
const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) || null;
const seconds = (name, fallback) => {
  const raw = option(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) usage(`--${name} must be a number of zero or more`);
  return value;
};
function usage(message) {
  console.error(`[restart-once] ${message}`);
  console.error('usage: restart-once.mjs --id=<job> --chat=<chat id> --approval=<who, when, what> [--wait-minutes=10] [--delay-seconds=0] [--recovery-minutes=15] [--allow-active-turns] [--detach] <service...>');
  process.exit(2);
}

const FLAGS = ['--allow-active-turns', '--detach'];
const OPTIONS = ['id', 'chat', 'approval', 'wait-minutes', 'delay-seconds', 'recovery-minutes', 'retry-seconds', 'probe-seconds'];
const unknown = args.filter((arg) => arg.startsWith('--') && !FLAGS.includes(arg) && !OPTIONS.some((name) => arg.startsWith(`--${name}=`)));
if (unknown.length) usage(`unknown option: ${unknown.join(', ')}`);
const id = option('id');
const chat = option('chat');
const approval = option('approval');
const services = args.filter((arg) => !arg.startsWith('--'));
if (!id || !ID_PATTERN.test(id)) usage('--id is required (letters, digits, dashes, underscores)');
if (!chat || !ID_PATTERN.test(chat)) usage('--chat is required: the chat that should see the downtime notice');
if (!approval?.trim()) usage('--approval is required: who approved this restart, when, and for what');
if (!services.length) usage('name the services to restart');
const waitMs = seconds('wait-minutes', 10) * 60_000;
const delayMs = seconds('delay-seconds', 0) * 1_000;
const recoveryMs = seconds('recovery-minutes', 15) * 60_000;
const retryMs = seconds('retry-seconds', 20) * 1_000;
const probeMs = seconds('probe-seconds', 10) * 1_000;

function configuredDataDir() {
  let value = process.env.DATA_DIR;
  if (!value) {
    const file = process.env.VP_ENV_FILE || path.join(os.homedir(), '.config', 'veneer-pro', 'env');
    try { value = /^\s*(?:export\s+)?DATA_DIR\s*=\s*(.*)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1].trim().replace(/^(['"])(.*)\1$/, '$2'); }
    catch { /* no env file: use the default */ }
  }
  value ||= path.join(os.homedir(), '.local', 'share', 'veneer-pro');
  return value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value;
}
const dataDir = configuredDataDir();
const jobs = path.join(dataDir, 'run', 'restart-jobs');
const jobDir = path.join(jobs, id);
const attemptedFile = path.join(jobDir, 'attempted');
const doneFile = path.join(jobDir, 'done');
const statusFile = path.join(jobDir, 'status.json');
const lockFile = path.join(jobs, 'lock');
fs.mkdirSync(jobDir, { recursive: true, mode: 0o700 });

if (fs.existsSync(doneFile)) {
  console.log(`[restart-once] ${id} already finished; nothing to do`);
  process.exit(0);
}
if (args.includes('--detach')) {
  const log = fs.openSync(path.join(jobDir, 'log'), 'a', 0o600);
  const child = spawn(process.execPath, [script, ...args.filter((arg) => arg !== '--detach')], { detached: true, stdio: ['ignore', log, log] });
  child.unref();
  console.log(`[restart-once] ${id} started as pid ${child.pid}; status: ${statusFile}`);
  process.exit(0);
}

const now = () => new Date().toISOString();
const log = (message) => console.log(`${now()} [restart-once] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const status = { ...(readJson(statusFile) ?? { schema: 1, id, chat, services, approval, created_at: now(), attempts: 0 }) };
function setState(state, extra = {}) {
  Object.assign(status, extra, { state, pid: process.pid, updated_at: now() });
  writeJsonAtomic(statusFile, status);
  log(`${state}${extra.detail ? `: ${extra.detail}` : ''}`);
}
function notice(kind, startedAt) {
  try { writeNotice({ dataDir, id, chat, kind, startedAt }); }
  catch (error) { log(`could not save the ${kind} notice: ${error.message}`); }
}

// One wrapper at a time on this host, across all job ids. Linking a complete file
// into place means a reader never sees a lock without its owner's pid.
function takeLock() {
  const mine = `${lockFile}.${process.pid}`;
  fs.writeFileSync(mine, `${process.pid}\n`, { mode: 0o600 });
  try {
    for (let tries = 0; tries < 2; tries += 1) {
      try { fs.linkSync(mine, lockFile); return true; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number.parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
        let command = '';
        if (owner > 0 && alive(owner)) try { command = execFileSync('ps', ['-p', String(owner), '-o', 'command='], { encoding: 'utf8' }); } catch { /* it just exited */ }
        if (command.includes('restart-once.mjs')) return false;
        fs.rmSync(lockFile, { force: true });
      }
    }
    return false;
  } finally { fs.rmSync(mine, { force: true }); }
}
if (!takeLock()) {
  console.error('[restart-once] another restart job is running; not starting a second one');
  process.exit(3);
}
process.on('exit', () => {
  try { if (Number.parseInt(fs.readFileSync(lockFile, 'utf8'), 10) === process.pid) fs.rmSync(lockFile); } catch { /* already gone */ }
});

/** Read-only: is this service now a different live process than before the restart? */
function replaced(service, entry) {
  if (!entry || entry.wrong_release) return false;
  if (['ready', 'skipped'].includes(entry.state)) return true;
  if (!Number.isInteger(entry.old_pid)) return false;
  let pid = null;
  try { pid = Number.parseInt(fs.readFileSync(path.join(dataDir, 'run', `${service}.pid`), 'utf8'), 10); } catch { return false; }
  return pid > 0 && pid !== entry.old_pid && alive(pid);
}

/** From here on nothing is ever signaled: health probes and file reads only. */
async function settle(resultFile) {
  let result = readJson(resultFile);
  // After a wrapper crash its restart.mjs may still be running. Let it finish.
  while (result && result.phase !== 'finished' && result.pid > 0 && alive(result.pid)
    && spawnSync('ps', ['-p', String(result.pid), '-o', 'command='], { encoding: 'utf8' }).stdout.includes('restart.mjs')) {
    await sleep(500);
    result = readJson(resultFile);
  }
  const startedAt = result?.effect_at ?? null;
  if (!startedAt) {
    // restart.mjs records its first effect before causing it, so there was none.
    notice('not_run', now());
    setState('failed', { detail: 'the restart did not run and nothing was signaled; read the log before starting a new job' });
    return 1;
  }
  setState('readiness_pending', { effect_at: startedAt, result, detail: 'probing health, read-only; this job will not restart anything again' });
  const deadline = Date.now() + recoveryMs;
  let healthy = false;
  for (let first = true; first || Date.now() < deadline; first = false) {
    const code = spawnSync(process.execPath, [restartScript, '--health-check'], { stdio: 'inherit' }).status;
    healthy = code === 0;
    if (healthy && services.every((service) => replaced(service, result.services?.[service]))) {
      const verifiedAt = now();
      notice('recovered', startedAt);
      setState('recovered', { verified_at: verifiedAt, detail: 'every target was replaced and health is verified' });
      fs.writeFileSync(doneFile, `${verifiedAt} verified healthy\n`, { mode: 0o600 });
      return 0;
    }
    // Healthy, but some target was never replaced: waiting cannot change that.
    const stuck = services.some((service) => {
      const entry = result.services?.[service];
      return !entry || entry.wrong_release || ['gated', 'not_attempted', 'not_running'].includes(entry.state);
    });
    if (healthy && stuck) break;
    if (!healthy) notice('down', startedAt);
    await sleep(Math.min(probeMs, Math.max(0, deadline - Date.now())));
  }
  const missing = services.filter((service) => !replaced(service, result.services?.[service]));
  notice(healthy ? 'partial' : 'unrecovered', startedAt);
  setState(healthy ? 'unknown' : 'failed', {
    detail: healthy ? `Veneer is healthy, but these were not confirmed replaced: ${missing.join(', ')}` : 'health was not verified within the time limit',
  });
  return 1;
}

async function run() {
  if (fs.existsSync(attemptedFile)) {
    log('this job already attempted its restart; only checking health');
    const attempt = readJson(attemptedFile);
    return settle(attempt?.result_file ?? '');
  }
  setState('waiting', { detail: `approved by: ${approval}` });
  if (delayMs) await sleep(delayMs);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const attempt = status.attempts + 1;
    const runId = `${id}-${attempt}`;
    const resultFile = path.join(jobDir, `result-${attempt}.json`);
    fs.rmSync(resultFile, { force: true });
    writeJsonAtomic(attemptedFile, { run_id: runId, result_file: resultFile, at: now() });
    setState('restarting', { attempts: attempt, detail: `try ${attempt}` });
    const child = spawnSync(process.execPath, [
      restartScript, '--maintenance-approved', ...(args.includes('--allow-active-turns') ? ['--allow-active-turns'] : []),
      `--result=${resultFile}`, `--run-id=${runId}`, `--notice-chat=${chat}`, `--notice-id=${id}`, ...services,
    ], { stdio: 'inherit' });
    const code = child.status; // null when it was killed by a signal
    const result = readJson(resultFile);
    const outcome = interpretResult({ code, result, runId });
    log(`restart.mjs exit ${code ?? `signal ${child.signal}`}; outcome ${outcome}`);
    status.last_exit_code = code;
    if (outcome !== 'gated') return settle(resultFile);
    fs.rmSync(attemptedFile, { force: true });
    if (Date.now() + retryMs > deadline) {
      notice('not_run', now());
      setState('failed', { detail: 'no idle moment before the wait ended; nothing was signaled and nothing was forced' });
      return 1;
    }
    setState('waiting', { detail: 'refused before anything was signaled; will try again' });
    await sleep(retryMs);
  }
}

run().then((code) => process.exit(code), (error) => {
  log(`stopped: ${error.stack ?? error.message}`);
  // `attempted` stays, so a rerun can only probe.
  try { setState('unknown', { detail: error.message }); } catch { /* the log has it */ }
  process.exit(1);
});
