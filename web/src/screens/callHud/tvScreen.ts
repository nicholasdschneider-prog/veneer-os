import { useEffect, type CSSProperties } from 'react';
import { getColorMode, getTheme } from '@/lib/theme';

/**
 * One design pixel of a 1920x1080 layout. Every size on the TV page is a
 * multiple of it, so 1080p and 4K look the same from across the room. The
 * floor keeps a laptop or phone readable.
 */
const px = (n: number) => `calc(max(0.62px, min(100vw / 1920, 100vh / 1080)) * ${n})`;
export const TV_SCALE = {
  '--spacing': px(4),
  '--radius': px(14),
  '--text-sm': px(22),
  '--text-base': px(26),
  '--text-lg': px(30),
  '--text-xl': px(36),
  '--text-2xl': px(44),
  '--text-3xl': px(54),
  '--text-4xl': px(66),
  '--text-5xl': px(88),
} as CSSProperties;

/** Dark unless this device was explicitly set to light. Restored on leaving the page. */
export function useTvTheme(): void {
  useEffect(() => {
    const root = document.documentElement;
    if (getTheme() !== 'default' || getColorMode() !== 'system') return;
    root.dataset.colorMode = 'dark';
    return () => { if (getColorMode() === 'system') delete root.dataset.colorMode; };
  }, []);
}

/** Keeps the screen on. Browsers drop the lock when the tab is hidden, so it is taken again on return. */
export function useWakeLock(): void {
  useEffect(() => {
    let on = true;
    let lock: WakeLockSentinel | null = null;
    const acquire = async () => {
      if (document.visibilityState !== 'visible' || !('wakeLock' in navigator) || (lock && !lock.released)) return;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (on) lock = next; else void next.release();
      } catch { /* not allowed on this device */ }
    };
    const request = () => void acquire();
    request();
    document.addEventListener('visibilitychange', request);
    return () => { on = false; document.removeEventListener('visibilitychange', request); void lock?.release().catch(() => undefined); };
  }, []);
}
