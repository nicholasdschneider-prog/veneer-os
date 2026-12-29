import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { CaptureError, MAX_SHOTS, type Capture, type Captured, type CaptureJob } from './capture.js';
import type { StageView } from './contract.js';
import type { Screens } from './screens.js';
import { StageRefusal } from './store.js';

/** James's eyes on the stage (docs/live-stage.md): the query, the queue, the warnings and the two kinds of answer. */

export const TV = { width: 1920, height: 1080 };
const flag = z.enum(['0', '1', 'true', 'false']).transform((v) => v === '1' || v === 'true');
const pixels = z.coerce.number().int().min(320).max(3_840);
const Query = z.object({
  page: z.coerce.number().int().min(1).max(500).optional(),
  all_pages: flag.optional(),
  width: pixels.optional(),
  height: pixels.optional(),
  /** `tv`: the size Nick's screen reported, browser bars and all. */
  size: z.enum(['tv']).optional(),
  format: z.enum(['png', 'json']).optional(),
}).strict();
export type ShotQuery = z.infer<typeof Query>;
export interface Warning { code: string; message: string; page?: number }

export function shotQuery(query: unknown): ShotQuery {
  const parsed = Query.safeParse(query);
  const refuse = (field: string, message: string): never => { throw new StageRefusal(400, 'invalid_query', `${field}: ${message}`, field); };
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return refuse([...issue.path, ...(issue.code === 'unrecognized_keys' ? issue.keys.slice(0, 1) : [])].join('.') || 'query', issue.message);
  }
  const q = parsed.data;
  if ((q.width === undefined) !== (q.height === undefined)) refuse(q.width === undefined ? 'width' : 'height', 'send width and height together');
  if (q.size && q.width) refuse('size', 'send size=tv or width and height, not both');
  if (q.all_pages && q.page) refuse('page', 'send page or all_pages, not both');
  return q;
}

const WAITING = 3;
const CACHE_MS = 30_000;
const CACHED = 4;
const SMALLEST = 32;
const FAILURE = { chrome_missing: 503, page_out_of_range: 404, render_timeout: 504, render_failed: 502 } as const;

