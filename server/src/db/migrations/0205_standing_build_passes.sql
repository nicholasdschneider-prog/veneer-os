-- A standing build pass: an approver's lasting, scoped yes for one automated
-- lane, so its scheduled runs queue builds without a tap. Revocable; every use
-- is recorded and rate capped.
CREATE TABLE standing_build_passes (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  label               TEXT NOT NULL,
  brief_dir           TEXT NOT NULL,
  repo_dir            TEXT NOT NULL,
  scope_note          TEXT NOT NULL,
  daily_cap           INTEGER NOT NULL CHECK (daily_cap >= 1),
  weekly_cap          INTEGER NOT NULL CHECK (weekly_cap >= 1),
  scheduled_task_id   TEXT,
  approver_user_id    INTEGER NOT NULL REFERENCES users(id),
  granted_via         TEXT NOT NULL,
  granted_at          TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at          TEXT,
  revoked_by_user_id  INTEGER REFERENCES users(id),
  revoked_note        TEXT
);
CREATE INDEX standing_build_passes_project ON standing_build_passes(project_id) WHERE revoked_at IS NULL;

CREATE TABLE standing_build_pass_uses (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  pass_id           TEXT NOT NULL REFERENCES standing_build_passes(id) ON DELETE CASCADE,
  brief_path        TEXT NOT NULL,
  conversation_id   TEXT NOT NULL,
  scheduled_task_id TEXT,
  job_id            INTEGER,
  title             TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (pass_id, brief_path)
);
CREATE INDEX standing_build_pass_uses_recent ON standing_build_pass_uses(pass_id, created_at);

-- Nick, voice call 2026-12-18, approved with build pass 5790f67d: zero-tap
-- builds for the MP Health HealthOps assistant-gap lane. Seeded only on the
-- install that has that project and owner.
INSERT INTO standing_build_passes
  (id, project_id, label, brief_dir, repo_dir, scope_note, daily_cap, weekly_cap, approver_user_id, granted_via)
SELECT 'healthops-assistant-gaps', p.id, 'HealthOps assistant-gap lane',
       'mp-health-marketing/healthops/concepts/assistant-gaps',
       'mp-health-marketing/healthops/app',
       'Nick, voice call 2026-12-18: "They don''t want to tap anything. Pursue the standing build pass from the Veneer platform so code builds require zero taps." Scheduled HealthOps assistant-gap briefs only; no weekly card.',
       2, 5, u.id, 'build pass 5790f67d-7ee9-42b2-9b50-017a7bc4d8e2 (build #1316)'
  FROM projects p JOIN users u ON u.id = 1 AND u.role = 'owner'
 WHERE p.id = '9c808d67-7bd0-45c7-85d5-08c18f8d3ad5';
