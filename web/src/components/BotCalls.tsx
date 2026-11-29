import { useEffect, useRef, useState } from 'react';
import { Phone, PhoneOff } from 'lucide-react';
import { requestJson } from '@/lib/api';
import { BotAvatar } from './BotIdentity';
import { Button } from './ui/button';
import { Switch } from './ui/switch';
import { useLiveVoice } from './VoiceProvider';
import { ArcherCallSettings } from './ArcherCallSettings';

export type BotCallRing = { decisionId: string; conversationId: string; botName: string; question: string; remainingMs: number };
type Settings = { dnd: boolean; dndUntil: string | null; windowStart: string; windowEnd: string; timezone: string; bots: { conversationId: string; name: string; enabled: boolean }[];
  phone: string | null; phoneEnabled: boolean; phoneAvailable: boolean };
const POLL_MS = 4000;
const post = <T,>(path: string, body: unknown) => requestJson<T>(`/api/bot-calls/${path}`, { method: 'POST', body: JSON.stringify(body) });

/** The decision a tapped call notification points at, or null. */
export function answerCallTarget(hash: string): string | null {
  const match = /^#\/answer-call\/([^/?#]+)$/.exec(hash);
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); } catch { return null; }
}

const RINGTONE = '/sounds/bot-call.mp3';
let ringtone: HTMLAudioElement | null = null;
let primed = false;
/**
 * Browsers only let a page start sound after the person has touched it. On the first tap or key
 * press the ringtone element is played muted once, which lets a later ring play by itself. A real
 * audio element is used, not Web Audio, so the iPhone silent switch does not mute the ring.
 */
export function primeRingtone(): void {
  if (primed || typeof Audio === 'undefined') return;
  primed = true;
  try {
    ringtone = new Audio(RINGTONE);
    ringtone.preload = 'auto';
    ringtone.loop = true;
    ringtone.muted = true;
    const unlocked = ringtone;
    void unlocked.play().then(() => { if (unlocked.muted) { unlocked.pause(); unlocked.currentTime = 0; } }).catch(() => { primed = false; ringtone = null; });
  } catch { primed = false; ringtone = null; }
}
/** Rings until stopped. Stays silent, without error, when the page has never been touched. */
function startRingtone(): () => void {
  const audio = ringtone;
  if (!audio) return () => {};
  try {
    audio.muted = false; audio.volume = 0.7; audio.currentTime = 0;
    void audio.play().catch(() => {});
  } catch { /* the card still shows */ }
  return () => { try { audio.pause(); audio.currentTime = 0; audio.muted = true; } catch { /* nothing to stop */ } };
}

/**
 * A bot with a waiting question rings here first. Answer opens the live call on that
 * question; Decline or no answer leaves the question on the desk and the bot tries later.
 */
