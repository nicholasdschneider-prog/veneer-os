import { conversationFile, folderBrowse, noPrivilegedAgent, projectFolder } from './guards.js';
import type { Guard, UiRule, UiRuleSet } from './types.js';

/** Chats, projects, agents, memory, approvals, settings and admin routes of routes/api.ts. */

const PHASE3 = 'Phase 3 (admin) will cover this.';
const BOTS_ONLY = 'For bots only: it works only with a running chat\'s own token.';
const AS_NICK = 'Posting into a chat as Nick is not allowed; your messages must stay marked as yours.';
const REPLY = 'POST /threads/{id}/reply (steer: true reaches a running reply)';
const NO_SECRETS = 'Secret values are never returned to James.';
const APPEARANCE = '{primaryColor?, accentColor?, backgroundColor?: hex or "", font?, headingFont?: string, notes?: string (600)}';

const has = (body: Record<string, unknown>, field: string) => Object.prototype.hasOwnProperty.call(body, field);

/** approval_mode and full_access decide whether a bot runs tools on this Mac without asking. */
const noApprovalChange: Guard = ({ body }) => {
  const field = ['approval_mode', 'full_access'].find((name) => has(body, name));
  return field ? `${field} decides whether a bot may run tools on this Mac without asking; only Nick changes it, in Veneer. Leave it out and send the other fields.` : null;
};

/** archived=true ignores the project filter and builds a view of every archived chat. */
const openChatsOnly: Guard = ({ query }) =>
  !query.project ? 'Send project (an id, or none): listing every chat at once is too expensive. GET /threads lists and searches them all.' : query.archived !== undefined && query.archived !== 'false' ? 'Listing every archived chat at once is too expensive; use GET /archived-conversations.' : null;

/** Secret and reveal cards only record "saved" or "shown"; answering them here would fake that. */
const ordinaryQuestion: Guard = async ({ ctx, params }) => {
  const question = await ctx.manager.getQuestion(params.requestId ?? '');
  return question?.kind === 'secret' || question?.kind === 'reveal' ? 'This card is about a secret; only Nick answers it, in Veneer.' : null;
};

/** ?image= serves a second file, which the path check does not see. */
const chatFile: Guard = (input) =>
  input.query.image !== undefined ? 'image is not supported here; request the image by its own path.' : conversationFile(input);

const readableOnly = (key: string): NonNullable<UiRule['transform']> => (body, { files }) =>
  Array.isArray(body?.[key])
    ? { ...body, [key]: body[key].filter((item: any) => typeof item?.path !== 'string' || files.readable(item.path) === null) }
    : body;

/** Past tool calls keep their name and outcome; only a pending one shows its input, because Nick must judge it. */
const approvalInput = (approval: any) => {
  if (!approval || approval.status === 'pending') return approval;
  const { inputPreview: _dropped, ...rest } = approval;
  return rest;
};

const LANE_MESSAGES = 100;
/** Bot threads carry full event streams; keep the messages, never tool input, output or memory. */
const laneMessages: NonNullable<UiRule['transform']> = (body) =>
  Array.isArray(body?.lanes)
    ? {
        label: body.label,
        lanes: body.lanes.map((lane: any) => {
          const messages = (Array.isArray(lane.events) ? lane.events : []).flatMap((event: any) =>
            event?.type === 'turn_started' ? [{ type: event.type, at: event.at, text: event.text, from: event.origin?.from ?? null }]
              : event?.type === 'text_final' ? [{ type: event.type, at: event.at, text: event.markdown }]
                : []);
          return { id: lane.id, name: lane.name, status: lane.status, total: messages.length, messages: messages.slice(-LANE_MESSAGES) };
        }),
      }
    : body;

/** status and query read up to 200 chat histories per call. */
const recentOnly: Guard = ({ query }) =>
  query.status !== undefined || query.query !== undefined ? 'Filtering recent chats reads up to 200 histories; use GET /threads with status or q.' : null;

