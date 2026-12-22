-- Build #1367 (2026-12-22): queries that run every few seconds read far more of
-- conversations than they need, and web waits on the disk for it. Indexes only;
-- see docs/incidents/2026-12-22-web-stalls.md.

-- Chat lists. The columns after side_chat_of are the ones the list filters on, so
-- side chats, archived chats and routine automation runs are ruled out from the
-- index and only the chats shown are read from the table. last_active_at is left
-- out on purpose: it changes every turn, and a list is short enough to sort.
CREATE INDEX idx_conversations_open_list
  ON conversations(archived, side_chat_of, channel, id, visibility, user_id, project_id, business_team_id)
  WHERE archived = 0;

-- Search indexing: finds chats with new activity without reading the table.
CREATE INDEX idx_conversations_activity ON conversations(last_active_at DESC, id);
