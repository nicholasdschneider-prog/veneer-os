import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Phone, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { BUSINESS_ONLY, callHudApi, formatPhone, packLine, validateLaunch, type LaunchForm } from '@/lib/callHud';
import type { Disclosure, HudCallView, HudContact, HudPackStatus, HudWorkspace } from '@/lib/callHudTypes';
import { cn } from '@/lib/utils';
import { ContactForm, Field } from './ContactForm';

const WORKSPACE_KEY = 'vp-calls-workspace';
const remembered = () => { try { return localStorage.getItem(WORKSPACE_KEY); } catch { return null; } };
const remember = (id: string) => { try { localStorage.setItem(WORKSPACE_KEY, id); } catch { /* storage unavailable */ } };

const radio = 'size-5 shrink-0 accent-blue-600 sm:size-4';
const NOTICES: { value: Disclosure; label: string; detail: string }[] = [
  { value: 'self', label: 'I’ll say it myself', detail: 'You are reminded when the call connects.' },
  { value: 'notice', label: 'Play a notice', detail: 'They hear “This call is transcribed for notes” first.' },
];

/** Quiet status of the prepared cards for whoever is about to be called. */
export function CardsLine({ status, error, onPrepare }: { status: HudPackStatus | null; error: string; onPrepare: () => void }) {
  const canPrepare = Boolean(status) && status!.status !== 'building';
  return (
    <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-8">
      <p role="status" className="text-base text-muted-foreground tabular-nums sm:text-sm">{error || packLine(status)}</p>
      {canPrepare && <Button type="button" variant="ghost" className="h-11 text-base sm:h-8 sm:text-sm" onClick={onPrepare}>{status!.status === 'ready' ? 'Refresh' : status!.status === 'failed' ? 'Try again' : 'Prepare cards'}</Button>}
    </div>
  );
}

export function LaunchOptions({ transcribe, disclosure, businessOnly, onTranscribe, onDisclosure }: { transcribe: boolean; disclosure: Disclosure; businessOnly: boolean; onTranscribe: () => void; onDisclosure: (value: Disclosure) => void }) {
  return (
    <div className="flex flex-col gap-4">
      {businessOnly && <p className="rounded-xl bg-muted p-4 text-base font-medium">{BUSINESS_ONLY}</p>}
      <div className="flex items-center justify-between gap-4">
        <p className="text-base font-medium">Transcribe this call</p>
        <Switch checked={transcribe} onCheckedChange={onTranscribe} aria-label="Transcribe this call" />
      </div>
      {transcribe ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-base font-medium">Notice</legend>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
            {NOTICES.map((option) => (
              <label key={option.value} className="flex min-h-11 items-center justify-center rounded-lg px-2 text-center text-base has-checked:bg-background has-checked:font-medium has-focus-visible:outline-2 has-focus-visible:outline-ring sm:min-h-9">
                <input type="radio" name="disclosure" value={option.value} checked={disclosure === option.value} onChange={() => onDisclosure(option.value)} className="sr-only" />
                {option.label}
              </label>
            ))}
          </div>
          <p className="text-base text-pretty text-muted-foreground sm:text-sm">{NOTICES.find((n) => n.value === disclosure)?.detail}</p>
        </fieldset>
      ) : <p className="text-base text-muted-foreground">Nothing is saved from this call. Cards appear only when you search.</p>}
    </div>
  );
}

