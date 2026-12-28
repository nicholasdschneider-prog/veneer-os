import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppContext } from '../context.js';
import { ensureConversationInstructionSnapshot } from '../instructions/context.js';
import { indexDocument } from '../botWorkflows/search.js';

/**
 * Where saved calls live in Veneer search: one private "Call notes" chat per workspace. It is an
 * ordinary chat nobody has written in yet, so opening it shows an empty chat and no agent runs.
 * The regular indexing pass finds no messages in it and never removes documents, so these stay.
 */

/** The same id every time, so the chat is created once however often this runs. */
export function notesChatId(projectId: string): string {
  const h = crypto.createHash('sha256').update(`call-notes:${projectId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export function ensureNotesChat(db: Database.Database, projectId: string, userId: number): string {
  const id = notesChatId(projectId);
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id)) return;
    const assistant = db.prepare(`SELECT a.id FROM assistants a LEFT JOIN projects p ON p.id=? AND p.default_assistant_id=a.id
      WHERE a.deleted_at IS NULL AND (p.id IS NOT NULL OR a.slug NOT IN ('platform-dev','skill-smith')) ORDER BY p.id IS NULL, a.slug<>'assistant', a.id LIMIT 1`).get(projectId) as { id: number } | undefined;
    if (!assistant) throw new Error('No agent is available for the Call notes chat.');
    db.prepare("INSERT INTO conversations(id,assistant_id,user_id,visibility,project_id,title,title_auto,provider,native_session_id,channel) VALUES(?,?,?,'private',?,'Call notes',0,'claude',?,'web')")
      .run(id, assistant.id, userId, projectId, crypto.randomUUID());
    ensureConversationInstructionSnapshot(db, id);
  })();
  return id;
}
const documentId = (callId: string) => `hud-call:${callId}`;
export function indexCall(ctx: AppContext, chatId: string, callId: string, body: string, atMs: number): void {
  indexDocument(ctx, documentId(callId), chatId, 'call_note', body, new Date(atMs).toISOString(), `#/calls/${encodeURIComponent(callId)}`);
}
export const unindexCall = (db: Database.Database, callId: string) => db.prepare('DELETE FROM bot_search_documents WHERE id=?').run(documentId(callId));
