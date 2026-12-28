import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import type { HudNotes, HudSegment } from './contract.js';
import { ensureNotesChat, indexCall } from './finishChat.js';
import { SOURCE_RULE, sourceBlock, type HudModel } from './model.js';
import { unsupportedNumbers } from './packGuard.js';
import { projectPlace } from './sources.js';
import { hudCall, hudSegments, type HudCallRow } from './view.js';

/**
 * After a call: summarize, write the notes file, index it. Only this web process does it, one call
 * at a time, and every write is conditional on notes_state still being 'pending', so a restart
 * repeats a step safely and a purge in the meantime wins.
 */

const TICK_MS = 5_000;
const MODEL_ATTEMPTS = 3;
const FILE_ATTEMPTS = 5;
const RETRY_MS = 30_000;
const CHECK_FIGURE = ' (check: a figure here is not in the transcript)';

const digits = (value: string) => value.replace(/\D/g, '');
/** Phone numbers down to their last four digits. A bare ten-digit run may be a part number, so only the dialed number is hidden there. */
export function hidePhones(text: string, dialed: string): string {
  const last10 = digits(dialed).slice(-10);
  return text.replace(/(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g, (m) => `…${digits(m).slice(-4)}`)
    .replace(/\+?\b\d{10,11}\b/g, (m) => (digits(m).slice(-10) === last10 || m.startsWith('+') ? `…${m.slice(-4)}` : m));
}
const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
export function transcriptText(segments: readonly HudSegment[], owner: string, other: string): string {
  const turns: { speaker: string; startMs: number; text: string }[] = [];
  for (const s of segments) {
    const last = turns.at(-1);
    if (last?.speaker === s.speaker) last.text += ` ${s.text.trim()}`;
    else turns.push({ speaker: s.speaker, startMs: s.startMs, text: s.text.trim() });
  }
  return turns.map((t) => `[${clock(t.startMs)}] ${t.speaker === 'owner' ? owner : other}: ${t.text}`).join('\n\n');
}

const items = { type: 'array', items: { type: 'string' } };
const SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'decisions', 'actions', 'openQuestions'], properties: { summary: { type: 'string' }, decisions: items, openQuestions: items,
  actions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['owner', 'text'], properties: { owner: { type: 'string' }, text: { type: 'string' } } } } } };
export async function writeNotes(model: HudModel, transcript: string, businessOnly: boolean): Promise<HudNotes> {
  const { data } = await model.json({ name: 'call_notes', schema: SCHEMA, maxTokens: 4000, timeoutMs: 120_000,
    system: `You write the notes of a business phone call from its transcript. ${SOURCE_RULE}
Use only what was said. Use plain words. summary: 2 to 5 sentences. decisions: what was agreed. actions: who will do what, with any date given; owner is the speaker's name, or "Unclear". openQuestions: what was left unanswered. Use an empty list when there is nothing. Copy figures exactly as said; the transcript is automatic, so do not correct or guess a figure.${businessOnly ? '\nThis is a health business. Leave out all patient information: names, conditions, treatments, dates and anything else about a patient. Write about the business topics only.' : ''}`,
    user: sourceBlock('transcript', 'Call transcript', null, transcript.slice(0, 400_000)) });
  const raw = (data ?? {}) as Partial<Record<keyof HudNotes, unknown>>;
  const line = (value: unknown) => { const t = typeof value === 'string' ? value.trim() : ''; return t && unsupportedNumbers(t, transcript).length ? t + CHECK_FIGURE : t; };
  const lines = (value: unknown) => (Array.isArray(value) ? value : []).map(line).filter(Boolean);
  const summary = line(raw.summary);
  if (!summary) throw new Error('The model wrote no summary.');
  return { summary, decisions: lines(raw.decisions), openQuestions: lines(raw.openQuestions),
    actions: (Array.isArray(raw.actions) ? raw.actions as { owner?: unknown; text?: unknown }[] : []).map((a) => ({ owner: (typeof a?.owner === 'string' && a.owner.trim()) || 'Unclear', text: line(a?.text) })).filter((a) => a.text) };
}

