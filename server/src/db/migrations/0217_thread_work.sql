-- Follow-through step 2 (build #1505): one record of work per conversation, on the
-- row every chat already has. Written by the chat's bot (mark_james_update), by
-- James, or from hard facts (a pending wake-up or build); never from wording.
ALTER TABLE james_threads ADD COLUMN work_state TEXT
  CHECK (work_state IN ('working', 'waiting_outside', 'waiting_james', 'waiting_nick', 'finished'));
ALTER TABLE james_threads ADD COLUMN work_owner TEXT NOT NULL DEFAULT 'veneer' CHECK (work_owner IN ('veneer', 'james', 'nick'));
ALTER TABLE james_threads ADD COLUMN next_action TEXT;
ALTER TABLE james_threads ADD COLUMN due_at TEXT;
ALTER TABLE james_threads ADD COLUMN done_when TEXT;
ALTER TABLE james_threads ADD COLUMN work_since TEXT;
ALTER TABLE james_threads ADD COLUMN work_by TEXT;
ALTER TABLE james_threads ADD COLUMN work_question TEXT;
ALTER TABLE james_threads ADD COLUMN work_answer TEXT;
ALTER TABLE james_threads ADD COLUMN work_nick_message TEXT;
CREATE INDEX james_threads_work ON james_threads(work_state, due_at) WHERE work_state IS NOT NULL;

ALTER TABLE james_turn_outcomes ADD COLUMN next_action TEXT;
ALTER TABLE james_turn_outcomes ADD COLUMN due_at TEXT;
ALTER TABLE james_turn_outcomes ADD COLUMN done_when TEXT;
ALTER TABLE james_turn_outcomes ADD COLUMN waiting_on TEXT;

-- An agenda item James handled. The key changes when the item does, so a new version comes back.
CREATE TABLE james_agenda_acks (
  item_id TEXT PRIMARY KEY,
  until TEXT NOT NULL,
  note TEXT,
  acked_at TEXT NOT NULL
);

-- Bot tasks a person asked for carry a due time from here on; older ones stay without.
ALTER TABLE bot_tasks ADD COLUMN requested_by TEXT CHECK (requested_by IN ('nick', 'james', 'person', 'bot'));
ALTER TABLE bot_tasks ADD COLUMN due_at TEXT;
CREATE INDEX bot_tasks_due ON bot_tasks(due_at) WHERE due_at IS NOT NULL AND status <> 'done';
