import { describe, expect, it } from 'vitest';
import type { StageFocus } from '@/lib/stageTypes';
import { blocks, chunks, fitPages, paginate } from './slides';

const base: StageFocus = { thread_id: 't', title: 'Vacuum', body: null, section_label: null, status: null, open_decision: null, images: [], updated_at: '' };

describe('presentation pages', () => {
  it('pairs two options and stacks them on narrow screens', () => {
    const slide: StageFocus = { ...base, layout: 'side-by-side', body: 'Cordless\n---\nBuilt-in' };
    expect(blocks(slide)).toEqual([{ kind: 'pair', left: 'Cordless', right: 'Built-in' }]);
    expect(blocks(slide, true).map(b => b.kind)).toEqual(['heading', 'text', 'heading', 'text']);
  });
  it('preserves content across pages, including long words', () => {
    const body = 'Price both options. '.repeat(250) + '🛠'.repeat(600);
    const parts = blocks({ ...base, body });
    const pages = paginate(parts, parts.map(() => 170), 500, 54);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap(p => p.indices)).toEqual(parts.map((_, i) => i));
    expect(chunks(body, 105).join('').replaceAll(' ', '')).toBe(body.replaceAll(' ', ''));
  });
  it('repeats explicit table headers and respects manual page breaks', () => {
    const parts = blocks({ ...base, body: 'A\n\n---\n\nB\n\n| Option | Price |\n| --- | --- |\n| Dock | TBD |\n| Built-in | TBD |' });
    expect(paginate(parts, parts.map(() => 90), 200, 54).map(p => p.indices)).toEqual([[0], [2], [3,4], [3,5]]);
  });

  // What James sent on December 29, 2026: it became five pages of labeled lines with stray stars.
  const james = '**Theft is not a blocker.** Lot check-in covers it.\n\n| **A: Cordless in a dock** | **B: Built-in, in-cabinet** |\n| --- | --- |\n| **Shark-style** stick vacuum that charges in a wall dock. Easy to replace, no ducting. | Like **Intervac**: hose and motor in a cabinet.<br>Needs a cutout and 12V or 120V power. |\n\n**Nick Rost wants pricing on both.**\n**Next:** quotes by Friday';
  it('keeps a table of sentences as columns on one page', () => {
    const parts = blocks({ ...base, body: james });
    expect(parts.map((p) => p.kind)).toEqual(['text', 'row', 'row', 'text']);
    expect(parts[1]).toMatchObject({ header: true, cells: ['**A: Cordless in a dock**', '**B: Built-in, in-cabinet**'], widths: [1, 1] });
    expect(parts[2]).toMatchObject({ cells: [expect.stringMatching(/^\*\*Shark-style\*\* stick.*ducting\.$/), expect.stringContaining('cabinet.\nNeeds')] });
    expect(parts[3]).toMatchObject({ text: '**Nick Rost wants pricing on both.**\n**Next:** quotes by Friday' });
  });
  it('shrinks before it splits, and splits only what cannot fit', () => {
    const parts = blocks({ ...base, body: james });
    const measure = (perSize: number) => (size: number) => ({ heights: parts.map(() => size * perSize), whole: parts.map(() => true) });
    expect(fitPages(parts, measure(4), 700, 28)).toEqual([{ indices: [0, 1, 2, 3], size: 40 }]);
    expect(fitPages(parts, measure(6), 700, 28)).toEqual([{ indices: [0, 1, 2, 3], size: 28 }]);
    expect(fitPages(parts, measure(7), 700, 28).length).toBeGreaterThan(1);
    // A word cut in two is a reason to shrink, not to split.
    expect(fitPages(parts, (size) => ({ heights: parts.map(() => 10), whole: parts.map(() => size <= 48) }), 700, 28)).toEqual([{ indices: [0, 1, 2, 3], size: 48 }]);
  });
  it('gives columns room by their text, and labels lines only when there are too many columns', () => {
    const wide = blocks({ ...base, table: { columns: ['Name', 'Details'], rows: [['Dock', 'Detail '.repeat(40)]] } });
    expect(wide[1]).toMatchObject({ kind: 'row' });
    expect((wide[1] as { widths: number[] }).widths[1]).toBeGreaterThan((wide[1] as { widths: number[] }).widths[0]!);
    const columns = Array.from({ length: 12 }, (_, i) => `**Specification${i}**`);
    const many = blocks({ ...base, table: { columns, rows: [columns.map((_, i) => `value${i}`)] } });
    expect(many.slice(0, 2)).toEqual([{ kind: 'heading', text: 'value0' }, { kind: 'text', text: '**Specification1** value1' }]);
    expect(many.some((p) => p.kind === 'row' || p.kind === 'break')).toBe(false);
  });
  it('continues a very long cell in its own column', () => {
    const rows = blocks({ ...base, table: { columns: ['A', 'B'], rows: [['Long sentence here. '.repeat(60), 'short']] } }).slice(1);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((r) => ('more' in r ? r.more : false))).toEqual([...rows.slice(1).map(() => true), false]);
    expect(rows.slice(1).every((r) => r.kind === 'row' && r.cells[1] === '')).toBe(true);
  });
  it('keeps bold on both sides of a cut', () => {
    const parts = chunks(`**${'Bold words here. '.repeat(30).trim()}** then plain`, 120);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) expect((part.match(/\*\*/g) ?? []).length % 2).toBe(0);
    expect(parts[1]).toMatch(/^\*\*Bold.*\*\*$/);
    expect(chunks('2 * 3 and `**` stay. '.repeat(10), 60).join(' ')).not.toMatch(/\*\*$/);
  });
  it('keeps numbers, nesting and line breaks', () => {
    expect(blocks({ ...base, body: '1. First\n2. **Second**\n   - inner\n\nLine one\nLine two' })).toEqual([
      { kind: 'point', text: 'First', mark: '1.' }, { kind: 'point', text: '**Second**', mark: '2.' },
      { kind: 'point', text: 'inner', level: 1 }, { kind: 'text', text: 'Line one\nLine two' }]);
  });
});
