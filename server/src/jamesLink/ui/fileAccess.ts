import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../../context.js';
import { loginHome, serviceHome } from '../../homes.js';
import type { SecretScrubber } from './scrub.js';

/**
 * What James may touch on this Mac's disk. An allowlist: project folders, the
 * home folders a person keeps documents in, and Veneer's upload and workspace
 * folders. Inside those, secret-looking names, hidden files and folders,
 * databases and key files are refused, and files whose text holds a secret
 * value are refused when opened. Every check runs on the path as given and on
 * the real path behind any symlink.
 *
 * Changing files is narrower still: plain documents only, never Veneer's own
 * source, because a script, setting or hook written here would run on the Mac.
 */

export interface FileAccess {
  /** Why James may not read this absolute path (or see it in a list), or null. */
  readable(abs: string): string | null;
  /** readable(), plus a look inside the file for secret values. */
  openable(abs: string): Promise<string | null>;
  /** Why James may not create or change this file, or null. */
  writable(abs: string): string | null;
  /** Why James may not create this folder, or null. */
  folder(abs: string): string | null;
  /** Why James may not rename one path to another, or null. */
  rename(from: string, to: string): string | null;
  /** Why James may not delete this path, or null. */
  deletable(abs: string): string | null;
}

const HOME_FOLDERS = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Public'];
const DATA_FOLDERS = ['workspaces', 'uploads', 'room-files', 'media', 'page-thumbnails', 'files', 'desktop-downloads'];
/** ERVP's large outputs live on the external drive behind symlinks (build #1060). */
const RELOCATED = ['/Volumes/VeneerData/Veneer/ervp-out'];

const DOCUMENT = /\.(?:md|markdown|txt|text|csv|tsv|rtf|log|srt|vtt|ics|vcf|html?|svg)$/;
/** Text files that installers, build tools and agents act on. */
const ACTED_ON = /^(?:(?:requirements|constraints)[^/]*\.txt|cmakelists\.txt|skill\.md)$/;
const SECRET_EXT = /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx?|keychain(?:-db)?|ppk|asc|gpg|ovpn|mobileconfig|env|sqlite3?|db|sqlite3?-(?:wal|shm|journal)|db-(?:wal|shm|journal)|har|cookies?)(?:\.[\w-]+)?$/;
const SECRET_NAME = /(?:^|[^a-z])(?:secrets?|credentials?|creds|passwords?|passwd|passphrases?|private[-_ ]?keys?|api[-_ ]?keys?|(?:access|auth|refresh|bearer|oauth|session|api|bot)[-_ ]?tokens?|tokens?|totp|2fa|recovery[-_ ]?codes?|keychain|vault|service[-_ ]?account|client[-_ ]secret|id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys|known_hosts|cookies|env)(?:[^a-z]|$)/;
const PLAIN_MEDIA = /\.(?:png|jpe?g|gif|webp|heic|avif|bmp|tiff?|mp4|mov|m4v|webm|mp3|m4a|wav|aac|woff2?|ttf|otf|psd|ai)$/;
const SCAN_BYTES = 16 * 1024 * 1024;
const WALK_LIMIT = 5_000;

