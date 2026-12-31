-- Follow-through step 1 (build #1503, Nick approved 2026-12-31).
-- 1) A bot states where a James thread stands; the push gate no longer guesses.
CREATE TABLE james_turn_outcomes (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  -- The turn that was running when the bot marked it; null when the web service had just restarted.
  turn_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('finished', 'needs_james', 'needs_nick', 'still_working')),
  nick_message TEXT,
  -- needs_nick from an ordinary chat, which cannot raise a decision card.
  question TEXT,
  recommended_answer TEXT,
  decision_id TEXT REFERENCES bot_decisions(id) ON DELETE SET NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX james_turn_outcomes_open ON james_turn_outcomes(conversation_id, id) WHERE used_at IS NULL;

-- 2) conversations.archived is the only truth for open or archived. Whatever
-- archives or restores a chat, its James row follows in the same statement.
UPDATE james_threads SET status = 'archived', question_since = NULL,
       archived_at = COALESCE(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE status <> 'archived' AND conversation_id IN (SELECT id FROM conversations WHERE archived = 1);
UPDATE james_threads SET status = 'open', archived_at = NULL,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE status = 'archived' AND conversation_id IN (SELECT id FROM conversations WHERE archived = 0);
CREATE TRIGGER james_threads_follow_archive AFTER UPDATE OF archived ON conversations
WHEN NEW.archived <> OLD.archived BEGIN
  UPDATE james_threads
     SET status = CASE WHEN NEW.archived = 1 THEN 'archived' WHEN status = 'archived' THEN 'open' ELSE status END,
         question_since = CASE WHEN NEW.archived = 1 THEN NULL ELSE question_since END,
         archived_at = CASE WHEN NEW.archived = 1 THEN COALESCE(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ELSE NULL END,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE conversation_id = NEW.id;
END;
