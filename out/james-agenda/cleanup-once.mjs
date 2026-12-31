// One-time background cleanup (follow-through step 4, Nick approved Dec 31, 2026). Archive only.
// node out/james-agenda/cleanup-once.mjs            archive in batches of 200, ids appended to cleanup-ids.txt
// node out/james-agenda/cleanup-once.mjs --restore  unarchive every id in cleanup-ids.txt
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module';
const root = path.resolve(import.meta.dirname, '../..');
const Database = createRequire(path.join(root, 'server/package.json'))('better-sqlite3');
const { archiveBackgroundChats, cleanupCounts } = await import(path.join(root, 'server/dist/conversations/backgroundCleanup.js'));
const db = new Database(path.join(process.env.HOME, '.local/share/veneer-pro/veneer-pro.db')); db.pragma('busy_timeout = 10000'); db.pragma('foreign_keys = ON');
const file = path.join(import.meta.dirname, 'cleanup-ids.txt'); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.argv.includes('--restore')) {
  const ids = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); const un = db.prepare('UPDATE conversations SET archived = 0 WHERE id = ? AND archived = 1'); let n = 0;
  for (let i = 0; i < ids.length; i += 200) { db.transaction(() => { for (const id of ids.slice(i, i + 200)) n += un.run(id).changes; }).immediate(); await sleep(500); }
  console.log(`restored ${n}`); process.exit(0);
}
console.log('before', JSON.stringify(cleanupCounts(db))); let total = 0; let slow = 0;
for (;;) {
  const t = performance.now(); const ids = archiveBackgroundChats(db); slow = Math.max(slow, performance.now() - t);
  if (!ids.length) break;
  fs.appendFileSync(file, `${ids.join('\n')}\n`); total += ids.length; await sleep(700);
}
console.log(`archived ${total}; slowest batch ${Math.round(slow)} ms; left`, JSON.stringify(cleanupCounts(db)));
