import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import { callHudApi, isLive, serverNow } from '@/lib/callHud';
import { emptyHud, hudReducer, missingCard } from '@/lib/callHudReducer';
import { openHudSocket, type SocketStatus } from '@/lib/callHudSocket';
import type { HudCallView } from '@/lib/callHudTypes';

const ACTIVE_POLL_MS = 2000;

/** Server-corrected time that ticks once a second while `running`. */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    if (!running) return;
    setNow(serverNow());
    const timer = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

/**
 * Follows whichever call is active: finds it by polling, streams it over the
 * socket, and once it ends keeps its saved record fresh until the notes are in.
 * `resumeWithinMs` also picks up a call that ended that recently on first load.
 */
export function useLiveCall({ resumeWithinMs = 0 }: { resumeWithinMs?: number } = {}) {
  const [hud, dispatch] = useReducer(hudReducer, emptyHud);
  const [socket, setSocket] = useState<SocketStatus>('connecting');
  const [ready, setReady] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const latest = useRef(hud);
  latest.current = hud;
  const callId = hud.call?.id ?? null;
  const live = isLive(hud.call);
  const streaming = live && socket === 'open';

  const follow = useCallback((call: HudCallView | null) => dispatch({ type: 'follow', call }), []);
  const reload = useCallback(async (id: string, replace: boolean) => {
    try {
      const detail = await callHudApi.detail(id);
      if (latest.current.call?.id === id) dispatch({ type: 'detail', detail, replace });
    } catch (e) {
      // Deleted from another screen: stop showing it.
      if (e instanceof ApiError && e.status === 404 && latest.current.call?.id === id && !isLive(latest.current.call)) dispatch({ type: 'follow', call: null });
    }
  }, []);

  useEffect(() => {
    if (!resumeWithinMs) return;
    let on = true;
    void callHudApi.calls(1).then(([recent]) => {
      if (on && recent?.endedMs && !latest.current.call && serverNow() - recent.endedMs < resumeWithinMs) dispatch({ type: 'follow', call: recent });
    }).catch(() => undefined);
    return () => { on = false; };
  }, [resumeWithinMs]);

  useEffect(() => {
    if (streaming) { setUnreachable(false); return; }
    let on = true;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const active = await callHudApi.active();
        if (!on) return;
        failures = 0;
        setUnreachable(false);
        setReady(true);
        const current = latest.current.call;
        if (active && (active.id !== current?.id || isLive(current))) dispatch({ type: 'follow', call: active });
        else if (!active && current && isLive(current)) void reload(current.id, false);
      } catch {
        if (!on) return;
        failures += 1;
        if (failures >= 3) { setUnreachable(true); setReady(true); }
      }
      if (on) timer = setTimeout(() => void poll(), ACTIVE_POLL_MS);
    };
    void poll();
    return () => { on = false; clearTimeout(timer); };
  }, [streaming, reload]);

  useEffect(() => {
    if (!callId || !live) return;
    setSocket('connecting');
    void reload(callId, false);
    return openHudSocket({
      callId,
      lastSeq: () => latest.current.lastSeq,
      onFrame: (frame) => dispatch({ type: 'frame', frame }),
      onStatus: (status) => {
        setSocket(status);
        if (status === 'reconnecting') dispatch({ type: 'disconnected' });
      },
    });
  }, [callId, live, reload]);

  // Once words stop arriving the saved record is the truth: notes appear in it,
  // and a transcript deleted from another screen disappears from it.
  const settled = Boolean(callId) && (!live || hud.call?.transcription === 'stopped');
  const waitingForNotes = !live && hud.call?.notesState === 'pending';
  useEffect(() => {
    if (!callId || !settled) return;
    void reload(callId, true);
    const timer = setInterval(() => void reload(callId, true), waitingForNotes || live ? 3000 : 15_000);
    return () => clearInterval(timer);
  }, [callId, settled, waitingForNotes, live, reload]);

  // A card was matched that is not in the loaded pack: the pack was rebuilt.
  const missing = missingCard(hud);
  useEffect(() => {
    if (!callId || !missing) return;
    const timer = setInterval(() => void reload(callId, false), 3000);
    return () => clearInterval(timer);
  }, [callId, missing, reload]);

  return { hud, dispatch, follow, live, socket, ready, unreachable, reconnecting: live && socket === 'reconnecting' };
}
