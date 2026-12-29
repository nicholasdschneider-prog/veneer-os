import { useCallback, useEffect, useRef, useState } from 'react';

/** Again now and then, so the server can tell a screen that is on from one that was. */
const REPEAT_MS = 60_000;

/**
 * Tells the server which page of the card this screen is on and how big the
 * screen is, so James can look at the same thing instead of asking Nick for a
 * photo. Only while the page is visible. A report that fails is not missed: the
 * next one carries everything.
 */
export function useShownReport(revision: number | null): (page: number, pages: number) => void {
  const [screenId] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, '0')).join(''));
  const [shown, setShown] = useState<{ page: number; pages: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (revision === null || !shown) return;
    const send = () => {
      if (document.visibilityState !== 'visible') return;
      void fetch('/api/stage/shown', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          screen: screenId, revision, ...shown, width: window.innerWidth, height: window.innerHeight,
          display_width: window.screen.width, display_height: window.screen.height,
          fullscreen: document.fullscreenElement !== null || window.matchMedia('(display-mode: fullscreen)').matches,
        }),
      }).catch(() => undefined);
    };
    // Turning pages quickly or going full screen sends once, when it is over.
    const soon = () => { clearTimeout(timer.current); timer.current = setTimeout(send, 300); };
    soon();
    const repeat = setInterval(send, REPEAT_MS);
    window.addEventListener('resize', soon);
    document.addEventListener('visibilitychange', soon);
    return () => { clearTimeout(timer.current); clearInterval(repeat); window.removeEventListener('resize', soon); document.removeEventListener('visibilitychange', soon); };
  }, [revision, shown, screenId]);
  return useCallback((page, pages) => setShown((now) => (now?.page === page && now.pages === pages ? now : { page, pages })), []);
}
