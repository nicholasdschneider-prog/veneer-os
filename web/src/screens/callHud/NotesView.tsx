import { Fragment } from 'react';
import type { HudCallView, HudNotes, HudSegment } from '@/lib/callHudTypes';
import { duration, firstName, turns } from '@/lib/callHud';

function NoteList({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-base font-semibold">{title}</h3>
      <ul className="flex list-disc flex-col gap-1.5 pl-5">
        {items.map((item, i) => <li key={i} className="text-base text-pretty">{item}</li>)}
      </ul>
    </section>
  );
}

/** Summary, decisions, actions and open questions. `wide` is the TV arrangement. */
export function NotesBody({ notes, wide = false }: { notes: HudNotes; wide?: boolean }) {
  const actions = notes.actions.map((a) => (a.owner ? `${a.owner}: ${a.text}` : a.text));
  if (wide) return (
    <div className="grid gap-x-20 gap-y-10 lg:grid-cols-2">
      <p className="text-xl text-pretty">{notes.summary}</p>
      <div className="flex flex-col gap-8 [--text-base:var(--text-lg)]">
        <NoteList title="Actions" items={actions} />
        <NoteList title="Decisions" items={notes.decisions} />
        <NoteList title="Open questions" items={notes.openQuestions} />
      </div>
    </div>
  );
  return (
    <div className="flex flex-col gap-6">
      <p className="max-w-[70ch] text-base text-pretty">{notes.summary}</p>
      <NoteList title="Decisions" items={notes.decisions} />
      <NoteList title="Actions" items={actions} />
      <NoteList title="Open questions" items={notes.openQuestions} />
    </div>
  );
}

export function notesStatus(call: HudCallView): string | null {
  if (call.notesState === 'pending') return 'Writing the notes. This takes about a minute.';
  if (call.notesState === 'failed') return call.notesError ?? 'The notes could not be written.';
  if (call.notesState === 'saved' && !call.notes) return call.notesError ?? 'The transcript is saved, without a summary.';
  if (call.notesState === 'none') return call.transcribe ? 'Nothing is saved for this call.' : 'This call was not transcribed, so there are no notes.';
  return null;
}

export function TranscriptList({ call, segments }: { call: Pick<HudCallView, 'toName' | 'toPhone'>; segments: HudSegment[] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 sm:grid-cols-[6rem_1fr] sm:gap-y-3">
      {turns(segments).map((turn) => (
        <Fragment key={turn.key}>
          <dt className="pt-3 text-base font-medium sm:pt-0 sm:text-sm/6">
            <span className="break-words">{turn.speaker === 'owner' ? 'Nick' : firstName(call)}</span>{' '}
            <span className="font-normal text-muted-foreground tabular-nums">{duration(turn.startMs)}</span>
          </dt>
          <dd className="text-base text-pretty sm:text-sm/6">{turn.text}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
