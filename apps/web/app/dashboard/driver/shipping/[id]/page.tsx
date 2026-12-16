'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api, type ApiError } from '../../../../../lib/api';
import { tripMapPoints } from '../../../../../lib/trip-map';
import { formatWindow } from '../../../../../lib/availability-window';
import { uploadFile } from '../../../../../lib/uploads';
import { driverLegAction, isExceptionBlocked, showsOwnHandoffCode } from '@bmpl/shared';
import { pickupPhotoSection, reportIssueState } from '../../../../../lib/driver-shipping-job';
import { hubHoursSummary, type HubHoursStatus } from '../../../../../lib/shipping';
import { useLiveHubHours } from '../../../../../lib/use-live-hub-hours';
import { amountWithoutCurrency } from '../../../../../lib/driver-fee';
import {
  Alert,
  Button,
  Card,
  Label,
  PageHeader,
  Spinner,
  StatusBadge,
  StickyActionBar,
} from '../../../../../components/ui';
import { DriverBreadcrumb } from '../../../../../components/driver/DriverBreadcrumb';
import { ExpandableRouteMap } from '../../../../../components/maps/ExpandableRouteMap';

/**
 * One shipment courier leg, from the driver's side.
 *
 * Deliberately the same shape as the marketplace job screen — two blocks, "1 ·
 * Collect from" and "2 · Deliver to", a navigate button on each, then one
 * primary action. A driver switching between a store run and a parcel leg should
 * not have to relearn the page; only the words inside it change.
 *
 * REPORT AN ISSUE (MDF-96 / Edward req 10): POST
 * /driver/shipping-jobs/:id/report-issue (apps/api/src/shipping/
 * driver-shipping.controller.ts) already existed, worked, and was correctly
 * restricted server-side to a leg the parcel is actually held on
 * (PICKUP_CONFIRMED/IN_TRANSIT/ARRIVING) — but had zero references anywhere
 * in apps/web, same shape as the order-cancel affordance earlier tonight.
 * This is the button.
 *
 * KNOWN LIMITATION, stated here rather than silently worked around: the
 * confirmation shown after a successful report (`reportedReason` below) is
 * client-side only and does not survive a page reload. The driver job view
 * (ShipmentDriverService#serialize) returns `courierStatus` only — never the
 * leg's separate `status`/`exceptionReason`/`exceptionAt` fields that
 * `flagException` actually writes server-side, so there is currently no
 * field this page could read back to reconstruct "a report is already in"
 * after a fresh load. That is an apps/api read-side gap (an additive field
 * on an existing response, not a new endpoint), out of scope for this
 * apps/web-only change — flagged to the team rather than crossed silently.
 *
 * EXCEPTION BLOCKS PROGRESSION (owner ruling, god conv-mission-2026-10-13):
 * an active delivery exception blocks further courier progression until
 * authorized staff resolve it. apps/api owns the actual guard on the
 * transition endpoints; this screen's job is only to stop offering a control
 * the API is about to refuse, and say why — see `isExceptionBlocked` in
 * @bmpl/shared (driver-leg-actions.ts) for the `legStatus` field this reads (additive,
 * degrades to today's unblocked behaviour while absent). No timeframe or
 * promise about what happens next is stated.
 *
 * RESOLVED 2026-10-14 (reconciling this PR against that one): Report an
 * issue is one of the controls EXCEPTION blocks, not an exception to the
 * rule — `report-issue` calls `flagException`, which is routed through
 * `transition()`, whose first gate (`isLegActionable`,
 * packages/shared/src/shipping.ts) refuses any leg already in EXCEPTION.
 * Offering the button while blocked would be offering a control the server
 * is certain to refuse — exactly what the EXCEPTION-blocks-progression rule
 * exists to stop. The gap noted above (the courier status machine's own
 * accept/pickup/in-transit/arriving transitions having no EXCEPTION check)
 * is now closed by that same gate for THIS action; whether it is closed for
 * the primary action too lives in `isExceptionBlocked`, not here.
 */

