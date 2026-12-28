import type { Conversation, ProjectFolder } from './types';

type FolderedChat = Pick<Conversation, 'id' | 'folderId' | 'originConversationId'>;

/**
 * Splits a project's chats into its folders, before any "recent 10" limit. An
 * unfiled handoff chat follows the chat that spawned it, so filing a chat keeps
 * its handoffs nested under it. An unknown folder counts as unfiled.
 */
export function groupChatsByFolder<T extends FolderedChat>(
  chats: readonly T[],
  folders: readonly ProjectFolder[] = [],
): { folders: { folder: ProjectFolder; chats: T[] }[]; unfiled: T[] } {
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const groups = new Map<string, T[]>(folders.map((folder) => [folder.id, []]));
  const unfiled: T[] = [];
  for (const chat of chats) {
    let current: T | undefined = chat;
    const seen = new Set<string>();
    while (current && !(current.folderId && groups.has(current.folderId)) && !seen.has(current.id)) {
      seen.add(current.id);
      current = current.originConversationId ? byId.get(current.originConversationId) : undefined;
    }
    const folderId = current?.folderId;
    ((folderId && groups.get(folderId)) || unfiled).push(chat);
  }
  return { folders: folders.map((folder) => ({ folder, chats: groups.get(folder.id)! })), unfiled };
}

/** Applies one group's updated rows to the project's whole list without dropping the others. */
export function mergeChatRows<T extends { id: string }>(all: readonly T[], updated: readonly T[]): T[] {
  const byId = new Map(updated.map((chat) => [chat.id, chat]));
  return all.map((chat) => byId.get(chat.id) ?? chat);
}
