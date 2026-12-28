import type { AppContext } from '../context.js';
import type { UserRow } from '../db/db.js';
import { searchWorkCooperative } from '../botWorkflows/search.js';
import type { HudAnswer, HudCard } from './contract.js';
import { notesChatId } from './finishChat.js';
import { words } from './matcher.js';
import { SOURCE_RULE, sourceBlock, type HudModel } from './model.js';
import { unsupportedNumbers } from './packGuard.js';
import type { ProjectPlace } from './sources.js';

/** Manual search and the ask box: both read the prepared cards and this workspace's chats, nothing else. */

export interface SearchHit { label: string; excerpt: string; ref: string; date: string | null }
interface FoundHit extends SearchHit { id: string }

const FILLER = new Set(('a about all an and any are as at be been but by can could did do does for from had has have how i if in is it its last latest let list many me much my need of on or our please say said she he should show so some tell than that the their them there they this to '
  + 'us want was we were what when where which who why will with would you your').split(' '));
export function keywords(question: string): string[] {
  const raw = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(raw.filter((w) => w.length > 1 && !FILLER.has(w)))].slice(0, 10);
}

/** Cards that share words with the question; names count for more than details. */
export function searchCards(cards: readonly HudCard[], question: string, limit = 8): HudCard[] {
  const wanted = keywords(question).flatMap(words);
  if (!wanted.length) return [];
  return cards.map((card) => {
    const name = new Set(words([card.title, ...card.aliases].join(' ')));
    const body = new Set(words(card.facts.map((f) => `${f.label} ${f.value} ${f.quote}`).join(' ')));
    return { card, score: wanted.reduce((n, w) => n + (name.has(w) ? 3 : body.has(w) ? 1 : 0), 0) };
  }).filter((x) => x.score >= Math.min(3, wanted.length)).sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.card);
}

/** For a workspace limited to business topics, only its saved call notes are searched, never its chats. */
export async function searchChats(ctx: AppContext, user: UserRow, place: ProjectPlace, terms: string): Promise<FoundHit[]> {
  const filter = { projectId: place.id, ...(place.businessOnly ? { conversationId: notesChatId(place.id) } : {}) };
  const { results } = await searchWorkCooperative(ctx, user, terms, 0, undefined, filter);
  return results.map((r) => ({ id: r.id, label: r.title ?? 'Untitled chat', excerpt: r.excerpt, ref: r.href, date: r.at }));
}

const SCHEMA = { type: 'object', additionalProperties: false, required: ['found', 'answer', 'sources'], properties: { found: { type: 'boolean' }, answer: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } } } };
export const NOT_FOUND = 'That is not in the records.';

/** The part of a message around the first word asked about. */
function passage(ctx: AppContext, hit: FoundHit, terms: readonly string[]): string {
  const body = (ctx.db.prepare('SELECT substr(body,1,60000) AS body FROM bot_search_documents WHERE id=?').get(hit.id) as { body: string } | undefined)?.body ?? hit.excerpt;
  const lower = body.toLowerCase();
  const at = Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0), body.length);
  const start = at === body.length ? 0 : Math.max(0, at - 500);
  return body.slice(start, start + 2500);
}

export async function answerQuestion(ctx: AppContext, user: UserRow, model: HudModel, input: { place: ProjectPlace; cards: readonly HudCard[]; question: string; callSoFar: string | null }): Promise<HudAnswer> {
  const { place, question } = input;
  const terms = keywords(question);
  const cards = searchCards(input.cards, question, 6);
  // Chat search needs every word to match, so fall back to the names the question shares with a card, then its longest words.
  const named = terms.filter((t) => cards.some((c) => words([c.title, ...c.aliases].join(' ')).includes(words(t)[0] ?? '')));
  const tries = [...new Set([terms, named, [...terms].sort((a, b) => b.length - a.length).slice(0, 2)].map((t) => t.join(' ')).filter(Boolean))];
  let hits: FoundHit[] = [];
  for (const attempt of tries) { hits = await searchChats(ctx, user, place, attempt); if (hits.length) break; }

  const excerpts = [
    ...cards.flatMap((c) => c.facts.map((f) => ({ label: f.source.label, ref: f.source.ref, date: f.source.date, text: `${c.title}. ${f.label}: ${f.value}\n${f.quote}` }))).slice(0, 40),
    ...hits.slice(0, 8).map((h) => ({ label: h.label, ref: h.ref, date: h.date, text: passage(ctx, h, terms) })),
  ];
  const sourcesOf = (list: typeof excerpts) => list.map(({ label, ref }) => ({ label, ref })).filter((s, i, all) => all.findIndex((x) => x.ref === s.ref) === i).slice(0, 8);
  const none = (): HudAnswer => ({ answer: NOT_FOUND, sources: sourcesOf(excerpts) });
  if (!excerpts.length) return none();
  const { data } = await model.json({ name: 'answer', schema: SCHEMA, maxTokens: 1000, timeoutMs: 30_000,
    system: `You answer a question during a live phone call, so be brief: one or two short sentences, no preamble. ${SOURCE_RULE}
Use only the numbered sources. If they do not answer the question, set found to false. Copy figures exactly as written; do not calculate, round or count. When sources disagree, give both figures with their dates. Put the ids of the sources you used in sources, not in the answer.${place.businessOnly ? ' Never mention patient information.' : ''}`,
    user: `${excerpts.map((e, i) => sourceBlock(`S${i + 1}`, e.label, e.date, e.text)).join('\n\n')}${input.callSoFar ? `\n\nWhat was just said on the call, only to understand the question, never as a source:\n<call>\n${input.callSoFar.replace(/[<>]/g, ' ')}\n</call>` : ''}\n\nQuestion: ${question}` });
  const reply = (data ?? {}) as { found?: unknown; answer?: unknown; sources?: unknown };
  const answer = typeof reply.answer === 'string' ? reply.answer.replace(/\s*[[(]?\bS\d+\b(?:\s*,\s*S\d+)*[\])]?/g, '').trim() : '';
  const cited = (Array.isArray(reply.sources) ? reply.sources : []).map((s) => excerpts[Number(/^S(\d+)$/.exec(String(s))?.[1]) - 1]).filter((e) => e !== undefined);
  if (reply.found !== true || !answer || !cited.length) return none();
  // The date is shown to the model with each source, so it may be repeated.
  const evidence = (list: typeof excerpts) => list.map((e) => `${e.text}\n${e.date?.slice(0, 10).replaceAll('-', ' ') ?? ''}`).join('\n');
  if (unsupportedNumbers(answer, evidence(cited)).length) return none();
  return { answer, sources: sourcesOf(cited) };
}
