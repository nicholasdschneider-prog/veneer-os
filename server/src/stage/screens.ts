import { z } from 'zod';

/** What Nick's own screens say they show. In memory: it is about now, and a restart asks again within a minute. */

export const ScreenReport = z.object({
  /** Random per tab. */
  screen: z.string().regex(/^[\w-]{8,64}$/),
  revision: z.number().int().min(0),
  page: z.number().int().min(1).max(1_000),
  pages: z.number().int().min(1).max(1_000),
  width: z.number().int().min(1).max(20_000),
  height: z.number().int().min(1).max(20_000),
  /** The whole display, in the same units as width and height. */
  display_width: z.number().int().min(1).max(20_000),
  display_height: z.number().int().min(1).max(20_000),
  fullscreen: z.boolean(),
}).strict();
export type ScreenReport = z.infer<typeof ScreenReport>;
export interface Screen extends ScreenReport { at: number }

/** Screens report every minute; two missed reports mean it is off, asleep or in the background. */
export const SCREEN_FRESH_MS = 150_000;
const KEEP = 12;

export function createScreens(now: () => number = Date.now) {
  const screens = new Map<string, Screen>();
  const fresh = () => [...screens.values()].filter((s) => now() - s.at < SCREEN_FRESH_MS).sort((a, b) => b.at - a.at);
  return {
    report(report: ScreenReport): void {
      screens.delete(report.screen);
      screens.set(report.screen, { ...report, at: now() });
      while (screens.size > KEEP) screens.delete(screens.keys().next().value!);
    },
    list: fresh,
    /** The TV: the biggest display with the stage open, the latest to report among equals. */
    tv(): Screen | null {
      return fresh().reduce<Screen | null>((best, s) => (!best || s.display_width * s.display_height > best.display_width * best.display_height ? s : best), null);
    },
    age: (screen: Screen) => Math.max(0, Math.round((now() - screen.at) / 1000)),
  };
}
export type Screens = ReturnType<typeof createScreens>;
/** One for the web process: the page reports to one router and James reads through another. */
export const stageScreens = createScreens();
