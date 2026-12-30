'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { shippingApi, type ShipmentView } from '../../../../lib/shipping';
import { ShipmentJourney } from '../../../../components/shipping/ShipmentJourney';
import { ShareTrackingLink } from '../../../../components/shipping/ShareTrackingLink';
import { RecipientInstructions } from '../../../../components/shipping/RecipientInstructions';
import { SenderCollectionCode } from '../../../../components/shipping/SenderCollectionCode';
import { AvailabilityWindows } from '../../../../components/shipping/AvailabilityWindows';
import { RoutingProposalConfirm } from '../../../../components/shipping/RoutingProposalConfirm';
import { Alert, Button, Field, LoadingRow, Textarea } from '../../../../components/ui';
import { ConfirmDialog } from '../../../../components/ConfirmDialog';
import type { ApiError } from '../../../../lib/api';
import { cancelShipmentSchema } from '@bmpl/validation';

/**
 * Tracking one shipment.
 *
 * Refreshed on focus rather than on a timer: somebody checking on a parcel opens
 * the tab, looks, and goes away again. Polling every few seconds would spend
 * their data on a status that changes a handful of times over several days.
 */
export default function TrackShipmentPage() {
  const params = useParams<{ reference: string }>();
  const reference = decodeURIComponent(String(params.reference ?? ''));

  const [shipment, setShipment] = useState<ShipmentView | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelErr, setCancelErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setShipment(await shippingApi.track(reference));
      setErr(null);
    } catch (e) {
      setErr(
        (e as ApiError).status === 404
          ? 'We could not find a shipment with that reference on your account.'
          : 'We could not load this shipment just now.',
      );
    } finally {
      setLoading(false);
    }
  }, [reference]);

  /** MDF-1783: out-of-date terminal hours re-read the shipment on their own. Quiet: a failure leaves the neutral label. */
  const refreshHours = useCallback(() => {
    shippingApi.track(reference).then(setShipment, () => undefined);
  }, [reference]);

  useEffect(() => {
    void load();
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  async function cancel() {
    if (!shipment) return;
    const check = cancelShipmentSchema.safeParse({ reason: cancelReason });
    if (!check.success) {
      setCancelErr(check.error.issues[0]?.message ?? 'Say why it is being cancelled.');
      return;
    }
    setCancelErr(null);
    setCancelling(true);
    try {
      setShipment(await shippingApi.cancel(shipment.id, check.data.reason));
      setCancelDialogOpen(false);
      setCancelReason('');
    } catch (e) {
      setCancelErr((e as ApiError).message ?? 'We could not cancel this shipment.');
    } finally {
      setCancelling(false);
    }
  }

  // Cancellable only while nothing has moved. Once a leg is under way the
  // customer is told to contact support instead of being shown a button that
  // will refuse them.
  const canCancel =
    shipment != null &&
    !shipment.cancelledAt &&
    shipment.legs.every((l) => l.status === 'PENDING' || l.status === 'READY');

  return (
    <div className="mx-auto max-w-2xl">
      <Link href="/dashboard/shipments" className="text-sm text-[color:var(--bmpl-link)] hover:underline">
        ← All shipments
      </Link>

      {loading && <LoadingRow className="mt-6" />}
      {err && (
        <Alert tone="warning" className="mt-6">
          {err}
        </Alert>
      )}

      {shipment && (
        <div className="mt-4 space-y-4">
          <ShipmentJourney shipment={shipment} onRefreshHours={refreshHours} />

          {/* A proposal (staff-prepared return/reroute) can only exist while
              the leg it's against reads EXCEPTION — gating the fetch on that
              avoids a wasted request + a harmless-but-noisy 404 on every
              ordinary shipment (BMPL-364/375). */}
          {shipment.status === 'EXCEPTION' && <RoutingProposalConfirm shipmentId={shipment.id} onConfirmed={load} />}

          {/* The recipient has no account and no channel of their own — the
              sender hands them the link. Shown only once the API has minted a
              token for this shipment. */}
          {shipment.recipientTrackingToken && !shipment.cancelledAt && (
            <ShareTrackingLink token={shipment.recipientTrackingToken} reference={shipment.reference} />
          )}

          {!shipment.cancelledAt && !shipment.deliveredAt && <RecipientInstructions reference={shipment.reference} />}

          {/* REL-CODE-UNREACHABLE-NO-CONTACT: the only way a recipient with
              no email or phone on file ever learns their collection code —
              the sender reads it here and passes it on. Renders nothing
              when there is no code and no hold message (SenderCollectionCode's
              own guard). */}
          <SenderCollectionCode code={shipment.collectionCode} holdMessage={shipment.collectionHoldMessage} />

          {!shipment.cancelledAt && <AvailabilityWindows shipment={shipment} onUpdated={setShipment} />}

          {canCancel && (
            <div className="mt-4">
              <Button onClick={() => setCancelDialogOpen(true)} disabled={cancelling} className="min-h-[44px] w-full sm:w-auto">
                {cancelling ? 'Cancelling…' : 'Cancel this shipment'}
              </Button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={cancelDialogOpen}
        title="Cancel this shipment?"
        description="This cannot be undone. The sender and recipient are notified."
        confirmLabel="Cancel this shipment"
        cancelLabel="Keep this shipment"
        busy={cancelling}
        error={cancelErr}
        onConfirm={cancel}
        onClose={() => {
          setCancelDialogOpen(false);
          setCancelErr(null);
        }}
      >
        <Field label="Why is this shipment being cancelled?" htmlFor="shipment-cancel-reason">
          <Textarea
            id="shipment-cancel-reason"
            rows={3}
            value={cancelReason}
            onChange={(e) => setCancelReason(e.target.value)}
            disabled={cancelling}
            placeholder="Say why — at least 4 characters."
          />
        </Field>
      </ConfirmDialog>
    </div>
  );
}
