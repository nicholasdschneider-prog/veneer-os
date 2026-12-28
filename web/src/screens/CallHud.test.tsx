import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BUSINESS_ONLY, TELL_THEM } from '@/lib/callHud';
import { emptyHud, hudReducer, type HudState } from '@/lib/callHudReducer';
import type { HudCallView, HudCard } from '@/lib/callHudTypes';
import { NavShell } from '@/components/NavBar';
import { RecentCalls, tvHash } from './CallHud';
import { IdleView, LiveView } from './CallHudLive';
import { CallRecord } from './CallHudDetail';
import { ActiveCallView, runCallCommand, type AfterStop } from './callHud/ActiveCall';
import { validateContact } from './callHud/ContactForm';
import { FactCard, figureChars } from './callHud/FactCard';
import { LaunchOptions } from './callHud/Launcher';

const call: HudCallView = { id: 'a', projectId: 'p', projectName: 'Reflect', contactId: null, toName: 'Doug Reyes', toPhone: '+15745550123', disclosure: 'self', transcribe: true, state: 'connected', endReason: null, transcription: 'live', createdMs: 0, connectedMs: 1000, endedMs: null, notesState: 'none', notesPath: null, notes: null, notesError: null };
const noop = () => {};
const panel = (over: Partial<HudCallView> = {}, afterStop: AfterStop = 'none', nowMs = 60_000) => renderToStaticMarkup(
  <ActiveCallView call={{ ...call, ...over }} nowMs={nowMs} businessOnly={false} reconnecting={false} afterStop={afterStop} busy={null} error="" onCommand={noop} onKeep={noop} onAskStop={noop} />);
const tv = (hud: Partial<HudState>, over: Partial<HudCallView> = {}, props: { reconnecting?: boolean; businessOnly?: boolean; nowMs?: number } = {}) => renderToStaticMarkup(
  <LiveView hud={{ ...emptyHud, ...hud, call: { ...call, ...over } }} nowMs={props.nowMs ?? 60_000} businessOnly={props.businessOnly ?? false} reconnecting={props.reconnecting ?? false} onPin={noop} />);

describe('starting a call', () => {
  it('shows the business-only line where the workspace asks for it', () => {
    const options = (businessOnly: boolean) => renderToStaticMarkup(<LaunchOptions transcribe disclosure="self" businessOnly={businessOnly} onTranscribe={noop} onDisclosure={noop} />);
    expect(options(true)).toContain(BUSINESS_ONLY);
    expect(options(false)).not.toContain(BUSINESS_ONLY);
    expect(options(false)).toMatch(/checked=""[^>]*value="self"|value="self"[^>]*checked=""/);
  });
  it('drops the notice choice when nothing is transcribed', () => {
    const html = renderToStaticMarkup(<LaunchOptions transcribe={false} disclosure="self" businessOnly={false} onTranscribe={noop} onDisclosure={noop} />);
    expect(html).not.toContain('Play a notice');
    expect(html).toContain('Nothing is saved from this call.');
  });
  it('checks a contact, whose number may be left out', () => {
    const input = { projectId: 'p', accountName: '', name: 'Doug', phone: null, notes: '' };
    expect(validateContact(input)).toEqual({});
    expect(Object.keys(validateContact({ ...input, name: ' ', phone: '12' }))).toEqual(['name', 'phone']);
  });
});

describe('during a call', () => {
  it('offers the connect button only while waiting for it', () => {
    expect(panel({ state: 'awaiting_connect', connectedMs: null })).toContain('I’m on, connect them');
    expect(panel()).not.toContain('connect them');
  });
  it('stops, then asks about what was saved, then confirms it is gone', async () => {
    expect(panel()).toContain('Stop transcribing');
    const api = { connect: vi.fn(), stop: vi.fn(), hangup: vi.fn(), purge: vi.fn() };
    const stopped = await runCallCommand('stop', 'a', api);
    expect(stopped).toBe('ask');
    expect(api.purge).not.toHaveBeenCalled();
    const asking = panel({ transcription: 'stopped' }, stopped!);
    expect(asking).toContain('Keep what was saved so far?');
    expect(asking).toContain('Delete it');
    expect(asking).not.toContain('Stop transcribing');
    const purged = await runCallCommand('purge', 'a', api);
    expect(api.purge).toHaveBeenCalledWith('a');
    expect(panel({ transcription: 'stopped' }, purged!)).toContain('What was saved has been deleted.');
    expect(await runCallCommand('hangup', 'a', api)).toBeNull();
  });
  it('keeps hang up available when transcription is lost', () => {
    const html = panel({ transcription: 'lost' });
    expect(html).toContain('Transcription dropped');
    expect(html).toContain('Hang up');
  });
});

