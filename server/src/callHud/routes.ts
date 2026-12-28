import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { AppContext } from '../context.js';
import { effectiveApiKey } from '../secrets/apiKeys.js';
import { phoneBusy } from '../voice/phoneReservation.js';
import { answerQuestion, searchCards, searchChats } from './ask.js';
import { createCallCommand, type CallCommand } from './client.js';
import { askSchema, contactInputSchema, HUD_LIVE_STATES, ipcPaths, normalizeUsPhone, OWNER_CELL, searchSchema, startCallSchema, type HudContact, type HudWorkspace } from './contract.js';
import { removeNotesFile, transcriptText } from './finish.js';
import { unindexCall } from './finishChat.js';
import { createHudModel, type HudModel } from './model.js';
import { PackService } from './pack.js';
import { BUSINESS_ONLY_SLUG, contactRow, projectPlace, type ContactRow } from './sources.js';
import { hudCall, hudCallView, hudCardHits, hudSegments, type HudCallRow } from './view.js';

const LIVE = `state IN (${HUD_LIVE_STATES.map((s) => `'${s}'`).join(',')})`;
const BAD_NUMBER = 'Enter a 10-digit US phone number.';
const SERVICE_DOWN = 'The call service is not running, so no call was placed.';
class Refusal extends Error { constructor(readonly status: number, message: string) { super(message); } }

const contactView = (r: ContactRow): HudContact => ({ id: r.id, projectId: r.project_id, accountName: r.account_name, name: r.name, phone: r.phone, notes: r.notes });

export interface CallHudDeps { model?: HudModel; command?: CallCommand; packs?: PackService }

