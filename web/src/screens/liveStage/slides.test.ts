import { describe, expect, it } from 'vitest';
import type { StageFocus } from '@/lib/stageTypes';
import { blocks, chunks, paginate } from './slides';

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
  it('turns wide records into labeled points', () => {
    const parts = blocks({ ...base, table: { columns: ['Name', 'Details'], rows: [['Dock', 'Detail '.repeat(50)]] } });
    expect(parts[0]).toEqual({ kind: 'text', text: '**Name** Dock' });
    expect(parts.some(p => p.kind === 'row')).toBe(false);
  });
});
