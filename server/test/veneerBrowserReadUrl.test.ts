import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectCdp, type CdpConnection } from '../src/channels/cdpClient.js';
import { ReadUrlSchema, readBrowserUrl } from '../src/veneerBrowser/readUrl.js';

describe('URL reader request boundary', () => {
  it('rejects non-web schemes, embedded credentials, loopback aliases and arbitrary code', () => {
    for (const url of ['file:///etc/passwd', 'data:text/html,hello', 'javascript:alert(1)',
      'http://localhost', 'http://127.1', 'http://2130706433', 'http://[::1]', 'http://[::ffff:127.0.0.1]',
      'https://user:password@example.com']) {
      expect(ReadUrlSchema.safeParse({ url }).success).toBe(false);
    }
    expect(ReadUrlSchema.safeParse({ url: 'https://example.com', script: 'document.cookie' }).success).toBe(false);
    expect(ReadUrlSchema.safeParse({ url: 'https://example.com', timeout_ms: 60001 }).success).toBe(false);
    expect(ReadUrlSchema.safeParse({ url: 'https://example.com', wait_for: { min_rows: 2 } }).success).toBe(true);
  });

  it('accepts opt-in script extraction and refuses broad or sensitive requests', () => {
    const ok = (scripts: unknown) => ReadUrlSchema.safeParse({ url: 'https://example.com', scripts }).success;
    expect(ok({ ld_json: true, inline_match: ['algoliaConfig', '"jsonConfig"'], attrs: ['data-product-sku'], body_class: true })).toBe(true);
    expect(ok({ inline_match: ['var'] })).toBe(false);
    expect(ok({ inline_match: [] })).toBe(false);
    expect(ok({ attrs: ['value'] })).toBe(false);
    expect(ok({ attrs: ['nonce'] })).toBe(false);
    expect(ok({ attrs: ['data-x]'] })).toBe(false);
    expect(ok({ code: 'document.cookie' })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok({ ld_json: false })).toBe(false);
    expect(ReadUrlSchema.parse({ url: 'https://example.com' })).not.toHaveProperty('scripts');
  });

  it('accepts bounded opt-in text selectors and leaves default requests without them', () => {
    const ok = (text_selectors: unknown) => ReadUrlSchema.safeParse({ url: 'https://example.com', text_selectors }).success;
    expect(ok(['[x-data="productSpecifications"]', '#specs'])).toBe(true);
    expect(ok([])).toBe(false);
    expect(ok([' '])).toBe(false);
    expect(ok(['x'.repeat(501)])).toBe(false);
    expect(ok(Array.from({ length: 11 }, (_, n) => `#s${n}`))).toBe(false);
    expect(ok('#specs')).toBe(false);
    expect(ReadUrlSchema.parse({ url: 'https://example.com' })).not.toHaveProperty('text_selectors');
  });
});

