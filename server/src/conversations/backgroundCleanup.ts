import type Database from 'better-sqlite3';

/**
 * Archive finished background chats (follow-through step 4, build #1505):
 * coordination, bot-lane work and card-helper chats after 3 quiet days,
 * automation runs after 2. Archive only. A message to an archived chat reopens
 * it (conversationManager enqueueMessage). Off until the setting is turned on.
 */
export const COORDINATION_QUIET_DAYS = 3;
export const AUTOMATION_QUIET_DAYS = 2;
export const CLEANUP_SETTING = 'background_cleanup';
export const CLEANUP_BATCH = 200;

/** Anything that is still going on, or that a person could be waiting for. */
const LIVE = `c.pin_order IS NOT NULL
  OR EXISTS (SELECT 1 FROM bot_registrations r WHERE r.conversation_id = c.id AND r.active = 1)
  OR EXISTS (SELECT 1 FROM conversation_wakeups w WHERE w.conversation_id = c.id AND w.status = 'pending')
  OR EXISTS (SELECT 1 FROM queued_messages q WHERE q.conversation_id = c.id)
  OR EXISTS (SELECT 1 FROM pending_turns p WHERE p.conversation_id = c.id)
  OR EXISTS (SELECT 1 FROM questions q WHERE q.conversation_id = c.id AND q.status = 'pending')
  OR EXISTS (SELECT 1 FROM build_queue b WHERE b.conversation_id = c.id AND b.status IN ('queued', 'running', 'failed', 'stopped'))
  OR EXISTS (SELECT 1 FROM bot_decisions d WHERE d.conversation_id = c.id AND d.state IN ('needs_input', 'action_pending', 'running', 'blocked'))
  OR EXISTS (SELECT 1 FROM approved_actions a WHERE a.conversation_id = c.id AND a.state IN ('open', 'progress', 'blocked'))
  OR EXISTS (SELECT 1 FROM james_promises p WHERE p.conversation_id = c.id AND p.state IN ('pending', 'ready'))
  OR EXISTS (SELECT 1 FROM bot_tasks t WHERE t.task_conversation_id = c.id AND t.status <> 'done')
  OR EXISTS (SELECT 1 FROM cs_tickets k WHERE k.ticket_conversation_id = c.id AND k.status <> 'done')
  OR EXISTS (SELECT 1 FROM coordination_lanes l JOIN bot_lanes b ON b.thread_id = l.thread_id WHERE l.conversation_id = c.id)
  OR EXISTS (SELECT 1 FROM scheduled_task_runs s WHERE s.conversation_id = c.id AND s.status IN ('queued', 'running'))`;

const CANDIDATES = `FROM conversations c WHERE c.archived = 0 AND NOT (${LIVE}) AND (
    (c.channel = 'automation' AND c.side_chat_of IS NULL AND c.last_active_at < datetime(@now, '-${AUTOMATION_QUIET_DAYS} days'))
    OR (c.side_chat_of IS NOT NULL AND c.last_active_at < datetime(@now, '-${COORDINATION_QUIET_DAYS} days')
      AND (EXISTS (SELECT 1 FROM coordination_lanes l WHERE l.conversation_id = c.id) OR EXISTS (SELECT 1 FROM decision_helpers h WHERE h.conversation_id = c.id))))`;

export function cleanupCounts(db: Database.Database, now = new Date()) {
  return db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(c.side_chat_of IS NOT NULL), 0) AS coordination, COALESCE(SUM(c.side_chat_of IS NULL), 0) AS automation ${CANDIDATES}`)
    .get({ now: now.toISOString() }) as { total: number; coordination: number; automation: number };
}

/** One batch, oldest first. Returns the archived ids. */
export function archiveBackgroundChats(db: Database.Database, now = new Date(), limit = CLEANUP_BATCH): string[] {
  return db.transaction(() => {
    const ids = (db.prepare(`SELECT c.id ${CANDIDATES} ORDER BY c.last_active_at LIMIT @limit`).all({ now: now.toISOString(), limit }) as { id: string }[]).map((r) => r.id);
    const archive = db.prepare('UPDATE conversations SET archived = 1 WHERE id = ? AND archived = 0');
    return ids.filter((id) => archive.run(id).changes > 0);
  }).immediate();
}

export function cleanupEnabled(db: Database.Database): boolean {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(CLEANUP_SETTING) as { value_json: string } | undefined;
  try { return row ? (JSON.parse(row.value_json) as { enabled?: unknown }).enabled === true : false; } catch { return false; }
}

/** Hourly, one batch at a time so nothing else waits on the database. */
export function startBackgroundCleanup(db: Database.Database, log: (message: string) => void, everyMs = 3_600_000) {
  const timer = setInterval(() => {
    try {
      if (!cleanupEnabled(db)) return;
      const ids = archiveBackgroundChats(db);
      if (ids.length) log(`[background-cleanup] archived ${ids.length} quiet background chats`);
    } catch (err) { log(`[background-cleanup] failed: ${(err as Error).message}`); }
  }, everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
