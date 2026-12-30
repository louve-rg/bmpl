'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { legScheduleSchema } from '@bmpl/validation';
import { api, type ApiError } from '../../../../lib/api';
import { adminCrumbs } from '../../../../lib/admin-nav';
import { relativeTime } from '../../../../lib/notifications';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Select, Spinner } from '../../../../components/ui';
import { ExceptionResolution } from '../../../../components/logistics/ExceptionResolution';
import { ExceptionRecovery, RecoveryNotice, type Action as RecoveryAction, type CodeRotated } from '../../../../components/logistics/ExceptionRecovery';
import { LegAssignModal } from '../../../../components/logistics/LegAssignModal';
import { ShipmentCancelPanel } from '../../../../components/logistics/ShipmentCancelPanel';
import { AddressMapPreview } from '../../../../components/maps/AddressMapPreview';
import type { MapPoint } from '../../../../lib/trip-map';
import { legState } from '../../../../lib/leg-state';

/**
 * Operating one shipment.
 *
 * Everything an operator can do to a parcel in flight, in the order the parcel
 * moves: depart, arrive, hand over, or flag a problem. The controls shown are
 * the ones the CURRENT state actually allows — a "Depart" button on a leg the
 * parcel has not reached yet is an invitation to a 400 and a confused phone call.
 *
 * Nothing here bypasses verification. The handoff still needs the code the
 * receiving party holds; this screen is a keypad, not an override.
 */

interface Leg {
  id: string;
  sequence: number;
  // WORKER-HUB-LEG-ADMIN-GAPS: 'DIRECT' was missing from this union even
  // though it is a real LegKind value (schema.prisma) this same endpoint can
  // send — every check on this page already compares against 'LINE_HAUL'
  // alone, so a DIRECT leg was always handled correctly at runtime, this
  // only widens the type to match what the API can actually return.
  kind: 'FIRST_MILE' | 'LINE_HAUL' | 'LAST_MILE' | 'DIRECT';
  mode: string;
  modeLabel: string;
  status: string;
  description: string | null;
  carrier: string | null;
  carrierBookingRef: string | null;
  scheduleNote: string | null;
  departedAt: string | null;
  arrivedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  handoffReceivedByName: string | null;
  exceptionReason: string | null;
  originHub: { name: string } | null;
  destinationHub: { name: string } | null;
  /**
   * MDF-849: the LEG's own district — where a driver has to be to take it
   * (`ShipmentDispatchService.districtFor`'s rule), never a candidate
   * driver's own declared home district. Staff-only on the API side, same
   * as every other operational field on this interface; optional for the
   * same cross-deploy reason as pickupPhotoUrls below.
   */
  district?: string | null;
  /**
   * BMPL-346 — the only writer is `scheduleLeg()`, a real carrier-committed
   * time, never a guess. Line-haul only; null means no commitment recorded
   * yet, same meaning as every other not-yet-happened timestamp on this leg.
   */
  scheduledDepartureAt: string | null;
  scheduledArrivalAt: string | null;
  /**
   * BMPL-178/352 (Edward req 2): the courier's own pickup evidence for THIS
   * leg. Optional — web and api deploy independently, so a required field
   * read unguarded is how a screen crashes on the API side lagging behind
   * a merge (BMPL-349); absence means nothing attached yet, same as empty.
   */
  pickupPhotoUrls?: string[];
  /**
   * MDF-500: the carrier ORG operating this LINE_HAUL leg —
   * optional for the same cross-deploy reason as pickupPhotoUrls above, since
   * shipment.service.ts started returning it in this same change. Null means
   * no carrier organization assigned yet, not "the API doesn't know".
   */
  operatedByProviderId?: string | null;
  operatorName?: string | null;
  /**
   * MDF-624/DISPATCH-2: the SAME field the ops board reads, one computation
   * in `serialize()` shared by both — null for an automatic offer (self-
   * healing, has its own offerExpiresAt) as well as for every accepted,
   * unassigned or closed leg; set only for a manual assignment still
   * waiting on the driver. Deliberately NOT re-derived client-side from
   * courierStatus/assignedAt/acceptedAt: an earlier version of this screen
   * did that with a two-clause test (no offerExpiresAt on this payload to
   * make it three), which silently matched a healthy automatic offer too.
   * Optional for the same cross-deploy reason as pickupPhotoUrls above.
   */
  manualAssignmentPendingSince?: string | null;
  courier?: { displayName: string | null } | null;
  /**
   * P2-PARITY-API (#800): the SAME dispatch-exhaustion fields `listForOps`
   * already sends the ops board, now also on this single-shipment endpoint
   * (`serialize()`, STAFF audience only -- null for CUSTOMER). EXHAUSTED
   * takes precedence over UNAVAILABLE whenever a leg could claim both,
   * resolved server-side; `legState()` (lib/leg-state.ts) already encodes
   * that same precedence, so render through it rather than re-deriving.
   * Optional for the same cross-deploy reason as pickupPhotoUrls above.
   */
  needsDriverReason?: 'EXHAUSTED' | 'UNAVAILABLE' | null;
  dispatchExhaustedAt?: string | null;
  dispatchUnavailableAt?: string | null;
  /**
   * REQ10-ADMIN-RENDER/WS-F2-TERMINAL-HOURS: the raw marker, staff-only
   * (`serialize()` sends it only to the STAFF audience) — present purely for
   * parity with the detail this screen already shows for the other two
   * dispatch markers above; `awaitingReopening` below is what actually
   * drives the badge and the extra detail text. Optional for the same
   * cross-deploy reason as pickupPhotoUrls above.
   */
  dispatchDeferredAt?: string | null;
  /**
   * The customer-safe fact: this leg is waiting on a terminal's operating
   * hours (or a party's own availability window), and — if the resolver can
   * say so — when it is next expected to open. Deliberately carries no hub
   * id, hub name or address (the owner's explicit ruling); null means either
   * this leg isn't deferred at all, or it has already cleared. SEPARATE from
   * needsDriverReason — never merged into one indicator. Optional for the
   * same cross-deploy reason as pickupPhotoUrls above.
   */
  awaitingReopening?: { nextOpenDate: string | null; nextOpenTime: string | null } | null;
  /**
   * MDF-1709: true only for a LINE_HAUL leg that has arrived at its
   * destination terminal but whose custody handoff has not yet been
   * recorded — a plain boolean (unlike awaitingReopening above, there is no
   * internal detail to show alongside it). Optional for the same
   * cross-deploy reason as the other newer fields on this interface.
   */
  awaitingHandoff?: boolean;
}

