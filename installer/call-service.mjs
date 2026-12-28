// Installs and loads com.veneer.pro.call and nothing else, for a machine that is
// already running: every other service keeps its process, plist and release.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLiveCall, CALL_SERVICE, SERVICE_ENTRY } from '../scripts/releases.mjs';
import { reloadLaunchdServices } from './launchd-reload.mjs';
import { preserveVolumeGuard } from './volume-guard.mjs';

export const CALL_LABEL = 'com.veneer.pro.call';
const TEMPLATE = `${CALL_LABEL}.plist`;
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

export async function installCallService({
  render, codeDir, entryRoot = codeDir, agentsDir, logDir, dataDir, port, dryRun = false, maintenanceApproved = false,
  reload = reloadLaunchdServices, log = console.log,
}) {
  const target = path.join(agentsDir, TEMPLATE);
  const current = read(target);
  // A first install has no plist of its own to keep a storage guard from. The
  // terminal service shares this database, so its guard applies here too.
  const xml = preserveVolumeGuard(render(TEMPLATE, CALL_LABEL), current ?? read(path.join(agentsDir, 'com.veneer.pro.term.plist')));
  if (dryRun) { log(xml); log(`[install] dry run: would ${current === null ? 'install and load' : 'reload'} only ${CALL_LABEL}`); return; }
  if (!fs.existsSync(path.join(entryRoot, SERVICE_ENTRY[CALL_SERVICE]))) throw new Error(`Cannot install: ${path.join(entryRoot, SERVICE_ENTRY[CALL_SERVICE])} is missing; run npm run build first.`);
  // Loading it for the first time interrupts nothing. Reloading it is a restart.
  if (current !== null) {
    if (!maintenanceApproved) throw new Error(`REFUSED: ${CALL_LABEL} is already installed, so this restarts it; that needs --maintenance-approved inside an approved window.`);
    assertNoLiveCall({ dataDir, serverPackage: path.join(codeDir, 'server', 'package.json') });
  }
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(target, xml, { mode: 0o644 });
  const result = await reload({
    uid: process.getuid(), services: [{ label: CALL_LABEL, plist: target }],
    healthChecks: [{ name: 'Veneer Pro call service', url: `http://127.0.0.1:${port}/healthz`, attempts: 300, intervalMs: 200 }],
  });
  if (!result.ok) throw new Error(`Call service installation failed: ${result.errors.join('; ')}. See ${path.join(logDir, 'veneer-pro-call.log')}`);
  log(`[install] ${CALL_LABEL} is loaded and healthy; no other service was touched`);
}
