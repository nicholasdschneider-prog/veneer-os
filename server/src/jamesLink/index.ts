import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Router } from 'express';
import type { AppContext } from '../context.js';
import type { MoveBuildActor, MoveBuildTarget } from '../buildQueue/coordinator.js';
import type { ConversationEvent } from '../runtime/events.js';
import { createConnectorMailer } from './mail.js';
import { backfillThreads, getState, setState } from './registry.js';
import { createJamesRouter, JAMES_API_KEY_NAME } from './routes.js';
import { createJamesDecisionRouter } from './decisionRoutes.js';
import { contextMirror } from '../brockRelay/routes.js';
import { JamesLink } from './service.js';
import { maskResponses, SecretScrubber } from './ui/scrub.js';
import { createUiGateway } from './ui/gateway.js';
import { createFileAccess } from './ui/fileAccess.js';
import { createJamesStageRouter, stageService } from '../stage/routes.js';
import { sendPendingEscalations } from '../scheduled/wakeChains.js';

const TICK_MS = 60_000;

let current: JamesLink | null = null;
/** The running link in this web process, for the agent notify routes. */
export const currentJamesLink = () => current;

/** Wire the James link into the web service: registry backfill, bus stamping, the minute tick, and the API router. */
export function startJamesLink(ctx: AppContext, api: Router) {
  const db = ctx.db;
  if (!getState(db, 'backfill_v1')) {
    const count = backfillThreads(db);
    setState(db, 'backfill_v1', new Date().toISOString());
    console.log(`[james-link] backfilled ${count} threads`);
  }
  const getSecret = (name: string) => ctx.doppler.get(name);
  const ownerId = () => (db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get() as { id: number }).id;
  const scrubber = new SecretScrubber(ctx);
  void scrubber.ready();
  const files = createFileAccess(ctx, scrubber);
  const link = new JamesLink({
    db,
    getSecret,
    fetch,
    mailer: createConnectorMailer(ctx, () => {
      const value = Number(getState(db, 'gmail_connector_id'));
      return Number.isInteger(value) && value > 0 ? value : null;
    }),
    now: () => Date.now(),
    publicOrigin: ctx.config.appPublicOrigin ?? null,
    postToChat: async (conversationId, text) => ctx.manager.postMessage(conversationId, text, ownerId()),
    steerToChat: async (conversationId, text) => ctx.manager.steerMessage(conversationId, text, ownerId()),
    saveText: (name, text) => {
      const dir = path.join(ctx.config.dataDir, 'uploads', crypto.randomBytes(5).toString('hex'));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      return file;
    },
    statusOf: (conversationId) => ctx.manager.statusOf(conversationId),
    stopBrowser: async (conversationId) => ctx.manager.veneerBrowserConversationStop?.(ownerId(), conversationId),
    showNotice: (conversationId, notice) => { ctx.manager.bus.emit('event', conversationId, notice); },
    fileInfo: (file) => {
      if (!path.isAbsolute(file) || files.readable(file)) return null;
      try { const st = fs.statSync(file); return st.isFile() ? { name: path.basename(file), size: st.size } : null; } catch { return null; }
    },
    fileRefusal: (file) => files.openable(file),
    log: (message) => console.warn(message),
  });
  current = link;
  const onEvent = (conversationId: string, event: ConversationEvent) => link.onEvent(conversationId, event);
  ctx.manager.bus.on('event', onEvent);
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void link.tick().catch((err: Error) => console.warn('[james-link] tick failed:', err.message))
      // Stopped wake-up chains (including dead-chat stops found by the runner) escalate once.
      .then(() => sendPendingEscalations(db, (input) => link.systemNotice(input), (m) => console.warn(m)))
      .catch((err: Error) => console.warn('[james-link] wake-chain escalation failed:', err.message))
      .finally(() => { running = false; });
  }, TICK_MS);
  timer.unref?.();
  const router = express.Router();
  router.use(maskResponses(scrubber));
  const builds = {
    list: () => ctx.manager.listBuildQueue(),
    move: (jobId: number, target: MoveBuildTarget, actor: MoveBuildActor) => ctx.manager.moveBuild(jobId, target, actor),
    ownerId,
  };
  const ui = createUiGateway(ctx, () => api, { scrubber, hashKey: () => getSecret(JAMES_API_KEY_NAME) });
  const stage = createJamesStageRouter(stageService(ctx), files);
  router.use(createJamesRouter(db, link, getSecret, builds, createJamesDecisionRouter(ctx, contextMirror(ctx)), ui, stage));
  return {
    link,
    router,
    stop() { clearInterval(timer); ctx.manager.bus.off('event', onEvent); if (current === link) current = null; },
  };
}
