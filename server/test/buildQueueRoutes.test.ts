import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import type { AppContext } from '../src/context.js';
import type { BuildQueueRow, UserRow } from '../src/db/db.js';
import { createBuildQueueRouter } from '../src/routes/buildQueue.js';
import { writeDiskFloorStatus } from '../src/runner/diskFloorStatus.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
let db: Database.Database;
let server: Server;
let base: string;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-routes-'));
const moves: unknown[] = [];

beforeAll(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'owner@example.com', 'Owner', 'owner')").run();
  db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (2, 'member@example.com', 'Member', 'member')").run();
  db.prepare("INSERT INTO projects (id, slug, name, instructions) VALUES ('project-1', 'alpha', 'Alpha', '')").run();
  const platformDev = db.prepare("SELECT id FROM assistants WHERE slug = 'platform-dev'").get() as { id: number };
  db.prepare(
    `INSERT INTO conversations
      (id, assistant_id, user_id, visibility, project_id, title, provider, native_session_id, channel)
     VALUES ('build-chat', ?, 1, 'private', 'project-1', 'Queue sidebar', 'codex', 'native', 'web')`,
  ).run(platformDev.id);
  db.prepare(
    `INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, channel)
     VALUES ('unfiled-chat', ?, 1, 'Loose build', 'codex', 'native-2', 'web')`,
  ).run(platformDev.id);
  const assistant = db.prepare("SELECT id FROM assistants WHERE slug = 'assistant'").get() as { id: number };
  db.prepare(
    `INSERT INTO conversations (id, assistant_id, user_id, project_id, title, provider, native_session_id, channel)
     VALUES ('member-build', ?, 2, 'project-1', 'Member build', 'claude', 'native-3', 'web')`,
  ).run(assistant.id);
  db.prepare(
    `INSERT INTO conversations
       (id, assistant_id, user_id, title, provider, native_session_id, channel, archived, origin_conversation_id)
     VALUES ('archived-build', ?, 1, 'Archived build', 'codex', 'native-4', 'web', 1, 'queue-parent')`,
  ).run(platformDev.id);
  db.prepare(
    "INSERT INTO todos (id, title, state, conversation_id) VALUES ('archived-build-todo', 'Archived build', 'done', 'archived-build')",
  ).run();
  db.prepare(
    `INSERT INTO build_queue (id, user_id, conversation_id, title, brief, status, created_at, started_at)
     VALUES (7, 1, 'build-chat', 'Expose the queue', 'Build it.', 'running', '2026-07-21 10:00:00', '2026-07-21 10:01:00')`,
  ).run();
  db.prepare(
    `INSERT INTO build_queue (id, user_id, conversation_id, title, brief, status, created_at)
     VALUES (8, 1, 'unfiled-chat', 'Second build', 'Build it next.', 'queued', '2026-07-21 10:02:00')`,
  ).run();
  db.prepare(
    `INSERT INTO build_queue (id, user_id, conversation_id, scope_key, title, brief, status, created_at)
     VALUES (9, 2, 'member-build', 'project:project-1', 'Member project build', 'Build it.', 'queued', '2026-07-21 10:03:00')`,
  ).run();

  const users = db.prepare('SELECT * FROM users WHERE id = ?');
  const listBuildQueue = async () => db.prepare('SELECT * FROM build_queue ORDER BY id').all() as BuildQueueRow[];
  const statusOf = async (conversationId: string) => conversationId === 'build-chat' ? 'needs_you' as const : 'idle' as const;
  const enqueueBuild = async (conversationId: string, title: string, brief: string) => {
    const conversation = db.prepare('SELECT archived FROM conversations WHERE id = ?').get(conversationId) as
      | { archived: number }
      | undefined;
    if (!conversation || conversation.archived) return { ok: false as const, error: 'not_found' as const };
    const job: BuildQueueRow = {
      id: 10,
      user_id: 1,
      conversation_id: conversationId,
      scope_key: 'source',
      title,
      brief,
      status: 'queued',
      error: null,
      created_at: '2026-07-23 10:00:00',
      started_at: null,
      finished_at: null,
      sort_key: 10,
    };
    return { ok: true as const, job, position: 3, disposition: 'enqueued' as const };
  };
  const resolveBuild = async (jobId: number, action: 'retry' | 'skip') => {
    const job = db.prepare('SELECT * FROM build_queue WHERE id = ?').get(jobId) as BuildQueueRow | undefined;
    if (!job) return { ok: false as const, error: 'not_found' as const };
    if (action !== 'skip' || (job.status !== 'queued' && job.status !== 'failed')) {
      return { ok: false as const, error: 'invalid_status' as const };
    }
    db.prepare("UPDATE build_queue SET status = 'skipped' WHERE id = ?").run(jobId);
    return {
      ok: true as const,
      job: db.prepare('SELECT * FROM build_queue WHERE id = ?').get(jobId) as BuildQueueRow,
    };
  };
  const moveBuild = async (jobId: number, target: unknown, actor: unknown) => {
    const job = db.prepare('SELECT * FROM build_queue WHERE id = ?').get(jobId) as BuildQueueRow | undefined;
    if (!job) return { ok: false as const, error: 'not_found' as const };
    if (job.status !== 'queued') return { ok: false as const, error: 'not_movable' as const };
    moves.push({ jobId, target, actor });
    db.prepare("INSERT INTO build_queue_reorders (job_id, scope_key, actor_user_id, actor_label, via, old_position, new_position, authority_note) VALUES (?, ?, ?, ?, ?, 2, 1, ?)")
      .run(jobId, job.scope_key, (actor as { userId: number }).userId, (actor as { label: string }).label, (actor as { via: string }).via, (actor as { authorityNote?: string }).authorityNote ?? null);
    return { ok: true as const, job, oldPosition: 2, newPosition: 1, changed: true, queue: [job] };
  };
  const buildQueueHistory = async () => db.prepare('SELECT r.*, b.title AS job_title, b.status AS job_status FROM build_queue_reorders r JOIN build_queue b ON b.id = r.job_id ORDER BY r.id DESC').all();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = users.get(Number(req.headers['x-user'] ?? 1)) as UserRow;
    if (typeof req.headers['x-agent'] === 'string') req.agentConversationId = req.headers['x-agent'];
    next();
  });
  app.use(
    '/api/build-queue',
    createBuildQueueRouter({
      db,
      config: { dataDir },
      manager: { enqueueBuild, listBuildQueue, resolveBuild, statusOf, moveBuild, buildQueueHistory },
    } as unknown as AppContext),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  server.close();
  db.close();
});