/**
 * WORKER-HUB-LEG-ADMIN-GAPS: `GET legs/:id/eligible-operators`
 * (`ShippingProviderService.eligibleOperatorsForLeg`) replaces the full,
 * unfiltered `/admin/logistics/providers` list this picker used to read —
 * every ACTIVE org on the leg's own isTest side, each with its own
 * `reasons` (empty = eligible), including the SHIPPING_PROVIDER role-approval
 * gate the old client-side check could not see at all (its own comment said
 * so). There is no `excluded-operators` sibling the way `excluded-drivers`
 * exists for the driver flow — this one endpoint already carries both the
 * eligible and the ineligible rows in one list — so the eligible/excluded
 * split `LegAssignModal.tsx` renders (picker vs. a "not listed, and why"
 * disclosure) is done client-side from this single response, never a second
 * fetch invented to match that shape.
 */
interface EligibleOperator {
  providerProfileId: string;
  businessName: string;
  eligible: boolean;
  reasons: string[];
}

interface Custody {
  id: string;
  fromHolder: string | null;
  toHolder: string;
  actorLabel: string | null;
  note: string | null;
  occurredAt: string;
}

interface Shipment {
  id: string;
  reference: string;
  serviceLabel: string;
  status: string;
  statusLabel: string;
  isTest: boolean;
  endsAtHub: boolean;
  quotedTotalMinor: number;
  explanation: string | null;
  exceptionReason: string | null;
  cancelledAt: string | null;
  origin: { name: string | null; address: string | null; city: string | null; district: string | null; latitude: number | null; longitude: number | null };
  destination: { name: string | null; address: string | null; city: string | null; district: string | null; latitude: number | null; longitude: number | null };
  legs: Leg[];
  custody: Custody[];
  /**
   * TERM-12 / MDF-645 follow-up: the collection-code lockout, STAFF-only
   * (serialize() sends null to CUSTOMER) — never the code itself, which has
   * its own independent, unconditional staff exclusion and is not part of
   * this type at all. Optional for the same cross-deploy reason as
   * pickupPhotoUrls/manualAssignmentPendingSince above: this screen can
   * deploy before the API starts sending it.
   */
  collectionVerificationStatus?: 'PENDING' | 'VERIFIED' | 'FAILED' | null;
  collectionPinAttemptsRemaining?: number | null;
}

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-BZ', { dateStyle: 'medium', timeStyle: 'short' }) : null;

/**
 * Which controls this leg's state allows.
 *
 * A line-haul is operated by hand because no BML driver is on it. A courier leg
 * is worked in the driver app, so an operator only sees it — with the exception
 * of flagging a problem, which anyone in operations may need to do at any time.
 *
 * WORKER-HUB-LEG-ADMIN-GAPS: `POST legs/:id/start` had zero UI callers — the
 * admin desk's own way to start a FIRST_MILE/LAST_MILE/DIRECT leg without
 * going through the driver app (`ShipmentService.startLeg`, distinct from
 * `departLeg`: each refuses the other's leg kind outright, so the two are
 * never redundant). Shown only while the leg has no driver assigned yet
 * (`leg.courier == null`) — `startLeg`'s own guard requires the calling
 * account to BE the assigned driver once one exists, which an ops account
 * normally is not, so offering the button on an already-assigned leg would
 * be a control guaranteed to be refused, the same discipline `handoff`
 * above already applies to arrivedAt.
 */
function controlsFor(leg: Leg): { start: boolean; depart: boolean; arrive: boolean; handoff: boolean } {
  const ready = leg.status === 'READY';
  const live = ready || leg.status === 'IN_PROGRESS';
  if (leg.kind !== 'LINE_HAUL') {
    return { start: ready && leg.courier == null, depart: false, arrive: false, handoff: false };
  }
  if (!live) return { start: false, depart: false, arrive: false, handoff: false };
  return {
    start: false,
    depart: leg.departedAt == null,
    arrive: leg.departedAt != null && leg.arrivedAt == null,
    // SHIP-CROSS-ROLE-S4: shipment.service.ts refuses completeLeg (the
    // handoff action) with "has not arrived at its destination terminal
    // yet" until arrivedAt is set — IN_PROGRESS alone (same gate the
    // Hand-off queue already uses) covers a leg that has departed but not
    // yet arrived, so offering the control then is a button that is
    // guaranteed to be refused.
    handoff: leg.status === 'IN_PROGRESS' && leg.arrivedAt != null,
  };
}

/**
 * Mirrors `SCHEDULABLE_LEG_STATUSES` (`shipment.service.ts`) — a positive
 * allow-list, not "not finished yet", same discipline the API's own CLAUDE.md
 * names. This list only decides whether the control is worth showing; the
 * server's own guard is what actually enforces it, and its refusal — should
 * this list ever drift from the server's — surfaces verbatim through `act()`.
 */
const SCHEDULABLE_LEG_STATUSES = new Set(['PENDING', 'READY', 'IN_PROGRESS', 'EXCEPTION']);
const canScheduleLeg = (leg: Leg) => leg.kind === 'LINE_HAUL' && SCHEDULABLE_LEG_STATUSES.has(leg.status);

/**
 * Mirrors `cancel()`'s own up-front refusal (shipment.service.ts:4509-4531)
 * as a positive check, not "not finished yet" — a shipment already cancelled,
 * delivered or sitting at a hub awaiting collection is refused unconditionally,
 * for staff too, so offering the trigger there is a button guaranteed to be
 * refused. Every other status (including a shipment already moving, custody
 * already transferred) IS offered — that gap is the entire reason this
 * control exists; the server's own staff bypass of the "already moving"
 * refusal is what this trigger relies on, not re-derived here. The server's
 * own guard is what actually enforces this; a drift between this list and
 * that one surfaces through the real refusal message, same discipline as
 * every other eligibility check on this page.
 */
