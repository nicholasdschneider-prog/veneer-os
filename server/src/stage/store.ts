import type Database from 'better-sqlite3';
import type { StageTable, StageUpdate } from './contract.js';
import { emitStageChange } from './events.js';

type StoredImage = { url: string; caption?: string | null; supplier?: string | null; price?: string | null };
/** A focused card. Kept apart from the project page's own fields, so neither changes the other. */
export interface StoredFocus { title?: string; section_label?: string; status?: string; open_decision?: string; body?: string; images?: StoredImage[] }

/** What James set for one thread. A missing key means "use what the thread provides". */
export interface StoredBrief {
  title?: string;
  status?: string;
  open_decision?: string;
  images?: StoredImage[];
  table?: StageTable;
  catches?: string[];
  spec_markdown?: string;
  auto_load_from_thread: boolean;
  /** Present while the thread shows a focused card. */
  focus?: StoredFocus;
}
export interface StageState { conversation_id: string | null; live_activity: string | null; live_activity_ms: number | null; revision: number; updated_ms: number }

export class StageRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly field?: string) { super(message); }
}

const FIELDS = ['title', 'status', 'open_decision', 'images', 'table', 'catches', 'spec_markdown'] as const;

const FOCUS_FIELDS = ['title', 'section_label', 'status', 'open_decision', 'body', 'images'] as const;

/**
 * Whether an update is for a focused card. `focused` is whether one is on the
 * screen now: then card text keeps it focused, also for another thread, so
 * supplier panels never appear by surprise. A thread_id alone is the full page.
 */
function wantsFocus(body: StageUpdate, focused: boolean, sameThread: boolean): boolean {
  const panels = Boolean(body.table?.rows.length || body.catches?.length || body.spec_markdown?.trim());
  const cardOnly = Boolean(body.body || body.section_label);
  const refuse = (why: string, field: string) => { throw new StageRefusal(400, 'invalid_body', `${field}: ${why}`, field); };
  if (body.view === 'full' || (panels && body.view !== 'focus')) {
    if (cardOnly) refuse('only a focused card shows this; leave out table, catches and spec_markdown, and do not send view "full"', body.body ? 'body' : 'section_label');
    return false;
  }
  if (panels) refuse('a focused card does not show table, catches or spec_markdown; put them in body as markdown', body.table?.rows.length ? 'table' : body.catches?.length ? 'catches' : 'spec_markdown');
  if (body.view === 'focus' || cardOnly) return true;
  if ((body.title || body.open_decision) && body.images?.length === 0) return true;
  if (!focused) return false;
  return !body.thread_id || FOCUS_FIELDS.some((field) => body[field] !== undefined) || (sameThread && body.live_activity !== undefined);
}

/** A title starts a new card, so nothing of the last one stays; without one the card up now is changed. */
function nextFocus(body: StageUpdate, current: StoredFocus | undefined): StoredFocus {
  const next: Record<string, unknown> = body.title ? {} : { ...current };
  for (const field of FOCUS_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    if (value === null || value.length === 0) delete next[field];
    else next[field] = value;
  }
  if (!Object.keys(next).length) throw new StageRefusal(400, 'invalid_body', 'A focused card needs at least one of title, status, open_decision, body, section_label or images.', 'view');
  return next;
}

/** Every row as text cells, exactly as many as there are columns. */
export function normalizeTable(table: NonNullable<StageUpdate['table']>): StageTable {
  const { columns } = table;
  const rows = table.rows.map((row, i) => {
    const refuse = (why: string) => { throw new StageRefusal(400, 'invalid_body', `table.rows.${i}: ${why}`, `table.rows.${i}`); };
    if (Array.isArray(row)) {
      if (row.length > columns.length) refuse(`has ${row.length} cells but there are ${columns.length} columns`);
    } else {
      const unknown = Object.keys(row).find((key) => !columns.includes(key));
      if (unknown !== undefined) refuse(`"${unknown.slice(0, 100)}" is not one of the columns`);
    }
    return columns.map((column, c) => String((Array.isArray(row) ? row[c] : Object.hasOwn(row, column) ? row[column] : null) ?? ''));
  });
  return { columns, rows };
}

export function createStageStore(db: Database.Database, now: () => number = Date.now) {
  const state = () => db.prepare('SELECT conversation_id, live_activity, live_activity_ms, revision, updated_ms FROM stage_state WHERE id = 1').get() as StageState | undefined;
  const brief = (id: string) => {
    const row = db.prepare('SELECT brief_json, updated_ms FROM stage_briefs WHERE conversation_id = ?').get(id) as { brief_json: string; updated_ms: number } | undefined;
    return row ? { stored: JSON.parse(row.brief_json) as StoredBrief, updatedMs: row.updated_ms } : null;
  };

  /** `resolve` turns the thread_id James sent into a chat id, or null when there is none. */
  function update(body: StageUpdate, resolve: (id: string) => string | null): string {
    const table = body.table ? normalizeTable(body.table) : body.table;
    const saved = db.transaction(() => {
      const before = state();
      const id = body.thread_id ? resolve(body.thread_id) : before?.conversation_id ?? null;
      if (!id) {
        throw body.thread_id
          ? new StageRefusal(404, 'thread_not_found', 'No thread has that id.')
          : new StageRefusal(400, 'thread_id_required', 'thread_id is required: no project is on the stage yet.', 'thread_id');
      }
      const shown = before?.conversation_id ?? null;
      const stored = brief(id)?.stored;
      const next: Record<string, unknown> = { ...(stored ?? { auto_load_from_thread: true }) };
      const focus = wantsFocus(body, Boolean(shown && (shown === id ? stored : brief(shown)?.stored)?.focus), shown === id);
      if (focus) next.focus = nextFocus(body, shown === id ? stored?.focus : undefined);
      else {
        delete next.focus;
        const sent: Record<string, unknown> = { ...body, table };
        for (const field of FIELDS) {
          if (sent[field] === undefined) continue;
          if (sent[field] === null) delete next[field];
          else next[field] = sent[field];
        }
      }
      if (body.auto_load_from_thread !== undefined) next.auto_load_from_thread = body.auto_load_from_thread;
      const at = now();
      db.prepare(
        `INSERT INTO stage_briefs (conversation_id, brief_json, created_ms, updated_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET brief_json = excluded.brief_json, updated_ms = excluded.updated_ms`,
      ).run(id, JSON.stringify(next), at, at);
      // What James is doing now belongs to the screen: it does not follow him to another project.
      // Nor to a new focused card, which shows only what came with it.
      const newCard = focus && (Boolean(body.title) || !stored?.focus);
      const keep = body.live_activity === undefined && before?.conversation_id === id && !newCard;
      const activity = keep ? before.live_activity : body.live_activity || null;
      const activityMs = keep ? before.live_activity_ms : activity ? at : null;
      const revision = (before?.revision ?? 0) + 1;
      db.prepare(
        `INSERT INTO stage_state (id, conversation_id, live_activity, live_activity_ms, revision, updated_ms) VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET conversation_id = excluded.conversation_id, live_activity = excluded.live_activity,
           live_activity_ms = excluded.live_activity_ms, revision = excluded.revision, updated_ms = excluded.updated_ms`,
      ).run(id, activity, activityMs, revision, at);
      return { id, revision };
    }).immediate();
    emitStageChange(saved.revision, saved.id);
    return saved.id;
  }
  return { state, brief, update };
}
