import { Lexer, type Token, type Tokens } from 'marked';
import type { StageTable } from './contract.js';

/** What the stage takes out of a document or a reply. */
export interface Parsed {
  tables: StageTable[];
  catches: string[];
  images: { url: string; alt: string | null }[];
}

export const MAX_COLUMNS = 12;
export const MAX_ROWS = 100;
const CATCHES = /\b(?:catches|the catch|open\s+(?:items?|questions?)|findings?|chang(?:e|es|ed|ing)\s+the\s+pitch|risks?|gaps)\b/i;
const LEAD_IN = /^\s*(?:\*\*|__)(.{1,200}?)(?:\*\*|__)/;
const IMAGE = /!\[([^\]\n]{0,300})\]\(\s*(?:<([^>\n]{1,4096})>|((?:[^()\n]|\([^()\n]*\)){1,4096}?))(?:\s+"[^"\n]*")?\s*\)/g;
const SUPPLIER_WORDS = [/\bsupplier/i, /\bfactor(?:y|ies)\b/i, /\bpric(?:e|es|ing)\b/i, /\bfob\b/i, /\bmoq\b/i, /\bmaterials?\b/i, /\bcert/i, /\bnotes?\b/i, /\bmodels?\b/i, /\bfit(?:s|ment)?\b/i];

/** Text the parser cannot take, such as thousands of nested quotes, is still shown; nothing is taken from it. */
export function parseMarkdown(markdown: string): Parsed {
  try { return parseBlocks(markdown); } catch { return { tables: [], catches: [], images: [] }; }
}

/** Blocks only: inline text stays markdown, and a long document costs far less than a full parse. */
function parseBlocks(markdown: string): Parsed {
  const out: Parsed = { tables: [], catches: [], images: [] };
  const top = new Lexer().blockTokens(markdown.replace(/\r\n?/g, '\n'), []);

  const walk = (tokens: Token[]) => {
    for (const token of tokens) {
      if (token.type === 'list') { for (const item of (token as Tokens.List).items) walk(item.tokens); continue; }
      if (token.type === 'blockquote') { walk((token as Tokens.Blockquote).tokens); continue; }
      if (token.type === 'code') continue;
      if (token.type === 'table') {
        const table = token as Tokens.Table;
        const cells = (row: Tokens.TableCell[]) => row.slice(0, MAX_COLUMNS).map((c) => c.text.trim().slice(0, 2_000));
        out.tables.push({ columns: cells(table.header), rows: table.rows.slice(0, MAX_ROWS).map(cells) });
      }
      for (const m of token.raw.matchAll(IMAGE)) out.images.push({ url: (m[2] ?? m[3])!.trim(), alt: m[1]!.trim() || null });
    }
  };
  walk(top);

  // A heading covers everything below it; a bold line covers only the list right after it.
  let section = 0;
  let lead = false;
  for (const token of top) {
    if (token.type === 'space') continue;
    if (token.type === 'heading') {
      const { depth, text } = token as Tokens.Heading;
      if (!section || depth <= section) section = CATCHES.test(text) ? depth : 0;
      lead = false;
    } else if (token.type === 'list') {
      if (section || lead) {
        for (const item of (token as Tokens.List).items) {
          const first = item.tokens.find((t) => t.type === 'text' || t.type === 'paragraph') as Tokens.Text | undefined;
          const text = first?.text.replace(/\s+/g, ' ').trim().slice(0, 1_000);
          if (text && !item.checked) out.catches.push(text);
        }
      }
      lead = false;
    } else {
      const last = token.type === 'paragraph' ? (token as Tokens.Paragraph).text.trim().split('\n').at(-1)! : '';
      lead = CATCHES.test(LEAD_IN.exec(last)?.[1] ?? '');
    }
  }
  return out;
}

/** The table that looks most like a supplier comparison, or null when none does. */
export function bestTable(tables: StageTable[]): StageTable | null {
  let best: { table: StageTable; hits: number } | null = null;
  for (const table of tables) {
    const hits = SUPPLIER_WORDS.filter((word) => table.columns.some((c) => word.test(c))).length;
    if (hits >= 2 && (!best || hits > best.hits || (hits === best.hits && table.rows.length > best.table.rows.length))) best = { table, hits };
  }
  return best?.table ?? null;
}

const LINKS = [
  /\]\(<?([^()<>\n]{1,1000}\.(?:md|markdown))(?:[:#][^)>\n]{0,40})?>?\)/gi,
  /`([^`\n]{1,1000}\.(?:md|markdown))(?::\d+)?`/gi,
  /(?:^|[\s("'*])((?:~?\/|[\w.-]{1,200}\/)[^\s()"'`<>|*]{1,600}\.(?:md|markdown))\b/gim,
];
/** Paths of markdown files a message names, in the order it names them. */
export function documentLinks(text: string): string[] {
  const found = LINKS.flatMap((re) => [...text.matchAll(re)].map((m) => ({ at: m.index + m[0].indexOf(m[1]!), link: m[1]!.trim().replace(/^file:\/\//, '') })));
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.link))];
}
