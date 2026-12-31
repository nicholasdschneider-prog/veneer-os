import { coordinationOwner } from '../coordination/store.js';
import { EventEmitter } from 'node:events';
import { statfsSync } from 'node:fs';
import { loadEnvFile } from '../envFile.js';
import { installTypeOfServiceGuard } from '../net/typeOfServiceGuard.js';
import { logRunningRelease } from '../release.js';
import { loadConfig } from '../config.js';
import { migrateClaudeConfigFile } from '../homes.js';
import { openDb, startBackgroundCheckpoints } from '../db/db.js';
import { initMediaStore } from '../runtime/media.js';
import { buildAgentRuntime } from '../runtime/buildAgentRuntime.js';
import { conversationsForSweep, ensureClaudeTranscriptRetention } from '../runtime/transcriptArchive.js';
import { adoptCodexLogins, createCodexAccountStore } from '../codex/accounts.js';
import { createSecretStore } from '../secrets/store.js';
import { effectiveApiKey } from '../secrets/apiKeys.js';
import { enableProjectDopplerCli } from '../secrets/projectDopplerCli.js';
import { readSecretValue } from '../secrets/readSecret.js';
import { createWakeGovernor } from '../tokenGovernor/precheck.js';
import { createComposioEmailCodeSource, findMailboxConnector } from '../veneerBrowser/emailCode.js';
import { createUsageStore } from '../usage/store.js';
import { createClaudeProbe } from '../usage/claudeProbe.js';
import { createClaudeLimitResetManager } from '../usage/claudeLimitReset.js';
import { createIpcServer } from './ipcServer.js';
import { enableMcpRelay } from '../mcp/mcpRelay.js';
import { createScheduledTaskScheduler } from '../scheduled/scheduler.js';
import { createConversationWakeupScheduler } from '../scheduled/wakeups.js';
import { createHuddleReconciler, createHuddleService } from '../huddles/service.js';
import { createBuildQueueCoordinator } from '../buildQueue/coordinator.js';
import { createShutdown } from '../shutdown.js';
import { removeAbandonedHistoryTemps } from '../runtime/historyTemp.js';
import { writePidFile } from '../servicePid.js';
import { startResourceMonitor } from './resourceMonitor.js';
import { createBackgroundAdmission } from './backgroundAdmission.js';
import { writeDiskFloorStatus } from './diskFloorStatus.js';
import { resultReplyWake } from '../bots/communication.js';
import { humanDecisionReplyWake } from '../bots/delivery.js';
import { isHumanStartedTaskStartWake, isHumanTaskNoteWake } from '../tasks/service.js';
import { createDopplerTokenStore, DopplerRuntime } from '../secrets/doppler.js';
import { installPlatformSkills } from '../skills/platform.js';
import { createVeneerBrowserRemote } from '../veneerBrowser/remoteClient.js';
import { VeneerBrowserManager } from '../veneerBrowser/manager.js';
import { createSpareScheduler } from '../spareAllowance/scheduler.js';
import { fetchClaudeOauthUsage } from '../usage/claudeProbe.js';
import { buildClaudeAccountUsage } from '../usage/contract.js';
import { createCodexAccountUsage } from '../usage/codex.js';
import type { SpareAccount } from '../spareAllowance/policy.js';

/**
 * Runner process (plan §"Target topology"): owns all agent CLI child processes
 * and every turn-related DB/usage write. It builds the same turn-execution
 * runtime as the web boot (buildAgentRuntime) but serves ONLY the internal IPC
 * API — no routes, static assets, or channels. Restarting web never touches it,
 * so in-flight turns survive a ship. Web talks to it over runner/client.ts.
 */
