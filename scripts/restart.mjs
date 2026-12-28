#!/usr/bin/env node
// Restart Veneer Pro services on any platform.
//
// Each service writes DATA_DIR/run/<service>.pid at boot and drains on SIGTERM:
// it stops accepting connections, lets in-flight requests finish, releases its
// agent children and SQLite handle, then exits 0. Its supervisor — systemd
// `Restart=always` on Linux, launchd `KeepAlive` on macOS — respawns it.
//
// Signalling the pid is what makes this identical on both platforms; `systemctl`
// is Linux-only. Nothing here is GNU- or shell-specific.
//
// The browser manager is the exception: it keeps no pid file, so it is bounced
// through its own supervisor (launchd) and skipped where it is not installed.
//
//   node scripts/restart.mjs                  # all services
//   node scripts/restart.mjs veneer-pro-runner
//   npm run restart -- veneer-pro-runner
//
// Release mode (plists that launch DATA_DIR/releases/active/<service>, see
// scripts/releases.mjs): an approved restart snapshots the current build (or
// uses --release=<id>, e.g. the recorded previous release to roll back) and
// moves each service's active pointer immediately before restarting that same
// service. Nothing else moves a pointer, so a crash respawns the approved bytes.
//
// Outcomes (scripts/restart-outcome.mjs, docs/restart-outcomes.md). Exit codes:
//   0  ready              every target answered its health check, and so did Veneer
//   10 gated              refused before anything was signaled; safe to try again
//   11 readiness pending  signaled; the replacement is alive but not healthy yet
//   12 partial/unknown    some targets untouched or an effect is uncertain
// Never repeat a run that ended 11, 12, 1 or by a signal: probe with --health-check.
// Use scripts/restart-once.mjs instead of writing a waiter by hand.

import fs from 'node:fs';
import { inspectTunnel, inspectPublicEdge } from './tunnel-health.mjs';
import { assertRunnerRestartSafe } from './restart-safety.mjs';
import { activateRelease, activeEntry, activeRelease, assertNoLiveCall, CALL_SERVICE, launchdEntry, readRelease, releaseServicesIn, SERVICE_LABEL, snapshotRelease, verifyRelease } from './releases.mjs';
import { EXIT_CODE, overallOutcome, writeJsonAtomic } from './restart-outcome.mjs';
import { ID_PATTERN, writeNotice } from './restart-notices.mjs';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICES = ['veneer-pro', 'veneer-pro-runner', 'veneer-pro-app-runner', 'veneer-pro-term', CALL_SERVICE];
// Supervisor-restarted services: no pid file, no drain contract, so `launchctl
// kickstart -k` does the whole job. A host without the job loaded is fine.
const LAUNCHD_SERVICES = { 'veneer-browser-manager': 'com.veneer.browser-manager' };
const ALL_SERVICES = [...SERVICES, ...Object.keys(LAUNCHD_SERVICES)];
const REQUIRED_NODE_MAJOR = 24;
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptsDir, '..');
const serverPackage = path.join(appRoot, 'server', 'package.json');
// How long to wait for the old process to exit, then for the supervisor to
// bring a new one up. The drain itself is bounded at 10s inside the service.
const timeoutMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
const EXIT_TIMEOUT_MS = timeoutMs('VP_RESTART_EXIT_TIMEOUT_MS', 20_000);
const RESPAWN_TIMEOUT_MS = timeoutMs('VP_RESTART_RESPAWN_TIMEOUT_MS', 30_000);
// A live replacement that is not answering yet is usually still starting: it runs
// migrations before it listens or writes its pid file, which took over 90s on
// 2026-12-22. Give it longer before calling its readiness pending.
const READY_TIMEOUT_MS = timeoutMs('VP_RESTART_READY_TIMEOUT_MS', 180_000);

const envFile = process.env.VP_ENV_FILE || path.join(os.homedir(), '.config', 'veneer-pro', 'env');

