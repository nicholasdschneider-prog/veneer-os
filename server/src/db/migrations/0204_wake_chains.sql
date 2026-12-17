-- Wake-up chains: a bot's schedule_wakeup that reschedules itself from its own
-- wake turn. The platform counts consecutive runs with no change and refuses
-- the next reschedule after three, escalating once to James.
CREATE TABLE wake_chains (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  wake_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  reason_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped', 'ended')),
  runs INTEGER NOT NULL DEFAULT 0,
  unchanged_runs INTEGER NOT NULL DEFAULT 0,
  last_wakeup_id TEXT,
  last_counted_wakeup_id TEXT,
  last_run_at TEXT,
  last_change TEXT,
  last_outcome TEXT,
  who_must_act TEXT,
  status_signatures TEXT NOT NULL DEFAULT '[]',
  stop_reason TEXT CHECK (stop_reason IN ('unchanged_limit', 'dead_chat')),
  stop_detail TEXT,
  stopped_at TEXT,
  escalation_status TEXT CHECK (escalation_status IN ('pending', 'sending', 'sent', 'failed')),
  escalation_push_id INTEGER,
  escalation_error TEXT,
  escalation_text TEXT,
  escalated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_wake_chains_conversation ON wake_chains(conversation_id, status, updated_at DESC);
CREATE INDEX idx_wake_chains_escalation ON wake_chains(escalation_status) WHERE escalation_status IN ('pending', 'sending');
CREATE INDEX idx_wake_chains_stopped ON wake_chains(status, stopped_at DESC) WHERE status = 'stopped';

ALTER TABLE conversation_wakeups ADD COLUMN chain_id TEXT;
CREATE INDEX idx_conversation_wakeups_chain ON conversation_wakeups(chain_id) WHERE chain_id IS NOT NULL;

-- Mutating Veneer API calls an agent chat made (path only, never bodies), the
-- platform's side-effect signal for "did this wake run change anything".
CREATE TABLE agent_turn_effects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
);
CREATE INDEX idx_agent_turn_effects_conversation ON agent_turn_effects(conversation_id, at);
