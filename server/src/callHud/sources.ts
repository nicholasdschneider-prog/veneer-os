import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { sanitizeMemoryText } from '../memory/capture.js';
import { words } from './matcher.js';
import type { SourceDoc } from './packGuard.js';

/** What a workspace's cards may be made from. Reads only; nothing here calls a model. */

/** Calls here are business topics only, so nothing that could hold patient information is read. */
export const BUSINESS_ONLY_SLUG = 'mp-health';

export interface ProjectPlace {
  id: string; name: string; slug: string; root: string; businessOnly: boolean;
  /** The folder also holds another project, so only this project's own two subfolders are its own. */
  shared: boolean; callsDir: string; cardsDir: string;
}
interface ProjectRow { id: string; name: string; slug: string; root_dir: string | null }
const rootOf = (row: ProjectRow, dataDir: string) => path.resolve(row.root_dir ?? path.join(dataDir, 'workspaces', 'projects', row.slug));
const real = (dir: string) => { try { return fs.realpathSync.native(dir); } catch { return dir; } };
const contains = (parent: string, child: string) => { const rel = path.relative(parent, child); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };

export function projectPlace(db: Database.Database, dataDir: string, projectId: string): ProjectPlace | null {
  const rows = db.prepare('SELECT id,name,slug,root_dir FROM projects').all() as ProjectRow[];
  const row = rows.find((r) => r.id === projectId);
  if (!row) return null;
  const root = rootOf(row, dataDir);
  const at = real(root);
  const shared = rows.some((r) => r.id !== row.id && contains(at, real(rootOf(r, dataDir))));
  const own = shared ? [path.basename(row.slug)] : [];
  return { id: row.id, name: row.name, slug: row.slug, root, shared, businessOnly: row.slug === BUSINESS_ONLY_SLUG, callsDir: path.join(root, 'calls', ...own), cardsDir: path.join(root, 'hud-cards', ...own) };
}

export interface ContactRow { id: string; project_id: string; account_name: string; name: string; phone: string | null; notes: string; updated_ms: number }
export const contactRow = (db: Database.Database, id: string) => db.prepare('SELECT * FROM contacts WHERE id=?').get(id) as ContactRow | undefined;

/** Words that identify a contact: the person, the account and the longer words of the notes. */
export function focusWords(contact: ContactRow | null): Set<string> {
  if (!contact) return new Set();
  return new Set([...words(`${contact.name} ${contact.account_name}`).filter((w) => w.length > 2), ...words(contact.notes).filter((w) => w.length > 4)]);
}
export const focusScore = (text: string, focus: ReadonlySet<string>) => (focus.size ? new Set(words(text).filter((w) => focus.has(w))).size : 0);

const LIMITS = { entries: 80_000, fileBytes: 400_000, fileChars: 30_000, csvChars: 8_000, filesPerTopic: 8, fileTopics: 80, chats: 60, messages: 8, botMessages: 3, decisions: 6, messageChars: 6_000 };
const SKIP_DIR = /^(?:\..*|node_modules|dist|build|vendor|coverage|__pycache__|venv|tmp)$/i;
const SKIP_FILE = /^(?:claude|agents|license|licence|changelog)\b|secret|credential|password|passwd|token|totp|private[-_ ]?key/i;

interface FoundFile { file: string; rel: string; mtimeMs: number; size: number }
/** A folder of files or one chat: read, sent to the model and cached on its own, so one failure stays small. */
export interface Topic { key: string; title: string; newestMs: number; stamp: string; read(): Promise<SourceDoc[]> }

/** Credentials out, ordinary product links kept: the redactor takes a long web address for a key. */
export function cleanText(text: string): string {
  const plain = (url: string) => !/[?@]|hook/i.test(url) && url.split(/[/\-_.]/).every((part) => part.length <= 20);
  return text.split(/(https?:\/\/[^\s)\]"'<>|]+)/).map((part, i) => (i % 2 && plain(part) ? part : sanitizeMemoryText(`\u0001${part}\u0001`).replaceAll('\u0001', ''))).join('');
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

async function findFiles(base: string, relTo: string): Promise<FoundFile[]> {
  const found: FoundFile[] = [];
  const queue = [base];
  let seen = 0;
  while (queue.length && seen < LIMITS.entries) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      seen += 1;
      const file = path.join(dir, entry.name);
      // Symbolic links are neither, so a link cannot lead out of the folder.
      if (entry.isDirectory()) { if (!SKIP_DIR.test(entry.name)) queue.push(file); continue; }
      if (!entry.isFile() || entry.name.startsWith('.') || !/\.(?:md|txt|csv)$/i.test(entry.name) || SKIP_FILE.test(entry.name)) continue;
      try {
        const stat = await fs.promises.stat(file);
        if (stat.size && stat.size <= LIMITS.fileBytes) found.push({ file, rel: path.relative(relTo, file), mtimeMs: stat.mtimeMs, size: stat.size });
      } catch { /* removed meanwhile */ }
    }
  }
  return found;
}