function valueFromEnvFile(name) {
  try {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const match = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`).exec(line);
      if (match) return match[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    /* no env file: fall through to the default */
  }
  return null;
}

const rawDataDir =
  process.env.DATA_DIR || valueFromEnvFile('DATA_DIR') || path.join(os.homedir(), '.local', 'share', 'veneer-pro');
const dataDir = rawDataDir.startsWith('~') ? path.join(os.homedir(), rawDataDir.slice(1)) : rawDataDir;

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const healthOnly = args.includes('--health-check');
const allowActive = args.includes('--allow-active-turns');
const maintenanceApproved = args.includes('--maintenance-approved');
const maintenanceAction = args.includes('--stop') ? 'stop' : args.includes('--start') ? 'start' : null;
if (args.includes('--stop') && args.includes('--start')) throw new Error('Choose --stop or --start, not both');
const releaseArg = args.find((arg) => arg.startsWith('--release='))?.slice('--release='.length) ?? null;
const optionValue = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) || null;
const resultFile = path.resolve(optionValue('--result') ?? path.join(dataDir, 'run', 'restart-last.json'));
const runId = optionValue('--run-id') ?? crypto.randomUUID();
const noticeChat = optionValue('--notice-chat');
const noticeId = optionValue('--notice-id') ?? runId;
if (noticeChat && (!ID_PATTERN.test(noticeChat) || !ID_PATTERN.test(noticeId))) {
  console.error('--notice-chat and --notice-id take letters, digits, dashes and underscores');
  process.exit(2);
}
const requested = args.filter((arg) => !['--check', '--health-check', '--allow-active-turns', '--maintenance-approved', '--stop', '--start'].includes(arg) && !/^--(?:release|result|run-id|notice-chat|notice-id)=/.test(arg));
const unknown = requested.filter((name) => !ALL_SERVICES.includes(name));
if (unknown.length) {
  console.error(`unknown service(s): ${unknown.join(', ')}`);
  console.error(`known services: ${ALL_SERVICES.join(', ')}`);
  process.exit(2);
}
const targets = requested.length ? [...new Set(requested)] : ALL_SERVICES;

// The machine-readable record of this run. It is on disk before the first effect,
// so a run that dies halfway reads as unfinished with an effect, never as gated.
const record = {
  schema: 1, run_id: runId, pid: process.pid, phase: 'checking', started_at: new Date().toISOString(),
  effect_at: null, finished_at: null, outcome: null, exit_code: null, targets, services: {}, health: null,
};
const saveRecord = () => writeJsonAtomic(resultFile, record);

/** Call immediately before the first signal, pointer move or supervisor kick. */
function beforeEffect(service, oldPid = null) {
  record.services[service] = { state: 'in_progress', old_pid: oldPid };
  if (record.effect_at) { saveRecord(); return; }
  record.effect_at = new Date().toISOString();
  record.phase = 'restarting';
  try { saveRecord(); } catch (error) {
    record.effect_at = null;
    record.phase = 'checking';
    throw new Error(`cannot record the restart before starting it: ${error.message}`);
  }
  notify('starting');
}

function notify(kind) {
  if (!noticeChat || !record.effect_at) return;
  try { writeNotice({ dataDir, id: noticeId, chat: noticeChat, kind, startedAt: record.effect_at }); }
  catch (error) { console.error(`[restart] could not save the ${kind} notice: ${error.message}`); }
}

function finish(healthy = null) {
  for (const service of targets) record.services[service] ??= { state: 'not_attempted', detail: 'left running as it was' };
  const outcome = overallOutcome({ services: record.services, effectAt: record.effect_at, healthy });
  Object.assign(record, { phase: 'finished', finished_at: new Date().toISOString(), health: healthy === null ? 'not_checked' : healthy ? 'healthy' : 'failed', outcome, exit_code: EXIT_CODE[outcome] });
  notify(outcome === 'ready' ? 'recovered' : healthy === true ? 'partial' : 'down');
  try { saveRecord(); } catch (error) { console.error(`[restart] could not save the result: ${error.message}`); }
  for (const [service, { state, detail }] of Object.entries(record.services)) console.log(`[restart] ${service}: ${state.replaceAll('_', ' ')}${detail ? ` (${detail})` : ''}`);
  console.log(`[restart] RESULT ${JSON.stringify(record)}`);
  process.exit(record.exit_code);
}

const pidFile = (service) => path.join(dataDir, 'run', `${service}.pid`);

function launchdNodePath() {
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.veneer.pro.plist');
  try {
    const entry = launchdEntry('com.veneer.pro');
    const guarded = fs.readFileSync(plist, 'utf8').includes('<key>VeneerOriginalProgramArguments</key>');
    return execFileSync('/usr/bin/plutil', ['-extract', guarded && entry ? 'VeneerOriginalProgramArguments.0' : 'ProgramArguments.0', 'raw', '-o', '-', plist], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function systemdNodePath() {
  const unitFiles = [
    path.join(os.homedir(), '.config', 'systemd', 'user', 'veneer-pro.service'),
    path.join(appRoot, 'deploy', 'systemd', 'veneer-pro.service'),
  ];
  for (const file of unitFiles) {
    try {
      const match = /^ExecStart=(?:"([^"]+)"|(\S+))/m.exec(fs.readFileSync(file, 'utf8'));
      if (match) return match[1] || match[2];
    } catch {
      /* try the next unit file */
    }
  }
  return null;
}

function serviceNodePath() {
  if (process.env.VP_SERVICE_NODE?.trim()) return process.env.VP_SERVICE_NODE.trim();
  if (process.platform === 'darwin') return launchdNodePath() || process.execPath;
  if (process.platform === 'linux') return systemdNodePath() || process.execPath;
  return process.execPath;
}

function checkServiceRuntime() {
  const node = serviceNodePath();
  const code = `
    const { createRequire } = require('node:module');
    const major = Number(process.versions.node.split('.')[0]);
    if (major !== ${REQUIRED_NODE_MAJOR}) {
      throw new Error('Node ${REQUIRED_NODE_MAJOR} is required; found ' + process.version);
    }
    const load = createRequire(${JSON.stringify(serverPackage)});
    const Database = load('better-sqlite3');
    const db = new Database(':memory:');
    db.prepare('select 1').get();
    db.close();
    load('node-pty');
    process.stdout.write(process.version + ' ABI ' + process.versions.modules);
  `;
  try {
    const version = execFileSync(node, ['-e', code], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    console.log(`[restart] preflight: ${node} ${version}; native modules load`);
    return true;
  } catch (error) {
    const detail = String(error.stderr || error.message || error).trim().split('\n').slice(0, 8).join('\n');
    console.error(`[restart] blocked: the configured service runtime failed its preflight (${node})`);
    if (detail) console.error(detail);
    return false;
  }
}

function readPid(service) {
  try {
    const pid = Number.parseInt(fs.readFileSync(pidFile(service), 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Absolute entry script per service, used to verify that a pid actually IS the
// service before signalling it. A pid file can go stale while the real process
// lives on (seen 2026-08-13: a doomed manual start overwrote run/veneer-pro.pid,
// so ship restarts signalled nothing and the old web kept serving old code).
const checkoutEntries = {
  'veneer-pro': path.join(appRoot, 'server', 'dist', 'index.js'),
  'veneer-pro-runner': path.join(appRoot, 'server', 'dist', 'runner', 'index.js'),
  'veneer-pro-app-runner': path.join(appRoot, 'server', 'dist', 'appRunner', 'index.js'),
  'veneer-pro-term': path.join(appRoot, 'server', 'dist', 'terminalService', 'index.js'),
  [CALL_SERVICE]: path.join(appRoot, 'server', 'dist', 'callHud', 'service', 'index.js'),
};
// A service runs either the checkout build or its release pointer.
const serviceEntries = Object.fromEntries(
  Object.entries(checkoutEntries).map(([service, entry]) => [service, [entry, activeEntry(dataDir, service)]]),
);
const runsEntry = (service, command) => serviceEntries[service].some((entry) => command.includes(entry));

function pidCommand(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

function findServicePid(service, exclude = null) {
  const entry = serviceEntries[service];
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n');
    for (const row of rows) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(row);
      if (!match) continue;
      const pid = Number(match[1]);
      // Require a node invocation of the entry script, so a stray editor or
      // tail holding the path in its arguments is never signalled.
      if (pid === process.pid || pid === exclude || !entry.some((e) => match[2].includes(e)) || !/\bnode(\d*|\.exe)?\b/.test(match[2])) continue;
      return pid;
    }
  } catch {
    /* ps unavailable: caller falls back to the pid file alone */
  }
  return null;
}

/**
 * The pid to signal: the pid file when it points at a live process running this
 * service's entry script, otherwise the live process found by command line.
 * Returns null only when no live instance exists at all.
 */
function livePid(service) {
  const filed = readPid(service);
  if (filed !== null && isRunning(filed)) {
    const command = pidCommand(filed);
    // A pid we cannot inspect is assumed valid — EPERM etc. should not turn a
    // working restart into a manual hunt.
    if (command === null || runsEntry(service, command)) return filed;
    console.error(`[restart] ${service}: pid file ${filed} is a different program (${command}); ignoring it`);
  }
  const discovered = findServicePid(service);
  if (discovered !== null && discovered !== filed) {
    console.log(`[restart] ${service}: found live process ${discovered} by command line (pid file said ${filed ?? 'nothing'})`);
  }
  return discovered;
}

function startMissingLinuxService(service) {
  if (process.platform !== 'linux') return false;
  const unit = `${service}.service`;
  const unitFile = path.join(os.homedir(), '.config', 'systemd', 'user', unit);
  if (!fs.existsSync(unitFile)) return false;
  try {
    // An update can introduce a service before the installed unit set knows
    // about it. Enable that new unit before the normal restart.
    execFileSync('systemctl', ['--user', 'enable', '--now', unit], { stdio: 'inherit' });
    return true;
  } catch (err) {
    console.error(`[restart] ${service}: could not enable its new service unit: ${err.message}`);
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(200);
  }
  return predicate();
}

const ports = {
  'veneer-pro': Number(process.env.PORT || valueFromEnvFile('PORT') || 3100),
  'veneer-pro-runner': Number(process.env.VP_RUNNER_PORT || valueFromEnvFile('VP_RUNNER_PORT') || 3101),
  'veneer-pro-app-runner': Number(process.env.VP_APP_RUNNER_PORT || valueFromEnvFile('VP_APP_RUNNER_PORT') || 3102),
  'veneer-pro-term': Number(process.env.VP_TERM_PORT || valueFromEnvFile('VP_TERM_PORT') || 3103),
  [CALL_SERVICE]: Number(process.env.VP_CALL_PORT || valueFromEnvFile('VP_CALL_PORT') || 3104),
  'veneer-browser-manager': Number(
    process.env.VENEER_BROWSER_MANAGER_PORT || valueFromEnvFile('VENEER_BROWSER_MANAGER_PORT') || 7300,
  ),
};

async function isHealthy(service) {
  const port = ports[service];
  const appRunner = service === 'veneer-pro-app-runner';
  if (service in LAUNCHD_SERVICES) {
    try {
      // The manager keeps a plain loopback listener beside the TLS one purely so
      // local callers like this have something to ask without pinning a root.
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      return response.ok;
    } catch {
      return false;
    }
  }
  try {
    const response = await fetch(
      appRunner ? `http://127.0.0.1:${port}/rpc/statuses` : `http://127.0.0.1:${port}/healthz`,
      {
        method: appRunner ? 'POST' : 'GET',
        headers: appRunner ? { 'content-type': 'application/json' } : undefined,
        body: appRunner
          ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'statuses', params: {} })
          : undefined,
        signal: AbortSignal.timeout(1_000),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

// launchd owns this one end to end: there is no pid file to drain and no port
// to signal, so the kick is the restart. Not being installed is not a failure —
// a checkout without the browser manager set up still restarts everything else.
async function restartLaunchdService(service) {
  const label = LAUNCHD_SERVICES[service];
  if (process.platform !== 'darwin') return { state: 'skipped', detail: 'only launchd runs this service' };
  const target = `gui/${process.getuid()}/${label}`;
  try {
    execFileSync('/bin/launchctl', ['print', target], { stdio: 'ignore' });
  } catch {
    return { state: 'skipped', detail: `${label} is not loaded` };
  }
  beforeEffect(service);
  try {
    execFileSync('/bin/launchctl', ['kickstart', '-k', target], { stdio: 'inherit' });
  } catch (err) {
    return { state: 'unknown', detail: `could not kickstart ${label}: ${err.message}` };
  }
  if (!(await waitFor(() => isHealthy(service), RESPAWN_TIMEOUT_MS))) {
    return { state: 'readiness_pending', detail: `did not answer /health within ${RESPAWN_TIMEOUT_MS}ms` };
  }
  return { state: 'ready' };
}

/** The shared turn gate, plus the live-call gate for the one service whose restart would cut a transcript. */
function assertSafe(services) {
  assertRunnerRestartSafe({ targets: services, dataDir, serverPackage, allowActive, maintenanceApproved });
  // Not covered by --allow-active-turns: approval to interrupt chats is not approval to cut a phone transcript.
  if (services.includes(CALL_SERVICE)) assertNoLiveCall({ dataDir, serverPackage });
}

/** Restart one service and say what is known about it now. Never throws after an effect. */
async function restart(service) {
  try { assertSafe([service]); }
  catch (error) { return { state: 'gated', detail: error.message }; }
  if (service in LAUNCHD_SERVICES) return restartLaunchdService(service);
  const oldPid = livePid(service);
  if (service === CALL_SERVICE && oldPid === null && readPid(service) === null && launchdEntry(SERVICE_LABEL[service]) === null) {
    return { state: 'skipped', detail: `${SERVICE_LABEL[service]} is not installed (installer/install-darwin.mjs --call-service-only)` };
  }
  if (releaseMode.has(service) && !releaseServicesIn(dataDir, release.id, [service]).length) {
    return { state: 'skipped', detail: `release ${release.id} predates this service; left running as it was` };
  }
  if (oldPid === null && readPid(service) === null && process.platform !== 'linux') {
    return { state: 'not_running', detail: `no pid file at ${pidFile(service)} and no live process` };
  }
  if (releaseMode.has(service)) {
    // Move this service's pointer only now, right before its own restart, so a
    // refused or skipped service never respawns onto a release nobody restarted.
    beforeEffect(service, oldPid);
    try {
      const [change] = activateRelease({ dataDir, id: release.id, services: [service], maintenanceApproved, reason: `restart.mjs ${args.join(' ')}` });
      console.log(`[restart] ${service}: active release ${change.to}${change.changed ? ` (was ${change.from ?? 'none'})` : ' (unchanged)'}`);
      if (change.changed && change.from) console.log(`[restart] ${service}: roll back with: npm run restart -- --maintenance-approved --release=${change.from} ${service}`);
    } catch (error) {
      return { state: 'unknown', detail: `release activation failed, not signaled: ${error.message}` };
    }
  }
  if (oldPid === null) {
    const filed = readPid(service);
    beforeEffect(service, oldPid);
    if (startMissingLinuxService(service)) console.log(`[restart] ${service}: enabled its new service unit`);
    else if (filed === null) return { state: 'not_running', detail: `no pid file at ${pidFile(service)} and no live process` };
    else console.error(`[restart] ${service}: stale pid ${filed} and no live process; waiting for the supervisor instead`);
  } else {
    beforeEffect(service, oldPid);
    console.log(`[restart] ${service}: draining pid ${oldPid}`);
    try {
      process.kill(oldPid, 'SIGTERM');
    } catch (err) {
      // ESRCH: it exited by itself, so its supervisor is already replacing it.
      if (err.code !== 'ESRCH') return { state: 'unknown', old_pid: oldPid, detail: `could not signal ${oldPid}: ${err.message}` };
    }
    if (!(await waitFor(() => !isRunning(oldPid), EXIT_TIMEOUT_MS))) {
      return { state: 'unknown', old_pid: oldPid, detail: `signaled, but pid ${oldPid} is still alive after ${EXIT_TIMEOUT_MS}ms` };
    }
  }

  // A replacement writes its pid file only once it is about to listen, so a slow
  // start has no pid file yet. Look for the process itself as well.
  let lastScan = 0;
  const replacement = () => {
    const filed = readPid(service);
    if (filed !== null && filed !== oldPid && isRunning(filed)) return filed;
    if (Date.now() - lastScan < 1_000) return null;
    lastScan = Date.now();
    return findServicePid(service, oldPid);
  };
  const healthyNow = async () => {
    const filed = readPid(service);
    return filed !== null && filed !== oldPid && isRunning(filed) && (await isHealthy(service));
  };
  let pid = null;
  await waitFor(() => (pid = replacement()) !== null, RESPAWN_TIMEOUT_MS);
  if (pid === null) {
    return { state: 'unknown', old_pid: oldPid, detail: `signaled, and no replacement process appeared within ${RESPAWN_TIMEOUT_MS}ms; check the supervisor and the service log` };
  }
  console.log(`[restart] ${service}: replacement pid ${pid} is running; waiting for it to answer`);
  if (!(await waitFor(healthyNow, READY_TIMEOUT_MS))) {
    lastScan = 0;
    pid = replacement();
    return pid === null
      ? { state: 'unknown', old_pid: oldPid, detail: 'the replacement started and is gone again; check the service log' }
      : { state: 'readiness_pending', old_pid: oldPid, pid, detail: `pid ${pid} is running but not healthy after ${READY_TIMEOUT_MS}ms` };
  }
  pid = readPid(service);
  if (releaseMode.has(service) && ports[service] && ['veneer-pro', 'veneer-pro-runner'].includes(service)) {
    let running = null;
    try { running = (await (await fetch(`http://127.0.0.1:${ports[service]}/healthz`, { signal: AbortSignal.timeout(2_000) })).json()).release ?? null; } catch { /* reported below */ }
    if (running !== release.id) {
      return { state: 'unknown', old_pid: oldPid, pid, wrong_release: true, detail: `healthy, but it reports release ${running ?? 'none'} instead of ${release.id}` };
    }
  }
  return { state: 'ready', old_pid: oldPid, pid, detail: `pid ${pid}${releaseMode.has(service) ? ` on release ${release.id}` : ''}` };
}

/**
 * Codex holds a per-thread writer lock in whichever process loaded the thread and
 * rewrites config.toml in its CODEX_HOME. A desktop Codex (the ChatGPT app) that
 * was launched from an agent shell inherits Veneer's CODEX_HOME — `open` forwards
 * the caller's environment — and then locks Veneer's threads and injects its
 * desktop plugins and MCP servers into every Veneer turn. Warn, do not block:
 * the adapter forks a locked thread, but the user should relaunch the app.
 */
function warnForeignCodexHome() {
  if (process.platform !== 'darwin') return;
  const serviceHome = process.env.VP_SERVICE_HOME || path.join(os.homedir(), 'veneer-pro-home');
  let listing = '';
  try {
    listing = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  } catch {
    return;
  }
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.*ChatGPT\.app\/Contents\/MacOS\/ChatGPT.*)$/.exec(line);
    if (!match) continue;
    let env = '';
    try {
      env = execFileSync('ps', ['eww', '-o', 'command=', '-p', match[1]], { encoding: 'utf8' });
    } catch {
      continue;
    }
    const home = /(?:^|\s)CODEX_HOME=(\S+)/.exec(env)?.[1];
    if (home && home.startsWith(serviceHome)) {
      console.warn(`[restart] warning: ChatGPT.app (pid ${match[1]}) is running with Veneer's CODEX_HOME (${home}).`);
      console.warn('[restart]   It will hold writer locks on Veneer\'s Codex threads and rewrite the shared config.toml.');
      console.warn('[restart]   Quit it and reopen it from the Dock or Finder, never from an agent shell.');
    }
  }
}

