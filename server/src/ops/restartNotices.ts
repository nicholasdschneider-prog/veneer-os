import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { surfaceToHuman, surfacedNotice } from '../coordination/botLane.js';

/**
 * Posts restart and downtime notices into the chat that asked for the restart.
 * scripts/restart-notices.mjs writes them as files because web may be what is
 * down. The chat row is keyed by restart id and kind, so each is posted once
 * even if this process dies between posting it and removing its file.
 */
const TICK_MS = 2_000;
/** Later kinds replace earlier ones that could not be posted in time. */
const RANK = { starting: 0, down: 1, unrecovered: 2, not_run: 2, partial: 3, recovered: 4 } as const;
const Notice = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  chat: z.string().min(1).max(80),
  kind: z.enum(['starting', 'down', 'unrecovered', 'not_run', 'partial', 'recovered']),
  text: z.string().min(1).max(1_000),
});
type Notice = z.infer<typeof Notice>;

export function deliverRestartNotices(ctx: Pick<AppContext, 'db'> & { manager: Pick<AppContext['manager'], 'bus'> }, dataDir: string): number {
  const dir = path.join(dataDir, 'run', 'restart-notices');
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return 0; // No restart has ever left a notice.
  }
  const pending: { file: string; notice: Notice }[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      pending.push({ file, notice: Notice.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) });
    } catch (err) {
      console.warn(`[restart-notices] setting aside unreadable ${name}: ${(err as Error).message}`);
      fs.renameSync(file, `${file}.invalid`);
    }
  }
  const newest = new Map<string, number>();
  for (const { notice } of pending) newest.set(notice.id, Math.max(newest.get(notice.id) ?? 0, RANK[notice.kind]));
  let posted = 0;
  for (const { file, notice } of pending) {
    // "Restarting now" is misleading once the outcome is known.
    if (RANK[notice.kind] === newest.get(notice.id)) {
      const requestKey = `restart:${notice.id}:${notice.kind}`;
      const known = ctx.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(notice.chat);
      const already = ctx.db.prepare('SELECT 1 FROM bot_lane_surfaced WHERE owner_id=? AND request_key=?').get(notice.chat, requestKey);
      if (!known) console.warn(`[restart-notices] no such chat for ${requestKey}: ${notice.text}`);
      else if (!already) {
        const { row, duplicate } = surfaceToHuman(ctx.db, {
          ownerId: notice.chat, laneConversationId: null, threadId: null,
          kind: notice.kind === 'recovered' ? 'result' : 'urgent',
          sourceLabel: 'Veneer restart', summary: notice.text, requestKey,
        });
        if (!duplicate) {
          posted += 1;
          ctx.manager.bus.emit('event', notice.chat, surfacedNotice(row));
        }
      }
    }
    fs.rmSync(file, { force: true });
  }
  return posted;
}

export function startRestartNotices(ctx: AppContext) {
  const deliver = () => {
    try {
      deliverRestartNotices(ctx, ctx.config.dataDir);
    } catch (err) {
      console.warn(`[restart-notices] will retry: ${(err as Error).message}`);
    }
  };
  const timer = setInterval(deliver, TICK_MS);
  timer.unref?.();
  return { deliver, stop: () => clearInterval(timer) };
}
