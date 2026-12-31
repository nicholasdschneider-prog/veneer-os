// Read-only: the new resolver against the live database, as accounting@ (user 3).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import { canViewConversation } from '../../server/src/conversations/access.js';
import { resolveChatFileLinks } from '../../server/src/files/chatFileLinks.js';
const dataDir = `${os.homedir()}/.local/share/veneer-pro`;
const db = new Database(`${dataDir}/veneer-pro.db`, { readonly: true });
const user = db.prepare('SELECT * FROM users WHERE id=3').get() as any;
const conv = db.prepare("SELECT * FROM conversations WHERE id='7f83ff8e-43a3-4c16-b2bd-c304dd946d11'").get() as any;
const P = '/Users/archerclawdington/Projects/ERVP/out/clara/', V = '/Volumes/VeneerData/Veneer/ervp-out/clara/', C = 'chargebacks/875024877/';
// Newest existing file of each recent chat this account cannot view.
const chats = db.prepare('SELECT * FROM conversations ORDER BY last_active_at DESC LIMIT 400').all() as any[];
const hidden = chats.filter((c) => !canViewConversation(user, c, db)).flatMap((c) => {
  const f = db.prepare('SELECT path FROM generated_files WHERE conversation_id=? ORDER BY mtime_ms DESC LIMIT 1').get(c.id) as any;
  return f && fs.existsSync(f.path) ? [f.path] : [];
}).slice(0, 20);
const t = [P + C + 'chargeback-875024877.pdf', V + C + 'chargeback-875024877.pdf', P + C + 'internal-evidence-manifest.md', V + C + 'internal-evidence-manifest.md', '/etc/hosts'];
const s = performance.now();
const r = resolveChatFileLinks({ db, config: { dataDir } } as any, user, conv, t);
console.log(user.email, user.role, `${(performance.now() - s).toFixed(1)} ms`);
for (const x of t) console.log(r[x]?.id ?? 'REFUSED', r[x]?.replaceLink ?? '', x);
const h = resolveChatFileLinks({ db, config: { dataDir } } as any, user, conv, hidden);
console.log(`hidden files refused: ${hidden.filter((x) => h[x] === null).length} of ${hidden.length}`);
