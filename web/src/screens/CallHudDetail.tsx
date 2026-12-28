import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { callHudApi, endReasonLine, formatPhone, isLive, shortDateTime, stateLine } from '@/lib/callHud';
import type { HudCallDetail } from '@/lib/callHudTypes';
import { ConfirmDialog } from './callHud/ConfirmDialog';
import { NotesBody, notesStatus, TranscriptList } from './callHud/NotesView';
import { useNow } from './callHud/useLiveCall';

export function CallRecord({ detail, nowMs }: { detail: HudCallDetail; nowMs: number }) {
  const { call, segments } = detail;
  const live = isLive(call);
  const status = notesStatus(call);
  const reason = endReasonLine(call);
  return (
    <>
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight text-balance break-words">{call.toName || formatPhone(call.toPhone)}</h1>
        <p className="text-base text-muted-foreground tabular-nums sm:text-sm">{[call.projectName, call.toName ? formatPhone(call.toPhone) : '', shortDateTime(call.createdMs)].filter(Boolean).join(', ')}</p>
        <p className="text-base text-muted-foreground tabular-nums sm:text-sm">{stateLine(call, nowMs)}.{reason ? ` ${reason}` : ''}</p>
      </header>
      <section aria-labelledby="notes-heading" className="flex flex-col gap-3">
        <h2 id="notes-heading" className="text-lg font-semibold">Notes</h2>
        {live ? <p className="text-base text-muted-foreground">Notes are written after the call ends.</p>
          : status ? <p role="status" className="text-base text-muted-foreground">{status}</p>
            : call.notes ? <NotesBody notes={call.notes} /> : null}
        {!live && !status && call.notesError && <p className="text-base text-muted-foreground">{call.notesError}</p>}
        {!live && call.notesPath && <p className="text-base break-words text-muted-foreground sm:text-sm">Also saved in the project folder as {call.notesPath.split('/').pop()}.</p>}
      </section>
      {(segments.length > 0 || call.transcribe) && (
        <section aria-labelledby="transcript-heading" className="flex flex-col gap-3">
          <h2 id="transcript-heading" className="text-lg font-semibold">Transcript</h2>
          {segments.length ? <TranscriptList call={call} segments={segments} /> : <p className="text-base text-muted-foreground">{live ? 'No words yet.' : 'No transcript is saved.'}</p>}
        </section>
      )}
    </>
  );
}

/** #/calls/<id>: the saved notes and transcript of one call. */
export function CallHudDetail({ callId, onNavigate }: { callId: string; onNavigate: (hash: string) => void }) {
  const [detail, setDetail] = useState<HudCallDetail | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setDetail(await callHudApi.detail(callId)); setError(''); } catch (e) { setError((e as Error).message); }
  }, [callId]);
  useEffect(() => { setDetail(null); void load(); }, [load]);
  const live = isLive(detail?.call);
  const refreshing = live || detail?.call.notesState === 'pending';
  useEffect(() => {
    if (!refreshing) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [refreshing, load]);
  const now = useNow(live);
  const remove = async () => {
    setConfirming(false);
    setBusy(true);
    try { await callHudApi.purge(callId); onNavigate('#/calls'); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const saved = Boolean(detail && (detail.segments.length || detail.call.notes));
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-8 px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-10 sm:px-8">
        <div className="flex items-center justify-between gap-3">
          <Button variant="ghost" className="-ml-2 h-11 text-base sm:h-8 sm:text-sm" onClick={() => onNavigate('#/calls')}><ArrowLeft />Calls</Button>
          {saved && !live && <Button variant="ghost" className="h-11 text-base text-destructive sm:h-8 sm:text-sm" disabled={busy} onClick={() => setConfirming(true)}>Delete</Button>}
        </div>
        {error && <p role="alert" className="text-base text-destructive">{error}</p>}
        {detail ? <CallRecord detail={detail} nowMs={now} /> : !error && <p role="status" className="text-base text-muted-foreground">Loading</p>}
        <ConfirmDialog open={confirming} title="Delete the notes and transcript?" action="Delete" onConfirm={() => void remove()} onClose={() => setConfirming(false)}>
          They are removed for good.
        </ConfirmDialog>
      </div>
    </div>
  );
}
