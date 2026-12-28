import { describe, expect, it } from 'vitest';
import { groupChatsByFolder, mergeChatRows } from './chatFolders';

const folders = [
  { id: 'f1', name: 'Impression_Vibe', sortOrder: 0 },
  { id: 'f2', name: 'Salem_Wildwood', sortOrder: 1 },
];
const chat = (id: string, folderId: string | null = null, originConversationId: string | null = null) =>
  ({ id, folderId, originConversationId });
const ids = (chats: { id: string }[]) => chats.map((c) => c.id);

describe('groupChatsByFolder', () => {
  it('finds an old foldered chat behind more than 10 newer ones and keeps empty folders', () => {
    const chats = [...Array.from({ length: 12 }, (_, i) => chat(`new-${i}`)), chat('old', 'f1')];
    const grouped = groupChatsByFolder(chats, folders);
    expect(grouped.folders.map((g) => [g.folder.id, ids(g.chats)])).toEqual([['f1', ['old']], ['f2', []]]);
    expect(grouped.unfiled).toHaveLength(12);
  });

  it('keeps unfiled handoffs with their origin, and their own folder when they have one', () => {
    const chats = [chat('grandchild', null, 'child'), chat('child', null, 'parent'), chat('filed', 'f2', 'parent'), chat('parent', 'f1')];
    const grouped = groupChatsByFolder(chats, folders);
    expect(ids(grouped.folders[0]!.chats)).toEqual(['grandchild', 'child', 'parent']);
    expect(ids(grouped.folders[1]!.chats)).toEqual(['filed']);
  });

  it('lists everything as unfiled when the server sends no folders yet', () => {
    expect(groupChatsByFolder([chat('a')], undefined)).toEqual({ folders: [], unfiled: [chat('a')] });
  });

  it('treats an unknown folder as unfiled and survives an origin loop', () => {
    const grouped = groupChatsByFolder([chat('a', 'gone'), chat('b', null, 'c'), chat('c', null, 'b')], folders);
    expect(ids(grouped.unfiled)).toEqual(['a', 'b', 'c']);
  });
});

it('mergeChatRows updates one group without dropping the others', () => {
  const all = [{ id: 'a', n: 1 }, { id: 'b', n: 1 }];
  expect(mergeChatRows(all, [{ id: 'b', n: 2 }])).toEqual([{ id: 'a', n: 1 }, { id: 'b', n: 2 }]);
});
