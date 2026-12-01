'use client';

import { useState } from 'react';
import { api, type ApiError } from '../../../../../lib/api';
import { Button, Field, Textarea } from '../../../../../components/ui';

/**
 * Cancel one departure (POST /admin/passengers/trips/:id/cancel). The server
 * is the authority on what may be cancelled (only a departure that has not
 * begun) and its refusal is shown verbatim. It also cancels the riders'
 * bookings WITH the departure -- said here, up front, because that is the
 * consequence the operator is actually choosing. No fee or refund exists in
 * this system and none is implied.
 */
export function CancelTripModal({
  trip,
  onClose,
  onDone,
}: {
  trip: { id: string; reference: string };
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/admin/passengers/trips/${trip.id}/cancel`, reason.trim() ? { reason: reason.trim() } : {});
      onDone();
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not cancel this departure.');
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Cancel departure ${trip.reference}`}
    >
      <div data-theme="light" className="w-full max-w-md rounded-bmpl-xl border border-slate-200 bg-white p-5 shadow-bmpl-lg">
        <h2 className="mb-2 text-base font-semibold text-belize-navy">Cancel {trip.reference}?</h2>
        <p className="mb-4 text-sm text-slate-600">
          Riders with a requested or confirmed seat on this departure are cancelled with it, and any driver and vehicle
          assigned to it are released. This cannot be undone.
        </p>
        <Field label="Reason (optional)" htmlFor="cancel-trip-reason" hint="Recorded on the departure. Up to 500 characters.">
          <Textarea id="cancel-trip-reason" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        {err && (
          <p className="mt-3 text-sm font-medium text-red-600" role="alert">
            {err}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={onClose} disabled={busy}>
            Keep departure
          </Button>
          <Button size="sm" variant="primary" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Cancelling…' : 'Cancel departure'}
          </Button>
        </div>
      </div>
    </div>
  );
}
