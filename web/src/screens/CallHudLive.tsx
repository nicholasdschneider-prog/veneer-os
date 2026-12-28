import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { BUSINESS_ONLY, callHudApi, endReasonLine, formatPhone, isLive, packLine, reminderLeft, stateLine, TELL_THEM, transcriptionNotice } from '@/lib/callHud';
import { MAX_PINNED, visibleCards, type HudState } from '@/lib/callHudReducer';
import type { HudCallView, HudCard, HudPackStatus, HudWorkspace } from '@/lib/callHudTypes';
import { cn } from '@/lib/utils';
import { FactCard } from './callHud/FactCard';
import { LiveTranscript } from './callHud/LiveTranscript';
import { NotesBody, notesStatus } from './callHud/NotesView';
import { TV_SCALE, useTvTheme, useWakeLock } from './callHud/tvScreen';
import { TvSearch } from './callHud/TvSearch';
import { useLiveCall, useNow } from './callHud/useLiveCall';

/** How long the notes stay up after a call before the page goes back to waiting. */
export const LINGER_MS = 10 * 60_000;

interface Prepared { projectId: string; contactId: string | null; name: string; status: HudPackStatus | null }

function CardTitles({ cards }: { cards: HudCard[] }) {
  if (!cards.length) return null;
  return (
    <ul role="list" className="grid grid-cols-1 gap-x-12 gap-y-3 lg:grid-cols-2">
      {cards.slice(0, 10).map((card) => <li key={card.id} className="truncate text-lg text-muted-foreground">{card.title}</li>)}
      {cards.length > 10 && <li className="text-lg text-muted-foreground">and {cards.length - 10} more</li>}
    </ul>
  );
}

/** What waits on screen between calls. */
export function IdleView({ prepared, businessOnly, unreachable }: { prepared: Prepared | null; businessOnly: boolean; unreachable: boolean }) {
  const cards = prepared?.status?.status === 'ready' ? prepared.status.pack?.cards ?? [] : [];
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-10 px-6 lg:px-28">
      <div className="flex flex-col gap-4">
        <p role="status" className="text-4xl font-semibold tracking-tight text-balance">{unreachable ? 'Veneer cannot be reached' : 'Waiting for a call'}</p>
        <p className="max-w-[60ch] text-xl text-pretty text-muted-foreground">{unreachable ? 'This screen keeps trying and comes back by itself.' : 'Start one from Calls on your phone. It shows up here by itself.'}</p>
      </div>
      {prepared && !unreachable && (
        <div className="flex flex-col gap-5">
          <p className="text-xl font-medium tabular-nums">{prepared.name}: {packLine(prepared.status).toLowerCase()}</p>
          <CardTitles cards={cards} />
          {businessOnly && <p className="text-lg">{BUSINESS_ONLY}</p>}
        </div>
      )}
    </div>
  );
}

export function LiveView({ hud, nowMs, businessOnly, reconnecting, onPin }: { hud: HudState; nowMs: number; businessOnly: boolean; reconnecting: boolean; onPin: (cardId: string) => void }) {
  const call = hud.call!;
  const live = isLive(call);
  const notice = transcriptionNotice(call);
  const cards = visibleCards(hud);
  const canPin = cards.filter((c) => c.pinned).length < MAX_PINNED;
  const reminding = reminderLeft(call, nowMs) > 0;
  // For its 20 seconds the reminder takes the room of the earlier cards.
  const [lead, ...earlier] = cards;
  const rest = reminding ? [] : earlier;
  const transcriptOff = !call.transcribe || call.transcription === 'off';
  const connected = call.state === 'connected';
  const prepared = hud.pack?.cards ?? [];
  const reason = endReasonLine(call);
  const listening = call.transcribe && (call.transcription === 'live' || call.transcription === 'waiting');
  const empty = connected ? (listening ? 'Cards appear here as topics come up' : 'Cards appear here when you search') : live ? stateLine(call, nowMs) : call.connectedMs ? notesStatus(call) : reason ?? stateLine(call, nowMs);
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[3fr_2fr] gap-8 lg:grid-cols-[1fr_2fr] lg:grid-rows-1 lg:gap-10">
      <section aria-label="Live transcript" className="flex min-h-0 min-w-0 flex-col gap-5 max-lg:order-2 lg:border-r lg:border-foreground/10 lg:pr-10">
        {hud.segments.length || hud.partials.owner || hud.partials.other ? <LiveTranscript call={call} segments={hud.segments} partials={hud.partials} /> : <div className="flex-1" />}
        {reconnecting ? (
          <div role="status" className="flex flex-col gap-1 rounded-xl bg-muted p-5">
            <p className="text-lg font-medium">Reconnecting this screen</p>
            <p className="text-base">The call is not affected. Missed words are filled in.</p>
          </div>
        ) : (live || transcriptOff) && (
          <div role="status" className={cn('flex flex-col gap-1', notice.tone === 'warn' && 'rounded-xl bg-amber-400 p-5 text-black')}>
            <p className={cn('text-lg font-medium', notice.tone === 'quiet' && notice.detail === null && 'font-normal text-muted-foreground')}>{live && !connected && !transcriptOff ? 'Words appear here once you are connected' : notice.title}</p>
            {notice.detail && <p className={cn('text-base text-pretty', notice.tone === 'quiet' && 'text-muted-foreground')}>{notice.detail}</p>}
          </div>
        )}
        {live && businessOnly && <p className="text-base font-medium">{BUSINESS_ONLY}</p>}
      </section>
      <div className="flex min-h-0 min-w-0 flex-col gap-6">
        {reminding && <p role="alert" className="rounded-2xl bg-amber-400 px-8 py-6 text-4xl font-semibold tracking-tight text-balance text-black">{TELL_THEM}</p>}
        {lead ? (
          <div className={cn('grid min-h-0 flex-1 gap-5 max-lg:auto-rows-max max-lg:overflow-y-auto', rest.length > 0 && 'lg:grid-rows-[minmax(0,1fr)_--spacing(70)]')}>
            <FactCard key={rest.length ? 'shared' : 'alone'} card={lead.card} term={lead.term} lead alone={rest.length === 0} pinned={lead.pinned} canPin={canPin} onPin={() => onPin(lead.cardId)} />
            {rest.length > 0 && (
              <div className="grid min-h-0 gap-6 lg:auto-cols-fr lg:grid-flow-col">
                {rest.map((c) => <FactCard key={c.cardId} card={c.card} term={c.term} lead={false} pinned={c.pinned} canPin={canPin} onPin={() => onPin(c.cardId)} />)}
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col justify-center gap-8 overflow-hidden lg:px-10">
            <div className="flex flex-col gap-3">
              <p className={cn('font-semibold tracking-tight text-balance', connected ? 'text-2xl' : 'text-4xl')}>{empty}</p>
              {call.state === 'ringing_owner' && <p className="text-xl text-muted-foreground">Answer it as a normal call.</p>}
              {call.state === 'awaiting_connect' && <p className="text-xl text-muted-foreground">Tap “I’m on, connect them” on your phone.</p>}
              {!live && call.connectedMs && reason && <p className="text-xl text-muted-foreground">{reason}</p>}
            </div>
            {live && <CardTitles cards={prepared} />}
          </div>
        )}
      </div>
    </div>
  );
}

function Header({ call, nowMs, children }: { call: HudCallView | null; nowMs: number; children: React.ReactNode }) {
  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-10 gap-y-4">
      {call ? (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-8 gap-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">{call.toName || formatPhone(call.toPhone)}</h1>
          <p role="status" className="text-2xl tabular-nums">{stateLine(call, nowMs)}</p>
          <p className="text-lg text-muted-foreground">{call.projectName}</p>
        </div>
      ) : <h1 className="text-2xl font-semibold tracking-tight">Calls</h1>}
      {children}
    </header>
  );
}

