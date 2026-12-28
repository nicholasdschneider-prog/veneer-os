import crypto from 'node:crypto';
import type { FactKind, HudCard, HudFact } from './contract.js';
import { words } from './matcher.js';

/** One piece of source text the model was shown, under the id it must cite. */
export interface SourceDoc { type: 'file' | 'chat'; label: string; ref: string; date: string | null; text: string }

const FACT_KINDS: readonly FactKind[] = ['target_cost', 'quote', 'spec', 'decision', 'open_question', 'note'];
const SHOWN_ORDER: readonly FactKind[] = ['target_cost', 'quote', 'decision', 'open_question', 'spec', 'note'];
const UNITS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const WORD_NUMBERS = new Map<string, number>([...UNITS.map((w, i) => [w, i + 2] as const), ...TENS.map((w, i) => [w, (i + 2) * 10] as const), ['dozen', 12], ['hundred', 100], ['thousand', 1000], ['million', 1e6]]);
const NUMBER = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(\s?[kK]\b|M\b)?/g;
const NUMBER_WORD = new RegExp(`\\b(?:(${TENS.join('|')})[\\s-](one|${UNITS.slice(0, 8).join('|')})|(${[...WORD_NUMBERS.keys()].join('|')}))s?\\b`, 'gi');

/** Every figure in the text, written or spelled out, as a comparable value. "1,500", "1.5k" and "1500" are equal. */
export function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const [, digits, suffix] of text.matchAll(NUMBER)) {
    const scale = !suffix ? 1 : suffix === 'M' ? 1e6 : 1000;
    out.add(String(Number((Number(digits!.replaceAll(',', '')) * scale).toFixed(6))));
  }
  for (const [, tens, unit, single] of text.matchAll(NUMBER_WORD)) {
    out.add(String(single ? WORD_NUMBERS.get(single.toLowerCase()) : WORD_NUMBERS.get(tens!.toLowerCase())! + (unit!.toLowerCase() === 'one' ? 1 : WORD_NUMBERS.get(unit!.toLowerCase())!)));
  }
  return out;
}
/** Figures, and the money or percent sense given to them, that the evidence does not contain. */
export function unsupportedNumbers(claim: string, evidence: string): string[] {
  const known = numbersIn(evidence);
  const missing = [...numbersIn(claim)].filter((n) => !known.has(n));
  if (/\$\s*\d/.test(claim) && !/\$|\bUSD\b|\bdollars?\b|\bbucks\b/i.test(evidence)) missing.push('$');
  if (/\d\s*(?:%|percent\b)/i.test(claim) && !/%|\bpercent\b/i.test(evidence)) missing.push('%');
  return missing;
}

const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();
const labelKey = (text: string) => words(text).join(' ');
export const cardId = (title: string) => `c_${crypto.createHash('sha256').update(labelKey(title)).digest('hex').slice(0, 12)}`;
const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
const list = (value: unknown) => (Array.isArray(value) ? value : []) as unknown[];
const str = (value: unknown, max: number) => (typeof value === 'string' ? squeeze(value).slice(0, max) : '');

export interface GuardResult { cards: HudCard[]; kept: number; dropped: { card: string; label: string; value: string; reason: string }[] }

/**
 * The model's reply is a proposal, never a fact. A figure reaches a card only if its quote is
 * word for word in the source it cites and every number in it is in that quote.
 */
