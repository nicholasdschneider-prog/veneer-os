-- Follow-through step 3 (build #1505): promises that cannot fade, and stall timers.
CREATE TABLE james_promises (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  promised_to TEXT NOT NULL DEFAULT 'nick' CHECK (promised_to IN ('nick', 'james')),
  deliverable TEXT NOT NULL,
  due_at TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'delivered', 'confirmed', 'cancelled')),
  message TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  ready_at TEXT,
  reminded_at TEXT,
  delivered_at TEXT,
  delivered_message_id TEXT,
  nick_reply TEXT,
  note TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('james', 'bot')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX james_promises_open ON james_promises(state, conversation_id) WHERE state IN ('pending', 'ready');

-- One nudge to the bot, then one push to James, per stall.
ALTER TABLE james_threads ADD COLUMN nudged_at TEXT;
ALTER TABLE james_threads ADD COLUMN stall_pushed_at TEXT;
ALTER TABLE bot_tasks ADD COLUMN nudged_at TEXT;
ALTER TABLE bot_tasks ADD COLUMN stall_pushed_at TEXT;
ALTER TABLE james_turn_outcomes ADD COLUMN promises_json TEXT NOT NULL DEFAULT '[]';
