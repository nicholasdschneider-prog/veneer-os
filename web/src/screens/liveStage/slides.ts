import { Lexer, type Tokens } from 'marked';
import type { StageFocus, StageImage, StageTable } from '@/lib/stageTypes';

type Kind = 'point' | 'heading' | 'text' | 'decision' | 'quote' | 'note' | 'break';
export type Block =
  | { kind: Kind; text: string }
  | { kind: 'pair'; left: string; right: string }
  | { kind: 'row'; cells: string[]; header: boolean }
  | { kind: 'photo'; image: StageImage };

/** Prefer complete sentences. A single huge line must also have page boundaries. */
export function chunks(input: string, limit = 260): string[] {
  const parts = [];
  let rest = input.trim();
  while (rest.length > limit) {
    const part = rest.slice(0, limit);
    const stop = Math.max(part.lastIndexOf('. '), part.lastIndexOf('? '), part.lastIndexOf('! '));
    let end = stop > limit / 2 ? stop + 1 : part.lastIndexOf(' ');
    if (end < limit / 3) end = limit;
    if (/[\uD800-\uDBFF]/.test(part[end - 1]!)) end--;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function blocks(focus: StageFocus, narrow = false): Block[] {
  const result: Block[] = [];
  const limit = narrow ? 105 : 240;
  const add = (kind: Kind, text?: string | null) => {
    for (const part of chunks((text ?? '').replace(/\s+/g, ' '), limit)) result.push({ kind, text: part });
  };
  const table = ({ columns, rows }: StageTable) => {
    // Wide or verbose records read better as labeled lines than shrunken cells.
    if (rows.length && (columns.length > (narrow ? 3 : 5) || [columns, ...rows].some(row => row.some(c => c.length > (narrow ? 24 : 70))))) {
      for (const row of rows) {
        columns.forEach((label, i) => add('text', '**' + label + '**  ' + (row[i] ?? '')));
        result.push({ kind: 'break', text: '' });
      }
      return;
    }
    result.push({ kind: 'row', cells: columns, header: true });
    for (const cells of rows) result.push({ kind: 'row', cells, header: false });
  };
  const { layout, body, images } = focus;
  const photos = () => images.forEach(image => result.push({ kind: 'photo', image }));
  if (layout === 'image') photos();
  add('decision', focus.open_decision);
  let source = body ?? '';
  if (layout === 'side-by-side' && source) {
    const sections = source.split(/\n\s*---+\s*\n/);
    const sides = sections.length === 2 ? sections : source.split(/\n+/).filter(s => s.trim());
    if (sides.length === 2) {
      const [left, right] = sides.map(s => s.replace(/^\s*(?:#+|[-*])\s+/gm, '').replace(/\s+/g, ' ').trim());
      if (left && right && !narrow && Math.max(left.length, right.length) <= 150) {
        result.push({ kind: 'pair', left, right });
      } else {
        add('heading', 'Option A');
        add('text', left);
        add('heading', 'Option B');
        add('text', right);
      }
      source = '';
    }
  }
  // Lex structure only. No HTML renderer, link targets or embedded media.
  for (const token of Lexer.lex(source)) {
    if (token.type === 'hr') result.push({ kind: 'break', text: '' });
    else if (token.type === 'list') {
      for (const item of token.items) add('point', item.text);
    } else if (token.type === 'table') {
      const { header, rows } = token as Tokens.Table;
      table({ columns: header.map(c => c.text), rows: rows.map(row => row.map(c => c.text)) });
    } else if (token.type === 'heading') add('heading', token.text);
    else if ('text' in token && token.type !== 'html') {
      if (layout === 'bullets') token.text.split('\n').forEach((s: string) => add('point', s));
      else add(token.type === 'blockquote' || layout === 'quote' ? 'quote' : 'text', token.text);
    }
  }
  if (focus.table) table(focus.table);
  add('note', focus.status);
  if (layout !== 'image') photos();
  return result;
}

export interface Page { indices: number[]; size: number }

/** Measurements come from the same nodes and fonts that will be on screen. */
export function paginate(items: Block[], heights: number[], available: number, size: number): Page[] {
  const pages: Page[] = [];
  let indices: number[] = [];
  let total = 0;
  let header = -1;
  function flush() {
    if (indices.length) pages.push({ indices, size });
    indices = [];
    total = 0;
  }
  function put(i: number) {
    indices.push(i);
    total += heights[i]!;
  }
  items.forEach((block, i) => {
    if (block.kind === 'break') { flush(); return; }
    if (block.kind === 'photo') {
      flush();
      pages.push({ indices: [i], size });
      return;
    }
    if (block.kind !== 'row') header = -1;
    const lead = block.kind === 'heading' || (block.kind === 'row' && block.header);
    const need = heights[i]! + (lead ? heights[i + 1] ?? 0 : 0);
    if (total + need > available) {
      flush();
      if (header >= 0 && !lead && heights[header]! + need <= available) put(header);
    }
    if (block.kind === 'row' && block.header) header = i;
    put(i);
  });
  flush();
  return pages;
}
