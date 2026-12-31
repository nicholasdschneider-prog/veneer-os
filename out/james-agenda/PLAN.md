# Veneer follow-through plan: build contract

**Approval.** Nick, 1:42 PM ET Dec 31 2026, relayed by James in thread 011d3039-1ed0-4d1c-b838-09254e42308c turn 9:
"Approve both phases of the Veneer follow-through plan, in that order." The approved plan (turns 4, 6, 8 of that thread) says going live needs short Veneer restarts, done when bots are idle. That is the only restart authority: idle only, `scripts/restart-once.mjs`, never forced, only the affected services. Check for other armed restart jobs or pinned dist before `npm run build`; #1500 (b04cbfa) may still be waiting for a web restart and can ride along.

**Every step:** follow CLAUDE.md (focused tests, one full validation, commit and push explicit paths, no applied-migration edits, next free migration number). Follow the model split rule. After it is LIVE and verified, run `out/james-agenda/counts.sh` and report in thread 011d3039 with before and after: real open conversations, no next step, background chats. Say plainly if pushed but not live.

**Limits:** no process layer for all bots. State comes from explicit fields or hard facts, never prose. Agenda, timers and sweeps use no model turns. No new employee-facing UI.

## Step 1: push filter + true open status
- Verified faults: `jamesLink/checks.ts` classifies every wake-up turn as a check, so pushGate files it `status_check`; `hasPendingWork` files real results as `progress` while any wake, build or card is pending. Thread 234ee8bd turns 8, 14 and 24 are the regression fixtures: all three must push.
- Add an explicit outcome a bot sets in a James-started thread: finished | needs_james | needs_nick | still_working, with context text. needs_nick requires an open decision card with a recommended option. Unmarked updates in James-started threads push (build acks and scheduled-task runs excepted), never hidden. One push per thread per batch with the latest state.
- Volume guard: last 7 days had 403 scheduled-task and 64 wake status_checks plus 73 progress rows in James-started threads. Scheduled-task status runs stay quiet.
- Routine alerts: only real failures, stuck customer sends, address problems and promised milestones push. 85 went out in the last 7 days. Everything else is recorded only.
- Every push is self-contained: what happened, what was tried, what is needed, exact call to make. Anything for Nick is one ready-to-send handoff block (message text, recommended answer, https attachment links that work with the James API key, not Mac paths).
- `GET /threads`, thread detail, `/projects` counts and status filters must use `conversations.archived` as the truth. Reconcile old `james_threads` rows: 383 real, 2,504 side and 23 automation archived chats were listed as open on Dec 31. Fix it at the source so the two cannot drift.
- Bump API docs version; tell James what changed.

## Step 2: agenda + task fields + owner and next step
- Extend `bot_tasks` (keep the five statuses): requested_by, origin_conversation_id, done_when, due_at, next_action, waiting_on (owner|bot|james|nick|external), waiting_since, recheck_at, escalation fields. waiting_on=nick requires a decision card with a recommendation.
- `GET /api/james/agenda`: SQL only; items that need James now, each with reason, owner, next action, due, done_when, decision, promises and exact call. Empty is normal. Include daily backlog, reported as two separate numbers: real conversations (open, no owner, no next step, stale) and background chats, plus untouched tasks.
- Every new James-started or Nick-requested piece of work gets a task automatically.
- Every real open conversation gets an owner, next step and due time, or is closed when its work is finished. Do not close one only for being quiet without Nick's OK. "Weekly consulting loan invoices" (211430fb-7bd8-4e21-baad-01d2a499c9f9) STAYS OPEN: Mark's weekly $500 YAXO loan invoices are active. Backfill in batches; do not wake every chat at once.
- Goal: no-next-step to 0 within 2 weeks of go-live.

## Step 3: promises + stall timers
- Promises table on tasks: deliverable, promised_to, attachments, state pending|ready|delivered|confirmed, delivered message id, Nick's reply. A task cannot be done while a promise has no attachment. Ready promises push with https links James can fetch with his key. Re-push once after 30 minutes if not recorded delivered.
- Timers for Nick's and James's work only: past due, or stopped 30 minutes with nothing scheduled -> one nudge to the owner; 60 minutes later with no update -> one overdue push to James. Non-urgent items hold 9 PM to 8 AM ET. Nick only for decision, money or policy.

## Step 4: reopen fix, then background cleanup
- FIRST, live and proven: a message to an archived coordination thread reopens it and runs (today `ensureCoordination` in coordination/store.ts reuses the archived lane without reopening, and `scheduled/wakeups.ts` refuses or cancels wakes in archived chats). Cover wakes, lanes and automation chats that get a bot message.
- Then ongoing rules: coordination threads archive after 3 quiet days, automation runs after 2. Skip any chat with a pending wake, queued message, running or pending turn, question, build in queued/running/failed/stopped, decision in needs_input/action_pending/running/blocked, unfinished task, open ticket chat, bot lane, active bot registration or pin.
- Then the one-time sweep: dry-run counts, then small batches, id list saved so it is reversible. Archive only, delete nothing. About 5,000 qualified on Dec 31 (3,117 coordination, 1,920 automation). Real conversations are out of scope.
- Each bot reviews its untouched tasks in batches in one turn, not one wake per task. Goal: under 50 untouched within 30 days. Goal for background: under 1,700.

