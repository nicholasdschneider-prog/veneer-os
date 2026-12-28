import { useState } from 'react';
import { PhoneOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BUSINESS_ONLY, callHudApi, endReasonLine, formatPhone, isLive, reminderLeft, stateLine, TELL_THEM, transcriptionNotice } from '@/lib/callHud';
import type { HudCallView } from '@/lib/callHudTypes';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from './ConfirmDialog';
import { useNow } from './useLiveCall';

/** Where the delete question stands after transcription is stopped. */
export type AfterStop = 'none' | 'ask' | 'kept' | 'deleted';
export type CallCommand = 'connect' | 'stop' | 'hangup' | 'purge';

/** Runs one command. Returns the next step, or throws the server's explanation. */
export async function runCallCommand(command: CallCommand, callId: string, api: Pick<typeof callHudApi, CallCommand> = callHudApi): Promise<AfterStop | null> {
  await api[command](callId);
  return command === 'stop' ? 'ask' : command === 'purge' ? 'deleted' : null;
}

export function ActiveCallView({ call, nowMs, businessOnly, reconnecting, afterStop, busy, error, onCommand, onKeep, onAskStop }: {
  call: HudCallView; nowMs: number; businessOnly: boolean; reconnecting: boolean; afterStop: AfterStop; busy: CallCommand | null; error: string;
  onCommand: (command: CallCommand) => void; onKeep: () => void; onAskStop: () => void;
}) {
  const live = isLive(call);
  const notice = transcriptionNotice(call);
  const canStop = call.state === 'connected' && call.transcribe && (call.transcription === 'waiting' || call.transcription === 'live' || call.transcription === 'lost');
  const reason = endReasonLine(call);
  return (
    <section aria-label="Current call" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p className="text-base text-muted-foreground sm:text-sm">{call.projectName}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-balance break-words">{call.toName || formatPhone(call.toPhone)}</h2>
        {call.toName && <p className="text-base text-muted-foreground tabular-nums sm:text-sm">{formatPhone(call.toPhone)}</p>}
      </div>

      <div className="flex flex-col gap-1">
        <p role="status" className="text-3xl font-semibold tracking-tight tabular-nums">{stateLine(call, nowMs)}</p>
        {call.state === 'ringing_owner' && <p className="text-base text-muted-foreground">Answer it as a normal call. {call.toName || 'The other person'} is called after you pick up.</p>}
        {call.state === 'awaiting_connect' && <p className="text-base text-muted-foreground">Tap below when you can hear the call on your iPhone.</p>}
        {!live && reason && <p className="text-base text-muted-foreground">{reason}</p>}
        {reconnecting && <p className="text-base text-muted-foreground">Reconnecting this screen. Your call is not affected.</p>}
      </div>

      {call.state === 'awaiting_connect' && <Button className="h-14 rounded-xl text-lg" disabled={busy !== null} onClick={() => onCommand('connect')}>I’m on, connect them</Button>}

      {live && call.transcribe && call.disclosure === 'self' && afterStop === 'none' && (call.transcription === 'waiting' || call.transcription === 'live') && (
        <p className={cn('rounded-xl p-4 text-lg font-medium text-balance', reminderLeft(call, nowMs) > 0 ? 'bg-amber-400 text-black' : 'bg-muted')}>{TELL_THEM}</p>
      )}
      {live && businessOnly && <p className="text-base font-medium">{BUSINESS_ONLY}</p>}

      {live && call.state === 'connected' && afterStop !== 'ask' && (
        <div className="flex flex-col gap-0.5">
          <p className={cn('text-base font-medium', notice.tone === 'warn' && 'text-amber-700 dark:text-amber-300')}>{notice.title}</p>
          {notice.detail && <p className="text-base text-muted-foreground sm:text-sm">{notice.detail}</p>}
          {afterStop === 'deleted' && <p className="text-base text-muted-foreground sm:text-sm">What was saved has been deleted.</p>}
        </div>
      )}

      {afterStop === 'ask' && (
        <div role="group" aria-labelledby="after-stop" className="flex flex-col gap-3 rounded-xl border p-4">
          <p id="after-stop" className="text-base font-medium">Transcription stopped. Keep what was saved so far?</p>
          <div className="grid grid-cols-2 gap-3">
            <Button variant="secondary" className="h-11 text-base" disabled={busy !== null} onClick={onKeep}>Keep it</Button>
            <Button variant="destructive" className="h-11 text-base" disabled={busy !== null} onClick={() => onCommand('purge')}>Delete it</Button>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-base text-destructive">{error}</p>}

      {live && (
        <div className="flex flex-col gap-3">
          <Button variant="destructive" className="h-14 rounded-xl text-lg" disabled={busy === 'hangup'} onClick={() => onCommand('hangup')}><PhoneOff className="size-5" />Hang up</Button>
          {canStop && afterStop === 'none' && <Button variant="ghost" className="h-11 text-base" disabled={busy !== null} onClick={onAskStop}>Stop transcribing</Button>}
        </div>
      )}
    </section>
  );
}

/** The phone's view of a call in progress. */
export function ActiveCall({ call, businessOnly, reconnecting, onPurged }: { call: HudCallView; businessOnly: boolean; reconnecting: boolean; onPurged: () => void }) {
  const [busy, setBusy] = useState<CallCommand | null>(null);
  const [error, setError] = useState('');
  const [afterStop, setAfterStop] = useState<AfterStop>(call.transcription === 'stopped' && call.connectedMs ? 'ask' : 'none');
  const [confirming, setConfirming] = useState(false);
  const now = useNow(isLive(call));
  const run = async (command: CallCommand) => {
    setBusy(command);
    setError('');
    try {
      const next = await runCallCommand(command, call.id);
      if (next) setAfterStop(next);
      if (command === 'purge') onPurged();
    } catch (e) { setError((e as Error).message); }
    setBusy(null);
  };
  return (
    <>
      <ActiveCallView call={call} nowMs={now} businessOnly={businessOnly} reconnecting={reconnecting} afterStop={afterStop} busy={busy} error={error}
        onCommand={(c) => void run(c)} onKeep={() => setAfterStop('kept')} onAskStop={() => setConfirming(true)} />
      <ConfirmDialog open={confirming} title="Stop transcribing this call?" action="Stop transcribing" onConfirm={() => { setConfirming(false); void run('stop'); }} onClose={() => setConfirming(false)}>
        The call stays connected. Transcription cannot be turned back on during this call.
      </ConfirmDialog>
    </>
  );
}
