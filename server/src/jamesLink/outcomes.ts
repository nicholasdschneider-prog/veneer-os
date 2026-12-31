import type Database from 'better-sqlite3';
import { decisionBrief } from '../brockRelay/relay.js';
import type { Decision } from '../bots/service.js';
import { iso } from './registry.js';
import { openPromises } from './followThrough.js';

/**
 * Where a James thread stands, stated by the bot (mark_james_update) instead
 * of guessed from wording, pending wake-ups or what started the turn. The
 * guesses hid "needs Nick" messages and a go-live report (build #1503).
 */
export const OUTCOMES = ['finished', 'needs_james', 'needs_nick', 'still_working'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface OutcomeAttachment { path: string; label: string | null }
export interface OutcomeRow {
  id: number; conversation_id: string; turn_id: string | null; outcome: Outcome;
  nick_message: string | null; question: string | null; recommended_answer: string | null; decision_id: string | null; attachments_json: string; created_at: string;
  next_action: string | null; due_at: string | null; done_when: string | null; waiting_on: 'outside' | null; promises_json: string;
}

/** A mark made this long ago cannot belong to the turn that just ended. */
export const OUTCOME_WINDOW_MS = 6 * 3_600_000;

export function saveOutcome(db: Database.Database, input: {
  conversationId: string; turnId: string | null; outcome: Outcome; nickMessage: string | null; question: string | null; recommendedAnswer: string | null; decisionId: string | null; attachments: OutcomeAttachment[];
  nextAction?: string | null; dueAt?: string | null; doneWhen?: string | null; waitingOn?: 'outside' | null; promiseIds?: string[];
}, nowMs: number): number {
  return Number(db.prepare(
    'INSERT INTO james_turn_outcomes (conversation_id, turn_id, outcome, nick_message, question, recommended_answer, decision_id, attachments_json, created_at, next_action, due_at, done_when, waiting_on, promises_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(input.conversationId, input.turnId, input.outcome, input.nickMessage, input.question, input.recommendedAnswer, input.decisionId, JSON.stringify(input.attachments), iso(nowMs), input.nextAction ?? null, input.dueAt ?? null, input.doneWhen ?? null, input.waitingOn ?? null, JSON.stringify(input.promiseIds ?? [])).lastInsertRowid);
}

/** The last mark made in the turn that just ended. Every open mark in the chat is used up, so none leaks into a later turn. */
export function takeOutcome(db: Database.Database, conversationId: string, turnId: string, nowMs: number): OutcomeRow | null {
  const rows = db.prepare('SELECT * FROM james_turn_outcomes WHERE conversation_id = ? AND used_at IS NULL ORDER BY id DESC').all(conversationId) as OutcomeRow[];
  if (!rows.length) return null;
  db.prepare('UPDATE james_turn_outcomes SET used_at = ? WHERE conversation_id = ? AND used_at IS NULL').run(iso(nowMs), conversationId);
  return rows.find((r) => (r.turn_id === null || r.turn_id === turnId) && Date.parse(r.created_at) >= nowMs - OUTCOME_WINDOW_MS) ?? null;
}

/** The open card for Nick behind a registered bot's needs_nick mark, or why there is none. Other chats cannot raise cards. */
export function nickCard(db: Database.Database, conversationId: string, decisionId: string | null): { decision: Decision } | { error: string } {
  const open = db.prepare(
    `SELECT * FROM bot_decisions WHERE conversation_id = ? AND state = 'needs_input' AND stale_json IS NULL
        AND assignee_id IN (SELECT id FROM users WHERE role = 'owner') ORDER BY created_at DESC`,
  ).all(conversationId) as Decision[];
  const decision = decisionId ? open.find((d) => d.id === decisionId) : open.length === 1 ? open[0] : undefined;
  if (!decision) {
    return { error: decisionId || !open.length
      ? 'needs_nick needs an open decision card for Nick in this chat. Call raise_decision first, with the question and a recommended choice, then mark this again with its decision_id.'
      : 'This chat has more than one open card for Nick; pass decision_id.' };
  }
  const brief = decisionBrief(db, decision);
  if (!brief.recommended_option && !brief.recommendation) return { error: 'The card has no recommended answer. Add one with update_decision, then mark this again.' };
  return { decision };
}

/** Absolute paths a message links to or shows, in order: [name](/path), ![alt](</path with spaces>). */
export function linkedPaths(markdown: string): OutcomeAttachment[] {
  const found = new Map<string, OutcomeAttachment>();
  for (const match of markdown.replace(/```[\s\S]*?```/g, '').matchAll(/!?\[([^\]\n]*)\]\((?:<(\/[^>\n]+)>|(\/(?:[^()\n]|\([^()\n]*\))+))\)/g)) {
    const target = (match[2] ?? match[3]!).trim().replace(/:\d+$/, '');
    if (!found.has(target)) found.set(target, { path: target, label: match[1]!.trim() || null });
  }
  return [...found.values()];
}

/** What every turn in a James thread is told, so its last message is marked. */
export function jamesThreadNote(db: Database.Database, conversationId: string): string | null {
  const note = standingNote(db, conversationId);
  const promises = openPromises(db, conversationId);
  if (!promises.length) return note;
  return [note, `Open promises here. When one is done, call mark_james_update with its id in promise_ids, a ready-to-send nick_message and its files in attachments; the work cannot be finished before that:\n${promises.map((p) => `- ${p.id}: ${p.deliverable}${p.due_at ? ` (due ${p.due_at})` : ''}`).join('\n')}`].filter(Boolean).join('\n\n');
}

function standingNote(db: Database.Database, conversationId: string): string | null {
  const row = db.prepare(
    `SELECT t.started_by FROM james_threads t JOIN conversations c ON c.id = t.conversation_id
      WHERE t.conversation_id = ? AND c.channel <> 'automation' AND c.side_chat_of IS NULL
        AND NOT EXISTS (SELECT 1 FROM bot_registrations r WHERE r.conversation_id = c.id AND r.active = 1)`,
  ).get(conversationId) as { started_by: string } | undefined;
  if (row && row.started_by !== 'james') {
    return 'Right before your final message, record where this conversation stands with mark_james_update (nothing is pushed): finished when what was asked is done, needs_nick with question and recommended_answer when Nick must decide, or still_working with next_action and due_at when work goes on. Do not mention it in your message.';
  }
  return row
    ? 'James started this thread and is told about it by push. Right before your final message, call mark_james_update once: finished, needs_james, needs_nick (with question and recommended_answer; a registered bot raises its decision card instead) or still_working with next_action and due_at (James is not pushed; add waiting_on outside when a vendor or customer must act). If something is for Nick, such as finished images or a question, put one ready-to-send message in nick_message and list the files in attachments. An unmarked message is pushed to James as it is.'
    : null;
}
