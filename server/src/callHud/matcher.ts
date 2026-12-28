import type { CardMatcher, HudCard } from './contract.js';

/** Placeholder until the pack work lands; surfaces nothing. */
export function createCardMatcher(_cards: readonly HudCard[]): CardMatcher {
  return { push: () => [] };
}
/** Vocabulary hints for the transcriber: titles and aliases, most useful first. */
export function packVocabulary(cards: readonly HudCard[]): string[] {
  return [...new Set(cards.flatMap((c) => [c.title, ...c.aliases]))].slice(0, 300);
}
