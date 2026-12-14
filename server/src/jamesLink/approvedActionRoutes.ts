import express from 'express';
import { z } from 'zod';
import type { JamesLink } from './service.js';
import { ApprovedActionError, approvedActionView, CONFIRM_STATUSES } from './approvedActions.js';

/**
 * Agent-only routes behind confirm_approved_action. The bot is always the
 * calling agent's own chat (or the bot owning its task, ticket or lane chat),
 * taken from its token, never from the request.
 */

const ConfirmBody = z.object({
  id: z.string().trim().min(8).max(64).optional(),
  status: z.enum(CONFIRM_STATUSES),
  note: z.string().trim().max(2_000).optional(),
  evidence: z.string().trim().max(2_000).optional(),
  ticket_note: z.string().trim().max(4_000).optional(),
});

export function createApprovedActionRouter(getLink: () => JamesLink | null) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!req.agentConversationId) { res.status(403).json({ ok: false, error: 'confirm_approved_action is a bot tool for the calling chat only' }); return; }
    if (!getLink()) { res.status(503).json({ ok: false, error: 'james_link_unavailable' }); return; }
    next();
  });
  router.get('/', (req, res) => {
    const approved = getLink()!.approved;
    const rows = approved.list({ conversationId: approved.home(req.agentConversationId!), states: ['open', 'progress', 'blocked', 'escalated'] });
    res.json({ ok: true, approved_actions: rows.map(approvedActionView) });
  });
  router.post('/confirm', (req, res) => {
    const body = ConfirmBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ ok: false, error: 'status (progress, done or blocked) is required; id, note, evidence and ticket_note are optional text' }); return; }
    try {
      res.json({ ok: true, approved_action: approvedActionView(getLink()!.approved.confirm(req.agentConversationId!, body.data)) });
    } catch (err) {
      if (err instanceof ApprovedActionError) { res.status(err.status).json({ ok: false, error: `${err.code}: ${err.message}`, code: err.code }); return; }
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });
  return router;
}
