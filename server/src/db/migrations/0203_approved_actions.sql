-- Approved-action follow-through (fleet retro Dec 7-14 item 5, Nick 2026-12-14).
-- A James message to a bot that carries Nick's quoted approval is tracked
-- until the bot confirms it done. No progress for 15 minutes, or a blocker,
-- re-wakes the bot once with the approval quoted; still not done 15 minutes
-- after that, James gets exactly one push. Done needs evidence plus the
-- ticket note the bot logged, read back.
CREATE TABLE approved_actions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  approval_quote TEXT NOT NULL,
  ticket_ref TEXT,
  order_ref TEXT,
  -- The James message that created it (james_thread_messages.source_ref); one record per message.
  source_ref TEXT NOT NULL UNIQUE,
  source_turn INTEGER,
  detected INTEGER NOT NULL DEFAULT 0 CHECK (detected IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'progress', 'done', 'blocked', 'escalated', 'cancelled')),
  push_count INTEGER NOT NULL DEFAULT 0,
  last_progress_at TEXT,
  next_check_at TEXT,
  last_note TEXT,
  evidence TEXT,
  ticket_note TEXT,
  repushed_at TEXT,
  escalated_at TEXT,
  escalation_push_id INTEGER,
  done_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX approved_actions_due ON approved_actions(state, next_check_at);
CREATE INDEX approved_actions_conversation ON approved_actions(conversation_id, state);
