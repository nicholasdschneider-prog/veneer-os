import { Lexer, type Tokens } from 'marked';
import type { StageFocus, StageImage, StageTable } from '@/lib/stageTypes';

type Kind = 'point' | 'heading' | 'text' | 'decision' | 'quote' | 'note' | 'break';
export type Block =
  /** A point can have a number instead of a dot, and be nested. */
  | { kind: Kind; text: string; mark?: string; level?: number }
  | { kind: 'pair'; left: string; right: string }
  /** `widths` are the shares of the table's columns. `more`: the next row continues this one. */
  | { kind: 'row'; cells: string[]; header: boolean; widths: number[]; more?: boolean }
  | { kind: 'photo'; image: StageImage };

const MARKER = /\\.|`+|\*\*|~~|\*/g;

/** Bold that runs over a cut is closed before it and opened again after it, so both halves stay bold. */
function balance(parts: string[]): string[] {
  let open: string[] = [];
  return parts.map((part) => {
    const lead = open.join('');
    for (const m of part.matchAll(MARKER)) {
      const mark = m[0];
      if (mark.startsWith('\\') || mark.startsWith('`')) continue;
      const before = part[m.index - 1] ?? ' ';
      const after = part[m.index + mark.length] ?? ' ';
      if (open.includes(mark)) { if (/\S/.test(before)) open = open.filter((x) => x !== mark); }
      else if (/\S/.test(after)) open = [...open, mark];
    }
    return lead + part.trim() + [...open].reverse().join('');
  });
}

/** Prefer whole lines, then complete sentences. A single huge line must also have page boundaries. */
export function chunks(input: string, limit = 260): string[] {
  const parts = [];
  let rest = input.trim();
  while (rest.length > limit) {
    const part = rest.slice(0, limit);
    const line = part.lastIndexOf('\n');
    const stop = Math.max(part.lastIndexOf('. '), part.lastIndexOf('? '), part.lastIndexOf('! '));
    let end = line > limit / 3 ? line : stop > limit / 2 ? stop + 1 : part.lastIndexOf(' ');
    if (end < limit / 3) end = limit;
    if (/[\uD800-\uDBFF]/.test(part[end - 1]!)) end--;
    // Not between the two stars of a bold marker.
    if (rest[end - 1] === '*' && rest[end] === '*' && rest[end - 2] !== '*') end--;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest) parts.push(rest);
  return balance(parts);
}