export function BotCallRing({ enabled }: { enabled: boolean }) {
  const voice = useLiveVoice();
  const [ring, setRing] = useState<BotCallRing | null>(null);
  const [error, setError] = useState('');
  const active = useRef(true);
  const serial = useRef(0);
  useEffect(() => {
    if (!enabled) { setRing(null); return; }
    let alive = true;
    let polling = false;
    let controller: AbortController | null = null;
    const touched = () => { active.current = true; primeRingtone(); };
    const poll = async () => {
      if (!alive || polling) return;
      polling = true;
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 15000);
      const seq = ++serial.current;
      const wasActive = active.current; active.current = false;
      try {
        const next = await requestJson<{ ring: BotCallRing | null }>('/api/bot-calls/poll', {
          method: 'POST', body: JSON.stringify({ active: wasActive }), signal: controller.signal,
        });
        if (alive && seq === serial.current) setRing(next.ring);
      } catch { if (wasActive) active.current = true; }
      finally { polling = false; controller = null; window.clearTimeout(timeout); }
    };
    // A tapped call notification lands on #/answer-call/<decision>: ring it here, then show its card.
    const tapped = () => {
      const id = answerCallTarget(window.location.hash);
      if (!id) return;
      window.location.replace(`#/bots/${encodeURIComponent(id)}`);
      ++serial.current;
      void post<{ ring: BotCallRing | null }>('ring', { decisionId: id })
        .then(next => { if (alive) { setRing(next.ring); if (!next.ring) setError('That call is no longer waiting. The question is on your desk.'); } })
        .catch(() => {});
    };
    tapped();
    void poll();
    const timer = window.setInterval(() => void poll(), POLL_MS);
    const wake = () => { tapped(); void poll(); };
    window.addEventListener('pointerdown', touched, true);
    window.addEventListener('keydown', touched, true);
    window.addEventListener('focus', wake);
    window.addEventListener('hashchange', tapped);
    window.addEventListener('voice-session-ended', wake);
    return () => {
      alive = false; ++serial.current; window.clearInterval(timer);
      controller?.abort();
      window.removeEventListener('pointerdown', touched, true);
      window.removeEventListener('keydown', touched, true);
      window.removeEventListener('focus', wake);
      window.removeEventListener('hashchange', tapped);
      window.removeEventListener('voice-session-ended', wake);
    };
  }, [enabled]);
  const ringing = ring && !voice.pinnedId ? ring : null;
  const key = ringing?.decisionId;
  useEffect(() => {
    if (!key) return;
    // Load the call screen while it rings so Answer connects straight away.
    void import('../screens/LiveVoice').catch(() => {});
    const stop = startRingtone();
    // The server ends the ring; this only covers a tab that cannot reach it.
    const timeout = window.setTimeout(() => setRing(current => current?.decisionId === key ? null : current), (ringing?.remainingMs ?? 0) + POLL_MS);
    return () => { stop(); window.clearTimeout(timeout); };
  }, [key]);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(''), 6000);
    return () => window.clearTimeout(timer);
  }, [error]);
  const answer = () => {
    if (!ringing) return;
    const call = ringing;
    ++serial.current; setRing(null);
    // Opened inside the tap so the microphone and audio start without a second press.
    voice.open(call.conversationId, call.decisionId, { incoming: true });
    void post('answer', { decisionId: call.decisionId }).catch(() => {});
  };
  const decline = () => {
    if (!ringing) return;
    const id = ringing.decisionId;
    ++serial.current; setRing(null);
    void post('decline', { decisionId: id }).catch(() => {});
  };
  if (!ringing) return error ? <p role="status" className="fixed bottom-[calc(env(safe-area-inset-bottom)+8.5rem)] right-3 z-50 max-w-[min(22rem,calc(100vw-1.5rem))] rounded-xl border bg-background p-3 text-sm lg:bottom-20">{error}</p> : null;
  return <section role="alertdialog" aria-label={`${ringing.botName} is calling`} className="fixed bottom-[calc(env(safe-area-inset-bottom)+8.5rem)] right-3 z-50 flex w-[min(22rem,calc(100vw-1.5rem))] flex-col gap-3 rounded-2xl border bg-background p-4 shadow-xl lg:bottom-20">
    <div className="flex items-center gap-3">
      <span className="motion-safe:animate-pulse"><BotAvatar id={ringing.conversationId} name={ringing.botName} /></span>
      <div className="min-w-0">
        <p className="text-base font-medium sm:text-sm">{ringing.botName} is calling</p>
        <p className="line-clamp-2 break-words text-base text-muted-foreground sm:text-sm">{ringing.question}</p>
      </div>
    </div>
    <div className="flex gap-2">
      <Button type="button" className="min-h-11 flex-1 bg-green-600 text-white hover:bg-green-500" onClick={answer}><Phone className="size-4" /> Answer</Button>
      <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={decline}><PhoneOff className="size-4" /> Decline</Button>
    </div>
  </section>;
}

/** Minutes from now until the next given hour, Eastern time (calling hours are Eastern too). Never zero. */
export function minutesUntilEastern(hour: number, now = new Date()) {
  const [h = 0, m = 0] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':').map(Number);
  const left = (hour * 60 - (h * 60 + m) + 1440) % 1440;
  return left || 1440;
}
/** "3:42 PM", or "Mon 8:00 AM" when the pause ends on a later day. */
export function pausedUntilLabel(iso: string, now = new Date()) {
  const at = new Date(iso);
  const day = (d: Date) => d.toLocaleDateString('en-US', { timeZone: 'America/New_York' });
  return at.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', ...(day(at) === day(now) ? {} : { weekday: 'short' }) });
}

