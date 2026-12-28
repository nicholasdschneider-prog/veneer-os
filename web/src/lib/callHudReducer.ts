import type { HudCallDetail, HudCallView, HudCard, HudCardHit, HudFrame, HudPack, HudSegment, Speaker } from './callHudTypes';

export const MAX_CARDS = 4;
/** One place always stays free for the newest match. */
export const MAX_PINNED = MAX_CARDS - 1;

export interface ShownCard { cardId: string; term: string | null; pinned: boolean }
export interface HudState {
  call: HudCallView | null;
  segments: HudSegment[];
  /** Words still being recognized, per speaker. */
  partials: Partial<Record<Speaker, string>>;
  /** On screen, newest match first. */
  shown: ShownCard[];
  /** Card hits already applied, so a replay after reconnecting changes nothing. */
  seenHits: string[];
  pack: HudPack | null;
  /** Cards that came from a search and may not be in the pack. */
  extraCards: HudCard[];
  lastSeq: number;
}
export type HudAction =
  | { type: 'follow'; call: HudCallView | null }
  | { type: 'frame'; frame: HudFrame }
  /** The saved record. `replace` drops anything on screen the server no longer has. */
  | { type: 'detail'; detail: HudCallDetail; replace: boolean }
  | { type: 'disconnected' }
  | { type: 'show'; card: HudCard }
  | { type: 'pin'; cardId: string }
  | { type: 'purged' };

export const emptyHud: HudState = { call: null, segments: [], partials: {}, shown: [], seenHits: [], pack: null, extraCards: [], lastSeq: 0 };

const hitKey = (hit: HudCardHit) => `${hit.seq}:${hit.cardId}`;

/** Newest first. When full, the oldest card that is not pinned leaves. */
export function surface(shown: ShownCard[], cardId: string, term: string | null): ShownCard[] {
  const existing = shown.find((c) => c.cardId === cardId);
  const next = [{ cardId, term, pinned: existing?.pinned ?? false }, ...shown.filter((c) => c.cardId !== cardId)];
  while (next.length > MAX_CARDS) {
    let drop = next.length - 1;
    while (drop > 0 && next[drop]!.pinned) drop -= 1;
    next.splice(drop, 1);
  }
  return next;
}

function addSegments(state: HudState, incoming: HudSegment[]): HudState {
  const known = new Set(state.segments.map((s) => s.seq));
  const fresh = incoming.filter((s) => !known.has(s.seq) && known.add(s.seq));
  if (!fresh.length) return state;
  const segments = [...state.segments, ...fresh];
  if (fresh[0]!.seq < state.lastSeq || fresh.length > 1) segments.sort((a, b) => a.seq - b.seq);
  return { ...state, segments, lastSeq: Math.max(state.lastSeq, segments.at(-1)!.seq) };
}

function addHits(state: HudState, hits: HudCardHit[]): HudState {
  let { shown } = state;
  const seen = new Set(state.seenHits);
  for (const hit of hits) {
    if (seen.has(hitKey(hit))) continue;
    seen.add(hitKey(hit));
    shown = surface(shown, hit.cardId, hit.term);
  }
  return seen.size === state.seenHits.length ? state : { ...state, shown, seenHits: [...seen] };
}

export function hudReducer(state: HudState, action: HudAction): HudState {
  switch (action.type) {
    case 'follow':
      if (action.call?.id !== state.call?.id) return { ...emptyHud, call: action.call };
      return { ...state, call: action.call };
    case 'frame': {
      const { frame } = action;
      switch (frame.t) {
        case 'state':
          if (state.call && frame.call.id !== state.call.id) return state;
          return { ...state, call: frame.call, partials: frame.call.state === 'connected' && frame.call.transcription === 'live' ? state.partials : {} };
        case 'segment': {
          const next = addSegments(state, [frame.segment]);
          // The final words replace that speaker's partial. A replayed segment does not.
          return next === state ? state : { ...next, partials: { ...next.partials, [frame.segment.speaker]: undefined } };
        }
        case 'partial':
          return { ...state, partials: { ...state.partials, [frame.speaker]: frame.text.trim() || undefined } };
        case 'card':
          return addHits(state, [frame.hit]);
        default:
          return state;
      }
    }
    case 'detail': {
      const { detail, replace } = action;
      if (state.call && detail.call.id !== state.call.id) return state;
      let next: HudState = { ...state, call: detail.call, pack: detail.pack ?? state.pack };
      if (replace) {
        const segments = [...detail.segments].sort((a, b) => a.seq - b.seq);
        next = { ...next, segments, partials: {}, lastSeq: Math.max(state.lastSeq, segments.at(-1)?.seq ?? 0) };
      } else next = addSegments(next, detail.segments);
      return addHits(next, detail.hits);
    }
    case 'disconnected':
      return { ...state, partials: {} };
    case 'show':
      return {
        ...state,
        extraCards: [action.card, ...state.extraCards.filter((c) => c.id !== action.card.id)],
        shown: surface(state.shown, action.card.id, null),
      };
    case 'pin': {
      const card = state.shown.find((c) => c.cardId === action.cardId);
      if (!card || (!card.pinned && state.shown.filter((c) => c.pinned).length >= MAX_PINNED)) return state;
      return { ...state, shown: state.shown.map((c) => (c === card ? { ...c, pinned: !c.pinned } : c)) };
    }
    case 'purged':
      return { ...state, segments: [], partials: {} };
  }
}

/** The cards on screen with their content. A hit whose card is not loaded yet is skipped. */
export function visibleCards(state: HudState): (ShownCard & { card: HudCard })[] {
  return state.shown.flatMap((shown) => {
    const card = state.pack?.cards.find((c) => c.id === shown.cardId) ?? state.extraCards.find((c) => c.id === shown.cardId);
    return card ? [{ ...shown, card }] : [];
  });
}
export const missingCard = (state: HudState): boolean => visibleCards(state).length < state.shown.length;
