import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { expandUserPath } from '../homes.js';

/**
 * Which files the stage may show: documents and pictures in the out folder of
 * the thread's own project. The path as given and the real path behind every
 * link must both pass; anything else looks like a missing file.
 */

/** ERVP's large outputs live on the external drive behind links in its out folder (RELOCATED in jamesLink/ui/fileAccess.ts). */
export interface Relocated { slug: string; root: string }
const RELOCATED: Relocated = { slug: 'ervp', root: '/Volumes/VeneerData/Veneer/ervp-out' };

export const DOCUMENT = /\.(?:md|markdown)$/i;
/** No svg: it can carry script. */
export const IMAGE = /\.(?:png|jpe?g|webp|gif|avif)$/i;
export const IMAGE_BYTES = 40 * 1024 * 1024;

export interface StagePlace {
  root: string;
  realRoot: string;
  /** Lower-cased roots of other projects inside this one; their files are theirs. */
  others: string[];
  relocated: string | null;
  realOut: Map<string, Promise<string | null>>;
}
export interface StageFile {
  /** Path as reached through the project folder. */
  abs: string;
  real: string;
  /** From the project folder, e.g. out/sweeper/spec.md. */
  rel: string;
  /** Folders between the out folder and the file. */
  depth: number;
}

const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const real = (p: string) => fs.promises.realpath(p).catch(() => null);
const fold = (p: string) => p.normalize('NFC').toLowerCase();
const hidden = (rel: string) => rel.split(path.sep).some((part) => part.startsWith('.'));

export async function stagePlace(db: Database.Database, dataDir: string, projectId: string | null, relocated: Relocated = RELOCATED): Promise<StagePlace | null> {
  if (!projectId) return null;
  const rows = db.prepare('SELECT id, slug, root_dir FROM projects').all() as { id: string; slug: string; root_dir: string | null }[];
  const row = rows.find((r) => r.id === projectId);
  if (!row) return null;
  const rootOf = (r: typeof row) => path.resolve(r.root_dir ?? path.join(dataDir, 'workspaces', 'projects', r.slug));
  const root = rootOf(row);
  const realRoot = await real(root);
  if (!realRoot) return null;
  const mine = [fold(root), fold(realRoot)];
  const found = (await Promise.all(rows.filter((r) => r.id !== row.id).map(async (r) => [rootOf(r), await real(rootOf(r))]))).flat();
  const others = found.filter((r) => r !== null).map(fold).filter((r) => mine.some((m) => r !== m && inside(m, r)));
  return { root, realRoot, others, relocated: row.slug === relocated.slug ? await real(relocated.root) : null, realOut: new Map() };
}

/** The file at one candidate path, when it is allowed and there. */
async function check(place: StagePlace, abs: string, kind: RegExp): Promise<StageFile | null> {
  const rel = path.relative(place.root, abs);
  if (!kind.test(abs) || !inside(place.root, abs) || hidden(rel)) return null;
  const parts = rel.split(path.sep);
  // A shared root such as ~/Projects holds its out folders one level down.
  const at = parts.indexOf('out');
  if ((at !== 0 && at !== 1) || parts.length < at + 2) return null;
  const foreign = (p: string) => place.others.some((o) => inside(o, fold(p)));
  if (foreign(abs)) return null;
  const outDir = path.join(place.root, ...parts.slice(0, at + 1));
  if (!place.realOut.has(outDir)) place.realOut.set(outDir, real(outDir));
  const [realOut, target] = await Promise.all([place.realOut.get(outDir)!, real(abs)]);
  if (!realOut || !target || foreign(target) || !kind.test(target)) return null;
  const base = inside(place.realRoot, realOut) && inside(realOut, target) ? realOut
    : at === 0 && place.relocated && inside(place.relocated, target) ? place.relocated : null;
  if (!base || hidden(path.relative(base, target))) return null;
  const stat = await fs.promises.stat(target).catch(() => null);
  return stat?.isFile() ? { abs, real: target, rel, depth: parts.length - at - 2 } : null;
}

/** Find a file named in a document, a message or a request: beside the document first, then from the project folder. */
export async function locate(place: StagePlace, raw: string, kind: RegExp, fromDir?: string): Promise<StageFile | null> {
  if (!raw || raw.length > 4_096 || raw.includes('\0')) return null;
  const forms = [raw];
  // Markdown writes a space as %20; the decoded form passes the same checks.
  if (raw.includes('%')) try { forms.push(decodeURIComponent(raw)); } catch { /* a plain percent sign */ }
  for (const form of forms) {
    if (form.includes('\0')) continue;
    const target = form.startsWith('~/') ? expandUserPath(form) : form;
    const climbs = target.split(/[\\/]/).includes('..');
    const candidates = path.isAbsolute(target) ? (climbs ? [] : [path.resolve(target)])
      : [...(fromDir ? [path.resolve(fromDir, target)] : []), ...(climbs ? [] : [path.resolve(place.root, target)])];
    for (const abs of candidates) {
      const file = await check(place, abs, kind);
      if (file) return file;
    }
  }
  return null;
}

/** Open the checked real path itself. NOFOLLOW: it was no link a moment ago. NONBLOCK: a pipe must not hang the server. */
export async function openChecked(file: StageFile): Promise<{ handle: fs.promises.FileHandle; stat: fs.Stats } | null> {
  const handle = await fs.promises.open(file.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  const stat = await handle.stat().catch(() => null);
  if (stat?.isFile()) return { handle, stat };
  await handle.close();
  return null;
}

/** The picture type its first bytes say it is, whatever the name says. */
export function imageType(head: Buffer): string | null {
  const ascii = head.toString('latin1');
  if (ascii.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (ascii.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(ascii)) return 'image/gif';
  if (/^RIFF[\s\S]{4}WEBP/.test(ascii)) return 'image/webp';
  if (/^[\s\S]{4}ftyp(?:[\s\S]{4}){0,8}?avi[fs]/.test(ascii)) return 'image/avif';
  return null;
}
