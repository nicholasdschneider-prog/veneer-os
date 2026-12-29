import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import fs from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectCdp, type CdpConnection } from '../channels/cdpClient.js';
import { resolveChrome } from '../platform.js';
import { publicAddress, publicUrl } from '../veneerBrowser/publicReader.js';
import type { StageView } from './contract.js';

/**
 * Pictures of the stage: the page the TV runs, from the same build, in a private
 * headless Chrome. The browser never reaches the server or the network. Every
 * request is answered here, so there is no sign-in to get around: the stage data
 * is what the caller passes in, and only pictures named on the card are fetched.
 */

export interface Picture { type: string; body: Buffer }
export interface CaptureJob {
  view: StageView;
  width: number;
  height: number;
  /** One page, counted from 1, or all of them. */
  pages: number | 'all';
  /** The pictures of a wide request on one sheet instead of one by one. */
  sheet: boolean;
  /** A picture of the page's own, by its /api/stage/asset/... address. */
  asset(url: URL): Promise<Picture | null>;
}
export interface PageCheck { page: number; /** Text size of 76, on a 1920x1080 scale. */ size: number | null; overflow: boolean; missingPictures: number }
export interface Shot { page: number; png: Buffer }
export interface Captured { pages: number; checks: PageCheck[]; shots: Shot[]; sheet: Buffer | null }
export type Capture = (job: CaptureJob) => Promise<Captured>;

export class CaptureError extends Error {
  constructor(readonly code: 'chrome_missing' | 'page_out_of_range' | 'render_timeout' | 'render_failed', message: string) { super(message); }
}

export const MAX_SHOTS = 12;
/** With more pages than this only the wanted ones are looked at. */
const CHECK_ALL = 24;
const PICTURE_BYTES = 15 * 1024 * 1024;
const PICTURE_WAIT_MS = 6_000;
/** Reserved name (RFC 2606): it exists nowhere, so a request that is missed goes nowhere. */
const ORIGIN = 'https://stage.invalid';
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.webmanifest': 'application/manifest+json' };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const run = promisify(execFile);

/** A picture from the web, with the address checked before every connection and pinned to it. */
export async function publicPicture(address: string, signal: AbortSignal): Promise<Picture | null> {
  let url = publicUrl(address);
  for (let hop = 0; hop <= 3; hop++) {
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const answers = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true });
    if (!answers.length || answers.some((a) => !publicAddress(a.address))) return null;
    const target = answers.find((a) => a.family === 4) ?? answers[0]!;
    const answer = await new Promise<{ next?: string; picture: Picture | null }>((resolve, reject) => {
      const req = https.get(url, {
        agent: false, signal, headers: { accept: 'image/*', 'accept-encoding': 'identity', 'user-agent': 'Mozilla/5.0' },
        lookup: (_host, options, done) => {
          if ((options as { all?: boolean }).all) (done as unknown as (e: null, a: unknown[]) => void)(null, [target]);
          else done(null, target.address, target.family);
        },
      }, (res) => {
        const status = res.statusCode ?? 0;
        const type = String(res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        if (status >= 300 && status < 400 && res.headers.location) { res.destroy(); resolve({ next: res.headers.location, picture: null }); return; }
        if (status !== 200 || !/^image\/[a-z0-9.+-]+$/.test(type)) { res.destroy(); resolve({ picture: null }); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > PICTURE_BYTES) res.destroy(new Error('picture too large')); else chunks.push(chunk); });
        res.on('error', reject);
        res.on('end', () => resolve({ picture: { type, body: Buffer.concat(chunks) } }));
      });
      req.on('error', reject);
    });
    if (!answer.next) return answer.picture;
    url = publicUrl(new URL(answer.next, url).href);
  }
  return null;
}

/* ── Chrome ── */

const running = new Set<number>();
const killGroup = (pid: number) => { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } };
let hooked = false;