interface Place {
  kind: 'ADDRESS' | 'HUB';
  name: string | null;
  phone: string | null;
  address: string | null;
  area: string | null;
  instructions: string | null;
  navigationUrl: string | null;
  /**
   * SHIP-B Bug 1 (owner ruling, conv-7ffab9): a terminal end is always
   * pinned; a door end belonging to THIS driver's own leg is now pinned from
   * offer time too — only a door end belonging to a DIFFERENT leg stays
   * area-only (null) regardless of this driver's own acceptance state.
   */
  pinnedLocation?: { latitude: number; longitude: number } | null;
  /**
   * MDF-1776: a terminal's opening hours, resolved the same way the
   * customer's own shipment-tracking view already shows them
   * (ShipmentJourney.tsx's HubHours). Always null for an ADDRESS end.
   * Optional so a frontend deployed ahead of the API still renders.
   */
  hours?: HubHoursStatus | null;
}

interface ShippingJob {
  id: string;
  jobKind: 'FIRST_MILE' | 'LAST_MILE';
  reference: string;
  status: string;
  statusLabel: string;
  nextActionLabel: string | null;
  modeLabel: string;
  /**
   * SHIP-B Bug 1 (owner ruling, conv-7ffab9): now always true for this leg's
   * own pickup/dropoff — the owner overruled withholding address until
   * acceptance, so there is nothing left to unlock there. Kept rather than
   * removed, since `routeStops`'s OTHER-leg door end still needs a true
   * acceptance-era "address withheld" signal and older API deploys still
   * send this field with its old meaning.
   */
  addressUnlocked: boolean;
  /**
   * SHIP-B Bug 1: the narrower, still-acceptance-gated signal for just name
   * and phone on this leg's own pickup/dropoff. Optional/additive — absent
   * on an API deploy that predates this change, where `addressUnlocked`
   * itself still carried this meaning; fall back to it in that case (see
   * the caption below), rather than assuming contact is unlocked.
   */
  contactUnlocked?: boolean;
  pickup: Place | null;
  dropoff: Place | null;
  /**
   * The whole known journey, sender door to recipient door — not just this
   * leg's two ends (BMPL-190). Optional: web and api deploy independently
   * (BMPL-349/350) — a real window on every merge where this field hasn't
   * started arriving yet. Absence degrades the same as an empty array: no
   * map renders, same as any shipment with no locatable stop today.
   */
  routeStops?: Place[];
  parcel: { description: string | null; pieces: number; weightGrams: number | null };
  feeMinor: number;
  handoffCodeHeldBy: string;
  offerExpiresAt: string | null;
  pinAttemptsRemaining: number;
  /**
   * BMPL-178/352 (Edward req 2): pickup evidence already attached to THIS
   * leg. Optional — web and api deploy independently, and a required field
   * read unguarded is how a screen crashes on the api side lagging behind a
   * merge (BMPL-349); absence means nothing attached yet, same as empty.
   */
  pickupPhotoUrls?: string[];
  /**
   * The shipment layer's own view of this leg (PENDING/READY/IN_PROGRESS/
   * EXCEPTION) — distinct from `status` above, which is the driver's
   * `courierStatus` view of the same row. Optional/additive: see
   * `isExceptionBlocked` in @bmpl/shared (driver-leg-actions.ts).
   */
  legStatus?: string | null;
  /**
   * MDF-560: true only on a leg that genuinely enforces the sender's
   * collection code at pickup (FIRST_MILE/DIRECT, a service that needs a
   * first mile) and has not already satisfied it — mirrors
   * ShipmentDriverService#serialize's own `requiresPickupPin`, which this
   * screen was not reading at all, so a driver confirming pickup on an
   * enforcing leg had no field to put the code in and the server refused
   * the click with 400 "Enter the collection code." Optional/additive,
   * same reasoning as `legStatus` above; absent reads as false, i.e.
   * today's no-code behaviour.
   */
  requiresPickupPin?: boolean;
  /**
   * SHIP-B/SHIP-C: when someone will actually be there for pickup/delivery
   * — already filtered server-side to the role(s) this leg is governed by
   * (SENDER for FIRST_MILE/DIRECT pickup, RECIPIENT for LAST_MILE/DIRECT
   * dropoff), so every entry here applies to THIS leg's own action point.
   * startTime/endTime are bare "HH:MM" Belize-local wall-clock strings, not
   * timestamps — see lib/availability-window.ts for why that must never go
   * through `Date`. Optional/additive, same cross-deploy reasoning as
   * routeStops/requiresPickupPin above; absent or empty means no window was
   * set, i.e. today's "attempt at any time" behaviour.
   */
  availabilityWindows?: Array<{ role: 'SENDER' | 'RECIPIENT'; startTime: string; endTime: string }>;
}

