-- James API Phase 2 (Nick approved 2026-12-23): every change James makes
-- through /api/james/ui, kept for good. No request or response bodies here:
-- they can hold secrets. status 0 means the request never reported a result.
CREATE TABLE james_ui_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor TEXT NOT NULL DEFAULT 'James',
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  target TEXT NOT NULL,
  area TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0,
  refused TEXT,
  nick_quote TEXT,
  idempotency_key TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX james_ui_actions_target ON james_ui_actions(target, id);