/** Chrome's crash handler leaves the process group; only its arguments still name the profile. */
async function killByProfile(marker: string): Promise<void> {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,command='], { maxBuffer: 16 * 1024 * 1024 }).catch(() => ({ stdout: '' }));
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match && match[2]!.includes(marker) && /chrom|crashpad/i.test(match[2]!) && Number(match[1]) !== process.pid) {
      try { process.kill(Number(match[1]), 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}

async function removeProfile(dir: string): Promise<void> {
  await killByProfile(dir);
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((error: Error) => console.warn(`[stage] profile not removed: ${error.message}`));
}

export interface CaptureOptions {
  chrome?: string | null;
  dist?: string;
  timeoutMs?: number;
  /** Where profiles go. Short, because Chrome puts a socket in it. Leftovers of a killed server are cleared from here. */
  profiles?: string;
  picture?: typeof publicPicture;
}

export function createCapture(options: CaptureOptions = {}): Capture {
  const dist = options.dist ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/dist');
  const timeoutMs = options.timeoutMs ?? 40_000;
  const profiles = options.profiles ?? '/tmp/veneer-stage-shots';
  const picture = options.picture ?? publicPicture;
  let swept = false;

  return async (job) => {
    const chrome = options.chrome === undefined ? resolveChrome() : options.chrome;
    if (!chrome) throw new CaptureError('chrome_missing', 'Chrome is not installed on the server.');
    if (!hooked) { hooked = true; process.once('exit', () => running.forEach(killGroup)); }
    await fs.promises.mkdir(profiles, { recursive: true, mode: 0o700 });
    if (!swept) {
      swept = true;
      for (const name of await fs.promises.readdir(profiles)) await removeProfile(path.join(profiles, name));
    }
    const profile = await fs.promises.mkdtemp(path.join(profiles, 'p-'));
    const stop = new AbortController();
    let child: ChildProcess | null = null;
    let cdp: CdpConnection | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const died = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CaptureError('render_timeout', `The picture was not ready within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
        child = spawn(chrome, [
          '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
          '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
          '--disable-breakpad', '--disable-crash-reporter', '--use-mock-keychain', '--password-store=basic', '--mute-audio', '--hide-scrollbars',
          '--force-color-profile=srgb', '--force-device-scale-factor=1',
          // Whatever is not answered below has nowhere to go, this machine included.
          '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>',
          'about:blank',
        ], { detached: true, stdio: 'ignore' });
        if (child.pid) running.add(child.pid);
        child.once('error', (error) => reject(new CaptureError('render_failed', `Chrome did not start: ${error.message}`)));
        child.once('exit', () => reject(new CaptureError('render_failed', 'Chrome stopped before the picture was taken.')));
      });
      died.catch(() => undefined);
      const work = async () => {
        cdp = await connectCdp(await debuggerUrl(profile, stop.signal), { timeoutMs: 15_000 });
        return await shoot(cdp, job, { dist, picture, signal: stop.signal });
      };
      const result = work();
      result.catch(() => undefined);
      return await Promise.race([result, died]);
    } catch (error) {
      if (error instanceof CaptureError) throw error;
      throw new CaptureError('render_failed', `The picture could not be taken: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
      stop.abort();
      (cdp as CdpConnection | null)?.close();
      const pid = (child as ChildProcess | null)?.pid;
      if (pid) { killGroup(pid); running.delete(pid); }
      await removeProfile(profile);
    }
  };
}

async function debuggerUrl(profile: string, signal: AbortSignal): Promise<string> {
  for (;;) {
    signal.throwIfAborted();
    const [port, id] = (await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n');
    if (port && id) return `ws://127.0.0.1:${port}${id}`;
    await sleep(40);
  }
}

/* ── The page ── */

interface Around { dist: string; picture: typeof publicPicture; signal: AbortSignal }
interface Reading { page: number; pages: number; size: number | null; overflow: boolean; missingPictures: number; loading: boolean }

/** Runs in the page. FocusView names its page, page count and text size on .talk. */
const READ = `(async () => {
  await document.fonts.ready;
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const talk = document.querySelector('.talk');
  const shown = talk?.querySelector('.talk-page');
  if (!talk?.dataset.pages || !shown) return null;
  const pictures = [...shown.querySelectorAll('img')];
  const cut = (el) => el.scrollWidth > el.clientWidth + 1;
  const outside = [...talk.querySelectorAll('h1, .talk-label')].some((el) => { const r = el.getBoundingClientRect(); return cut(el) || r.top < 0 || r.right > innerWidth + 1; });
  const height = [...shown.children].reduce((sum, el) => sum + el.getBoundingClientRect().height, 0);
  return {
    page: Number(talk.dataset.page), pages: Number(talk.dataset.pages), size: Number(talk.dataset.size) || null,
    overflow: outside || height > shown.clientHeight + 1 || [...shown.querySelectorAll('.talk-row > div, p, blockquote, .talk-pair > div')].some(cut),
    loading: pictures.some((el) => !el.complete),
    missingPictures: pictures.filter((el) => el.complete && !el.naturalWidth).length + [...shown.querySelectorAll('figure')].filter((el) => !el.querySelector('img')).length,
  };
})()`;

async function openPage(cdp: CdpConnection, width: number, height: number) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method: string, params: Record<string, unknown> = {}) => cdp.send(method, params, sessionId as string);
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const png = async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data as string, 'base64');
  const evaluate = async <T>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(String(exceptionDetails.exception?.description ?? exceptionDetails.text).split('\n')[0]);
    return result.value as T;
  };
  return { sessionId: sessionId as string, send, png, evaluate };
}

