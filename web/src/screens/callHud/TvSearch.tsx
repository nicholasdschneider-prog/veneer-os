import { useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { callHudApi, safeHref, shortDate } from '@/lib/callHud';
import type { HudAnswer, HudCard, HudSearchResult } from '@/lib/callHudTypes';

type Found = { kind: 'busy'; text: string } | { kind: 'error'; text: string } | { kind: 'search'; q: string; cards: HudCard[]; results: HudSearchResult[] } | { kind: 'answer'; q: string; answer: HudAnswer };
/** Nobody may be near the TV to close the panel, so it leaves by itself. */
const DISMISS_MS = 90_000;

function Source({ label, href }: { label: string; href: string }) {
  const safe = safeHref(href);
  return safe ? <a href={safe} target="_blank" rel="noreferrer" className="underline underline-offset-4">{label}</a> : <span>{label}</span>;
}

export function TvSearch({ projectId, contactId, callId, onShow }: { projectId: string; contactId: string | null; callId: string | null; onShow: (card: HudCard) => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found | null>(null);
  const round = useRef(0);
  const close = () => { round.current += 1; setFound(null); };
  useEffect(() => {
    if (!found || found.kind === 'busy') return;
    const timer = setTimeout(() => setFound(null), DISMISS_MS);
    return () => clearTimeout(timer);
  }, [found]);
  const run = async (mode: 'search' | 'ask') => {
    const text = q.trim();
    if (!text) return;
    const mine = ++round.current;
    setFound({ kind: 'busy', text: mode === 'ask' ? 'Reading the sources' : 'Searching' });
    try {
      const next: Found = mode === 'ask'
        ? { kind: 'answer', q: text, answer: await callHudApi.ask(projectId, contactId, callId, text) }
        : { kind: 'search', q: text, ...(await callHudApi.search(projectId, contactId, text)) };
      if (mine === round.current) setFound(next);
    } catch (e) { if (mine === round.current) setFound({ kind: 'error', text: (e as Error).message }); }
  };
  const submit = (event: FormEvent) => { event.preventDefault(); void run('search'); };
  const button = 'shrink-0 rounded-lg px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';
  return (
    <div className="relative" onKeyDown={(e) => { if (e.key === 'Escape') close(); }}>
      <form onSubmit={submit} role="search" className="flex items-center gap-2">
        <input type="text" name="q" aria-label="Search or ask" placeholder="Search or ask" autoComplete="off" maxLength={300} value={q} onChange={(e) => setQ(e.target.value)}
          className="w-88 min-w-0 rounded-lg bg-transparent px-4 py-2 text-sm ring-1 ring-foreground/20 outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:flex-1" />
        <button type="submit" className={button}>Search</button>
        <button type="button" className={button} onClick={() => void run('ask')}>Ask</button>
      </form>
      {found && (
        <section aria-label="Results" className="absolute top-full right-0 z-10 mt-4 flex max-h-[70vh] w-200 max-w-[92vw] flex-col gap-5 overflow-y-auto rounded-2xl bg-popover p-7 text-popover-foreground shadow-2xl ring-1 ring-foreground/20 dark:shadow-none">
          <div className="flex items-start justify-between gap-4">
            <p role="status" className="text-lg font-semibold break-words">{'q' in found ? found.q : found.text}</p>
            <button type="button" aria-label="Close results" onClick={close} className="shrink-0 rounded-lg p-1 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"><X className="size-7" /></button>
          </div>
          {found.kind === 'answer' && (
            <>
              <p className="text-lg text-pretty whitespace-pre-wrap">{found.answer.answer}</p>
              {found.answer.sources.length > 0 && (
                <ul role="list" className="flex flex-col gap-1 text-base text-muted-foreground">
                  {found.answer.sources.map((s, i) => <li key={i} className="break-words"><Source label={s.label} href={s.ref} /></li>)}
                </ul>
              )}
            </>
          )}
          {found.kind === 'search' && !found.cards.length && !found.results.length && <p className="text-lg text-muted-foreground">Nothing found.</p>}
          {found.kind === 'search' && found.cards.length > 0 && (
            <ul role="list" className="flex flex-col gap-2">
              {found.cards.map((card) => (
                <li key={card.id}><button type="button" onClick={() => { onShow(card); close(); }} className="flex w-full items-center justify-between gap-4 rounded-lg bg-muted px-4 py-3 text-left text-lg font-medium focus-visible:outline-2 focus-visible:outline-ring">
                  <span className="min-w-0 break-words">{card.title}</span><span className="shrink-0 font-normal text-muted-foreground">Show card</span>
                </button></li>
              ))}
            </ul>
          )}
          {found.kind === 'search' && found.results.length > 0 && (
            <ul role="list" className="flex flex-col divide-y divide-foreground/10">
              {found.results.map((r, i) => (
                <li key={i} className="flex flex-col gap-1 py-4 first:pt-0 last:pb-0">
                  <p className="text-base font-medium break-words"><Source label={r.label} href={r.ref} />{r.date && <span className="font-normal text-muted-foreground">, {shortDate(r.date)}</span>}</p>
                  <p className="line-clamp-3 text-base text-pretty text-muted-foreground">{r.excerpt}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
