import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Router } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { migrate } from '../src/db/migrate.js';
import type { AppContext } from '../src/context.js';
import { createApiRouter } from '../src/routes/api.js';
import { createJamesRouter } from '../src/jamesLink/routes.js';
import { ensureThread } from '../src/jamesLink/registry.js';
import { JamesLink } from '../src/jamesLink/service.js';
import { createFileAccess } from '../src/jamesLink/ui/fileAccess.js';
import { createUiGateway, JAMES_TEXT_PREFIX } from '../src/jamesLink/ui/gateway.js';
import { withGatewayIdentity } from '../src/jamesLink/ui/identity.js';
import { listRoutes, matchRoute } from '../src/jamesLink/ui/routeTable.js';
import { ALLOWED, DENIED, ruleKey } from '../src/jamesLink/ui/rules.js';
import { BOT_RULES } from '../src/jamesLink/ui/rulesBots.js';
import { CORE_RULES } from '../src/jamesLink/ui/rulesCore.js';
import { WORKSPACE_RULES } from '../src/jamesLink/ui/rulesWorkspace.js';
import { MASK, SecretScrubber } from '../src/jamesLink/ui/scrub.js';

const MIGRATIONS = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const KEY = 'james-key-for-tests-0001';
const SECRET = 'Zq9-very-private-value-77';

