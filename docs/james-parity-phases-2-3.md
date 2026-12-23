# James UI parity: Phases 2 and 3

Goal (Nick, 2026-12-23): James can do through the API anything Nick can do in front of Veneer. Phase 1 (decision cards,
card webhooks) is commit 1c92a5c; see `docs/james-link.md`. James thread: 17711a51-3489-47b5-a064-bafe275caca9.

Approval (Nick via James, 2026-12-23, turn 6): "If there's more phases that need to get built, fucking do 'em. Like let's
just get this done." Go through Phases 2 and 3 without asking per phase. Guardrail: James can save secrets, never read
raw secrets, and gets no terminal access. Standing approval for clean restarts between phases once tests pass and active
work finishes; never forced.

## Phase 2: one gateway, not 150 endpoints

`/api/james/ui/<path>` runs the web app's own API routes as the owner, behind the James key and idempotency.

- Build a second `createApiRouter` instance with only identity overridden to the owner (`ctx.resolveIdentity`); check that
  creating it twice has no side effects (timers, caches). Alternatively re-dispatch into the existing one. Never trust a
  client header for identity.
- Explicit allowlist (method + path pattern + area), default deny, with a test that every route in the app is either
  allowed or listed as denied with a reason, so a new route cannot slip through. Serve the allowlist at
  `GET /ui/routes` with body shapes, and in `/docs`.
- Cover: questions and tool approvals, message drafts, thread stop/retry/steer/rename/pin/model/queue, tasks, tickets,
  todos, huddles, rooms, wake-ups, scheduled tasks, bot routines, bot settings, agents, skills, memory, projects, files,
  pages, apps, generated files, build history/resolve/standing passes, browser status/stop/profiles, usage.
- Every change needs an Idempotency-Key and is logged durably as James (who, when, route, target, status; no bodies that
  can hold secrets). The idempotency store keeps responses: do not store file bytes or sensitive bodies.
- Anything that records Nick's consent (tool approvals, bot questions, message sends, money) needs `nick_quote`, stored
  with the answer. Decision card answers stay on `/decisions`; the generic card routes are denied here.
- Posting into a chat as Nick is denied; James uses `/threads/{id}/reply` so his messages stay marked as his.
- Page large lists; do not add polling load (see docs/incidents/2026-12-22-web-stalls.md).

Ways around the guardrail that must be closed and tested:
- File routes can reach secret files (`~/.config/veneer-pro/*`, `DATA_DIR` secrets and database, `.env*`, provider auth in
  agent homes, key files), including through symlinks, search, attachments and rename-then-read. Refuse them.
- File writes and settings that run code on this Mac are terminal access by another name: shell profiles, launchd, agent
  hooks and settings, `.git/hooks`, Veneer's own source and dist, command-type MCP connections. Refuse them.
- Secret values in responses: reveal-secret routes, `GET /doppler/secrets/:name`, API keys, connection headers and env,
  connector details, OAuth codes. Deny, or return names and set/unset only.

## Phase 3: live and sensitive items

- Webhook events for thread status, builds and schedule failures. Reuse the Phase 1 pattern (tracked state, once per
  change, silent first start). Only push what needs James or Nick; the rest goes to the inbox, because volume uses up
  James's Grok Bot allowance.
- Browser screenshots of an open working copy, read-only. Refuse or mask while a secret, code or payment field is filled.
- Admin: users, connectors, model accounts, settings, usage. Secrets: list names and save values, write-only (pattern:
  `POST /brock/webhook-config`). Sign-ins that need Nick's own device stay with him.
- Restart: only through `scripts/restart-once.mjs`, idle only, never `--allow-active-turns`.
- Out of scope: terminal, raw secret reads, live desktop or browser control, live voice.

## Each phase

Its own queued build: focused tests, one full validation, commit and push, `npm run build` right before arming
`scripts/restart-once.mjs` with a fresh id (only one job at a time), live check, then report to James. Queue Phase 3 from
inside the Phase 2 build turn, but only once Phase 2 is armed or live, and note that a running build turn blocks the
restart. Never answer or change real business items as a test.
