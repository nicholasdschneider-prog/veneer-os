import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { callHudApi, duration, formatPhone, isLive, shortDateTime } from '@/lib/callHud';
import type { HudCallView, HudWorkspace } from '@/lib/callHudTypes';
import { ActiveCall } from './callHud/ActiveCall';
import { Launcher } from './callHud/Launcher';
import { notesStatus } from './callHud/NotesView';
import { useLiveCall } from './callHud/useLiveCall';

export const callHash = (id: string) => `#/calls/${encodeURIComponent(id)}`;
export function tvHash(projectId: string, contactId: string | null): string {
  const params = new URLSearchParams({ ...(projectId ? { project: projectId } : {}), ...(contactId ? { contact: contactId } : {}) }).toString();
  return `#/calls/live${params ? `?${params}` : ''}`;
}

function outcome(call: HudCallView): string {
  if (isLive(call)) return 'in progress';
  if (call.state === 'failed' || !call.connectedMs) return 'not connected';
  const length = call.endedMs ? duration(call.endedMs - call.connectedMs) : '';
  const notes = { none: '', pending: 'writing notes', saved: 'notes saved', failed: 'notes failed' }[call.notesState];
  return [length, notes].filter(Boolean).join(', ');
}

export function RecentCalls({ calls }: { calls: HudCallView[] }) {
  if (!calls.length) return <p className="text-base text-muted-foreground sm:text-sm">Calls you place here are listed with their notes.</p>;
  return (
    <ul role="list" className="divide-y divide-foreground/10">
      {calls.map((call) => (
        <li key={call.id}>
          <a href={callHash(call.id)} className="flex flex-col rounded-lg py-3 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring sm:-mx-2 sm:px-2">
            <span className="flex items-baseline justify-between gap-3 text-base">
              <span className="truncate font-medium">{call.toName || formatPhone(call.toPhone)}</span>
              <span className="shrink-0 text-muted-foreground tabular-nums">{shortDateTime(call.createdMs)}</span>
            </span>
            <span className="truncate text-base text-muted-foreground tabular-nums sm:text-sm">{[call.projectName, outcome(call)].filter(Boolean).join(', ')}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** #/calls: start a call from the phone, control it, and find past ones. */
export function CallHud({ onNavigate }: { onNavigate: (hash: string) => void }) {
  const [workspaces, setWorkspaces] = useState<HudWorkspace[] | null>(null);
  const [recent, setRecent] = useState<HudCallView[] | null>(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState({ projectId: '', contactId: null as string | null });
  const { hud, dispatch, follow, live, ready, unreachable, reconnecting } = useLiveCall();
  const call = hud.call;

  const load = useCallback(() => {
    setError('');
    callHudApi.workspaces().then(setWorkspaces).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const endedId = call && !live ? `${call.id}:${call.notesState}` : '';
  const loadRecent = useCallback(() => { callHudApi.calls(20).then(setRecent).catch(() => setRecent((r) => r ?? [])); }, []);
  useEffect(loadRecent, [loadRecent, endedId]);
  const onTarget = useCallback((projectId: string, contactId: string | null) => setTarget({ projectId, contactId }), []);

  const tv = call ? tvHash(call.projectId, call.contactId) : tvHash(target.projectId, target.contactId);
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto grid max-w-xl gap-10 px-4 pt-[calc(env(safe-area-inset-top)+1.25rem)] pb-28 sm:pb-10 sm:px-8 lg:max-w-5xl lg:grid-cols-[3fr_2fr] lg:gap-16">
        <div className="flex min-w-0 flex-col gap-6">
          <header className="flex items-center justify-between gap-4">
            <h1 className="text-2xl font-semibold tracking-tight">Calls</h1>
            <a href={tv} target="_blank" rel="noreferrer" className="rounded-md py-2 text-base text-muted-foreground underline underline-offset-4 hover:text-foreground sm:text-sm">Open the TV page</a>
          </header>
          {unreachable && <p role="alert" className="text-base text-destructive sm:text-sm">Veneer cannot be reached right now. Trying again.</p>}
          {error ? (
            <div className="flex flex-col items-start gap-3">
              <p role="alert" className="text-base text-destructive">{error}</p>
              <Button variant="secondary" className="h-11 text-base sm:h-8 sm:text-sm" onClick={load}>Try again</Button>
            </div>
          ) : !workspaces || !ready ? <p role="status" className="text-base text-muted-foreground">Loading</p>
            : call ? (
              <>
                <ActiveCall key={call.id} call={call} reconnecting={reconnecting} businessOnly={workspaces.find((w) => w.id === call.projectId)?.businessOnly ?? false} onPurged={() => dispatch({ type: 'purged' })} />
                {!live && (
                  <div className="flex flex-col gap-4">
                    {call.connectedMs && <p role="status" className="text-base text-muted-foreground">{notesStatus(call) ?? 'The notes are saved.'}</p>}
                    <div className="flex flex-wrap gap-3">
                      <Button className="h-11 px-4 text-base" onClick={() => follow(null)}>Start another call</Button>
                      {call.connectedMs && <Button variant="secondary" className="h-11 px-4 text-base" onClick={() => onNavigate(callHash(call.id))}>Open notes</Button>}
                    </div>
                  </div>
                )}
              </>
            ) : workspaces.length === 0 ? <p className="text-base text-muted-foreground">Create a project first. Each call belongs to one.</p>
              : <Launcher workspaces={workspaces} onStarted={follow} onFailed={loadRecent} onTarget={onTarget} />}
        </div>
        <section aria-labelledby="recent-heading" className="flex min-w-0 flex-col gap-2 lg:pt-2">
          <h2 id="recent-heading" className="text-lg font-semibold">Recent calls</h2>
          {recent ? <RecentCalls calls={recent} /> : <p className="text-base text-muted-foreground sm:text-sm">Loading</p>}
        </section>
      </div>
    </div>
  );
}
