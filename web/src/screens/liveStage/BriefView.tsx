import { useId, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Markdown, MarkdownDocumentImageContext } from '@/components/Markdown';
import { ago, documentForHref, isFresh, rootDocumentLinks, webHref } from '@/lib/stage';
import type { StageBrief, StageDocument, StageTable, StageView } from '@/lib/stageTypes';
import { cn } from '@/lib/utils';
import { Inline } from './Inline';
import { PhotoGrid } from './Photos';

/* ── What is happening now ── */

function Pulse() {
  return (
    <span aria-hidden="true" className="relative flex size-4 shrink-0">
      <span className="absolute inset-0 rounded-full bg-emerald-600 motion-safe:animate-ping dark:bg-emerald-400" />
      <span className="relative size-full rounded-full bg-emerald-600 dark:bg-emerald-400" />
    </span>
  );
}

export function PulseStrip({ activity, working, updatedAt, following, reconnecting, nowMs }: { activity: StageView['live_activity']; working: boolean; updatedAt: string | null; following: boolean; reconnecting: boolean; nowMs: number }) {
  const fresh = activity !== null && isFresh(activity.at, nowMs);
  const updated = updatedAt && `Updated ${ago(updatedAt, nowMs)}`;
  return (
    <div role="status" className="flex max-w-full min-w-0 flex-col gap-1 lg:max-w-[45%] lg:items-end lg:text-right">
      {activity && (
        <p className={cn('flex max-w-full items-center gap-4 text-lg', !fresh && 'text-muted-foreground')}>
          {fresh && <Pulse />}
          <span className="line-clamp-2 min-w-0">{activity.text}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">{ago(activity.at, nowMs)}</span>
        </p>
      )}
      {working && <p className="flex items-center gap-4 text-lg">{!fresh && <Pulse />}Veneer is working on this</p>}
      {!activity && !working && <p className="text-base text-muted-foreground tabular-nums">{[following && !reconnecting && 'Live', updated].filter(Boolean).join(', ')}</p>}
      {reconnecting && <p className="text-base font-medium">Reconnecting</p>}
    </div>
  );
}

export function OpenDecision({ text }: { text: string }) {
  return (
    <section aria-label="Open decision" className="flex shrink-0 flex-col gap-1 rounded-2xl bg-amber-400 px-8 py-5 text-black max-lg:px-5 lg:max-h-[38vh] lg:overflow-y-auto">
      <p className="text-lg font-medium">Open decision</p>
      <p className={cn('font-semibold tracking-tight text-pretty', text.length <= 60 ? 'text-4xl' : text.length <= 220 ? 'text-3xl' : text.length <= 500 ? 'text-2xl' : 'text-xl')}><Inline text={text} /></p>
    </section>
  );
}

/* ── Overview ── */

/** Scrolls by itself on a wide screen. On a phone the whole page scrolls. */
function Pane({ title, count, className, bodyClassName, children }: { title: string; count: number; className?: string; bodyClassName?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn('flex min-w-0 flex-col gap-3 lg:min-h-0', className)}>
      <h2 id={id} className="shrink-0 text-lg font-medium">{title} <span className="text-muted-foreground tabular-nums">{count}</span></h2>
      <div tabIndex={0} role="group" aria-labelledby={id} className={cn('min-h-0 outline-none focus-visible:ring-3 focus-visible:ring-ring lg:overflow-y-auto', bodyClassName)}>{children}</div>
    </section>
  );
}

