import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import type { ConversationRow, UserRow } from '../db/db.js';
import { artifactKind, type ArtifactKind } from './artifactKind.js';
import { getGeneratedFile } from './generatedFiles.js';
import { parseProjectFileLinkTarget } from './projectFileLinks.js';

export interface ChatFileLink {
  type: 'file';
  id: string;
  name: string;
  path: string;
  size: number;
  updatedAt: number;
  kind: ArtifactKind;
  /** The client may replace the written link with the file's own URL. False for
   * an administrator's link to another chat's file, which keeps opening in the
   * project file browser. */
  replaceLink: boolean;
}

/**
 * Match file links written in a chat to registered files. A link may name the
 * file through a folder that now lives on another disk, so both the written
 * path and its real path are tried. Only registry rows this user may already
 * download by id are returned; everything else is null, with no hint whether
 * the file exists.
 */
export function resolveChatFileLinks(
  ctx: AppContext,
  user: UserRow,
  conversation: Pick<ConversationRow, 'id' | 'project_id'>,
  targets: readonly string[],
  sourceId?: string,
): Record<string, ChatFileLink | null> {
  const { db } = ctx;
  const byPath = db.prepare('SELECT id FROM generated_files WHERE path = ?');
  // conversation_id has no index, so read this chat's rows at most once per call.
  let chatRows: Map<string, { id: string; path: string }[]> | null = null;
  const chatRowsNamed = (name: string) => {
    if (!chatRows) {
      chatRows = new Map();
      const rows = db.prepare('SELECT id, path, name FROM generated_files WHERE conversation_id = ?').all(conversation.id) as { id: string; path: string; name: string }[];
      for (const row of rows) {
        const named = chatRows.get(row.name);
        if (named) named.push(row);
        else chatRows.set(row.name, [row]);
      }
    }
    return chatRows.get(name) ?? [];
  };
  const project = conversation.project_id
    ? (db.prepare('SELECT slug, root_dir FROM projects WHERE id = ?').get(conversation.project_id) as
        | { slug: string; root_dir: string | null }
        | undefined)
    : undefined;
  const projectRoot = project
    ? path.resolve(project.root_dir ?? path.join(ctx.config.dataDir, 'workspaces', 'projects', project.slug))
    : null;

  const resolveOne = (target: string): ChatFileLink | null => {
    const parsed = parseProjectFileLinkTarget(target);
    if (!parsed || parsed.path.startsWith('~')) return null;
    if (!path.isAbsolute(parsed.path) && !projectRoot) return null;
    const written = path.isAbsolute(parsed.path) ? path.resolve(parsed.path) : path.resolve(projectRoot!, parsed.path);
    let real: string;
    try {
      real = fs.realpathSync(written);
    } catch {
      return null;
    }
    const ids = new Set<string>();
    for (const candidate of [real, written]) {
      const row = byPath.get(candidate) as { id: string } | undefined;
      if (row) ids.add(row.id);
    }
    // A row recorded before its folder moved still holds the old path.
    if (!ids.size && fs.statSync(real, { throwIfNoEntry: false })?.isFile()) {
      for (const row of chatRowsNamed(path.basename(real))) {
        try {
          if (fs.realpathSync(row.path) === real) ids.add(row.id);
        } catch {
          /* gone from disk */
        }
      }
    }
    for (const id of ids) {
      const row = getGeneratedFile(ctx, user, id, sourceId);
      if (!row) continue;
      try {
        const st = fs.statSync(row.path);
        if (!st.isFile()) continue;
        return {
          type: 'file',
          id: row.id,
          name: row.name,
          path: row.path,
          size: st.size,
          updatedAt: Math.round(st.mtimeMs),
          kind: artifactKind(row.name),
          replaceLink: row.conversation_id === conversation.id || user.role === 'member',
        };
      } catch {
        /* gone from disk */
      }
    }
    return null;
  };

  return Object.fromEntries([...new Set(targets)].map((target) => [target, resolveOne(target)]));
}
