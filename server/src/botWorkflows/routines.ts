import { pendingPeriodicCheck, routineReason } from './periodicChecks.js';
import { createBotService } from '../bots/service.js';
import { mergeAuthorization, type MergeIO } from '../bots/mergeAuthorization.js';
import { createCsTicketService } from '../csTickets/service.js';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type {
  ConversationRow,
  ConversationWakeupRow,
  UserRow,
} from '../db/db.js';
import {
  canManageConversation,
  canSendToConversation,
} from '../conversations/access.js';
import { BotError } from '../bots/service.js';
import {
  isScheduleSpec,
  isValidTimeZone,
  nextOccurrence,
  parseScheduleSpec,
} from '../scheduled/schedule.js';

export const timezone = z
  .string()
  .max(100)
  .refine(isValidTimeZone, 'Choose a valid timezone');
export const RoutineInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    instructions: z.string().trim().min(1).max(12000),
    kind: z.enum(['schedule', 'ticket.created', 'customer.replied', 'ticket.merged', 'ticket.duplicate_candidate']),
    source: z.string().max(100).default(''),
    schedule: z.unknown().optional(),
    timezone: timezone.default('UTC'),
    enabled: z.boolean().default(false),
    /** The owner (or James relaying the owner) asked this routine to report to James; omitted on update keeps the current value. */
    report_to_james: z.boolean().optional(),
  })
  .strict();
export interface Routine {
  id: string;
  conversation_id: string;
  created_by: number;
  name: string;
  instructions: string;
  kind: string;
  source: string;
  schedule_json: string | null;
  timezone: string;
  enabled: number;
  next_run_at: string | null;
  report_to_james: number;
}
export const EventInput = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,150}$/),
    type: z.enum(['ticket.created', 'customer.replied', 'connection.test']),
    ticket_id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    occurred_at: z.string().datetime(),
    assigned_bot: z.string().uuid().optional(),
  })
  .strict();
/** Merge-contract events carry their own strict envelopes (mergeAuthorizationContract); everything else is EventInput. */
const EventKind = z.object({ type: z.enum(['ticket.created', 'customer.replied', 'connection.test', 'ticket.merged', 'ticket.duplicate_candidate', 'order.fulfilled', 'order.cancelled', 'order.closed', 'ticket.closed']) });
/** The situation behind open questions was settled in the source: an order shipped, was cancelled or closed, or a ticket closed. */
export const ResolvedEventInput = z.discriminatedUnion('type', [
  z.object({
    id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,150}$/),
    type: z.enum(['order.fulfilled', 'order.cancelled', 'order.closed']),
    order_number: z.string().trim().regex(/^#?[a-zA-Z0-9_.-]{1,100}$/),
    order_id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),
    occurred_at: z.string().datetime(),
  }).strict(),
  z.object({
    id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,150}$/),
    type: z.literal('ticket.closed'),
    ticket_id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    occurred_at: z.string().datetime(),
  }).strict(),
]);
export interface EventAcceptance { queued: number; accepted?: unknown }

