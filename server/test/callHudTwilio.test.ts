import { describe, expect, it, vi } from 'vitest';
import { MAX_CALL_SECONDS, OWNER_CELL } from '../src/callHud/contract.js';
import { hudBridgeTwiml, noticeTwiml, ProviderRefused, twilioHudPhone } from '../src/callHud/twilio.js';

const base = { to: '+15745550100', publicOrigin: 'https://os.example.test', streamToken: 'tok', disclosure: 'self' as const };
const values: Record<string, string> = { TWILIO_VOICE_ACCOUNT_SID: 'AC1', TWILIO_VOICE_API_KEY_SID: 'SK1', TWILIO_VOICE_API_KEY_SECRET: 'shh', TWILIO_VOICE_FROM_NUMBER: '+15550001111' };
const doppler = { get: (name: string) => values[name] ?? null };
const reply = (body: unknown, status = 200) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
const form = (fetcher: ReturnType<typeof reply>) => Object.fromEntries(fetcher.mock.calls[0]![1]!.body as URLSearchParams);

describe('bridge instructions', () => {
  const dial = `<Dial callerId="${OWNER_CELL}" timeLimit="${MAX_CALL_SECONDS}" timeout="30">`;
  const stream = '<Start><Stream url="wss://os.example.test/api/callhud/media/tok" track="both_tracks"/></Start>';
  const notice = ' url="https://os.example.test/api/callhud/media/notice" method="GET"';
  it.each([
    ['self, transcribed', {}, `${stream}${dial}<Number>`],
    ['notice, transcribed', { disclosure: 'notice' as const }, `${stream}${dial}<Number${notice}>`],
    ['self, not transcribed', { streamToken: null }, `${dial}<Number>`],
    ['notice, not transcribed', { streamToken: null, disclosure: 'notice' as const }, `${dial}<Number${notice}>`],
  ])('%s', (_name, change, body) => {
    expect(hudBridgeTwiml({ ...base, ...change })).toBe(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}+15745550100</Number></Dial></Response>`);
  });
  it('escapes values and refuses anything but a phone number', () => {
    expect(hudBridgeTwiml({ ...base, streamToken: `a"<&'>` })).toContain('/a&quot;&lt;&amp;&apos;&gt;" track');
    expect(() => hudBridgeTwiml({ ...base, to: '1</Number><Number>2' })).toThrow(ProviderRefused);
    expect(() => hudBridgeTwiml({ ...base, publicOrigin: null })).toThrow(ProviderRefused);
    expect(noticeTwiml()).toContain('<Say>This call is transcribed for notes.</Say>');
  });
});

describe('provider requests', () => {
  it('rings only the owner, with hold instructions that dial nobody', async () => {
    const fetcher = reply({ sid: 'CA1' });
    expect(await twilioHudPhone(doppler, fetcher).ring()).toBe('CA1');
    expect(form(fetcher)).toMatchObject({ To: OWNER_CELL, From: '+15550001111', Timeout: '18', TimeLimit: String(MAX_CALL_SECONDS), AsyncAmd: 'true' });
    expect(form(fetcher).Twiml).toMatch(/<Response><Pause length="\d+"\/><\/Response>$/);
  });
  it('separates a refusal from an unknown outcome and keeps secrets out of both', async () => {
    await expect(twilioHudPhone(doppler, reply({ code: 21211, message: 'To +15743708714 is bad' }, 400)).ring()).rejects.toThrow(new ProviderRefused('Phone provider error (400, code 21211).'));
    const unknown = await twilioHudPhone(doppler, reply({}, 503)).ring().catch((e: Error) => e);
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown).not.toBeInstanceOf(ProviderRefused);
  });
  it('reads the other leg by its parent, and finds a lost ring only if it is recent', async () => {
    const fetcher = reply({ calls: [{ sid: 'CA2', status: 'ringing' }] });
    expect(await twilioHudPhone(doppler, fetcher).child('CA1')).toEqual({ sid: 'CA2', status: 'ringing' });
    expect(String(fetcher.mock.calls[0]![0])).toMatch(/Calls\.json\?ParentCallSid=CA1$/);
    const calls = reply({ calls: [{ sid: 'CA9', date_created: 'Mon, 28 Dec 2026 15:00:00 +0000' }] });
    const phone = twilioHudPhone(doppler, async (...args) => calls(...args).then((r) => r.clone()));
    expect(await phone.findRing(Date.parse('2026-12-28T15:00:02Z'))).toBe('CA9');
    expect(await phone.findRing(Date.parse('2026-12-28T15:01:00Z'))).toBeNull();
    expect(calls.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });
});
