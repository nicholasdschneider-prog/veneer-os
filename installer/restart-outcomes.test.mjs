// Runs the real restart scripts against fake services: a copied scripts folder,
// a temporary DATA_DIR and HOME, and spare ports. Nothing here can see or signal
// a production service, because services are matched by this copy's own paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { EXIT_CODE, interpretResult, overallOutcome } from '../scripts/restart-outcome.mjs';
import { duration, noticeText } from '../scripts/restart-notices.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = 'veneer-pro';
const RUNNER = 'veneer-pro-runner';
const ENTRY = { [WEB]: 'server/dist/index.js', [RUNNER]: 'server/dist/runner/index.js' };
const FAKE = `
import fs from 'node:fs'; import http from 'node:http';
const [,, name, port, root] = process.argv;
const control = () => JSON.parse(fs.readFileSync(root + '/control/' + name + '.json', 'utf8'));
fs.appendFileSync(root + '/starts.log', name + '\\n');
process.on('SIGTERM', () => { fs.appendFileSync(root + '/signals.log', name + '\\n'); process.exit(0); });
const start = control();
if (start.crash) process.exit(1);
setTimeout(() => http.createServer((_q, res) => {
  const ok = control().healthy; res.statusCode = ok ? 200 : 503;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok, web: 'healthy', runner: ok ? 'healthy' : 'unavailable' }));
}).listen(Number(port), '127.0.0.1', () => fs.writeFileSync(root + '/data/run/' + name + '.pid', process.pid + '\\n')), start.slowMs || 0);
setInterval(() => {}, 1000);
`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const lines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restart-outcomes-')));
  const app = path.join(root, 'app');
  for (const dir of ['app/scripts', 'app/server/dist/runner', 'data/run', 'home', 'control']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const name of ['restart', 'restart-safety', 'restart-outcome', 'restart-notices', 'restart-once', 'releases', 'tunnel-health']) fs.copyFileSync(path.join(repo, 'scripts', `${name}.mjs`), path.join(app, 'scripts', `${name}.mjs`));
  fs.writeFileSync(path.join(app, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(app, 'server', 'package.json'), '{"type":"module"}');
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
  for (const entry of Object.values(ENTRY)) fs.writeFileSync(path.join(app, entry), FAKE);
  const Database = createRequire(path.join(repo, 'server', 'package.json'))('better-sqlite3');
  const db = new Database(path.join(root, 'data', 'veneer-pro.db'));
  db.exec('CREATE TABLE pending_turns(status TEXT)');
  const ports = { [WEB]: await freePort(), [RUNNER]: await freePort() };
  const env = {
    PATH: process.env.PATH, HOME: path.join(root, 'home'), DATA_DIR: path.join(root, 'data'), VP_ENV_FILE: path.join(root, 'no-env'),
    VP_SERVICE_NODE: process.execPath, PORT: String(ports[WEB]), VP_RUNNER_PORT: String(ports[RUNNER]),
    VP_RESTART_EXIT_TIMEOUT_MS: '5000', VP_RESTART_RESPAWN_TIMEOUT_MS: '4000', VP_RESTART_READY_TIMEOUT_MS: '1500',
  };
  let stopping = false;
  const children = {};
  const set = (name, value) => {
    const file = path.join(root, 'control', `${name}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ healthy: true, ...value }));
    fs.renameSync(`${file}.tmp`, file);
  };
  const boot = (name) => {
    if (stopping) return;
    const child = children[name] = spawn(process.execPath, [path.join(app, ENTRY[name]), name, String(ports[name]), root], { stdio: 'ignore' });
    child.on('exit', () => setTimeout(() => boot(name), 100));
  };
  const run = (script, args, extra = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(app, 'scripts', script), ...args], { env: { ...env, ...extra } });
    run.last = child;
    let out = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code, signal) => resolve({ code, signal, out }));
  });
  t.after(async () => {
    stopping = true;
    for (const child of Object.values(children)) child.kill('SIGKILL');
    await sleep(150);
    db.close(); fs.rmSync(root, { recursive: true, force: true });
  });
  for (const name of [WEB, RUNNER]) { set(name, {}); boot(name); }
  for (let i = 0; i < 100 && ![WEB, RUNNER].every((n) => fs.existsSync(path.join(root, 'data', 'run', `${n}.pid`))); i += 1) await sleep(100);
  const job = path.join(root, 'data', 'run', 'restart-jobs', 'job1');
  return {
    root, db, set, run, job,
    last: () => json(path.join(root, 'data', 'run', 'restart-last.json')),
    signals: () => lines(path.join(root, 'signals.log')),
    status: () => json(path.join(job, 'status.json')),
    has: (name) => fs.existsSync(path.join(job, name)),
    notices: () => { try { return fs.readdirSync(path.join(root, 'data', 'run', 'restart-notices')).map((n) => n.split('.')[1]).sort(); } catch { return []; } },
    notice: (kind) => json(path.join(root, 'data', 'run', 'restart-notices', `job1.${kind}.json`)),
    restart: (...args) => run('restart.mjs', ['--maintenance-approved', ...args]),
    once: (...args) => run('restart-once.mjs', ['--id=job1', '--chat=chat-1', '--approval=test', '--retry-seconds=0.3', '--probe-seconds=0.3', '--recovery-minutes=0.2', '--wait-minutes=0.02', ...args]),
  };
}

test('the overall outcome is never ready without verified health, nor gated after an effect', () => {
  const s = (...states) => Object.fromEntries(states.map((state, i) => [`s${i}`, { state }]));
  const at = '2026-12-22T14:56:37Z';
  assert.equal(overallOutcome({ services: s('ready', 'ready'), effectAt: at, healthy: true }), 'ready');
  for (const healthy of [false, null, undefined]) assert.equal(overallOutcome({ services: s('ready'), effectAt: at, healthy }), 'readiness_pending');
  assert.equal(overallOutcome({ services: s('gated', 'gated'), effectAt: null }), 'gated');
  assert.equal(overallOutcome({ services: s('ready', 'gated'), effectAt: at, healthy: true }), 'partial_unknown');
  assert.equal(overallOutcome({ services: s('readiness_pending'), effectAt: at, healthy: false }), 'readiness_pending');
  assert.equal(overallOutcome({ services: s('readiness_pending', 'not_attempted'), effectAt: at, healthy: false }), 'partial_unknown');
  assert.equal(overallOutcome({ services: s('not_running', 'not_attempted'), effectAt: null, healthy: false }), 'partial_unknown');
  assert.equal(overallOutcome({ services: s('unknown'), effectAt: at, healthy: true }), 'partial_unknown');
});

test('only a matching exit code and finished result from the same run is believed', () => {
  const gated = { run_id: 'a', phase: 'finished', outcome: 'gated', effect_at: null };
  assert.equal(interpretResult({ code: 10, result: gated, runId: 'a' }), 'gated');
  for (const bad of [
    { code: 10, result: gated, runId: 'b' }, { code: 0, result: gated, runId: 'a' }, { code: 1, result: gated, runId: 'a' },
    { code: null, result: gated, runId: 'a' }, { code: 10, result: null, runId: 'a' }, { code: 0, result: null, runId: 'a' },
    { code: 10, result: { ...gated, effect_at: 'x' }, runId: 'a' }, { code: 10, result: { ...gated, phase: 'restarting' }, runId: 'a' },
  ]) assert.equal(interpretResult(bad), 'partial_unknown');
});

test('notices state the start, end and length of the interruption in Eastern time', () => {
  assert.equal(duration('2026-12-22T14:56:37Z', '2026-12-22T14:59:14Z'), '2 min 37 sec');
  const text = noticeText({ kind: 'recovered', startedAt: '2026-12-22T14:56:37Z', at: '2026-12-22T14:59:14Z' });
  assert.match(text, /9:56:37.AM ET.*9:59:14.AM ET \(2 min 37 sec\)/);
  for (const kind of ['starting', 'down', 'unrecovered', 'recovered', 'partial', 'not_run']) assert.ok(noticeText({ kind, startedAt: '2026-12-22T14:56:37Z', at: '2026-12-22T14:59:14Z' }).length <= 240, `${kind} fits one chat line`);
});

test('a healthy restart is ready, exits 0 and says which processes replaced which', async (t) => {
  const f = await fixture(t);
  const { code, out } = await f.restart(WEB, RUNNER);
  assert.equal(code, 0, out);
  const result = f.last();
  assert.equal(result.outcome, 'ready');
  assert.equal(result.health, 'healthy');
  for (const name of [WEB, RUNNER]) assert.notEqual(result.services[name].pid, result.services[name].old_pid);
  assert.deepEqual(f.signals(), [WEB, RUNNER]);
  assert.deepEqual(JSON.parse(/RESULT (\{.*\})/.exec(out)[1]), result);
});

test('the call service is refused alone while a call is live, and skipped where it is not installed', async (t) => {
  const f = await fixture(t);
  f.db.exec(`CREATE TABLE hud_calls(state TEXT, created_ms INTEGER); INSERT INTO hud_calls VALUES('connected', ${Date.now()})`);
  const refused = await f.restart('--allow-active-turns', 'veneer-pro-call');
  assert.equal(refused.code, EXIT_CODE.gated, refused.out);
  assert.match(refused.out, /call is in progress/);
  assert.deepEqual(f.signals(), []);
  // A live call never holds back the services that do not carry it.
  assert.equal((await f.restart(WEB)).code, 0);
  f.db.exec("UPDATE hud_calls SET state='ended'");
  const all = await f.restart(WEB, 'veneer-pro-call', RUNNER);
  assert.equal(all.code, 0, all.out);
  assert.equal(f.last().services['veneer-pro-call'].state, 'skipped');
  assert.equal(f.last().services[RUNNER].state, 'ready');
});

test('gated: active turns or missing approval exit 10 and touch nothing', async (t) => {
  const f = await fixture(t);
  f.db.exec("INSERT INTO pending_turns VALUES('pending')");
  assert.equal((await f.restart(WEB, RUNNER)).code, EXIT_CODE.gated);
  assert.equal(f.last().effect_at, null);
  assert.equal((await f.run('restart.mjs', ['--allow-active-turns', WEB])).code, EXIT_CODE.gated, 'approval is still required');
  assert.deepEqual(f.signals(), []);
  assert.deepEqual(f.notices(), []);
});

test('failed health: signaled but unhealthy web is pending, and the runner is not attempted', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { healthy: false });
  const { code, out } = await f.restart(WEB, RUNNER);
  assert.equal(code, EXIT_CODE.partial_unknown, out);
  assert.equal(f.last().services[WEB].state, 'readiness_pending');
  assert.equal(f.last().health, 'failed');
  assert.equal(f.last().services[RUNNER].state, 'not_attempted');
  assert.deepEqual(f.signals(), [WEB]);
  f.set(RUNNER, { healthy: false });
  assert.equal((await f.restart(RUNNER)).code, EXIT_CODE.readiness_pending);
});

test('slow start: a live process without a pid file is pending, never "no replacement"', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { slowMs: 6000 });
  const { code, out } = await f.restart(WEB);
  assert.equal(code, EXIT_CODE.readiness_pending, out);
  assert.ok(f.last().services[WEB].pid > 0);
  assert.doesNotMatch(out, /no replacement/);
});

test('a crash after the first effect leaves an unfinished record, never a gated one', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { slowMs: 20000 });
  const pending = f.restart(WEB);
  for (let i = 0; i < 100 && !f.signals().length; i += 1) await sleep(50);
  f.run.last.kill('SIGKILL');
  const { code } = await pending;
  const result = f.last();
  assert.ok(result.effect_at);
  assert.equal(result.phase, 'restarting');
  assert.equal(interpretResult({ code, result, runId: result.run_id }), 'partial_unknown');
});

test('wrapper: a gated job retries, signals nothing, forces nothing and leaves no success marker', async (t) => {
  const f = await fixture(t);
  f.db.exec("INSERT INTO pending_turns VALUES('pending')");
  const { code } = await f.once(WEB, RUNNER);
  assert.equal(code, 1);
  assert.ok(f.status().attempts >= 2, 'it tried again');
  assert.equal(f.status().last_exit_code, 10, 'the real exit code is recorded, not that of a later command');
  assert.equal(f.status().state, 'failed');
  assert.deepEqual(f.signals(), []);
  assert.deepEqual([f.has('done'), f.has('attempted')], [false, false]);
  assert.deepEqual(f.notices(), ['not_run']);
});

test('wrapper: a gated job restarts once when turns finish, and is done only after health', async (t) => {
  const f = await fixture(t);
  f.db.exec("INSERT INTO pending_turns VALUES('pending')");
  const pending = f.once('--wait-minutes=0.5', WEB, RUNNER);
  for (let i = 0; i < 100 && !(f.has('status.json') && f.status().attempts >= 2); i += 1) await sleep(50);
  assert.equal(f.has('done'), false);
  f.db.exec('DELETE FROM pending_turns');
  const { code, out } = await pending;
  assert.equal(code, 0, out);
  assert.equal(f.status().state, 'recovered');
  assert.deepEqual(f.signals(), [WEB, RUNNER]);
  assert.equal(f.has('done'), true);
  assert.deepEqual(f.notices(), ['recovered', 'starting']);
  assert.equal((await f.once(WEB, RUNNER)).code, 0, 'a rerun is a no-op');
  assert.deepEqual(f.signals(), [WEB, RUNNER]);
});

test('wrapper: slow start beyond the limit is reported down, then recovered with true times', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { slowMs: 5000 });
  const { code, out } = await f.once(WEB);
  assert.equal(code, 0, out);
  assert.deepEqual(f.signals(), [WEB], 'never signaled twice');
  assert.deepEqual(f.notices(), ['down', 'recovered', 'starting']);
  const { started_at, at } = f.notice('recovered');
  assert.equal(started_at, f.status().effect_at);
  assert.ok(Date.parse(at) - Date.parse(started_at) >= 4500, 'the interruption includes the slow start');
  assert.equal(f.status().last_exit_code, 11);
});

test('wrapper: health that never returns is failed, with no success marker and no second signal', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { healthy: false });
  const { code } = await f.once('--recovery-minutes=0.05', WEB, RUNNER);
  assert.equal(code, 1);
  assert.equal(f.status().state, 'failed');
  assert.deepEqual([f.has('done'), f.has('attempted')], [false, true]);
  assert.deepEqual(f.notices(), ['down', 'starting', 'unrecovered']);
  assert.deepEqual(f.signals(), [WEB]);
});

test('wrapper: a partial restart is unknown even though Veneer is healthy', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { slowMs: 1000 });
  const pending = f.once(WEB, RUNNER);
  for (let i = 0; i < 200 && !f.signals().length; i += 1) await sleep(25);
  f.db.exec("INSERT INTO pending_turns VALUES('pending')"); // a turn starts while web is restarting
  const { code, out } = await pending;
  assert.equal(code, 1, out);
  assert.equal(f.status().state, 'unknown');
  assert.equal(f.status().result.services[RUNNER].state, 'gated');
  assert.match(f.status().detail, /not confirmed replaced: veneer-pro-runner/);
  assert.deepEqual([f.has('done'), f.has('attempted')], [false, true]);
  assert.ok(f.notices().includes('partial'));
  f.db.exec('DELETE FROM pending_turns');
  await f.once(WEB, RUNNER);
  assert.deepEqual(f.signals(), [WEB], 'a rerun of an uncertain job signals nothing');
});

test('wrapper: after a crash, a rerun only checks health and finishes the report', async (t) => {
  const f = await fixture(t);
  f.set(WEB, { slowMs: 3000 });
  const first = f.once(WEB);
  for (let i = 0; i < 200 && !f.signals().length; i += 1) await sleep(25);
  f.run.last.kill('SIGKILL');
  await sleep(100);
  assert.deepEqual([f.has('done'), f.has('attempted')], [false, true]);
  const { code, out } = await f.once(WEB);
  assert.equal(code, 0, out);
  assert.match(out, /only checking health/);
  assert.equal(f.status().state, 'recovered');
  assert.deepEqual(f.signals(), [WEB]);
  await first;
});

test('wrapper: a restart that cannot run is not retried or called done', async (t) => {
  const f = await fixture(t);
  const { code } = await f.run('restart-once.mjs', ['--id=job1', '--chat=chat-1', '--approval=test', WEB], { VP_SERVICE_NODE: '/usr/bin/false' });
  assert.equal(code, 1);
  assert.equal(f.status().attempts, 1);
  assert.equal(f.status().state, 'failed');
  assert.equal(f.has('done'), false);
  assert.deepEqual(f.signals(), []);
  assert.deepEqual(f.notices(), ['not_run']);
});

test('wrapper: only one restart job runs at a time, and it needs a chat and an approval', async (t) => {
  const f = await fixture(t);
  f.db.exec("INSERT INTO pending_turns VALUES('pending')");
  const first = f.once('--wait-minutes=0.5', WEB);
  for (let i = 0; i < 100 && !f.has('status.json'); i += 1) await sleep(50);
  assert.equal((await f.run('restart-once.mjs', ['--id=job2', '--chat=chat-1', '--approval=test', WEB])).code, 3);
  f.run.last = null;
  f.db.exec('DELETE FROM pending_turns');
  assert.equal((await first).code, 0);
  assert.equal((await f.run('restart-once.mjs', ['--id=job3', '--approval=test', WEB])).code, 2);
  assert.equal((await f.run('restart-once.mjs', ['--id=job3', '--chat=chat-1', WEB])).code, 2);
  assert.deepEqual(f.signals(), [WEB]);
});
