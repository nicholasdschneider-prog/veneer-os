-- Live Call HUD (docs/live-call-hud-scope.md). Text only: call audio is never stored.
CREATE TABLE contacts (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 account_name TEXT NOT NULL DEFAULT '',
 name TEXT NOT NULL,
 phone TEXT,
 notes TEXT NOT NULL DEFAULT '',
 created_ms INTEGER NOT NULL,
 updated_ms INTEGER NOT NULL
);
CREATE INDEX contacts_project ON contacts(project_id, account_name, name);
CREATE TABLE hud_calls (
 id TEXT PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
 to_name TEXT NOT NULL,
 to_phone TEXT NOT NULL,
 disclosure TEXT NOT NULL CHECK(disclosure IN ('self','notice')),
 transcribe INTEGER NOT NULL CHECK(transcribe IN (0,1)),
 state TEXT NOT NULL CHECK(state IN ('queued','ringing_owner','awaiting_connect','dialing_other','connected','ended','failed')),
 end_reason TEXT,
 transcription TEXT NOT NULL DEFAULT 'off' CHECK(transcription IN ('off','waiting','live','lost','stopped')),
 parent_sid TEXT,
 child_sid TEXT,
 stream_token_hash TEXT,
 stream_token_expires_ms INTEGER,
 created_ms INTEGER NOT NULL,
 connected_ms INTEGER,
 ended_ms INTEGER,
 notes_state TEXT NOT NULL DEFAULT 'none' CHECK(notes_state IN ('none','pending','saved','failed')),
 notes_path TEXT,
 notes_json TEXT,
 notes_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
 notes_error TEXT
);
CREATE INDEX hud_calls_user ON hud_calls(user_id, created_ms);
-- One live HUD call per person, enforced by the database.
CREATE UNIQUE INDEX hud_calls_one_live ON hud_calls(user_id) WHERE state NOT IN ('ended','failed');
CREATE TABLE hud_call_segments (
 call_id TEXT NOT NULL REFERENCES hud_calls(id) ON DELETE CASCADE,
 seq INTEGER NOT NULL,
 speaker TEXT NOT NULL CHECK(speaker IN ('owner','other')),
 start_ms INTEGER NOT NULL,
 end_ms INTEGER NOT NULL,
 text TEXT NOT NULL,
 PRIMARY KEY(call_id, seq)
);
CREATE TABLE hud_card_hits (
 call_id TEXT NOT NULL REFERENCES hud_calls(id) ON DELETE CASCADE,
 seq INTEGER NOT NULL,
 card_id TEXT NOT NULL,
 term TEXT NOT NULL,
 at_ms INTEGER NOT NULL,
 PRIMARY KEY(call_id, seq)
);
-- Prepared cards for one workspace, optionally focused on one contact ('' when not).
CREATE TABLE hud_packs (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 contact_id TEXT NOT NULL DEFAULT '',
 fingerprint TEXT NOT NULL,
 cards_json TEXT NOT NULL,
 built_ms INTEGER NOT NULL,
 PRIMARY KEY(project_id, contact_id)
);
