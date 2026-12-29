import { Fragment, type ReactNode } from 'react';
import { webHref } from '@/lib/stage';

// Escape | code | link or image | bold | bold | strike | italic | italic | line break | bare address
const TOKEN = /\\([\\`*_{}[\]()#+.!|$~<>-])|(`+)([\s\S]+?)\2(?!`)|(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))*)>?(?:\s+"[^"]*")?\s*\)|\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*|(?<!\w)__(?=\S)([\s\S]+?)(?<=\S)__(?!\w)|~~(?=\S)([\s\S]+?)(?<=\S)~~|\*(?=\S)([^*]+?)(?<=\S)\*|(?<!\w)_(?=\S)([^_]+?)(?<=\S)_(?!\w)|(<br\s*\/?>|\n)|(https?:\/\/[^\s<>()[\]|]*[^\s<>()[\]|.,;:!?'"*_])/gi;

function WebLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="underline decoration-foreground/40 underline-offset-4 hover:decoration-foreground">{children}</a>;
}

function parse(text: string, inLink: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  let from = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > from) out.push(text.slice(from, m.index));
    from = m.index + m[0].length;
    const [whole, escaped, , code, image, label, target, bold1, bold2, strike, italic1, italic2, lineBreak, bare] = m;
    const bold = bold1 ?? bold2;
    const italic = italic1 ?? italic2;
    let node: ReactNode = whole;
    if (escaped !== undefined) node = escaped;
    else if (code !== undefined) node = <code>{code.trim()}</code>;
    else if (label !== undefined) {
      const href = image || inLink ? null : webHref(target ?? '');
      const words = image ? label : parse(label, true);
      node = href ? <WebLink href={href}>{words}</WebLink> : words;
    } else if (bold !== undefined) node = <strong className="font-semibold">{parse(bold, inLink)}</strong>;
    else if (strike !== undefined) node = <del>{parse(strike, inLink)}</del>;
    else if (italic !== undefined) node = <em>{parse(italic, inLink)}</em>;
    else if (lineBreak !== undefined) node = <br />;
    else if (bare !== undefined) {
      const href = inLink ? null : webHref(bare);
      // The whole address is unreadable in a cell; the site is what matters.
      if (href) node = <WebLink href={href}>{new URL(href).hostname.replace(/^www\./, '')}</WebLink>;
    }
    out.push(<Fragment key={m.index}>{node}</Fragment>);
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/** Bold markers that match nothing are a typing slip; on a slide they are only noise. */
function withoutStars(nodes: ReactNode[]): ReactNode[] {
  return nodes.map((node) => (typeof node === 'string' ? node.replace(/\*{2,}/g, '') : node));
}

/** Markdown inside a line as plain elements. HTML stays text, and only web links are links; `plain` has no links at all. */
export function Inline({ text, plain = false }: { text: string; plain?: boolean }) {
  // "**Price: **" is not bold by the rules, but it is what was meant.
  if (plain) return <>{withoutStars(parse(text.replace(/\*\*([^\S\n]*)((?:(?!\*\*)[\s\S])*?\S)([^\S\n]*)\*\*/g, '$1**$2**$3'), true))}</>;
  return <>{parse(text, false)}</>;
}