export function routineChat(
  db: Database.Database,
  user: UserRow,
  id: string,
  manage = false,
): ConversationRow {
  const c = db
    .prepare(
      'SELECT c.* FROM conversations c JOIN bot_registrations b ON b.conversation_id=c.id WHERE c.id=? AND b.active=1 AND c.archived=0',
    )
    .get(id) as ConversationRow | undefined;
  if (
    !c ||
    !(manage
      ? canManageConversation(user, c, db)
      : canSendToConversation(user, c, db))
  )
    throw new BotError(404, 'Bot unavailable');
  return c;
}
export function saveRoutine(
  db: Database.Database,
  user: UserRow,
  conversationId: string,
  input: unknown,
  id: string = crypto.randomUUID(),
): Routine {
  const c = routineChat(db, user, conversationId, true);
  const p = RoutineInput.parse(input);
  const existing = db
    .prepare('SELECT * FROM bot_routines WHERE id=?')
    .get(id) as Routine | undefined;
  if (existing && existing.conversation_id !== c.id)
    throw new BotError(404, 'Routine not found');
  let next: string | null = null;
  if (p.kind === 'schedule') {
    if (!isScheduleSpec(p.schedule))
      throw new BotError(400, 'Choose a valid schedule');
    next =
      nextOccurrence(p.schedule, p.timezone, new Date())?.toISOString() ?? null;
    if (p.enabled && !next)
      throw new BotError(400, 'Schedule has no future run');
  } else {
    const source = db
      .prepare(
        'SELECT * FROM bot_event_sources WHERE id=? AND team_id=? AND enabled=1',
      )
      .get(p.source, c.business_team_id ?? '') as object | undefined;
    if (!source)
      throw new BotError(
        400,
        'Choose a connected event source in this business',
      );
  }
  db.transaction(() => {
    db.prepare(
      `INSERT INTO bot_routines(id,conversation_id,created_by,name,instructions,kind,source,schedule_json,timezone,enabled,next_run_at,report_to_james)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,instructions=excluded.instructions,kind=excluded.kind,source=excluded.source,schedule_json=excluded.schedule_json,timezone=excluded.timezone,enabled=excluded.enabled,next_run_at=excluded.next_run_at,report_to_james=excluded.report_to_james`,
    ).run(
      id,
      c.id,
      user.id,
      p.name,
      p.instructions,
      p.kind,
      p.source,
      p.kind === 'schedule' ? JSON.stringify(p.schedule) : null,
      p.timezone,
      Number(p.enabled),
      p.enabled ? next : null,
      p.report_to_james === undefined ? (existing?.report_to_james ?? 0) : Number(p.report_to_james),
    );
    // Material rule edits invalidate pending deliveries, just like pausing.
    db.prepare(
      `UPDATE conversation_wakeups SET status='cancelled' WHERE status='pending' AND id IN (SELECT wakeup_id FROM bot_routine_deliveries WHERE routine_id=?)`,
    ).run(id);
  })();
  return db.prepare('SELECT * FROM bot_routines WHERE id=?').get(id) as Routine;
}
export function deliverRoutine(
  db: Database.Database,
  r: Routine,
  eventId: string,
  context: string,
  now = new Date(),
  triggerKind: 'periodic' | 'once' | 'event' = 'event',
): boolean {
  return db.transaction(() => {
    if (
      db
        .prepare(
          'SELECT 1 FROM bot_routine_deliveries WHERE routine_id=? AND event_id=?',
        )
        .get(r.id, eventId)
    )
      return false;
    const user = db
      .prepare("SELECT * FROM users WHERE id=? AND status='active'")
      .get(r.created_by) as UserRow | undefined;
    if (!user || !r.enabled) return false;
    try {
      routineChat(db, user, r.conversation_id, true);
    } catch {
      return false;
    }
    if (triggerKind === 'periodic') {
      const pending = pendingPeriodicCheck(db, r.conversation_id, r.id);
      if (pending) {
        db.prepare('INSERT INTO bot_routine_deliveries(id,routine_id,event_id,wakeup_id,trigger_kind) VALUES(?,?,?,?,?)')
          .run(crypto.randomUUID(), r.id, eventId, pending, triggerKind);
        return false;
      }
    }
    const id = crypto.randomUUID();
    db.prepare(
      'INSERT INTO conversation_wakeups(id,conversation_id,actor_user_id,wake_key,reason,scheduled_for) VALUES(?,?,?,?,?,?)',
    ).run(
      id,
      r.conversation_id,
      r.created_by,
      `bot-routine:${r.id}:${id}`,
      routineReason(r.name, r.instructions, context),
      now.toISOString(),
    );
    db.prepare(
      'INSERT INTO bot_routine_deliveries(id,routine_id,event_id,wakeup_id,trigger_kind) VALUES(?,?,?,?,?)',
    ).run(id, r.id, eventId, id, triggerKind);
    return true;
  })();
}
export function acceptEvent(
  db: Database.Database,
  sourceId: string,
  input: unknown,
  mergeIO?: MergeIO,
): number {
  return acceptEventDetailed(db, sourceId, input, mergeIO).queued;
}
export function acceptEventDetailed(
  db: Database.Database,
  sourceId: string,
  input: unknown,
  mergeIO?: MergeIO,
): EventAcceptance {
  const source = db
    .prepare('SELECT team_id FROM bot_event_sources WHERE id=? AND enabled=1')
    .get(sourceId) as { team_id: string } | undefined;
  if (!source) throw new BotError(404, 'Event source unavailable');
  const kind = EventKind.parse(typeof input === 'object' && input ? { type: (input as { type?: unknown }).type } : {}).type;
  if (kind === 'ticket.merged' || kind === 'ticket.duplicate_candidate') {
    const bots = createBotService(db);
    const merges = mergeAuthorization(db, mergeIO ?? { registration: () => { throw new BotError(503, 'MERGE_AUTHORIZATION_UNAVAILABLE'); }, attemptReadback: async () => { throw new BotError(503, 'MERGE_AUTHORIZATION_UNAVAILABLE'); }, now: Date.now });
    const wake = (event: { id: string; assigned_bot?: string }) => {
      const routines = db.prepare(`SELECT r.* FROM bot_routines r JOIN conversations c ON c.id=r.conversation_id WHERE r.enabled=1 AND r.source=? AND r.kind=? AND c.business_team_id=?`).all(sourceId, kind, source.team_id) as Routine[];
      return routines.filter((r) => !event.assigned_bot || r.conversation_id === event.assigned_bot).reduce((n, r) => n + Number(deliverRoutine(db, r, `${sourceId}:${event.id}`, JSON.stringify(event))), 0);
    };
    const stale = merges && ((ids: string[], mark: Parameters<typeof bots.markStaleForCase>[1]) => bots.markStaleForCase(ids, mark));
    const response = kind === 'ticket.merged' ? merges.acceptMerged(sourceId, source.team_id, input, stale, wake) : merges.acceptCandidate(sourceId, source.team_id, input, stale, wake);
    return { queued: response.queued, accepted: response.accepted };
  }
  if (kind === 'order.fulfilled' || kind === 'order.cancelled' || kind === 'order.closed' || kind === 'ticket.closed') {
    // Settled elsewhere: questions tied to it leave Open questions and their bots are woken to withdraw. No routine runs.
    const r = ResolvedEventInput.parse(input);
    const bots = createBotService(db);
    const event_id = `${sourceId}:${r.id}`;
    if (r.type === 'ticket.closed')
      return { queued: bots.markStaleForCase([r.ticket_id], { reason: 'ticket_closed', since: r.occurred_at, detail: 'the ticket was closed after this question was asked', event_id }).length };
    const what = { 'order.fulfilled': 'fulfilled', 'order.cancelled': 'cancelled', 'order.closed': 'closed' }[r.type];
    return { queued: bots.markStaleForOrder(source.team_id, [r.order_number], {
      reason: `order_${what}` as 'order_fulfilled' | 'order_cancelled' | 'order_closed', since: r.occurred_at,
      detail: `order #${r.order_number.replace(/^#/, '')} was ${what} after this question was asked`, event_id,
    }).length };
  }
  const p = EventInput.parse(input);
  if (p.type === 'connection.test') return { queued: 0 };
  // The case moved on: open questions on this ticket are stale until their bot re-reads it.
  createBotService(db).markStaleForCase([p.ticket_id], {
    reason: p.type === 'customer.replied' ? 'customer_replied' : 'ticket_created',
    since: p.occurred_at,
    detail: p.type === 'customer.replied' ? 'the customer replied after this question was asked' : 'a new ticket was opened on this case after this question was asked',
    event_id: `${sourceId}:${p.id}`,
  });
  if (p.type === 'customer.replied' && !p.assigned_bot)
    throw new BotError(
      400,
      'Customer reply events require the responsible bot ID',
    );
  // A ticket already owned inside Veneer (Miles pilot) is woken in its own chat instead of the owner's routine.
  const mirrored = createCsTicketService(db).acceptEvent(source.team_id, p.ticket_id, `${sourceId}:${p.id}`, p.type);
  const routines = db
    .prepare(
      `SELECT r.* FROM bot_routines r JOIN conversations c ON c.id=r.conversation_id WHERE r.enabled=1 AND r.source=? AND r.kind=? AND c.business_team_id=?`,
    )
    .all(sourceId, p.type, source.team_id) as Routine[];
  return { queued: mirrored.queued + routines
    .filter((r) => !p.assigned_bot || r.conversation_id === p.assigned_bot)
    .filter((r) => !mirrored.owners.includes(r.conversation_id))
    .reduce(
      (n, r) =>
        n +
        Number(deliverRoutine(db, r, `${sourceId}:${p.id}`, JSON.stringify(p))),
      0,
    ) };
}
export function tickRoutines(db: Database.Database, now = new Date()) {
  for (const r of db
    .prepare(
      "SELECT * FROM bot_routines WHERE enabled=1 AND kind='schedule' AND next_run_at<=? ORDER BY next_run_at LIMIT 50",
    )
    .all(now.toISOString()) as Routine[]) {
    db.transaction(() => {
      const spec = parseScheduleSpec(r.schedule_json!);
      deliverRoutine(
        db,
        r,
        `schedule:${r.next_run_at}`,
        `Scheduled for ${r.next_run_at}`,
        now,
        spec.type === 'once' ? 'once' : 'periodic',
      );
      const next =
        nextOccurrence(
          spec,
          r.timezone,
          now,
        )?.toISOString() ?? null;
      db.prepare(
        'UPDATE bot_routines SET next_run_at=?,enabled=? WHERE id=?',
      ).run(next, next ? 1 : 0, r.id);
    })();
  }
}
export function routineWakeAllowed(
  db: Database.Database,
  w: ConversationWakeupRow,
): boolean {
  if (!w.wake_key.startsWith('bot-routine:')) return true;
  const r = db
    .prepare(
      'SELECT r.* FROM bot_routines r JOIN bot_routine_deliveries d ON d.routine_id=r.id WHERE d.wakeup_id=?',
    )
    .get(w.id) as Routine | undefined;
  // One-shot routines may have been disabled after enqueue; only explicit cancellation should stop those.
  if (!r || r.conversation_id !== w.conversation_id) return false;
  const user = db
    .prepare("SELECT * FROM users WHERE id=? AND status='active'")
    .get(r.created_by) as UserRow | undefined;
  if (!user) return false;
  try {
    const c = routineChat(db, user, r.conversation_id, true);
    if (
      r.kind !== 'schedule' &&
      !db
        .prepare(
          'SELECT 1 FROM bot_event_sources WHERE id=? AND team_id=? AND enabled=1',
        )
        .get(r.source, c.business_team_id ?? '')
    )
      return false;
    return true;
  } catch {
    return false;
  }
}