/** /api/call-hud. For the owner in person: no bot, and nobody else, may place a call or read one. */
export function createCallHudRouter(ctx: AppContext, deps: CallHudDeps = {}): Router {
  const { db } = ctx;
  const router = express.Router();
  const model = deps.model ?? createHudModel(ctx);
  const command = deps.command ?? createCallCommand(ctx);
  let packService = deps.packs;
  const packs = () => (packService ??= new PackService({ db, dataDir: ctx.config.dataDir, model, log: (m) => console.info(m) }));

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.agentConversationId || req.agentExecutionConversationId || req.spareRunId || req.user?.role !== 'owner') {
      res.status(403).json({ ok: false, error: 'Calls are for the owner, signed in directly.' }); return;
    }
    next();
  });
  const handle = (run: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
    void (async () => { const body = await run(req, res); if (!res.headersSent) res.json(body); })().catch((error: Error) => {
      if (!(error instanceof Refusal)) console.warn(`[call-hud] ${req.method} failed: ${error.message}`);
      res.status(error instanceof Refusal ? error.status : 500).json({ ok: false, error: error instanceof Refusal ? error.message : 'That did not work. Try again.' });
    });
  };
  const place = (projectId: unknown) => {
    const found = typeof projectId === 'string' ? projectPlace(db, ctx.config.dataDir, projectId) : null;
    if (!found) throw new Refusal(404, 'Workspace not found.');
    return found;
  };
  const contactIn = (projectId: string, contactId: unknown): ContactRow | null => {
    if (contactId === null || contactId === undefined || contactId === '') return null;
    const row = typeof contactId === 'string' ? contactRow(db, contactId) : undefined;
    if (row?.project_id !== projectId) throw new Refusal(404, 'Contact not found in this workspace.');
    return row;
  };
  const phoneOrNull = (value: string | null | undefined) => {
    if (!value) return null;
    const phone = normalizeUsPhone(value);
    if (!phone) throw new Refusal(400, BAD_NUMBER);
    return phone;
  };
  const ownCall = (req: Request): HudCallRow => {
    const row = hudCall(db, String(req.params.id));
    if (row?.user_id !== req.user!.id) throw new Refusal(404, 'Call not found.');
    return row;
  };
  const view = (id: string) => hudCallView(db, hudCall(db, id)!);

  router.get('/workspaces', handle((): HudWorkspace[] => (db.prepare('SELECT id,name,slug FROM projects ORDER BY sort_order,name').all() as Omit<HudWorkspace, 'businessOnly'>[])
    .map((p) => ({ ...p, businessOnly: p.slug === BUSINESS_ONLY_SLUG }))));

  router.get('/contacts', handle((req) => (db.prepare('SELECT * FROM contacts WHERE project_id=? ORDER BY account_name,name,id').all(place(req.query.project).id) as ContactRow[]).map(contactView)));
  router.post('/contacts', handle((req, res) => {
    const body = contactInputSchema.safeParse(req.body);
    if (!body.success) throw new Refusal(400, 'A workspace and a name are required.');
    const c = body.data, id = crypto.randomUUID(), at = Date.now();
    place(c.projectId);
    db.prepare('INSERT INTO contacts(id,project_id,account_name,name,phone,notes,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?)').run(id, c.projectId, c.accountName, c.name, phoneOrNull(c.phone), c.notes, at, at);
    res.status(201);
    return contactView(contactRow(db, id)!);
  }));
  router.patch('/contacts/:id', handle((req) => {
    const row = contactRow(db, String(req.params.id));
    if (!row) throw new Refusal(404, 'Contact not found.');
    const { id: _id, ...current } = contactView(row);
    const sent = (req.body ?? {}) as Record<string, unknown>;
    if ('projectId' in sent && sent.projectId !== row.project_id) throw new Refusal(400, 'A contact stays in its workspace.');
    const body = contactInputSchema.safeParse({ ...current, ...sent });
    if (!body.success) throw new Refusal(400, 'Those contact details are not valid.');
    const c = body.data;
    db.prepare('UPDATE contacts SET account_name=?,name=?,phone=?,notes=?,updated_ms=? WHERE id=?').run(c.accountName, c.name, phoneOrNull(c.phone), c.notes, Date.now(), row.id);
    return contactView(contactRow(db, row.id)!);
  }));
  router.delete('/contacts/:id', handle((req) => {
    const id = String(req.params.id);
    db.transaction(() => {
      if (!db.prepare('DELETE FROM contacts WHERE id=?').run(id).changes) throw new Refusal(404, 'Contact not found.');
      db.prepare('DELETE FROM hud_packs WHERE contact_id=?').run(id);
    })();
    return { ok: true };
  }));

  router.get('/pack', handle((req) => { const p = place(req.query.project); return packs().status(p.id, contactIn(p.id, req.query.contact)?.id ?? null); }));
  router.post('/pack/refresh', handle((req, res) => {
    const p = place(req.body?.projectId);
    const contact = contactIn(p.id, req.body?.contactId)?.id ?? null;
    void packs().refresh(p.id, contact, req.user!.id);
    res.status(202);
    return packs().status(p.id, contact);
  }));

  router.post('/calls', handle(async (req, res) => {
    const body = startCallSchema.safeParse(req.body);
    if (!body.success) throw new Refusal(400, 'Those call details are not valid.');
    const c = body.data, user = req.user!;
    const contact = contactIn(place(c.projectId).id, c.contactId);
    const toPhone = normalizeUsPhone(c.toPhone || contact?.phone || '');
    if (!toPhone) throw new Refusal(400, BAD_NUMBER);
    const line = ctx.doppler.get('TWILIO_VOICE_FROM_NUMBER');
    if (toPhone === OWNER_CELL) throw new Refusal(400, 'That is your own cell. Enter the other person’s number.');
    if (toPhone === line) throw new Refusal(400, 'That is the Veneer phone line. Enter the other person’s number.');
    if (!line || !['TWILIO_VOICE_ACCOUNT_SID', 'TWILIO_VOICE_API_KEY_SID', 'TWILIO_VOICE_API_KEY_SECRET'].every((n) => ctx.doppler.get(n))) throw new Refusal(503, 'Phone calling is not set up.');
    if (c.transcribe && !effectiveApiKey('soniox', ctx.secrets, ctx.config, ctx.doppler).value) throw new Refusal(503, 'Transcription is not set up. Turn it off to place the call without it.');
    const id = crypto.randomUUID();
    db.transaction(() => {
      if (db.prepare(`SELECT 1 FROM hud_calls WHERE user_id=? AND ${LIVE}`).get(user.id)) throw new Refusal(409, 'You already have a call open. End it first.');
      if (ctx.liveVoice?.status(user.id) || phoneBusy(db, user.id, OWNER_CELL)) throw new Refusal(409, 'Your phone is in use by another Veneer call.');
      db.prepare("INSERT INTO hud_calls(id,user_id,project_id,contact_id,to_name,to_phone,disclosure,transcribe,state,transcription,created_ms) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)")
        .run(id, user.id, c.projectId, contact?.id ?? null, c.toName || contact?.name || `Number ending ${toPhone.slice(-4)}`, toPhone, c.disclosure, c.transcribe ? 1 : 0, c.transcribe ? 'waiting' : 'off', Date.now());
    }).immediate();
    const result = await command(ipcPaths.start(id));
    const failure = result.kind === 'down' ? SERVICE_DOWN : result.kind === 'refused' && result.definite ? result.error : null;
    // Only while the row is untouched: once the service has moved it on, the call is the service's.
    if (failure && db.prepare("UPDATE hud_calls SET state='failed',end_reason=?,transcription='off',ended_ms=? WHERE id=? AND state='queued'").run(failure, Date.now(), id).changes) throw new Refusal(result.kind === 'down' ? 503 : 502, failure);
    // Anything unclear stays with the service. Trying again here could ring twice.
    res.status(result.kind === 'ok' ? 201 : 202);
    return view(id);
  }));
  router.get('/calls', handle((req) => {
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 50, 1), 200);
    return (db.prepare('SELECT * FROM hud_calls WHERE user_id=? ORDER BY created_ms DESC,id LIMIT ?').all(req.user!.id, limit) as HudCallRow[]).map((r) => hudCallView(db, r));
  }));
  router.get('/calls/active', handle((req, res) => {
    const row = db.prepare(`SELECT * FROM hud_calls WHERE user_id=? AND ${LIVE}`).get(req.user!.id) as HudCallRow | undefined;
    res.json(row ? hudCallView(db, row) : null);
  }));
  router.get('/calls/:id', handle((req) => {
    const row = ownCall(req);
    return { call: hudCallView(db, row), segments: hudSegments(db, row.id), hits: hudCardHits(db, row.id), pack: packs().read(row.project_id, row.contact_id) ?? (row.contact_id ? packs().read(row.project_id, null) : null) };
  }));
  for (const action of ['connect', 'stop', 'hangup'] as const) {
    router.post(`/calls/:id/${action}`, handle(async (req) => {
      const row = ownCall(req);
      if (!HUD_LIVE_STATES.includes(row.state)) throw new Refusal(409, 'That call has already ended.');
      const result = await command(ipcPaths[action](row.id));
      if (result.kind === 'refused') throw new Refusal(result.definite ? 409 : 502, result.error);
      if (result.kind !== 'ok') throw new Refusal(503, action === 'hangup' ? 'The call service did not answer. Hang up on your phone.' : 'The call service did not answer.');
      return view(row.id);
    }));
  }
  router.post('/calls/:id/purge', handle((req) => {
    const row = ownCall(req);
    if (HUD_LIVE_STATES.includes(row.state) && row.transcription !== 'stopped') throw new Refusal(409, 'Stop the transcript or end the call first.');
    // The file first: if it cannot be removed, nothing is reported as deleted.
    if (row.notes_path) removeNotesFile(row.notes_path, row.id);
    db.transaction(() => {
      db.prepare('DELETE FROM hud_call_segments WHERE call_id=?').run(row.id);
      db.prepare('DELETE FROM hud_card_hits WHERE call_id=?').run(row.id);
      unindexCall(db, row.id);
      db.prepare("UPDATE hud_calls SET notes_state='none',notes_path=NULL,notes_json=NULL,notes_conversation_id=NULL,notes_error=NULL WHERE id=?").run(row.id);
      if (row.notes_path) packs().forget(row.project_id, row.notes_path);
    })();
    return view(row.id);
  }));

  router.post('/search', handle(async (req) => {
    const body = searchSchema.safeParse(req.body);
    if (!body.success) throw new Refusal(400, 'Type something to search for.');
    const p = place(body.data.projectId), contact = contactIn(p.id, body.data.contactId);
    const cards = searchCards(packs().cards(p.id, contact?.id ?? null), body.data.q);
    const results = (await searchChats(ctx, req.user!, p, body.data.q)).map(({ id: _id, ...hit }) => hit);
    return { cards, results };
  }));
  router.post('/ask', handle(async (req) => {
    const body = askSchema.safeParse(req.body);
    if (!body.success) throw new Refusal(400, 'Type a question.');
    const p = place(body.data.projectId), contact = contactIn(p.id, body.data.contactId);
    const call = body.data.callId ? hudCall(db, body.data.callId) : undefined;
    if (body.data.callId && (call?.user_id !== req.user!.id || call.project_id !== p.id)) throw new Refusal(404, 'Call not found.');
    const callSoFar = call ? transcriptText(hudSegments(db, call.id).slice(-30), 'Owner', 'Other person').slice(-4000) : null;
    try { return await answerQuestion(ctx, req.user!, model, { place: p, cards: packs().cards(p.id, contact?.id ?? null), question: body.data.q, callSoFar }); }
    catch (error) { console.warn(`[call-hud] ask failed: ${(error as Error).message}`); throw new Refusal(502, 'No answer right now. Use search instead.'); }
  }));
  return router;
}