const errMessage = (e: unknown) => (e as ApiError)?.message ?? 'Something went wrong.';

/**
 * MDF-1776: the courier counterpart of ShipmentJourney.tsx's own `HubHours`
 * — same discipline (HUB-HOURS-NO-CONSUMER: display only, never a gate;
 * renders nothing for `configured: false` rather than inventing a status).
 */
function HubHours({ hours, onRefresh }: { hours: HubHoursStatus | null | undefined; onRefresh: () => void }) {
  const live = useLiveHubHours(hours, onRefresh);
  const summary = hubHoursSummary(live.hours, live.stale, live.selfUpdating);
  if (!summary) return null;
  return (
    <p className={`mt-2 text-sm font-medium ${summary.tone === 'open' ? 'text-emerald-700' : 'text-amber-700'}`}>
      {summary.text}
      {summary.reason && <span className="ml-1 font-normal text-[color:var(--bmpl-text-muted)]">({summary.reason})</span>}
    </p>
  );
}

function PlaceBlock({
  step,
  label,
  place,
  locked,
  windows = [],
  windowLabel,
  onRefreshHours,
}: {
  step: number;
  label: string;
  place: Place | null;
  onRefreshHours: () => void;
  locked: boolean;
  /** SHIP-C: this leg's own governing-role windows, already scoped to this
   *  action point by the caller (pickup gets SENDER's, dropoff gets
   *  RECIPIENT's) — empty when none apply (a hub end, or none set). */
  windows?: Array<{ startTime: string; endTime: string }>;
  /** LABEL-1: PlaceBlock renders both ends of the leg from this one
   *  component, so a single hard-coded "Available" would mislabel whichever
   *  end it's wrong for — the caller says which end this instance is. */
  windowLabel: string;
}) {
  if (!place) return null;
  return (
    <Card className="p-4 sm:p-5">
      <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">
        {step} · {label}
      </p>
      <p className="mt-1 break-words text-base font-semibold text-[color:var(--bmpl-text)]">
        {place.name ?? place.area ?? '—'}
      </p>
      {place.address && (
        <p className="mt-0.5 break-words text-sm text-[color:var(--bmpl-text-muted)]">
          {place.address}
        </p>
      )}
      {place.area && place.name && (
        <p className="mt-0.5 break-words text-sm text-[color:var(--bmpl-text-muted)]">
          {place.area}
        </p>
      )}

      {windows.length > 0 && (
        <p className="mt-1 break-words text-sm text-[color:var(--bmpl-text-muted)]">
          {windowLabel} {windows.map(formatWindow).join(', ')}
        </p>
      )}

      {place.kind === 'HUB' && <HubHours hours={place.hours} onRefresh={onRefreshHours} />}

      {place.instructions && (
        <p className="mt-2 rounded-bmpl-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {place.instructions}
        </p>
      )}

      {locked && place.kind === 'ADDRESS' && (
        // Said plainly rather than shown as an error. The driver has not done
        // anything wrong; they simply have not taken the job yet. SHIP-B Bug
        // 1: address is no longer withheld pre-acceptance (the owner
        // overruled that), so this caption is now about name/phone only —
        // saying "address" here would be a lie the moment `place.address`
        // itself is already showing above.
        <p className="mt-2 text-sm text-[color:var(--bmpl-text-muted)]">
          The name and phone number appear once you accept.
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {place.navigationUrl && (
          <a
            href={place.navigationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[44px] items-center rounded-bmpl-md bg-belize-blue px-4 text-sm font-semibold text-white"
          >
            Navigate
          </a>
        )}
        {place.phone && (
          <a
            href={`tel:${place.phone}`}
            className="inline-flex min-h-[44px] items-center rounded-bmpl-md border border-[color:var(--bmpl-border)] px-4 text-sm font-semibold text-[color:var(--bmpl-text)]"
          >
            Call
          </a>
        )}
      </div>
    </Card>
  );
}

export default function DriverShippingJobPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = String(params.id ?? '');

  const [job, setJob] = useState<ShippingJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [receivedBy, setReceivedBy] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const [reportedReason, setReportedReason] = useState<string | null>(null);
  const [reportBusy, setReportBusy] = useState(false);
  // MDF-717: the courier's own code to present at the hub counter, read via
  // TERM-5's reveal endpoint (never the job payload itself, which never
  // carried a code for anyone to present). Fetched once per ARRIVING/
  // FIRST_MILE leg -- see showsOwnHandoffCode's own doc for why only that
  // combination has an own code to show at all.
  const [ownCode, setOwnCode] = useState<string | null>(null);
  const [ownCodeLoading, setOwnCodeLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      setJob(await api.get<ShippingJob>(`/driver/shipping-jobs/${id}`));
      setErr(null);
    } catch (e) {
      setErr((e as ApiError).status === 404 ? 'This job is no longer yours.' : errMessage(e));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  /** MDF-1783: out-of-date terminal hours re-read the job on their own. Quiet: a failure leaves the neutral label, not an error. */
  const refreshHours = useCallback(() => {
    api.get<ShippingJob>(`/driver/shipping-jobs/${id}`).then(setJob, () => undefined);
  }, [id]);

  // MDF-717: fetch the courier's own code the moment this leg's screen is
  // the one that should show it, never otherwise. Keyed on id/jobKind/
  // status (primitives), not the `job` object itself, which gets a new
  // identity on every reload -- this must fire once per transition INTO
  // ARRIVING on a FIRST_MILE leg, or into DRIVER_ACCEPTED on a LAST_MILE
  // leg, not once per reload while either stays there.
  useEffect(() => {
    if (!job || !showsOwnHandoffCode(job.jobKind, job.status)) {
      setOwnCode(null);
      return;
    }
    let cancelled = false;
    setOwnCodeLoading(true);
    api
      .get<{ kind: string; code: string | null; attempts: number }>(
        `/driver/shipping-jobs/${job.id}/code`,
      )
      .then((res) => {
        if (!cancelled) setOwnCode(res?.code ?? null);
      })
      .catch(() => {
        if (!cancelled) setOwnCode(null);
      })
      .finally(() => {
        if (!cancelled) setOwnCodeLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, job?.jobKind, job?.status]);

  const blocked = job ? isExceptionBlocked(job) : false;
  // Which control to offer is decided in @bmpl/shared (driverLegAction), which also returns null while an exception blocks the leg.
  const action = job ? driverLegAction(job) : null;
  const photo = job ? pickupPhotoSection(job, action !== null) : { showExisting: false, showAdd: false };
  const reportState = job ? reportIssueState(job.status, reportedReason !== null) : 'unavailable';
  // EDW-P4: true for exactly the two terminal "present, don't type" moments
  // once there is genuinely nothing left for the courier's OWN screen to do
  // but wait — not merely whenever showsOwnHandoffCode is true, since an
  // open exception (blocked) explains itself with its own banner instead.
  const awaitingTerminalStaff =
    job !== null && !blocked && action === null && showsOwnHandoffCode(job.jobKind, job.status);

  // Poll while waiting on a terminal action neither this screen nor this
  // driver can perform — the only way this screen finds out staff recorded
  // the handoff/release is a fresh GET, there is no push channel here.
  useEffect(() => {
    if (!awaitingTerminalStaff) return;
    const timer = setInterval(() => {
      void load();
    }, 10000);
    return () => clearInterval(timer);
  }, [awaitingTerminalStaff, load]);

  async function run() {
    if (!job || !action) return;
    setBusy(true);
    setErr(null);
    try {
      const body = action.needsCode
        ? {
            pin: code.trim(),
            ...(action.needsReceivedBy ? { receivedByName: receivedBy.trim() } : {}),
          }
        : {};
      await api.post(`/driver/shipping-jobs/${job.id}/${action.path}`, body);
      setCode('');
      await load();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  /**
   * BMPL-178/352 (Edward req 2): pickup-evidence photo, server-side upload
   * then attach — two independent calls, not bundled into the main action
   * (unlike the marketplace delivery form's podPhotoKeys, which rides the
   * SAME confirm-delivery POST).
   *
   * MDF-55: `confirmPickupPhoto` now MERGES the key(s) it is sent into
   * whatever the leg already has stored (deduped server-side, capped at
   * `MAX_PICKUP_PHOTO_KEYS` TOTAL for the leg), rather than replacing
   * `handoffPhotoKeys` wholesale. So this call only ever needs to send the
   * ONE key just uploaded — never every key accumulated across this
   * browser session — and a leg that already has a photo from an earlier
   * session is no longer at risk of having it overwritten. The read side
   * (`pickupPhotoUrls`) still only ever returns short-lived signed URLs,
   * never the underlying storage keys (`ShipmentDriverService#photoUrls`)
   * — but that is no longer a reason to withhold anything here: the server
   * is the one holding every prior key, this client never needs to
   * reconstruct them to avoid wiping them.
   *
   * The server REFUSES (400, "A leg can carry at most N pickup photos in
   * total.") once the leg's total would exceed the cap, rather than
   * truncating — surfaced below like any other refusal on this page. The
   * add control itself must never be hidden to pre-empt that refusal (see
   * `pickupPhotoSection` in lib/driver-shipping-job.ts): hiding it once a
   * photo already existed was the original bug this card fixes, and hiding
   * it again for a DIFFERENT reason would be the same mistake.
   */
  async function addPhoto(file: File) {
    if (!job) return;
    setPhotoBusy(true);
    setErr(null);
    try {
      const key = await uploadFile(`/driver/shipping-jobs/${job.id}/pickup-photo/upload`, file);
      const updated = await api.post<ShippingJob>(
        `/driver/shipping-jobs/${job.id}/pickup-photo/confirm`,
        { photoKeys: [key] },
      );
      setJob(updated);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setPhotoBusy(false);
    }
  }

  async function decline() {
    if (!job) return;
    const reason = window.prompt('Why are you passing on this job?')?.trim();
    if (!reason || reason.length < 3) return;
    setBusy(true);
    try {
      await api.post(`/driver/shipping-jobs/${job.id}/decline`, { reason });
      router.push('/dashboard/driver/jobs');
    } catch (e) {
      setErr(errMessage(e));
      setBusy(false);
    }
  }

  /**
   * MDF-96 / Edward req 10. Mirrors decline()'s window.prompt shape — the
   * one reason-collecting action already on this page — rather than
   * introducing a new form pattern for a single field. The endpoint accepts
   * free text only (packages/validation/src/shipping.ts legExceptionSchema,
   * 4-500 chars) — no reason codes to pick from, so none are invented here.
   */
  async function reportIssue() {
    if (!job) return;
    const reason = window.prompt('What went wrong? (at least 4 characters)')?.trim();
    if (!reason || reason.length < 4) return;
    setReportBusy(true);
    setErr(null);
    try {
      await api.post(`/driver/shipping-jobs/${job.id}/report-issue`, { reason });
      setReportedReason(reason);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setReportBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <DriverBreadcrumb current="Shipping job" />

      {loading && (
        <div className="mt-6 flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      )}
      {err && (
        <Alert tone="warning" className="mt-4">
          {err}
        </Alert>
      )}

      {!loading && err && !job && (
        <Link
          href="/dashboard/driver/jobs"
          className="mt-4 flex min-h-[44px] w-full items-center justify-center rounded-bmpl-md border border-slate-300 text-sm font-semibold text-slate-900 sm:w-auto sm:px-4"
        >
          Back to my deliveries
        </Link>
      )}

      {job && (
        <>
          <PageHeader
            title={job.jobKind === 'FIRST_MILE' ? 'Shipping pickup' : 'Shipping delivery'}
            description={`${job.reference} · ${job.modeLabel} leg`}
          />

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <StatusBadge status={job.status} label={job.statusLabel} />
            <span className="text-sm font-semibold tabular-nums text-[color:var(--bmpl-text)]">
              {amountWithoutCurrency(job.feeMinor)}
            </span>
          </div>

          <div className="mt-4 space-y-3">
            <PlaceBlock
              step={1}
              label="Collect from"
              place={job.pickup}
              locked={!(job.contactUnlocked ?? job.addressUnlocked)}
              windows={(job.availabilityWindows ?? []).filter((w) => w.role === 'SENDER')}
              windowLabel="Pickup Window:"
              onRefreshHours={refreshHours}
            />
            <PlaceBlock
              step={2}
              label="Deliver to"
              place={job.dropoff}
              locked={!(job.contactUnlocked ?? job.addressUnlocked)}
              windows={(job.availabilityWindows ?? []).filter((w) => w.role === 'RECIPIENT')}
              windowLabel="Delivery Window:"
              onRefreshHours={refreshHours}
            />

            {/* The map draws only the pins the server sent: a terminal is a
                public place and arrives pinned before acceptance; a door end
                stays area-only until the driver commits (BMPL-136). Stops span
                the WHOLE shipment — sender door, every real hub it actually
                routes through, recipient door (BMPL-190) — not just this
                leg's own two ends, so a first-mile driver can see there's a
                hub-to-hub hop ahead even though only their own end unlocks.
                Lettered A, B… in order, with an expand control for a
                full-screen view (BMPL-182) — still behind a tap so the tiles
                never load for a driver on data who just wants the words. */}
            {(() => {
              const routeStops = job.routeStops ?? [];
              // SHIP-C: role by pin match against THIS leg's own two action
              // points, not by array position — see tripMapPoints' own
              // comment. Without this, a multi-hop shipment could label an
              // earlier or later leg's hub as this driver's own Collect/
              // Deliver point, implying work that is not theirs.
              const points = tripMapPoints(routeStops, {
                pickup: job.pickup,
                dropoff: job.dropoff,
              });
              if (points.length === 0) return null;
              // SHIP-B Bug 1: `addressUnlocked` used to track exactly this —
              // "some stop is still area-only" — because it gated every door
              // end alike. Now it's always true for this leg's own two ends,
              // so it no longer says anything about the OTHER leg's door,
              // which is unaffected by the owner's ruling and still genuinely
              // area-only. Check the actual stop instead of the stale flag.
              //
              // SHIP-H (owner QA, conv-24e312): the caption used to say "until
              // you accept" — true of the OLD, single shared gate, but not of
              // this one. The api's own `addressPlace` reveals an end's
              // location purely on whether it is THIS leg's own door (`mine`),
              // never on acceptance, and a different leg's door end is never
              // `mine` no matter what this driver does. Accepting this leg
              // does not and will not reveal it — it is a different leg's
              // privacy boundary, not a timer. Say that instead of promising
              // a reveal that can never happen.
              const otherLegDoorAreaOnly = routeStops.some(
                (s) => s.kind === 'ADDRESS' && s.address == null,
              );
              return (
                <Card className="p-4 sm:p-5">
                  <ExpandableRouteMap points={points} title={`${job.reference} · route`} />
                  {points.length < routeStops.length && otherLegDoorAreaOnly && (
                    <p className="mt-2 text-xs text-[color:var(--bmpl-text-muted)]">
                      The other end belongs to a different leg — only its area is ever shown here.
                    </p>
                  )}
                </Card>
              );
            })()}

            <Card className="p-4 sm:p-5">
              <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">
                What you are moving
              </p>
              <p className="mt-1 break-words text-sm text-[color:var(--bmpl-text)]">
                {job.parcel.description ||
                  `${job.parcel.pieces} ${job.parcel.pieces === 1 ? 'parcel' : 'parcels'}`}
              </p>
              {job.parcel.weightGrams != null && (
                <p className="mt-0.5 text-sm text-[color:var(--bmpl-text-muted)]">
                  About {(job.parcel.weightGrams / 453.6).toFixed(1)} lb
                </p>
              )}
            </Card>

            {/* BMPL-178/352 (Edward req 2): evidence you actually picked this
                parcel up for your own leg — sender and staff see the same
                photo on their own screens. Shown only once you've accepted
                (nothing to photograph at a door you haven't unlocked).
                MDF-55: existing evidence and the "add" control are shown
                independently — a leg with an earlier photo still offers
                "add" while it can act (see pickupPhotoSection's own comment
                for why hiding it there was the bug this fixes), and the
                6-photo cap is enforced by the server's own refusal, not by
                withholding the control here. */}
            {(photo.showExisting || photo.showAdd) && (
              <Card className="p-4 sm:p-5">
                <Label>Pickup photo</Label>
                {photo.showExisting && (
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {(job.pickupPhotoUrls ?? []).map((url, i) => (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        key={i}
                        src={url}
                        alt={`Pickup photo ${i + 1}`}
                        className="h-20 w-20 rounded-bmpl-md border border-slate-200 object-cover"
                      />
                    ))}
                  </div>
                )}
                {photo.showAdd && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border border-[color:var(--bmpl-border)] px-3 py-1.5 text-sm font-semibold text-[color:var(--bmpl-text)] transition hover:border-belize-blue hover:bg-belize-blue/5">
                      {photoBusy ? <Spinner className="h-4 w-4" /> : 'Add photo'}
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        className="hidden"
                        disabled={photoBusy}
                        onChange={(e) => e.target.files?.[0] && void addPhoto(e.target.files[0])}
                      />
                    </label>
                  </div>
                )}
                <p className="mt-1 text-xs text-[color:var(--bmpl-text-faint)]">Optional</p>
              </Card>
            )}
          </div>

          {/* The code: handover (from whoever is receiving) or collection
              (from the sender, at pickup — MDF-560). Told up front, not at
              the counter/door — the driver needs to know who to ask before
              they arrive. pinAttemptsRemaining is specifically the
              handoff-code counter (ShipmentDriverService#serialize); pickup
              has its own, separate counter the job payload does not expose,
              so that line is shown only for handoff rather than reporting a
              number that belongs to the other code. */}
          {(action?.needsCode || showsOwnHandoffCode(job.jobKind, job.status)) && (
            <Card className="mt-3 p-4 sm:p-5">
              <p className="text-sm font-semibold text-[color:var(--bmpl-text)]">
                {action?.needsReceivedBy
                  ? 'Finish the handover'
                  : action?.needsCode
                    ? 'Confirm the collection code'
                    : 'Present your code to terminal staff'}
              </p>
              {/* MDF-717: a FIRST_MILE leg at ARRIVING (handing a parcel TO the
                  terminal) and a LAST_MILE leg at DRIVER_ACCEPTED (collecting
                  one FROM the terminal, for release-to-courier) are both
                  moments the courier already HOLDS his own code for (TERM-5's
                  reveal, fetched above) and must SHOW, never go ask someone
                  else for. The old "Ask {handoffCodeHeldBy} for the code"
                  sentence had both directions backwards for exactly these two
                  cases. Every other needsCode case (LAST_MILE/DIRECT handoff,
                  where the RECIPIENT holds their own delivery code; pickup at
                  a SENDER's door) is unchanged -- the driver really is asking
                  someone else there. */}
              {showsOwnHandoffCode(job.jobKind, job.status) ? (
                <>
                  <p className="mt-1 text-sm text-[color:var(--bmpl-text-muted)]">
                    {job.jobKind === 'FIRST_MILE'
                      ? 'Show this code to the terminal staff. They will enter it, and who is receiving the parcel, to confirm the handoff.'
                      : 'Show this code to the terminal staff. They will enter it to release the parcel to you.'}
                  </p>
                  <p className="mt-3 text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">
                    Your code to present
                  </p>
                  <p className="mt-1 text-2xl font-bold tracking-[0.3em] text-[color:var(--bmpl-text)]">
                    {ownCode ?? (ownCodeLoading ? '· · · ·' : '—')}
                  </p>
                  {/* EDW-P4: no entry field, no confirm button here — this
                      screen cannot complete this step. The only thing left
                      is for terminal staff to record it on their own screen,
                      which this page finds out about by polling (above). */}
                  {awaitingTerminalStaff && (
                    <p
                      data-testid="awaiting-terminal-staff"
                      className="mt-3 flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]"
                    >
                      <Spinner className="h-4 w-4" /> Waiting for terminal staff to confirm…
                    </p>
                  )}
                </>
              ) : (
                <p className="mt-1 text-sm text-[color:var(--bmpl-text-muted)]">
                  {action?.needsReceivedBy
                    ? `Ask ${job.handoffCodeHeldBy} for the code and enter it here.`
                    : 'Ask the sender for the collection code and enter it here.'}
                </p>
              )}
              {action?.needsCode && (
                <>
                  <label
                    className="mt-3 block text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]"
                    htmlFor="code"
                  >
                    {action.needsReceivedBy ? 'Handover code' : 'Collection code'}
                  </label>
                  <input
                    id="code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    className="mt-1 w-full rounded-bmpl-md border border-slate-300 px-3 py-3 text-lg tracking-[0.3em] text-slate-900"
                    placeholder="0000"
                  />
                  {action.needsReceivedBy && (
                    <>
                      <label
                        className="mt-3 block text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]"
                        htmlFor="who"
                      >
                        Who took it
                      </label>
                      <input
                        id="who"
                        value={receivedBy}
                        onChange={(e) => setReceivedBy(e.target.value)}
                        className="mt-1 w-full rounded-bmpl-md border border-slate-300 px-3 py-3 text-base text-slate-900"
                        placeholder="Name of the person receiving it"
                      />
                      {job.pinAttemptsRemaining < 5 && (
                        <p className="mt-2 text-xs text-amber-700">
                          {job.pinAttemptsRemaining}{' '}
                          {job.pinAttemptsRemaining === 1 ? 'try' : 'tries'} left before this needs
                          an administrator.
                        </p>
                      )}
                    </>
                  )}
                </>
              )}
            </Card>
          )}

          {/* Reported this session (checked first: it's this driver's own,
              fresher-than-a-reload knowledge of why) -- this screen stops
              offering a further movement action, but that is THIS SCREEN's
              own choice, not a backend guarantee. Copy must not claim more
              than the system actually does: "on hold" was corrected to
              what flagException actually guarantees (the team is
              notified, a human reviews it) after god caught it as the
              same class of overclaim #385's gate exists to catch. Neutral
              copy only: no refund, fee or timeframe promised either,
              since the endpoint makes none. */}
          {reportState === 'reported' && (
            <Alert tone="warning" title="Issue reported" className="mt-4">
              “{reportedReason}” — our team has been notified and will review it.
            </Alert>
          )}

          {/* Owner ruling (god, conv-mission-2026-10-13): say why nothing can
              move, with no timeframe or promise about what happens next —
              the backend guard (apps/api) is what actually enforces the
              hold; this is only the explanation. Skipped when reportState
              is 'reported': that banner above already explains it, and is
              this driver's own fresher account of why. */}
          {blocked && reportState !== 'reported' && (
            <Alert tone="warning" title="This leg has an open issue" className="mt-4">
              Nothing can move forward until our team resolves it.
            </Alert>
          )}

          {/* One primary action, full width, thumb-height. StickyActionBar is
              its own literal opaque surface regardless of theme (a sticky
              footer must stay legible over whatever scrolls under it, light
              or dark mural alike), so its bare buttons need the SAME
              explicit-dark-value treatment as Edward's white-box controls --
              --bmpl-text would resolve to near-white under glass and vanish
              on this bar exactly like it did there. */}
          <StickyActionBar sticky className="mt-4 space-y-2">
            {reportState !== 'reported' && action && (
              <Button onClick={run} disabled={busy} className="min-h-[48px] w-full text-base">
                {busy ? 'Working…' : (job.nextActionLabel ?? 'Continue')}
              </Button>
            )}
            {reportState !== 'reported' && job.status === 'ASSIGNED' && (
              <button
                onClick={decline}
                disabled={busy}
                className="min-h-[44px] w-full rounded-bmpl-md border border-slate-300 text-sm font-semibold text-slate-700"
              >
                Pass on this job
              </button>
            )}
            {reportState === 'available' && !blocked && (
              <button
                onClick={reportIssue}
                disabled={reportBusy}
                className="min-h-[44px] w-full rounded-bmpl-md border border-slate-300 text-sm font-semibold text-red-600"
              >
                {reportBusy ? 'Working…' : 'Report an issue'}
              </button>
            )}
            {(!action || reportState === 'reported') && (
              <Link
                href="/dashboard/driver/jobs"
                className="flex min-h-[44px] w-full items-center justify-center rounded-bmpl-md border border-slate-300 text-sm font-semibold text-slate-900"
              >
                Back to my deliveries
              </Link>
            )}
          </StickyActionBar>
        </>
      )}
    </div>
  );
}
