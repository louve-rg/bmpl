'use client';

import { useState } from 'react';
import { pickupOverrideSchema } from '@bmpl/validation';
import { api, type ApiError } from '../lib/api';
import { Alert, Button, Field, Input, Textarea } from './ui';

/**
 * MDF-ADMIN-CONFIRM-PICKUP: `POST /admin/orders/vendor-orders/:vendorOrderId/confirm-pickup`
 * (`PickupService.adminConfirmPickup`) was complete and tested on the API
 * side with no caller anywhere in apps/admin — a vendor whose pickup PIN has
 * locked out after 5 wrong attempts is told by the server's own refusal text
 * (`PickupService.verifyPin`, pickup.service.ts) to "ask an admin to
 * confirm", and the admin console had no button to do it with. This panel is
 * that button. Modelled on PR #1061's `ShipmentCancelPanel` — the accepted
 * house pattern for a destructive admin override control — rather than a
 * new design.
 *
 * GATING: the route is `@RequirePermission('orders.manage')`, read directly
 * off the decorator on `AdminOrdersController.confirmPickup`
 * (admin-orders.controller.ts) — NOT the controller-level `orders.read` that
 * only gates read access; NestJS's `Reflector.getAllAndOverride` means the
 * method-level decorator replaces the class-level one entirely
 * (`PermissionsGuard.canActivate`, apps/api/src/auth/guards.ts), so
 * `orders.manage` is the WHOLE requirement, not an addition to `orders.read`.
 * That happens to be the exact permission the parent page already resolves
 * into its own `canManage` state via its existing `/me` call — this panel
 * does not make a second request for it; the trigger that mounts this panel
 * is gated on that same `canManage` in the parent, so a caller without the
 * permission never sees the trigger and this component never mounts for
 * them — fail closed.
 *
 * WHAT CONFIRMING ACTUALLY DOES — read from `adminConfirmPickup` and the
 * `finalize()` it shares with the vendor's own PIN-verified path
 * (pickup.service.ts:96-250) before writing a word of this panel's copy:
 *  - The vendor-order moves to PICKED_UP.
 *  - Inventory is finalized exactly once: real on-hand stock is decremented
 *    for every tracked line, the same real decrement a genuine PIN-verified
 *    pickup causes — this is NOT a dry run or a status-only flag flip.
 *  - A `VENDOR_ORDER_PICKED_UP` audit row is written with this reason and
 *    `override: true`.
 *  - The customer and vendor are both notified the order was collected.
 *  - Internal settlement runs immediately after (`SettlementService.settleVendorOrder`)
 *    — the vendor and any driver earning tied to this vendor-order get paid
 *    out, exactly as they would from a real PIN confirmation. The ONLY thing
 *    this override skips is the customer presenting their PIN; every
 *    financial and stock effect is identical.
 *  - This cannot be undone from this screen or any other.
 *
 * CONFIRMATION: never a single click and never only a browser `confirm()`
 * dialog — the operator must type this vendor-order's own order number,
 * exact match (the human-readable identifier already shown on this page,
 * not the opaque database id), before the button enables at all. A reason is
 * also required (`pickupOverrideSchema`, the server's own rule — `min(1)`
 * trimmed, NOT the 4-character floor `OrderResolution`'s cancel/release
 * actions use; those are a different schema) and is carried into the audit
 * row above.
 *
 * ELIGIBILITY: mirrors `adminConfirmPickup`'s own refusal and nothing more
 * (`canOfferAdminConfirmPickup` in the parent page) — in particular this
 * panel does NOT re-check pickup-PIN lockout state, because the server
 * itself does not gate the override on it (`adminConfirmPickup` never reads
 * `pickupPinAttempts`, pickup.service.ts:96-106). `pickupPinAttempts` and
 * `readyForPickupAt` are now exposed on the admin order read (#1065,
 * `orders.service.ts:1271-1272`) and are passed in below purely as display
 * context — same convention as #1061's `custodyTransferred` on
 * `ShipmentCancelPanel`: computed/read by the caller, rendered here, never
 * read by the enable/disable logic for the confirm button. The lockout
 * threshold shown is `PICKUP_PIN_MAX_ATTEMPTS` read directly from the
 * server's own constant (`apps/api/src/orders/pickup.service.ts:19`), not a
 * guess from UI copy that happens to mention "5" elsewhere.
 */