async function shoot(cdp: CdpConnection, job: CaptureJob, around: Around): Promise<Captured> {
  const { signal } = around;
  const page = await openPage(cdp, job.width, job.height);
  // No opening animation, so that the first frame is the finished slide.
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  cdp.on((event) => {
    if (event.method !== 'Fetch.requestPaused' || event.sessionId !== page.sessionId) return;
    const { requestId, request } = event.params as { requestId: string; request: { url: string; method: string } };
    void answer(request, job, around).catch(() => null).then((found) => {
      if (signal.aborted) return;
      if (!found) { cdp.post('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, page.sessionId); return; }
      cdp.post('Fetch.fulfillRequest', {
        requestId, responseCode: found.status, body: found.body.toString('base64'),
        responseHeaders: [{ name: 'Content-Type', value: found.type }, { name: 'Date', value: new Date().toUTCString() }, { name: 'Access-Control-Allow-Origin', value: '*' }],
      }, page.sessionId);
    });
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await page.send('Page.navigate', { url: `${ORIGIN}/#/stage` });

  /** The page once it holds still, with its pictures in, or as far as they came. */
  const settled = async (wanted: number | null): Promise<Reading> => {
    const patience = Date.now() + PICTURE_WAIT_MS;
    let last = '';
    for (;;) {
      signal.throwIfAborted();
      const reading = await page.evaluate<Reading | null>(READ);
      const now = JSON.stringify(reading);
      if (reading && (wanted === null || reading.page === wanted) && now === last && (!reading.loading || Date.now() > patience)) return reading;
      last = now;
      await sleep(50);
    }
  };
  let reading = await settled(null);
  const { pages } = reading;
  if (typeof job.pages === 'number' && job.pages > pages) {
    throw new CaptureError('page_out_of_range', `The card has ${pages} page${pages === 1 ? '' : 's'} at ${job.width}x${job.height}.`);
  }
  const wanted = (n: number) => (job.pages === 'all' ? n <= MAX_SHOTS : n === job.pages);
  const last = pages <= CHECK_ALL ? pages : job.pages === 'all' ? MAX_SHOTS : job.pages;
  const checks: PageCheck[] = [];
  const shots: Shot[] = [];
  for (let n = 1; n <= last; n++) {
    if (n > 1) {
      await page.evaluate(`document.querySelector('.talk nav button[aria-label="Next page"]').click()`);
      // Skipped pages of a very long card are passed, not studied.
      if (pages > CHECK_ALL && !wanted(n)) continue;
      reading = await settled(n);
    }
    checks.push({ page: n, size: reading.size, overflow: reading.overflow, missingPictures: reading.missingPictures + (reading.loading ? 1 : 0) });
    if (wanted(n)) shots.push({ page: n, png: await page.png() });
  }
  return { pages, checks, shots, sheet: job.sheet && shots.length > 1 ? await contactSheet(cdp, shots, job) : null };
}

/** Pages side by side, in reading order. */
async function contactSheet(cdp: CdpConnection, shots: Shot[], { width, height }: CaptureJob): Promise<Buffer> {
  const columns = width >= height ? 2 : Math.min(4, shots.length);
  const cell = Math.round(1920 / columns);
  const gap = 12;
  const cellHeight = Math.round((cell * height) / width);
  const rows = Math.ceil(shots.length / columns);
  const sheet = await openPage(cdp, columns * cell + (columns + 1) * gap, rows * cellHeight + (rows + 1) * gap);
  const { frameTree } = await sheet.send('Page.getFrameTree');
  const pictures = shots.map((s) => `<img src="data:image/png;base64,${s.png.toString('base64')}">`).join('');
  await sheet.send('Page.setDocumentContent', {
    frameId: frameTree.frame.id,
    html: `<!doctype html><style>body{margin:0;padding:${gap}px;background:#667;display:grid;grid-template-columns:repeat(${columns},${cell}px);gap:${gap}px}img{width:${cell}px;height:${cellHeight}px;display:block}</style>${pictures}`,
  });
  await sheet.evaluate('Promise.all([...document.images].map((i) => i.decode())).then(() => true)');
  return sheet.png();
}

/* ── Answers ── */

interface Answer { status: number; type: string; body: Buffer }
const json = (status: number, value: unknown): Answer => ({ status, type: 'application/json', body: Buffer.from(JSON.stringify(value)) });
/** Enough for the app to open #/stage. It names nobody. */
const ME = { ok: true, setupRequired: false, clientName: null, user: { id: 0, email: '', displayName: 'Stage', role: 'owner', status: 'active' } };

/** Null refuses the request. */
export async function answer(request: { url: string; method: string }, job: Pick<CaptureJob, 'view' | 'asset'>, { dist, picture, signal }: Around): Promise<Answer | null> {
  const url = new URL(request.url);
  if (url.origin !== ORIGIN) {
    const named = job.view.focus?.images.some((image) => { try { return image.src !== null && new URL(image.src).href === url.href; } catch { return false; } });
    const found = named && request.method === 'GET' ? await picture(url.href, signal) : null;
    return found && { status: 200, ...found };
  }
  if (url.pathname.startsWith('/api/')) {
    if (request.method !== 'GET') return json(404, { ok: false });
    if (url.pathname === '/api/me') return json(200, ME);
    if (url.pathname === '/api/stage') return json(200, job.view);
    const found = url.pathname.startsWith('/api/stage/asset/') ? await job.asset(url) : null;
    return found ? { status: 200, ...found } : json(404, { ok: false });
  }
  const file = path.join(dist, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname));
  if (!file.startsWith(dist + path.sep) || file.includes('\0')) return json(404, {});
  const body = await fs.promises.readFile(file).catch(() => null);
  return body ? { status: 200, type: TYPES[path.extname(file)] ?? 'application/octet-stream', body } : json(404, {});
}
