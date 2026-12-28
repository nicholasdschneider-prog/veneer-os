import { Fragment, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Pin, PinOff } from 'lucide-react';
import { groupFacts, safeHref, shortDate, type FactGroup } from '@/lib/callHud';
import type { HudCard, HudFact } from '@/lib/callHudTypes';
import { cn } from '@/lib/utils';

const DIFFER = 'text-amber-800 dark:text-amber-300';

/** How many of each kind to show, richest first. The card steps down until everything it shows fits. */
export interface Limits { specs: number; questions: number; decisions: number; notes: number }
const steps = (rows: number[][]): Limits[] => rows.map(([specs = 0, questions = 0, decisions = 0, notes = 0]) => ({ specs, questions, decisions, notes }));
export const LEAD_LIMITS = steps([[6, 3, 2, 2], [5, 3, 1, 1], [5, 2, 1, 0], [4, 2, 0, 0], [3, 2, 0, 0], [3, 1, 0, 0], [2, 1, 0, 0], [1, 1, 0, 0], [0, 0, 0, 0]]);
export const SIDE_LIMITS = steps([[2, 1, 1, 1], [2, 1, 0, 0], [1, 1, 0, 0], [0, 1, 0, 0], [0, 0, 0, 0]]);

/** Nobody can scroll a TV, so a card never holds more than it can show whole. */
function useFit(card: HudCard, levels: number) {
  const ref = useRef<HTMLElement>(null);
  const [level, setLevel] = useState(0);
  const [seen, setSeen] = useState(card);
  if (seen !== card) { setSeen(card); setLevel(0); }
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && el.scrollHeight > el.clientHeight + 1 && level < levels - 1) setLevel(level + 1);
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let size = '';
    const observer = new ResizeObserver(() => {
      const next = `${el.clientWidth}x${el.clientHeight}`;
      if (size && next !== size) setLevel(0);
      size = next;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, level };
}

/** Characters the widest line of a figure needs: one line for a price, two for a short phrase. */
export function figureChars(value: string): number {
  if (value.length <= 9) return Math.max(5, value.length);
  return Math.max(Math.ceil(value.length / 2) + 1, ...value.split(/\s+/).map((word) => word.length));
}

/** A price fills its column, up to the size limit, and never breaks inside the number. */
function Figure({ fact, label, lead }: { fact: HudFact; label: string | null; lead: boolean }) {
  const phrase = fact.value.length > 24;
  return (
    <div className={cn('@container flex min-w-0 flex-col', lead && 'gap-1')}>
      {label && <p className={cn('truncate font-medium', lead ? 'text-lg' : 'text-base')}>{label}</p>}
      <p style={{ '--chars': figureChars(fact.value) } as CSSProperties}
        className={cn('font-semibold tracking-tight tabular-nums',
          phrase ? (lead ? 'line-clamp-3 text-xl' : 'line-clamp-2 text-lg')
            : lead ? 'text-[min(var(--text-5xl),calc(100cqw/(var(--chars)*0.64)))]/[1.15]' : 'text-[min(var(--text-2xl),calc(100cqw/(var(--chars)*0.64)))]/[1.15]')}>{fact.value}</p>
      <p className="truncate text-sm text-muted-foreground">{fact.source.label}</p>
      {fact.source.date && <p className="truncate text-sm text-muted-foreground tabular-nums">{shortDate(fact.source.date)}</p>}
    </div>
  );
}

function Figures({ group, lead }: { group: FactGroup; lead: boolean }) {
  if (group.facts.length === 1) {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <Figure fact={group.facts[0]!} label={group.label} lead={lead} />
        {group.conflict && <p className={cn('text-sm font-medium', DIFFER)}>Another source differs</p>}
      </div>
    );
  }
  return (
    <div className={cn('col-span-2 flex min-w-0 flex-col rounded-xl border-2 border-amber-500', lead ? 'gap-2 px-5 py-4' : 'px-4 py-1.5')}>
      <p className={cn('truncate font-medium', lead ? 'text-lg' : 'text-base')}>{group.label} <span className={DIFFER}>Sources differ</span></p>
      <div className="grid auto-cols-fr grid-flow-col divide-x divide-foreground/15">
        {group.facts.slice(0, 3).map((fact, i) => <div key={i} className="min-w-0 px-4 first:pl-0 last:pr-0"><Figure fact={fact} label={null} lead={lead} /></div>)}
      </div>
    </div>
  );
}

