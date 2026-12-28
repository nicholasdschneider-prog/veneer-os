import { pipeline } from 'node:stream';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { AppContext } from '../context.js';
import type { FileAccess } from '../jamesLink/ui/fileAccess.js';
import { StageUpdateBody } from './contract.js';
import { IMAGE_BYTES, imageType, openChecked } from './files.js';
import { createStageService, type StageReader, type StageService } from './service.js';
import { StageRefusal } from './store.js';

const handle = (run: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
  void run(req, res).then((body) => { if (body !== undefined && !res.headersSent) res.json(body); }).catch((error: Error) => {
    if (res.headersSent) { res.destroy(); return; }
    if (error instanceof StageRefusal) {
      res.status(error.status).json({ ok: false, error: error.code, detail: error.message, ...(error.field ? { field: error.field } : {}) });
      return;
    }
    console.warn(`[stage] ${req.method} failed: ${error.message}`);
    res.status(500).json({ ok: false, error: 'That did not work. Try again.' });
  });
};
const notFound = () => new StageRefusal(404, 'thread_not_found', 'No thread has that id.');
export const stageService = (ctx: Pick<AppContext, 'db' | 'config'>) => createStageService({ db: ctx.db, get dataDir() { return ctx.config.dataDir; } });

/** /api/stage: the screen itself. For the owner in person, like his calls: no bot and nobody else. */
export function createStageRouter(ctx: Pick<AppContext, 'db' | 'config'>, service: StageService = stageService(ctx)): Router {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.agentConversationId || req.agentExecutionConversationId || req.spareRunId || req.user?.role !== 'owner') {
      res.status(403).json({ ok: false, error: 'The stage is for the owner, signed in directly.' }); return;
    }
    next();
  });
  router.get('/', handle(() => service.view()));
  router.get('/brief/:id', handle(async (req) => {
    const view = await service.brief(String(req.params.id));
    if (!view) throw notFound();
    return view;
  }));
  router.get('/asset/:threadId', handle(async (req, res) => {
    // One answer for every refusal, so it says nothing about what is on the disk.
    const missing = () => { res.status(404).json({ ok: false, error: 'Image not available.' }); };
    const { path: target, from } = req.query;
    if (typeof target !== 'string' || (from !== undefined && typeof from !== 'string')) return missing();
    const file = await service.asset(String(req.params.threadId), target, from);
    const opened = file && await openChecked(file);
    if (!opened) return missing();
    const { handle: fileHandle, stat } = opened;
    let streaming = false;
    try {
      const head = Buffer.alloc(64);
      const { bytesRead } = await fileHandle.read(head, 0, head.length, 0);
      const type = stat.size <= IMAGE_BYTES ? imageType(head.subarray(0, bytesRead)) : null;
      if (!type) return missing();
      res.set({
        'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache',
        'Content-Security-Policy': "default-src 'none'; sandbox", ETag: `"${stat.ino.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}"`,
      });
      if (req.fresh) { res.status(304).end(); return; }
      res.set('Content-Length', String(stat.size));
      if (req.method === 'HEAD') { res.end(); return; }
      streaming = true;
      // The stream closes the handle, also when the browser goes away.
      pipeline(fileHandle.createReadStream({ start: 0, end: stat.size - 1 }), res, () => undefined);
    } finally { if (!streaming) await fileHandle.close(); }
  }));
  return router;
}

/** Ahead of the James router's own 128kb parser and after its key check: a spec can be long. */
export const stageBody = [
  express.json({ limit: '512kb' }),
  (error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const tooLarge = error.status === 413;
    res.status(tooLarge ? 413 : 400).json({ ok: false, error: tooLarge ? 'body_too_large' : 'invalid_json', detail: tooLarge ? 'The body may be up to 512 KB.' : 'The body is not valid JSON.' });
  },
] as const;

/** James's side, mounted at /api/james behind his key: put a project up, change it, read it back. */
export function createJamesStageRouter(service: StageService, files: FileAccess): Router {
  const router = express.Router();
  const reader: StageReader = {
    document: async (abs) => (await files.openable(abs)) === null,
    image: (abs) => files.readable(abs) === null,
  };
  router.post('/stage', handle(async (req) => {
    const body = StageUpdateBody.safeParse(req.body ?? {});
    if (!body.success) {
      const issue = body.error.issues[0]!;
      const field = [...issue.path, ...(issue.code === 'unrecognized_keys' ? issue.keys.slice(0, 1) : [])].join('.') || 'body';
      throw new StageRefusal(400, 'invalid_body', `${field}: ${issue.message}`, field);
    }
    service.update(body.data);
    const view = await service.view(reader);
    // Names only: the reply is kept 30 days for Idempotency-Key, and documents are long. GET has the text.
    return { ...view, brief: view.brief && { ...view.brief, documents: view.brief.documents.map(({ name, path }) => ({ name, path })) } };
  }));
  router.get('/stage', handle(() => service.view(reader)));
  router.get('/brief/:id', handle(async (req) => {
    const view = await service.brief(String(req.params.id), reader);
    if (!view) throw notFound();
    return view;
  }));
  return router;
}
