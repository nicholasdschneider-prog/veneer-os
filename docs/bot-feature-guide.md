# Living VeneerBots guide

Standing order from the owner, September 23, 2026: employees and bots must discover and know how to use capabilities as they ship. The owner should not have to teach or announce every release.

## Quick answers on question cards; Side chat retired — October 29, 2026

Build #932, approved by Nick. When a human posts in a decision card's discussion and the owning bot
chat is busy (the wake lands as `queued`), the runner starts or continues that card's helper
(`server/src/bots/decisionHelper.ts`, table `decision_helpers`, migration 0192): a hidden chat of
the same bot (`side_chat_of` = the bot chat, same project, model and instruction snapshot, own
native session), seeded with the proposal, the card discussion, the bot chat's recent exchange and
the question. It is read-only in code: Claude gets `--tools Read,Grep,Glob`; Codex runs a
`read-only` sandbox with `never` approvals and no client-hosted browser; its MCP set is only
`agents`; the API refuses every non-GET call from its token and the Veneer Browser refuses it
outright. Its final text is posted to the thread by the runner (`helper_answer` event, shown as
"quick answer while busy"); the card status reads "<bot> is answering…", then "<bot> will pick
this up after its current step". The human's message still waits for the bot, whose delivery
includes the helper's answer. One helper per card, at most `DECISION_HELPER_CAP` (3) answering at
once; above that, for Grok/OpenRouter bots, or when the bot is idle, nothing changes. Enabled by
`decisionHelpers: true` in `buildAgentRuntime`. The manual Side chat button, panel, question-desk
tab and `/conversations/:id/side-chats` routes are gone (7 ever opened, none since September 23);
`side_chat_of` stays because coordination lanes and task chats use it. No `prompt` line: bots
learn of a helper answer in the delivered message itself.

## Shared Tasks: the CHAT | TASKS board for every bot — October 28, 2026

Build #908, approved by Nick in Archer's chat (scope: `out/archer-tasks/scope-2026-10-28.md`,
brief: `out/archer-tasks/build-brief-phase1.md`). One capability of the common bot runtime, live
for every registered bot: `bot_tasks` + `bot_task_events` + `bot_task_marks` (migration 0188, plus
a nullable `task_id` on decisions). A task is one unit of work with its own task chat (a lane of the
bot's chat created by `insertOwnerLane`, visible where the owner is, same identity and tools), a
status line, optional case key and shared resources. Bots use `intake_tasks` (split a dump into
items, match open tasks by case key then equivalent title, create the rest, start up to two per
bot, queue others with a visible reason including which task holds a shared resource),
`create_task`, and `set_task_status` (done only with completion verified by readback, no open card,
no UNKNOWN effect; otherwise the server keeps the task waiting). `raise_decision` from a task chat
binds the card to the task and parks it in Needs input; the answer wakes the task chat
(`wakeTarget`). Humans use the CHAT | TASKS toggle in every chat header (`?view=tasks`, remembered
per chat) to see Ready for review / Needs input / Doing work / Up next and a Completed filter over
the bot's tasks, its own open questions, coordination threads, handed-off chats, mirrored tickets
and (chief of staff only) other bots' questions; rows open the existing card, thread or chat; a task
row opens a pane inside the board (build #910): status, the open question card, the task chat's
transcript interleaved with the human's notes, Details (brief, case, files, history) and a full
composer whose send wakes the task chat with any attachments. Build #911 adds a collapsed
"Customer thread" in the pane: the real OrderOps thread (customer left, us right) read through the
read-only mirror by ticket code only (never order number), linked via `cs_tickets.task_id`
(migration 0189), refreshed on open and every two minutes while the task is open; the open state is
remembered per browser session; `set_task_status` accepts `case_key` so a bot can add the ticket
code. After a
restart, working tasks are asked once per boot to reconcile against their sources before anything
is rescheduled. Task chats of one bot run concurrently up to the cap in `conversationManager`
(human chat first). No Make tab; no CS consolidation; identities unchanged. Deployment pending a
Nick-approved window (web + runner; migration 0188).

## Customer tickets owned inside Veneer: Miles pilot — October 16, 2026

Build #866, directed by Nick on a call. One bot, Miles, owns his customer tickets start to
finish inside Veneer while Nora, Tess, Owen and Avery keep working through OrderOps unchanged.
OrderOps stays the inbox and order system of record (Veneer has no server-side OrderOps client;
bots read OrderOps with their own logins), so the owning bot copies a ticket in with
`sync_cs_ticket`. The first sync opens the ticket's own chat (a coordination lane of the bot's
registered chat, visible exactly where that chat is), wakes it, and from then on that chat owns
the ticket: the whole record (customer, orders, thread, notes, questions) is injected as
reference data on every turn, so the bot re-reads OrderOps only for new messages. A
`customer.replied` or `ticket.created` event for a mirrored ticket wakes the ticket chat and
skips the owner's routine; `raise_decision` from a ticket chat is bound to the ticket (as_of
ticket id filled, status waiting_human) and the human's answer wakes the ticket chat; a human
note from the ticket page wakes it too, with Remember meaning "fold this into your skill".
Employees open Bots → Tickets on Miles's row (`#/bots/tickets/<bot id>`), filter Needs you /
Waiting / Done / All, search, and answer or leave a note on the ticket itself. Customer sends
are unchanged (draft, claim, record delivery). Enrollment is the `cs_ticket_owners` table,
seeded with Miles by migration 0185; `POST /api/cs-tickets/owners` toggles it. Catalog entry
`cs-tickets-in-veneer` carries the prompt. Build #868 adds the read-only OrderOps mirror: the web
service reads `GET /api/cs/conversations/:id/messages` for every open owned ticket every two minutes
with the dedicated principal Veneer Ticket Mirror (Doppler ervp/prd `ORDEROPS_TICKET_MIRROR_*`),
records new messages, wakes the ticket chat for new customer messages, backs off on errors, pauses
15 minutes on an auth refusal, and can only GET two allowlisted paths (pinned by test). Migration
0186 adds `last_polled_at` / `last_poll_error`, shown on the ticket page. Builds #866 and #868 went
live 2026-10-16 19:30Z. Build #872 (Nick's first-use feedback): the ticket page uses the bot composer
(attachments uploaded like chat, dictation, Live voice), human attachments ride on the note and reach
the ticket chat as upload paths; `add_cs_ticket_note` takes 2–4 tappable `choices` rendered under the
newest bot note (a tap posts the choice as a human note); bot notes are capped at three plain
sentences with no internal ids or REPLY TO prefixes (the server rejects obvious violations), and the
lane rules say to end an answer with choices or a decision card. Migration 0187 adds
`cs_ticket_messages.choices_json`. Deployment pending a Nick-approved window (web, runner).

## Sign-in holds end after ten minutes — October 19, 2026

Build #876. A filled secret with no later navigation used to keep a browser from pausing
forever (`sign_in` retention), so two Sage Lippert chats held ERVP browser slots for days and
Maya saw "4/4 slots occupied". A sign-in now holds the browser only while the chat's turn is
running or for ten minutes after the fill (`SIGN_IN_HOLD_MS` in
`server/src/veneerBrowser/secretFill.ts`); then the normal turn-end and idle sweep pause it.
The secret readback guard itself still lasts until the page changes, and pausing the browser
clears it, because the page holding the field is gone. keep_open remains the only way to hold
a page across turns.

