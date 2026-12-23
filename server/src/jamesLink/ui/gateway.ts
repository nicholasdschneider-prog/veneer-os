import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { AppContext } from '../../context.js';
import { createFileAccess, type FileAccess } from './fileAccess.js';
import { actAsOwner } from './identity.js';
import { matchRoute } from './routeTable.js';
import { ALLOWED, DENIED, ruleKey } from './rules.js';
import { SecretScrubber } from './scrub.js';
import type { GuardInput, UiRule } from './types.js';

/**
 * /api/james/ui/<path>: the web app's own API routes, run as the owner for
 * James (docs/james-parity-phases-2-3.md, Phase 2). Mounted behind James's key
 * check. The real router decides which route a path reaches, that route must be
 * on the allowlist, and only then is the same request handed to it. Changes
 * need an Idempotency-Key and are logged in james_ui_actions; every response
 * has secret values masked.
 */

const KEY = /^[\x21-\x7e]{8,200}$/;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Generous for one assistant, low enough that a runaway loop cannot stall the app (incident 2026-12-22). */
const PER_MINUTE = 120;
const AT_ONCE = 4;
const PAGE_DEFAULT = 100;
const PAGE_MAX = 500;
/** Larger answers are not kept for replays. */
const KEEP_RESPONSE_BYTES = 32 * 1024;
const RAW_LIMIT = '25mb';
export const JAMES_TEXT_PREFIX = '[From James, acting for Nick] ';

