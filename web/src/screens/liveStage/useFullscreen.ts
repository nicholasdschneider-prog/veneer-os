import { useEffect } from 'react';

const IGNORED = new Set(['Escape', 'Tab', 'Shift', 'Control', 'Alt', 'Meta']);

/**
 * Hides the browser's own bars. Browsers allow that only on a click or a key
 * press, so the first one does it. After someone leaves full screen, only the F
 * key brings it back. Devices without it (iPhone) are left as they are.
 */
export function useFullscreen(enabled: boolean): void {
  useEffect(() => {
    const root = document.documentElement;
    if (!enabled || typeof root.requestFullscreen !== 'function') return;
    let entered = false;
    let left = false;
    const enter = () => { if (!document.fullscreenElement) void root.requestFullscreen({ navigationUI: 'hide' }).catch(() => undefined); };
    const onClick = () => { if (!left) enter(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || IGNORED.has(event.key)) return;
      if (!left || event.key.toLowerCase() === 'f') enter();
    };
    const onChange = () => {
      if (document.fullscreenElement) { entered = true; left = false; } else if (entered) { entered = false; left = true; }
    };
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onChange);
      if (entered && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, [enabled]);
}