## Step 5 (Phase 2): use less of the subscription
- Dec 31 7-day baseline: 8,464M input tokens, 6,853 turns. Bot-to-bot messages about 13%, bot-lane self-scheduled wakes and routines about 22%, task chats about 8%. 80 of 367 tracked re-check runs were unchanged.
- Re-check on change instead of on a clock where a source event exists; drop bot messages that need no action; measure before and after on the same query. First estimate: 5-10% less.
- Do not stop any scheduled job without Nick: give James one list with a recommendation for each.

## Progress
- 2026-12-31 Step 1 finding: ordinary James-started threads cannot raise decision cards (cards need a bot registration). So needs_nick there carries question + recommended_answer in the mark; the card rule applies to registered bots only. Step 2's "waiting_on=nick requires a card" must follow the same rule.
- 2026-12-31 2:02 PM ET Step 1 = f2b8cda, pushed and built (migration 0216). All suites passed. NOT LIVE yet: needs web + runner restart. Restart job build1500 (web only) holds the single restart slot; its restart will load this build on web. After it finishes, arm:
  node scripts/restart-once.mjs --id=build1503-step1 --chat=011d3039-1ed0-4d1c-b838-09254e42308c --approval="Nick, 2026-12-31 1:42 PM ET via James (thread 011d3039 turn 9): approved both phases; restarts when bots are idle" --wait-minutes=720 --delay-seconds=45 --detach veneer-pro veneer-pro-runner   (drop veneer-pro if web already runs f2b8cda)
- Live check for step 1: migration 0216 in the migrations table; 0 rows where conversations.archived and james_threads.status disagree; GET /api/james/docs version 16; GET /threads?background=0 total equals counts.sh real; then report in thread 011d3039. Do not start step 2's deploy before that.
- **Step 1 LIVE 2026-12-31 2:08 PM ET.** An unplanned Mac reboot (boot 14:08:27) loaded f2b8cda on web (734) and runner (715). Verified 3:24 PM: 0216 applied, 0 archive mismatches, docs v16, API real 94 = counts.sh 94, mockup file served over the API (200), marks in use (6), needs_nick pushed. Counts 3:24 PM: 94 real, 63 no next step, 6,597 background, 392 tasks untouched 7d.
- **Restart authority from here on:** Nick, 3:23 PM ET Dec 31 via James (thread 011d3039 turn 13): "Force restart whenever you want." James: covers all remaining #1503 steps; do not wait for idle. Use restart-once.mjs with --allow-active-turns and quote this. FIRST check in-flight work: #1502 (chat 234ee8bd) must be past its live order tests and cleanup (no duplicate texts, no orphaned test orders, tests canceled, refunded, archived); no send, purchase, refund or label mid-flight in any active turn. The restart kills this chat's turn too, so save progress and a wake-up first.
- Step 1 follow-up to include with step 2: the "Watch ERVP voice intake" routine sent 6 of 6 reports as category failure between 2:08 and 3:24 PM, some for callbacks still open from earlier days. Tighten what counts (new and still broken, once per case) so James gets 5-15 pushes a day.
- **Step 2 = 692423d**, pushed and built 3:42 PM ET Dec 31 (migration 0217). All suites passed. Work records live on `james_threads` (one row per chat), NOT in bot_tasks: a bot task row makes the scheduler open a task chat. bot_tasks only gained requested_by and due_at for new work.
  - Restart (web + runner): `node scripts/restart-once.mjs --id=build1505-step2 --chat=011d3039-1ed0-4d1c-b838-09254e42308c --approval="Nick, 2026-12-31 3:23 PM ET via James (thread 011d3039 turn 13): Force restart whenever you want" --allow-active-turns --delay-seconds=5 --detach veneer-pro veneer-pro-runner`. Only when no Lippert dropship placement, AutoShip sweep, send, refund or label turn is active (they start at :00/:15/:30/:45 and :10/:30/:50).
  - After it is live: docs v17; GET /agenda works; `node out/james-agenda/backfill.mjs` (dry run) then `--apply`; counts; ask Tess to tighten "Watch ERVP voice intake" (near misses are log_only, one case_key per problem); report.
  - Official "no next step" is the server's (GET /agenda backlog): it does not count the old question-mark guess, so the before number on that definition was 72, against 63 on counts.sh.
- Step 4 finding: every message goes through enqueueMessage in runtime/conversationManager.ts; that is the one place to reopen an archived chat. Queue draining skips archived chats today.
- **Step 2 LIVE 3:45 PM ET Dec 31** (web 58026, runner 58169; restart took 78 s because web needs over a minute to start, so allow 3 minutes of clear time, not 45 s: a Lippert run started in between and was re-dispatched, placed no orders). Backfill applied (75 records, script skips anything that moved). Official numbers: no next step 73 -> 1, stale 3 -> 0, background 6,590, tasks untouched 392. Agenda had 62 items (45 needs Nick incl. 6 cards, 10 James, 7 finished) and is 66 KB: in step 3 add a small default page. Nick's sheet: out/james-agenda/WAITING-ON-NICK-20261231.md. Tess asked to tighten the voice watch (coordination thread 4d9cbf8a); check her readback.
- NEXT: step 3 (promises, stall timers, overnight hold, agenda paging).
