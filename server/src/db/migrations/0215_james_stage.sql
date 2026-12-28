-- Nick's Personal Live Stage (docs/live-stage.md). Separate from the Live Call HUD (0213).
-- One saved brief per thread; brief_json holds only the fields James set.
CREATE TABLE stage_briefs (
 conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
 brief_json TEXT NOT NULL,
 created_ms INTEGER NOT NULL,
 updated_ms INTEGER NOT NULL
);
-- The single project on the big screen now.
CREATE TABLE stage_state (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
 live_activity TEXT,
 live_activity_ms INTEGER,
 revision INTEGER NOT NULL DEFAULT 0,
 updated_ms INTEGER NOT NULL
);
