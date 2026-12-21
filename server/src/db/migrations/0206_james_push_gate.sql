-- James push gate (build #1350, Nick approved 2026-12-21): one allowlist
-- decides every webhook POST. Allowed items are coalesced into one 'batch'
-- POST per 10 minutes, at most 12 non-urgent POSTs per ET day; urgent items
-- POST at once and never count against the cap. Everything else is an inbox
-- row James can pull. SQLite cannot alter a CHECK, so james_pushes is rebuilt
-- with its rows and indexes.
CREATE TABLE james_pushes_v3 (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'heartbeat', 'escalation', 'batch')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'emailed', 'failed', 'deferred_digest', 'email_unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  emailed_to TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at TEXT,
  digest_date TEXT,
  urgent INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0
);
INSERT INTO james_pushes_v3 (id, conversation_id, kind, payload_json, status, attempts, last_error, emailed_to, created_at, finished_at, digest_date)
SELECT id, conversation_id, kind, payload_json, status, attempts, last_error, emailed_to, created_at, finished_at, digest_date FROM james_pushes;
DROP INDEX james_pushes_thread;
DROP INDEX james_pushes_deferred;
DROP TABLE james_pushes;
ALTER TABLE james_pushes_v3 RENAME TO james_pushes;
CREATE INDEX james_pushes_thread ON james_pushes(conversation_id, created_at);
CREATE INDEX james_pushes_deferred ON james_pushes(status) WHERE status = 'deferred_digest';
CREATE INDEX james_pushes_batches ON james_pushes(kind, urgent, created_at);

-- Gate verdict on each event. kind: the push kind (decision_for_nick,
-- question_for_james, final_result, failure, notify, test) or the inbox kind
-- (progress, build_ack, nick_thread, wake_chain_stopped, approved_action_stuck,
-- status_check, duplicate, quiet, status_changed, stale, capped). Legacy rows
-- keep kind NULL.
ALTER TABLE james_push_events ADD COLUMN kind TEXT;
ALTER TABLE james_push_events ADD COLUMN dedupe_key TEXT;
ALTER TABLE james_push_events ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE james_push_events ADD COLUMN gate TEXT;
CREATE INDEX james_push_events_dedupe ON james_push_events(dedupe_key, created_at) WHERE dedupe_key IS NOT NULL;
CREATE INDEX james_push_events_inbox ON james_push_events(id) WHERE kind IS NOT NULL;