// Before config: launchd cannot inject an env file, so the service reads it.
// Before anything opens a socket: an undici TOS EINVAL must fail one request, not the process.
installTypeOfServiceGuard();
loadEnvFile();
logRunningRelease('veneer-pro-runner');
// The runner owns every agent spawn, so it is the one process that pins
// CLAUDE_CONFIG_DIR. Carry an existing install's `.claude.json` into that
// directory first (copy, idempotent) so pinning it does not read as a brand-new
// Claude profile. Never fatal: a fresh install simply has nothing to carry.
try {
  const moved = migrateClaudeConfigFile();
  if (moved === 'copied') console.log('[veneer-pro] carried .claude.json into the pinned Claude config dir');
} catch (err) {
  console.warn(`[veneer-pro] could not carry .claude.json forward: ${(err as Error).message}`);
}
const config = loadConfig();
// Product-owned skills live in the tagged checkout. Install stable discovery
// links into both pinned provider profiles before any agent can spawn.
installPlatformSkills({ sourceDir: config.sourceDir });
const db = openDb(config.dataDir, undefined, { cacheMiB: 128 });
const stopBackgroundCheckpoints = startBackgroundCheckpoints(db);
// Runner writes tool-result images (adapter/transcript path); web serves them
// from the same dataDir/media — shared filesystem, no IPC.
initMediaStore(config.dataDir);

const secrets = createSecretStore(config.dataDir);
const dopplerTokens = createDopplerTokenStore(config.dataDir);
const doppler = new DopplerRuntime(dopplerTokens);
await doppler.refresh();
doppler.start();
// The runner is the SOLE usage writer (single-writer discipline): the claude
// adapter's onRateLimit records here, and the probe below writes usage.json.
// Fan-out for "the meters moved": the IPC server turns each emit into a
// `usage` frame so browsers refresh their nav rings mid-turn.
const usageBus = new EventEmitter();
usageBus.setMaxListeners(50);
const usage = createUsageStore(config.dataDir, {
  // Unsuffixed reads use the active account; stream writes name the spawn account.
  activeAccountId: () => secrets.activeClaudeAccountId(),
  onRecord: () => usageBus.emit('changed'),
});
// Active Claude usage refresh lives here so all usage.json writes stay in one
// process; web reads snapshots read-only via the /rpc/usage endpoint.
const claudeProbe = createClaudeProbe({
  store: usage,
  // Meter EVERY connected account, not just the active one: the switcher is
  // only useful if you can see which account still has headroom.
  getAccounts: () => secrets.claudeAccountCredentials(),
  onProfile: (accountId, profile) => secrets.updateClaudeAccountProfile(accountId, profile),
});
// Codex accounts: the registry is shared with web through its JSON file; a
// pre-multi-account login in Pro's `.codex` profile is adopted as `primary`.
const codexAccounts = createCodexAccountStore(config.dataDir);
adoptCodexLogins(codexAccounts);
const runtime = buildAgentRuntime({ config, db, secrets, doppler, usage, claudeProbe, codexAccounts });
const { manager, adapters, transcriptArchive, projectDopplerCli } = runtime;
const spareCodexUsage = createCodexAccountUsage({codexBin:config.codexBin,accounts:codexAccounts,cacheTtlMs:5_000});
const spare = createSpareScheduler({db,manager,loadAccounts:async () => {
  const claude: SpareAccount[] = await Promise.all(secrets.listClaudeAccounts().map(async a => {
    const base: SpareAccount = {provider:'claude',accountId:a.id,label:a.label,email:a.email,credentialRevision:a.connectedAt,connected:false,paidUsageDisabled:false,capturedAt:null,source:null,windows:[]};
    try {
      const token = secrets.getClaudeTokenFor(a.id);
      if (!token) return base;
      const reading = await fetchClaudeOauthUsage(token);
      if (!reading) return base;
      const capturedAt = new Date().toISOString();
      const snapshots = reading.infos.map(i=>({...i,utilization:i.utilization ?? NaN,resetsAt:i.resetsAt ?? null,status:i.status ?? null,source:'oauth' as const,capturedAt}));
      const block = buildClaudeAccountUsage({accountId:a.id,label:a.label,accountEmail:a.email,planType:a.planType,active:a.active,limitReset:null},snapshots);
      return {...base,connected:secrets.listClaudeAccounts().some(current=>current.id===a.id && current.connectedAt===a.connectedAt),paidUsageDisabled:reading.paidUsageDisabled === true,capturedAt,source:'oauth',windows:block.windows};
    } catch { return base; }
  }));
  const codex = await spareCodexUsage.read();
  return [...claude,...(codex.accounts ?? []).map(a=>({provider:'codex' as const,accountId:a.accountId,label:a.label,email:a.accountEmail,credentialRevision:a.credentialRevision,connected:a.connected === true,paidUsageDisabled:a.paidUsageDisabled === true,capturedAt:a.capturedAt,source:a.source,windows:a.windows}))];
}});
const stopResourceMonitor = startResourceMonitor(adapters);
const claudeLimitReset = createClaudeLimitResetManager({
  // The requested account is explicit. This never reads or changes the active
  // account, so a reset cannot silently switch which login the next turn uses.
  getTokenFor: (accountId) => secrets.getClaudeTokenFor(accountId),
  onStatus: (accountId, status) => usage.setClaudeLimitResetFor(accountId, status),
});

