import crypto from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * Sidebar folders inside a project (one level). They only group chats: nothing
 * that picks a chat's workspace, instructions or tools reads folder_id.
 */

export const FOLDER_NAME_MAX = 80;

export interface ProjectFolder {
  id: string;
  name: string;
  sortOrder: number;
}

export class FolderError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: 'folder_not_found' | 'folder_name_taken' | 'folder_not_in_project' | 'chat_not_folderable' | 'thread_not_found',
    message: string,
  ) {
    super(message);
  }
}

const SELECT = 'SELECT id, name, sort_order AS sortOrder FROM project_folders';

export function listProjectFolders(db: Database.Database, projectId: string): ProjectFolder[] {
  return db.prepare(`${SELECT} WHERE project_id = ? ORDER BY sort_order, name`).all(projectId) as ProjectFolder[];
}

function folderIn(db: Database.Database, projectId: string, folderId: string): ProjectFolder {
  const folder = db.prepare(`${SELECT} WHERE id = ? AND project_id = ?`).get(folderId, projectId) as ProjectFolder | undefined;
  if (!folder) throw new FolderError(404, 'folder_not_found', 'This project has no such folder.');
  return folder;
}

/** A name that already exists (any letter case) returns that folder. */
export function createProjectFolder(db: Database.Database, projectId: string, name: string): { folder: ProjectFolder; created: boolean } {
  return db.transaction(() => {
    const created = db.prepare(
      `INSERT INTO project_folders (id, project_id, name, sort_order)
       VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM project_folders WHERE project_id = ?))
       ON CONFLICT (project_id, name) DO NOTHING`,
    ).run(crypto.randomUUID(), projectId, name, projectId).changes > 0;
    const folder = db.prepare(`${SELECT} WHERE project_id = ? AND name = ?`).get(projectId, name) as ProjectFolder;
    return { folder, created };
  })();
}

export function renameProjectFolder(db: Database.Database, projectId: string, folderId: string, name: string): ProjectFolder {
  folderIn(db, projectId, folderId);
  if (db.prepare('SELECT 1 FROM project_folders WHERE project_id = ? AND name = ? AND id <> ?').get(projectId, name, folderId)) {
    throw new FolderError(409, 'folder_name_taken', 'Another folder in this project has that name.');
  }
  db.prepare('UPDATE project_folders SET name = ? WHERE id = ?').run(name, folderId);
  return folderIn(db, projectId, folderId);
}

/** The folder's chats stay in the project, unfiled. Returns how many there were. */
export function deleteProjectFolder(db: Database.Database, projectId: string, folderId: string): number {
  return db.transaction(() => {
    folderIn(db, projectId, folderId);
    const unfiled = db.prepare('UPDATE conversations SET folder_id = NULL WHERE folder_id = ?').run(folderId).changes;
    db.prepare('DELETE FROM project_folders WHERE id = ?').run(folderId);
    return unfiled;
  })();
}

/** Throws unless a chat may be filed in this folder when it is in this project. */
export function assertChatFitsFolder(
  db: Database.Database,
  chat: { side_chat_of?: string | null; channel: string },
  projectId: string | null,
  folderId: string,
): void {
  if (chat.side_chat_of) throw new FolderError(400, 'chat_not_folderable', 'Side chats stay with their parent chat.');
  if (chat.channel === 'automation') throw new FolderError(400, 'chat_not_folderable', 'Automation runs cannot be filed in a folder.');
  if (!projectId || !db.prepare('SELECT 1 FROM project_folders WHERE id = ? AND project_id = ?').get(folderId, projectId)) {
    throw new FolderError(400, 'folder_not_in_project', "That folder is not in this chat's project.");
  }
}

/** File a chat in a folder of its own project; null takes it out. Touches nothing but folder_id. */
export function setConversationFolder(db: Database.Database, conversationId: string, folderId: string | null): void {
  db.transaction(() => {
    if (folderId !== null) {
      const chat = db.prepare('SELECT project_id, side_chat_of, channel FROM conversations WHERE id = ?').get(conversationId) as
        | { project_id: string | null; side_chat_of: string | null; channel: string }
        | undefined;
      if (!chat) throw new FolderError(404, 'thread_not_found', 'Chat not found.');
      assertChatFitsFolder(db, chat, chat.project_id, folderId);
    }
    db.prepare('UPDATE conversations SET folder_id = ? WHERE id = ?').run(folderId, conversationId);
  })();
}
