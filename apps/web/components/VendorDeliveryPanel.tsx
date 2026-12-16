'use client';

import { useEffect, useState } from 'react';
import {
  deliveriesApi,
  hasLiveDeliveryAssignment,
  isDelivered,
  isFinishedDelivery,
  type DeliveryProof,
  type VendorDeliveryDetail,
} from '../lib/deliveries';
import type { ApiError } from '../lib/api';
import {
  DeliveryStepper,
  DeliveryEventLog,
  DriverCard,
  ProofOfDelivery,
} from './DeliveryTracker';
import { Alert, Button, Card, Spinner, StatusBadge } from './ui';

/* -------------------------------------------------- vendor pickup PIN reveal */

/** MDF-1806: the vendor-side twin of DELIVERY_CODE_PENDING — the pickup code
 *  is written with the driver's assignment, so there is nothing to reveal
 *  before one holds the job. */
const PICKUP_CODE_PENDING = 'The pickup code appears here once a driver is assigned.';

function PickupCodeReveal({
  deliveryId,
  liveAssignment,
}: {
  deliveryId: string;
  /** Is a driver holding this delivery right now — see
   *  `hasLiveDeliveryAssignment`, which is also what decides whether this
   *  control is rendered at all. */
  liveAssignment: boolean;
}) {
  const [pin, setPin] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notIssued, setNotIssued] = useState(false);

  async function reveal() {
    setBusy(true);
    setErr(null);
    setNotIssued(false);
    try {
      const res = await deliveriesApi.vendorPickupPin(deliveryId);
      if (res.verificationStatus === 'VERIFIED') {
        setVerified(true);
        setPin(null);
      } else if (!res.pickupPin) {
        // Still reachable with liveAssignment true — the driver can decline,
        // or an admin can cancel, between load and click. Tell the vendor,
        // do not fail silently.
        setNotIssued(true);
      } else {
        setPin(res.pickupPin);
      }
    } catch {
      setErr('Could not load the pickup code.');
    } finally {
      setBusy(false);
    }
  }

  if (verified) {
    return <p className="text-xs font-medium text-emerald-700">Pickup code verified.</p>;
  }

  if (!liveAssignment || notIssued) {
    return <p className="text-xs text-slate-500">{PICKUP_CODE_PENDING}</p>;
  }

  return (
    <div>
      {pin ? (
        <div>
          <p className="font-mono text-2xl font-bold tracking-[0.3em] text-belize-navy">{pin}</p>
          <p className="mt-1 text-xs text-slate-500">Give this code to the driver at pickup.</p>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" onClick={reveal} disabled={busy}>
          {busy ? 'Loading…' : 'Show pickup code'}
        </Button>
      )}
      {err && <p className="mt-1 text-xs text-red-600">{err}</p>}
    </div>
  );
}

/* --------------------------------------------------------------- main panel */

export function VendorDeliveryPanel({ deliveryId }: { deliveryId: string }) {
  const [data, setData] = useState<VendorDeliveryDetail | null>(null);
  const [proof, setProof] = useState<DeliveryProof | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let active = true;
    deliveriesApi
      .vendorGet(deliveryId)
      .then((d) => {
        if (!active) return;
        setData(d);
        setState('ready');
        if (isDelivered(d.status)) {
          deliveriesApi
            .vendorProof(deliveryId)
            .then((p) => active && setProof(p))
            .catch(() => active && setProof(null));
        }
      })
      .catch((e) => {
        if (!active) return;
        setState((e as ApiError).status === 404 ? 'ready' : 'error');
      });
    return () => {
      active = false;
    };
  }, [deliveryId]);

  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <p className="bmpl-label">Delivery progress</p>
        {data && <StatusBadge status={data.status} />}
      </div>

      {state === 'loading' && (
        <div className="flex items-center gap-2 text-sm text-slate-500">
          <Spinner className="h-4 w-4" /> Loading delivery…
        </div>
      )}
      {state === 'error' && <Alert tone="warning">Couldn’t load delivery progress right now.</Alert>}

      {state === 'ready' && data && (
        <div className="space-y-4">
          <p className="text-sm font-medium text-belize-navy">{data.statusLabel}</p>

          <DriverCard driver={data.driver} vehicle={data.vehicle} />

          <DeliveryStepper status={data.status} timeline={data.timeline} />

          {/* MDF-1809: see the matching comment in DeliveryTracker — "not
              delivered" also admits CANCELLED, which is why a cancelled
              delivery kept offering a dead pickup code. */}
          {data.pickupVerificationStatus !== 'VERIFIED' && !isFinishedDelivery(data.status) && (
            <PickupCodeReveal
              deliveryId={deliveryId}
              liveAssignment={hasLiveDeliveryAssignment(data.status)}
            />
          )}
          {data.pickupVerificationStatus === 'VERIFIED' && (
            <p className="text-xs font-medium text-emerald-700">Pickup code verified.</p>
          )}

          {proof && <ProofOfDelivery proof={proof} />}

          <DeliveryEventLog timeline={data.timeline} />
        </div>
      )}
    </Card>
  );
}
