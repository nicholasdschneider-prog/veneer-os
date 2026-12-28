// One-off: archive Archer's chat, his own lanes and their James threads. Exact owner id only.
import Database from '/Users/archerclawdington/veneer-os/node_modules/better-sqlite3/lib/index.js';
import { setStatus } from '/Users/archerclawdington/veneer-os/server/dist/jamesLink/registry.js';
import { writeFileSync } from 'node:fs';
const db = new Database(process.env.HOME + '/.local/share/veneer-pro/veneer-pro.db');
db.pragma('busy_timeout = 10000');
const A = 'f4131f81-27c5-4332-902a-a0d9873dfeb9';
const others = () => db.prepare('SELECT count(*) n FROM conversations WHERE archived=0 AND id<>? AND id NOT IN (SELECT conversation_id FROM coordination_lanes WHERE owner_id=?)').get(A, A).n;
const t0 = Date.now();
const out = db.transaction(() => {
  const ids = [A, ...db.prepare('SELECT conversation_id c FROM coordination_lanes WHERE owner_id=?').all(A).map(r => r.c)];
  const marks = ids.map(() => '?').join(',');
  for (const [t, w] of [['pending_turns', ''], ['queued_messages', ''], ['conversation_wakeups', " AND status='pending'"]])
    if (db.prepare(`SELECT count(*) n FROM ${t} WHERE conversation_id IN (${marks})${w}`).get(...ids).n) throw new Error(`not idle: ${t}`);
  const before = { others: others(),
    chats: db.prepare(`SELECT id,archived,pin_order FROM conversations WHERE archived=0 AND id IN (${marks})`).all(...ids),
    james: db.prepare(`SELECT conversation_id,status,done_at,question_since FROM james_threads WHERE status<>'archived' AND conversation_id IN (${marks})`).all(...ids) };
  for (const id of new Set([...before.chats.map(r => r.id), ...before.james.map(r => r.conversation_id)])) setStatus(db, id, 'archived');
  if (others() !== before.others) throw new Error('unrelated chats changed');
  return before;
}).immediate();
writeFileSync(new URL('./before.json', import.meta.url), JSON.stringify(out, null, 1));
console.log({ chats: out.chats.length, james: out.james.length, ms: Date.now() - t0 });
db.close();