/** Links are never followed on the TV, so only their words stay. A line break stays a line break. */
const clean = (text?: string | null) => (text ?? '')
  .replace(/!?\[([^[\]]*)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*(?:\s+"[^"]*")?\)/g, '$1')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/?(?:b|strong)>/gi, '**').replace(/<\/?(?:i|em)>/gi, '*')
  .replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
/** Lists and headings inside a cell or an option, as lines of text. */
const cellText = (text?: string | null) => clean(text)
  .replace(/^[-*+•] +/gm, '• ')
  .replace(/^#{1,6} +(.+)$/gm, (_, words: string) => (words.includes('**') ? words : `**${words}**`));
const bare = (text: string) => text.replace(/\*\*|~~|`/g, '');

const LONG_WORD = 24;
const CELL_CHUNK = 500;
/** Characters that fit across the screen at the smallest size, and what the gap between columns takes of them. */
const ACROSS = { wide: 105, narrow: 36 };
const GAP = 3;

/** Shares of the width, or null when the words of so many columns cannot stand side by side at a readable size. */
function columnWidths(rows: string[][], narrow: boolean): number[] | null {
  const columns = rows[0]!.map((_, i) => rows.map((row) => bare(row[i] ?? '')));
  const words = columns.map((cells) => Math.min(LONG_WORD, Math.max(3, ...cells.flatMap((cell) => cell.split(/\s+/).map((word) => word.length)))));
  if (words.reduce((sum, n) => sum + n + GAP, 0) > (narrow ? ACROSS.narrow : ACROSS.wide)) return null;
  // Long text gets more room, but far from in proportion: a price must not be squeezed by a note.
  const shares = columns.map((cells, i) => Math.max(words[i]!, Math.sqrt(Math.max(...cells.map((cell) => cell.length))) * 2.2));
  return Math.max(...shares) < Math.min(...shares) * 1.6 ? shares.map(() => 1) : shares.map((n) => Math.round(n * 10) / 10);
}

export function blocks(focus: StageFocus, narrow = false): Block[] {
  const result: Block[] = [];
  const limit = narrow ? 160 : 320;
  const add = (kind: Kind, text?: string | null, more: { mark?: string; level?: number } = {}) => {
    chunks(clean(text), limit).forEach((part, i) => result.push({ kind, text: part, ...more, ...(i && more.mark ? { mark: '' } : {}) }));
  };
  const table = ({ columns, rows }: StageTable) => {
    const head = columns.map(cellText);
    const body = rows.map((row) => columns.map((_, i) => cellText(row[i])));
    const widths = columnWidths([head, ...body], narrow);
    if (!widths) {
      // Too many columns for this screen: each row becomes a heading with labeled lines.
      for (const row of body) {
        add('heading', row[0]);
        row.slice(1).forEach((cell, i) => { if (cell) add('text', head[i + 1] ? `**${bare(head[i + 1]!)}** ${cell}` : cell); });
      }
      return;
    }
    if (head.some(Boolean)) result.push({ kind: 'row', cells: head, header: true, widths });
    for (const row of body) {
      // Only a cell of many lines is cut, so that it can go on on the next page, still in its column.
      const parts = row.map((cell) => chunks(cell, CELL_CHUNK));
      const count = Math.max(1, ...parts.map((p) => p.length));
      for (let n = 0; n < count; n++) {
        result.push({ kind: 'row', cells: parts.map((p) => p[n] ?? ''), header: false, widths, ...(n < count - 1 ? { more: true } : {}) });
      }
    }
  };
  const list = (token: Tokens.List, level: number) => {
    token.items.forEach((item, i) => {
      const mark = token.ordered ? `${Number(token.start || 1) + i}.` : undefined;
      const nested = item.tokens.filter((t): t is Tokens.List => t.type === 'list');
      const own = nested.length ? item.tokens.filter((t) => t.type !== 'list').map((t) => ('text' in t ? String(t.text) : '')).join('\n') : item.text;
      add('point', own, { ...(mark ? { mark } : {}), ...(level ? { level } : {}) });
      nested.forEach((t) => list(t, level + 1));
    });
  };
  const { layout, body, images } = focus;
  const photos = () => images.forEach(image => result.push({ kind: 'photo', image }));
  if (layout === 'image') photos();
  add('decision', focus.open_decision);
  let source = body ?? '';
  if (layout === 'side-by-side' && source) {
    const sections = source.split(/\n\s*---+\s*\n/);
    const sides = sections.length === 2 ? sections : source.split(/\n+/).filter(s => s.trim());
    if (sides.length === 2 && !sides.some((s) => /^\s*\|.*\|\s*$/m.test(s))) {
      const [left, right] = sides.map((s) => cellText(s).replace(/\n{2,}/g, '\n'));
      if (left && right && !narrow && Math.max(left.length, right.length) <= 900) {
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
    else if (token.type === 'list') list(token as Tokens.List, 0);
    else if (token.type === 'table') {
      const { header, rows } = token as Tokens.Table;
      table({ columns: header.map(c => c.text), rows: rows.map(row => row.map(c => c.text)) });
    } else if (token.type === 'heading') add('heading', token.text);
    else if ('text' in token && token.type !== 'html') {
      if (layout === 'bullets') balance(clean(token.text).split('\n')).forEach((s: string) => add('point', s));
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

/** Text sizes in pixels of a 1920x1080 screen, largest first. */
const SIZES = [76, 68, 60, 54, 48, 44, 40, 36, 32, 28];
/** Only for one block that is taller than a whole page. */
const LAST_RESORT = [24, 20, 16];
/** Pages of content that needs several are filled at this size, then each is enlarged. */
const PAGED_SIZE = 40;

export interface Measured { heights: number[]; /** False where a word would be cut in two. */ whole: boolean[] }

/**
 * Everything between two manual breaks goes on one page, at the largest size
 * that fits. Only when it does not fit at `smallest` is it split.
 */
export function fitPages(items: Block[], measure: (size: number) => Measured, available: number, smallest: number): Page[] {
  const memo = new Map<number, Measured>();
  const at = (size: number) => memo.get(size) ?? memo.set(size, measure(size)).get(size)!;
  const fits = (indices: number[], size: number, words = true) => {
    const { heights, whole } = at(size);
    return indices.reduce((sum, i) => sum + heights[i]!, 0) <= available && (!words || indices.every((i) => whole[i]));
  };
  const readable = SIZES.filter((size) => size >= smallest);
  const best = (indices: number[], sizes: number[]) => sizes.find((size) => fits(indices, size)) ?? [...sizes].reverse().find((size) => fits(indices, size, false));
  const pages: Page[] = [];
  let run: number[] = [];
  const flush = () => {
    if (!run.length) return;
    const size = best(run, readable);
    if (size) pages.push({ indices: run, size });
    else {
      const from = run;
      const paged = Math.max(PAGED_SIZE, smallest);
      for (const page of paginate(from.map((i) => items[i]!), from.map((i) => at(paged).heights[i]!), available, paged)) {
        const indices = page.indices.map((i) => from[i]!);
        const sizes = [...SIZES, ...LAST_RESORT];
        pages.push({ indices, size: best(indices, sizes) ?? sizes.at(-1)! });
      }
    }
    run = [];
  };
  items.forEach((block, i) => {
    if (block.kind === 'break') flush();
    else if (block.kind === 'photo') { flush(); pages.push({ indices: [i], size: 54 }); }
    else run.push(i);
  });
  flush();
  return pages;
}
