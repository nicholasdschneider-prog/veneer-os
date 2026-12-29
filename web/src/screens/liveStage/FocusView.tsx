import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { StageFocus, StageView } from '@/lib/stageTypes';
import { Inline } from './Inline';
import { blocks, fitPages, type Block, type Page } from './slides';
import './presentation.css';

const Words = ({ text }: { text: string }) => <Inline text={text} plain />;

/** An option that already says which one it is. */
const labeled = /^\W*(?:option\b|[ab12][:.)])/i;

function Piece({ block }: { block: Block }) {
  switch (block.kind) {
    case 'pair': return <div className="talk-pair" data-long={Math.max(block.left.length, block.right.length) > 150}>{[block.left, block.right].map((s, i) =>
      <div key={i}>{!labeled.test(s) && <span>Option {i ? 'B' : 'A'}</span>}<Words text={s} /></div>)}</div>;
    case 'row': return <div className="talk-row" data-head={block.header} data-few={block.cells.length <= 3} data-more={block.more}
      style={{ gridTemplateColumns: block.widths.map((n) => `minmax(0, ${n}fr)`).join(' ') }}>
      {block.cells.map((cell, i) => <div key={i} data-long-word={/\S{25}/.test(cell)}><Words text={cell} /></div>)}
    </div>;
    case 'photo': {
      const { caption, src, price } = block.image;
      return <figure>
        {src ? <img src={src} referrerPolicy="no-referrer" alt={caption || 'Presentation image'} /> : <p>Image unavailable</p>}
        {(caption || price) && <figcaption><Words text={[caption, price].filter(Boolean).join(' · ')} /></figcaption>}
      </figure>;
    }
    case 'point': return <p data-mark={block.mark} style={block.level ? { marginLeft: `${block.level}em` } : undefined}><span><Words text={block.text} /></span></p>;
    case 'quote': return <blockquote><Words text={block.text} /></blockquote>;
    default: return <p><Words text={block.text} /></p>;
  }
}

function measure(box: HTMLElement, items: Block[], narrow: boolean): Page[] {
  const nodes = Array.from(box.querySelectorAll<HTMLElement>('.talk-ruler > [data-piece]'));
  return fitPages(items, (size) => {
    box.style.fontSize = `calc(var(--u) * ${size})`;
    return {
      heights: nodes.map((el) => el.getBoundingClientRect().height),
      whole: nodes.map((el) => el.dataset.piece !== 'row' || Array.from(el.querySelectorAll('.talk-row > div')).every((cell) => cell.scrollWidth <= cell.clientWidth + 1)),
    };
  }, box.clientHeight - 2, narrow ? 40 : 28);
}

type Props = { focus: StageFocus; activity: StageView['live_activity']; reconnecting: boolean; onPage?: (page: number, pages: number) => void };
export function FocusView({ focus, activity, reconnecting, onPage }: Props) {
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
      let next = measure(el, items, narrow);
      // A full slide needs the height more than its title does.
      if (title && next.some((p) => p.size < 48) && parseFloat(getComputedStyle(title).fontSize) > el.parentElement!.clientHeight * .062) {
        title.style.fontSize = 'calc(var(--u) * 66)';
        next = measure(el, items, narrow);
      }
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
  // Zero until the text is fitted; a slide with only a title has one page.
  const count = items.length ? pages.length : 1;
  useEffect(() => { if (count) onPage?.(index + 1, count); }, [index, count, onPage]);
  // The page, page count and size are read by server/src/stage/capture.ts.
  return <main className="talk" data-layout={focus.layout} data-only={!items.length} data-page={index + 1} data-pages={count || undefined} data-size={page?.size}>
    <header>
      {focus.section_label && <div className="talk-label"><Words text={focus.section_label} /></div>}
      {focus.title && <h1><Words text={focus.title} /></h1>}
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