describe('build queue routes', () => {
  it('requires an approved member for shared business bot training queues and audits the member, denying viewers and outsiders', async () => {
    db.prepare("INSERT INTO business_teams(id,name,owner_id) VALUES('training','Training',1)").run();
    db.prepare("INSERT INTO business_team_members(team_id,user_id,role) VALUES('training',2,'member')").run();
    db.prepare(`INSERT INTO conversations(id,assistant_id,user_id,project_id,business_team_id,visibility,provider,native_session_id,channel)
      SELECT 'training-chat',id,1,'project-1','training','team','codex','training-native','web' FROM assistants WHERE slug='assistant'`).run();
    db.prepare("INSERT INTO bot_registrations(conversation_id,name,registered_by,active) VALUES('training-chat','Training',1,1)").run();
    db.prepare("INSERT INTO business_bot_members(conversation_id,team_id,role) VALUES('training-chat','training','bot')").run();
    const enqueue = () => fetch(`${base}/api/build-queue`, {method:'POST',headers:{'Content-Type':'application/json','x-user':'2'},body:JSON.stringify({sourceConversationId:'training-chat',title:'Save training',brief:'Preserve correction'})});
    // Nick approves code work for now: a member's request is refused until the approver setting includes them.
    expect((await enqueue()).status).toBe(403);
    db.prepare("INSERT INTO settings(key,value_json) VALUES('build_approver_user_ids','[1,2]')").run();
    expect((await enqueue()).status).toBe(201);
    expect(db.prepare("SELECT actor_id,action FROM business_audit WHERE team_id='training'").get()).toEqual({actor_id:2,action:'build.enqueued'});
    db.prepare("DELETE FROM settings WHERE key='build_approver_user_ids'").run();
    db.prepare("UPDATE business_team_members SET role='viewer' WHERE team_id='training'").run();
    db.prepare("INSERT INTO settings(key,value_json) VALUES('build_approver_user_ids','[1,2]')").run();
    expect((await enqueue()).status).toBe(404);
    db.prepare("DELETE FROM business_team_members WHERE team_id='training'").run();
    expect((await enqueue()).status).toBe(404);
  });

  it('enriches the existing queue with chat and project context', async () => {
    const response = await fetch(`${base}/api/build-queue`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      jobs: [
        {
          id: 7,
          conversationId: 'build-chat',
          conversationTitle: 'Queue sidebar',
          assistantName: 'Platform Dev',
          provider: 'codex',
          projectId: 'project-1',
          projectName: 'Alpha',
          scopeKey: 'source',
          position: 1,
          title: 'Expose the queue',
          status: 'running',
          conversationStatus: 'needs_you',
          createdAt: '2026-07-21 10:00:00',
          startedAt: '2026-07-21 10:01:00',
        },
        {
          id: 8,
          conversationId: 'unfiled-chat',
          conversationTitle: 'Loose build',
          projectId: null,
          projectName: null,
          scopeKey: 'source',
          position: 2,
          title: 'Second build',
          status: 'queued',
          conversationStatus: 'idle',
        },
        {
          id: 9,
          conversationId: 'member-build',
          assistantName: 'Assistant',
          projectId: 'project-1',
          scopeKey: 'project:project-1',
          position: 1,
          status: 'queued',
        },
      ],
    });
  });

  it('marks queued builds paused while the runner reports a fresh disk floor', async () => {
    const floor = { diskBlocked: true, freeBytes: 10.8 * 1024 ** 3, sinceAt: '2026-11-12T15:15:00.000Z', resumeAtBytes: 12 * 1024 ** 3, updatedAt: new Date().toISOString() };
    writeDiskFloorStatus(db, floor);
    try {
      const body = await (await fetch(`${base}/api/build-queue`)).json() as { diskFloor: { line: string } | null; jobs: Array<{ id: number; diskFloor?: unknown }> };
      expect(body.diskFloor?.line).toBe('Paused: disk low (10.8 GiB free, needs 12.0). Builds and bot wake-ups resume automatically once space is freed.');
      expect(body.jobs.find((job) => job.id === 7)?.diskFloor).toBeUndefined();
      expect(body.jobs.find((job) => job.id === 8)?.diskFloor).toMatchObject({ freeBytes: floor.freeBytes, resumeAtBytes: floor.resumeAtBytes });
      writeDiskFloorStatus(db, { ...floor, diskBlocked: false });
      const clear = await (await fetch(`${base}/api/build-queue`)).json() as { diskFloor: unknown; jobs: Array<{ diskFloor?: unknown }> };
      expect(clear.diskFloor).toBeNull();
      expect(clear.jobs.every((job) => job.diskFloor === undefined)).toBe(true);
    } finally {
      db.prepare("DELETE FROM settings WHERE key = 'runner_disk_floor'").run();
    }
  });

  it('shows Team queued work and hides another user’s Private queued work', async () => {
    const response = await fetch(`${base}/api/build-queue`, { headers: { 'x-user': '2' } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      jobs: [
        { id: 8, conversationId: 'unfiled-chat', position: 2 },
        { id: 9, conversationId: 'member-build', position: 1 },
      ],
    });
  });

  it('lets a bot chat queue once with the build pass Nick sent it, and refuses without one', async () => {
    const post = (buildPass?: string) => fetch(`${base}/api/build-queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-agent': 'unfiled-chat' },
      body: JSON.stringify({ sourceConversationId: 'unfiled-chat', title: 'Desk toggle', brief: 'Add the toggle.', ...(buildPass ? { buildPass } : {}) }),
    });
    expect((await post()).status).toBe(403);
    db.prepare(
      `INSERT INTO build_passes (id, source_conversation_id, source_turn_at, approver_user_id, target_conversation_id, scope_note, expires_at)
       VALUES ('pass-1', 'archer', '2026-10-29 12:00:00', 1, 'unfiled-chat', 'queue the desk Tasks toggle fix', datetime('now', '+1 hour'))`,
    ).run();
    expect((await post('other-pass')).status).toBe(403);
    const first = await post('pass-1');
    expect(first.status).toBe(201);
    const body = (await first.json()) as { job: { brief: string } };
    expect(body.job.brief).toContain('Approved by Owner with build pass pass-1 from chat archer');
    expect(db.prepare("SELECT used_at IS NOT NULL AS used, used_by_job_id FROM build_passes WHERE id = 'pass-1'").get()).toEqual({ used: 1, used_by_job_id: 10 });
    expect((await post('pass-1')).status).toBe(403);
    expect((await post()).status).toBe(403);
  });

  it('lets a scheduled lane queue a brief file under a standing pass, once, with fixed conditions', async () => {
    const assistant = db.prepare("SELECT id FROM assistants WHERE slug = 'assistant'").get() as { id: number };
    db.prepare(
      `INSERT INTO conversations (id, assistant_id, user_id, project_id, title, provider, native_session_id, channel)
       VALUES ('lane-run', ?, 1, 'project-1', 'Lane run', 'claude', 'native-lane', 'automation')`,
    ).run(assistant.id);
    db.prepare("INSERT INTO scheduled_tasks (id, user_id, assistant_id, project_id, name, prompt, schedule_json, timezone, provider) VALUES ('lane', 1, ?, 'project-1', 'Lane', 'p', '{}', 'UTC', 'claude')").run(assistant.id);
    db.prepare("INSERT INTO scheduled_task_runs (id, scheduled_task_id, conversation_id, scheduled_for, trigger, status) VALUES ('lane-r1', 'lane', 'lane-run', datetime('now'), 'scheduled', 'running')").run();
    const dir = path.join(dataDir, 'workspaces/projects/alpha/gaps');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'g1.md'), '# Gap g1\nFix it.\n');
    db.prepare(
      `INSERT INTO standing_build_passes (id, project_id, label, brief_dir, repo_dir, scope_note, daily_cap, weekly_cap, approver_user_id, granted_via)
       VALUES ('sp', 'project-1', 'Gap lane', 'gaps', 'app', 'zero taps', 2, 5, 1, 'test')`,
    ).run();
    const post = (extra: Record<string, string>) => fetch(`${base}/api/build-queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-agent': 'lane-run' },
      body: JSON.stringify({ sourceConversationId: 'lane-run', title: 'Gap g1', brief: 'From the nightly lane.', ...extra }),
    });
    expect((await post({ standingPass: 'sp' })).status).toBe(400);
    const res = await post({ standingPass: 'sp', briefPath: 'gaps/g1.md' });
    expect(res.status).toBe(201);
    const { job } = (await res.json()) as { job: { title: string; brief: string } };
    expect(job.title).toBe('[Standing pass] Gap g1');
    expect(job.brief).toContain('# Gap g1');
    expect(job.brief).toContain('Change only files under app');
    expect(job.brief).toContain('Approved by Owner with standing build pass sp');
    expect(db.prepare("SELECT job_id FROM standing_build_pass_uses WHERE pass_id = 'sp'").get()).toEqual({ job_id: 10 });
    const again = await post({ standingPass: 'sp', briefPath: 'gaps/g1.md' });
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toContain('already queued as build #10');
    const list = await (await fetch(`${base}/api/build-queue/standing-passes`)).json() as { passes: Array<{ id: string; usedToday: number }> };
    expect(list.passes.find((p) => p.id === 'sp')?.usedToday).toBe(1);
    db.prepare("DELETE FROM settings WHERE key = 'build_approver_user_ids'").run();
    expect((await fetch(`${base}/api/build-queue/standing-passes/sp/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user': '2' }, body: '{}' })).status).toBe(403);
    expect((await fetch(`${base}/api/build-queue/standing-passes/sp/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(200);
  });

  it('reactivates an archived source chat before enqueueing it', async () => {
    const response = await fetch(`${base}/api/build-queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceConversationId: 'archived-build',
        title: 'Resume archived work',
        brief: 'Continue the requested implementation.',
      }),
    });
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      job: { conversation_id: 'archived-build', title: 'Resume archived work' },
    });
    expect(
      db.prepare("SELECT archived, origin_conversation_id FROM conversations WHERE id = 'archived-build'").get(),
    ).toEqual({ archived: 0, origin_conversation_id: 'queue-parent' });
    expect(db.prepare("SELECT state FROM todos WHERE id = 'archived-build-todo'").get()).toEqual({ state: 'active' });
  });

  it('moves a queued build for its manager, refuses a running one, and shows the move in history', async () => {
    const bad = await fetch(`${base}/api/build-queue/9/move`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user': '2' }, body: JSON.stringify({ position: 1, before: 7 }) });
    expect(bad.status).toBe(400);
    const running = await fetch(`${base}/api/build-queue/7/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ position: 2 }) });
    expect(running.status).toBe(409);
    await expect(running.json()).resolves.toMatchObject({ ok: false, error: 'not_movable' });
    const hidden = await fetch(`${base}/api/build-queue/7/move`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user': '2' }, body: JSON.stringify({ position: 2 }) });
    expect(hidden.status).toBe(404);
    const moved = await fetch(`${base}/api/build-queue/9/move`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user': '2' }, body: JSON.stringify({ before: 7 }) });
    expect(moved.status).toBe(200);
    await expect(moved.json()).resolves.toMatchObject({ ok: true, oldPosition: 2, newPosition: 1, changed: true, queue: [{ id: 9, position: 1 }] });
    expect(moves).toEqual([{ jobId: 9, target: { before: 7 }, actor: { userId: 2, label: 'Member', via: 'ui' } }]);
    const history = await fetch(`${base}/api/build-queue/history?scopeKey=project:project-1`, { headers: { 'x-user': '2' } });
    expect(history.status).toBe(200);
    await expect(history.json()).resolves.toMatchObject({ ok: true, entries: [{ jobId: 9, jobTitle: 'Member project build', actorLabel: 'Member', via: 'ui', oldPosition: 2, newPosition: 1 }] });
  });

  it('lets a bot move a build only inside its own workspace, with the human direction it followed', async () => {
    const post = (agent: string, body: Record<string, unknown>) => fetch(`${base}/api/build-queue/9/move`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user': '2', 'x-agent': agent }, body: JSON.stringify(body),
    });
    const noNote = await post('member-build', { position: 1 });
    expect(noNote.status).toBe(400);
    await expect(noNote.json()).resolves.toMatchObject({ ok: false, error: expect.stringContaining('authority_note') });
    // unfiled-chat is an unfiled Platform Dev chat, so its queue is the Veneer source, not project-1.
    const crossScope = await post('unfiled-chat', { position: 1, authority_note: 'Nick in chat: move it' });
    expect(crossScope.status).toBe(404);
    const before = moves.length;
    const moved = await post('member-build', { after: 7, authority_note: 'James thread eeab8d3e: #9 right after #7' });
    expect(moved.status).toBe(200);
    expect(moves.slice(before)).toEqual([{ jobId: 9, target: { after: 7 }, actor: { userId: 2, label: 'member-build', via: 'bot_tool', authorityNote: 'James thread eeab8d3e: #9 right after #7' } }]);
    const history = await (await fetch(`${base}/api/build-queue/history?scopeKey=project:project-1&limit=1`, { headers: { 'x-user': '2' } })).json();
    expect(history.entries[0]).toMatchObject({ jobId: 9, via: 'bot_tool', actorLabel: 'member-build', authorityNote: 'James thread eeab8d3e: #9 right after #7' });
  });

  it('prevents a member from resolving another user\'s Private-chat build', async () => {
    const response = await fetch(`${base}/api/build-queue/7/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user': '2' },
      body: JSON.stringify({ action: 'skip' }),
    });
    expect(response.status).toBe(404);
  });

  it('lets a member resolve another user\'s Team-chat build', async () => {
    const response = await fetch(`${base}/api/build-queue/8/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user': '2' },
      body: JSON.stringify({ action: 'skip' }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, job: { id: 8, status: 'skipped' } });
  });
});
