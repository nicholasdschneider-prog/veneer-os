import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installCallService } from './call-service.mjs';
import { activateRelease, activeRelease, assertNoLiveCall, releaseServicesIn, RELEASE_SERVICES, SERVICE_ENTRY, snapshotRelease } from '../scripts/releases.mjs';
import { assertReloadSafe } from './activation-guard.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPackage = path.join(repo, 'server', 'package.json');
const template = fs.readFileSync(path.join(repo, 'deploy', 'launchd', 'com.veneer.pro.call.plist'), 'utf8');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'call-service-'));
  const codeDir = path.join(root, 'app');
  for (const entry of Object.values(SERVICE_ENTRY)) { fs.mkdirSync(path.dirname(path.join(codeDir, entry)), { recursive: true }); fs.writeFileSync(path.join(codeDir, entry), '// A\n'); }
  fs.mkdirSync(path.join(codeDir, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(codeDir, 'web', 'dist', 'index.html'), 'A');
  fs.copyFileSync(serverPackage, path.join(codeDir, 'server', 'package.json'));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(codeDir, 'node_modules'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const db = new (createRequire(serverPackage)('better-sqlite3'))(path.join(dataDir, 'veneer-pro.db'));
  db.exec('CREATE TABLE pending_turns(status TEXT)');
  t.after(() => { db.close(); execFileSync('chmod', ['-R', 'u+w', root]); fs.rmSync(root, { recursive: true, force: true }); });
  const agentsDir = path.join(root, 'agents');
  const reloads = [];
  const install = (extra = {}) => installCallService({
    render: () => template, codeDir, agentsDir, logDir: path.join(root, 'logs'), dataDir, port: 1, log: () => {},
    reload: async (options) => { reloads.push(options.services.map((s) => s.label)); return { ok: true, errors: [] }; }, ...extra,
  });
  const call = (state, ageMs = 0) => { db.exec('CREATE TABLE IF NOT EXISTS hud_calls(state TEXT, created_ms INTEGER); DELETE FROM hud_calls'); db.prepare('INSERT INTO hud_calls VALUES(?,?)').run(state, Date.now() - ageMs); };
  return { root, codeDir, dataDir, agentsDir, reloads, install, call, plist: path.join(agentsDir, 'com.veneer.pro.call.plist') };
}

test('the targeted install writes and loads only the call service; a dry run writes nothing', async (t) => {
  const f = fixture(t);
  await f.install({ dryRun: true });
  assert.equal(fs.existsSync(f.agentsDir), false);
  await f.install();
  assert.deepEqual(fs.readdirSync(f.agentsDir), ['com.veneer.pro.call.plist']);
  assert.deepEqual(f.reloads, [['com.veneer.pro.call']]);
});

test('reinstalling is a restart: it needs approval and waits for a live call', async (t) => {
  const f = fixture(t);
  await f.install();
  await assert.rejects(f.install(), /--maintenance-approved/);
  f.call('connected');
  await assert.rejects(f.install({ maintenanceApproved: true }), /call is in progress/);
  f.call('ended');
  await f.install({ maintenanceApproved: true });
  assert.equal(f.reloads.length, 2);
});

test('a first install takes the storage guard from the terminal service, which shares the database', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.agentsDir);
  fs.writeFileSync(path.join(f.agentsDir, 'com.veneer.pro.term.plist'), '<key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>/x/veneer-volume/ensure-mounted.py</string><string>--exec</string><string>node</string><string>term.js</string></array><key>VeneerOriginalProgramArguments</key><array><string>node</string></array>');
  await f.install();
  const xml = fs.readFileSync(f.plist, 'utf8');
  assert.match(xml, /ensure-mounted\.py/);
  assert.match(xml, /callHud\/service\/index\.js/);
  assert.doesNotMatch(xml, /term\.js/);
});

test('only a call that can still be live blocks, and only for the call service', async (t) => {
  const f = fixture(t);
  const check = () => assertNoLiveCall({ dataDir: f.dataDir, serverPackage });
  check(); // before the migration: no table
  f.call('ringing_owner');
  assert.throws(check, /in progress/);
  const reload = (jobs) => assertReloadSafe({ phase: 'p', jobs, dataDir: f.dataDir, serverPackage, maintenanceApproved: true, allowActive: true, occupancy: async () => ({ installed: false }) });
  await assert.rejects(reload(['com.veneer.pro.call']), /in progress/);
  await reload(['com.veneer.pro']);
  f.call('connected', 3 * 60 * 60 * 1000);
  check();
});

test('a release from before the call service still activates for every other service', (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.codeDir, SERVICE_ENTRY['veneer-pro-call']));
  const { id } = snapshotRelease({ appRoot: f.codeDir, dataDir: f.dataDir });
  const services = releaseServicesIn(f.dataDir, id);
  assert.deepEqual(services, RELEASE_SERVICES.filter((s) => s !== 'veneer-pro-call'));
  activateRelease({ dataDir: f.dataDir, id, services, maintenanceApproved: true });
  assert.equal(activeRelease(f.dataDir, 'veneer-pro'), id);
  assert.throws(() => activateRelease({ dataDir: f.dataDir, id, services: RELEASE_SERVICES, maintenanceApproved: true }), /has no server\/dist\/callHud/);
});
