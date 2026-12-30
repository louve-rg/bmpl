import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  canPerform,
  DELIVERY_STATUS_LABELS,
  isAvailable,
  isLegActionable,
  rankDrivers,
  TERMINAL_LEG_STATUSES,
  type DriverCandidate,
  type LegView,
  type RankedDriver,
} from '@bmpl/shared';
import type { AssignShipmentLegInput, ReassignShipmentLegInput } from '@bmpl/validation';
import type { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { DriverService, type ExclusionReasonCode } from '../driver/driver.service';
import { DispatchEngineService } from '../dispatch/dispatch-engine.service';
import { isShipmentPaidForDispatch } from '../dispatch/dispatch-rules';
import { LogisticsNetworkService } from './logistics-network.service';

export type LegDispatchOutcome =
  | { result: 'OFFERED'; driverProfileId: string }
  | { result: 'SKIPPED'; reason: string }
  /**
   * BMPL-273: an otherwise-dispatchable first-mile leg whose projected
   * arrival at its destination terminal falls outside that terminal's
   * configured hours. Distinct from SKIPPED (no eligible driver, leg not
   * actionable yet, …) because a caller that only checks for OFFERED would
   * otherwise not be able to tell "still waiting for a driver" apart from
   * "waiting for the terminal to open" — see dispatchLeg's own comment for
   * why no persisted "scheduled for" state is needed to make this self-correct.
   */
  | { result: 'DEFERRED'; reason: string }
  | { result: 'EXHAUSTED' };

/**
 * Where a courier leg's own point of departure sits, district-wise — the one
 * rule `districtFor` below enforces for dispatch and every leg-bearing
 * payload (the shipping quote preview, the admin ops board, the admin
 * shipment detail page) now reuses for display, so there is exactly one
 * place this branching is written rather than two that can drift apart
 * (MDF-849). A FIRST_MILE/DIRECT leg starts at a door, never a hub —
 * `originHub` is null for it — so its district can only come from the
 * shipment's own origin; every other kind starts at its own `originHub`,
 * which is NOT necessarily the shipment's origin or destination district (a
 * middle LINE_HAUL leg's hub is neither), and is never a driver's merely
 * ELIGIBLE district either — a driver can be eligible via a configured
 * service area that differs from their declared home district, which is the
 * confusion MDF-849 was filed over.
 */
export function legOriginDistrict(
  leg: { kind: string; originHub: { district: string } | null },
  shipmentOriginDistrict: string | null,
): string | null {
  return leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT' ? shipmentOriginDistrict : (leg.originHub?.district ?? null);
}

/** City counterpart to {@link legOriginDistrict} — same branching, the city
 *  half. Optional, unlike the district: a missing city falls back to
 *  district-only eligibility rather than being treated as a non-match. */
export function legOriginCity(
  leg: { kind: string; originHub: { city: string } | null },
  shipmentOriginCity: string | null,
): string | null {
  return (leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT' ? shipmentOriginCity : leg.originHub?.city) ?? null;
}

/**
 * Offering a courier leg to a driver.
 *
 * This is NOT a second dispatch engine. Everything that decides whether a driver
 * may take work stays where it already lives: eligibility and service areas come
 * from DriverService, ranking from the pure module in @bmpl/shared, and the
 * offer timeout / retry budget / concurrency cap from the delivery engine's own
 * settings. Two places deciding who may drive is how the two drift.
 *
 * What is genuinely new is small and unavoidable: the offer is written to a
 * different table. A shipment leg is not an OrderDelivery and cannot be made
 * into one — OrderDelivery requires a vendor order and permits exactly one per
 * order, so a shipment's first AND last mile could never both be one.
 *
 * The rule this service exists to respect: a leg is only ever offered when the
 * parcel is physically where the driver is being sent. `isLegActionable` decides
 * that, and it is the same function the shipment layer uses — no courier is sent
 * to a terminal a parcel is still flying towards.
 */
@Injectable()
export class ShipmentDispatchService {
  private readonly logger = new Logger(ShipmentDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly drivers: DriverService,
    private readonly engine: DispatchEngineService,
    private readonly network: LogisticsNetworkService,
  ) {}

  /**
   * Offer one courier leg to the best available driver.
   *
   * Safe to call repeatedly: it re-reads state and no-ops when the leg is held,
   * not yet its turn, or past its retry budget. It is called when a shipment is
   * booked, when the previous leg completes, when a driver declines, and from the
   * sweeper — so idempotence is the only workable contract. That same
   * repeat-safety is what BMPL-273's hub-hours defer below relies on: it needs
   * no scheduling mechanism of its own, only to be re-evaluated on the existing
   * cadence.
   *
   * `now` defaults to the real clock and exists so a test can drive the
   * projected-arrival check deterministically; no production caller passes it.
   */
  async dispatchLeg(legId: string, now: Date = new Date()): Promise<LegDispatchOutcome> {
    const cfg = await this.engine.settings();
    if (!cfg.automatic) return { result: 'SKIPPED', reason: 'automatic dispatch is disabled' };

    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        kind: true,
        status: true,
        courierStatus: true,
        offerCount: true,
        sequence: true,
        originHubId: true,
        originHub: { select: { name: true, district: true, city: true } },
        destinationHubId: true,
        destinationHub: { select: { name: true } },
        durationMinutes: true,
        shipment: {
          select: {
            id: true,
            reference: true,
            isTest: true,
            // Who booked the shipment — kept out of the courier pool for their
            // own parcel, on both the first mile and the last.
            customerUserId: true,
            originDistrict: true,
            originCity: true,
            quotedTotalMinor: true,
            payment: { select: { status: true } },
            legs: { select: { sequence: true, kind: true, mode: true, status: true } },
            availabilityWindows: { select: { role: true, startTime: true, endTime: true } },
          },
        },
      },
    });
    if (!leg) return { result: 'SKIPPED', reason: 'leg not found' };
    if (leg.kind === 'LINE_HAUL') return { result: 'SKIPPED', reason: 'a transport leg is operated by a carrier, not a driver' };

    // THE payment invariant. An unpaid shipment must never become a driver's
    // job. Leg statuses already encode this — an unpaid booking leaves them all
    // PENDING — but this is the check that makes it true regardless of how the
    // leg got here, including a future caller that sets a status directly.
    if (!(await this.isPaidFor(leg.shipment))) {
      return { result: 'SKIPPED', reason: 'the shipment has not been paid for' };
    }
    if (leg.courierStatus != null && leg.courierStatus !== 'PENDING_ASSIGNMENT' && leg.courierStatus !== 'DRIVER_DECLINED') {
      return { result: 'SKIPPED', reason: `leg is ${leg.courierStatus}` };
    }

    // THE invariant. A last-mile leg whose line-haul is still in the air is not
    // dispatchable, however many times this is called.
    if (!isLegActionable(leg.shipment.legs as LegView[], leg.sequence)) {
      return { result: 'SKIPPED', reason: 'the parcel has not reached this leg yet' };
    }

    // BMPL-273 / BMPL-177: a first-mile leg ends by a driver handing the
    // parcel to terminal staff. If the projected arrival would land outside
    // that terminal's configured hours, the owner's ruling is warn and
    // reschedule into a future open window — never refuse outright, and
    // never silently proceed as if nothing were wrong. Concretely: this leg
    // is simply left undispatched (DEFERRED, not EXHAUSTED — it costs no
    // offer budget), and the sweeper that already re-evaluates every
    // undispatched leg on a fixed interval (shipment-dispatch.scheduler.ts,
    // every 20s) re-runs this same check on each tick. Since "now" advances
    // in step with the projected arrival (now + this leg's own
    // durationMinutes), it self-corrects the moment that instant falls
    // inside a future open window — no new "scheduled for" state needs to be
    // persisted anywhere for that to happen.
    //
    // WS-F2-TERMINAL-HOURS (owner's ruling): a last-mile leg STARTS by a
    // driver walking into terminal staff to collect the parcel
    // (route-planner.ts sets a LAST_MILE leg's originHubId to the
    // destination-side terminal — the same hub a first-mile leg would have
    // just handed the parcel INTO), so the identical "will this terminal
    // actually be open" question applies there too — BMPL-273 only ever
    // asked it for the hub a FIRST_MILE leg is heading TOWARDS, never for
    // the hub a LAST_MILE leg starts FROM. That was the real gap behind
    // Edward's report: not a wrongly-aggressive block, but this asymmetry
    // left half of "does the terminal need to be open for this leg" unasked
    // — see the PR body for the full root-cause writeup.
    //
    // The instant evaluated differs because the physical act differs: a
    // first-mile driver is traveling TO the terminal, so the terminal needs
    // to be open at the PROJECTED ARRIVAL (now + this leg's own
    // durationMinutes, below). A last-mile driver collects FROM the
    // terminal the moment they accept the job — there is no travel-to-hub
    // leg of its own to project forward over — so the terminal needs to be
    // open right NOW, the same "no travel-to-sender estimator exists, so
    // `now` IS the instant" reasoning the availability-window check below
    // already uses for a sender pickup.
    //
    // DIRECT never touches a hub at all (route-planner.ts sets both hub ids
    // null for it), so it has nothing for either branch to evaluate — the
    // asymmetry BMPL-260 identified a person deciding when to walk in has no
    // computable arrival instant either, which is exactly why
    // customer-collection and PICKUP fulfilment stay untouched by this leg:
    // neither is a leg this method ever dispatches a driver for.
    //
    // MISSING-HOURS BEHAVIOUR IS IDENTICAL BY CONSTRUCTION, NOT BY A SEPARATE
    // CHOICE: both branches call the exact same `hubHoursStatus` resolver
    // this file has always used, which already fails OPEN for a hub with no
    // configured hours (every hub in production today, per that resolver's
    // own unconstrained default) — so an origin hub with absent hours
    // dispatches a LAST_MILE leg exactly as before this change, the same way
    // an unconfigured destination hub already dispatches a FIRST_MILE leg.
    // No new terminal-operating policy is invented here for missing data;
    // the existing one is simply asked a second, previously-unasked question.
    const hubToCheck =
      leg.kind === 'FIRST_MILE' ? { id: leg.destinationHubId, name: leg.destinationHub?.name, atArrival: true }
      : leg.kind === 'LAST_MILE' ? { id: leg.originHubId, name: leg.originHub?.name, atArrival: false }
      : null;
    if (hubToCheck?.id) {
      const instant = hubToCheck.atArrival ? new Date(now.getTime() + leg.durationMinutes * 60_000) : now;
      const hours = await this.network.hubHoursStatus(hubToCheck.id, instant);
      if (!hours.isOpen) {
        const hubName = hubToCheck.name ?? 'the terminal';
        // BMPL-275: named per god's stated preference — the next open window
        // is exactly what an operator would otherwise have to go and look
        // up themselves, and the resolver already computed it.
        const nextOpen = hours.nextOpen
          ? ` It is next open ${hours.nextOpen.date}${hours.nextOpen.openTime ? ` at ${hours.nextOpen.openTime}` : ''}.`
          : ' No open window is configured within the next two weeks.';
        const when = hubToCheck.atArrival ? `the projected arrival time (${instant.toISOString()})` : `right now (${instant.toISOString()})`;
        const reason = `${hubName} is outside its configured hours at ${when}.${nextOpen}`;
        this.logger.warn(`leg ${leg.id} deferred — ${reason}`);
        await this.recordDeferralIfNew(leg.id, leg.shipment.id, leg.shipment.reference, reason, {
          cause: 'HUB_HOURS',
          hubId: hubToCheck.id,
        });
        return { result: 'DEFERRED', reason };
      }
    }

    // BMPL-284/285/287: the SENDER's or RECIPIENT's own configured
    // availability window — a different constraint from a hub's opening
    // hours, and NOT hub-hours-shaped, per BMPL-284's own finding: no
    // weekly pattern, no date exceptions, just a flat set of time-of-day
    // ranges (packages/shared/src/availability-windows.ts). Same ruling,
    // same mechanism, same audit action as the hub-hours check just above
    // — reused deliberately, not duplicated: DEFERRED, no persisted
    // "scheduled for" state, the sweeper's existing cadence is what makes
    // it self-correct, and recordDeferralIfNew's dedup already covers
    // BOTH causes because it keys on the leg, not on which check deferred it.
    //
    // UNLIKE hub hours, this applies to BOTH ends of the journey — a hub is
    // never a LAST_MILE destination, but a recipient's own door always is
    // — and DIRECT touches both parties within the SAME leg, checked at
    // two different instants: the sender at `now` (no travel-to-sender
    // estimator exists — same honest reasoning BMPL-273 already used for
    // "now" as the base of a hub-arrival projection — so `now` IS the
    // projected pickup instant), the recipient at `now + durationMinutes`
    // (the projected delivery instant, exactly like the hub-arrival check
    // above uses for FIRST_MILE).
    //
    // A shipment with no configured windows at all (every shipment in
    // production today) resolves isAvailable():true for both roles via its
    // own unconstrained default, so this changes nothing for any existing
    // shipment.
    if (leg.kind === 'FIRST_MILE' || leg.kind === 'LAST_MILE' || leg.kind === 'DIRECT') {
      const windows = leg.shipment.availabilityWindows;
      if (leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT') {
        if (!isAvailable(now, windows, 'SENDER')) {
          const reason = `the sender is outside their configured availability window at the projected pickup time (${now.toISOString()}).`;
          this.logger.warn(`leg ${leg.id} deferred — ${reason}`);
          await this.recordDeferralIfNew(leg.id, leg.shipment.id, leg.shipment.reference, reason, {
            cause: 'AVAILABILITY_WINDOW',
            role: 'SENDER',
          });
          return { result: 'DEFERRED', reason };
        }
      }
      if (leg.kind === 'LAST_MILE' || leg.kind === 'DIRECT') {
        const projectedDelivery = new Date(now.getTime() + leg.durationMinutes * 60_000);
        if (!isAvailable(projectedDelivery, windows, 'RECIPIENT')) {
          const reason = `the recipient is outside their configured availability window at the projected delivery time (${projectedDelivery.toISOString()}).`;
          this.logger.warn(`leg ${leg.id} deferred — ${reason}`);
          await this.recordDeferralIfNew(leg.id, leg.shipment.id, leg.shipment.reference, reason, {
            cause: 'AVAILABILITY_WINDOW',
            role: 'RECIPIENT',
          });
          return { result: 'DEFERRED', reason };
        }
      }
    }

    // DISPATCH-2 (god's ruling): `rankFor`'s untried-driver exclusion below is
    // scoped to THIS leg's own `ShipmentLegOffer` history, so a brand-new
    // driver signup in this leg's district makes them "untried" for THIS leg
    // again — correct in isolation, but it meant `sweepExhaustedRecovery`
    // could revive a long-declined leg every time anyone signs up nearby, with
    // no bound at all. EXHAUSTED's own admin alarm (`markExhausted`) never got
    // a chance to stay EXHAUSTED long enough for a human to see it; it just
    // flickered through recovery and back, offerCount climbing forever.
    // Bounding on `offerCount` against the SAME `cfg.maxOffers` the
    // marketplace delivery engine already enforces (`dispatch-engine.service.ts`)
    // closes it with no new state and no new policy: once a leg has been
    // offered `maxOffers` times, it is done trying, full stop — regardless of
    // whether a technically-untried driver exists — and `sweepExhaustedRecovery`
    // (below) honors the same bound, so it never clears `dispatchExhaustedAt`
    // for a leg that already spent its budget. A human still closes it via
    // `assignManual`, exactly as the alarm already says.
    if (leg.offerCount >= cfg.maxOffers) {
      await this.markExhausted(leg.id, leg.shipment.reference, leg.offerCount);
      return { result: 'EXHAUSTED' };
    }

    // Where the driver has to BE to start: a first mile and a door-to-door run
    // both collect from the sender's district; a last mile collects from the
    // arrival terminal. BMPL-194: the city that goes with whichever of those
    // is in play — same location, same choice, just the finer grain of it.
    const district =
      leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT' ? leg.shipment.originDistrict : leg.originHub?.district;
    if (!district) return { result: 'SKIPPED', reason: 'no district to search for drivers in' };
    const city =
      (leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT' ? leg.shipment.originCity : leg.originHub?.city) ?? null;

    const { ranked, eligiblePoolSize } = await this.rankFor(
      leg.id,
      district,
      city,
      cfg.maxConcurrentPerDriver,
      leg.shipment.isTest,
      leg.shipment.customerUserId,
    );
    if (ranked.length === 0) {
      if (eligiblePoolSize === 0) {
        // Not exhausted — nobody is online right now. The sweeper will try
        // again. Previously this was silent forever: offerCount never
        // incremented without an offer, so a leg stuck here could never even
        // reach EXHAUSTED's own alert. recordUnavailableIfNew is what closes
        // that — same transition-only dedup as recordDeferralIfNew above, so
        // a district stuck empty for hours gets exactly one alert, not one
        // every 20-second sweep. A business dependency (no driver onboarded
        // or online here), not an engineering defect — root CLAUDE.md §5's
        // own classification.
        await this.recordUnavailableIfNew(leg, district);
        return { result: 'SKIPPED', reason: 'no eligible driver is available' };
      }
      // CLOSE-1 (dispatch exhaustion recovery): the pool was non-empty before
      // exclusion, so at least one driver WAS eligible — every one of them has
      // already been offered this exact leg (declined or let the offer
      // expire) and `rankFor` excludes a driver this leg has already asked,
      // on purpose, so they are never auto-offered it twice. That is a real
      // "ran through everyone, nobody took it" state, not an arbitrary
      // attempt count — the thing that genuinely needs a human. It does not
      // mean forever: sweepExhaustedRecovery (below) re-runs exactly this
      // same pool computation on the existing sweep cadence and clears
      // dispatchExhaustedAt the moment a driver who has NEVER been offered
      // this leg becomes eligible, so "needs a human" self-corrects the same
      // way a BMPL-273 hub-hours deferral already does.
      await this.markExhausted(leg.id, leg.shipment.reference, leg.offerCount);
      return { result: 'EXHAUSTED' };
    }

    const chosen = ranked[0]!;

    // The pool query already excluded the sender, so reaching this with the
    // sender selected means something upstream is wrong. Refuse rather than
    // offer: a courier leg exists so that somebody other than the sender carries
    // the parcel, and a sender who is also the courier can confirm their own
    // collection and their own delivery with nobody independent in the chain.
    const chosenUserId = await this.prisma.driverProfile
      .findUnique({ where: { id: chosen.driverProfileId }, select: { userId: true } })
      .then((p) => p?.userId ?? null);
    if (chosenUserId && chosenUserId === leg.shipment.customerUserId) {
      this.logger.error(
        `refusing to offer leg ${leg.id} to the sender's own driver profile ${chosen.driverProfileId}`,
      );
      return { result: 'SKIPPED', reason: 'the only candidate was the sender, who cannot courier their own parcel' };
    }

    const vehicleId = await this.pickVehicle(chosen.driverProfileId, district, city, leg.shipment.isTest);
    const expiresAt = new Date(Date.now() + cfg.offerTimeoutSeconds * 1000);

    const won = await this.prisma.$transaction(async (tx) => {
      // Conditional, not an update by id: the sweeper and a completing previous
      // leg can both reach this line. Exactly one of them may write the offer.
      const claimed = await tx.shipmentLeg.updateMany({
        where: {
          id: leg.id,
          assignedDriverProfileId: null,
          courierStatus: leg.courierStatus ?? null,
        },
        data: {
          courierStatus: 'ASSIGNED',
          assignedDriverProfileId: chosen.driverProfileId,
          assignedVehicleId: vehicleId,
          assignedAt: new Date(),
          offerExpiresAt: expiresAt,
          offerCount: { increment: 1 },
          declinedAt: null,
          declineReason: null,
          // CLOSE-20: an offer is being created for this leg right now, so
          // whatever "no eligible driver" episode set this is over — the
          // one clearing trigger named for the automatic path. Every
          // automatic route (sweepUndispatched, sweepExpiredOffers's
          // re-offer, sweepExhaustedRecovery) funnels through this exact
          // transaction, so clearing it here covers all three with no
          // second mechanism.
          dispatchUnavailableAt: null,
          // WS-F2-TERMINAL-HOURS: the clearing trigger for a hub-hours /
          // availability-window deferral — an offer landing here means
          // whatever deferred episode set this (if any) is over. Cleared
          // unconditionally like dispatchUnavailableAt just above, not
          // merely set-once: this is the half of the fix that actually has
          // to work, or every leg ever deferred would show as stuck forever.
          dispatchDeferredAt: null,
        },
      });
      if (claimed.count === 0) return false;
      // History and denormalized state commit together, or neither does. An
      // offer the leg remembers but the history does not would let the same
      // driver be asked twice.
      await tx.shipmentLegOffer.create({
        data: { shipmentLegId: leg.id, driverProfileId: chosen.driverProfileId, vehicleId, status: 'ACTIVE' },
      });
      await this.audit.record(
        {
          action: 'SHIPMENT_LEG_OFFERED',
          newValue: { legId: leg.id, shipmentId: leg.shipment.id, reference: leg.shipment.reference, driverProfileId: chosen.driverProfileId, offer: leg.offerCount + 1 },
        },
        tx,
      );
      return true;
    });
    if (!won) return { result: 'SKIPPED', reason: 'another dispatcher got there first' };
    await this.notifyDriver(chosen.driverProfileId, leg.id, leg.kind, leg.shipment.reference);
    return { result: 'OFFERED', driverProfileId: chosen.driverProfileId };
  }

  /**
   * Rank the eligible drivers in a district.
   *
   * The one thing this cannot borrow wholesale from the delivery engine is the
   * workload count, which has to span BOTH tables: a driver already holding
   * three marketplace deliveries is not free to take a shipment leg as well, and
   * counting only one table would quietly hand them a fourth job.
   *
   * CLOSE-1 (dispatch exhaustion recovery): a driver already holding a
   * `ShipmentLegOffer` row for THIS leg is EXCLUDED here, not merely sorted
   * last — once automatic dispatch has asked them and they declined or let
   * the offer lapse, they are never auto-offered the same leg again (an
   * admin can still choose them by hand via `assignManual`, which does not
   * go through this method at all). `eligiblePoolSize` is the count BEFORE
   * that exclusion, so a caller can tell "nobody eligible is online" (pool
   * itself is 0 — a business dependency) apart from "every eligible driver
   * has already been tried" (pool is non-empty, but everyone in it is
   * excluded — a real EXHAUSTED state, the one that needs a human). Returning
   * both from one query, rather than two call sites each deriving their own
   * notion of "eligible," is what keeps those two states from drifting apart.
   */
  private async rankFor(
    legId: string,
    district: string,
    city: string | null,
    maxConcurrent: number,
    isTest: boolean,
    requesterUserId?: string | null,
  ): Promise<{ ranked: RankedDriver[]; eligiblePoolSize: number }> {
    const pool = await this.drivers.eligibleDriversForDistrict(district, { isTest, excludeUserId: requesterUserId, city });
    if (pool.length === 0) return { ranked: [], eligiblePoolSize: 0 };
    const ids = pool.map((d) => d.driverProfileId);

    const [deliveryLoad, legLoad, lastAssignments, priorOffers] = await Promise.all([
      this.prisma.orderDelivery.groupBy({
        by: ['assignedDriverProfileId'],
        where: {
          assignedDriverProfileId: { in: ids },
          status: { in: ['ASSIGNED', 'DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING'] },
        },
        _count: { _all: true },
      }),
      this.prisma.shipmentLeg.groupBy({
        by: ['assignedDriverProfileId'],
        where: {
          assignedDriverProfileId: { in: ids },
          courierStatus: { in: ['ASSIGNED', 'DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING'] },
          // DISPATCH-6: the leg's OWN status is the truth about whether it is
          // still open. `courierStatus` is a second, driver-app-facing column
          // that a completed staff/terminal handoff can leave stale at
          // whatever it held a moment before completion (typically ARRIVING)
          // -- see `ShipmentService.completeLeg`. Excluding a leg that has
          // already reached a terminal `status` here means a stale
          // `courierStatus` can never again be mistaken for live load, no
          // matter which code path left it unsynced.
          status: { notIn: [...TERMINAL_LEG_STATUSES] },
        },
        _count: { _all: true },
      }),
      // Fairness looks at ALL their recent work, not just shipping. A driver who
      // took a marketplace delivery a minute ago is not the idlest candidate.
      this.prisma.deliveryAssignment.groupBy({
        by: ['driverProfileId'],
        where: { driverProfileId: { in: ids } },
        _max: { assignedAt: true },
      }),
      // Drivers who have already seen THIS leg — excluded below (CLOSE-1),
      // not merely deprioritized.
      this.prisma.shipmentLegOffer.findMany({
        where: { shipmentLegId: legId, driverProfileId: { in: ids } },
        select: { driverProfileId: true },
        distinct: ['driverProfileId'],
      }),
    ]);

    const load = new Map<string, number>();
    for (const row of [...deliveryLoad, ...legLoad]) {
      if (!row.assignedDriverProfileId) continue;
      load.set(row.assignedDriverProfileId, (load.get(row.assignedDriverProfileId) ?? 0) + row._count._all);
    }
    const legOffers = await this.prisma.shipmentLegOffer.groupBy({
      by: ['driverProfileId'],
      where: { driverProfileId: { in: ids } },
      _max: { assignedAt: true },
    });
    const lastBy = new Map<string, Date | null>();
    for (const row of lastAssignments) lastBy.set(row.driverProfileId, row._max.assignedAt);
    for (const row of legOffers) {
      const seen = lastBy.get(row.driverProfileId);
      const at = row._max.assignedAt;
      if (at && (!seen || at > seen)) lastBy.set(row.driverProfileId, at);
    }
    const offered = new Set(priorOffers.map((o) => o.driverProfileId));

    const eligible: DriverCandidate[] = pool
      .map((d) => ({
        driverProfileId: d.driverProfileId,
        activeDeliveries: load.get(d.driverProfileId) ?? 0,
        lastAssignedAt: lastBy.get(d.driverProfileId) ?? null,
        ratingAverage: d.ratingAverage,
        completedDeliveries: d.completedDeliveries,
        isLocal: d.homeDistrict === district,
        // Never true here — a driver this leg has already offered to is
        // excluded just below, not ranked last (CLOSE-1).
        previouslyOffered: false,
      }))
      .filter((c) => c.activeDeliveries < maxConcurrent);

    const untried = eligible.filter((c) => !offered.has(c.driverProfileId));
    return { ranked: rankDrivers(untried, new Date()), eligiblePoolSize: eligible.length };
  }

  private async pickVehicle(driverProfileId: string, district: string, city: string | null, isTest: boolean): Promise<string | null> {
    const e = await this.drivers.assignmentEligibility(driverProfileId, district, undefined, { isTestDelivery: isTest, city });
    if (!e.eligible || e.usableVehicles.length === 0) return null;
    return (e.usableVehicles.find((v) => v.isPrimary) ?? e.usableVehicles[0])!.id;
  }

  /* ------------------------------------------------ admin manual assignment */

  /**
   * The eligible pool for one courier leg, for the admin console to choose from.
   * Same filters the assignment itself will apply — the matching side of the
   * simulation boundary, never the sender — so an administrator is not offered
   * a choice the assignment would then refuse.
   */
  async eligibleDriversForLeg(legId: string) {
    const leg = await this.loadForAssignment(legId);
    const district = this.districtFor(leg);
    return this.drivers.eligibleDriversForDistrict(district, {
      isTest: leg.shipment.isTest,
      excludeUserId: leg.shipment.customerUserId,
      city: this.cityFor(leg),
    });
  }

  /**
   * WS-A-EDWARD-DISPATCH, Cause 2 visibility fix (fix a, god's authorization,
   * contract agreed with Phyllis): a sibling read alongside
   * `eligibleDriversForLeg` above — that method's own response stays a bare
   * array (apps/admin's LegAssignModal types and consumes it as exactly
   * that; widening it would break that contract). This names every
   * otherwise-plausible driver who is NOT in the eligible pool, and why —
   * the same reasons `assignmentEligibility` already gives `assignManual`'s
   * 400, surfaced here before anyone has to attempt the assignment at all.
   * Changes no eligibility outcome anywhere: this is a read.
   *
   * "Plausible" (`DriverService.candidateDriverIdsForDistrict`) means
   * approved drivers who have declared this district — bounded to 30, so
   * the list is never "every driver in the system." Two more candidates are
   * always added on top of that bound, because each is a specific question
   * an admin would otherwise have no answer to at all:
   *  - the shipment's own sender, if they hold a driver profile at all
   *    (SENDER_IS_DRIVER — `eligibleDriversForDistrict`'s `excludeUserId`
   *    removes them from the pool query itself, so without this they would
   *    never appear anywhere, eligible or excluded);
   *  - a driver who already carries ANOTHER leg of this SAME shipment and
   *    is excluded — the shape BMPL-194 city narrowing produces when an
   *    admin declares only the pickup town. That fact is appended to their
   *    `reason` sentence as context on the real blocking rule (most often
   *    `CITY_NOT_SERVED`); it is never its own reason, because there is no
   *    rule anywhere barring one driver from carrying two legs of the same
   *    shipment — nothing here invents one.
   *
   * `reasonCode` names the FIRST (primary) blocking rule when a driver fails
   * more than one; `reason` is the full sentence, every failing rule joined,
   * exactly as `assignManual`'s own 400 already phrases it. Empty array
   * means nobody plausible is excluded for a nameable reason — never
   * conflated with an error, since this method only ever returns or throws
   * NotFoundException for a bad legId.
   */
  async excludedDriversForLeg(legId: string): Promise<
    Array<{ driverProfileId: string; name: string; displayName: string | null; reasonCode: ExclusionReasonCode; reason: string }>
  > {
    const leg = await this.loadForAssignment(legId);
    const district = this.districtFor(leg);
    const city = this.cityFor(leg);
    const isTest = leg.shipment.isTest;

    const priorLegDrivers = new Map(
      leg.shipment.legs
        .filter((l) => l.id !== leg.id && l.assignedDriverProfileId != null)
        .map((l) => [l.assignedDriverProfileId!, { sequence: l.sequence, kind: l.kind }] as const),
    );

    let senderDriverProfileId: string | null = null;
    if (leg.shipment.customerUserId) {
      const senderProfile = await this.prisma.driverProfile.findUnique({
        where: { userId: leg.shipment.customerUserId },
        select: { id: true },
      });
      senderDriverProfileId = senderProfile?.id ?? null;
    }

    const candidateIds = new Set(await this.drivers.candidateDriverIdsForDistrict(district));
    if (senderDriverProfileId) candidateIds.add(senderDriverProfileId);
    for (const id of priorLegDrivers.keys()) candidateIds.add(id);

    const excluded: Array<{ driverProfileId: string; name: string; displayName: string | null; reasonCode: ExclusionReasonCode; reason: string }> = [];
    for (const driverProfileId of candidateIds) {
      if (driverProfileId === senderDriverProfileId) {
        const sender = await this.prisma.driverProfile.findUnique({
          where: { id: driverProfileId },
          include: { user: { select: { firstName: true, lastName: true } } },
        });
        if (sender) {
          excluded.push({
            driverProfileId,
            name: `${sender.user.firstName} ${sender.user.lastName}`,
            displayName: sender.displayName,
            reasonCode: 'SENDER_IS_DRIVER',
            reason: 'This driver is the sender of this shipment and can never carry their own parcel.',
          });
        }
        continue;
      }
      const e = await this.drivers.assignmentEligibility(driverProfileId, district, undefined, { isTestDelivery: isTest, city });
      if (e.eligible) continue;
      const priorLeg = priorLegDrivers.get(driverProfileId);
      const note = priorLeg ? ` This driver already carried leg ${priorLeg.sequence} (${priorLeg.kind}) of this same shipment.` : '';
      excluded.push({
        driverProfileId,
        name: `${e.profile.user.firstName} ${e.profile.user.lastName}`,
        displayName: e.profile.displayName,
        reasonCode: e.reasonDetails[0]!.code,
        reason: `${e.reasons.join('; ')}.${note}`,
      });
    }
    return excluded;
  }

  /**
   * MDF-1838: the courier-leg counterpart to DeliveryCoreService.assignmentHistory
   * (`GET admin/deliveries/:id/history`). ShipmentLegOffer has carried this exact
   * shape — driver, vehicle, status, assignedAt/respondedAt/endedAt, declineReason,
   * resolution (DECLINED_BY_DRIVER vs EXPIRED) — since EDW-P3, written on every
   * offer, decline and expiry (dispatchLeg, DriverService.decline, the offer
   * sweeper), and never read back anywhere. A staff console could see a leg's
   * CURRENT holder but had no way to see who it was offered to before that, who
   * declined, or why — exactly the "driver assignment and reassignment" history
   * gap the delivery side already closed. Pure read: no eligibility or dispatch
   * outcome changes, no new table.
   */
  async offerHistoryForLeg(legId: string) {
    const leg = await this.prisma.shipmentLeg.findUnique({ where: { id: legId }, select: { id: true } });
    if (!leg) throw new NotFoundException('Shipment leg not found.');
    const offers = await this.prisma.shipmentLegOffer.findMany({
      where: { shipmentLegId: legId },
      orderBy: { assignedAt: 'asc' },
      include: {
        driverProfile: { select: { displayName: true, user: { select: { firstName: true, lastName: true } } } },
        vehicle: { select: { make: true, model: true, licencePlate: true } },
      },
    });
    return offers.map((o) => ({
      id: o.id,
      driverProfileId: o.driverProfileId,
      driver: o.driverProfile.displayName || `${o.driverProfile.user.firstName} ${o.driverProfile.user.lastName}`,
      vehicle: o.vehicle ? { make: o.vehicle.make, model: o.vehicle.model, licencePlate: o.vehicle.licencePlate } : null,
      status: o.status,
      assignedAt: o.assignedAt,
      respondedAt: o.respondedAt,
      endedAt: o.endedAt,
      declineReason: o.declineReason,
      resolution: o.resolution,
    }));
  }

  async adminAssign(actor: { userId: string }, legId: string, dto: AssignShipmentLegInput) {
    return this.assignManual(actor, legId, dto.driverProfileId, dto.vehicleId, null, 'ASSIGN');
  }

  async adminReassign(actor: { userId: string }, legId: string, dto: ReassignShipmentLegInput) {
    return this.assignManual(actor, legId, dto.driverProfileId, dto.vehicleId, dto.reason, 'REASSIGN');
  }

  /**
   * An administrator assigns a courier leg by hand.
   *
   * Needed regardless of `dispatchAutomatic`'s current value, not only while it
   * is off: even with automatic dispatch on, a leg that exhausts its offer
   * budget (EXHAUSTED) or that automatic simply cannot fill still needs a human
   * able to close the gap — this method is what the dispatch-exhausted alert's
   * "Assign one by hand" points at.
   *
   * IT WAS ALSO, ONCE, THE ONLY PATH THAT EVER RAN: `dispatchAutomatic` was off
   * in production when this method was first written, so `dispatchLeg` always
   * skipped and this was every leg's only route to a driver. THAT IS NO LONGER
   * TRUE — the owner turned it on in production on 2026-09-13. Read
   * `PlatformSetting.dispatchAutomatic` (`GET admin/ops/settings`) for the
   * current value rather than trusting a claim in this comment about it, which
   * will itself go stale the next time the setting changes. (Noted 2026-09-28,
   * BMPL-292 — this paragraph was the stale claim being corrected.)
   *
   * Mirrors DispatchService.assignInternal for deliveries: the same
   * state-machine vocabulary (courierStatus reuses DeliveryStatus, so
   * DELIVERY_ACTIONS.ASSIGN/REASSIGN apply unchanged), the same assignment-time
   * eligibility re-check, the same append-only offer history, the same
   * conditional-claim concurrency, one audit row.
   *
   * Every refusal the automatic path enforces holds here too — an administrator
   * is not an exemption from an invariant:
   *  - an unpaid shipment is never dispatched;
   *  - a leg is only assigned when the parcel is physically there;
   *  - the simulation boundary is symmetric (via assignmentEligibility);
   *  - the sender never couriers their own parcel, matched on USER id.
   */
  private async assignManual(
    actor: { userId: string },
    legId: string,
    driverProfileId: string,
    vehicleId: string,
    reason: string | null,
    action: 'ASSIGN' | 'REASSIGN',
  ) {
    const leg = await this.loadForAssignment(legId);
    if (leg.kind === 'LINE_HAUL') {
      throw new BadRequestException('A transport leg is operated by a carrier, not a driver.');
    }

    // The payment invariant, exactly as dispatchLeg states it: an unpaid
    // shipment must never become a driver's job, whoever is asking.
    if (!(await this.isPaidFor(leg.shipment))) {
      throw new BadRequestException('This shipment has not been paid for; it cannot be given to a driver.');
    }

    // Same state machine as every driver action on a leg. A never-offered leg
    // has courierStatus null, which means PENDING_ASSIGNMENT.
    const current = leg.courierStatus ?? 'PENDING_ASSIGNMENT';
    if (!canPerform(action, current)) {
      throw new BadRequestException(
        `Cannot ${action.toLowerCase()} a leg that is "${DELIVERY_STATUS_LABELS[current]}".`,
      );
    }

    // THE dispatch invariant: no driver is sent where the parcel is not.
    if (!isLegActionable(leg.shipment.legs as LegView[], leg.sequence)) {
      throw new BadRequestException('The parcel has not reached this leg yet; it cannot be assigned.');
    }

    // Nobody couriers their own parcel. The pool the console showed already left
    // the sender out, but every assignment arrives here, so this is the line
    // that has to hold when an id is submitted by hand. Matched on the USER,
    // never the active role — switching roles does not make the sender a
    // different human being.
    const assignee = await this.prisma.driverProfile.findUnique({
      where: { id: driverProfileId },
      select: { userId: true },
    });
    // MDF-1259 (god's ruling, item b): NotFoundException, not BadRequestException
    // — a missing driverProfileId and an ineligible one are different admin
    // problems ("you typed/linked the wrong id" vs. "this real driver cannot
    // take this leg"), and before this they were impossible to tell apart
    // from the HTTP status alone, only from parsing the message text.
    if (!assignee) throw new NotFoundException('That driver profile does not exist.');
    if (leg.shipment.customerUserId && assignee.userId === leg.shipment.customerUserId) {
      throw new BadRequestException('The sender cannot be assigned to courier their own parcel.');
    }

    // Eligibility AT ASSIGNMENT TIME, simulation boundary included — the one
    // authority every assignment path funnels through.
    const district = this.districtFor(leg);
    const e = await this.drivers.assignmentEligibility(driverProfileId, district, vehicleId, {
      isTestDelivery: leg.shipment.isTest,
      city: this.cityFor(leg),
    });
    if (!e.eligible) {
      // WS-A-EDWARD-DISPATCH (Jim's finding): every refusal reason above is
      // correct and unchanged — this adds nothing to WHETHER the driver is
      // eligible, only a hint for WHY an admin would be surprised by it. A
      // driver who already carried an earlier leg of this SAME shipment
      // reads, from the outside, like the obvious choice for the next one;
      // when they are refused anyway (city narrowing is the case this was
      // written for, but any reason applies), nothing anywhere said that
      // this specific refusal was for the driver who already touched this
      // parcel, as opposed to an unrelated one who simply never serves the
      // area. Surfacing that fact changes no outcome — the throw is the
      // same BadRequestException either way — it only tells the admin where
      // to look (this driver's own declared coverage) rather than leaving
      // them to assume the leg or the pool itself is broken.
      const priorLeg = leg.shipment.legs.find((l) => l.id !== leg.id && l.assignedDriverProfileId === driverProfileId);
      const note = priorLeg ? ` This driver already carried leg ${priorLeg.sequence} (${priorLeg.kind}) of this same shipment.` : '';
      throw new BadRequestException(`Driver is not eligible: ${e.reasons.join('; ')}.${note}`);
    }

    const won = await this.prisma.$transaction(async (tx) => {
      // Append-only history: a superseded offer is marked REASSIGNED, never
      // deleted — same rule as DeliveryAssignment.
      if (action === 'REASSIGN') {
        await tx.shipmentLegOffer.updateMany({
          where: { shipmentLegId: leg.id, status: { in: ['ACTIVE', 'ACCEPTED'] } },
          data: { status: 'REASSIGNED', endedAt: new Date(), declineReason: reason },
        });
      }
      // Conditional claim, not an update by id: the sweeper, a completing
      // previous leg and a second administrator can all reach this line.
      // Exactly one write may land; anyone else sees the state moved on.
      const claimed = await tx.shipmentLeg.updateMany({
        where: {
          id: leg.id,
          courierStatus: leg.courierStatus ?? null,
          ...(action === 'ASSIGN' ? { assignedDriverProfileId: null } : {}),
        },
        data: {
          courierStatus: 'ASSIGNED',
          assignedDriverProfileId: driverProfileId,
          assignedVehicleId: vehicleId,
          assignedAt: new Date(),
          // A human's assignment does not lapse: the offer sweeper only expires
          // rows with an offerExpiresAt, exactly as admin-assigned deliveries
          // never time out.
          offerExpiresAt: null,
          // Human intervention answers the exhausted alarm; clearing it lets
          // decline → automatic re-offer resume if dispatch is ever re-enabled.
          dispatchExhaustedAt: null,
          // CLOSE-20: the second named clearing trigger — a human assigning
          // this leg by hand answers "no eligible driver" exactly as it
          // answers EXHAUSTED above.
          dispatchUnavailableAt: null,
          // WS-F2-TERMINAL-HOURS: and the same for a hub-hours /
          // availability-window deferral — a human assigning this leg by
          // hand answers "waiting on a terminal/window" exactly as it
          // answers the other two, so the admin board does not keep
          // flagging a leg an admin already resolved.
          dispatchDeferredAt: null,
          acceptedAt: null,
          declinedAt: null,
          declineReason: null,
        },
      });
      if (claimed.count === 0) return false;
      await tx.shipmentLegOffer.create({
        data: { shipmentLegId: leg.id, driverProfileId, vehicleId, status: 'ACTIVE' },
      });
      await this.audit.record(
        {
          action: 'SHIPMENT_LEG_DRIVER_ASSIGNED',
          actorId: actor.userId,
          newValue: {
            legId: leg.id,
            shipmentId: leg.shipment.id,
            reference: leg.shipment.reference,
            driverProfileId,
            vehicleId,
            manner: action,
            reason,
          },
        },
        tx,
      );
      return true;
    });
    if (!won) {
      throw new BadRequestException('This leg changed while assigning (someone else got there first). Reload and try again.');
    }
    await this.notifyDriver(driverProfileId, leg.id, leg.kind, leg.shipment.reference);
    return {
      legId: leg.id,
      shipmentReference: leg.shipment.reference,
      courierStatus: 'ASSIGNED' as const,
      assignedDriverProfileId: driverProfileId,
      assignedVehicleId: vehicleId,
    };
  }

  /** The same picture of a leg dispatchLeg reads, for the manual path. */
  private async loadForAssignment(legId: string) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        kind: true,
        status: true,
        courierStatus: true,
        sequence: true,
        originHub: { select: { district: true, city: true } },
        shipment: {
          select: {
            id: true,
            reference: true,
            isTest: true,
            customerUserId: true,
            originDistrict: true,
            originCity: true,
            quotedTotalMinor: true,
            payment: { select: { status: true } },
            legs: { select: { id: true, sequence: true, kind: true, mode: true, status: true, assignedDriverProfileId: true } },
          },
        },
      },
    });
    if (!leg) throw new NotFoundException('Shipment leg not found.');
    return leg;
  }

  /** Where the driver has to BE to start — same rule as dispatchLeg. */
  private districtFor(leg: { kind: string; originHub: { district: string } | null; shipment: { originDistrict: string | null } }): string {
    const district = legOriginDistrict(leg, leg.shipment.originDistrict);
    if (!district) throw new BadRequestException('This leg has no district to find a driver in.');
    return district;
  }

  /** Same location as districtFor, the city half — optional, unlike the district. */
  private cityFor(leg: { kind: string; originHub: { city: string } | null; shipment: { originCity: string | null } }): string | null {
    return legOriginCity(leg, leg.shipment.originCity);
  }

  /* ---------------------------------------------------------- the sweeper */

  /**
   * Release lapsed offers and roll them forward.
   *
   * Mirrors the delivery sweeper deliberately, including the ordering: the leg is
   * CLAIMED first, conditionally, because the driver may be accepting this very
   * offer between the scan and the write. If they got there first the row no
   * longer matches and the sweep backs off, rather than expiring a job somebody
   * is already driving to.
   *
   * CLOSE-17: each leg is isolated in its own try/catch. Before this, one leg
   * throwing aborted the loop, so every OTHER leg in the same batch — healthy
   * or not — silently never got its turn, this tick or any later one, because
   * the same bad row always sorts to the same position and throws again. See
   * recordSweepFailureIfNew for how the failure is made visible without
   * re-alerting on every tick.
   */
  async sweepExpiredOffers(now: Date = new Date()): Promise<{ expired: number; reoffered: number }> {
    const lapsed = await this.prisma.shipmentLeg.findMany({
      where: { courierStatus: 'ASSIGNED', acceptedAt: null, offerExpiresAt: { lt: now } },
      select: { id: true, assignedDriverProfileId: true, shipment: { select: { id: true, reference: true } } },
      take: 50,
    });

    let expired = 0;
    let reoffered = 0;
    for (const leg of lapsed) {
      try {
        const released = await this.expireOffer(leg.id, leg.assignedDriverProfileId);
        if (!released) continue;
        expired += 1;
        const out = await this.dispatchLeg(leg.id);
        if (out.result === 'OFFERED') reoffered += 1;
      } catch (err) {
        await this.recordSweepFailureIfNew(leg.id, leg.shipment.id, leg.shipment.reference, 'sweepExpiredOffers', err);
      }
    }
    return { expired, reoffered };
  }

  /**
   * BMPL-293: the exact predicate `sweepUndispatched` acts on, factored out so
   * anything that wants to say how many legs are waiting for a driver — the
   * ops board, in particular — reads it from here rather than writing a
   * second where-clause that merely resembles this one today and quietly
   * stops matching it the next time either is edited alone.
   */
  private waitingLegsWhere(): Prisma.ShipmentLegWhereInput {
    return {
      kind: { in: ['DIRECT', 'FIRST_MILE', 'LAST_MILE'] },
      status: 'READY',
      assignedDriverProfileId: null,
      dispatchExhaustedAt: null,
      OR: [{ courierStatus: null }, { courierStatus: 'PENDING_ASSIGNMENT' }, { courierStatus: 'DRIVER_DECLINED' }],
    };
  }

  /**
   * Courier legs whose turn has come but which nobody has been offered yet.
   *
   * DISPATCH-2: `orderBy: createdAt asc` — oldest waiting leg first. This was
   * missing entirely (not merely "not FIFO"): with no `orderBy`, Postgres is
   * free to return any 50 rows matching `waitingLegsWhere()` on a given tick,
   * in no defined order. With 51+ legs waiting, a real customer's leg past
   * whichever 50 the database happened to pick that tick was invisible to
   * the dispatcher — not delayed, not deprioritized, simply never reached by
   * any `take: 50` slice, for as long as the backlog stayed above 50. Oldest
   * first is the fairness rule every caller of this already assumed.
   *
   * CLOSE-17: isolated per leg — see sweepExpiredOffers's comment for why.
   */
  async sweepUndispatched(): Promise<number> {
    const waiting = await this.prisma.shipmentLeg.findMany({
      where: this.waitingLegsWhere(),
      select: { id: true, shipment: { select: { id: true, reference: true } } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    let offered = 0;
    for (const leg of waiting) {
      try {
        if ((await this.dispatchLeg(leg.id)).result === 'OFFERED') offered += 1;
      } catch (err) {
        await this.recordSweepFailureIfNew(leg.id, leg.shipment.id, leg.shipment.reference, 'sweepUndispatched', err);
      }
    }
    return offered;
  }

  /**
   * How many legs `sweepUndispatched` would act on right now — the WHOLE
   * count, not the 50-per-tick slice it actually processes, so a backlog
   * bigger than one sweep reads as itself rather than as "50 or fewer".
   *
   * MDF-777 exclusion #4 (production operational metrics): this count feeds
   * the admin ops board (`OpsService.dispatchStatus`), read there as "how
   * much real work is backlogged" — so a simulation leg is excluded here,
   * on top of `waitingLegsWhere()`, not inside it. `sweepUndispatched` keeps
   * using the bare predicate and must keep acting on a simulation leg
   * exactly as it does a real one, or a rehearsal shipment would never
   * dispatch to its designated test driver. LINE_HAUL never reaches this
   * count at all (excluded by kind in `waitingLegsWhere`), so in practice
   * this only matters when a rehearsal shipment also carries a FIRST_MILE or
   * LAST_MILE leg to or from the simulation hub.
   */
  async waitingCount(): Promise<number> {
    return this.prisma.shipmentLeg.count({
      where: { ...this.waitingLegsWhere(), shipment: { isTest: false } },
    });
  }

  /**
   * CLOSE-1 (dispatch exhaustion recovery): `waitingLegsWhere` excludes an
   * exhausted leg on purpose — re-offering it to the exact same tried-and-
   * declined drivers every 20 seconds would be the "unreliable workaround"
   * the owner explicitly ruled out, not a fix. This is the other half of
   * that contract: a leg stuck here is not stuck FOREVER, only until a
   * driver who has never been offered THIS leg becomes eligible.
   *
   * Deliberately read-only until a real candidate is confirmed. `rankFor`
   * (the exact function `dispatchLeg` itself uses, so there is one place
   * this decision is made, not two) is called BEFORE touching
   * `dispatchExhaustedAt` at all — clearing the flag speculatively on every
   * tick and letting `dispatchLeg` flip it straight back would churn the
   * timestamp an admin relies on to see how long a leg has really been
   * stuck, for no behavioural gain. Only once `rankFor` itself confirms a
   * genuinely untried driver exists does this clear the flag and hand off to
   * `dispatchLeg` — which is safe to call at that point for the same reason
   * it is safe everywhere else: idempotent, and the actual assignment is a
   * conditional claim only one caller can win. No new audit action is
   * needed for the recovery itself — if it succeeds, the `SHIPMENT_LEG_OFFERED`
   * row `dispatchLeg` already writes IS the "recovered" event in the trail,
   * exactly as BMPL-275 already reasons for a cleared hub-hours deferral.
   *
   * DISPATCH-2: `offerCount: { lt: cfg.maxOffers }` in the where-clause below
   * is the other half of the bound `dispatchLeg` now enforces — a leg that
   * has already spent its whole offer budget is excluded from recovery
   * entirely, never re-checked for a new untried driver, so it stays
   * EXHAUSTED (and its admin alarm stays meaningful) until a human closes it
   * via `assignManual`, rather than cycling forever on every new driver
   * signup in its district.
   */
  async sweepExhaustedRecovery(): Promise<number> {
    const cfg = await this.engine.settings();
    const exhausted = await this.prisma.shipmentLeg.findMany({
      where: {
        kind: { in: ['DIRECT', 'FIRST_MILE', 'LAST_MILE'] },
        status: 'READY',
        assignedDriverProfileId: null,
        dispatchExhaustedAt: { not: null },
        offerCount: { lt: cfg.maxOffers },
      },
      select: {
        id: true,
        kind: true,
        originHub: { select: { district: true, city: true } },
        shipment: { select: { id: true, reference: true, isTest: true, customerUserId: true, originDistrict: true, originCity: true } },
      },
      take: 50,
    });

    let recovered = 0;
    for (const leg of exhausted) {
      try {
        // Same district/city rule dispatchLeg itself uses.
        const district =
          leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT' ? leg.shipment.originDistrict : leg.originHub?.district;
        if (!district) continue;
        const city =
          (leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT' ? leg.shipment.originCity : leg.originHub?.city) ?? null;

        const { ranked } = await this.rankFor(
          leg.id,
          district,
          city,
          cfg.maxConcurrentPerDriver,
          leg.shipment.isTest,
          leg.shipment.customerUserId,
        );
        if (ranked.length === 0) continue; // still nobody new — correctly stays exhausted

        // Conditional: an administrator may have assigned this leg by hand
        // between the read above and here, which already clears
        // dispatchExhaustedAt itself (assignManual) — in that case this no-ops
        // rather than reopening a leg a human just closed.
        const cleared = await this.prisma.shipmentLeg.updateMany({
          where: { id: leg.id, dispatchExhaustedAt: { not: null } },
          data: { dispatchExhaustedAt: null },
        });
        if (cleared.count === 0) continue;
        const out = await this.dispatchLeg(leg.id);
        if (out.result === 'OFFERED') recovered += 1;
      } catch (err) {
        // CLOSE-17: this leg is one of up to 50 in the SAME backlog. Before
        // this isolation existed, a throw here — for ANY one of them — aborted
        // every leg still waiting behind it in this exact query order, this
        // tick and every tick after, because the same bad row always sorts to
        // the same position. That is exactly how a 28-leg exhausted backlog
        // (discovered live, CLOSE-1 PR #602 follow-up) made recovery look dead
        // for a leg at the END of the list while the leg's own logic was fine.
        await this.recordSweepFailureIfNew(
          leg.id,
          leg.shipment.id,
          leg.shipment.reference,
          'sweepExhaustedRecovery',
          err,
        );
      }
    }
    return recovered;
  }

  private async expireOffer(legId: string, driverProfileId: string | null): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // MDF-646: `assignedDriverProfileId` is re-asserted here, not just
      // `courierStatus`/`acceptedAt`. `assignManual`'s REASSIGN leaves a leg
      // in the identical shape this WHERE already checks for — ASSIGNED,
      // acceptedAt null — because a human reassignment doesn't lapse
      // (offerExpiresAt: null) but still reads as "freshly offered, not yet
      // accepted" on every OTHER column. Without this, a sweep tick that
      // read this leg's stale, already-lapsed offer from driver X — before
      // an admin's REASSIGN to driver Y committed — would still match this
      // WHERE after the reassignment landed, and silently overwrite Y's
      // brand-new assignment back to unassigned/DRIVER_DECLINED, with an
      // audit trail that reads as "the offer expired" rather than "an
      // admin's reassignment got reverted". Pinning the driver this call
      // was actually asked to expire makes the reassignment invisible to it
      // instead: the row no longer matches, same as if the driver had
      // already accepted.
      const cleared = await tx.shipmentLeg.updateMany({
        where: { id: legId, courierStatus: 'ASSIGNED', acceptedAt: null, assignedDriverProfileId: driverProfileId },
        data: {
          courierStatus: 'DRIVER_DECLINED',
          assignedDriverProfileId: null,
          assignedVehicleId: null,
          offerExpiresAt: null,
          declinedAt: new Date(),
          declineReason: 'Offer expired.',
        },
      });
      if (cleared.count === 0) return false;
      if (driverProfileId) {
        await tx.shipmentLegOffer.updateMany({
          where: { shipmentLegId: legId, driverProfileId, status: 'ACTIVE' },
          // EDW-P3 corrects what this comment used to say. "An offer that
          // lapsed was declined by silence" is exactly the conflation Edward
          // rejected: silence is not a decision, and `declineReason` could
          // not be trusted to say which it was — it is the SAME free-text
          // column a driver's own typed reason goes into, so a driver who
          // typed "Offer expired." was indistinguishable from the sweeper.
          //
          // `resolution` answers it now, so this stops writing into
          // `declineReason` at all: that column is free to mean only what a
          // driver actually said, and an expiry is precisely the case where
          // nobody said anything. Left NULL rather than set to a sentence.
          data: { status: 'DECLINED', endedAt: new Date(), declineReason: null, resolution: 'EXPIRED' },
        });
      }
      await this.audit.record({ action: 'SHIPMENT_LEG_OFFER_EXPIRED', newValue: { legId, driverProfileId } }, tx);
      return true;
    });
  }

  /**
   * Out of retries. The leg stays where it is and an administrator is told — this
   * is the one case a human genuinely has to intervene, so it must not be
   * indistinguishable from "still looking".
   *
   * CLOSE-1: now reachable a second time for the SAME episode in one rare
   * race — `sweepExhaustedRecovery` clears `dispatchExhaustedAt` only after
   * confirming a genuinely untried driver exists, but that driver can in
   * principle go offline again in the gap before `dispatchLeg`'s own
   * (separate) ranking call runs. Same transition-only dedup as
   * `recordDeferralIfNew`/`recordUnavailableIfNew` above: skip the alert if
   * the most recent event for this leg already says EXHAUSTED, so a flicker
   * through recovery and straight back does not re-notify an admin who was
   * already told once and has not been given anything new to act on.
   */
  private async markExhausted(legId: string, reference: string, offerCount: number): Promise<void> {
    const marked = await this.prisma.shipmentLeg.updateMany({
      where: { id: legId, dispatchExhaustedAt: null },
      data: { dispatchExhaustedAt: new Date(), offerExpiresAt: null },
    });
    if (marked.count === 0) return;
    const latest = await this.prisma.auditLog.findFirst({
      where: {
        action: { in: ['SHIPMENT_LEG_OFFERED', 'SHIPMENT_LEG_DISPATCH_EXHAUSTED'] },
        newValue: { path: ['legId'], equals: legId },
      },
      orderBy: { createdAt: 'desc' },
      select: { action: true },
    });
    if (latest?.action === 'SHIPMENT_LEG_DISPATCH_EXHAUSTED') return;
    await this.audit.record({ action: 'SHIPMENT_LEG_DISPATCH_EXHAUSTED', newValue: { legId, reference, offerCount } });
    await this.notifications.notifyAdmins('logistics.read', {
      type: 'SECURITY',
      category: 'ADMIN_ALERT',
      event: 'SHIPMENT_LEG_DISPATCH_EXHAUSTED',
      title: `Shipment ${reference} needs a driver`,
      body: 'Automatic dispatch ran out of drivers for a courier leg. Assign one by hand.',
      data: { legId, reference },
    });
  }

  /**
   * BMPL-275: make a hub-hours deferral visible to OPERATIONS, without
   * flooding the audit log. `dispatchLeg` runs every 20s per waiting leg
   * (the sweeper) — an audit row on every call would write hundreds of rows
   * for a hub closed overnight. A test that only checked "a row exists"
   * would pass on that flooding version too.
   *
   * The fix is to record only on the TRANSITION into deferred, which needs
   * to know the leg's previous state. BMPL-273 deliberately keeps no
   * persisted "deferred until T" state anywhere — inventing one just to
   * detect this transition would be exactly the state shape that card
   * avoided, and a flag nothing re-checks is how a leg gets stuck. So this
   * READS the most recent SHIPMENT_LEG_OFFERED/SHIPMENT_LEG_DISPATCH_DEFERRED
   * audit row for this leg instead: a read is not a mechanism a leg can get
   * stuck behind, it is just looking at what already happened. If that row
   * is itself a DEFERRED, this episode is already recorded and nothing is
   * written; otherwise (never offered before, or the last event was an
   * OFFERED) this is a new episode and gets its own row.
   *
   * The transition back OUT of deferred needs no new action of its own: the
   * moment this leg actually dispatches, the existing SHIPMENT_LEG_OFFERED
   * row already IS that "cleared" event in the trail — a second
   * "deferral cleared" action would only duplicate what OFFERED already
   * says. (Flagged to Michael in the PR in case the intent was a dedicated
   * clearing event instead.)
   *
   * Filtered by `action IN (...)` first, which uses the existing
   * `@@index([action])` on AuditLog — the JSON-path match on `legId` then
   * only has to scan within that already-small subset, not the whole audit
   * log.
   */
  /**
   * BMPL-287: the same audit action, and the same dedup, now feeds TWO
   * causes — a hub outside its configured hours (BMPL-273) and a party
   * outside their configured availability window (BMPL-287). Deliberately
   * ONE action value, not two: "a window deferral and an hours deferral
   * are the same operational event from an operator's point of view" —
   * the distinction, when it matters, travels in `reason` and in the
   * `cause` field of `extra`, never a second SHIPMENT_LEG_DISPATCH_DEFERRED-
   * shaped action that would need to be kept in the transition-detection
   * query above alongside the first.
   *
   * A KNOWN, DELIBERATE LIMITATION OF THAT SAME DESIGN: the dedup keys on
   * the LEG, not on the cause, so if a leg defers for one cause and then —
   * within the SAME undispatched episode, before it ever reaches OFFERED —
   * defers for the OTHER cause instead, no second row is written. The
   * audit trail keeps the reason of the FIRST deferral in the episode
   * while the current obstacle is actually the second one; an operator
   * reading it would see a stale cause. NOT a bug to fix here: one row per
   * episode is exactly the property this method exists to guarantee, and
   * the operational conclusion is identical either way — the leg is
   * waiting. Recorded because nothing in production can reach this today
   * (it needs a configured hub AND a configured window on the same leg),
   * which is exactly the condition under which a limitation like this is
   * easiest to leave undocumented and hardest to remember later.
   */
  private async recordDeferralIfNew(
    legId: string,
    shipmentId: string,
    reference: string,
    reason: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    // WS-F2-TERMINAL-HOURS: the durable marker, set once per episode exactly
    // like markExhausted/recordUnavailableIfNew set theirs — unconditional
    // on every call (not gated behind the audit dedup below), so a leg
    // stuck here for hours gets one timestamp marking when the episode
    // started, not one that creeps forward on every 20s sweep tick. See
    // dispatchLeg's own OFFERED transaction and assignManual for where this
    // is cleared — the half of this fix that actually matters, since a
    // marker that is set but never cleared would make every ever-deferred
    // leg look stuck forever, a worse ops board than having no marker at all.
    await this.prisma.shipmentLeg.updateMany({
      where: { id: legId, dispatchDeferredAt: null },
      data: { dispatchDeferredAt: new Date() },
    });
    const latest = await this.prisma.auditLog.findFirst({
      where: {
        action: { in: ['SHIPMENT_LEG_OFFERED', 'SHIPMENT_LEG_DISPATCH_DEFERRED'] },
        newValue: { path: ['legId'], equals: legId },
      },
      orderBy: { createdAt: 'desc' },
      select: { action: true },
    });
    if (latest?.action === 'SHIPMENT_LEG_DISPATCH_DEFERRED') return;
    await this.audit.record({
      action: 'SHIPMENT_LEG_DISPATCH_DEFERRED',
      newValue: { legId, shipmentId, reference, ...extra },
      reason,
    });
  }

  /**
   * Make "nobody eligible is online" visible to ops AND the customer who
   * paid for it — distinct from EXHAUSTED (`markExhausted`), which fires only
   * once the eligible pool is non-empty but every driver in it has already
   * been offered this exact leg (CLOSE-1: `rankFor`'s `eligiblePoolSize` vs
   * its returned `ranked` list). A leg with zero candidates is never offered
   * at all, so it can never reach EXHAUSTED this way — before this method
   * existed, the leg sat here forever, re-checked every 20s, telling nobody.
   *
   * Same transition-only dedup as recordDeferralIfNew just above: read the
   * most recent OFFERED/UNAVAILABLE row for this leg, skip if it already
   * says the same thing. One alert per episode, not one per sweep tick; a
   * later OFFERED row (a driver came online) naturally resets it for the
   * next time this happens.
   */
  private async recordUnavailableIfNew(
    leg: { id: string; shipment: { id: string; reference: string; customerUserId: string | null } },
    district: string,
  ): Promise<void> {
    // CLOSE-20: the durable marker, set once per episode exactly like
    // markExhausted sets dispatchExhaustedAt — the conditional `where`
    // means a leg stuck here for hours gets one timestamp marking when the
    // episode started, not one that creeps forward on every sweep tick.
    await this.prisma.shipmentLeg.updateMany({
      where: { id: leg.id, dispatchUnavailableAt: null },
      data: { dispatchUnavailableAt: new Date() },
    });
    const latest = await this.prisma.auditLog.findFirst({
      where: {
        action: { in: ['SHIPMENT_LEG_OFFERED', 'SHIPMENT_LEG_DISPATCH_UNAVAILABLE'] },
        newValue: { path: ['legId'], equals: leg.id },
      },
      orderBy: { createdAt: 'desc' },
      select: { action: true },
    });
    if (latest?.action === 'SHIPMENT_LEG_DISPATCH_UNAVAILABLE') return;
    await this.audit.record({
      action: 'SHIPMENT_LEG_DISPATCH_UNAVAILABLE',
      newValue: { legId: leg.id, shipmentId: leg.shipment.id, reference: leg.shipment.reference, district },
      reason: 'no eligible driver is available',
    });
    const districtLabel = String(district).replace(/_/g, ' ');
    await this.notifications.notifyAdmins('logistics.read', {
      type: 'SECURITY',
      category: 'ADMIN_ALERT',
      event: 'SHIPMENT_COURIER_UNAVAILABLE',
      title: `Shipment ${leg.shipment.reference} has no courier available`,
      body: `No eligible driver is online in ${districtLabel} right now. Assign one by hand, or wait for a driver to come online.`,
      data: { legId: leg.id, reference: leg.shipment.reference, district },
    });
    if (leg.shipment.customerUserId) {
      await this.notifications.notifyUsers([leg.shipment.customerUserId], {
        type: 'MARKETPLACE',
        category: 'DELIVERY',
        event: 'SHIPMENT_COURIER_UNAVAILABLE',
        title: `Shipment ${leg.shipment.reference}`,
        body: `No courier is currently available in ${districtLabel}. We are still looking and will assign one as soon as possible.`,
        data: { shipmentId: leg.shipment.id, reference: leg.shipment.reference },
      });
    }
  }

  /**
   * CLOSE-17: make a sweep throwing on ONE leg visible, without letting that
   * one leg abort every other leg queued behind it in the same batch — see
   * the try/catch around each call site in sweepExpiredOffers,
   * sweepUndispatched and sweepExhaustedRecovery.
   *
   * Deliberately NOT a retry: this records the failure and the caller moves
   * on to the next leg in the SAME pass. It does not re-attempt this leg
   * again right now — that would be the "unreliable workaround" / unbounded
   * retry loop the owner forbade in the original CLOSE-1 ruling. The next
   * sweep tick will naturally pick this leg up again on its own, exactly the
   * same idempotent-and-safe-to-repeat contract every other sweep target
   * already has (see dispatchLeg's own docstring) — nothing new is added for
   * that, because nothing new is needed.
   *
   * Same transition-only dedup as recordDeferralIfNew/recordUnavailableIfNew/
   * markExhausted above: read the most recent OFFERED/SWEEP_FAILED row for
   * this leg, skip the alert if it already says SWEEP_FAILED. A leg that
   * fails the same way every tick gets exactly one admin alert for the
   * episode, not one every 20 seconds forever. SHIPMENT_LEG_OFFERED is the
   * "resolved" signal here too, same as everywhere else this pattern is
   * used — the moment this leg actually dispatches, the next failure (if
   * the underlying fault recurs later) reads as a new episode rather than
   * staying silent because of an alert from months ago.
   *
   * shipmentId/reference are nullable because the leg object that failed may
   * itself be the thing malformed — logging the legId alone must never
   * depend on the very data that might be broken.
   */
  private async recordSweepFailureIfNew(
    legId: string,
    shipmentId: string | null,
    reference: string | null,
    sweep: string,
    err: unknown,
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error(`${sweep} threw processing leg ${legId} — skipping it this tick: ${message}`);
    const latest = await this.prisma.auditLog.findFirst({
      where: {
        action: { in: ['SHIPMENT_LEG_OFFERED', 'SHIPMENT_LEG_SWEEP_FAILED'] },
        newValue: { path: ['legId'], equals: legId },
      },
      orderBy: { createdAt: 'desc' },
      select: { action: true },
    });
    if (latest?.action === 'SHIPMENT_LEG_SWEEP_FAILED') return;
    await this.audit.record({
      action: 'SHIPMENT_LEG_SWEEP_FAILED',
      newValue: { legId, shipmentId, reference, sweep, error: message },
      reason: `${sweep} threw an unexpected error processing this leg; it was skipped so other legs in the same sweep could still be processed.`,
    });
    await this.notifications.notifyAdmins('logistics.read', {
      type: 'SECURITY',
      category: 'ADMIN_ALERT',
      event: 'SHIPMENT_LEG_SWEEP_FAILED',
      title: reference ? `Shipment ${reference} needs attention` : `A shipment leg needs attention`,
      body: 'Automatic dispatch hit an unexpected error on this leg and skipped it this tick. It will keep being retried automatically, but investigate or assign it by hand if it keeps failing.',
      data: { legId, reference, sweep },
    });
  }

  /**
   * Has this shipment been paid for?
   *
   * A free shipment is payable-by-definition: nothing was owed, so nothing can
   * be outstanding. That also keeps journeys booked before shipment payments
   * existed dispatchable, rather than stranding them.
   */
  private async isPaidFor(shipment: { quotedTotalMinor: bigint; payment: { status: string } | null }): Promise<boolean> {
    // EDW-P3: the rule itself moved to `dispatch/dispatch-rules.ts` so the
    // driver-initiated claim path enforces the SAME invariant as this
    // automatic path rather than its own near-copy of it. This method stays
    // as the call site every existing caller already uses.
    return isShipmentPaidForDispatch(shipment);
  }

  private async notifyDriver(driverProfileId: string, legId: string, kind: string, reference: string) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { id: driverProfileId }, select: { userId: true } });
    if (!profile) return;
    const collecting = kind === 'FIRST_MILE';
    const direct = kind === 'DIRECT';
    await this.notifications.notifyUsers([profile.userId], {
      type: 'MARKETPLACE',
      category: 'DELIVERY',
      event: 'SHIPMENT_LEG_OFFERED',
      title: direct ? 'New shipping job' : collecting ? 'New shipping pickup' : 'New shipping delivery',
      body: direct
        ? `Collect a parcel and deliver it to the recipient. Shipment ${reference}.`
        : collecting
          ? `Collect a parcel and take it to the terminal. Shipment ${reference}.`
          : `Collect a parcel from the terminal and deliver it. Shipment ${reference}.`,
      data: { driverJobId: legId, jobKind: kind, reference },
    });
  }
}
