import { filesDelete, filesListed, filesMkdir, filesRead, filesRename, filesResolve, filesWrite, generatedFile, generatedFileDelete, noPrivilegedAgent, skillRead, skillWrite } from './guards.js';
import { pageGeneratedFiles } from '../../files/generatedFiles.js';
import type { UserRow } from '../../db/db.js';
import type { Guard, GuardInput, UiRuleSet } from './types.js';

/** Files, skills, todos, schedules, builds, pages, apps, connections and the saved browsers. */

const BOTS_ONLY = 'For bots only: this route works only inside a bot turn.';
const PHASE_3 = 'Connection and connector administration comes with Phase 3.';
const COMMAND_MCP = 'Connections can hold secret headers and environment values, and a command-type connection runs a program on this Mac.';
const CONNECTOR_SECRETS = 'Connector sign-ins and settings can hold credentials.';
const CALLS = 'Phone calls are placed and controlled only by Nick, from his own signed-in screen.';
const CALL_RECORDS = 'Call transcripts, notes and the searches made during a call are private to Nick.';
const STAGE = "The stage page is Nick's own screen; you have your own calls for it.";
const LIVE_BROWSER = 'Live browser control is out of scope.';

const SCHEDULE = "{type: 'once', runAt: ISO time with offset} | {type: 'daily' | 'weekdays', time: 'HH:MM'} | {type: 'weekly', time: 'HH:MM', weekday: 0-6 (0 = Sunday)} | {type: 'cron', expression: string}";
const TODO_LINK = "{kind: 'link' | 'file', href: string, label?: string | null}";
const EXECUTION = "assistantSlug?: string, provider?: 'claude' | 'openrouter' | 'codex' | 'grok', model?: string | null, effort?: string | null, projectId?: string | null";

/** Local Mini Apps execute their source on this Mac, including an update that keeps an existing local runtime. */
const noLocalApp: Guard = ({ ctx, body }) => {
  const refusal = "Local apps run code on this Mac. Publish with runtime 'cloudflare' instead.";
  if (body.runtime !== undefined) return body.runtime === 'cloudflare' ? null : refusal;
  if (typeof body.appId !== 'string') return null; // New apps default to Cloudflare.
  const app = ctx.db.prepare('SELECT runtime FROM mini_apps WHERE id = ?').get(body.appId) as { runtime: string } | undefined;
  return app?.runtime === 'local' ? refusal : null;
};

/** Network capture lets a bot read cookies and tokens of a signed-in browser. */
const captureOffOnly: Guard = ({ body }) =>
  body.active === false ? null : 'James can only turn advanced capture off: it exposes sign-in tokens from the browser. Nick turns it on in Veneer.';

/** The app's own list checks every one of about 100,000 files on disk per call; this reads one page. */
function generatedFilesPage({ ctx, query, files }: GuardInput): unknown {
  const whole = (value: unknown, fallback: number) => {
    const n = Number(value ?? fallback);
    return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
  };
  const limit = Math.min(Math.max(whole(query.limit, 50), 1), 200);
  const offset = whole(query.offset, 0);
  const owner = ctx.db.prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get() as UserRow;
  const { rows, more } = pageGeneratedFiles(ctx, owner, { limit, offset, name: typeof query.name === 'string' ? query.name.slice(0, 200) : undefined });
  return { ok: true, files: rows.filter((file) => files.readable(file.path) === null), next_offset: more ? offset + limit : null };
}

