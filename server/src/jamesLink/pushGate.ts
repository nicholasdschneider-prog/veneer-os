import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ThreadRow } from './registry.js';

/**
 * The one push-eligibility gate for James's webhook (build #1350, Nick approved
 * 2026-12-21). It is an allowlist: an event is POSTed only when it is
 *
 *   decision_for_nick   a new decision waiting on Nick, in a thread James started
 *                       or follows, that Nick has not already seen in that chat;
 *   question_for_james  the reply to James's own message (or a scheduled check)
 *                       that asks him something;
 *   final_result        the reply to James's own message, or the end of work in
 *                       a thread he started (no build, wake-up or decision still
 *                       pending there, and not a build-queued/started ack);
 *   failure             something broke (approved action blocked, Brock relay
 *                       down, an unknown system notice) — always urgent;
 *   notify              a notify_james a human in that chat directed;
 *   routine_alert       report_to_james from a run of a routine set to report to James;
 *   test                James's own test push.
 *
 * Everything else is an inbox row James can pull (GET /api/james/inbox) and the
 * 8:30 AM ET digest summarizes. Urgent items (money, customer, phone, order or
 * outage notices, and anything that breaks) bypass both the 10-minute batch
 * window and the 12-per-day cap.
 */

export const PUSH_KINDS = ['decision_for_nick', 'question_for_james', 'final_result', 'failure', 'notify', 'routine_alert', 'test'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export const INBOX_KINDS = [
  'progress', 'build_ack', 'nick_thread', 'wake_chain_stopped', 'approved_action_stuck', 'status_check',
  'duplicate', 'quiet', 'status_changed', 'stale', 'capped',
] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export const COALESCE_MS = 10 * 60_000;
export const DAILY_PUSH_CAP = 12;
export const DEDUPE_MS = 24 * 3_600_000;
/** Nick worked in the chat this recently: an approved-action stall is not news to him. */
export const NICK_ACTIVE_MS = 2 * 3_600_000;

export type GateResult =
  | { push: true; kind: PushKind; urgent: boolean; dedupeKey: string; why: string }
  | { push: false; kind: InboxKind; urgent: false; dedupeKey: string | null; why: string };

export type GateEvent =
  | {
    source: 'reply';
    conversationId: string;
    thread: Pick<ThreadRow, 'started_by' | 'followed'>;
    answersJames: boolean;
    asked: boolean;
    /** Decisions needing Nick that no earlier push carried. */
    needsNick: string[];
    check: boolean;
    text: string;
  }
  | { source: 'system'; conversationId: string; systemKind: string; data?: Record<string, unknown>; text: string }
  | { source: 'notify'; conversationId: string; urgent: boolean; idempotencyKey: string }
  /** report_to_james from a run of a routine the owner set to report to James (build #1351). */
  | { source: 'routine_report'; conversationId: string; urgent: boolean; idempotencyKey: string; routineId: string };

/** System notices that are never pushed: James reads them in the inbox or digest. */
const INBOX_SYSTEM = new Set(['wake_chain_stopped']);
/** System notices that are good news: pushed, but not urgent. */
const CALM_SYSTEM = new Set(['brock_relay_recovered']);

export const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').replace(/\d{4}-\d\d-\d\dt[\d:.]+z/g, '').trim().slice(0, 4000);

/** A short status reply that only says a build was queued, started or is running. */
export function isBuildAck(text: string): boolean {
  const t = text.trim();
  if (t.length > 900) return false;
  const build = /\b(?:build|slot)\b/i.test(t);
  const ack = /\b(?:queued|enqueued|in (?:the )?queue|position \d+|started|is running|now running|in progress|waiting for (?:the|a|its) (?:build )?slot)\b/i.test(t);
  // "I will report when it is done" is still an ack: drop future clauses before looking for a finished result.
  const settled = t.replace(/\b(?:when|once|after|until|as soon as)\b[^.!?\n]*/gi, ' ');
  const finished = /\b(?:done|finished|complete[d]?|deployed|live|pushed|committed|failed|blocked)\b/i.test(settled);
  return build && ack && !finished;
}

/** A human message in this chat (or a task chat it owns) since `sinceIso`. */
export function humanActiveSince(db: Database.Database, conversationId: string, sinceIso: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM james_thread_messages m
      WHERE m.direction = 'to_veneer' AND m.author = 'human' AND m.at > ?
        AND (m.conversation_id = ? OR m.conversation_id IN (SELECT task_conversation_id FROM bot_tasks WHERE owner_conversation_id = ?))
      LIMIT 1`,
  ).get(sinceIso, conversationId, conversationId);
}

/** The turn that just ended was this chat's build turn (its build is still marked running). */
export function isBuildTurn(db: Database.Database, conversationId: string): boolean {
  return !!db.prepare("SELECT 1 FROM build_queue WHERE conversation_id = ? AND status = 'running'").get(conversationId);
}

/**
 * A queued build, pending wake-up or open decision in this chat: the work is
 * not finished yet. A running build is not counted: a reply that ends while
 * its build runs is that build's own turn finishing.
 */
export function hasPendingWork(db: Database.Database, conversationId: string): boolean {
  return !!db.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM build_queue WHERE conversation_id = ? AND status = 'queued')
        OR EXISTS (SELECT 1 FROM conversation_wakeups WHERE conversation_id = ? AND status = 'pending')
        OR EXISTS (SELECT 1 FROM bot_decisions WHERE conversation_id = ? AND state = 'needs_input')`,
  ).get(conversationId, conversationId, conversationId);
}

