'use client';

import { useState, type FormEvent } from 'react';
import { isRecipientContactEditable } from '@bmpl/shared';
import { updateRecipientContactSchema } from '@bmpl/validation';
import { shippingApi, type ShipmentView } from '../../lib/shipping';
import { Alert, Button, Field, Input } from '../ui';
import type { ApiError } from '../../lib/api';

/**
 * The sender's way to add or correct the recipient's name, phone or email after
 * booking (PATCH /shipping/:reference/recipient-contact). The API never sends
 * the recipient's email back to the sender, so that field always starts blank
 * and blank means "leave it as it is". Saving may email the recipient the
 * tracking link (never a code), so the copy does not claim nothing was sent.
 */
export function RecipientContactCorrection({
  shipment,
  onUpdated,
}: {
  shipment: ShipmentView;
  onUpdated: (s: ShipmentView) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  if (!isRecipientContactEditable(shipment.status)) return null;

  const current = { name: shipment.destination.name ?? '', phone: shipment.destination.phone ?? '' };

  function start() {
    setName(current.name);
    setPhone(current.phone);
    setEmail('');
    setErr(null);
    setSaved(false);
    setOpen(true);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const changed = (value: string, was: string) => (value.trim() && value.trim() !== was ? value.trim() : undefined);
    const check = updateRecipientContactSchema.safeParse({
      name: changed(name, current.name),
      phone: changed(phone, current.phone),
      email: changed(email, ''),
    });
    if (!check.success) {
      setErr(check.error.issues[0]?.message ?? 'Check the details and try again.');
      return;
    }
    setErr(null);
    setBusy(true);
    try {
      onUpdated(await shippingApi.updateRecipientContact(shipment.reference, check.data));
      setOpen(false);
      setSaved(true);
    } catch (e) {
      setErr((e as ApiError).message ?? 'We could not save those details.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-theme="light" className="rounded-bmpl-xl border border-slate-200 bg-white p-4 shadow-bmpl-sm sm:p-5">
      <h2 className="text-sm font-semibold text-slate-900">Recipient details</h2>
      <p className="mt-1 text-sm text-slate-600">
        Wrong phone number, or no email on the booking? You can fix it until the shipment is finished. An email lets your
        recipient ask for their code from the tracking link without a BML account.
      </p>

      {saved && (
        <Alert tone="success" className="mt-3">
          Saved. Share the tracking link with them so they can ask for their code. We may also have emailed it to them.
        </Alert>
      )}

      {!open ? (
        <Button variant="outline" className="mt-3 min-h-[44px] w-full sm:w-auto" onClick={start}>
          Correct recipient details
        </Button>
      ) : (
        <form noValidate onSubmit={submit} className="mt-3 space-y-3">
          <Field label="Recipient name" htmlFor="recipient-name">
            <Input id="recipient-name" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
          </Field>
          <Field label="Recipient phone" htmlFor="recipient-phone">
            <Input id="recipient-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} disabled={busy} />
          </Field>
          <Field label="Recipient email" htmlFor="recipient-email" hint="Leave blank to keep what is already on the booking.">
            <Input id="recipient-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy} />
          </Field>
          {err && <Alert tone="warning">{err}</Alert>}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button type="submit" disabled={busy} className="min-h-[44px]">
              {busy ? 'Saving…' : 'Save changes'}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} className="min-h-[44px]" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