## Leaner Veneer Browser — October 16, 2026

Build #865, approved by Nick. A working copy used to restore every tab from its last session
and add one more blank tab on each open, so copies averaged 16 tabs (worst 39, 27 blank).
Now the browser manager closes every page except the most recently active real page
(`/json/list` order) before a turn-end pause, and Chrome is started without a startup URL
when a saved session exists. A pause still never happens under a hold, a viewer, a turn, a
sign-in or a capture. Separately, the server deletes stopped working copies nobody has used
or watched for seven days, plus unowned copies on disk under the same age rule, unless a
hold, capture grant, unresolved controller recovery, human protection, running browser or
error row (a refused profile update) keeps them. Saved profiles and backups are never
touched; the next open clones the saved profile again, so only a sign-in never saved with
update_profile is lost. The `browser` catalog entry and its prompt say so.

## Nick approves code changes; eleven contract tool sets retired — October 14, 2026

Build #845. Only a turn Nick started (or James on his behalf, through his link) can queue a
build, hand new work to Platform Dev, or send new work to Boris. Other employees, bot
messages, wake-ups, routines, huddles, scheduled and spare runs are refused with a plain
explanation; a bot may still answer a Boris or Platform Dev chat that wrote to it this week.
The approver list is the `build_approver_user_ids` setting (default: the owner). A stuck bot
works around the blocker or raises one sentence to Nick. Core rules are v17. The
`nick-approves-builds` catalog entry reaches employees and bots.

Retired, with their tools, routes, verifier endpoints and catalog entries (tables kept for
history): composed SMS and its corrections, customer-email direction, exact refund, case
custody, paired contact verification, routine-message accept/claim/proof, correction
preflight, instruction obligations, the vendor-email gate and the custom-direction tracker.
Approved vendor and customer email now go through ordinary message drafts or the bot's
Gmail connector; a clear human direction is simply carried out and reported. Migration 0184
drops the old send-fence triggers. The dated sections below for those features are history.
Builds now dispatch even when bot turns fill the shared background slots (the disk floor
still applies).

## Archer conversational phone calls — October 7, 2026 (staged)

