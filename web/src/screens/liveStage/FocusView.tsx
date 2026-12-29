import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { StageFocus, StageView } from '@/lib/stageTypes';
import { blocks, paginate, type Block, type Page } from './slides';
import './presentation.css';

function Words({ text }: { text: string }) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).map((s, i) =>
    s.startsWith('**') && s.endsWith('**') ? <strong key={i}>{s.slice(2, -2)}</strong> :
    s.startsWith('*') && s.endsWith('*') ? <em key={i}>{s.slice(1, -1)}</em> : <Fragment key={i}>{s}</Fragment>);
}

function Piece({ block }: { block: Block }) {
  switch (block.kind) {
    case 'pair': return <div className="talk-pair">{[block.left, block.right].map((s, i) =>
      <div key={i}><span>Option {i ? 'B' : 'A'}</span><Words text={s} /></div>)}</div>;
    case 'row': return <div className="talk-row" data-head={block.header}>
      {block.cells.map((cell, i) => <div key={i}><Words text={cell} /></div>)}
    </div>;
    case 'photo': {
      const { caption, src, price } = block.image;
      return <figure>
        {src ? <img src={src} referrerPolicy="no-referrer" alt={caption || 'Presentation image'} /> : <p>Image unavailable</p>}
        {(caption || price) && <figcaption>{[caption, price].filter(Boolean).join(' · ')}</figcaption>}
      </figure>;
    }
    case 'point': return <p><span><Words text={block.text} /></span></p>;
    case 'quote': return <blockquote><Words text={block.text} /></blockquote>;
    default: return <p><Words text={block.text} /></p>;
  }
}

const sizes = [76, 68, 60, 54, 48, 44, 40];
function measure(box: HTMLElement, items: Block[]): Page[] {
  const nodes = Array.from(box.querySelectorAll<HTMLElement>('.talk-ruler > [data-piece]'));
  const available = box.clientHeight - 2;
  const font = (size: number) => { box.style.fontSize = `calc(var(--u) * ${size})`; };
  // Paginate at a comfortable reading size first, then enlarge sparse pages.
  font(54);
  const pages = paginate(items, nodes.map(el => el.getBoundingClientRect().height), available, 54);
  // Fit each page independently. Exceptional tall blocks may need a smaller
  // size, e.g. an unbroken word in a multi-line comparison on a short display.
  const unresolved = new Set(pages.filter(page => items[page.indices[0]!]!.kind !== 'photo'));
  for (const size of [...sizes, 36, 32, 28, 24, 20, 16]) {
    if (!unresolved.size) break;
    font(size);
    for (const page of unresolved) {
      page.size = size;
      if (page.indices.reduce((sum, i) => sum + nodes[i]!.getBoundingClientRect().height, 0) <= available) unresolved.delete(page);
    }
  }
  return pages;
}

type Props = { focus: StageFocus; activity: StageView['live_activity']; reconnecting: boolean };
export function FocusView({ focus, activity, reconnecting }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [pages, setPages] = useState<Page[]>([]);
  const [narrow, setNarrow] = useState(false);
  const items = useMemo(() => blocks(focus, narrow), [focus, narrow]);
  const page = pages[index] ?? pages[0];
  const content = JSON.stringify(focus);
  useLayoutEffect(() => {
    const el = box.current!;
    let alive = true;
    const fit = () => {
      if (!alive) return;
      const portrait = window.matchMedia('(orientation: portrait)').matches;
      if (narrow !== portrait) { setPages([]); setNarrow(portrait); return; }
      const title = el.parentElement!.querySelector('h1');
      if (title) {
        const maxHeight = el.parentElement!.clientHeight * .27;
        for (const n of [106, 92, 78, 66, 56, 46, 40, 32, 26]) {
          title.style.fontSize = `calc(var(--u) * ${n})`;
          if (title.offsetHeight <= maxHeight) break;
        }
      }
      if (!items.length || !el.clientHeight) return;
      const next = measure(el, items);
      setPages(next);
      setIndex(i => Math.min(i, Math.max(0, next.length - 1)));
    };
    fit();
    const observer = new ResizeObserver(fit);
    window.addEventListener('resize', fit);
    observer.observe(el);
    void document.fonts.ready.then(fit);
    return () => { alive = false; observer.disconnect(); window.removeEventListener('resize', fit); };
  }, [content, narrow, activity?.text, reconnecting]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.target instanceof HTMLButtonElement && e.key === ' ') return;
      if (['ArrowRight', 'PageDown', ' '].includes(e.key)) setIndex(i => Math.min(pages.length - 1, i + 1));
      else if (['ArrowLeft', 'PageUp'].includes(e.key)) setIndex(i => Math.max(0, i - 1));
      else return;
      e.preventDefault();
    };
    if (pages.length > 1) document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [pages.length]);
  return <main className="talk" data-layout={focus.layout} data-only={!items.length}>
    <header>
      {focus.section_label && <div className="talk-label">{focus.section_label}</div>}
      {focus.title && <h1>{focus.title}</h1>}
    </header>
    <div className="talk-body" ref={box}>
      <div className="talk-ruler" aria-hidden="true">
        {items.map((block, i) => <div key={i} data-piece={block.kind}>{block.kind !== 'photo' && <Piece block={block} />}</div>)}
      </div>
      <div className="talk-page" key={index} style={{ fontSize: `calc(var(--u) * ${page?.size ?? 54})` }}>
        {(page?.indices ?? items.map((_, i) => i).slice(0, 12)).map(i => <div key={i} data-piece={items[i]!.kind}><Piece block={items[i]!} /></div>)}
      </div>
    </div>
    <footer>
      <span role="status">{reconnecting ? 'Reconnecting' : activity?.text}</span>
      {pages.length > 1 && <nav aria-label="Presentation pages">
        <button disabled={!index} aria-label="Previous page" onClick={() => setIndex(i => i - 1)}>←</button>
        <span aria-live="polite">{index + 1} / {pages.length}</span>
        <button disabled={index >= pages.length - 1} aria-label="Next page" onClick={() => setIndex(i => i + 1)}>→</button>
      </nav>}
    </footer>
  </main>;
}
