import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { canViewConversation } from '../conversations/access.js';
import type { ConversationRow, UserRow } from '../db/db.js';
import { resolveThreadId } from '../jamesLink/registry.js';
import type { BriefView, StageBrief, StageDocument, StageFocus, StageImage, StageUpdate, StageView } from './contract.js';
import { DOCUMENT, IMAGE, locate, openChecked, stagePlace, type Relocated, type StageFile, type StagePlace } from './files.js';
import { bestTable, documentLinks, parseMarkdown, type Parsed } from './parse.js';
import { createStageStore, hasPresentation, presentation, type StoredBrief } from './store.js';

/**
 * Builds what the screen shows. James's own fields win; gaps are read from the
 * thread, its files and its cards each time, so new results appear by
 * themselves. Everything is capped, and long work yields between files.
 */

const LIMITS = { documents: 4, documentBytes: 200 * 1024, messages: 20, replies: 12, messageChars: 20_000, links: 60, images: 60, folderDepth: 3, folderEntries: 3_000, catches: 12 };
const STATUS: Record<string, string> = { open: 'Open', waiting_on_james: 'Waiting on James', waiting_on_veneer: 'Veneer is working', done: 'Done', archived: 'Archived' };

/** Narrows a view to what its reader may see; the owner's has none. A refused document is left out before anything is taken from it. */
export interface StageReader { document(abs: string): Promise<boolean>; image(abs: string): boolean }
export interface StageDeps { db: Database.Database; dataDir: string; now?: () => number; relocated?: Relocated }
export type StageService = ReturnType<typeof createStageService>;

interface Source { markdown: string; parsed: Parsed }
interface ReadDocument extends Source { file: StageFile }

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
const iso = (ms: number) => new Date(ms).toISOString();
/** "factory-shortlist.md" -> "Factory shortlist" */
const readable = (file: string) => {
  const name = path.basename(file, path.extname(file)).replace(/[-_]+/g, ' ').trim();
  return name ? name[0]!.toUpperCase() + name.slice(1) : path.basename(file);
};
const plain = (text: string) => text.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

