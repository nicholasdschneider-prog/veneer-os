import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import type { ConversationRow, ConversationWakeupRow } from '../src/db/db.js';
import {
  attachWakeToChain,
  CHAIN_STOPPED_ERROR,
  classifyEffect,
  evaluateWakeSchedule,
  listChatChains,
  listStoppedChains,
  recordAgentEffect,
  sendPendingEscalations,
  type WakeScheduleInput,
} from '../src/scheduled/wakeChains.js';
import { createConversationWakeupScheduler } from '../src/scheduled/wakeups.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
const CONV = 'karla-task';
const KEY = 'karla-xt2sy7-payment-followthrough';

describe('wake-up chains', () => {
  let db: Database.Database;
  let clock: number;
  const now = () => new Date(clock);
  const tick = (minutes: number) => { clock += minutes * 60_000; };

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS);
    db.prepare("INSERT INTO users (id, email, display_name, role) VALUES (1, 'o@example.com', 'Owner', 'owner')").run();
    db.prepare(
      `INSERT INTO conversations (id, assistant_id, user_id, title, provider, native_session_id, channel)
       VALUES (?, 1, 1, 'Task · XT2SY7: Karla approved return label recovery', 'claude', 's', 'web')`,
    ).run(CONV);
    clock = Date.parse('2026-11-27T14:00:00.000Z');
  });

  /** A turn the platform started from this wake-up (as deliverWakeup records it). */
  function startWakeTurn(wakeupId: string) {
    db.prepare("UPDATE conversation_wakeups SET status = 'delivered', delivered_at = ? WHERE id = ?").run(now().toISOString(), wakeupId);
    db.prepare(
      `INSERT INTO pending_turns (conversation_id, prompt, origin_json, status) VALUES (?, 'wake', ?, 'pending')
       ON CONFLICT(conversation_id) DO UPDATE SET origin_json = excluded.origin_json, status = 'pending'`,
    ).run(CONV, JSON.stringify({ kind: 'wakeup', from: 'Tess', to: 'Tess', wakeupId }));
  }
  function startHumanTurn() {
    db.prepare(
      `INSERT INTO pending_turns (conversation_id, prompt, origin_json, status) VALUES (?, 'human', NULL, 'pending')
       ON CONFLICT(conversation_id) DO UPDATE SET origin_json = NULL, status = 'pending'`,
    ).run(CONV);
  }
  function endTurn() { db.prepare('DELETE FROM pending_turns WHERE conversation_id = ?').run(CONV); }

  /** The bot's schedule_wakeup: decide, then persist the wake and bind it to the chain. */
  function schedule(extra: Partial<WakeScheduleInput> = {}) {
    const decision = evaluateWakeSchedule(db, {
      conversationId: CONV, key: KEY,
      reason: 'Karla XT2SY7 #100119879: $30.05 refund failed on expired card; re-check Shopify refund and settlement receipt.',
      now: now(), ...extra,
    });
    if (!decision.ok) return { decision, wakeId: null as string | null };
    const id = crypto.randomUUID();
    db.prepare("UPDATE conversation_wakeups SET status = 'cancelled' WHERE conversation_id = ? AND wake_key = ? AND status = 'pending'")
      .run(CONV, extra.key ?? KEY);
    db.prepare(
      `INSERT INTO conversation_wakeups (id, conversation_id, actor_user_id, wake_key, reason, scheduled_for) VALUES (?, ?, 1, ?, ?, ?)`,
    ).run(id, CONV, extra.key ?? KEY, 'reason', new Date(clock + 3_600_000).toISOString());
    attachWakeToChain(db, decision.chain.id, id);
    return { decision, wakeId: id as string | null };
  }

  function bot(text: string) {
    const turn = ((db.prepare('SELECT MAX(turn) AS t FROM james_thread_messages WHERE conversation_id = ?').get(CONV) as { t: number | null }).t ?? 0) + 1;
    db.prepare(
      "INSERT INTO james_thread_messages (conversation_id, turn, direction, author, via, source_ref, excerpt, at) VALUES (?, ?, 'from_veneer', 'veneer', 'agent', ?, ?, ?)",
    ).run(CONV, turn, `t${turn}`, text, now().toISOString());
  }
  function inbound(author: 'human' | 'bot', via: string) {
    const turn = ((db.prepare('SELECT MAX(turn) AS t FROM james_thread_messages WHERE conversation_id = ?').get(CONV) as { t: number | null }).t ?? 0) + 1;
    db.prepare(
      "INSERT INTO james_thread_messages (conversation_id, turn, direction, author, via, source_ref, excerpt, at) VALUES (?, ?, 'to_veneer', ?, ?, ?, 'msg', ?)",
    ).run(CONV, turn, author, via, `in${turn}`, now().toISOString());
  }

  /** One wake run that finds nothing new, writes a note and reschedules. */
  function unchangedRun(wakeId: string, extra: Partial<WakeScheduleInput> = {}) {
    tick(60);
    startWakeTurn(wakeId);
    tick(2);
    recordAgentEffect(db, { conversationId: CONV, method: 'POST', path: '/cs-tickets/current/notes', now: now() });
    bot('Order #100119879 still shows $0 refunded; the $30.05 attempt remains failed. No new settlement receipt was found.');
    const result = schedule(extra);
    endTurn();
    return result;
  }

  const notice = () => vi.fn(async () => ({ ok: true, push_id: 42, status: 'sent', last_error: null }));

  it('replays the Karla loop: 47 re-checks stop at run 3 with exactly one escalation', async () => {
    startHumanTurn();
    let { wakeId } = schedule({ whoMustAct: 'Ali: collect a new card or send the $30.05 another way' });
    endTurn();
    const send = notice();
    let refusedAt = 0;
    let refusals = 0;
    for (let run = 1; run <= 47; run += 1) {
      // After the refusal no wake is pending; the bot keeps trying from the last delivered one.
      const { decision, wakeId: next } = unchangedRun(wakeId!);
      if (!decision.ok) {
        refusals += 1;
        if (!refusedAt) refusedAt = run;
        expect(decision.message).toBe(CHAIN_STOPPED_ERROR);
        expect(decision.newlyStopped).toBe(refusedAt === run);
      } else {
        wakeId = next;
      }
      await sendPendingEscalations(db, send);
    }
    expect(refusedAt).toBe(3);
    expect(refusals).toBe(45);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]![0] as { conversationId: string; text: string; kind: string };
    expect(sent.conversationId).toBe(CONV);
    expect(sent.kind).toBe('wake_chain_stopped');
    expect(sent.text).toContain('Karla approved return label recovery');
    expect(sent.text).toContain(CONV);
    expect(sent.text).toContain(`Wake key: ${KEY}`);
    expect(sent.text).toContain('$30.05 refund failed');
    expect(sent.text).toMatch(/Looping: \d+ wake-ups? with this key over/);
    expect(sent.text).toContain('Last result: Order #100119879 still shows $0 refunded');
    expect(sent.text).toContain('Who must act: Ali: collect a new card');
    const stopped = listStoppedChains(db);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ wake_key: KEY, stop_reason: 'unchanged_limit', escalation_status: 'sent', escalation_push_id: 42, unchanged_runs: 3 });
  });

  it('a side-effect call resets the count; internal notes and repeated statuses do not', () => {
    startHumanTurn();
    let { wakeId } = schedule();
    endTurn();
    ({ wakeId } = unchangedRun(wakeId!));
    ({ wakeId } = unchangedRun(wakeId!));
    // Run 3 sends a message to another bot: changed.
    tick(60); startWakeTurn(wakeId!); tick(1);
    recordAgentEffect(db, { conversationId: CONV, method: 'POST', path: '/conversations/abc/steer', now: now() });
    let r = schedule(); endTurn();
    expect(r.decision.ok && r.decision.changed).toBe(true);
    expect(r.decision.ok && r.decision.chain.unchanged_runs).toBe(0);
    wakeId = r.wakeId;
    // A task status set to a new value is a change; the same value again is not.
    tick(60); startWakeTurn(wakeId!); tick(1);
    recordAgentEffect(db, { conversationId: CONV, method: 'POST', path: '/tasks/current/status', status: 'needs_input', now: now() });
    r = schedule(); endTurn();
    expect(r.decision.ok && r.decision.changed).toBe(true);
    wakeId = r.wakeId;
    tick(60); startWakeTurn(wakeId!); tick(1);
    recordAgentEffect(db, { conversationId: CONV, method: 'POST', path: '/tasks/current/status', status: 'needs_input', now: now() });
    r = schedule(); endTurn();
    expect(r.decision.ok && r.decision.changed).toBe(false);
    expect(r.decision.ok && r.decision.chain.unchanged_runs).toBe(1);
  });

  it('classifies the side-effect signal', () => {
    expect(classifyEffect('GET', '/bots/decisions')).toBe('ignore');
    expect(classifyEffect('POST', '/conversations/x/wakeups')).toBe('ignore');
    expect(classifyEffect('POST', '/cs-tickets/current/notes')).toBe('ignore');
    expect(classifyEffect('POST', '/memory')).toBe('ignore');
    expect(classifyEffect('POST', '/bots/decisions')).toBe('effect');
    expect(classifyEffect('POST', '/bot-communication/drafts')).toBe('effect');
    expect(classifyEffect('POST', '/james-notify')).toBe('effect');
    expect(classifyEffect('POST', '/cs-tickets/current/status')).toBe('status');
  });

  it('a new bot-reported change counts once; repeating it with new numbers does not', () => {
    startHumanTurn();
    let { wakeId } = schedule();
    endTurn();
    let r = unchangedRun(wakeId!, { outcome: 'changed', change: 'Customer replied with a new card at 10:15' });
    expect(r.decision.ok && r.decision.changed).toBe(true);
    r = unchangedRun(r.wakeId!, { outcome: 'changed', change: 'Customer replied with a new card at 11:40' });
    expect(r.decision.ok && r.decision.changed).toBe(false);
    expect(r.decision.ok && r.decision.chain.unchanged_runs).toBe(1);
  });

  it('a human or bot message to the chat resets the chain, a wake delivery does not', () => {
    startHumanTurn();
    let { wakeId } = schedule();
    endTurn();
    ({ wakeId } = unchangedRun(wakeId!));
    tick(5);
    inbound('human', 'web');
    let r = unchangedRun(wakeId!);
    expect(r.decision.ok && r.decision.changed).toBe(true);
    tick(5);
    inbound('bot', 'wakeup');
    r = unchangedRun(r.wakeId!);
    expect(r.decision.ok && r.decision.changed).toBe(false);
  });

  it('matches the same case under a new key, and a non-wake turn restarts a stopped chain', () => {
    startHumanTurn();
    let { wakeId } = schedule();
    endTurn();
    ({ wakeId } = unchangedRun(wakeId!));
    ({ wakeId } = unchangedRun(wakeId!, { key: 'karla-renamed-key' }));
    const r = unchangedRun(wakeId!, { key: 'karla-renamed-again' });
    expect(r.decision.ok).toBe(false);
    // A person writes in: the next schedule starts a fresh chain.
    tick(30);
    startHumanTurn();
    const fresh = schedule();
    endTurn();
    expect(fresh.decision.ok).toBe(true);
    expect(fresh.decision.ok && fresh.decision.continued).toBe(false);
    const chains = listChatChains(db, CONV, now());
    expect(chains.map((c) => c.status).sort()).toEqual(['active', 'stopped']);
    expect(chains.find((c) => c.status === 'active')).toMatchObject({ runs_left: 3 });
  });

  it('counts one run once when a wake turn schedules twice', () => {
    startHumanTurn();
    const { wakeId } = schedule();
    endTurn();
    tick(60); startWakeTurn(wakeId!);
    const a = schedule();
    const b = schedule();
    endTurn();
    expect(a.decision.ok && a.decision.chain.unchanged_runs).toBe(1);
    expect(b.decision.ok && b.decision.chain.unchanged_runs).toBe(1);
  });

  it('never polls a failed or usage-limited chat: the chain stops and escalates once', async () => {
    startHumanTurn();
    const { wakeId } = schedule({ whoMustAct: 'Tess' });
    endTurn();
    // The task chat died on a usage limit.
    db.prepare(
      "INSERT INTO pending_turns (conversation_id, prompt, status, error) VALUES (?, 'x', 'failed', 'Claude usage limit reached')",
    ).run(CONV);
    db.prepare('UPDATE conversation_wakeups SET scheduled_for = ? WHERE id = ?').run(new Date(clock - 1000).toISOString(), wakeId);
    const deliverWakeup = vi.fn(() => ({ messageId: 1, disposition: 'started' as const, queue: { messages: [] } }));
    const scheduler = createConversationWakeupScheduler({
      db, manager: { deliverWakeup } as never, now,
      chatStatusFailed: () => false, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    scheduler.tick();
    scheduler.tick();
    expect(deliverWakeup).not.toHaveBeenCalled();
    const wake = db.prepare('SELECT status FROM conversation_wakeups WHERE id = ?').get(wakeId) as ConversationWakeupRow;
    expect(wake.status).toBe('cancelled');
    const send = notice();
    await sendPendingEscalations(db, send);
    await sendPendingEscalations(db, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0]![0] as { text: string }).text).toContain('is usage-limited');
    expect(listStoppedChains(db)[0]).toMatchObject({ stop_reason: 'dead_chat', escalation_status: 'sent' });
  });

  it('delivers a chain wake normally when the chat is alive', () => {
    startHumanTurn();
    const { wakeId } = schedule();
    endTurn();
    db.prepare('UPDATE conversation_wakeups SET scheduled_for = ? WHERE id = ?').run(new Date(clock - 1000).toISOString(), wakeId);
    const deliverWakeup = vi.fn((_conv: ConversationRow) => ({ messageId: 1, disposition: 'started' as const, queue: { messages: [] } }));
    const scheduler = createConversationWakeupScheduler({
      db, manager: { deliverWakeup } as never, now, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    scheduler.tick();
    expect(deliverWakeup).toHaveBeenCalledTimes(1);
  });
});