export function createScreenshots(capture: Capture, now: () => number = Date.now) {
  const cache = new Map<string, { at: number; result: Captured }>();
  let tail: Promise<unknown> = Promise.resolve();
  let queued = 0;

  /** One Chrome at a time. The same picture asked for again within half a minute is not taken again. */
  async function take(job: CaptureJob): Promise<Captured> {
    const key = createHash('sha256').update(JSON.stringify([job.view.focus, job.view.live_activity?.text, job.width, job.height, job.pages, job.sheet])).digest('hex');
    const cached = () => { const hit = cache.get(key); return hit && now() - hit.at < CACHE_MS ? hit.result : null; };
    const hit = cached();
    if (hit) return hit;
    if (queued > WAITING) throw new StageRefusal(429, 'busy', 'Other stage pictures are being taken. Try again in about 10 seconds.');
    queued++;
    const turn = tail.then(async () => {
      const done = cached();
      if (done) return done;
      const result = await capture(job);
      cache.delete(key);
      cache.set(key, { at: now(), result });
      if (cache.size > CACHED) cache.delete(cache.keys().next().value!);
      return result;
    }).finally(() => { queued--; });
    tail = turn.catch(() => undefined);
    try { return await turn; } catch (error) {
      if (error instanceof CaptureError) {
        if (error.code !== 'page_out_of_range') console.warn(`[stage] screenshot: ${error.message}`);
        throw new StageRefusal(FAILURE[error.code], error.code, error.message, error.code === 'page_out_of_range' ? 'page' : undefined);
      }
      throw error;
    }
  }

  interface Ask { view: StageView; query: ShotQuery; asset: CaptureJob['asset']; screens: Screens; preview: boolean; /** Pictures James may not open. */ withheld: number }
  async function shoot({ view, query, asset, screens, preview, withheld }: Ask) {
    if (!view.focus) throw new StageRefusal(409, 'nothing_on_stage', preview ? 'This update would leave the stage without anything to show.' : 'The stage is empty: it shows only its waiting message.');
    const warnings: Warning[] = [];
    const tv = screens.tv();
    if (query.size === 'tv' && !tv) throw new StageRefusal(409, 'tv_not_reporting', 'No screen has reported its size in the last few minutes. Leave out size=tv for 1920x1080.', 'size');
    const width = query.width ?? (query.size === 'tv' ? tv!.width : TV.width);
    const height = query.height ?? (query.size === 'tv' ? tv!.height : TV.height);
    const follows = !preview && tv !== null && tv.revision === view.revision;
    const source = query.all_pages ? 'all' : query.page ? 'requested' : follows ? 'tv' : 'assumed';
    if (!preview) {
      if (!tv) warnings.push({ code: 'tv_not_reporting', message: 'No screen has reported in the last few minutes, so the page Nick is on is unknown. The stage may be closed, in the background, or need one refresh.' });
      else {
        if (tv.revision !== view.revision) warnings.push({ code: 'tv_behind', message: `Nick's screen last reported revision ${tv.revision}; the stage is at ${view.revision}.` });
        if (tv.width !== TV.width || tv.height !== TV.height) warnings.push({ code: 'tv_size', message: `Nick's screen shows the stage at ${tv.width}x${tv.height}${tv.fullscreen ? '' : ', not full screen'}. size=tv takes the picture at that size.` });
      }
    }
    const job = { view, width, height, asset, sheet: Boolean(query.all_pages) && query.format !== 'json' };
    let page = query.page ?? (follows ? tv!.page : 1);
    let result: Captured;
    try { result = await take({ ...job, pages: query.all_pages ? 'all' : page }); } catch (error) {
      // Nick's screen has another size and so more pages than this picture.
      if (source !== 'tv' || page === 1 || !(error instanceof StageRefusal) || error.code !== 'page_out_of_range') throw error;
      warnings.push({ code: 'tv_page_differs', message: `Nick's screen is on page ${page} of ${tv!.pages}, but at ${width}x${height} the card has fewer pages. This is page 1.` });
      page = 1;
      result = await take({ ...job, pages: 1 });
    }
    const { pages, checks, shots } = result;
    if (pages > 1) warnings.push({ code: 'several_pages', message: `The card takes ${pages} pages. They do not turn by themselves.` });
    for (const check of checks) {
      if (check.overflow) warnings.push({ code: 'overflow', page: check.page, message: `Page ${check.page}: something does not fit and may be cut off.` });
      if (check.size !== null && check.size <= SMALLEST) warnings.push({ code: 'small_text', page: check.page, message: `Page ${check.page}: the text is at size ${check.size} (76 is the largest), hard to read across a room.` });
      if (check.missingPictures) warnings.push({ code: 'picture_missing', page: check.page, message: `Page ${check.page}: a picture did not load here.` });
    }
    if (checks.length < pages) warnings.push({ code: 'not_all_checked', message: `Only ${checks.length} of the ${pages} pages were checked.` });
    if (query.all_pages && pages > MAX_SHOTS) warnings.push({ code: 'not_all_shown', message: `Only the first ${MAX_SHOTS} of ${pages} pages are shown. Ask for the others with page.` });
    if (withheld) warnings.push({ code: 'picture_withheld', message: `${withheld} picture${withheld === 1 ? '' : 's'} on Nick's screen ${withheld === 1 ? 'is' : 'are'} left out here because you may not open the file.` });
    return {
      shots, sheet: result.sheet,
      info: {
        ok: true as const, preview, revision: view.revision, thread_id: view.focus.thread_id, title: view.focus.title,
        page: query.all_pages ? null : page, pages, page_source: source, width, height, warnings,
        page_checks: checks.map((c) => ({ page: c.page, text_size: c.size, overflow: c.overflow, missing_pictures: c.missingPictures })),
        tv: tv && { revision: tv.revision, page: tv.page, pages: tv.pages, width: tv.width, height: tv.height, fullscreen: tv.fullscreen, seconds_ago: screens.age(tv) },
        screens: screens.list().length,
      },
    };
  }

  /** Sends bytes directly: the answer wrappers for JSON would search megabytes of picture for secrets, and keep a copy for retries. */
  async function respond(req: Request, res: Response, ask: Ask): Promise<void> {
    const { info, shots, sheet } = await shoot(ask);
    if (res.destroyed) return;
    const asJson = ask.query.format ? ask.query.format === 'json' : req.accepts(['image/png', 'application/json']) === 'application/json';
    const body = asJson
      ? Buffer.from(JSON.stringify({ ...info, images: shots.map((s) => ({ page: s.page, width: info.width, height: info.height, png_base64: s.png.toString('base64') })) }))
      : sheet ?? shots[0]!.png;
    // Headers hold plain ASCII only.
    const ascii = (text: string) => text.replace(/[^\x20-\x7e]/g, '?');
    res.status(200).set({
      'Content-Type': asJson ? 'application/json; charset=utf-8' : 'image/png', 'Content-Length': String(body.length), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'X-Stage-Revision': String(info.revision), 'X-Stage-Thread': info.thread_id, 'X-Stage-Preview': String(info.preview),
      'X-Stage-Page': info.page === null ? 'all' : String(info.page), 'X-Stage-Pages': String(info.pages), 'X-Stage-Page-Source': info.page_source,
      'X-Stage-Size': `${info.width}x${info.height}`, 'X-Stage-Warnings': ascii(info.warnings.map((w) => (w.page ? `${w.code}:${w.page}` : w.code)).slice(0, 60).join(',')) || 'none',
      ...(info.tv ? { 'X-Stage-TV-Seconds-Ago': String(info.tv.seconds_ago) } : {}),
    }).end(body);
  }
  return { respond };
}
export type Screenshots = ReturnType<typeof createScreenshots>;
