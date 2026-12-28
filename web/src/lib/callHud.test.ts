import { describe, expect, it } from 'vitest';
import { duration, endReasonLine, formatPhone, groupFacts, normalizeUsPhone, noteServerDate, packLine, reminderLeft, safeHref, serverNow, stateLine, transcriptionNotice, turns, validateLaunch, type LaunchForm } from './callHud';
import type { HudCallView, HudContact, HudFact, HudPackStatus } from './callHudTypes';

const call: HudCallView = { id: 'a', projectId: 'p', projectName: 'Reflect', contactId: null, toName: 'Doug Reyes', toPhone: '+15745550123', disclosure: 'self', transcribe: true, state: 'connected', endReason: null, transcription: 'live', createdMs: 0, connectedMs: 1000, endedMs: null, notesState: 'none', notesPath: null, notes: null, notesError: null };
const form: LaunchForm = { projectId: 'p', contact: null, name: 'Doug', phone: '(574) 555-0123', transcribe: true, disclosure: 'self' };
const contact: HudContact = { id: 'c', projectId: 'p', accountName: '', name: 'Doug Reyes', phone: '+15745550123', notes: '' };

describe('starting a call', () => {
  it('sends a typed name and number, or just the contact', () => {
    expect(validateLaunch(form).input).toEqual({ projectId: 'p', contactId: null, toName: 'Doug', toPhone: '+15745550123', transcribe: true, disclosure: 'self' });
    expect(validateLaunch({ ...form, contact, name: '', phone: '' }).input).toEqual({ projectId: 'p', contactId: 'c', transcribe: true, disclosure: 'self' });
    expect(validateLaunch({ ...form, contact: { ...contact, phone: null } }).input?.toPhone).toBe('+15745550123');
  });
  it('explains what is missing', () => {
    expect(validateLaunch({ ...form, projectId: '', name: ' ', phone: '' })).toEqual({ input: null, errors: { workspace: 'Choose a workspace.', name: 'Enter a name.', phone: 'Enter a phone number.' } });
    for (const phone of ['911', '900 555 0123', '555-0123', '+44 20 7946 0958']) expect(validateLaunch({ ...form, phone }).errors.phone).toBe('Enter a 10-digit US phone number.');
  });
  it('reads and writes US numbers', () => {
    expect(normalizeUsPhone('+1 574.555.0123')).toBe('+15745550123');
    expect(formatPhone('+15745550123')).toBe('(574) 555-0123');
    expect(formatPhone(null)).toBe('');
  });
});

describe('copy', () => {
  it('says each state in plain words', () => {
    const line = (over: Partial<HudCallView>) => stateLine({ ...call, ...over }, 193_000);
    expect(line({ state: 'ringing_owner' })).toBe('Ringing your iPhone');
    expect(line({ state: 'dialing_other' })).toBe('Calling Doug');
    expect(line({})).toBe('Connected 03:12');
    expect(line({ state: 'ended', endedMs: 62_000 })).toBe('Call ended after 01:01');
    expect(duration(3_723_000)).toBe('1:02:03');
  });
  it('never shows a code or provider id as the reason', () => {
    const reason = (endReason: string) => endReasonLine({ ...call, endReason });
    expect(reason('no-answer')).toBe('Nobody answered.');
    expect(reason('voicemail')).toBe('Voicemail answered your iPhone.');
    expect(reason('hung_up')).toBeNull();
    expect(reason('The line dropped')).toBe('The line dropped.');
    expect(reason('twilio_error_31005')).toBeNull();
    expect(reason('Call CA0123456789abcdef0123456789abcdef failed')).toBeNull();
  });
  it('tells a lost transcript from a stopped or unused one', () => {
    expect(transcriptionNotice({ ...call, transcription: 'lost' })).toMatchObject({ tone: 'warn', title: 'Transcription dropped' });
    expect(transcriptionNotice({ ...call, transcription: 'stopped' })).toMatchObject({ tone: 'quiet', title: 'Transcription stopped' });
    expect(transcriptionNotice({ ...call, transcribe: false }).title).toBe('Transcription is off');
  });
  it('reminds for 20 seconds, only when Nick gives the notice himself', () => {
    expect(reminderLeft(call, 6000)).toBe(15_000);
    expect(reminderLeft(call, 21_000)).toBe(0);
    expect(reminderLeft({ ...call, disclosure: 'notice' }, 6000)).toBe(0);
    expect(reminderLeft({ ...call, transcribe: false }, 6000)).toBe(0);
    expect(reminderLeft({ ...call, transcription: 'lost' }, 6000)).toBe(0);
    expect(reminderLeft({ ...call, state: 'dialing_other', connectedMs: null }, 6000)).toBe(0);
  });
  it('states whether cards are ready', () => {
    const pack = (n: number): HudPackStatus => ({ status: 'ready', error: null, pack: { projectId: 'p', contactId: null, builtMs: 0, cards: Array.from({ length: n }, (_, i) => ({ id: String(i), title: '', aliases: [], facts: [], links: [] })) } });
    expect([packLine(pack(14)), packLine(pack(1)), packLine({ status: 'building', pack: null, error: null })]).toEqual(['14 cards ready', '1 card ready', 'Preparing cards']);
  });
  it('corrects a wrong device clock from the server', () => {
    noteServerDate('Mon, 28 Dec 2026 12:00:00 GMT', Date.UTC(2026, 11, 28, 11, 55));
    expect(serverNow(0)).toBe(300_000);
    noteServerDate('Mon, 28 Dec 2026 12:00:00 GMT', Date.UTC(2026, 11, 28, 12, 0, 1));
    expect(serverNow(0)).toBe(0);
  });
});

describe('cards and transcript', () => {
  const fact = (kind: HudFact['kind'], label: string, value: string, conflict = false): HudFact => ({ kind, label, value, quote: value, source: { type: 'file', label: 'f', ref: '/f', date: null }, conflict });
  it('puts figures that disagree together, first', () => {
    const { figures } = groupFacts({ id: 'c', title: '', aliases: [], links: [], facts: [fact('quote', 'Tooling', '$1'), fact('target_cost', 'Target cost', '$4.10', true), fact('target_cost', 'target  cost', '$4.65', true)] });
    expect(figures.map((g) => [g.conflict, g.facts.map((f) => f.value)])).toEqual([[true, ['$4.10', '$4.65']], [false, ['$1']]]);
  });
  it('joins one person speaking on, and links only to safe addresses', () => {
    const s = (seq: number, speaker: 'owner' | 'other') => ({ seq, speaker, startMs: 0, endMs: 0, text: ` t${seq} ` });
    expect(turns([s(1, 'owner'), s(2, 'owner'), s(3, 'other')]).map((t) => t.text)).toEqual(['t1 t2', 't3']);
    expect([safeHref('https://a.b'), safeHref('#/chat/1'), safeHref('/Users/x'), safeHref('javascript:alert(1)')]).toEqual(['https://a.b', '#/chat/1', null, null]);
  });
});
