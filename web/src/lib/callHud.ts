import { ApiError } from './api';
import {
  HUD_LIVE_STATES,
  type ContactInput,
  type Disclosure,
  type HudAnswer,
  type HudCallDetail,
  type HudCallView,
  type HudCard,
  type HudContact,
  type HudFact,
  type HudPackStatus,
  type HudSearchResult,
  type HudSegment,
  type HudWorkspace,
  type Speaker,
  type StartCallInput,
} from './callHudTypes';

/* ── Server clock ── */

let clockOffsetMs = 0;
/**
 * Call times come from the server. A TV or phone with a wrong clock would show
 * a wrong call length, so every response's Date header corrects ours. The
 * header has one-second precision; smaller differences are left alone.
 */
export function noteServerDate(header: string | null, nowMs = Date.now()): void {
  const server = header ? Date.parse(header) : NaN;
  if (!Number.isFinite(server)) return;
  const offset = server - nowMs;
  clockOffsetMs = Math.abs(offset) < 2000 ? 0 : offset;
}
export const serverNow = (nowMs = Date.now()) => nowMs + clockOffsetMs;

/* ── API ── */

/** Unlike requestJson, `null` and an empty body are valid answers here. */
async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/call-hud${path}`, {
    method,
    signal,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  noteServerDate(res.headers.get('date'));
  const data = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    const error = (data as { error?: unknown } | null)?.error;
    throw new ApiError(typeof error === 'string' ? error : `Request failed (${res.status})`, res.status, data as Record<string, unknown> | null);
  }
  return data as T;
}
const qs = (values: Record<string, string | null | undefined>) =>
  new URLSearchParams(Object.entries(values).filter((e): e is [string, string] => Boolean(e[1]))).toString();
const call = (id: string) => `/calls/${encodeURIComponent(id)}`;

export const callHudApi = {
  workspaces: () => request<HudWorkspace[]>('/workspaces'),
  contacts: (projectId: string) => request<HudContact[]>(`/contacts?${qs({ project: projectId })}`),
  createContact: (input: ContactInput) => request<HudContact>('/contacts', 'POST', input),
  updateContact: (id: string, input: ContactInput) => request<HudContact>(`/contacts/${encodeURIComponent(id)}`, 'PATCH', input),
  deleteContact: (id: string) => request<unknown>(`/contacts/${encodeURIComponent(id)}`, 'DELETE'),
  pack: (projectId: string, contactId: string | null) => request<HudPackStatus>(`/pack?${qs({ project: projectId, contact: contactId })}`),
  refreshPack: (projectId: string, contactId: string | null) => request<unknown>('/pack/refresh', 'POST', { projectId, contactId }),
  start: (input: StartCallInput) => request<HudCallView>('/calls', 'POST', input),
  calls: (limit = 20) => request<HudCallView[]>(`/calls?limit=${limit}`),
  active: () => request<HudCallView | null>('/calls/active'),
  detail: (id: string) => request<HudCallDetail>(call(id)),
  connect: (id: string) => request<unknown>(`${call(id)}/connect`, 'POST', {}),
  stop: (id: string) => request<unknown>(`${call(id)}/stop`, 'POST', {}),
  hangup: (id: string) => request<unknown>(`${call(id)}/hangup`, 'POST', {}),
  purge: (id: string) => request<unknown>(`${call(id)}/purge`, 'POST', {}),
  search: (projectId: string, contactId: string | null, q: string) =>
    request<{ cards: HudCard[]; results: HudSearchResult[] }>('/search', 'POST', { projectId, contactId, q }),
  ask: (projectId: string, contactId: string | null, callId: string | null, q: string) =>
    request<HudAnswer>('/ask', 'POST', { projectId, contactId, callId, q }),
};

/* ── Phone numbers ── */

/** Same rule as normalizeUsPhone in the server contract. */
export function normalizeUsPhone(value: string): string | null {
  const digits = value.replace(/[\s().+-]/g, '').replace(/^1(?=\d{10}$)/, '');
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) && !/^900|^\d{3}976/.test(digits) ? `+1${digits}` : null;
}
export function formatPhone(value: string | null): string {
  const e164 = value ? normalizeUsPhone(value) : null;
  return e164 ? `(${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}` : value ?? '';
}

/* ── Launcher ── */

export interface LaunchForm {
  projectId: string;
  /** null means a name and number were typed instead. */
  contact: HudContact | null;
  name: string;
  phone: string;
  transcribe: boolean;
  disclosure: Disclosure;
}
export interface LaunchErrors { workspace?: string; name?: string; phone?: string }

export function validateLaunch(form: LaunchForm): { errors: LaunchErrors; input: StartCallInput | null } {
  const errors: LaunchErrors = {};
  if (!form.projectId) errors.workspace = 'Choose a workspace.';
  const name = form.contact ? form.contact.name : form.name.trim();
  if (!name) errors.name = 'Enter a name.';
  const typed = form.contact?.phone || form.phone.trim();
  const phone = normalizeUsPhone(typed);
  if (!typed) errors.phone = 'Enter a phone number.';
  else if (!phone) errors.phone = 'Enter a 10-digit US phone number.';
  if (Object.keys(errors).length || !phone) return { errors, input: null };
  const input: StartCallInput = { projectId: form.projectId, contactId: form.contact?.id ?? null, disclosure: form.disclosure, transcribe: form.transcribe };
  if (!form.contact) input.toName = name;
  if (!form.contact?.phone) input.toPhone = phone;
  return { errors, input };
}

export const BUSINESS_ONLY = 'Business topics only. No patient information.';
export const TELL_THEM = 'Tell them: this call is being transcribed for notes';
export const REMINDER_MS = 20_000;

export function packLine(status: HudPackStatus | null): string {
  if (!status) return 'Checking cards';
  const count = status.pack?.cards.length ?? 0;
  if (status.status === 'building') return 'Preparing cards';
  if (status.status === 'failed') return count ? `Cards could not be refreshed, ${count} earlier ${count === 1 ? 'card is' : 'cards are'} ready` : 'Cards could not be prepared';
  if (status.status === 'none') return 'No cards prepared yet';
  return count === 0 ? 'No cards found for this workspace' : `${count} ${count === 1 ? 'card' : 'cards'} ready`;
}

/* ── Call copy ── */

export const isLive = (view: HudCallView | null | undefined): boolean => Boolean(view && HUD_LIVE_STATES.includes(view.state));
export const firstName = (view: Pick<HudCallView, 'toName' | 'toPhone'>) => (/^Number ending /.test(view.toName) ? view.toName : view.toName.trim().split(/\s+/)[0]) || formatPhone(view.toPhone);

export function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function stateLine(view: HudCallView, nowMs: number): string {
  switch (view.state) {
    case 'queued': return 'Starting the call';
    case 'ringing_owner': return 'Ringing your iPhone';
    case 'awaiting_connect': return 'Are you on the line?';
    case 'dialing_other': return `Calling ${firstName(view)}`;
    case 'connected': return view.connectedMs ? `Connected ${duration(nowMs - view.connectedMs)}` : 'Connected';
    case 'ended': return view.connectedMs && view.endedMs ? `Call ended after ${duration(view.endedMs - view.connectedMs)}` : 'Call ended';
    case 'failed': return 'The call did not go through';
  }
}

const END_REASONS: Record<string, string> = {
  owner_no_answer: 'Your iPhone was not answered.',
  no_answer: 'Nobody answered.',
  busy: 'The line was busy.',
  voicemail: 'Voicemail answered your iPhone.',
  connect_timeout: 'You were not connected in time.',
  provider_error: 'The phone company could not complete the call.',
  not_configured: 'Phone calling is not set up.',
  not_started: 'Veneer restarted before the call was placed.',
  interrupted: 'Veneer restarted during the call.',
  uncertain: 'Veneer lost track of this call. Check your iPhone.',
};
/** A reason written for people is shown; codes and provider ids never are. */
export function endReasonLine(view: HudCallView): string | null {
  const reason = view.endReason?.trim();
  if (!reason) return null;
  const known = END_REASONS[reason.toLowerCase().replace(/[\s-]+/g, '_')];
  if (known) return known;
  if (!/^[A-Z][^_{}<>]*\s[^_{}<>]*$/.test(reason) || /\b[A-Z]{2}[0-9a-f]{16,}\b/i.test(reason)) return null;
  return /[.?]$/.test(reason) ? reason : `${reason}.`;
}

export interface Notice { tone: 'quiet' | 'warn'; title: string; detail: string | null }
/** `live` is the healthy state. Everything else says what it means for the person on the call. */
export function transcriptionNotice(view: HudCallView): Notice {
  if (!view.transcribe || view.transcription === 'off') {
    return { tone: 'quiet', title: 'Transcription is off', detail: 'Nothing said on this call is saved. Cards appear when you search.' };
  }
  switch (view.transcription) {
    case 'waiting': return { tone: 'quiet', title: 'Waiting for the first words', detail: null };
    case 'live': return { tone: 'quiet', title: 'Transcribing', detail: null };
    case 'lost': return { tone: 'warn', title: 'Transcription dropped', detail: 'Your call is still connected. New words are not being saved.' };
    case 'stopped': return { tone: 'quiet', title: 'Transcription stopped', detail: 'Your call is still connected. Nothing more is being saved.' };
  }
}

/** Milliseconds left to show the "tell them" reminder, or 0. */
export function reminderLeft(view: HudCallView | null, nowMs: number): number {
  if (!view || view.state !== 'connected' || !view.connectedMs || view.disclosure !== 'self' || !view.transcribe) return 0;
  if (view.transcription !== 'waiting' && view.transcription !== 'live') return 0;
  return Math.max(0, Math.min(REMINDER_MS, REMINDER_MS - (nowMs - view.connectedMs)));
}

/* ── Transcript and cards ── */

export interface Turn { key: number; speaker: Speaker; startMs: number; text: string }
/** Consecutive segments from one person read as one paragraph. */
export function turns(segments: HudSegment[]): Turn[] {
  const out: Turn[] = [];
  for (const segment of segments) {
    const last = out.at(-1);
    if (last?.speaker === segment.speaker) last.text = `${last.text} ${segment.text.trim()}`;
    else out.push({ key: segment.seq, speaker: segment.speaker, startMs: segment.startMs, text: segment.text.trim() });
  }
  return out;
}

export interface FactGroup { label: string; facts: HudFact[]; conflict: boolean }
export interface CardFacts { figures: FactGroup[]; specs: FactGroup[]; decisions: HudFact[]; questions: HudFact[]; notes: HudFact[] }
const labelKey = (label: string) => label.trim().toLowerCase().replace(/\s+/g, ' ');
/** Facts that disagree on one label are kept together so they can sit side by side. Disagreements come first. */
export function groupFacts(card: HudCard): CardFacts {
  const group = (facts: HudFact[]): FactGroup[] => {
    const out: FactGroup[] = [];
    for (const fact of facts) {
      const match = fact.conflict ? out.find((g) => g.conflict && labelKey(g.label) === labelKey(fact.label)) : undefined;
      if (match) match.facts.push(fact);
      else out.push({ label: fact.label, facts: [fact], conflict: Boolean(fact.conflict) });
    }
    return [...out.filter((g) => g.conflict), ...out.filter((g) => !g.conflict)];
  };
  const of = (...kinds: HudFact['kind'][]) => card.facts.filter((f) => kinds.includes(f.kind));
  return { figures: group(of('target_cost', 'quote')), specs: group(of('spec')), decisions: of('decision'), questions: of('open_question'), notes: of('note') };
}

/** Only web and in-app links can be opened from a card; a file path is shown as text. */
export const safeHref = (href: string): string | null => (/^(https?:\/\/|#\/)/i.test(href) ? href : null);

/** `2026-11-03` or an ISO time, as "Nov 3, 2026". Anything unreadable is dropped. */
export function shortDate(value: string | number | null): string {
  if (value === null || value === '') return '';
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
export function shortDateTime(ms: number): string {
  return new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
