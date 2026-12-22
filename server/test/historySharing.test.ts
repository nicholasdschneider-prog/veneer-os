import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConversationEvent } from '../src/runtime/events.js';
import { HistoryPages, type HistorySource } from '../src/runtime/historyPages.js';
import { HISTORY_TEMP_PREFIX, createHistoryTemp, removeAbandonedHistoryTemps } from '../src/runtime/historyTemp.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function tempBase(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'veneer-history-test-'));
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}
function setup(limits = { copies: 16, bytes: 1 << 30, builds: 2 }) {
  const base = tempBase();
  const store = new HistoryPages(limits, base);
  cleanups.push(() => store.close());
  const copies = () => fs.readdirSync(base).flatMap((dir) => fs.readdirSync(path.join(base, dir))).filter((name) => !name.startsWith('.'));
  return { base, store, copies };
}
const say = (text: string): ConversationEvent => ({ type: 'text_final', turnId: 't', markdown: text, at: new Date().toISOString() });
const pause = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 10; i += 1) await pause(); };

/** A chat whose loads finish only when released. */
function chat(events: ConversationEvent[]) {
  const state = { events, revision: 1, loads: 0, active: 0, peak: 0, held: false, fail: false, gates: [] as Array<() => void> };
  const source: HistorySource = {
    epoch: 'e',
    stamp: async () => String(state.revision),
    load: async () => {
      state.loads += 1; state.active += 1; state.peak = Math.max(state.peak, state.active);
      const loaded = { events: [...state.events], revision: state.revision };
      if (state.held) await new Promise<void>((resolve) => state.gates.push(resolve));
      state.active -= 1;
      if (state.fail) throw new Error('load failed');
      return loaded;
    },
  };
  return { state, source, release: () => { state.held = false; for (const gate of state.gates.splice(0)) gate(); } };
}
const last = (page: { events: ConversationEvent[] }) => (page.events.at(-1) as { markdown: string }).markdown;

describe('sharing one history copy per chat', () => {
  it('gives concurrent opens one load and one copy', async () => {
    const { store, copies } = setup();
    const c = chat([say('one'), say('two')]);
    c.state.held = true;
    const opens = Array.from({ length: 20 }, () => store.openShared('chat', c.source));
    await settle(); c.release();
    const pages = await Promise.all(opens);
    expect(c.state.loads).toBe(1);
    expect(copies()).toHaveLength(1);
    expect(new Set(pages.map((page) => page.history.token)).size).toBe(1);
    expect(pages.every((page) => last(page) === 'two')).toBe(true);
    await store.openShared('chat', c.source);
    expect(c.state.loads).toBe(1);
  });

  it('gives a changed chat fresh history while the earlier token keeps working', async () => {
    const { store } = setup();
    const c = chat([say('one')]);
    const before = await store.openShared('chat', c.source);
    c.state.events.push(say('new')); c.state.revision = 2;
    const after = await store.openShared('chat', c.source);
    expect(last(after)).toBe('new');
    expect(after.history.streamRevision).toBe(2);
    expect(store.record('chat', before.history.token, 0)).toMatchObject({ markdown: 'one' });
    expect(store.page('chat', before.history.token, 1).history.total).toBe(1);
  });

  it('never joins a build that began before the change, and shares one follow-up build', async () => {
    const { store } = setup();
    const c = chat([say('old')]);
    c.state.held = true;
    const first = store.openShared('chat', c.source);
    await settle();
    c.state.events.push(say('new')); c.state.revision = 2;
    const late = Array.from({ length: 10 }, () => store.openShared('chat', c.source));
    await settle();
    expect(c.state.loads).toBe(1);
    c.release();
    expect(last(await first)).toBe('old');
    expect((await Promise.all(late)).map(last)).toEqual(Array(10).fill('new'));
    expect(c.state.loads).toBe(2);
    expect(c.state.peak).toBe(1);
  });

  it('does not reuse a finished copy when the stamp is unknown', async () => {
    const { store } = setup();
    const c = chat([say('one')]);
    c.source.stamp = async () => null;
    await store.openShared('chat', c.source);
    c.state.events.push(say('two'));
    expect(last(await store.openShared('chat', c.source))).toBe('two');
  });

  it('bounds concurrent builds across chats', async () => {
    const { store } = setup();
    const c = chat([say('one')]);
    c.state.held = true;
    const opens = ['a', 'b', 'c', 'd', 'e'].map((id) => store.openShared(id, c.source));
    await settle();
    expect(c.state.loads).toBe(2);
    c.release();
    await Promise.all(opens);
    expect(c.state.loads).toBe(5);
    expect(c.state.peak).toBe(2);
  });

  it('counts copies still being written toward the copy and byte limits', async () => {
    const { store, copies } = setup({ copies: 3, bytes: 1 << 30, builds: 2 });
    for (const id of ['a', 'b', 'c']) store.open(id, [say(id)]);
    const large = Array.from({ length: 5_000 }, () => say('x'.repeat(100)));
    const building = [store.openAsync('d', large), store.openAsync('e', large)];
    expect(copies()).toHaveLength(3);
    await Promise.all(building);
    expect(copies()).toHaveLength(3);

    const small = setup({ copies: 16, bytes: 500_000, builds: 2 });
    const idle = small.store.open('idle', large.slice(0, 1_000));
    const used = small.store.open('used', large.slice(0, 1_000));
    await pause(); await new Promise((resolve) => setTimeout(resolve, 5));
    small.store.record('used', used.history.token, 0);
    small.store.open('new', large.slice(0, 1_000));
    expect(() => small.store.record('idle', idle.history.token, 0)).toThrow('expired');
    expect(small.store.record('used', used.history.token, 0)).toBeTruthy();
  });

  it('removes a partial copy and recovers when a build fails', async () => {
    const { store, copies } = setup();
    const c = chat([say('one')]);
    c.state.fail = true;
    const failed = await Promise.allSettled([store.openShared('chat', c.source), store.openShared('chat', c.source)]);
    expect(failed.every((result) => result.status === 'rejected')).toBe(true);
    c.state.fail = false;
    expect(last(await store.openShared('chat', c.source))).toBe('one');
    expect(copies()).toHaveLength(1);

    const broken = { type: 'text_final', turnId: 't', markdown: 'x', bad: 1n } as unknown as ConversationEvent;
    const events = [...Array.from({ length: 4_000 }, () => say('ok')), broken];
    await expect(store.openAsync('broken', events)).rejects.toThrow();
    expect(() => store.open('broken', events)).toThrow();
    expect(copies()).toHaveLength(1);
  });
});

