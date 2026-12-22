/**
 * The chat list behind GET /conversations, polled every few seconds by each open
 * tab. `archived` is written as a literal on purpose: SQLite can use the partial
 * index idx_conversations_open_list only when the query text proves the row is open.
 * Parameters: the viewer's id, then the project id when `project` names one.
 */
export function chatListSql(input: {
  columns: string;
  archived: boolean;
  /** null: every chat; 'none': unfiled chats; otherwise one project's chats. */
  project: string | null;
  /** Extra access rules from businessScopeSql and businessAgentSql. */
  scope: string[];
}): string {
  const where = [
    `archived = ${input.archived ? 1 : 0}`,
    'side_chat_of IS NULL',
    "(visibility = 'team' OR user_id = ?)",
    ...input.scope,
  ];
  if (!input.archived && input.project === 'none') {
    // Automation project assignment controls its execution workspace; its
    // actionable/important result still belongs in the top-level attention
    // flow rather than being buried inside a collapsed project.
    where.push("(project_id IS NULL OR channel = 'automation')");
  } else if (chatListTakesProject(input)) {
    where.push('project_id = ?');
    where.push("channel <> 'automation'");
  }
  // Routine automation executions live under their persistent Automation
  // entity, not beside user-created chats. Surface only actionable runs and
  // explicitly important results in the manual-chat timeline. Pinning affects
  // the durable automation entity's position in the separate Chats section.
  // Orphan automation chats (for example after deleting an old schedule)
  // remain discoverable rather than becoming unreachable.
  where.push(
    `(channel <> 'automation'
      OR NOT EXISTS (
        SELECT 1 FROM scheduled_task_runs linked WHERE linked.conversation_id = conversations.id
      )
      OR EXISTS (
        SELECT 1
        FROM scheduled_task_runs r
        WHERE r.conversation_id = conversations.id
          AND (
            (r.status IN ('needs_you','failed') AND r.id = (
              SELECT latest.id FROM scheduled_task_runs latest
              WHERE latest.scheduled_task_id = r.scheduled_task_id
              ORDER BY latest.started_at DESC, latest.rowid DESC LIMIT 1
            ))
            OR r.important = 1
          )
      ))`,
  );
  // Every list follows activity: loose chats keep the Today/This week
  // sections useful, and inside a project the chat with the newest reply
  // rises to the top so the owner can see who has answered.
  return `SELECT ${input.columns},
            EXISTS (
              SELECT 1 FROM conversation_wakeups wake
              WHERE wake.conversation_id = conversations.id AND wake.status = 'pending'
            ) AS has_pending_wakeup
       FROM conversations WHERE ${where.join(' AND ')}
     ORDER BY (pin_order IS NULL), pin_order, last_active_at DESC, rowid DESC`;
}

/** The archived view ignores the project filter: it shows everything. */
export function chatListTakesProject(input: { archived: boolean; project: string | null }): boolean {
  return !input.archived && Boolean(input.project) && input.project !== 'none';
}