const PICKUP_PIN_MAX_ATTEMPTS = 5; // apps/api/src/orders/pickup.service.ts:19 — informational only, never a gate here.
export function AdminConfirmPickupPanel({
  vendorOrderId,
  orderNumber,
  pickupPinAttempts,
  readyForPickupAt,
  onClose,
  onConfirmed,
}: {
  vendorOrderId: string;
  orderNumber: string;
  /** Informational only -- see the component docstring. Never a gate on the button. Absent on an older cached read. */
  pickupPinAttempts?: number | null;
  /** Informational only -- see the component docstring. Never a gate on the button. Absent on an older cached read. */
  readyForPickupAt?: string | null;
  onClose: () => void;
  onConfirmed: () => Promise<void>;
}) {
  const [typedOrderNumber, setTypedOrderNumber] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const orderNumberMatches = typedOrderNumber.trim() === orderNumber;
  const check = pickupOverrideSchema.safeParse({ reason: reason.trim() });
  const pinLockedOut = pickupPinAttempts != null && pickupPinAttempts >= PICKUP_PIN_MAX_ATTEMPTS;

  async function confirm() {
    if (!orderNumberMatches || !check.success) return;
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/admin/orders/vendor-orders/${vendorOrderId}/confirm-pickup`, check.data);
      setDone(true);
      await onConfirmed();
    } catch (e) {
      setErr((e as ApiError).message ?? 'That pickup could not be confirmed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Confirm pickup without PIN">
      <div data-theme="light" className="w-full max-w-md rounded-bmpl-xl border border-slate-200 bg-white p-5 shadow-bmpl-lg">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-belize-navy">Confirm pickup for {orderNumber}</h2>
          {!done && (
            <button onClick={onClose} className="text-[color:var(--bmpl-text-muted-strong)] hover:text-slate-600" aria-label="Close">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="h-5 w-5">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
        </div>

        {done ? (
          <Alert tone="success" title="Pickup confirmed">
            This order is now marked collected, stock has been finalized, and settlement has been triggered — exactly as a real PIN confirmation would.
          </Alert>
        ) : (
          <div className="space-y-4">
            <Alert tone="warning" title="This moves real money and real stock, and cannot be undone">
              <ul className="mt-1 list-disc space-y-1 pl-4">
                <li>
                  {pickupPinAttempts == null
                    ? "This order's pickup PIN attempt count isn't available on this read."
                    : pinLockedOut
                      ? `The customer's pickup PIN is locked out (${pickupPinAttempts} of ${PICKUP_PIN_MAX_ATTEMPTS} wrong attempts) — this is the case this override exists for.`
                      : `The customer's pickup PIN is NOT locked out yet (${pickupPinAttempts} of ${PICKUP_PIN_MAX_ATTEMPTS} wrong attempts). Confirming now bypasses a PIN that still works.`}
                </li>
                {readyForPickupAt !== undefined && (
                  <li>
                    {readyForPickupAt
                      ? `Marked ready for pickup at ${new Date(readyForPickupAt).toLocaleString()}.`
                      : 'Not yet marked ready for pickup by the vendor.'}
                  </li>
                )}
                <li>Stock is finalized now: real on-hand inventory is decremented, the same as a genuine PIN-verified pickup.</li>
                <li>Settlement runs immediately after — the vendor (and any driver earning tied to this order) gets paid out.</li>
                <li>The customer and vendor are both notified the order was collected.</li>
                <li>This skips the customer&apos;s pickup PIN. Every other effect is identical to a real confirmed pickup.</li>
                <li>A permanent audit record of this override, with your reason, will be written.</li>
              </ul>
            </Alert>

            <Field label="Reason" hint="Recorded in the audit trail.">
              <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this pickup being confirmed without the PIN?" />
            </Field>
            {!check.success && reason.length > 0 && (
              <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{check.error.issues[0]?.message ?? 'Say why.'}</p>
            )}

            <Field label={`Type "${orderNumber}" to confirm`} hint="This is the only way to enable the confirm button.">
              <Input
                value={typedOrderNumber}
                onChange={(e) => setTypedOrderNumber(e.target.value)}
                placeholder={orderNumber}
                autoComplete="off"
                aria-label="Type the order number to confirm"
              />
            </Field>

            {err && <p className="text-sm font-medium text-red-600">{err}</p>}

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={onClose} disabled={busy}>
                Back
              </Button>
              <Button size="sm" variant="primary" onClick={() => void confirm()} disabled={busy || !orderNumberMatches || !check.success}>
                {busy ? 'Confirming…' : 'Confirm pickup'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