/** How a rule is shown to James in /ui/routes and /docs. */
export function describeRule(rule: UiRule) {
  const body = rule.quote ? (rule.body ? rule.body.replace(/^\{\s*/, '{nick_quote: string, ') : '{nick_quote: string}') : rule.body;
  return {
    method: rule.method, path: `/ui${rule.path}`, area: rule.area, summary: rule.summary,
    ...(rule.query || rule.page ? { query: [rule.query, rule.page ? `limit=1-${PAGE_MAX} (default ${PAGE_DEFAULT}), offset` : ''].filter(Boolean).join('; ') } : {}),
    ...(rule.raw ? { body: 'raw bytes, Content-Type application/octet-stream' } : body ? { body } : {}),
    ...(rule.quote ? { needs_nick_quote: true } : {}),
  };
}

export function createUiGateway(ctx: AppContext, api: () => Router, options: { files?: FileAccess; scrubber?: SecretScrubber; hashKey?: () => string | null } = {}) {
  const { db } = ctx;
  const scrubber = options.scrubber ?? new SecretScrubber(ctx);
  let files = options.files;
  const router = express.Router();
  const recent: number[] = [];
  let running = 0;

  router.use(express.json({ limit: '8mb' }));

  router.get('/routes', (req, res) => {
    const area = typeof req.query.area === 'string' ? req.query.area : null;
    res.json({
      ok: true,
      areas: [...new Set([...ALLOWED.values()].map((r) => r.area))].sort(),
      routes: [...ALLOWED.values()].filter((r) => !area || r.area === area).map(describeRule),
      not_available: area ? undefined : [...DENIED.values()].map((d) => ({ method: d.method, path: `/ui${d.path}`, reason: d.reason, ...(d.instead ? { instead: d.instead } : {}) })),
    });
  });

  router.get('/activity', (req, res) => {
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 50, 1), 200);
    const before = Math.trunc(Number(req.query.before)) || Number.MAX_SAFE_INTEGER;
    const rows = db.prepare(
      `SELECT id, at, actor, method, route, target, area, status, refused, nick_quote, finished_at
         FROM james_ui_actions WHERE id < ? ORDER BY id DESC LIMIT ?`,
    ).all(before, limit) as { id: number }[];
    res.json({ ok: true, actions: rows, next_before: rows.length === limit ? rows.at(-1)!.id : null });
  });

  router.use((req, res) => {
    void handle(req, res).catch((err: Error) => {
      console.warn('[james-ui] request failed:', err.message);
      if (!res.headersSent) res.status(500).json({ ok: false, error: 'internal_error' });
    });
  });

  async function handle(req: Request, res: Response): Promise<void> {
    const refuse = (status: number, error: string, detail?: string, extra: Record<string, unknown> = {}) => { res.status(status).json({ ok: false, error, ...(detail ? { detail } : {}), ...extra }); };
    if (!METHODS.has(req.method)) return refuse(405, 'method_not_allowed');
    // One spelling per path: nothing that a second decode or a normalizer could turn into another route.
    if (/%(?:2e|2f|5c|00|25)/i.test(req.path) || /\/\.{1,2}(?:\/|$)|\/\/|\\|\0/.test(req.path)) return refuse(400, 'invalid_path');
    const target = api();
    const match = matchRoute(target, req.method, req.path);
    if (!match) return refuse(404, 'unknown_route', 'GET /ui/routes lists every route.');
    const key = ruleKey(match.method, match.path);
    const found = ALLOWED.get(key);
    if (!found) {
      const denied = DENIED.get(key);
      return refuse(403, 'not_available', denied?.reason ?? 'This route has not been reviewed for James yet.', denied?.instead ? { instead: denied.instead } : {});
    }
    const rule: UiRule = found;
    const params = match.params;

    const now = Date.now();
    while (recent.length && recent[0]! < now - 60_000) recent.shift();
    if (recent.length >= PER_MINUTE || running >= AT_ONCE) {
      res.set('Retry-After', running >= AT_ONCE ? '2' : '30');
      return refuse(429, 'slow_down', `At most ${PER_MINUTE} calls a minute and ${AT_ONCE} at once. Card and thread changes are pushed to you; do not poll for them.`);
    }
    recent.push(now);

    if (rule.raw) {
      await new Promise<void>((resolve, reject) => express.raw({ type: 'application/octet-stream', limit: RAW_LIMIT })(req, res, (err?: unknown) => (err ? reject(err as Error) : resolve())))
        .catch((err: { status?: number }) => refuse(err.status ?? 400, 'invalid_body', `Send up to ${RAW_LIMIT} of raw bytes.`));
      if (res.headersSent) return;
    }
    const change = req.method !== 'GET';
    // Plain name=value parameters only, so the guard, the route and the paging all read the same thing.
    (req as { query: unknown }).query = Object.fromEntries(Object.entries(req.query).filter(([, v]) => typeof v === 'string'));
    let quote: string | null = null;
    let idemKey = '';
    let hash = '';
    if (change) {
      idemKey = req.get('idempotency-key')?.trim() ?? '';
      if (!KEY.test(idemKey)) return refuse(400, 'idempotency_key_required', 'Every change needs an Idempotency-Key header of 8-200 printable characters.');
      // Keyed, so the stored hash says nothing about a short or guessable value in the body.
      const hmac = crypto.createHmac('sha256', options.hashKey?.() ?? 'veneer-james-ui').update(`${req.method} ${req.url}\n`);
      hash = (Buffer.isBuffer(req.body) ? hmac.update(req.body) : hmac.update(JSON.stringify(req.body ?? null))).digest('hex');
      if (!rule.raw) {
        if (req.body !== undefined && (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body))) return refuse(400, 'invalid_body', 'Send a JSON object.');
        const { nick_quote: said, ...rest } = (req.body ?? {}) as Record<string, unknown>;
        if (said !== undefined && (typeof said !== 'string' || !said.trim() || said.length > 2_000)) return refuse(400, 'invalid_nick_quote', 'nick_quote is Nick\'s exact words, 1-2,000 characters.');
        quote = typeof said === 'string' ? said.trim() : null;
        req.body = rest;
      }
      if (rule.quote && !quote) return refuse(400, 'nick_quote_required', 'This records Nick\'s consent: send nick_quote with his exact words.');
    }

    const owner = db.prepare("SELECT email FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get() as { email: string } | undefined;
    if (!owner) return refuse(503, 'no_owner_account');
    const email = owner.email;
    await scrubber.ready();

    if (change && replayed(res, idemKey, `UI ${key}`, hash)) return;
    let action: number | null = null;
    let dispatched = false;
    const finish = (status: number, refused: string | null = null) => {
      if (action === null) return;
      db.prepare("UPDATE james_ui_actions SET status = ?, refused = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(status, refused, action);
    };
    try {
      await run();
    } catch (err) {
      // Nothing was handed to the app yet, so the key may be used again.
      if (change && !dispatched) { finish(500); forget(idemKey); }
      throw err;
    }

    async function run() {
      if (change) {
        action = Number(db.prepare('INSERT INTO james_ui_actions (method, route, target, area, nick_quote, idempotency_key) VALUES (?, ?, ?, ?, ?, ?)')
          .run(req.method, rule.path, scrubber.scrub(req.path).slice(0, 500), rule.area, quote ? scrubber.scrub(quote) : null, idemKey).lastInsertRowid);
      }

      const input: GuardInput = { ctx, files: (files ??= createFileAccess(ctx, scrubber)), params, query: req.query, body: (rule.raw ? {} : req.body ?? {}) as Record<string, unknown> };
      let refused: string | null;
      try { refused = rule.guard ? await rule.guard(input) : null; } catch (err) {
        console.warn('[james-ui] guard failed:', (err as Error).message);
        refused = 'the safety check could not run';
      }
      if (refused) {
        finish(403, refused);
        if (change) forget(idemKey);
        return refuse(403, 'refused', `Not allowed through James's API: ${refused}.`);
      }
      [rule.mark ?? []].flat().forEach((field, i) => {
        const said = input.body[field];
        if (typeof said === 'string' && said.trim() && !said.startsWith(JAMES_TEXT_PREFIX)) input.body[field] = `${JAMES_TEXT_PREFIX}${said}${quote && i === 0 ? `\nNick's words: "${quote}"` : ''}`;
      });

      if (res.destroyed) {
        finish(0, 'the caller hung up before it started');
        if (change) forget(idemKey);
        return;
      }

      // From here the app's own route runs. The gateway owns the way back out.
      let page: { limit: number; offset: number } | null = null;
      if (rule.page) {
        page = { limit: Math.min(Math.max(Math.trunc(Number(req.query.limit)) || PAGE_DEFAULT, 1), PAGE_MAX), offset: Math.max(Math.trunc(Number(req.query.offset)) || 0, 0) };
      }
      const sendJson = res.json.bind(res);
      const send = res.send.bind(res);
      let answered = false;
      res.json = (value: unknown) => {
        if (answered) return sendJson(value);
        answered = true;
        let out = value;
        if (res.statusCode < 400) {
          if (rule.transform) out = rule.transform(out, input);
          if (page && out && typeof out === 'object' && Array.isArray((out as Record<string, unknown>)[rule.page!])) {
            const all = (out as Record<string, unknown[]>)[rule.page!]!;
            const next = page.offset + page.limit;
            out = { ...out, [rule.page!]: all.slice(page.offset, next), total: all.length, next_offset: next < all.length ? next : null };
          }
        }
        const plain = JSON.stringify(out) ?? 'null';
        const text = scrubber.scrub(plain);
        if (text !== plain) out = JSON.parse(text) as unknown;
        if (change) { remember(idemKey, res.statusCode, rule.sensitive ? null : text); finish(res.statusCode); }
        return sendJson(out);
      };
      // Text sent without res.json (HTML, plain text) is masked too. Files stream straight through; their guard has read them.
      res.send = ((value: unknown) => {
        if (!answered && typeof value === 'string') return send(scrubber.scrub(value));
        return send(value as never);
      }) as Response['send'];
      running += 1;
      res.once('close', () => {
        running -= 1;
        // The caller hung up first: the outcome is recorded when the route answers. Until then a retry is told it is in progress.
        if (!res.writableFinished) return;
        finish(res.statusCode);
        if (change && !answered) remember(idemKey, res.statusCode, null);
      });
      res.set('Cache-Control', 'no-store');
      dispatched = true;
      actAsOwner(req, email);
      // The route sees the query the guard saw, less the gateway's own paging.
      const query = Object.fromEntries(Object.entries(input.query).filter(([name]) => !page || (name !== 'limit' && name !== 'offset'))) as Record<string, string>;
      const search = new URLSearchParams(query).toString();
      req.url = `${req.path}${search ? `?${search}` : ''}`;
      req.baseUrl = '/api';
      (req as { query: unknown }).query = query;
      if (rule.answer) { res.json(await rule.answer(input)); return; }
      target(req, res, (err?: unknown) => {
        if (res.headersSent) return;
        if (err) console.warn('[james-ui] route failed:', (err as Error).message);
        res.status(err ? 500 : 404).json({ ok: false, error: err ? 'internal_error' : 'not_found' });
      });
    }
  }

  /** Answer a repeated key from the store; claim a new one. True when the response has been sent. */
  function replayed(res: Response, key: string, route: string, hash: string): boolean {
    if (db.prepare('INSERT OR IGNORE INTO james_idempotency (key, route, request_hash) VALUES (?, ?, ?)').run(key, route, hash).changes) return false;
    const row = db.prepare('SELECT request_hash, status, response_json FROM james_idempotency WHERE key = ?').get(key) as { request_hash: string; status: number; response_json: string | null };
    if (row.request_hash !== hash) res.status(409).json({ ok: false, error: 'idempotency_conflict', detail: 'This Idempotency-Key was used with a different request.' });
    else if (!row.status) res.status(409).json({ ok: false, error: 'idempotency_in_progress', detail: 'The first request has not reported a result. Read the item before trying again with a new key.' });
    else {
      res.set('Idempotent-Replay', 'true').status(row.status);
      if (row.response_json === null) res.json({ ok: row.status < 400, replayed: true, detail: 'Already done; the first response is not kept because it can hold sensitive content.' });
      else res.type('application/json').send(row.response_json);
    }
    return true;
  }
  const forget = (key: string) => db.prepare('DELETE FROM james_idempotency WHERE key = ?').run(key);
  function remember(key: string, status: number, text: string | null) {
    if (status >= 500) { forget(key); return; }
    db.prepare('UPDATE james_idempotency SET status = ?, response_json = ? WHERE key = ?').run(status, text !== null && text.length <= KEEP_RESPONSE_BYTES ? text : null, key);
  }

  return router;
}
