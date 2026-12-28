import Database from '/Users/archerclawdington/veneer-os/node_modules/better-sqlite3/lib/index.js';
const db = new Database(process.env.HOME + '/.local/share/veneer-pro/veneer-pro.db', { readonly: true });
const A = 'f4131f81-27c5-4332-902a-a0d9873dfeb9';
const fam = '(conversation_id=@A OR conversation_id IN (SELECT conversation_id FROM coordination_lanes WHERE owner_id=@A))';
const q = s => db.prepare(s).all({ A });
console.log(JSON.stringify({
  registration: q('SELECT name,active FROM bot_registrations WHERE conversation_id=@A'),
  designation: q('SELECT * FROM chief_of_staff_bots WHERE conversation_id=@A'),
  designationAudit: q('SELECT * FROM chief_of_staff_audit WHERE conversation_id=@A'),
  calls: q('SELECT user_id,enabled FROM bot_call_bots WHERE conversation_id=@A'),
  outbound: q('SELECT * FROM bot_outbound_policy WHERE conversation_id=@A'),
  notif: q('SELECT user_id,input,blocked,completed,quiet_start,quiet_end,timezone FROM bot_notification_preferences WHERE conversation_id=@A'),
  governor: q('SELECT rotation,precheck,budget FROM token_governor_bots WHERE conversation_id=@A'),
  routinesEnabled: q('SELECT count(*) n FROM bot_routines WHERE conversation_id=@A AND enabled=1')[0].n,
  pendingWakes: q(`SELECT count(*) n FROM conversation_wakeups WHERE status='pending' AND ${fam}`)[0].n,
  activeTurns: q(`SELECT count(*) n FROM pending_turns WHERE ${fam}`)[0].n,
  chatArchived: q('SELECT archived FROM conversations WHERE id=@A')[0].archived,
  lanes: q('SELECT count(*) total, sum(c.archived=0) open FROM coordination_lanes l JOIN conversations c ON c.id=l.conversation_id WHERE l.owner_id=@A')[0],
  jamesOpen: q(`SELECT count(*) n FROM james_threads WHERE status<>'archived' AND ${fam}`)[0].n,
  openHuddles: q("SELECT m.huddle_id FROM huddle_members m JOIN huddles h ON h.id=m.huddle_id WHERE m.conversation_id=@A AND m.left_at IS NULL AND h.status='open'"),
  huddle: q("SELECT status,lead_conversation_id,owner_conversation_id FROM huddles WHERE id='47cd6eab-56b0-4e33-bfcc-b6738c106046'"),
  cards: q('SELECT state,count(*) n FROM bot_decisions WHERE conversation_id=@A GROUP BY state'),
}, null, 1));