const slug = (name: string) => name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'call';
/** Every notes file carries this, which is how a file is known to belong to a call. */
export const callMark = (id: string) => `Veneer call ${id}`;
const isOurs = (file: string, id: string) => { try { return fs.readFileSync(file, 'utf8').includes(callMark(id)); } catch { return false; } };
/** Whole file or nothing, and never over an existing one. */
function createFile(file: string, body: string): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try { fs.writeFileSync(temp, body, { mode: 0o600 }); fs.linkSync(temp, file); } finally { fs.rmSync(temp, { force: true }); }
}
/** Deletes this call's file. Throws when the folder is out of reach, since the file may still be there. */
export function removeNotesFile(file: string, callId: string): void {
  if (!fs.existsSync(path.dirname(file))) throw new Error('The notes folder is not available.');
  if (isOurs(file, callId)) fs.unlinkSync(file);
}

const bullets = (list: readonly string[]) => (list.length ? list.map((x) => `- ${x.replace(/\s+/g, ' ')}`).join('\n') : 'None.');
function render(call: HudCallRow, notes: HudNotes | null, error: string | null, transcript: string | null, projectName: string): string {
  const started = new Date(call.connected_ms ?? call.created_ms);
  const minutes = call.connected_ms && call.ended_ms ? `${Math.max(1, Math.round((call.ended_ms - call.connected_ms) / 60_000))} min` : 'not connected';
  return hidePhones([
    `# Call with ${call.to_name}`, `${projectName} · ${started.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' })} · ${minutes} · number ending ${call.to_phone.slice(-4)}`,
    ...(notes ? [`## Summary\n${notes.summary}`, `## Decisions\n${bullets(notes.decisions)}`, `## Action items\n${bullets(notes.actions.map((a) => `${a.owner}: ${a.text}`))}`, `## Open questions\n${bullets(notes.openQuestions)}`]
      : [`## Summary\nNo summary: ${error ?? 'it could not be written'}`]),
    ...(transcript === null ? [] : [`## Transcript\nAutomatic, so check names and figures.\n\n${transcript}`]),
  ].join('\n\n'), call.to_phone) + (transcript === null ? '\n' : `\n\n---\n${callMark(call.id)}\n`);
}