const lower = (value: string) => value.normalize('NFC').toLowerCase();
const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real path, resolving the deepest part that exists. */
export function realOf(abs: string): string {
  const rest: string[] = [];
  let current = path.resolve(abs);
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...rest); } catch (err) {
      // A dangling or looping link is not a missing path: whatever is written through it lands elsewhere.
      try { if (fs.lstatSync(current).isSymbolicLink()) return '\0unresolved'; } catch { /* nothing there */ }
      if ((err as NodeJS.ErrnoException).code === 'EACCES') return '\0unresolved';
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(abs);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function createFileAccess(ctx: Pick<AppContext, 'db' | 'config'>, scrubber: SecretScrubber, homes = { login: loginHome(), service: serviceHome() }): FileAccess {
  const { db } = ctx;
  const dataDir = path.resolve(ctx.config.dataDir);
  const source = ctx.config.sourceDir ? path.resolve(ctx.config.sourceDir) : null;

  const both = (p: string) => [...new Set([path.resolve(p), realOf(p)])].map(lower);
  const projectRoots = () => (db.prepare('SELECT slug, root_dir FROM projects').all() as { slug: string; root_dir: string | null }[])
    .map((p) => p.root_dir ?? path.join(dataDir, 'workspaces', 'projects', p.slug));
  const homeRoot = lower(path.resolve(homes.login));
  const roots = () => {
    const wide = [...both(homes.login), ...both(homes.service), ...both(dataDir), path.sep];
    return [
      ...projectRoots(), ...HOME_FOLDERS.map((f) => path.join(homes.login, f)), ...DATA_FOLDERS.map((f) => path.join(dataDir, f)), ...RELOCATED, ...(source ? [source] : []),
      // A project pointed at a whole home, data folder or the disk does not open those up.
    ].flatMap(both).filter((r) => !wide.some((w) => inside(r, w)));
  };
  const never = [
    path.join(homes.login, 'Library'), homes.service, path.join(homes.login, '.config'),
    '/Library', '/System', '/etc', '/private/etc', '/usr', '/bin', '/sbin', '/opt',
  ].flatMap(both);
  /** Folders whose move or removal would break or redirect what runs here. */
  const anchors = () => [homes.login, homes.service, dataDir, ...(source ? [source] : []), ...projectRoots(), ...HOME_FOLDERS.map((f) => path.join(homes.login, f)), ...DATA_FOLDERS.map((f) => path.join(dataDir, f))].flatMap(both);

  function nameRefusal(rel: string): string | null {
    for (const part of rel.split(path.sep).filter(Boolean)) {
      if (part.startsWith('.')) return 'hidden files and folders are off limits';
      if (SECRET_EXT.test(part)) return 'key, database and env files are off limits';
      // Split camelCase before lowercasing is impossible here; the file's text is checked when it is opened.
      if (SECRET_NAME.test(part)) return 'the name says it can hold secrets';
    }
    return null;
  }

  function place(abs: string): string | null {
    if (abs.includes('\0')) return 'the path is not valid';
    const forms = [path.resolve(abs), realOf(abs)];
    if (forms.some((f) => f.includes('\0'))) return 'the path goes through a link that cannot be followed safely';
    const allowed = roots();
    for (const form of forms) {
      const p = lower(form);
      const root = allowed.filter((r) => inside(r, p)).sort((a, b) => b.length - a.length)[0];
      if (!root) return p === homeRoot ? 'open a folder inside it instead' : 'it is outside the project, document and upload folders James may use';
      if (never.some((n) => inside(n, p) && !allowed.some((r) => inside(n, r) && inside(r, p)))) return 'it is a system or settings folder';
      // Names are checked below the widest allowed root, so a nested project cannot launder a folder name above it.
      const widest = allowed.filter((r) => inside(r, p)).sort((a, b) => a.length - b.length)[0]!;
      const refused = nameRefusal(p.slice(widest.length));
      if (refused) return refused;
    }
    return null;
  }

  function change(abs: string): string | null {
    const refused = place(abs);
    if (refused) return refused;
    for (const p of both(abs)) if (source && both(source).some((s) => inside(s, p))) return 'Veneer\'s own source and build output cannot be changed';
    return null;
  }

  function document(abs: string): string | null {
    for (const p of both(abs)) if (!DOCUMENT.test(p)) return 'only documents can be written (md, txt, csv, tsv, rtf, html, svg, log, srt, vtt, ics, vcf); scripts, settings and code run on this Mac';
    if (both(abs).some((p) => ACTED_ON.test(path.basename(p)))) return 'installers and agents act on that file';
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.mode & 0o111) return 'the file is executable';
      if (st.isFile() && st.nlink > 1) return 'the file has another name elsewhere on the disk';
    } catch { /* new file */ }
    return null;
  }

  /** A folder may move or go only when nothing in it is refused or could run. */
  function plainTree(dir: string): string | null {
    const queue = [dir];
    let seen = 0;
    while (queue.length) {
      const current = queue.pop()!;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return 'the folder cannot be read'; }
      for (const entry of entries) {
        if (++seen > WALK_LIMIT) return 'the folder is too large to check';
        const full = path.join(current, entry.name);
        if (entry.name === '.DS_Store') continue;
        const refused = place(full);
        if (refused) return `${entry.name}: ${refused}`;
        if (entry.isSymbolicLink()) return `${entry.name} is a link`;
        if (entry.isDirectory()) queue.push(full);
        else if (!DOCUMENT.test(lower(entry.name)) && !PLAIN_MEDIA.test(lower(entry.name)) && !/\.pdf$/i.test(entry.name)) return `${entry.name} is not a document or picture`;
      }
    }
    return null;
  }

  const anchored = (abs: string) => {
    const targets = both(abs);
    return anchors().some((a) => targets.some((t) => inside(t, a))) ? 'that folder holds a project, home or Veneer data' : null;
  };
  const stat = (abs: string) => { try { return fs.lstatSync(abs); } catch { return null; } };

  return {
    readable: place,
    async openable(abs) {
      const refused = place(abs);
      if (refused) return refused;
      let size: number;
      try {
        const st = await fs.promises.stat(abs);
        if (!st.isFile()) return null;
        if (st.nlink > 1) {
          // A hard link has no path back to the original; only its text can say what it is.
          if (PLAIN_MEDIA.test(lower(abs))) return 'the file has another name elsewhere on the disk';
        }
        size = st.size;
      } catch { return null; }
      if (PLAIN_MEDIA.test(lower(abs))) return null;
      if (!await scrubber.ready()) return 'the list of secret values to check against could not be loaded; try again shortly';
      const handle = await fs.promises.open(abs, 'r');
      try {
        const buf = Buffer.alloc(Math.min(size, SCAN_BYTES));
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        const bytes = buf.subarray(0, bytesRead);
        if (bytes.subarray(0, 16).toString('latin1').startsWith('SQLite format 3')) return 'databases are off limits';
        if (size > SCAN_BYTES && !bytes.subarray(0, 8192).includes(0)) return 'the file is too large to check for secrets';
        return scrubber.holdsSecret(bytes.toString('utf8')) ? 'the file holds a password, key or token' : null;
      } finally { await handle.close(); }
    },
    writable: (abs) => change(abs) ?? document(abs),
    folder: (abs) => change(abs),
    rename(from, to) {
      const refused = change(from) ?? change(to) ?? anchored(from);
      if (refused) return refused;
      const st = stat(from);
      if (!st) return null; // the route answers not-found
      if (st.isSymbolicLink()) return 'links cannot be renamed';
      if (st.isDirectory()) return plainTree(from);
      const a = path.extname(lower(from)); const b = path.extname(lower(to));
      if (a === b && (PLAIN_MEDIA.test(lower(from)) || a === '.pdf')) return null;
      return document(from) ?? document(to);
    },
    deletable(abs) {
      const refused = change(abs) ?? anchored(abs);
      return refused ?? (stat(abs)?.isDirectory() ? plainTree(abs) : null);
    },
  };
}
