'use client';

import { useState } from 'react';
import { api, type ApiError } from '../../../../../lib/api';
import { Field, Textarea } from '../../../../../components/ui';
import { ConfirmDialog } from '../../../../../components/ConfirmDialog';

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
    <ConfirmDialog
      open
      title={`Cancel ${trip.reference}?`}
      description="Riders with a requested or confirmed seat on this departure are cancelled with it, and any driver and vehicle assigned to it are released. This cannot be undone."
      confirmLabel="Cancel departure"
      cancelLabel="Keep departure"
      busy={busy}
      error={err}
      onConfirm={() => void submit()}
      onClose={onClose}
    >
      <Field label="Reason (optional)" htmlFor="cancel-trip-reason" hint="Recorded on the departure. Up to 500 characters.">
        <Textarea id="cancel-trip-reason" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </ConfirmDialog>
  );
}