export function guardCards(raw: unknown, sources: ReadonlyMap<string, SourceDoc>): GuardResult {
  const texts = new Map([...sources].map(([id, s]) => [id, squeeze(s.text)]));
  const all = [...sources.values()].map((s) => s.text).join('\n');
  const result: GuardResult = { cards: [], kept: 0, dropped: [] };
  for (const item of list(record(raw).cards).slice(0, 60)) {
    const card = record(item);
    const title = str(card.title, 80);
    if (!title || !words(title).length) continue;
    const facts: HudFact[] = [];
    for (const entry of list(card.facts).slice(0, 40)) {
      const f = record(entry);
      const label = str(f.label, 80), value = str(f.value, 300), quote = str(f.quote, 2000);
      const drop = (reason: string) => { result.dropped.push({ card: title, label, value, reason }); };
      const source = typeof f.source === 'string' ? sources.get(f.source) : undefined;
      const kind = f.kind as FactKind;
      if (!label || !value || !FACT_KINDS.includes(kind)) { drop('incomplete'); continue; }
      if (!source) { drop('unknown source'); continue; }
      if (quote.length < 4 || quote.length > 700) { drop('no usable quote'); continue; }
      if (!texts.get(f.source as string)!.includes(quote)) { drop('quote is not in that source'); continue; }
      if (unsupportedNumbers(`${label}\n${value}`, quote).length) { drop('a number is not in the quote'); continue; }
      facts.push({ kind, label, value, quote, source: { type: source.type, label: source.label, ref: source.ref, date: source.date } });
    }
    const links = list(card.links).map(record).map((l) => ({ label: str(l.label, 80), href: typeof l.href === 'string' ? l.href.trim() : '' }))
      .filter((l) => /^https?:\/\/[^\s<>"]{4,500}$/.test(l.href) && all.includes(l.href)).map((l) => ({ label: l.label || new URL(l.href).hostname, href: l.href })).slice(0, 8);
    if (!facts.length && !links.length) continue;
    result.kept += facts.length;
    const aliases = [...new Set(list(card.aliases).map((a) => str(a, 48).toLowerCase()).filter((a) => a.length >= 3))].slice(0, 12);
    result.cards.push({ id: cardId(title), title, aliases, facts, links });
  }
  return result;
}

/** One card per subject, whichever folder or chat it came from, with disagreeing figures marked. */
export function mergeCards(input: readonly HudCard[]): HudCard[] {
  const merged: HudCard[] = [];
  const names = (card: HudCard) => new Set([card.title, ...card.aliases].map(labelKey));
  // Two names in common is one subject; a single shared word such as "dock" is not enough.
  const same = (a: HudCard, b: HudCard) => { const known = names(a); return [...names(b)].filter((n) => known.has(n)).length >= 2; };
  for (const card of input) {
    const into = merged.find((m) => m.id === card.id || same(m, card));
    if (!into) { merged.push({ ...card, aliases: [...card.aliases], facts: [...card.facts], links: [...card.links] }); continue; }
    into.aliases = [...new Set([...into.aliases, ...card.aliases, ...(card.id === into.id ? [] : [card.title.toLowerCase()])])].slice(0, 16);
    into.facts.push(...card.facts);
    into.links.push(...card.links);
  }
  return merged.map((card) => {
    const seen = new Set<string>();
    // Price first, since that is what is asked for on a call; then newest source, so the current figure leads.
    const facts = card.facts.map(({ conflict: _old, ...f }) => f as HudFact)
      .sort((a, b) => SHOWN_ORDER.indexOf(a.kind) - SHOWN_ORDER.indexOf(b.kind) || (b.source.date ?? '').localeCompare(a.source.date ?? ''))
      .filter((f) => { const key = `${labelKey(f.label)}|${f.value.toLowerCase()}`; return !seen.has(key) && !!seen.add(key); }).slice(0, 24);
    // An old and a new target often carry different labels, so targets are compared by basis instead.
    const topic = (f: HudFact) => (f.kind === 'target_cost' ? `target ${/\bfob\b/i.test(`${f.label} ${f.value}`) ? 'fob' : ''}` : labelKey(f.label));
    const figures = new Map<string, Set<string>>();
    for (const f of facts) {
      const numbers = [...numbersIn(f.value)].sort().join(',');
      if (numbers) figures.set(topic(f), (figures.get(topic(f)) ?? new Set()).add(numbers));
    }
    return {
      ...card,
      facts: facts.map((f) => (numbersIn(f.value).size && (figures.get(topic(f))?.size ?? 0) > 1 ? { ...f, conflict: true } : f)),
      links: card.links.filter((l, i, all) => all.findIndex((x) => x.href === l.href) === i),
    };
  });
}
