import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import type { ConversationRow, ConversationWakeupRow } from '../src/db/db.js';
import type { AppContext } from '../src/context.js';
import { createApiRouter } from '../src/routes/api.js';
import { coordinationFamily, coordinationLane, ensureCoordination } from '../src/coordination/store.js';
import {
  botLaneConversationId,
  botLaneOfConversation,
  ensureBotLane,
  hasBotLane,
  spliceSurfacedNotices,
  surfaceToHuman,
  surfacedNotice,
  surfacedReceipts,
  surfacedRows,
  takeSurfacedContext,
  wakeTarget,
} from '../src/coordination/botLane.js';
import { canSendToConversation, canViewConversation } from '../src/conversations/access.js';
import { createConversationManager } from '../src/runtime/conversationManager.js';
import { createTaskService } from '../src/tasks/service.js';
import type { UserRow } from '../src/db/db.js';
import { mintAgentToken, resolveAgentTokenContext } from '../src/runtime/agentTokens.js';
import { turnMayStartBuild } from '../src/buildQueue/buildApproval.js';
import { createConversationWakeupScheduler } from '../src/scheduled/wakeups.js';
import type { ConversationEvent } from '../src/runtime/events.js';
import type { ProviderAdapter, TurnSpec } from '../src/providers/types.js';

const migrations = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
let db: Database.Database;
const row = (id: string) => db.prepare('SELECT * FROM conversations WHERE id=?').get(id) as ConversationRow;
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, migrations);
  db.prepare(
    "INSERT INTO users(id,email,display_name,role) VALUES(1,'owner@example.com','Owner','owner'),(2,'other@example.com','Other','member')",
  ).run();
  for (const id of ['clara', 'anna'])
    db.prepare(
      "INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,channel,visibility) VALUES(?,1,1,?,'claude',?,'web','team')",
    ).run(id, id, `session-${id}`);
  db.prepare("INSERT INTO bot_registrations(conversation_id,name,active,registered_by) VALUES('clara','Clara',1,1),('anna','Anna',1,1)").run();
});
afterEach(async () => {
  await tick();
  db.close();
});

const registered = (id: string, active: boolean) =>
  db.prepare('UPDATE bot_registrations SET active=? WHERE conversation_id=?').run(active ? 1 : 0, id);
function enable(id = 'clara') {
  return ensureBotLane(db, row(id));
}

describe('bot lane session', () => {
  it('is created once per enrolled bot, as an internal session with the bot identity and its own native session', () => {
    // Default for every active registered bot; no switch and no stored opt-in.
    expect(hasBotLane(db, 'clara')).toBe(true);
    expect(db.prepare('SELECT count(*) n FROM bot_lanes').get()).toEqual({ n: 0 });
    registered('clara', false);
    expect(() => ensureBotLane(db, row('clara'))).toThrow('registered bot');
    registered('clara', true);
    const lane = enable();
    expect(hasBotLane(db, lane.id)).toBe(false);
    expect(enable().id).toBe(lane.id);
    expect(lane.side_chat_of).toBe('clara');
    expect(lane.native_session_id).not.toBe(row('clara').native_session_id);
    for (const field of ['assistant_id', 'user_id', 'project_id', 'provider', 'model', 'business_team_id'] as const)
      expect(lane[field], field).toEqual(row('clara')[field]);
    expect(botLaneOfConversation(db, lane.id)?.owner_id).toBe('clara');
    expect(coordinationLane(db, lane.id)?.owner_id).toBe('clara');
    expect(coordinationFamily(db, 'clara')).toContain(lane.id);
    // Visible exactly where the human chat is; never an ordinary send target.
    expect(canViewConversation({ id: 2 }, lane, db)).toBe(true);
    expect(canSendToConversation({ id: 1 }, lane, db)).toBe(false);
    db.prepare("UPDATE conversations SET visibility='private' WHERE id='clara'").run();
    expect(canViewConversation({ id: 2 }, lane, db)).toBe(false);
    const context = resolveAgentTokenContext(db, mintAgentToken(db, 'owner@example.com', 'clara', lane.id));
    expect(context).toMatchObject({ conversationId: 'clara', executionConversationId: lane.id });
  });

  it('routes bot traffic to the lane for every registered bot and keeps human-started wakes in the human chat', () => {
    const wake = (id: string, key: string) => wakeTarget(db, row(id), crypto.randomUUID(), key).id;
    db.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,channel,visibility) VALUES('plain',1,1,'plain','claude','s-plain','web','team')").run();
    expect(wake('plain', 'bot-routine:r1:w1')).toBe('plain'); // not a registered bot: unchanged
    const lane = wake('clara', 'bot-routine:r1:w1');
    expect(lane).not.toBe('clara');
    expect(botLaneOfConversation(db, lane)?.owner_id).toBe('clara');
    for (const key of ['huddle:h1', 'question-recheck:2026-10-13T16', 'decision-handoff:request:h1', 'autoship-candidate:c1'])
      expect(wake('clara', key), key).toBe(lane);
    // Every registered bot, not one: Anna gets her own lane.
    const annaLane = wake('anna', 'huddle:h2');
    expect(annaLane).not.toBe('anna');
    expect(annaLane).not.toBe(lane);
    for (const key of ['bot-decision:d1', 'message-draft:m1', 'message-revise:m1', 'message-thread:t1', 'clara-follow-up', 'browser-capacity:x'])
      expect(wake('clara', key), key).toBe('clara');
    registered('clara', false);
    expect(wake('clara', 'bot-routine:r1:w2')).toBe('clara');
  });

  it('keeps a retried wake in the session its first delivery used', () => {
    const lane = enable();
    db.prepare(
      "INSERT INTO hub_inbound_messages(idempotency_key,conversation_id,message_id,source_kind) VALUES('wakeup:w-lane',?,1,'wakeup'),('wakeup:w-human','clara',2,'wakeup')",
    ).run(lane.id);
    registered('clara', false);
    expect(wakeTarget(db, row('clara'), 'w-lane', 'huddle:h').id).toBe(lane.id);
    registered('clara', true);
    expect(wakeTarget(db, row('clara'), 'w-human', 'huddle:h').id).toBe('clara');
  });

  it('delivers due wakes through the scheduler into the lane', () => {
    const lane = enable();
    const deliverWakeup = vi.fn(() => ({ messageId: 1, disposition: 'queued' as const, queue: { revision: 1, messages: [], failedTurn: null } }));
    const scheduler = createConversationWakeupScheduler({
      db,
      manager: { deliverWakeup } as never,
      bus: new EventEmitter(),
      tickMs: 60_000,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    } as never);
    const insert = db.prepare("INSERT INTO conversation_wakeups(id,conversation_id,wake_key,reason,scheduled_for,actor_user_id) VALUES(?,?,?,?,datetime('now','-1 minute'),1)");
    insert.run('w1', 'clara', 'huddle:h1', 'New huddle posts');
    insert.run('w2', 'clara', 'my-follow-up', 'Finish Mackenzie’s request');
    scheduler.start();
    scheduler.stop?.();
    const targets = (deliverWakeup.mock.calls as unknown as [ConversationRow, string, string][]).map(([c, , id]) => [id, c.id]);
    expect(targets).toContainEqual(['w1', lane.id]);
    expect(targets).toContainEqual(['w2', 'clara']);
    expect((db.prepare("SELECT conversation_id FROM conversation_wakeups WHERE id='w1'").get() as { conversation_id: string }).conversation_id).toBe('clara');
  });
});

