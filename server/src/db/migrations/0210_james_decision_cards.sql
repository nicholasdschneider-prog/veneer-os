-- James API Phase 1 (Nick approved 2026-12-23): every card waiting on Nick is
-- tracked here, whichever bot raised it, so James hears once when it opens,
-- changes, goes stale or closes. Cards already open are seeded without events,
-- so the first start sends nothing for them until they change.
CREATE TABLE james_decision_cards (
  decision_id TEXT PRIMARY KEY REFERENCES bot_decisions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'stale', 'closed')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX james_decision_cards_active ON james_decision_cards(decision_id) WHERE status <> 'closed';
INSERT INTO james_decision_cards (decision_id, version, status)
SELECT id, version, CASE WHEN stale_json IS NULL THEN 'open' ELSE 'stale' END FROM bot_decisions
 WHERE state = 'needs_input' AND assignee_id = (SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1);

-- Batches carrying thread replies or card events do not count toward the daily cap.
ALTER TABLE james_pushes ADD COLUMN cap_exempt INTEGER NOT NULL DEFAULT 0;