const veneerBrowser = new VeneerBrowserManager({
  db,
  dataDir: config.dataDir,
  remote: createVeneerBrowserRemote({
    baseUrl: config.veneerBrowserUrl,
    identityFile: config.veneerBrowserIdentityFile,
    lanUrl: config.veneerBrowserLanUrl,
    lanCaFile: config.veneerBrowserLanCa,
  }),
});
await veneerBrowser.reconcile();
// A browser gives up its slot the moment its chat's turn ends. Idle and failed
// are the two states a finished turn lands in; the release re-checks the
// pending turn row itself, so a spurious status event costs one lookup.
manager.bus.on('status', (conversationId: string, status: string) => {
  // A bot session uses its original chat's browser.
  if (status === 'idle' || status === 'failed') void veneerBrowser.releaseAtTurnEnd(coordinationOwner(db, conversationId)).catch(() => undefined);
});
// Two seconds keeps provider-triggered automations responsive; schedule checks
// are cheap and share the same durable tick.
const canDispatchBackground = createBackgroundAdmission(db, Number(process.env.VP_BACKGROUND_ACTIVE_LIMIT ?? 4), () => {
  const disk = statfsSync(config.dataDir);
  return disk.bavail * disk.bsize;
}, (status) => writeDiskFloorStatus(db, status));
// Keep the published disk floor fresh even when nothing is waiting to dispatch.
// ignoreActiveLimit only reads the disk; it never changes admission state.
setInterval(() => canDispatchBackground({ ignoreActiveLimit: true }), 60_000).unref();
// Token governor: cheap prechecks before background wakes reach the model.
// Credentials are read at use time and passed straight to the probe request.
const governorDoppler = enableProjectDopplerCli(config.dataDir, { ...process.env });
const wakeGovernor = createWakeGovernor({
  db,
  readSecret: async (ref) => (await readSecretValue({ db, projectDopplerCli: governorDoppler }, ref)).value,
  composioApiKey: () => effectiveApiKey('composio', secrets, config, doppler).value,
});
const scheduled = createScheduledTaskScheduler({ db, manager, tickMs: 2_000, canDispatch: canDispatchBackground, precheck: (task) => wakeGovernor.gateTask(task) });
const wakeups = createConversationWakeupScheduler({ db, manager, bus: manager.bus, tickMs: 2_000, governor: wakeGovernor,
  chatStatusFailed: id => manager.statusOf(id) === 'failed',
  // A dependency reply must still reach its parent at capacity. Ordinary
  // periodic wakes wait, even for busy chats, so they cannot keep every old
  // worker perpetually queued and prevent the machine from draining. A human
  // decision answer, Questions reply, note on a task, or the start of a task a
  // person asked for passes the turn limit but still respects the disk floor.
  canDispatch: row =>
    humanDecisionReplyWake(db, row.id) || isHumanTaskNoteWake(db, row.id) || isHumanStartedTaskStartWake(db, row.id)
      ? canDispatchBackground({ ignoreActiveLimit: true })
      : canDispatchBackground() || Boolean(resultReplyWake(db, row.id)),
});
// Builds are human-approved and run at most one per workspace queue, so bot
// wake-ups filling the shared slots must not starve them; the disk floor still applies.
const buildQueue = createBuildQueueCoordinator({ db, manager, canDispatch: () => canDispatchBackground({ ignoreActiveLimit: true }) });
// Huddle delivery rides on conversation_wakeups; this loop only repairs cursors
// and re-wakes members whose wake was lost, so it can run after the scheduler.
const huddles = createHuddleReconciler({ service: createHuddleService(db), tickMs: 5_000 });
// fill_email_code reads the configured help mailbox through the shared Gmail
// connector, in this process. The binding is checked once here so a missing
// or ambiguous connector shows up in the log at boot, by row id and label only.
let emailCodes: ReturnType<typeof createComposioEmailCodeSource> | undefined;
if (config.emailCode) {
  const { mailbox, senders, connectorId } = config.emailCode;
  try {
    const row = findMailboxConnector(db, mailbox, connectorId);
    console.log(`[veneer-pro-runner] fill_email_code bound to Gmail connector #${row.id} (${row.label ?? ''}); senders: ${senders.join(', ') || 'any'}`);
  } catch (err) {
    console.warn(`[veneer-pro-runner] fill_email_code: ${(err as Error).message}`);
  }
  emailCodes = createComposioEmailCodeSource({
    db,
    mailbox,
    senders,
    connectorId,
    composioApiKey: () => effectiveApiKey('composio', secrets, config, doppler).value,
  });
}
const server = createIpcServer({
  manager,
  adapters,
  db,
  dataDir: config.dataDir,
  usage,
  usageBus,
  probe: claudeProbe,
  claudeLimitReset,
  veneerBrowser,
  scheduled,
  wakeups,
  buildQueue,
  // The browser's fill_secret / fill_totp tools read Doppler in this process.
  secretAccess: {
    db,
    projectDopplerCli,
  },
  ...(emailCodes ? { emailCodes } : {}),
  onRestart: (reason) => shutdown.drainAndExit(reason),
});
const clearPidFile = writePidFile(config.dataDir, 'veneer-pro-runner');