async function verifyConnectivity() {
  const prefix = '[health]';
  const edgeUrl = process.env.VP_BOOT_PROBE_URL || valueFromEnvFile('VP_BOOT_PROBE_URL');
  const tunnelExpected = !!edgeUrl || fs.existsSync(path.join(os.homedir(), '.config', 'veneer-pro', 'cloudflared-token'));
  const checks = [
    ['local web and runner', async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${ports['veneer-pro']}/healthz`, {signal: AbortSignal.timeout(3000)});
        const body = await response.json();
        if (!response.ok || body.ok !== true || body.web !== 'healthy' || body.runner !== 'healthy') throw new Error('web or runner unavailable');
        return 'healthy';
      } catch { throw new Error('web or runner unavailable; inspect the local service logs'); }
    }],
    ...(tunnelExpected ? [['Veneer tunnel', () => inspectTunnel(path.join(os.homedir(), 'Library', 'Logs', 'veneer-pro', 'veneer-pro-cloudflared.log'))]] : []),
    ...(edgeUrl ? [['public front door', () => inspectPublicEdge(edgeUrl)]] : []),
  ];
  const results = await Promise.all(checks.map(async ([name, run]) => {
    try { console.log(`${prefix} ${name}: ${await run()}`); return true; }
    catch (error) { console.error(`${prefix} ${name}: FAILED — ${error.message}`); return false; }
  }));
  if (!tunnelExpected) console.log(`${prefix} tunnel: not configured; public recovery unverified`);
  if (!edgeUrl) console.log(`${prefix} public front door: VP_BOOT_PROBE_URL unset; unverified`);
  console.log(`${prefix} These checks do not prove authenticated end-to-end chat delivery.`);
  return results.every(Boolean);
}

if (healthOnly) process.exit(await verifyConnectivity() ? 0 : 1);
// Storage maintenance must keep supervisors stopped while files are copied.
// These actions preserve the installed executable/release; they never snapshot
// the checkout or activate pending application changes.
if (maintenanceAction) {
  if (process.platform !== 'darwin' || releaseArg || checkOnly) {
    console.error('[maintenance] --stop/--start requires macOS and cannot select a release or --check');
    process.exit(2);
  }
  try { assertSafe(targets); }
  catch (error) { console.error(`[maintenance] blocked: ${error.message}`); process.exit(1); }
  for (const service of targets) {
    const label = SERVICE_LABEL[service] || LAUNCHD_SERVICES[service];
    if (!label) throw new Error(`No supervisor label for ${service}`);
    const target = `gui/${process.getuid()}/${label}`;
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    if (service === CALL_SERVICE && !fs.existsSync(plist)) { console.log(`[maintenance] ${service}: not installed; skipped`); continue; }
    let loaded = true;
    try { execFileSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }); }
    catch { loaded = false; }
    const oldPid = SERVICES.includes(service) ? livePid(service) : null;
    if (maintenanceAction === 'stop' && loaded) {
      execFileSync('/bin/launchctl', ['bootout', target], { stdio: 'inherit' });
      if (oldPid && !(await waitFor(() => !isRunning(oldPid), EXIT_TIMEOUT_MS))) {
        throw new Error(`${service} has not stopped; do not move its data`);
      }
    } else if (maintenanceAction === 'start' && !loaded) {
      execFileSync('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist], { stdio: 'inherit' });
    }
    console.log(`[maintenance] ${service}: ${maintenanceAction === 'stop' ? 'supervisor stopped' : 'installed supervisor loaded'}; release unchanged`);
  }
  process.exit(0);
}
// Which bytes each target respawns from. Checkout-mode plists load the build in
// place, so any later npm run build is deployed by the next crash; say so loudly.
const releaseMode = new Set();
for (const service of targets) {
  if (!SERVICE_LABEL[service] || process.platform !== 'darwin') continue;
  const entry = launchdEntry(SERVICE_LABEL[service]);
  if (entry === activeEntry(dataDir, service)) releaseMode.add(service);
  else if (entry === checkoutEntries[service]) console.warn(`[restart] WARNING ${service}: its plist launches the checkout build in place; a crash after any rebuild deploys that build unapproved. Install release-mode plists in an approved window (installer --activate-release).`);
}
if (releaseArg && !releaseMode.size) {
  console.error('[restart] --release=<id> needs targets whose plists launch a release pointer; none of the requested services do');
  process.exit(2);
}
if (!checkServiceRuntime()) process.exit(1);
warnForeignCodexHome();
if (checkOnly) {
  for (const service of releaseMode) console.log(`[restart] ${service}: release mode, active ${activeRelease(dataDir, service) ?? 'none'}`);
  process.exit(0);
}

// On disk from the start, so a watcher can tell a live run from a dead one.
saveRecord();

// Check the entire plan before restarting even the web service. Recheck
// each service immediately before signaling it, since new work can arrive meanwhile.
try { assertSafe(targets); }
catch (error) {
  console.error(`[restart] blocked: ${error.message}`);
  for (const service of targets) record.services[service] = { state: 'gated', detail: 'refused before anything was signaled' };
  finish();
}
// The release to activate: a named one (rollback) or a fresh snapshot of the
// current build. Snapshotting activates nothing; pointers move per service below.
let release = null;
if (releaseMode.size) {
  try {
    release = releaseArg ? { id: releaseArg, meta: verifyRelease(dataDir, releaseArg) } : snapshotRelease({ appRoot, dataDir });
    readRelease(dataDir, release.id);
    console.log(`[restart] release ${release.id}${release.reused ? ' (existing snapshot)' : ''} verified; git ${release.meta.git_sha ?? 'none'}${release.meta.git_dirty ? ' with uncommitted changes' : ''}`);
  } catch (error) {
    console.error(`[restart] blocked: no verified release to activate: ${error.message}`);
    process.exit(1);
  }
}

// Stop at the first service that is not ready. Restarting the runner behind a web
// that will not come up would only widen the outage, so the rest stay as they are
// and are reported as not attempted.
for (const service of targets) {
  try { record.services[service] = await restart(service); }
  catch (error) { record.services[service] = { ...record.services[service], state: record.effect_at ? 'unknown' : 'gated', detail: error.message }; }
  const { state, detail } = record.services[service];
  if (state === 'ready' || state === 'skipped') continue;
  console.error(`[restart] ${service}: ${state.replaceAll('_', ' ')}: ${detail}`);
  break;
}
// Nothing was touched: there is no deployment to verify.
if (!record.effect_at && Object.values(record.services).some((s) => s.state === 'gated')) finish();
finish(await verifyConnectivity());
