import type { DopplerRuntime } from '../secrets/doppler.js';
import { MAX_CALL_SECONDS, NOTICE_PATH, NOTICE_TEXT, OWNER_CELL, OWNER_RING_SECONDS, MEDIA_PATH, type Disclosure } from './contract.js';

/**
 * Phone side of the Live Call HUD. Twilio rings the owner first with silent hold instructions; only
 * after a person is confirmed there does bridge() replace them with a dial to the other party.
 * Uses the same restricted calls-only key as voice/phone.ts and never touches number or account settings.
 */

/** Twilio answered and said no, so nothing happened. Any other failure may have taken effect. */
export class ProviderRefused extends Error {}
/** Final provider states of one call leg. */
export const LEG_ENDED: readonly string[] = ['completed', 'busy', 'no-answer', 'failed', 'canceled'];
/** Longer than detection plus the wait for a manual connect; an orphaned hold still ends by itself. */
const HOLD_SECONDS = 120;
const OTHER_RING_SECONDS = 30;
const E164 = /^\+[1-9]\d{7,14}$/;
const SECRETS = ['TWILIO_VOICE_ACCOUNT_SID', 'TWILIO_VOICE_API_KEY_SID', 'TWILIO_VOICE_API_KEY_SECRET', 'TWILIO_VOICE_FROM_NUMBER'] as const;

export interface BridgeOptions {
  to: string; disclosure: Disclosure;
  /** Public https origin; needed for the audio copy and for the spoken notice. */
  publicOrigin: string | null;
  /** Null means no audio copy leaves the provider. */
  streamToken: string | null;
}
export interface HudPhone {
  configured(): boolean;
  /** Ring the owner. Returns the call id. */
  ring(): Promise<string>;
  bridge(sid: string, options: BridgeOptions): Promise<void>;
  status(sid: string): Promise<{ status: string; answeredBy: string | null }>;
  child(parentSid: string): Promise<{ sid: string; status: string } | null>;
  /** Read-only: a ring to the owner created since this time, for a ring whose answer was lost. */
  findRing(sinceMs: number): Promise<string | null>;
  hangUp(sid: string): Promise<void>;
}

const xml = (value: string) => value.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
const document = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;

export const holdTwiml = () => document(`<Pause length="${HOLD_SECONDS}"/>`);
export const noticeTwiml = () => document(`<Say>${xml(NOTICE_TEXT)}</Say>`);
export function hudBridgeTwiml({ to, disclosure, publicOrigin, streamToken }: BridgeOptions): string {
  if (!E164.test(to)) throw new ProviderRefused('The number to call is not valid.');
  if ((streamToken || disclosure === 'notice') && !publicOrigin) throw new ProviderRefused('The public address for calls is not set up.');
  const stream = streamToken ? `<Start><Stream url="${xml(`wss://${new URL(publicOrigin!).host}${MEDIA_PATH}/${streamToken}`)}" track="both_tracks"/></Start>` : '';
  const notice = disclosure === 'notice' ? ` url="${xml(new URL(NOTICE_PATH, publicOrigin!).href)}" method="GET"` : '';
  return document(`${stream}<Dial callerId="${xml(OWNER_CELL)}" timeLimit="${MAX_CALL_SECONDS}" timeout="${OTHER_RING_SECONDS}"><Number${notice}>${xml(to)}</Number></Dial>`);
}

export function twilioHudPhone(doppler: Pick<DopplerRuntime, 'get'>, fetcher: typeof fetch = fetch): HudPhone {
  const request = async (path: string, form?: Record<string, string>) => {
    const account = doppler.get('TWILIO_VOICE_ACCOUNT_SID'); const key = doppler.get('TWILIO_VOICE_API_KEY_SID'); const secret = doppler.get('TWILIO_VOICE_API_KEY_SECRET');
    if (!account || !key || !secret) throw new ProviderRefused('Phone calling is not set up.');
    const response = await fetcher(`https://api.twilio.com/2010-04-01/Accounts/${account}/${path}`, {
      method: form ? 'POST' : 'GET', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form) : undefined });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      // Provider error codes are safe to keep; bodies and credentials are not.
      const message = `Phone provider error (${response.status}${typeof body.code === 'number' ? `, code ${body.code}` : ''}).`;
      throw response.status >= 400 && response.status < 500 && response.status !== 408 ? new ProviderRefused(message) : new Error(message);
    }
    return body;
  };
  const callPath = (sid: string) => `Calls/${encodeURIComponent(sid)}.json`;
  const list = async (query: Record<string, string>) => {
    const { calls } = await request(`Calls.json?${new URLSearchParams(query)}`);
    if (!Array.isArray(calls)) throw new Error('Phone provider returned no call list.');
    return calls as Record<string, unknown>[];
  };
  return {
    configured: () => SECRETS.every((name) => !!doppler.get(name)) && E164.test(doppler.get('TWILIO_VOICE_FROM_NUMBER') ?? ''),
    async ring() {
      const from = doppler.get('TWILIO_VOICE_FROM_NUMBER');
      if (!from) throw new ProviderRefused('Phone calling is not set up.');
      const body = await request('Calls.json', { To: OWNER_CELL, From: from, Twiml: holdTwiml(), Timeout: String(OWNER_RING_SECONDS), TimeLimit: String(MAX_CALL_SECONDS),
        MachineDetection: 'DetectMessageEnd', AsyncAmd: 'true' });
      if (typeof body.sid !== 'string') throw new Error('Phone provider returned no call id.');
      return body.sid;
    },
    async bridge(sid, options) { await request(callPath(sid), { Twiml: hudBridgeTwiml(options) }); },
    async status(sid) {
      const body = await request(callPath(sid));
      return { status: String(body.status ?? 'unknown'), answeredBy: typeof body.answered_by === 'string' ? body.answered_by : null };
    },
    async child(parentSid) {
      const call = (await list({ ParentCallSid: parentSid })).find((c) => typeof c.sid === 'string');
      return call ? { sid: call.sid as string, status: String(call.status ?? 'unknown') } : null;
    },
    async findRing(sinceMs) {
      const from = doppler.get('TWILIO_VOICE_FROM_NUMBER');
      if (!from) return null;
      // Creation times have whole seconds; allow a little clock difference.
      const call = (await list({ To: OWNER_CELL, From: from, PageSize: '20' })).find((c) => typeof c.sid === 'string' && Date.parse(String(c.date_created)) >= sinceMs - 5_000);
      return call ? (call.sid as string) : null;
    },
    async hangUp(sid) { await request(callPath(sid), { Status: 'completed' }); },
  };
}
