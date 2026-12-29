import type Database from 'better-sqlite3';
import { presentationText } from './html.js';
import type { StageLayout, StageTable, StageUpdate } from './contract.js';
import { emitStageChange } from './events.js';

type StoredImage = { url: string; caption?: string | null; supplier?: string | null; price?: string | null };
/** A focused card. Kept apart from the project page's own fields, so neither changes the other. */
export interface StoredFocus { layout?: StageLayout; table?: StageTable; title?: string; section_label?: string; status?: string; open_decision?: string; body?: string; images?: StoredImage[] }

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

const FOCUS_FIELDS = ['title', 'section_label', 'status', 'open_decision', 'body', 'images', 'layout'] as const;

/** Preserve James's summary on upgrade, never the legacy comparison or research. */
export function presentation(stored?: StoredBrief): StoredFocus {
  return stored?.focus ?? { title: stored?.title, status: stored?.status, open_decision: stored?.open_decision };
}

export function hasPresentation({ layout: _, ...fields }: StoredFocus): boolean {
  return Object.values(fields).some(Boolean);
}

function prepare(body: StageUpdate): StageUpdate {
  const refuse = (field: string, message: string) => { throw new StageRefusal(400, 'invalid_body', message, field); };
  if (body.html !== undefined && body.body !== undefined) refuse('html', 'Send html or body, not both.');
  if (body.view === 'focus' && (body.catches?.length || body.spec_markdown)) refuse(body.catches?.length ? 'catches' : 'spec_markdown', 'This belongs on the project brief.');
  if (body.view === 'full' || body.catches?.length || body.spec_markdown) {
    for (const key of ['body', 'html', 'section_label', 'layout'] as const) {
      if (body[key]) refuse(key, 'Send the presentation separately from the project brief.');
    }
  }
  const raw = body.html !== undefined ? body.html : body.body;
  if (!raw || !(body.html || body.format === 'html' || /<\/?[a-z][^>]*>/i.test(raw))) return { ...body, body: raw };
  const clean = presentationText(raw);
  if (!clean) refuse('body', 'No presentable text remains. Send images separately.');
  return { ...body, body: clean };
}

function nextFocus(body: StageUpdate, current: StoredFocus, table: StageTable | null | undefined): StoredFocus {
  const next: StoredFocus = body.title ? {} : { ...current };
  for (const field of FOCUS_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    if (value === null || value.length === 0) delete next[field];
    else Object.assign(next, { [field]: value });
  }
  if (table !== undefined) {
    if (table) next.table = table;
    else delete next.table;
  }
  if (body.view === 'focus' && !hasPresentation(next)) {
    throw new StageRefusal(400, 'invalid_body', 'Send presentation content.', 'view');
  }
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

  /** What an update would save and show. Writes nothing; `resolve` turns the thread_id James sent into a chat id, or null when there is none. */
  function plan(body: StageUpdate, resolve: (id: string) => string | null) {
    body = prepare(body);
    const table = body.table ? normalizeTable(body.table) : body.table;
    const before = state();
    const id = body.thread_id ? resolve(body.thread_id) : before?.conversation_id ?? null;
    if (!id) {
      throw body.thread_id
        ? new StageRefusal(404, 'thread_not_found', 'No thread has that id.')
        : new StageRefusal(400, 'thread_id_required', 'thread_id is required: no project is on the stage yet.', 'thread_id');
    }
    const stored = brief(id)?.stored;
    const next: StoredBrief = { ...(stored ?? { auto_load_from_thread: true }) };
    next.focus = nextFocus(body, presentation(stored), table);
    if (body.view === 'full' || body.catches !== undefined || body.spec_markdown !== undefined) {
      const sent: Record<string, unknown> = { ...body, table };
      for (const field of FIELDS) {
        if (sent[field] === undefined) continue;
        if (sent[field] === null) delete next[field];
        else Object.assign(next, { [field]: sent[field] });
      }
    }
    if (body.auto_load_from_thread !== undefined) next.auto_load_from_thread = body.auto_load_from_thread;
    const at = now();
    // What James is doing now belongs to the screen: it does not follow him to another project.
    // Nor to a new focused card, which shows only what came with it.
    const newCard = Boolean(body.title);
    const keep = body.live_activity === undefined && before?.conversation_id === id && !newCard;
    const activity = keep ? before.live_activity : body.live_activity || null;
    const activityMs = keep ? before.live_activity_ms : activity ? at : null;
    return { id, next, at, before, activity, activityMs };
  }

  function update(body: StageUpdate, resolve: (id: string) => string | null): string {
    const saved = db.transaction(() => {
      const { id, next, at, before, activity, activityMs } = plan(body, resolve);
      db.prepare(
        `INSERT INTO stage_briefs (conversation_id, brief_json, created_ms, updated_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET brief_json = excluded.brief_json, updated_ms = excluded.updated_ms`,
      ).run(id, JSON.stringify(next), at, at);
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
  return { state, brief, plan, update };
}
