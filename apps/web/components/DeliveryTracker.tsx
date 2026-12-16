'use client';

import { useEffect, useState } from 'react';
import { money } from '../lib/cart';
import {
  deliveriesApi,
  DELIVERY_STEPS,
  hasLiveDeliveryAssignment,
  isDelivered,
  isFinishedDelivery,
  type CustomerDeliveryDetail,
  type DeliveryDriver,
  type DeliveryProof,
  type DeliveryTimelineEvent,
  type DeliveryVehicle,
} from '../lib/deliveries';
import type { DeliveryEstimate } from '../lib/orders';
import type { ApiError } from '../lib/api';
import { deliveryStatusDisplay } from '../lib/delivery-stage';
import { contactMailto } from '../lib/contact';
import { Alert, Button, Spinner, StatusBadge } from './ui';
import { Avatar } from './Avatar';

/* ------------------------------------------------------------ shared bits */

/** Vertical stepper across the canonical delivery journey. Any stage already
 *  reached (per the timeline) or at/under the current status index is marked
 *  done; steps that don't match the live enum simply stay upcoming. */
export function DeliveryStepper({
  status,
  timeline,
}: {
  status: string;
  timeline: DeliveryTimelineEvent[];
}) {
  const reached = new Set<string>([status, ...timeline.map((t) => t.toStatus)]);
  const currentIndex = DELIVERY_STEPS.findIndex((s) => s.key === status);

  return (
    <ol className="relative">
      {DELIVERY_STEPS.map((step, i) => {
        const done = reached.has(step.key) || (currentIndex >= 0 && i < currentIndex);
        const current = step.key === status;
        const last = i === DELIVERY_STEPS.length - 1;
        return (
          <li key={step.key} className="flex gap-3">
            <div className="flex flex-col items-center">
              <span
                aria-hidden
                className={`mt-0.5 flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                  current
                    ? 'border-belize-blue bg-belize-blue'
                    : done
                      ? 'border-emerald-500 bg-emerald-500'
                      : 'border-slate-300 bg-white'
                }`}
              />
              {!last && (
                <span className={`w-0.5 flex-1 ${done ? 'bg-emerald-500' : 'bg-slate-200'}`} style={{ minHeight: 18 }} />
              )}
            </div>
            <span
              className={`pb-3 text-sm ${
                current ? 'font-semibold text-belize-navy' : done ? 'text-slate-600' : 'text-[color:var(--bmpl-text-muted-strong)]'
              }`}
            >
              {step.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Actual recorded event history (authoritative). */
export function DeliveryEventLog({ timeline }: { timeline: DeliveryTimelineEvent[] }) {
  if (timeline.length === 0) return null;
  return (
    <div>
      <p className="bmpl-label mb-2">History</p>
      <ul className="space-y-2">
        {[...timeline]
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          .map((t, i) => (
            <li key={i} className="text-xs text-slate-500">
              <span className="font-medium text-slate-700">{t.toStatus.replace(/_/g, ' ')}</span>
              {t.actorRole ? <span> · {t.actorRole.toLowerCase()}</span> : null}
              <span> · {new Date(t.createdAt).toLocaleString()}</span>
              {t.note ? <p className="text-[color:var(--bmpl-text-muted-strong)]">{t.note}</p> : null}
            </li>
          ))}
      </ul>
    </div>
  );
}

export function DriverCard({ driver, vehicle }: { driver: DeliveryDriver | null; vehicle: DeliveryVehicle | null }) {
  if (!driver && !vehicle) return null;
  const vehicleSummary = vehicle
    ? [vehicle.color, vehicle.make, vehicle.model].filter(Boolean).join(' ') ||
      vehicle.type ||
      null
    : null;
  return (
    // data-theme="light" resets the adaptive-token scope for this card: it's
    // a literal, always-opaque bg-slate-50. Reached from three hosts --
    // this file's own DeliveryTracker (apps/web/app/orders/[id], no glass
    // scope, already light, so this is a no-op reassertion there),
    // ShipmentJourney (apps/web/app/dashboard/shipments/[reference], glass)
    // and VendorDeliveryPanel (apps/web/app/dashboard/orders/[id], glass) --
    // without this, the "N deliveries" text reads the glass-ambient value
    // on the two glass hosts. "light" is correct on every host, unlike
    // #516's data-theme="glass" choice for a fixed-white surface, which was
    // wrong on its own non-glass host and had to be undone in #523.
    <div data-theme="light" className="flex items-center gap-3 rounded-bmpl-md border border-slate-100 bg-slate-50 px-3 py-2.5 text-sm">
      {driver && (
        <Avatar
          name={driver.displayName}
          src={driver.avatarUrl}
          initials={driver.initials}
          size="md"
        />
      )}
      <div className="min-w-0">
        {driver && (
          <p className="font-medium text-belize-navy">
            {driver.displayName}
            {driver.ratingAverage != null && (
              <span className="ml-2 font-normal text-slate-500">★ {driver.ratingAverage.toFixed(1)}</span>
            )}
            {driver.completedDeliveries != null && (
              <span className="ml-2 font-normal text-[color:var(--bmpl-text-muted-strong)]">· {driver.completedDeliveries} deliveries</span>
            )}
          </p>
        )}
        {vehicle && (
          <p className="mt-0.5 text-slate-500">
            {vehicleSummary}
            {vehicle.licencePlate ? ` · ${vehicle.licencePlate}` : ''}
          </p>
        )}
      </div>
      {/* Vehicle photo, when the vehicle itself has cleared review (BMPL-180).
          A broken/expired signed URL degrades to nothing, never a broken-image
          icon next to someone's door code. */}
      {vehicle?.photoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={vehicle.photoUrl}
          alt=""
          className="ml-auto h-12 w-16 shrink-0 rounded-bmpl-md object-cover"
          onError={(e) => {
            e.currentTarget.style.display = 'none';
          }}
        />
      )}
    </div>
  );
}

export function ProofOfDelivery({ proof }: { proof: DeliveryProof }) {
  return (
    <div className="rounded-bmpl-md border border-emerald-200 bg-emerald-50 px-3 py-2.5">
      <p className="text-sm font-semibold text-emerald-800">Delivered</p>
      <p className="mt-0.5 text-xs text-emerald-700">
        {proof.recipientName ? `Received by ${proof.recipientName}` : 'Recipient not recorded'}
        {proof.deliveredAt ? ` · ${new Date(proof.deliveredAt).toLocaleString()}` : ''}
      </p>
      {proof.podPhotoUrls.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {proof.podPhotoUrls.map((url, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={i}
              src={url}
              alt={`Proof of delivery ${i + 1}`}
              className="h-16 w-16 rounded-bmpl-md border border-emerald-200 object-cover"
            />
          ))}
        </div>
      )}
    </div>
  );
}

function estimateText(estimate: DeliveryEstimate | null): string | null {
  if (!estimate) return null;
  return estimate.label ?? `${estimate.minHours}–${estimate.maxHours} h`;
}

/* -------------------------------------------------- customer PIN reveal */

/** MDF-1806: shown instead of the reveal control while no code exists yet.
 *  The code is created with the driver's assignment, so before that there is
 *  nothing to reveal — the button used to be offered anyway, fetch null, and
 *  re-render identically, which read to the customer as a broken button. */
const DELIVERY_CODE_PENDING = 'Your delivery code appears here once a driver is assigned.';

function DeliveryCodeReveal({
  deliveryId,
  liveAssignment,
}: {
  deliveryId: string;
  /** Is a driver holding this delivery right now — see
   *  `hasLiveDeliveryAssignment`. True exactly while `OrderDelivery.deliveryPin`
   *  holds a code for the CURRENT assignment, so it answers "is there a code
   *  to reveal?" for every status, terminal ones included. */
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
      const res = await deliveriesApi.pin(deliveryId);
      if (res.verificationStatus === 'VERIFIED') {
        setVerified(true);
        setPin(null);
      } else if (!res.deliveryPin) {
        // Reachable even with liveAssignment true: the driver can decline,
        // or an admin can cancel, between this page loading and the click.
        // Say so rather than re-rendering the same button and leaving the
        // customer guessing.
        setNotIssued(true);
      } else {
        setPin(res.deliveryPin);
      }
    } catch {
      setErr('Could not load your delivery code.');
    } finally {
      setBusy(false);
    }
  }

  if (verified) {
    return <p className="text-xs font-medium text-emerald-700">Delivery code verified.</p>;
  }

  if (!liveAssignment || notIssued) {
    return <p className="text-xs text-slate-500">{DELIVERY_CODE_PENDING}</p>;
  }

  return (
    <div>
      {pin ? (
        <div>
          <p className="font-mono text-2xl font-bold tracking-[0.3em] text-belize-navy">{pin}</p>
          <p className="mt-1 text-xs text-slate-500">Share this code with your driver on arrival.</p>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" onClick={reveal} disabled={busy}>
          {busy ? 'Loading…' : 'Show delivery code'}
        </Button>
      )}
      {err && <p className="mt-1 text-xs text-red-600">{err}</p>}
    </div>
  );
}

/* ------------------------------------------------------------- main view */

export function DeliveryTracker({ deliveryId }: { deliveryId: string }) {
  const [data, setData] = useState<CustomerDeliveryDetail | null>(null);
  const [proof, setProof] = useState<DeliveryProof | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let active = true;
    deliveriesApi
      .get(deliveryId)
      .then((d) => {
        if (!active) return;
        setData(d);
        setState('ready');
        if (isDelivered(d.status)) {
          deliveriesApi
            .proof(deliveryId)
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
    <div className="border-t border-slate-100 px-4 py-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <p className="bmpl-label">Delivery tracking</p>
        {data && <StatusBadge status={data.status} />}
      </div>

      {state === 'loading' && (
        <div className="flex items-center gap-2 text-sm text-slate-500">
          <Spinner className="h-4 w-4" /> Loading tracking…
        </div>
      )}
      {state === 'error' && <Alert tone="warning">Couldn’t load delivery tracking right now.</Alert>}

      {state === 'ready' && data && (
        <div className="space-y-4">
          <p className="text-sm font-medium text-belize-navy">
            {/* Prefer the pre-dispatch stage sentence when the API names one
                (BMPL-128/129) — statusLabel says "Awaiting driver" from the
                moment of checkout, before the store has even packed. The rule
                lives once in lib/delivery-stage.ts; do not restate it here. */}
            {(() => {
              const display = deliveryStatusDisplay(data);
              return display.kind === 'stage' ? display.label : data.statusLabel;
            })()}
            {estimateText(data.estimate) && (
              <span className="ml-2 font-normal text-slate-500">· Est. {estimateText(data.estimate)}</span>
            )}
          </p>

          <DriverCard driver={data.driver} vehicle={data.vehicle} />

          <DeliveryStepper status={data.status} timeline={data.timeline} />

          {/* MDF-1809: "not DELIVERED" also admitted CANCELLED, so a cancelled
              delivery kept offering a dead code. Two questions, deliberately
              separate: is the delivery over at all (say nothing), and is a
              driver holding it right now (button, else explanation). */}
          {!isFinishedDelivery(data.status) && (
            <DeliveryCodeReveal
              deliveryId={deliveryId}
              liveAssignment={hasLiveDeliveryAssignment(data.status)}
            />
          )}

          {proof && <ProofOfDelivery proof={proof} />}

          <DeliveryEventLog timeline={data.timeline} />

          <div className="flex items-center gap-2 border-t border-slate-100 pt-3">
            <a
              href={contactMailto('Delivery help')}
              className="text-xs font-medium text-belize-blue hover:underline"
            >
              Contact support
            </a>
            <span className="text-xs text-[color:var(--bmpl-text-muted-strong)]">for help with this delivery</span>
          </div>
        </div>
      )}
    </div>
  );
}