/** Who may ring you, and when. Personal settings: they change nobody else's calls and no bot's access. */
export function BotCallSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let alive = true;
    void requestJson<Settings>('/api/bot-calls/settings').then(s => { if (alive) { setSettings(s); setPhone(s.phone ?? ''); } }).catch(e => { if (alive) setError((e as Error).message); });
    return () => { alive = false; };
  }, []);
  const save = async (change: Record<string, unknown>) => {
    setBusy(true); setError('');
    try { const next = await post<Settings>('settings', change); setSettings(next); setPhone(next.phone ?? ''); setNotice(''); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const until = settings?.dndUntil ?? null;
  useEffect(() => {
    // When a timed pause runs out, show the pause buttons again without a reload.
    if (!until) return;
    const t = setTimeout(() => setSettings(s => s && s.dndUntil === until ? { ...s, dndUntil: null } : s), Math.max(0, Math.min(new Date(until).getTime() - Date.now(), 2 ** 31 - 1)));
    return () => clearTimeout(t);
  }, [until]);
  if (!settings) return <p role={error ? 'alert' : 'status'} className="border-b p-3 text-sm text-muted-foreground">{error || 'Loading call settings…'}</p>;
  const time = 'min-h-11 rounded-md border bg-background px-2 text-base';
  return <div className="max-h-[60%] space-y-3 overflow-y-auto border-b p-3 text-base sm:text-sm">
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex items-center justify-between gap-3">
      <div><p className="font-medium">Do not disturb</p><p className="text-muted-foreground">No bot rings you. Questions still line up here.</p></div>
      <Switch checked={settings.dnd} disabled={busy} aria-label="Do not disturb" onCheckedChange={() => void save({ dnd: !settings.dnd })} />
    </div>
    {!settings.dnd && (settings.dndUntil
      ? <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3">
          <p role="status">Paused until {pausedUntilLabel(settings.dndUntil)}</p>
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void save({ dndMinutes: 0 })}>Resume calls</Button>
        </div>
      : <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Pause for</span>
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void save({ dndMinutes: 60 })}>1 hour</Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void save({ dndMinutes: 120 })}>2 hours</Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void save({ dndMinutes: minutesUntilEastern(8) })}>Until 8 AM</Button>
        </div>)}
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2">Call me from<input type="time" name="call-window-start" className={time} value={settings.windowStart} disabled={busy} onChange={e => { if (e.target.value) void save({ windowStart: e.target.value }); }} /></label>
      <label className="flex items-center gap-2">to<input type="time" name="call-window-end" className={time} value={settings.windowEnd} disabled={busy} onChange={e => { if (e.target.value) void save({ windowEnd: e.target.value }); }} /></label>
    </div>
    <p className="text-muted-foreground">Eastern time. Outside these hours a bot can still ring while you are using Veneer. Missed decision calls are retried every 15 minutes; other calls aren’t automatically redialed.</p>
    {settings.phoneAvailable && <div className="space-y-2 rounded-xl border p-3">
      <div className="flex items-center justify-between gap-3">
        <div><p className="font-medium">Call my phone</p><p className="text-muted-foreground">When you are away from Veneer, bots phone you instead of ringing here. Only inside your calling hours.</p></div>
        <Switch checked={settings.phoneEnabled} disabled={busy || !settings.phone} aria-label="Call my phone" onCheckedChange={() => void save({ phoneEnabled: !settings.phoneEnabled })} />
      </div>
      <label className="flex flex-wrap items-center gap-2">Phone number
        <input type="tel" name="call-phone" autoComplete="tel" inputMode="tel" placeholder="(574) 555-0100" className={`${time} min-w-0 flex-1`} value={phone} disabled={busy} onChange={e => setPhone(e.target.value)} />
        <Button type="button" variant="outline" disabled={busy || phone.trim() === (settings.phone ?? '')} onClick={() => void save({ phone: phone.trim() })}>Save</Button>
      </label>
      {settings.phone && <Button type="button" variant="outline" disabled={busy} onClick={() => { setBusy(true); setError(''); setNotice('');
        void post('test-phone', {}).then(() => setNotice('Calling your phone now. It can take a few seconds to ring.')).catch(e => setError((e as Error).message)).finally(() => setBusy(false)); }}><Phone className="size-4" /> Call my phone now</Button>}
      {notice && <p role="status" className="text-muted-foreground">{notice}</p>}
    </div>}
    {settings.phone==='+15743708714'&&settings.bots.some(b=>b.conversationId==='f4131f81-27c5-4332-902a-a0d9873dfeb9')&&<ArcherCallSettings phoneEnabled={settings.phoneEnabled} botEnabled={!!settings.bots.find(b=>b.conversationId==='f4131f81-27c5-4332-902a-a0d9873dfeb9')?.enabled}/>}
    <p className="font-medium">Bots that can call me</p>
    {!settings.bots.length && <p className="text-muted-foreground">No bots yet.</p>}
    <ul className="space-y-1">
      {settings.bots.map(bot => <li key={bot.conversationId} className="flex min-h-11 items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2"><BotAvatar id={bot.conversationId} name={bot.name} /><span className="truncate">{bot.name}</span></span>
        <Switch checked={bot.enabled} disabled={busy} aria-label={`${bot.name} can call me`} onCheckedChange={() => void save({ bot: { conversationId: bot.conversationId, enabled: !bot.enabled } })} />
      </li>)}
    </ul>
  </div>;
}
