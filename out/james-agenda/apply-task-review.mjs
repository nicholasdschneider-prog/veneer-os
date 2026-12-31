// Apply the bots' task reviews in one batch (follow-through step 4). No turn is started and nothing outside Veneer changes.
// node out/james-agenda/apply-task-review.mjs <bot> [--apply]
import crypto from 'node:crypto'; import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module';
const root = path.resolve(import.meta.dirname, '../..'); const Database = createRequire(path.join(root, 'server/package.json'))('better-sqlite3');
const bot = process.argv[2]; const apply = process.argv.includes('--apply'); const dir = `/Users/archerclawdington/Projects/ERVP/out/${bot.toLowerCase()}`;
const exported = new Map(JSON.parse(fs.readFileSync(`${dir}/task-export-20261231.json`, 'utf8')).map((t) => [t.task_id, t]));
const verdicts = JSON.parse(fs.readFileSync(`${dir}/task-review-20261231.json`, 'utf8'));
const db = new Database(path.join(process.env.HOME, '.local/share/veneer-pro/veneer-pro.db')); db.pragma('busy_timeout = 10000'); db.pragma('foreign_keys = ON');
const tally = { done: 0, keep: 0 }; const skipped = [];
db.transaction(() => {
  for (const v of verdicts) {
    const seen = exported.get(v.task_id);
    const t = db.prepare('SELECT k.*, g.name FROM bot_tasks k JOIN bot_registrations g ON g.conversation_id = k.owner_conversation_id WHERE k.id = ?').get(v.task_id);
    const card = t && db.prepare("SELECT 1 FROM bot_decisions WHERE task_id = ? AND state IN ('needs_input', 'action_pending', 'running')").get(t.id);
    const why = !seen || !t || t.name !== bot ? 'not in the export' : t.status === 'done' ? 'already done' : t.updated_at !== seen.updated_at ? 'moved since the export'
      : !['done', 'keep'].includes(v.verdict) || !v.readback ? 'no usable verdict' : v.verdict === 'done' && card ? 'a question for a person is still open' : v.verdict === 'keep' && !v.next_step ? 'keep without a next step' : null;
    if (why) { skipped.push(`${v.task_id} ${seen?.title ?? ''}: ${why}`); continue; }
    tally[v.verdict] += 1;
    if (!apply) continue;
    const line = (v.verdict === 'done' ? `Done: ${v.readback}` : v.next_step).slice(0, 240);
    if (v.verdict === 'done') db.prepare("UPDATE bot_tasks SET status = 'done', status_line = ?, closed_by = 'auto', closed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(line, t.id);
    else db.prepare("UPDATE bot_tasks SET status_line = ?, due_at = ?, updated_at = datetime('now') WHERE id = ?").run(line, Number.isNaN(Date.parse(v.due_at)) ? null : new Date(v.due_at).toISOString(), t.id);
    db.prepare("INSERT INTO bot_task_events (id, task_id, kind, actor_conversation_id, payload_json) VALUES (?, ?, 'status', ?, ?)")
      .run(crypto.randomUUID(), t.id, t.owner_conversation_id, JSON.stringify({ from: t.status, to: v.verdict === 'done' ? 'done' : t.status, status_line: line, review: '2026-12-31', readback: v.readback }));
  }
}).immediate();
console.log(bot, apply ? 'applied' : 'dry run', JSON.stringify(tally), `of ${exported.size} exported; skipped ${skipped.length}`); for (const s of skipped.slice(0, 15)) console.log('  ', s);