// Same idle-close race as the web listener, for the web service's pooled RPC sockets.
server.keepAliveTimeout = 95_000;
server.headersTimeout = 100_000;
// Before listen: Codex threads configured from here on reach headered connectors through it.
enableMcpRelay(config.runnerPort);
server.listen(config.runnerPort, '127.0.0.1', () => {
  console.log(`[veneer-pro-runner] IPC listening on http://127.0.0.1:${config.runnerPort} (data: ${config.dataDir})`);
  // Now that the IPC server is up (a resumed agent may need it), re-run any
  // turns that were in flight when the runner last died.
  spare.start();
  manager.resumeInterruptedTurns();
  // Catch up the transcript archive for turns that ended while the runner was
  // down (process death skips the per-turn hook), and stop Claude Code deleting
  // its own session files in the first place. Both are best effort.
  void transcriptArchive.sweep(conversationsForSweep(db));
  void ensureClaudeTranscriptRetention();
  // A crash skips shutdown, so the copies of open chats it was serving are still on disk.
  const abandoned = removeAbandonedHistoryTemps();
  if (abandoned) console.log(`[veneer-pro-runner] removed ${abandoned} abandoned history folders`);
  scheduled.start();
  wakeups.start();
  buildQueue.start();
  huddles.start();
});

// Clean shutdown: drain in-flight IPC, kill in-flight turn child processes,
// close the DB, exit 0 for the supervisor to respawn. Idempotent — a SIGTERM
// racing a /rpc/restart can't double-close. Pending turns/approvals are DB rows
// and survive for the next boot's resume.
const shutdown = createShutdown({
  name: 'veneer-pro-runner',
  server,
  release: () => {
    stopResourceMonitor();
    spare.stop();
    spareCodexUsage.shutdown();
    scheduled.stop();
    wakeups.stop();
    buildQueue.stop();
    huddles.stop();
    veneerBrowser.shutdown();
    manager.shutdown();
    doppler.stop();
    clearPidFile();
    void stopBackgroundCheckpoints();
    db.close();
  },
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => shutdown.drainAndExit(sig));
}
