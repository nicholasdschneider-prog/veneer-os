import crypto from 'node:crypto';
import express, { type Response } from 'express';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { UserRow } from '../db/db.js';
import { BotError, createBotService, type Actor, type Decision, type RelayedBy } from '../bots/service.js';
import { cardAttachments, decisionBrief, ownerId, type FileClaims } from '../brockRelay/relay.js';
import { readCardFile, type AttachmentMirror } from '../brockRelay/routes.js';
import { createCsTicketService } from '../csTickets/service.js';
import { createTaskService } from '../tasks/service.js';
import { cardOutcome, JAMES_ANSWER_PREFIX } from './decisionCards.js';

/**
 * /api/james/decisions: decision cards for James, acting for Nick (approved
 * 2026-12-23, money cards included). Mounted inside the James router, after
 * its key check and idempotency. Answers take the web card's own path with
 * the owner as the actor, so who may answer, version and stale checks, build
 * passes and the bot's wake-up are identical; Nick's exact words are stored on
 * the answer as relayed_by.
 */

const RELAYER = 'James';
const OPEN = ['needs_input'];
const STATES = ['needs_input', 'decided', 'action_pending', 'running', 'verified_completed', 'blocked', 'failed'] as const;
const Quote = z.string().trim().min(1).max(2_000);
const ListQuery = z.object({
  state: z.string().max(200).optional(),
  bot: z.string().trim().min(1).max(200).optional(),
  assignee: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
}).strict();
const AnswerBody = z.object({
  expected_version: z.number().int().positive(),
  choice_id: z.string().trim().min(1).max(64).optional(),
  text: z.string().trim().min(1).max(2_000).optional(),
  note: z.string().trim().min(1).max(2_000).optional(),
  scope: z.enum(['this_case', 'standing_rule']).optional(),
  nick_quote: Quote,
}).strict()
  .refine((b) => (b.choice_id === undefined) !== (b.text === undefined), 'send exactly one of choice_id or text')
  .refine((b) => b.choice_id !== undefined || (b.note === undefined && b.scope === undefined), 'note and scope go with choice_id only');
const DiscussBody = z.object({ expected_version: z.number().int().positive(), text: z.string().trim().min(1).max(8_000), nick_quote: Quote.optional() }).strict();
const DismissBody = z.object({ expected_version: z.number().int().positive() }).strict();

