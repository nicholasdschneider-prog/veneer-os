import crypto from 'node:crypto';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { getThread, listThreads, resolveThreadId, threadMessages, setFollowed, STARTED_BY, THREAD_STATUSES } from './registry.js';
import type { JamesLink } from './service.js';
import { cancelPromise, addPromise, deliverPromise, listPromises, type PromiseRow } from './followThrough.js';
import { ackAgenda, agenda, DEFAULT_DUE_MS, setWork, WORK_STATES, type WorkRow } from './work.js';
import { createProjectFolder, deleteProjectFolder, FOLDER_NAME_MAX, FolderError, renameProjectFolder } from '../conversations/folders.js';
import { JAMES_API_DOCS } from './docs.js';
import { describeRule } from './ui/gateway.js';
import { ALLOWED } from './ui/rules.js';
import { idempotency } from './idempotency.js';
import { stageBody } from '../stage/routes.js';
import { APPROVED_ACTION_STATES, ApprovedActionError, approvedActionView } from './approvedActions.js';
import type { BuildQueueRow } from '../db/db.js';
import type { MoveBuildActor, MoveBuildResult, MoveBuildTarget } from '../buildQueue/coordinator.js';

/** The build queue as James sees it: list and reorder, acting as the owner. */
export interface JamesBuildQueue {
  list(): Promise<BuildQueueRow[]>;
  move(jobId: number, target: MoveBuildTarget, actor: MoveBuildActor): Promise<MoveBuildResult>;
  ownerId(): number;
}
export const JAMES_ACTOR_LABEL = 'James (API)';

/**
 * James's API at /api/james on the public hostname. Its own Cloudflare Access
 * application bypasses the owner login for this path only; every request is
 * authenticated here with the bearer key whose value lives only in Doppler
 * (VENEER_JAMES_API_KEY). Only its SHA-256 is compared in memory.
 */

export const JAMES_API_KEY_NAME = 'VENEER_JAMES_API_KEY';

const sha = (value: string) => crypto.createHash('sha256').update(value).digest();

export function jamesAuth(getSecret: (name: string) => string | null) {
  const failures: number[] = [];
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    while (failures.length && failures[0]! < now - 60_000) failures.shift();
    if (failures.length >= 30) { res.status(429).json({ ok: false, error: 'too_many_failed_attempts' }); return; }
    const expected = getSecret(JAMES_API_KEY_NAME);
    if (!expected) { res.status(503).json({ ok: false, error: 'james_api_not_configured' }); return; }
    const presented = /^Bearer\s+(.+)$/i.exec(req.get('authorization') ?? '')?.[1]?.trim() ?? '';
    if (!presented || !crypto.timingSafeEqual(sha(presented), sha(expected))) {
      failures.push(now);
      res.status(401).json({ ok: false, error: 'unauthorized' });
      return;
    }
    next();
  };
}

/**
 * Message text has no length limit of its own (Nick's rule, December 28, 2026);
 * this only keeps one request from filling the web process's memory. The key is
 * checked before the body is read.
 */
const jamesBody = [
  express.json({ limit: '32mb' }),
  (error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const tooLarge = error.status === 413;
    res.status(tooLarge ? 413 : 400).json({ ok: false, error: tooLarge ? 'body_too_large' : 'invalid_json', detail: tooLarge ? 'The body may be up to 32 MB.' : 'The body is not valid JSON.' });
  },
] as const;

