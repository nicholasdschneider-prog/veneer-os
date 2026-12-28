import { z } from 'zod';

/**
 * Shared contract for the Live Call HUD (docs/live-call-hud-scope.md).
 *
 * The call service (veneer-pro-call, config.callPort) places calls, receives the audio copy,
 * transcribes, matches cards and writes hud_* rows. The web service validates and inserts the
 * `queued` hud_calls row, forwards commands to the call service, relays its live frames to
 * browsers, builds card packs and files the notes afterwards.
 */

/** Public path prefix, the only one the tunnel sends to the call service. */
export const MEDIA_PATH = '/api/callhud/media';
/** Static TwiML spoken to the other party when the caller picked the automated notice. */
export const NOTICE_PATH = `${MEDIA_PATH}/notice`;
export const NOTICE_TEXT = 'This call is transcribed for notes.';
export const STREAM_TOKEN_TTL_MS = 60_000;
/** Shorter than a cell's usual voicemail pickup. */
export const OWNER_RING_SECONDS = 18;
export const MAX_CALL_SECONDS = 2 * 60 * 60;
/** The caller's verified cell: rung first, and shown to the other party. */
export const OWNER_CELL = '+15743708714';

export type Speaker = 'owner' | 'other';
export type HudCallState = 'queued' | 'ringing_owner' | 'awaiting_connect' | 'dialing_other' | 'connected' | 'ended' | 'failed';
export type Disclosure = 'self' | 'notice';
export type TranscriptionState = 'off' | 'waiting' | 'live' | 'lost' | 'stopped';
export const HUD_LIVE_STATES: readonly HudCallState[] = ['queued', 'ringing_owner', 'awaiting_connect', 'dialing_other', 'connected'];

export interface HudNotes { summary: string; decisions: string[]; actions: { owner: string; text: string }[]; openQuestions: string[] }
export interface HudContact { id: string; projectId: string; accountName: string; name: string; phone: string | null; notes: string }
/** What browsers see. Never carries provider ids or tokens. */
export interface HudCallView {
  id: string; projectId: string; projectName: string; contactId: string | null; toName: string; toPhone: string;
  disclosure: Disclosure; transcribe: boolean; state: HudCallState; endReason: string | null; transcription: TranscriptionState;
  createdMs: number; connectedMs: number | null; endedMs: number | null;
  notesState: 'none' | 'pending' | 'saved' | 'failed'; notesPath: string | null; notes: HudNotes | null; notesError: string | null;
}
/** start_ms and end_ms count from the start of the audio stream. */
export interface HudSegment { seq: number; speaker: Speaker; startMs: number; endMs: number; text: string }
export interface HudCardHit { seq: number; cardId: string; term: string; atMs: number }

export type FactKind = 'target_cost' | 'quote' | 'spec' | 'decision' | 'open_question' | 'note';
export interface HudFact {
  kind: FactKind; label: string; value: string;
  /** Verbatim text from the source; a fact whose quote or numbers are not in the source is dropped. */
  quote: string;
  source: { type: 'file' | 'chat'; label: string; /** Absolute path, or an in-app #/ link. */ ref: string; date: string | null };
  /** True when another fact on this card gives a different figure for the same label. */
  conflict?: boolean;
}
export interface HudCard { id: string; title: string; aliases: string[]; facts: HudFact[]; links: { label: string; href: string }[] }
export interface HudPack { projectId: string; contactId: string | null; builtMs: number; cards: HudCard[] }
export interface HudPackStatus { status: 'ready' | 'building' | 'none' | 'failed'; pack: HudPack | null; error: string | null }
export interface HudAnswer { answer: string; sources: { label: string; ref: string }[] }
export interface HudWorkspace { id: string; name: string; slug: string; /** Show "business topics only, no patient information". */ businessOnly: boolean }

/** Call service -> web -> browser. On connect: one `state`, then segments after `after`, then every card hit. */
export type HudFrame =
  | { t: 'state'; call: HudCallView }
  | { t: 'segment'; segment: HudSegment }
  | { t: 'partial'; speaker: Speaker; text: string }
  | { t: 'card'; hit: HudCardHit }
  | { t: 'pong' };

/** Browser and web API: all under /api/call-hud, owner only. */
export const contactInputSchema = z.object({
  projectId: z.string().min(1).max(100), accountName: z.string().trim().max(120).default(''), name: z.string().trim().min(1).max(120),
  phone: z.string().trim().max(40).nullable().default(null), notes: z.string().trim().max(4000).default(''),
}).strict();
export const startCallSchema = z.object({
  projectId: z.string().min(1).max(100), contactId: z.string().max(100).nullable().default(null),
  /** Required unless the contact has a phone / name. */
  toPhone: z.string().trim().max(40).optional(), toName: z.string().trim().max(120).optional(),
  disclosure: z.enum(['self', 'notice']).default('self'), transcribe: z.boolean().default(true),
}).strict();
export const searchSchema = z.object({ projectId: z.string().min(1).max(100), contactId: z.string().max(100).nullable().default(null), q: z.string().trim().min(1).max(300) }).strict();
export const askSchema = searchSchema.extend({ callId: z.string().max(100).nullable().default(null) }).strict();

/** Ten US digits, or +1 and ten, to E.164. Null for anything else, including N11 and premium (900/976) numbers. */
export function normalizeUsPhone(value: string): string | null {
  const digits = value.replace(/[\s().+-]/g, '').replace(/^1(?=\d{10}$)/, '');
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) && !/^900|^\d{3}976/.test(digits) ? `+1${digits}` : null;
}

/** Loopback command surface of the call service. Every request carries IPC_SECRET_HEADER. */
export const ipcPaths = {
  /** POST: start the already-inserted `queued` call. 202, or {error} with 4xx/5xx. */
  start: (id: string) => `/ipc/calls/${id}/start`,
  /** POST: the owner says they are on the line; used when answering detection is unsure. */
  connect: (id: string) => `/ipc/calls/${id}/connect`,
  /** POST: one-way stop of transcription. */
  stop: (id: string) => `/ipc/calls/${id}/stop`,
  hangup: (id: string) => `/ipc/calls/${id}/hangup`,
  /** WebSocket: HudFrame stream. */
  events: (id: string, after: number) => `/ipc/events?call=${encodeURIComponent(id)}&after=${after}`,
};
export const BROWSER_WS_PATH = '/ws/call-hud';

/** Implemented in matcher.ts (pure, no I/O): used live by the call service. */
export interface CardMatcher {
  /** Feed the current words of one speaker (partial or final). Returns cards to surface now. */
  push(speaker: Speaker, text: string, nowMs: number): { cardId: string; term: string }[];
}