async function fileTopics(place: ProjectPlace, focus: ReadonlySet<string>): Promise<Topic[]> {
  const narrow = place.shared || place.businessOnly;
  const files = narrow ? (await Promise.all([place.callsDir, place.cardsDir].map((d) => findFiles(d, place.root)))).flat() : await findFiles(place.root, place.root);
  const groups = new Map<string, FoundFile[]>();
  for (const f of files) {
    // Two folder levels make a subject: "Heritage_Glen/portable-sweeper", with everything below it.
    const key = path.dirname(f.rel).split(path.sep).slice(0, narrow ? 3 : 2).join('/');
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups].map(([key, group]): Topic => {
    const newest = group.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, LIMITS.filesPerTopic);
    return {
      key: `file:${key}`, title: key === '.' ? place.name : key, newestMs: newest[0]!.mtimeMs, stamp: newest.map((f) => `${f.rel}:${f.mtimeMs}:${f.size}`).join('|'),
      read: async () => (await Promise.all(newest.map(async (f): Promise<SourceDoc | null> => {
        try {
          const text = (await fs.promises.readFile(f.file, 'utf8')).slice(0, f.file.toLowerCase().endsWith('.csv') ? LIMITS.csvChars : LIMITS.fileChars);
          return { type: 'file', label: f.rel, ref: f.file, date: new Date(f.mtimeMs).toISOString(), text: cleanText(text) };
        } catch { return null; }
      }))).filter((d) => d !== null),
    };
  }).sort((a, b) => focusScore(b.title, focus) - focusScore(a.title, focus) || b.newestMs - a.newestMs).slice(0, LIMITS.fileTopics);
}

/** Open chats a person works in: not lanes, room workers, side chats or automation runs. The partial index holds only unarchived chats. */
const CHATS = `SELECT c.id,c.title,c.last_active_at AS at,EXISTS(SELECT 1 FROM bot_registrations b WHERE b.conversation_id=c.id) AS bot FROM conversations c INDEXED BY idx_conversations_open_list
  WHERE c.archived=0 AND c.side_chat_of IS NULL AND c.channel='web' AND c.project_id=? AND (c.visibility='team' OR c.user_id=?) AND c.id<>?
  AND NOT EXISTS(SELECT 1 FROM coordination_lanes l WHERE l.conversation_id=c.id) AND NOT EXISTS(SELECT 1 FROM team_room_workers w WHERE w.conversation_id=c.id)
  ORDER BY c.last_active_at DESC LIMIT 400`;
const DOCS = 'SELECT href,at,substr(body,1,?) AS body FROM bot_search_documents WHERE conversation_id=? AND kind=? ORDER BY at DESC LIMIT ?';
interface DocRow { href: string; at: string; body: string }

function chatTopics(db: Database.Database, place: ProjectPlace, userId: number, notesChat: string, focus: ReadonlySet<string>): Topic[] {
  if (place.businessOnly) return [];
  const rows = db.prepare(CHATS).all(place.id, userId, notesChat) as { id: string; title: string | null; at: string; bot: number }[];
  return rows.map((chat): Topic => {
    const title = chat.title ?? 'Untitled chat';
    // A bot's own chat is mostly routine reports; its decisions matter more than its latest messages.
    const messages = chat.bot ? LIMITS.botMessages : LIMITS.messages;
    return {
      key: `chat:${chat.id}`, title, newestMs: Date.parse(`${chat.at.replace(' ', 'T')}Z`) || 0, stamp: chat.at,
      read: async () => {
        const docs: SourceDoc[] = [];
        for (const [kind, count] of [['assistant', messages], ['user', messages], ['decision', LIMITS.decisions]] as const) {
          for (const d of db.prepare(DOCS).all(LIMITS.messageChars, chat.id, kind, count) as DocRow[]) {
            if (d.body.trim().length < 40 || docs.some((x) => x.text === d.body)) continue;
            docs.push({ type: 'chat', label: kind === 'decision' ? `Decision in ${title}` : title, ref: d.href, date: d.at, text: d.body });
          }
          await pause();
        }
        return docs;
      },
    };
  }).sort((a, b) => focusScore(b.title, focus) - focusScore(a.title, focus) || b.newestMs - a.newestMs).slice(0, LIMITS.chats);
}

/** Everything the cards for this workspace (and contact) may be built from, most relevant first. */
export async function collectTopics(db: Database.Database, place: ProjectPlace, userId: number, notesChat: string, contact: ContactRow | null): Promise<Topic[]> {
  const focus = focusWords(contact);
  const topics = [...(await fileTopics(place, focus)), ...chatTopics(db, place, userId, notesChat, focus)];
  if (contact?.notes.trim()) {
    const date = new Date(contact.updated_ms).toISOString();
    topics.unshift({ key: `contact:${contact.id}`, title: `Notes on ${contact.name}`, newestMs: contact.updated_ms, stamp: String(contact.updated_ms),
      read: async () => [{ type: 'file', label: `Contact notes: ${contact.name}`, ref: '#/calls', date, text: contact.notes }] });
  }
  return topics;
}
