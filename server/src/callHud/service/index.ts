import { loadEnvFile } from '../../envFile.js';
import { installTypeOfServiceGuard } from '../../net/typeOfServiceGuard.js';
import { logRunningRelease } from '../../release.js';
import { loadConfig } from '../../config.js';
import { openDb } from '../../db/db.js';
import { ensureIpcSecret } from '../../runner/ipcSecret.js';
import { effectiveApiKey } from '../../secrets/apiKeys.js';
import { createDopplerTokenStore, DopplerRuntime } from '../../secrets/doppler.js';
import { createSecretStore } from '../../secrets/store.js';
import { writePidFile, type ServiceName } from '../../servicePid.js';
import { createShutdown } from '../../shutdown.js';
import { twilioHudPhone } from '../twilio.js';
import { CallService } from './calls.js';
import { createCallServer } from './server.js';

/**
 * Live Call HUD service: places calls, receives the audio copy and turns it into text and cards. Its own
 * process, so deploying web never interrupts a live transcript. The phone call itself runs at the provider.
 */
// Before config: launchd cannot inject an env file, so the service reads it.
// Before anything opens a socket: an undici TOS EINVAL must fail one request, not the process.
installTypeOfServiceGuard();
loadEnvFile();
logRunningRelease('veneer-pro-call');
const config = loadConfig();
const db = openDb(config.dataDir);
const secrets = createSecretStore(config.dataDir);
const doppler = new DopplerRuntime(createDopplerTokenStore(config.dataDir));
await doppler.refresh();
doppler.start();

const calls = new CallService({
  db,
  phone: twilioHudPhone(doppler),
  publicOrigin: config.appPublicOrigin,
  sonioxKey: () => effectiveApiKey('soniox', secrets, config, doppler).value,
});
const server = createCallServer({ calls, ipcSecret: ensureIpcSecret(config.dataDir), accountSid: () => doppler.get('TWILIO_VOICE_ACCOUNT_SID') });
// Before listening: a row still queued now belongs to a start that never reached this process.
calls.reconcile();
// Not yet listed in servicePid.ts; scripts/restart.mjs knows this pid file name.
const clearPidFile = writePidFile(config.dataDir, 'veneer-pro-call' as string as ServiceName);

server.listen(config.callPort, '127.0.0.1', () => {
  console.log(`[veneer-pro-call] listening on http://127.0.0.1:${config.callPort}`);
});

const shutdown = createShutdown({
  name: 'veneer-pro-call',
  server,
  release: () => {
    // Live calls continue at the provider; the next start picks up their rows, read-only.
    calls.shutdown();
    doppler.stop();
    clearPidFile();
    db.close();
  },
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => shutdown.drainAndExit(signal));
}
