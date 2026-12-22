import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import type { UserRow } from '../src/db/db.js';
import { businessScopeSql } from '../src/conversations/access.js';
import { chatListSql, chatListTakesProject } from '../src/conversations/listQuery.js';
import { SEARCH_DUE_SQL } from '../src/botWorkflows/search.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
let db: Database.Database;
const user = (id: number) => db.prepare('SELECT * FROM users WHERE id=?').get(id) as UserRow;
const LISTS = [
  { archived: false, project: 'p1' }, { archived: false, project: 'none' },
  { archived: false, project: null }, { archived: true, project: null }, { archived: true, project: 'p1' },
];
const query = (list: (typeof LISTS)[number], userId: number, columns = 'id') => ({
  sql: chatListSql({ ...list, columns, scope: [businessScopeSql(user(userId), 'conversations')] }),
  params: [userId, ...(chatListTakesProject(list) ? [list.project] : [])],
});
const ids = (list: (typeof LISTS)[number], userId = 1) => {
  const { sql, params } = query(list, userId);
  return (db.prepare(sql).all(...params) as { id: string }[]).map((r) => r.id);
};
const plan = (sql: string, params: unknown[] = []) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.exec(`
    INSERT INTO users(id,email,display_name,role) VALUES(1,'o@example.com','Owner','owner'),(2,'m@example.com','Member','member');
    INSERT INTO projects(id,slug,name) VALUES('p1','p1','P1'),('p2','p2','P2');
    INSERT INTO business_teams(id,name,owner_id) VALUES('b1','Business',1);
  `);
  const add = db.prepare(`INSERT INTO conversations(id,assistant_id,user_id,visibility,provider,native_session_id,channel,project_id,archived,side_chat_of,pin_order,business_team_id,last_active_at)
    VALUES(@id,1,@user,@visibility,'claude',@id,@channel,@project,@archived,@side,@pin,@business,@at)`);
  const chat = (id: string, day: string, extra: Record<string, unknown> = {}) => add.run({
    id, user: 1, visibility: 'team', channel: 'web', project: null, archived: 0, side: null, pin: null, business: null, at: `2026-12-${day} 12:00:00`, ...extra,
  });
  chat('loose', '10');
  chat('p1-old', '11', { project: 'p1' });
  chat('p1-new', '15', { project: 'p1' });
  chat('p1-pinned', '01', { project: 'p1', pin: 0 });
  chat('p1-private', '14', { project: 'p1', visibility: 'private' });
  chat('p1-member', '13', { project: 'p1', visibility: 'private', user: 2 });
  chat('p1-business', '12', { project: 'p1', business: 'b1' });
  chat('p1-side', '20', { project: 'p1', side: 'p1-new' });
  chat('p1-archived', '19', { project: 'p1', archived: 1 });
  chat('p2-only', '16', { project: 'p2' });
  ['run-routine', 'run-failed', 'run-important', 'run-orphan'].forEach((id, i) => chat(id, `2${i + 1}`, { channel: 'automation', project: 'p1' }));
  db.exec(`
    INSERT INTO scheduled_tasks(id,user_id,assistant_id,name,prompt,schedule_json,timezone,provider)
      SELECT 't-'||value,1,1,value,'x','{"type":"daily","time":"09:00"}','UTC','claude' FROM json_each('["run-routine","run-failed","run-important"]');
    INSERT INTO scheduled_task_runs(id,scheduled_task_id,conversation_id,scheduled_for,trigger,status,important,started_at)
      VALUES('r1','t-run-routine','run-routine','2026-12-17','scheduled','completed',0,'2026-12-17'),
            ('r2','t-run-failed','run-failed','2026-12-17','scheduled','failed',0,'2026-12-17'),
            ('r3','t-run-important','run-important','2026-12-17','scheduled','completed',1,'2026-12-17');
  `);
});
afterEach(() => db.close());

describe('chat list and search queries that run every few seconds', () => {
  it('lists the right chats in order for each view', () => {
    expect(ids(LISTS[0]!)).toEqual(['p1-pinned', 'p1-new', 'p1-private', 'p1-business', 'p1-old']);
    expect(ids(LISTS[1]!)).toEqual(['run-orphan', 'run-important', 'run-failed', 'loose']);
    expect(ids(LISTS[2]!)).toEqual(['p1-pinned', 'run-orphan', 'run-important', 'run-failed', 'p2-only', 'p1-new', 'p1-private', 'p1-business', 'p1-old', 'loose']);
    expect(ids(LISTS[3]!)).toEqual(['p1-archived']);
    expect(ids(LISTS[4]!)).toEqual(['p1-archived']);
    expect(ids(LISTS[0]!, 2)).toEqual(['p1-pinned', 'p1-new', 'p1-member', 'p1-old']);
  });

  it('returns the same rows with and without the indexes', () => {
    const all = () => [1, 2].map((u) => LISTS.map((list) => { const q = query(list, u, 'conversations.*'); return db.prepare(q.sql).all(...q.params); }));
    const due = () => db.prepare(SEARCH_DUE_SQL).all();
    const before = [all(), due()];
    db.exec('DROP INDEX idx_conversations_open_list; DROP INDEX idx_conversations_activity');
    expect([all(), due()]).toEqual(before);
  });

  it('reads open lists and due search work through their indexes', () => {
    for (const list of LISTS.filter((l) => !l.archived)) {
      const { sql, params } = query(list, 1, 'conversations.*');
      expect(plan(sql, params)[0]).toBe('SEARCH conversations USING INDEX idx_conversations_open_list (archived=? AND side_chat_of=?)');
    }
    expect(plan(SEARCH_DUE_SQL)[0]).toBe('SCAN c USING COVERING INDEX idx_conversations_activity');
  });
});
