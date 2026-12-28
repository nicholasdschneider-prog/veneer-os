/** Mirrors server/src/callHud/contract.ts. Keep the two in sync. */
export type Speaker = 'owner' | 'other';
export type HudCallState = 'queued' | 'ringing_owner' | 'awaiting_connect' | 'dialing_other' | 'connected' | 'ended' | 'failed';
export type Disclosure = 'self' | 'notice';
export type TranscriptionState = 'off' | 'waiting' | 'live' | 'lost' | 'stopped';
export const HUD_LIVE_STATES: readonly HudCallState[] = ['queued', 'ringing_owner', 'awaiting_connect', 'dialing_other', 'connected'];

export interface HudNotes { summary: string; decisions: string[]; actions: { owner: string; text: string }[]; openQuestions: string[] }
export interface HudContact { id: string; projectId: string; accountName: string; name: string; phone: string | null; notes: string }
export interface HudCallView {
  id: string; projectId: string; projectName: string; contactId: string | null; toName: string; toPhone: string;
  disclosure: Disclosure; transcribe: boolean; state: HudCallState; endReason: string | null; transcription: TranscriptionState;
  createdMs: number; connectedMs: number | null; endedMs: number | null;
  notesState: 'none' | 'pending' | 'saved' | 'failed'; notesPath: string | null; notes: HudNotes | null; notesError: string | null;
}
export interface HudSegment { seq: number; speaker: Speaker; startMs: number; endMs: number; text: string }
export interface HudCardHit { seq: number; cardId: string; term: string; atMs: number }

export type FactKind = 'target_cost' | 'quote' | 'spec' | 'decision' | 'open_question' | 'note';
export interface HudFact {
  kind: FactKind; label: string; value: string; quote: string;
  source: { type: 'file' | 'chat'; label: string; ref: string; date: string | null };
  /** Another fact on the same card gives a different figure for the same label. */
  conflict?: boolean;
}
export interface HudCard { id: string; title: string; aliases: string[]; facts: HudFact[]; links: { label: string; href: string }[] }
export interface HudPack { projectId: string; contactId: string | null; builtMs: number; cards: HudCard[] }
export interface HudPackStatus { status: 'ready' | 'building' | 'none' | 'failed'; pack: HudPack | null; error: string | null }
export interface HudAnswer { answer: string; sources: { label: string; ref: string }[] }
export interface HudWorkspace { id: string; name: string; slug: string; businessOnly: boolean }
export interface HudSearchResult { label: string; excerpt: string; ref: string; date: string | null }
export interface HudCallDetail { call: HudCallView; segments: HudSegment[]; hits: HudCardHit[]; pack: HudPack | null }

export type HudFrame =
  | { t: 'state'; call: HudCallView }
  | { t: 'segment'; segment: HudSegment }
  | { t: 'partial'; speaker: Speaker; text: string }
  | { t: 'card'; hit: HudCardHit }
  | { t: 'pong' };

export interface ContactInput { projectId: string; accountName: string; name: string; phone: string | null; notes: string }
export interface StartCallInput { projectId: string; contactId: string | null; toPhone?: string; toName?: string; disclosure: Disclosure; transcribe: boolean }