export const WORKSPACE_RULES: UiRuleSet = {
  allow: [
    // Connectors
    { method: 'GET', path: '/connectors/', area: 'connectors', summary: 'List connectors and their installs, with status and access but no credentials.', page: 'connectors' },

    // Files
    { method: 'GET', path: '/files/roots', area: 'files', summary: "List the named file roots; a project's folder is the root 'project:<project id>'." },
    { method: 'GET', path: '/files/resolve-link', area: 'files', summary: 'Resolve a file link from a chat to a path inside its project.', query: 'root=project:<id> (required), target (required)', guard: filesResolve },
    { method: 'GET', path: '/files/list', area: 'files', summary: 'List one folder.', query: 'root (required), path (relative; empty for the root)', guard: filesRead, page: 'entries', transform: filesListed },
    { method: 'GET', path: '/files/read', area: 'files', summary: 'Read a text file of up to 2 MB.', query: 'root (required), path (required, relative)', guard: filesRead, sensitive: true },
    { method: 'PUT', path: '/files/write', area: 'files', summary: 'Create or replace a text file in an existing folder.', body: '{root: string, path: string, content: string, expectedMtime?: number}', guard: filesWrite, sensitive: true },
    { method: 'POST', path: '/files/mkdir', area: 'files', summary: 'Create a folder, with any missing parents.', body: '{root: string, path: string}', guard: filesMkdir },
    { method: 'POST', path: '/files/rename', area: 'files', summary: 'Rename or move a file or folder inside one root.', body: '{root: string, from: string, to: string}', guard: filesRename },
    { method: 'POST', path: '/files/delete', area: 'files', summary: 'Permanently delete a file or folder; a folder with contents needs recursive.', body: '{root: string, path: string, recursive?: boolean}', guard: filesDelete },

    // Generated files
    { method: 'GET', path: '/generated-files/', area: 'generated files', summary: 'List files that chats produced; protected files are left out, so a page can be short.', query: 'limit? (1-200, default 50), offset?, name? (text in the file name)', answer: generatedFilesPage },
    { method: 'GET', path: '/generated-files/:id/download,/:id/download/:fileName', area: 'generated files', summary: 'Download a generated file.', query: 'inline? (1 to serve it with its own content type)', guard: generatedFile, sensitive: true },
    { method: 'GET', path: '/generated-files/:id/preview', area: 'generated files', summary: 'Preview the first 512 KB of a generated text file.', guard: generatedFile, sensitive: true },
    { method: 'DELETE', path: '/generated-files/:id', area: 'generated files', summary: 'Permanently delete a generated file from disk and from the list.', guard: generatedFileDelete },

    // Skills. scope is global, source or project:<id>
    { method: 'GET', path: '/skills/', area: 'skills', summary: 'List skills by scope, plus the built-in ones.', page: 'scopes' },
    { method: 'GET', path: '/skills/:scope/:name', area: 'skills', summary: 'Read one skill; scope is global, source or project:<id>.', guard: skillRead },
    { method: 'POST', path: '/skills/:scope', area: 'skills', summary: 'Create a skill in a scope.', body: '{name: string (lowercase-with-hyphens), description: string, body?: string}', guard: skillWrite },
    { method: 'PUT', path: '/skills/:scope/:name', area: 'skills', summary: 'Edit a skill, by its parts or as the whole raw file.', body: '{description?: string, body?: string, expectedMtime?: number} | {raw: string, expectedMtime?: number}', guard: skillWrite },
    { method: 'PATCH', path: '/skills/:scope/:name', area: 'skills', summary: 'Rename, enable or disable a skill.', body: '{newName?: string, enabled?: boolean} (at least one)', guard: skillWrite },
    { method: 'POST', path: '/skills/:scope/:name/sync', area: 'skills', summary: "Repair a skill's links so every provider can see it.", guard: skillWrite },
    { method: 'POST', path: '/skills/:scope/:name/move', area: 'skills', summary: 'Move a skill to another scope.', body: '{toScope: string}', guard: skillWrite },
    { method: 'POST', path: '/skills/:scope/:name/copy', area: 'skills', summary: 'Copy a skill to another scope.', body: '{toScope: string}', guard: skillWrite },
    { method: 'DELETE', path: '/skills/:scope/:name', area: 'skills', summary: 'Delete a skill.', guard: skillWrite },

    // Todos
    { method: 'GET', path: '/todos/', area: 'todos', summary: 'List todos, with the categories and projects they can use.', query: "state? (pending | active | done), query? (text), categoryId? (id or 'inbox'), projectId? (id or 'none')", page: 'todos' },
    { method: 'POST', path: '/todos/', area: 'todos', summary: 'Create a todo.', body: `{title: string, notes?: string, categoryId?: string | null, projectId?: string | null, links?: ${TODO_LINK}[]}` },
    { method: 'POST', path: '/todos/categories', area: 'todos', summary: 'Create a todo category.', body: '{name: string}' },
    { method: 'PATCH', path: '/todos/categories/:id', area: 'todos', summary: 'Rename or reorder a todo category.', body: '{name?: string, sortOrder?: number} (at least one)' },
    { method: 'DELETE', path: '/todos/categories/:id', area: 'todos', summary: 'Delete a todo category; its todos stay, without a category.' },
    { method: 'GET', path: '/todos/:id', area: 'todos', summary: 'Read one todo.' },
    { method: 'PATCH', path: '/todos/:id/agent', area: 'todos', summary: 'Complete or reopen a todo, or add and remove single links.', body: `{title?: string, notes?: string, categoryId?: string | null, projectId?: string | null, action?: 'complete' | 'reopen', linksAdd?: ${TODO_LINK}[], linkIdsRemove?: string[]} (at least one)` },
    { method: 'PATCH', path: '/todos/:id', area: 'todos', summary: 'Edit a todo; links replaces the whole list.', body: `{title?: string, notes?: string, categoryId?: string | null, projectId?: string | null, sortOrder?: number, state?: 'pending' | 'active' | 'done', conversationId?: string | null, links?: ${TODO_LINK}[]} (at least one)` },
    { method: 'DELETE', path: '/todos/:id', area: 'todos', summary: 'Delete a todo and its links.' },

    // Scheduled tasks. A bot reads the prompt as its author's words, so it is marked.
    { method: 'GET', path: '/scheduled-tasks/', area: 'scheduled tasks', summary: 'List scheduled tasks and event automations with their recent runs.', page: 'scheduledTasks' },
    { method: 'GET', path: '/scheduled-tasks/trigger-recipes', area: 'scheduled tasks', summary: 'List the event triggers an automation can use.', page: 'recipes' },
    { method: 'GET', path: '/scheduled-tasks/trigger-options/slack-dms', area: 'scheduled tasks', summary: 'List the Slack direct messages an event automation can watch.', query: 'connectorId (required, a connected personal Slack install)', page: 'options' },
    { method: 'POST', path: '/scheduled-tasks/', area: 'scheduled tasks', summary: 'Create a scheduled task or an event automation.', body: `{name: string, prompt: string, sourceConversationId?: string, ${EXECUTION}} plus {triggerKind?: 'schedule', schedule: ${SCHEDULE}, timezone?: string} or {triggerKind: 'event', recipe: string, connectorId: number, triggerConfig: object (Slack: {channelId: string}), filters?: {field: string, operator: 'equals' | 'contains' | 'word_count_gt', value: string | number}[]}`, mark: 'prompt', guard: noPrivilegedAgent },
    { method: 'GET', path: '/scheduled-tasks/:id', area: 'scheduled tasks', summary: 'Read one scheduled task.' },
    { method: 'PATCH', path: '/scheduled-tasks/:id', area: 'scheduled tasks', summary: 'Edit, pin, enable or disable a scheduled task.', body: `{name?: string, prompt?: string, schedule?: ${SCHEDULE}, timezone?: string, enabled?: boolean, pinned?: boolean, filters?: object[], reportToJames?: boolean, reportCopyThreadId?: string|null (these two only when Nick asked), ${EXECUTION}} (at least one; schedule and timezone only for scheduled tasks, filters only for event automations)`, mark: 'prompt', guard: noPrivilegedAgent },
    { method: 'GET', path: '/scheduled-tasks/:id/runs', area: 'scheduled tasks', summary: 'List every run of a scheduled task, newest first.', page: 'runs' },
    { method: 'PATCH', path: '/scheduled-tasks/:id/runs/:runId', area: 'scheduled tasks', summary: 'Mark a run as important or not.', body: '{important: boolean}' },
    { method: 'DELETE', path: '/scheduled-tasks/:id/runs/:runId', area: 'scheduled tasks', summary: 'Delete a finished run and archive its chat.' },
    { method: 'POST', path: '/scheduled-tasks/:id/run-now', area: 'scheduled tasks', summary: 'Start a scheduled task now.' },
    { method: 'DELETE', path: '/scheduled-tasks/:id', area: 'scheduled tasks', summary: 'Delete a scheduled task, stop its active runs and archive their chats.' },

    // Usage controls
    { method: 'GET', path: '/spare-allowance/', area: 'usage', summary: 'Read the spare-allowance tasks, last 50 runs, settings, accounts and eligible chats.', page: 'tasks' },
    { method: 'POST', path: '/spare-allowance/settings', area: 'usage', summary: 'Turn work on spare subscription allowance on or off.', body: '{enabled: boolean}' },
    { method: 'POST', path: '/spare-allowance/tasks', area: 'usage', summary: 'Queue a task for a chat to work on with spare subscription allowance.', body: '{request_key: string, conversation_id: string, title: string, prompt: string, output: string, account_ids: string[], priority?: number (-100 to 100), max_batches?: number (1-100)}', mark: ['title', 'prompt', 'output'] },
    { method: 'PATCH', path: '/spare-allowance/tasks/:id', area: 'usage', summary: 'Pause, resume or complete a spare-allowance task.', body: "{status: 'ready' | 'paused' | 'completed'}" },
    { method: 'GET', path: '/token-governor/', area: 'usage', summary: "Read each bot's token use in the last 24 hours and its limits.", page: 'bots' },
    { method: 'PUT', path: '/token-governor/bots/:id', area: 'usage', summary: "Change a bot's token limits; id is the bot's chat id.", body: '{rotation?: boolean, precheck?: boolean, budget?: boolean, rotation_threshold_tokens?: number | null (50000-900000), daily_budget_tokens?: number | null}' },

    // Build queue
    { method: 'GET', path: '/build-queue/', area: 'builds', summary: 'List running and waiting builds, including a low-disk pause.', page: 'jobs' },
    { method: 'POST', path: '/build-queue/', area: 'builds', summary: "Queue a build in a chat on Nick's approval.", body: '{sourceConversationId: string, title: string, brief: string}', quote: true, mark: 'brief' },
    { method: 'GET', path: '/build-queue/standing-passes', area: 'builds', summary: 'List standing build passes and their use in the last 7 days.', query: 'projectId?, includeRevoked? (1)', page: 'passes' },
    { method: 'POST', path: '/build-queue/standing-passes', area: 'builds', summary: "Grant a project's scheduled lane a lasting pass to queue builds from one brief folder.", body: '{projectId: string, label: string, briefDir: string, repoDir: string, dailyCap: number (1-10), weeklyCap: number (dailyCap to 30), note: string} (folders are relative to the project)', quote: true, mark: 'note' },
    { method: 'POST', path: '/build-queue/standing-passes/:id/revoke', area: 'builds', summary: 'Revoke a standing build pass.', body: '{note?: string}' },
    { method: 'POST', path: '/build-queue/recover', area: 'builds', summary: 'Review, or put back in the queue, an older build that was marked done too early.', body: "{job_id: number, origin_id: number, turn_id: string (uuid), expected_finished_at: string | null, request_key: string, mode: 'review' | 'recover_done', reason: string (10+ characters)}" },
    { method: 'GET', path: '/build-queue/history', area: 'builds', summary: 'List build queue reorders, newest first.', query: 'scopeKey?, limit? (1-200, default 50)' },
    { method: 'POST', path: '/build-queue/:id/resolve', area: 'builds', summary: 'Retry or skip a failed or stopped build.', body: "{action: 'retry' | 'skip'}" },

    // Pages
    { method: 'GET', path: '/pages/brand', area: 'pages', summary: 'Read the brand colors and fonts used for published pages.' },
    { method: 'PUT', path: '/pages/brand', area: 'pages', summary: 'Replace the brand settings; fields left out go back to their defaults.', body: '{primaryColor?: hex, accentColor?: hex, backgroundColor?: hex, font?: string, headingFont?: string, notes?: string, applyToApp?: boolean}' },
    { method: 'GET', path: '/pages/fonts', area: 'pages', summary: 'List uploaded fonts.', page: 'fonts' },
    { method: 'POST', path: '/pages/fonts', area: 'pages', summary: 'Upload a font file of up to 2 MB, sent as the raw request body.', query: 'family (required), fileName (required, .woff2 | .woff | .ttf | .otf), weight? (100-900 | normal | bold), style? (normal | italic)', raw: true },
    { method: 'DELETE', path: '/pages/fonts/:id', area: 'pages', summary: 'Delete an uploaded font.' },
    { method: 'GET', path: '/pages/', area: 'pages', summary: 'List published pages.', query: 'projectId?', page: 'pages' },
    { method: 'POST', path: '/pages/', area: 'pages', summary: 'Publish an HTML page at a public link for 7 days, or update one with pageId.', body: '{title: string, html?: string (up to 2 MB; required for a new page), pageId?: string, projectId?: string, conversationId?: string}' },
    { method: 'GET', path: '/pages/:id/thumbnail', area: 'pages', summary: "Get a page's preview image (PNG)." },
    { method: 'PATCH', path: '/pages/:id', area: 'pages', summary: 'Pin or unpin a page.', body: '{pinned: boolean}' },
    { method: 'DELETE', path: '/pages/:id', area: 'pages', summary: 'Delete a page and its public link.' },

    // Navigation and Mini Apps
    { method: 'GET', path: '/navigation/', area: 'navigation', summary: 'Read the order of the workspace menu.' },
    { method: 'PUT', path: '/navigation/', area: 'navigation', summary: 'Replace the workspace menu for everyone.', body: "{items: ({kind: 'builtin', key: 'automations' | 'todos' | 'pages' | 'apps' | 'terminal', visible: boolean} | {kind: 'app', appId: string, visible: boolean, icon: 'app' | 'chart' | 'table' | 'calendar' | 'list' | 'star', label?: string | null})[]}" },
    { method: 'GET', path: '/apps/', area: 'apps', summary: 'List Mini Apps and their status.', page: 'apps' },
    { method: 'POST', path: '/apps/', area: 'apps', summary: 'Publish a Mini App on Cloudflare, or update one with appId.', body: "{title: string, source?: string (exports handle(request, context), no imports, up to 1 MB; required for a new app), slug?: string, appId?: string, projectId?: string, conversationId?: string, runtime?: 'cloudflare'}", guard: noLocalApp },
    { method: 'DELETE', path: '/apps/:id', area: 'apps', summary: 'Take down and delete a Mini App.' },

    // Calls
    { method: 'GET', path: '/call-hud/workspaces', area: 'calls', summary: 'List the workspaces a call can be made for.' },
    { method: 'GET', path: '/call-hud/contacts', area: 'calls', summary: "List a workspace's call contacts.", query: 'project (required)' },
    { method: 'POST', path: '/call-hud/contacts', area: 'calls', summary: 'Add a call contact.', body: '{projectId: string, name: string, accountName?: string, phone?: string | null (10-digit US number), notes?: string}' },
    { method: 'PATCH', path: '/call-hud/contacts/:id', area: 'calls', summary: 'Edit a call contact.', body: '{name?: string, accountName?: string, phone?: string | null, notes?: string}' },
    { method: 'DELETE', path: '/call-hud/contacts/:id', area: 'calls', summary: 'Delete a call contact.' },
    { method: 'GET', path: '/call-hud/pack', area: 'calls', summary: 'Read the cue cards prepared for a workspace or one of its contacts.', query: 'project (required), contact?' },

    // Browser
    { method: 'GET', path: '/desktop/activity', area: 'browser', summary: 'Read when a bot last used the shared desktop, and which chat it was.' },
    { method: 'GET', path: '/veneer-browser/conversations/:conversationId/login-grants', area: 'browser', summary: "List the saved logins a chat's browser may fill, by secret name only.", page: 'grants' },
    { method: 'PUT', path: '/veneer-browser/conversations/:conversationId/login-grants', area: 'browser', summary: "Let a chat's browser fill one saved login on named sites.", body: "{profileId: string, secretProject: string, secretConfig: string, secretName: string, kind: 'password' | 'totp', origins: string[] (1-8 exact https origins), allowSave?: boolean}", quote: true },
    { method: 'DELETE', path: '/veneer-browser/conversations/:conversationId/login-grants/:grantId', area: 'browser', summary: "Revoke a chat's use of a saved login." },
    { method: 'GET', path: '/veneer-browser/settings', area: 'browser', summary: 'Read the live view quality settings.' },
    { method: 'PUT', path: '/veneer-browser/settings', area: 'browser', summary: 'Change the live view quality settings.', body: "{quality: number (40-95), resolution: 'standard' | 'auto' | 'retina'}" },
    { method: 'GET', path: '/veneer-browser/projects/:projectId/profiles', area: 'browser', summary: "List a project's saved browser profiles, its default, and teammates' profiles.", page: 'profiles' },
    { method: 'POST', path: '/veneer-browser/projects/:projectId/profiles', area: 'browser', summary: 'Create a saved browser profile.', body: '{name: string}' },
    { method: 'PUT', path: '/veneer-browser/projects/:projectId/default', area: 'browser', summary: "Set a project's default browser profile.", body: '{profileId: string}' },
    { method: 'PATCH', path: '/veneer-browser/projects/:projectId/profiles/:profileId', area: 'browser', summary: 'Rename a browser profile.', body: '{name: string}' },
    { method: 'DELETE', path: '/veneer-browser/projects/:projectId/profiles/:profileId', area: 'browser', summary: 'Permanently delete a browser profile and its sign-ins.', body: '{confirm: true}' },
    { method: 'POST', path: '/veneer-browser/projects/:projectId/profiles/:profileId/stop', area: 'browser', summary: 'Stop a profile and every open copy of it.' },
    { method: 'GET', path: '/veneer-browser/projects/:projectId/profiles/:profileId/status', area: 'browser', summary: 'Read whether a profile is running and which chat is using it.' },
    { method: 'GET', path: '/veneer-browser/conversations/:conversationId', area: 'browser', summary: "Read the status of a chat's browser, including capacity and keep-open." },
    { method: 'GET', path: '/veneer-browser/conversations/:conversationId/profiles', area: 'browser', summary: 'List the browser profiles a chat can use.', page: 'profiles' },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/profiles', area: 'browser', summary: 'Create a browser profile and select it for a chat.', body: '{name: string}' },
    { method: 'PUT', path: '/veneer-browser/conversations/:conversationId/profile', area: 'browser', summary: 'Select the browser profile a chat uses.', body: '{profileId: string}' },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/fresh', area: 'browser', summary: 'Switch a chat to a signed-out browser.' },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/update-profile', area: 'browser', summary: "Save the sign-ins from a chat's browser back to its profile." },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/save-as', area: 'browser', summary: "Save a chat's browser as a new profile.", body: '{name: string}' },
    { method: 'DELETE', path: '/veneer-browser/conversations/:conversationId/capacity-wait', area: 'browser', summary: "Cancel a chat's wait for a free browser." },
    { method: 'PUT', path: '/veneer-browser/conversations/:conversationId/keep-open', area: 'browser', summary: "Keep a chat's browser open for up to two hours, or stop keeping it open.", body: '{active: boolean, reason?: string, minutes?: number (1-120)}' },
    { method: 'GET', path: '/veneer-browser/conversations/:conversationId/capture', area: 'browser', summary: 'Read whether advanced capture is on for a chat.' },
    { method: 'PUT', path: '/veneer-browser/conversations/:conversationId/capture', area: 'browser', summary: 'Turn advanced capture off for a chat.', body: '{active: false}', guard: captureOffOnly },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/open', area: 'browser', summary: "Open a chat's browser and return its status; this gives no live control." },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/stop', area: 'browser', summary: "Stop a chat's browser." },
  ],

  deny: [
    { method: 'POST', path: '/call-hud/pack/refresh', reason: 'Preparing cards runs a paid model over the workspace, so it starts from the call screen.', instead: 'GET /ui/call-hud/pack reads the current cards' },
    { method: 'POST', path: '/call-hud/calls', reason: CALLS },
    { method: 'GET', path: '/call-hud/calls', reason: CALL_RECORDS },
    { method: 'GET', path: '/call-hud/calls/active', reason: CALL_RECORDS },
    { method: 'GET', path: '/call-hud/calls/:id', reason: CALL_RECORDS },
    { method: 'POST', path: '/call-hud/calls/:id/connect', reason: CALLS },
    { method: 'POST', path: '/call-hud/calls/:id/stop', reason: CALLS },
    { method: 'POST', path: '/call-hud/calls/:id/hangup', reason: CALLS },
    { method: 'POST', path: '/call-hud/calls/:id/purge', reason: CALL_RECORDS },
    { method: 'POST', path: '/call-hud/search', reason: CALL_RECORDS },
    { method: 'POST', path: '/call-hud/ask', reason: CALL_RECORDS },
    { method: 'GET', path: '/stage/', reason: STAGE, instead: 'GET /api/james/stage' },
    { method: 'POST', path: '/stage/shown', reason: STAGE, instead: 'GET /api/james/stage/screenshot shows what the screen shows' },
    { method: 'GET', path: '/stage/brief/:id', reason: STAGE, instead: 'GET /api/james/brief/{thread_id}' },
    { method: 'GET', path: '/stage/asset/:threadId', reason: STAGE, instead: 'GET /api/james/brief/{thread_id} names the pictures and GET /ui/files/list shows their folder' },
    { method: 'GET', path: '/connections/', reason: `${COMMAND_MCP} ${PHASE_3}` },
    { method: 'POST', path: '/connections/', reason: `${COMMAND_MCP} ${PHASE_3}` },
    { method: 'PATCH', path: '/connections/:id', reason: `${COMMAND_MCP} ${PHASE_3}` },
    { method: 'DELETE', path: '/connections/:id', reason: PHASE_3 },
    { method: 'POST', path: '/connections/:id/test', reason: `${COMMAND_MCP} ${PHASE_3}` },
    { method: 'POST', path: '/connectors/gmail/drafts-with-attachments', reason: BOTS_ONLY },
    { method: 'POST', path: '/connectors/gmail/drafts/update-attachments', reason: BOTS_ONLY },
    { method: 'GET', path: '/connectors/install/:id/status', reason: PHASE_3, instead: 'GET /ui/connectors/ lists the status of each install' },
    { method: 'POST', path: '/connectors/install/:id/access-mode', reason: PHASE_3 },
    { method: 'GET', path: '/connectors/install/:id/access-mode/status', reason: PHASE_3, instead: 'GET /ui/connectors/ lists any access change in progress' },
    { method: 'POST', path: '/connectors/install/:id/access-mode/cancel', reason: PHASE_3 },
    { method: 'POST', path: '/connectors/install/:id/test', reason: PHASE_3 },
    { method: 'GET', path: '/connectors/install/:id/details', reason: 'Connector details can expose account credentials and settings.', instead: 'GET /ui/connectors/' },
    { method: 'PATCH', path: '/connectors/install/:id', reason: PHASE_3 },
    { method: 'POST', path: '/connectors/install/:id/uninstall', reason: PHASE_3 },
    { method: 'GET', path: '/connectors/oauth/callback', reason: 'Sign-in callbacks carry one-time OAuth codes and belong to the browser that started the sign-in.' },
    { method: 'POST', path: '/connectors/:slug/install', reason: `${CONNECTOR_SECRETS} ${PHASE_3}` },
    { method: 'POST', path: '/scheduled-tasks/purchase-candidate-pass', reason: BOTS_ONLY },
    { method: 'POST', path: '/spare-allowance/checkpoint', reason: BOTS_ONLY },
    { method: 'POST', path: '/build-queue/:id/move', reason: 'James has his own route, which records the move as his.', instead: 'POST /builds/{id}/move' },
    { method: 'POST', path: '/veneer-browser/conversations/:conversationId/lan-viewer', reason: `This returns a live viewer ticket. ${LIVE_BROWSER}` },
  ],
};
