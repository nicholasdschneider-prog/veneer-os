import { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import type { StageFrame } from './contract.js';

/** "The stage changed", from wherever it changed to the sockets in channels/webSocket.ts. */
const events = new EventEmitter().setMaxListeners(0);

/** Returns the function that stops listening. */
export function onStageChange(listener: (frame: StageFrame) => void): () => void {
  events.on('change', listener);
  return () => { events.off('change', listener); };
}
export const emitStageChange = (revision: number, threadId: string | null) => {
  events.emit('change', { kind: 'stage_updated', revision, thread_id: threadId } satisfies StageFrame);
};

/** The thread on the stage finished a turn: the page reads again. Two primary-key reads and no write, because this runs on every turn. */
export function stageTurnDone(db: Database.Database, conversationId: string): void {
  const row = db.prepare(
    `SELECT s.revision FROM stage_state s LEFT JOIN stage_briefs b ON b.conversation_id = s.conversation_id
      WHERE s.id = 1 AND s.conversation_id = ? AND COALESCE(json_extract(b.brief_json, '$.auto_load_from_thread'), 1) = 1
        AND json_extract(b.brief_json, '$.focus') IS NULL`,
  ).get(conversationId) as { revision: number } | undefined;
  if (row) emitStageChange(row.revision, conversationId);
}
