-- Build #1452: one-level folders that organize a project's chats in the sidebar.
-- A folder is a label only: the workspace, instructions and tools still come from
-- conversations.project_id. Deleting a folder unfiles its chats within the project.
CREATE TABLE project_folders (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (project_id, name)
);

ALTER TABLE conversations ADD COLUMN folder_id TEXT REFERENCES project_folders(id) ON DELETE SET NULL;

CREATE INDEX idx_conversations_folder ON conversations(folder_id) WHERE folder_id IS NOT NULL;