/** One prepared card. `lead` is the newest match, set to be read from across the room. */
export function FactCard({ card, term, lead, alone = false, pinned, canPin, onPin }: { card: HudCard; term: string | null; lead: boolean; /** The only card on screen, so its text can be larger. */ alone?: boolean; pinned: boolean; canPin: boolean; onPin: () => void }) {
  const limits = lead ? LEAD_LIMITS : SIDE_LIMITS;
  const { ref, level } = useFit(card, limits.length);
  const limit = limits[level]!;
  const facts = groupFacts(card);
  // A disagreement takes two of the four places.
  let places = lead ? 4 : 2;
  const figures = facts.figures.filter((g) => (places -= g.facts.length > 1 ? 2 : 1) >= 0);
  const specs = facts.specs.slice(0, limit.specs);
  const questions = facts.questions.slice(0, limit.questions);
  const decisions = facts.decisions.slice(0, limit.decisions);
  const notes = facts.notes.slice(0, limit.notes);
  const count = (groups: FactGroup[]) => groups.reduce((n, g) => n + g.facts.length, 0);
  const hidden = card.facts.length - count(figures) - count(specs) - questions.length - decisions.length - notes.length;
  const PinIcon = pinned ? PinOff : Pin;
  const list = (title: string, items: HudFact[]) => items.length > 0 && (
    <section className="flex flex-col gap-1">
      <h3 className="text-base font-semibold">{title}</h3>
      <ul role="list" className="flex flex-col gap-1">
        {items.map((fact, i) => <li key={i} className="line-clamp-3 text-base text-pretty">{fact.value}</li>)}
      </ul>
    </section>
  );
  return (
    <article ref={ref} aria-label={card.title} data-lead={lead || undefined} className={cn('flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl ring-1 ring-foreground/15 ring-inset *:shrink-0', lead ? 'gap-5 bg-card p-7' : 'gap-2 px-6 py-4', alone && 'gap-7 [--text-base:var(--text-lg)]')}>
      <header className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className={cn('font-semibold tracking-tight', lead ? 'line-clamp-2 text-3xl' : figures[0]?.conflict ? 'truncate text-lg' : 'line-clamp-2 text-lg/[1.2]')}>{card.title}</h2>
          {lead && (
            <p className="flex flex-wrap gap-x-6 text-base text-muted-foreground">
              {term && <span>Heard “{term}”</span>}
              {card.links.slice(0, 3).map((link, i) => {
                const href = safeHref(link.href);
                return href ? <a key={i} href={href} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4">{link.label}</a> : <span key={i}>{link.label}</span>;
              })}
              {hidden > 0 && <span className="tabular-nums">{hidden} more {hidden === 1 ? 'fact' : 'facts'} not shown</span>}
            </p>
          )}
        </div>
        <button type="button" onClick={onPin} disabled={!pinned && !canPin} aria-pressed={pinned} aria-label={pinned ? `Unpin ${card.title}` : `Pin ${card.title}`} title={!pinned && !canPin ? 'Three cards are already pinned' : undefined}
          className={cn('flex shrink-0 items-center gap-2 rounded-lg p-1.5 text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40', pinned ? 'bg-muted font-medium' : 'text-muted-foreground')}>
          <PinIcon className="size-6 shrink-0" aria-hidden="true" />{pinned && 'Pinned'}
        </button>
      </header>
      {figures.length > 0 && <div className={cn('grid grid-cols-2 gap-x-8 gap-y-5', lead && 'lg:grid-cols-4')}>{figures.map((group, i) => <Figures key={i} group={group} lead={lead} />)}</div>}
      {(specs.length > 0 || questions.length > 0 || decisions.length > 0 || notes.length > 0) && (
        <div className={cn('grid content-start gap-x-10 gap-y-4', lead && specs.length > 0 && 'lg:grid-cols-2')}>
          {specs.length > 0 && (
            <section className="flex min-w-0 flex-col gap-1">
              {lead && <h3 className="text-base font-semibold">Specs</h3>}
              <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-1">
                {specs.map((group, i) => (
                  <Fragment key={i}>
                    <dt className="text-base font-medium">{group.label}</dt>
                    <dd className="min-w-0 text-base break-words tabular-nums">
                      {group.facts.map((f) => f.value).join(' or ')}
                      {group.conflict && <span className={cn('font-medium', DIFFER)}> Sources differ</span>}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </section>
          )}
          <div className="flex min-w-0 flex-col gap-4 empty:hidden">
            {list('Open questions', questions)}
            {list('Decided', decisions)}
            {list('Notes', notes)}
          </div>
        </div>
      )}
    </article>
  );
}
