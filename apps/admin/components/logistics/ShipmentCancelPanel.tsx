'use client';

import { useEffect, useRef, useState } from 'react';
import { cancelShipmentSchema } from '@bmpl/validation';
import { api, type ApiError } from '../../lib/api';
import { Alert, Button, Field, Input, Textarea } from '../ui';
import { useBodyScrollLock } from '../../lib/use-body-scroll-lock';
import { useDialogFocusTrap } from '../../lib/use-dialog-focus-trap';

/**
 * MDF-SHIP-CANCEL: `POST /admin/logistics/shipments/:id/cancel` was complete
 * and tested on the API side with no caller anywhere in apps/admin — a
 * customer whose shipment is already moving is told by the product itself
 * "Contact support to stop it" (shipment.service.ts, `cancel()`'s own
 * non-staff refusal), and support had no button to do it with. This panel is
 * that button.
 *
 * GATING: the route is `@RequirePermission('logistics.manage')` — read
 * directly off the decorator in shipping.controller.ts, not assumed from
 * logistics.operate (the permission that mounts the rest of this page's
 * controls) and not guessed. This page has already had operate/manage drift
 * once (ExceptionResolution's confirm step, BMPL-364) — `canManage` here is
 * the same `/me` read the parent already does for that panel, checked again
 * on its own rather than inferred from `canOperate`. The trigger that
 * mounts this panel at all lives in the parent page and is gated on the
 * same `canManage`, so a caller without the permission never sees the
 * trigger and this component never mounts for them — fail closed, same
 * convention as every other write affordance on this screen.
 *
 * WHAT CANCELLING ACTUALLY DOES — read from `cancel()`'s full body
 * (shipment.service.ts:4506-4681) before writing a word of this panel's
 * copy, not guessed from the endpoint's name:
 *  - Every open leg and leg offer on the shipment is marked CANCELLED.
 *  - Any driver currently assigned to or offered a leg is released from the
 *    job and notified it is gone from their queue.
 *  - A `SHIPMENT_CANCELLED` audit row is written, unconditionally.
 *  - The held payment is released back to the customer ONLY when no leg has
 *    yet had real custody of the parcel (BMPL-183) — once a courier or a hub
 *    has actually taken it, the fee already earned stands; cancelling does
 *    not refund it and does not charge anything new either. `custodyTransferred`
 *    is computed by the PARENT from this same shipment's own custody trail
 *    (`custody.some(c => c.fromHolder != null)`, the identical signal the
 *    server itself uses) and passed in here purely as information for the
 *    operator — it never gates the button; staff cancelling a moving
 *    shipment is the entire reason this control exists (BMPL-183's own
 *    non-staff refusal is staff-only bypassed at the API, not re-decided here).
 *  - This cannot be undone from this screen or any other.
 *
 * CONFIRMATION: never a single click and never only a browser `confirm()`
 * dialog (both easy to fire by accident on a control this destructive) — the
 * operator must type the shipment's own reference, exact match, before the
 * button enables at all. A reason is also required (`cancelShipmentSchema`,
 * the same `min(4)` floor the API itself enforces) and is carried in the
 * audit row above.
 */
export function ShipmentCancelPanel({
  shipmentId,
  reference,
  custodyTransferred,
  onClose,
  onCancelled,
}: {
  shipmentId: string;
  reference: string;
  /** Informational only — see the component docstring. Never a gate on the button. */
  custodyTransferred: boolean;
  onClose: () => void;
  onCancelled: () => Promise<void>;
}) {
  const [typedReference, setTypedReference] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);

  // MDF sprint (platform-wide cancellation confirmation): this panel already
  // had the stricter type-the-reference confirmation this family of dialogs
  // needs for a no-refund, no-undo staff action (see docstring above) — what
  // it lacked was the accessibility every cancellation pop-up now gets
  // (BMPL-208's focus trap / body scroll lock, same as ConfirmDialog).
  useDialogFocusTrap({ open: true, containerRef, initialFocusRef: containerRef });
  useBodyScrollLock(true);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const referenceMatches = typedReference.trim() === reference;
  const check = cancelShipmentSchema.safeParse({ reason: reason.trim() });

  async function confirm() {
    if (!referenceMatches || !check.success) return;
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/admin/logistics/shipments/${shipmentId}/cancel`, check.data);
      setDone(true);
      await onCancelled();
    } catch (e) {
      setErr((e as ApiError).message ?? 'That shipment could not be cancelled.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Cancel shipment"
    >
      <div data-theme="light" className="w-full max-w-md rounded-bmpl-xl border border-slate-200 bg-white p-5 shadow-bmpl-lg">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-belize-navy">Cancel shipment {reference}</h2>
          {!done && (
            <button onClick={onClose} className="text-[color:var(--bmpl-text-muted-strong)] hover:text-slate-600" aria-label="Close">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="h-5 w-5">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
        </div>

        {done ? (
          <Alert tone="success" title="Shipment cancelled">
            Every open leg and offer on this shipment is now cancelled, and any assigned driver has been released and notified.
          </Alert>
        ) : (
          <div className="space-y-4">
            <Alert tone="warning" title="This is destructive and cannot be undone">
              <ul className="mt-1 list-disc space-y-1 pl-4">
                <li>Every open leg and leg offer on this shipment will be marked cancelled.</li>
                <li>Any driver currently assigned to or offered a leg will be released from the job and notified it is gone.</li>
                <li>
                  {custodyTransferred
                    ? 'A leg on this shipment already shows real custody leaving the sender, so the delivery fee already earned stands — cancelling will NOT refund it.'
                    : 'No leg on this shipment shows the parcel having actually been picked up yet, so the full held payment will be released back to the customer.'}
                </li>
                <li>A permanent audit record of this cancellation will be written.</li>
              </ul>
            </Alert>

            <Field label="Reason" hint="Recorded in the audit trail.">
              <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this shipment being cancelled?" />
            </Field>
            {!check.success && reason.length > 0 && (
              <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{check.error.issues[0]?.message ?? 'Say why.'}</p>
            )}

            <Field label={`Type "${reference}" to confirm`} hint="This is the only way to enable the cancel button.">
              <Input
                value={typedReference}
                onChange={(e) => setTypedReference(e.target.value)}
                placeholder={reference}
                autoComplete="off"
                aria-label="Type the shipment reference to confirm"
              />
            </Field>

            {err && <p className="text-sm font-medium text-red-600">{err}</p>}

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={onClose} disabled={busy}>
                Back
              </Button>
              <Button size="sm" variant="primary" onClick={() => void confirm()} disabled={busy || !referenceMatches || !check.success}>
                {busy ? 'Cancelling…' : 'Cancel shipment'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
