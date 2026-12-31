import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context.js';
import type { UserRow } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { resolveChatFileLinks } from '../src/files/chatFileLinks.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const OWNER = { id: 1, email: 'o@x.com', display_name: 'O', role: 'owner', created_at: '' } as UserRow;
const MEMBER = { id: 3, email: 'm@x.com', display_name: 'M', role: 'member', created_at: '' } as UserRow;

describe('resolveChatFileLinks', () => {
  let db: Database.Database;
  let ctx: AppContext;
  let root: string;
  let disk: string; // the other disk, where files really live
  let project: string; // the project folder the bot writes paths under

  const addChat = (id: string, visibility: 'team' | 'private') =>
    db.prepare(
      `INSERT INTO conversations (id, assistant_id, user_id, visibility, project_id, title, provider, native_session_id)
       VALUES (?, 1, 1, ?, 'p1', ?, 'claude', ?)`,
    ).run(id, visibility, id, `s-${id}`);
  const register = (id: string, filePath: string, chat: string) =>
    db.prepare(
      `INSERT INTO generated_files (id, path, name, source, size, mtime_ms, user_id, conversation_id, project_id)
       VALUES (?, ?, ?, 'bash', 1, 1, 1, ?, 'p1')`,
    ).run(id, filePath, path.basename(filePath), chat);
  const write = (name: string) => {
    fs.writeFileSync(path.join(disk, name), 'x');
    return path.join(disk, name);
  };
  const resolve = (user: UserRow, target: string, chat = 'team') =>
    resolveChatFileLinks(ctx, user, { id: chat, project_id: 'p1' }, [target])[target];

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-links-')));
    disk = path.join(root, 'disk');
    project = path.join(root, 'project');
    fs.mkdirSync(disk);
    fs.mkdirSync(path.join(project, 'out'), { recursive: true });
    fs.symlinkSync(disk, path.join(project, 'out', 'moved'));
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS);
    for (const u of [OWNER, MEMBER]) {
      db.prepare('INSERT OR REPLACE INTO users (id, email, display_name, role) VALUES (?, ?, ?, ?)').run(u.id, u.email, u.display_name, u.role);
    }
    db.prepare("INSERT INTO projects (id, slug, name, root_dir) VALUES ('p1', 'p', 'P', ?)").run(project);
    addChat('team', 'team');
    addChat('other', 'team');
    addChat('secret', 'private');
    ctx = { db, config: { dataDir: root } } as unknown as AppContext;
  });
  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('finds a registered file by its moved-folder path, real path, file URL and project path', () => {
    register('pdf', write('a b.pdf'), 'team');
    const linked = path.join(project, 'out/moved/a b.pdf');
    for (const target of [linked, encodeURI(linked), path.join(disk, 'a b.pdf'), `file://${encodeURI(linked)}`, 'out/moved/a%20b.pdf']) {
      expect(resolve(MEMBER, target), target).toMatchObject({ id: 'pdf', name: 'a b.pdf', kind: 'pdf', replaceLink: true });
    }
  });

  it('finds a file registered under the old path before its folder moved', () => {
    write('old.md');
    register('old', path.join(project, 'out/moved/old.md'), 'team');
    expect(resolve(MEMBER, path.join(disk, 'old.md'))).toMatchObject({ id: 'old' });
    expect(resolve(MEMBER, path.join(project, 'out/moved/old.md'))).toMatchObject({ id: 'old' });
  });

  it('gives the same empty answer for unregistered, missing and hidden files', () => {
    const unregistered = write('loose.txt');
    const hidden = write('hidden.pdf');
    register('hidden', hidden, 'secret');
    for (const target of [unregistered, path.join(disk, 'nope.txt'), hidden, path.join(project, 'out/moved/hidden.pdf'), disk, '/etc/hosts', '../../etc/hosts', '~/x', 'https://example.com/a.pdf']) {
      expect(resolve(MEMBER, target), target).toBeNull();
    }
    expect(resolve(OWNER, hidden, 'secret')).toMatchObject({ id: 'hidden' });
  });

  it('does not let a link to a visible name reach a hidden file', () => {
    const hidden = write('hidden.pdf');
    register('hidden', hidden, 'secret');
    fs.symlinkSync(hidden, path.join(project, 'out', 'open.pdf'));
    expect(resolve(MEMBER, path.join(project, 'out/open.pdf'))).toBeNull();
  });

  it("keeps an administrator's link to another chat's file as written", () => {
    register('elsewhere', write('e.txt'), 'other');
    expect(resolve(OWNER, path.join(disk, 'e.txt'))).toMatchObject({ id: 'elsewhere', replaceLink: false });
    expect(resolve(MEMBER, path.join(disk, 'e.txt'))).toMatchObject({ id: 'elsewhere', replaceLink: true });
  });
});
