# James link

Built 2026-10-12 (build #719) at Nick's request through James: James, who works for Nick and runs his own Grok Bot,
and Veneer talk directly, with no Nick relay. Source: `server/src/jamesLink/`, migration `0167_james_link.sql`.

## Thread registry

Every chat is a thread (`james_threads`, thread_id = conversation id) with `started_by` (james, nick or bot),
`followed` (James follows it), `status` (open, waiting_on_james, waiting_on_veneer, done, archived), a turn counter
and `last_activity`. Every message in either direction gets the next turn in `james_thread_messages`. Existing chats
were backfilled once from the search index: an opening "From James" or "James for Nick" means James started it; any
early mention of James meant he followed it (since build #1350 a mention no longer follows). A Veneer reply whose last paragraphs ask a question sets
waiting_on_james.

## Push to James

Since build #1350 (2026-12-21, Nick approved via James) one allowlist gate (`server/src/jamesLink/pushGate.ts`)
decides every POST. Only these are pushed:

- `decision_for_nick`: any bot's card for Nick when it opens or gets a new version, and `decision_closed` when it is
  answered, withdrawn, expired, reassigned or goes stale. Following and who started the thread do not matter (see
  Decision cards below);
- `question_for_james`: the reply to James's own message (or a scheduled check) that asks him something;
- `final_result`: the reply to James's own message, or finished work in a thread he started (the build turn
  ending, or a reply with no queued build, pending wake-up or open decision left); never a build queued/started ack;
- `failure` (always urgent): an approved action the bot reported blocked while Nick has not worked in that chat for
  2 hours, a Brock relay outage or daily-check problem, any other system break;
- `notify`: a human-directed `notify_james`;
- `routine_alert` (build #1351): `report_to_james` from a run of a bot routine that is set to report to James
  (`save_bot_routine` `report_to_james: true`, only when Nick or James relaying him asked; migration 0207). The tool is
  refused outside such a run (403 `not_a_reporting_routine`). `urgent_for_nick` makes it urgent; the item carries
  `routine {id, name, schedule, timezone}`. Since build #1439 (2026-12-28, migration 0212) a scheduled automation may
  do the same when `scheduled_tasks.report_to_james` is on (see below); and James's own test pushes.

Everything else is an inbox row (`james_push_events` with `push_id = 0` and a `kind`): stopped wake-up chains, slow
approved actions, progress and status replies, build acks, status-only scheduled checks, threads Nick started (he sees
them in Veneer; the reply to James's own message there still comes), quiet threads, email status changes, a repeat of
the same item within 24 hours (`duplicate`) and items made moot before sending (`stale`). `capped` appears only on
rows from before 2026-12-23. A mention of James no longer makes him follow a thread; only `POST /threads/:id/follow` or James writing
in it does.

Thread replies and card events share one POST per minute and never count toward the cap (Nick, 2026-12-23;
`james_pushes.cap_exempt`). Other allowed items are coalesced into one POST per 10 minutes, at most 12 such POSTs per
ET day; the 12th carries a `cap_reached` item. Past the cap an item stays pending (`held: true` in the inbox) and
rides the next POST of any kind, at the latest the first one after midnight ET. Urgent items (money, customer, phone, order or outage notices, and anything that breaks) POST at
once with whatever is pending, never wait on or count against the cap, and are emailed at once if the webhook fails.

The body is `type: veneer.push`, `version: 2`: `push_id`, `sent_at`, `urgent`, `inbox_url` and `items[]`. Each item is
self-contained so James needs no re-read: `kind`, `why`, `thread`, `text`, `question`, `options` (with exact
`value`s), `recommended_option`, `recommendation`, `consequence`, `deadline`, `facts` (`label`, `text`, `source`,
`as_of`), `order_numbers`, `customer`, `decisions`, `system`/`data`, `context` and a ready `reply` call with
`expected_turn` and an idempotency key. Decision items reuse the Brock card builder (`decisionBrief` in
`server/src/brockRelay/relay.ts`).

James pulls the rest with `GET /inbox?since=&kinds=&limit=&pushed=` (same item shape) and marks it read with
`POST /inbox/ack {through}`. There is no heartbeat POST any more: the 8:30 AM ET digest is one email (owner's Gmail
connector, to nicks@mail.grokbot.com, else nick@elkhartrvparts.com) with the thread summary, unacked inbox items and
any push whose two POSTs failed; it is sent only when it has something.

The web service POSTs JSON to Doppler `JAMES_WEBHOOK_URL` (main/prd) with `Authorization: Bearer <JAMES_WEBHOOK_KEY>`,
`X-Veneer-Signature: sha256=<HMAC of the body with the same key>` and `Idempotency-Key: veneer-james-push-<id>`.
A webhook failing for 2 hours emails Nick once. Log: `james_pushes` (`kind = 'batch'`, `urgent`, `item_count`).

## James API

`https://nicksworld.dev/api/james`, with `Authorization: Bearer <VENEER_JAMES_API_KEY>` (Doppler main/prd; only its hash
is compared in memory). Cloudflare Access app "Veneer James Link API" (a65a10fa-2539-4d63-a192-347d6090670e) bypasses
the owner login for this path only.

| call | effect |
|---|---|
| `GET /threads?started_by=james&waiting_on=james\|veneer&status=a,b&james=1&q=&limit=&offset=` | list (archived excluded unless asked; `waiting_on_james=1` still works) |
| `GET /threads/:id` | thread plus its last 20 messages; every thread view carries `project_id` and `project {id, name, slug}` (null = unfiled) |
| `GET /threads/:id/messages?limit=1-100&before=<ISO>` | older pages; follow `next_before` until it is null |
| `POST /threads/:id/reply {expected_turn, text, steer?}` | posts into the chat; 409 `stale_turn` with `current_turn` if behind |
| `POST /threads/:id/close` / `archive` / `reopen` `{expected_turn?}` | status change; archive waits while a reply is being written |
| `POST /threads/:id/follow {follow}` | follow or unfollow |
| `POST /test-push {thread_id, simulate_webhook_failure?}` | immediate test push |
| `GET /inbox?since=&kinds=&limit=&pushed=0\|1` / `POST /inbox/ack {through}` | pull what the push gate kept back (build #1350) |
| `GET /docs` | machine-readable description of every endpoint (`server/src/jamesLink/docs.ts`) |
| `GET /projects` | Workspace projects with default agent, open thread count, last activity and sidebar `folders [{folder_id, name, open_threads}]` |
| `POST /projects/:id/folders {name}` | create a sidebar folder; an existing name returns that folder with `created: false` (build #1452) |
| `PATCH` / `DELETE /projects/:id/folders/:folder_id` | rename `{name}`, or delete: its threads stay in the project, unfiled |
| `POST /threads {project_id, folder_id?, title, text}` | new chat under James's name (project default agent, site model defaults); text is turn 1; James follows it; 201. `project_id` is required since build #1008 (400 `project_id_required`) |
| `POST /threads/:id/project {project_id}` | move a thread and its side chats into a project, same as the web chat menu (snapshot cleared, files follow, browser stopped); 409 `thread_working` mid-reply; `changed: false` when already there; the sidebar folder is cleared |
| `POST /threads/:id/folder {folder_id \| null}` | move a thread between sidebar folders of its project, or out of one; allowed mid-reply |
| `GET /bots` | active registered bots with their standing chat as a thread |
| `POST /bots/{bot}/message {text, expected_turn?}` | message a bot by name or chat id in its standing chat |
| `GET /decisions?state=&bot=&assignee=&limit=&offset=` / `GET /decisions/:id` | decision cards from every bot (default: open cards for Nick), and one card with evidence, files and discussion |
| `GET /decisions/:id/files/:version/:file` | a photo, document or ticket attachment on the card (bearer key required) |
| `POST /decisions/:id/answer {expected_version, choice_id \| text, nick_quote, note?, scope?}` | answer as Nick; `Idempotency-Key` and Nick's exact words are required |
| `POST /decisions/:id/discuss {expected_version, text, nick_quote?}` / `dismiss {expected_version}` | talk to the bot on the card; clear an answered card |
| `POST /stage {thread_id?, title?, status?, open_decision?, live_activity?, images?, table?, catches?, spec_markdown?, auto_load_from_thread?}` | put a project on Nick's live stage or change it (`docs/live-stage.md`); omitted keeps, null returns to the thread's own data, empty shows nothing; body up to 512 KB; returns the stage |
| `GET /stage` / `GET /brief/:thread_id` | what the stage shows now; one thread's brief, on the stage or not |
| `GET /builds?project_id=` | the build queue: every queued, running or paused build with `id`, `title`, `position` (1-based within its workspace), `status`, `scope`, `project_id`, `project`, `thread_id` |
| `POST /builds/:id/move {position: N} \| {before: id} \| {after: id}` | reorder a queued build within its workspace (build #736, 2026-10-12); a running, failed or stopped build cannot move (409 `not_movable`) and stays at the head; `before`/`after` must be in the same workspace; every move is logged with who, when, old and new position and shown in the queue history in Veneer |

Sidebar folders (`project_folders`, `conversations.folder_id`, migration 0214) only group chats in the list. They are
not workspace directories: a folder move never changes the project, files, instructions or tools.

Since build #722 every POST accepts an `Idempotency-Key` header (`james_idempotency`, kept 30 days). A replay with the
same key and body returns the stored response with `Idempotent-Replay: true` and posts nothing; the same key with a
different body is 409 `idempotency_conflict`; 5xx responses are not stored.

James writing in a bot's standing chat does not make him follow it. The turn that starts with his marked message is
recorded in `james_threads.james_answer_turn_id`, and only that turn's reply is pushed (`answers_james: true`).

## Scheduled automations that report to James (build #1439, 2026-12-28)

- `scheduled_tasks.report_to_james` (default 0) lets a task's runs call `report_to_james`. Only the owner, or a turn the
  owner or James started, can change it (`update_scheduled_task`, 403 otherwise). A run, its wake-ups and its queued
  builds cannot. Migration 0212 turned it on for "GotFoam · Order care" only.
- The call must come from the run chat of an enabled, flagged task, within 3 hours of that run starting. Wake-ups and
  queued builds inside the run chat count; turns started by James or another bot there do not. Refusals are 403
  `not_a_reporting_task` with the reason.
- The item is a `routine_alert` whose `routine` names the automation, with `kind: "scheduled_task"`. Idempotency,
  `urgent_for_nick`, the webhook-failure email and `read_james_notification` are the same as for routines.
- `scheduled_tasks.report_copy_thread_id` optionally names one chat for a copy; the run cannot choose it. The copy is
  written after the alert was handed off: a labelled notice in the chat (up to 4,000 characters) and a ledger message
  (`via: automation_report_copy`, full text, next turn number). It starts no agent turn, pushes nothing and leaves the
  thread's status alone. The result carries `copy {thread_id, status: posted|failed, error}`; a failed copy leaves the
  alert sent.

## Decision cards (Phase 1 of UI parity, 2026-12-23)

Nick approved James answering any card for him, money cards included, with Nick's exact words each time. Code:
`decisionRoutes.ts` (API), `decisionCards.ts` (events), migration `0210_james_decision_cards.sql`.

- An answer takes the web card's own path (`choose` / `answerCustom` in `server/src/bots/service.ts`) with the owner as
  the actor, so who may answer, version and stale checks, the shared-queue claim, the one-time build pass and the bot's
  wake-up are the same as a click. `nick_quote` is stored on the answer as `relayed_by {name: "James", quote}` in
  `bot_decisions.answer_json` and the `answered` event, whose request key starts with `james:`.
- A discussion message with `nick_quote` is Nick's version-bound instruction. Without it the message is James's own and
  creates no instruction, so a bot cannot record it as Nick's decision.
- `james_decision_cards` holds the last version and status James was told about. It is compared with `bot_decisions`
  after every bot turn and once a minute, so events survive a restart. Cards already open when the migration ran were
  seeded without an event. James's own answers are not echoed back.

## Owner gateway (Phase 2 of UI parity, 2026-12-23)

`/api/james/ui/<path>` runs the web app's own API route as Nick. Code: `server/src/jamesLink/ui/`, migration
`0211_james_ui_gateway.sql`, tests `server/test/jamesUi.test.ts`.

- One API router serves both the web app and James. `routeTable.ts` asks that router which route a path reaches, the
  route must be on the allowlist (`rulesCore.ts`, `rulesBots.ts`, `rulesWorkspace.ts`), then the same request is handed
  over. `identity.ts` marks the request object as the owner's on the server; identity, cookie and agent-token headers are
  dropped. **A new app route fails the test until it is added to a rules file, allowed or denied with a reason.**
- `GET /ui/routes` and `GET /docs` list routes, body shapes and what is not available. `GET /ui/activity` is the
  permanent log (`james_ui_actions`): when, route, target, status, refusal, Nick's quote; never bodies.
- Every change needs an `Idempotency-Key`. Replays return the stored response, or a receipt when it was over 32 KB or the
  route is `sensitive`. The stored request hash is keyed. Limits: 120 calls a minute, 4 at once.
- `quote` routes (tool approvals, bot questions, message drafts, standing policies, money, calendar invitations,
  login grants) need `nick_quote`. `mark` puts "[From James, acting for Nick]" on text others read as the author's.
- Decision cards, posting into a chat as Nick, raw transcripts and bot-only routes are denied. `POST /threads/:id/reply`
  takes `steer: true` to reach a reply being written. Admin, connectors and secrets come in Phase 3.
- Files (`fileAccess.ts`): an allowlist of folders, checked on the given and the real path; hidden, key, database and
  secret-named files are refused; a file is scanned for secret values before it is opened. Writes are documents only.
- `scrub.ts` masks known secret values (every Doppler project and config the Mac's CLI can read, refreshed every 15
  minutes in memory; the env files; Veneer's token stores) and secret-shaped text in every answer of James's whole API.
  Until those values have loaded once, files are not opened.

## Bot-to-James notification (build #778, 2026-10-13)

Bots have `notify_james {text, idempotency_key, authority_turn?}` and `read_james_notification {idempotency_key}`
(MCP tools, `/api/james-notify` on the agent API, `server/src/jamesLink/notifyRoutes.ts`). A bot may tell James
something from its own chat only when a human message in that same chat, from the last 24 hours, names James: the
cited `authority_turn`, else the latest such message. Bot, wake-up, handoff and James turns are refused. The message is
stamped `from_veneer` (`via notify_james`) and delivered at once as an item of kind `notify` (non-urgent sends count
toward the daily cap; `urgent_for_nick` money, customer, phone, order or outage bypasses it) through the normal webhook path,
email fallback and `james_pushes` log; the thread's follow state does not change. `james_notifications` holds one row
per key: the same key and text returns the first readback (`push_id`, `status`, `attempts`, `emailed_to`,
`last_error`) without sending, and a different text or chat is 409 `idempotency_conflict`. Failed sends are not retried.

Messages carry `turn`, `role`, `direction`, `via`, `at`, `text` (complete) and `source`. Stamped `ledger` rows (since go-live) have a turn and role james, human, bot or veneer. Older messages come from the search index as `history`, with no turn and role user or assistant, only from before the first stamped row.

Message text has no character limit (Nick's rule, December 28, 2026; build #1465); one request may be 32 MB, read only
after the key is checked. Over 150,000 characters (`INLINE_TEXT_MAX`), the chat gets the first 20,000 plus the whole text
as a file under `DATA_DIR/uploads`, because Codex refuses input over about a million characters and one message should not
fill a model's context.

James's replies reach the chat as `[James link · thread <id> · turn <n>]` followed by his text. Done threads archive
themselves after 7 quiet days. Nothing is deleted.

Email backup: a reply from nicks@mail.grokbot.com or nick@elkhartrvparts.com, with a `[VENEER` subject, whose first
unquoted line starts with `CLOSE` or `ARCHIVE` (uppercase) acts on the thread id in that line or in the subject. The
inbox is polled every 2 minutes and every command is recorded in `james_email_commands`.