export function createStageService(deps: StageDeps) {
  const { db } = deps;
  const store = createStageStore(db, deps.now);

  /** Parsed text by file version or message, so a reload does not parse again. */
  const cache = new Map<string, Source>();
  const parsed = (key: string, read: () => string): Source => {
    const hit = cache.get(key);
    const source = hit ?? { markdown: read(), parsed: { tables: [], catches: [], images: [] } };
    if (!hit) source.parsed = parseMarkdown(source.markdown);
    cache.delete(key);
    cache.set(key, source);
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    return source;
  };

  const placeOf = (projectId: string | null) => stagePlace(db, deps.dataDir, projectId, deps.relocated);
  const conversation = (id: string) => db.prepare(
    `SELECT c.title, c.project_id, p.name AS workspace, f.name AS folder, t.status, strftime('%Y-%m-%dT%H:%M:%fZ', c.last_active_at) AS at
       FROM conversations c LEFT JOIN projects p ON p.id = c.project_id LEFT JOIN project_folders f ON f.id = c.folder_id
       LEFT JOIN james_threads t ON t.conversation_id = c.id WHERE c.id = ?`,
  ).get(id) as { title: string | null; project_id: string | null; workspace: string | null; folder: string | null; status: string | null; at: string | null } | undefined;

  /** The chat an id names, when Nick could open it himself: another person's private chat stays private. */
  function resolve(idOrPrefix: string): string | null {
    const id = resolveThreadId(db, idOrPrefix);
    const row = id ? db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow | undefined : undefined;
    const owner = db.prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get() as UserRow | undefined;
    return row && owner && canViewConversation(owner, row, db) ? row.id : null;
  }

  async function readDocument(file: StageFile): Promise<ReadDocument | null> {
    const opened = await openChecked(file);
    if (!opened) return null;
    const { handle, stat } = opened;
    try {
      const key = `file:${file.real}:${stat.mtimeMs}:${stat.size}`;
      if (cache.has(key)) return { file, ...parsed(key, () => '') };
      const buf = Buffer.alloc(Math.min(stat.size, LIMITS.documentBytes));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const bytes = buf.subarray(0, bytesRead);
      if (bytes.includes(0)) return null;
      let text = bytes.toString('utf8');
      if (stat.size > bytesRead) text = `${text.slice(0, text.lastIndexOf('\n') + 1 || undefined)}\n\n*This document is cut here; the file is longer.*\n`;
      return { file, ...parsed(key, () => text) };
    } catch { return null; } finally { await handle.close(); }
  }

  /** Markdown files the thread links to, newest message first and a spec ahead of the rest. */
  async function threadDocuments(id: string, place: StagePlace, reader?: StageReader): Promise<ReadDocument[]> {
    const files = new Map<string, StageFile>();
    const tried = new Set<string>();
    const collect = async (texts: string[]) => {
      for (const link of texts.flatMap(documentLinks)) {
        if (files.size >= LIMITS.documents * 3 || tried.size >= LIMITS.links) return;
        if (tried.has(link)) continue;
        tried.add(link);
        const file = await locate(place, link, DOCUMENT);
        if (file && !files.has(file.real)) files.set(file.real, file);
      }
    };
    await collect((db.prepare('SELECT substr(excerpt, 1, ?) AS excerpt FROM james_thread_messages WHERE conversation_id = ? ORDER BY turn DESC LIMIT ?').all(LIMITS.messageChars, id, LIMITS.messages) as { excerpt: string }[]).map((r) => r.excerpt));
    // Older replies come from the search index, where a path may be masked; one that finds nothing is ignored.
    await collect((db.prepare("SELECT substr(body, 1, ?) AS body FROM bot_search_documents WHERE conversation_id = ? AND kind = 'assistant' ORDER BY at DESC LIMIT ?")
      .all(LIMITS.messageChars, id, LIMITS.replies) as { body: string }[]).map((r) => r.body));
    const spec = (f: StageFile) => (/spec/i.test(path.basename(f.abs)) ? 0 : 1);
    const documents: ReadDocument[] = [];
    for (const file of [...files.values()].sort((a, b) => spec(a) - spec(b)).slice(0, LIMITS.documents)) {
      if (reader && !await reader.document(file.abs)) continue;
      const document = await readDocument(file);
      if (document) documents.push(document);
      await pause();
    }
    return documents;
  }

  function newestReply(id: string): Source | null {
    const row = (db.prepare("SELECT turn AS ref, substr(excerpt, 1, ?) AS body FROM james_thread_messages WHERE conversation_id = ? AND direction = 'from_veneer' ORDER BY turn DESC LIMIT 1").get(LIMITS.messageChars, id)
      ?? db.prepare("SELECT id AS ref, substr(body, 1, ?) AS body FROM bot_search_documents WHERE conversation_id = ? AND kind = 'assistant' ORDER BY at DESC LIMIT 1").get(LIMITS.messageChars, id)) as { ref: string | number; body: string } | undefined;
    return row ? parsed(`message:${id}:${row.ref}:${row.body.length}`, () => row.body) : null;
  }

  const assetUrl = (id: string, file: StageFile) => `/api/stage/asset/${id}?path=${encodeURIComponent(file.rel)}`;
  const remote = (url: string) => (/^https:\/\//i.test(url) ? 'https' as const : /^[a-z][a-z0-9+.-]*:/i.test(url) ? 'other' as const : null);

  /** Pictures the documents show, then the other pictures lying beside them. */
  async function threadImages(id: string, place: StagePlace | null, spec: Source | null, documents: ReadDocument[], reader?: StageReader): Promise<StageImage[]> {
    const images = new Map<string, StageImage>();
    const full = () => images.size >= LIMITS.images;
    const add = (key: string, url: string, src: string, caption: string | null) => {
      if (!images.has(key)) images.set(key, { url, src, caption, supplier: null, price: null });
    };
    const addFile = async (file: StageFile | null, alt: string | null) => {
      if (!file || images.has(file.real)) return;
      // The reader's check is synchronous, so let other requests in between.
      if (reader) { await pause(); if (!reader.image(file.abs)) return; }
      add(file.real, file.rel, assetUrl(id, file), alt || readable(file.abs));
    };
    for (const source of [...(spec ? [{ parsed: spec.parsed, dir: undefined }] : []), ...documents.map((d) => ({ parsed: d.parsed, dir: path.dirname(d.file.abs) }))]) {
      for (const { url, alt } of source.parsed.images.slice(0, LIMITS.images * 2)) {
        if (full()) break;
        const kind = remote(url);
        if (kind === 'https') add(url, url, url, alt);
        else if (!kind && place) await addFile(await locate(place, url, IMAGE, source.dir), alt);
      }
    }
    if (!place) return [...images.values()];
    let entriesLeft = LIMITS.folderEntries;
    // Never the out folder itself: it holds every other project's results too.
    const queue = [...new Set(documents.filter((d) => d.file.depth > 0).map((d) => path.dirname(d.file.abs)))].map((dir) => ({ dir, depth: 0 }));
    const seen = new Set<string>();
    while (queue.length && !full() && entriesLeft > 0) {
      const { dir, depth } = queue.shift()!;
      if (seen.has(dir)) continue;
      seen.add(dir);
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))) {
        if (full() || (entriesLeft -= 1) < 0) break;
        if (entry.name.startsWith('.')) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (depth < LIMITS.folderDepth) queue.push({ dir: abs, depth: depth + 1 }); }
        else if (IMAGE.test(entry.name)) await addFile(await locate(place, abs, IMAGE), null);
      }
    }
    return [...images.values()];
  }

  async function jamesImages(id: string, place: StagePlace | null, sent: NonNullable<StoredBrief['images']>, reader?: StageReader): Promise<StageImage[]> {
    const images: StageImage[] = [];
    for (const { url, caption = null, supplier = null, price = null } of sent) {
      const kind = remote(url);
      const file = !kind && place ? await locate(place, url, IMAGE) : null;
      if (!kind && reader) {
        await pause();
        const abs = file?.abs ?? (path.isAbsolute(url) ? url : place ? path.resolve(place.root, url) : null);
        if (abs && !reader.image(abs)) continue;
      }
      images.push({ url, src: kind === 'https' ? url : file ? assetUrl(id, file) : null, caption: caption || null, supplier: supplier || null, price: price || null });
    }
    return images;
  }

  function openDecision(id: string): string | null {
    const row = db.prepare("SELECT proposal_json FROM bot_decisions WHERE conversation_id = ? AND state = 'needs_input' AND stale_json IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as { proposal_json: string } | undefined;
    if (!row) return null;
    const { question } = JSON.parse(row.proposal_json) as { question?: unknown };
    return typeof question === 'string' && question.trim() ? question.trim() : null;
  }

  async function compose(id: string, reader?: StageReader): Promise<StageBrief | null> {
    const row = conversation(id);
    if (!row) return null;
    const saved = store.brief(id);
    const set: StoredBrief = saved?.stored ?? { auto_load_from_thread: true };
    const auto = set.auto_load_from_thread;
    const place = await placeOf(row.project_id);
    const files = auto && place ? await threadDocuments(id, place, reader) : [];
    const specText = set.spec_markdown?.trim() ? set.spec_markdown : null;
    const spec = specText && auto ? parsed(`spec:${id}:${saved!.updatedMs}:${specText.length}`, () => specText) : null;
    const reply = auto ? newestReply(id) : null;
    // In the order they count: the newest reply, James's spec, then the files.
    const sources = [reply, spec, ...files].filter((s) => s !== null).map((s) => s.parsed);

    const documents: StageDocument[] = [];
    const asset = `/api/stage/asset/${id}?`;
    if (specText) documents.push({ name: 'Spec', path: null, markdown: specText, image_base: place ? `${asset}path=` : null });
    for (const { file, markdown } of files) {
      const name = readable(file.abs);
      const taken = documents.some((d) => d.name === name);
      documents.push({ name: taken ? `${name} (${readable(path.dirname(file.abs))})` : name, path: file.abs, markdown, image_base: `${asset}from=${encodeURIComponent(file.abs)}&path=` });
    }
    const catches = new Map<string, string>();
    for (const text of sources.flatMap((s) => s.catches)) if (!catches.has(plain(text))) catches.set(plain(text), text);
    return {
      thread_id: id,
      title: set.title || row.title || 'Untitled chat',
      workspace: row.workspace,
      folder: row.folder,
      status: set.status !== undefined ? set.status || null : auto && row.status ? STATUS[row.status] ?? null : null,
      open_decision: set.open_decision !== undefined ? set.open_decision || null : auto ? openDecision(id) : null,
      images: set.images ? await jamesImages(id, place, set.images, reader) : auto ? await threadImages(id, place, spec, files, reader) : [],
      table: set.table ?? bestTable(sources.flatMap((s) => s.tables)),
      catches: set.catches ?? [...catches.values()].slice(0, LIMITS.catches),
      documents,
      auto_load_from_thread: auto,
      updated_at: saved ? iso(saved.updatedMs) : row.at ?? iso(0),
    };
  }

  /** Reads nothing from the thread, its files or its cards: only what James sent for the card. */
  async function composeFocus(id: string, saved: { stored: StoredBrief; updatedMs: number } | null, reader?: StageReader): Promise<StageFocus | null> {
    if (!saved) return null;
    const focus = presentation(saved.stored);
    if (!hasPresentation(focus)) return null;
    const place = focus.images?.length ? await placeOf(conversation(id)?.project_id ?? null) : null;
    return {
      thread_id: id,
      title: focus.title ?? null,
      section_label: focus.section_label ?? null,
      status: focus.status ?? null,
      open_decision: focus.open_decision ?? null,
      layout: focus.layout ?? 'auto',
      table: focus.table ?? null,
      body: focus.body ?? null,
      images: focus.images ? await jamesImages(id, place, focus.images, reader) : [],
      updated_at: iso(saved.updatedMs),
    };
  }

  return {
    update: (body: StageUpdate) => { store.update(body, resolve); },
    async view(reader?: StageReader): Promise<StageView> {
      const state = store.state();
      const id = state?.conversation_id ? resolve(state.conversation_id) : null;
      const focus = id ? await composeFocus(id, store.brief(id), reader) : null;
      return {
        ok: true,
        revision: state?.revision ?? 0,
        updated_at: state ? iso(state.updated_ms) : null,
        live_activity: id && state?.live_activity ? { text: state.live_activity, at: iso(state.live_activity_ms ?? state.updated_ms) } : null,
        brief: null,
        focus,
      };
    },
    /** The view as it would be after this update. Saves nothing and tells no screen; `revision` stays the one on the stage. */
    async preview(body: StageUpdate, reader?: StageReader): Promise<StageView> {
      const { id, next, at, activity, activityMs } = store.plan(body, resolve);
      return {
        ok: true, revision: store.state()?.revision ?? 0, updated_at: iso(at),
        live_activity: activity ? { text: activity, at: iso(activityMs ?? at) } : null,
        brief: null, focus: await composeFocus(id, { stored: next, updatedMs: at }, reader),
      };
    },
    async brief(idOrPrefix: string, reader?: StageReader): Promise<BriefView | null> {
      const id = resolve(idOrPrefix);
      const brief = id ? await compose(id, reader) : null;
      return brief ? { ok: true, brief } : null;
    },
    /** A picture for the page: from the project folder, or from beside `from`, which must be a document the stage may show. */
    async asset(idOrPrefix: string, target: string, from?: string): Promise<StageFile | null> {
      const id = resolve(idOrPrefix);
      const place = id ? await placeOf(conversation(id)?.project_id ?? null) : null;
      if (!place) return null;
      if (from === undefined) return locate(place, target, IMAGE);
      const document = path.isAbsolute(from) ? await locate(place, from, DOCUMENT) : null;
      return document ? locate(place, target, IMAGE, path.dirname(document.abs)) : null;
    },
  };
}
