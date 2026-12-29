import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveChrome } from '../src/platform.js';
import { answer, createCapture, publicPicture, type CaptureJob } from '../src/stage/capture.js';
import type { StageView } from '../src/stage/contract.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZEAAAAAASUVORK5CYII=', 'base64');
/** Stands in for the built app: three pages, the way FocusView names them. The real page is checked by hand with each stage build. */
const APP = `<!doctype html><title>t</title><body style="margin:0"><main class="talk"><h1 id=h></h1><div class="talk-page" style="height:300px"></div><nav><button aria-label="Next page">n</button></nav></main>
<script type="module">
const talk = document.querySelector('.talk'), page = document.querySelector('.talk-page');
const { focus } = await (await fetch('/api/stage')).json();
const me = await (await fetch('/api/me')).json();
const probe = (url) => fetch(url).then((r) => r.status, () => 'blocked');
document.getElementById('h').textContent = JSON.stringify([me.user.role, await probe('/api/conversations'), await probe('LOCAL'), await probe('https://example.com/'), await probe('/../secret.txt')]);
globalThis.go = (n) => { page.innerHTML = '<p style="margin:0;height:' + (n === 3 ? 400 : 100) + 'px">' + focus.title + n + '</p>' + (n === 2 ? '<img src="' + focus.images[0].src + '"><img src="/api/stage/asset/t?path=missing">' : ''); talk.dataset.page = n; talk.dataset.pages = 3; talk.dataset.size = 80 - n; };
document.querySelector('button').onclick = () => go(Number(talk.dataset.page) + 1);
go(1);
</script>`;
const view = { ok: true, revision: 4, updated_at: null, live_activity: null, brief: null, focus: { thread_id: 't', title: 'Hi', images: [{ url: 'a.png', src: '/api/stage/asset/t?path=a.png' }, { url: 'https://pics.example.com/b.png', src: 'https://pics.example.com/b.png' }] } } as unknown as StageView;

describe.skipIf(!resolveChrome())('the stage in a private Chrome', () => {
  let tmp: string, dist: string, profiles: string, server: http.Server;
  let reached = 0;
  const asked: string[] = [];
  const job = (over: Partial<CaptureJob> = {}): CaptureJob => ({ view, width: 640, height: 360, pages: 1, sheet: false, asset: async (url) => { asked.push(url.search); return url.search === '?path=a.png' ? { type: 'image/png', body: PNG } : null; }, ...over });
  const size = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)];
  const clean = () => {
    expect(fs.readdirSync(profiles)).toEqual([]);
    expect(execFileSync('/bin/ps', ['-axo', 'command='], { maxBuffer: 1 << 24 }).toString().split('\n').filter((l) => l.includes(profiles))).toEqual([]);
  };
  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync('/tmp/vsc-')); dist = path.join(tmp, 'dist'); profiles = path.join(tmp, 'p');
    fs.mkdirSync(dist);
    server = http.createServer((_req, res) => { reached++; res.setHeader('access-control-allow-origin', '*'); res.end('x'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');
    fs.writeFileSync(path.join(dist, 'index.html'), APP.replace('LOCAL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/`));
  });
  afterAll(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('takes pages and checks them all, reaching nothing else', async () => {
    const capture = createCapture({ dist, profiles });
    const one = await capture(job({ pages: 2 }));
    expect(one).toMatchObject({ pages: 3, sheet: null, checks: [{ page: 1, size: 79, overflow: false, missingPictures: 0 }, { page: 2, size: 78, missingPictures: 1 }, { page: 3, size: 77, overflow: true }] });
    expect(one.shots.map((s) => [s.page, ...size(s.png)])).toEqual([[2, 640, 360]]);
    expect(asked).toEqual(expect.arrayContaining(['?path=a.png', '?path=missing']));
    expect(reached).toBe(0);
    clean();
    const all = await capture(job({ pages: 'all', sheet: true }));
    expect(all.shots).toHaveLength(3);
    expect(size(all.sheet!)).toEqual([2 * 960 + 36, 2 * 540 + 36]);
    await expect(capture(job({ pages: 4 }))).rejects.toMatchObject({ code: 'page_out_of_range', message: 'The card has 3 pages at 640x360.' });
    clean();
  }, 60_000);

  it('leaves nothing behind when it is too slow, stops or cannot start', async () => {
    const empty = path.join(tmp, 'empty'); fs.mkdirSync(empty); fs.writeFileSync(path.join(empty, 'index.html'), '<p>never ready</p>');
    await expect(createCapture({ dist: empty, profiles, timeoutMs: 2_500 })(job())).rejects.toMatchObject({ code: 'render_timeout' });
    clean();
    const crashing = createCapture({ dist: empty, profiles })(job());
    const main = () => execFileSync('/bin/ps', ['-axo', 'pid=,command='], { maxBuffer: 1 << 24 }).toString().split('\n').find((l) => l.includes(profiles) && l.includes('--headless=new') && !l.includes('--type='));
    await expect.poll(main, { timeout: 10_000 }).toBeTruthy();
    process.kill(Number(main()!.trim().split(/\s+/)[0]), 'SIGKILL');
    await expect(crashing).rejects.toMatchObject({ code: 'render_failed' });
    clean();
    await expect(createCapture({ dist, profiles, chrome: '/nowhere/chrome' })(job())).rejects.toMatchObject({ code: 'render_failed' });
    await expect(createCapture({ dist, profiles, chrome: null })(job())).rejects.toMatchObject({ code: 'chrome_missing' });
    clean();
  }, 60_000);

  it('clears what a killed server left', async () => {
    fs.mkdirSync(path.join(profiles, 'p-old'), { recursive: true });
    await createCapture({ dist, profiles })(job());
    clean();
  }, 30_000);
});

describe('what the page may ask for', () => {
  const around = { dist: '/nowhere', signal: new AbortController().signal, picture: async (url: string) => ({ type: 'image/png', body: Buffer.from(url) }) };
  const ask = (url: string, method = 'GET') => answer({ url, method }, { view, asset: async () => null }, around);
  it('fetches only pictures named on the card', async () => {
    expect((await ask('https://pics.example.com/b.png'))?.body.toString()).toBe('https://pics.example.com/b.png');
    for (const url of ['https://pics.example.com/c.png', 'https://example.com/', 'http://127.0.0.1:3100/api/me', 'https://stage.invalid.example.com/']) expect(await ask(url), url).toBeNull();
    expect(await ask('https://pics.example.com/b.png', 'POST')).toBeNull();
    expect((await ask('https://stage.invalid/api/conversations'))?.status).toBe(404);
    expect((await ask('https://stage.invalid/api/stage/shown', 'POST'))?.status).toBe(404);
    expect((await ask('https://stage.invalid/%2e%2e/%2e%2e/etc/hosts'))?.status).toBe(404);
  });
  it('never connects to this machine or its network', async () => {
    const { signal } = new AbortController();
    for (const url of ['https://127.0.0.1/a.png', 'https://10.0.0.5/a.png', 'https://[::1]/a.png', 'https://169.254.169.254/a.png', 'https://localhost/a.png']) await expect(publicPicture(url, signal), url).rejects.toThrow('blocked_url');
    expect(await publicPicture('http://example.com/a.png', signal)).toBeNull();
  });
});
