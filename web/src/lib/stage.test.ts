import { afterEach, describe, expect, it, vi } from 'vitest';
import { ago, createStageFeed, documentForHref, isFresh, keyedImages, loadStage, rootDocumentLinks, stageRoute, webHref, type StageAnswer, type StageState } from './stage';
import type { StageBrief, StageDocument } from './stageTypes';

const brief: StageBrief = { thread_id: 'thread-1', title: 'Shoulder brace', workspace: null, folder: null, status: null, open_decision: null, images: [], table: null, catches: [], documents: [], auto_load_from_thread: true, updated_at: '2026-12-28T12:00:00Z' };
const view = (revision: number | null, title = 'Shoulder brace'): StageAnswer => ({ kind: 'view', offsetMs: 0, content: { brief: { ...brief, title }, focus: null, liveActivity: null, updatedAt: null, revision } });

describe('stage routes', () => {
  it('matches exactly and decodes the project id', () => {
    expect(stageRoute('#/stage')).toEqual({ threadId: null });
    expect(stageRoute('#/brief/a%2Fb')).toEqual({ threadId: 'a/b' });
    for (const path of ['#/stages', '#/stage/', '#/stage/x', '#/brief', '#/brief/', '#/brief/a/b', '#/brief/%E0', '#/chat/stage']) expect(stageRoute(path)).toBeNull();
  });
});

describe('the stage feed', () => {
  const setup = () => {
    const pending: Array<(answer: StageAnswer) => void> = [];
    const states: StageState[] = [];
    const feed = createStageFeed(() => new Promise((resolve) => pending.push(resolve)), (s) => states.push(s));
    const answer = async (i: number, a: StageAnswer) => { pending[i]!(a); await new Promise((r) => setTimeout(r)); };
    return { feed, answer, states, title: () => states.at(-1)?.content?.brief?.title, last: () => states.at(-1) };
  };
  it('drops an answer that arrives after a newer one', async () => {
    const t = setup();
    void t.feed.refresh(); void t.feed.refresh();
    await t.answer(1, view(5, 'New'));
    await t.answer(0, view(5, 'Old'));
    expect(t.title()).toBe('New');
  });
  it('ignores a lower revision unless the newest request brought it', async () => {
    const t = setup();
    void t.feed.refresh();
    await t.answer(0, view(5, 'Five'));
    void t.feed.refresh(); void t.feed.refresh();
    await t.answer(1, view(4, 'Stale'));
    expect(t.title()).toBe('Five');
    await t.answer(2, view(1, 'Restored'));
    expect(t.title()).toBe('Restored');
  });
  it('keeps the last view while requests fail and says so', async () => {
    const t = setup();
    void t.feed.refresh();
    await t.answer(0, view(5));
    void t.feed.refresh();
    await t.answer(1, { kind: 'waiting' });
    expect(t.last()).toMatchObject({ status: 'ready', reconnecting: true, content: { revision: 5 } });
    void t.feed.refresh();
    await t.answer(2, view(5));
    expect(t.last()).toMatchObject({ reconnecting: false });
    void t.feed.refresh();
    await t.answer(3, { kind: 'forbidden' });
    expect(t.last()).toMatchObject({ status: 'forbidden', content: null });
  });
  it('waits calmly when nothing has loaded, and stays silent once closed', async () => {
    const t = setup();
    void t.feed.refresh();
    await t.answer(0, { kind: 'waiting' });
    expect(t.last()).toMatchObject({ status: 'waiting', reconnecting: false });
    void t.feed.refresh();
    t.feed.close();
    await t.answer(1, view(1));
    expect(t.states).toHaveLength(1);
  });
});

