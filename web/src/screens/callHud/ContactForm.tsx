import { useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { callHudApi, formatPhone, normalizeUsPhone } from '@/lib/callHud';
import type { ContactInput, HudContact } from '@/lib/callHudTypes';
import { ConfirmDialog } from './ConfirmDialog';

export function Field({ id, label, error, children }: { id: string; label: string; error?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-base font-medium sm:text-sm">{label}</label>
      {children}
      {error && <p id={`${id}-error`} role="alert" className="text-base text-destructive sm:text-sm">{error}</p>}
    </div>
  );
}

export function validateContact(input: ContactInput): { name?: string; phone?: string } {
  return {
    ...(input.name.trim() ? {} : { name: 'Enter a name.' }),
    ...(input.phone?.trim() && !normalizeUsPhone(input.phone) ? { phone: 'Enter a 10-digit US phone number, or leave it empty.' } : {}),
  };
}

/** Adds or edits one contact in place. */
export function ContactForm({ projectId, contact, onSaved, onDeleted, onCancel }: { projectId: string; contact: HudContact | null; onSaved: (contact: HudContact) => void; onDeleted: (id: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(contact?.name ?? '');
  const [accountName, setAccountName] = useState(contact?.accountName ?? '');
  const [phone, setPhone] = useState(formatPhone(contact?.phone ?? null));
  const [notes, setNotes] = useState(contact?.notes ?? '');
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const input: ContactInput = { projectId, name: name.trim(), accountName: accountName.trim(), phone: phone.trim() || null, notes: notes.trim() };
  const errors = checked ? validateContact(input) : {};
  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await work(); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (Object.keys(validateContact(input)).length) return;
    void attempt(async () => onSaved(contact ? await callHudApi.updateContact(contact.id, input) : await callHudApi.createContact(input)));
  };
  return (
    <form onSubmit={save} noValidate aria-label={contact ? `Edit ${contact.name}` : 'New contact'} className="flex flex-col gap-4 py-4">
      <Field id="contact-name" label="Name" error={errors.name}>
        <Input id="contact-name" name="name" type="text" autoComplete="off" className="h-11 sm:h-9" maxLength={120} value={name} aria-invalid={Boolean(errors.name)} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field id="contact-account" label="Company">
        <Input id="contact-account" name="account" type="text" autoComplete="off" className="h-11 sm:h-9" maxLength={120} value={accountName} onChange={(e) => setAccountName(e.target.value)} />
      </Field>
      <Field id="contact-phone" label="Phone" error={errors.phone}>
        <Input id="contact-phone" name="phone" type="tel" autoComplete="off" className="h-11 sm:h-9" maxLength={40} value={phone} aria-invalid={Boolean(errors.phone)} onChange={(e) => setPhone(e.target.value)} />
      </Field>
      <Field id="contact-notes" label="Notes">
        <Textarea id="contact-notes" name="notes" rows={2} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      {error && <p role="alert" className="text-base text-destructive sm:text-sm">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="secondary" className="h-11 px-4 text-base sm:h-8 sm:px-3 sm:text-sm" disabled={busy}>Save contact</Button>
        <Button type="button" variant="ghost" className="h-11 px-3 text-base sm:h-8 sm:text-sm" disabled={busy} onClick={onCancel}>Cancel</Button>
        {contact && <Button type="button" variant="ghost" className="ml-auto h-11 px-3 text-base text-destructive sm:h-8 sm:text-sm" disabled={busy} onClick={() => setDeleting(true)}>Delete</Button>}
      </div>
      {contact && (
        <ConfirmDialog open={deleting} title={`Delete ${contact.name}?`} action="Delete contact" onClose={() => setDeleting(false)}
          onConfirm={() => { setDeleting(false); void attempt(async () => { await callHudApi.deleteContact(contact.id); onDeleted(contact.id); }); }}>
          Notes from past calls are kept.
        </ConfirmDialog>
      )}
    </form>
  );
}
