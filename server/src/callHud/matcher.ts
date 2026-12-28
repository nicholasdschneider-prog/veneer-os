import type { CardMatcher, HudCard, Speaker } from './contract.js';

/** A card that just surfaced stays quiet this long, whoever says its name again. */
export const CARD_COOLDOWN_MS = 60_000;
/** Longest phrase looked up, in spoken words. */
const MAX_PHRASE = 6;
/** After this pause the same words are a new mention, not a repeated partial. */
const NEW_UTTERANCE_MS = 5_000;
/** Words of one push that are looked at; a normal partial adds only a few. */
const MAX_NEW_WORDS = 60;
/** A single word that names more cards than this says nothing about which one is meant. */
const MAX_CARDS_PER_WORD = 3;

/** Words heard on every business call. An alias made only of these is ignored. */
const GENERIC = new Set(('a an and any are at be by for from get have in into is it its more my new no not of off on one or our out some that the their them then there these they this those to up we what when which will with you your '
  + 'account amount answer business buyer call camper card chat china company cost customer date day deal decision delivery design detail email factory file fob freight idea info item job line list logo market meeting '
  + 'money month name need note number offer option order part people person phone plan price pricing problem product program project proposal purchase question quantity quote rate report research result review rfq rv '
  + 'sale sample service shipping size spec specification store supplier target team test thing time topic total trailer truck unit update vendor volume website week work year').split(' '));

const IRREGULAR: Record<string, string> = { shelves: 'shelf', knives: 'knife', halves: 'half', leaves: 'leaf', people: 'person', feet: 'foot' };
function singular(word: string): string {
  if (IRREGULAR[word]) return IRREGULAR[word];
  if (word.length < 4 || !word.endsWith('s') || /(?:ss|us|is)$/.test(word)) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (/(?:ch|sh|x|ss|zz)es$/.test(word)) return word.slice(0, -2);
  return word.slice(0, -1);
}
/** Lower-case singular words; hyphens and punctuation separate, apostrophes do not. */
export function words(text: string): string[] {
  return (text.toLowerCase().replace(/['’]s\b/g, '').replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) ?? []).map(singular);
}
/** Joined without spaces, so "pull-down", "pull down" and "pulldown" are one phrase. */
const phraseKey = (list: readonly string[]) => list.join('');
const usable = (list: readonly string[]) => list.length > 0 && list.length <= MAX_PHRASE && phraseKey(list).length >= 3 && !/^\d+$/.test(phraseKey(list)) && list.some((w) => !GENERIC.has(w) && w.length > 1);

function phraseIndex(cards: readonly HudCard[]): Map<string, { cardId: string; term: string }[]> {
  const index = new Map<string, { cardId: string; term: string; single: boolean }[]>();
  for (const card of cards) {
    for (const term of [card.title, ...card.aliases]) {
      const list = words(term);
      if (!usable(list)) continue;
      const key = phraseKey(list);
      const entry = index.get(key) ?? [];
      if (!entry.some((e) => e.cardId === card.id)) entry.push({ cardId: card.id, term, single: list.length === 1 });
      index.set(key, entry);
    }
  }
  return new Map([...index].filter(([, e]) => !(e.length > MAX_CARDS_PER_WORD && e.some((x) => x.single))));
}

/** Plain word lookup: a few map reads per new word, no model and no I/O. */
export function createCardMatcher(cards: readonly HudCard[]): CardMatcher {
  const index = phraseIndex(cards);
  const shownAt = new Map<string, number>();
  const heard: Record<Speaker, { before: string[]; now: string[]; atMs: number }> = { owner: { before: [], now: [], atMs: 0 }, other: { before: [], now: [], atMs: 0 } };
  return {
    push(speaker, text, nowMs) {
      const said = words(text);
      const state = heard[speaker];
      if (!said.length || !index.size) return [];
      let same = 0;
      const paused = nowMs - state.atMs > NEW_UTTERANCE_MS;
      while (!paused && same < said.length && said[same] === state.now[same]) same += 1;
      // A partial grows or revises the same utterance. Text that starts differently is the next one,
      // and the end of the last one still counts for a phrase split across the two.
      if (same === 0) state.before = [...state.before, ...state.now].slice(-(MAX_PHRASE - 1));
      state.now = said;
      state.atMs = nowMs;
      if (same === said.length) return []; // Repeated or shortened: nothing new was said.
      const line = [...state.before, ...said];
      const fresh = Math.max(state.before.length + same, line.length - MAX_NEW_WORDS);
      const found: { cardId: string; term: string }[] = [];
      for (let end = fresh; end < line.length; end += 1) {
        // Longest phrase first, so "spice rack" is reported rather than "rack".
        for (let start = Math.max(0, end - MAX_PHRASE + 1); start <= end; start += 1) {
          for (const hit of index.get(phraseKey(line.slice(start, end + 1))) ?? []) {
            const last = shownAt.get(hit.cardId);
            if (last !== undefined && nowMs - last < CARD_COOLDOWN_MS) continue;
            shownAt.set(hit.cardId, nowMs);
            found.push(hit);
          }
        }
      }
      return found.map(({ cardId, term }) => ({ cardId, term }));
    },
  };
}

/** Vocabulary hints for the transcriber: titles first, then each card's aliases in turn. */
export function packVocabulary(cards: readonly HudCard[]): string[] {
  const out = new Map<string, string>();
  const rounds = Math.max(0, ...cards.map((c) => c.aliases.length + 1));
  for (let round = 0; round < rounds && out.size < 300; round += 1) {
    for (const card of cards) {
      const term = round === 0 ? card.title : card.aliases[round - 1];
      if (term && term.length <= 60 && usable(words(term)) && !out.has(term.toLowerCase())) out.set(term.toLowerCase(), term);
    }
  }
  return [...out.values()].slice(0, 300);
}