// Opt-in real Chrome fixture. It never uses a personal Chrome profile or network
// site; reader.test is mapped to the fixture server by this disposable Chrome.
describe.skipIf(!process.env.VENEER_BROWSER_TEST_CHROME)('rendered URL reader in Chrome', () => {
  let browser: ChildProcess;
  let directory: string;
  let server: http.Server;
  let base: string;
  let cdpUrl: string;
  let observer: CdpConnection;
  let originalTargets: string[];

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'veneer-reader-chrome-'));
    server = http.createServer((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: `${base.replace('reader.test', 'other.test')}/ready` }); res.end(); return; }
      res.setHeader('content-type', 'text/html');
      if (req.url === '/empty') { res.end('<body></body>'); return; }
      if (req.url === '/loading') { res.end('<body>Loading...</body>'); return; }
      if (req.url === '/large') { res.end(`<body>${'x'.repeat(10000)}</body>`); return; }
      if (req.url === '/product') {
        res.end(`<title>Product</title><body class="catalog-product-view page-product-configurable"><h1>Widget</h1>
          <div data-product-sku="ABC-1"></div><div data-product-sku="ABC-2"></div><div data-product-sku="ABC-1"></div>
          <input type="hidden" name="form_key" value="secret-form-key">
          <script type="application/ld+json">{"@type":"Product","sku":"ABC-1"}</script>
          <script>window.algoliaConfig = JSON.parse('{"applicationId":"APP","apiKey":"KEY"}');</script>
          <script type="text/x-magento-init">{"#product_addtocart_form":{"configurable":{"spConfig":{"jsonConfig":1}}}}</script>
          <script>var unrelated = "form_key secret-script";</script>
          <script>var big = "${'y'.repeat(600000)} algoliaHuge";</script></body>`);
        return;
      }
      if (req.url === '/many') {
        res.end(`<body data-x="1">Many${[1, 2, 3, 4].map(n => `<script>var block${n} = "marker-text ${'z'.repeat(400000)}";</script>`).join('')}</body>`);
        return;
      }
      if (req.url === '/specs') {
        res.end(`<title>Specs</title><body><h1>Slide-out kit</h1>
          <div x-data="productSpecifications" class="hidden-desktop" style="display:none">
            <h3>Specifications</h3>
            <dl><dt>Shipping Dimensions</dt>   <dd>24 x 12 x 6,   18 lbs</dd>
            <dt>UPC</dt><dd>&nbsp;012345678905 </dd></dl>
            <table><tr><th>Color</th><td>Black</td></tr></table>
            <script>var hiddenScript = "never-returned";</script><style>.x{color:red}</style>
            <input type="hidden" name="form_key" value="secret-form-key"><textarea>typed-secret</textarea>
          </div>
          <div class="pretty"><dd>
              10 x 4,
              2 lbs
            </dd><span>UPC</span>
            <span>0123</span></div>
          <details><summary>More</summary><div class="spec-row">Weight <b>18</b> lbs</div></details>
          <div class="spec-row" hidden>Second <span class="spec-row">nested</span></div>
          <div id="big" style="display:none">${'w '.repeat(150000)}</div></body>`);
        return;
      }
      if (req.url === '/same-redirect') { res.end('<script>location.replace("/ready")</script>'); return; }
      res.end(`<title>Fixture</title><body>Loading...<script>
        setTimeout(() => { if (document.hidden) return; document.body.innerHTML = '<h1>Pools ready</h1><table><tr><th>Pool</th><th>Volume</th></tr><tr><td>AI/USDG</td><td>123</td></tr></table><input type="password" value="do-not-return">'; }, 350);
      </script></body>`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://reader.test:${(server.address() as AddressInfo).port}`;
    browser = spawn(process.env.VENEER_BROWSER_TEST_CHROME!, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${directory}`,
      '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--host-resolver-rules=MAP reader.test 127.0.0.1, MAP other.test 127.0.0.1', 'about:blank',
    ], { stdio: 'ignore' });
    const file = path.join(directory, 'DevToolsActivePort');
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(file) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    const [port, wsPath] = fs.readFileSync(file, 'utf8').trim().split('\n');
    cdpUrl = `ws://127.0.0.1:${port}${wsPath}`;
    observer = await connectCdp(cdpUrl);
    originalTargets = (await observer.send('Target.getTargets')).targetInfos.filter((target: any) => target.type === 'page').map((target: any) => target.targetId);
  }, 20000);

  afterAll(async () => {
    observer?.close();
    if (browser && browser.exitCode === null) {
      browser.kill('SIGTERM');
      await new Promise<void>(resolve => browser.once('exit', () => resolve()));
    }
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const read = (route: string, options = {}) => readBrowserUrl(ReadUrlSchema.parse({ url: `${base}${route}`, timeout_ms: 3000, ...options }), { cdpUrl });

  it('waits for SPA data and extracts cells without returning form credentials', async () => {
    const result = await read('/ready', { wait_for: { selector: 'table', text: 'AI/USDG', min_rows: 2 } });
    expect(result).toMatchObject({ ok: true, final_url: `${base}/ready`, title: 'Fixture', truncated: false,
      tables: [[['Pool', 'Volume'], ['AI/USDG', '123']]] });
    expect(result.text).toContain('AI/USDG');
    expect(JSON.stringify(result)).not.toContain('do-not-return');
  });

  it('reports readiness, empty page, invalid selector and blocked redirect failures', async () => {
    expect((await read('/ready', { wait_for: { text: 'never appears' }, timeout_ms: 1000 })).error?.code).toBe('timeout');
    expect((await read('/empty', { timeout_ms: 1000 })).ok).toBe(false);
    expect((await read('/loading', { timeout_ms: 1000 })).ok).toBe(false);
    expect((await read('/ready', { wait_for: { selector: '[' } })).error?.code).toBe('invalid_selector');
    expect((await read('/redirect')).error?.code).toBe('redirect_blocked');
  }, 10000);

  it('supports same-origin SPA redirects and labels truncated output', async () => {
    expect(await read('/same-redirect', { wait_for: { text: 'Pools ready' } })).toMatchObject({ ok: true, final_url: `${base}/ready` });
    const large = await read('/large', { max_chars: 100 });
    expect(large).toMatchObject({ ok: true, truncated: true });
    expect(large.text).toHaveLength(100);
  });

  it('returns opt-in script data with caps and leaves default reads unchanged', async () => {
    const plain = await read('/product', { wait_for: { text: 'Widget' } });
    expect(plain.ok).toBe(true);
    expect(plain).not.toHaveProperty('scripts');
    const result = await read('/product', { wait_for: { text: 'Widget' }, scripts: {
      ld_json: true, inline_match: ['algoliaConfig', 'spConfig', 'jsonConfig', 'algoliaHuge'], attrs: ['data-product-sku', 'data-missing'], body_class: true } });
    expect(result.ok).toBe(true);
    const scripts = result.scripts!;
    expect(scripts.ld_json).toEqual([{ text: '{"@type":"Product","sku":"ABC-1"}', truncated: false }]);
    expect(JSON.parse(scripts.ld_json[0]!.text).sku).toBe('ABC-1');
    expect(scripts.inline[0]).toMatchObject({ matches: ['algoliaConfig'], truncated: false });
    expect(scripts.inline[1]).toMatchObject({ matches: ['spConfig', 'jsonConfig'], truncated: false });
    expect(scripts.inline[2]).toMatchObject({ matches: ['algoliaHuge'], truncated: true });
    expect(scripts.inline).toHaveLength(3);
    expect(scripts.inline[2]!.text).toHaveLength(500000);
    expect(scripts.attrs).toEqual({ 'data-product-sku': ['ABC-1', 'ABC-2'], 'data-missing': [] });
    expect(scripts.body_class).toBe('catalog-product-view page-product-configurable');
    expect(scripts.truncated).toBe(true);
    expect(JSON.stringify(scripts)).not.toContain('secret-form-key');
    expect(JSON.stringify(scripts)).not.toContain('secret-script');
  }, 10000);

  it('returns hidden and collapsed text for opt-in selectors with caps', async () => {
    const plain = await read('/specs', { wait_for: { text: 'Slide-out' } });
    expect(plain.ok).toBe(true);
    expect(plain).not.toHaveProperty('selected_text');
    expect(plain.text).not.toContain('Shipping Dimensions');
    const result = await read('/specs', { wait_for: { text: 'Slide-out' },
      text_selectors: ['[x-data="productSpecifications"]', '.spec-row', '#missing', '#big', '#big'] });
    expect(result.ok).toBe(true);
    const [specs, rows, missing, big, rest] = result.selected_text!;
    expect(specs).toEqual({ selector: '[x-data="productSpecifications"]', matches: 1, truncated: false,
      text: 'Specifications\nShipping Dimensions\n24 x 12 x 6, 18 lbs\nUPC\n012345678905\nColor\nBlack' });
    expect(rows).toEqual({ selector: '.spec-row', matches: 2, truncated: false, text: 'Weight 18 lbs\n\nSecond nested' });
    const pretty = await read('/specs', { wait_for: { text: 'Slide-out' }, text_selectors: ['.pretty'] });
    expect(pretty.selected_text).toEqual([{ selector: '.pretty', matches: 1, truncated: false, text: '10 x 4, 2 lbs\nUPC 0123' }]);
        expect(missing).toEqual({ selector: '#missing', matches: 0, text: '', truncated: false });
    expect(big).toMatchObject({ matches: 1, truncated: true });
    expect(big!.text).toHaveLength(100000);
    expect(rest).toMatchObject({ matches: 1, truncated: true });
    expect(rest!.text.length).toBe(200000 - specs!.text.length - rows!.text.length - big!.text.length);
    const json = JSON.stringify(result.selected_text);
    for (const hidden of ['never-returned', 'color:red', 'secret-form-key', 'typed-secret']) expect(json).not.toContain(hidden);
    expect((await read('/specs', { wait_for: { text: 'Slide-out' }, text_selectors: ['['] })).error?.code).toBe('invalid_selector');
  }, 10000);

  it('charges every block and attribute against the total script budget', async () => {
    const result = await read('/many', { wait_for: { text: 'Many' }, scripts: { inline_match: ['marker-text'], attrs: ['data-x'] } });
    expect(result.ok).toBe(true);
    const scripts = result.scripts!;
    expect(scripts.inline.map(block => [block.text.length, block.truncated])).toEqual([[400028, false], [400028, false], [199944, true]]);
    expect(scripts.dropped).toEqual({ ld_json: 0, inline: 1 });
    expect(scripts.attrs).toEqual({ 'data-x': [] });
    expect(scripts.truncated).toBe(true);
  }, 10000);

  it('closes all request targets after success and failure and preserves existing tabs', async () => {
    const targets = (await observer.send('Target.getTargets')).targetInfos.filter((target: any) => target.type === 'page').map((target: any) => target.targetId);
    expect(targets.sort()).toEqual(originalTargets.sort());
  });
});