/** Room for a column's text: short values stay on one line, long text gets a wider one. Nobody scrolls the TV sideways, so there a table of up to 6 columns wraps to fit. */
function columnWidth(table: StageTable, index: number): CSSProperties {
  const longest = Math.max(...table.rows.map((row) => (row[index] ?? '').replace(/\]\([^)]*\)|https?:\/\/\S+|[*`[\]]/g, '').length), Math.min(table.columns[index]!.length, 12));
  const width = Math.max(7, Math.min(longest + 1, longest > 50 ? 26 : 17));
  return { '--column': `${width}ch`, '--column-tv': `${table.columns.length <= 6 ? Math.min(width, 11) : width}ch` } as CSSProperties;
}

export function ComparisonTable({ table }: { table: StageTable }) {
  const cell = 'border-b border-border py-3 pr-7 align-top lg:py-2.5 lg:pr-5';
  // Kept in view while the rest scrolls sideways, so a row always says whose it is.
  const first = 'sticky left-0 bg-background max-lg:max-w-[40vw]';
  return (
    <table className="w-full border-separate border-spacing-0 text-left text-base tabular-nums lg:text-sm">
      <thead>
        <tr>{table.columns.map((column, i) => <th key={i} scope="col" className={cn(cell, 'sticky top-0 bg-background pt-0 align-bottom font-medium text-muted-foreground', i === 0 ? cn(first, 'z-20') : 'z-10')}><Inline text={column} /></th>)}</tr>
      </thead>
      <tbody>
        {table.rows.map((row, r) => (
          <tr key={r}>
            {table.columns.map((_, i) => {
              const content = <div style={columnWidth(table, i)} className={cn('wrap-break-word', 'lg:min-w-(--column-tv)', i > 0 && 'max-lg:min-w-(--column)')}><Inline text={row[i] ?? ''} /></div>;
              return i === 0 ? <th key={i} scope="row" className={cn(cell, first, 'z-10 font-medium')}>{content}</th> : <td key={i} className={cell}>{content}</td>;
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Catches({ catches, columns }: { catches: string[]; columns: string }) {
  return (
    <ul className={cn('list-disc gap-x-14 pl-[1.2em] text-base marker:text-muted-foreground', columns)}>
      {catches.map((text, i) => <li key={i} className="break-inside-avoid pb-2.5 text-pretty"><Inline text={text} /></li>)}
    </ul>
  );
}

/** Without photos a small table leaves room for the catches beside it; a wide one needs the full width. */
const isBeside = (brief: StageBrief) => !brief.images.length && brief.catches.length > 0 && brief.table !== null && brief.table.columns.length <= 5;
const hasOverview = (brief: StageBrief) => Boolean(brief.images.length || brief.table || brief.catches.length);

export function Overview({ brief }: { brief: StageBrief }) {
  const { images, table, catches } = brief;
  const photos = images.length > 0;
  const facts = Boolean(table || catches.length);
  const beside = isBeside(brief);
  // A short list of catches shows whole and the table gets the rest; a long one shares the height with it.
  const rows = catches.length <= (photos ? 5 : 9) ? 'lg:grid-rows-[minmax(0,1fr)_fit-content(50%)]' : 'lg:grid-rows-[fit-content(61%)_minmax(0,1fr)]';
  return (
    <div className={cn('grid grid-cols-1 gap-12 lg:h-full lg:min-h-0 lg:grid-rows-1', photos && facts && 'lg:grid-cols-[9fr_11fr]')}>
      {photos && <Pane title="Photos" count={images.length}><PhotoGrid images={images} wide={!facts} /></Pane>}
      {facts && (
        <div className={cn('grid min-w-0 grid-cols-1 gap-7 max-lg:gap-10 lg:min-h-0', table && catches.length > 0 && (beside ? 'lg:grid-cols-[3fr_2fr] lg:grid-rows-1 lg:gap-14' : rows), !(table && catches.length) && 'lg:grid-rows-1')}>
          {table && <Pane title="Comparison" count={table.rows.length} bodyClassName="overflow-auto max-lg:max-h-[80dvh]"><ComparisonTable table={table} /></Pane>}
          {catches.length > 0 && <Pane title="Catches" count={catches.length}><Catches catches={catches} columns={photos || beside ? '' : 'md:columns-2 xl:columns-3'} /></Pane>}
        </div>
      )}
    </div>
  );
}

/* ── Documents ── */

/** A link never takes the TV off this page: web links open a new tab, links to another document switch to it. */
export function followDocumentLink(href: string, documents: StageDocument[], onDocument: (index: number) => void, open: (url: string) => void): void {
  const web = webHref(href);
  if (web) { open(web); return; }
  const index = documentForHref(href, documents);
  if (index !== null) onDocument(index);
}

/** Click handlers for a block of markdown on the TV. */
export function documentClicks(documents: StageDocument[], onDocument: (index: number) => void) {
  const onClick = (event: MouseEvent) => {
    const href = (event.target as Element).closest?.('a[href]')?.getAttribute('href');
    if (href == null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.button === 0 || event.button === 1) followDocumentLink(href, documents, onDocument, (url) => window.open(url, '_blank', 'noopener,noreferrer'));
  };
  return { onClickCapture: onClick, onAuxClickCapture: onClick };
}

function DocumentPane({ doc, documents, onDocument }: { doc: StageDocument; documents: StageDocument[]; onDocument: (index: number) => void }) {
  return (
    <div {...documentClicks(documents, onDocument)} className="mx-auto w-full max-w-[90ch] text-base [&_.prose-assistant]:font-sans! [&_.prose-assistant]:text-base!">
      <MarkdownDocumentImageContext.Provider value={doc.image_base}>
        <Markdown markdown={rootDocumentLinks(doc.markdown)} />
      </MarkdownDocumentImageContext.Provider>
    </div>
  );
}

/* ── The page ── */

type Tab = { id: string; label: string; index: number | null };
function tabsOf(brief: StageBrief): Tab[] {
  const documents = brief.documents.map((doc, index) => ({ id: `doc:${doc.path ?? doc.name}`, label: doc.name, index }));
  // Nobody is at the TV to switch: with nothing in the overview, the first document shows.
  return hasOverview(brief) || !documents.length ? [{ id: 'overview', label: 'Overview', index: null }, ...documents] : documents;
}

/** One project. Mount it with the thread id as key, so a new project starts at the top of its overview. */
export function BriefView({ brief, strip }: { brief: StageBrief; strip: ReactNode }) {
  const [picked, setPicked] = useState('overview');
  const base = useId();
  const tabs = tabsOf(brief);
  const tab = tabs.find((t) => t.id === picked) ?? tabs[0]!;
  const doc = tab.index === null ? null : brief.documents[tab.index]!;
  // The overview's first headings are short and on the left, so the tabs share their row and the TV gets the height.
  const headingRow = !doc && hasOverview(brief) && !isBeside(brief);
  const pick = (index: number) => { const next = tabs.find((t) => t.index === index); if (next) setPicked(next.id); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!by) return;
    event.preventDefault();
    const next = (tabs.indexOf(tab) + by + tabs.length) % tabs.length;
    setPicked(tabs[next]!.id);
    (event.currentTarget.children[next] as HTMLElement).focus();
  };
  const place = [brief.workspace, brief.folder].filter(Boolean).join(' / ');
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 px-6 py-6 max-lg:overflow-y-auto lg:px-14 lg:py-9">
      <header className="flex shrink-0 flex-col gap-x-12 gap-y-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="line-clamp-2 text-3xl font-semibold tracking-tight text-balance">{brief.title}</h1>
          {(place || brief.status) && <p className="flex flex-wrap gap-x-8 text-lg text-muted-foreground">{place && <span>{place}</span>}{brief.status && <span>{brief.status}</span>}</p>}
        </div>
        {strip}
      </header>
      {brief.open_decision && <OpenDecision text={brief.open_decision} />}
      {tabs.length > 1 && (
        <div role="tablist" aria-label="Project" onKeyDown={onKeyDown} className={cn('-my-2 flex max-w-full shrink-0 gap-2 self-end overflow-x-auto py-1 max-lg:self-start', headingRow && 'z-10 lg:-mb-19 lg:max-w-[38%]')}>
          {tabs.map((t) => (
            <button key={t.id} type="button" role="tab" id={`${base}${t.id}`} aria-selected={t === tab} aria-controls={`${base}panel`} tabIndex={t === tab ? 0 : -1} onClick={() => setPicked(t.id)}
              className={cn('shrink-0 cursor-pointer rounded-lg px-5 py-2 text-base font-medium whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-inset max-lg:py-3', t === tab ? 'bg-muted' : 'text-muted-foreground hover:text-foreground')}>{t.label}</button>
          ))}
        </div>
      )}
      <div key={tab.id} id={`${base}panel`} tabIndex={doc ? 0 : undefined} role={tabs.length > 1 ? 'tabpanel' : undefined} aria-labelledby={tabs.length > 1 ? `${base}${tab.id}` : undefined} className={cn('min-w-0 outline-none focus-visible:ring-3 focus-visible:ring-ring lg:min-h-0 lg:flex-1', doc && 'lg:overflow-y-auto')}>
        {doc ? <DocumentPane doc={doc} documents={brief.documents} onDocument={pick} />
          : hasOverview(brief) ? <Overview brief={brief} />
            : <p className="pt-10 text-xl text-muted-foreground">Photos, prices and catches appear here when James adds them.</p>}
      </div>
    </div>
  );
}