describe('reading the stage', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answers = (body: unknown, status = 200, headers: Record<string, string> = {}) => {
    const fetch = vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  it('waits for a server that does not have the page yet', async () => {
    answers({ error: 'Not found' }, 404);
    expect(await loadStage(null)).toEqual({ kind: 'waiting' });
    answers('<!doctype html><title>Veneer</title>');
    expect(await loadStage(null)).toEqual({ kind: 'waiting' });
    expect(await loadStage('x')).toEqual({ kind: 'waiting' });
    answers({ hello: 1 });
    expect(await loadStage(null)).toEqual({ kind: 'waiting' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await loadStage(null)).toEqual({ kind: 'waiting' });
  });
  it('tells a refusal and a missing project apart', async () => {
    answers({ error: 'Owner only' }, 403);
    expect(await loadStage(null)).toEqual({ kind: 'forbidden' });
    answers({ error: 'Not found' }, 404);
    expect(await loadStage('gone')).toEqual({ kind: 'missing' });
  });
  it('never imports a full research page into the live presentation', async () => {
    answers({ ok: true, brief, revision: 2 });
    expect(await loadStage(null)).toMatchObject({ kind: 'view', content: { brief: null, focus: null } });
  });
  it('reads both views and corrects a wrong screen clock', async () => {
    const fetch = answers({ ok: true, revision: 3, updated_at: null, live_activity: null, brief: null }, 200, { date: new Date(Date.now() + 3_600_000).toUTCString() });
    const stage = await loadStage(null);
    expect(stage).toMatchObject({ kind: 'view', content: { brief: null, revision: 3 } });
    expect(stage.kind === 'view' && stage.offsetMs).toBeGreaterThan(3_590_000);
    expect(fetch).toHaveBeenCalledWith('/api/stage', expect.anything());
    const one = answers({ ok: true, brief });
    expect(await loadStage('a/b')).toMatchObject({ kind: 'view', offsetMs: 0, content: { updatedAt: brief.updated_at, revision: null } });
    expect(one).toHaveBeenCalledWith('/api/stage/brief/a%2Fb', expect.anything());
  });
});

describe('stage content helpers', () => {
  it('ages activity', () => {
    const now = Date.parse('2026-12-28T12:00:00Z');
    expect(ago('2026-12-28T12:00:05Z', now)).toBe('just now');
    expect(ago('2026-12-28 11:57:00', now)).toBe('3 min ago');
    expect(ago('2026-12-28T09:00:00Z', now)).toBe('3 hr ago');
    expect(ago('2026-12-27T09:00:00Z', now)).toBe('yesterday');
    expect(ago('nonsense', now)).toBe('');
    expect(isFresh('2026-12-28T11:51:00Z', now)).toBe(true);
    expect(isFresh('2026-12-28T11:50:00Z', now)).toBe(false);
  });
  it('keeps photo keys when details or order change', () => {
    const image = { url: 'a', src: 'a', caption: null, supplier: null, price: null };
    expect(keyedImages([image, { ...image, url: 'b' }, image]).map((i) => i.key)).toEqual(['a', 'b', 'a#1']);
  });
  it('allows only absolute web links', () => {
    expect(webHref('https://a.com/x')).toBe('https://a.com/x');
    for (const href of ['javascript:alert(1)', '/x', '//a.com', '#/chat', 'data:text/html,x', 'https://']) expect(webHref(href)).toBeNull();
  });
  it('makes relative document links linkable and leaves images, web links and code alone', () => {
    expect(rootDocumentLinks('[a](a.md) [b](../x/b.md#c) [c](<d e.md>)')).toBe('[a](/a.md) [b](/x/b.md#c) [c](</d e.md>)');
    for (const text of ['![a](img/a.png)', '[a](https://a.com)', '[a](/p/a.md)', '[a](#b)', '[a](mailto:x@y)', '`[a](a.md)`', '```\n[a](a.md)\n```']) expect(rootDocumentLinks(text)).toBe(text);
  });
  it('finds the document a local link means', () => {
    const doc = (name: string, path: string | null): StageDocument => ({ name, path, markdown: '', image_base: null });
    const docs = [doc('Spec', null), doc('notes', '/p/out/a/notes.md'), doc('notes', '/p/out/b/notes.md'), doc('factory shortlist', '/p/out/factory shortlist.md')];
    expect(documentForHref('/p/out/b/notes.md', docs)).toBe(2);
    expect(documentForHref('/b/notes.md#prices', docs)).toBe(2);
    expect(documentForHref('../notes.md', docs)).toBe(1);
    expect(documentForHref('./factory%20shortlist.md', docs)).toBe(3);
    expect(documentForHref('spec.md', docs)).toBe(0);
    for (const href of ['other.md', '#spec', '/', '//evil.com/notes.md', 'mailto:notes.md']) expect(documentForHref(href, docs)).toBeNull();
  });
});
