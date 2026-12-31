import path from 'node:path';
import type { Guard, GuardInput, UiRuleSet } from './types.js';

/** Bots, their messages, tasks, tickets, rooms, huddles, calendar, calls and approval setup. */

const JAMES = "James (his own message, not Nick's decision): ";
const CARDS = '/decisions, /decisions/{id}, /decisions/{id}/answer, /decisions/{id}/discuss, /decisions/{id}/dismiss';
const CARD = 'Decision cards have their own James endpoints, which keep Nick\'s quote with the answer.';
const BOT = 'For bots only: it needs the calling bot\'s own identity.';
const VOICE = 'Live voice and phone calls are out of scope.';
const CODE = 'It prepares or runs code on this Mac.';
const DEVICE = "Needs Nick's own device.";

/** A bot is told to read or send these files, so a path here must be one James may read himself. */
async function badReference(input: GuardInput, reference: unknown): Promise<string | null> {
  if (reference === undefined || reference === null || reference === '') return null;
  if (typeof reference !== 'string') return 'An attachment reference must be text.';
  const ref = reference.trim();
  if (/^https?:\/\//i.test(ref)) return null;
  if (!path.isAbsolute(ref) || path.normalize(ref) !== ref) return 'An attachment reference must be a full file path without "..", or an http(s) link.';
  return input.files.openable(ref);
}
async function badAttachments(input: GuardInput, list: unknown, known: ReadonlySet<string> = new Set()): Promise<string | null> {
  if (list === undefined) return null;
  if (!Array.isArray(list)) return 'attachments must be a list.';
  for (const item of list) {
    const reference = (item as { reference?: unknown } | null)?.reference;
    if (typeof reference === 'string' && known.has(reference)) continue;
    const refused = await badReference(input, reference);
    if (refused) return refused;
  }
  return null;
}
const attachments: Guard = (input) => badAttachments(input, input.body.attachments);
const ticketNote: Guard = (input) => input.body.remember
  ? "remember makes a note a standing instruction from Nick; send the note without it and change the bot's skill through /ui/skills instead."
  : attachments(input);
/** References the bot already put on the stored draft may stay; new ones are checked. */
const draftAttachments: Guard = (input) => {
  const payload = input.body.payload as { attachments?: unknown } | null | undefined;
  if (!payload || typeof payload !== 'object') return null;
  const row = input.ctx.db.prepare('SELECT payload_json FROM bot_message_drafts WHERE id=?').get(input.params.id) as { payload_json: string } | undefined;
  const stored = row ? (JSON.parse(row.payload_json) as { attachments?: { reference: string }[] }).attachments ?? [] : [];
  return badAttachments(input, payload.attachments, new Set(stored.map((a) => a.reference)));
};
/** Whoever answers the number is treated as Nick on a voice call. */
const callSettings: Guard = ({ body }) => body.phone ? 'Only Nick can set the number bots call, because whoever answers it is treated as Nick.' : null;
/** The invitation posts `context` as a second message in Nick's name; the gateway marks only `text`. */
const roomInvite: Guard = ({ body }) => {
  if (typeof body.context === 'string' && body.context.trim() && !body.context.startsWith(JAMES)) body.context = JAMES + body.context;
  return null;
};
/** A post with only files would carry no sign that it came from James. */
const roomText: Guard = ({ body }) => typeof body.text === 'string' && body.text.trim() ? null : 'Send text with the files, so the room can see the post is from you.';
const teachingAction: Guard = ({ params }) => {
  if (['stop', 'pause', 'resume', 'discard'].includes(params.action ?? '')) return null;
  if (params.action === 'save') return 'Save the draft as a skill through /ui/skills, where skill text is checked.';
  if (params.action === 'test') return 'A skill test posts in the chat as Nick; ask the bot through /threads/{id}/reply instead.';
  return 'action must be stop, pause, resume or discard.';
};
/** The full list takes seconds to build and is several MB, so James always gets the light one. */
const rosterOnly: Guard = ({ query }) => { if (!query.conversation) query.view = 'roster'; return null; };
/** The full list embeds every card ever raised, several MB; /decisions serves those a page at a time. */
const botList = (body: any, { query }: GuardInput) => query.conversation || !Array.isArray(body?.decisions) ? body : { ...body, decisions: [], decisions_note: 'Left out for size; use /decisions.' };

const DRAFT = '{channel: "email"|"sms"|"slack"|"customer_portal", account: string, recipients: string[], subject?: string, body: string, attachments?: {name: string, reference: string}[], customer: string, ticket: string, context?: string}';
const SCOPE = '{canonical_case: string, executor_conversation_id: string, payload: {channel, account, recipients, subject?, body, attachments?: {name, reference, sha256}[], customer, ticket, context?}}';
const CONFIRM = '{review_hash: string, confirm: true}';
const ROUTINE = '{name: string, instructions: string, kind: "schedule"|"ticket.created"|"customer.replied"|"ticket.merged"|"ticket.duplicate_candidate", source?: string (event source id), schedule?: object (required for kind schedule), timezone?: string, enabled?: boolean, report_to_james?: boolean}';
const TIMING = '{request_key: string, business_id: string, executor_id: string, source_origin: string, account_id: string, principal_id: string, source_deployment: string, custody_receipt: string}';
const TUPLE = 'decision_id: string, decision_version: number, proposal_hash: string, event_revision: number';
const LEAD = '0|5|10|15|30|60|null|"default"';
const EVENT_TIME = 'allDay: boolean, start: string, end: string (ISO times with offset, or YYYY-MM-DD when allDay)';

export const BOT_RULES: UiRuleSet = {
  allow: [
    // Question line and calls
    { method: 'GET', path: '/question-line/', area: 'bots', page: 'decisions', summary: "Nick's question queue in order, with snoozed questions and the current selection." },
    { method: 'POST', path: '/question-line/', area: 'bots', body: '{action: "select"|"show"|"back"|"remind"|"clear", decisionId?: string (all but clear), until?: number (ms, for remind, within 30 days), revision: number}', summary: "Reorder, snooze or select a question on Nick's live queue; it never answers one." },
    { method: 'GET', path: '/bot-calls/settings', area: 'calls', summary: "Nick's bot-call settings: do not disturb, hours, phone and which bots may call." },
    { method: 'POST', path: '/bot-calls/settings', area: 'calls', guard: callSettings, body: '{dnd?: boolean, dndMinutes?: number|null, windowStart?: "HH:MM", windowEnd?: "HH:MM", bot?: {conversationId: string, enabled: boolean}, phone?: "" (clears it), phoneEnabled?: boolean}', summary: "Change bot-call settings; setting a new phone number is left to Nick." },
    { method: 'GET', path: '/bot-calls/outbound-policy', area: 'calls', summary: 'Whether Archer may phone Nick about his work.' },
    { method: 'POST', path: '/bot-calls/outbound-policy', area: 'calls', quote: true, body: '{enabled: boolean}', summary: 'Allow or stop Archer phoning Nick.' },
    { method: 'POST', path: '/bots/call-pause', area: 'calls', body: '{minutes: number (0 resumes calls)}', summary: "Pause bots' calls to Nick for a number of minutes." },
    { method: 'GET', path: '/calendar-phone-reminders/settings', area: 'calls', summary: 'Calendar phone-reminder setup, whether it is on, and what blocks it.' },
    { method: 'POST', path: '/calendar-phone-reminders/prepare', area: 'calls', body: '{ownerEmail, phone, timezone, leadMinutes: 20, enabled: false, policy: string, bindings: {account, sourceId, calendarIds: string[]}[] (3), verifiedAliases: {occurrenceKey, refs: string[], evidence}[]}', summary: "Record the reminder manifest, still off; phone, timezone and policy must be Nick's fixed values, and it cannot be changed later." },
    { method: 'POST', path: '/calendar-phone-reminders/prepare-from-connectors', area: 'calls', body: '{}', summary: "Prepare the reminder manifest, still off, from Nick's connected calendars." },
    { method: 'POST', path: '/calendar-phone-reminders/enable', area: 'calls', quote: true, body: '{manifestHash: string}', summary: 'Turn on phone calls to Nick before meetings.' },
    { method: 'POST', path: '/calendar-phone-reminders/disable', area: 'calls', body: '{}', summary: 'Turn off calendar phone reminders.' },
    { method: 'GET', path: '/live-voice/sessions', area: 'calls', query: 'bot (chat id, required), before_ms and before_id together for older ones', summary: 'Past voice calls with one bot.' },
    { method: 'GET', path: '/live-voice/sessions/:id', area: 'calls', query: 'after (entry id; use next from the last page)', summary: 'Transcript of a past voice call, 200 entries at a time.' },

    // Calendar
    { method: 'GET', path: '/master-calendar/settings', area: 'calendar', summary: 'Calendar view and reminder settings.' },
    { method: 'PUT', path: '/master-calendar/settings', area: 'calendar', body: `{panelOpen?: boolean, viewDays?: 1|3, defaultLeadMinutes?: 0|5|10|15|30|60|null, visibility?: {[calendarKey]: boolean}, calendarLeads?: {[calendarKey]: ${LEAD}}}`, summary: 'Change which calendars show and their reminder times.' },
    { method: 'GET', path: '/master-calendar/accounts', area: 'calendar', page: 'accounts', summary: 'Connected calendar accounts and their calendars.' },
    { method: 'GET', path: '/master-calendar/events', area: 'calendar', page: 'events', query: 'from and to (dates, at most 15 days apart), fresh=1 to skip the cache', summary: 'Events across all shown calendars in a date range.' },
    { method: 'GET', path: '/master-calendar/upcoming', area: 'calendar', page: 'events', query: 'fresh=1 to skip the cache', summary: 'Upcoming events with their reminder state.' },
    { method: 'POST', path: '/master-calendar/events', area: 'calendar', quote: true, body: `{connectorId: number, calendarId: string, title: string, ${EVENT_TIME}, timeZone: string, location?: string, description?: string, attendees?: string[] (emails), notifyGuests: boolean, addMeet?: boolean}`, summary: 'Create a calendar event; notifyGuests emails the guests as Nick.' },
    { method: 'PATCH', path: '/master-calendar/events/:connectorId/:calendarId/:eventId', area: 'calendar', quote: true, body: `{title?: string, location?: string, description?: string, attendees?: string[] (emails), timeZone: string, notifyGuests: boolean, and to move it: ${EVENT_TIME}}`, summary: 'Change a calendar event; notifyGuests emails the guests as Nick.' },
    { method: 'POST', path: '/master-calendar/events/:connectorId/:calendarId/:eventId/rsvp', area: 'calendar', quote: true, body: '{response: "accepted"|"declined"|"tentative"}', summary: "Answer an invitation as Nick, which the organizer sees." },
    { method: 'DELETE', path: '/master-calendar/events/:connectorId/:calendarId/:eventId', area: 'calendar', quote: true, query: 'notify=1 to email the guests', summary: 'Delete a calendar event.' },
    { method: 'PUT', path: '/master-calendar/event-lead', area: 'calendar', body: `{occurrenceKey: string, leadMinutes: ${LEAD}}`, summary: 'Set the reminder time for one event.' },
    { method: 'POST', path: '/master-calendar/reminders', area: 'calendar', body: '{occurrenceKey: string, action: "dismiss"|"snooze"}', summary: 'Dismiss or snooze an event reminder.' },

    // Teaching, routines, templates, notifications
    { method: 'GET', path: '/bot-workflows/teaching/:session/audio', area: 'bots', page: 'clips', summary: 'Narration clips and transcripts of a demonstration.' },
    { method: 'GET', path: '/bot-workflows/teaching/:session/audio/:clip', area: 'bots', sensitive: true, summary: 'One narration clip, as audio.' },
    { method: 'POST', path: '/bot-workflows/teaching/:session/audio/:clip/transcribe', area: 'bots', body: '{}', summary: 'Transcribe a saved narration clip.' },
    { method: 'PUT', path: '/bot-workflows/teaching/:session/audio/:clip/transcript', area: 'bots', mark: 'text', sensitive: true, body: '{text: string}', summary: "Replace a narration clip's transcript." },
    { method: 'DELETE', path: '/bot-workflows/teaching/:session/audio/:clip', area: 'bots', summary: 'Delete a narration clip.' },
    { method: 'POST', path: '/bot-workflows/teaching/:session/:action', area: 'bots', guard: teachingAction, body: '{}', summary: 'Stop, pause, resume or discard a demonstration (action: stop, pause, resume, discard).' },
    { method: 'GET', path: '/bot-workflows/guide', area: 'bots', summary: 'The catalog of bot features.' },
    { method: 'GET', path: '/bot-workflows/search', area: 'bots', query: 'q (3 to 200 characters, required), offset', summary: 'Search bot work, chats and huddles.' },
    { method: 'GET', path: '/bot-workflows/bots/:id', area: 'bots', summary: "A bot's notification settings, routines, recent runs, event sources and latest demonstration." },
    { method: 'PUT', path: '/bot-workflows/bots/:id/notifications', area: 'bots', body: '{input: boolean, blocked: boolean, completed: boolean, quiet_start: "HH:MM"|null, quiet_end: "HH:MM"|null, timezone: string}', summary: "Set Nick's push notifications for a bot." },
    { method: 'GET', path: '/bot-workflows/push', area: 'bots', page: 'devices', summary: "Nick's devices that get push notifications." },
    { method: 'DELETE', path: '/bot-workflows/push/:id', area: 'bots', summary: 'Stop push notifications to a device.' },
    { method: 'POST', path: '/bot-workflows/bots/:id/routines', area: 'bots', mark: 'instructions', body: ROUTINE, summary: 'Add a routine to a bot; it is off unless enabled is true.' },
    { method: 'PUT', path: '/bot-workflows/bots/:id/routines/:routine', area: 'bots', mark: 'instructions', body: ROUTINE, summary: 'Replace a routine; send every field, because omitted ones take their defaults and enabled becomes false.' },
    { method: 'POST', path: '/bot-workflows/bots/:id/sources', area: 'bots', body: '{name: string}', summary: "Create a business event source; its signing secret is stored and not returned." },
    { method: 'DELETE', path: '/bot-workflows/bots/:id/sources/:source', area: 'bots', summary: 'Disconnect an event source and cancel its pending runs.' },
    { method: 'GET', path: '/bot-workflows/bots/:id/template', area: 'bots', summary: 'A template draft made from a bot.' },
    { method: 'POST', path: '/bot-workflows/bots/:id/templates', area: 'bots', body: '{name: string, config: object (from GET /bot-workflows/bots/:id/template, edited)}', summary: 'Save a bot template.' },
    { method: 'GET', path: '/bot-workflows/templates', area: 'bots', page: 'templates', summary: 'Saved bot templates.' },
    { method: 'POST', path: '/bot-workflows/templates/:template/instantiate', area: 'bots', body: '{name: string, scope: string}', summary: 'Create a new bot from a template, with its routines off.' },

    // Fixture tests, read-only and stop
    { method: 'GET', path: '/fixture-tests/readiness', area: 'fixture tests', summary: 'Whether fixture testing is available.' },
    { method: 'GET', path: '/fixture-tests/runs/:id', area: 'fixture tests', summary: 'A prepared fixture test.' },
    { method: 'POST', path: '/fixture-tests/runs/:id/stop', area: 'fixture tests', body: '{}', summary: 'Stop a fixture test.' },
    { method: 'GET', path: '/fixture-tests/runs/:id/trace', area: 'fixture tests', query: 'after (sequence number)', summary: 'Events of a fixture test, 500 at a time.' },
    { method: 'GET', path: '/fixture-tests/runs/:id/monitor', area: 'fixture tests', summary: 'Input counts of a fixture test.' },

    // Purchase timing and ticket merging
    { method: 'GET', path: '/purchase-timing/setup/', area: 'approval setup', summary: 'Businesses and bots available for purchase-timing setup.' },
    { method: 'POST', path: '/purchase-timing/setup/review', area: 'approval setup', body: TIMING, summary: 'Preview a purchase-timing registration and get its review_hash; nothing is saved.' },
    { method: 'POST', path: '/purchase-timing/setup/confirm', area: 'approval setup', quote: true, body: `{enrollment: ${TIMING}, review_hash: string, confirm: true}`, summary: 'Register a purchase-timing source as Nick.' },
    { method: 'GET', path: '/purchase-timing/setup/registrations/:key', area: 'approval setup', summary: 'One purchase-timing registration by its request key.' },
    { method: 'POST', path: '/purchase-timing/setup/trusts/:id/revoke', area: 'approval setup', body: '{reason: string}', summary: 'Revoke a purchase-timing registration for good.' },
    { method: 'GET', path: '/bots/merge-authorization/status', area: 'approval setup', summary: 'Ticket-merging setup and its standing rule.' },
    { method: 'POST', path: '/bots/merge-authorization/standing', area: 'approval setup', quote: true, body: '{registrationId: string, enabled: boolean, reason?: string}', summary: 'Turn the standing rule for merging clear duplicate tickets on or off.' },
    { method: 'POST', path: '/bots/merge-authorization/enroll', area: 'approval setup', quote: true, body: '{registrationId: string}', summary: 'Enroll a ticket-merging registration as Nick.' },
    { method: 'GET', path: '/bots/merge-authorization/:registrationId/intents/:pairReceiptId', area: 'approval setup', summary: 'One proposed ticket merge.' },
    { method: 'POST', path: '/bots/merge-authorization/reservations/:id/revoke', area: 'approval setup', body: '{reason: string}', summary: 'Revoke an unused merge reservation.' },

    // Bots and teams
    { method: 'GET', path: '/bots/organization', area: 'bots', query: 'business (id, blank for all)', summary: "Nick's grouping of bots in the sidebar." },
    { method: 'POST', path: '/bots/organization', area: 'bots', query: 'business (id, blank for all)', body: '{expected_revision: number, definition: {groups: {id: string, name: string}[], placements: {[chatId]: groupId}, fallback: string|null}}', summary: "Replace Nick's grouping of bots." },
    { method: 'GET', path: '/bots/teams', area: 'bots', page: 'teams', summary: 'Businesses and their members.' },
    { method: 'POST', path: '/bots/teams/manage', area: 'bots', quote: true, body: '{action: "create", name} | {action: "member", team_id, user_id, role: "viewer"|"member"|"manager"|null, email?} | {action: "employee", team_id, user_id, email, conversation_ids: string[], activate?: boolean} | {action: "focus", team_id, user_id, email, conversation_ids: string[], enabled?: boolean} | {action: "delegate", team_id, conversation_id, allowed_ids: string[]} | {action: "remove_bot", team_id, conversation_id} | {action: "shopify", team_id, shopify_store: string|null}', summary: 'Create a business or change who and which bots have access to it.' },
    { method: 'POST', path: '/bots/teams/enroll', area: 'bots', quote: true, body: '{mode: "preview", team_id, request_key, bots: {conversation_id, name, role: "coordinator"|"lead"|"bot", subteam?, reports_to?}[]} | {mode: "apply", team_id, preview_id}', summary: 'Preview, then apply, enrolling bots in a business.' },
    { method: 'GET', path: '/bots/chief-of-staff', area: 'bots', summary: "Which bot is Nick's chief of staff." },
    { method: 'POST', path: '/bots/chief-of-staff', area: 'bots', quote: true, body: '{conversation_id: string, name?: string, enabled: boolean}', summary: 'Designate or remove the chief-of-staff bot.' },
    { method: 'GET', path: '/bots/', area: 'bots', page: 'bots', guard: rosterOnly, transform: botList, query: 'view=roster (use this; the full list is several MB to build), business (id), conversation (chat id, returns only its cards)', summary: 'All bots with state, unread and open-question counts, paged; cards are left out unless you name a conversation.' },
    { method: 'PATCH', path: '/bots/preferences/:id', area: 'bots', body: '{pinned?: boolean, unread?: boolean}', summary: 'Pin a bot or mark it read or unread for Nick.' },
    { method: 'GET', path: '/bots/candidates', area: 'bots', page: 'conversations', summary: 'Chats that can be registered as bots, and active users.' },
    { method: 'PUT', path: '/bots/registrations/:id', area: 'bots', body: '{name: string, active: boolean}', summary: 'Register a chat as a bot, rename it or turn it off.' },

    // Tickets and tasks
    { method: 'GET', path: '/cs-tickets/', area: 'tickets', page: 'tickets', query: 'owner (bot chat id, required), filter=needs_you|waiting|done|all, q', summary: "A bot's customer tickets." },
    { method: 'POST', path: '/cs-tickets/owners', area: 'tickets', quote: true, body: '{conversation_id: string, enabled: boolean}', summary: 'Let a bot own tickets in Veneer, or stop it.' },
    { method: 'GET', path: '/cs-tickets/:id', area: 'tickets', summary: 'One ticket with its messages and cards.' },
    { method: 'POST', path: '/cs-tickets/:id/notes', area: 'tickets', mark: 'body', guard: ticketNote, sensitive: true, body: '{body: string, request_key: string, attachments?: {name: string, reference?: string (full path or link)}[]}', summary: 'Write a note to the bot on a ticket, marked as from James; it wakes the bot and reopens a done ticket.' },
    { method: 'GET', path: '/conversations/:id/tasks', area: 'tasks', page: 'rows', summary: "A bot's task board: tasks, questions, threads, handoffs and tickets." },
    { method: 'POST', path: '/conversations/:id/tasks/mark', area: 'tasks', quote: true, body: '{kind: "task"|"thread"|"handoff", id: string, mark: "done"|"reviewed", request_key?: string}', summary: 'Mark a board item done or reviewed; the board shows it as marked by Nick.' },
    { method: 'POST', path: '/conversations/:id/tasks/:taskId/discuss', area: 'tasks', mark: 'text', guard: attachments, body: '{text: string, request_key: string, attachments?: {name: string, reference?: string (full path or link)}[]}', summary: 'Write to the bot on a task, marked as from James; it is direction, never approval for money or sends.' },
    { method: 'GET', path: '/conversations/:id/tasks/:taskId', area: 'tasks', summary: 'One task with its history and what the bot is doing.' },
    { method: 'GET', path: '/conversations/:id/tasks/:taskId/customer-thread', area: 'tasks', page: 'messages', query: 'refresh=1 to read OrderOps now', summary: 'The customer messages behind a task.' },
    { method: 'GET', path: '/conversations/:id/tasks/:taskId/customer-thread/files/:messageId/:index', area: 'tasks', summary: 'One photo or PDF from the customer messages.' },

    // Audio, drafts, briefings, reply threads
    { method: 'POST', path: '/bot-communication/chats/:chat/listen', area: 'bot messages', body: '{turn: string, at: string}', summary: 'Split a bot message into audio sections and get their id and count.' },
    { method: 'POST', path: '/bot-communication/message-audio/:id/:part', area: 'bot messages', body: '{}', sensitive: true, summary: 'Create the audio for one section of a message.' },
    { method: 'GET', path: '/bot-communication/message-audio/:id/:part', area: 'bot messages', sensitive: true, summary: 'The audio of one section, once created.' },
    { method: 'GET', path: '/bot-communication/chats/:chat', area: 'bot messages', page: 'drafts', summary: "A bot's latest 100 message drafts, its voice briefings and approved messages still to send." },
    { method: 'POST', path: '/bot-communication/drafts/:id', area: 'bot messages', quote: true, sensitive: true, guard: draftAttachments, body: `{expected_version: number, action: "save"|"send"|"discard"|"revise", payload?: ${DRAFT} (save only)}`, summary: "Edit, send, discard or return a bot's message draft; send authorizes that one message as Nick." },
    { method: 'GET', path: '/bot-communication/drafts/:id/routine-status', area: 'bot messages', summary: 'Whether a standing policy covers a draft.' },
    { method: 'POST', path: '/bot-communication/approved-messages/inspect', area: 'bot messages', sensitive: true, body: '{decision_id: string, expected_version: number}', summary: 'Check whether an approved card carries an exact message that may be sent.' },
    { method: 'POST', path: '/bot-communication/decisions/:id/briefing', area: 'bot messages', sensitive: true, body: '{expected_version: number}', summary: 'Prepare or read the spoken briefing of a card; it answers nothing.' },
    { method: 'POST', path: '/bot-communication/briefings/:id/audio', area: 'bot messages', body: '{}', sensitive: true, summary: 'Create the audio of a briefing.' },
    { method: 'GET', path: '/bot-communication/briefings/:id/audio', area: 'bot messages', sensitive: true, summary: 'The audio of a briefing, once created.' },
    { method: 'GET', path: '/bot-communication/chats/:chat/threads', area: 'bot messages', page: 'threads', summary: 'Reply threads in a chat, with unread counts and reactions.' },
    { method: 'GET', path: '/bot-communication/chats/:chat/replies', area: 'bot messages', query: 'before or after (seq), not both', summary: 'Replies across all threads in a chat, 100 at a time.' },
    { method: 'POST', path: '/bot-communication/chats/:chat/threads', area: 'bot messages', body: '{turn: string, at: string}', summary: 'Open the reply thread of a bot message; it posts nothing.' },
    { method: 'GET', path: '/bot-communication/threads/:id', area: 'bot messages', page: 'messages', summary: 'One reply thread.' },
    { method: 'POST', path: '/bot-communication/threads/:id/seen', area: 'bot messages', body: '{seq: number}', summary: 'Mark a reply thread read for Nick.' },
    { method: 'POST', path: '/bot-communication/threads/:id/reactions', area: 'bot messages', body: '{emoji: "👍"|"❤️"|"👀", active: boolean}', summary: "Add or remove a reaction, shown as Nick's; it approves nothing." },

    // Standing policies and trusted sources
    { method: 'GET', path: '/bot-communication/autoship-candidates/setup', area: 'approval setup', summary: 'AutoShip candidate-source setup and its review_hash.' },
    { method: 'POST', path: '/bot-communication/autoship-candidates/setup', area: 'approval setup', quote: true, body: CONFIRM, summary: 'Confirm the AutoShip candidate source as Nick.' },
    { method: 'POST', path: '/bot-communication/autoship-candidates/sources', area: 'approval setup', quote: true, body: '{business_id: string, recipient_id: string, account_id: string, source_origin: string, client_id: string, audience: string, request_key: string}', summary: 'Enroll an AutoShip candidate source directly.' },
    { method: 'POST', path: '/bot-communication/autoship-candidates/revoke', area: 'approval setup', body: '{source_id: string, reason: string}', summary: 'Revoke an AutoShip candidate source.' },
    { method: 'GET', path: '/bot-communication/return-exception/setup', area: 'approval setup', summary: 'Return-exception setup and its review_hash.' },
    { method: 'POST', path: '/bot-communication/return-exception/setup', area: 'approval setup', quote: true, body: CONFIRM, summary: 'Confirm the return-exception connection as Nick.' },
    { method: 'POST', path: '/bot-communication/return-exception/trust', area: 'approval setup', quote: true, body: '{business_id: string, executor_id: string, client_id: string, audience: string, account_id: string, principal_id: string, source_origin: string, request_key: string}', summary: 'Trust a return-exception source directly.' },
    { method: 'POST', path: '/bot-communication/return-exception/revoke', area: 'approval setup', body: '{trust_id: string, reason: string}', summary: 'Revoke a return-exception source.' },
    { method: 'GET', path: '/bot-communication/routine-messages/setup', area: 'approval setup', summary: 'Routine-reply setup, what blocks it and its review_hash.' },
    { method: 'POST', path: '/bot-communication/routine-messages/setup', area: 'approval setup', quote: true, body: CONFIRM, summary: 'Confirm routine replies as Nick, which creates standing authority.' },
    { method: 'GET', path: '/bot-communication/cs-standing-policy', area: 'approval setup', query: 'business_id (default Elkhart RV Parts)', summary: 'The standing policy for label-photo requests and its review_hash.' },
    { method: 'POST', path: '/bot-communication/cs-standing-policy', area: 'approval setup', quote: true, body: '{business_id: string, expected_version: number, request_key: string, executor_ids: string[], daily_cap?: number (1 to 200), review_hash: string, confirm: true}', summary: 'Let named bots send the fixed label-photo request without asking each time.' },
    { method: 'POST', path: '/bot-communication/cs-standing-policy/revoke', area: 'approval setup', body: '{policy_id: string, reason: string}', summary: 'Revoke the label-photo standing policy.' },
    { method: 'GET', path: '/bot-communication/cs-readiness', area: 'approval setup', query: 'business_id (default Elkhart RV Parts)', summary: 'What customer service bots can do today and what blocks the rest.' },
    { method: 'POST', path: '/bot-communication/cs-readiness', area: 'approval setup', body: '{business_id: string}', summary: 'The same customer service readiness report for a named business; read-only.' },
    { method: 'POST', path: '/bot-communication/cs-outcomes', area: 'approval setup', body: '{business_id: string, since: string, until: string (ISO, UTC), subteam?: string}', summary: 'Customer service results for a period; read-only.' },
    { method: 'POST', path: '/bot-communication/routine-messages/hold-scopes/handoffs', area: 'approval setup', body: `{trust_id: string, ${TUPLE}, expected_handoff_id: string|null, request_key: uuid, roots: {canonical_case: uuid, source_reference: url}[], confirmation: "source-locators-only-not-scope-classification"}`, summary: "Point the source at the cases behind a card's hold; it classifies nothing." },
    { method: 'POST', path: '/bot-communication/routine-messages/hold-scopes/handoffs/revoke', area: 'approval setup', body: '{trust_id: string, handoff_id: string, reason: string}', summary: 'Revoke a hold-scope handoff.' },
    { method: 'POST', path: '/bot-communication/routine-messages/hold-scopes/list', area: 'approval setup', body: '{trust_id: string}', summary: 'Holds that affect routine replies; read-only.' },
    { method: 'POST', path: '/bot-communication/routine-messages/hold-scopes/review', area: 'approval setup', body: '{trust_id: string, decision_id: string}', summary: 'The card, evidence and hashes needed to set the scope of a hold; read-only.' },
    { method: 'POST', path: '/bot-communication/routine-messages/hold-scopes/bind', area: 'approval setup', quote: true, body: `{trust_id: string, evidence_id: string|null, request_key: string, expected_binding_id: string|null, ${TUPLE}, scope_kind: "case_set"|"business_wide"|"unknown", review_reference: string, confirmation: "complete-current-scope-not-business-approval"}`, summary: "Record as Nick which cases a hold covers, which can free other cases for routine replies." },
    { method: 'POST', path: '/bot-communication/routine-messages/hold-scopes/revoke', area: 'approval setup', body: '{trust_id: string, binding_id: string, reason: string}', summary: "Revoke a hold's recorded scope." },
    { method: 'POST', path: '/bot-communication/routine-messages/trust', area: 'approval setup', quote: true, body: '{policy_id: string, executor_id: string, request_key: string, client_id: string, audience: string, account_id: string, principal_id: string, source_origin: string, registration_reference: string, adapter_digest: string, contract: "routine-missing-information/v1"}', summary: 'Trust a routine-reply source.' },
    { method: 'POST', path: '/bot-communication/routine-messages/revoke', area: 'approval setup', body: '{trust_id: string, reason: string}', summary: 'Revoke a routine-reply source.' },
    { method: 'POST', path: '/bot-communication/routine-policies/enroll', area: 'approval setup', quote: true, body: '{business_id: string, policy_key: string, expected_version: number, request_key: string, source_reference: string, policy_text: string (100+ characters), missing_information_fields?: ("model_number"|"product_label_photo"|"installation_photo")[], executor_ids: string[], categories: ("missing_information"|"no_order_catalog"|"unused_return"|"approved_status_restatement"|"factual_tracking")[]}', summary: 'Enroll a standing routine-reply policy as Nick.' },
    { method: 'POST', path: '/bot-communication/routine-policies/list', area: 'approval setup', body: '{business_id: string}', summary: 'Routine-reply policies of a business, latest 100; read-only.' },
    { method: 'POST', path: '/bot-communication/routine-policies/revoke', area: 'approval setup', body: '{policy_id: string, reason: string}', summary: 'Revoke a routine-reply policy.' },
    { method: 'POST', path: '/bot-communication/routine-policies/inspect', area: 'approval setup', sensitive: true, body: `{policy_id: string, category: string, scope: ${SCOPE}}`, summary: 'Check a message against a routine-reply policy; it sends nothing.' },

    // Team rooms
    { method: 'GET', path: '/team-rooms/', area: 'rooms', page: 'rooms', summary: 'Team rooms and direct messages Nick is in.' },
    { method: 'GET', path: '/team-rooms/directory', area: 'rooms', page: 'teams', summary: 'People and bots that can be added to rooms, by business.' },
    { method: 'POST', path: '/team-rooms/', area: 'rooms', body: '{team_id: string, kind: "dm"|"group", name: string, members: ("user:<id>"|"bot:<chat id>")[], request_key: string}', summary: 'Create a room or direct message.' },
    { method: 'GET', path: '/team-rooms/:id', area: 'rooms', query: 'after (seq)', summary: 'A room with its members and up to 100 messages after a point.' },
    { method: 'PATCH', path: '/team-rooms/:id', area: 'rooms', body: '{expected_revision: number, name?: string, members?: string[] (the full list, with Nick), leave?: boolean}', summary: 'Rename a group, change its members or leave it.' },
    { method: 'POST', path: '/team-rooms/:id/invite', area: 'rooms', mark: 'text', guard: roomInvite, body: '{bot_key: "bot:<chat id>", expected_revision: number, context: string, text: string, request_key: string}', summary: 'Start a group from a direct message with one more bot, passing on context; both messages are marked as from James.' },
    { method: 'POST', path: '/team-rooms/:id/messages', area: 'rooms', mark: 'text', guard: roomText, body: '{text: string, mentions?: string[] (member keys), everyone?: boolean, attachments?: string[] (file ids from /files), request_key: string}', summary: 'Post in a room, marked as from James; mentioned bots are woken.' },
    { method: 'POST', path: '/team-rooms/:id/seen', area: 'rooms', body: '{seq: number}', summary: 'Mark a room read for Nick.' },
    { method: 'POST', path: '/team-rooms/:id/files', area: 'rooms', raw: true, sensitive: true, query: 'name (file name, required)', body: 'the file bytes, Content-Type application/octet-stream, up to 20 MB', summary: 'Upload a file to attach to a room message.' },
    { method: 'GET', path: '/team-rooms/:id/files/:fileId', area: 'rooms', query: 'inline=1 to show an image', summary: 'Download a room file.' },

    // Huddles
    { method: 'GET', path: '/huddles/', area: 'huddles', page: 'huddles', query: 'status=open|closed|all, business (id)', summary: 'Huddles, open ones by default.' },
    { method: 'GET', path: '/huddles/candidates', area: 'huddles', page: 'bots', query: 'huddle (id)', summary: 'Bots that can join a huddle.' },
    { method: 'POST', path: '/huddles/', area: 'huddles', mark: ['goal', 'why'], body: '{goal: string, why: string, members?: string[] (chat ids), lead?: string, dedupe_key?: string}', summary: 'Open a huddle, or join the open one with the same goal.' },
    { method: 'GET', path: '/huddles/:id', area: 'huddles', query: 'after (seq)', summary: 'A huddle with its members, actions and messages.' },
    { method: 'POST', path: '/huddles/:id/read', area: 'huddles', body: '{after_seq?: number}', summary: 'The same huddle view; it changes nothing for people.' },
    { method: 'POST', path: '/huddles/:id/messages', area: 'huddles', mark: 'text', body: '{text: string, targets?: string[] (chat ids), kind?: "message"|"handoff"|"status"}', summary: 'Post in a huddle, marked as from James; a handoff names exactly one target.' },
    { method: 'POST', path: '/huddles/:id/members', area: 'huddles', body: '{conversation_ids: string[] (1 to 6)}', summary: 'Invite bots to a huddle.' },
    { method: 'DELETE', path: '/huddles/:id/members/:conversationId', area: 'huddles', summary: 'Remove a bot from a huddle.' },
    { method: 'PATCH', path: '/huddles/:id', area: 'huddles', mark: ['goal', 'status_note'], body: '{lead?: string, owner?: string|null, status_note?: string, goal?: string}', summary: "Change a huddle's lead, owner, status or goal." },
    { method: 'POST', path: '/huddles/:id/actions', area: 'huddles', mark: ['title', 'note'], body: '{title: string, owner?: string|null, depends_on?: string[], note?: string}', summary: 'Add an action to a huddle.' },
    { method: 'PATCH', path: '/huddles/:id/actions/:actionId', area: 'huddles', mark: ['title', 'note'], body: '{title?: string, owner?: string|null, status?: "open"|"done"|"blocked"|"cancelled", depends_on?: string[], note?: string}', summary: 'Update a huddle action.' },
    { method: 'POST', path: '/huddles/:id/close', area: 'huddles', mark: 'verification', body: '{verification: string (10+ characters)}', summary: 'Close a huddle with how it was verified; unfinished actions are cancelled.' },
    { method: 'POST', path: '/huddles/:id/reopen', area: 'huddles', mark: 'reason', body: '{reason: string (5+ characters)}', summary: 'Reopen a closed huddle.' },
  ],
  deny: [
    // Decision cards
    { method: 'GET', path: '/bots/decisions/:id/handoff-targets', reason: CARD, instead: CARDS },
    { method: 'GET', path: '/bots/decisions/:id/handoffs', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/handoffs', reason: "It posts in the card's discussion as Nick.", instead: CARDS },
    { method: 'POST', path: '/bots/decisions', reason: BOT, instead: CARDS },
    { method: 'GET', path: '/bots/decisions/:id/evidence/:version/:index', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/evidence', reason: "It adds a file from this Mac to a card as Nick.", instead: CARDS },
    { method: 'GET', path: '/bots/decisions/:id/images/:version/:index', reason: CARD, instead: CARDS },
    { method: 'GET', path: '/bots/decisions/:id', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/proposal', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/reply', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/handling', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/choice', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/custom', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/answer', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/thread', reason: CARD, instead: CARDS },
    { method: 'GET', path: '/bots/decisions/:id/conversational-source', reason: BOT, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/conversational-decision', reason: BOT, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/discussion-decision', reason: BOT, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/result', reason: BOT, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/park', reason: BOT, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/withdraw', reason: BOT, instead: CARDS },
    { method: 'POST', path: '/bots/decisions/:id/dismiss', reason: CARD, instead: CARDS },
    { method: 'POST', path: '/bot-communication/threads/:id/replies', reason: "A bot can record a reply here as Nick's approval of a card, and it can start a build.", instead: '/threads/{id}/reply to write as James; /decisions/{id}/answer or /decisions/{id}/discuss for a card' },
    { method: 'GET', path: '/bots/open-questions', reason: BOT, instead: '/decisions' },

    // Bots only
    { method: 'POST', path: '/bot-lane/surface', reason: BOT },
    { method: 'GET', path: '/bot-lane/receipts', reason: BOT },
    { method: 'GET', path: '/bot-workflows/current/routines', reason: BOT, instead: 'GET /ui/bot-workflows/bots/:id' },
    { method: 'POST', path: '/bot-workflows/current/routines', reason: BOT, instead: 'POST /ui/bot-workflows/bots/:id/routines' },
    { method: 'POST', path: '/bots/outbound-calls', reason: BOT },
    { method: 'GET', path: '/bots/handoffs/:id', reason: BOT },
    { method: 'POST', path: '/bots/handoffs/:id/result', reason: BOT },
    { method: 'POST', path: '/cs-tickets/sync', reason: BOT },
    { method: 'POST', path: '/cs-tickets/current/status', reason: BOT },
    { method: 'POST', path: '/cs-tickets/current/notes', reason: BOT, instead: 'POST /ui/cs-tickets/:id/notes' },
    { method: 'POST', path: '/tasks', reason: BOT, instead: '/threads/{id}/reply to ask the bot to add a task' },
    { method: 'POST', path: '/tasks/intake', reason: BOT, instead: '/threads/{id}/reply to ask the bot to add tasks' },
    { method: 'POST', path: '/tasks/current/status', reason: BOT, instead: 'POST /ui/conversations/:id/tasks/mark' },
    { method: 'POST', path: '/bot-communication/routine-messages/proof', reason: BOT },
    { method: 'POST', path: '/bot-communication/routine-messages/accept', reason: BOT },
    { method: 'POST', path: '/bot-communication/routine-messages/claim', reason: BOT },
    { method: 'POST', path: '/bot-communication/approved-messages/delegate', reason: BOT },
    { method: 'POST', path: '/bot-communication/approved-messages/revoke', reason: BOT },
    { method: 'POST', path: '/bot-communication/approved-messages/accept', reason: BOT },
    { method: 'POST', path: '/bot-communication/chats/:chat/drafts', reason: BOT, instead: '/threads/{id}/reply to ask the bot for a draft' },
    { method: 'POST', path: '/bot-communication/drafts/:id/retire', reason: BOT, instead: 'POST /ui/bot-communication/drafts/:id with action discard' },
    { method: 'POST', path: '/bot-communication/drafts/:id/claim', reason: BOT },
    { method: 'POST', path: '/bot-communication/drafts/:id/receipt', reason: BOT },
    { method: 'POST', path: '/bot-communication/chats/:chat/briefings', reason: BOT },
    { method: 'POST', path: '/james-notify/', reason: BOT },
    { method: 'POST', path: '/james-notify/report', reason: BOT },
    { method: 'POST', path: '/james-notify/mark', reason: BOT },
    { method: 'GET', path: '/james-notify/:key', reason: BOT },
    { method: 'GET', path: '/approved-actions/', reason: BOT },
    { method: 'POST', path: '/approved-actions/confirm', reason: BOT },

    // Calls and voice
    { method: 'POST', path: '/bot-calls/poll', reason: "It reports that Nick is at his screen, which changes when bots ring him." },
    { method: 'POST', path: '/bot-calls/answer', reason: VOICE },
    { method: 'POST', path: '/bot-calls/decline', reason: VOICE },
    { method: 'POST', path: '/bot-calls/ring', reason: VOICE },
    { method: 'POST', path: '/bot-calls/test-phone', reason: VOICE },
    { method: 'GET', path: '/live-voice/', reason: VOICE, instead: 'GET /ui/live-voice/sessions for past calls' },
    { method: 'POST', path: '/live-voice/calls/:id/connected', reason: VOICE },
    { method: 'POST', path: '/live-voice/calls', reason: VOICE },
    { method: 'POST', path: '/live-voice/calls/:id/heartbeat', reason: VOICE },
    { method: 'POST', path: '/live-voice/calls/:id/end', reason: VOICE },

    // Nick's own device
    { method: 'POST', path: '/bot-workflows/teaching/:session/audio', reason: `${DEVICE} It records his voice while he demonstrates.` },
    { method: 'POST', path: '/bot-workflows/bots/:id/teach', reason: `${DEVICE} He demonstrates the task in the live browser.` },
    { method: 'POST', path: '/bot-workflows/push', reason: `${DEVICE} It subscribes that device to notifications.` },

    // Fixture tests
    { method: 'POST', path: '/fixture-tests/codex-host/setup', reason: CODE },
    { method: 'POST', path: '/fixture-tests/codex-host/training', reason: CODE },
    { method: 'POST', path: '/fixture-tests/codex-host/runs', reason: CODE },
    { method: 'GET', path: '/fixture-tests/codex-host/runs/:id', reason: 'It belongs to the test host on this Mac, which James does not run.' },
    { method: 'POST', path: '/fixture-tests/codex-host/runs/:id/fixture-tools', reason: CODE },
    { method: 'POST', path: '/fixture-tests/codex-host/:id/device-sign-in/setup', reason: `${DEVICE} It starts a sign-in.` },
    { method: 'POST', path: '/fixture-tests/runs', reason: CODE },
    { method: 'POST', path: '/fixture-tests/runs/:id/inputs', reason: CODE },
    { method: 'POST', path: '/fixture-tests/runs/:id/start', reason: CODE },
  ],
};
