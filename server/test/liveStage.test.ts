import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { attachWebSocket } from '../src/channels/webSocket.js';
import type { AppContext } from '../src/context.js';
import type { UserRow } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { ensureThread, stampMessage } from '../src/jamesLink/registry.js';
import type { JamesLink } from '../src/jamesLink/service.js';
import { createFileAccess } from '../src/jamesLink/ui/fileAccess.js';
import { SecretScrubber } from '../src/jamesLink/ui/scrub.js';
import type { StageBrief, StageView } from '../src/stage/contract.js';
import { imageType } from '../src/stage/files.js';
import { documentLinks, parseMarkdown } from '../src/stage/parse.js';
import { createJamesStageRouter, createStageRouter } from '../src/stage/routes.js';
import { CaptureError, type CaptureJob } from '../src/stage/capture.js';
import { createScreens } from '../src/stage/screens.js';
import { createScreenshots } from '../src/stage/screenshot.js';
import { createStageService, type StageService } from '../src/stage/service.js';

const MIGRATIONS = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZEAAAAAASUVORK5CYII=', 'base64');
const KEY = 'james-key-for-tests-0001';
const SECRET = 'Zq9-very-private-value-77';
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const PRIVATE = 'cccccccc-0000-4000-8000-000000000003';

describe('live stage', () => {
  let db: Database.Database, tmp: string, root: string, relocated: string, server: Server, base: string, bus: EventEmitter, service: StageService, ctx: AppContext;
  let who: { user: UserRow; agent?: string; spare?: string };
  let identity: { email: string; agentConversationId?: string };
  let jobs: CaptureJob[], capture: (job: CaptureJob) => Promise<any>, screens: ReturnType<typeof createScreens>, clock: number;
  const sockets: WebSocket[] = [];
  const user = (id: number) => db.prepare('SELECT * FROM users WHERE id=?').get(id) as UserRow;
  const make = () => createStageService({ db, dataDir: path.join(tmp, 'data'), relocated: { slug: 'shop', root: relocated } });
  const put = (rel: string, data: string | Buffer = PNG, under = root) => {
    const file = path.join(under, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data);
    return file;
  };
  const say = (id: string, text: string, direction: 'from_veneer' | 'to_veneer' = 'from_veneer') =>
    stampMessage(db, { conversationId: id, direction, author: direction === 'from_veneer' ? 'veneer' : 'human', via: 'test', sourceRef: `t:${Math.random()}`, text });

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'live-stage-')));
    root = path.join(tmp, 'work/shop'); relocated = path.join(tmp, 'volume/shop-out');
    for (const dir of [path.join(root, 'out'), relocated, path.join(tmp, 'data'), path.join(tmp, 'home')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'home/env'), `SOME_API_KEY="${SECRET}"\n`);
    db = new Database(':memory:'); db.pragma('foreign_keys=ON'); migrate(db, MIGRATIONS);
    for (const [id, role] of [[1, 'owner'], [2, 'member'], [3, 'consultant']] as const) db.prepare('INSERT INTO users(id,email,display_name,role) VALUES(?,?,?,?)').run(id, `u${id}@test.invalid`, `U${id}`, role);
    const project = db.prepare('INSERT INTO projects(id,slug,name,root_dir) VALUES(?,?,?,?)');
    project.run('shop', 'shop', 'Shop', root);
    project.run('wide', 'wide', 'Wide', path.join(tmp, 'work'));
    db.prepare("INSERT INTO project_folders(id,project_id,name) VALUES('f1','shop','Hemisphere')").run();
    const chat = db.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,visibility,project_id,folder_id) VALUES(?,1,?,?,'claude',?,?,?,?)");
    chat.run(A, 1, 'Portable sweeper', 's1', 'team', 'shop', 'f1');
    chat.run(B, 1, 'Wide work', 's2', 'team', 'wide', null);
    chat.run(PRIVATE, 2, 'Private to a member', 's3', 'private', 'shop', null);
    ensureThread(db, A); ensureThread(db, B);

    bus = new EventEmitter();
    ctx = {
      db, config: { dataDir: path.join(tmp, 'data') }, manager: { bus }, resolveIdentity: async () => identity,
      doppler: { get: () => null, secretEntries: () => [][Symbol.iterator]() },
    } as unknown as AppContext;
    service = make(); jobs = []; clock = Date.now(); screens = createScreens(() => clock);
    capture = async (job) => {
      const pages = 3, wanted = job.pages === 'all' ? [1, 2, 3] : [job.pages];
      if (wanted[0]! > pages) throw new CaptureError('page_out_of_range', 'The card has 3 pages.');
      return { pages, checks: [1, 2, 3].map((page) => ({ page, size: page === 2 ? 28 : 76, overflow: page === 3, missingPictures: 0 })), shots: wanted.map((page) => ({ page, png: Buffer.concat([PNG, Buffer.from([page])]) })), sheet: job.sheet ? Buffer.from('sheet') : null };
    };
    who = { user: user(1) }; identity = { email: 'u1@test.invalid' };
    const files = createFileAccess(ctx, new SecretScrubber(ctx, path.join(tmp, 'home/env')), { login: path.join(tmp, 'home'), service: path.join(tmp, 'service') });
    const app = express();
    app.use('/api/james', createJamesRouter(db, {} as JamesLink, () => KEY, undefined, undefined, undefined, createJamesStageRouter(service, files, screens, createScreenshots(async (job) => { jobs.push(job); return capture(job); }))));
    app.use((req, _res, next) => { Object.assign(req, { user: who.user, agentConversationId: who.agent, spareRunId: who.spare }); next(); });
    app.use('/api/stage', createStageRouter(ctx, service, screens));
    server = createServer(app);
    attachWebSocket(server, ctx);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await new Promise<void>((r) => server.close(() => r()));
    db.close(); fs.rmSync(tmp, { recursive: true, force: true });
  });

  const post = async (body: unknown, { key = KEY, idem = '' } = {}) => {
    const res = await fetch(`${base}/api/james/stage`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(idem ? { 'idempotency-key': idem } : {}) } });
    return { status: res.status, replay: res.headers.get('idempotent-replay'), body: await res.json() as any };
  };
  const james = async (p: string, key = KEY) => { const res = await fetch(`${base}/api/james${p}`, { headers: { authorization: `Bearer ${key}` } }); return { status: res.status, body: await res.json() as any }; };
  const get = async (p: string) => { const res = await fetch(`${base}/api/stage${p}`); return { status: res.status, headers: res.headers, body: await res.json() as any }; };
  const stage = async () => (await get('')).body as StageView;
  const asset = (p: string, from?: string, id = A) => fetch(`${base}/api/stage/asset/${id}?path=${encodeURIComponent(p)}${from ? `&from=${encodeURIComponent(from)}` : ''}`);
  const denied = async (p: string, from?: string, id = A) => { const res = await asset(p, from, id); return [res.status, await res.text()]; };
  const MISSING = [404, '{"ok":false,"error":"Image not available."}'];

  describe('updates', () => {
    it('starts empty and needs a thread the first time', async () => {
      expect(await stage()).toEqual({ ok: true, revision: 0, updated_at: null, live_activity: null, brief: null, focus: null });
      expect(await post({ title: 'x' })).toMatchObject({ status: 400, body: { error: 'thread_id_required', field: 'thread_id' } });
      expect(await post({ thread_id: 'dddddddd' })).toMatchObject({ status: 404, body: { error: 'thread_not_found' } });
      expect(await post({ thread_id: PRIVATE })).toMatchObject({ status: 404 });
      expect((await stage()).revision).toBe(0);
    });

    it('keeps full brief changes separate and never substitutes thread data on the TV', async () => {
      say(A, '**Open items:**\n- Confirm the cord length');
      const full = async (fields: object) => {
        const result = await post({ thread_id: A.slice(0, 8), view: 'full', ...fields });
        expect(result.body.brief).toBeNull();
        return (await get(`/brief/${A}`)).body.brief;
      };
      expect(await full({ title: 'Sweeper', status: 'Quoting', catches: ['Mine'] })).toMatchObject({ title: 'Sweeper', catches: ['Mine'], workspace: 'Shop', folder: 'Hemisphere', auto_load_from_thread: true });
      expect(await full({ status: 'Ordered' })).toMatchObject({ title: 'Sweeper', status: 'Ordered', catches: ['Mine'] });
      expect(await full({ title: null, status: null, catches: null })).toMatchObject({ title: 'Portable sweeper', status: 'Open', catches: ['Confirm the cord length'] });
      expect(await full({ title: '', status: '', catches: [] })).toMatchObject({ title: 'Portable sweeper', status: null, catches: [] });
      expect(await full({ status: null, catches: null, auto_load_from_thread: false })).toMatchObject({ title: 'Portable sweeper', workspace: 'Shop', status: null, catches: [], table: null, images: [], documents: [] });
      expect((await full({ title: 'Kept off' })).auto_load_from_thread).toBe(false);
    });

    it('keeps bold and lines from HTML as valid markdown', async () => {
      const { body } = await post({ thread_id: A, title: 'x', html: '<p><b> Next: </b>quotes</p><strong><p>One</p><p>Two</p></strong><table><tr><th><b>A</b></th><th>B</th></tr><tr><td>a<br>b</td><td><ul><li>c</li><li>d</li></ul></td></tr></table>' });
      expect(body.focus.body).toContain('**Next:** quotes');
      expect(body.focus.body).toMatch(/\*\*One\*\*\n\n\*\*Two\*\*/);
      expect(body.focus.body).toContain('| **A** | B |\n|---|---|\n| a<br>b | - c<br>- d |');
    });

    it('reduces HTML to inert presentation text before saving it', async () => {
      const html = '<style>@import "bad"</style><form>bad</form><script>bad</script><iframe>bad</iframe><svg>bad</svg><h2 onclick="bad()">Options</h2><ul><li><b>Dock</b></li><li>Built-in</li></ul><img src="/api/me"><p>' + 'words '.repeat(900) + '</p>';
      const sent = await post({ thread_id: A, html, layout: 'side-by-side' });
      expect(sent.body.focus.body).toContain('## Options');
      expect(sent.body.focus.body).toContain('- **Dock**');
      expect(sent.body.focus.body.length).toBeGreaterThan(5000);
      expect(JSON.stringify(await make().view())).not.toMatch(/bad|<|onclick|api\/me/);
      expect((await post({ format: 'html', body: '<blockquote>Price both</blockquote>' })).body.focus.body).toBe('> Price both');
      expect((await post({ body: 'x', html })).status).toBe(400);
      expect((await post({ layout: 'invalid' })).status).toBe(400);
    });

    describe('focused card', () => {
      const card = { title: 'Pick one', status: 'Quoting', open_decision: 'Which one?', images: [] };
      const secret = () => {
        const doc = put('out/sweeper/spec.md', '# Spec\n\n| Supplier | FOB | MOQ |\n|---|---|---|\n| Haoda | $49 | 500 |\n\n**Risks:**\n- Haoda is slow');
        put('out/sweeper/front.png');
        say(A, `See [spec](${doc})`);
      };

      it('shows only what James sent, on every read', async () => {
        secret();
        expect((await post({ thread_id: A })).body).toMatchObject({ focus: null, brief: null });
        const sent = await post({ thread_id: A, ...card });
        const focus = { thread_id: A, title: 'Pick one', section_label: null, status: 'Quoting', open_decision: 'Which one?', body: null, images: [] };
        expect(sent.body).toMatchObject({ brief: null, focus });
        for (const view of [await stage(), (await james('/stage')).body, await make().view()]) {
          expect(view).toMatchObject({ brief: null, live_activity: null, focus });
          expect(JSON.stringify(view)).not.toMatch(/Haoda|Hemisphere|Shop|Portable|spec/i);
        }
        // The project's own page is unchanged, and a thread_id alone resumes the safe presentation.
        expect((await get(`/brief/${A}`)).body.brief).toMatchObject({ title: 'Portable sweeper', workspace: 'Shop', table: { rows: [['Haoda', '$49', '500']] } });
        expect((await post({ thread_id: A })).body).toMatchObject({ focus, brief: null });
      });

      it('takes a long body, a label and a long status', async () => {
        const body = '- point\n'.repeat(2_000).trim();
        expect((await post({ thread_id: A, title: 'Long', body, section_label: '2 of 6', status: 's'.repeat(1_000) })).body.focus).toMatchObject({ body, section_label: '2 of 6' });
        expect(await post({ body: 'x'.repeat(20_001) })).toMatchObject({ status: 400, body: { field: 'body' } });
        expect(await post({ section_label: 'x'.repeat(61) })).toMatchObject({ status: 400, body: { field: 'section_label' } });
      });

      it('starts over on a title and changes the card without one', async () => {
        await post({ thread_id: A, ...card, body: 'First', live_activity: 'Calling' });
        expect((await post({ status: 'Ordered', body: null })).body).toMatchObject({ live_activity: { text: 'Calling' }, focus: { title: 'Pick one', status: 'Ordered', open_decision: 'Which one?', body: null } });
        expect((await post({ live_activity: 'Writing' })).body).toMatchObject({ live_activity: { text: 'Writing' }, focus: { status: 'Ordered' } });
        expect((await post({ title: 'Next', body: 'Second' })).body).toMatchObject({ live_activity: null, focus: { title: 'Next', status: null, open_decision: null, body: 'Second' } });
      });

      it('stays focused on another thread, even for explicit tables and legacy full updates', async () => {
        await post({ thread_id: A, ...card });
        expect((await post({ thread_id: B, title: 'Other' })).body).toMatchObject({ brief: null, focus: { thread_id: B, title: 'Other', status: null } });
        expect((await post({ thread_id: B, title: 'Other', images: [], table: { columns: ['A'], rows: [] }, catches: [], spec_markdown: '' })).body.focus).toMatchObject({ title: 'Other' });
        expect((await post({ table: { columns: ['A'], rows: [['1']] } })).body).toMatchObject({ brief: null, focus: { thread_id: B, title: 'Other', table: { rows: [['1']] } } });
        expect((await post({ view: 'focus', title: 'Again' })).body.focus.title).toBe('Again');
        expect((await post({ view: 'full', title: 'Page' })).body).toMatchObject({ brief: null, focus: { title: 'Page' } });
      });

      it('refuses what it cannot show', async () => {
        await post({ thread_id: A });
        expect(await post({ view: 'focus' })).toMatchObject({ status: 400, body: { field: 'view' } });
        expect(await post({ body: 'x', catches: ['c'] })).toMatchObject({ status: 400, body: { field: 'body' } });
        expect(await post({ view: 'focus', title: 'x', catches: ['c'] })).toMatchObject({ status: 400, body: { field: 'catches' } });
        expect(await post({ view: 'full', section_label: '1 of 2' })).toMatchObject({ status: 400, body: { field: 'section_label' } });
        expect((await stage()).revision).toBe(1);
      });

      it('shows its own pictures', async () => {
        put('out/a.png');
        const { body } = await post({ thread_id: A, title: 'x', body: 'y', images: [{ url: 'out/a.png' }] });
        expect(body.focus.images).toHaveLength(1);
        expect(body.focus.images[0].src).toContain('/api/stage/asset/');
      });
    });

    it('brings a saved brief back on a switch, clears the activity, and survives a restart', async () => {
      await post({ thread_id: A, title: 'First', live_activity: 'Busy' });
      expect((await post({ thread_id: B, title: 'Second' })).body).toMatchObject({ live_activity: null, focus: { thread_id: B, title: 'Second' } });
      const back = await post({ thread_id: A, status: 'Again' });
      expect(back.body).toMatchObject({ revision: 3, focus: { title: 'First', status: 'Again' } });
      expect(await make().view()).toEqual(await stage());
      expect((await get(`/brief/${B}`)).body.brief.title).toBe('Wide work');
      db.prepare('DELETE FROM conversations WHERE id=?').run(A);
      expect(await stage()).toMatchObject({ revision: 3, brief: null });
      expect((await post({ title: 'x' })).body.error).toBe('thread_id_required');
    });

    it('turns table rows into cells and names a bad field', async () => {
      const ok = await post({ thread_id: A, table: { columns: ['Supplier', 'FOB', 'Sample'], rows: [['Haoda', 49.5], { FOB: '$44', Supplier: 'King', Sample: null }, [null, true, 'x']] } });
      expect(ok.body.focus.table.rows).toEqual([['Haoda', '49.5', ''], ['King', '$44', ''], ['', 'true', 'x']]);
      for (const [body, field] of [
        [{ table: { columns: ['A'], rows: [['1'], ['1', '2']] } }, 'table.rows.1'], [{ table: { columns: ['A'], rows: [{ B: 1 }] } }, 'table.rows.0'],
        [{ images: [{ caption: 'no url' }] }, 'images.0.url'], [{ titel: 'x' }, 'titel'], [{ catches: 'x' }, 'catches'],
      ] as const) {
        const res = await post(body);
        expect(res).toMatchObject({ status: 400, body: { error: 'invalid_body', field } });
        expect(res.body.detail).toContain(field);
      }
      expect((await stage()).revision).toBe(1);
    });
  });

  it('builds a brief from the thread, its files and its cards', async () => {
    put('out/sweeper/oem-spec.md', '# Spec\n\n![Front *view*](img/front.png) ![far](https://maker.example/a.jpg) ![gone](img/gone.png) ![bad](http://maker.example/b.jpg)\n\n| Part | Notes |\n|---|---|\n| Cord | 20 ft |\n\n## Open questions\n\n1. Is the **cord** 20 ft?\n2. confirm the MOQ\n\n## History\n- not a catch\n');
    put('out/sweeper/factory-shortlist.md', '# Factories\n\n| Supplier | FOB price | MOQ | Material |\n|---|---|---|---|\n| **Haoda** | $49.50 | 1,500 | ABS |\n| King \\| Co | $44 | 500 | PP |\n\n```\n- code\n```\n');
    put('out/sweeper/img/front.png'); put('out/sweeper/img/deep/side view.jpg'); put('out/sweeper/.hidden/x.png'); put('out/sweeper/logo.svg', '<svg/>');
    put('out/loose.md', '# Loose'); put('out/other-project.png');
    put('README.md', '# Not in out');
    say(A, `See [the list](${root}/out/loose.md)`);
    say(A, 'Any news?', 'to_veneer');
    say(A, `Done: [shortlist](${root}/out/sweeper/factory-shortlist.md:12) and \`out/sweeper/oem-spec.md\`, also README.md and ${root}/README.md.\n\n**Open items:**\n- Confirm the MOQ\n- [x] Settled\n- Ask for \`UL\` papers`);
    db.prepare("INSERT INTO bot_registrations(conversation_id,name,registered_by) VALUES(?,'Sage',1)").run(A);
    const card = db.prepare('INSERT INTO bot_decisions(id,conversation_id,source_key,proposal_key,state,proposal_json,assignee_id,stale_json,created_at) VALUES(?,?,?,?,?,?,1,?,?)');
    card.run('d1', A, 's', 'p1', 'needs_input', '{"question":"Order samples from Haoda?"}', null, '2026-12-01 00:00:00');
    card.run('d2', A, 's', 'p2', 'needs_input', '{"question":"Old?"}', '{"detail":"x"}', '2026-12-02 00:00:00');
    card.run('d3', A, 's', 'p3', 'decided', '{"question":"Answered?"}', null, '2026-12-03 00:00:00');

    const { status, body } = await get(`/brief/${A.slice(0, 8)}`);
    const brief = body.brief as StageBrief;
    expect(status).toBe(200);
    expect(brief.documents.map((d) => d.name)).toEqual(['Oem spec', 'Factory shortlist', 'Loose']);
    expect(brief).toMatchObject({ open_decision: 'Order samples from Haoda?', status: 'Open', table: { columns: ['Supplier', 'FOB price', 'MOQ', 'Material'], rows: [['**Haoda**', '$49.50', '1,500', 'ABS'], ['King | Co', '$44', '500', 'PP']] } });
    expect(brief.catches).toEqual(['Confirm the MOQ', 'Ask for `UL` papers', 'Is the **cord** 20 ft?']);
    expect(brief.images.map((i) => [i.url, i.caption])).toEqual([['out/sweeper/img/front.png', 'Front *view*'], ['https://maker.example/a.jpg', 'far'], ['out/sweeper/img/deep/side view.jpg', 'Side view']]);
    for (const image of brief.images.filter((i) => i.src!.startsWith('/'))) expect((await fetch(base + image.src!)).status).toBe(200);
    expect((await fetch(`${base}${brief.documents[0]!.image_base}${encodeURIComponent('img/front.png')}`)).status).toBe(200);
    expect(db.prepare('SELECT count(*) n FROM stage_briefs').get()).toEqual({ n: 0 });

    const sent = await post({ thread_id: A, spec_markdown: '# Mine\n\n![](out/other-project.png)' });
    expect(sent.body.brief).toBeNull();
    const project = (await get(`/brief/${A}`)).body.brief;
    expect(project.documents.map((d: any) => [d.name, d.path === null])).toEqual([['Spec', true], ['Oem spec', false], ['Factory shortlist', false], ['Loose', false]]);
    expect(project.images[0].url).toBe('out/other-project.png');
    fs.writeFileSync(path.join(root, 'out/loose.md'), '# Loose, edited');
    expect((await get(`/brief/${A}`)).body.brief.documents.at(-1)!.markdown).toBe('# Loose, edited');
  });

  it('falls back to indexed replies, ignoring masked paths', async () => {
    put('out/a/plan.md', '# Plan');
    const doc = db.prepare("INSERT INTO bot_search_documents(id,conversation_id,kind,body,at,href) VALUES(?,?,'assistant',?,?,'#')");
    doc.run('1', A, `Wrote ${root}/out/a/plan.md and /Users/[secret hidden]/out/b.md\n\n## Risks\n- Late boat`, '2026-12-01T00:00:00Z');
    expect((await get(`/brief/${A}`)).body.brief).toMatchObject({ documents: [{ name: 'Plan' }], catches: ['Late boat'] });
  });

  it('reads only bounded, indexed rows', () => {
    const plan = (sql: string, ...args: unknown[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join('; ');
    for (const p of [
      plan('SELECT excerpt FROM james_thread_messages WHERE conversation_id = ? ORDER BY turn DESC LIMIT 20', A),
      plan("SELECT body FROM bot_search_documents WHERE conversation_id = ? AND kind = 'assistant' ORDER BY at DESC LIMIT 12", A),
      plan("SELECT proposal_json FROM bot_decisions WHERE conversation_id = ? AND state = 'needs_input' AND stale_json IS NULL", A),
    ]) { expect(p).toMatch(/USING INDEX/); expect(p).not.toMatch(/SCAN|TEMP B-TREE/); }
  });

  it('parses long hostile text quickly', () => {
    const start = performance.now();
    for (const text of ['![a]('.repeat(40_000), '| a '.repeat(40_000), '](x '.repeat(40_000), `${'a/'.repeat(90_000)}`, `![x](${'(a)'.repeat(60_000)}`]) { parseMarkdown(text); documentLinks(text.slice(0, 20_000)); }
    expect(performance.now() - start).toBeLessThan(4_000);
    expect(parseMarkdown(`${'>'.repeat(20_000)} a`)).toEqual({ tables: [], catches: [], images: [] });
  });

  describe('who may use it', () => {
    it('lets only the owner in person read the page', async () => {
      put('out/a.png'); await post({ thread_id: A });
      for (const w of [{ user: user(2) }, { user: user(3) }, { user: user(1), agent: 'bot' }, { user: user(1), spare: 'run' }]) {
        who = w;
        for (const p of ['', `/brief/${A}`, `/asset/${A}?path=out/a.png`]) expect((await get(p)).status, `${w.user.role} ${p}`).toBe(403);
      }
      who = { user: user(1) };
      const res = await get('');
      expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store']);
      expect((await get('/brief/eeeeeeee')).status).toBe(404);
      expect((await get(`/brief/${PRIVATE}`)).status).toBe(404);
    });

    it('needs the James key, caps the body at 512 KB and replays a retry', async () => {
      expect((await post({ thread_id: A }, { key: 'wrong' })).status).toBe(401);
      expect((await post(`{"title":"${'x'.repeat(600_000)}"}`, { key: 'wrong' })).status).toBe(401);
      expect((await james('/stage', 'wrong')).status).toBe(401);
      expect((await james(`/brief/${A}`, 'wrong')).status).toBe(401);
      expect(await post(`{"title":"${'x'.repeat(600_000)}"}`)).toMatchObject({ status: 413, body: { error: 'body_too_large' } });
      expect(await post('{nope')).toMatchObject({ status: 400, body: { error: 'invalid_json' } });
      const big = { thread_id: A, spec_markdown: 'y'.repeat(190_000) };
      const first = await post(big, { idem: 'stage-key-1' });
      const again = await post(big, { idem: 'stage-key-1' });
      expect([first.status, again.status, again.replay]).toEqual([200, 200, 'true']);
      expect(again.body).toEqual(first.body);
      expect((await stage()).revision).toBe(1);
      expect((await post({ ...big, title: 'z' }, { idem: 'stage-key-1' })).status).toBe(409);
    });

    it('leaves what James may not read out of his copy, with everything taken from it', async () => {
      put('out/s/notes.md', `The key is ${SECRET}\n\n| Supplier | MOQ |\n|---|---|\n| Hidden Co | 1 |\n\n## Risks\n- Hidden risk\n`);
      put('out/s/plan.md', '# Plan'); put('out/s/password list.png'); put('out/s/ok.png');
      say(A, 'See out/s/notes.md and out/s/plan.md');
      const sent = await post({ thread_id: A });
      expect(JSON.stringify(sent.body)).not.toMatch(/Hidden|password|very-private/);
      expect(sent.body.brief).toBeNull();
      const read = (await james(`/brief/${A}`)).body;
      expect(read.brief).toMatchObject({ table: null, catches: [], documents: [{ name: 'Plan' }], images: [{ url: 'out/s/ok.png' }] });
      expect(read.brief.documents[0].markdown).toBeTruthy();
      const owner = (await get(`/brief/${A}`)).body;
      expect(owner.brief).toMatchObject({ table: { rows: [['Hidden Co', '1']] }, catches: ['Hidden risk'], documents: [{ name: 'Notes' }, { name: 'Plan' }] });
      expect(owner.brief.images).toHaveLength(2);
      const own = await post({ images: [{ url: path.join(tmp, 'home/.ssh/key.png') }, { url: 'out/s/password list.png' }, { url: 'out/s/ok.png', price: '$5' }] });
      expect(own.body.focus.images.map((i: any) => i.url)).toEqual(['out/s/ok.png']);
    });
  });

  it('gives a picture address only for https and allowed files', async () => {
    const abs = put('out/x/front view.png');
    const { body } = await post({ thread_id: A, images: [
      { url: 'https://maker.example/a.png', supplier: 'Haoda', price: '$49' }, { url: 'http://maker.example/a.png' }, { url: 'data:image/png;base64,AAAA' }, { url: 'javascript:alert(1)' },
      { url: abs }, { url: 'out/x/front view.png' }, { url: 'out/x/missing.png' },
    ] });
    const src = `/api/stage/asset/${A}?path=${encodeURIComponent('out/x/front view.png')}`;
    expect(body.focus.images.map((i: any) => i.src)).toEqual(['https://maker.example/a.png', null, null, null, src, src, null]);
    expect(body.focus.images[0]).toMatchObject({ supplier: 'Haoda', price: '$49', caption: null });
  });

  describe('picture files', () => {
    it('serves an allowed picture with safe headers', async () => {
      const file = put('out/x/front view.png');
      const res = await asset(file);
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
      expect(Object.fromEntries(['content-type', 'x-content-type-options', 'cache-control', 'content-security-policy'].map((h) => [h, res.headers.get(h)]))).toEqual({
        'content-type': 'image/png', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-cache', 'content-security-policy': "default-src 'none'; sandbox",
      });
      expect((await fetch(res.url, { headers: { 'if-none-match': res.headers.get('etag')!, 'cache-control': 'max-age=0' } })).status).toBe(304);
      expect((await fetch(res.url, { method: 'HEAD' })).headers.get('content-length')).toBe(String(PNG.length));
      const doc = put('out/x/docs/a.md', '# A');
      expect((await asset('../front view.png', doc)).status).toBe(200);
      expect((await asset('../front%20view.png', doc)).status).toBe(200);
      expect((await asset('out/x/front view.png', doc)).status).toBe(200);
      // The bytes decide the type.
      put('out/x/really-png.jpg'); expect((await asset('out/x/really-png.jpg')).headers.get('content-type')).toBe('image/png');
    });

    it('answers every other file with the same 404', async () => {
      const doc = put('out/x/a.md', '# A'), secretDoc = put('notes/a.md', '# N');
      put('private.png'); put('notes/n.png'); put('a/b/out/deep.png'); put('outside.png', PNG, tmp); put('out/x/.hidden/a.png'); put('out/.a.png');
      put('out/logo.svg', '<svg onload="alert(1)"/>'); put('out/fake.png', 'just text'); put('out/page.png', '<html><script>1</script>'); put('out/empty.png', '');
      fs.symlinkSync(path.join(tmp, 'outside.png'), path.join(root, 'out/link.png'));
      fs.symlinkSync(tmp, path.join(root, 'out/dirlink'));
      fs.symlinkSync(path.join(root, 'notes'), path.join(root, 'out/notes'));
      fs.symlinkSync(path.join(root, 'out/x/.hidden/a.png'), path.join(root, 'out/shown.png'));
      fs.mkdirSync(path.join(root, 'out/dir.png'));
      for (const p of [
        'private.png', 'notes/n.png', 'a/b/out/deep.png', 'out/../private.png', `${root}/out/../private.png`, '../../outside.png', 'out%2f..%2fprivate.png', 'out/%2e%2e/private.png', '%2e%2e/%2e%2e/outside.png',
        'out/x/.hidden/a.png', 'out/.a.png', 'out/logo.svg', 'out/fake.png', 'out/page.png', 'out/empty.png', 'out/link.png', 'out/dirlink/outside.png', 'out/notes/n.png', 'out/shown.png', 'out/dir.png', 'out/none.png',
        'out/x/a.md', 'out/a\0.png', 'out/a%00.png', 'out', '', '/etc/passwd', path.join(tmp, 'outside.png'),
      ]) expect(await denied(p), p).toEqual(MISSING);
      for (const p of ['../../private.png', '../../../../outside.png', '%2e%2e/%2e%2e/private.png']) expect(await denied(p, doc), p).toEqual(MISSING);
      put('out/ok.png');
      for (const from of [secretDoc, 'out/x/a.md', `${root}/out/x/../x/a.md`, path.join(root, 'out/ok.png'), '/etc/hosts.md']) expect(await denied('out/ok.png', from), from).toEqual(MISSING);
      expect(await denied('out/ok.png', undefined, 'eeeeeeee')).toEqual(MISSING);
      expect(await denied('out/ok.png', undefined, PRIVATE)).toEqual(MISSING);
      expect((await fetch(`${base}/api/stage/asset/${A}?path[]=out/ok.png`)).status).toBe(404);
      expect((await fetch(`${base}/api/stage/asset/${A}`)).status).toBe(404);
    });

    it('keeps a shared folder out of the projects inside it', async () => {
      const work = path.join(tmp, 'work');
      put('out/a.png'); put('own/out/b.png', PNG, work);
      expect((await asset('own/out/b.png', undefined, B)).status).toBe(200);
      expect(await denied('shop/out/a.png', undefined, B)).toEqual(MISSING);
      expect(await denied('SHOP/out/a.png', undefined, B)).toEqual(MISSING);
      fs.symlinkSync(path.join(root, 'out'), path.join(work, 'own/out/shop'));
      expect(await denied('own/out/shop/a.png', undefined, B)).toEqual(MISSING);
    });

    it('follows the links to outputs moved to the external drive, for that project only', async () => {
      put('big/a.png', PNG, relocated); put('big/.x/a.png', PNG, relocated); put('big/spec.md', '# Big\n\n![](a.png)', relocated);
      fs.symlinkSync(path.join(relocated, 'big'), path.join(root, 'out/big'));
      expect((await asset('out/big/a.png')).status).toBe(200);
      expect(await denied('out/big/.x/a.png')).toEqual(MISSING);
      say(A, 'Wrote out/big/spec.md');
      expect((await get(`/brief/${A}`)).body.brief).toMatchObject({ documents: [{ name: 'Spec' }], images: [{ url: 'out/big/a.png' }] });
      fs.mkdirSync(path.join(tmp, 'work/own/out'), { recursive: true });
      fs.symlinkSync(path.join(relocated, 'big'), path.join(tmp, 'work/own/out/big'));
      expect(await denied('own/out/big/a.png', undefined, B)).toEqual(MISSING);
    });

    it('knows pictures by their first bytes', () => {
      expect(imageType(Buffer.from('ffd8ffe0', 'hex'))).toBe('image/jpeg');
      expect(imageType(Buffer.from('GIF89a'))).toBe('image/gif');
      expect(imageType(Buffer.from('RIFF1234WEBPVP8 '))).toBe('image/webp');
      expect(imageType(Buffer.from('\0\0\0\x1cftypavif\0\0\0\0', 'latin1'))).toBe('image/avif');
      expect(imageType(Buffer.from('\0\0\0\x1cftypisom\0\0\0\0mp41', 'latin1'))).toBeNull();
      expect(imageType(Buffer.from('<svg xmlns'))).toBeNull();
    });
  });

  describe('screenshots', () => {
    const shot = async (query = '', { key = KEY, preview, headers = {} }: { key?: string; preview?: unknown; headers?: Record<string, string> } = {}) => {
      const res = await fetch(`${base}/api/james/stage/${preview === undefined ? 'screenshot' : 'preview'}${query}`, { method: preview === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, ...(preview === undefined ? {} : { body: JSON.stringify(preview) }) });
      const bytes = Buffer.from(await res.arrayBuffer());
      return { status: res.status, headers: res.headers, bytes, json: () => JSON.parse(bytes.toString()) };
    };
    const report = (over = {}) => fetch(`${base}/api/stage/shown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ screen: 'tv-screen-1', revision: 1, page: 2, pages: 3, width: 1920, height: 1080, display_width: 1920, display_height: 1080, fullscreen: true, ...over }) });
    const card = { thread_id: A, title: 'Card', body: 'Text' };

    it('needs the key and something on the stage', async () => {
      expect((await shot('', { key: 'wrong' })).status).toBe(401);
      expect((await shot('', { key: 'wrong', preview: card })).status).toBe(401);
      const empty = await shot();
      expect([empty.status, empty.json().error]).toEqual([409, 'nothing_on_stage']);
      expect(jobs).toEqual([]);
    });

    it('shows the page the screen is on, and says so', async () => {
      await post(card);
      const assumed = await shot();
      expect([assumed.status, assumed.headers.get('content-type'), assumed.bytes.at(-1)]).toEqual([200, 'image/png', 1]);
      expect(assumed.bytes.subarray(0, 8)).toEqual(PNG.subarray(0, 8));
      const head = (r: typeof assumed) => ['revision', 'page', 'pages', 'page-source', 'size', 'preview'].map((h) => r.headers.get(`x-stage-${h}`));
      expect(head(assumed)).toEqual(['1', '1', '3', 'assumed', '1920x1080', 'false']);
      expect(assumed.headers.get('x-stage-warnings')).toBe('tv_not_reporting,several_pages,small_text:2,overflow:3');
      expect((await report()).status).toBe(200);
      clock += 5_000;
      const followed = await shot('?format=json');
      expect(followed.json()).toMatchObject({ ok: true, revision: 1, page: 2, pages: 3, page_source: 'tv', tv: { page: 2, seconds_ago: 5, fullscreen: true }, images: [{ page: 2, width: 1920 }], page_checks: [{ page: 1, text_size: 76 }, { overflow: false }, { overflow: true }] });
      expect(Buffer.from(followed.json().images[0].png_base64, 'base64').at(-1)).toBe(2);
      // A new card starts on page one, until the screen says otherwise.
      await post({ title: 'Next' });
      expect((await shot('?format=json')).json()).toMatchObject({ page: 1, page_source: 'assumed', warnings: expect.arrayContaining([expect.objectContaining({ code: 'tv_behind' })]) });
      clock += 200_000;
      expect((await shot('?format=json')).json().tv).toBeNull();
    });

    it('takes a page, all pages, another size and the size of the screen', async () => {
      await post(card);
      expect((await shot('?page=3')).headers.get('x-stage-page-source')).toBe('requested');
      expect(await shot('?page=4').then((r) => [r.status, r.json().error, r.json().field])).toEqual([404, 'page_out_of_range', 'page']);
      expect((await shot('?all_pages=1')).bytes.toString()).toBe('sheet');
      expect((await shot('?all_pages=1', { headers: { accept: 'application/json' } })).json()).toMatchObject({ page: null, images: [{ page: 1 }, { page: 2 }, { page: 3 }] });
      await shot('?width=1180&height=820');
      expect(jobs.at(-1)).toMatchObject({ width: 1180, height: 820, pages: 1 });
      expect((await shot('?size=tv')).json().error).toBe('tv_not_reporting');
      await report({ screen: 'a-phone-01', display_width: 390, display_height: 844, width: 390, height: 700, page: 3 });
      await report({ width: 1920, height: 950, fullscreen: false });
      const tv = (await shot('?size=tv&format=json')).json();
      expect(tv).toMatchObject({ width: 1920, height: 950, page: 2, screens: 2 });
      expect(tv.warnings).toContainEqual(expect.objectContaining({ code: 'tv_size', message: expect.stringContaining('1920x950, not full screen') }));
      for (const [query, field] of [['?page=0', 'page'], ['?page=x', 'page'], ['?width=100&height=800', 'width'], ['?width=5000&height=800', 'width'], ['?width=800', 'height'], ['?page=1&all_pages=1', 'page'], ['?size=big', 'size'], ['?nope=1', 'nope'], ['?format=gif', 'format']]) {
        expect(await shot(query).then((r) => [r.status, r.json().error, r.json().field]), query).toEqual([400, 'invalid_query', field]);
      }
    });

    it('previews an update without making it', async () => {
      await post({ ...card, live_activity: 'Working' });
      const owner = new WebSocket(`${base.replace('http', 'ws')}/ws`); sockets.push(owner);
      const frames: string[] = [];
      owner.on('message', (data) => frames.push(String(data)));
      await new Promise<void>((resolve) => owner.once('open', () => resolve()));
      const dump = () => JSON.stringify([db.prepare('SELECT * FROM stage_state').all(), db.prepare('SELECT * FROM stage_briefs').all()]);
      const before = dump();
      const same = await shot('?format=json', { preview: { body: '**New** text' } });
      expect(same.json()).toMatchObject({ preview: true, revision: 1, title: 'Card', page: 1, page_source: 'assumed', pages: 3 });
      expect(same.json().warnings.map((w: any) => w.code)).not.toContain('tv_not_reporting');
      expect(jobs.at(-1)!.view).toMatchObject({ focus: { title: 'Card', body: '**New** text' }, live_activity: { text: 'Working' } });
      expect((await shot('', { preview: { thread_id: B, title: 'Other', html: '<b>Bold</b><script>x</script>' }, headers: { 'idempotency-key': 'preview-0001' } })).status).toBe(200);
      expect(jobs.at(-1)!.view.focus).toMatchObject({ thread_id: B, title: 'Other', body: '**Bold**' });
      expect(await shot('', { preview: { layout: 'nope' } }).then((r) => [r.status, r.json().field])).toEqual([400, 'layout']);
      expect((await shot('', { preview: { thread_id: 'dddddddd', title: 'x' } })).status).toBe(404);
      expect((await shot('', { preview: { title: null, body: null } })).json().error).toBe('nothing_on_stage');
      expect((await shot('', { preview: { body: 'x'.repeat(600_000) } })).status).toBe(413);
      expect(dump()).toBe(before);
      expect(db.prepare("SELECT COUNT(*) AS n FROM james_idempotency WHERE key = 'preview-0001'").get()).toEqual({ n: 0 });
      owner.send('{"kind":"ping"}');
      await expect.poll(() => frames.some((f) => f.includes('pong'))).toBe(true);
      expect(frames.join()).not.toContain('stage_updated');
    });

    it('takes one at a time, keeps a picture for half a minute and names failures', async () => {
      await post(card);
      let open: () => void = () => undefined; let live = 0, most = 0;
      const gate = new Promise<void>((r) => { open = r; });
      const real = capture;
      capture = async (job) => { most = Math.max(most, ++live); await gate; live--; return real(job); };
      const many = [1, 2, 3].flatMap((page) => [shot(`?page=${page}`), shot(`?width=800&height=600&page=${page}`)]);
      let refused = 0;
      for (const one of many) void one.then((r) => { if (r.status === 429) refused++; });
      await expect.poll(() => refused).toBe(2);
      open();
      const done = await Promise.all(many);
      expect(most).toBe(1);
      expect(done.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 429, 429]);
      const taken = jobs.length;
      capture = async () => { throw new CaptureError('render_timeout', 'Too slow.'); };
      expect(await shot('?width=801&height=600').then((r) => [r.status, r.json().error])).toEqual([504, 'render_timeout']);
      capture = async () => { throw new CaptureError('render_failed', 'Chrome stopped.'); };
      expect((await shot('?width=802&height=600')).status).toBe(502);
      expect(jobs).toHaveLength(taken + 2);
    });

    it('takes reports only from the owner in person', async () => {
      await post(card);
      for (const other of [{ user: user(2) }, { user: user(3) }, { user: user(1), agent: B }, { user: user(1), spare: 'run' }]) { who = other; expect((await report()).status).toBe(403); }
      who = { user: user(1) };
      expect((await report({ page: 0 })).status).toBe(400);
      expect((await report({ screen: '<b>' })).status).toBe(400);
      expect((await shot('?format=json')).json().tv).toBeNull();
    });
  });

  describe('live frames', () => {
    const connect = async (email: string, agentConversationId?: string) => {
      identity = { email, ...(agentConversationId ? { agentConversationId } : {}) };
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`); sockets.push(ws);
      const frames: any[] = [];
      ws.on('message', (data) => frames.push(JSON.parse(String(data))));
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      // Frames arrive in order, so an answered ping means everything before it has arrived.
      const settled = async () => { ws.send('{"kind":"ping"}'); await expect.poll(() => frames.some((f) => f.kind === 'pong')).toBe(true); return frames.splice(0).filter((f) => f.kind !== 'pong'); };
      return { settled };
    };
    it('reach the owner only, and stop when the role is taken away', async () => {
      const owner = await connect('u1@test.invalid'), member = await connect('u2@test.invalid'), consultant = await connect('u3@test.invalid'), bot = await connect('u1@test.invalid', B);
      await post({ thread_id: A, title: 'Private title' });
      expect(await owner.settled()).toEqual([{ kind: 'stage_updated', revision: 1, thread_id: A }]);
      for (const s of [member, consultant, bot]) expect(await s.settled()).toEqual([]);
      db.prepare("UPDATE users SET role='member' WHERE id=1").run();
      service = make();
      const { emitStageChange } = await import('../src/stage/events.js');
      emitStageChange(2, A);
      expect(await owner.settled()).toEqual([]);
      db.prepare("UPDATE users SET role='owner', status='disabled' WHERE id=1").run();
      emitStageChange(3, A);
      expect(await owner.settled()).toEqual([]);
    });
    it('ignore unrelated thread activity during a presentation', async () => {
      const owner = await connect('u1@test.invalid');
      const done = (id: string) => bus.emit('event', id, { type: 'turn_done', turnId: 't', status: 'completed' });
      await post({ thread_id: A }); await owner.settled();
      done(B); done(A);
      expect(await owner.settled()).toEqual([]);
      await post({ auto_load_from_thread: false }); await owner.settled();
      done(A);
      expect(await owner.settled()).toEqual([]);
    });
  });
});