const ListQuery = z.object({
  started_by: z.enum(STARTED_BY).optional(),
  status: z.string().optional(),
  waiting_on_james: z.enum(['1', 'true']).optional(),
  waiting_on: z.enum(['james', 'veneer']).optional(),
  followed: z.enum(['0', '1', 'true', 'false']).optional(),
  james: z.enum(['1', 'true']).optional(),
  background: z.enum(['0', '1', 'true', 'false']).optional(),
  no_next_step: z.enum(['1', 'true']).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
const MessagesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.string().datetime({ offset: true }).transform((v) => new Date(v).toISOString()).optional(),
});
/** Nick's approval James is relaying, named explicitly; without it a quoted approval in the text is detected. */
const ApprovedActionBody = z.object({
  approval_quote: z.string().trim().min(3).max(400),
  action: z.string().trim().min(3).max(2_000).optional(),
  order_ref: z.string().trim().min(1).max(64).optional(),
  ticket_ref: z.string().trim().min(1).max(64).optional(),
}).strict();
/** Something James promised Nick, kept on the thread until it is delivered. */
const PromiseBody = z.object({ deliverable: z.string().trim().min(3).max(300), due_at: z.string().datetime({ offset: true }).optional() });
const DeliveredBody = z.object({ message_id: z.string().trim().min(1).max(300).optional(), nick_reply: z.string().trim().min(1).max(4_000).optional() }).refine((b) => b.message_id || b.nick_reply);
const AgendaQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).optional(), reason: z.enum(['promise_ready', 'needs_nick', 'needs_james', 'overdue', 'finished']).optional() });
const promiseView = ({ attachments_json, conversation_id, ...p }: PromiseRow) => ({ ...p, thread_id: conversation_id, attachments: (JSON.parse(attachments_json) as unknown[]).length });
const ReplyBody = z.object({ expected_turn: z.number().int().min(0), text: z.string().trim().min(1), approved_action: ApprovedActionBody.optional(), steer: z.boolean().optional(), promise: PromiseBody.optional() });
const ApprovedListQuery = z.object({
  state: z.string().optional(),
  thread_id: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const InboxQuery = z.object({
  since: z.coerce.number().int().min(0).optional(),
  kinds: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  pushed: z.enum(['0', '1']).optional(),
});
const InboxAckBody = z.object({ through: z.number().int().min(0) });
const CancelBody = z.object({ reason: z.string().trim().max(500).optional() }).optional();
/** A time with its zone, so "5 PM" can never be read in the wrong one. */
const DueAt = z.string().datetime({ offset: true });
const NewThreadBody = z.object({
  project_id: z.string().trim().min(1),
  folder_id: z.string().trim().min(1).nullable().optional(),
  title: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1),
  done_when: z.string().trim().min(1).max(500).optional(),
  due_at: DueAt.optional(),
  promise: PromiseBody.optional(),
});
const WorkBody = z.object({
  state: z.enum(WORK_STATES).optional(), owner: z.enum(['veneer', 'james', 'nick']).optional(), next_action: z.string().trim().min(1).max(300).optional(),
  due_at: DueAt.optional(), done_when: z.string().trim().min(1).max(500).nullable().optional(),
}).strict().refine((b) => Object.keys(b).length > 0);
const AckBody = z.object({ item_id: z.string().trim().min(8).max(300), hours: z.number().min(1).max(24 * 14).optional(), note: z.string().trim().max(500).optional() });
const BotMessageBody = z.object({ text: z.string().trim().min(1), expected_turn: z.number().int().min(0).optional(), approved_action: ApprovedActionBody.optional() });
const StatusBody = z.object({ expected_turn: z.number().int().min(0).optional() }).optional();
const FollowBody = z.object({ follow: z.boolean() });
const ProjectBody = z.object({ project_id: z.string().trim().min(1) });
const FolderBody = z.object({ folder_id: z.string().trim().min(1).nullable() });
const FolderNameBody = z.object({ name: z.string().trim().min(1).max(FOLDER_NAME_MAX) });
const MoveBuildBody = z.union([
  z.object({ position: z.number().int().min(1) }).strict(),
  z.object({ before: z.number().int().min(1) }).strict(),
  z.object({ after: z.number().int().min(1) }).strict(),
]);
const BuildsQuery = z.object({ project_id: z.string().trim().min(1).optional() });
const TestBody = z.object({ thread_id: z.string().min(8), simulate_webhook_failure: z.boolean().optional() });

export function createJamesRouter(db: Database.Database, link: JamesLink, getSecret: (name: string) => string | null, builds?: JamesBuildQueue, decisions?: express.Router, ui?: express.Router, stage?: express.Router) {
  const router = express.Router();
  const auth = jamesAuth(getSecret);
  // The owner gateway has its own body sizes, idempotency rules and log.
  if (ui) router.use('/ui', auth, ui);
  if (stage) router.post(['/stage', '/stage/preview'], auth, ...stageBody, (_req: Request, _res: Response, next: NextFunction) => next());
  router.use(auth);
  router.use(...jamesBody);
  router.use(idempotency(db));

  if (decisions) router.use('/decisions', decisions);
  if (stage) router.use(stage);

  router.get('/docs', (_req, res) => { res.json({ ...JAMES_API_DOCS, ui: { ...JAMES_API_DOCS.ui, routes: [...ALLOWED.values()].map(describeRule) } }); });

  router.get('/projects', (_req, res) => {
    const projects = db.prepare(
      `SELECT p.id AS project_id, p.name, p.slug, a.slug AS default_agent,
              (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.archived = 0 AND c.side_chat_of IS NULL AND c.channel <> 'automation') AS open_threads,
              (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id AND c.archived = 0 AND (c.side_chat_of IS NOT NULL OR c.channel = 'automation')) AS open_background,
              (SELECT MAX(c.last_active_at) FROM conversations c WHERE c.project_id = p.id) AS last_activity
         FROM projects p LEFT JOIN assistants a ON a.id = p.default_assistant_id AND a.deleted_at IS NULL
        ORDER BY p.sort_order IS NULL, p.sort_order, p.name COLLATE NOCASE`,
    ).all() as { project_id: string }[];
    const folders = db.prepare(
      `SELECT f.project_id, f.id AS folder_id, f.name,
              (SELECT COUNT(*) FROM conversations c WHERE c.folder_id = f.id AND c.archived = 0) AS open_threads
         FROM project_folders f ORDER BY f.sort_order, f.name`,
    ).all() as { project_id: string; folder_id: string; name: string; open_threads: number }[];
    res.json({
      ok: true,
      projects: projects.map((p) => ({
        ...p,
        folders: folders.filter((f) => f.project_id === p.project_id).map(({ project_id: _project, ...folder }) => folder),
      })),
    });
  });

  // Sidebar folders inside a project; not the workspace directory.
  const folderRoute = (handler: (req: Request, res: Response, projectId: string) => void) => (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) { res.status(404).json({ ok: false, error: 'unknown_project' }); return; }
    try {
      handler(req, res, projectId);
    } catch (err) {
      if (!(err instanceof FolderError)) throw err;
      res.status(err.status).json({ ok: false, error: err.code, detail: err.message });
    }
  };
  const folderName = (req: Request, res: Response) => {
    const body = FolderNameBody.safeParse(req.body);
    if (!body.success) res.status(400).json({ ok: false, error: `name is required (1-${FOLDER_NAME_MAX} characters)` });
    return body.success ? body.data.name : null;
  };
  router.post('/projects/:id/folders', folderRoute((req, res, projectId) => {
    const name = folderName(req, res);
    if (name === null) return;
    const { folder, created } = createProjectFolder(db, projectId, name);
    res.status(created ? 201 : 200).json({ ok: true, created, folder: { folder_id: folder.id, name: folder.name } });
  }));
  router.patch('/projects/:id/folders/:folderId', folderRoute((req, res, projectId) => {
    const name = folderName(req, res);
    if (name === null) return;
    const folder = renameProjectFolder(db, projectId, String(req.params.folderId), name);
    res.json({ ok: true, folder: { folder_id: folder.id, name: folder.name } });
  }));
  router.delete('/projects/:id/folders/:folderId', folderRoute((req, res, projectId) => {
    res.json({ ok: true, unfiled_threads: deleteProjectFolder(db, projectId, String(req.params.folderId)) });
  }));

  router.post('/threads', (req, res) => {
    const body = NewThreadBody.safeParse(req.body);
    if (!body.success) {
      const missingProject = body.error.issues.some((issue) => issue.path[0] === 'project_id');
      res.status(400).json(missingProject
        ? { ok: false, error: 'project_id_required', detail: 'project_id is required: pass a Workspace project id from GET /projects so the thread gets that project\'s tools.' }
        : { ok: false, error: 'project_id, title and text are required; done_when and due_at (ISO time with zone) are optional' });
      return;
    }
    void link.createThread({ projectId: body.data.project_id, folderId: body.data.folder_id, title: body.data.title, text: body.data.text, doneWhen: body.data.done_when, dueAt: body.data.due_at, promise: body.data.promise }).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      const { status_code, ...rest } = result;
      res.status(status_code).json(rest);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  /** What needs James now, in one cheap read, and the two backlog numbers. */
  router.get('/agenda', (req, res) => {
    const query = AgendaQuery.safeParse(req.query);
    if (!query.success) { res.status(400).json({ ok: false, error: 'limit (1-100, default 20), offset and reason (promise_ready, needs_nick, needs_james, overdue, finished) are optional' }); return; }
    res.json({ ok: true, ...agenda(db, link.nowMs(), link.apiBase(), query.data) });
  });
  router.get('/promises', (req, res) => {
    const states = String(req.query.state ?? 'pending,ready').split(',').map((v) => v.trim()).filter(Boolean);
    if (!states.length || states.some((v) => !['pending', 'ready', 'delivered', 'confirmed', 'cancelled'].includes(v))) { res.status(400).json({ ok: false, error: 'state must be pending, ready, delivered, confirmed or cancelled (comma list)' }); return; }
    res.json({ ok: true, promises: listPromises(db, states).map(promiseView) });
  });
  router.post('/threads/:id/promises', (req, res) => {
    const body = PromiseBody.safeParse(req.body);
    const id = resolveThreadId(db, req.params.id);
    if (!body.success) { res.status(400).json({ ok: false, error: 'deliverable is required; due_at (ISO time with zone) is optional' }); return; }
    if (!id || !getThread(db, id)) { res.status(404).json({ ok: false, error: 'thread_not_found' }); return; }
    if (getThread(db, id)!.conversation_archived) { res.status(409).json({ ok: false, error: 'thread_archived' }); return; }
    res.status(201).json({ ok: true, promise: promiseView(addPromise(db, { conversationId: id, deliverable: body.data.deliverable, dueAt: body.data.due_at, by: 'james' }, link.nowMs())) });
  });
  router.post('/promises/:id/delivered', (req, res) => {
    const body = DeliveredBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'message_id (the message you sent Nick) or nick_reply is required' }); return; }
    const result = deliverPromise(db, req.params.id, { messageId: body.data.message_id, nickReply: body.data.nick_reply }, link.nowMs());
    if ('error' in result) { res.status(result.error === 'promise_not_found' ? 404 : 409).json({ ok: false, error: result.error }); return; }
    res.json({ ok: true, promise: promiseView(result) });
  });
  router.post('/promises/:id/cancel', (req, res) => {
    const row = cancelPromise(db, req.params.id, String((req.body as { reason?: unknown } | undefined)?.reason ?? '').slice(0, 500), link.nowMs());
    if (!row) { res.status(404).json({ ok: false, error: 'promise_not_found' }); return; }
    res.json({ ok: true, promise: promiseView(row) });
  });
  router.post('/agenda/ack', (req, res) => {
    const body = AckBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'item_id is required; hours (1-336, default 24) and note are optional' }); return; }
    res.json({ ok: true, ...ackAgenda(db, body.data.item_id, body.data.hours ?? 24, body.data.note ?? null, link.nowMs()) });
  });
  router.post('/threads/:id/work', (req, res) => {
    const body = WorkBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: `send at least one of state (${WORK_STATES.join(', ')}), owner (veneer, james, nick), next_action, due_at (ISO time with zone), done_when` }); return; }
    const id = resolveThreadId(db, req.params.id);
    const thread = id ? getThread(db, id) : undefined;
    if (!id || !thread) { res.status(404).json({ ok: false, error: 'thread_not_found' }); return; }
    if (thread.conversation_archived || thread.background) { res.status(409).json({ ok: false, error: thread.conversation_archived ? 'thread_archived' : 'background_chat' }); return; }
    const { state, owner, next_action, due_at, done_when } = body.data;
    const work_state = state ?? thread.work_state ?? 'working';
    const patch: Partial<WorkRow> & { work_state: typeof work_state } = {
      work_state, work_question: thread.work_question, work_answer: thread.work_answer, work_nick_message: thread.work_nick_message,
      next_action: next_action ?? thread.next_action, due_at: due_at ? new Date(due_at).toISOString() : thread.due_at,
      ...(owner ? { work_owner: owner } : {}), ...(done_when !== undefined ? { done_when } : {}),
    };
    if (work_state !== 'finished' && !patch.next_action) { res.status(400).json({ ok: false, error: 'next_action is required: this thread has none yet' }); return; }
    if (work_state !== 'finished' && !patch.due_at) patch.due_at = new Date(link.nowMs() + DEFAULT_DUE_MS).toISOString();
    setWork(db, id, patch, 'james', link.nowMs());
    res.json({ ok: true, thread: link.summary(getThread(db, id)!) });
  });

  router.get('/bots', (_req, res) => { res.json({ ok: true, bots: link.bots() }); });

  router.post('/bots/:bot/message', (req, res) => {
    const body = BotMessageBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'text is required; expected_turn and approved_action {approval_quote, action?, order_ref?, ticket_ref?} are optional' }); return; }
    const id = link.resolveBot(req.params.bot);
    if (!id) { res.status(404).json({ ok: false, error: 'bot_not_found', bots: link.bots().map((b) => b.name) }); return; }
    void link.postReply(id, body.data.expected_turn, body.data.text, 'james_api_bot', body.data.approved_action).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.json(result);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  router.get('/threads', (req, res) => {
    const query = ListQuery.safeParse(req.query);
    if (!query.success) { res.status(400).json({ ok: false, error: query.error.issues[0]?.message }); return; }
    const q = query.data;
    const waitingOn = q.waiting_on ?? (q.waiting_on_james ? 'james' : undefined);
    const statuses = waitingOn ? [`waiting_on_${waitingOn}`] : q.status?.split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses?.some((s) => !THREAD_STATUSES.includes(s as never))) {
      res.status(400).json({ ok: false, error: `status must be one of ${THREAD_STATUSES.join(', ')}` });
      return;
    }
    const result = listThreads(db, {
      startedBy: q.started_by,
      statuses: statuses as never,
      followed: q.followed === undefined ? undefined : q.followed === '1' || q.followed === 'true',
      james: !!q.james,
      background: q.background === undefined ? undefined : q.background === '1' || q.background === 'true',
      noNextStep: !!q.no_next_step,
      q: q.q,
      limit: q.limit,
      offset: q.offset,
    });
    res.json({ ok: true, total: result.total, threads: result.threads.map((t) => link.summary(t)) });
  });

  router.get('/threads/:id', (req, res) => {
    const id = resolveThreadId(db, req.params.id);
    const thread = id ? getThread(db, id) : undefined;
    if (!id || !thread) { res.status(404).json({ ok: false, error: 'thread_not_found' }); return; }
    res.json({ ok: true, thread: link.summary(thread), ...threadMessages(db, id, { limit: 20 }) });
  });

  router.get('/threads/:id/messages', (req, res) => {
    const query = MessagesQuery.safeParse(req.query);
    if (!query.success) { res.status(400).json({ ok: false, error: 'limit must be 1-100 and before an ISO timestamp' }); return; }
    const id = resolveThreadId(db, req.params.id);
    if (!id || !getThread(db, id)) { res.status(404).json({ ok: false, error: 'thread_not_found' }); return; }
    res.json({ ok: true, thread_id: id, ...threadMessages(db, id, { limit: query.data.limit, before: query.data.before }) });
  });

  // A file a message in this thread links to, or that the bot attached for James.
  router.get('/threads/:id/files', (req, res) => {
    const id = resolveThreadId(db, req.params.id);
    const target = typeof req.query.path === 'string' ? req.query.path : '';
    if (!id || !getThread(db, id)) { res.status(404).json({ ok: false, error: 'thread_not_found' }); return; }
    void link.openFile(id, target).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.name)}`);
      res.type(path.extname(result.name) || 'application/octet-stream');
      res.sendFile(result.path, { dotfiles: 'deny' }, (err) => { if (err && !res.headersSent) res.status(404).json({ ok: false, error: 'file_not_found' }); });
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  router.post('/threads/:id/reply', (req, res) => {
    const body = ReplyBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'expected_turn (integer) and text are required; approved_action {approval_quote, action?, order_ref?, ticket_ref?} is optional' }); return; }
    void link.postReply(req.params.id, body.data.expected_turn, body.data.text, 'james_api', body.data.approved_action, body.data.steer, body.data.promise).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.json(result);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  for (const action of ['close', 'archive', 'reopen'] as const) {
    router.post(`/threads/:id/${action}`, (req, res) => {
      const body = StatusBody.safeParse(req.body && Object.keys(req.body).length ? req.body : undefined);
      if (!body.success) { res.status(400).json({ ok: false, error: 'expected_turn must be an integer' }); return; }
      void link.changeStatus(req.params.id, action, body.data?.expected_turn).then((result) => {
        if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
        res.json(result);
      }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
    });
  }

  router.post('/threads/:id/project', (req, res) => {
    const body = ProjectBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'project_id is required' }); return; }
    void link.moveToProject(req.params.id, body.data.project_id).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.json(result);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  router.post('/threads/:id/folder', (req, res) => {
    const body = FolderBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'folder_id is required: a folder id from GET /projects, or null to take the thread out of its folder' }); return; }
    const result = link.moveToFolder(req.params.id, body.data.folder_id);
    if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
    res.json(result);
  });

  router.post('/threads/:id/follow', (req, res) => {
    const body = FollowBody.safeParse(req.body);
    const id = resolveThreadId(db, req.params.id);
    if (!body.success) { res.status(400).json({ ok: false, error: 'follow (boolean) is required' }); return; }
    if (!id || !getThread(db, id)) { res.status(404).json({ ok: false, error: 'thread_not_found' }); return; }
    setFollowed(db, id, body.data.follow);
    res.json({ ok: true, thread: link.summary(getThread(db, id)!) });
  });

  const projectName = db.prepare('SELECT name FROM projects WHERE id = ?');
  const buildView = (job: BuildQueueRow, position: number) => {
    const projectId = job.scope_key.startsWith('project:') ? job.scope_key.slice('project:'.length) : null;
    return {
      id: job.id,
      title: job.title,
      position,
      status: job.status,
      scope: job.scope_key,
      project_id: projectId,
      project: projectId ? ((projectName.get(projectId) as { name: string } | undefined)?.name ?? null) : 'Veneer source',
      thread_id: job.conversation_id,
      created_at: job.created_at,
      started_at: job.started_at,
      error: job.error,
    };
  };
  const positioned = (jobs: BuildQueueRow[]) => {
    const counters = new Map<string, number>();
    return jobs.map((job) => {
      const position = (counters.get(job.scope_key) ?? 0) + 1;
      counters.set(job.scope_key, position);
      return buildView(job, position);
    });
  };

  /** Every active build (queued, running, or paused as failed/stopped), in queue order, with its 1-based position inside its workspace. */
  router.get('/builds', (req, res) => {
    const query = BuildsQuery.safeParse(req.query);
    if (!builds) { res.status(503).json({ ok: false, error: 'build_queue_unavailable' }); return; }
    if (!query.success) { res.status(400).json({ ok: false, error: 'project_id must be a project id' }); return; }
    void builds.list().then((jobs) => {
      const all = positioned(jobs);
      const wanted = query.data.project_id;
      res.json({ ok: true, builds: wanted ? all.filter((b) => b.project_id === wanted) : all });
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  router.post('/builds/:id/move', (req, res) => {
    const body = MoveBuildBody.safeParse(req.body);
    const jobId = Number(req.params.id);
    if (!builds) { res.status(503).json({ ok: false, error: 'build_queue_unavailable' }); return; }
    if (!body.success || !Number.isSafeInteger(jobId) || jobId <= 0) {
      res.status(400).json({ ok: false, error: 'send exactly one of position (1-based), before (build id) or after (build id)' });
      return;
    }
    void builds.move(jobId, body.data, { userId: builds.ownerId(), label: JAMES_ACTOR_LABEL, via: 'james_api' }).then((result) => {
      if (!result.ok) {
        const status = result.error === 'not_found' || result.error === 'target_not_found' ? 404 : result.error === 'invalid_target' ? 400 : 409;
        res.status(status).json({ ok: false, error: result.error });
        return;
      }
      res.json({
        ok: true,
        build: buildView(result.job, result.newPosition),
        old_position: result.oldPosition,
        new_position: result.newPosition,
        changed: result.changed,
        queue: result.queue.map((job, index) => buildView(job, index + 1)),
      });
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  /** Approved actions James sent with Nick's approval, newest first. */
  router.get('/approved-actions', (req, res) => {
    const query = ApprovedListQuery.safeParse(req.query);
    if (!query.success) { res.status(400).json({ ok: false, error: 'state (comma list), thread_id and limit<=500 are optional' }); return; }
    const states = query.data.state?.split(',').map((v) => v.trim()).filter(Boolean);
    if (states?.some((v) => !APPROVED_ACTION_STATES.includes(v as never))) {
      res.status(400).json({ ok: false, error: `state must be one of ${APPROVED_ACTION_STATES.join(', ')}` });
      return;
    }
    const threadId = query.data.thread_id ? resolveThreadId(db, query.data.thread_id) ?? query.data.thread_id : undefined;
    const rows = link.approved.list({ conversationId: threadId, states: states as never, limit: query.data.limit });
    res.json({ ok: true, approved_actions: rows.map(approvedActionView) });
  });

  router.get('/approved-actions/:id', (req, res) => {
    const row = link.approved.get(req.params.id);
    if (!row) { res.status(404).json({ ok: false, error: 'approved_action_not_found' }); return; }
    res.json({ ok: true, approved_action: approvedActionView(row) });
  });

  router.post('/approved-actions/:id/cancel', (req, res) => {
    const body = CancelBody.safeParse(req.body && Object.keys(req.body).length ? req.body : undefined);
    if (!body.success) { res.status(400).json({ ok: false, error: 'reason must be text up to 500 characters' }); return; }
    try {
      res.json({ ok: true, approved_action: approvedActionView(link.approved.cancel(req.params.id, body.data?.reason ?? '')) });
    } catch (err) {
      if (err instanceof ApprovedActionError) { res.status(err.status).json({ ok: false, error: err.code, detail: err.message }); return; }
      throw err;
    }
  });

  /** Pull side of the push gate: everything decided since a cursor, in the push item shape. */
  router.get('/inbox', (req, res) => {
    const q = InboxQuery.safeParse(req.query);
    if (!q.success) { res.status(400).json({ ok: false, error: 'since (event id), kinds (comma list), limit 1-200, pushed=0|1 are optional' }); return; }
    const kinds = q.data.kinds?.split(',').map((k) => k.trim()).filter(Boolean);
    res.json({ ok: true, ...link.inbox({ since: q.data.since, kinds, limit: q.data.limit, includePushed: q.data.pushed === undefined ? undefined : q.data.pushed === '1' }) });
  });
  router.post('/inbox/ack', (req, res) => {
    const body = InboxAckBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'through (event id) is required' }); return; }
    res.json({ ok: true, ...link.ackInbox(body.data.through) });
  });

  /** Push a test update for one thread now, optionally forcing the webhook-failure email path. */
  router.post('/test-push', (req, res) => {
    const body = TestBody.safeParse(req.body);
    const id = body.success ? resolveThreadId(db, body.data.thread_id) : null;
    const thread = id ? getThread(db, id) : undefined;
    if (!body.success || !id || !thread) { res.status(400).json({ ok: false, error: 'thread_id of an existing thread is required' }); return; }
    link.enqueue(id, 'test', thread.turn, { simulate_webhook_failure: !!body.data.simulate_webhook_failure, text: 'Test push requested by James.' }, { kind: 'test', urgent: true, gate: 'push' });
    void link.flush().then(() => {
      const push = db.prepare('SELECT id, status, attempts, emailed_to, last_error FROM james_pushes WHERE conversation_id = ? ORDER BY id DESC LIMIT 1').get(id);
      res.json({ ok: true, push });
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });

  router.use((_req, res) => res.status(404).json({ ok: false, error: 'not_found' }));
  return router;
}
