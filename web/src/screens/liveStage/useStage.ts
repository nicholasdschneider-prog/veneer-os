import { useEffect, useState } from 'react';
import { createStageFeed, emptyStage, loadStage, type StageState } from '@/lib/stage';
import { wsBus } from '@/lib/ws';

/** The socket normally says when to read again; this covers one that died quietly. */
const FALLBACK_MS = 30_000;

export function useStage(threadId: string | null): StageState {
  const [state, setState] = useState(emptyStage);
  useEffect(() => {
    const feed = createStageFeed(() => loadStage(threadId), setState);
    const refresh = () => void feed.refresh();
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    refresh();
    const unsubscribe = wsBus.subscribeStage(refresh);
    const timer = setInterval(refresh, FALLBACK_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => { feed.close(); unsubscribe(); clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [threadId]);
  return state;
}

/** Whether Veneer is working in the project's chat right now. Observing does not mark the chat read. */
export function useThreadWorking(threadId: string | null): boolean {
  const [workingIn, setWorkingIn] = useState<string | null>(null);
  useEffect(() => {
    if (!threadId) return;
    const unsubscribe = wsBus.subscribe(threadId, {
      presenceOnly: true,
      onStatus: (status) => setWorkingIn(status === 'working' ? threadId : null),
      onDisconnect: () => setWorkingIn(null),
    });
    return () => { unsubscribe(); setWorkingIn(null); };
  }, [threadId]);
  return threadId !== null && workingIn === threadId;
}

/** Server time, for ages that are minutes long. */
export function useStageNow(offsetMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return now + offsetMs;
}
