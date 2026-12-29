import { useLayoutEffect, useRef } from 'react';
import { Markdown } from '@/components/Markdown';
import type { StageFocus, StageView } from '@/lib/stageTypes';
import { cn } from '@/lib/utils';
import { documentClicks } from './BriefView';
import { Inline } from './Inline';
import { PhotoGrid } from './Photos';

/** Text sizes in pixels of a 1920x1080 screen, largest first. */
const SIZES = [84, 76, 68, 60, 54, 48, 44, 40, 36, 33, 30];
/** Then two columns, which waste less of a wide screen on long bullets. Longer than that scrolls at the last single-column size. */
const COLUMN_SIZES = [33, 30, 28, 26];
/** Where the page scrolls as a whole (below Tailwind's lg) there is nothing to fit. */
const SMALL_SCREEN_SIZE = 36;

/** Sets the largest text at which everything fits, so a short card fills the TV and a long one stays whole. */
function useFittedText(content: string, wide: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const set = (size: number, columns = false) => { box.toggleAttribute('data-columns', columns); box.style.fontSize = `calc(var(--spacing) * ${size / 4})`; };
    const fit = () => {
      if (!window.matchMedia('(min-width: 64rem)').matches) { set(SMALL_SCREEN_SIZE); return; }
      const fits = () => box.scrollHeight <= box.clientHeight + 1 && box.scrollWidth <= box.clientWidth + 1;
      for (const size of SIZES) { set(size); if (fits()) return; }
      if (wide) for (const size of COLUMN_SIZES) { set(size, true); if (fits()) return; }
      set(SIZES.at(-1)!);
    };
    fit();
    box.scrollTop = 0;
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    // Markdown can finish drawing after this effect.
    if (box.firstElementChild) observer.observe(box.firstElementChild);
    return () => observer.disconnect();
  }, [content, wide]);
  return ref;
}

const openLink = documentClicks([], () => undefined);

/** Only what James sent for this card, sized for the other side of the room. */
export function FocusView({ focus, activity, reconnecting }: { focus: StageFocus; activity: StageView['live_activity']; reconnecting: boolean }) {
  const { title, section_label, status, open_decision, body, images } = focus;
  const text = Boolean(status || open_decision || body);
  // By value: the page reads the same card again every 30 seconds.
  const box = useFittedText(JSON.stringify([title, status, open_decision, body, images.length]), images.length === 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-8 px-6 py-6 max-lg:overflow-y-auto lg:px-20 lg:py-14">
      {(title || section_label) && (
        <header className="flex shrink-0 items-start justify-between gap-12 max-lg:flex-col-reverse max-lg:gap-3">
          {title && <h1 className={cn('min-w-0 font-semibold tracking-tight text-balance', title.length <= 70 ? 'text-5xl' : 'text-4xl')}>{title}</h1>}
          {section_label && <p className="ml-auto shrink-0 pt-2 text-3xl font-medium text-muted-foreground tabular-nums max-lg:ml-0 max-lg:pt-0">{section_label}</p>}
        </header>
      )}
      <div className={cn('grid grid-cols-1 gap-12 lg:min-h-0 lg:flex-1 lg:grid-rows-1', text && images.length > 0 && 'lg:grid-cols-[11fr_9fr]')}>
        {text && (
          <div ref={box} tabIndex={0} role="group" aria-label={title ?? 'Card'} className="group/fit min-w-0 leading-snug outline-none focus-visible:ring-3 focus-visible:ring-ring lg:min-h-0 lg:overflow-y-auto">
            <div className="flex flex-col gap-[0.7em]">
              {status && <p className="text-pretty text-muted-foreground"><Inline text={status} /></p>}
              {open_decision && <p className="rounded-2xl bg-amber-400 px-[0.7em] py-[0.45em] font-semibold tracking-tight text-pretty text-black"><Inline text={open_decision} /></p>}
              {body && (
                <div {...openLink} className="group-data-columns/fit:columns-2 group-data-columns/fit:gap-[2em] group-data-columns/fit:[&_:is(ul,ol)]:my-0! group-data-columns/fit:[&_li]:mt-0! [&_li]:break-inside-avoid [&_.prose-assistant]:font-sans! [&_.prose-assistant]:text-[1em]! [&_.prose-assistant]:leading-snug!">
                  <Markdown markdown={body} />
                </div>
              )}
            </div>
          </div>
        )}
        {images.length > 0 && <div className="min-w-0 lg:min-h-0 lg:overflow-y-auto"><PhotoGrid images={images} wide={!text} /></div>}
      </div>
      {(activity || reconnecting) && (
        <p role="status" className="shrink-0 text-xl text-muted-foreground">{[activity?.text, reconnecting && 'Reconnecting'].filter(Boolean).join(' · ')}</p>
      )}
    </div>
  );
}