const at = (value: string) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`).toISOString();

/** A file's place in its URL: img-0, ev-1, tm-<message>-<index> or blob-<sha256>. */
const fileRef = (c: Omit<FileClaims, 'd' | 'v' | 'exp'>) => c.k === 'tm' ? `tm-${c.m}-${c.i}` : c.k === 'blob' ? `blob-${c.h}` : `${c.k}-${c.i}`;
function parseFileRef(ref: string): Omit<FileClaims, 'd' | 'v' | 'exp'> | null {
  const plain = ref.match(/^(img|ev)-(\d{1,3})$/);
  if (plain) return { k: plain[1] as 'img' | 'ev', i: Number(plain[2]) };
  const ticket = ref.match(/^tm-(.{1,200})-(\d{1,3})$/);
  if (ticket) return { k: 'tm', m: ticket[1]!, i: Number(ticket[2]) };
  const blob = ref.match(/^blob-([a-f0-9]{64})$/);
  return blob ? { k: 'blob', h: blob[1]! } : null;
}

export function createJamesDecisionRouter(ctx: AppContext, mirror: AttachmentMirror) {
  const db = ctx.db;
  const bots = createBotService(db);
  const csTickets = createCsTicketService(db);
  const tasks = createTaskService(db);
  const router = express.Router();
  const base = `${(ctx.config.appPublicOrigin ?? '').replace(/\/+$/, '')}`;

  const owner = (): Actor => {
    const id = ownerId(db);
    const user = id === null ? undefined : db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    if (!user) throw new BotError(503, 'No owner account');
    return { user };
  };
  const row = (id: string) => db.prepare('SELECT * FROM bot_decisions WHERE id = ?').get(id) as Decision | undefined;
  /** A full id, or a unique prefix of 8 or more characters. */
  const resolve = (ref: string) => {
    if (!/^[0-9a-zA-Z-]{8,64}$/.test(ref)) return null;
    const rows = db.prepare('SELECT id FROM bot_decisions WHERE id = ? OR substr(id, 1, ?) = ? LIMIT 2').all(ref, ref.length, ref) as { id: string }[];
    return rows.find((r) => r.id === ref)?.id ?? (rows.length === 1 ? rows[0]!.id : null);
  };

  const summary = (actor: Actor, d: Decision) => {
    const brief = decisionBrief(db, d);
    const view = bots.view(actor, d);
    const outcome = d.answer_json ? cardOutcome(db, d) : null;
    return {
      decision_id: d.id,
      version: d.version,
      state: d.state,
      stale: view.stale ? { since: view.stale.since, detail: view.stale.detail } : null,
      can_answer: d.state === 'needs_input' && !d.stale_json && (view.can_answer || view.can_handle),
      bot: { name: view.bot_name, thread_id: d.conversation_id },
      assignee: view.assignee_name,
      raised_at: at(d.created_at),
      updated_at: at(d.updated_at),
      title: brief.title,
      question: brief.question,
      options: brief.options,
      free_text_allowed: true,
      recommended_option: brief.recommended_option,
      recommendation: brief.recommendation,
      consequence: brief.consequence,
      blocked_action: brief.p.blocked_action,
      deadline: brief.deadline,
      order_numbers: brief.orders,
      customer: brief.customer,
      answer: outcome ? { outcome: outcome.event, ...outcome.detail } : null,
      dismissed: view.dismissed,
      url: `${base}/#/bots/${d.id}`,
      details_url: `${base}/api/james/decisions/${d.id}`,
    };
  };

  const detail = (actor: Actor, d: Decision) => {
    const { p, facts, task, ticket } = decisionBrief(db, d);
    const files = cardAttachments(db, d, (c) => ({ url: `${base}/api/james/decisions/${d.id}/files/${d.version}/${encodeURIComponent(fileRef(c))}`, expires_at: null }));
    const delivery = p.message_delivery?.payload;
    const messages = bots.thread(actor, d.id).messages as { id: string; actor_name: string; actor_conversation_id: string | null; text: string; created_at: string }[];
    const view = bots.view(actor, d);
    return {
      ...summary(actor, d),
      review_summary: p.review_summary ?? null,
      case_timeline: p.case_timeline ?? [],
      facts,
      evidence: [...(p.evidence_items ?? []), ...(view.human_evidence as NonNullable<typeof p.evidence_items>)].map((e) => ({ kind: e.kind, label: e.label, source: e.source.system, text: e.text ?? null })),
      files: files.attachments,
      files_truncated: files.truncated,
      proposed_message: delivery ? { channel: delivery.channel, recipients: delivery.recipients, subject: delivery.subject || null, body: delivery.body } : null,
      ticket: ticket ? { orderops_ticket_id: ticket.orderops_ticket_id, subject: ticket.subject, summary: ticket.summary } : null,
      task: task ? { id: task.id, title: task.title } : null,
      discussion: messages.map((m) => ({ id: m.id, at: at(m.created_at), author: m.actor_conversation_id ? view.bot_name : m.actor_name, by_bot: !!m.actor_conversation_id, text: m.text })),
      result: view.result,
    };
  };

  const fail = (res: Response, id: string | null, err: unknown) => {
    if (err instanceof z.ZodError) { res.status(409).json({ ok: false, error: 'card_not_answerable', detail: 'This card is in an old format; ask its bot to raise it again.' }); return; }
    if (!(err instanceof BotError)) {
      console.warn('[james-decisions] request failed:', (err as Error).message);
      res.status(500).json({ ok: false, error: 'internal_error' });
      return;
    }
    if (err.status !== 409 || !id) {
      res.status(err.status).json({ ok: false, error: err.status === 404 ? 'decision_not_found' : err.status === 403 ? 'not_allowed' : 'request_failed', detail: err.message });
      return;
    }
    const d = row(id);
    const code = !d ? 'conflict' : d.state === 'needs_input' && d.stale_json ? 'stale' : /Proposal changed/.test(err.message) ? 'version_mismatch' : d.state !== 'needs_input' && /already has an answer/.test(err.message) ? 'already_answered' : 'conflict';
    let card = null;
    try { if (d) card = summary(owner(), d); } catch { /* the code and detail still say what happened */ }
    res.status(409).json({ ok: false, error: code, detail: err.message, card });
  };
  const invalid = (res: Response, issues: z.ZodIssue[]) => { res.status(400).json({ ok: false, error: 'invalid_body', issues: issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) }); };

  router.get('/', (req, res) => {
    const query = ListQuery.safeParse(req.query);
    if (!query.success) { invalid(res, query.error.issues); return; }
    const q = query.data;
    const states = !q.state || q.state === 'open' ? OPEN : q.state === 'all' ? [...STATES] : q.state === 'answered' ? STATES.filter((s) => s !== 'needs_input')
      : q.state.split(',').map((s) => s.trim()).filter(Boolean);
    if (!states.length || states.some((s) => !(STATES as readonly string[]).includes(s))) { res.status(400).json({ ok: false, error: `state must be open, answered, all, or a comma list of ${STATES.join(', ')}` }); return; }
    try {
      const actor = owner();
      const where = [`d.state IN (${states.map(() => '?').join(',')})`];
      const params: unknown[] = [...states];
      if (q.bot) {
        const found = db.prepare('SELECT conversation_id FROM bot_registrations WHERE name = ? COLLATE NOCASE OR conversation_id = ?').all(q.bot, q.bot) as { conversation_id: string }[];
        if (!found.length) { res.status(404).json({ ok: false, error: 'bot_not_found' }); return; }
        where.push(`d.conversation_id IN (${found.map(() => '?').join(',')})`);
        params.push(...found.map((f) => f.conversation_id));
      }
      if (q.assignee !== 'all') {
        const users = !q.assignee || q.assignee.toLowerCase() === 'nick' ? [{ id: actor.user.id }]
          : db.prepare('SELECT id FROM users WHERE display_name = ? COLLATE NOCASE OR email = ? COLLATE NOCASE').all(q.assignee, q.assignee) as { id: number }[];
        if (!users.length) { res.status(404).json({ ok: false, error: 'assignee_not_found' }); return; }
        where.push(`d.assignee_id IN (${users.map(() => '?').join(',')})`);
        params.push(...users.map((u) => u.id));
      }
      const limit = q.limit ?? 50;
      const offset = q.offset ?? 0;
      const sql = `FROM bot_decisions d WHERE ${where.join(' AND ')}`;
      const total = (db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...params) as { n: number }).n;
      const rows = db.prepare(`SELECT d.* ${sql} ORDER BY d.created_at DESC, d.id LIMIT ? OFFSET ?`).all(...params, limit, offset) as Decision[];
      const decisions = rows.flatMap((d) => {
        // The same access rule as the web list: a card the owner cannot open is left out.
        try { return [summary(actor, bots.read(actor, d.id))]; } catch (err) { if (err instanceof BotError && [403, 404].includes(err.status)) return []; throw err; }
      });
      res.json({ ok: true, total, decisions, next_offset: offset + rows.length < total ? offset + rows.length : null });
    } catch (err) { fail(res, null, err); }
  });

  router.get('/:id', (req, res) => {
    try {
      const actor = owner();
      const id = resolve(req.params.id);
      if (!id) throw new BotError(404, 'Decision not found');
      res.json({ ok: true, decision: detail(actor, bots.read(actor, id)) });
    } catch (err) { fail(res, null, err); }
  });

  router.get('/:id/files/:version/:ref', (req, res) => {
    void (async () => {
      const actor = owner();
      const id = resolve(req.params.id);
      const claims = parseFileRef(req.params.ref);
      const version = Number(req.params.version);
      if (!id || !claims || !Number.isSafeInteger(version)) throw new BotError(404, 'File not found');
      bots.read(actor, id);
      const found = await readCardFile(ctx, actor, mirror, { ...claims, d: id, v: version });
      if (!found) throw new BotError(404, 'File not found');
      res.set({
        'Content-Type': found.type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': `inline; filename="${found.name.replace(/[^A-Za-z0-9 ._()-]/g, '_').slice(0, 100) || 'file'}"`,
      });
      res.end(found.bytes);
    })().catch((err) => {
      if (err instanceof BotError) { res.status(err.status).json({ ok: false, error: err.status === 404 ? 'file_not_found' : 'file_unavailable', detail: err.message }); return; }
      fail(res, null, err);
    });
  });

  /** Every change needs a key: it also names the change in the card's own history, so a retry after a crash finds it. */
  const requestKey = (header: string | undefined, res: Response) => {
    const key = header?.trim();
    if (!key) { res.status(400).json({ ok: false, error: 'idempotency_key_required' }); return null; }
    return `${JAMES_ANSWER_PREFIX}${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
  };

  router.post('/:id/answer', (req, res) => {
    const key = requestKey(req.get('idempotency-key'), res);
    if (!key) return;
    const body = AnswerBody.safeParse(req.body);
    if (!body.success) { invalid(res, body.error.issues); return; }
    const p = body.data;
    const id = resolve(req.params.id);
    try {
      if (!id) throw new BotError(404, 'Decision not found');
      const actor = owner();
      const relayedBy: RelayedBy = { name: RELAYER, quote: p.nick_quote };
      const record = (revision: number) => p.choice_id !== undefined
        ? bots.choose(actor, id, p.expected_version, key, p.choice_id, p.note ?? '', p.scope ?? 'this_case', revision, relayedBy)
        : bots.answerCustom(actor, id, p.expected_version, key, p.text!, revision, relayedBy);
      db.transaction(() => {
        const before = bots.read(actor, id);
        try { record(before.handling_revision); } catch (err) {
          // An exclusive shared queue needs a claim first, exactly as the web card does.
          if (!(err instanceof BotError && /Claim this question/.test(err.message))) throw err;
          bots.handle(actor, id, p.expected_version, `${key}:claim`, 'claim', before.handling_revision);
          record(row(id)!.handling_revision);
        }
        csTickets.decisionAnswered(id);
        tasks.decisionAnswered(id);
      })();
      res.json({ ok: true, decision: summary(actor, row(id)!) });
    } catch (err) { fail(res, id, err); }
  });

  /**
   * A message in the card's discussion. With nick_quote it is Nick's version-bound
   * instruction, which the bot may act on; without it, it is James talking, and
   * the bot cannot record it as Nick's decision.
   */
  router.post('/:id/discuss', (req, res) => {
    const key = requestKey(req.get('idempotency-key'), res);
    if (!key) return;
    const body = DiscussBody.safeParse(req.body);
    if (!body.success) { invalid(res, body.error.issues); return; }
    const p = body.data;
    const id = resolve(req.params.id);
    try {
      if (!id) throw new BotError(404, 'Decision not found');
      const actor = owner();
      const text = p.nick_quote ? `Nick, passed on by ${RELAYER}, in his exact words: "${p.nick_quote}"\n\n${p.text}` : `${RELAYER} (his own message, not Nick's decision): ${p.text}`;
      if (!p.nick_quote && bots.read(actor, id).version !== p.expected_version) throw new BotError(409, 'Proposal changed. Reload and review the current version.');
      bots.reply(actor, id, key, text, p.nick_quote ? p.expected_version : undefined);
      res.json({ ok: true, decision: detail(actor, row(id)!) });
    } catch (err) { fail(res, id, err); }
  });

  router.post('/:id/dismiss', (req, res) => {
    const body = DismissBody.safeParse(req.body);
    if (!body.success) { invalid(res, body.error.issues); return; }
    const id = resolve(req.params.id);
    try {
      if (!id) throw new BotError(404, 'Decision not found');
      const actor = owner();
      bots.dismiss(actor, id, body.data.expected_version);
      res.json({ ok: true, decision: summary(actor, row(id)!) });
    } catch (err) { fail(res, id, err); }
  });

  return router;
}
