import type { StageBrief, StageDocument, StageFocus, StageImage, StageView } from './stageTypes';

/* ── Routes ── */

/** #/stage follows whatever James puts up; #/brief/<thread_id> stays on one project. */
export function stageRoute(routePath: string): { threadId: string | null } | null {
  if (routePath === '#/stage') return { threadId: null };
  const id = /^#\/brief\/([^/]+)$/.exec(routePath)?.[1];
  if (!id) return null;
  try { return { threadId: decodeURIComponent(id) }; } catch { return null; }
}

/* ── Loading ── */

export interface StageContent {
  brief: StageBrief | null;
  /** A focused card, instead of the project page. */
  focus: StageFocus | null;
  liveActivity: StageView['live_activity'];
  updatedAt: string | null;
  /** Null on #/brief, whose answer carries none. */
  revision: number | null;
}
/**
 * `waiting` is a server without this page yet, or one that cannot be reached: nothing
 * to show, and it keeps trying. `offsetMs` is the server's clock minus this screen's.
 */
export type StageAnswer =
  | { kind: 'view'; content: StageContent; offsetMs: number }
  | { kind: 'forbidden' } | { kind: 'missing' } | { kind: 'waiting' };

const TIMEOUT_MS = 15_000;

/** The Date header has one-second precision, so small differences are left alone. */
function clockOffset(header: string | null): number {
  const offset = header ? Date.parse(header) - Date.now() : NaN;
  return Number.isFinite(offset) && Math.abs(offset) >= 2000 ? offset : 0;
}

export async function loadStage(threadId: string | null): Promise<StageAnswer> {
  try {
    const res = await fetch(threadId === null ? '/api/stage' : `/api/stage/brief/${encodeURIComponent(threadId)}`, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    // The app's own answers are JSON. HTML is an older server's app page, a proxy error or a sign-in page.
    const data = (await res.json().catch(() => null)) as Partial<Omit<StageView, 'brief'> & { brief: StageBrief | null }> | null;
    if (!data || typeof data !== 'object') return { kind: 'waiting' };
    if (res.status === 403) return { kind: 'forbidden' };
    if (res.status === 404 && threadId !== null) return { kind: 'missing' };
    if (!res.ok || data.ok !== true || data.brief === undefined || (threadId !== null && !data.brief)) return { kind: 'waiting' };
    return {
      kind: 'view',
      offsetMs: clockOffset(res.headers.get('date')),
      content: threadId === null
        ? { brief: null, focus: data.focus ?? null, liveActivity: data.live_activity ?? null, updatedAt: data.updated_at ?? null, revision: data.revision ?? null }
        : { brief: data.brief, focus: null, liveActivity: null, updatedAt: data.brief?.updated_at ?? null, revision: null },
    };
  } catch {
    return { kind: 'waiting' };
  }
}

export interface StageState {
  status: 'loading' | 'ready' | 'waiting' | 'forbidden' | 'missing';
  /** The last good content. It stays while requests fail, so the TV is never blank. */
  content: StageContent | null;
  reconnecting: boolean;
  offsetMs: number;
}
export const emptyStage: StageState = { status: 'loading', content: null, reconnecting: false, offsetMs: 0 };

/** Reads the stage whenever asked and drops answers that arrive out of order. */
export function createStageFeed(load: () => Promise<StageAnswer>, onChange: (state: StageState) => void) {
  let state = emptyStage;
  let issued = 0;
  let applied = 0;
  let closed = false;
  const set = (next: Partial<StageState>) => { state = { ...state, ...next }; onChange(state); };
  return {
    async refresh(): Promise<void> {
      const seq = ++issued;
      const answer = await load();
      if (closed || seq < applied) return;
      if (answer.kind === 'view') {
        const shown = state.content?.revision ?? null;
        const next = answer.content.revision;
        // A lower revision is an old answer, unless nothing newer was asked: then the server's count restarted.
        if (shown !== null && next !== null && next < shown && seq !== issued) return;
        applied = seq;
        set({ status: 'ready', content: answer.content, reconnecting: false, offsetMs: answer.offsetMs });
        return;
      }
      applied = seq;
      if (answer.kind !== 'waiting') set({ status: answer.kind, content: null, reconnecting: false });
      else if (state.content) set({ reconnecting: true });
      else set({ status: 'waiting' });
    },
    close() { closed = true; },
  };
}

/* ── Time ── */

/** Activity older than this is history, not something happening now. */
export const ACTIVITY_FRESH_MS = 10 * 60_000;

/** Reads ISO times, and SQLite's "YYYY-MM-DD HH:MM:SS", which is UTC. */
export const stageTime = (at: string) => Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(at) ? `${at.replace(' ', 'T')}Z` : at);
export const isFresh = (at: string, nowMs: number) => nowMs - stageTime(at) < ACTIVITY_FRESH_MS;

export function ago(at: string, nowMs: number): string {
  const min = Math.floor((nowMs - stageTime(at)) / 60_000);
  if (!Number.isFinite(min)) return '';
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} hr ago`;
  const days = Math.floor(min / (24 * 60));
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/* ── Content ── */

/** A photo keeps its key when its caption, price or position changes, so it is not loaded again. */
export function keyedImages(images: StageImage[]): Array<StageImage & { key: string }> {
  const seen = new Map<string, number>();
  return images.map((image) => {
    const n = seen.get(image.url) ?? 0;
    seen.set(image.url, n + 1);
    return { ...image, key: n ? `${image.url}#${n}` : image.url };
  });
}

/** An absolute web address, or null. Everything else would take the TV off this page. */
export function webHref(href: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try { return new URL(href).href; } catch { return null; }
}

/**
 * The Markdown component blocks links without a leading slash, so [list](list.md) would
 * read "list [blocked]". Images keep their path, which image_base needs, and code is left alone.
 */
export function rootDocumentLinks(markdown: string): string {
  return markdown.replace(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)|(!?)(\[(?:[^[\]\n]|!?\[[^[\]\n]*\](?:\([^()\n]*\))?)*\]\(<?)(?![a-z][a-z0-9+.-]*:|[/#<>)])(?:\.{1,2}\/)*/gi,
    (whole, code: string | undefined, image: string, open: string) => (code !== undefined || image ? whole : `${open}/`));
}

const pathOf = (href: string) => {
  const path = href.replace(/^file:\/\//i, '').replace(/[?#].*$/, '');
  try { return decodeURIComponent(path); } catch { return path; }
};
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1).toLowerCase();

/** The document a local link points to. rootDocumentLinks turns relative links into /paths, so the end of the path decides. */
export function documentForHref(href: string, documents: StageDocument[]): number | null {
  if (/^(?!file:)[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return null;
  const path = pathOf(href);
  const file = baseName(path);
  if (!file) return null;
  const tail = `/${path.replace(/^(?:\.{0,2}\/)+/, '')}`;
  const tests: Array<(doc: StageDocument) => boolean> = [
    (doc) => doc.path === path,
    (doc) => Boolean(doc.path?.endsWith(tail)),
    (doc) => doc.path !== null && baseName(doc.path) === file,
    (doc) => doc.name.toLowerCase() === file.replace(/\.(?:md|markdown)$/, ''),
  ];
  for (const test of tests) {
    const index = documents.findIndex(test);
    if (index >= 0) return index;
  }
  return null;
}