/** #/calls/live: the page left open on the TV. It follows calls by itself. */
export function CallHudLive({ projectId, contactId }: { projectId: string | null; contactId: string | null }) {
  useTvTheme();
  useWakeLock();
  const { hud, dispatch, live, ready, unreachable, reconnecting } = useLiveCall({ resumeWithinMs: LINGER_MS });
  const now = useNow(true);
  const [workspaces, setWorkspaces] = useState<HudWorkspace[]>([]);
  const [target, setTarget] = useState<{ projectId: string; contactId: string | null } | null>(projectId ? { projectId, contactId } : null);
  const [pack, setPack] = useState<HudPackStatus | null>(null);
  const known = workspaces.length > 0;
  useEffect(() => {
    if (known) return;
    const load = () => void callHudApi.workspaces().then(setWorkspaces).catch(() => undefined);
    load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [known]);
  useEffect(() => { setTarget(projectId ? { projectId, contactId } : null); }, [projectId, contactId]);

  const call = hud.call;
  // The latest call is the best guess at what is prepared next.
  useEffect(() => { if (call) setTarget({ projectId: call.projectId, contactId: call.contactId }); }, [call?.projectId, call?.contactId]);
  useEffect(() => {
    if (target) return;
    void callHudApi.calls(1).then(([recent]) => { if (recent) setTarget((t) => t ?? { projectId: recent.projectId, contactId: recent.contactId }); }).catch(() => undefined);
  }, [target]);
  const idle = !call;
  useEffect(() => {
    if (!idle || !target) return;
    let on = true;
    const load = () => void callHudApi.pack(target.projectId, target.contactId).then((s) => { if (on) setPack(s); }).catch(() => undefined);
    setPack(null);
    load();
    const timer = setInterval(load, 15_000);
    return () => { on = false; clearInterval(timer); };
  }, [idle, target]);

  const over = Boolean(call && !live && now - (call.endedMs ?? call.createdMs) > LINGER_MS);
  useEffect(() => { if (over) dispatch({ type: 'follow', call: null }); }, [over, dispatch]);

  const workspace = workspaces.find((w) => w.id === (call?.projectId ?? target?.projectId));
  const businessOnly = workspace?.businessOnly ?? false;
  const showNotes = Boolean(call && !live && call.notes);
  // On the body, above the app's floating question button.
  return createPortal(
    <div style={TV_SCALE} className="fixed inset-0 z-50 flex flex-col gap-8 overflow-hidden bg-background px-6 py-6 text-foreground lg:px-14 lg:py-8">
      <Header call={call} nowMs={now}>
        {workspace && <TvSearch projectId={workspace.id} contactId={call ? call.contactId : target?.contactId ?? null} callId={call?.id ?? null} onShow={(card) => dispatch({ type: 'show', card })} />}
      </Header>
      {!call ? (ready ? <IdleView prepared={target && workspace ? { ...target, name: workspace.name, status: pack } : null} businessOnly={businessOnly} unreachable={unreachable} /> : null)
        : showNotes ? <div className="min-h-0 flex-1 overflow-y-auto pt-6"><NotesBody notes={call.notes!} wide /></div>
          : <LiveView hud={hud} nowMs={now} businessOnly={businessOnly} reconnecting={reconnecting} onPin={(cardId) => dispatch({ type: 'pin', cardId })} />}
    </div>,
    document.body,
  );
}
