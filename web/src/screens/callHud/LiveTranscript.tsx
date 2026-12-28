import { firstName, turns } from '@/lib/callHud';
import type { HudCallView, HudSegment, Speaker } from '@/lib/callHudTypes';
import { cn } from '@/lib/utils';

/** Enough to fill a 4K screen several times over; the full transcript is saved with the call. */
const KEEP_SEGMENTS = 150;

/** Newest words at the bottom. The reversed column keeps the view pinned there without scripting. */
export function LiveTranscript({ call, segments, partials }: { call: HudCallView; segments: HudSegment[]; partials: Partial<Record<Speaker, string>> }) {
  const spoken = turns(segments.slice(-KEEP_SEGMENTS));
  const last = spoken.at(-1)?.speaker;
  const order: Speaker[] = last === 'other' ? ['other', 'owner'] : ['owner', 'other'];
  const pending = order.filter((s) => partials[s]);
  const inline = last && partials[last] ? last : null;
  const name = (s: Speaker) => <p className={cn('text-base font-semibold', s === 'owner' ? 'text-sky-700 dark:text-sky-300' : 'text-foreground')}>{s === 'owner' ? 'Nick' : firstName(call)}</p>;
  const words = (s: Speaker) => <span data-partial className="text-muted-foreground">{partials[s]}</span>;
  return (
    <div role="log" aria-label="Transcript" tabIndex={0} className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto mask-t-from-94% outline-none">
      <div className="flex flex-col gap-5">
        {spoken.map((turn, i) => (
          <div key={turn.key} className="flex flex-col">
            {name(turn.speaker)}
            <p className="text-lg text-pretty break-words">{turn.text}{inline && i === spoken.length - 1 && <> {words(inline)}</>}</p>
          </div>
        ))}
        {pending.filter((s) => s !== inline).map((s) => (
          <div key={s} className="flex flex-col">{name(s)}<p className="text-lg text-pretty break-words">{words(s)}</p></div>
        ))}
      </div>
    </div>
  );
}
