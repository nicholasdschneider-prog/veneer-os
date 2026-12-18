import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ConversationRow } from '../db/db.js';
import { approvingTurn, BUILD_REFUSAL, buildApproverIds } from './buildApproval.js';

/** A standing build pass is an approver's lasting yes for one automated lane:
 * its scheduled runs in one project may queue builds from brief files in one
 * folder, within a rate cap, until the approver revokes it. */
export interface StandingPassRow {
  id: string;
  project_id: string;
  label: string;
  brief_dir: string;
  repo_dir: string;
  scope_note: string;
  daily_cap: number;
  weekly_cap: number;
  scheduled_task_id: string | null;
  approver_user_id: number;
  granted_via: string;
  granted_at: string;
  revoked_at: string | null;
  revoked_by_user_id: number | null;
  revoked_note: string | null;
}

export interface StandingPassUseRow {
  id: number;
  pass_id: string;
  brief_path: string;
  conversation_id: string;
  scheduled_task_id: string | null;
  job_id: number | null;
  title: string;
  created_at: string;
}

export const STANDING_BRIEF_MAX_BYTES = 100_000;
const DESTRUCTIVE_SQL = /\b(DROP\s+(TABLE|COLUMN|SCHEMA|DATABASE)|TRUNCATE\s+(TABLE\s+)?[`"\w])/i;

/** What every build queued under a standing pass must obey, whatever the brief says. */
export function standingPassConditions(pass: StandingPassRow): string {
  return [
    `Standing build pass conditions (${pass.label}, granted by the owner; these override the brief):`,
    `- Change only files under ${pass.repo_dir} in this project.`,
    '- Release to staging first and verify there; then release to production through the existing deploy.sh flow.',
    '- After each release, check the change on screen as the test user and record what you saw.',
    '- Not covered by this pass: schema-destroying migrations (dropping or truncating tables or columns, deleting data), authentication or permission changes, billing, and secrets or environment settings. If the work needs any of these, stop before changing them and raise_decision to Nick in one sentence.',
    '- When finished, report the build number and the result to the lane that wrote the brief.',
  ].join('\n');
}

export class StandingPassRefusal extends Error {}

function projectDir(db: Database.Database, dataDir: string, projectId: string): string | null {
  const row = db.prepare('SELECT slug, root_dir FROM projects WHERE id = ?').get(projectId) as { slug: string; root_dir: string | null } | undefined;
  if (!row) return null;
  return row.root_dir || path.join(dataDir, 'workspaces', 'projects', row.slug);
}

function cleanRelative(input: string, what: string): string {
  const raw = input.trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[a-z]:/i.test(raw)) throw new StandingPassRefusal(`${what} must be a path relative to the project folder`);
  const norm = path.posix.normalize(raw).replace(/\/+$/, '');
  if (norm === '.' || norm === '..' || norm.startsWith('../')) throw new StandingPassRefusal(`${what} must stay inside the project folder`);
  return norm;
}

function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function getStandingPass(db: Database.Database, id: string): StandingPassRow | undefined {
  return db.prepare('SELECT * FROM standing_build_passes WHERE id = ?').get(id) as StandingPassRow | undefined;
}

export function listStandingPasses(db: Database.Database, opts: { projectId?: string; includeRevoked?: boolean } = {}) {
  const passes = db
    .prepare(
      `SELECT * FROM standing_build_passes
        WHERE (? IS NULL OR project_id = ?) AND (? = 1 OR revoked_at IS NULL)
        ORDER BY granted_at DESC, rowid DESC`,
    )
    .all(opts.projectId ?? null, opts.projectId ?? null, opts.includeRevoked ? 1 : 0) as StandingPassRow[];
  const uses = db.prepare(
    "SELECT * FROM standing_build_pass_uses WHERE pass_id = ? AND created_at > datetime('now', '-7 days') ORDER BY created_at DESC, id DESC",
  );
  return passes.map((pass) => {
    const recent = uses.all(pass.id) as StandingPassUseRow[];
    return { ...pass, usesLast7Days: recent, usedToday: usedSince(db, pass.id, '-1 day'), usedThisWeek: recent.length };
  });
}

function usedSince(db: Database.Database, passId: string, window: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM standing_build_pass_uses WHERE pass_id = ? AND created_at > datetime(\'now\', ?)').get(passId, window) as { n: number }).n;
}

type Requester = { user?: { id: number }; agentConversationId?: string; agentExecutionConversationId?: string };

/** The approver acting: their own turn in a chat, or the approver calling directly. */
function approverActing(db: Database.Database, req: Requester): number | null {
  if (!req.agentConversationId) return req.user && buildApproverIds(db).includes(req.user.id) ? req.user.id : null;
  return approvingTurn(db, req.agentExecutionConversationId ?? req.agentConversationId)?.actorUserId ?? null;
}

export function grantStandingPass(
  db: Database.Database,
  req: Requester,
  input: { projectId: string; label: string; briefDir: string; repoDir: string; dailyCap: number; weeklyCap: number; note: string },
): StandingPassRow {
  const approver = approverActing(db, req);
  if (approver === null) throw new StandingPassRefusal('Only Nick can grant a standing build pass, in his own turn. ' + BUILD_REFUSAL);
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(input.projectId)) throw new StandingPassRefusal('Project not found');
  const label = input.label.trim();
  const note = input.note.trim();
  if (!label || label.length > 120) throw new StandingPassRefusal('label must be 1-120 characters');
  if (!note || note.length > 2000) throw new StandingPassRefusal('note must quote what Nick approved (1-2000 characters)');
  if (!Number.isSafeInteger(input.dailyCap) || input.dailyCap < 1 || input.dailyCap > 10) throw new StandingPassRefusal('daily_cap must be 1-10');
  if (!Number.isSafeInteger(input.weeklyCap) || input.weeklyCap < input.dailyCap || input.weeklyCap > 30) throw new StandingPassRefusal('weekly_cap must be between daily_cap and 30');
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO standing_build_passes (id, project_id, label, brief_dir, repo_dir, scope_note, daily_cap, weekly_cap, approver_user_id, granted_via)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, input.projectId, label, cleanRelative(input.briefDir, 'brief_dir'), cleanRelative(input.repoDir, 'repo_dir'), note,
    input.dailyCap, input.weeklyCap, approver, req.agentConversationId ? `turn in chat ${req.agentConversationId}` : 'direct request',
  );
  return getStandingPass(db, id)!;
}

export function revokeStandingPass(db: Database.Database, req: Requester, id: string, note?: string): StandingPassRow {
  const approver = approverActing(db, req);
  if (approver === null) throw new StandingPassRefusal('Only Nick can revoke a standing build pass, in his own turn.');
  const pass = getStandingPass(db, id);
  if (!pass) throw new StandingPassRefusal('Standing build pass not found');
  if (!pass.revoked_at) {
    db.prepare("UPDATE standing_build_passes SET revoked_at = datetime('now'), revoked_by_user_id = ?, revoked_note = ? WHERE id = ? AND revoked_at IS NULL")
      .run(approver, note?.trim().slice(0, 500) || null, id);
  }
  return getStandingPass(db, id)!;
}

export interface StandingClaim {
  pass: StandingPassRow;
  use: StandingPassUseRow;
  briefPath: string;
  briefText: string;
}

/** Reserve one use of a standing pass for this chat's enqueue. Refuses with a
 * plain reason when anything is out of scope; nothing is reserved then. */
export function claimStandingPass(
  db: Database.Database,
  dataDir: string,
  conv: Pick<ConversationRow, 'id' | 'project_id'>,
  input: { passId: string; briefPath: string; title: string },
): StandingClaim {
  const pass = getStandingPass(db, input.passId);
  if (!pass) throw new StandingPassRefusal('Standing build pass not found');
  if (pass.revoked_at) throw new StandingPassRefusal(`Standing build pass "${pass.label}" was revoked ${pass.revoked_at} UTC; this build needs Nick.`);
  if (conv.project_id !== pass.project_id) throw new StandingPassRefusal('This standing build pass belongs to a different project');
  const run = db
    .prepare(
      `SELECT r.scheduled_task_id FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id = r.scheduled_task_id
        WHERE r.conversation_id = ? AND r.status IN ('queued','running') AND t.project_id = ?
        ORDER BY r.started_at DESC LIMIT 1`,
    )
    .get(conv.id, pass.project_id) as { scheduled_task_id: string } | undefined;
  if (!run) throw new StandingPassRefusal('A standing build pass works only from a scheduled run of its lane in its project');
  if (pass.scheduled_task_id && pass.scheduled_task_id !== run.scheduled_task_id)
    throw new StandingPassRefusal('This standing build pass is bound to a different scheduled task');

  const briefPath = cleanRelative(input.briefPath, 'brief_path');
  const briefDir = cleanRelative(pass.brief_dir, 'brief_dir');
  if (!briefPath.startsWith(`${briefDir}/`) || !briefPath.toLowerCase().endsWith('.md'))
    throw new StandingPassRefusal(`brief_path must be a .md file under ${briefDir}/`);
  const root = projectDir(db, dataDir, pass.project_id);
  if (!root) throw new StandingPassRefusal('Project folder not found');
  let real: string;
  let realDir: string;
  try {
    real = fs.realpathSync(path.join(root, briefPath));
    realDir = fs.realpathSync(path.join(root, briefDir));
  } catch {
    throw new StandingPassRefusal(`Brief file not found: ${briefPath}`);
  }
  if (!within(real, realDir)) throw new StandingPassRefusal(`brief_path must stay inside ${briefDir}/`);
  const stat = fs.statSync(real);
  if (!stat.isFile() || stat.size === 0 || stat.size > STANDING_BRIEF_MAX_BYTES)
    throw new StandingPassRefusal(`The brief must be a non-empty file of at most ${STANDING_BRIEF_MAX_BYTES} bytes`);
  const briefText = fs.readFileSync(real, 'utf8');
  if (DESTRUCTIVE_SQL.test(briefText))
    throw new StandingPassRefusal('The brief includes a schema-destroying change (DROP or TRUNCATE), which this standing pass does not cover; raise it to Nick.');

  const title = input.title.trim().slice(0, 200);
  const use = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM standing_build_pass_uses WHERE pass_id = ? AND brief_path = ?').get(pass.id, briefPath) as StandingPassUseRow | undefined;
    if (existing)
      throw new StandingPassRefusal(
        existing.job_id
          ? `This brief was already queued as build #${existing.job_id}. Write a new brief file for another attempt.`
          : 'This brief is being queued right now.',
      );
    const today = usedSince(db, pass.id, '-1 day');
    const week = usedSince(db, pass.id, '-7 days');
    if (today >= pass.daily_cap || week >= pass.weekly_cap)
      throw new StandingPassRefusal(
        `Rate cap reached (${today}/${pass.daily_cap} in the last day, ${week}/${pass.weekly_cap} in the last 7 days). Leave the brief and try on a later run.`,
      );
    if (!pass.scheduled_task_id) {
      const bound = db.prepare('UPDATE standing_build_passes SET scheduled_task_id = ? WHERE id = ? AND scheduled_task_id IS NULL').run(run.scheduled_task_id, pass.id);
      if (bound.changes !== 1 && getStandingPass(db, pass.id)?.scheduled_task_id !== run.scheduled_task_id)
        throw new StandingPassRefusal('This standing build pass is bound to a different scheduled task');
    }
    const result = db
      .prepare('INSERT INTO standing_build_pass_uses (pass_id, brief_path, conversation_id, scheduled_task_id, title) VALUES (?, ?, ?, ?, ?)')
      .run(pass.id, briefPath, conv.id, run.scheduled_task_id, title);
    return db.prepare('SELECT * FROM standing_build_pass_uses WHERE id = ?').get(result.lastInsertRowid) as StandingPassUseRow;
  })();
  return { pass: getStandingPass(db, pass.id)!, use, briefPath, briefText };
}

/** Record the queued job, or release the reservation when nothing was queued. */
export function settleStandingPassUse(db: Database.Database, useId: number, jobId: number | null): void {
  if (jobId === null) db.prepare('DELETE FROM standing_build_pass_uses WHERE id = ? AND job_id IS NULL').run(useId);
  else db.prepare('UPDATE standing_build_pass_uses SET job_id = ? WHERE id = ?').run(jobId, useId);
}