export function Launcher({ workspaces, onStarted, onFailed, onTarget }: { workspaces: HudWorkspace[]; onStarted: (call: HudCallView) => void; onFailed: () => void; onTarget: (projectId: string, contactId: string | null) => void }) {
  const [projectId, setProjectId] = useState(() => { const saved = remembered(); return workspaces.some((w) => w.id === saved) ? saved! : workspaces[0]?.id ?? ''; });
  const [contacts, setContacts] = useState<HudContact[] | null>(null);
  const [contactId, setContactId] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [transcribe, setTranscribe] = useState(true);
  const [disclosure, setDisclosure] = useState<Disclosure>('self');
  const [pack, setPack] = useState<HudPackStatus | null>(null);
  const [packError, setPackError] = useState('');
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [contactsError, setContactsError] = useState('');
  const contact = contacts?.find((c) => c.id === contactId) ?? null;

  useEffect(() => {
    if (!projectId) return;
    let on = true;
    setContacts(null);
    setContactsError('');
    callHudApi.contacts(projectId)
      .then((list) => { if (on) { setContacts(list); setContactId(list[0]?.id ?? null); } })
      .catch((e: Error) => { if (on) { setContacts([]); setContactsError(e.message); } });
    return () => { on = false; };
  }, [projectId]);

  useEffect(() => { onTarget(projectId, contactId); }, [projectId, contactId, onTarget]);

  const [packRound, setPackRound] = useState(0);
  const loaded = contacts !== null;
  useEffect(() => {
    if (!projectId || !loaded) return;
    let on = true;
    let timer: ReturnType<typeof setTimeout>;
    setPack(null);
    setPackError('');
    const load = async () => {
      let building = false;
      try {
        const status = await callHudApi.pack(projectId, contactId);
        if (!on) return;
        setPack(status);
        setPackError('');
        building = status.status === 'building';
      } catch { if (on) setPackError('Cards could not be checked'); }
      if (on) timer = setTimeout(() => void load(), building ? 3000 : 30_000);
    };
    void load();
    return () => { on = false; clearTimeout(timer); };
  }, [projectId, contactId, loaded, packRound]);
  const prepare = useCallback(async () => {
    setPack((p) => ({ status: 'building', pack: p?.pack ?? null, error: null }));
    try { await callHudApi.refreshPack(projectId, contactId); setPackRound((n) => n + 1); }
    catch (e) { setPack({ status: 'failed', pack: null, error: null }); setPackError((e as Error).message); }
  }, [projectId, contactId]);

  const form: LaunchForm = { projectId, contact, name, phone, transcribe, disclosure };
  const { errors } = checked ? validateLaunch(form) : { errors: {} as ReturnType<typeof validateLaunch>['errors'] };
  const start = async (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    const { input } = validateLaunch(form);
    if (!input || busy) return;
    setBusy(true);
    setError('');
    try { onStarted(await callHudApi.start(input)); }
    catch (e) { setError((e as Error).message); setBusy(false); onFailed(); }
  };
  const choose = (id: string | null) => { setContactId(id); setEditing(null); setPhone(''); setChecked(false); };
  const saved = (next: HudContact) => { setContacts((list) => (list?.some((c) => c.id === next.id) ? list.map((c) => (c.id === next.id ? next : c)) : [...(list ?? []), next])); choose(next.id); };
  const removed = (id: string) => { const rest = (contacts ?? []).filter((c) => c.id !== id); setContacts(rest); choose(contactId === id ? rest[0]?.id ?? null : contactId); };
  const businessOnly = workspaces.find((w) => w.id === projectId)?.businessOnly ?? false;
  const phoneField = (label: string) => (
    <Field id="call-phone" label={label} error={errors.phone}>
      <Input id="call-phone" name="phone" type="tel" autoComplete="off" className="h-11 sm:h-9" maxLength={40} value={phone} aria-invalid={Boolean(errors.phone)} onChange={(e) => setPhone(e.target.value)} />
    </Field>
  );

  return (
    <div className="flex flex-col gap-5 sm:gap-7">
      <Field id="call-workspace" label="Workspace" error={errors.workspace}>
        <span className="inline-grid grid-cols-[1fr_--spacing(8)]">
          <select id="call-workspace" name="workspace" value={projectId} onChange={(e) => { setProjectId(e.target.value); remember(e.target.value); choose(null); }}
            className="col-span-full row-start-1 h-11 appearance-none rounded-lg border border-input bg-transparent pr-8 pl-3 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30">
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <svg viewBox="0 0 8 5" width="8" height="5" fill="none" aria-hidden="true" className="pointer-events-none col-start-2 row-start-1 place-self-center"><path d="M.5.5 4 4 7.5.5" className="stroke-current" /></svg>
        </span>
      </Field>

      <section aria-labelledby="who-heading" className="flex flex-col gap-1">
        <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-8">
          <h2 id="who-heading" className="text-base font-medium sm:text-sm">Who are you calling?</h2>
          {editing !== 'new' && <Button type="button" variant="ghost" className="h-11 text-base sm:h-8 sm:text-sm" onClick={() => setEditing('new')}><Plus />Add contact</Button>}
        </div>
        {editing === 'new' && <ContactForm projectId={projectId} contact={null} onSaved={saved} onDeleted={removed} onCancel={() => setEditing(null)} />}
        {contactsError && <p role="alert" className="text-base text-destructive sm:text-sm">{contactsError}</p>}
        {contacts === null ? <p className="py-3 text-base text-muted-foreground">Loading contacts</p> : (
          <ul role="list" className={cn('divide-y divide-foreground/10 border-y border-foreground/10', !editing && 'max-h-76 overflow-y-auto sm:max-h-120')}>
            {contacts.map((c) => (
              <li key={c.id}>
                {editing === c.id ? <ContactForm projectId={projectId} contact={c} onSaved={saved} onDeleted={removed} onCancel={() => setEditing(null)} /> : (
                  <div className="flex items-center gap-2">
                    <label className="flex min-w-0 flex-1 items-start gap-3 py-3 text-base">
                      <span className="flex h-lh items-center"><input type="radio" name="contact" value={c.id} checked={contactId === c.id} onChange={() => choose(c.id)} className={radio} /></span>
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-medium">{c.name}</span>
                        <span className="truncate text-muted-foreground tabular-nums">{[c.accountName, formatPhone(c.phone)].filter(Boolean).join(', ') + (c.phone ? '' : c.accountName ? ', no number saved' : 'No number saved')}</span>
                      </span>
                    </label>
                    <Button type="button" variant="ghost" className="h-11 text-base text-muted-foreground sm:h-8 sm:text-sm" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c.id)}>Edit</Button>
                  </div>
                )}
              </li>
            ))}
            <li>
              <label className="flex items-start gap-3 py-3 text-base">
                <span className="flex h-lh items-center"><input type="radio" name="contact" value="" checked={contactId === null} onChange={() => choose(null)} className={radio} /></span>
                <span>Type a name and number</span>
              </label>
            </li>
          </ul>
        )}
        {contact && !contact.phone && editing !== contact.id && <div className="pt-3">{phoneField(`Number for ${contact.name}`)}</div>}
        {loaded && !contact && (
          <div className="grid gap-4 pt-3 sm:grid-cols-2">
            <Field id="call-name" label="Name" error={errors.name}>
              <Input id="call-name" name="name" type="text" autoComplete="off" className="h-11 sm:h-9" maxLength={120} value={name} aria-invalid={Boolean(errors.name)} onChange={(e) => setName(e.target.value)} />
            </Field>
            {phoneField('Phone')}
          </div>
        )}
        <CardsLine status={pack} error={packError} onPrepare={() => void prepare()} />
      </section>

      <form onSubmit={(e) => void start(e)} className="contents">
        <LaunchOptions transcribe={transcribe} disclosure={disclosure} businessOnly={businessOnly} onTranscribe={() => setTranscribe((v) => !v)} onDisclosure={setDisclosure} />
        {/* Always in reach on a phone, with the floating question button's place left free below it. */}
        <div className="flex flex-col gap-2 max-md:sticky max-md:bottom-0 max-md:z-10 max-md:-mx-4 max-md:bg-background max-md:px-4 max-md:pt-2 max-md:pb-19 sm:max-md:-mx-8 sm:max-md:px-8">
          {error && <p role="alert" className="text-base text-destructive sm:text-sm">{error}</p>}
          <button type="submit" disabled={busy || !loaded} className="inline-flex h-14 items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 text-lg font-medium text-white hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:opacity-50">
            <Phone className="size-5 shrink-0" aria-hidden="true" />{busy ? 'Starting' : contact ? `Call ${contact.name}` : 'Call'}
          </button>
        </div>
      </form>
    </div>
  );
}
