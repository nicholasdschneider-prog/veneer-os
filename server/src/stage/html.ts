import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';

/**
 * Convert an inert fragment to presentation text before saving it. No DOM,
 * attributes, URLs, styles or element names from the input are passed through.
 * The display only renders text and its own fixed React elements.
 */
export function presentationText(html: string): string {
  type Node = DefaultTreeAdapterMap['childNode'];
  const children = (nodes: Node[], depth: number): string => nodes.map(n => walk(n, depth + 1)).join('');
  /** Markers must touch the words, and end with the paragraph. */
  const emphasis = (mark: string, text: string) => text.split(/(\n{2,})/).map((part) => part.replace(/^(\s*)([\s\S]*?\S)(\s*)$/, `$1${mark}$2${mark}$3`)).join('');
  function walk(node: Node, depth: number): string {
    if (depth > 64) return '';
    if ('value' in node) return node.value.replace(/\s+/g, ' ');
    if (!('tagName' in node)) return '';
    const content = () => children(node.childNodes, depth);
    switch (node.tagName) {
      case 'strong': case 'b': return emphasis('**', content());
      case 'em': case 'i': return emphasis('*', content());
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return '\n\n## ' + content().trim() + '\n\n';
      case 'li': return '\n- ' + content().trim();
      case 'blockquote': return '\n\n> ' + content().trim().replace(/\n+/g, '\n> ') + '\n\n';
      case 'hr': return '\n\n---\n\n';
      case 'br': return '\n';
      case 'section': case 'article': case 'main': case 'header': case 'footer':
      case 'ul': case 'ol': case 'p': case 'div': return '\n\n' + content().trim() + '\n\n';
      case 'span': case 'small': case 'a': case 'mark': case 'code': case 'cite':
      case 'thead': case 'tbody': case 'tfoot': return content();
      case 'td': case 'th': return '| ' + content().trim().replace(/\s*\n\s*/g, '<br>').replace(/\s+/g, ' ').replaceAll('|', '｜') + ' ';
      case 'tr': return content().trim() + ' |\n';
      case 'table': {
        const [head, ...rows] = content().trim().split('\n').map(s => s.trim());
        if (!head) return '';
        return '\n\n' + [head, '|---'.repeat(Math.max(1, head.split('|').length - 2)) + '|', ...rows].join('\n') + '\n\n';
      }
      default: return '';
    }
  }
  return children(parseFragment(html).childNodes, 0).replace(/\n[ \t]+(?=\n)/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
