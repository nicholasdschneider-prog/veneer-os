import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import {
  claimStandingPass, grantStandingPass, listStandingPasses, revokeStandingPass, settleStandingPassUse, StandingPassRefusal,
} from '../src/buildQueue/standingPass.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
let db: Database.Database;
let root: string;
const BRIEFS = 'repo/concepts/gaps';

function chat(id: string, projectId: string | null = 'p1') {
  db.prepare(
    `INSERT INTO conversations (id, assistant_id, user_id, project_id, title, provider, native_session_id, channel)
     VALUES (?, 1, 1, ?, ?, 'claude', ?, 'automation')`,
  ).run(id, projectId, id, `native-${id}`);
}
function scheduledRun(conversationId: string, taskId = 'lane', status = 'running', projectId = 'p1') {
  db.prepare(
    "INSERT OR IGNORE INTO scheduled_tasks (id, user_id, assistant_id, project_id, name, prompt, schedule_json, timezone, provider) VALUES (?, 1, 1, ?, ?, 'p', '{}', 'UTC', 'claude')",
  ).run(taskId, projectId, taskId);
  db.prepare("INSERT INTO scheduled_task_runs (id, scheduled_task_id, conversation_id, scheduled_for, trigger, status) VALUES (?, ?, ?, datetime('now'), 'scheduled', ?)")
    .run(`run-${conversationId}`, taskId, conversationId, status);
}
function brief(name: string, text = '# Gap\nFix the reply.\nPublish: yes\n') {
  fs.writeFileSync(path.join(root, BRIEFS, name), text);
  return `${BRIEFS}/${name}`;
}
function nickTurn(id: string) {
  db.prepare(
    "INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, channel) VALUES (?, 1, 1, ?, 'claude', ?, 'web')",
  ).run(id, id, `native-${id}`);
  db.prepare("INSERT INTO pending_turns (conversation_id, prompt, actor_user_id, status) VALUES (?, 'p', 1, 'pending')").run(id);
}
const grantInput = { projectId: 'p1', label: 'Gap lane', briefDir: BRIEFS, repoDir: 'repo/app', dailyCap: 2, weeklyCap: 3, note: 'Nick: zero taps for the gap lane' };
const claim = (conversationId: string, passId: string, briefPath: string) =>
  claimStandingPass(db, '/unused', { id: conversationId, project_id: 'p1' }, { passId, briefPath, title: 'Fix gap' });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-pass-'));
  fs.mkdirSync(path.join(root, BRIEFS), { recursive: true });
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'nick@example.com', 'Nick', 'owner')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (2, 'ali@example.com', 'Ali', 'member')").run();
  db.prepare("INSERT INTO projects (id, slug, name, instructions, root_dir) VALUES ('p1', 'p1', 'P1', '', ?)").run(root);
  db.prepare("INSERT INTO projects (id, slug, name, instructions, root_dir) VALUES ('p2', 'p2', 'P2', '', ?)").run(root);
});
afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('standing build passes', () => {
  it('seeds nothing on an install without the MP Health project', () => {
    expect(listStandingPasses(db)).toEqual([]);
  });

  it('grants and revokes only for Nick, in his own turn or directly', () => {
    expect(() => grantStandingPass(db, { user: { id: 2 } }, grantInput)).toThrow(StandingPassRefusal);
    chat('bot-chat');
    expect(() => grantStandingPass(db, { user: { id: 1 }, agentConversationId: 'bot-chat' }, grantInput)).toThrow(StandingPassRefusal);
    nickTurn('nick');
    const pass = grantStandingPass(db, { user: { id: 1 }, agentConversationId: 'nick' }, grantInput);
    expect(pass).toMatchObject({ approver_user_id: 1, brief_dir: BRIEFS, daily_cap: 2, revoked_at: null });
    expect(() => grantStandingPass(db, { user: { id: 1 } }, { ...grantInput, briefDir: '../escape' })).toThrow(/inside the project/);
    expect(() => revokeStandingPass(db, { user: { id: 2 } }, pass.id)).toThrow(StandingPassRefusal);
    expect(revokeStandingPass(db, { user: { id: 1 }, agentConversationId: 'nick' }, pass.id, 'stop').revoked_at).not.toBeNull();
    expect(listStandingPasses(db)).toEqual([]);
  });

  it('lets only a scheduled run in the project use it, and locks it to the first task', () => {
    const pass = grantStandingPass(db, { user: { id: 1 } }, grantInput);
    const file = brief('g1.md');
    chat('human');
    expect(() => claim('human', pass.id, file)).toThrow(/scheduled run/);
    chat('other-project', 'p2');
    scheduledRun('other-project', 'other', 'running', 'p2');
    expect(() => claimStandingPass(db, '/unused', { id: 'other-project', project_id: 'p2' }, { passId: pass.id, briefPath: file, title: 't' })).toThrow(/different project/);
    chat('run1');
    scheduledRun('run1');
    const first = claim('run1', pass.id, file);
    expect(first.briefText).toContain('Publish: yes');
    expect(first.pass.scheduled_task_id).toBe('lane');
    chat('intruder');
    scheduledRun('intruder', 'another-task');
    expect(() => claim('intruder', pass.id, brief('g2.md'))).toThrow(/different scheduled task/);
  });

  it('keeps briefs inside the brief folder and refuses destructive SQL', () => {
    const pass = grantStandingPass(db, { user: { id: 1 } }, grantInput);
    chat('run1');
    scheduledRun('run1');
    fs.writeFileSync(path.join(root, 'repo/secret.md'), 'x');
    expect(() => claim('run1', pass.id, `${BRIEFS}/../../secret.md`)).toThrow(StandingPassRefusal);
    expect(() => claim('run1', pass.id, path.join(root, BRIEFS, 'g1.md'))).toThrow(/relative/);
    expect(() => claim('run1', pass.id, `${BRIEFS}/missing.md`)).toThrow(/not found/);
    expect(() => claim('run1', pass.id, brief('g.txt'))).toThrow(/\.md/);
    fs.symlinkSync(path.join(root, 'repo/secret.md'), path.join(root, BRIEFS, 'link.md'));
    expect(() => claim('run1', pass.id, `${BRIEFS}/link.md`)).toThrow(/inside/);
    expect(() => claim('run1', pass.id, brief('drop.md', 'Migration: ALTER TABLE x DROP COLUMN y;'))).toThrow(/schema-destroying/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM standing_build_pass_uses').get()).toEqual({ n: 0 });
  });

  it('allows one build per brief, enforces the caps, and releases a failed enqueue', () => {
    const pass = grantStandingPass(db, { user: { id: 1 } }, grantInput);
    chat('run1');
    scheduledRun('run1');
    const a = claim('run1', pass.id, brief('a.md'));
    settleStandingPassUse(db, a.use.id, 41);
    expect(() => claim('run1', pass.id, brief('a.md'))).toThrow(/already queued as build #41/);
    const b = claim('run1', pass.id, brief('b.md'));
    settleStandingPassUse(db, b.use.id, null);
    const b2 = claim('run1', pass.id, brief('b.md'));
    settleStandingPassUse(db, b2.use.id, 42);
    expect(() => claim('run1', pass.id, brief('c.md'))).toThrow(/Rate cap reached \(2\/2/);
    db.prepare("UPDATE standing_build_pass_uses SET created_at = datetime('now', '-2 days')").run();
    const c = claim('run1', pass.id, brief('c.md'));
    settleStandingPassUse(db, c.use.id, 43);
    expect(() => claim('run1', pass.id, brief('d.md'))).toThrow(/3\/3 in the last 7 days/);
    const [listed] = listStandingPasses(db);
    expect(listed).toMatchObject({ usedToday: 1, usedThisWeek: 3 });
    revokeStandingPass(db, { user: { id: 1 } }, pass.id);
    db.prepare('DELETE FROM standing_build_pass_uses').run();
    expect(() => claim('run1', pass.id, brief('d.md'))).toThrow(/revoked/);
  });
});