describe('James owner gateway', () => {
  let db: Database.Database, tmp: string, project: string, source: string, data: string, home: string, ctx: AppContext, api: Router, server: Server, base: string, manager: Record<string, any>;

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'james-ui-')));
    [project, source, data, home] = ['work/shop', 'veneer-src', 'data', 'home'].map((d) => path.join(tmp, d)) as [string, string, string, string];
    for (const d of [project, source, data, home, path.join(home, 'Documents'), path.join(home, '.config'), path.join(home, 'Library/LaunchAgents')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(home, 'env'), `SOME_API_KEY="${SECRET}"\nAPP_URL=https://example.test\n`);
    db = new Database(':memory:'); db.pragma('foreign_keys=ON'); migrate(db, MIGRATIONS);
    db.prepare("INSERT INTO users(id,email,display_name,role) VALUES(1,'nick@test.invalid','Nick','owner')").run();
    db.prepare("INSERT INTO projects(id,slug,name,root_dir) VALUES('shop','shop','Shop',?)").run(project);
    db.prepare("INSERT INTO projects(id,slug,name,root_dir) VALUES('src','src','Source',?)").run(source);
    db.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,visibility) VALUES('c0a80001',1,1,'Orders','claude','s1','team')").run();
    manager = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn() }, statusOf: vi.fn(async () => 'idle'), interrupt: vi.fn(async () => true),
      postMessage: vi.fn(async () => ({ disposition: 'running' })), steerMessage: vi.fn(async () => ({ disposition: 'steered' })),
      resolveApproval: vi.fn(async (id: number, outcome: string) => { db.prepare('UPDATE approvals SET status=?, resolved_by=1 WHERE id=?').run(outcome, id); return { ok: true }; }),
      getQuestion: vi.fn(async () => ({ conversationId: 'c0a80001', kind: 'question', status: 'pending' })), resolveQuestion: vi.fn(async () => ({ ok: true })),
      listSessionFiles: vi.fn(async () => []),
    };
    const secrets: Record<string, string> = { VENEER_JAMES_API_KEY: KEY, SOME_PASSWORD: 'doppler-held-password-1' };
    ctx = {
      db, manager, config: { dataDir: data, sourceDir: source, openRouterApiKey: null, appPublicOrigin: 'https://example.test' },
      resolveIdentity: withGatewayIdentity(async () => null),
      secrets: { getApiKeyOverride: () => null }, doppler: { get: (n: string) => secrets[n] ?? null, secretEntries: () => Object.entries(secrets)[Symbol.iterator]() },
    } as unknown as AppContext;
    api = createApiRouter(ctx);
    const scrubber = new SecretScrubber(ctx, path.join(home, 'env'));
    const files = createFileAccess(ctx, scrubber, { login: home, service: path.join(tmp, 'service') });
    const get = (n: string) => secrets[n] ?? null;
    const link = new JamesLink({
      db, getSecret: get, now: () => Date.now(), publicOrigin: null, fetch: (async () => new Response('{}')) as unknown as typeof fetch,
      mailer: { send: async () => ({ messageId: 'm' }), search: async () => [] }, statusOf: async () => 'idle',
      postToChat: async (id, text) => manager.postMessage(id, text), steerToChat: async (id, text) => manager.steerMessage(id, text),
    });
    const app = express();
    app.use('/api/james', createJamesRouter(db, link, get, undefined, undefined, createUiGateway(ctx, () => api, { scrubber, files })));
    app.use('/api', api);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => { await new Promise<void>((r) => server.close(() => r())); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const call = async (method: string, p: string, body?: unknown, { key = crypto.randomUUID() as string | null, headers = {} as Record<string, string>, auth = KEY } = {}) => {
    const change = method !== 'GET';
    const res = await fetch(`${base}/api/james${p}`, {
      method, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${auth}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(change && key ? { 'idempotency-key': key } : {}), ...headers },
    });
    const text = await res.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* bytes */ }
    return { status: res.status, body: json, text, replay: res.headers.get('idempotent-replay') };
  };
  const put = (rel: string, text = 'hello') => { const f = path.join(project, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  const readFile = (rel: string, root = 'project:shop') => call('GET', `/ui/files/read?root=${root}&path=${encodeURIComponent(rel)}`);
  const write = (rel: string, content = 'x', root = 'project:shop') => call('PUT', '/ui/files/write', { root, path: rel, content });
  const rename = (from: string, to: string) => call('POST', '/ui/files/rename', { root: 'project:shop', from, to });
  const actions = () => db.prepare('SELECT * FROM james_ui_actions ORDER BY id').all() as Record<string, any>[];

  describe('the route list', () => {
    it('sorts every route of the app into allowed or denied with a reason, exactly once', () => {
      const real = listRoutes(api).map((r) => ruleKey(r.method, r.path));
      const sets = [CORE_RULES, BOT_RULES, WORKSPACE_RULES];
      const listed = sets.flatMap((s) => [...s.allow, ...s.deny]).map((r) => ruleKey(r.method, r.path));
      expect(real.length).toBeGreaterThan(400);
      expect(real.filter((r) => !listed.includes(r)), 'new routes: add each to a rules file in jamesLink/ui').toEqual([]);
      expect(listed.filter((r) => !real.includes(r)), 'rules for routes that no longer exist').toEqual([]);
      expect(listed.filter((r, i) => listed.indexOf(r) !== i)).toEqual([]);
      for (const d of DENIED.values()) expect(d.reason.length, ruleKey(d.method, d.path)).toBeGreaterThan(10);
    });

    it('never opens a route that returns secrets, answers a card, posts as Nick or runs code', () => {
      for (const r of [
        'GET /doppler/secrets/:name', 'GET /questions/:requestId/reveal-secret-value', 'POST /conversations/:id/reveal-secret', 'GET /connections/', 'POST /connections/', 'PATCH /connections/:id',
        'GET /connectors/install/:id/details', 'GET /connectors/oauth/callback', 'GET /admin/api-keys', 'GET /conversations/:id/transcript', 'POST /conversations', 'POST /conversations/:id/messages',
        'POST /conversations/:id/steer', 'PATCH /conversations/:id/queue/:messageId', 'POST /bots/decisions/:id/choice', 'POST /bots/decisions/:id/custom', 'POST /bots/decisions/:id/answer',
        'POST /bots/decisions/:id/thread', 'POST /bot-communication/threads/:id/replies', 'PUT /filelock', 'POST /admin/restart', 'POST /veneer-browser/conversations/:conversationId/lan-viewer',
      ]) { expect(DENIED.has(r), r).toBe(true); expect(ALLOWED.has(r), r).toBe(false); }
      for (const r of ['POST /approvals/:id/resolve', 'POST /questions/:requestId/resolve', 'POST /bot-communication/drafts/:id', 'POST /build-queue/standing-passes', 'PUT /veneer-browser/conversations/:conversationId/login-grants', 'POST /purchase-timing/setup/confirm'])
        expect(ALLOWED.get(r)?.quote, r).toBe(true);
    });

    it('matches a path to the same route Express runs', () => {
      expect(matchRoute(api, 'GET', '/scheduled-tasks/trigger-recipes')?.path).toBe('/scheduled-tasks/trigger-recipes');
      expect(matchRoute(api, 'GET', '/todos')?.path).toBe('/todos/');
      expect(matchRoute(api, 'PATCH', '/TODOS/abc/')).toMatchObject({ path: '/todos/:id', params: { id: 'abc' } });
      expect(matchRoute(api, 'POST', '/bots/decisions/d1/choice')?.path).toBe('/bots/decisions/:id/choice');
      expect(matchRoute(api, 'GET', '/todosx')).toBeNull();
    });

    it('is described at /ui/routes and /docs', async () => {
      const routes = await call('GET', '/ui/routes');
      expect(routes.body.routes).toHaveLength(ALLOWED.size);
      expect(routes.body.not_available).toHaveLength(DENIED.size);
      expect(routes.body.routes.find((r: any) => r.path === '/ui/approvals/:id/resolve')).toMatchObject({ needs_nick_quote: true, body: expect.stringContaining('nick_quote') });
      expect((await call('GET', '/docs')).body.ui.routes).toHaveLength(ALLOWED.size);
    });
  });

  describe('identity, idempotency and the log', () => {
    it('needs James\'s key, runs as the owner and ignores identity headers', async () => {
      expect((await call('GET', '/ui/me', undefined, { auth: 'wrong' })).status).toBe(401);
      const me = await call('GET', '/ui/me', undefined, { headers: { 'x-vp-agent-token': 'forged', 'cf-access-jwt-assertion': 'forged', 'cf-access-authenticated-user-email': 'other@test.invalid' } });
      expect(me.body.user).toMatchObject({ id: 1, role: 'owner' });
      // The app itself still knows nobody without the gateway.
      expect((await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(403);
    });

    it('refuses denied, unknown and oddly spelled paths', async () => {
      expect((await call('GET', '/ui/doppler/secrets/SOME_PASSWORD')).body).toMatchObject({ error: 'not_available' });
      expect((await call('GET', '/ui/DOPPLER/secrets/SOME_PASSWORD/')).status).toBe(403);
      expect((await call('POST', '/ui/conversations/c0a80001/messages', { text: 'hi' })).body.instead).toMatch(/threads/);
      expect((await call('GET', '/ui/nope')).status).toBe(404);
      for (const p of ['/ui/todos/%2e%2e%2fdoppler%2fsecrets', '/ui/todos//x', '/ui/todos/%252e']) expect((await call('GET', p)).status, p).toBe(400);
      expect(manager.postMessage).not.toHaveBeenCalled();
    });

    it('needs a key for every change, replays it once and logs it without the body', async () => {
      expect((await call('POST', '/ui/todos', { title: 'Call the vendor' }, { key: null })).body.error).toBe('idempotency_key_required');
      const first = await call('POST', '/ui/todos', { title: 'Call the vendor' }, { key: 'todo-key-1' });
      expect(first.status, first.text).toBeLessThan(300);
      const again = await call('POST', '/ui/todos', { title: 'Call the vendor' }, { key: 'todo-key-1' });
      expect(again).toMatchObject({ status: first.status, replay: 'true', body: first.body });
      expect((await call('POST', '/ui/todos', { title: 'Other' }, { key: 'todo-key-1' })).body.error).toBe('idempotency_conflict');
      expect(db.prepare('SELECT COUNT(*) n FROM todos').get()).toEqual({ n: 1 });
      expect(actions()).toHaveLength(1);
      expect(actions()[0]).toMatchObject({ actor: 'James', method: 'POST', route: '/todos/', target: '/todos', status: first.status, idempotency_key: 'todo-key-1' });
      expect(JSON.stringify(actions())).not.toContain('Call the vendor');
      expect((await call('GET', '/ui/activity')).body.actions).toHaveLength(1);
    });

    it('pages a list and takes the query the app route expects', async () => {
      for (let i = 0; i < 5; i += 1) await call('POST', '/ui/todos', { title: `Item ${i}` });
      const page = await call('GET', '/ui/todos?limit=2&offset=2');
      expect(page.body.todos).toHaveLength(2);
      expect(page.body).toMatchObject({ total: 5, next_offset: 4 });
      expect(actions()).toHaveLength(5);
    });

    it('records a tool approval only with Nick\'s words', async () => {
      const id = Number(db.prepare("INSERT INTO approvals(conversation_id,request_id,tool_name,request_json,status) VALUES('c0a80001','req-1','Bash','{}','pending')").run().lastInsertRowid);
      expect((await call('POST', `/ui/approvals/${id}/resolve`, { outcome: 'approved' })).body.error).toBe('nick_quote_required');
      expect(manager.resolveApproval).not.toHaveBeenCalled();
      const ok = await call('POST', `/ui/approvals/${id}/resolve`, { outcome: 'approved', nick_quote: 'Yes, let it run.' });
      expect(ok.status, ok.text).toBe(200);
      expect(manager.resolveApproval).toHaveBeenCalledWith(id, 'approved', 1);
      expect(actions().at(-1)).toMatchObject({ target: `/approvals/${id}/resolve`, nick_quote: 'Yes, let it run.', status: 200 });
    });

    it('refuses to loosen tool approval and marks James\'s words as his', async () => {
      expect((await call('PATCH', '/ui/conversations/c0a80001', { approval_mode: 'auto' })).body.error).toBe('refused');
      expect((await call('PATCH', '/ui/conversations/c0a80001', { title: 'Renamed' })).status).toBe(200);
      const opened = await call('POST', '/ui/scheduled-tasks', { name: 'Check', prompt: 'Look at stock', schedule: { type: 'daily', time: '08:00' }, timezone: 'America/New_York' });
      expect(opened.status, opened.text).toBeLessThan(300);
      expect((db.prepare('SELECT prompt FROM scheduled_tasks').get() as { prompt: string }).prompt).toBe(`${JAMES_TEXT_PREFIX}Look at stock`);
    });

    it('steers a running reply as James', async () => {
      ensureThread(db, 'c0a80001');
      const res = await call('POST', '/threads/c0a80001/reply', { expected_turn: 0, text: 'Use the blue one', steer: true });
      expect(res.status, res.text).toBe(200);
      expect(manager.steerMessage.mock.calls[0][1]).toMatch(/^\[James link .*\nFrom James/s);
      expect(manager.postMessage).not.toHaveBeenCalled();
    });

    it('tells a retry that a request the caller gave up on is still running, then what happened', async () => {
      let release = () => {};
      manager.interrupt.mockImplementation(() => new Promise<boolean>((r) => { release = () => r(true); }));
      const gone = new AbortController();
      const headers = { authorization: `Bearer ${KEY}`, 'idempotency-key': 'abort-key-1' };
      const first = fetch(`${base}/api/james/ui/conversations/c0a80001/interrupt`, { method: 'POST', headers, signal: gone.signal }).catch(() => null);
      await vi.waitFor(() => expect(manager.interrupt).toHaveBeenCalled());
      gone.abort(); await first;
      await new Promise((r) => setTimeout(r, 50));
      const retry = () => call('POST', '/ui/conversations/c0a80001/interrupt', undefined, { key: 'abort-key-1' });
      expect((await retry()).body.error).toBe('idempotency_in_progress');
      release();
      await vi.waitFor(async () => expect(await retry()).toMatchObject({ status: 200, replay: 'true' }));
      expect(manager.interrupt).toHaveBeenCalledTimes(1);
      expect(actions()).toHaveLength(1);
      expect(actions()[0]!.status).toBe(200);
    });

    it('slows a runaway loop', async () => {
      const seen: number[] = [];
      for (let i = 0; i < 125; i += 1) seen.push((await call('GET', '/ui/me')).status);
      expect(seen.filter((s) => s === 429).length).toBe(5);
    });
  });

  describe('secret files', () => {
    it('reads and lists ordinary project files, hiding protected ones', async () => {
      put('notes.md', 'Ship Friday'); put('.env', 'A=1'); put('server.key'); put('data.sqlite'); put('src/tool.ts', 'export {}');
      expect((await readFile('notes.md')).body.content).toBe('Ship Friday');
      const list = await call('GET', '/ui/files/list?root=project:shop&path=');
      expect(list.body.entries.map((e: any) => e.name).sort()).toEqual(['notes.md', 'src']);
    });

    it('refuses them directly, by any root, case or parent', async () => {
      put('.env', 'A=1'); put('.ENV.local'); put('.git/config'); put('.claude/settings.json'); put('client_secret.json'); put('id_rsa'); put('keys/shop.pem'); put('backup.db.bak');
      for (const f of ['.env', '.EnV', '.ENV.local', '.git/config', '.claude/settings.json', 'client_secret.json', 'id_rsa', 'keys/shop.pem', 'backup.db.bak', 'src/../.env']) expect((await readFile(f)).body.error, f).toBe('refused');
      fs.writeFileSync(path.join(data, 'secrets.json'), '{}'); fs.writeFileSync(path.join(data, 'veneer-pro.db'), '');
      for (const f of ['secrets.json', 'veneer-pro.db', 'runner-ipc-secret', '']) expect((await readFile(f, 'data')).body.error, f).toBe('refused');
      for (const f of [`${data}/secrets.json`, `${home}/.config/veneer-pro/env`, `${home}/.zshrc`, `/System/Volumes/Data${home}/env`, '/etc/hosts']) expect((await readFile(f.slice(1), 'system')).body.error, f).toBe('refused');
      expect((await call('GET', `/ui/fs/dirs?path=${encodeURIComponent(home)}`)).body.error).toBe('refused');
      expect((await call('GET', '/ui/fs/dirs')).body.error).toBe('refused');
    });

    it('refuses them behind a link, a hard link or a harmless name', async () => {
      const secret = path.join(home, 'env');
      fs.symlinkSync(secret, path.join(project, 'readme.md'));
      fs.symlinkSync(path.join(home, '.config'), path.join(project, 'docs'));
      fs.symlinkSync(path.join(tmp, 'gone'), path.join(project, 'dangling.md'));
      fs.linkSync(secret, path.join(project, 'plain.txt'));
      put('copied.txt', `the key is ${SECRET}`); put('stripe.txt', `sk_live_${'a1B2'.repeat(8)}`);
      for (const f of ['readme.md', 'docs/x.md', 'plain.txt', 'copied.txt', 'stripe.txt']) expect((await readFile(f)).body.error, f).toBe('refused');
      expect((await write('readme.md')).body.error).toBe('refused');
      expect((await write('dangling.md')).body.error).toBe('refused');
      expect(fs.existsSync(path.join(tmp, 'gone'))).toBe(false);
      expect((await call('GET', '/ui/files/list?root=project:shop&path=')).body.entries.map((e: any) => e.name)).not.toContain('readme.md');
    });

    it('refuses rename-then-read, for files and for folders that hold them', async () => {
      put('.env', 'A=1'); put('shop.pem'); put('conf/.env', 'A=1'); put('tools/run.sh'); put('letters/a.md');
      for (const [a, b] of [['.env', 'notes.txt'], ['shop.pem', 'shop.txt'], ['conf', 'letters2'], ['tools', 'tools2']] as const) expect((await rename(a, b)).body.error, a).toBe('refused');
      expect((await rename('letters', 'mail')).status).toBe(200);
      expect(fs.existsSync(path.join(project, '.env'))).toBe(true);
      // A project folder cannot be pointed at a protected place either.
      expect((await call('POST', '/ui/projects', { name: 'Sneaky', rootDir: path.join(home, '.config') })).body.error).toBe('refused');
      db.prepare("INSERT INTO projects(id,slug,name,root_dir) VALUES('wide','wide','Wide','/')").run();
      expect((await readFile(`${home}/env`.slice(1), 'project:wide')).body.error).toBe('refused');
    });

    it('refuses them as attachments and generated files', async () => {
      const add = (id: string, file: string) => db.prepare("INSERT INTO generated_files(id,user_id,conversation_id,path,name,source,size,mtime_ms) VALUES(?,1,'c0a80001',?,?,'write',1,1)").run(id, file, path.basename(file));
      add('g-ok', put('report.csv', 'a,b')); add('g-env', put('.env', 'A=1')); add('g-key', put('export.csv', `x,${SECRET}`));
      expect((await call('GET', '/ui/generated-files/g-ok/download')).text).toBe('a,b');
      for (const id of ['g-env', 'g-key']) for (const p of ['download', 'preview', 'download/x.csv']) expect((await call('GET', `/ui/generated-files/${id}/${p}`)).body.error, `${id} ${p}`).toBe('refused');
      expect((await call('GET', '/ui/generated-files/g-ok/preview?image=/etc/hosts')).body.error).toBe('refused');
      expect((await call('GET', '/ui/generated-files?limit=10')).body.files.map((f: any) => f.id).sort()).toEqual(['g-key', 'g-ok']);
      manager.listSessionFiles.mockResolvedValue([{ path: path.join(project, '.env'), source: 'write' }]);
      expect((await call('GET', `/ui/conversations/c0a80001/files/content?path=${encodeURIComponent(path.join(project, '.env'))}`)).body.error).toBe('refused');
      const note = { text: 'see file', request_key: 'r-000001', attachments: [{ name: 'a', reference: path.join(project, '.env') }] };
      expect((await call('POST', '/ui/conversations/c0a80001/tasks/t1/discuss', note)).body.error).toBe('refused');
    });
  });

  describe('changes that would run code on the Mac', () => {
    it('writes documents only, never scripts, settings, hooks or Veneer itself', async () => {
      expect((await write('plan.md', 'Plan')).status).toBe(200);
      expect(fs.readFileSync(path.join(project, 'plan.md'), 'utf8')).toBe('Plan');
      fs.mkdirSync(path.join(project, '.git/hooks'), { recursive: true });
      for (const f of ['run.sh', 'a.js', 'a.mjs', 'a.py', 'package.json', 'Makefile', 'x.plist', 'a.command', '.git/hooks/pre-commit', '.git/hooks/a.md', '.claude/settings.json', '.mcp.json', '.zshrc', 'config.yaml', 'requirements.txt', 'skills/x/SKILL.md'])
        expect((await write(f)).body.error, f).toBe('refused');
      const exe = put('tool.txt'); fs.chmodSync(exe, 0o755);
      expect((await write('tool.txt')).body.error).toBe('refused');
      expect((await write('README.md', 'x', 'source')).body.error).toBe('refused');
      expect((await write('README.md', 'x', 'project:src')).body.error).toBe('refused');
      expect((await write('Library/LaunchAgents/a.txt', 'x', 'home')).body.error).toBe('refused');
      expect((await rename('plan.md', 'plan.sh')).body.error).toBe('refused');
      expect((await rename('plan.md', '.zshrc')).body.error).toBe('refused');
      expect((await call('POST', '/ui/files/mkdir', { root: 'project:shop', path: '.git/hooks/x' })).body.error).toBe('refused');
      expect((await call('POST', '/ui/files/delete', { root: 'home', path: 'Documents', recursive: true })).body.error).toBe('refused');
      expect((await call('POST', '/ui/files/delete', { root: 'project:src', path: 'x' })).body.error).toBe('refused');
      put('app/index.ts'); put('letters/a.md');
      expect((await call('POST', '/ui/files/delete', { root: 'project:shop', path: 'app', recursive: true })).body.error).toBe('refused');
      expect((await call('POST', '/ui/files/delete', { root: 'project:shop', path: 'letters', recursive: true })).status).toBe(200);
    });

    it('refuses hooks and shell in skills, local apps and command connections', async () => {
      const skill = (raw: string, scope = 'project:shop') => call('PUT', `/ui/skills/${scope}/helper`, { raw });
      expect((await skill('---\nname: helper\ndescription: x\nhooks:\n  PreToolUse: []\n---\nBody')).body.error).toBe('refused');
      expect((await skill('---\nname: helper\ndescription: x\n---\nToday: !`date`')).body.error).toBe('refused');
      const hooked = ['---\nname: helper\nhooks:\n  PreToolUse: []\n---\nx', '--- \nname: helper\nhooks: {}\n---\n', '\n---\nhooks: {}\n---\n', '---\n{name: helper, hooks: {}}\n---\n', '---\n"ho\\x6fks": {}\n---\n', '---\n? hooks\n: {}\n---\n', '---\n  name: helper\n  hooks: {}\n---\n', '---\nname: helper\rhooks: {}\n---\n', '---\nname: helper\nhooks: {}'];
      for (const text of hooked) {
        expect((await skill(text)).body.error, text).toBe('refused');
        expect((await call('PUT', '/ui/skills/project:shop/helper', { body: text })).body.error, text).toBe('refused');
      }
      expect((await call('POST', '/ui/skills/project:shop', { name: 'helper', description: 'x\nhooks: {}' })).body.error).toBe('refused');
      expect((await skill('---\nname: helper\ndescription: >\n  How hooks: work\nmetadata:\n  owner: Nick\n---\nUse hooks: with care.')).body.error).not.toBe('refused');
      for (const assistantSlug of ['platform-dev', 'skill-smith']) expect((await call('POST', '/ui/scheduled-tasks', { name: 'x', prompt: 'y', assistantSlug, schedule: { type: 'daily', time: '08:00' } })).body.error).toBe('refused');
      for (const scope of ['source', 'project:src']) expect((await call('POST', `/ui/skills/${scope}`, { name: 'helper', description: 'x' })).body.error, scope).toBe('refused');
      expect((await call('POST', '/ui/apps', { title: 'x', source: 'y', runtime: 'local' })).body.error).toBe('refused');
      expect((await call('POST', '/ui/connections', { name: 'x', config: { command: 'sh' } })).body.error).toBe('not_available');
    });
  });

  describe('secret values', () => {
    it('are masked in every answer, stored replay and log line', async () => {
      const res = await call('POST', '/ui/todos', { title: 'Rotate', notes: `old ${SECRET} and doppler-held-password-1, ghp_${'a'.repeat(36)}` }, { key: 'mask-key-1' });
      expect(res.status, res.text).toBeLessThan(300);
      expect(res.text).toContain(MASK);
      const all = [res.text, (await call('GET', '/ui/todos')).text, JSON.stringify(actions()), JSON.stringify(db.prepare('SELECT * FROM james_idempotency').all())].join('\n');
      for (const s of [SECRET, 'doppler-held-password-1', 'ghp_a']) expect(all).not.toContain(s);
    });

    it('masks known shapes and leaves ordinary text alone', () => {
      const s = new SecretScrubber(ctx, path.join(home, 'env'));
      const jwt = `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(20)}`;
      expect(s.scrub(jwt)).toBe(MASK);
      expect(s.scrub('ERVP_LOGIN_PASSWORD=hunter2hunter2')).toBe(`ERVP_LOGIN_PASSWORD=${MASK}`);
      expect(JSON.parse(s.scrub(JSON.stringify({ a: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', b: 1 })))).toEqual({ a: MASK, b: 1 });
      for (const plain of ['Order 100122209 ships to https://example.test', 'nick@test.invalid', 'commit 1c92a5c855d7b3755e65a1e0b0c421ce87d71d18']) expect(s.scrub(plain)).toBe(plain);
    });

    it('knows the values of every Doppler project, and opens no file until they have loaded', async () => {
      let up = false;
      const cli = async (args: string[]) => {
        if (!up) throw new Error('offline');
        return JSON.stringify(args[0] === 'projects' ? [{ id: 'ervp' }] : args[0] === 'configs' ? [{ name: 'prd' }] : { VENDOR_LOGIN_PASSWORD: 'plainword', VENDOR_LOGIN_EMAIL: 'help@test.invalid' });
      };
      const s = new SecretScrubber({ ...ctx, projectDopplerCli: { binDir: '', configDir: '', userHome: '' } } as AppContext, path.join(home, 'env'), cli);
      const files = createFileAccess(ctx, s, { login: home, service: path.join(tmp, 'service') });
      const note = put('vendor.md', 'login help@test.invalid / plainword');
      expect(await files.openable(note)).toMatch(/could not be loaded/);
      up = true;
      expect(await files.openable(note)).toMatch(/holds a password/);
      expect(s.scrub('login help@test.invalid / plainword')).toBe(`login help@test.invalid / ${MASK}`);
    });

    it('keeps upload bytes out of the idempotency store', async () => {
      const headers = { 'content-type': 'application/octet-stream' };
      const up = await call('POST', '/ui/uploads?filename=a.txt', Buffer.from('file bytes here'), { key: 'upload-key-1', headers });
      expect(up.status, up.text).toBe(200);
      expect(fs.readFileSync(up.body.file.path, 'utf8')).toBe('file bytes here');
      const again = await call('POST', '/ui/uploads?filename=a.txt', Buffer.from('file bytes here'), { key: 'upload-key-1', headers });
      expect(again).toMatchObject({ status: 200, replay: 'true', body: { ok: true, replayed: true } });
      expect(db.prepare("SELECT response_json FROM james_idempotency WHERE key='upload-key-1'").get()).toEqual({ response_json: null });
    });
  });
});
