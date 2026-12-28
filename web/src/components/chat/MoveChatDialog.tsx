import { useEffect, useState } from 'react';
import { Folder, FolderInput, LoaderCircle } from 'lucide-react';
import { api } from '../../lib/api';
import type { Conversation, Project } from '../../lib/types';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { DropdownMenuItem } from '../ui/dropdown-menu';

export function MoveChatMenuItem({ disabled, onSelect }: { disabled?: boolean; onSelect: () => void }) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      title={disabled ? 'Wait for the current reply to finish.' : undefined}
      onSelect={onSelect}
    >
      <FolderInput className="size-4" />
      Move…
    </DropdownMenuItem>
  );
}

/**
 * Picks a sidebar folder in the chat's project, or another project. A folder
 * only groups the list. In a new project the next turn runs in that project's
 * workspace with its instructions. History stays with the chat either way.
 */
export function MoveChatDialog({
  conversation,
  onOpenChange,
  onMoved,
  onToast,
}: {
  /** The chat being moved; null closes the dialog. */
  conversation: Pick<Conversation, 'id' | 'title' | 'projectId' | 'folderId'> | null;
  onOpenChange: (open: boolean) => void;
  onMoved: (conversation: Conversation) => void;
  onToast?: (message: string) => void;
}) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [busy, setBusy] = useState(false);
  const open = conversation !== null;

  useEffect(() => {
    if (!open) return;
    let stop = false;
    setProjects(null);
    api
      .projects()
      .then((r) => {
        if (!stop) setProjects(r.projects);
      })
      .catch(() => {
        if (!stop) setProjects([]);
      });
    return () => {
      stop = true;
    };
  }, [open]);

  const move = async (patch: { projectId: string | null } | { folderId: string | null }, label: string) => {
    if (!conversation || busy) return;
    setBusy(true);
    try {
      const { conversation: moved } = await api.updateConversation(conversation.id, patch);
      onToast?.(`Moved “${conversation.title?.trim() || 'Untitled chat'}” to ${label}`);
      onMoved(moved);
      onOpenChange(false);
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Could not move chat');
    } finally {
      setBusy(false);
    }
  };

  const current = (projects ?? []).find((p) => p.id === conversation?.projectId);
  const folders = (current?.folders ?? []).filter((folder) => folder.id !== conversation?.folderId);
  const choices = (projects ?? []).filter((p) => p.id !== conversation?.projectId);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move chat</DialogTitle>
          <DialogDescription>
            The chat keeps its history. A folder only organizes the list. In another project, its next reply
            uses that project&apos;s files and instructions.
          </DialogDescription>
        </DialogHeader>
        {projects === null ? (
          <div className="flex items-center justify-center py-6 text-muted-foreground">
            <LoaderCircle className="size-5 animate-spin" />
          </div>
        ) : (
          <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto">
            {current && (folders.length || conversation?.folderId) ? (
              <>
                <p className="text-xs font-medium text-muted-foreground">Folders in {current.name}</p>
                {folders.map((folder) => (
                  <Button
                    key={folder.id}
                    variant="outline"
                    className="h-11 w-full shrink-0 justify-start rounded-xl"
                    disabled={busy}
                    onPointerUp={() => void move({ folderId: folder.id }, folder.name)}
                  >
                    <Folder className="size-4 text-muted-foreground" />
                    <span className="truncate">{folder.name}</span>
                  </Button>
                ))}
                {conversation?.folderId ? (
                  <Button
                    variant="ghost"
                    className="h-11 w-full shrink-0 justify-start rounded-xl text-muted-foreground"
                    disabled={busy}
                    onPointerUp={() => void move({ folderId: null }, current.name)}
                  >
                    No folder
                  </Button>
                ) : null}
                <p className="pt-2 text-xs font-medium text-muted-foreground">Other projects</p>
              </>
            ) : null}
            {choices.map((p) => (
              <Button
                key={p.id}
                variant="outline"
                className="h-11 w-full shrink-0 justify-start rounded-xl"
                disabled={busy}
                onPointerUp={() => void move({ projectId: p.id }, p.name)}
              >
                {p.name}
              </Button>
            ))}
            {conversation?.projectId ? (
              <Button
                variant="ghost"
                className="h-11 w-full shrink-0 justify-start rounded-xl text-muted-foreground"
                disabled={busy}
                onPointerUp={() => void move({ projectId: null }, 'Chats')}
              >
                No project
              </Button>
            ) : null}
            {choices.length === 0 && !conversation?.projectId ? (
              <p className="py-4 text-center text-sm text-muted-foreground">No other projects yet.</p>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
