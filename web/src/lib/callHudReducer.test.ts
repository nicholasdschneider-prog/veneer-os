import { describe, expect, it } from 'vitest';
import { emptyHud, hudReducer, MAX_CARDS, missingCard, visibleCards, type HudAction, type HudState } from './callHudReducer';
import type { HudCallDetail, HudCallView, HudCard, HudSegment } from './callHudTypes';

const call: HudCallView = { id: 'a', projectId: 'p', projectName: 'Reflect', contactId: null, toName: 'Doug Reyes', toPhone: '+15745550123', disclosure: 'self', transcribe: true, state: 'connected', endReason: null, transcription: 'live', createdMs: 0, connectedMs: 0, endedMs: null, notesState: 'none', notesPath: null, notes: null, notesError: null };
const seg = (seq: number, speaker: HudSegment['speaker'] = 'owner'): HudSegment => ({ seq, speaker, startMs: seq, endMs: seq, text: `s${seq}` });
const card = (id: string): HudCard => ({ id, title: id, aliases: [], facts: [], links: [] });
const hit = (seq: number, cardId: string): HudAction => ({ type: 'frame', frame: { t: 'card', hit: { seq, cardId, term: cardId, atMs: seq } } });
const words = (s: HudSegment): HudAction => ({ type: 'frame', frame: { t: 'segment', segment: s } });
const run = (actions: HudAction[], from: HudState = { ...emptyHud, call }) => actions.reduce(hudReducer, from);
const detail = (over: Partial<HudCallDetail>): HudCallDetail => ({ call, segments: [], hits: [], pack: null, ...over });
const ids = (s: HudState) => s.shown.map((c) => c.cardId);

describe('transcript', () => {
  it('ignores segments and card hits replayed after a reconnect', () => {
    const before = run([words(seg(1)), words(seg(2, 'other')), hit(1, 'x'), hit(2, 'y')]);
    const after = run([{ type: 'disconnected' }, words(seg(1)), words(seg(2, 'other')), words(seg(3)), hit(1, 'x'), hit(2, 'y')], before);
    expect(after.segments.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(after.lastSeq).toBe(3);
    expect(ids(after)).toEqual(['y', 'x']);
  });
  it('keeps order when the saved record arrives after live words', () => {
    const s = run([words(seg(5)), { type: 'detail', replace: false, detail: detail({ segments: [seg(4), seg(5), seg(3)] }) }]);
    expect(s.segments.map((x) => x.seq)).toEqual([3, 4, 5]);
  });
  it('replaces partial words, then clears only that speaker when the final words arrive', () => {
    const partial = (speaker: 'owner' | 'other', text: string): HudAction => ({ type: 'frame', frame: { t: 'partial', speaker, text } });
    let s = run([partial('owner', 'we'), partial('owner', 'we could'), partial('other', 'yes')]);
    expect(s.partials).toEqual({ owner: 'we could', other: 'yes' });
    s = run([words(seg(1, 'owner'))], s);
    expect(s.partials.owner).toBeUndefined();
    expect(s.partials.other).toBe('yes');
    s = run([partial('owner', 'next'), words(seg(1, 'owner'))], s);
    expect(s.partials.owner).toBe('next');
    expect(run([{ type: 'disconnected' }], s).partials).toEqual({});
  });
  it('drops deleted words when the saved record replaces what is on screen', () => {
    const s = run([words(seg(1)), words(seg(2)), { type: 'detail', replace: true, detail: detail({}) }]);
    expect(s.segments).toEqual([]);
    expect(s.lastSeq).toBe(2);
    expect(run([words(seg(1)), { type: 'purged' }]).segments).toEqual([]);
  });
  it('starts clean for a new call and ignores a late frame from the old one', () => {
    const s = run([words(seg(1)), { type: 'follow', call: { ...call, id: 'b' } }]);
    expect(s.segments).toEqual([]);
    expect(run([{ type: 'frame', frame: { t: 'state', call: { ...call, state: 'ended' } } }], s).call?.id).toBe('b');
  });
});

describe('cards', () => {
  it('shows four at most, newest match first, and moves a repeated match to the front', () => {
    const s = run([hit(1, 'a'), hit(2, 'b'), hit(3, 'c'), hit(4, 'd'), hit(5, 'e')]);
    expect(ids(s)).toEqual(['e', 'd', 'c', 'b']);
    expect(ids(run([hit(6, 'c')], s))).toEqual(['c', 'e', 'd', 'b']);
  });
  it('keeps pinned cards and always leaves a place for the newest match', () => {
    let s = run([hit(1, 'a'), hit(2, 'b'), hit(3, 'c'), hit(4, 'd'), { type: 'pin', cardId: 'a' }, hit(5, 'e')]);
    expect(ids(s)).toEqual(['e', 'd', 'c', 'a']);
    s = run([{ type: 'pin', cardId: 'd' }, { type: 'pin', cardId: 'c' }, { type: 'pin', cardId: 'e' }], s);
    expect(s.shown.filter((c) => c.pinned).map((c) => c.cardId)).toEqual(['d', 'c', 'a']);
    s = run([hit(6, 'f')], s);
    expect(ids(s)).toEqual(['f', 'd', 'c', 'a']);
    expect(s.shown).toHaveLength(MAX_CARDS);
    expect(ids(run([{ type: 'pin', cardId: 'a' }, hit(7, 'g')], s))).toEqual(['g', 'f', 'd', 'c']);
  });
  it('waits for a card that is not in the loaded pack, and shows one found by search', () => {
    const s = run([hit(1, 'a')]);
    expect(missingCard(s)).toBe(true);
    const loaded = run([{ type: 'detail', replace: false, detail: detail({ pack: { projectId: 'p', contactId: null, builtMs: 0, cards: [card('a')] } }) }], s);
    expect(missingCard(loaded)).toBe(false);
    expect(visibleCards(run([{ type: 'show', card: card('z') }], loaded)).map((c) => c.card.id)).toEqual(['z', 'a']);
  });
});