Build #638 replaces #629's staged static reminder adapter with Archer's existing live
voice worker, original chat and assigned voice. The catalog includes `bot-outbound-calls`
and updated `calendar-phone-reminders`; all bot calls support interruptions, questions
and new instructions through their original chat and existing execution guards.
Owner-only controls reuse the existing phone connection and Archer-scoped Google
connectors. The bounded worker and durable shared phone reservations are implemented,
with activation off by default. No restart, activation or live call was performed.
The original meeting-reminder direction is retained; deployment approval and the
concrete technical controls remain separate from business consent.
See [setup, tests and approval scope](./reports/calendar-reminders/build638.md).
The [#629 report](./reports/calendar-reminders/build629.md) remains historical evidence.

## Employee access

The permanent authenticated route is `/#/bot-guide`. It is part of the installed product, not an expiring public page. Desktop navigation has **Bot guide**; mobile navigation includes it under **More**. The restricted employee header also links directly to the guide. VeneerBots shows a feature-update notice with links to new and all features. The guide supports search, example copying, a share link, and individual feature links.

`server/src/featureGuide/catalog.ts` is the single catalog. The authenticated, noncached `GET /api/bot-workflows/guide` endpoint serves it to all active workspace roles, including restricted employees. It contains product instructions only, never customer records or account configuration. Instructions label role and setup limits; the guide does not grant feature access. Open guide and notice components refresh on focus, tab visibility, and every five minutes, so future catalog releases reach existing tabs.

A nonempty announcement plus its update date earns a **New** callout for 30 days beginning at midnight UTC on that date. Older instructions remain searchable. Baseline documentation has no announcement; revising copy alone need not announce a feature. The initial guide covers platform bot capabilities, not every bespoke connected business application's operations.

## Bot awareness

`botFeatureInstructions()` derives current capability instructions from the same catalog. Core rules v16 deliver them to all agents, including registered bots, through the existing `prepareConversationInstructions` path on **every new turn**. Both normal toolbox materialization and its required-instruction fallback use that path. The instruction hash changes with the content, so resumed provider sessions receive updated instructions. Frozen agent/project snapshots and existing user roles remain intact.

Since build #672 (October 9, 2026) only features with a short `prompt` are injected, as one or two plain sentences each, and the injected catalog must stay under 3,000 words (pinned by `server/test/botFeatureGuide.test.ts`). Staged, unenrolled, single-worker and human-UI-only features keep their full guide entry and `agent` text but have no `prompt`; their tools still carry their own rules. Add a `prompt` only for something bots use in ordinary work.

An idle bot receives the update before its next task; it is not woken merely to announce a feature or perform unrelated customer work. In-flight turns receive changes on their next turn. Guidance tells bots when to suggest/use each capability and retains authorization, approval, and setup limits. No owner broadcast or per-bot prompt editing is needed.

## Required release work

For every added, changed, or retired bot capability:

1. Update the catalog in the same source change. Include employee steps using actual UI labels, a realistic example request, audience, setup and access limits, and concrete agent tool/use instructions. Retired behavior must not remain advertised as available.
2. Set the actual release date and announcement for meaningful changes. Describe what employees can do and how to start. Distinguish implemented, connected, and activated behavior; verify integration status rather than promoting a planned cutover as live.
3. Verify the full and restricted employee guide, new callouts, search, and mobile layout. Verify fresh and resumed agent instructions reflect the catalog without changing frozen snapshots or widening authority.
4. Run root typecheck, the full test suite, and build before restart. Commit and push the verified change. Include the guide link in the release response.

This checklist is also a standing Platform Dev core instruction, refreshed for existing chats; it is not left solely in a document that developers must remember to find. Catalog contract tests require dates, stable links, human instructions, bot guidance, and aging behavior. Tests cannot infer the semantics of arbitrary future feature code: the shipping agent remains responsible for inventory completeness.

## Initial rollout limits

At this release, the OrderOps event transport is deployed and verified, but live sender enablement, receiver routines, and overlapping polling reconciliation remain a separate pending cutover. Device push requires a human to enable browser/device permission. The guide documents these limits without changing production business workflows.

## Chief of staff and Google Calendar (October 2, 2026)

Build #534 adds two catalog entries. `chief-of-staff` covers the owner's single cross-business bot: `designate_chief_of_staff` (owner or the owner's Platform Dev, audited in `chief_of_staff_audit`) and `list_open_questions`, a read-only view of other bots' unanswered questions the owner can answer. The designation does not change message reach: a registered bot outside every business could already list, read and message bots in any business its owner can see, and that rule in `server/src/conversations/access.ts` is unchanged. `google-calendar-connector` covers the Composio `googlecalendar` toolkit pinned at 20261001_00 with 19 read-only and 47 full tools; no account is connected by the release.

## Bot calls (October 2, 2026)

Build #539 adds the `bot-calls` catalog entry. A bot's waiting question can ring the person in Veneer before it waits as a card; rules and limits are in `docs/bot-calls.md`. Bots take no new action: `raise_decision` is unchanged, and the entry tells them to phrase `proposal.question` as one plain spoken sentence and never to re-raise a question to trigger another call. Every bot starts with calls off for every person.

## Runway and sign-in based MCP connectors (October 3, 2026)

Build #549 adds the `runway-connector` entry and a `remote_mcp` connector kind (`server/src/connectors/remoteMcp.ts`): OAuth 2.1 with PKCE and dynamic client registration against a hosted MCP server. Provider tokens are kept in the install's secret store and never written to a chat's MCP config; chats call a loopback relay (`/remote-mcp/<install>/mcp`) with a per-install key, and the relay adds the current token, refreshing it once at a time. Adding another provider is one catalog entry with its MCP address and scope. Nothing is connected by the release: each person signs in themselves.

## Vibe streaming TV connector — October 8, 2026

Build #646 adds Vibe through the existing remote MCP OAuth/proxy infrastructure.
Its public protected-resource metadata advertises `offline_access mcp:tools mcp:resources`;
its authorization metadata supports dynamic registration, public clients and S256 PKCE.
The connector uses `https://api.vibe.co/mcp`. No provider tokens enter chat configuration.

Open Settings → Connectors → Vibe and sign in. Existing personal/shared installations,
labels and Selected projects support multiple project connections. Project scope controls
who receives the connector, not which advertisers the signed-in Vibe account can access.
Verify the actual advertiser identity for MP Health, Bulk Bid or another project before
campaign work. Setup authorizes no spending. No live account was connected during validation.
The `vibe-connector` guide entry delivers these limits to employees and fresh/resumed bots.

See the [verification report](./reports/vibe-connector/report.md).

## Close a finished chat (October 14, 2026)

Build #832 adds the `close-chat` catalog entry and the `close_chat` tool: a bot reports and
archives its own one-issue chat once nothing it owns is still live. Standing bot chats are
never closed and nothing is deleted. Rules and blockers are in [close-chat.md](./close-chat.md).

## Verification and changed files

Root typecheck, the full test suite, and the production build passed: 2,166 server tests (5 skipped), 850 web tests, 40 browser-manager tests, and 21 installer tests. Isolated browser checks covered desktop and mobile, full and restricted employees, keyboard navigation, new-feature discovery, search, copying examples and links, feature permalinks, overflow, refresh after a catalog update, announcement aging, and failure/retry. Browser fixtures never accessed production business data.

The shell’s default Node 22 binary had a missing shared library. Validation uses the product’s required Node 24 from `/opt/homebrew/opt/node@24/bin`.

![Desktop guide](./reports/bot-guide/desktop.png)

![Restricted employee mobile guide](./reports/bot-guide/employee-mobile.png)

Changed files:


- [docs/bot-feature-guide.md](/Users/archerclawdington/veneer-os/docs/bot-feature-guide.md)
- [docs/reports/bot-guide/desktop.png](/Users/archerclawdington/veneer-os/docs/reports/bot-guide/desktop.png)
- [docs/reports/bot-guide/employee-mobile.png](/Users/archerclawdington/veneer-os/docs/reports/bot-guide/employee-mobile.png)
- [scripts/bot-guide-browser-check.mjs](/Users/archerclawdington/veneer-os/scripts/bot-guide-browser-check.mjs)
- [server/src/featureGuide/catalog.ts](/Users/archerclawdington/veneer-os/server/src/featureGuide/catalog.ts)
- [server/src/botWorkflows/routes.ts](/Users/archerclawdington/veneer-os/server/src/botWorkflows/routes.ts)
- [server/src/bots/employeeAccess.ts](/Users/archerclawdington/veneer-os/server/src/bots/employeeAccess.ts)
- [server/src/instructions/context.ts](/Users/archerclawdington/veneer-os/server/src/instructions/context.ts)
- [server/test/botFeatureGuide.test.ts](/Users/archerclawdington/veneer-os/server/test/botFeatureGuide.test.ts)
- [server/test/botWorkflowRoutes.test.ts](/Users/archerclawdington/veneer-os/server/test/botWorkflowRoutes.test.ts)
- [server/test/instructionContext.test.ts](/Users/archerclawdington/veneer-os/server/test/instructionContext.test.ts)
- [web/src/App.tsx](/Users/archerclawdington/veneer-os/web/src/App.tsx)
- [web/src/components/NavBar.tsx](/Users/archerclawdington/veneer-os/web/src/components/NavBar.tsx)
- [web/src/components/BotGuideNotice.tsx](/Users/archerclawdington/veneer-os/web/src/components/BotGuideNotice.tsx)
- [web/src/lib/botGuide.ts](/Users/archerclawdington/veneer-os/web/src/lib/botGuide.ts)
- [web/src/lib/botGuide.test.ts](/Users/archerclawdington/veneer-os/web/src/lib/botGuide.test.ts)
- [web/src/screens/BotGuide.tsx](/Users/archerclawdington/veneer-os/web/src/screens/BotGuide.tsx)
- [web/src/screens/Bots.tsx](/Users/archerclawdington/veneer-os/web/src/screens/Bots.tsx)
- [web/src/screens/EmployeeWorkspace.tsx](/Users/archerclawdington/veneer-os/web/src/screens/EmployeeWorkspace.tsx)

## Unified Chats — September 23, 2026

Chats replaces the separate VeneerBots and Messages destinations. The project conversation surface is labeled Workspace. People contains human DMs and groups with other people; Bots retains individual bots, team groupings, and bot-only groups. Blue person and violet bot badges count unread conversations for the signed-in user across businesses. The work overview remains accessible from Chats.

The + button starts a human DM, opens an existing bot, or creates a group. Typing @ distinguishes current members from bots available to invite. Inviting a bot from a DM creates a separate group with explicitly reviewed text and the first request in one transaction. The original DM and its attachments stay intact. All humans must already have access to the bot. Existing groups retain creator-only membership management and disclose full-history access.

Room bots still do not inherit their original connected accounts or private history. The UI, invitation dialog, wake instructions, and guide explain this limit; QuickBooks actions still use the original connected bot and existing approval flow. No financial integration or external action was enabled by this release.

Verification and screenshots are recorded in [the implementation report](./reports/unified-chats/report.md). The guide browser checks cover full and restricted employee access, feature discovery, current steps, search, aging, and refresh. The instruction-context regression verifies that resumed bots receive the new Chats and invitation guidance without changing their frozen role snapshots.


## Routine scope handoff — September 25, 2026

The current business owner can open `/#/routine-scope-review` after routine source enrollment, prepare the exact decision tuple and actual source case locators, then separately review the complete source projection and classify its scope. Case handoff and classification have independent immutable records and revocations. Unknown/business-wide scope stays blocking. No service inventory or bot owner impersonation is added.

The owner-facing review includes the original decision under its existing ACL in the same snapshot as its version/hash/event tuple. The dedicated source service can retrieve only one exact handoff ID with current trust, owner, ACL and tuple checks. Its first matching observation binds to the owner request UUID; later explicit refresh preserves the same handoff binding. Preparation is never business approval, source eligibility or customer delivery. Source activation remains dependent on runtime/schema setup and genuine owner enrollment.

Catalog entry `routine-scope-handoff` supplies the dated announcement, owner steps, example, access/setup limits and current/resumed-agent instructions. The release verification and compatible source payload are retained in [the handoff report](./reports/routine-scope-handoff/README.md).

## Group bot activity — September 25, 2026

Mixed human/bot rooms now show room-specific bot status above the composer, refreshed by the existing visible-room polling. Status comes from isolated room workers and durable wake, queue, pending-turn, approval, and question records. Working includes a turn awaiting recovery after restart; it does not claim text is streaming. A later room reply is labeled Reply posted, without claiming it answers a particular request. No room reply with no pending work is not a success receipt. Waiting and errors may need administrator investigation; private prompts, errors, approval details, and worker IDs are not exposed to room members.

Select an exact recipient through the @ picker. Sent messages list selected recipients, and plain mention text with no recipients gets a warning. Plain text never creates a wake. Membership, bot access, private-session isolation, and external action permissions remain unchanged. The team-messages catalog entry delivers these instructions to employees and fresh/resumed bots.

Implementation and verification files:

- [server/src/rooms/service.ts](/Users/archerclawdington/veneer-os/server/src/rooms/service.ts)
- [server/src/rooms/routes.ts](/Users/archerclawdington/veneer-os/server/src/rooms/routes.ts)
- [web/src/lib/teamRooms.ts](/Users/archerclawdington/veneer-os/web/src/lib/teamRooms.ts)
- [web/src/screens/TeamMessages.tsx](/Users/archerclawdington/veneer-os/web/src/screens/TeamMessages.tsx)
- [server/test/teamRooms.test.ts](/Users/archerclawdington/veneer-os/server/test/teamRooms.test.ts)
- [server/test/teamRoomRoutes.test.ts](/Users/archerclawdington/veneer-os/server/test/teamRoomRoutes.test.ts)
- [web/src/lib/teamRooms.test.ts](/Users/archerclawdington/veneer-os/web/src/lib/teamRooms.test.ts)
- [scripts/room-activity-browser-check.mjs](/Users/archerclawdington/veneer-os/scripts/room-activity-browser-check.mjs)
- [server/src/featureGuide/catalog.ts](/Users/archerclawdington/veneer-os/server/src/featureGuide/catalog.ts)

Validation: root typecheck and the full suite passed (2,507 server tests, 898 web tests, 40 browser-manager tests, and 29 installer tests; five server tests skipped). Isolated browser checks verified queued/working/error polling, selected-recipient display, plain-mention warnings, and overflow at 390px and 1280px. The guide browser checks passed for full/restricted employees, discovery, search, mobile layout, refresh, and aging. Instruction-context and catalog tests passed for fresh/resumed agent delivery. No real employee messages were sent.


## Routine training without a build slot — September 26, 2026

The existing Save reusable instructions feature now distinguishes authorized training text,
procedural documentation, task receipts and isolated artifacts from software changes. Bots
save ordinary training through the applicable project skill; they coordinate overlapping
edits, read current content, patch narrowly and verify the saved result. An unresolved file
ownership conflict delays that edit only.

Software source, executable automation, dependencies, schemas and deployment changes still
use the durable build queue. Mixed requests queue their software portion. Training never
grants account access, financial or customer-send authority, and this update does not cancel
or reclassify existing queue entries automatically.

The same guidance is delivered by core rules v15, the enqueue_build tool description, and
catalog entry training. The existing resumed-session test verifies delivery while preserving
the frozen role snapshot. Isolated browser checks cover full and restricted employees,
desktop/mobile guide access, training search and example copying, plus existing refresh,
announcement aging and error recovery behavior. No live business actions are used as tests.

Clara-specific procedure consolidation also completed under build 374: current native
ownership, bounded passes, routine custody, training and artifact delivery replace the
obsolete migrated worker/card mechanics. Her original routine keeps its timing and owner.
Skill/regression checks and independent no-effect behavioral review passed; existing
accounting cases and financial authority were preserved. See the
[completion report](./reports/training-without-builds/report.md). This does not certify
live connector parity or completion of her outstanding business cases.

## Authenticated approved case mapping — September 28, 2026

Approved-message delegation can preserve an approved UUID and a different ticket code
when the server verifies their persisted equivalence under a protected, caller-specific
OrderOps registration. No aliases or credentials are accepted from bot request bodies.
Fresh source authority and a supplemental immutable fingerprint are checked through
inspection, delegation, acceptance, claim and receipt reconciliation. Original exact
approval, named executor, one-time claim and completed-receipt rules remain intact.

The native contract is implemented; live unequal-ID use remains disabled until the
source capability account/business/runtime projection and own-credential custody are
established. Equal-ID messages need no new setup. Missing source setup is not missing
human consent. The catalog supplies the same steps and limitations to employees and
fresh/resumed bots. See the [executable resolver contract](./reports/approved-case-ticket-binding/resolver-contract.md).


## Dedicated approved-case source reads — September 28, 2026

BUILD428 adopts only the deployed dedicated OrderOps capability and bounded case GETs,
with no legacy fallback. The BUILD425 approval, mapping, claim and receipt guards stay
intact. Source account/business/runtime support is now deployed; the remaining activation
dependency is scoped native-server credential-use permission and protected registration.
No duplicate customer approval is needed. The shared catalog carries this distinction
for employees and fresh/resumed bots. See the [current resolver contract](./reports/approved-case-ticket-binding/resolver-contract.md).


## Approved-case registry activation — September 28, 2026

BUILD429 configures the existing six-caller ERVP resolver under current scoped custody
permission. Earlier missing-permission status is superseded. Original case owners use
their own inspector on the unchanged current approval; configured custody does not
certify case readiness or customer delivery. Expiration is October28 at21:04UTC, with
revocation checks at each stage. See [activation receipt](./reports/approved-case-ticket-binding/build429.md).

## Separate instruction obligations — September 28, 2026

The original instruction-owning bot can now inspect and record a separate SMS intent after a direct human source has already answered an email proposal. The immutable intent record retains the existing answer and the exact later draft separately. It always reports `execute:false` and identifies missing exact-payload authority and authenticated source-case linkage; it does not authorize the ordinary draft or request a duplicate approval. Full/restricted employee guidance and fresh/resumed bot instructions come from the `instruction-obligations` catalog entry. The [supported contract](./reports/instruction-obligations/contract.md) describes inspection, idempotent recording, drift and revocation.

## Composed SMS evidence review — September 28, 2026

The `composed-sms` catalog entry describes original-owner correspondence inspection, prospective exact composition authority, and named-executor acceptance/claim/receipt tools. Unlike BUILD431's intent-only record, the native lifecycle has a positive single-use path under verified evidence and accepted source transport. The installed source v1 consumer truthfully reports unknown SMS sender ownership and unavailable native-action transport; live derivation and dispatch are not enabled. It requires a separate correspondence-reader custody receipt and never extends the email resolver's permission implicitly. The [contract](./reports/composed-sms/contract.md) identifies exact fields, review semantics, duplicate/UNKNOWN protections and remaining source prerequisites. No second customer approval, alias merge or ordinary-draft authorization retrofit is introduced. Full/restricted employee and fresh/resumed agent delivery are tested from the shared catalog.

BUILD434 configures that separate correspondence-reader custody for Grant, Owen, Avery, Nora, Miles and Tess until October 28, 2026 at21:04UTC or earlier revocation. Original owners may use `inspect_composed_sms`; no duplicate reader setup is needed. Source sender ownership remains unverified and dispatch remains unsupported. The [activation receipt](./reports/composed-sms/build434.md) retains exact permission, bindings and runtime verification.

## Dedicated composed-SMS dispatch — September 28, 2026

BUILD435 replaces the synthetic bot execution claim with reservation-only behavior.
The named executor receives `execute:false`; only the first authenticated source
service association can entitle its exact fenced attempt. Lost association responses
remain UNKNOWN. Receipt recording fetches the source's exact persisted action rather
than accepting a bot's provider ID. `SENT_ACCEPTED` distinguishes provider acceptance
from delivery. The catalog updates employees and fresh/resumed bots together.
Dedicated service custody, an accepted positive sender/guard adapter and the source
prepare expiry/key readback extension remain outstanding; existing correspondence
reader setup does not need to be repeated. See the [contract](./reports/composed-sms/contract.md).

## Composed SMS current context — September29,2026

BUILD440 adds exact-action service context and explicit v2 dispatch association.
Native holds, obligations, revocations and ACL changes are rechecked atomically;
unknown scope remains blocking, never inferred unrelated from case IDs. Dedicated
CF transport and approved protected credential destinations are provisioned, but
source installation, accepted guards/sender adapter and final native service registry
remain pending. No repeated customer approval or reader setup is needed. The shared
composed-sms catalog carries these limits to employees and resumed agents. See the
[current contract](./reports/composed-sms/contract.md).

## Composed SMS sender and scope consumers — September 29, 2026

BUILD444 implements separate authenticated sender evidence and scope-closure consumers,
plus original-owner `inspect_composed_sms_scope`, `record_composed_sms_scope` and
`revoke_composed_sms_scope`. Reviews bind actual immutable native tuples to refreshed
persisted source components. Unsupported or incomplete scope stays blocking. This is
factual scope review, not another customer approval. Explicit current-context v2 and
association v3 preserve historical contracts and recheck reviews atomically.

Source installation is disabled. New evidence producers and scoped custody, current
sender evidence, executed writer coverage and final native service registration remain
pending; this release does not enable customer dispatch. The shared catalog supplies
employee and fresh/resumed agent instructions. See the [accepted native consumer
contract](./reports/composed-sms/build444/contract.md).

## Scoped composed-SMS registry setup — September 29, 2026

BUILD447 configures the dedicated service/evidence registries using actual installed
source ACLs and final scoped custody. It accepts only the exact reviewed source
guard implementation and executed lock/failure coverage, not case readiness or
post-commit revocation. Fresh sender/process proof, recipient-timezone evidence
and source installation of the native acceptance remain independent prerequisites.

The source closure deliberately stays incomplete for correspondence, subjects,
notes, QA, tags, unsupported references and non-E164 phones. Original-owner review
cannot turn that incomplete model into unrelatedness. Report the concrete evidence
limit rather than requesting duplicate consent, merging cases or changing records.
The shared catalog exposes these setup limits to employees and resumed agents.
See the [installation report](./reports/composed-sms/build447/README.md).

## Prospective human correction review — September 29, 2026

The original source owner can use `inspect_composed_sms_correction` to read a later authenticated correction, full native context and exact corrected draft without rewriting the earlier answer or consumption. Explicit unconditional composition AND sending requires semantic review; edits, status questions, quotations, conditions and ambiguity fail closed. With verified source/sender evidence, `derive_composed_sms_correction` records an immutable prospective proof under the shared original action fence. `read_composed_sms_correction` reconciles a lost response read-only by the same decision, source and request key.

The source authority contract does not yet accept this distinct correction proof. No corrected authority may use old accept/claim/export; no customer effect or readiness is implied. Sender/process, scope completeness and timezone remain independent requirements. The dated `composed-sms-correction` catalog entry reaches full/restricted employees and new/resumed agents. [BUILD450 contract and validation](./reports/composed-sms/build450/README.md).

## Native-only correction preflight — September 29, 2026

`inspect_correction_preflight` and `review_correction_preflight` let the original decision owner inspect complete bounded native human context without a draft or source/sender fetch. Every later human message receives exact semantic review; status-only questions do not automatically supersede or supply consent. Outputs remain execute:false/ready:false/authority:false, with no persisted review or business mutation. They are not BUILD450 authority/transport evidence. The dated `correction-preflight` catalog delivers steps and limitations to employees and resumed agents. [BUILD451 report](./reports/composed-sms/build451/README.md).

## Integrated correction review — September 29, 2026

BUILD452 adds explicit correction-v2 inspect/derive/reconcile tools. The original owner submits complete BUILD451 review input with current correction/draft/source inspection, continuing composition/send citations and narrowing continuity; detached review hashes are not authority. Later status-only questions give no consent. Named executor claims remain reservations only. Historical tools and proofs retain their meanings; new source projection/routes require an explicit protected amendment and source adoption across intents and precontext audit rows. Employee and current/resumed instructions come from `correction-integration` in the catalog. No source activation or real-case readiness is claimed. See [contract and source adoption](/Users/archerclawdington/veneer-os/docs/reports/composed-sms/build452/source-adoption.md).

## Prospective completed-case custody — September 30, 2026

`prospective-case-custody` documents original-reviewer inspection and prospective issuance, exact read-only reconciliation and revocation. The full/restricted employee guide and fresh/resumed agent instructions carry the same enrollment and no-effect limits. Dedicated human enrollment uses authenticated `/api/bots/case-custody/enrollment/prepare` then `/confirm` against an independently accepted protected source registration. Bots cannot perform that enrollment; the one setup step is technical trust, not a duplicate Dometic business approval.

No production registry or source consumer is installed by the native release. Authority is restricted to insertion of a prospective custody ledger entry, not a reopen, lease, customer contact, refund or historical ownership repair. Historical retired identity must be authentically enrolled in historical-only mode; it is never reactivated. Missing human provenance, source coverage or prior-effect resolution blocks. Original reviewer Henry and executor Nora remain separate roles. See [contract and acceptance limits](./reports/case-custody/build485/contract.md).

### Paired contact verification (September 30, 2026)

The `paired-contact-verification` catalog entry supplies employee and resumed-agent instructions. This native integration supports only a new exact human-approved `proposal.contact_verification` manifest with both existing customer IDs, source revisions, purchaser statement, ordered email/SMS public templates and one source-only secret-link slot each. Do not request outreach approval until executable dedicated setup and the exact manifest exist. Existing SMS/draft/custody approval never authorizes substitution. No source secret or actual link URL belongs in native records or chat.

After genuine dedicated owner enrollment, the original owner uses `inspect_contact_verification`, then `issue_contact_verification` with the exact inspection hash/key. Both are nonexecuting. The accepted source service must independently authenticate its persisted paired generation and both intents before the first one-time dispatch association. Native receipt calls fetch authenticated source proof; no bot SID assertion. `read_contact_verification` reconciles uncertainty, and `revoke_contact_verification` preserves reservations. Second-channel dispatch waits for first provider acceptance. UNKNOWN, rollback, expired or revoked authority never permits another generation/key. Public redemption, source mutation, identity association and financial clearance remain separately governed. No production registration or source enablement was installed by this release.

Paired contact decisions show both exact public templates, accounts/from/recipients, statement and fixed opaque link placeholders before the answer controls. The expandable public manifest retains exact identifiers/revisions. Queue quick-approval is unavailable for this new proposal type; no actual link secret is displayed or generated.

## Staged controller reconnect (September 30, 2026)

BUILD505 adds original-owner `inspect_controller` and `reconnect_controller` guidance to the catalog. This change is staged: the active slot expressly forbids the coordinated restart required to load the server migration and manager process-generation marker. It does not announce a successful live recovery.

After separately authorized deployment, the owning bot obtains the exact tuple from inspection, reconnects with one stable request key, and performs its own tabs/read. A detached result never resolves a prior UNKNOWN operation or permits replay. Missing pinned bridge proof, changed process generation, or uncertain controller shutdown remains blocked; no Chrome-close fallback exists. Employee and full/restricted resumed-agent catalog delivery is covered by the shared guide tests. [Implementation and deployment limit](/Users/archerclawdington/veneer-os/docs/reports/browser-controller-reconnect/build505/report.md).

## Global question desk and hotline — October 1, 2026

The `question-desk` catalog entry documents the global question line, persistent desktop dock,
mobile sheet, personal reminders and explicit hotline coordinator. The original native decision
remains the authorization record. Queue preferences never approve, defer or execute it. The
employee API boundary allows only human-scoped question-line GET/POST; decision and source ACLs
remain enforced. The hotline pins each operation to the currently selected question and uses the
existing VoiceWorkspace checks. Launched with owner approval in build #529; live authenticated
question-line, dock, guide and voice-configuration checks passed. See
[the launch receipt](./reports/question-desk/build529.md) for verification and limits.


## Direct-human vendor email — October 2, 2026

The `vendor-email-direction` catalog entry reaches full/restricted employees and fresh/resumed bots. The original registered executor can inspect the exact authenticated own-chat human instruction, bind a prospective composed vendor reply, and claim one attempt using existing Gmail access. The complete native context, later corrections, current drafts/decisions, exact account/recipient/thread/replied-to message/body and retained attachment hashes are reviewed together. No ordinary draft, human approval or delegation is retrofitted.

Bindings and events are immutable. An explicit unclaimed correction creates a successor; a permanent business/account/thread fence prevents a second attempt after claim, UNKNOWN, failure or revocation. Ordinary native email claims to the same account/recipient are conservatively blocked. This release is deliberately limited to one recipient, PDF/image attachments, one thread per native human instruction and one attempted reply per thread. Existing source ownership, tool permissions and financial gates remain intact. Provider receipt evidence is the original executor’s accountable readback, not a server Gmail fetch or proof of recipient delivery. No automatic sender or new source grant is installed, and no business email is sent by validation.

See [the implementation and acceptance report](./reports/vendor-email/build533.md).

## Evidence source validation — October 2, 2026

BUILD541 stages strict per-source callable schemas for raise/update and bounded nested
proposal diagnostics. The `decision-evidence-validation` catalog entry reaches full
and restricted employees and fresh/resumed agent instructions. Original owners must
reconcile existing cards and exact current versions before separately authorized
submission. Valid evidence stays intact; missing IDs are verified, never invented.
Null account/refund fields do not establish complete refund proof.

No source access, attachment verification or business approval guard is relaxed.
Deployment remains subject to the BUILD505 browser-preservation restriction; this
guide entry explicitly labels the repair staged.

## Answer once (October 3, 2026)

Build #545 adds the `progress-notes` catalog entry and revises `result-threads`. Bots appeared to answer twice in two ways: a bot answered a human result reply with `reply_message_thread` and then restated it as its final response (157 of the 170 bot thread replies on record were followed by one), and text a bot wrote before a tool call rendered as a full answer bubble beside the real answer.

The reply prompt and the tool description now tell the bot to answer once, in its final response. The timeline (`web/src/lib/assistantNotes.ts`) shows every message of a turn except the last as a compact expandable row, and collapses an older closing message that restates the bot's own thread reply. Nothing is removed: rows expand in place with Listen, Reply and reactions, and search and history are unchanged.

Verified on an isolated instance with a throwaway data directory and real Claude and Codex turns: the pre-fix build reproduced both duplicates on Codex; on the fixed build four result replies per provider (one sent mid-turn) each produced a single answer and no bot thread reply. Browser checks at 390 and 1440 pixels covered the reported chat's own history, expand and collapse, keyboard toggling, a 3,300-event real history, a live multi-step turn and a stopped turn. Grok and OpenRouter were covered by event-shape unit tests only, not live turns.

![Before: the answer shown twice](./reports/answer-once/before-1-mobile.png)

![After: the repeat is one small row](./reports/answer-once/after-history-1-mobile.png)

![The reported chat after the change](./reports/answer-once/reported-case-mobile.png)

## New work gets its own chat (October 3, 2026)

Build #550 revises the `handoffs` catalog entry. A bot with new work for another kind of agent used `send_message` on whichever existing chat ran that agent, and the receiving chat queued the build in its own human thread: build #549 (Runway connector) ran inside an unrelated "Bot avatar voice calls" chat.

Three changes. `enqueue_build` called from a coordination lane now creates a new chat for the build, linked to the chat that asked, unless the receiving agent sets `continues_this_chat`; a registered bot keeps its one standing chat. `handoff` now sends the requested agent type (the `assistant` argument was documented but never passed), and an agent-created Platform Dev chat without a project joins the project of the most recent Platform Dev chat, so it shares their build queue. The `send_message`, `handoff` and `list_conversations` descriptions tell bots to start a new chat for new work.

Typed messages now carry the on-screen chat in an `X-Veneer-View` header, and the web service logs `[human-send] conversation=… view=… match=…` without the text, so a report that a message reached the wrong chat can be checked. A read-only audit found no path that sends a composer message to a chat other than the one displayed.

Verified on an isolated instance with real turns: Claude and Codex assistant chats each opened a new Platform Dev chat for a new request; a build forced through `send_message` into an existing Platform Dev chat ran in a new chat and left that chat's thread untouched; a same-topic follow-up build stayed in the owning chat. The forced-message and follow-up cases used a Claude Platform Dev chat only; the Codex sender declined to message an unrelated chat, so the Codex receiving side was not exercised.

## UNKNOWN tab inspection (October 6, 2026)

Build #592 stages `inspect_unknown_tabs {}` for the original recovery actor in the original browser-owning chat. It reads only tab metadata through an existing authenticated pinned bridge, checks unchanged original runtime/process and owner access before dispatch and after observation, and appends a separate immutable sanitized inspection audit. The original recovery tuple, actor, request key/hash, UNKNOWN history and generic command fence remain unchanged. No original request body is needed or reconstructed.

This is metadata inspection, not rendered gallery verification, camera interaction, a successful recovery or execution entitlement. No ticket, CLI, new bridge, lifecycle operation, page action or retry is issued. A removed bridge or a legacy bridge without bound provenance stays blocked; current status cannot retroactively label it. Employee guide and fresh/resumed agent instruction delivery are tested. Activation remains subject to BUILD505 preservation restrictions. Neither a root restart nor an old process-local bridge surviving deployment is assumed.

## Exact original-payment refund — October 6, 2026 (staged)

The `exact-refund` catalog supplies employee and fresh/resumed-agent instructions.
Only the original registered executor may inspect and prospectively bind unchanged
human approval through dedicated protected scope pins and complete context review.
Bots never obtain refund execution entitlement. A dedicated source service must
prove one durable intent and obtain the first one-time association after current
native and source checks. All refund paths must share source mediation; native
SQLite is not a lock on external provider actions. UNKNOWN/rollback permanently
fence the order. Existing return-window refundAuthorized:false is unchanged.

Dedicated production trust, actual source integration/writer acceptance and fresh
payment/material/refund inventory mapping remain missing. No issuance, refund,
customer SMS or automatic setup occurs. BUILD505 preservation still blocks restart;
this capability is staged, not deployed. See the [contract](./reports/exact-refund/build606/contract.md).

## Custom purchasing direction review — October 7, 2026 (historical; corrected by #652)

Build #640 adds original-owner native text inspection, semantic review and immutable
tracking through `inspect_custom_direction`, `record_custom_direction_review`,
`read_custom_direction` and `record_custom_direction_fence`. The old decision, its
version and raw custom answer stay unchanged. Every response denies execution,
authority, readiness and dispatch entitlement. No approval consumer accepts this
review; no blanket custom-to-running transition was added.

The only scope shape is a purchasing unit-cost correction. Complete bounded native
human/result/shared voice text and all later human classifications are required.
Every scope field needs an explicit supported/unsupported/ambiguous assessment;
observed source identifiers and business authority are not server-authenticated
proof. Missing source execution mediation, media bytes and current source guards
remain named dependencies, rather than another request for business consent.
Inflight and UNKNOWN evidence is permanent and cannot be replaced or cleared.

Employees can ask: “Retain my MORryde price correction separately and report the
exact source execution dependency without asking again.” The original bot inspects
the immutable answer and reports dependencies; Platform Dev never records the
review as Clara. Guide: `/#/bot-guide?feature=custom-direction-review`. The shared
catalog delivers these limits to full/restricted employees and fresh/resumed bots.

The shared MCP surface is included in the staged customer-email native artifact
manifest. Build #640 regenerates that digest after adding these separate tools.
Existing registries pinned to the prior artifact fail the unchanged trust guard;
this release does not replace registry pins, enroll custody or approve a customer
send. Historical acceptance reports remain unchanged.

A clear human direction and unverified source mapping are reported separately.
`direction_assessment: direction_retained` can coexist with `scope_unverified`;
missing source proof is never labeled as missing human business consent.

## Owner-chat email sends — October 8, 2026

Build #651 adds the `owner-chat-email` entry. In an ordinary chat, the chat's own human's
direct "send it" goes out once through their attached Gmail connector after a draft readback;
the vendor, customer-email-direction and approved-message entries now state they govern
registered business bots only. Those contracts return a distinct "not a registered business
bot" error to never-registered chats (`server/src/bots/unregisteredChat.ts`) instead of
"revoked"; deactivated registrations keep their existing errors. No guard or approval for
registered bots changed. `CUSTOMER_EMAIL_NATIVE_ARTIFACT_HASH` was regenerated because
`vendorEmail.ts` and `customerEmailNative.ts` are pinned; no customer-email registry is configured.

## Authorized custom-direction follow-through — October 8, 2026

Build #652 corrects #640’s invented blanket integration requirement. The original
bot may follow a clear purchasing correction through its existing trained source
workflow. The tracker does not grant business permission, but its `execute:false`
is not a reason to stop already-authorized source work or request a new enrollment.
Actual source/tool permissions and any capability-specific approval gate still apply.

The owner inspects the immutable custom answer, records the full direction and
later-human assessment with bounded scope and fresh own-source observations, then
calls `record_custom_direction_result` for `running`. Only the first recording
starts the tracked attempt. The bot uses its existing source tools once and records
`verified_completed` after actual matching PO and inventory-cost readbacks, including
unchanged retail and protected fields. Source API IDs come from the bot’s source
reads; `scope_review` is optional, not another human paperwork requirement.

`renew_custom_direction` refreshes observations/review or narrows operations before
any attempt. Immutable original records and migration 0160 are retained; migration
0161 adds append-only amendments and progress with one running attempt and one
completion. UNKNOWN/inflight fences cannot be removed, renewed or rekeyed. Lost
running responses are reconciliation-only; no retry of source effects. Genuine
readback reconciliation may record completion while keeping the fence permanent.
Raw original answer/proposal/version and every approval-bound consumer stay unchanged.

The catalog and durable answer-wake instructions explain the distinction to fresh
and resumed agents. Guide: `/#/bot-guide?feature=custom-direction-review`. No business
write, approval as Clara, duplicate consent or new business authority is performed
by this release. The original Clara retains the actual correction and verification.


## Lippert startup failure reconciliation — October 8, 2026

Build #653 adds an owner/Platform Dev exact-run inspection and reconciliation endpoint.
The server reads matching complete retained/current native Claude files and requires an
initial provider-marked synthetic HTTP 429 before model/tool execution. A separately
reviewed immutable disposition can remove only the task-wide fence; the original failed
run, batch, hints and queued continuation stay blocked. No pass is forged or original
hint replayed. Current manual-lane/shared-portal coordination and native deployment
clearance precede installation and reconciliation. UNKNOWN and attempted work remain
fenced. The catalog delivers these limits to full/restricted employees and resumed bots.
See the [implementation, exact original disposition and validation](./reports/lippert-startup/build653/report.md).


## Pending Lippert cost questions — October 8, 2026

Automatic candidate dispatch reads fresh `needs_input` questions belonging to the exact reviewed original source-custodian chat, with current task assistant, owner, project and active registration checks. A shared assistant name does not identify a custodian. It matches only structured `as_of.orders` roots through reviewed immutable source identity mappings. The build 655 mappings for #100122455 and #100122466 cite the original Sage authenticated source readbacks and their exact SHA-256 hashes; they grant no authority or eligibility. Unknown/missing or workload scope stops dispatch rather than inferring unrelatedness. Future mappings require independently reviewed source evidence and a queued technical change; this release provides no caller-supplied mapping or authority endpoint.

Mapped held events retain the original pending batch and no run/start association. Eligible hints alone enter a separate sealed batch, with the eight-order limit applied only to eligible hints. Automatic worker prompts exclude held canonical IDs and order numbers from hints **and the full source queue/daily backup**. A held-only backlog does not launch or hot-loop. Inspect and signed readback expose `decision_holds`, including unresolved scope blockers. Fresh question resolution removes this scheduling hold only; original source approval, cost, address, ownership, duplicate and UNKNOWN checks still apply. Manual source purchasing remains independent.

Example: “Reconcile the proven original startup failure, retain both pending cost questions and their candidate events, and allow only unrelated eligible hints after current portal coordination.” Deployment must pass root typecheck, full tests and build before root `npm run restart`; staged documentation never proves installation or a purchase.


Build655 installed the validated reconciliation and cost-question exclusions on October8; see the report for exact authenticated receipts. The original ed3dac84 disposition is recorded, while failed #451 hints and #455/#466 cost holds remain. A distinct #463 successor subsequently failed for exhausted provider usage credits and remains fenced; installation does not establish automatic purchasing readiness or authorize a model switch/retry.


## Spare subscription allowance — October 9, 2026

Build #677 adds Settings → Usage → Use spare allowance for the installation owner.
Finite optional tasks retain their original project/chat identity, explicit model and
authorized account list. Fresh individual Claude/Codex provider meters govern dispatch
in the final six hours before the weekly reset, outside 8 a.m.–5 p.m. Eastern every day.
If business hours intervene before reset, the account is skipped. Normal work preempts
optional batches even overnight. The 1% target is best effort; lagging meters cause an
early stop near the reserve. Missing paid-fallback proof also skips the account.

Original bots use `list_spare_tasks`, `save_spare_task`, and, as the last action of a
running optional batch, `record_spare_checkpoint`. Successful bounded batches may
continue only with a checkpoint and a fresh eligibility check. Interrupted or restarted
batches become UNKNOWN and never replay automatically. Optional tokens permit reads
and checkpoints, excluding native business mutations and signed-in browser actions.
Local rendering, geometry verification, publication and paid service permissions remain
separate; the tank rendering prerequisites are held by Piper Content.

The full and restricted employee guide, mobile layout, search and fresh/resumed agent
instructions are verified. See [implementation and validation](./reports/spare-allowance/report.md).


## QBO caller boundary retired — October 14, 2026

The native BUILD785/792/804/812 caller, phase, helper identity and receipt layers
are removed. Anna and Clara use the same existing canonical QBO helper, existing
grant and shared qbo.lock. No added bot attribution, enrollment, replacement
helper or native admission/postcheck is needed. Existing accounting instructions
and the helper's refresh/token-write serialization remain unchanged.
Historical migrations and audit evidence are retained, not active capabilities.
The catalog explains this retirement to employees and resumed agents without
advertising a new native tool.

## Native drop-downs in embedded app frames — October 13, 2026 (build #787)

The `browser-scripts` catalog entry (prompt and agent text) now tells bots to set native
`<select>` controls with a script `select` step and to add `frame` for a control inside an
iframe, including a cross-origin embedded app. Click plus arrow keys or typing on a native
drop-down reported done but changed nothing in the ShipX case. `frame` is accepted on `select`,
`text`, `attr` and `exists`; it names exactly one visible iframe in the tab's own document by
exact title, then name, then CSS, and is resolved again for every step. A `select` now returns
`{selected}` read back after the page's change handlers; `not_applied` means the page rejected it.
The script attaches to the out-of-process frame only for that step (`DOM.getFrameOwner` returns
only a node id; no new read surface). Owner, recovery and secret-readback fences are unchanged.
Agents receive it through the injected prompt and the script tool description on their next turn
after the runner restarts.

## Interrupted purchasing successor recovery — October 13, 2026 (staged)

Build #801 adds `recover_interrupted_purchase` and the `purchase-interrupted-recovery`
guide entry. A tool-using interrupted run cannot use the failed-before-model startup
path. The exact original custodian reviews full native human context, matching complete
retained/current native transcript, fresh original source and attempt census, no unscoped
UNKNOWN, preserved source purchase fences, and coordinated portal release. Owner/Platform
Dev may then record a separate immutable successor disposition and advance the existing
cron schedule. Native runtime reachability/quiescence, current owner/binding, current
mapped decision scope and every other unresolved run fence remain mandatory.

Original failed run, blocked batch, worker start, pending/queued continuation, audit and
pass history remain unchanged. Original hints, census attempted/UNKNOWN IDs and numbers,
and prior startup exclusions remain fenced in hints and full source scans/daily backup.
No forged pass, replay, rePOST, rekey, parallel task or purchase authority is supplied.
Run-now reports the concrete guard and, for a run fence, the exact run ID/reason.

Employees can ask: “Recover unrelated purchasing after this interruption and retain
UNKNOWN orders.” The staged single-custodian entry has no global injected prompt; full
employee guide and next-turn fresh/resumed MCP tool discovery supply its usage contract
after installation. A disposition and future schedule are not recovery proof: the original
owner must verify a distinct production successor and persisted actual worker turn, then
apply existing eligibility, cost, date and submission gates.

Deployment requires an explicit maintenance window with active turns drained; no standing
ERVP grant is treated as authority to restart. Source census and portal clearance remain
unsatisfied at the latest original-custodian readback. See the
[implementation, evidence and validation](./reports/purchase-interrupted/build801/report.md).


## Purchase-run fence removed — October 14, 2026 (build #852)

Nick: "Simplify. Remove guards, add nothing." A failed, interrupted or unacknowledged
purchase run no longer blocks its task: the scheduler no longer rejects scheduled runs or
run-now with `purchase_run_fenced`, does not mark runner-restart or unacknowledged runs as
blocking, and no longer injects the "missing acknowledgment stops successors" text. An
interrupted purchase turn now follows ordinary scheduled-run recovery. The next run is the
task's cron. `recover_interrupted_purchase`, its route and the `purchase-startup-reconciliation`
route (whose only purpose was clearing the fence) are deleted;
`record_purchase_candidate_pass` stays as an optional, non-gating record. Duplicate-purchase
safety lives in OrderOps (vendor confirmation, attempt rows, cpu_pickup, claim tokens).
Historical tables and migrations are retained. The `purchase-interrupted-recovery` guide
entry now explains the retirement; `lippert-purchase-events` drops the fence language.

## Approved messages simplified — October 14, 2026 (build #840)

Nick: "Simplify." The `approved-message-delegation` entry now teaches one rule: a
human-approved message is sendable when its send fields (channel, account,
recipients, subject, body, attachments) match the approval; `context`, `customer`
and `ticket` labels may differ. `canonical_case` may be any string, including a
Gmail thread ID, with no source resolver. The decision's own bot, when named as
executor, claims its existing linked draft directly (`claim_message_draft`); no new
draft or second approval. One send per decision, the idempotency key and
never-resend-uncertain remain. Build #826's staged Gmail binding
(`inspect_approved_gmail_draft`, `bind_approved_gmail_draft`, reader interface,
`approved-gmail-existing-draft` entry) was removed. Migration 0181 is kept
unchanged because the approved BUILD823 web window applies it; its table is unused.

## Hidden duplicate iframes — October 14, 2026 (build #830)

Shopify keeps hidden copies of an embedded app's iframe with the same title, so a ShipX `frame`
naming the visible app failed `ambiguous_frame`. A frame spec now targets the one *shown* match
(rendered, non-zero size) and ignores hidden or zero-size copies. Two visible matches still fail
`ambiguous_frame`; only hidden matches fail `frame_not_visible`; any non-iframe match fails
`frame_not_found`. The `browser-scripts` catalog agent text and the script tool description say so.


## Spare-allowance starvation repair — November 3, 2026 (staged)

Build #968 excludes retained failed turns and queues blocked behind those failures
from the global normal-work blocker. Failed source attempts and UNKNOWN fences
remain untouched; genuine pending/queued work still preempts optional work.
A durable scheduler heartbeat and per-task skip reasons appear in Settings → Usage.
With ready tasks, passive provider checks occur every five minutes while busy or
during protected hours, and every ten seconds during idle off-hours. These are
read-only meter checks, not permission to dispatch. Missing fallback proof still blocks.

The November 3 catalog announcement and full employee instructions label this repair
as staged pending an explicit maintenance window. Existing optional-tool prompts
still reach fresh/resumed agents without expanding business authority. See
[repair evidence and validation](./reports/spare-allowance/build968/report.md).

## Higgsfield connector (December 19, 2026)

Build #1329 adds the `higgsfield` remote MCP connector (`https://mcp.higgsfield.ai/mcp`, scope `openid email offline_access`) and the `higgsfield-connector` guide entry. Higgsfield signs in through Clerk, whose issuer has a path (`https://higgsfield.ai/_clerk`), so `discover()` now keeps the issuer path and tries the RFC 8414 path-inserted metadata address first, then the address under the issuer path. Issuers without a path resolve to the same single address as before. Nothing is connected by the release: each person signs in themselves.
