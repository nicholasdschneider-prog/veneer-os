// One-time: give every open real conversation a work record. Reads backfill.json (judged from each chat's last
// exchange, Dec 31, 2026). Skips a chat that already has a record, moved since the reading, or is archived.
// Starts no turn and posts nothing. node out/james-agenda/backfill.mjs [--apply]
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createRequire } from 'node:module';
const root = path.resolve(import.meta.dirname, '../..');
const Database = createRequire(path.join(root, 'server/package.json'))('better-sqlite3');
const { setWork } = await import(path.join(root, 'server/dist/jamesLink/work.js'));
const { setStatus } = await import(path.join(root, 'server/dist/jamesLink/registry.js'));
const db = new Database(process.env.DB ?? path.join(os.homedir(), '.local/share/veneer-pro/veneer-pro.db')); db.pragma('busy_timeout = 10000'); db.pragma('foreign_keys = ON');
const apply = process.argv.includes('--apply'); const READ_AT = process.env.READ_AT ?? '2026-12-31T20:27:00.000Z'; const now = Date.now();
const STATE = { nick: 'waiting_nick', james: 'waiting_james', outside: 'waiting_outside', work: 'working', finished: 'finished' };
const tally = {}; const skipped = [];
for (const [prefix, kind, text, due, question, answer] of JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'backfill.json'), 'utf8'))) {
  const t = db.prepare("SELECT t.*, c.archived, c.title FROM james_threads t JOIN conversations c ON c.id=t.conversation_id WHERE t.conversation_id LIKE ?").all(`${prefix}%`);
  if (t.length !== 1 || !STATE[kind]) { skipped.push(`${prefix}: not found`); continue; }
  const [row] = t; const why = row.archived ? 'archived' : row.work_state ? 'already has a record' : row.last_activity > READ_AT ? 'moved since the reading' : null;
  if (why) { skipped.push(`${prefix} ${row.title}: ${why}`); continue; }
  tally[kind] = (tally[kind] ?? 0) + 1;
  if (!apply) continue;
  setWork(db, row.conversation_id, { work_state: STATE[kind], next_action: kind === 'finished' ? null : text, done_when: kind === 'finished' ? text : null,
    due_at: due ? new Date(`${due}T17:00:00-05:00`).toISOString() : null, work_question: question ?? null, work_answer: answer ?? null }, 'backfill', now);
  // Finished threads James did not start close themselves, as a bot's own mark does.
  if (kind === 'finished' && row.started_by !== 'james' && row.followed === 0) setStatus(db, row.conversation_id, 'done', now);
}
console.log(apply ? 'applied' : 'dry run', JSON.stringify(tally), `skipped ${skipped.length}`); for (const s of skipped) console.log(' ', s);