function fakeProvider() {
  const turns: Array<{ spec: TurnSpec; finish: () => void }> = [];
  const adapter: ProviderAdapter = {
    id: 'claude',
    mintSessionId: () => crypto.randomUUID(),
    readTranscript: async () => [],
    runTurn(spec) {
      let finish!: () => void;
      const done = new Promise<void>((r) => (finish = r));
      turns.push({ spec, finish });
      return { done, kill: () => finish(), respondToApproval: () => true };
    },
  };
  return { turns, adapter };
}

describe('human priority and lane parity', () => {
  function managerWith(adapter: ProviderAdapter, materialize = vi.fn((..._args: unknown[]) => ({ mcpConfigPath: null, settingsPath: null, developerInstructions: 'fixed', instructionHash: null }))) {
    const manager = createConversationManager({
      db,
      adapters: { claude: adapter },
      resolveWorkspace: () => ({ workspaceDir: '/tmp', assistantSlug: 'assistant', elevated: false }),
      materialize: materialize as never,
      log: { warn: () => {}, error: () => {} },
    });
    return { manager, materialize };
  }

  it('runs a restricted employee\'s turn on the bot\'s tools without giving it the owner\'s authority', async () => {
    db.prepare("INSERT INTO employee_workspaces(user_id) VALUES(2)").run();
    db.prepare("INSERT INTO employee_bot_access(user_id,conversation_id) VALUES(2,'clara')").run();
    const { turns, adapter } = fakeProvider();
    const { manager, materialize } = managerWith(adapter);

    expect(manager.postMessage(row('clara'), 'File the claim', 2).disposition).toBe('running');
    await tick();
    const call = materialize.mock.calls[0]!;
    expect(resolveAgentTokenContext(db, call[1] as string)?.email).toBe('owner@example.com');
    expect(call[6]).toBe(1);
    // Secret tools still follow the person who asked.
    expect(call[3]).toBe(2);
    expect(call[4]).toContain('This message is from Other');
    expect(db.prepare("SELECT actor_user_id FROM pending_turns WHERE conversation_id='clara'").get()).toEqual({ actor_user_id: 2 });
    expect(turnMayStartBuild(db, 'clara')).toBe(false);
    expect(turns).toHaveLength(1);
  });

  it('keeps a restricted employee\'s identity on a bot they were not granted', async () => {
    db.prepare("INSERT INTO employee_workspaces(user_id) VALUES(2)").run();
    const { adapter } = fakeProvider();
    const { manager, materialize } = managerWith(adapter);

    manager.postMessage(row('clara'), 'File the claim', 2);
    await tick();
    const call = materialize.mock.calls[0]!;
    expect(resolveAgentTokenContext(db, call[1] as string)?.email).toBe('other@example.com');
    expect(call[6]).toBe(2);
    expect(call[4]).toBeNull();
  });

  it('keeps the actor\'s identity for ordinary members and owners', async () => {
    const { adapter } = fakeProvider();
    const { manager, materialize } = managerWith(adapter);

    manager.postMessage(row('clara'), 'Hello', 2);
    await tick();
    expect(resolveAgentTokenContext(db, materialize.mock.calls[0]![1] as string)?.email).toBe('other@example.com');
  });

  it('starts a human turn immediately while the lane works, and the lane waits behind human work', async () => {
    const { turns, adapter } = fakeProvider();
    const { manager, materialize } = managerWith(adapter);
    const lane = enable();
    // Started by another user's routine: the lane still gets the bot owner's connectors.
    expect(manager.deliverWakeup(lane, 'Run your routine', 'w-1', 2).disposition).toBe('running');
    await tick();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.spec.nativeSessionId).toBe(lane.native_session_id);
    // Same identity, skills, memory and connectors: materialized as the bot,
    // in a separate execution session with its own spawn files.
    expect(materialize.mock.calls[0]![2]).toBe('clara');
    expect(materialize.mock.calls[0]![5]).toBe(lane.id);
    expect(materialize.mock.calls[0]![3]).toBe(2);
    expect(materialize.mock.calls[0]![6]).toBe(1);
    expect(turns[0]!.spec.developerInstructions).toContain('bot lane');
    expect(turns[0]!.spec.developerInstructions).toContain('surface_to_human');

    const human = manager.postMessage(row('clara'), 'Mackenzie: please enter this bill');
    expect(human.disposition).toBe('running');
    await tick();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.spec.nativeSessionId).toBe('session-clara');
    expect(materialize.mock.calls[1]![5]).toBeUndefined();
    expect(materialize.mock.calls[1]![6]).toBe(1); // the human chat keeps its turn actor

    // Lane work arriving while the human turn runs waits for it.
    const queued = manager.deliverWakeup(lane, 'Next routine', 'w-2', 1);
    expect(queued.disposition).toBe('queued');
    turns[0]!.finish();
    await tick();
    expect(turns).toHaveLength(2);
    turns[1]!.finish();
    await tick();
    expect(turns).toHaveLength(3);
    expect(turns[2]!.spec.nativeSessionId).toBe(lane.native_session_id);
    turns[2]!.finish();
    await tick();
  });

  it('runs task chats beside a busy main chat up to the per-bot cap, and a human note waits only for other notes', async () => {
    const { turns, adapter } = fakeProvider();
    const { manager } = managerWith(adapter);
    const lane = enable();
    const user = db.prepare('SELECT * FROM users WHERE id=1').get() as UserRow;
    const made = createTaskService(db).intake({ user, conversationId: 'clara' }, { items: [1, 2, 3, 4, 5, 6].map((n) => ({ title: `Case ${n}`, case_key: `C${n}` })), source: 'human_dump' }).created;
    const chat = (n: number) => row(made[n]!.task_conversation_id!);
    const noteWake = (n: number) => {
      const id = crypto.randomUUID();
      db.prepare("INSERT INTO conversation_wakeups(id,conversation_id,actor_user_id,wake_key,reason,scheduled_for) VALUES(?,?,1,?,'note',datetime('now'))").run(id, 'clara', `bot-task:${made[n]!.id}:discuss:${id}`);
      return id;
    };
    // The bot is busy: its bot lane runs a huddle wake and its main chat runs a human turn.
    manager.deliverWakeup(lane, 'Huddle post', 'w-huddle', 1);
    await tick();
    manager.postMessage(row('clara'), 'Human in the main chat');
    await tick();
    expect(turns).toHaveLength(2);
    // A long main-chat turn no longer freezes the bot's task chats: automated task work starts too.
    expect(manager.deliverWakeup(chat(0), 'Start this task', 'w-start', 1).disposition).not.toBe('duplicate');
    await tick();
    expect(turns).toHaveLength(3);
    expect(turns[2]!.spec.nativeSessionId).toBe(chat(0).native_session_id);
    // Human notes on four tasks start right away (notes count only against other notes).
    for (const n of [1, 2, 3, 4]) manager.deliverWakeup(chat(n), 'Nick wrote on task', noteWake(n), 1);
    await tick();
    expect(turns.map((t) => t.spec.nativeSessionId).slice(3)).toEqual([1, 2, 3, 4].map((n) => chat(n).native_session_id));
    // Bot-to-bot traffic queued behind the busy main chat never holds the task chats back.
    expect(manager.postMessage(row('clara'), 'Nightly margin flags', 1, { kind: 'agent', from: 'Anna', to: 'Clara', sourceConversationId: 'anna' }).disposition).toBe('queued');
    expect(manager.queueSnapshot('clara').messages).toHaveLength(1);
    // A fifth note waits for one of the four notes to finish, never for the main chat.
    manager.deliverWakeup(chat(5), 'Nick wrote on task', noteWake(5), 1);
    await tick();
    expect(turns).toHaveLength(7);
    turns[3]!.finish();
    await tick();
    expect(turns).toHaveLength(8);
    expect(turns[7]!.spec.nativeSessionId).toBe(chat(5).native_session_id);
    for (const t of turns) t.finish();
    await tick();
  });

  describe('incoming work against a bot\'s own wake-ups', () => {
    function tasksFor(count: number) {
      const user = db.prepare('SELECT * FROM users WHERE id=1').get() as UserRow;
      const made = createTaskService(db).intake({ user, conversationId: 'clara' }, { items: Array.from({ length: count }, (_, n) => ({ title: `Case ${n}`, case_key: `C${n}` })), source: 'human_dump' }).created;
      return (n: number) => row(made[n]!.task_conversation_id!);
    }
    const fromAnna = { kind: 'agent' as const, from: 'Anna', to: 'Clara', sourceConversationId: 'anna' };
    const age = (minutes: number) => db.prepare(`UPDATE queued_messages SET created_at=datetime('now','-${minutes} minutes')`).run();

    it('holds a fresh bot message behind busy task chats, then runs it beside them once it has waited 10 minutes', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const chat = tasksFor(6);
      // Every task slot is busy with wake-ups (hourly re-checks).
      for (const n of [0, 1, 2, 3]) manager.deliverWakeup(chat(n), 'Re-check', `w-${n}`, 1);
      await tick();
      expect(turns).toHaveLength(4);
      // A fresh bot message waits; the next due wake-up still takes a freed slot first (task-notes-first order kept).
      expect(manager.postMessage(lane, 'Voice intake: call 7BXG2X', 1, fromAnna).disposition).toBe('queued');
      manager.deliverWakeup(chat(4), 'Re-check', 'w-4', 1);
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(5);
      expect(turns[4]!.spec.nativeSessionId).toBe(chat(4).native_session_id);
      expect(manager.queueSnapshot(lane.id).messages).toHaveLength(1);
      // After 10 minutes it no longer waits for the task chats, even with newer wake-ups queued.
      age(11);
      manager.deliverWakeup(chat(5), 'Re-check', 'w-5', 1);
      turns[1]!.finish();
      await tick();
      expect(turns.map((t) => t.spec.nativeSessionId)).toContain(lane.native_session_id);
      expect(manager.queueSnapshot(lane.id).messages).toHaveLength(0);
      // Wake-ups are not starved either: the newer one still got the freed task slot.
      expect(turns.map((t) => t.spec.nativeSessionId)).toContain(chat(5).native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('still waits for the bot\'s main chat and other bot sessions after 10 minutes', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const other = ensureCoordination(db, row('anna'), row('clara'));
      expect(manager.deliverWakeup(row(other.lane.conversation_id), 'Anna asks', 'w-other', 1).disposition).toBe('running');
      await tick();
      expect(manager.postMessage(lane, 'Voice intake', 1, fromAnna).disposition).toBe('queued');
      age(11);
      manager.postMessage(lane, 'Second', 1, fromAnna);
      await tick();
      expect(turns).toHaveLength(1);
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(lane.native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('runs an aged message in a coordination lane before the bot lane\'s next back-to-back wake-up', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const other = ensureCoordination(db, row('anna'), row('clara'));
      const coord = row(other.lane.conversation_id);
      expect(manager.deliverWakeup(lane, 'AutoShip candidate 1', 'w-1', 1).disposition).toBe('running');
      await tick();
      expect(manager.postMessage(coord, 'Sage: SPOT3 ready', 1, fromAnna).disposition).toBe('queued');
      manager.deliverWakeup(lane, 'AutoShip candidate 2', 'w-2', 1);
      // Fresh: the lane's own wake-ups keep their turn order.
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(lane.native_session_id);
      // Once the message has waited 10 minutes, the next wake-up yields to it.
      age(11);
      manager.deliverWakeup(lane, 'AutoShip candidate 3', 'w-3', 1);
      turns[1]!.finish();
      await tick();
      expect(turns).toHaveLength(3);
      expect(turns[2]!.spec.nativeSessionId).toBe(coord.native_session_id);
      expect(manager.queueSnapshot(coord.id).messages).toHaveLength(0);
      // The yielded wake-up still runs right after.
      turns[2]!.finish();
      await tick();
      expect(turns).toHaveLength(4);
      expect(turns[3]!.spec.nativeSessionId).toBe(lane.native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('starts an aged bot message on its own once 10 minutes pass, without waiting for a task turn to end', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
      try {
        const { turns, adapter } = fakeProvider();
        const { manager } = managerWith(adapter);
        const lane = enable();
        const chat = tasksFor(1);
        manager.deliverWakeup(chat(0), 'Long re-check', 'w-long', 1);
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.postMessage(lane, 'Voice intake', 1, fromAnna).disposition).toBe('queued');
        await vi.advanceTimersByTimeAsync(9 * 60_000);
        expect(turns).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(turns).toHaveLength(2);
        expect(turns[1]!.spec.nativeSessionId).toBe(lane.native_session_id);
        for (const t of turns) t.finish();
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        vi.useRealTimers();
      }
    });

    // Build #1283: a bot lane's wake-ups age too, so a steady stream of aged sibling messages cannot starve them.
    const ageWhere = (conversationId: string, minutes: number) =>
      db.prepare(`UPDATE queued_messages SET created_at=datetime('now','-${minutes} minutes') WHERE conversation_id=?`).run(conversationId);
    const ageRow = (prompt: string, minutes: number) =>
      db.prepare(`UPDATE queued_messages SET created_at=datetime('now','-${minutes} minutes') WHERE prompt LIKE ?`).run(`%${prompt}%`);

    it('runs a bot-lane wake-up that has waited 30 minutes before a sibling message that has waited 12', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const coord = row(ensureCoordination(db, row('anna'), row('clara')).lane.conversation_id);
      expect(manager.deliverWakeup(coord, 'Anna asks', 'w-hold', 1).disposition).toBe('running');
      await tick();
      expect(manager.deliverWakeup(lane, 'Hourly re-check', 'w-lane', 1).disposition).toBe('queued');
      expect(manager.postMessage(coord, 'Voice alert', 1, fromAnna).disposition).toBe('queued');
      ageWhere(lane.id, 31);
      ageWhere(coord.id, 12);
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(lane.native_session_id);
      // The sibling message runs right after.
      turns[1]!.finish();
      await tick();
      expect(turns).toHaveLength(3);
      expect(turns[2]!.spec.nativeSessionId).toBe(coord.native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('still lets a 12-minute sibling message go before a 5-minute wake-up', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const coord = row(ensureCoordination(db, row('anna'), row('clara')).lane.conversation_id);
      expect(manager.deliverWakeup(coord, 'Anna asks', 'w-hold', 1).disposition).toBe('running');
      await tick();
      manager.deliverWakeup(lane, 'Hourly re-check', 'w-lane', 1);
      manager.postMessage(coord, 'Voice alert', 1, fromAnna);
      ageWhere(lane.id, 5);
      ageWhere(coord.id, 12);
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(coord.native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('runs a 30-minute wake-up within one slot turnover despite continuous aged sibling inflow', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const coord = row(ensureCoordination(db, row('anna'), row('clara')).lane.conversation_id);
      expect(manager.deliverWakeup(coord, 'Anna asks', 'w-hold', 1).disposition).toBe('running');
      await tick();
      manager.deliverWakeup(lane, 'Hourly re-check', 'w-lane', 1);
      for (const n of [1, 2, 3]) manager.postMessage(coord, `Alert copy ${n}`, 1, fromAnna);
      ageRow('Alert copy 1', 25);
      ageRow('Alert copy 2', 20);
      ageRow('Alert copy 3', 15);
      ageWhere(lane.id, 20);
      // At 20 minutes the wake-up still yields to the 25-minute message.
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(coord.native_session_id);
      // More aged copies keep arriving; once the wake-up passes 30 minutes it takes the next free slot.
      manager.postMessage(coord, 'Alert copy 4', 1, fromAnna);
      ageRow('Alert copy 4', 29);
      ageWhere(lane.id, 31);
      turns[1]!.finish();
      await tick();
      expect(turns).toHaveLength(3);
      expect(turns[2]!.spec.nativeSessionId).toBe(lane.native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('runs the oldest aged head first among several idle sibling sessions', async () => {
      db.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,channel,visibility) VALUES('sage',1,1,'sage','claude','session-sage','web','team')").run();
      db.prepare("INSERT INTO bot_registrations(conversation_id,name,active,registered_by) VALUES('sage','Sage',1,1)").run();
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      const lane = enable();
      const fromAnnaCoord = row(ensureCoordination(db, row('anna'), row('clara')).lane.conversation_id);
      const fromSageCoord = row(ensureCoordination(db, row('sage'), row('clara')).lane.conversation_id);
      expect(manager.deliverWakeup(lane, 'Long re-check', 'w-hold', 1).disposition).toBe('running');
      await tick();
      manager.postMessage(fromAnnaCoord, 'Anna: newer', 1, fromAnna);
      manager.postMessage(fromSageCoord, 'Sage: older', 1, { kind: 'agent', from: 'Sage', to: 'Clara', sourceConversationId: 'sage' });
      ageWhere(fromAnnaCoord.id, 12);
      ageWhere(fromSageCoord.id, 40);
      turns[0]!.finish();
      await tick();
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(fromSageCoord.native_session_id);
      turns[1]!.finish();
      await tick();
      expect(turns).toHaveLength(3);
      expect(turns[2]!.spec.nativeSessionId).toBe(fromAnnaCoord.native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });

    it('starts a wake-up on its own once it has waited 30 minutes, without waiting for a task turn to end', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
      try {
        const { turns, adapter } = fakeProvider();
        const { manager } = managerWith(adapter);
        const lane = enable();
        const chat = tasksFor(1);
        manager.deliverWakeup(chat(0), 'Long re-check', 'w-long', 1);
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.deliverWakeup(lane, 'Hourly re-check', 'w-lane', 1).disposition).toBe('queued');
        await vi.advanceTimersByTimeAsync(29 * 60_000);
        expect(turns).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(turns).toHaveLength(2);
        expect(turns[1]!.spec.nativeSessionId).toBe(lane.native_session_id);
        for (const t of turns) t.finish();
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the last task slot free from wake-ups while a message waits in a task chat', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      enable();
      const chat = tasksFor(6);
      for (const n of [0, 1, 2, 3]) manager.deliverWakeup(chat(n), 'Re-check', `w-${n}`, 1);
      await tick();
      // Task 4 has a wake-up queued first; task 5 then gets a bot message. Both wait at the cap.
      expect(manager.deliverWakeup(chat(4), 'Re-check', 'w-4', 1).disposition).toBe('queued');
      expect(manager.postMessage(chat(5), 'Anna: the customer called back', 1, fromAnna).disposition).toBe('queued');
      turns[0]!.finish();
      await tick();
      // The freed slot goes to the message, not to the older wake-up.
      expect(turns).toHaveLength(5);
      expect(turns[4]!.spec.nativeSessionId).toBe(chat(5).native_session_id);
      // The wake-up runs as soon as another slot frees.
      turns[1]!.finish();
      await tick();
      expect(turns).toHaveLength(6);
      expect(turns[5]!.spec.nativeSessionId).toBe(chat(4).native_session_id);
      for (const t of turns) t.finish();
      await tick();
    });
  });

  it('keeps a bot message’s urgent class through the durable queue', () => {
    const { adapter } = fakeProvider();
    const { manager } = managerWith(adapter);
    const { lane } = ensureCoordination(db, row('anna'), row('clara'));
    manager.postMessage(row('clara'), 'Human busy');
    manager.queueMessage(row(lane.conversation_id), 'Urgent', 1, { kind: 'agent', from: 'Anna', to: 'Clara', sourceConversationId: 'anna', priority: 'urgent' }, 'u');
    const stored = db.prepare('SELECT origin_json FROM queued_messages WHERE conversation_id=?').get(lane.conversation_id) as { origin_json: string };
    expect(JSON.parse(stored.origin_json)).toMatchObject({ priority: 'urgent' });
    expect(manager.queueSnapshot(lane.conversation_id).messages[0]!.origin).toMatchObject({ priority: 'urgent' });
  });

  it('keeps the old one-at-a-time order for a chat that is not a registered bot', async () => {
    const { turns, adapter } = fakeProvider();
    const { manager } = managerWith(adapter);
    registered('clara', false);
    const { lane } = ensureCoordination(db, row('anna'), row('clara'));
    manager.queueMessage(row(lane.conversation_id), 'Anna lookup', 1, { kind: 'agent', from: 'Anna', to: 'Clara', sourceConversationId: 'anna' }, 'k1');
    await tick();
    expect(turns).toHaveLength(1);
    expect(manager.postMessage(row('clara'), 'Human').disposition).toBe('queued');
    turns[0]!.finish();
    await tick();
    expect(turns).toHaveLength(2);
    turns[1]!.finish();
    await tick();
  });

  // Build #1306: an owner chat with queued work yielded to its aged lane, and the lane waited for the
  // owner's queue, so neither ever started (chat 72f4fe16 froze for 15 hours).
  describe('owner and coordination lane never wait on each other', () => {
    const fromAnna = { kind: 'agent' as const, from: 'Anna', to: 'Clara', sourceConversationId: 'anna' };
    const ageLane = (laneId: string, minutes: number) =>
      db.prepare(`UPDATE queued_messages SET created_at=datetime('now','-${minutes} minutes') WHERE conversation_id=?`).run(laneId);

    it('runs the owner\'s queued message, then drains the aged lane message', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      registered('clara', false);
      const { lane } = ensureCoordination(db, row('anna'), row('clara'));
      const laneRow = row(lane.conversation_id);
      expect(manager.postMessage(row('clara'), 'Long build').disposition).toBe('running');
      await tick();
      expect(manager.queueMessage(laneRow, 'Hold sign-off', 1, fromAnna, 'k-hold').disposition).toBe('queued');
      ageLane(laneRow.id, 60);
      turns[0]!.finish();
      await tick();
      // The finished owner turn handed the slot to the lane, which is fine; now the owner gets new work.
      expect(turns).toHaveLength(2);
      expect(turns[1]!.spec.nativeSessionId).toBe(laneRow.native_session_id);
      turns[1]!.finish();
      await tick();
      expect(manager.queueSnapshot(laneRow.id).messages).toHaveLength(0);
      // Again, but the owner's next item is queued before the family kick runs.
      expect(manager.postMessage(row('clara'), 'Second build').disposition).toBe('running');
      await tick();
      manager.queueMessage(laneRow, 'Hold again', 1, fromAnna, 'k-hold-2');
      ageLane(laneRow.id, 60);
      turns[2]!.finish();
      expect(manager.postMessage(row('clara'), 'we stuck?').disposition).not.toBe('duplicate');
      await tick();
      expect(turns).toHaveLength(4);
      expect(turns[3]!.spec.nativeSessionId).toBe(row('clara').native_session_id);
      turns[3]!.finish();
      await tick();
      expect(turns).toHaveLength(5);
      expect(turns[4]!.spec.nativeSessionId).toBe(laneRow.native_session_id);
      expect(manager.queueSnapshot(laneRow.id).messages).toHaveLength(0);
      turns[4]!.finish();
      await tick();
    });

    it('starts a build retry queued right after a timed-out turn, then the aged lane message', async () => {
      const { turns, adapter } = fakeProvider();
      const { manager } = managerWith(adapter);
      registered('clara', false);
      const { lane } = ensureCoordination(db, row('anna'), row('clara'));
      const laneRow = row(lane.conversation_id);
      manager.postMessage(row('clara'), 'Build #1300');
      await tick();
      manager.queueMessage(laneRow, 'Astra eval', 1, fromAnna, 'k-eval');
      ageLane(laneRow.id, 6 * 60);
      const job = Number(db.prepare("INSERT INTO build_queue(user_id,conversation_id,title,brief,status,dispatch_id) VALUES(1,'clara','Build','Brief','running','dispatch-retry')").run().lastInsertRowid);
      db.prepare("INSERT INTO build_dispatches(id,job_id,conversation_id) VALUES('dispatch-retry',?,'clara')").run(job);
      // The turn ends and the build queue requeues its retry in the same tick, before any family kick.
      turns[0]!.finish();
      manager.dispatchBuild(row('clara'), 'Retry build #1300', 1, {
        kind: 'build_queue', from: 'Build queue', to: 'assistant', buildDispatchId: 'dispatch-retry',
      } as never);
      await tick();
      expect(turns.length).toBeGreaterThanOrEqual(2);
      const ran = new Set(turns.map((t) => t.spec.nativeSessionId));
      // Whichever started first, the other drains as soon as it finishes.
      turns[1]!.finish();
      await tick();
      expect(turns).toHaveLength(3);
      for (const t of turns) ran.add(t.spec.nativeSessionId);
      expect(ran).toContain(row('clara').native_session_id);
      expect(ran).toContain(laneRow.native_session_id);
      expect(manager.queueSnapshot('clara').messages).toHaveLength(0);
      expect(manager.queueSnapshot(laneRow.id).messages).toHaveLength(0);
      for (const t of turns) t.finish();
      await tick();
    });
  });

  it('gives the human chat surfaced lines as reference context once, and shows them in its history', async () => {
    const { turns, adapter } = fakeProvider();
    const { manager } = managerWith(adapter);
    const lane = enable();
    const thread = botLaneOfConversation(db, lane.id)!.thread_id;
    surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: thread, kind: 'urgent', sourceLabel: 'Anna', summary: 'QuickBooks login expired; bills cannot post', requestKey: 'k1' });
    manager.postMessage(row('clara'), 'What needs me?');
    await tick();
    expect(turns[0]!.spec.prompt).toContain('Urgent from Anna: QuickBooks login expired');
    expect(turns[0]!.spec.displayPrompt).not.toContain('QuickBooks');
    turns[0]!.finish();
    await tick();
    manager.postMessage(row('clara'), 'Thanks');
    await tick();
    expect(turns[1]!.spec.prompt).not.toContain('QuickBooks');
    turns[1]!.finish();
    await tick();
    const history = await manager.snapshot(row('clara'));
    expect(history).toContainEqual(expect.objectContaining({ type: 'notice', message: 'Urgent from Anna: QuickBooks login expired; bills cannot post', coordinationThreadId: thread }));
    expect(await manager.snapshot(lane)).not.toContainEqual(expect.objectContaining({ type: 'notice' }));
  });
});

describe('surfaced lines', () => {
  it('are one short line, idempotent per key, and sorted among human turns', () => {
    const lane = enable();
    const first = surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'result', sourceLabel: 'bot lane', summary: `Posted 12 bills\n\n${'x'.repeat(400)}`, requestKey: 'k' });
    expect(first.row.summary.length).toBeLessThanOrEqual(240);
    expect(first.row.summary).not.toContain('\n');
    expect(surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'result', sourceLabel: 'bot lane', summary: `Posted 12 bills\n\n${'x'.repeat(400)}`, requestKey: 'k' }).duplicate).toBe(true);
    expect(() => surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'result', sourceLabel: 'bot lane', summary: 'Other', requestKey: 'k' })).toThrow('different');
    const events: ConversationEvent[] = [
      { type: 'turn_started', turnId: 'a', role: 'user', text: 'before', at: '2000-01-01T00:00:00.000Z' } as ConversationEvent,
      { type: 'turn_started', turnId: 'b', role: 'user', text: 'after', at: '2999-01-01T00:00:00.000Z' } as ConversationEvent,
    ];
    const spliced = spliceSurfacedNotices(events, surfacedRows(db, 'clara'));
    expect(spliced.map((e) => e.type)).toEqual(['turn_started', 'notice', 'turn_started']);
    expect(takeSurfacedContext(db, 'clara')).toContain('Result from bot lane: Posted 12 bills');
    expect(takeSurfacedContext(db, 'clara')).toBeNull();
  });

  it('keeps a digest multi-line and capped, with only its first lines in the human context', () => {
    const lane = enable();
    const body = `Recommended: approve the REM quote\r\n\r\n\r\n1. REM #100117957 $412\n2. LaVanture invoice SV1436318\nVendor pricing/MAP: none\n4. extra   \n${'y'.repeat(5000)}`;
    const { row: digest } = surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'digest', sourceLabel: 'bot lane', summary: body, requestKey: 'digest-1' });
    expect(digest.kind).toBe('digest');
    expect(digest.summary.length).toBeLessThanOrEqual(4000);
    expect(digest.summary).not.toContain('\r');
    expect(digest.summary.startsWith('Recommended: approve the REM quote\n\n1. REM #100117957 $412\n2.')).toBe(true);
    expect(digest.summary).toContain('\n4. extra\n');
    expect(surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'digest', sourceLabel: 'bot lane', summary: body, requestKey: 'digest-1' })).toMatchObject({ duplicate: true, row: { id: digest.id } });
    expect(() => surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'digest', sourceLabel: 'bot lane', summary: 'Changed', requestKey: 'digest-1' })).toThrow('different');
    expect(() => surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'digest', sourceLabel: 'bot lane', summary: ' \n\n ', requestKey: 'digest-2' })).toThrow('summary');
    expect(surfacedNotice(digest)).toMatchObject({ type: 'notice', format: 'digest', message: expect.stringMatching(/^Digest from bot lane:\n\nRecommended/) });
    const context = takeSurfacedContext(db, 'clara')!;
    expect(context).toContain(`Digest from bot lane (receipt ${digest.id}): Recommended: approve the REM quote / 1. REM #100117957 $412 / 2. LaVanture invoice SV1436318 …`);
    expect(context).not.toContain('Vendor pricing/MAP');
  });

  it('lists only the bot’s own receipts, by kind and time, without the internal key prefix', () => {
    const lane = enable();
    const other = ensureBotLane(db, row('anna'));
    surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'result', sourceLabel: 'bot lane', summary: 'Older result', requestKey: `lane:${lane.id}:r1` });
    db.prepare("UPDATE bot_lane_surfaced SET created_at='2026-11-02T12:00:00.000Z'").run();
    const { row: digest } = surfaceToHuman(db, { ownerId: 'clara', laneConversationId: lane.id, threadId: null, kind: 'digest', sourceLabel: 'bot lane', summary: '8 AM digest\n1. one', requestKey: `lane:${lane.id}:digest-20261103-0800` });
    surfaceToHuman(db, { ownerId: 'anna', laneConversationId: other.id, threadId: null, kind: 'digest', sourceLabel: 'bot lane', summary: 'Anna digest', requestKey: 'a' });
    expect(surfacedReceipts(db, 'clara').map((r) => r.first_line)).toEqual(['8 AM digest', 'Older result']);
    expect(surfacedReceipts(db, 'clara', { kind: 'digest' })).toEqual([
      { id: digest.id, kind: 'digest', request_key: 'digest-20261103-0800', created_at: digest.created_at, first_line: '8 AM digest' },
    ]);
    expect(surfacedReceipts(db, 'clara', { since: '2026-11-02T13:00:00.000Z' }).map((r) => r.id)).toEqual([digest.id]);
    expect(surfacedReceipts(db, 'clara', { limit: 1 })).toHaveLength(1);
  });
});