const pad = (n: number) => String(n).padStart(2, '0');
/** The path is saved before the file is written, so a retry after a crash finds its own file instead of making a second. */
function reservePath(ctx: AppContext, call: HudCallRow, dir: string): string | null {
  if (call.notes_path && (!fs.existsSync(call.notes_path) || isOurs(call.notes_path, call.id))) return call.notes_path;
  const at = new Date(call.connected_ms ?? call.created_ms);
  const base = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}-${slug(call.to_name)}`;
  let file = path.join(dir, `${base}.md`);
  for (let n = 2; fs.existsSync(file) && !isOurs(file, call.id); n += 1) file = path.join(dir, `${base}-${n}.md`);
  return ctx.db.prepare("UPDATE hud_calls SET notes_path=? WHERE id=? AND notes_state='pending'").run(file, call.id).changes ? file : null;
}

function fileNotes(ctx: AppContext, id: string, error: string | null): void {
  const call = hudCall(ctx.db, id);
  if (call?.notes_state !== 'pending') return;
  const place = projectPlace(ctx.db, ctx.config.dataDir, call.project_id);
  if (!place) return;
  // A missing parent means the drive is not mounted; do not create a stand-in folder.
  if (place.root !== path.join(ctx.config.dataDir, 'workspaces', 'projects', place.slug) && !fs.existsSync(place.root)) throw new Error('The project folder is not available.');
  const segments = hudSegments(ctx.db, id);
  const owner = (ctx.db.prepare('SELECT display_name FROM users WHERE id=?').get(call.user_id) as { display_name: string }).display_name;
  const notes = call.notes_json ? (JSON.parse(call.notes_json) as HudNotes) : null;
  const transcript = transcriptText(segments, owner, call.to_name);
  fs.mkdirSync(place.callsDir, { recursive: true });
  const file = reservePath(ctx, call, place.callsDir);
  if (!file) return;
  if (!fs.existsSync(file)) createFile(file, render(call, notes, error, transcript, place.name));
  ctx.db.transaction(() => {
    const chat = ensureNotesChat(ctx.db, call.project_id, call.user_id);
    // Raw words of a health business call stay in the file and the call page, out of the wider search.
    indexCall(ctx, chat, id, render(call, notes, error, place.businessOnly ? null : transcript, place.name), call.connected_ms ?? call.created_ms);
    ctx.db.prepare("UPDATE hud_calls SET notes_state='saved',notes_conversation_id=?,notes_error=? WHERE id=? AND notes_state='pending'").run(chat, error, id);
  })();
}

export interface CallFinisher { tick(): Promise<void>; stop(): void }
export function createCallFinisher(ctx: AppContext, model: HudModel, now = Date.now): CallFinisher {
  const tries = new Map<string, { model: number; file: number; at: number }>();
  let busy = false;
  const finish = async (id: string) => {
    const call = hudCall(ctx.db, id)!;
    const segments = hudSegments(ctx.db, id);
    if (!segments.length) { ctx.db.prepare("UPDATE hud_calls SET notes_state='none' WHERE id=? AND notes_state='pending'").run(id); return; }
    const tried = tries.get(id) ?? { model: 0, file: 0, at: 0 };
    tries.set(id, tried);
    let error: string | null = null;
    if (!call.notes_json) {
      if (tried.model < MODEL_ATTEMPTS) {
        try {
          const owner = (ctx.db.prepare('SELECT display_name FROM users WHERE id=?').get(call.user_id) as { display_name: string }).display_name;
          const place = projectPlace(ctx.db, ctx.config.dataDir, call.project_id);
          const notes = await writeNotes(model, transcriptText(segments, owner, call.to_name), place?.businessOnly ?? false);
          // Saved at once, so a failing folder does not buy the summary again.
          ctx.db.prepare("UPDATE hud_calls SET notes_json=? WHERE id=? AND notes_state='pending'").run(hidePhones(JSON.stringify(notes), call.to_phone), id);
        } catch (e) {
          tried.model += 1; tried.at = now() + RETRY_MS * tried.model;
          console.warn(`[call-hud] summary attempt ${tried.model} failed: ${(e as Error).message}`);
          if (tried.model < MODEL_ATTEMPTS) return;
        }
      }
      if (tried.model >= MODEL_ATTEMPTS) error = 'The summary could not be written. The transcript is saved.';
    }
    try { fileNotes(ctx, id, error); tries.delete(id); }
    catch (e) {
      tried.file += 1; tried.at = now() + RETRY_MS * tried.file;
      console.warn(`[call-hud] saving notes attempt ${tried.file} failed: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      if (tried.file < FILE_ATTEMPTS) return;
      ctx.db.prepare("UPDATE hud_calls SET notes_state='failed',notes_error=? WHERE id=? AND notes_state='pending'").run('The notes file could not be saved. The transcript is still on the call page.', id);
      tries.delete(id);
    }
  };
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const due = (ctx.db.prepare("SELECT id FROM hud_calls WHERE notes_state='pending' AND state IN ('ended','failed') ORDER BY ended_ms,id LIMIT 20").all() as { id: string }[]).find((c) => (tries.get(c.id)?.at ?? 0) <= now());
      if (due) await finish(due.id);
    } catch (e) { console.warn(`[call-hud] finish pass failed; retrying: ${(e as Error).message}`); }
    finally { busy = false; }
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  return { tick, stop: () => clearInterval(timer) };
}