describe('removing copies left by a crash', () => {
  const owned = (base: string, owner: unknown) => {
    const dir = fs.mkdtempSync(path.join(base, HISTORY_TEMP_PREFIX));
    fs.writeFileSync(path.join(dir, 'copy'), 'x');
    if (owner) fs.writeFileSync(path.join(dir, '.owner.json'), JSON.stringify(owner));
    return dir;
  };

  it('spares live owners and removes dead or reused ones', async () => {
    const base = tempBase();
    const mine = createHistoryTemp(base);
    const child = spawn(process.execPath, ['-e', '']);
    await new Promise((resolve) => child.on('exit', resolve));
    const dead = owned(base, { pid: child.pid, started: 'Tue Dec 22 12:00:00 2026' });
    const reused = owned(base, { pid: process.pid, started: 'Thu Jan  1 00:00:00 1970' });
    const unknownStart = owned(base, { pid: process.pid, started: null });
    expect(JSON.parse(fs.readFileSync(path.join(mine, '.owner.json'), 'utf8'))).toMatchObject({ pid: process.pid, started: expect.any(String) });
    expect(removeAbandonedHistoryTemps(base)).toBe(2);
    expect([mine, dead, reused, unknownStart].map((dir) => fs.existsSync(dir))).toEqual([true, false, false, true]);
  });

  it('removes folders without an owner only after a day, and never follows links', () => {
    const base = tempBase();
    const recent = owned(base, null);
    const old = owned(base, null);
    const busy = owned(base, null);
    const past = new Date(Date.now() - 25 * 3_600_000);
    fs.utimesSync(path.join(old, 'copy'), past, past);
    for (const dir of [old, busy]) fs.utimesSync(dir, past, past);
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    const link = path.join(base, `${HISTORY_TEMP_PREFIX}link`);
    fs.symlinkSync(outside, link);
    expect(removeAbandonedHistoryTemps(base)).toBe(1);
    expect([recent, old, busy, outside].map((dir) => fs.existsSync(dir))).toEqual([true, false, true, true]);
  });
});
