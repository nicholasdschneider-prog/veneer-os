-- Follow-through step 5 (build #1505): a free check before a scheduled automation
-- starts a bot. No row means the automation runs every time, as before.
CREATE TABLE scheduled_task_prechecks (
  task_id TEXT PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_signature TEXT,
  last_checked_at TEXT,
  last_full_run_at TEXT,
  last_reason TEXT,
  last_error TEXT,
  skips INTEGER NOT NULL DEFAULT 0
);
-- Lippert dropship placement: 442 of its 500 runs in the week to Dec 31 found nothing
-- to do. New candidates already start it at once by event; this only spares the
-- 15-minute backup runs while the queue is unchanged, one hour at most, 30 minutes after a blocked pass and never after an unknown one.
INSERT INTO scheduled_task_prechecks (task_id, config_json)
SELECT id, '{"kind":"http_json","urls":["https://orderops-dev-web-production.up.railway.app/api/vendor-orders/dropship-queue?limit=50"],"secret":{"name":"ORDEROPS_SAGE_BOT_CREDENTIAL","project":"ervp","config":"prd"},"ignoreKeys":["checkedAt","hoursSinceOrder"],"maxSkipMinutes":60}'
  FROM scheduled_tasks WHERE id = '9c72a42a-40df-4477-9ba6-07f74ac08bf3';
