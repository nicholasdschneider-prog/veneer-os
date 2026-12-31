import express from 'express';
import { z } from 'zod';
import { OUTCOMES } from './outcomes.js';
import { REPORT_CATEGORIES } from './pushGate.js';
import { URGENT_FOR_NICK, type JamesLink } from './service.js';

/**
 * Agent-only routes behind notify_james / read_james_notification. The chat is
 * always the calling agent's own conversation, taken from its token, never
 * from the request.
 */

const NotifyBody = z.object({
  text: z.string().trim().min(1).max(8_000),
  authority_turn: z.number().int().min(1).optional(),
  idempotency_key: z.string().trim().regex(/^[\x21-\x7e]{8,200}$/),
  /** Set by the caller only for a money-moving or customer-facing matter Nick must see today; emailed at once if the webhook fails. */
  urgent_for_nick: z.enum(URGENT_FOR_NICK).optional(),
});

const ReportBody = z.object({
  text: z.string().trim().min(1).max(8_000),
  idempotency_key: z.string().trim().regex(/^[\x21-\x7e]{8,200}$/),
  category: z.enum(REPORT_CATEGORIES),
  case_key: z.string().trim().min(3).max(200).optional(),
  urgent_for_nick: z.enum(URGENT_FOR_NICK).optional(),
}).refine((b) => !(b.category === 'log_only' && b.urgent_for_nick)).refine((b) => b.category === 'log_only' || b.case_key);

const MarkBody = z.object({
  outcome: z.enum(OUTCOMES),
  nick_message: z.string().trim().min(1).max(8_000).optional(),
  question: z.string().trim().min(1).max(2_000).optional(),
  recommended_answer: z.string().trim().min(1).max(2_000).optional(),
  decision_id: z.string().trim().min(1).max(100).optional(),
  attachments: z.array(z.object({ path: z.string().min(2).max(2_000).startsWith('/'), label: z.string().trim().max(200).optional() })).max(20).optional(),
  next_action: z.string().trim().min(1).max(300).optional(),
  due_at: z.string().datetime({ offset: true }).optional(),
  done_when: z.string().trim().min(1).max(500).optional(),
  waiting_on: z.enum(['outside']).optional(),
  promise_ids: z.array(z.string().trim().min(3).max(40)).max(10).optional(),
  promise: z.object({ deliverable: z.string().trim().min(3).max(300), due_at: z.string().datetime({ offset: true }).optional() }).optional(),
});

export function createJamesNotifyRouter(getLink: () => JamesLink | null) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!req.agentConversationId) { res.status(403).json({ ok: false, error: 'notify_james is a bot tool for the calling chat only' }); return; }
    if (!getLink()) { res.status(503).json({ ok: false, error: 'james_link_unavailable' }); return; }
    next();
  });
  router.post('/', (req, res) => {
    const body = NotifyBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'text and idempotency_key (8-200 printable characters) are required; authority_turn and urgent_for_nick (money or customer) are optional' }); return; }
    void getLink()!.notifyJames({
      conversationId: req.agentConversationId!,
      text: body.data.text,
      authorityTurn: body.data.authority_turn,
      idempotencyKey: body.data.idempotency_key,
      urgentForNick: body.data.urgent_for_nick,
    }).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.json(result);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });
  /** report_to_james: only from a run of this chat's own routine, or the run chat of a scheduled task, that is set to report to James. */
  router.post('/report', (req, res) => {
    const body = ReportBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'text, idempotency_key (8-200 printable characters) and category are required. category: failure (something is really broken), customer_send_stuck, address_problem, promised_milestone, or log_only (recorded, not pushed). All but log_only need case_key, the same for the same problem every time (for example the ticket code and the fault), so one problem is pushed once in 7 days. urgent_for_nick (money, customer, phone, order or outage) is optional and never goes with log_only' }); return; }
    void getLink()!.reportToJames({
      conversationId: req.agentConversationId!,
      executionConversationId: req.agentExecutionConversationId,
      text: body.data.text,
      idempotencyKey: body.data.idempotency_key,
      category: body.data.category,
      caseKey: body.data.case_key,
      urgentForNick: body.data.urgent_for_nick,
    }).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.json(result);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });
  /** mark_james_update: where this James thread stands, stated right before the final message. */
  router.post('/mark', (req, res) => {
    const body = MarkBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: `outcome must be one of ${OUTCOMES.join(', ')}; nick_message, question, recommended_answer, decision_id, attachments [{path (absolute), label?}], next_action, due_at (ISO time with zone), done_when and waiting_on (outside) are optional` }); return; }
    void getLink()!.markUpdate({
      conversationId: req.agentConversationId!, executionConversationId: req.agentExecutionConversationId,
      outcome: body.data.outcome, nickMessage: body.data.nick_message, question: body.data.question, recommendedAnswer: body.data.recommended_answer, decisionId: body.data.decision_id, attachments: body.data.attachments,
      nextAction: body.data.next_action, dueAt: body.data.due_at, doneWhen: body.data.done_when, waitingOn: body.data.waiting_on,
      promiseIds: body.data.promise_ids, promise: body.data.promise ? { deliverable: body.data.promise.deliverable, dueAt: body.data.promise.due_at } : undefined,
    }).then((result) => {
      if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
      res.json(result);
    }).catch((err: Error) => res.status(500).json({ ok: false, error: err.message }));
  });
  router.get('/:key', (req, res) => {
    const result = getLink()!.notification(req.agentConversationId!, req.params.key);
    if (!result.ok) { const { status, ...rest } = result; res.status(status).json(rest); return; }
    res.json(result);
  });
  return router;
}