describe('digest migration', () => {
  it('widens the surfaced kinds and keeps every existing row, id and delivery mark', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-digest-mig-'));
    const old = new Database(':memory:');
    try {
      for (const f of fs.readdirSync(migrations)) if (f < '0193_') fs.copyFileSync(path.join(migrations, f), path.join(dir, f));
      migrate(old, dir);
      old.prepare("INSERT INTO users(id,email,display_name,role) VALUES(1,'o@example.com','O','owner')").run();
      old.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,channel,visibility) VALUES('c',1,1,'c','claude','s','web','team')").run();
      old.prepare("INSERT INTO bot_lane_surfaced(id,owner_id,kind,source_label,summary,request_key,created_at,context_delivered_at) VALUES(7,'c','urgent','Anna','Due today','k7','2026-11-01T00:00:00.000Z','2026-11-01T00:01:00.000Z')").run();
      expect(() => old.prepare("INSERT INTO bot_lane_surfaced(owner_id,kind,source_label,summary,request_key) VALUES('c','digest','x','y','z')").run()).toThrow();
      fs.copyFileSync(path.join(migrations, '0193_bot_lane_digest.sql'), path.join(dir, '0193_bot_lane_digest.sql'));
      migrate(old, dir);
      expect(old.prepare('SELECT * FROM bot_lane_surfaced').all()).toEqual([
        { id: 7, owner_id: 'c', lane_conversation_id: null, thread_id: null, kind: 'urgent', source_label: 'Anna', summary: 'Due today', request_key: 'k7', created_at: '2026-11-01T00:00:00.000Z', context_delivered_at: '2026-11-01T00:01:00.000Z' },
      ]);
      old.prepare("INSERT INTO bot_lane_surfaced(owner_id,kind,source_label,summary,request_key) VALUES('c','digest','x','y','z')").run();
      expect(() => old.prepare("INSERT INTO bot_lane_surfaced(owner_id,kind,source_label,summary,request_key) VALUES('c','result','x','y','k7')").run()).toThrow(/UNIQUE/);
      expect(old.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='bot_lane_surfaced_owner'").get()).toBeTruthy();
    } finally {
      old.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('bot lane API', () => {
  async function api(identity: () => Record<string, unknown>) {
    const bus = new EventEmitter();
    const shown: Array<[string, ConversationEvent]> = [];
    bus.on('event', (id: string, event: ConversationEvent) => shown.push([id, event]));
    let n = 0;
    const queueMessage = vi.fn(async (conversationId: string, text: string, actor: number, origin: unknown, key: string) => {
      const prior = db.prepare('SELECT message_id FROM coordination_deliveries WHERE conversation_id=? AND request_key=?').get(conversationId, key) as { message_id: number } | undefined;
      if (prior) return { messageId: prior.message_id, disposition: 'duplicate', queue: { revision: 1, messages: [], failedTurn: null } };
      const id = ++n;
      db.prepare('INSERT INTO coordination_deliveries(conversation_id,request_key,payload_hash,message_id) VALUES(?,?,?,?)').run(conversationId, key, JSON.stringify([text, actor, origin]), id);
      return { messageId: id, disposition: 'queued', queue: { revision: 1, messages: [], failedTurn: null } };
    });
    const ctx = {
      db,
      manager: { bus, queueMessage, statusOf: async () => 'idle', snapshot: async () => [] },
      resolveIdentity: async () => identity(),
    } as unknown as AppContext;
    const app = express();
    app.use('/api', createApiRouter(ctx));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (method: string, url: string, body?: unknown) =>
      fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
        .then(async (res) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> }));
    return { call, shown, queueMessage, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it('keeps informational bot messages in the thread and shows urgent ones once, only for a registered bot', async () => {
    const t = await api(() => ({ email: 'owner@example.com', agentConversationId: 'anna' }));
    try {
      // Not a registered bot: urgent is recorded on the message but nothing surfaces.
      registered('clara', false);
      const before = await t.call('POST', '/api/conversations/clara/steer', { text: 'URGENT test while unregistered', priority: 'urgent', request_key: 'u0' });
      expect(before.body.surfacedToHuman).toBe(false);
      registered('clara', true);
      const info = await t.call('POST', '/api/conversations/clara/steer', { text: '[TEST] informational: inbox count is 12', request_key: 'i1' });
      expect(info.status).toBe(200);
      expect(info.body.coordinationThreadId).toBeTruthy();
      expect(info.body.surfacedToHuman).toBeUndefined();
      const urgent = await t.call('POST', '/api/conversations/clara/steer', { text: '[TEST] urgent: vendor payment due today', priority: 'urgent', request_key: 'u1' });
      expect(urgent.body.surfacedToHuman).toBe(true);
      const retry = await t.call('POST', '/api/conversations/clara/steer', { text: '[TEST] urgent: vendor payment due today', priority: 'urgent', request_key: 'u1' });
      // A reused queue row id must not collide with an earlier urgent line.
      db.prepare('DELETE FROM coordination_deliveries').run();
      const reused = await t.call('POST', '/api/conversations/clara/steer', { text: '[TEST] second urgent item', priority: 'urgent', request_key: 'u1b' });
      expect(reused.status).toBe(200);
      db.prepare("DELETE FROM bot_lane_surfaced WHERE summary='[TEST] second urgent item'").run();
      t.shown.pop();
      expect(retry.body.disposition).toBe('duplicate');
      expect(retry.body.coordinationThreadId).toBe(urgent.body.coordinationThreadId);
      expect(surfacedRows(db, 'clara').map((r) => r.summary)).toEqual(['[TEST] urgent: vendor payment due today']);
      expect(t.shown).toEqual([['clara', expect.objectContaining({ type: 'notice', message: 'Urgent from Anna: [TEST] urgent: vendor payment due today', coordinationThreadId: urgent.body.coordinationThreadId })]]);
      expect(t.shown).toHaveLength(1);
      // The urgent class rides on the message itself and is part of its key.
      expect(t.queueMessage.mock.calls[2]![3]).toMatchObject({ priority: 'urgent' });
      expect(t.queueMessage.mock.calls[1]![3]).not.toHaveProperty('priority');
      // An unregistered sender is named by its agent, never its long chat title.
      db.prepare("UPDATE bot_registrations SET active=0 WHERE conversation_id='anna'").run();
      db.prepare("UPDATE conversations SET title='Queue this long request and ship it' WHERE id='anna'").run();
      await t.call('POST', '/api/conversations/clara/steer', { text: '[TEST] urgent from an unregistered chat', priority: 'urgent', request_key: 'u2' });
      expect(t.shown.at(-1)![1]).toMatchObject({ message: expect.stringMatching(/^Urgent from Assistant: /) });
      expect((await t.call('POST', '/api/conversations/clara/steer', { text: 'x', priority: 'loud' })).status).toBe(400);
    } finally {
      await t.close();
    }
  });

  it('lets only a registered bot’s lane surface a line, with no per-bot switch', async () => {
    let identity: Record<string, unknown> = { email: 'owner@example.com', agentConversationId: 'clara' };
    const t = await api(() => identity);
    try {
      // The opt-in route is gone.
      expect((await t.call('PUT', '/api/conversations/clara/bot-lane', { enabled: false, authority_note: 'x' })).status).toBe(404);
      const lane = ensureBotLane(db, row('clara'));
      expect((await t.call('GET', '/api/conversations/clara/bot-lane')).body).toMatchObject({ enabled: true, laneConversationId: lane.id });

      expect((await t.call('POST', '/api/bot-lane/surface', { summary: 'From the human chat', kind: 'result', request_key: 'h' })).status).toBe(400);
      identity = { email: 'owner@example.com', agentConversationId: 'clara', agentExecutionConversationId: lane.id };
      const shown = await t.call('POST', '/api/bot-lane/surface', { summary: 'Inbox pass done: 9 archived, 2 need you', kind: 'result', request_key: 'pass-1' });
      expect(shown.status).toBe(200);
      expect(shown.body.shown).toBe('Result from bot lane: Inbox pass done: 9 archived, 2 need you');
      expect((await t.call('POST', '/api/bot-lane/surface', { summary: 'Inbox pass done: 9 archived, 2 need you', kind: 'result', request_key: 'pass-1' })).body.duplicate).toBe(true);
      expect(t.shown).toHaveLength(1);
      expect((await t.call('POST', '/api/bot-lane/surface', { summary: '', kind: 'result', request_key: 'e' })).status).toBe(400);
      expect(shown.body).toMatchObject({ id: expect.any(Number), kind: 'result', created_at: expect.any(String) });
      const digest = await t.call('POST', '/api/bot-lane/surface', { summary: 'Recommended: none\n1. Vendor pricing/MAP: none', kind: 'digest', request_key: 'digest-1' });
      expect(digest.status).toBe(200);
      expect(digest.body).toMatchObject({ kind: 'digest', duplicate: false, shown: 'Digest from bot lane:\n\nRecommended: none\n1. Vendor pricing/MAP: none' });
      expect(t.shown.at(-1)![1]).toMatchObject({ type: 'notice', format: 'digest' });
      expect((await t.call('POST', '/api/bot-lane/surface', { summary: 'x'.repeat(9000), kind: 'digest', request_key: 'big' })).status).toBe(400);
      expect((await t.call('POST', '/api/bot-lane/surface', { summary: 'x', kind: 'note', request_key: 'n' })).status).toBe(400);
      const receipts = await t.call('GET', '/api/bot-lane/receipts?kind=digest');
      expect(receipts.body.receipts).toEqual([expect.objectContaining({ id: digest.body.id, kind: 'digest', request_key: 'digest-1' })]);
      expect((await t.call('GET', '/api/bot-lane/receipts?kind=other')).status).toBe(400);
      expect((await t.call('GET', '/api/bot-lane/receipts?since=nope')).status).toBe(400);
      // The human chat of the registered bot can read its receipts too.
      identity = { email: 'owner@example.com', agentConversationId: 'clara' };
      expect((await t.call('GET', '/api/bot-lane/receipts')).body.receipts).toHaveLength(2);
      identity = { email: 'owner@example.com', agentConversationId: 'clara', agentExecutionConversationId: lane.id };

      // The lane shows as a bot lane beside the coordination threads.
      identity = { email: 'owner@example.com' };
      const threads = await t.call('GET', '/api/conversations/clara/coordination');
      expect(threads.body.threads).toContainEqual(expect.objectContaining({ label: expect.stringContaining('bot lane') }));
      identity = { email: 'owner@example.com', agentConversationId: 'clara', agentExecutionConversationId: lane.id };
      registered('clara', false);
      expect((await t.call('POST', '/api/bot-lane/surface', { summary: 'Later', kind: 'urgent', request_key: 'later' })).status).toBe(409);
      expect((await t.call('GET', '/api/bot-lane/receipts')).status).toBe(409);
      expect(botLaneConversationId(db, 'clara')).toBe(lane.id); // history kept
    } finally {
      await t.close();
    }
  });
});