const canOfferCancel = (s: Pick<Shipment, 'cancelledAt' | 'status'>) =>
  s.cancelledAt == null && s.status !== 'DELIVERED' && s.status !== 'AWAITING_COLLECTION';

export default function ShipmentOpsPage() {
  const params = useParams<{ reference: string }>();
  const reference = decodeURIComponent(String(params.reference ?? ''));

  const [s, setS] = useState<Shipment | null>(null);
  const [loading, setLoading] = useState(true);
  // What was last done to each leg's exception, so it stays on screen after the
  // reload that takes the leg out of EXCEPTION (MDF-1844).
  const [recovered, setRecovered] = useState<Record<string, { done: RecoveryAction; rotated?: CodeRotated }>>({});
  const [collectionCodeReplaced, setCollectionCodeReplaced] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<Record<string, { pin: string; who: string }>>({});
  const [schedule, setSchedule] = useState<Record<string, { departure: string; arrival: string }>>({});
  // TERM-ROUTE-BLANK-CARRIER-STRANDS-A-READY-LEG part 2: mirrors
  // apps/web/components/shipping-provider/LegsManager.tsx's own depart
  // form — legDepartSchema has always accepted carrierName/carrierBookingRef
  // on depart; this screen is the one that never offered the input.
  const [departForm, setDepartForm] = useState<Record<string, { carrierName: string; carrierBookingRef: string }>>({});
  const [canOperate, setCanOperate] = useState(false);
  const [canManage, setCanManage] = useState(false);
  // undefined = not fetched yet, null = fetch failed (fail closed: the
  // picker shows nothing selectable rather than a guess), array = loaded.
  const [operatorEligibility, setOperatorEligibility] = useState<Record<string, EligibleOperator[] | null | undefined>>({});
  const [operatorPick, setOperatorPick] = useState<Record<string, string>>({});
  const [assigning, setAssigning] = useState<{ legId: string; currentOperator: string | null; legDistrict: string | null } | null>(null);
  const [cancelling, setCancelling] = useState(false);

  // Every control on this screen — depart/arrive, confirm handover, flag a
  // problem, record a hub collection — is drawn only for logistics.operate.
  // /me returns the same grant rows the PermissionsGuard evaluates, so what
  // this screen shows and what the API enforces cannot disagree. On any
  // doubt (request fails, field absent) every control stays hidden: fail
  // closed. This page only ever needed logistics.read to load (BMPL-270).
  // BMPL-364: resolving an exception by return/reroute can CHARGE the
  // customer, so the API gates its confirm step on the stronger
  // logistics.manage — this screen checks that one separately rather than
  // assuming operate implies it (see ExceptionResolution's own comment).
  useEffect(() => {
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => {
        const perms = me.adminPermissions ?? [];
        setCanOperate(perms.includes('logistics.operate'));
        setCanManage(perms.includes('logistics.manage'));
      })
      .catch(() => {
        setCanOperate(false);
        setCanManage(false);
      });
  }, []);

  const load = useCallback(async () => {
    try {
      setS(await api.get<Shipment>(`/admin/logistics/shipments/${encodeURIComponent(reference)}`));
      setErr(null);
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not load that shipment.');
    } finally {
      setLoading(false);
    }
  }, [reference]);

  // WORKER-HUB-LEG-ADMIN-GAPS: per-leg eligibility for the operator picker
  // below. Unlike the old `/admin/logistics/providers` fetch, this endpoint
  // is itself gated `logistics.operate` (it previews the exact write it
  // precedes), so it is only ever requested once canOperate is known true —
  // a read-only viewer still sees who operates each leg from leg.operatorName
  // (part of the shipment load), just never this preview. Re-fetched on
  // every reload of `s`, deliberately, since what makes a carrier eligible
  // (active, approved, simulation side) can change between one admin action
  // and the next.
  useEffect(() => {
    if (!canOperate || !s) return;
    let active = true;
    s.legs
      .filter((l) => l.kind === 'LINE_HAUL' && l.status !== 'COMPLETED' && l.status !== 'CANCELLED')
      .forEach((leg) => {
        api
          .get<EligibleOperator[]>(`/admin/logistics/legs/${leg.id}/eligible-operators`)
          .then((list) => {
            if (active) setOperatorEligibility((prev) => ({ ...prev, [leg.id]: list }));
          })
          .catch(() => {
            if (active) setOperatorEligibility((prev) => ({ ...prev, [leg.id]: null }));
          });
      });
    return () => {
      active = false;
    };
  }, [canOperate, s]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(legId: string, path: string, body: object = {}) {
    setBusy(`${legId}:${path}`);
    setErr(null);
    try {
      await api.post(`/admin/logistics/legs/${legId}/${path}`, body);
      await load();
    } catch (e) {
      setErr((e as ApiError).message ?? 'That action was refused.');
    } finally {
      setBusy(null);
    }
  }

  async function flagException(legId: string) {
    const reason = window.prompt('What went wrong? The customer sees this.')?.trim();
    if (!reason || reason.length < 4) return;
    await act(legId, 'exception', { reason });
  }

  /** Requirement 12's gap: recording a real carrier-committed departure/arrival for one line-haul leg. */
  async function submitSchedule(legId: string) {
    const f = schedule[legId] ?? { departure: '', arrival: '' };
    const body: Record<string, string> = {};
    if (f.departure) body.scheduledDepartureAt = new Date(f.departure).toISOString();
    if (f.arrival) body.scheduledArrivalAt = new Date(f.arrival).toISOString();
    const check = legScheduleSchema.safeParse(body);
    if (!check.success) {
      setErr(check.error.issues[0]?.message ?? 'Give a valid departure or arrival time.');
      return;
    }
    await act(legId, 'schedule', body);
  }

  /**
   * MDF-500/MDF-520 (D4): which carrier organization operates this
   * LINE_HAUL leg. WORKER-HUB-LEG-ADMIN-GAPS wired this picker to
   * `eligible-operators` instead of the old unfiltered
   * `/admin/logistics/providers` list — the picker now only ever offers a
   * carrier that `eligibleOperatorsForLeg` reports eligible (or the one
   * already operating the leg), with every other carrier moved to a
   * disclosure naming why, the same split `LegAssignModal.tsx` already uses
   * for drivers. This is also how the SHIPPING_PROVIDER role-approval gate
   * (previously uncheckable here) is shown up front now, not only
   * reactively via the POST's own error. An empty pick clears the
   * assignment (the server accepts `providerProfileId: null`) rather than
   * being disabled — taking a carrier off a leg is a real, named action,
   * not an error state.
   */
  async function assignOperator(legId: string) {
    const picked = operatorPick[legId] ?? '';
    await act(legId, 'operator', { providerProfileId: picked || null });
  }

  /**
   * MDF-703: this screen used to send only `{ collectedByName }`.
   * `collectShipmentSchema` (packages/validation/src/shipping.ts) requires
   * `code` -- the same defect `apps/web/app/dashboard/terminal/page.tsx` had
   * before `6cc75009`, just never caught here because no card named this
   * file. Same regex as that fix and as the schema itself
   * (`/^\d{4,8}$/`), same message. Code is asked for first and validated
   * before the second prompt, so a bad code costs nothing beyond typing it
   * again -- the operator is never asked for the recipient's name only to
   * be told afterward that the code they already gave was wrong.
   */
  async function recordCollection() {
    if (!s) return;
    const code = window.prompt('Enter the 4-8 digit collection code the recipient presents:')?.trim();
    if (!code) return;
    if (!/^\d{4,8}$/.test(code)) {
      setErr('Enter the 4-8 digit collection code the recipient presents.');
      return;
    }
    const collectedByName = window.prompt('Who collected the parcel?')?.trim();
    if (!collectedByName || collectedByName.length < 2) return;
    setBusy('collect');
    setErr(null);
    // Wrong codes can lock the parcel again; the unlock notice would then be untrue (MDF-1886).
    setCollectionCodeReplaced(false);
    try {
      await api.post(`/admin/logistics/shipments/${s.id}/collect`, { code, collectedByName });
      await load();
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not record that collection.');
    } finally {
      setBusy(null);
    }
  }

  /**
   * TERM-12 / MDF-645 follow-up: the way back out of a locked collection
   * code. Same shape as recordCollection/flagException above — a prompt for
   * the mandatory reason, same client-side floor (4 chars) as
   * unlockShipmentCollectionSchema's own `min(4, ...)`, so an operator who
   * types nothing or next-to-nothing gets no request at all rather than a
   * round trip to be told the same thing. The server's own check is what
   * actually enforces it; this is just not wasting the operator's time.
   */
  async function unlockCollection() {
    if (!s) return;
    const note = window.prompt('Why is this collection code being unlocked? The reason is audited.')?.trim();
    if (!note || note.length < 4) return;
    setBusy('unlock-collection');
    setErr(null);
    try {
      const res = await api.post<{ collectionPinRotated?: boolean } | undefined>(`/admin/logistics/shipments/${s.id}/unlock-collection`, { note });
      setCollectionCodeReplaced(res?.collectionPinRotated === true);
      await load();
    } catch (e) {
      setErr((e as ApiError).message ?? 'Could not unlock that collection code.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageHeader
        breadcrumbs={adminCrumbs(['Logistics', '/dashboard/logistics'], reference)}
        title={reference}
        description={s ? `${s.serviceLabel} · ${s.statusLabel}` : undefined}
      />

      {loading && (
        <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
          <Spinner className="h-4 w-4" /> Loading…
        </div>
      )}
      {err && <Alert tone="warning" className="mb-4">{err}</Alert>}

      {s && (
        <div className="space-y-4">
          {s.exceptionReason && (
            <Alert tone="warning" title="This shipment needs attention">
              {s.exceptionReason}
            </Alert>
          )}

          <Card className="p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={s.status === 'EXCEPTION' ? 'warning' : 'info'}>{s.statusLabel}</Badge>
                  <Badge tone="neutral">{s.serviceLabel}</Badge>
                  {s.isTest && <Badge tone="neutral">Simulation</Badge>}
                </div>
                <p className="mt-2 break-words text-sm text-[color:var(--bmpl-text-muted)]">{s.explanation}</p>
              </div>
              <p className="shrink-0 text-lg font-bold tabular-nums text-[color:var(--bmpl-text)]">
                BZ${(s.quotedTotalMinor / 100).toFixed(2)}
              </p>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {(
                [
                  ['From', s.origin],
                  ['To', s.destination],
                ] as const
              ).map(([label, end]) => (
                <div key={label}>
                  <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">{label}</p>
                  <p className="mt-0.5 break-words text-sm text-[color:var(--bmpl-text)]">{end.name ?? '—'}</p>
                  {end.address && <p className="break-words text-sm text-[color:var(--bmpl-text-muted)]">{end.address}</p>}
                  <p className="text-sm text-[color:var(--bmpl-text-muted)]">
                    {[end.city, end.district?.replace(/_/g, ' ')].filter(Boolean).join(', ')}
                  </p>
                </div>
              ))}
            </div>

            {/*
             * MDF-538 (owner section 8): with no map, a text/pin mismatch is
             * invisible to an administrator -- the exact disagreement
             * `movedFromSaved` already warns the CUSTOMER about at checkout.
             * Shown against the written address above, not instead of it, so
             * the disagreement (if any) is something a human can actually
             * see. Read-only, tap-to-load (AddressMapPreview never loads
             * tiles until asked) -- no pin editing here; a correction to a
             * customer-confirmed location is a different decision.
             */}
            <AddressMapPreview
              points={(
                [
                  ['From', s.origin],
                  ['To', s.destination],
                ] as const
              )
                .filter(([, end]) => end.latitude != null && end.longitude != null)
                .map(([label, end]): MapPoint => ({
                  latitude: end.latitude!,
                  longitude: end.longitude!,
                  label: `${label}: ${end.name ?? end.address ?? [end.city, end.district].filter(Boolean).join(', ')}`,
                }))}
              title={`${reference} · route`}
              emptyHint="No pin on file for either end of this shipment."
              className="mt-4"
            />
          </Card>

          {/*
           * MDF-SHIP-CANCEL: the only caller anywhere in apps/admin for
           * `POST /admin/logistics/shipments/:id/cancel` — complete and
           * tested on the API side, previously reachable from no screen at
           * all, while the customer-facing product tells a sender whose
           * shipment is already moving "Contact support to stop it." Gated
           * on logistics.manage specifically (read off the route's own
           * `@RequirePermission` decorator, not assumed from logistics.operate)
           * so a caller without it never sees this trigger and the panel
           * never mounts for them — fail closed, same as every stronger-tier
           * control already on this page (ExceptionResolution's confirm step).
           */}
          {canManage && canOfferCancel(s) && (
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={() => setCancelling(true)}>
                Cancel shipment
              </Button>
            </div>
          )}

          {/* Ready to collect: the one thing no leg transition can close out. */}
          {s.status === 'AWAITING_COLLECTION' && (
            <Card className="border-emerald-300 bg-emerald-50/50 p-4">
              <p className="text-sm font-semibold text-emerald-900">Waiting to be collected</p>
              <p className="mt-1 text-sm text-emerald-800">
                Record the collection when the recipient picks it up. Nothing else can close this shipment.
              </p>
              {canOperate && (
                <Button onClick={recordCollection} disabled={busy === 'collect'} className="mt-3">
                  {busy === 'collect' ? 'Recording…' : 'Record collection'}
                </Button>
              )}

              {/*
               * TERM-12 / MDF-645 follow-up: the collection-code lockout
               * this screen used to have no way to even see, let alone fix
               * — the only prior way to discover a shipment was locked was
               * attempting a collection and reading the error. Status shown
               * whenever the field is present (PENDING or VERIFIED too, not
               * just FAILED) — "nothing is locked" is itself useful
               * information at a counter. The unlock control stays absent
               * entirely for a read-only viewer (same `canOperate &&` gate
               * every other write affordance on this page uses — not
               * CSS-hidden, not merely disabled) and never renders at all
               * unless the status is actually FAILED, matching the server's
               * own refusal ("not locked, nothing to unlock").
               */}
              {s.collectionVerificationStatus && (
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-emerald-200 pt-3">
                  <Badge
                    tone={
                      s.collectionVerificationStatus === 'FAILED'
                        ? 'warning'
                        : s.collectionVerificationStatus === 'VERIFIED'
                          ? 'success'
                          : 'neutral'
                    }
                  >
                    Collection code:{' '}
                    {s.collectionVerificationStatus === 'FAILED'
                      ? 'Locked'
                      : s.collectionVerificationStatus === 'VERIFIED'
                        ? 'Verified'
                        : 'Pending'}
                  </Badge>
                  {s.collectionVerificationStatus !== 'VERIFIED' && s.collectionPinAttemptsRemaining != null && (
                    <span className="text-xs text-emerald-800">
                      {s.collectionPinAttemptsRemaining} attempt{s.collectionPinAttemptsRemaining === 1 ? '' : 's'} remaining
                    </span>
                  )}
                  {s.collectionVerificationStatus === 'FAILED' && canOperate && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={unlockCollection}
                      disabled={busy === 'unlock-collection'}
                    >
                      {busy === 'unlock-collection' ? 'Unlocking…' : 'Unlock collection code'}
                    </Button>
                  )}
                </div>
              )}
            </Card>
          )}

          {collectionCodeReplaced && (
            <Alert tone="success" title="Collection code unlocked">
              The collection code was replaced and the old one no longer works. Nothing was sent. The sender can see the new one on their
              shipment page; the recipient must open their parcel or tracking page and ask for it again.
            </Alert>
          )}

          <Card className="p-4">
            <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Legs</h2>
            <ol className="mt-3 space-y-3">
              {s.legs.map((leg) => {
                const c = controlsFor(leg);
                const h = handoff[leg.id] ?? { pin: '', who: '' };
                const d = departForm[leg.id] ?? { carrierName: '', carrierBookingRef: '' };
                return (
                  <li key={leg.id} className="rounded-bmpl-md border border-[color:var(--bmpl-border)] p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="break-words text-sm font-medium text-[color:var(--bmpl-text)]">
                          {leg.sequence}. {leg.description ?? `${leg.modeLabel} leg`}
                        </p>
                        <p className="mt-0.5 text-xs text-[color:var(--bmpl-text-muted)]">
                          {leg.kind.replace(/_/g, ' ').toLowerCase()} · {leg.modeLabel}
                          {leg.carrier ? ` · ${leg.carrier}` : ''}
                          {leg.carrierBookingRef ? ` · ref ${leg.carrierBookingRef}` : ''}
                          {leg.scheduleNote ? ` · ${leg.scheduleNote}` : ''}
                        </p>
                        <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-[color:var(--bmpl-text-muted)]">
                          {leg.departedAt == null && when(leg.scheduledDepartureAt) && (
                            <span>Scheduled to depart {when(leg.scheduledDepartureAt)}</span>
                          )}
                          {leg.arrivedAt == null && when(leg.scheduledArrivalAt) && (
                            <span>Scheduled to arrive {when(leg.scheduledArrivalAt)}</span>
                          )}
                          {when(leg.departedAt) && <span>Departed {when(leg.departedAt)}</span>}
                          {when(leg.arrivedAt) && <span>Arrived {when(leg.arrivedAt)}</span>}
                          {when(leg.completedAt) && <span>Handed over {when(leg.completedAt)}</span>}
                          {leg.handoffReceivedByName && <span>Taken by {leg.handoffReceivedByName}</span>}
                        </div>
                        {leg.exceptionReason && (
                          <p className="mt-1 break-words text-xs font-medium text-[color:var(--bmpl-warning)]">{leg.exceptionReason}</p>
                        )}
                        {/* TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK:
                            the reason above names what went wrong but never
                            where to act on it -- Stanley's own finding. Points
                            at the recovery controls this leg already renders
                            below, under the exact condition that gates them
                            (and the exact leg-kind check ExceptionRecovery
                            itself uses for "release the driver" -- a
                            transport leg is worked by a carrier, not a
                            driver, so never claiming that option exists for
                            one), so this sentence is never shown when there
                            is nothing below it to point at. */}
                        {leg.exceptionReason && canOperate && leg.status === 'EXCEPTION' && s.status !== 'RETURNED' && (
                          <p className="mt-1 break-words text-xs text-[color:var(--bmpl-text-muted)]">
                            {leg.kind === 'LINE_HAUL'
                              ? 'Resume it, or return/reroute it, below.'
                              : 'Resume it, release the driver, or return/reroute it, below.'}
                          </p>
                        )}
                        {leg.pickupPhotoUrls && leg.pickupPhotoUrls.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {leg.pickupPhotoUrls.map((url, i) => (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                key={i}
                                src={url}
                                alt={`Pickup photo ${i + 1}`}
                                className="h-14 w-14 rounded-bmpl-md border border-[color:var(--bmpl-border)] object-cover"
                              />
                            ))}
                          </div>
                        )}
                      </div>
                      {(() => {
                        // P2-SHIPMENT-PARITY/P2-PARITY-API (#800): same words
                        // as the ops board for the same leg, via the shared
                        // legState() this page couldn't call until serialize()
                        // started sending needsDriverReason. `needsDriver` is
                        // derived, not sent, on this endpoint -- unlike the
                        // ops board's OpsLeg, this one has no separate boolean
                        // field, only the reason enum, and legState() only
                        // ever reads needsDriver as a plain truthiness check
                        // once needsDriverReason is not the UNAVAILABLE case.
                        const state = legState({
                          kind: leg.kind,
                          status: leg.status,
                          operator: leg.operatorName ?? null,
                          operatedByProviderId: leg.operatedByProviderId ?? null,
                          needsDriver: !!leg.needsDriverReason,
                          needsDriverReason: leg.needsDriverReason,
                          // REQ10-ADMIN-RENDER: same truthiness-only read as
                          // needsDriver just above — this endpoint sends the
                          // full {nextOpenDate, nextOpenTime} reason object,
                          // not a plain boolean the way the ops board's
                          // OpsLeg does, so legState() (which only needs to
                          // know whether it's active) gets a boolean here.
                          awaitingReopening: !!leg.awaitingReopening,
                          // MDF-1709: a plain boolean on this endpoint already
                          // (see the Leg interface comment above), unlike
                          // awaitingReopening just above.
                          awaitingHandoff: leg.awaitingHandoff,
                        });
                        return <Badge tone={state.tone}>{state.label}</Badge>;
                      })()}
                    </div>

                    {/*
                     * REQ10-ADMIN-RENDER: Edward's requirement — an
                     * administrator can SEE a deferred leg and when its
                     * terminal next opens. A SEPARATE state from
                     * needsDriverReason's block below: nobody needs to
                     * assign anyone by hand here, the sweeper retries this
                     * leg automatically, so no action control is offered.
                     * nextOpenDate/nextOpenTime carry no hub id/name/address
                     * (the owner's ruling) — rendered exactly as given, no
                     * policy invented beyond the server's own two fields.
                     */}
                    {leg.awaitingReopening && (
                      <div className="mt-3 border-t border-[color:var(--bmpl-border-soft)] pt-3">
                        <p className="text-sm font-medium text-sky-800">
                          Waiting for its terminal to reopen — it will be offered to a driver automatically, no action needed.
                          {leg.awaitingReopening.nextOpenDate && (
                            <>
                              {' '}
                              Next open {leg.awaitingReopening.nextOpenDate}
                              {leg.awaitingReopening.nextOpenTime ? ` at ${leg.awaitingReopening.nextOpenTime}` : ''}.
                            </>
                          )}
                        </p>
                      </div>
                    )}

                    {leg.manualAssignmentPendingSince && (
                      <div className="mt-3 border-t border-[color:var(--bmpl-border-soft)] pt-3">
                        <p className="text-sm font-medium text-amber-800">
                          Manually assigned to {leg.courier?.displayName ?? 'a driver'}, still waiting for them to accept —
                          assigned {relativeTime(leg.manualAssignmentPendingSince)}.
                        </p>
                        {canOperate && (
                          <Button
                            variant="outline"
                            className="mt-2"
                            disabled={busy != null}
                            onClick={() => setAssigning({ legId: leg.id, currentOperator: leg.courier?.displayName ?? null, legDistrict: leg.district ?? null })}
                          >
                            Reassign driver
                          </Button>
                        )}
                      </div>
                    )}

                    {canOperate && (c.start || c.depart || c.arrive || c.handoff) && (
                      <div className="mt-3 border-t border-[color:var(--bmpl-border-soft)] pt-3">
                        {c.start && (
                          <div className="flex flex-wrap gap-2">
                            <Button variant="outline" disabled={busy != null} onClick={() => void act(leg.id, 'start')}>
                              {busy === `${leg.id}:start` ? 'Starting…' : 'Mark picked up'}
                            </Button>
                          </div>
                        )}
                        {c.depart && (
                          <div className="mb-2 flex flex-wrap items-end gap-2">
                            <Field label="Carrier name" htmlFor={`${leg.id}-depart-carrier`} hint="Optional — only needed if none is on record already.">
                              <Input
                                id={`${leg.id}-depart-carrier`}
                                value={d.carrierName}
                                onChange={(e) => setDepartForm({ ...departForm, [leg.id]: { ...d, carrierName: e.target.value } })}
                                placeholder="Enter the carrier's name"
                              />
                            </Field>
                            <Field label="Booking reference" htmlFor={`${leg.id}-depart-ref`} hint="Optional">
                              <Input
                                id={`${leg.id}-depart-ref`}
                                value={d.carrierBookingRef}
                                onChange={(e) => setDepartForm({ ...departForm, [leg.id]: { ...d, carrierBookingRef: e.target.value } })}
                              />
                            </Field>
                          </div>
                        )}
                        <div className="flex flex-wrap gap-2">
                          {c.depart && (
                            <Button
                              variant="outline"
                              disabled={busy != null}
                              onClick={() =>
                                void act(leg.id, 'depart', {
                                  carrierName: d.carrierName.trim() || undefined,
                                  carrierBookingRef: d.carrierBookingRef.trim() || undefined,
                                })
                              }
                            >
                              Mark departed
                            </Button>
                          )}
                          {c.arrive && (
                            <Button variant="outline" disabled={busy != null} onClick={() => void act(leg.id, 'arrive')}>
                              Mark arrived
                            </Button>
                          )}
                        </div>

                        {c.handoff && (
                          <div className="mt-3 flex flex-wrap items-end gap-2">
                            <Field label="Handover code" hint="Held by the receiving terminal.">
                              <Input
                                value={h.pin}
                                onChange={(e) => setHandoff({ ...handoff, [leg.id]: { ...h, pin: e.target.value } })}
                                inputMode="numeric"
                                className="w-28"
                                placeholder="0000"
                              />
                            </Field>
                            <Field label="Received by">
                              <Input
                                value={h.who}
                                onChange={(e) => setHandoff({ ...handoff, [leg.id]: { ...h, who: e.target.value } })}
                                placeholder="Counter staff name"
                              />
                            </Field>
                            <Button
                              disabled={busy != null || h.pin.length < 4 || h.who.trim().length < 2}
                              onClick={() => void act(leg.id, 'handoff', { pin: h.pin.trim(), receivedByName: h.who.trim() })}
                            >
                              Confirm handover
                            </Button>
                          </div>
                        )}
                      </div>
                    )}

                    {canOperate && leg.status !== 'COMPLETED' && leg.status !== 'CANCELLED' && leg.status !== 'EXCEPTION' && (
                      <button
                        onClick={() => void flagException(leg.id)}
                        className="mt-2 text-xs font-medium text-[color:var(--bmpl-warning)] hover:underline"
                      >
                        Report a problem with this leg
                      </button>
                    )}

                    {/*
                     * Requirement 12's gap: scheduleLeg() (POST legs/:id/schedule)
                     * already exists, is tested and already writes these two
                     * columns — this is its only caller anywhere. Line-haul only
                     * (a courier leg's timing is dispatch, not a published
                     * schedule), mirroring SCHEDULABLE_LEG_STATUSES so the control
                     * is not even offered on a leg the server would refuse — but
                     * the server's own guard is what actually enforces that, and
                     * any drift between this list and that one surfaces through
                     * the real refusal message below, not a silently wrong UI.
                     */}
                    {/*
                     * MDF-500: which carrier ORG operates
                     * this line-haul leg, through the interface rather than
                     * only by API. The current assignment is visible to
                     * anyone who can load this page (same read as the rest
                     * of the leg); only logistics.operate gets the control
                     * to change it, same gate the depart/arrive buttons use.
                     * Courier legs (FIRST_MILE/LAST_MILE) are BML driver
                     * work and never show this — a carrier organization has
                     * nothing to do with them.
                     */}
                    {leg.kind === 'LINE_HAUL' && leg.status !== 'COMPLETED' && leg.status !== 'CANCELLED' && (
                      <div className="mt-3 border-t border-[color:var(--bmpl-border-soft)] pt-3">
                        <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Carrier</p>
                        {/* MDF-560 (owner): "booked but no carrier" must read as
                            awaiting fulfilment, not as a routine, low-priority
                            detail -- the muted tone this used to carry said the
                            opposite of what it meant. */}
                        <p className="mt-1 text-sm text-[color:var(--bmpl-text)]">
                          {leg.operatorName ?? <span className="font-medium text-[color:var(--bmpl-warning)]">Not assigned</span>}
                        </p>
                        {canOperate &&
                          (() => {
                            const eligibility = operatorEligibility[leg.id];
                            // Mirrors LegAssignModal's own split exactly (eligible
                            // -drivers/excluded-drivers): one list the carrier can
                            // actually be picked from, one disclosure of who is
                            // left out and why — never a disabled option sitting
                            // inside the pickable list. The carrier already
                            // operating this leg stays selectable even if it has
                            // since become ineligible (e.g. deactivated after
                            // assignment) — otherwise the picker would quietly stop
                            // representing the leg's own real, current state.
                            const selectable = eligibility
                              ? eligibility.filter((p) => p.eligible || p.providerProfileId === leg.operatedByProviderId)
                              : [];
                            const excluded = eligibility
                              ? eligibility.filter((p) => !p.eligible && p.providerProfileId !== leg.operatedByProviderId)
                              : [];
                            return (
                              <div className="mt-2 space-y-2">
                                <div className="flex flex-wrap items-end gap-2">
                                  <Field label="Assign carrier" htmlFor={`op-${leg.id}`}>
                                    {eligibility === undefined ? (
                                      <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
                                        <Spinner className="h-4 w-4" /> Loading eligible carriers…
                                      </div>
                                    ) : eligibility === null ? (
                                      <p className="text-sm text-[color:var(--bmpl-text-muted)]">Could not load carrier eligibility — reload to try again.</p>
                                    ) : (
                                      <Select
                                        id={`op-${leg.id}`}
                                        value={operatorPick[leg.id] ?? leg.operatedByProviderId ?? ''}
                                        onChange={(e) => setOperatorPick({ ...operatorPick, [leg.id]: e.target.value })}
                                        className="w-56"
                                      >
                                        <option value="">— none —</option>
                                        {selectable.map((p) => (
                                          <option key={p.providerProfileId} value={p.providerProfileId}>
                                            {p.businessName}
                                          </option>
                                        ))}
                                      </Select>
                                    )}
                                  </Field>
                                  <Button
                                    variant="outline"
                                    disabled={
                                      busy != null ||
                                      !eligibility ||
                                      (operatorPick[leg.id] ?? leg.operatedByProviderId ?? '') === (leg.operatedByProviderId ?? '')
                                    }
                                    onClick={() => void assignOperator(leg.id)}
                                  >
                                    {busy === `${leg.id}:operator` ? 'Saving…' : 'Assign'}
                                  </Button>
                                </div>
                                {excluded.length > 0 && (
                                  <details className="rounded-bmpl-lg border border-[color:var(--bmpl-border)] px-3 py-2 text-sm">
                                    <summary className="cursor-pointer font-medium text-[color:var(--bmpl-text)]">
                                      {excluded.length} carrier{excluded.length === 1 ? '' : 's'} not listed, and why
                                    </summary>
                                    <ul className="mt-2 space-y-2" aria-label="Carriers not listed">
                                      {excluded.map((p) => (
                                        <li key={p.providerProfileId} className="rounded-bmpl-md bg-[color:var(--bmpl-surface-muted)] px-3 py-2">
                                          <span className="font-medium text-[color:var(--bmpl-text)]">{p.businessName}</span>
                                          <span className="block text-[color:var(--bmpl-text-muted)]">{p.reasons.join(', ')}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  </details>
                                )}
                              </div>
                            );
                          })()}
                      </div>
                    )}

                    {canOperate && canScheduleLeg(leg) && (
                      <div className="mt-3 border-t border-[color:var(--bmpl-border-soft)] pt-3">
                        <p className="text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]">Carrier schedule</p>
                        <div className="mt-2 flex flex-wrap items-end gap-2">
                          <Field label="Departs">
                            <Input
                              type="datetime-local"
                              value={schedule[leg.id]?.departure ?? ''}
                              onChange={(e) =>
                                setSchedule({
                                  ...schedule,
                                  [leg.id]: { departure: e.target.value, arrival: schedule[leg.id]?.arrival ?? '' },
                                })
                              }
                            />
                          </Field>
                          <Field label="Arrives">
                            <Input
                              type="datetime-local"
                              value={schedule[leg.id]?.arrival ?? ''}
                              onChange={(e) =>
                                setSchedule({
                                  ...schedule,
                                  [leg.id]: { departure: schedule[leg.id]?.departure ?? '', arrival: e.target.value },
                                })
                              }
                            />
                          </Field>
                          <Button
                            variant="outline"
                            disabled={busy != null || !((schedule[leg.id]?.departure || schedule[leg.id]?.arrival))}
                            onClick={() => void submitSchedule(leg.id)}
                          >
                            {busy === `${leg.id}:schedule` ? 'Saving…' : 'Save schedule'}
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* BMPL-364: once a return has already been booked against
                        this shipment, s.status flips to RETURNED (BMPL-356) —
                        that is read here, not re-derived, same "client
                        restates nothing the server owns" rule as everywhere
                        else on this page. A reroute now flips status to
                        REROUTED the same way (BMPL-367 fixed the gap this
                        comment used to describe — see `recompute()`'s own
                        comment in shipment.service.ts), so both terminal
                        states are checked the same way below, through
                        `stranded`. */}
                    {/*
                     * Requirement 10's gap, distinct from the return/reroute
                     * panel above: resuming the SAME leg, or releasing an
                     * assigned driver, with no new transport service booked
                     * and nothing charged. Both panels mount side by side on
                     * the same EXCEPTION leg — an operator picks whichever
                     * fate actually applies; resolveException's own guards
                     * (settled return/reroute, already resolved, etc.) are
                     * the real gate, this is only where the trigger shows.
                     *
                     * WORKER-HUB-LEG-ADMIN-GAPS: `stranded` mirrors the
                     * server's own `isStrandedDeadEnd` (shipment.service.ts)
                     * — EXCEPTION on a shipment already resolved another way.
                     * resolveException refuses BOTH its resolutions here, and
                     * a second return/reroute makes no sense once one is
                     * already booked, so ExceptionResolution is not offered
                     * at all; ExceptionRecovery renders its own, different
                     * trigger for this exact case (recover-stranded) instead
                     * of RESUME/RELEASE_DRIVER. This is the state that used
                     * to leave a leg with no button anywhere — previously
                     * `s.status !== 'RETURNED'` hid BOTH panels for it and
                     * left nothing in their place.
                     */}
                    {leg.status !== 'EXCEPTION' && recovered[leg.id] && <RecoveryNotice done={recovered[leg.id]!.done} legKind={leg.kind} rotated={recovered[leg.id]!.rotated} />}
                    {canOperate && leg.status === 'EXCEPTION' && (() => {
                      const stranded = s.status === 'RETURNED' || s.status === 'REROUTED';
                      return (
                        <>
                          {!stranded && <ExceptionResolution legId={leg.id} canManage={canManage} onResolved={load} />}
                          <ExceptionRecovery
                            legId={leg.id}
                            legKind={leg.kind}
                            stranded={stranded}
                            onResolved={async (done, rotated) => {
                              setRecovered((prev) => ({ ...prev, [leg.id]: { done, rotated } }));
                              await load();
                            }}
                          />
                        </>
                      );
                    })()}
                  </li>
                );
              })}
            </ol>
          </Card>

          <Card className="p-4">
            <h2 className="text-sm font-semibold text-[color:var(--bmpl-text)]">Chain of custody</h2>
            <p className="mt-0.5 text-xs text-[color:var(--bmpl-text-muted)]">Append-only. Nothing on this screen can rewrite it.</p>
            <ul className="mt-3 space-y-2">
              {s.custody.map((c) => (
                <li key={c.id} className="flex flex-wrap gap-x-2 text-xs text-[color:var(--bmpl-text-muted)]">
                  <span className="font-medium text-[color:var(--bmpl-text)]">
                    {c.fromHolder ? `${c.fromHolder.toLowerCase()} → ` : ''}
                    {c.toHolder.toLowerCase()}
                  </span>
                  {c.actorLabel && <span>{c.actorLabel}</span>}
                  {c.note && <span className="text-[color:var(--bmpl-text-muted)]">{c.note}</span>}
                  <span className="text-[color:var(--bmpl-text-faint)]">{when(c.occurredAt)}</span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}

      {assigning && (
        <LegAssignModal
          legId={assigning.legId}
          mode="reassign"
          currentOperator={assigning.currentOperator}
          legDistrict={assigning.legDistrict}
          onClose={() => setAssigning(null)}
          onDone={() => {
            setAssigning(null);
            void load();
          }}
        />
      )}

      {cancelling && s && (
        <ShipmentCancelPanel
          shipmentId={s.id}
          reference={s.reference}
          custodyTransferred={s.custody.some((c) => c.fromHolder != null)}
          onClose={() => setCancelling(false)}
          onCancelled={async () => {
            setCancelling(false);
            await load();
          }}
        />
      )}
    </div>
  );
}
