'use client';

import { useState } from 'react';
import { type ApiError } from '../lib/api';
import { ordersApi } from '../lib/orders';
import { Alert, Button, Card, Field, Spinner, Textarea } from './ui';

type Status = 'PENDING' | 'PREPARING' | 'READY_FOR_PICKUP' | 'PICKED_UP' | 'CANCELLED';

/**
 * VEND-ORDER-DECLINE: the vendor's self-service way to say they cannot
 * fulfil this one vendor-order (out of stock, etc.), closing the sharp edge
 * Stanley found -- once the vendor presses "Start preparing" the customer's
 * own cancel window is gone, so until this existed NOBODY could stop the
 * order from here. `reason` is optional, shown only to the customer in their
 * own notification (VendorFulfilmentService.decline) -- it is never passed
 * to dispatch, a driver or a carrier (STD §3).
 */
function DeclineControl({ vendorOrderId, onDeclined }: { vendorOrderId: string; onDeclined: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <Button type="button" variant="ghost" size="sm" className="text-red-600 hover:bg-red-50" onClick={() => setOpen(true)}>
        Can’t fulfil this order?
      </Button>
    );
  }

  async function submit() {
    if (
      !window.confirm(
        'Decline this order? Its reserved stock is released and its delivery is cancelled. The customer is notified and the rest of their order is unaffected. This cannot be undone.',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await ordersApi.vendorDecline(vendorOrderId, reason.trim() || null);
      onDeclined();
    } catch (e) {
      setError((e as ApiError).message || 'That didn’t go through. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 border-t border-slate-100 pt-3">
      <Field label="Reason (optional — shown to the customer)" htmlFor="decline-reason">
        <Textarea
          id="decline-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={2}
          maxLength={500}
          placeholder="e.g. Out of stock on one item"
        />
      </Field>
      {error && (
        <Alert tone="error" className="mt-2">
          {error}
        </Alert>
      )}
      <div className="mt-2 flex gap-2">
        <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={submit}>
          {busy ? 'Declining…' : 'Decline order'}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setOpen(false)}>
          Never mind
        </Button>
      </div>
    </div>
  );
}

/**
 * The vendor's fulfilment controls for a DELIVERY order.
 *
 * This is the missing half of the dead end M26.3 set out to fix: the API could
 * move a delivery order through preparation and hand it to dispatch, but the
 * vendor had no button to do it with, so the order still went nowhere.
 *
 * Two steps, in the order a vendor actually works: acknowledge the order and
 * start packing, then say it's packed. The second one is what releases the job
 * to a driver, so it is deliberately the more committing-looking action and
 * spells out what happens next — a vendor should never wonder whether pressing
 * it summoned a driver.
 *
 * PICKUP orders keep VendorPickupPanel, which already works.
 */
export function VendorFulfilmentPanel({
  vendorOrderId,
  status,
  deliveryStatus = null,
  onChanged,
}: {
  vendorOrderId: string;
  status: Status;
  /**
   * Real OrderDelivery.status. VendorOrder.status never advances past
   * READY_FOR_PICKUP for a DELIVERY order (the status machine ends there —
   * see VendorFulfilmentService's own doc) so without this the vendor kept
   * reading "packed and waiting for a driver" after the driver had already
   * delivered: actively false, the same class of defect as the zero-location
   * "everything is caught up" copy (TERM-STAFF-SILENT-ZERO-LOCATIONS). It
   * also matches VendorFulfilmentService.decline's own collected-check, so
   * decline is withdrawn here rather than offered and then refused.
   */
  deliveryStatus?: string | null;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<'prepare' | 'ready' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(step: 'prepare' | 'ready') {
    setBusy(step);
    setError(null);
    try {
      if (step === 'prepare') await ordersApi.vendorStartPreparing(vendorOrderId);
      else await ordersApi.vendorMarkReady(vendorOrderId);
      onChanged();
    } catch (e) {
      const err = e as ApiError;
      // A 404 here means the ROUTE is missing, not the order — the API has not
      // caught up with this build. Web and API deploy independently, so that
      // window is real, and "Request failed" would send a vendor hunting for a
      // problem with their own order. Say what is actually happening.
      setError(
        err.status === 404
          ? 'Order fulfilment isn’t available yet — this feature is still rolling out. Your order is safe; please try again shortly.'
          : err.message || 'That didn’t go through. Please try again.',
      );
    } finally {
      setBusy(null);
    }
  }

  if (status === 'CANCELLED') return null;

  // Matches VendorFulfilmentService.decline's own collected-check: once the
  // goods are with the customer, declining is withdrawn here rather than
  // offered and then refused.
  const collected = status === 'PICKED_UP' || deliveryStatus === 'DELIVERED';

  // Once the order is out for delivery the driver owns it; VendorDeliveryPanel
  // shows progress and there is nothing left for the vendor to press here.
  if (status === 'READY_FOR_PICKUP' || status === 'PICKED_UP') {
    const delivered = deliveryStatus === 'DELIVERED';
    return (
      <Card className="p-4">
        <p className="bmpl-label">Fulfilment</p>
        <Alert tone="success" className="mt-2">
          {status === 'PICKED_UP'
            ? 'Collected by the driver and on its way to the customer.'
            : delivered
              ? 'Delivered to the customer.'
              : 'Packed and waiting for a driver. You’ll be notified when one is on the way.'}
        </Alert>
        {!collected && <DeclineControl vendorOrderId={vendorOrderId} onDeclined={onChanged} />}
      </Card>
    );
  }

  return (
    <Card className="p-4">
      <p className="bmpl-label">Fulfilment</p>
      <p className="mt-1 text-sm text-slate-500">
        {status === 'PENDING'
          ? 'Let the customer know you’ve seen their order and started putting it together.'
          : 'When everything is packed, mark it ready and we’ll find a driver automatically.'}
      </p>

      {error && (
        <Alert tone="error" className="mt-3">
          {error}
        </Alert>
      )}

      {/* Stacks on narrow screens; full-width targets so a phone in one hand at a
          counter is not a precision exercise. */}
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        {status === 'PENDING' && (
          <Button
            type="button"
            variant="outline"
            className="w-full sm:w-auto"
            disabled={busy !== null}
            onClick={() => run('prepare')}
          >
            {busy === 'prepare' ? <Spinner className="h-4 w-4" /> : 'Start preparing'}
          </Button>
        )}
        <Button
          type="button"
          className="w-full sm:w-auto"
          disabled={busy !== null}
          onClick={() => run('ready')}
        >
          {busy === 'ready' ? <Spinner className="h-4 w-4" /> : 'Mark ready for driver'}
        </Button>
      </div>

      {!collected && <DeclineControl vendorOrderId={vendorOrderId} onDeclined={onChanged} />}
    </Card>
  );
}
