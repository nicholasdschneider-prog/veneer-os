import type Database from 'better-sqlite3';
import type { Decision, StaleMark } from '../bots/service.js';
import { ownerId } from '../brockRelay/relay.js';

/**
 * Cards waiting on Nick, from any bot, as events for James. The tracked state
 * lives in james_decision_cards; each pass diffs it against bot_decisions, so
 * an event is recorded once per card, version and outcome, survives a restart
 * and does not depend on James following the bot's chat.
 */

/** Request keys of answers James recorded through the API start with this. */
export const JAMES_ANSWER_PREFIX = 'james:';

export interface CardEvent {
  decision: Decision;
  event: 'opened' | 'changed' | 'answered' | 'withdrawn' | 'expired' | 'stale' | 'reassigned';
  outcome?: Record<string, unknown>;
}
interface CardRow { decision_id: string; version: number; status: 'open' | 'stale' | 'closed' }

/** How the current version of a closed card was settled. */
export function cardOutcome(db: Database.Database, d: Decision) {
  const answer = d.answer_json ? JSON.parse(d.answer_json) as {
    action?: string; text?: string; choice_id?: string; choice_label?: string; answer?: string; automatic?: boolean; by_bot?: boolean; relayed_by?: { name: string; quote: string };
  } : null;
  const ev = db.prepare(
    `SELECT e.request_key, e.created_at, u.display_name FROM bot_decision_events e JOIN users u ON u.id = e.actor_id
      WHERE e.decision_id = ? AND e.version = ? AND e.kind = 'answered' ORDER BY e.rowid DESC LIMIT 1`,
  ).get(d.id, d.version) as { request_key: string; created_at: string; display_name: string } | undefined;
  const key = ev?.request_key ?? '';
  const event = answer?.automatic ? 'expired' as const : answer?.by_bot ? 'withdrawn' as const : 'answered' as const;
  return {
    event,
    byJames: key.startsWith(JAMES_ANSWER_PREFIX),
    detail: {
      action: answer?.action ?? null,
      choice_id: answer?.choice_id ?? null,
      choice_label: answer?.choice_label ?? null,
      value: answer?.answer ?? null,
      text: answer?.text ?? null,
      answered_by: event === 'answered' ? ev?.display_name ?? null : null,
      answered_via: event !== 'answered' ? null
        : key.startsWith(JAMES_ANSWER_PREFIX) ? 'james_api'
          : key.startsWith('brock:') ? 'grokbot_brock'
            : /^(?:conversation|discussion)-answer:/.test(key) ? 'chat' : 'veneer',
      answered_at: ev ? new Date(`${ev.created_at.replace(' ', 'T')}Z`).toISOString() : null,
      relayed_by: answer?.relayed_by ?? null,
    },
  };
}

/** Advance the tracked state and hand each change to `record` in the same transaction. */
export function syncDecisionCards(db: Database.Database, nowIso: string, record: (event: CardEvent) => void): number {
  const owner = ownerId(db);
  if (owner === null) return 0;
  const save = db.prepare(
    `INSERT INTO james_decision_cards (decision_id, version, status, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(decision_id) DO UPDATE SET version = excluded.version, status = excluded.status, updated_at = excluded.updated_at`,
  );
  const fresh = db.prepare(
    `SELECT d.* FROM bot_decisions d
       JOIN bot_registrations r ON r.conversation_id = d.conversation_id AND r.active = 1
       LEFT JOIN james_decision_cards c ON c.decision_id = d.id
      WHERE d.state = 'needs_input' AND d.stale_json IS NULL AND d.assignee_id = ? AND (c.decision_id IS NULL OR c.version < d.version OR c.status <> 'open')
      ORDER BY d.created_at, d.id`,
  );
  const active = db.prepare("SELECT * FROM james_decision_cards WHERE status <> 'closed'");
  const get = db.prepare('SELECT * FROM bot_decisions WHERE id = ?');
  const known = db.prepare('SELECT * FROM james_decision_cards WHERE decision_id = ?');
  return db.transaction(() => {
    let count = 0;
    const emit = (event: CardEvent) => { record(event); count += 1; };
    for (const row of active.all() as CardRow[]) {
      const d = get.get(row.decision_id) as Decision | undefined;
      if (!d) continue;
      if (d.state !== 'needs_input') {
        save.run(d.id, d.version, 'closed', nowIso);
        const outcome = cardOutcome(db, d);
        // James has his own answer in the API response, and a stale card that is then withdrawn was already reported.
        if (outcome.byJames || (row.status === 'stale' && outcome.event !== 'answered')) continue;
        emit({ decision: d, event: outcome.event, outcome: outcome.detail });
      } else if (d.assignee_id !== owner) {
        save.run(d.id, d.version, 'closed', nowIso);
        emit({ decision: d, event: 'reassigned' });
      } else if (d.stale_json && (row.status !== 'stale' || row.version !== d.version)) {
        save.run(d.id, d.version, 'stale', nowIso);
        emit({ decision: d, event: 'stale', outcome: { detail: (JSON.parse(d.stale_json) as StaleMark).detail } });
      }
    }
    for (const d of fresh.all(owner) as Decision[]) {
      const row = known.get(d.id) as CardRow | undefined;
      save.run(d.id, d.version, 'open', nowIso);
      emit({ decision: d, event: row ? 'changed' : 'opened' });
    }
    return count;
  })();
}