/** Decisions Nick has not already seen: no human message in that chat since the decision was raised. */
function unseenByNick(db: Database.Database, conversationId: string, ids: string[]): { id: string; version: number }[] {
  const get = db.prepare("SELECT id, version, created_at, updated_at FROM bot_decisions WHERE id = ? AND state = 'needs_input'");
  return ids.flatMap((id) => {
    const d = get.get(id) as { id: string; version: number; created_at: string; updated_at: string } | undefined;
    if (!d) return [];
    const raised = toIso(d.updated_at || d.created_at);
    return humanActiveSince(db, conversationId, raised) ? [] : [{ id: d.id, version: d.version }];
  });
}

const toIso = (value: string) => /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? new Date(value).toISOString() : new Date(`${value.replace(' ', 'T')}Z`).toISOString();

export function pushEligibility(db: Database.Database, event: GateEvent, nowMs: number): GateResult {
  const inbox = (kind: InboxKind, why: string, dedupeKey: string | null = null): GateResult => ({ push: false, kind, urgent: false, dedupeKey, why });
  const push = (kind: PushKind, why: string, dedupeKey: string, urgent = false): GateResult => ({ push: true, kind, urgent, dedupeKey, why });
  const id = event.conversationId;

  if (event.source === 'routine_report') {
    return push('routine_alert', `routine ${event.routineId} reported to James`, sha(`routine|${event.routineId}|${event.idempotencyKey}`), event.urgent);
  }
  if (event.source === 'notify') {
    return push('notify', 'a human in this chat directed telling James', sha(`notify|${id}|${event.idempotencyKey}`), event.urgent);
  }

  if (event.source === 'system') {
    const key = sha(`system|${event.systemKind}|${id}|${normalize(event.text)}`);
    if (INBOX_SYSTEM.has(event.systemKind)) return inbox('wake_chain_stopped', 'a stopped wake-up chain is for the inbox; the bot raises a decision when Nick must act', key);
    if (event.systemKind === 'approved_action_stuck') {
      if (event.data?.state_before !== 'blocked') return inbox('approved_action_stuck', 'not blocked, only slow; see the inbox', key);
      if (humanActiveSince(db, id, new Date(nowMs - NICK_ACTIVE_MS).toISOString())) {
        return inbox('approved_action_stuck', 'Nick worked in this chat in the last 2 hours', key);
      }
      return push('failure', 'an approved action is blocked', key, true);
    }
    if (CALM_SYSTEM.has(event.systemKind)) return push('final_result', 'a reported outage recovered', key);
    return push('failure', `system notice ${event.systemKind}`, key, true);
  }

  // A reply in a thread James started, follows, or the answer to his own message.
  const text = normalize(event.text);
  if (event.thread.started_by === 'nick' && !event.answersJames) return inbox('nick_thread', 'Nick started this thread and sees it in Veneer');
  const decisions = unseenByNick(db, id, event.needsNick);
  if (decisions.length) {
    return push('decision_for_nick', 'a new decision waits on Nick', sha(`decision|${decisions.map((d) => `${d.id}:${d.version}`).join(',')}`));
  }
  if (event.check) {
    return event.asked
      ? push('question_for_james', 'a scheduled check asks James', sha(`question|${id}|${text}`))
      : inbox('status_check', 'status-only scheduled check');
  }
  if (event.answersJames) {
    if (event.asked) return push('question_for_james', 'the reply to James asks him something', sha(`question|${id}|${text}`));
    if (isBuildAck(event.text)) return inbox('build_ack', 'build queued/started acknowledgement', sha(`ack|${id}|${text}`));
    return push('final_result', 'the reply to James\'s message', sha(`result|${id}|${text}`));
  }
  if (event.thread.started_by === 'james') {
    if (isBuildAck(event.text)) return inbox('build_ack', 'build queued/started acknowledgement', sha(`ack|${id}|${text}`));
    if (isBuildTurn(db, id)) {
      return event.asked
        ? push('question_for_james', 'a finished build asks James something', sha(`question|${id}|${text}`))
        : push('final_result', 'a build James asked for finished its turn', sha(`result|${id}|${text}`));
    }
    if (hasPendingWork(db, id)) return inbox('progress', 'work still pending in this thread (build, wake-up or decision)');
    return event.asked
      ? push('question_for_james', 'the finished work asks James something', sha(`question|${id}|${text}`))
      : push('final_result', 'work James asked for is finished', sha(`result|${id}|${text}`));
  }
  return inbox('progress', 'progress in a followed thread');
}

/** An earlier push-eligible event with the same key in the last 24 hours. */
export function isDuplicate(db: Database.Database, dedupeKey: string, nowMs: number): boolean {
  return !!db.prepare(
    `SELECT 1 FROM james_push_events WHERE dedupe_key = ? AND created_at >= ? AND gate = 'push' LIMIT 1`,
  ).get(dedupeKey, new Date(nowMs - DEDUPE_MS).toISOString());
}