export const CORE_RULES: UiRuleSet = {
  allow: [
    // Chats: reading
    { method: 'GET', path: '/conversations', area: 'chats', summary: 'Open chats, newest activity first. Expensive: it builds every matching chat before paging, so always pass project and never poll it.', query: 'project=<project id>|none', guard: openChatsOnly, page: 'conversations' },
    { method: 'GET', path: '/recent-conversations/', area: 'chats', summary: 'Recent chats with a short preview of the last message; pass page.nextOffset as offset for more. It reads each chat\'s history, so never poll it.', query: 'projectId=<id>|none, limit, offset', guard: recentOnly },
    { method: 'GET', path: '/archived-conversations', area: 'chats', summary: 'Archived chats: the first 10 per project, or one project\'s page when project is set. Expensive: about 3 seconds when not cached, so never poll it.', query: 'query=<title text>, project=<id>|none, page=1.. (default 1), pageSize=1-50 (default 20)' },
    { method: 'GET', path: '/conversations/:id/context', area: 'chats', summary: 'What the chat\'s last turn was given: model, folder, instructions, recalled memory, and tool and skill names.' },
    { method: 'GET', path: '/conversations/:id/link', area: 'chats', summary: 'The web link that opens this chat.' },
    { method: 'GET', path: '/conversations/:id/files', area: 'chats', summary: 'Files the chat\'s agent made that still exist. Expensive for long chats: it scans the chat\'s history.', page: 'files', transform: readableOnly('files') },
    { method: 'GET', path: '/conversations/:id/files/content', area: 'chats', summary: 'One file from the chat\'s file list: a text preview up to 512 KB, or its bytes with download or inline.', query: 'path=<absolute path from the file list>, download=1, inline=1', guard: chatFile },
    { method: 'GET', path: '/conversations/:id/artifacts', area: 'chats', summary: 'Pages, apps and saved files that came from this chat.', page: 'artifacts', transform: readableOnly('artifacts') },
    { method: 'GET', path: '/conversations/:id/bot-lane', area: 'chats', summary: 'Whether this bot has a bot lane, with its thread id for GET /coordination/:id.' },
    { method: 'GET', path: '/conversations/:id/coordination', area: 'chats', summary: 'Bot-to-bot threads this chat takes part in, with their status.', page: 'threads' },
    { method: 'GET', path: '/coordination/:id', area: 'chats', summary: `One bot-to-bot thread: the last ${LANE_MESSAGES} messages of each side, without tool activity. Expensive: it reads both full histories, so never poll it.`, transform: laneMessages },

    // Chats: control
    { method: 'PATCH', path: '/conversations/:id', area: 'chats', summary: 'Rename, archive or restore, pin, move, or change the model or thinking level of a chat. Archiving stops a running reply; approval_mode is refused.', body: '{title?: string (300), archived?: boolean, visibility?: "team"|"private", model?: string, effort?: string|null, pinned?: boolean, projectId?: string|null, folderId?: string|null (a folder of the chat\'s project)}', guard: noApprovalChange },
    { method: 'DELETE', path: '/conversations/:id', area: 'chats', summary: 'Permanently delete a chat and stop its running reply; archiving is the reversible choice.' },
    { method: 'PUT', path: '/conversations/pins', area: 'chats', summary: 'Set the order of the pinned chats.', body: '{ids: string[] (1-500, every pinned chat in order)}' },
    { method: 'POST', path: '/conversations/:id/unread', area: 'chats', summary: 'Mark a chat as unread for Nick.' },
    { method: 'POST', path: '/conversations/:id/model', area: 'chats', summary: 'Switch a chat to another provider or model and carry its context over.', body: '{provider: "claude"|"codex"|"grok"|"openrouter", model: string|null, effort: string|null}' },
    { method: 'POST', path: '/conversations/:id/fresh-context', area: 'chats', summary: 'Open a new empty chat with the same agent, project and model; the old chat stays.' },
    { method: 'POST', path: '/conversations/:id/interrupt', area: 'chats', summary: 'Stop the running reply.' },
    { method: 'POST', path: '/conversations/:id/compact', area: 'chats', summary: 'Compact the chat\'s context to free room.' },
    { method: 'POST', path: '/conversations/:id/failed-turn/retry', area: 'chats', summary: 'Run a failed turn again.' },
    { method: 'DELETE', path: '/conversations/:id/failed-turn', area: 'chats', summary: 'Discard a failed turn without running it again.' },
    { method: 'PUT', path: '/conversations/:id/queue', area: 'chats', summary: 'Reorder the messages waiting in a chat.', body: '{messageIds: number[] (up to 500, in the new order)}' },
    { method: 'DELETE', path: '/conversations/:id/queue/:messageId', area: 'chats', summary: 'Remove a waiting message.' },
    { method: 'POST', path: '/conversations/:id/queue/:messageId/send-now', area: 'chats', summary: 'Send a waiting message now instead of after the current reply.' },
    { method: 'POST', path: '/uploads', area: 'chats', summary: 'Upload a file (raw bytes, application/octet-stream, up to 100 MB); put the returned path in a message so the bot can read it.', query: 'filename=<name>', raw: true, sensitive: true },

    // Wake-ups
    { method: 'GET', path: '/conversations/:id/wakeups', area: 'wakeups', summary: 'Wake-ups set by this chat.', page: 'wakeups' },
    { method: 'GET', path: '/conversations/:id/wake-chains', area: 'wakeups', summary: 'This chat\'s repeating wake-up chains: active ones, and those stopped in the last 14 days (50 at most).' },
    { method: 'PATCH', path: '/conversations/:id/wakeups/:wakeupId', area: 'wakeups', summary: 'Move a pending wake-up to another time.', body: '{delaySeconds: number (1-2592000)} or {runAt: ISO time}' },
    { method: 'DELETE', path: '/conversations/:id/wakeups/:wakeupId', area: 'wakeups', summary: 'Cancel a pending wake-up.' },
    { method: 'POST', path: '/conversations/:id/wakeups/:wakeupId/fire', area: 'wakeups', summary: 'Run a pending wake-up now; an archived chat is reopened.' },

    // Tool approvals and bot questions
    { method: 'GET', path: '/approvals', area: 'approvals', summary: 'Tool approvals with one status. Only pending ones show the tool input. The other lists hold the full history, so they are expensive.', query: 'status=pending|approved|denied|expired (default pending)', page: 'approvals', transform: (body) => (Array.isArray(body?.approvals) ? { ...body, approvals: body.approvals.map(approvalInput) } : body) },
    { method: 'POST', path: '/approvals/:id/resolve', area: 'approvals', summary: 'Record Nick\'s yes or no to a bot\'s pending tool call.', body: '{outcome: "approved"|"denied"}', quote: true, transform: (body) => (body?.approval ? { ...body, approval: approvalInput(body.approval) } : body) },
    { method: 'GET', path: '/conversations/:id/questions/:questionId', area: 'questions', summary: 'Whether a bot\'s question is still open, and its answer.' },
    { method: 'POST', path: '/questions/:requestId/resolve', area: 'questions', summary: 'Record Nick\'s answer to a bot\'s question; secret cards are refused.', body: '{answer: string (4000)} or {answers: {<question id>: string[]}}', quote: true, sensitive: true, guard: ordinaryQuestion },

    // Projects
    { method: 'GET', path: '/projects', area: 'projects', summary: 'Every project with its instructions, folder, default agent and chat count.', page: 'projects' },
    { method: 'GET', path: '/projects/:id', area: 'projects', summary: 'One project\'s settings.' },
    { method: 'POST', path: '/projects', area: 'projects', summary: 'Create a project; without rootDir it gets its own folder.', body: `{name: string (120), instructions?: string (20000), appearance?: ${APPEARANCE}, rootDir?: absolute path}`, guard: projectFolder },
    { method: 'PATCH', path: '/projects/:id', area: 'projects', summary: 'Change a project\'s name, instructions, look or default agent; appearance replaces the whole look.', body: `{name?: string (120), instructions?: string (20000), appearance?: ${APPEARANCE}, defaultAgent?: agent slug|null}`, guard: noPrivilegedAgent },
    { method: 'DELETE', path: '/projects/:id', area: 'projects', summary: 'Permanently delete a project, all its chats and its own workspace folder, stopping running replies; a custom rootDir folder is kept.' },
    { method: 'PUT', path: '/projects/order', area: 'projects', summary: 'Set the order of the projects.', body: '{ids: string[] (every project id, in order)}' },
    { method: 'GET', path: '/fs/dirs', area: 'projects', summary: 'Folders inside a folder, for choosing a project folder.', query: 'path=<absolute path> (default: the home folder)', guard: folderBrowse, transform: readableOnly('dirs') },

    // Agents and models
    { method: 'GET', path: '/assistants', area: 'agents', summary: 'Every agent with its instructions and approval settings.', page: 'assistants' },
    { method: 'POST', path: '/assistants', area: 'agents', summary: 'Create an agent. Like every agent here it starts with full access, so Nick\'s words are needed.', body: '{name: string (120), instructions?: string (50000)}', quote: true },
    { method: 'PATCH', path: '/assistants/:slug', area: 'agents', summary: 'Rename an agent or change its instructions (used by new chats); approval_mode and full_access are refused.', body: '{name?: string (120), instructions?: string (50000)}', guard: noApprovalChange },
    { method: 'DELETE', path: '/assistants/:slug', area: 'agents', summary: 'Retire an agent; its projects and automations move to another agent, and its old chats stay.' },
    { method: 'GET', path: '/models', area: 'models', summary: 'Models one provider offers.', query: 'provider=claude|codex|grok|openrouter', page: 'models' },
    { method: 'GET', path: '/model-prefs', area: 'models', summary: 'Default provider, models, thinking level and agent for new chats.' },
    { method: 'PUT', path: '/model-prefs', area: 'models', summary: 'Replace the new-chat defaults: send the whole prefs object from GET /model-prefs, because a field left out goes back to its default.', body: '{defaultProvider, providerDefaults: {claude, openrouter, codex, grok: string|null}, openrouterModels: string[] (1-20), defaultEffort: string|null, hiddenModels: string[], modelOrder: {<provider>: string[]}, defaultAgent: agent slug|null, agents: {<slug>: {provider, model, effort: string|null}}, autoTitle: {enabled: boolean, model: string}}', guard: noPrivilegedAgent },

    // Memory
    { method: 'GET', path: '/memory', area: 'memory', summary: 'Saved memories, or a search with q; at most 100 and no further pages.', query: 'q=<text>, limit=1-100 (default 100)' },
    { method: 'GET', path: '/memory/profile', area: 'memory', summary: 'What memory holds about Nick himself.' },
    { method: 'POST', path: '/memory', area: 'memory', summary: 'Save a memory; projectId limits it to a project and isStatic marks a lasting fact about Nick.', body: '{content: string (10000), projectId?: string|null, conversationId?: string, isStatic?: boolean}' },
    { method: 'PATCH', path: '/memory/:id', area: 'memory', summary: 'Rewrite a memory.', body: '{content: string (10000)}' },
    { method: 'DELETE', path: '/memory/:id', area: 'memory', summary: 'Forget a memory.' },
    { method: 'GET', path: '/memory/suggestions', area: 'memory', summary: 'Suggested memories waiting for a yes or no.', page: 'suggestions' },
    { method: 'POST', path: '/memory/suggestions/:id/approve', area: 'memory', summary: 'Save a suggested memory.' },
    { method: 'POST', path: '/memory/suggestions/:id/dismiss', area: 'memory', summary: 'Dismiss a suggested memory.' },
    { method: 'GET', path: '/memory/capture-settings', area: 'memory', summary: 'Whether memories are captured from chats automatically.' },
    { method: 'PATCH', path: '/memory/capture-settings', area: 'memory', summary: 'Turn automatic memory capture on or off.', body: '{enabled: boolean}' },

    // Settings and usage
    { method: 'GET', path: '/me', area: 'settings', summary: 'The account these calls run as (Nick\'s).' },
    { method: 'GET', path: '/client-logo', area: 'settings', summary: 'The workspace logo as a PNG.' },
    { method: 'GET', path: '/brand', area: 'settings', summary: 'Colors and fonts used for pages.' },
    { method: 'PUT', path: '/brand', area: 'settings', summary: 'Replace the page colors and fonts; a field left out is cleared.', body: `${APPEARANCE.slice(0, -1)}, applyToApp?: boolean}` },
    { method: 'GET', path: '/chat/appearance-settings', area: 'settings', summary: 'Which icon the chat list shows.' },
    { method: 'PUT', path: '/chat/appearance-settings', area: 'settings', summary: 'Choose which icon the chat list shows.', body: '{listIcon: "provider"|"creator"}' },
    { method: 'GET', path: '/chat/auto-archive-settings', area: 'settings', summary: 'When inactive chats are archived.' },
    { method: 'PUT', path: '/chat/auto-archive-settings', area: 'settings', summary: 'Set when inactive chats are archived; it applies at once, archiving matching chats and stopping their replies.', body: '{enabled: boolean, inactivityDays: number (1-3650)}' },
    { method: 'GET', path: '/chat/todo-planning-settings', area: 'settings', summary: 'The prompt used to plan a to-do.' },
    { method: 'PUT', path: '/chat/todo-planning-settings', area: 'settings', summary: 'Change the prompt used to plan a to-do.', body: '{prompt: string (50000)}' },
    { method: 'GET', path: '/filelock', area: 'settings', summary: 'File-lock settings that keep agents from editing the same file.' },
    { method: 'GET', path: '/usage', area: 'usage', summary: 'Subscription limits and spend per provider; refresh=1 asks the providers again, so use it sparingly.', query: 'refresh=1' },
    { method: 'GET', path: '/system/usage', area: 'usage', summary: 'This Mac\'s current load.' },
  ],
  deny: [
    { method: 'POST', path: '/conversations/:id/file-links', reason: 'Only the chat screen uses this, to turn file links in messages into download links.', instead: 'GET /ui/conversations/:id/artifacts' },
    // Speaking as Nick, raw output, bot-only routes
    { method: 'POST', path: '/conversations', reason: AS_NICK, instead: 'POST /threads' },
    { method: 'POST', path: '/conversations/:id/messages', reason: AS_NICK, instead: REPLY },
    { method: 'POST', path: '/conversations/:id/steer', reason: AS_NICK, instead: REPLY },
    { method: 'PATCH', path: '/conversations/:id/queue/:messageId', reason: 'Editing a waiting message would put your words in its author\'s name.', instead: 'DELETE /conversations/:id/queue/:messageId, then POST /threads/{id}/reply' },
    { method: 'GET', path: '/conversations/:id/transcript', reason: 'The raw transcript includes tool output, which can hold secrets.', instead: 'GET /threads/{id}/messages' },
    { method: 'GET', path: '/media/:id', reason: 'These are images from raw tool output, such as browser screenshots, which can show secrets.', instead: 'GET /conversations/:id/files for files a chat produced' },
    { method: 'POST', path: '/conversations/:id/ask', reason: BOTS_ONLY, instead: REPLY },
    { method: 'POST', path: '/conversations/:id/close', reason: BOTS_ONLY, instead: 'POST /threads/{id}/close' },
    { method: 'POST', path: '/conversations/:id/wakeups', reason: BOTS_ONLY, instead: 'POST /threads/{id}/reply asking the bot to set one' },
    { method: 'GET', path: '/conversations/:id', reason: 'Opening a chat this way marks it read for Nick.', instead: 'GET /threads/{id}; GET /conversations?project=<id> shows model, pin and status' },
    { method: 'GET', path: '/project-settings', reason: BOTS_ONLY, instead: 'GET /projects/:id' },
    { method: 'PATCH', path: '/project-settings', reason: BOTS_ONLY, instead: 'PATCH /projects/:id' },
    { method: 'GET', path: '/focused-workspace/automations', reason: 'Only for members with a focused workspace; Nick\'s account has none.' },
    { method: 'POST', path: '/setup', reason: 'First-time setup is already done.' },
    // Command execution on this Mac
    { method: 'PUT', path: '/filelock', reason: 'It changes the agent hooks on this Mac.' },

    // Secrets
    { method: 'POST', path: '/conversations/:id/request-secret', reason: BOTS_ONLY },
    { method: 'POST', path: '/conversations/:id/reveal-secret', reason: BOTS_ONLY },
    { method: 'GET', path: '/questions/:requestId/reveal-secret-value', reason: NO_SECRETS },
    { method: 'POST', path: '/questions/:requestId/dismiss-reveal', reason: 'Secret cards are answered by Nick, in Veneer.' },
    { method: 'POST', path: '/questions/:requestId/save-secret', reason: 'Secret cards are answered by Nick for now. Phase 3 (admin) will cover saving secrets.' },
    { method: 'GET', path: '/doppler/secrets/:name', reason: NO_SECRETS },
    { method: 'GET', path: '/doppler/secrets', reason: PHASE3 },
    { method: 'PUT', path: '/doppler/secrets/:name', reason: PHASE3 },
    { method: 'DELETE', path: '/doppler/secrets/:name', reason: PHASE3 },
    { method: 'GET', path: '/admin/doppler', reason: PHASE3 },
    { method: 'PUT', path: '/admin/doppler', reason: PHASE3 },
    { method: 'DELETE', path: '/admin/doppler', reason: PHASE3 },
    { method: 'PUT', path: '/admin/doppler/guidance', reason: PHASE3 },
    { method: 'POST', path: '/admin/doppler/test', reason: PHASE3 },
    { method: 'GET', path: '/admin/api-keys', reason: PHASE3 },
    { method: 'PUT', path: '/admin/api-keys/:id', reason: PHASE3 },

    // Admin
    { method: 'POST', path: '/admin/restart', reason: PHASE3 },
    { method: 'GET', path: '/admin/users', reason: PHASE3 },
    { method: 'POST', path: '/admin/users', reason: PHASE3 },
    { method: 'PATCH', path: '/admin/users/:id', reason: PHASE3 },
    { method: 'GET', path: '/admin/wake-chains', reason: PHASE3, instead: 'GET /conversations/:id/wake-chains' },
    { method: 'GET', path: '/admin/provider-versions', reason: PHASE3 },
    { method: 'GET', path: '/admin/client-logo', reason: PHASE3, instead: 'GET /client-logo' },
    { method: 'PUT', path: '/admin/client-logo', reason: PHASE3 },
    { method: 'DELETE', path: '/admin/client-logo', reason: PHASE3 },
    { method: 'GET', path: '/admin/voice-settings', reason: PHASE3 },
    { method: 'PUT', path: '/admin/voice-settings', reason: PHASE3 },
    { method: 'POST', path: '/admin/openrouter/test', reason: PHASE3 },
    { method: 'GET', path: '/admin/claude/status', reason: PHASE3 },
    { method: 'GET', path: '/admin/claude/preferences', reason: PHASE3 },
    { method: 'PUT', path: '/admin/claude/preferences', reason: PHASE3 },
    { method: 'PATCH', path: '/admin/claude/accounts/:id', reason: PHASE3 },
    { method: 'DELETE', path: '/admin/claude/accounts/:id', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/accounts/:id/activate', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/accounts/:id/limit-reset', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/connect/start', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/connect/complete', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/connect/cancel', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/disconnect', reason: PHASE3 },
    { method: 'POST', path: '/admin/claude/test', reason: PHASE3 },
    { method: 'GET', path: '/admin/codex/status', reason: PHASE3 },
    { method: 'PATCH', path: '/admin/codex/accounts/:id', reason: PHASE3 },
    { method: 'DELETE', path: '/admin/codex/accounts/:id', reason: PHASE3 },
    { method: 'POST', path: '/admin/codex/accounts/:id/activate', reason: PHASE3 },
    { method: 'POST', path: '/admin/codex/connect/start', reason: PHASE3 },
    { method: 'POST', path: '/admin/codex/connect/poll', reason: PHASE3 },
    { method: 'POST', path: '/admin/codex/connect/cancel', reason: PHASE3 },
    { method: 'POST', path: '/admin/codex/disconnect', reason: PHASE3 },
    { method: 'POST', path: '/admin/codex/install', reason: PHASE3 },
    { method: 'GET', path: '/admin/grok/status', reason: PHASE3 },
    { method: 'POST', path: '/admin/grok/connect/start', reason: PHASE3 },
    { method: 'POST', path: '/admin/grok/connect/poll', reason: PHASE3 },
    { method: 'POST', path: '/admin/grok/connect/cancel', reason: PHASE3 },
    { method: 'POST', path: '/admin/grok/disconnect', reason: PHASE3 },
    { method: 'POST', path: '/admin/grok/install', reason: PHASE3 },
  ],
};