describe('the TV page', () => {
  it('shows the reminder at connection and removes it after 20 seconds', () => {
    expect(tv({}, {}, { nowMs: 5000 })).toContain(TELL_THEM);
    expect(tv({}, {}, { nowMs: 25_000 })).not.toContain(TELL_THEM);
    expect(tv({}, { disclosure: 'notice' }, { nowMs: 5000 })).not.toContain(TELL_THEM);
  });
  it('labels both speakers and marks unfinished words', () => {
    const html = tv({ segments: [{ seq: 1, speaker: 'owner', startMs: 0, endMs: 1, text: 'Hello there' }], partials: { other: 'hi Ni' } });
    expect(html).toContain('>Nick<');
    expect(html).toContain('>Doug<');
    expect(html).toMatch(/data-partial="true" class="text-muted-foreground">hi Ni</);
  });
  it('says what lost, stopped, off and reconnecting mean', () => {
    expect(tv({}, { transcription: 'lost' })).toContain('Your call is still connected. New words are not being saved.');
    expect(tv({}, { transcription: 'stopped' })).toContain('Nothing more is being saved.');
    expect(tv({}, { transcribe: false, transcription: 'off' })).toContain('Cards appear here when you search');
    expect(tv({}, {}, { reconnecting: true })).toContain('The call is not affected.');
    expect(tv({}, {}, { businessOnly: true })).toContain(BUSINESS_ONLY);
  });
  it('gives the newest match the lead place', () => {
    const card = (id: string): HudCard => ({ id, title: `Card ${id}`, aliases: [], facts: [], links: [] });
    const hud = [1, 2].reduce((s, n) => hudReducer(s, { type: 'frame', frame: { t: 'card', hit: { seq: n, cardId: String(n), term: 'x', atMs: n } } }), { ...emptyHud, call, pack: { projectId: 'p', contactId: null, builtMs: 0, cards: [card('1'), card('2')] } } as HudState);
    const html = tv(hud);
    expect(html).toMatch(/aria-label="Card 2" data-lead="true"/);
    expect(html).not.toMatch(/aria-label="Card 1" data-lead/);
  });
  it('sets figures that disagree side by side with their sources', () => {
    const fact = (value: string, label: string, date: string) => ({ kind: 'target_cost' as const, label: 'Target cost', value, quote: value, conflict: true, source: { type: 'file' as const, label, ref: '/f', date } });
    const html = renderToStaticMarkup(<FactCard lead pinned={false} canPin term={null} onPin={noop} card={{ id: 'c', title: 'Bracket', aliases: [], links: [], facts: [fact('$4.10', 'Costing.xlsx', '2026-11-03'), fact('$4.65', 'Notes.md', '2026-12-09')] }} />);
    expect(html.match(/Sources differ/g)).toHaveLength(1);
    for (const text of ['$4.10', '$4.65', 'Costing.xlsx', 'Notes.md', 'Nov 3, 2026', 'Dec 9, 2026']) expect(html).toContain(text);
    expect([figureChars('$4.10'), figureChars('$18,500'), figureChars('$4.10 per unit')]).toEqual([5, 7, 8]);
  });
  it('waits calmly and names what is prepared', () => {
    const html = renderToStaticMarkup(<IdleView unreachable={false} businessOnly={false} prepared={{ projectId: 'p', contactId: null, name: 'Reflect', status: { status: 'building', pack: null, error: null } }} />);
    expect(html).toContain('Waiting for a call');
    expect(html).toContain('Reflect: preparing cards');
  });
});

describe('past calls', () => {
  const notes = { summary: 'Doug will requote.', decisions: ['Keep steel'], actions: [{ owner: 'Doug', text: 'Send quote' }], openQuestions: ['Who owns tooling?'] };
  it('shows the notes and transcript', () => {
    const html = renderToStaticMarkup(<CallRecord nowMs={0} detail={{ call: { ...call, state: 'ended', endedMs: 61_000, notesState: 'saved', notes }, hits: [], pack: null, segments: [{ seq: 1, speaker: 'other', startMs: 65_000, endMs: 66_000, text: 'Sure' }] }} />);
    for (const text of ['Doug will requote.', 'Keep steel', 'Doug: Send quote', 'Who owns tooling?', '01:05', 'Sure']) expect(html).toContain(text);
  });
  it('lists calls that lead to their notes', () => {
    expect(renderToStaticMarkup(<RecentCalls calls={[{ ...call, state: 'ended', endedMs: 61_000, notesState: 'saved' }]} />)).toMatch(/href="#\/calls\/a".*01:00, notes saved/);
    expect(tvHash('p', 'c')).toBe('#/calls/live?project=p&contact=c');
  });
  it('puts Calls in the navigation for the owner only', () => {
    const nav = (isOwner: boolean) => renderToStaticMarkup(<NavShell current="calls" canManage isOwner={isOwner} signedInEmail="" onNavigate={noop}><div /></NavShell>);
    expect(nav(true)).toContain('aria-label="Calls"');
    expect(nav(false)).not.toContain('aria-label="Calls"');
  });
});
