import { randomInt } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  belizeCalendarDateKey,
  belizeMidday,
  DELIVERY_PIN_LENGTH,
  DELIVERY_PIN_MAX_ATTEMPTS,
  deriveShipmentStatus,
  estimateShipmentEta,
  isLegActionable,
  legAwaitingHandoff,
  needsFirstMile,
  needsLastMile,
  findCourierLane,
  isLocalDoorToDoor,
  planRoute,
  resolveScheduleStatus,
  classifyDriverLegCoverage,
  userInitials,
  customerFacingExceptionReason,
  LEG_KIND_LABELS,
  SHIPMENT_STATUS_LABELS,
  shipmentStatusLabel,
  SHIPPING_SERVICE_DESCRIPTIONS,
  SHIPPING_SERVICE_LABELS,
  TRANSPORT_MODE_LABELS,
  type AvailabilityWindow,
  type AvailabilityWindowRole,
  type Endpoint,
  type EtaConfidence,
  type EtaLegInput,
  type HubHoursByHub,
  type PlannerHub,
  type PlannerLane,
  type PlannerPricing,
  type PlannerRoute,
  type LegView,
  type LegKind,
  type PlannedLeg,
  type PlanRequest,
  type PlanResult,
  type ShipmentEtaResult,
  type ShippingService,
} from '@bmpl/shared';
import type {
  CancelShipmentInput,
  ShipmentListInput,
  CreateShipmentInput,
  LegDepartInput,
  LegExceptionInput,
  LegHandoffInput,
  LegScheduleInput,
  RecoverStrandedLegInput,
  RerouteInput,
  ResolveLegExceptionInput,
  ReturnToSenderInput,
  SetAvailabilityWindowsInput,
  ShipmentQuoteInput,
  UpdateRecipientContactInput,
} from '@bmpl/validation';
import { Prisma } from '@bmpl/database';
import type { CustodyHolder, LegStatus, ShipmentStatus } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { LogisticsNetworkService, type HubHoursStatusOut } from './logistics-network.service';
import { PaymentsService } from '../payments/payments.service';
import { SettlementService } from '../settlement/settlement.service';
import { ShipmentDispatchService, legOriginDistrict } from './shipment-dispatch.service';
import { assertOperableProvider } from './provider-eligibility';
import { DriverService } from '../driver/driver.service';
import { StorageService } from '../storage/storage.service';
import { AVATAR_SELECT, publicAvatarUrl } from '../common/avatar-url';
import { assertSameIdempotentRequest, hashIdempotentRequest } from '../common/idempotency-request-hash.util';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { EmailService } from '../email/email.service';
import { RedisService } from '../redis/redis.service';

/** Minor units go out as numbers; see the note in logistics-network.service.ts. */
const money = (v: bigint) => Number(v);

/** Constant-time PIN comparison — same shape as pickup.service.ts's and
 *  driver-jobs.service.ts's own local copies; a PIN check is a security
 *  boundary each file keeps its own non-short-circuiting comparison for. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * How many failed matching-signal attempts before a shipment's claim link
 * stops accepting them at all — same number, same shape as
 * DELIVERY_PIN_MAX_ATTEMPTS, applied to `claimAsRecipient` instead of
 * `verifyLegPinOrThrow`. Per-shipment
 * (stored on the shipment itself), not per-account, so the limit cannot be
 * laundered by registering a fresh account for each guess.
 */
const MAX_RECIPIENT_CLAIM_ATTEMPTS = 5;

/**
 * Which exceptional legs a return-to-sender applies to (BMPL-183/343).
 *
 * Owner Ruling 1 speaks only to a leg that becomes exceptional AFTER custody
 * has transferred, and — in the same breath — says explicitly that "who pays
 * for a leg interrupted mid-carry" is NOT settled by it. A FIRST_MILE or
 * LINE_HAUL exception is exactly that unsettled case: the parcel is stuck
 * somewhere mid-journey, not failing at its delivery attempt, and inventing
 * an answer here is exactly what the fare-gate rule (resolveException's own
 * RELEASE_DRIVER comment) forbids. LAST_MILE and DIRECT are the two kinds
 * that attempt an actual door delivery — a "return to sender" only means
 * something once that attempt is the thing that failed.
 *
 * A hub-ending service (DOOR_TO_HUB, HUB_TO_HUB) never plans a LAST_MILE leg
 * at all (see `needsLastMile`) — the recipient collects on their own time,
 * which is a different failure mode with no delivery attempt to fail.
 */
const RETURNABLE_LEG_KINDS: readonly LegKind[] = ['LAST_MILE', 'DIRECT'];

/**
 * A return trip swaps which end is a door and which is a terminal, not just
 * the addresses — HUB_TO_DOOR (collected at a hub, delivered to a door)
 * reverses to DOOR_TO_HUB (collected from that same door, returned to that
 * same hub for the sender to reclaim), never back to HUB_TO_DOOR again.
 * DOOR_TO_DOOR and HUB_TO_HUB are their own mirror image.
 */
const REVERSED_SERVICE: Record<ShippingService, ShippingService> = {
  DOOR_TO_DOOR: 'DOOR_TO_DOOR',
  DOOR_TO_HUB: 'HUB_TO_DOOR',
  HUB_TO_DOOR: 'DOOR_TO_HUB',
  HUB_TO_HUB: 'HUB_TO_HUB',
};

/**
 * god's review, BMPL-183/343: the price for a FIRST_MILE/LINE_HAUL exception
 * is not merely unconfigured, it is not derivable from this feature's own
 * reversal formula at all (see `previewReturn`'s comment) — but the owner's
 * own answer for "no valid configured price" is PENDING_MANUAL, not a
 * refusal that leaves no trail — the ruling's own rule, in different words
 * from its exact wording (which belongs verbatim in docs/OWNER-RULINGS.md,
 * not re-typed here): a return whose configured price cannot be calculated
 * stays pending or manual rather than being guessed at. A flat 400 here
 * would be the same silent dead-end for a parcel
 * genuinely stuck mid-journey that the owner's ruling exists to prevent —
 * it decides nothing about who pays for a leg interrupted mid-carry (Ruling
 * 1 leaves that open on purpose), it only puts a human on notice that this
 * one needs a decision instead of hiding that the case exists.
 */
const MID_CARRY_RETURN_MESSAGE =
  'This leg is still mid-journey, not at a delivery attempt — a return from wherever the parcel currently sits is a different movement than a shipment-level reverse quote, so pricing it needs a human decision, not a guess.';

/**
 * Same hazard as `MID_CARRY_RETURN_MESSAGE`, for a reroute: `rerouteInput`
 * below treats the ORIGINAL shipment's destination as wherever the parcel
 * currently sits, which is only true for the two leg kinds a reroute (like a
 * return) applies to — `RETURNABLE_LEG_KINDS` is shared between the two
 * features because this constraint is identical, not because a reroute is a
 * kind of return.
 */
const MID_CARRY_REROUTE_MESSAGE =
  'This leg is still mid-journey, not at a delivery attempt — redirecting it from wherever the parcel currently sits is a different movement than a shipment-level reroute quote, so pricing it needs a human decision, not a guess.';

/** CLOSE-2: how long an emailed delivery-code reveal token stays live. */
const DELIVERY_CODE_REVEAL_TTL_MINUTES = 15;
/** CLOSE-2: the minimum gap between two reveal-email requests for the same
 *  shipment, so a rotating-IP caller cannot email-bomb the recipient's own
 *  inbox by repeating the request past whatever per-IP throttle exists. */
const DELIVERY_CODE_REVEAL_COOLDOWN_MINUTES = 5;

/** Case/whitespace only — an account's own email is not typed twice. */
function normalizeEmail(email: string | null | undefined): string | null {
  const v = email?.trim().toLowerCase();
  return v ? v : null;
}

/**
 * Digits only, with the `+501` country code folded away so `+501 444-5555`,
 * `501-4445555` and a bare local `444-5555` all normalize to the same
 * 7-digit string — exactly the shapes `phoneSchema` (packages/validation)
 * already accepts as one valid Belize number, never a looser match than
 * that schema already allows.
 */
function normalizePhone(phone: string | null | undefined): string | null {
  const digits = phone?.replace(/\D/g, '') ?? '';
  if (!digits) return null;
  const local = digits.length === 10 && digits.startsWith('501') ? digits.slice(3) : digits;
  return local.length === 7 ? local : null;
}

// Mirrors orders.service.ts's CHECKOUT_SCOPE exactly -- the idempotency_keys
// table is scope-generic, one row per (userId, scope, key).
const SHIPPING_SCOPE = 'shipping';

const SHIPMENT_INCLUDE = {
  legs: {
    orderBy: { sequence: 'asc' },
    include: {
      // `district` on originHub only (not destinationHub): the one input
      // `legOriginDistrict` reads for every leg kind except FIRST_MILE/DIRECT,
      // which fall back to the shipment's own originDistrict instead (MDF-849).
      originHub: { select: { id: true, code: true, name: true, city: true, district: true, instructions: true, latitude: true, longitude: true } },
      destinationHub: { select: { id: true, code: true, name: true, city: true, instructions: true, latitude: true, longitude: true } },
      route: { select: { id: true, carrierName: true, carrierPhone: true, scheduleNote: true } },
      // Who is actually going to show up (BMPL-180). The same DriverVehicle link
      // the driver app already uses to run the leg — no new record, just a
      // customer-safe read of it. See courierSummary()/courierVehicleSummary()
      // for exactly which fields survive into the customer-facing payload.
      assignedDriver: {
        select: {
          displayName: true,
          ratingAverage: true,
          completedDeliveries: true,
          user: { select: { firstName: true, lastName: true, ...AVATAR_SELECT } },
        },
      },
      assignedVehicle: {
        select: { type: true, make: true, model: true, color: true, licencePlate: true, photoKeys: true, approvalStatus: true },
      },
    },
  },
  custodyEvents: { orderBy: { occurredAt: 'asc' } },
  // BMPL-285/287: read by dispatch, not just stored — dispatchLeg defers a
  // leg whose sender/recipient is outside this window at the projected
  // pickup/delivery instant (shipment-dispatch.service.ts). Rides along in
  // the same include as everything else the shipment owner already sees
  // because that was already true; it is no longer the only reason it's here.
  availabilityWindows: { orderBy: [{ role: 'asc' }, { startTime: 'asc' }] },
  // BMPL-367: the one piece either `status` alone cannot fully explain and a
  // caller resolving an exception needs to act on, not just display — which
  // shipment this one became. `status` (RETURNED/REROUTED) already says
  // THAT it happened; this says WHICH new shipment to follow, the same
  // reference `returnToSender`/`rerouteShipment`'s own refusal messages
  // already read internally, now reaching the client that has to decide
  // whether to offer the return/reroute action at all.
  returnShipment: { select: { id: true, reference: true } },
  rerouteShipment: { select: { id: true, reference: true } },
} satisfies Prisma.ShipmentInclude;

type ShipmentWithGraph = Prisma.ShipmentGetPayload<{ include: typeof SHIPMENT_INCLUDE }>;

/**
 * The recipient allowlist's data needs, shared by `trackPublic` (by token),
 * `trackAsRecipient` and `listIncoming` (by `recipientUserId`) — one query
 * shape for the one view, so the allowlist cannot drift between callers.
 */
const RECIPIENT_VIEW_INCLUDE = {
  // CLOSE-2 hardening (Jim's finding): a bare `legs: { orderBy }` include
  // pulls every column of ShipmentLeg into memory, handoffPin and pickupPin
  // included, even though `recipientView()` never emits them. That made the
  // guarantee "this serializer does not return the code" rather than "the
  // code never arrives here" — one careless future spread away from a leak.
  // This explicit `select` is the exact, and ONLY, field set `recipientView`,
  // `attachPickupPhotos` and `toEtaLegInputs`/`recipientEtaSummary` read from
  // a leg; `RecipientViewGraph`'s own type (derived from this same object)
  // means any of those functions reaching for a field outside this list
  // fails typecheck immediately, rather than silently returning undefined.
  legs: {
    orderBy: { sequence: 'asc' },
    select: {
      id: true,
      sequence: true,
      kind: true,
      mode: true,
      status: true,
      description: true,
      completedAt: true,
      handoffPhotoKeys: true,
      durationMinutes: true,
      destinationHubId: true,
      startedAt: true,
      scheduledDepartureAt: true,
      scheduledArrivalAt: true,
    },
  },
  destinationHub: { select: { name: true, city: true, addressLine1: true, instructions: true } },
  // BMPL-340: availability windows are role/time-of-day only (no PII), and
  // computing an honest ETA for the recipient's own view needs them the
  // same way the dispatch engine already does.
  availabilityWindows: true,
} satisfies Prisma.ShipmentInclude;

type RecipientViewGraph = Prisma.ShipmentGetPayload<{ include: typeof RECIPIENT_VIEW_INCLUDE }>;

/**
 * Everything `reversedReturnInput` (BMPL-183/343) needs to reconstruct the
 * original booking's endpoints in reverse, plus what tells the return path
 * whether it is even allowed to run: `vendorOrderId` (the marketplace scope
 * fence) and `returnShipment` (has this one already been returned?).
 */
const RETURN_SHIPMENT_SELECT = {
  id: true,
  reference: true,
  service: true,
  isTest: true,
  vendorOrderId: true,
  customerUserId: true,
  preferredMode: true,
  weightGrams: true,
  pieces: true,
  description: true,
  originHubId: true,
  originName: true,
  originPhone: true,
  originEmail: true,
  originCompany: true,
  originAddress: true,
  originAddress2: true,
  originCity: true,
  originDistrict: true,
  originLatitude: true,
  originLongitude: true,
  originInstructions: true,
  originLandmark: true,
  destinationHubId: true,
  destinationName: true,
  destinationPhone: true,
  destinationEmail: true,
  destinationCompany: true,
  destinationAddress: true,
  destinationAddress2: true,
  destinationCity: true,
  destinationDistrict: true,
  destinationLatitude: true,
  destinationLongitude: true,
  destinationInstructions: true,
  destinationLandmark: true,
  returnShipment: { select: { id: true, reference: true } },
} satisfies Prisma.ShipmentSelect;

type ReturnableShipment = Prisma.ShipmentGetPayload<{ select: typeof RETURN_SHIPMENT_SELECT }>;

/**
 * Everything `rerouteInput` (BMPL-343) needs to describe the redirected
 * trip's fixed origin — wherever the parcel currently sits, i.e. this
 * shipment's own destination, the same fixed point `RETURN_SHIPMENT_SELECT`
 * reads for a return — plus `quotedTotalMinor` (what the customer already
 * paid, to tell whether a reroute's own price increases that) and both
 * `returnShipment`/`rerouteShipment` (has this one already been returned or
 * rerouted?). A separate select from `RETURN_SHIPMENT_SELECT` rather than a
 * shared, widened one: the two features' data needs only partly overlap, and
 * widening the proven return select to carry reroute's extra fields risks
 * the shipped return path for no benefit to it.
 */
const REROUTE_SHIPMENT_SELECT = {
  id: true,
  reference: true,
  service: true,
  isTest: true,
  vendorOrderId: true,
  customerUserId: true,
  recipientUserId: true,
  quotedTotalMinor: true,
  preferredMode: true,
  weightGrams: true,
  pieces: true,
  description: true,
  destinationHubId: true,
  destinationName: true,
  destinationPhone: true,
  destinationEmail: true,
  destinationCompany: true,
  destinationAddress: true,
  destinationAddress2: true,
  destinationCity: true,
  destinationDistrict: true,
  destinationLatitude: true,
  destinationLongitude: true,
  destinationInstructions: true,
  destinationLandmark: true,
  returnShipment: { select: { id: true, reference: true } },
  rerouteShipment: { select: { id: true, reference: true } },
} satisfies Prisma.ShipmentSelect;

type RerouteableShipment = Prisma.ShipmentGetPayload<{ select: typeof REROUTE_SHIPMENT_SELECT }>;

/**
 * Multi-leg shipment orchestration.
 *
 * The rule that governs everything here is that SEQUENCE IS AUTHORITY. A leg may
 * only be worked once every earlier live leg has completed, so a courier is never
 * sent to a terminal the parcel has not reached. Shipment status is never set by
 * hand — it is recomputed from the legs after every transition, because two
 * writable sources for one fact is how they drift apart.
 *
 * Custody is append-only. The answer to "who had it when it went missing" is only
 * worth having if nothing in this file can rewrite it.
 */

/**
 * BMPL-346: the statuses a transport leg's carrier-scheduled time may still
 * be recorded or corrected under — every status except the two terminal
 * ones. Exported so `ShippingProviderService`'s own read-side `canSchedule`
 * names this exact rule rather than keeping a second copy of it.
 */
export const SCHEDULABLE_LEG_STATUSES: LegStatus[] = ['PENDING', 'READY', 'IN_PROGRESS', 'EXCEPTION'];

/**
 * CLOSE-22: `dispatchExhaustedAt`/`dispatchUnavailableAt` are never cleared on
 * cancellation or completion — by design, per CLOSE-20: they are audit
 * history of what dispatch actually did, not a live status, so they outlive
 * the leg they describe. "Needs a driver" is therefore a READ-TIME predicate
 * on leg status, not the raw presence of a marker. Deliberately a separate
 * list from `SCHEDULABLE_LEG_STATUSES` above even though both exclude the
 * same two statuses today — that list answers an unrelated question (can a
 * carrier-scheduled time still be corrected) and coupling this to it would
 * silently change "needs a driver" eligibility if that list is ever edited
 * for its own reason.
 */
const LEG_NEVER_NEEDS_DRIVER_STATUSES: LegStatus[] = ['CANCELLED', 'COMPLETED'];

/**
 * Edward-reported dead end: the statuses where a shipment's recipient
 * contact details (name/phone/email) are still meaningfully correctable —
 * a POSITIVE allow-list, not "not yet one of the terminal ones" (apps/api
 * CLAUDE.md §6's own warning against that exact shape), so a status added
 * to `ShipmentStatus` later is excluded by default rather than silently
 * included. Shared by `updateRecipientContact` (gates the write) and
 * `listForOps`'s `noDeliverableCodeChannel` (gates whether the ops board
 * still flags it) — one list, so the two cannot drift apart about what
 * "still relevant" means.
 */
const RECIPIENT_CONTACT_EDITABLE_STATUSES: ShipmentStatus[] = [
  'DRAFT',
  'AWAITING_PICKUP',
  'FIRST_MILE',
  'AT_ORIGIN_HUB',
  'IN_TRANSIT',
  'AT_DESTINATION_HUB',
  'OUT_FOR_DELIVERY',
  'AWAITING_COLLECTION',
  'EXCEPTION',
];

@Injectable()
export class ShipmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly network: LogisticsNetworkService,
    private readonly dispatch: ShipmentDispatchService,
    private readonly payments: PaymentsService,
    private readonly settlement: SettlementService,
    private readonly storage: StorageService,
    private readonly drivers: DriverService,
    private readonly email: EmailService,
    private readonly redis: RedisService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /* -------------------------------------------------------------- quoting */

  /**
   * One journey, one price.
   *
   * The transport comes from the configured route rows and the door legs from the
   * hub's configured courier fee. Nothing here invents money: if a hub's courier
   * fee has not been set, the quote says so rather than quietly shipping for free.
   */
  async quote(input: ShipmentQuoteInput, opts: { isTest?: boolean } = {}) {
    const simulated = opts.isTest ?? false;
    const { hubs, routes, lanes } = await this.network.plannerInputs({ isTest: simulated });
    const hubById = new Map(hubs.map((h) => [h.id, h]));

    const origin = this.toEndpoint(input, 'origin');
    const destination = this.toEndpoint(input, 'destination');

    // Price the door legs BEFORE planning, because the planner sums what it is
    // given rather than working out what a courier costs.
    const fees = await this.courierFees(input, origin, destination, hubs, lanes, simulated);
    const requestedDate = this.travelDate(input.requestedDate);
    const journey: PlanRequest = {
      origin,
      destination,
      service: input.service,
      preferredMode: input.preferredMode ?? null,
      date: requestedDate,
    };
    const pricing: PlannerPricing = {
      firstMileMinor: fees.firstMileMinor,
      lastMileMinor: fees.lastMileMinor,
      firstMileMinutes: 0,
      lastMileMinutes: 0,
      directMinor: fees.directMinor,
      directMinutes: fees.directMinutes,
    };
    const plan = planRoute(journey, hubs, routes, pricing, lanes);

    if (!plan.ok) {
      const availability = this.dateAvailability(journey, hubs, routes, pricing, lanes, plan);
      return {
        available: false,
        reason: plan.reason,
        // The planner's own words, extended with the date finding when one
        // applies. LOCAL_DELIVERY is not a failure the customer caused — it
        // means the ordinary courier flow already covers this.
        message: availability.message,
        useLocalDelivery: plan.reason === 'LOCAL_DELIVERY',
        requestedDate: belizeCalendarDateKey(requestedDate),
        dateUnavailable: availability.dateUnavailable,
        nextAvailableDate: availability.nextAvailableDate,
      };
    }

    const unpriced = fees.unpricedHubs;
    // MDF-849: a FIRST_MILE/DIRECT leg starts at the door given above, never
    // at a hub — `legOriginDistrict`'s own doc explains why that leg kind
    // reads this instead of a hub's district.
    const originDoorDistrict = origin.kind === 'DOOR' ? origin.district : null;
    return {
      available: true,
      service: input.service,
      serviceLabel: SHIPPING_SERVICE_LABELS[input.service],
      serviceDescription: SHIPPING_SERVICE_DESCRIPTIONS[input.service],
      totalMinor: plan.totalMinor,
      transportMinutes: plan.totalMinutes,
      explanation: plan.explanation,
      requestedDate: belizeCalendarDateKey(requestedDate),
      // Flagged, not hidden: an operator has to set these before this is sellable.
      pricingIncomplete: unpriced.length > 0,
      pricingNote: unpriced.length > 0 ? `No courier fee is configured for ${unpriced.join(' or ')}.` : null,
      legs: plan.legs.map((l) => ({
        sequence: l.sequence,
        kind: l.kind,
        mode: l.mode,
        modeLabel: TRANSPORT_MODE_LABELS[l.mode],
        description: l.description,
        priceMinor: l.priceMinor,
        durationMinutes: l.durationMinutes,
        originHub: l.originHubId ? this.hubBrief(hubById.get(l.originHubId)) : null,
        destinationHub: l.destinationHubId ? this.hubBrief(hubById.get(l.destinationHubId)) : null,
        // MDF-849: the LEG's own district, reused from the single rule
        // ShipmentDispatchService.districtFor enforces for dispatch — never
        // reimplemented here, so a preview and a real assignment can't drift.
        district: legOriginDistrict({ kind: l.kind, originHub: l.originHubId ? (hubById.get(l.originHubId) ?? null) : null }, originDoorDistrict),
      })),
    };
  }

  private hubBrief(h?: { id: string; code: string; name: string; city: string }) {
    return h ? { id: h.id, code: h.code, name: h.name, city: h.city } : null;
  }

  /**
   * The date a journey being quoted or booked right now would travel on.
   *
   * BMPL-283: the customer may now name one (`requestedDate` on the shared
   * quote/create schema). When they do not, "as soon as possible" is still
   * the only honest default, so an omitted date falls back to now exactly as
   * it always has — this method's contract to every existing caller is
   * unchanged. A route's schedule is resolved per calendar day, not per
   * instant, so the few milliseconds between a quote's dry-run fee
   * calculation and its real plan can never land on different days in
   * practice.
   *
   * `requested` arrives as a PURE calendar date (`z.coerce.date()` on the
   * customer's "YYYY-MM-DD" picker value, UTC-midnight-normalized) — it must
   * be re-anchored via `belizeMidday` before reaching `resolveScheduleStatus`
   * downstream, which treats its date argument as a real instant and derives
   * the Belize calendar day by shifting it. Handed the raw midnight value,
   * that shift walks it onto the PREVIOUS calendar day — confirmed the wrong
   * way empirically before this landed, not assumed from the docs.
   */
  private travelDate(requested?: Date): Date {
    return requested ? belizeMidday(requested) : new Date();
  }

  /**
   * When a plan fails, say whether the REQUESTED DATE is the reason, and —
   * only when the configured schedule can answer without guessing — name the
   * next date this exact journey is confirmed to work (BMPL-283, owner
   * ruling: never hide the route as though it does not exist, never pretend
   * it operates, offer a next date only when the schedule really supports
   * one).
   *
   * NEVER FABRICATES A DATE: the "next" date offered is not derived from the
   * schedule rows by this method — it is the first later date for which
   * `planRoute`, run for real against the same origin/destination/service/
   * mode/pricing/lanes, itself comes back `ok`. So nothing is ever claimed
   * that the planner has not independently verified.
   *
   * Two checks, in order:
   *  1. Re-run the SAME journey with schedule filtering switched off (no
   *     `date`). If it still fails, the date was never the problem — no hub,
   *     no route, no mode — and naming a "next date" would misdirect the
   *     customer toward a wait that would not fix anything. `dateUnavailable`
   *     is false and the planner's own explanation is returned unchanged.
   *  2. Otherwise the requested date is genuinely why this failed. Search
   *     forward one calendar day at a time, for real, up to a fixed horizon.
   *     A corridor that cannot be shown to run again within two schedule
   *     cycles has not "provided enough information" to name a date — the
   *     owner was explicit that a confident wrong date is worse than none, so
   *     this degrades cleanly to plain unavailability instead of guessing
   *     further out.
   */
  private dateAvailability(
    journey: PlanRequest,
    hubs: readonly PlannerHub[],
    routes: readonly PlannerRoute[],
    pricing: PlannerPricing,
    lanes: readonly PlannerLane[],
    datedFailure: Extract<PlanResult, { ok: false }>,
  ): { dateUnavailable: boolean; nextAvailableDate: string | null; message: string } {
    const undated = planRoute({ ...journey, date: undefined }, hubs, routes, pricing, lanes);
    if (!undated.ok) {
      return { dateUnavailable: false, nextAvailableDate: null, message: datedFailure.explanation };
    }

    const requestedDate = journey.date ?? new Date();
    const SEARCH_HORIZON_DAYS = 14;
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    for (let offset = 1; offset <= SEARCH_HORIZON_DAYS; offset++) {
      const candidate = new Date(requestedDate.getTime() + offset * ONE_DAY_MS);
      const attempt = planRoute({ ...journey, date: candidate }, hubs, routes, pricing, lanes);
      if (attempt.ok) {
        const key = belizeCalendarDateKey(candidate);
        return {
          dateUnavailable: true,
          nextAvailableDate: key,
          message: `${datedFailure.explanation} The next date this route is confirmed to run is ${key}.`,
        };
      }
    }

    return { dateUnavailable: true, nextAvailableDate: null, message: datedFailure.explanation };
  }

  /** Turn a validated endpoint into what the planner understands. */
  private toEndpoint(input: ShipmentQuoteInput, side: 'origin' | 'destination'): Endpoint {
    const e = input[side];
    const isDoor = side === 'origin' ? needsFirstMile(input.service) : needsLastMile(input.service);
    if (isDoor) {
      // The schema guarantees a district on a door end, so this is a type
      // narrowing rather than a runtime possibility.
      if (!e.district) throw new BadRequestException('That end of the journey is missing its district.');
      return { kind: 'DOOR', district: e.district, city: e.city ?? null };
    }
    if (!e.hubId) throw new BadRequestException('That end of the journey is missing its terminal.');
    return { kind: 'HUB', hubId: e.hubId };
  }

  /**
   * What the door legs cost, read from the hub the door attaches to.
   *
   * A door leg is a BML courier run between a terminal and an address in its
   * town, and what BML charges for that is the owner's decision, configured per
   * hub. This code reads the number; it does not decide it.
   */
  private async courierFees(
    input: ShipmentQuoteInput,
    origin: Endpoint,
    destination: Endpoint,
    hubs: readonly PlannerHub[],
    lanes: readonly PlannerLane[],
    simulated = false,
  ) {
    const wantsFirst = needsFirstMile(input.service);
    const wantsLast = needsLastMile(input.service);
    if (!wantsFirst && !wantsLast) {
      return { firstMileMinor: 0, lastMileMinor: 0, directMinor: 0, directMinutes: 0, unpricedHubs: [] as string[] };
    }

    // The SAME predicate the planner uses, imported rather than restated. When
    // this was a separate district check and the planner had moved on to towns,
    // the two disagreed: the planner produced first-mile and last-mile legs
    // while pricing insisted the journey was a single local run, and the courier
    // legs came out free.
    const journey = {
      origin,
      destination,
      service: input.service,
      preferredMode: input.preferredMode ?? null,
      // Same date as the real plan below (BMPL-196/283), so a hub this dry run
      // attaches a door to is one the actual plan can still reach.
      date: this.travelDate(input.requestedDate),
    };

    /**
     * A configured lane carries its own price and duration.
     *
     * A run up the Northern Highway is not the same job as a run across town,
     * so it must not be quoted at the local rate. Like a hub courier fee, an
     * unset price is REPORTED rather than quoted as free — an operator has to
     * decide what the lane costs before it is sellable.
     */
    const lane = findCourierLane(journey, lanes);
    if (lane) {
      return {
        firstMileMinor: 0,
        lastMileMinor: 0,
        directMinor: lane.priceMinor,
        directMinutes: lane.durationMinutes,
        unpricedHubs: lane.priceMinor === 0 ? [`the ${lane.originCity} to ${lane.destinationCity} courier run`] : [],
      };
    }

    // A local door-to-door run has no terminal, so no hub fee describes it. It
    // is priced by its own platform setting, and an unset price is reported
    // rather than quoted as free.
    if (isLocalDoorToDoor(journey)) {
      const settings = await this.prisma.platformSetting.findFirst({ orderBy: { createdAt: 'asc' } });
      // A simulation booking is priced by the simulation rate, so a number set
      // to exercise the workflow never becomes what a real customer is charged.
      const directMinor = Number(
        (simulated ? settings?.localCourierFeeTestMinor : settings?.localCourierFeeMinor) ?? 0n,
      );
      return {
        firstMileMinor: 0,
        lastMileMinor: 0,
        directMinor,
        directMinutes: settings?.localCourierMinutes ?? 0,
        unpricedHubs: directMinor === 0 ? ['local door-to-door delivery'] : [],
      };
    }

    // Ask the planner where each door attaches by planning with zero fees first;
    // that keeps hub-attachment logic in exactly one place.
    const { routes } = await this.network.plannerInputs({ isTest: simulated });
    // No lanes passed: this branch is only reached when no lane covers the
    // journey, and re-offering them here would send it back down the direct
    // path it has already been ruled out of.
    const dry = planRoute(journey, hubs, routes);
    if (!dry.ok) return { firstMileMinor: 0, lastMileMinor: 0, directMinor: 0, directMinutes: 0, unpricedHubs: [] as string[] };

    const firstHubId = dry.legs.find((l) => l.kind === 'FIRST_MILE')?.destinationHubId ?? null;
    const lastHubId = dry.legs.find((l) => l.kind === 'LAST_MILE')?.originHubId ?? null;
    const ids = [firstHubId, lastHubId].filter((v): v is string => v != null);
    const rows = ids.length
      ? await this.prisma.logisticsHub.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, courierFeeMinor: true } })
      : [];
    const feeOf = (id: string | null) => (id ? Number(rows.find((r) => r.id === id)?.courierFeeMinor ?? 0n) : 0);

    const unpricedHubs = rows.filter((r) => r.courierFeeMinor === 0n).map((r) => r.name);
    return { firstMileMinor: feeOf(firstHubId), lastMileMinor: feeOf(lastHubId), directMinor: 0, directMinutes: 0, unpricedHubs };
  }

  /* -------------------------------------------------------------- booking */

  /**
   * Book a shipment: freeze the plan into legs, and hand the parcel's first
   * custody record to the sender.
   *
   * Addresses are snapshotted. A shipment in flight must not change shape because
   * somebody edited a saved address afterwards, and the driver working leg 3 has
   * to see what was agreed at booking.
   */
  async create(userId: string, input: CreateShipmentInput, isTest?: boolean, idempotencyKey?: string) {
    // Computed once, up front, regardless of whether a key was sent --
    // SHIPPING-E2E (requestHash): a replayed key with a DIFFERENT body used
    // to silently return the OLDER shipment, because the key was matched on
    // (userId, scope, key) identity alone. `IdempotencyKey.requestHash` has
    // existed since July with zero callers; this is the first one.
    const requestHash = idempotencyKey ? hashIdempotentRequest(input) : null;

    // Idempotency fast path: a completed key replays the original shipment
    // instead of creating a duplicate booking (safe under distributed
    // retries) -- mirrors orders.service.ts's checkout() exactly.
    if (idempotencyKey) {
      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { userId_scope_key: { userId, scope: SHIPPING_SCOPE, key: idempotencyKey } },
      });
      if (existing?.resultShipmentId) {
        assertSameIdempotentRequest(existing.requestHash, requestHash);
        await this.audit.record({ action: 'IDEMPOTENCY_KEY_REPLAYED', actorId: userId, newValue: { scope: SHIPPING_SCOPE, shipmentId: existing.resultShipmentId } });
        return this.getOwnById(userId, existing.resultShipmentId);
      }
      if (existing) throw new ConflictException('A shipment booking with this idempotency key is already in progress.');
    }

    try {
      return await this.runCreate(userId, input, isTest, idempotencyKey, requestHash);
    } catch (e) {
      // Concurrent duplicate: the unique (user, scope, key) lost the race.
      if (idempotencyKey && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const existing = await this.prisma.idempotencyKey.findUnique({
          where: { userId_scope_key: { userId, scope: SHIPPING_SCOPE, key: idempotencyKey } },
        });
        if (existing?.resultShipmentId) {
          assertSameIdempotentRequest(existing.requestHash, requestHash);
          return this.getOwnById(userId, existing.resultShipmentId);
        }
        // Defensive, not dead: under the CURRENT one-transaction shape (the
        // reservation and the COMPLETED write both happen inside the same
        // $transaction in runCreate), an external reader can never observe
        // the reservation committed with the completion still pending --
        // they commit together, so a genuine concurrent race always finds
        // `existing.resultShipmentId` already set and takes the replay
        // branch above instead of reaching this line. This throw exists for
        // the day that shape changes (the reservation moves to its own
        // transaction ahead of the main one) and a visible, still-pending
        // row becomes possible again. Do not delete it as unreachable, and
        // do not read its presence as proof a real race returns 409 today.
        throw new ConflictException('A duplicate shipment booking is already in progress.');
      }
      throw e;
    }
  }

  private async getOwnById(userId: string, shipmentId: string) {
    const shipment = await this.prisma.shipment.findUnique({ where: { id: shipmentId, customerUserId: userId }, include: SHIPMENT_INCLUDE });
    if (!shipment) throw new NotFoundException('No shipment with that id.');
    return this.serialize(shipment, { audience: 'CUSTOMER' });
  }

  private async runCreate(userId: string, input: CreateShipmentInput, isTest: boolean | undefined, idempotencyKey?: string, requestHash?: string | null) {
    // Booking without paying exists only for the paths that predate shipment
    // payments; the customer-facing form always pays. An unpaid shipment is
    // created but never dispatched, so it cannot become work for a driver.
    const payNow = input.payWithWallet === true;
    // DERIVED from the account, never taken from the request — the same rule
    // checkout already applies to orders. Left as a hard-coded `false`, a
    // shipment booked by a designated test account was filed as real work: it
    // could never be offered to a test driver (the dispatch boundary correctly
    // refuses to mix them), so the parcel simply sat there, and it counted as
    // real volume in reporting.
    const simulated =
      isTest ??
      (await this.prisma.user.findUnique({ where: { id: userId }, select: { isTest: true } }))?.isTest ??
      false;
    const quote = await this.quote(input, { isTest: simulated });
    if (!quote.available) {
      throw new BadRequestException(quote.message ?? 'We cannot ship that route at the moment.');
    }

    const { hubs, routes, lanes } = await this.network.plannerInputs({ isTest: simulated });
    const origin = this.toEndpoint(input, 'origin');
    const destination = this.toEndpoint(input, 'destination');
    const fees = await this.courierFees(input, origin, destination, hubs, lanes, simulated);
    const plan = planRoute(
      { origin, destination, service: input.service, preferredMode: input.preferredMode ?? null, date: this.travelDate(input.requestedDate) },
      hubs,
      routes,
      {
        firstMileMinor: fees.firstMileMinor,
        lastMileMinor: fees.lastMileMinor,
        firstMileMinutes: 0,
        lastMileMinutes: 0,
        directMinor: fees.directMinor,
        directMinutes: fees.directMinutes,
      },
      lanes,
    );
    if (!plan.ok) throw new BadRequestException(plan.explanation);

    // ZERO IS NOT A PRICE — it is the absence of one. The quote already says
    // this out loud ("an operator has to set these before this is sellable"),
    // but nothing stopped the booking: a zero total sailed on into the wallet,
    // whose ledger rightly refuses a zero-amount escrow, and the customer got a
    // bare 500 for an operator's missing configuration. Refuse cleanly instead.
    // Keyed on the TOTAL, deliberately not on pricingIncomplete: a zero-fee hub
    // on a journey with priced transport books fine today and must keep doing
    // so, while an unpriced local run and a zero-priced courier lane are both
    // caught here by the same rule. Booking a deliberate free shipment, if the
    // product ever wants one, is an explicit opt-in on top of this — not a
    // loosening of it.
    if (plan.totalMinor <= 0) {
      throw new BadRequestException(
        'This journey has not been priced yet, so it cannot be booked. Please try again later or contact support.',
      );
    }

    // A customer can pay for a journey the hub/route/lane network can plan
    // but no driver anywhere has ever agreed to work — the planner only
    // knows about terminals and transport legs, never about who is actually
    // on the ground to run a FIRST_MILE/LAST_MILE/DIRECT leg. UNSUPPORTED
    // (nobody has ever configured coverage in that district) refuses the
    // booking outright, before any wallet lock is taken, with a plain
    // explanation — the planner's own refuse-with-explanation pattern, not a
    // new one. TEMPORARILY_UNAVAILABLE (coverage is configured, nobody is
    // online this second) does NOT refuse: a driver coming online later is
    // exactly the "otherwise-valid future booking" that must still go
    // through, so the booking proceeds and the warning rides along in the
    // response instead (`fulfilmentNotice` below) — the dispatch sweeper's
    // own escalation (ShipmentDispatchService.recordUnavailableIfNew) is
    // what tells the customer AGAIN if it is still unfulfilled later.
    const fulfilmentNotices: string[] = [];
    // Edward-reported dead end, cheapest half of the fix: the ONLY automatic
    // channel a recipient with no BML account has for retrieving their
    // delivery/collection code is an emailed reveal link
    // (requestDeliveryCodeEmail/requestCollectionCodeEmail) — there is no
    // SMS channel (owner ruling), and the phone number alone cannot receive
    // it. Booking ANY shipment (door-ending or hub-ending — both reveal
    // flows depend on the same `destinationEmail` column) with no recipient
    // email on file used to silently accept that request anyway; the
    // recipient discovered the dead end only after asking and nothing ever
    // arriving. Warn here instead, while the sender is still looking at the
    // form and can add it — or fix it later via `updateRecipientContact`.
    // Non-blocking, same shape as the driver-coverage notices just below:
    // never refuses an otherwise-valid booking, only tells the sender
    // plainly.
    if (!input.destination.email) {
      fulfilmentNotices.push(
        'The recipient has no email on file, so they will not be able to request their delivery or collection code by email if they need to. Add a recipient email now, or add one later from this shipment, so they have a way to retrieve it.',
      );
    }
    for (const leg of plan.legs) {
      if (leg.kind === 'LINE_HAUL') continue; // carrier-worked; assertOperableProvider below is that leg's own gate.
      const district =
        leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT'
          ? input.origin.district
          : hubs.find((h) => h.id === leg.originHubId)?.district;
      if (!district) continue; // No district to check yet (e.g. a hub lookup miss) — the planner's own checks already cover this leg's feasibility.
      const [configured, pool] = await Promise.all([
        this.drivers.districtHasConfiguredCoverage(district, simulated),
        this.drivers.eligibleDriversForDistrict(district, { isTest: simulated, excludeUserId: userId }),
      ]);
      const coverage = classifyDriverLegCoverage({ configuredCount: configured ? 1 : 0, eligibleNowCount: pool.length });
      if (coverage.status === 'UNSUPPORTED') {
        throw new BadRequestException(
          `We do not yet have a courier serving ${String(district).replace(/_/g, ' ')}, so this journey cannot be booked yet. Please choose a different service or contact support.`,
        );
      }
      if (coverage.status === 'TEMPORARILY_UNAVAILABLE') {
        fulfilmentNotices.push(
          `No courier is currently online in ${String(district).replace(/_/g, ' ')}. We will assign one as soon as one becomes available.`,
        );
      }
    }

    const endsAtHub = !needsLastMile(input.service);
    const originHubId = plan.legs.find((l) => l.kind === 'LINE_HAUL')?.originHubId ?? null;
    const destinationHubId = [...plan.legs].reverse().find((l) => l.kind === 'LINE_HAUL')?.destinationHubId ?? null;

    // The standing carrier organization of each planned route, copied onto the
    // leg at booking (snapshot rule, like every other planner output): the leg
    // is then operable by that carrier's own surface from the moment it exists,
    // and a later route re-assignment never silently re-scopes an in-flight
    // journey. Overridable per leg by admin (setLegOperator).
    //
    // Eligibility is RE-CHECKED at the copy (BMPL-152): snapshot semantics are
    // right for a leg that already exists, and wrong for one created after
    // the org went inactive or lost its approval — such a leg would land where
    // nobody can act on it and only stall until a human noticed. An ineligible
    // org's route books with the leg UNASSIGNED, which surfaces it in the
    // existing manual-assignment path rather than inventing a new one. The
    // booking itself never fails over a lapsed carrier.
    const plannedRouteIds = plan.legs.map((l) => l.routeId).filter((id): id is string => id != null);
    const routeRows = plannedRouteIds.length
      ? await this.prisma.logisticsRoute.findMany({
          where: { id: { in: plannedRouteIds } },
          select: { id: true, operatedByProviderId: true },
        })
      : [];
    const eligibleOperators = new Set<string>();
    for (const pid of new Set(routeRows.map((r) => r.operatedByProviderId).filter((id): id is string => id != null))) {
      try {
        await assertOperableProvider(this.prisma, pid, simulated);
        eligibleOperators.add(pid);
      } catch {
        // Leave every leg of this org's routes unassigned — the one shared
        // rule decides, and the refusal reasons stay its own.
      }
    }
    const routeOperators = new Map<string, string | null>(
      routeRows.map((r) => [r.id, r.operatedByProviderId && eligibleOperators.has(r.operatedByProviderId) ? r.operatedByProviderId : null]),
    );

    // Outside the booking transaction, deliberately, and only when this
    // booking will actually pay: a concurrent duplicate submission on a
    // customer's FIRST EVER wallet-paid booking used to surface a raw,
    // unmapped 500 here (SHIPPING-E2E) — see
    // PaymentsService.ensureWalletPaymentMethod's own comment for why
    // resolving the race BEFORE this transaction opens is what actually
    // fixes it, not merely moving the same upsert earlier.
    if (payNow) {
      await this.payments.ensureWalletPaymentMethod(userId);
    }

    const shipment = await this.prisma.$transaction(async (tx) => {
      // Reserve the idempotency key up front — a concurrent duplicate hits the
      // unique constraint here (-> P2002, handled by the caller) before this
      // transaction does anything else, including taking the wallet lock
      // below — a duplicate submission should fail fast, not wait behind a
      // row lock it was never going to need.
      const idemRow = idempotencyKey
        ? await tx.idempotencyKey.create({ data: { userId, scope: SHIPPING_SCOPE, key: idempotencyKey, status: 'IN_PROGRESS', requestHash } })
        : null;

      // SHIPPING-E2E — the first thing this transaction does to the
      // customer's wallet, before any row with a foreign key to it (the
      // WalletHold/LedgerReference createForShipment inserts below) exists.
      // See PaymentsService.lockWalletForOrigination's own comment: this is
      // what actually closes the wallet-row deadlock a repeat customer's
      // concurrent bookings could hit live in production today, independent
      // of the PaymentMethod race fixed above. escrowInTx's own FOR UPDATE
      // and #540's post-lock enforcement check, further down, are UNCHANGED.
      // The idempotency-key reservation above runs first (not this), for the
      // reason given there — it does not touch wallet_accounts or anything
      // FK'd to it, so reordering it ahead of this lock changes nothing this
      // fix depends on.
      if (payNow) {
        await this.payments.lockWalletForOrigination(tx, userId, 'BZD');
      }

      const created = await tx.shipment.create({
        data: {
          reference: await this.uniqueReference(tx),
          // The recipient's capability link, minted at booking. The sender
          // shares it; holding it grants the minimal public view and nothing
          // else. Never derived from the reference — a reference is short
          // enough to guess at, and guessing a URL must never find a parcel.
          recipientToken: await this.uniqueRecipientToken(tx),
          service: input.service,
          isTest: simulated,
          customerUserId: userId,
          originHubId,
          destinationHubId,
          originName: input.origin.name ?? null,
          originPhone: input.origin.phone ?? null,
          originEmail: input.origin.email ?? null,
          originCompany: input.origin.company ?? null,
          originAddress: input.origin.address ?? null,
          originAddress2: input.origin.address2 ?? null,
          originCity: input.origin.city ?? null,
          originDistrict: input.origin.district ?? null,
          originLatitude: input.origin.latitude ?? null,
          originLongitude: input.origin.longitude ?? null,
          originInstructions: input.origin.instructions ?? null,
          originLandmark: input.origin.landmark ?? null,
          destinationName: input.destination.name ?? null,
          destinationPhone: input.destination.phone ?? null,
          destinationEmail: input.destination.email ?? null,
          destinationCompany: input.destination.company ?? null,
          destinationAddress: input.destination.address ?? null,
          destinationAddress2: input.destination.address2 ?? null,
          destinationCity: input.destination.city ?? null,
          destinationDistrict: input.destination.district ?? null,
          destinationLatitude: input.destination.latitude ?? null,
          destinationLongitude: input.destination.longitude ?? null,
          destinationInstructions: input.destination.instructions ?? null,
          destinationLandmark: input.destination.landmark ?? null,
          preferredMode: input.preferredMode ?? null,
          quotedTotalMinor: BigInt(plan.totalMinor),
          quotedMinutes: plan.totalMinutes,
          planExplanation: plan.explanation,
          description: input.description ?? null,
          weightGrams: input.weightGrams ?? null,
          pieces: input.pieces,
          bookedAt: new Date(),
          // TERM-12: generated universally, same reasoning as handoffPin/
          // pickupPin on every leg (legData, above) — cheap, consistent, and
          // this shipment does not need to know at creation time whether its
          // own service type will ever end at a hub (verifyCollectionPinOrThrow
          // decides that from recordCollection's own status check, not from
          // whether a value exists).
          collectionPin: this.genPin(),
          collectionPinGrandfathered: false,
          legs: { create: this.legRows(plan.legs, payNow || simulated, routeOperators) },
        },
        include: SHIPMENT_INCLUDE,
      });

      // The sender holds it until somebody collects it. Recording this at booking
      // means the chain has no gap at its start.
      await tx.custodyEvent.create({
        data: {
          shipmentId: created.id,
          shipmentLegId: created.legs[0]?.id ?? null,
          fromHolder: null,
          toHolder: 'SENDER',
          actorUserId: userId,
          note: 'Shipment booked.',
        },
      });

      // Money, in the same transaction that created the shipment.
      //
      // If the customer cannot afford it the whole thing rolls back and NO
      // shipment exists — the same guarantee marketplace checkout gives. A
      // half-booked parcel with an unpayable price is worse than a refusal,
      // because somebody eventually has to work out what to do with it.
      let paymentId: string | null = null;
      if (payNow) {
        const payment = await this.payments.createForShipment(
          tx,
          {
            id: created.id,
            reference: created.reference,
            userId,
            totalMinor: BigInt(plan.totalMinor),
            currency: 'BZD',
          },
          { userId },
        );
        await this.payments.escrowInTx(tx, payment.id, { userId });
        paymentId = payment.id;
      }

      if (idemRow) {
        await tx.idempotencyKey.update({
          where: { id: idemRow.id },
          data: { status: 'COMPLETED', resultShipmentId: created.id, ...(paymentId ? { resultPaymentId: paymentId } : {}) },
        });
        if (paymentId) await tx.payment.update({ where: { id: paymentId }, data: { idempotencyKeyId: idemRow.id } });
      }

      const status = this.statusFrom(created.legs, endsAtHub);
      return tx.shipment.update({ where: { id: created.id }, data: { status }, include: SHIPMENT_INCLUDE });
    });

    await this.audit.record({
      action: 'SHIPMENT_CREATED',
      actorId: userId,
      newValue: { shipmentId: shipment.id, reference: shipment.reference, service: shipment.service, legs: shipment.legs.length, isTest: simulated },
    });

    // If the journey starts at a door, a driver has to go and collect it. Offer
    // that leg now rather than waiting up to twenty seconds for the sweeper —
    // the customer has just pressed Book and is watching the screen.
    //
    // Only once it is paid for. An unpaid shipment's legs are left PENDING, so
    // neither this call nor the sweeper can turn one into a driver's job.
    const firstLeg = shipment.legs.find((l) => l.sequence === 1);
    if (payNow && (firstLeg?.kind === 'FIRST_MILE' || firstLeg?.kind === 'DIRECT')) {
      await this.dispatch.dispatchLeg(firstLeg.id);
    }

    const serialized = await this.serialize(shipment, { audience: 'CUSTOMER' });
    // Additive: present only when a driver-worked leg is booked into a
    // district with configured coverage but nobody online right now — the
    // booking still succeeded (the forbidden-solutions list is explicit:
    // never block an otherwise-valid future booking over who happens to be
    // online this second), but the customer is told plainly rather than
    // left to assume dispatch is guaranteed just because a quote existed.
    return fulfilmentNotices.length > 0 ? { ...serialized, fulfilmentNotices } : serialized;
  }

  /**
   * The first leg is immediately workable; the rest wait their turn.
   *
   * Unless the shipment has not been paid for, in which case nothing is
   * workable — a driver must never be sent for a parcel nobody has committed
   * money to. The one exception is a SIMULATION shipment (the shipment's own
   * `isTest`, never a request field): a rehearsal must never write a money
   * row at all, so it cannot wait on payment either — its first leg is
   * workable on booking, same as a paid one. A real shipment is unaffected:
   * unpaid still means PENDING, exactly as before.
   */
  private legData(l: PlannedLeg, workable: boolean, routeOperators: Map<string, string | null> | undefined, inheritedHandoffPin: string | null) {
    return {
      sequence: l.sequence,
      kind: l.kind,
      mode: l.mode,
      status: (l.sequence === 1 && workable ? 'READY' : 'PENDING') as LegStatus,
      originHubId: l.originHubId,
      destinationHubId: l.destinationHubId,
      routeId: l.routeId,
      // The route's standing carrier org, snapshotted (BMPL-137). Courier legs
      // have no route and stay null — they are BML driver work.
      operatedByProviderId: l.routeId ? (routeOperators?.get(l.routeId) ?? null) : null,
      durationMinutes: l.durationMinutes,
      priceMinor: BigInt(l.priceMinor),
      description: l.description,
      handoffPin: inheritedHandoffPin ?? this.genPin(),
      // Generated universally, same as handoffPin above — cheap, consistent,
      // and the leg doesn't need to know at creation time whether it will
      // end up enforcing (see verifyLegPinOrThrow / pickupPinFor, which
      // decide that from kind + service, not from whether a value exists).
      pickupPin: this.genPin(),
      // Explicit, not relied-on-as-a-default: every leg created by this
      // feature always gets a real pickupPin above, so it is never exempt
      // from ruling 1. Only a row that predates this column (migration-day
      // grandfather, see the migration's own comment) is ever true.
      pickupPinGrandfathered: false,
    };
  }

  /**
   * EDW-P1/P2 (owner ruling, 2026-11-26): a FIRST_MILE leg handed to a
   * terminal and the LINE_HAUL leg that departs from that same hub share ONE
   * handoff code, generated once here, rather than each getting its own
   * independent `genPin()`. This is what makes "the courier presents a code
   * at the origin terminal, the same code travels on the package, the
   * receiving terminal enters it to complete the line-haul handoff" literally
   * true — the receiving terminal was never any other party's "second org
   * vouching" (which a third-party Terminal Company has no axis to reach:
   * neither `logistics.verify` admin permission nor carrier/provider-org
   * membership), it is reading a value that physically travelled with the
   * parcel it is holding. Nothing downstream changes: `completeLeg` still
   * verifies a leg's PIN against that SAME leg's own `handoffPin` column
   * (`verifyLegPinOrThrow`), and each leg keeps its own independent
   * `handoffPinAttempts` lockout — this only changes which value the two
   * legs are seeded with at creation.
   *
   * Scoped deliberately narrow, matching Edward's own reported shape and
   * nothing wider: only a LINE_HAUL leg whose `originHubId` equals the
   * IMMEDIATELY PRECEDING leg's `destinationHubId`, where that preceding leg
   * is FIRST_MILE, inherits its code. A LINE_HAUL leg with no FIRST_MILE
   * predecessor (HUB_TO_HUB, the sender dropped the parcel off at the hub in
   * person — there is no courier to carry a code anywhere) keeps its own
   * independent PIN, unaffected. A LINE_HAUL leg immediately following
   * ANOTHER LINE_HAUL (a multi-hop transport chain) is also left untouched —
   * extending code-sharing across a further hop is a separate decision this
   * card did not authorise. `pickupPin`, and every LAST_MILE/DIRECT leg's own
   * `handoffPin`, are never shared by this method — only the one
   * FIRST_MILE->LINE_HAUL pairing above.
   */
  private legRows(legs: PlannedLeg[], workable: boolean, routeOperators?: Map<string, string | null>) {
    const handoffPins: (string | null)[] = [];
    return legs.map((l, i) => {
      const prev = i > 0 ? legs[i - 1] : null;
      const inheritedHandoffPin =
        l.kind === 'LINE_HAUL' && prev?.kind === 'FIRST_MILE' && prev.destinationHubId != null && prev.destinationHubId === l.originHubId
          ? handoffPins[i - 1] ?? null
          : null;
      const row = this.legData(l, workable, routeOperators, inheritedHandoffPin);
      handoffPins.push(row.handoffPin);
      return row;
    });
  }

  private genPin(): string {
    return String(randomInt(0, 10 ** DELIVERY_PIN_LENGTH)).padStart(DELIVERY_PIN_LENGTH, '0');
  }

  /** Short, unambiguous, and checked for collision rather than assumed unique. */
  private async uniqueReference(tx: Prisma.TransactionClient): Promise<string> {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
    for (let attempt = 0; attempt < 8; attempt++) {
      const body = Array.from({ length: 8 }, () => alphabet[randomInt(0, alphabet.length)]).join('');
      // New references use the current abbreviation. Existing BML- references
      // stay valid: tracking looks a reference up, it never parses the prefix.
      const reference = `BML-${body}`;
      if (!(await tx.shipment.findUnique({ where: { reference }, select: { id: true } }))) return reference;
    }
    throw new BadRequestException('Could not allocate a tracking reference. Please try again.');
  }

  /**
   * The recipient link's capability token.
   *
   * 24 characters from a 32-symbol alphabet is ~120 bits of entropy — holding
   * the token IS the authorisation, so the token has to be beyond enumeration,
   * not merely unique. Same collision discipline as the reference: checked,
   * never assumed (the unique index is the backstop for the race).
   */
  private async uniqueRecipientToken(tx: Prisma.TransactionClient): Promise<string> {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
    for (let attempt = 0; attempt < 8; attempt++) {
      const token = Array.from({ length: 24 }, () => alphabet[randomInt(0, alphabet.length)]).join('');
      if (!(await tx.shipment.findUnique({ where: { recipientToken: token }, select: { id: true } }))) return token;
    }
    throw new BadRequestException('Could not allocate a tracking link. Please try again.');
  }

  /* ------------------------------------------------------------- tracking */

  /**
   * A shipment's ETA (BMPL-340), derived ONLY from configured data — see
   * packages/shared/src/shipment-eta.ts's own header for the full
   * reasoning and the hard line it holds. Batches hub-hours for every
   * FIRST_MILE leg's destination terminal in ONE pair of queries
   * regardless of leg count (LogisticsNetworkService.hubHoursConfig),
   * never per-leg.
   */
  private async etaFor(
    legs: readonly EtaLegInput[],
    windows: readonly AvailabilityWindow[],
    now: Date = new Date(),
  ): Promise<ShipmentEtaResult> {
    const hubHours = await this.hubHoursForLegs([legs]);
    return estimateShipmentEta(legs, now, hubHours, windows);
  }

  /** Batch hub-hours across MULTIPLE shipments' legs in ONE pair of queries
   *  — the list-view counterpart to `etaFor`'s single-shipment fetch, so a
   *  caller serving N shipments (`listIncoming`) never turns into an N+1
   *  the way a naive per-item `etaFor` call would. */
  private async hubHoursForLegs(legsByShipment: readonly (readonly EtaLegInput[])[]): Promise<HubHoursByHub> {
    const hubIds = legsByShipment.flat().map((l) => l.destinationHubId).filter((id): id is string => !!id);
    return this.network.hubHoursConfig(hubIds);
  }

  private toEtaLegInputs(legs: readonly { sequence: number; kind: string; status: string; durationMinutes: number; destinationHubId: string | null; startedAt: Date | null; completedAt: Date | null; scheduledDepartureAt: Date | null; scheduledArrivalAt: Date | null }[]): EtaLegInput[] {
    return legs.map((l) => ({
      sequence: l.sequence,
      kind: l.kind as EtaLegInput['kind'],
      status: l.status as EtaLegInput['status'],
      durationMinutes: l.durationMinutes,
      destinationHubId: l.destinationHubId,
      startedAt: l.startedAt,
      completedAt: l.completedAt,
      scheduledDepartureAt: l.scheduledDepartureAt,
      scheduledArrivalAt: l.scheduledArrivalAt,
    }));
  }

  /** One journey, whoever is asking. Customers see their own; staff see any. */
  /**
   * THE one customer-ownership check for a shipment (staff pass). A shipment that is missing and one that is
   * somebody else's answer with the SAME caller-supplied NotFound text, deliberately: a "wrong customer" answer
   * instead of "not found" is a way to enumerate references and ids. Each caller passes its own message (they
   * differ per route and clients may read them) and calls this at the point where it fetched the row, before
   * anything is read from or written to it. setAvailabilityWindows is NOT this check (sender OR recipient)
   * and stays inline. updateRecipientContact is also NOT this check, deliberately: it has no staff bypass
   * (MDF-1436) — its inline `shipment.customerUserId !== userId` is the sender-only predicate on purpose,
   * and must stay inline for that reason. Swapping it for a call to this helper would silently grant
   * staff the ability to edit a customer's recipient contact details — a privilege expansion arrived at
   * as a tidy-up, with nothing in the diff that looks like a permission change. Whether staff should be
   * able to do that is a product question, not settled here; the narrower, no-bypass behaviour is the
   * current and intended one.
   */
  private ownShipment<T extends { customerUserId: string | null }>(shipment: T | null, viewer: { userId: string; isStaff?: boolean }, notFound: string): T {
    if (!shipment || (!viewer.isStaff && shipment.customerUserId !== viewer.userId)) throw new NotFoundException(notFound);
    return shipment;
  }

  async track(reference: string, viewer: { userId: string; isStaff: boolean }) {
    const shipment = this.ownShipment(await this.prisma.shipment.findUnique({ where: { reference }, include: SHIPMENT_INCLUDE }), viewer, 'No shipment with that reference.');
    return this.serialize(shipment, { audience: viewer.isStaff ? 'STAFF' : 'CUSTOMER' });
  }

  /**
   * The RECIPIENT's view: unauthenticated, capability-addressed, minimal.
   *
   * Anyone holding the link is the audience, so this is an ALLOWLIST built by
   * hand — it deliberately does not reuse `serialize()`, whose job is to tell
   * the whole story to people entitled to it. A field appears here only
   * because the recipient needs it to act:
   *
   *   - reference: what they quote at a collection desk;
   *   - status and step progress, in the customer-language labels;
   *   - the collection terminal, once the parcel is waiting there — terminal
   *     details are already public via /shipping/hubs;
   *   - the destination town, so the link is recognisably "coming to me".
   *
   * What a holder never sees, and why: the sender's identity and address
   * (privacy — the sender typed it for delivery, not for publication), all
   * money (the price is the customer's business), the parcel description
   * (customer-typed, can be sensitive), the handoff PIN (the two-party
   * handoff survives a leaked link only if the link cannot complete one),
   * custody actor names, driver identity, operator-typed exception or
   * cancellation reasons (label only), and the pickup photo — see
   * `attachPickupPhotos`'s own comment for why that one field is deliberately
   * NOT reached from here.
   *
   * A miss is one fixed 404 whatever the cause — wrong token, deleted row,
   * never existed — so a guessed URL cannot confirm a real shipment exists.
   *
   * This is the SAME allowlist a legitimately linked recipient sees in their
   * own account (`trackAsRecipient`/`listIncoming`) — linking does not widen
   * it, it only lets an account reach it without holding the raw token. THE
   * ONE NAMED EXCEPTION: the pickup photo, added only for those two linked
   * surfaces, never for this one — possessing this token proves nothing
   * about identity (Ruling 12), and a photo is sensitive for the same reason
   * the parcel description above already is.
   */
  async trackPublic(token: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { recipientToken: token },
      include: RECIPIENT_VIEW_INCLUDE,
    });
    if (!s) throw new NotFoundException('No shipment for that link.');
    const hubHours = await this.hubHoursForLegs([this.toEtaLegInputs(s.legs)]);
    return { ...this.recipientView(s), eta: this.recipientEtaSummary(s, hubHours) };
  }

  /** Just confidence + arrival, nothing per-leg — the recipient view is a
   *  deliberate minimal allowlist (this file's own header above); a leg's
   *  own wait-reason names a terminal's hours or an availability window,
   *  which is already one step more operational detail than this view
   *  otherwise carries. `hubHours` is pre-fetched by the caller — single
   *  shipment (`trackPublic`/`trackAsRecipient`) or batched across a whole
   *  list (`listIncoming`), so this stays a pure, synchronous merge with no
   *  query of its own, and can never reintroduce a per-item N+1. */
  private recipientEtaSummary(s: RecipientViewGraph, hubHours: HubHoursByHub): { confidence: EtaConfidence; estimatedArrivalAt: Date | null } {
    const eta = estimateShipmentEta(
      this.toEtaLegInputs(s.legs),
      new Date(),
      hubHours,
      s.availabilityWindows.map((w) => ({ role: w.role, startTime: w.startTime, endTime: w.endTime })),
    );
    return { confidence: eta.confidence, estimatedArrivalAt: eta.estimatedArrivalAt };
  }

  /**
   * The one deliberate exception to `recipientView()`'s own parity rule
   * (above): a linked recipient sees the SAME single optional pickup-photo
   * set the sender already sees on their own tracking view (`serialize()`'s
   * `pickupPhotoUrls`, per leg) — Ruling 7 approved recipient access to it
   * "once a real recipient audience exists," and requirement 3 shipping is
   * what made that audience real. `trackPublic` (token only, no identity)
   * is NEVER routed through this method: the token proves possession, not
   * identity, which is the exact line Ruling 12 already draws, and a photo
   * is at least as sensitive as the parcel description `recipientView()`'s
   * own header already excludes from the anonymous view for that reason.
   *
   * Matched by `sequence` against the SAME `live` legs `recipientView()`
   * itself filtered to, so a cancelled leg's photo (if it had one) stays
   * excluded here too, not just from the step list.
   */
  private async attachPickupPhotos<T extends { steps: Array<{ sequence: number }> }>(view: T, legs: RecipientViewGraph['legs']) {
    const live = legs.filter((l) => l.status !== 'CANCELLED');
    const bySequence = new Map(live.map((l) => [l.sequence, l]));
    const steps = await Promise.all(
      view.steps.map(async (step) => ({
        ...step,
        pickupPhotoUrls: await this.photoUrls(bySequence.get(step.sequence)?.handoffPhotoKeys ?? []),
      })),
    );
    return { ...view, steps };
  }

  private recipientView(s: RecipientViewGraph) {
    const endsAtHub = !needsLastMile(s.service);
    const live = s.legs.filter((l) => l.status !== 'CANCELLED');
    const current = live.find((l) => l.status !== 'COMPLETED') ?? null;

    return {
      reference: s.reference,
      status: s.status,
      statusLabel: shipmentStatusLabel(s.status, s.service),
      serviceLabel: SHIPPING_SERVICE_LABELS[s.service],
      bookedAt: s.bookedAt,
      deliveredAt: s.deliveredAt,
      destination: { city: s.destinationCity, district: s.destinationDistrict },
      // Where to collect, only once there is genuinely something to collect.
      collectionHub:
        endsAtHub && s.status === 'AWAITING_COLLECTION' && s.destinationHub
          ? {
              name: s.destinationHub.name,
              city: s.destinationHub.city,
              address: s.destinationHub.addressLine1,
              instructions: s.destinationHub.instructions,
            }
          : null,
      // TRACK-PUBLIC-PAGE-DELIVERY-CODE-HEADING: the SAME leg condition
      // `revealDeliveryCode` checks before it will ever return a code,
      // mirrored here so the public page can stop asserting "your driver
      // will ask for this code" on a parcel that structurally has no
      // LAST_MILE/DIRECT leg to be handed off on. Read straight from the
      // legs rather than re-derived from `service`/`needsLastMile`, so the
      // two can never drift as the planner changes. Deliberately not
      // `collectionHub` either — that is null until AWAITING_COLLECTION,
      // which would hide this card during transit instead of showing it.
      deliveryCodeEligible: live.some((l) => l.kind === 'LAST_MILE' || l.kind === 'DIRECT'),
      steps: live.map((l) => ({
        sequence: l.sequence,
        kindLabel: LEG_KIND_LABELS[l.kind],
        modeLabel: TRANSPORT_MODE_LABELS[l.mode],
        // The planner's own description — generated from terminal names only,
        // never from an address or a person.
        description: l.description,
        completed: l.status === 'COMPLETED',
        isCurrent: current?.id === l.id,
        completedAt: l.completedAt,
      })),
    };
  }

  /**
   * A legitimately linked recipient's own copy of the tracking view.
   *
   * Scoped by `recipientUserId`, never by reference or id alone — a reference
   * is customer-facing and effectively guessable-adjacent (sequential-ish,
   * shared at a collection desk out loud), so it must never double as a
   * lookup key for someone else's shipment. A miss reads identically whether
   * the reference does not exist or simply was never claimed by this
   * account, for the same enumeration-resistance reason `trackPublic` uses
   * one fixed 404.
   */
  async trackAsRecipient(reference: string, userId: string) {
    const s = await this.prisma.shipment.findUnique({ where: { reference }, include: RECIPIENT_VIEW_INCLUDE });
    if (!s || s.recipientUserId !== userId) throw new NotFoundException('No shipment with that reference.');
    const hubHours = await this.hubHoursForLegs([this.toEtaLegInputs(s.legs)]);
    const view = await this.attachPickupPhotos(this.recipientView(s), s.legs);
    return { ...view, eta: this.recipientEtaSummary(s, hubHours) };
  }

  /**
   * Every shipment this account has claimed as recipient, newest first.
   *
   * Must stay byte-identical, per shipment, to what `trackAsRecipient`
   * returns for that SAME shipment (the parity a BMPL-179 test pins) —
   * including `eta`, which is why this batches hub hours ONCE across every
   * shipment on the page rather than reusing a per-shipment fetch N times.
   *
   * No longer byte-identical to `trackPublic` — see `attachPickupPhotos`'s
   * own comment for why that is now a deliberate, named exception rather
   * than a drift: both linked surfaces (this one and `trackAsRecipient`)
   * carry the pickup photo, the anonymous token view never does.
   */
  async listIncoming(userId: string) {
    const rows = await this.prisma.shipment.findMany({
      where: { recipientUserId: userId },
      orderBy: { createdAt: 'desc' },
      include: RECIPIENT_VIEW_INCLUDE,
      take: 50,
    });
    const legsByShipment = rows.map((s) => this.toEtaLegInputs(s.legs));
    const hubHours = await this.hubHoursForLegs(legsByShipment);
    return Promise.all(
      rows.map(async (s) => ({
        ...(await this.attachPickupPhotos(this.recipientView(s), s.legs)),
        eta: this.recipientEtaSummary(s, hubHours),
      })),
    );
  }

  /**
   * The claim itself — the one action that turns "holds the tracking link"
   * into "is the shipment's recipient of record".
   *
   * Keyed on the SAME unguessable `recipientToken` the public view uses —
   * never a reference or id — PLUS a matching signal: the claiming account's
   * OWN email or phone, already on file, must equal `destinationEmail` or
   * `destinationPhone` (normalized — see `normalizeEmail`/`normalizePhone`).
   * Owner decision, 2026-09-30, forced by two rulings together: ruling 12
   * says a tracking token proves possession of a link, never authorization,
   * which rules out "holds the token, first authenticated account to click
   * wins"; ruling 7 already contemplates an account that has "CLAIMED" a
   * shipment, so a real claim step is expected to exist. A matching signal
   * is the minimum authorization consistent with both — no sender
   * round-trip, and strictly more than link possession alone.
   *
   * NEVER A SENDER ROUND-TRIP, AND NEVER AN ORACLE. The caller is never
   * asked to type the email/phone themselves (that would just move the
   * guess into a form field), and a failed match never says which of
   * email/phone didn't match, or what the real value was — one generic
   * message either way. Matching on the account's OWN fields, read from its
   * own row rather than accepted in the request body, is what keeps this
   * from becoming exactly the "does this email/phone belong to an account"
   * probe account linking was told to avoid: nothing about a stranger's
   * email or phone can be tested without actually holding an account
   * registered under it.
   *
   * RATE-LIMITED, NOT SILENTLY UNLIMITED: `recipientClaimAttempts` is
   * `ShipmentLeg.handoffPinAttempts`' own precedent, applied here — a failed
   * match increments it and is audited (`SHIPMENT_RECIPIENT_CLAIM_FAILED`),
   * and `MAX_RECIPIENT_CLAIM_ATTEMPTS` failures lock the shipment's claim
   * link for good (an administrator has to intervene), exactly mirroring
   * `verifyLegPinOrThrow`'s lockout rather than inventing a second shape. The
   * counter lives on the SHIPMENT, not the account, so the limit cannot be
   * laundered by registering a fresh account per guess.
   *
   * Idempotent for the same account (a retried tap does not error, and never
   * touches the match/attempt logic), and race-safe against a second
   * account: the write is a conditional `updateMany` guarded on
   * `recipientUserId: null`, so only one of two concurrent claims can land —
   * the lock-then-check-in-the-write-clause pattern already used by
   * `resolveException`'s exception-claim race.
   *
   * ACCEPTED, NOT OVERLOOKED: a real-but-already-claimed token answers 400
   * here, while a nonexistent one answers 404 above — a distinguishable
   * failure that would normally be an oracle (BMPL-140's own standard is one
   * fixed answer for "missing" and "not yours"). It is accepted as a
   * deliberate tradeoff because it tells the caller nothing they could not
   * already learn: anyone holding this token can call the anonymous
   * `trackPublic` route right now and get back 200 with the shipment's live
   * status, which already proves the shipment exists. The 400/404 split adds
   * no information to a token holder that the read path does not already
   * give away for free. REVISIT THIS if `recipientToken` ever stops being an
   * independently unguessable, opaque value — e.g. if it is ever derived
   * from the reference, a sequence, or anything else a caller could produce
   * without having first received the real token — because at that point the
   * split would tell an attacker "this token exists" without them needing
   * the anonymous route to already know it. An already-claimed-by-someone-
   * else shipment is refused BEFORE the match/attempt logic ever runs and
   * regardless of whether this caller's own details would have matched —
   * there is nothing left to claim, and "someone already claimed this" is
   * not new information about the real recipient's identity.
   */
  async claimAsRecipient(token: string, userId: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { recipientToken: token },
      select: {
        id: true,
        reference: true,
        isTest: true,
        recipientUserId: true,
        recipientClaimAttempts: true,
        destinationEmail: true,
        destinationPhone: true,
      },
    });
    if (!s) throw new NotFoundException('No shipment for that link.');
    if (s.recipientUserId === userId) {
      return { reference: s.reference, linked: true };
    }
    if (s.recipientUserId != null) {
      throw new BadRequestException('This shipment has already been linked to another account.');
    }

    // KNOWN LIMITATION (accepted, not solved, by owner review 2026-09-30):
    // the counter lives on the SHIPMENT so the limit cannot be laundered by
    // registering a fresh account per guess (see this method's own top
    // comment) — but that same property means anyone merely holding the
    // tracking link can deliberately burn all five attempts and permanently
    // lock out the genuine recipient. A locked-out recipient here and a
    // locked-out handoff PIN (verifyLegPinOrThrow) are the same unanswered
    // question, and it is already in front of the owner as BMPL-13. Do not
    // invent a reset path here — that would decide BMPL-13 by
    // implementation rather than by the owner actually deciding it.
    if (s.recipientClaimAttempts >= MAX_RECIPIENT_CLAIM_ATTEMPTS) {
      throw new ForbiddenException('Too many attempts to link this account to this shipment. Contact support for help.');
    }

    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { isTest: true, email: true, phone: true } });
    // Simulation and real shipments never mix, in either direction — the
    // same boundary money, network and dispatch already enforce. Not a
    // matching-signal failure, so it is never counted as an attempt.
    if (!me || me.isTest !== s.isTest) {
      throw new BadRequestException('This shipment cannot be linked to this account.');
    }

    const myEmail = normalizeEmail(me.email);
    const myPhone = normalizePhone(me.phone);
    const matches =
      (myEmail != null && myEmail === normalizeEmail(s.destinationEmail)) ||
      (myPhone != null && myPhone === normalizePhone(s.destinationPhone));

    if (!matches) {
      const updated = await this.prisma.shipment.update({
        where: { id: s.id },
        data: { recipientClaimAttempts: { increment: 1 } },
        select: { recipientClaimAttempts: true },
      });
      await this.audit.record({
        action: 'SHIPMENT_RECIPIENT_CLAIM_FAILED',
        actorId: userId,
        newValue: { shipmentId: s.id },
      });
      const left = MAX_RECIPIENT_CLAIM_ATTEMPTS - updated.recipientClaimAttempts;
      throw new BadRequestException(
        left > 0
          ? `We couldn't confirm this parcel is addressed to you. Check that your account's email or phone matches what the sender used, then try again. ${left} ${left === 1 ? 'try' : 'tries'} left.`
          : `We couldn't confirm this parcel is addressed to you, and that was the last try.`,
      );
    }

    const claimed = await this.prisma.shipment.updateMany({
      // The details matched above must still be the ones on the row (MDF-1875).
      where: { id: s.id, recipientUserId: null, destinationEmail: s.destinationEmail, destinationPhone: s.destinationPhone },
      data: { recipientUserId: userId, recipientClaimedAt: new Date() },
    });
    if (claimed.count === 0) {
      // Someone else's claim landed between the read above and this write.
      throw new BadRequestException('This shipment has already been linked to another account.');
    }

    await this.audit.record({
      action: 'SHIPMENT_RECIPIENT_LINKED',
      actorId: userId,
      newValue: { reference: s.reference },
    });
    return { reference: s.reference, linked: true };
  }

  async listMine(userId: string) {
    const rows = await this.prisma.shipment.findMany({
      where: { customerUserId: userId },
      orderBy: { createdAt: 'desc' },
      include: SHIPMENT_INCLUDE,
      take: 50,
    });
    // One lookup for every leg across every shipment in the page, not one per
    // shipment (`serialize` would otherwise re-run it per call) and not one per
    // leg — up to 50 shipments here, each with several legs.
    const conversationIds = await this.legConversationIds(rows.flatMap((s) => s.legs.map((l) => l.id)));
    // Same batching for cancellationReason's authorship check — one query for
    // the whole page (zero if nothing on it is both cancelled and reasoned),
    // never one per shipment. See `cancellationAuthorshipFor()`'s own doc.
    const cancellationAuthorship = await this.cancellationAuthorshipFor(rows);
    // Same batching for hub hours — one lookup for every hub across the whole
    // page, not one per shipment.
    const hubIds = [...new Set(rows.flatMap((s) => s.legs.flatMap((l) => [l.originHub?.id, l.destinationHub?.id])).filter((id): id is string => !!id))];
    const hubHours = await this.network.hubHoursStatusBatch(hubIds);
    return Promise.all(rows.map((s) => this.serialize(s, { audience: 'CUSTOMER', conversationIds, cancellationAuthorship, hubHours })));
  }

  /**
   * The operations board.
   *
   * Ordered by "needs a human first": exceptions, then everything else
   * newest-first. That is the WHOLE ordering — CLOSE-21: an earlier version
   * of this comment also claimed a stranded-shipment (needsDriver) sort
   * belonged here, but no such ordering was ever implemented, and Prisma
   * cannot express "order by whether some related leg matches a filter" —
   * only a plain column. Rather than denormalize a shipment-level mirror of
   * the two leg-level causes (drifts the moment a leg mutation site forgets
   * to recompute it, and a shipment can hold several legs) or hand-write the
   * ordering in raw SQL (turns this endpoint's pagination from
   * Prisma-guaranteed into hand-proven, for a problem not biting anyone at
   * today's volume), `needsDriver` below is a FILTER: every stranded
   * shipment lands on one page, which is strictly better against "an
   * operator can find what needs attention" than a blended sort, which only
   * pushes one nearer the top of a list that can still paginate it away
   * under enough exceptions.
   */
  async listForOps(input: ShipmentListInput) {
    const where: Prisma.ShipmentWhereInput = {
      ...(input.status ? { status: input.status as ShipmentStatus } : {}),
      ...(input.service ? { service: input.service } : {}),
      // Test shipments are hidden by default so the board reflects real work.
      ...(input.includeTest ? {} : { isTest: false }),
      // Two independent existential leg-filters below, both possibly active
      // at once (e.g. "this carrier's shipments that also need a driver") —
      // AND, not two `legs` keys in the same object literal: a shipment
      // satisfies each on its OWN leg, not necessarily the same one, and a
      // second `legs:` spread would otherwise silently overwrite the first
      // rather than combine with it.
      AND: [
        // MDF-500: admin discovery of a carrier's shipments — required so a
        // SUSPENDED/REVOKED org's existing work stays administratively
        // visible and reassignable/recoverable, not merely findable one leg
        // at a time. `some`, not `every`: a multi-leg shipment with only ONE
        // leg on this carrier still needs to be found by it.
        ...(input.operatedByProviderId
          ? [{ legs: { some: { operatedByProviderId: input.operatedByProviderId } } }]
          : []),
        // CLOSE-21: both causes needsDriver already collapses on the
        // response — a leg that ran out of drivers to try (EXHAUSTED) and
        // one that never had any to ask (UNAVAILABLE) are different reasons
        // for the SAME operator action, so a filter that only matched one
        // would leave half of "needs a driver" findable and half not.
        // CLOSE-22: `status: notIn [...]` mirrors the read-time predicate
        // the response below applies — a cancelled or completed leg's stale
        // marker must not make the filter match it either, or the filter
        // and the boolean it's named after would disagree.
        ...(input.needsDriver
          ? [
              {
                legs: {
                  some: {
                    OR: [{ dispatchExhaustedAt: { not: null } }, { dispatchUnavailableAt: { not: null } }],
                    status: { notIn: LEG_NEVER_NEEDS_DRIVER_STATUSES },
                  },
                },
              },
            ]
          : []),
      ],
    };
    const [rows, total] = await Promise.all([
      this.prisma.shipment.findMany({
        where,
        orderBy: [{ exceptionAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        skip: (input.page - 1) * input.pageSize,
        take: input.pageSize,
        include: {
          customer: { select: { firstName: true, lastName: true, email: true } },
          legs: {
            orderBy: { sequence: 'asc' },
            select: {
              id: true, sequence: true, kind: true, mode: true, status: true, courierStatus: true,
              // MDF-1709: see legAwaitingHandoff's own comment — needed so this
              // leg's own `arrivedAt` can be told apart from "still in transit",
              // the same distinction deriveShipmentStatus already makes for the
              // shipment-level status this board also shows on the same row.
              arrivedAt: true,
              dispatchExhaustedAt: true,
              dispatchUnavailableAt: true,
              // WS-F2-TERMINAL-HOURS: NOT folded into needsDriver/needsDriverReason
              // below — unlike EXHAUSTED/UNAVAILABLE, a deferred leg does not need
              // an operator to assign one by hand; the sweeper is already
              // re-evaluating it every 20s and will dispatch it the instant the
              // terminal reopens (dispatchLeg's own hub-hours check). Surfaced
              // separately so the board can say "waiting, will self-correct"
              // rather than implying the same "assign one by hand" action the
              // other two markers call for.
              dispatchDeferredAt: true,
              // DISPATCH-2: assignedAt + offerExpiresAt + acceptedAt together
              // identify a human assignment still waiting on the driver to
              // accept — see manualAssignmentPendingSince below.
              assignedAt: true,
              offerExpiresAt: true,
              acceptedAt: true,
              // MDF-849: district on originHub only — see the matching
              // comment on SHIPMENT_INCLUDE's own originHub select above.
              originHub: { select: { code: true, name: true, district: true } },
              destinationHub: { select: { code: true, name: true } },
              assignedDriver: { select: { displayName: true } },
              carrierName: true,
              // MDF-500: the admin console needs the carrier ORG id, not just
              // its display name, to know which leg to reassign off a
              // suspended/revoked carrier — `operator` below is a human
              // label and cannot be posted back to `setLegOperator`.
              operatedByProviderId: true,
            },
          },
        },
      }),
      this.prisma.shipment.count({ where }),
    ]);

    return {
      total,
      page: input.page,
      pageSize: input.pageSize,
      rows: rows.map((s) => ({
        id: s.id,
        reference: s.reference,
        service: s.service,
        serviceLabel: SHIPPING_SERVICE_LABELS[s.service],
        status: s.status,
        statusLabel: shipmentStatusLabel(s.status, s.service),
        isTest: s.isTest,
        customer: s.customer ? `${s.customer.firstName} ${s.customer.lastName}`.trim() || s.customer.email : null,
        origin: [s.originCity, s.originDistrict?.replace(/_/g, ' ')].filter(Boolean).join(', ') || null,
        destination: [s.destinationCity, s.destinationDistrict?.replace(/_/g, ' ')].filter(Boolean).join(', ') || null,
        totalMinor: money(s.quotedTotalMinor),
        exceptionReason: s.exceptionReason,
        // The two things an operator scans for.
        needsAttention: s.status === 'EXCEPTION',
        // CLOSE-20: EXHAUSTED (tried and nobody took it) and UNAVAILABLE
        // (nobody was ever eligible to ask) are different causes but the
        // SAME operator action — assign one by hand — so they collapse into
        // one boolean here rather than exposing two markers for one leg.
        // CLOSE-22: and read-time against status — see
        // LEG_NEVER_NEEDS_DRIVER_STATUSES above.
        needsDriver: s.legs.some(
          (l) => !LEG_NEVER_NEEDS_DRIVER_STATUSES.includes(l.status) && (l.dispatchExhaustedAt != null || l.dispatchUnavailableAt != null),
        ),
        // Edward-reported dead end: before this, nobody — not an admin, not
        // support — could tell a shipment had no email on file for its
        // recipient without opening Prisma Studio, because `destination`
        // just below has never carried email at all (CUSTOMER never sees it
        // either, so it was never added there to leak it). True only while
        // still relevant (RECIPIENT_CONTACT_EDITABLE_STATUSES) — a finished
        // shipment's missing email is history, not something an operator
        // still needs to scan for.
        noDeliverableCodeChannel: !s.destinationEmail && RECIPIENT_CONTACT_EDITABLE_STATUSES.includes(s.status),
        createdAt: s.createdAt,
        legs: s.legs.map((l) => ({
          id: l.id,
          sequence: l.sequence,
          kind: l.kind,
          mode: l.mode,
          status: l.status,
          courierStatus: l.courierStatus,
          from: l.originHub?.name ?? 'Door',
          to: l.destinationHub?.name ?? 'Door',
          // MDF-849: the LEG's own district — reused from
          // ShipmentDispatchService.districtFor's rule via legOriginDistrict,
          // never a candidate driver's own declared home district. This is
          // the assignment's context, for the "Assign driver"/"Reassign"
          // trigger right below on this same board.
          district: legOriginDistrict(l, s.originDistrict),
          operator: l.assignedDriver?.displayName ?? l.carrierName ?? null,
          operatedByProviderId: l.operatedByProviderId,
          // CLOSE-22: read-time against status, same reasoning as the
          // shipment-level boolean above — a CANCELLED/COMPLETED leg's
          // marker is retained as audit history and must not resurrect
          // "needs a driver" for a leg that is no longer open.
          needsDriver:
            !LEG_NEVER_NEEDS_DRIVER_STATUSES.includes(l.status) && (l.dispatchExhaustedAt != null || l.dispatchUnavailableAt != null),
          // CLOSE-20: the discriminant the frontend badge needs. `needsDriver`
          // above stays a plain boolean (unchanged shape for anything that
          // only cares whether a driver is needed at all); this says WHICH
          // cause, with EXHAUSTED checked first so it is never shadowed by a
          // later unavailable episode on the same leg — the one precedence
          // rule, expressed once here rather than re-derived on each client.
          // CLOSE-22: null once the leg is CANCELLED/COMPLETED, for the same
          // reason the boolean above goes false — a stale reason on a closed
          // leg is exactly as wrong as a stale boolean.
          needsDriverReason: LEG_NEVER_NEEDS_DRIVER_STATUSES.includes(l.status)
            ? null
            : l.dispatchExhaustedAt != null
              ? ('EXHAUSTED' as const)
              : l.dispatchUnavailableAt != null
                ? ('UNAVAILABLE' as const)
                : null,
          // WS-F2-TERMINAL-HOURS: deliberately NOT part of needsDriver/
          // needsDriverReason above — see the comment on the select for
          // dispatchDeferredAt. True only while this leg is waiting on a
          // terminal's operating hours or a party's own availability
          // window; the sweeper is already retrying it automatically, so
          // this reads as "waiting, no action needed yet" rather than
          // "assign one by hand". Same CLOSE-22 read-time-against-status
          // rule as needsDriver: null on a closed leg's stale marker.
          awaitingReopening: !LEG_NEVER_NEEDS_DRIVER_STATUSES.includes(l.status) && l.dispatchDeferredAt != null,
          // MDF-1709: the actual root cause behind Edward's repeated "shipment
          // silently disappears" report — a different gap than hours. This
          // leg has physically arrived at its terminal (arrivedAt set) but
          // nobody has yet recorded the custody handoff, so its own `status`
          // stays IN_PROGRESS and every dispatch marker above stays null (no
          // caller ever reaches a leg stuck in this state, including the one
          // this leg itself blocks from releasing). Additive, read-only — it
          // widens no filter and no assignability guard; it only tells the
          // operator this specific row needs a human to go scan the parcel
          // in, the same way `awaitingReopening` already tells them a
          // different row needs nothing from them at all.
          awaitingHandoff: legAwaitingHandoff(l),
          // DISPATCH-2 (god's ruling): `assignManual` deliberately sets
          // `offerExpiresAt: null` so a human assignment never lapses — "a
          // human assignment does not lapse" is a product decision, not a
          // bug, and this card does NOT auto-expire it. But that same null
          // makes a 3-day-silent manual assignment LOOK identical to a
          // healthy one-minute-old pending acceptance on this board. This is
          // the fix: the raw instant a courier was manually assigned and is
          // still waiting to accept, so whoever reads the board can judge
          // "too long" for themselves — no staleness threshold or new policy
          // is invented here, only the fact made visible. Null for every
          // other state: an automatic offer (has its own offerExpiresAt),
          // an already-accepted leg, or one with no assignment at all.
          manualAssignmentPendingSince:
            l.courierStatus === 'ASSIGNED' && l.offerExpiresAt == null && l.acceptedAt == null ? l.assignedAt : null,
        })),
      })),
    };
  }

  /**
   * Terminals expecting a parcel, for the hub handoff desk.
   *
   * BMPL-247: this used to also select and return the courier's personal
   * application phone (`DriverProfile.phone`) — visible to every holder of
   * `logistics.read`, a platform-wide, cross-hub permission, with no scoping
   * to "staff at this terminal" and no narrower gate of its own. The owner's
   * ruling: that number is sensitive identity data and stays private by
   * default; least privilege applies to whatever staff access legitimately
   * remains. `broughtBy` (display name) already identifies who is bringing
   * the parcel — the same minimum-operational-identity line this codebase
   * already draws for a customer's own tracking view (BMPL-180,
   * `courierSummary()` below) applies here too, for a different audience.
   * The desk display never used the phone as a tel: link or otherwise acted
   * on it — plain text only — so nothing operational is lost by not
   * selecting it in the first place; the fix belongs at the query, not at
   * hiding a returned field in the UI.
   */
  async expectedAtHub(hubId: string) {
    const legs = await this.prisma.shipmentLeg.findMany({
      where: {
        destinationHubId: hubId,
        status: { in: ['READY', 'IN_PROGRESS'] },
      },
      orderBy: [{ arrivedAt: { sort: 'desc', nulls: 'last' } }, { sequence: 'asc' }],
      take: 100,
      include: {
        shipment: { select: { reference: true, description: true, pieces: true, destinationName: true } },
        originHub: { select: { name: true } },
        assignedDriver: { select: { displayName: true } },
      },
    });
    return legs.map((l) => ({
      legId: l.id,
      reference: l.shipment.reference,
      kind: l.kind,
      // Who is bringing it: a BML driver on a first mile, a carrier on a flight.
      broughtBy: l.assignedDriver?.displayName ?? l.carrierName ?? 'Carrier',
      from: l.originHub?.name ?? 'Door collection',
      parcel: l.shipment.description || `${l.shipment.pieces} ${l.shipment.pieces === 1 ? 'parcel' : 'parcels'}`,
      // Whether it is actually here yet, or still on its way.
      arrived: l.arrivedAt != null || l.courierStatus === 'ARRIVING',
      departedAt: l.departedAt,
      arrivedAt: l.arrivedAt,
      forRecipient: l.shipment.destinationName,
    }));
  }

  /* --------------------------------------------------------- leg operation */

  /**
   * Start a courier leg (FIRST_MILE/LAST_MILE/DIRECT): a driver now has the
   * parcel.
   *
   * A transport leg (LINE_HAUL) NEVER starts here — it leaves READY only
   * through `departLeg`, which is the one place that consults the route's
   * BMPL-186 schedule (BMPL-196). Before this guard, `assignedDriverProfileId`
   * being null for a LINE_HAUL leg made the owner check below a silent no-op,
   * so `POST admin/logistics/legs/:id/start` — gated only on
   * `logistics.operate`, with no schedule check of its own — could advance a
   * LINE_HAUL leg straight to IN_PROGRESS on a route the carrier had marked
   * NOT_OPERATING for today, bypassing the very check `departLeg` enforces on
   * the exact same leg. Automatic dispatch and admin manual assignment both
   * already refuse to put a driver on a LINE_HAUL leg
   * (`shipment-dispatch.service.ts`), so nothing legitimate ever reaches this
   * method with one — this closes the gap rather than changing any real path.
   *
   * Same owner rule as `verifyLegPinOrThrow` (BMPL-174), applied to the OTHER end
   * of a courier's custody: picking up. There is no code to check here — the
   * sender and the terminal desk do not hold one — but the actor recording the
   * pickup still has to BE the courier the parcel is credited to, or an ops
   * account with `logistics.operate` could mark a pickup as done by a driver
   * who never touched the parcel. The driver's own path (`confirmPickup`)
   * already asserts this via `ownedLeg` before reaching here; this closes the
   * same gap for the admin desk, the way BMPL-174 closed it for handoff.
   *
   * HAZARD FOR THE NEXT EDITOR (MDF-926 item 3): `confirmAndStartLeg` below
   * carries its own copy of the LINE_HAUL guard, the READY guard, and this
   * driver-match check, plus an identical `appendCustody` call — deliberately
   * duplicated rather than shared, so the courier-pickup write can land in the
   * same transaction as the leg-start write. A guard added here will NOT apply
   * to the pickup path. Check whether `confirmAndStartLeg` needs the same change.
   */
  async startLeg(legId: string, actor: { userId: string; label?: string }) {
    return this.transition(legId, actor, async (tx, leg, shipment) => {
      if (leg.kind === 'LINE_HAUL') {
        throw new BadRequestException('A transport leg does not start here — record its departure instead.');
      }
      if (leg.status !== 'READY') {
        throw new BadRequestException(`This leg is ${leg.status.toLowerCase()}, so it cannot be started.`);
      }
      if (leg.assignedDriverProfileId != null) {
        const profile = await tx.driverProfile.findUnique({ where: { userId: actor.userId }, select: { id: true } });
        if (profile?.id !== leg.assignedDriverProfileId) {
          throw new ForbiddenException('You are not the courier assigned to this leg.');
        }
      }
      // SHIP-LEG-CONCURRENT-WRITES: conditional write, NOT an unconditional
      // update by id — same race, same fix as completeLeg/flagException
      // (MDF-223): `leg.status` is a read taken moments earlier in this same
      // transaction. Without re-asserting it inside the write, concurrent
      // callers all reading READY all pass the guard above and all commit,
      // each appending its own SENDER/HUB -> DRIVER custody row and its own
      // SHIPMENT_LEG_STARTED audit row for one real collection.
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, status: leg.status },
        data: { status: 'IN_PROGRESS', startedAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This leg changed state before it could be started — reload and try again.');
      }
      await this.appendCustody(tx, shipment.id, leg.id, {
        fromHolder: leg.sequence === 1 ? 'SENDER' : 'HUB',
        // Never CARRIER: the LINE_HAUL guard above means only a driver leg
        // (FIRST_MILE/LAST_MILE/DIRECT) reaches this point.
        toHolder: 'DRIVER',
        hubId: leg.originHubId,
        actorUserId: actor.userId,
        actorLabel: actor.label,
        note: 'Collected.',
      });
      return { action: 'SHIPMENT_LEG_STARTED' as const, note: null };
    });
  }

  /**
   * MDF-926 item 3: `confirmPickup` (driver self-submit) and
   * `staffReleaseToCourier` (terminal release) each used to run their OWN
   * conditional `updateMany` (`courierStatus` -> `PICKUP_CONFIRMED`,
   * `pickedUpAt`) as its own commit, then call `startLeg()` separately — a
   * SECOND, independent `$transaction` for `status` -> `IN_PROGRESS`/
   * `startedAt`/custody. Anything that made the second transaction throw
   * after the first had already committed — the LINE_HAUL guard, the
   * READY-status guard, or (the reachable case the regression test in
   * `shipping-pickup-courier-identity.integration.spec.ts` exercises)
   * `startLeg`'s own driver-match check on a grandfathered leg whose
   * `presentedCourierUserId` is never validated earlier — left a leg stuck:
   * `courierStatus` `PICKUP_CONFIRMED` and `pickedUpAt` set, but `status`
   * still `READY` and `startedAt` still null. Every other caller's own guard
   * requires `courierStatus` to still be `DRIVER_ACCEPTED` before it will
   * act, so nothing ever read that leg as "not yet picked up" again — it
   * needed a person to notice and hand-repair the row.
   *
   * Folding both writes into one `transition()` callback makes them atomic:
   * either the pickup fields and the start fields land together, or neither
   * does. Deliberately NOT shared with `startLeg` above (same guards,
   * duplicated rather than extracted) — `startLeg`'s own callers never touch
   * courier-pickup fields at all, and this card's scope is making these two
   * writes atomic, not deduplicating `transition()` callbacks across the
   * file.
   *
   * Does NOT heal any leg already stuck in that half-applied state before
   * this deploys — there is no backfill here, and no production access
   * exists to sweep for one. It only stops a NEW one from being created.
   */
  async confirmAndStartLeg(
    legId: string,
    extraPickupData: { pickupVerifiedAt?: Date; pickupVerificationStatus?: 'VERIFIED' },
    conflictMessage: string,
    actor: { userId: string; label?: string },
  ) {
    return this.transition(legId, actor, async (tx, leg, shipment) => {
      if (leg.courierStatus !== 'DRIVER_ACCEPTED' || leg.status === 'EXCEPTION') {
        throw new ConflictException(conflictMessage);
      }
      if (leg.kind === 'LINE_HAUL') {
        throw new BadRequestException('A transport leg does not start here — record its departure instead.');
      }
      if (leg.status !== 'READY') {
        throw new BadRequestException(`This leg is ${leg.status.toLowerCase()}, so it cannot be started.`);
      }
      if (leg.assignedDriverProfileId != null) {
        const profile = await tx.driverProfile.findUnique({ where: { userId: actor.userId }, select: { id: true } });
        if (profile?.id !== leg.assignedDriverProfileId) {
          throw new ForbiddenException('You are not the courier assigned to this leg.');
        }
      }
      // SHIP-LEG-CONCURRENT-WRITES: conditional write, same race and fix as
      // startLeg above — reasserts BOTH fields this call's own guards above
      // just read (`courierStatus`, `status`), since either one changing
      // underneath a concurrent caller means it is no longer the same leg
      // this call was cleared to act on.
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, courierStatus: leg.courierStatus, status: leg.status },
        data: {
          courierStatus: 'PICKUP_CONFIRMED',
          pickedUpAt: new Date(),
          status: 'IN_PROGRESS',
          startedAt: new Date(),
          ...extraPickupData,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException(conflictMessage);
      }
      await this.appendCustody(tx, shipment.id, leg.id, {
        fromHolder: leg.sequence === 1 ? 'SENDER' : 'HUB',
        // Never CARRIER: only a driver leg (FIRST_MILE/LAST_MILE/DIRECT)
        // reaches this method at all.
        toHolder: 'DRIVER',
        hubId: leg.originHubId,
        actorUserId: actor.userId,
        actorLabel: actor.label,
        note: 'Collected.',
      });
      return { action: 'SHIPMENT_LEG_STARTED' as const, note: null };
    });
  }

  /**
   * A line-haul left the terminal. Carrier details are recorded as given.
   *
   * Gated on the route's own BMPL-186 schedule for today (BMPL-196): a
   * carrier who has told BML this route does not run today cannot then
   * confirm a departure on it. REDUCED still departs — operations said
   * thinner, not stopped — and a route with no schedule configured at all
   * (every real route today) resolves OPERATING, so this changes nothing for
   * the unconfigured network. Both the staff desk and the carrier's own
   * surface (ShippingProviderService.depart) call this same method, so the
   * gate applies identically to each.
   *
   * EXEMPT once the leg is ACCEPTED (`operatorAcceptedAt` set, MDF-COURIER
   * D3) — MDF-528, the owner's in-transit ruling (2026-11-04): "Accepted
   * legs must stay operable through depart/arrive regardless. A closed day
   * must never block completion of work already accepted." A schedule write
   * made AFTER acceptance (whether a carrier's own self-service close or an
   * admin one) must be allow-and-surfaced (see
   * LogisticsNetworkService.affectedAcceptedLegs), never let this gate strand
   * the exact commitment that ruling protects. The gate still applies in
   * full to every OTHER leg on this route — unassigned, or assigned but not
   * yet accepted — this is a scoped exemption for an existing commitment,
   * not a repeal of BMPL-196.
   */
  async departLeg(legId: string, input: LegDepartInput, actor: { userId: string; label?: string }) {
    return this.transition(legId, actor, async (tx, leg, shipment) => {
      if (leg.kind !== 'LINE_HAUL') throw new BadRequestException('Only a transport leg departs from a terminal.');
      if (leg.status !== 'READY' && leg.status !== 'IN_PROGRESS') {
        throw new BadRequestException(`This leg is ${leg.status.toLowerCase()}, so it cannot depart.`);
      }
      // MDF-907: `status` alone cannot tell "in transit, not yet arrived"
      // apart from "already arrived, awaiting handoff" — both sit at
      // IN_PROGRESS, because `arriveLeg` below does not advance status (only
      // completeLeg's handoff does). Without this check, a leg that had
      // already arrived still passed the status check above and silently
      // re-stamped `departedAt` with `new Date()` — a false chronology
      // (departedAt landing after arrivedAt) written into shipment history.
      // Checked here, not folded into the status check, because the two
      // guard different things: status asks "has this leg started", this
      // asks "has it already finished this stage".
      if (leg.arrivedAt) {
        throw new BadRequestException('This leg has already arrived at its destination and cannot depart again.');
      }
      // S2-DEPART-IDEMPOTENT: the status check above accepts IN_PROGRESS —
      // necessary so a leg that has already departed but not yet arrived
      // still reads as eligible for the checks below — but that same
      // acceptance left a repeat depart call on that exact leg unguarded:
      // `arrivedAt` is still null at this point, so the check above does
      // not catch it either. Same class of gap `arriveLeg` already closed
      // on itself below (MDF-907) — a repeat call silently re-stamped
      // `departedAt` with `new Date()` and wrote a SECOND HUB -> CARRIER
      // custody row and a SECOND SHIPMENT_LEG_DEPARTED audit row, reachable
      // by a stale second tab or a second device, not by the UI's own
      // double-tap (which sends exactly one request).
      if (leg.departedAt) {
        throw new BadRequestException('This leg has already departed.');
      }
      // ShipmentLeg.routeId is nullable on the column, but a LINE_HAUL leg is
      // only ever created by the route planner (route-planner.ts), which
      // unconditionally sets it to the real route it planned — so this branch
      // is structurally unreachable today. It stays a loud refusal rather
      // than a silent skip on purpose: the schedule check just below cannot
      // run without a route to look up, and a future second leg-creation path
      // that forgot to set routeId would otherwise depart unchecked with
      // nothing failing anywhere — a quiet way to disable BMPL-196 enforcement
      // that nobody adding that path would have reason to suspect.
      if (!leg.routeId) {
        throw new BadRequestException('This transport leg has no route on record, so its schedule cannot be checked. Contact operations.');
      }
      if (!leg.operatorAcceptedAt) {
        const [days, exceptions] = await Promise.all([
          tx.routeOperatingDay.findMany({ where: { routeId: leg.routeId } }),
          tx.routeScheduleException.findMany({ where: { routeId: leg.routeId } }),
        ]);
        const resolution = resolveScheduleStatus(
          this.travelDate(),
          days.map((d) => ({ dayOfWeek: d.dayOfWeek, status: d.status, note: d.note })),
          exceptions.map((e) => ({ date: e.date, status: e.status, reason: e.reason })),
        );
        if (resolution.status === 'NOT_OPERATING') {
          throw new BadRequestException(
            `This route is configured as not operating today${resolution.note ? ` (${resolution.note})` : ''}. Update the schedule before recording a departure, or contact operations.`,
          );
        }
      }
      // MDF-560 (owner-escalated): a formal operator assignment is correctly
      // NOT required here — an admin recording a departure arranged with a
      // carrier by phone is ordinary operational work, and the carrier's own
      // portal (ShippingProviderService.depart) already enforces the formal
      // link where it matters, before a carrier ever reaches this code path.
      // What must never be true is NOBODY on record: no operator, no carrier
      // name on the leg or supplied here, and no carrier named on the route
      // either. That combination means the leg departs with genuinely no one
      // identified as carrying it — the actual integrity gap, not the
      // informal-assignment case this check leaves alone.
      // What actually cleared this leg to depart — not merely what was true
      // when the guard ran. A leg cleared on the ROUTE's carrier name alone
      // (the `!leg.operatedByProviderId && !carrierName` branch below) must
      // end up RECORDING that name on the leg itself: the guard accepting it
      // as who carries this leg and the leg's own record staying null is
      // exactly how every later reader — the admin ops list included — sees
      // a carrier-less departed leg that in fact departed correctly.
      let carrierName = input.carrierName ?? leg.carrierName;
      if (!leg.operatedByProviderId && !carrierName) {
        const route = await tx.logisticsRoute.findUnique({ where: { id: leg.routeId }, select: { carrierName: true } });
        if (!route?.carrierName) {
          throw new BadRequestException(
            'No carrier is identified for this leg — assign an operator, or record a carrier name, before confirming departure.',
          );
        }
        carrierName = route.carrierName;
      }
      // SHIP-LEG-CONCURRENT-WRITES: conditional write, same race Stanley
      // reproduced (3 simultaneous departs on one READY leg -> 3 custody
      // rows, 3 audit rows, departedAt overwritten by the last writer).
      // Reasserts both preconditions this call's own guards above just read
      // and depend on remaining true (`departedAt`/`arrivedAt` still null) —
      // same pattern as completeLeg/flagException (MDF-223).
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, departedAt: null, arrivedAt: null },
        data: {
          status: 'IN_PROGRESS',
          startedAt: leg.startedAt ?? new Date(),
          departedAt: new Date(),
          carrierName,
          carrierBookingRef: input.carrierBookingRef ?? leg.carrierBookingRef,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This leg changed state before the departure could be recorded — reload and try again.');
      }
      await this.appendCustody(tx, shipment.id, leg.id, {
        fromHolder: 'HUB',
        toHolder: 'CARRIER',
        hubId: leg.originHubId,
        actorUserId: actor.userId,
        actorLabel: input.carrierName ?? actor.label,
        note: input.note ?? 'Departed.',
      });
      return { action: 'SHIPMENT_LEG_DEPARTED' as const, note: input.note ?? null };
    });
  }

  /** A line-haul reached the far terminal but has not been handed over yet. */
  async arriveLeg(legId: string, actor: { userId: string; label?: string }) {
    return this.transition(legId, actor, async (tx, leg) => {
      if (leg.kind !== 'LINE_HAUL') throw new BadRequestException('Only a transport leg arrives at a terminal.');
      if (leg.status !== 'IN_PROGRESS') throw new BadRequestException('That leg is not in transit.');
      // MDF-907: same class of gap as `departLeg` above, same reason —
      // `status` stays IN_PROGRESS from the first arrival all the way to
      // handoff, so the status check alone cannot refuse a SECOND arrive.
      // Without this, a repeat call silently re-stamped `arrivedAt`,
      // rewriting a stage of history that had already happened.
      if (leg.arrivedAt) {
        throw new BadRequestException('This leg has already arrived.');
      }
      // SHIP-LEG-CONCURRENT-WRITES: conditional write, same race as
      // departLeg above (and the one Stanley suspected without reproducing).
      // No custody row is appended here — arrival is a hub-side event, not a
      // custody transfer — so a duplicate write's only damage is a second
      // SHIPMENT_LEG_ARRIVED audit row and arrivedAt overwritten by the last
      // writer, but that is still real history corruption and still closed
      // the same way: reassert both fields this call's guards just read.
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, arrivedAt: null, status: leg.status },
        data: { arrivedAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This leg changed state before the arrival could be recorded — reload and try again.');
      }
      return { action: 'SHIPMENT_LEG_ARRIVED' as const, note: null };
    });
  }

  /**
   * BMPL-346: the only writer for `scheduledDepartureAt`/`scheduledArrivalAt`
   * on a transport leg — a real carrier commitment, so `estimateShipmentEta`
   * stops answering UNKNOWN for the one reason it always did: nothing
   * anywhere ever wrote these two columns. The schema already chose their
   * home (`RouteScheduleException`'s own comment: "an individual departure's
   * time lives on PassengerTrip / ShipmentLeg, not here") — this fills the
   * writer in, it does not invent a new place for the data to live.
   *
   * No source to derive this from exists: `LogisticsRoute.scheduleNote` is a
   * free-text label ("Mon/Wed/Fri 09:00") its own field comment calls
   * exactly that — "operations write [it] and the planner only reports it.
   * Real timetables are a later problem" — never a machine-readable time,
   * and `PassengerTrip.scheduledDepartureAt` is a different domain's
   * departure model with no link to a `LogisticsRoute` at all, itself
   * populated the same way this method populates its freight counterpart:
   * an authorized party typing in a real, specific time (see
   * `PassengerNetworkService.createTrip`).
   *
   * LINE_HAUL only — a courier leg's timing is dispatch and a driver's own
   * progress, not a published schedule; there is nothing for a
   * FIRST_MILE/LAST_MILE/DIRECT leg to commit to here.
   *
   * Deliberately NOT `transition()`: nothing about the leg's status, its
   * custody, or the shipment's own derived status changes — a carrier's
   * fixed sailing time is real and knowable well before an earlier leg has
   * even started, so `isLegActionable`'s "only the leg whose turn it is"
   * rule must not gate this the way it gates an actual transition. The
   * positive allow-list below is `cancel()`'s own "still open" set
   * (`PENDING`, `READY`, `IN_PROGRESS`, `EXCEPTION`) — everything except the
   * two terminal statuses, matching apps/api/CLAUDE.md's guidance to name
   * the eligible statuses rather than negatively check for "not finished".
   *
   * A partial update (only one of the two fields) leaves the other exactly
   * as it stood — correcting a departure estimate must not silently erase an
   * already-recorded arrival commitment.
   *
   * THE NAMED INVARIANT (owner ruling, BMPL-346 CI review): A RECORDED
   * SCHEDULE MAY DESCRIBE THE PAST ONLY FOR AN EVENT THAT HAS ALREADY
   * HAPPENED. Equivalently: a scheduled time must never create a knowingly
   * false ETA. The two "must be in the future" checks below exist only to
   * enforce this — each is scoped to the event its own field describes, not
   * to "now" in general, because the two fields are not equally dangerous
   * when stale. Traced from how `estimateShipmentEta`'s `projectLineHaul`
   * actually consumes them (`packages/shared/src/shipment-eta.ts`):
   *
   * - `scheduledArrivalAt`, while the leg genuinely has not arrived yet
   *   (`arrivedAt` still null), is taken DIRECTLY as a confident `KNOWN`
   *   ETA with no clamp at all — a past value here IS the knowingly-false
   *   case the invariant names: it would report an already-arrived
   *   shipment that has not arrived, worse than `UNKNOWN`. Refused while
   *   `arrivedAt` is null.
   * - `scheduledDepartureAt` only ever feeds a PROJECTED estimate clamped
   *   to `max(scheduledDepartureAt, anchor)` — a past value here is not
   *   false at all once the leg has genuinely departed (`departedAt` set):
   *   it is history, and the projection simply falls back to "now" (or the
   *   leg's own `startedAt`) regardless. Refusing it was the bug the
   *   invariant caught — an EXCEPTION leg is exactly where a time gets
   *   fixed after the fact. Refused only while `departedAt` is still null.
   *
   * Once the leg has both really departed and really arrived, neither
   * guard applies — there is nothing left to protect and every correction
   * is describing something that has already, verifiably, happened.
   */
  async scheduleLeg(legId: string, input: LegScheduleInput, actor: { userId: string }) {
    const leg = await this.prisma.shipmentLeg.findUnique({ where: { id: legId } });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.kind !== 'LINE_HAUL') {
      throw new BadRequestException('Only a transport leg carries a carrier-scheduled time.');
    }
    if (!SCHEDULABLE_LEG_STATUSES.includes(leg.status)) {
      throw new BadRequestException(`This leg is ${leg.status.toLowerCase()}; its schedule can no longer be recorded.`);
    }
    const now = Date.now();
    if (input.scheduledDepartureAt && leg.departedAt == null && input.scheduledDepartureAt.getTime() <= now) {
      throw new BadRequestException('That departure time has already passed.');
    }
    if (input.scheduledArrivalAt && leg.arrivedAt == null && input.scheduledArrivalAt.getTime() <= now) {
      throw new BadRequestException('That arrival time has already passed.');
    }

    const updated = await this.prisma.shipmentLeg.update({
      where: { id: legId },
      data: {
        scheduledDepartureAt: input.scheduledDepartureAt ?? leg.scheduledDepartureAt,
        scheduledArrivalAt: input.scheduledArrivalAt ?? leg.scheduledArrivalAt,
      },
    });
    await this.audit.record({
      action: 'SHIPMENT_LEG_SCHEDULED',
      actorId: actor.userId,
      newValue: {
        legId,
        shipmentId: leg.shipmentId,
        scheduledDepartureAt: updated.scheduledDepartureAt?.toISOString() ?? null,
        scheduledArrivalAt: updated.scheduledArrivalAt?.toISOString() ?? null,
      },
    });

    // The full shipment, STAFF-serialized — same shape depart/arrive return,
    // and NOT the raw leg row: `updated` above carries `handoffPin`, and this
    // method has no business handing a code out just because it also holds
    // `logistics.operate` (that stays behind `logistics.verify`'s separate
    // reveal). The carrier's own surface (ShippingProviderService.schedule)
    // already goes through `myLeg` -> `providerLegOut`, which never carried
    // the PIN either.
    const fresh = await this.prisma.shipment.findUniqueOrThrow({ where: { id: leg.shipmentId }, include: SHIPMENT_INCLUDE });
    const payload = await this.serialize(fresh, { audience: 'STAFF' });
    await this.noticeEtaChange(fresh, payload.eta);
    return payload;
  }

  /** Complete a leg: verify the handoff, then hand custody to whoever now holds it. */
  async completeLeg(legId: string, input: LegHandoffInput, actor: { userId: string; label?: string }) {
    let released = false;
    let presentedCourierUserId = input.presentedCourierUserId;
    // Fetched unconditionally (TERM-10 needs `arrivedAt` below regardless of
    // whether a presented identity was supplied) rather than only inside the
    // branch that used to hold this same read.
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: { kind: true, assignedDriverProfileId: true, arrivedAt: true, destinationHubId: true },
    });
    if (!leg) throw new NotFoundException('Leg not found.');

    // TERM-10, cheap pre-check — NOT the authoritative one (that stays inside
    // `transition` below). A LINE_HAUL handoff presupposes arrival:
    // `arriveLeg`'s own doc describes the state in between as "reached the
    // far terminal but has not been handed over yet", a deliberate two-step
    // sequence, but `isLegActionable` (completeLeg's other gate) checks only
    // EARLIER legs' status, never this leg's own travel state. Checking here,
    // before the pin, matters for a reason beyond catching the never-departed
    // case itself: without it, a WRONG code against a not-yet-arrived leg
    // answers "that code is not right" while the CORRECT code would reach the
    // in-transaction guard and answer "not arrived yet" — a correct-code
    // oracle (same shape #389 removes) telling an attacker their guess was
    // right hours before the parcel does arrive. `arrivedAt` only ever moves
    // null -> non-null, so this read can only be stale in the FORBIDDING
    // direction (refusing a leg that in fact arrived a moment ago) — never
    // the permissive one — which is why it is safe to check outside the
    // transaction. Do not delete the in-transaction copy as redundant: it is
    // the race-safe, authoritative check; this one exists only so a wrong
    // code and a correct-but-early code get the same answer.
    if (leg.kind === 'LINE_HAUL' && leg.arrivedAt === null) {
      throw new BadRequestException('This line-haul leg has not arrived at its destination terminal yet.');
    }

    if (presentedCourierUserId || input.presentedByAssignedCourier) {
      // TERM-7: a courier-kind leg (FIRST_MILE/LAST_MILE/DIRECT) with no
      // assigned courier at all has nobody who could have presented
      // anything, so a staff submission is refused outright rather than
      // falling through to the LINE_HAUL no-op below. LINE_HAUL itself has
      // no assignee by construction and stays exactly the code-only check
      // it always was.
      //
      // When the client named no one (`presentedByAssignedCourier` only —
      // Oscar's handoff-desk UI, which never learns a driver's user id,
      // BMPL-247), the identity is DERIVED from the leg's own assignment
      // and filled in below. When the client DID name someone, that claim
      // is left exactly as given — never overwritten — so
      // `verifyLegPinOrThrow`'s own `isAssignedCourier` comparison against
      // the true assignee catches a wrong claim through the same failure
      // path as everything else (attempt counter, audit `wrongCourier`,
      // lockout). Silently discarding a wrong claim and substituting the
      // right answer would be a worse outcome than refusing it: the next
      // reader of the schema would see the field and assume it's honoured.
      if (leg.assignedDriverProfileId == null) {
        if (leg.kind !== 'LINE_HAUL') {
          throw new BadRequestException('No courier is assigned to this leg; there is no code to present.');
        }
        presentedCourierUserId = undefined;
      } else if (presentedCourierUserId == null) {
        const profile = await this.prisma.driverProfile.findUniqueOrThrow({ where: { id: leg.assignedDriverProfileId }, select: { userId: true } });
        presentedCourierUserId = profile.userId;
      }
    } else if (leg.kind !== 'LINE_HAUL' && leg.assignedDriverProfileId != null) {
      // SHIP-COLLECTION-FAILED-NONATTEMPT-BURNS-LOCKOUT (god's ruling,
      // option d — touches the rate limiter not at all). Before this, a
      // staff submission on an assigned courier-kind leg that named NEITHER
      // field skipped the whole identity-derivation branch above entirely,
      // so `presentedCourierUserId` stayed undefined and
      // `verifyLegPinOrThrow` fell back to `actor.userId` — the SIGNED-IN
      // STAFF MEMBER, who is never the assigned courier. That mismatch then
      // burned one of the shared PIN counter's five tries exactly like a
      // wrong-code guess, even when the code itself was correct: a clerk who
      // simply forgot to assert an identity could lock out a legitimate
      // recipient/sender through no fault of their own code entry.
      //
      // The fix extends TERM-7's own existing refusal (three lines above —
      // a flag WAS supplied against an unassigned leg) to the case it never
      // routed through that same door: supplying NEITHER flag at all,
      // against a leg that DOES have an assignee. Refused HERE, before
      // `verifyLegPinOrThrow` is ever reached, so no counter is spent on a
      // request that was never a genuine code attempt by anyone. This does
      // NOT reopen BMPL-174: a WRONG claim (a real `presentedCourierUserId`
      // that fails the assignment check) still flows through
      // `verifyLegPinOrThrow` and still burns an attempt exactly as before
      // — only the "nothing was asserted at all" shape is refused earlier.
      //
      // Scoped to `assignedDriverProfileId != null` on purpose: an
      // unassigned courier-kind leg has no entitled party to assert at all
      // (staff may still complete it by code alone — the existing,
      // deliberate "no driver was ever assigned" path this must not
      // break), and LINE_HAUL has no assignee by construction (TERM-7's own
      // words) and stays exactly the code-only check it always was.
      //
      // The courier's own self-submission (ShipmentDriverService.
      // completeHandoff) now always supplies `presentedCourierUserId`
      // explicitly — a genuine identity assertion, since the courier IS the
      // actor there — so this branch can never fire on a real driver call,
      // only on a staff submission that asserted nothing.
      throw new BadRequestException(
        'Say who presented this code before submitting a handoff for this leg: supply presentedCourierUserId or presentedByAssignedCourier.',
      );
    }
    // EDW-P4 (owner requirement, mirroring the pickup side's existing
    // `if (leg.originHub != null) throw` in ShipmentDriverService — "This
    // parcel is held at a terminal. A staff member there must release it to
    // you"): a parcel arriving AT A TERMINAL must be received by terminal
    // staff, never confirmed by the courier themselves. Checked on the
    // physical fact (`destinationHubId != null`), not `leg.kind`, for the
    // same reason the pickup guard does — the hub is what makes the parcel
    // terminal-received, not the route-shape label. A DIRECT or LAST_MILE
    // leg genuinely ending at a customer door has no destinationHubId and is
    // untouched.
    //
    // The signal is "is the person making THIS call the leg's own assigned
    // courier", not "does the presented identity equal the actor" — a staff
    // member can genuinely (if mistakenly) name the WRONG courier, including
    // themselves, and that must still fall through to the ordinary
    // wrong-courier/pin check below (same "not right" message, same counter
    // — BMPL-174) rather than be swallowed by this guard. STAFF legitimately
    // assert a COURIER's identity on that courier's behalf (TERM-5), and
    // that stays allowed since actor (staff) is never the assigned courier.
    // What this refuses is the ONE shape that is never legitimate: the
    // leg's own assigned courier submitting for themselves — exactly what
    // `ShipmentDriverService.completeHandoff` produces (`presentedCourierUserId:
    // dto.presentedCourierUserId ?? actor.userId`) when a courier calls it
    // directly for a leg that ends at a terminal, bypassing staff entirely.
    // `assignedDriverProfileId` is null for every LINE_HAUL leg (no courier
    // exists to bypass), so this is a no-op there regardless of destination.
    if (leg.destinationHubId != null && leg.assignedDriverProfileId != null) {
      const assignedCourier = await this.prisma.driverProfile.findUnique({
        where: { id: leg.assignedDriverProfileId },
        select: { userId: true },
      });
      if (assignedCourier?.userId === actor.userId) {
        throw new BadRequestException('A parcel arriving at a terminal must be received by terminal staff, not confirmed by the courier themselves.');
      }
    }

    // The code is checked BEFORE the transition transaction, in its own write.
    // A failed attempt recorded inside the transaction is rolled back when that
    // transaction throws, so the counter would never climb and the lockout below
    // would be unreachable — the code could be guessed forever.
    await this.verifyLegPinOrThrow(legId, 'handoff', input.pin, actor, presentedCourierUserId);

    const result = await this.transition(legId, actor, async (tx, leg, shipment) => {
      // TERM-10 authoritative guard — see the pre-check above this method's
      // pin verification for why both exist; this is the one that is
      // race-safe, re-reading `arrivedAt` inside the transaction rather than
      // trusting the read taken before the pin check.
      if (leg.kind === 'LINE_HAUL' && leg.arrivedAt === null) {
        throw new BadRequestException('This line-haul leg has not arrived at its destination terminal yet.');
      }
      // Conditional write, NOT an unconditional update by id. `leg.status` is
      // a read taken moments earlier in this same transaction (transition()'s
      // own findUnique) — a concurrent flagException() on this exact leg can
      // commit in between that read and this write, since both start from
      // the same IN_PROGRESS leg and neither's write previously re-asserted
      // it. Before this guard, both unconditional writes could each commit,
      // leaving a leg with status=EXCEPTION but completedAt AND exceptionAt
      // both set (MDF-223). Re-asserting the status this call actually read,
      // inside the write, closes it — same pattern as
      // DriverJobService.confirmPickup / DispatchService.cancel.
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, status: leg.status },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          // Guaranteed non-null for LINE_HAUL by the guard above; every other
          // kind never had an arrive step, so this is just a no-op passthrough.
          arrivedAt: leg.arrivedAt,
          handoffVerifiedAt: new Date(),
          handoffVerificationStatus: 'VERIFIED',
          handoffReceivedByName: input.receivedByName,
          // DISPATCH-6: a courier-kind leg (FIRST_MILE/LAST_MILE/DIRECT) keeps
          // its own driver-app-facing `courierStatus`/`driverQueuePosition`
          // alongside this shipment-side `status` — a staff/terminal handoff
          // (this path) used to leave both untouched, stale at whatever they
          // held a moment before completion (typically ARRIVING), which
          // `ShipmentDispatchService.rankFor`/`DriverService.activeJobCount`/
          // `eligibleDriversForDistrict` then counted as live load forever.
          // Cleared HERE, in the SAME conditional updateMany, not as a
          // follow-up write: the WHERE above re-asserts `leg.status` because a
          // concurrent flagException() can land between the read and this
          // write (MDF-223), and a second write after this one would reopen
          // exactly that window. LINE_HAUL has no assigned courier and
          // nothing to clear.
          ...(leg.kind !== 'LINE_HAUL' ? { courierStatus: 'DELIVERED' as const, driverQueuePosition: null } : {}),
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This leg changed state before the handoff could be recorded — reload and try again.');
      }

      // Who holds it now depends on where this leg ended, not on who was carrying.
      const toHolder: CustodyHolder = leg.destinationHubId ? 'HUB' : 'RECIPIENT';
      await this.appendCustody(tx, shipment.id, leg.id, {
        fromHolder: leg.kind === 'LINE_HAUL' ? 'CARRIER' : 'DRIVER',
        toHolder,
        hubId: leg.destinationHubId,
        actorUserId: actor.userId,
        actorLabel: input.receivedByName,
        latitude: input.latitude,
        longitude: input.longitude,
        verification: 'VERIFIED',
        note: input.note ?? `Handed over to ${input.receivedByName}.`,
      });

      // Release the next leg. THIS is the moment a last-mile courier becomes
      // dispatchable, and not one moment before.
      await this.releaseNext(tx, shipment.id);
      // Offering happens AFTER the transaction commits (see below) — a driver
      // must never be told about a leg whose release could still roll back.
      released = true;
      return { action: 'SHIPMENT_LEG_HANDOFF' as const, note: input.note ?? null };
    });

    // The parcel has physically moved, so a leg that was impossible a moment ago
    // may now be workable. Offering it here — after the commit — is what makes
    // "the last mile becomes dispatchable when the line-haul arrives" true in
    // seconds rather than on the next sweeper tick.
    if (released) await this.offerNewlyReadyCourierLeg(legId);
    return result;
  }

  /** Offer whichever courier leg this shipment has just unlocked, if any. */
  private async offerNewlyReadyCourierLeg(completedLegId: string) {
    const completed = await this.prisma.shipmentLeg.findUnique({
      where: { id: completedLegId },
      select: { shipmentId: true },
    });
    if (!completed) return;
    const next = await this.prisma.shipmentLeg.findFirst({
      where: {
        shipmentId: completed.shipmentId,
        kind: { in: ['FIRST_MILE', 'LAST_MILE'] },
        status: 'READY',
        assignedDriverProfileId: null,
      },
      orderBy: { sequence: 'asc' },
      select: { id: true },
    });
    if (next) await this.dispatch.dispatchLeg(next.id);
  }

  /**
   * Prove the handoff before anything moves.
   *
   * The PIN is held by whoever RECEIVES the parcel, so the person handing it over
   * has to produce it. Same shape as the delivery PIN that already works, and the
   * same lockout after repeated failures — a code that can be guessed forever is
   * not a verification.
   *
   * A code is necessary but is not sufficient. When a leg has an assigned
   * courier (`assignedDriverProfileId` — FIRST_MILE, LAST_MILE, DIRECT), only
   * the CURRENTLY assigned driver may complete it, even with the right code:
   * a code overheard, read off a screen or otherwise learned by someone else
   * with handoff-completing access must not let them stand in for the courier.
   * Reassignment already updates `assignedDriverProfileId`, so checking the
   * live column (not who was assigned when the PIN was minted) is what makes a
   * legitimate reassignment work for the newly assigned driver with no special
   * case. A leg with no assigned courier — terminal-to-terminal movement inside
   * a carrier's own operated leg (`LINE_HAUL`) — DOES still reach this method:
   * `ShippingProviderLegsController` exposes depart/arrive only (handoff is
   * deliberately left to the receiving desk's `logistics.operate` route, the
   * same one courier legs use), so a `LINE_HAUL` leg's handoff is completed
   * right here too. It has nothing to check by construction, not by never
   * arriving: `assignedDriverProfileId` is only ever set for a driver-carried
   * leg (FIRST_MILE/LAST_MILE/DIRECT), so it stays null for every LINE_HAUL leg
   * regardless of who completes the handoff, and the check above is correctly
   * a no-op for it — the same code-only proof the receiving desk always did.
   *
   * The wrong-courier and wrong-code cases are folded into ONE failure path on
   * purpose: same message shape, same shared attempt counter. Telling the two
   * apart from the outside — "the code would have worked" vs "you're not the
   * courier" — is exactly the leak the fix exists to close, and a separate,
   * uncounted wrong-courier path would let anyone with the code (right or
   * wrong) probe for who the assigned courier is without ever touching the
   * lockout.
   *
   * GENERALIZED (SHIPPING-E2E) to also verify the PICKUP code at the start of
   * a leg — same shape, same lockout, same shared DELIVERY_PIN_MAX_ATTEMPTS
   * threshold, one method instead of two, mirroring driver-jobs.service.ts's
   * own kind-parameterized verifyPinOrThrow for marketplace pickup/delivery.
   *
   * Does NOT decide whether a pin is required for this call — that is the
   * caller's job (completeLeg always requires one; confirmPickup only calls
   * this at all when the leg actually enforces a pickup code — see
   * ShipmentDriverService.confirmPickup). This method's only job, given that
   * a check IS happening, is: is there a pin, does it match, count the
   * failure, lock out at the shared threshold.
   *
   * TERM-5: `presentedCourierUserId` decouples "who is assigned" from "who
   * is signed in." Every pre-existing caller (the courier's own
   * completeHandoff/confirmPickup) omits it, so `isAssignedCourier` falls
   * back to `actor.userId` exactly as before this param existed. The two
   * staff-submitted callers (completeLeg's admin/terminal routes,
   * staffReleaseToCourier) are never themselves the courier — the whole
   * point of the reversal is that the courier presents a code only THEY
   * could have self-revealed, and staff submit it on their behalf.
   * Checking the PRESENTED identity against assignedDriverProfileId,
   * instead of the submitting actor's, is what makes that submission
   * meaningful rather than just "staff knows a code."
   *
   * TERM-7: the two staff callers now derive `presentedCourierUserId`
   * themselves, server-side, from the leg's own `assignedDriverProfileId`
   * — but only to FILL IN an absent value (Oscar's handoff-desk UI, which
   * never learns a driver's user id). A client-supplied value is left
   * exactly as given and still flows through unchanged into this method's
   * own comparison below, so a wrong claim is refused here exactly as it
   * always was — the derivation adds a case, it doesn't remove the check.
   */
  private async verifyLegPinOrThrow(
    legId: string,
    kind: 'pickup' | 'handoff',
    pin: string | undefined,
    actor: { userId: string },
    presentedCourierUserId?: string,
  ) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        shipmentId: true,
        status: true,
        assignedDriverProfileId: true,
        pickupPin: true,
        pickupPinAttempts: true,
        handoffPin: true,
        handoffPinAttempts: true,
      },
    });
    if (!leg) throw new NotFoundException('Leg not found.');

    const label = kind === 'pickup' ? 'collection' : 'handoff';
    const storedPin = kind === 'pickup' ? leg.pickupPin : leg.handoffPin;
    const attempts = kind === 'pickup' ? leg.pickupPinAttempts : leg.handoffPinAttempts;

    // Checked BEFORE the status guard, not after: MDF-96's lockout now moves
    // leg.status to EXCEPTION on the attempt that exhausts the counter (see
    // below), so a leg caught by THIS check is no longer in its expected
    // status by the time anyone tries again. Ordering it first keeps the
    // specific, correct "locked, an administrator must verify" answer for
    // every later attempt, rather than letting a generic status message mask
    // it.
    if (attempts >= DELIVERY_PIN_MAX_ATTEMPTS) {
      throw new ForbiddenException(`Too many incorrect codes. An administrator has to confirm this ${label}.`);
    }
    if (kind === 'handoff' && leg.status !== 'IN_PROGRESS') {
      // TERM-HANDOFF-STATE-COPY: the guard, its ordering (before the code
      // check, so a duplicate handoff is genuinely refused rather than
      // merely never reached) and every status it catches are unchanged —
      // only the wording. COMPLETED is "already handed over", not "has not
      // started"; collapsing both ends of the range into one sentence told
      // a clerk who handed off twice the opposite of what actually
      // happened, with no way to tell why the second attempt failed.
      if (leg.status === 'COMPLETED') {
        throw new BadRequestException('That leg has already been handed off, so there is nothing to hand over.');
      }
      throw new BadRequestException('That leg has not started, so there is nothing to hand over.');
    }
    // Pickup's equivalent readiness check is deliberately looser than
    // handoff's exact IN_PROGRESS: ShipmentDriverService.confirmPickup
    // already ran assertAction/isLegActionable/assertNotException and its
    // own conditional updateMany before ever reaching this call, so this is
    // a defensive backstop against the same race window handoff's own check
    // closes (a concurrent flagException landing between those checks and
    // this one) — not the primary gate. COMPLETED/CANCELLED are the only
    // terminal statuses; anything else is a status confirmPickup's own
    // checks have already made sense of.
    if (kind === 'pickup' && (leg.status === 'COMPLETED' || leg.status === 'CANCELLED')) {
      throw new BadRequestException('This leg is already finished, so there is nothing to collect.');
    }
    if (!pin) {
      // Reachable only for 'pickup' — legHandoffSchema requires `pin`, so a
      // handoff call can never reach this with it undefined.
      throw new BadRequestException(`Enter the ${label} code.`);
    }

    const courierIdentityUserId = presentedCourierUserId ?? actor.userId;
    const isAssignedCourier =
      leg.assignedDriverProfileId == null ||
      (await this.prisma.driverProfile.findUnique({ where: { userId: courierIdentityUserId }, select: { id: true } }))
        ?.id === leg.assignedDriverProfileId;
    const codeMatches = !!storedPin && timingSafeEqualStr(pin, storedPin);

    if (!isAssignedCourier || !codeMatches) {
      const attemptsField = kind === 'pickup' ? 'pickupPinAttempts' : 'handoffPinAttempts';
      await this.prisma.shipmentLeg.update({ where: { id: leg.id }, data: { [attemptsField]: { increment: 1 } } });
      await this.audit.record({
        // Reuses the existing handoff action for both kinds rather than
        // adding a new AuditAction enum value (a second migration this
        // batch was not scoped for) — `kind` in the payload disambiguates.
        action: 'SHIPMENT_LEG_HANDOFF_PIN_FAILED',
        actorId: actor.userId,
        newValue: {
          legId: leg.id,
          shipmentId: leg.shipmentId,
          kind,
          wrongCourier: !isAssignedCourier,
          ...(presentedCourierUserId ? { presentedCourierUserId } : {}),
        },
      });
      const left = DELIVERY_PIN_MAX_ATTEMPTS - attempts - 1;
      if (left <= 0) {
        // MDF-96 parity fix: marketplace delivery already auto-notifies admins
        // the instant ITS OWN PIN counter locks (driver-jobs.service.ts,
        // ADMIN_FAILED_DELIVERY) — shipping's identical five-attempt cap had
        // no second half at all, so a locked-out leg was invisible unless
        // someone went looking. Reuses flagException exactly as a staff-flagged
        // exception would (same transition, same notifyAdmins/notifyUsers), with
        // the actor attributed to the SYSTEM (userId: null) since no person
        // caused this.
        await this.flagException(
          leg.id,
          { reason: `The ${label} code was entered incorrectly ${DELIVERY_PIN_MAX_ATTEMPTS} times and is now locked. Staff must verify this ${label} manually.` },
          { userId: null, label: `System — ${label} code locked` },
        );
      }
      throw new BadRequestException(
        left > 0
          ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`
          : 'That code is not right, and that was the last try.',
      );
    }
  }

  /**
   * Public entry for ShipmentDriverService.confirmPickup — same method, see
   * above. `presentedCourierUserId` is for staffReleaseToCourier's own
   * call (the LAST_MILE hub-pickup case); confirmPickup's own self-submit
   * call never passes it.
   */
  async verifyPickupPin(legId: string, pin: string | undefined, actor: { userId: string }, presentedCourierUserId?: string) {
    return this.verifyLegPinOrThrow(legId, 'pickup', pin, actor, presentedCourierUserId);
  }

  /**
   * Something went wrong on a leg. The shipment stops and a human is told —
   * and, per owner Ruling 1, that human is not staff alone.
   *
   * `transition()`'s own epilogue already notifies the SENDER
   * (`customerUserId`) for every leg transition, exception included — see
   * `notifyCustomer`. What it does not reach is the RECIPIENT, which Ruling
   * 1 requires for exactly this moment: a hold begins, and whoever is
   * waiting on the other end deserves to know too, not just whoever paid.
   * This is the one channel this codebase has to reach them: a genuinely
   * linked account (`recipientUserId`). An unclaimed recipient has no
   * account to notify through yet — a real, honest limit, not a decision to
   * invent an SMS/email channel around it.
   *
   * Hold itself needed no new state machine (research confirmed this before
   * writing any code): `isLegActionable` already halts the whole shipment's
   * progression the instant any leg reads EXCEPTION, regardless of whether
   * that leg was PENDING or IN_PROGRESS when it was flagged — the custody
   * trail (who last received a parcel, `CustodyEvent`) already answers "what
   * can a hold do" for each case: a PENDING leg's custody already sits at
   * SENDER/HUB (nothing moving — EXCEPTION alone is a complete hold), an
   * IN_PROGRESS leg's custody sits at DRIVER/CARRIER (custody is append-only
   * and real, so a hold cannot teleport the parcel to a hub; it only
   * actually lands at one once that leg's own arrive/handoff writes the next
   * custody row). `flagException` already is the hold primitive.
   */
  async flagException(legId: string, input: LegExceptionInput, actor: { userId: string | null; label?: string }) {
    const result = await this.transition(legId, actor, async (tx, leg, shipment) => {
      // Conditional write, NOT an unconditional update by id — same race and
      // same fix as completeLeg() above (MDF-223): re-assert the status this
      // call actually read (whatever it was — flagException is legal from
      // several non-terminal statuses, not just IN_PROGRESS), inside the
      // write, so a concurrent completeLeg() on the same leg cannot silently
      // lose or be lost.
      // SHIP-S1: `status` above is the SHIPMENT's view and already blocks
      // every forward transition the instant it reads EXCEPTION — but
      // `courierStatus` is the DRIVER'S view, and nothing wrote it, so a
      // driver's own screen kept showing whatever it held before (ASSIGNED,
      // IN_TRANSIT, ...) with no sign anything was wrong. Record-and-restore,
      // not recompute: the value this leg held is saved here so resolve's
      // RESUME can put it back exactly rather than guess one.
      //
      // Left untouched for two shapes, deliberately, not merely "whenever
      // there happens to be nothing interesting to save":
      //  - LINE_HAUL, carrier- not driver-operated, has no `courierStatus`
      //    to begin with (always null).
      //  - `ASSIGNED` — a still-outstanding, not-yet-accepted offer. DECLINE
      //    is legal ONLY from ASSIGNED (`DELIVERY_ACTIONS`), and declining an
      //    offer is deliberately NOT blocked by an open exception (giving a
      //    job back is not forward progression — see
      //    ShipmentDriverService.decline's own test). Overwriting ASSIGNED
      //    to EXCEPTION here would silently revoke that still-legal decline,
      //    which is a real behaviour regression, not a display improvement.
      //    A driver who has not yet committed to the job is not the "driver
      //    blind to an exception on their own leg" this card is about.
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, status: leg.status },
        data: {
          status: 'EXCEPTION',
          exceptionAt: new Date(),
          exceptionReason: input.reason,
          ...(leg.courierStatus != null && leg.courierStatus !== 'ASSIGNED'
            ? { courierStatus: 'EXCEPTION', courierStatusBeforeException: leg.courierStatus }
            : {}),
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This leg changed state before the exception could be recorded — reload and try again.');
      }
      await tx.shipment.update({ where: { id: shipment.id }, data: { exceptionAt: new Date(), exceptionReason: input.reason } });
      await this.notifications.notifyAdmins(
        'logistics.read',
        {
          type: 'SECURITY',
          category: 'ADMIN_ALERT',
          event: 'SHIPMENT_EXCEPTION',
          title: `Shipment ${shipment.reference} needs attention`,
          body: input.reason,
          data: { shipmentId: shipment.id, reference: shipment.reference, legId: leg.id },
        },
        tx,
      );
      return { action: 'SHIPMENT_LEG_EXCEPTION' as const, note: input.reason };
    });

    const withRecipient = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: { shipment: { select: { id: true, reference: true, recipientUserId: true } } },
    });
    if (withRecipient?.shipment.recipientUserId) {
      await this.notifications.notifyUsers([withRecipient.shipment.recipientUserId], {
        type: 'MARKETPLACE',
        category: 'DELIVERY',
        event: 'SHIPMENT_STATUS',
        title: `Shipment ${withRecipient.shipment.reference}`,
        body: SHIPMENT_STATUS_LABELS.EXCEPTION,
        data: { shipmentId: withRecipient.shipment.id, reference: withRecipient.shipment.reference, status: 'EXCEPTION' },
      });
    }
    return result;
  }

  /**
   * The way back out of an exception (delivery-lifecycle gap #4: EXCEPTION was
   * one-way, and the only exit was cancelling the whole shipment).
   *
   * Deliberately NOT routed through `transition()`: that helper's first rule is
   * `isLegActionable`, which refuses EXCEPTION legs — the very state this
   * method exists to leave. Everything else transition() guarantees (one
   * transaction, conditional write, status recomputation, an audit row) is
   * reproduced here by hand.
   *
   * Two resolutions, both restoring states the lifecycle already defines:
   *
   *  RESUME — the problem was dealt with where the parcel stands and the same
   *  actors continue. `startedAt` decides what "back" means: a leg that had
   *  started goes back to IN_PROGRESS, one that had not goes back to READY
   *  (an EXCEPTION leg was actionable when it was flagged, so READY is the
   *  only other state it can have come from). Custody is untouched — nothing
   *  moved, so there is nothing to record.
   *
   *  RELEASE_DRIVER — the assigned driver cannot do the job, so the leg goes
   *  back to the dispatch pool. Only legal while the parcel has NOT moved
   *  (`startedAt`/`pickedUpAt` both null): once a driver is carrying the
   *  parcel, releasing them is not a state edit — where the parcel physically
   *  goes, who pays for the interrupted run and what the customer is owed are
   *  policy decisions nobody has written, and inventing them here is exactly
   *  what the fare-gate rule forbids. Mid-carry, the outs are RESUME or a
   *  staff cancellation.
   */
  async resolveException(legId: string, input: ResolveLegExceptionInput, actor: { userId: string }) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const leg = await tx.shipmentLeg.findUnique({
        where: { id: legId },
        include: {
          shipment: {
            select: {
              id: true,
              reference: true,
              service: true,
              customerUserId: true,
              recipientUserId: true,
              destinationEmail: true,
              recipientToken: true,
              cancelledAt: true,
              returnShipment: { select: { reference: true } },
              rerouteShipment: { select: { reference: true } },
            },
          },
        },
      });
      if (!leg) throw new NotFoundException('Leg not found.');
      if (leg.status !== 'EXCEPTION') {
        throw new BadRequestException('This leg is not in exception, so there is nothing to resolve.');
      }
      if (leg.shipment.cancelledAt) {
        throw new BadRequestException('That shipment was cancelled; a cancelled journey is not resumed.');
      }
      // BMPL-356/343: once a return or reroute has been booked and charged,
      // the original attempt's fate is settled — resuming it here would
      // contradict a transport service the customer has already paid for.
      if (leg.shipment.returnShipment) {
        throw new BadRequestException(`This shipment was already returned (${leg.shipment.returnShipment.reference}); the original attempt cannot be resumed.`);
      }
      if (leg.shipment.rerouteShipment) {
        throw new BadRequestException(`This shipment was already rerouted (${leg.shipment.rerouteShipment.reference}); the original attempt cannot be resumed.`);
      }

      let restored: LegStatus;
      let releasedDriverProfileId: string | null = null;
      // MDF-2: a leg EXCEPTION-ed by a PIN locking out (`verifyLegPinOrThrow`,
      // either counter reaching DELIVERY_PIN_MAX_ATTEMPTS) is not actually
      // un-stuck by RESUME alone — that guard reads the attempt counter, not
      // status, and would refuse the very next try with the same "too many
      // incorrect codes" error forever. Clearing the counter here, only when
      // it is actually maxed, restores exactly the budget a never-flagged leg
      // has. The PIN itself is untouched (no reason to believe it is wrong —
      // it is the thing the other party was told; the attempts were the
      // problem), and every other exception cause (a flat tyre, a diverted
      // flight, a self-reported failed delivery) leaves both counters exactly
      // as RESUME always has. Handoff and pickup are independent — clearing
      // one never touches the other.
      const handoffPinWasLocked = leg.handoffPinAttempts >= DELIVERY_PIN_MAX_ATTEMPTS;
      const pickupPinWasLocked = leg.pickupPinAttempts >= DELIVERY_PIN_MAX_ATTEMPTS;

      if (input.resolution === 'RESUME') {
        restored = leg.startedAt ? 'IN_PROGRESS' : 'READY';
        // Conditional, not an update by id: two operators can both be looking
        // at the same exception, and exactly one resolution may land.
        const claimed = await tx.shipmentLeg.updateMany({
          where: { id: leg.id, status: 'EXCEPTION' },
          data: {
            status: restored,
            exceptionAt: null,
            exceptionReason: null,
            // SHIP-S1: RESTORE, never recompute — and only touch courierStatus
            // at all when flagException actually saved something. A null
            // courierStatusBeforeException means either LINE_HAUL (no
            // courierStatus ever existed) or the leg was still an outstanding
            // ASSIGNED offer when flagged (flagException deliberately left
            // it alone — see that method's own comment); writing `null` over
            // courierStatus unconditionally here would wrongly erase a real,
            // never-touched ASSIGNED value. When something WAS saved, putting
            // back anything else (e.g. a freshly-derived "ASSIGNED") risks
            // reviving the leg at a stage earlier than the driver was really
            // at — a worse contradiction than the one this card closes.
            ...(leg.courierStatusBeforeException != null
              ? { courierStatus: leg.courierStatusBeforeException, courierStatusBeforeException: null }
              : {}),
            ...(handoffPinWasLocked ? { handoffPinAttempts: 0 } : {}),
            ...(pickupPinWasLocked ? { pickupPinAttempts: 0 } : {}),
          },
        });
        if (claimed.count === 0) throw new BadRequestException('This exception was already resolved by someone else.');
      } else {
        // RELEASE_DRIVER
        if (leg.kind === 'LINE_HAUL') {
          throw new BadRequestException('A transport leg is operated by a carrier, not a driver — there is no driver to release.');
        }
        if (!leg.assignedDriverProfileId) {
          throw new BadRequestException('No driver holds this leg. Resolve it with "resume" instead.');
        }
        // THE policy line. A parcel in a driver's hands cannot be "released"
        // by clearing columns — custody is append-only and real. What should
        // happen to a parcel stranded mid-carry is an owner decision that does
        // not exist yet; until it does, this fails closed.
        //
        // MDF-2: this guard is also the only reason RESUME alone is a
        // sufficient fix for a PIN-locked leg — pickedUpAt is set before
        // handoffPinAttempts can ever increment (see verifyLegPinOrThrow's own
        // call chain), so a PIN-locked leg can never reach RELEASE_DRIVER's
        // counter-clearing code below today. If this guard is ever relaxed to
        // allow releasing a mid-carry parcel, the RELEASE_DRIVER branch must
        // also reset handoffPinAttempts when it is maxed, exactly as RESUME
        // does above — otherwise the next driver inherits a dead PIN and the
        // trap this fix closed reopens through this branch instead.
        if (leg.startedAt != null || leg.pickedUpAt != null) {
          throw new BadRequestException(
            'This driver has already collected the parcel, so they cannot be released here. Resume the leg, or cancel the shipment through support.',
          );
        }
        restored = 'READY';
        releasedDriverProfileId = leg.assignedDriverProfileId;
        const claimed = await tx.shipmentLeg.updateMany({
          where: { id: leg.id, status: 'EXCEPTION' },
          data: {
            status: 'READY',
            exceptionAt: null,
            exceptionReason: null,
            // Back to the pool, exactly as cancel() clears the courier half —
            // except the destination is dispatchable, not terminal. This is a
            // deliberate NEW status, not a restore — the driver who held it
            // is being released, so there is nothing to put back the leg to.
            // The saved pre-exception value is now moot either way; cleared
            // so it cannot linger and describe a driver who no longer holds
            // this leg.
            courierStatus: 'PENDING_ASSIGNMENT',
            courierStatusBeforeException: null,
            assignedDriverProfileId: null,
            assignedVehicleId: null,
            offerExpiresAt: null,
            driverQueuePosition: null,
            acceptedAt: null,
            declinedAt: null,
            declineReason: null,
          },
        });
        if (claimed.count === 0) throw new BadRequestException('This exception was already resolved by someone else.');
        // History closes with the assignment; the audit row below says why.
        // (declineReason stays empty — a release is not a decline.)
        await tx.shipmentLegOffer.updateMany({
          where: { shipmentLegId: leg.id, status: { in: ['ACTIVE', 'ACCEPTED'] } },
          data: { status: 'CANCELLED', endedAt: new Date() },
        });
      }

      // The shipment-level flag mirrors the legs: clear it only when no leg is
      // still exceptional. (The lifecycle can only produce one EXCEPTION leg at
      // a time, but this reads the truth rather than assuming it.)
      const stillExceptional = await tx.shipmentLeg.count({
        where: { shipmentId: leg.shipmentId, status: 'EXCEPTION' },
      });
      if (stillExceptional === 0) {
        await tx.shipment.update({
          where: { id: leg.shipmentId },
          data: { exceptionAt: null, exceptionReason: null },
        });
      }

      const status = await this.recompute(tx, leg.shipmentId);
      await this.audit.record(
        {
          action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED',
          actorId: actor.userId,
          reason: input.note,
          newValue: {
            legId: leg.id,
            shipmentId: leg.shipmentId,
            reference: leg.shipment.reference,
            resolution: input.resolution,
            restoredStatus: restored,
            releasedDriverProfileId,
            handoffPinAttemptsReset: input.resolution === 'RESUME' && handoffPinWasLocked,
            pickupPinAttemptsReset: input.resolution === 'RESUME' && pickupPinWasLocked,
          },
        },
        tx,
      );
      return {
        shipmentId: leg.shipmentId,
        customerUserId: leg.shipment.customerUserId,
        recipientUserId: leg.shipment.recipientUserId,
        destinationEmail: leg.shipment.destinationEmail,
        recipientToken: leg.shipment.recipientToken,
        reference: leg.shipment.reference,
        service: leg.shipment.service,
        status,
        restored,
        releasedDriverProfileId,
        legKind: leg.kind,
      };
    });

    // Everything after the commit, so nothing below can announce a resolution
    // that rolled back — the same ordering completeLeg uses for its dispatch.
    await this.notifyCustomer(outcome);
    // MDF-709: a RESUME resolution can land the shipment straight on
    // AWAITING_COLLECTION (the exception was on what turns out to be the
    // final hub-ending leg) — same "notifyCustomer goes to the sender only"
    // gap transition() below has, so this call site needs the same fix.
    await this.notifyRecipientCollectionReady(outcome);

    if (outcome.releasedDriverProfileId) {
      const profile = await this.prisma.driverProfile.findUnique({
        where: { id: outcome.releasedDriverProfileId },
        select: { userId: true },
      });
      if (profile) {
        await this.notifications.notifyUsers([profile.userId], {
          type: 'MARKETPLACE',
          category: 'DELIVERY',
          event: 'SHIPMENT_LEG_CANCELLED',
          title: 'Job cancelled',
          body: `Shipment ${outcome.reference}: the job has been removed from your queue.`,
          data: { shipmentId: outcome.shipmentId },
        });
      }
    }

    // A READY courier leg with nobody on it is dispatchable again — offer it
    // now rather than waiting for the sweeper. dispatchLeg re-reads state and
    // re-checks payment, sequence and the simulation boundary itself, and
    // no-ops when automatic dispatch is off (manual assignment then takes over,
    // as everywhere else).
    if (outcome.restored === 'READY' && outcome.legKind !== 'LINE_HAUL') {
      const fresh = await this.prisma.shipmentLeg.findUnique({
        where: { id: legId },
        select: { assignedDriverProfileId: true },
      });
      if (fresh && fresh.assignedDriverProfileId === null) await this.dispatch.dispatchLeg(legId);
    }

    const shipment = await this.prisma.shipment.findUniqueOrThrow({ where: { id: outcome.shipmentId }, include: SHIPMENT_INCLUDE });
    return this.serialize(shipment, { audience: 'STAFF' });
  }

  /**
   * MDF-1074 design note (god, 2026-11-23): named and kept separate from
   * `recoverStrandedLeg`'s own body on purpose. A second "stranded, no
   * workflow out" shape is already on the floor — a cancelled shipment
   * whose last custody event still sits at the terminal, so the terminal
   * physically holds a parcel nobody's screen says what to do with — and it
   * should be addable here as one more OR branch, without reopening the
   * recovery action itself. Not built now; MDF-1074 stays scoped to the
   * return/reroute shape it was carded for.
   *
   * True exactly when this leg's EXCEPTION can never be worked forward by
   * anyone, for a reason that is NOT the driver's own next move — i.e. the
   * leg is a genuine dead end, not merely an open exception still awaiting
   * ordinary resolution via `resolveException`.
   */
  private isStrandedDeadEnd(leg: { status: LegStatus }, shipment: { status: ShipmentStatus }): boolean {
    return leg.status === 'EXCEPTION' && (shipment.status === 'RETURNED' || shipment.status === 'REROUTED');
  }

  /**
   * MDF-1074: the one way out of a leg stranded because its OWN shipment was
   * already resolved another way (RETURNED/REROUTED) while this leg itself
   * still reads EXCEPTION and may still hold a driver assignment nothing
   * will ever dispatch again. `resolveException` above already, correctly,
   * refuses BOTH its resolutions the instant a return/reroute exists (the
   * original attempt is over — resuming or re-queuing it would contradict a
   * transport service the customer has already paid for via the new
   * shipment) — so this is the dead end that leaves, deliberately separate
   * rather than a third resolution on that method.
   *
   * `status`/`exceptionAt`/`exceptionReason` are NEVER touched here — the
   * owner's explicit instruction, and the same shape
   * shipment-return-to-sender.integration.spec.ts already asserts for the
   * original leg: it stays the honest historical record of what actually
   * happened, never an edit target. Only the driver-assignment columns move.
   *
   * IDEMPOTENT: `strandedRecoveredAt` (not any of the columns it clears,
   * which can legitimately already be null for an unrelated reason — no
   * driver was ever assigned before the flag) is the one signal that a prior
   * call, or a concurrent one that won the race on the conditional write
   * below, already did this. A repeat returns the same success and writes
   * nothing a second time: no second audit row, no second custody event —
   * and, not that this method ever touches money, no settlement.
   */
  async recoverStrandedLeg(legId: string, input: RecoverStrandedLegInput, actor: { userId: string }) {
    return this.prisma.$transaction(async (tx) => {
      const leg = await tx.shipmentLeg.findUnique({
        where: { id: legId },
        include: { shipment: { select: { reference: true, status: true } } },
      });
      if (!leg) throw new NotFoundException('Leg not found.');
      if (!this.isStrandedDeadEnd(leg, leg.shipment)) {
        if (leg.status !== 'EXCEPTION') {
          throw new BadRequestException('This leg is not in exception, so there is nothing to recover.');
        }
        throw new BadRequestException(
          'This shipment has not been resolved another way yet (returned or rerouted) — use resolve-exception instead.',
        );
      }

      if (leg.strandedRecoveredAt != null) {
        return { legId: leg.id, shipmentId: leg.shipmentId, reference: leg.shipment.reference, releasedDriverProfileId: null as string | null, alreadyRecovered: true };
      }

      const releasedDriverProfileId = leg.assignedDriverProfileId;
      const claimed = await tx.shipmentLeg.updateMany({
        where: { id: leg.id, strandedRecoveredAt: null },
        data: {
          strandedRecoveredAt: new Date(),
          assignedDriverProfileId: null,
          assignedVehicleId: null,
          courierStatus: null,
          courierStatusBeforeException: null,
          offerExpiresAt: null,
          driverQueuePosition: null,
          acceptedAt: null,
        },
      });
      if (claimed.count === 0) {
        // A concurrent call won the race between the read above and this
        // write — the driver has, in fact, already been released, by
        // whichever call got there first. Same outcome, not a conflict.
        return { legId: leg.id, shipmentId: leg.shipmentId, reference: leg.shipment.reference, releasedDriverProfileId: null as string | null, alreadyRecovered: true };
      }

      if (releasedDriverProfileId) {
        await tx.shipmentLegOffer.updateMany({
          where: { shipmentLegId: leg.id, status: { in: ['ACTIVE', 'ACCEPTED'] } },
          data: { status: 'CANCELLED', endedAt: new Date() },
        });
      }

      // Append-only custody closing marker. Nothing physically moved, so
      // fromHolder/toHolder repeat the last real holder on file — this
      // record is the administrative closure of a dead leg, never a
      // transfer, which `verification: 'OVERRIDDEN'` says plainly rather
      // than claiming a verified handoff that never happened.
      const lastCustody = await tx.custodyEvent.findFirst({
        where: { shipmentId: leg.shipmentId },
        orderBy: { occurredAt: 'desc' },
        select: { toHolder: true },
      });
      const holder: CustodyHolder = lastCustody?.toHolder ?? 'SENDER';
      await tx.custodyEvent.create({
        data: {
          shipmentId: leg.shipmentId,
          shipmentLegId: leg.id,
          fromHolder: holder,
          toHolder: holder,
          actorUserId: actor.userId,
          verification: 'OVERRIDDEN',
          note: `Stranded leg administratively closed: shipment ${leg.shipment.reference} was already resolved via ${leg.shipment.status}.`,
        },
      });

      await this.audit.record(
        {
          action: 'SHIPMENT_LEG_STRANDED_RECOVERED',
          actorId: actor.userId,
          reason: input.note,
          newValue: {
            legId: leg.id,
            shipmentId: leg.shipmentId,
            reference: leg.shipment.reference,
            resolvedVia: leg.shipment.status,
            releasedDriverProfileId,
          },
        },
        tx,
      );

      return { legId: leg.id, shipmentId: leg.shipmentId, reference: leg.shipment.reference, releasedDriverProfileId, alreadyRecovered: false };
    });
  }

  /**
   * Swaps origin and destination (and, with them, which end is a door and
   * which is a terminal — see `REVERSED_SERVICE`) to describe the return
   * trip: FROM wherever the parcel actually sits (the original destination —
   * true for LAST_MILE/DIRECT, the only kinds a return applies to, since by
   * the time either can be EXCEPTION every earlier leg has already
   * completed) BACK TO the original sender. `payWithWallet: true` — a return
   * is never booked unpaid; see `returnToSender`'s own "never invented,
   * never silent" comment for why that charge is always real.
   */
  private reversedReturnInput(shipment: ReturnableShipment): CreateShipmentInput {
    return {
      service: REVERSED_SERVICE[shipment.service],
      origin: {
        hubId: shipment.destinationHubId ?? undefined,
        name: shipment.destinationName ?? undefined,
        phone: shipment.destinationPhone ?? undefined,
        email: shipment.destinationEmail ?? undefined,
        company: shipment.destinationCompany ?? undefined,
        address: shipment.destinationAddress ?? undefined,
        address2: shipment.destinationAddress2 ?? undefined,
        city: shipment.destinationCity ?? undefined,
        district: shipment.destinationDistrict ?? undefined,
        latitude: shipment.destinationLatitude ?? undefined,
        longitude: shipment.destinationLongitude ?? undefined,
        instructions: shipment.destinationInstructions ?? undefined,
        landmark: shipment.destinationLandmark ?? undefined,
      },
      destination: {
        hubId: shipment.originHubId ?? undefined,
        name: shipment.originName ?? undefined,
        phone: shipment.originPhone ?? undefined,
        email: shipment.originEmail ?? undefined,
        company: shipment.originCompany ?? undefined,
        address: shipment.originAddress ?? undefined,
        address2: shipment.originAddress2 ?? undefined,
        city: shipment.originCity ?? undefined,
        district: shipment.originDistrict ?? undefined,
        latitude: shipment.originLatitude ?? undefined,
        longitude: shipment.originLongitude ?? undefined,
        instructions: shipment.originInstructions ?? undefined,
        landmark: shipment.originLandmark ?? undefined,
      },
      preferredMode: shipment.preferredMode ?? undefined,
      weightGrams: shipment.weightGrams ?? undefined,
      pieces: shipment.pieces,
      description: shipment.description ? `Return to sender: ${shipment.description}` : 'Return to sender',
      payWithWallet: true,
    };
  }

  /**
   * A leg eligible for return-to-sender, or a thrown reason why not — the one
   * gate both `previewReturn` (read-only) and `returnToSender` (the charge)
   * share, so "what may be returned" cannot drift between asking the price
   * and paying it.
   *
   * Deliberately does NOT refuse a FIRST_MILE/LINE_HAUL exception here — that
   * is not "you are asking the wrong question" the way an un-exceptional leg
   * or a marketplace shipment is. See `MID_CARRY_RETURN_MESSAGE` and each
   * caller's own handling of `RETURNABLE_LEG_KINDS` for why it gets a
   * different, non-throwing shape instead (god's review, BMPL-183/343: a
   * flat refusal here would leave ops with no record at all for a parcel
   * genuinely stuck mid-journey).
   */
  private async loadReturnableLeg(legId: string) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: { id: true, kind: true, status: true, shipment: { select: RETURN_SHIPMENT_SELECT } },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.status !== 'EXCEPTION') {
      throw new BadRequestException('This leg is not in exception, so there is nothing to return.');
    }
    // The scope fence (owner ruling): non-vendor courier shipments only. A
    // marketplace order's return is a Marketplace/VendorOrder concern with
    // its own policy, never this path — vendorOrderId is exactly what
    // distinguishes the two at the data-model level (see its own field
    // comment on the Shipment model).
    if (leg.shipment.vendorOrderId != null) {
      throw new BadRequestException('A marketplace order is returned through the marketplace, not here.');
    }
    return leg;
  }

  /**
   * Shows what a return would cost, WITHOUT moving anything — same rule the
   * schema states for `quote()` itself ("asking the price must never move
   * money"). Zero new pricing logic: the reversed trip is priced by the same
   * `quote()` every other shipment is, so an unconfigured reverse lane comes
   * back exactly as any other unpriced route does (`available: false` and a
   * reason), never a guess.
   *
   * A FIRST_MILE/LINE_HAUL exception never reaches `quote()` at all here —
   * `reversedReturnInput` swaps the SHIPMENT's own origin and destination,
   * which prices a full-journey return. For a parcel still mid-carry that is
   * the WRONG movement, not merely an unpriced one, and a "successful" quote
   * against it would silently overcharge. The same shaped "no price" reply
   * `quote()` itself would give is returned instead, without ever computing
   * one, so a caller cannot mistake "no lane configured" for "this number is
   * safe to book."
   */
  async previewReturn(legId: string) {
    const leg = await this.loadReturnableLeg(legId);
    if (!RETURNABLE_LEG_KINDS.includes(leg.kind)) {
      return { available: false as const, reason: 'MID_CARRY' as const, message: MID_CARRY_RETURN_MESSAGE };
    }
    return this.quote(this.reversedReturnInput(leg.shipment), { isTest: leg.shipment.isTest });
  }

  /**
   * The confirmation step — and the only one of the two that may cost
   * anything, which is why it is a separate action gated on `logistics.manage`
   * rather than a third `resolveLegExceptionSchema` resolution (owner Ruling
   * 2: a shipment action that creates a customer charge needs the stricter
   * permission; RESUME/RELEASE_DRIVER create none).
   *
   * THE NAMED RULE (owner ruling, BMPL-183/343): a return after custody is a
   * NEW transport service, priced with BML's normal configured pricing for
   * that return movement — calculated, shown, explicitly confirmed, then
   * charged through the existing payment flow. Never a silent reversal of
   * the original charge, never an invented number, never a direct wallet
   * mutation. THIS METHOD IS THE CONFIRMATION: calling it IS the explicit
   * confirmation, exactly as calling `create()` already is for an ordinary
   * booking — a caller who only wants the number calls `previewReturn`
   * first, which touches nothing.
   *
   * The price is recomputed FRESH here, never taken from whatever a caller
   * saw from `previewReturn` — the same "never trust an echoed price" rule
   * `create()` already applies to every shipment, now applied to this one
   * too, in case the network configuration changed in between.
   *
   * IF NO VALID CONFIGURED PRICE CAN BE CALCULATED, THE RETURN STAYS PENDING
   * OR MANUAL RATHER THAN GUESSING (owner ruling, verbatim) — nothing is
   * charged and no shipment is created; `SHIPMENT_RETURN_PENDING_MANUAL` is
   * a supported, audited, tested outcome, not an error swallowed silently.
   * That covers two distinct reasons, both landing in the same outcome
   * (god's review): an unconfigured reverse lane (quote() genuinely has no
   * rate), and a FIRST_MILE/LINE_HAUL exception (the price is not merely
   * unconfigured — the reversal this feature uses is the wrong movement for
   * a leg that has not reached its delivery attempt, so it is never even
   * computed). Either way a human, not a refusal, is what's left behind.
   *
   * BMPL-375, owner ruling: STAFF ACTION ALONE MUST NEVER AUTHORIZE CHARGING
   * THE CUSTOMER'S WALLET. This method USED to treat being called as the
   * explicit confirmation and book+charge immediately — correct for an
   * ordinary booking, where the caller IS the paying customer, wrong here,
   * where the caller is staff (`logistics.manage`). It now only PREPARES: a
   * priceable return writes a `ShipmentRoutingProposal` row and returns
   * `PREPARED`, touching nothing money-shaped. Only `confirmRouting` — the
   * shipment's own `customerUserId`, a different caller entirely — may
   * actually book and charge. See that method's own comment for the rest.
   */
  async returnToSender(legId: string, input: ReturnToSenderInput, actor: { userId: string }) {
    const leg = await this.loadReturnableLeg(legId);
    const shipment = leg.shipment;
    if (shipment.returnShipment) {
      throw new BadRequestException(`This shipment was already returned (${shipment.returnShipment.reference}).`);
    }
    if (!shipment.customerUserId) {
      throw new BadRequestException('This shipment has no customer account to charge for a return.');
    }

    const priced = await this.priceReturn(leg, shipment, input.note, actor.userId);
    if (!priced.priced) return priced.outcome;

    // Staff action stops HERE. No create(), no Payment, no escrow — those
    // happen only once the paying customer confirms (confirmRouting).
    await this.prisma.shipmentRoutingProposal.upsert({
      where: { legId },
      create: { legId, kind: 'RETURN', note: input.note, preparedByUserId: actor.userId },
      update: { note: input.note, preparedByUserId: actor.userId, preparedAt: new Date() },
    });
    await this.audit.record({
      action: 'SHIPMENT_RETURN_PREPARED',
      actorId: actor.userId,
      reason: input.note,
      newValue: { legId, shipmentId: shipment.id, reference: shipment.reference, priceMinor: priced.totalMinor },
    });
    return { outcome: 'PREPARED' as const, totalMinor: priced.totalMinor };
  }

  /**
   * The mid-carry fence + quote + zero-price checks `returnToSender` always
   * ran, extracted unchanged so `confirmRouting` can run the EXACT same
   * gauntlet a second time at confirmation — never trusting what staff saw
   * at prepare time, the same "never trust an echoed price" rule `create()`
   * already applies to every booking. PENDING_MANUAL audits itself here so
   * both callers get it identically.
   */
  private async priceReturn(
    leg: { kind: LegKind },
    shipment: ReturnableShipment,
    note: string | undefined,
    actorId: string,
  ): Promise<{ priced: true; totalMinor: number; reversed: CreateShipmentInput } | { priced: false; outcome: { outcome: 'PENDING_MANUAL'; reason: string } }> {
    const pendingManual = async (reason: string, planReason: string | undefined) => {
      await this.audit.record({
        action: 'SHIPMENT_RETURN_PENDING_MANUAL',
        actorId,
        reason: note,
        newValue: { shipmentId: shipment.id, reference: shipment.reference, planReason },
      });
      return { priced: false as const, outcome: { outcome: 'PENDING_MANUAL' as const, reason } };
    };

    if (!RETURNABLE_LEG_KINDS.includes(leg.kind)) {
      // Never computed via reversedReturnInput()/quote() — see
      // MID_CARRY_RETURN_MESSAGE's own comment for why that reversal answers
      // the wrong question for a leg that has not reached its delivery
      // attempt.
      return pendingManual(MID_CARRY_RETURN_MESSAGE, 'MID_CARRY');
    }

    const reversed = this.reversedReturnInput(shipment);
    const quote = await this.quote(reversed, { isTest: shipment.isTest });
    if (!quote.available) {
      return pendingManual(quote.message ?? 'This return route cannot be priced yet.', quote.reason);
    }
    // ZERO IS NOT A PRICE — the same rule create() enforces on every booking,
    // applied here too: an unconfigured courier fee on an otherwise-planned
    // reverse route must not silently ship for free. Captured into a plain
    // local rather than read repeatedly off `quote`: quote()'s inferred
    // return type does not discriminate cleanly on `available`, so a
    // property read stays "possibly undefined" past the guard above even
    // though the runtime value never is.
    const totalMinor = quote.totalMinor ?? 0;
    if (totalMinor <= 0) {
      return pendingManual(quote.pricingNote ?? 'This return route has not been priced yet.', 'ZERO_PRICE');
    }
    return { priced: true, totalMinor, reversed };
  }

  /**
   * The only place that actually books and charges a return — the existing,
   * approved booking + payment machinery (its own quote, its own plan, its
   * own Payment and escrow) reused verbatim rather than a second, parallel
   * way to charge a customer. Called ONLY from `confirmRouting`, after the
   * shipment's own paying customer has explicitly confirmed.
   */
  private async executeReturn(
    legId: string,
    shipment: ReturnableShipment,
    reversed: CreateShipmentInput,
    totalMinor: number,
    note: string | undefined,
    actorId: string,
  ) {
    const returnShipment = await this.create(shipment.customerUserId!, reversed, shipment.isTest);
    // Linking the two IS what flips the original to RETURNED (BMPL-356) —
    // recompute() reads `returnShipment` fresh, so this single transaction
    // is the only place that fact needs to be written.
    await this.prisma.$transaction(async (tx) => {
      await tx.shipment.update({ where: { id: returnShipment.id }, data: { returnOfShipmentId: shipment.id } });
      await this.recompute(tx, shipment.id);
    });

    await this.audit.record({
      action: 'SHIPMENT_RETURN_INITIATED',
      actorId,
      reason: note,
      newValue: {
        legId,
        shipmentId: shipment.id,
        reference: shipment.reference,
        returnShipmentId: returnShipment.id,
        returnReference: returnShipment.reference,
        priceMinor: totalMinor,
      },
    });

    return { outcome: 'INITIATED' as const, returnShipment };
  }

  /**
   * Builds the redirected trip's booking input the same way
   * `reversedReturnInput` builds a return's: a fixed origin wherever the
   * parcel currently sits (this shipment's own destination — valid only for
   * LAST_MILE/DIRECT, exactly the kinds `RETURNABLE_LEG_KINDS` already
   * restricts both features to), paired here with a NEW destination the
   * operator chose instead of the fixed "back to the original sender" a
   * return always uses.
   *
   * There is no `REVERSED_SERVICE` lookup to reuse: a return's new endpoints
   * are a mirror image of the SAME journey, so swapping door/hub roles is
   * exactly swapping which end they were already on. A reroute's new
   * destination has no relationship to the original journey's roles at all
   * — it is whatever the operator says, so the service has to be derived
   * fresh from what each actual endpoint is: the origin side keeps whatever
   * role the original shipment's OWN destination already had
   * (`needsLastMile(shipment.service)` — true for a door, false for a hub),
   * and the destination side is a hub exactly when the request supplied a
   * `hubId` (see `rerouteSchema`'s own comment for why presence is the
   * signal here, unlike a fresh booking's explicit `service` field).
   */
  private rerouteInput(shipment: RerouteableShipment, destination: RerouteInput['destination']): CreateShipmentInput {
    const originIsDoor = needsLastMile(shipment.service);
    const destIsDoor = !destination.hubId;
    const service = `${originIsDoor ? 'DOOR' : 'HUB'}_TO_${destIsDoor ? 'DOOR' : 'HUB'}` as ShippingService;
    return {
      service,
      origin: {
        hubId: shipment.destinationHubId ?? undefined,
        name: shipment.destinationName ?? undefined,
        phone: shipment.destinationPhone ?? undefined,
        email: shipment.destinationEmail ?? undefined,
        company: shipment.destinationCompany ?? undefined,
        address: shipment.destinationAddress ?? undefined,
        address2: shipment.destinationAddress2 ?? undefined,
        city: shipment.destinationCity ?? undefined,
        district: shipment.destinationDistrict ?? undefined,
        latitude: shipment.destinationLatitude ?? undefined,
        longitude: shipment.destinationLongitude ?? undefined,
        instructions: shipment.destinationInstructions ?? undefined,
        landmark: shipment.destinationLandmark ?? undefined,
      },
      destination: {
        hubId: destination.hubId ?? undefined,
        name: destination.name ?? undefined,
        phone: destination.phone ?? undefined,
        email: destination.email ?? undefined,
        company: destination.company ?? undefined,
        address: destination.address ?? undefined,
        address2: destination.address2 ?? undefined,
        city: destination.city ?? undefined,
        district: destination.district ?? undefined,
        latitude: destination.latitude ?? undefined,
        longitude: destination.longitude ?? undefined,
        instructions: destination.instructions ?? undefined,
        landmark: destination.landmark ?? undefined,
      },
      preferredMode: shipment.preferredMode ?? undefined,
      weightGrams: shipment.weightGrams ?? undefined,
      pieces: shipment.pieces,
      description: shipment.description ? `Redirected: ${shipment.description}` : 'Redirected shipment',
      payWithWallet: true,
    };
  }

  /**
   * The one gate `previewReroute` and `rerouteShipment` share — same shape as
   * `loadReturnableLeg`, kept as its own method and its own select rather
   * than widening that one: the two features' data needs only partly
   * overlap, and this way neither can destabilize the other.
   */
  private async loadRerouteLeg(legId: string) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: { id: true, kind: true, status: true, shipment: { select: REROUTE_SHIPMENT_SELECT } },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.status !== 'EXCEPTION') {
      throw new BadRequestException('This leg is not in exception, so there is nothing to reroute.');
    }
    // Same scope fence as return-to-sender (owner ruling): non-vendor
    // courier shipments only.
    if (leg.shipment.vendorOrderId != null) {
      throw new BadRequestException('A marketplace order is redirected through the marketplace, not here.');
    }
    return leg;
  }

  /**
   * Shows what a reroute would cost, WITHOUT moving anything — same rule
   * `previewReturn` follows, for the same reason. `legCostsMoreThanOriginal`
   * is informational ONLY — whether this specific leg's own price is more
   * than what was already quoted (`quotedTotalMinor`) — and must never be
   * read as "the customer needs to confirm." BMPL-375 correction: a reroute
   * always books a brand-new Payment for the full redirected segment with
   * nothing refunded or credited back on the original (see `rerouteShipment`'s
   * own comment for why) — so the customer's wallet is debited `totalMinor`
   * regardless of which way this comparison falls, and confirmation is
   * required regardless of it too. This field used to be misnamed
   * `increasesCharge`, which claimed to answer that question and didn't.
   */
  async previewReroute(legId: string, destination: RerouteInput['destination']) {
    const leg = await this.loadRerouteLeg(legId);
    if (!RETURNABLE_LEG_KINDS.includes(leg.kind)) {
      return { available: false as const, reason: 'MID_CARRY' as const, message: MID_CARRY_REROUTE_MESSAGE };
    }
    const quote = await this.quote(this.rerouteInput(leg.shipment, destination), { isTest: leg.shipment.isTest });
    if (!quote.available) return quote;
    // See returnToSender's own comment on `totalMinor`: quote()'s inferred
    // return type does not discriminate cleanly on `available`, so a plain
    // local sidesteps a property read that stays "possibly undefined" past
    // the guard above even though the runtime value never is.
    const totalMinor = quote.totalMinor ?? 0;
    return { ...quote, legCostsMoreThanOriginal: totalMinor > Number(leg.shipment.quotedTotalMinor) };
  }

  /**
   * The confirmation step, mirroring `returnToSender` almost exactly — same
   * `logistics.manage` gate (owner Ruling 2: this can charge), same fresh
   * recompute of the price rather than trusting a preview, same PENDING_MANUAL
   * fence for a mid-carry leg or an unpriceable lane.
   *
   * THE OWNER'S THREE RULES (BMPL-343): never invent a reroute price and
   * never silently charge anyone; a reroute that changes the charge uses
   * real configured pricing, shows it, and requires confirmation before
   * charging — the same PENDING_MANUAL fence as a return when no valid price
   * exists; a reroute that does NOT increase the charge still needs the
   * customer informed of the material ETA change, it just does not need a
   * payment-confirmation dialog for the sake of having one.
   *
   * ONE ASSUMPTION THIS CODE MAKES THAT THE RULING ITSELF DOES NOT SETTLE,
   * flagged rather than guessed past: "the customer's charge" is read here
   * as the ORIGINAL shipment's own full price (`quotedTotalMinor`), and a
   * reroute always books its own full new Payment for the redirected
   * segment — exactly return-to-sender's architecture, never a delta or a
   * credit against what was already paid (this codebase has no partial
   * refund/credit primitive to build that on, and Payment.shipmentId's own
   * uniqueness is the same constraint that forced return-to-sender's design
   * in the first place).
   *
   * BMPL-375, owner ruling: STAFF ACTION ALONE MUST NEVER AUTHORIZE CHARGING
   * THE CUSTOMER'S WALLET. THIS METHOD USED to carve out an exception for a
   * reroute that did not cost more than the ORIGINAL leg's own price
   * (`totalMinor > quotedTotalMinor`), on the theory that a cheaper redirect
   * had "nothing to consent to" — WRONG, and corrected after god's own
   * review caught it: `executeReroute` always books a brand-new Payment for
   * the FULL redirected segment via `create()` (`rerouteInput` hardcodes
   * `payWithWallet: true`), and nothing in this codebase refunds or credits
   * the ORIGINAL payment — there is no partial-refund primitive to build
   * that on (see this method's own older comment, still true). So the
   * customer's wallet is ALWAYS debited the new leg's full `totalMinor`,
   * stacked on top of what they already paid, REGARDLESS of whether that
   * `totalMinor` is more or less than the original price — the comparison
   * this used to gate on measures something else entirely (which leg is
   * dearer), not whether the customer owes anything new (they always do,
   * once priced: `priceReroute`'s own ZERO IS NOT A PRICE check already
   * guarantees `totalMinor > 0` whenever `priced: true`). There is therefore
   * NO live carve-out any more: every priced reroute PREPARES, full stop —
   * writes a `ShipmentRoutingProposal` (including the chosen destination)
   * and returns, and only the paying customer's own `confirmRouting` may
   * actually book and charge it. The renamed `legCostsMoreThanOriginal` is
   * what the old `increasesCharge` actually measured — kept for information,
   * never read as a gate again.
   *
   * BMPL-367: the ORIGINAL leg is left exactly as it was — EXCEPTION,
   * never CANCELLED, the historical record of what actually happened to it,
   * the identical choice `returnToSender` already makes for the same
   * reason. The ORIGINAL SHIPMENT's own derived status, though, flips to
   * REROUTED once this links back — the same honest-terminal-status fix
   * BMPL-356 gave returns, closing the identical gap this method left open
   * on the same branch until now (found by the web lane building the
   * resolution panel, named rather than worked around).
   */
  async rerouteShipment(legId: string, input: RerouteInput, actor: { userId: string }) {
    const leg = await this.loadRerouteLeg(legId);
    const shipment = leg.shipment;
    if (shipment.returnShipment) {
      throw new BadRequestException(`This shipment was already returned (${shipment.returnShipment.reference}); it cannot also be rerouted.`);
    }
    if (shipment.rerouteShipment) {
      throw new BadRequestException(`This shipment was already rerouted (${shipment.rerouteShipment.reference}).`);
    }
    if (!shipment.customerUserId) {
      throw new BadRequestException('This shipment has no customer account to charge for a reroute.');
    }

    const priced = await this.priceReroute(leg, shipment, input.destination, input.note, actor.userId);
    if (!priced.priced) return priced.outcome;

    // ALWAYS prepares — see this method's own comment above for why there is
    // no remaining case where staff action alone may execute a reroute.
    // Persist the proposal, including the operator-chosen destination, and
    // wait for the customer.
    await this.prisma.shipmentRoutingProposal.upsert({
      where: { legId },
      create: { legId, kind: 'REROUTE', destination: input.destination, note: input.note, preparedByUserId: actor.userId },
      update: { destination: input.destination, note: input.note, preparedByUserId: actor.userId, preparedAt: new Date() },
    });
    await this.audit.record({
      action: 'SHIPMENT_REROUTE_PREPARED',
      actorId: actor.userId,
      reason: input.note,
      newValue: { legId, shipmentId: shipment.id, reference: shipment.reference, priceMinor: priced.totalMinor, legCostsMoreThanOriginal: priced.legCostsMoreThanOriginal },
    });
    return { outcome: 'PREPARED' as const, totalMinor: priced.totalMinor, legCostsMoreThanOriginal: priced.legCostsMoreThanOriginal };
  }

  /**
   * The mid-carry fence + quote + zero-price checks `rerouteShipment` always
   * ran, extracted unchanged so `confirmRouting` can run the EXACT same
   * gauntlet a second time at confirmation — never trusting what staff saw
   * at prepare time. PENDING_MANUAL audits itself here so both callers get
   * it identically.
   */
  private async priceReroute(
    leg: { kind: LegKind },
    shipment: RerouteableShipment,
    destination: RerouteInput['destination'],
    note: string | undefined,
    actorId: string,
  ): Promise<
    | { priced: true; totalMinor: number; legCostsMoreThanOriginal: boolean; rerouted: CreateShipmentInput }
    | { priced: false; outcome: { outcome: 'PENDING_MANUAL'; reason: string } }
  > {
    const pendingManual = async (reason: string, planReason: string | undefined) => {
      await this.audit.record({
        action: 'SHIPMENT_REROUTE_PENDING_MANUAL',
        actorId,
        reason: note,
        newValue: { shipmentId: shipment.id, reference: shipment.reference, planReason },
      });
      return { priced: false as const, outcome: { outcome: 'PENDING_MANUAL' as const, reason } };
    };

    if (!RETURNABLE_LEG_KINDS.includes(leg.kind)) {
      return pendingManual(MID_CARRY_REROUTE_MESSAGE, 'MID_CARRY');
    }

    const rerouted = this.rerouteInput(shipment, destination);
    const quote = await this.quote(rerouted, { isTest: shipment.isTest });
    if (!quote.available) {
      return pendingManual(quote.message ?? 'This redirected route cannot be priced yet.', quote.reason);
    }
    const totalMinor = quote.totalMinor ?? 0;
    if (totalMinor <= 0) {
      return pendingManual(quote.pricingNote ?? 'This redirected route has not been priced yet.', 'ZERO_PRICE');
    }
    const legCostsMoreThanOriginal = totalMinor > Number(shipment.quotedTotalMinor);
    return { priced: true, totalMinor, legCostsMoreThanOriginal, rerouted };
  }

  /**
   * The only place that actually books and charges a reroute — the existing,
   * approved booking + payment machinery, reused verbatim. Reached ONLY from
   * `confirmRouting`, after the shipment's own paying customer has
   * explicitly confirmed — `rerouteShipment` itself never calls this
   * directly any more (see its own comment: every priced reroute debits the
   * customer something new, so there is no case left where staff action
   * alone is enough).
   */
  private async executeReroute(
    legId: string,
    shipment: RerouteableShipment,
    rerouted: CreateShipmentInput,
    totalMinor: number,
    legCostsMoreThanOriginal: boolean,
    note: string | undefined,
    actorId: string,
  ) {
    const rerouteShipment = await this.create(shipment.customerUserId!, rerouted, shipment.isTest);
    // Linking the two IS what flips the original to REROUTED (BMPL-367) —
    // recompute() reads `rerouteShipment` fresh, so this single transaction
    // is the only place that fact needs to be written. Same pattern
    // `returnToSender` already uses for `returnOfShipmentId`/RETURNED.
    await this.prisma.$transaction(async (tx) => {
      await tx.shipment.update({ where: { id: rerouteShipment.id }, data: { rerouteOfShipmentId: shipment.id } });
      await this.recompute(tx, shipment.id);
    });

    await this.audit.record({
      action: 'SHIPMENT_REROUTE_INITIATED',
      actorId,
      reason: note,
      newValue: {
        legId,
        shipmentId: shipment.id,
        reference: shipment.reference,
        rerouteShipmentId: rerouteShipment.id,
        rerouteReference: rerouteShipment.reference,
        priceMinor: totalMinor,
        legCostsMoreThanOriginal,
      },
    });

    // Ruling's new part: a reroute that does not increase the charge still
    // needs the customer informed of the material ETA change it causes —
    // scoped and direct, the same notifyUsers shape every other
    // action-triggered notification in this file already uses, not the
    // generic baseline-ETA watcher BMPL-345 built (`noticeEtaChange`).
    //
    // THIS CALL IS LOAD-BEARING, NOT A CONVENIENCE: `noticeEtaChange` fires
    // from exactly two places, the private `transition()` choke point and
    // `scheduleLeg()` — traced by grepping both call sites, not assumed.
    // `rerouteShipment` reaches neither: the original leg/shipment is
    // deliberately left untouched (no `transition()` call, same choice
    // already made for return-to-sender), and `create()`'s fresh-booking
    // path for the new rerouted shipment doesn't reach it either — and even
    // if it did, a first-ever baseline is silent by that method's own
    // design. So the baseline notifier CANNOT cover a reroute. This scoped
    // call is the ONLY thing in the system that tells a customer their
    // parcel was redirected and when it will now arrive — anyone later
    // consolidating notification code must not remove it on the assumption
    // BMPL-345's notifier already covers reroutes.
    //
    // Sender always notified (an account always exists, checked above);
    // recipient only when genuinely linked, same honest limit as the hold
    // notification above.
    // BMPL-375 correction: every reroute that reaches this point has just
    // taken a fresh, unrefunded debit (see this method's own doc comment) —
    // there is no longer a "does not change the price" case, so the
    // notification no longer branches on one.
    const toNotify = [shipment.customerUserId!, ...(shipment.recipientUserId ? [shipment.recipientUserId] : [])];
    await this.notifications.notifyUsers(toNotify, {
      type: 'MARKETPLACE',
      category: 'DELIVERY',
      event: 'SHIPMENT_REROUTED',
      title: `Shipment ${shipment.reference} redirected`,
      body: `This shipment is being redirected to a new address, which changes its delivery time and its price.`,
      data: { shipmentId: shipment.id, reference: shipment.reference, rerouteShipmentId: rerouteShipment.id, legCostsMoreThanOriginal },
    });

    return { outcome: 'INITIATED' as const, rerouteShipment, legCostsMoreThanOriginal };
  }

  /**
   * THE PAYING CUSTOMER'S OWN CONFIRMATION (BMPL-375, owner ruling): staff
   * action alone must never authorize a wallet charge, so `returnToSender`
   * and `rerouteShipment` above only ever PREPARE a charge-increasing
   * return/reroute. This is the one call that may actually charge, and it
   * may only be made by the shipment's own `customerUserId` — enforced here,
   * not left to the controller, the same self-scoped-query discipline every
   * other customer action in this file already follows.
   *
   * The price is recomputed FRESH via the SAME `priceReturn`/`priceReroute`
   * gauntlet the prepare step ran — never the number stored on the
   * proposal — in case configuration changed in between. If it is no longer
   * priceable, the proposal is consumed anyway (a stale, no-longer-valid
   * proposal must not sit around offering a confirm button that would only
   * fail) and the outcome is the same PENDING_MANUAL fence as everywhere
   * else, not a guess.
   *
   * A miss (no shipment, wrong customer, or no proposal pending) is one
   * fixed 404 — enumeration-resistant, the same reasoning `track()` already
   * uses for a wrong-customer reference lookup.
   */
  async confirmRouting(shipmentId: string, userId: string) {
    const shipment = this.ownShipment(
      await this.prisma.shipment.findUnique({
        where: { id: shipmentId },
        select: { id: true, customerUserId: true, legs: { select: { id: true, routingProposal: { select: { kind: true } } } } },
      }),
      { userId },
      'No shipment with that id.',
    );
    const legWithProposal = shipment.legs.find((l) => l.routingProposal);
    if (!legWithProposal?.routingProposal) throw new NotFoundException('No return or reroute is awaiting your confirmation.');

    if (legWithProposal.routingProposal.kind === 'RETURN') {
      const leg = await this.loadReturnableLeg(legWithProposal.id);
      const returnableShipment = leg.shipment;
      const proposal = await this.prisma.shipmentRoutingProposal.findUniqueOrThrow({ where: { legId: legWithProposal.id } });
      if (returnableShipment.returnShipment) {
        throw new BadRequestException(`This shipment was already returned (${returnableShipment.returnShipment.reference}).`);
      }
      const priced = await this.priceReturn(leg, returnableShipment, proposal.note, userId);
      await this.prisma.shipmentRoutingProposal.delete({ where: { id: proposal.id } });
      if (!priced.priced) return priced.outcome;
      return this.executeReturn(legWithProposal.id, returnableShipment, priced.reversed, priced.totalMinor, proposal.note, userId);
    }

    const leg = await this.loadRerouteLeg(legWithProposal.id);
    const rerouteableShipment = leg.shipment;
    const proposal = await this.prisma.shipmentRoutingProposal.findUniqueOrThrow({ where: { legId: legWithProposal.id } });
    if (rerouteableShipment.returnShipment) {
      throw new BadRequestException(`This shipment was already returned (${rerouteableShipment.returnShipment.reference}); it cannot also be rerouted.`);
    }
    if (rerouteableShipment.rerouteShipment) {
      throw new BadRequestException(`This shipment was already rerouted (${rerouteableShipment.rerouteShipment.reference}).`);
    }
    const destination = proposal.destination as RerouteInput['destination'];
    const priced = await this.priceReroute(leg, rerouteableShipment, destination, proposal.note, userId);
    await this.prisma.shipmentRoutingProposal.delete({ where: { id: proposal.id } });
    if (!priced.priced) return priced.outcome;
    return this.executeReroute(legWithProposal.id, rerouteableShipment, priced.rerouted, priced.totalMinor, priced.legCostsMoreThanOriginal, proposal.note, userId);
  }

  /**
   * The customer's own read of whatever is awaiting their confirmation — the
   * price, RECOMPUTED FRESH, never the number stored at prepare time, same
   * rule `confirmRouting` itself follows. 404 (no shipment, wrong customer,
   * or nothing pending) rather than leaking which case it was.
   */
  async routingProposalForCustomer(shipmentId: string, userId: string) {
    const shipment = this.ownShipment(
      await this.prisma.shipment.findUnique({
        where: { id: shipmentId },
        select: {
          id: true,
          customerUserId: true,
          legs: { select: { id: true, routingProposal: { select: { kind: true, destination: true, note: true, preparedAt: true } } } },
        },
      }),
      { userId },
      'No shipment with that id.',
    );
    const legWithProposal = shipment.legs.find((l) => l.routingProposal);
    if (!legWithProposal?.routingProposal) throw new NotFoundException('No return or reroute is awaiting your confirmation.');
    const { kind, destination, note, preparedAt } = legWithProposal.routingProposal;

    if (kind === 'RETURN') {
      const quote = await this.previewReturn(legWithProposal.id);
      return { kind, legId: legWithProposal.id, note, preparedAt, ...quote };
    }
    const quote = await this.previewReroute(legWithProposal.id, destination as RerouteInput['destination']);
    return { kind, legId: legWithProposal.id, destination, note, preparedAt, ...quote };
  }

  /**
   * Every leg transition goes through here, so the sequencing rule, the status
   * recomputation and the audit trail cannot be forgotten by a new caller.
   */
  private async transition(
    legId: string,
    // Nullable: MDF-96's PIN-lockout auto-trigger attributes the exception to
    // the SYSTEM, not a person (actorId: null, per apps/api/CLAUDE.md §7's own
    // rule for a system-initiated action) — audit.record() already accepts
    // null, so this only widens what the HELPER allows, not what a real actor
    // may pass.
    actor: { userId: string | null; label?: string },
    work: (
      tx: Prisma.TransactionClient,
      leg: Prisma.ShipmentLegGetPayload<Record<string, never>>,
      shipment: { id: string; reference: string; service: string; customerUserId: string | null },
    ) => Promise<{ action: 'SHIPMENT_LEG_STARTED' | 'SHIPMENT_LEG_DEPARTED' | 'SHIPMENT_LEG_ARRIVED' | 'SHIPMENT_LEG_HANDOFF' | 'SHIPMENT_LEG_EXCEPTION'; note: string | null }>,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const leg = await tx.shipmentLeg.findUnique({ where: { id: legId } });
      if (!leg) throw new NotFoundException('Leg not found.');
      const shipment = await tx.shipment.findUniqueOrThrow({
        where: { id: leg.shipmentId },
        select: {
          id: true,
          reference: true,
          service: true,
          customerUserId: true,
          recipientUserId: true,
          destinationEmail: true,
          recipientToken: true,
          legs: { select: { sequence: true, kind: true, mode: true, status: true } },
        },
      });

      if (shipment.legs.some((l) => l.status === 'CANCELLED') && leg.status === 'CANCELLED') {
        throw new BadRequestException('That leg was cancelled.');
      }
      // MDF-1111: EXCEPTION is a second, unrelated reason isLegActionable
      // also refuses on, so checking sequence first would blame "hasn't
      // reached this leg yet" on a leg the parcel has in fact reached — it
      // is flagged, not early. Checked here, ahead of the sequence check,
      // with its own message that does not repeat the staff-entered
      // exceptionReason (that stays staff/audit-only, same as elsewhere in
      // this file).
      if (leg.status === 'EXCEPTION') {
        throw new BadRequestException('This leg has been flagged with an exception and cannot proceed until it is resolved.');
      }
      // Sequence is authority. Nothing may jump the queue.
      if (!isLegActionable(shipment.legs as LegView[], leg.sequence)) {
        throw new BadRequestException(
          'The parcel has not reached this leg yet. Each step has to finish before the next one can start.',
        );
      }

      const outcome = await work(tx, leg, shipment);
      const status = await this.recompute(tx, shipment.id);
      await this.audit.record(
        { action: outcome.action, actorId: actor.userId, newValue: { legId, shipmentId: shipment.id, reference: shipment.reference, status }, reason: outcome.note },
        tx,
      );
      return {
        shipmentId: shipment.id,
        customerUserId: shipment.customerUserId,
        recipientUserId: shipment.recipientUserId,
        destinationEmail: shipment.destinationEmail,
        recipientToken: shipment.recipientToken,
        reference: shipment.reference,
        service: shipment.service,
        status,
      };
    });

    await this.notifyCustomer(result);
    // MDF-709: notifyCustomer above reaches the SENDER only. A shipment
    // ending at a hub (no LAST_MILE) has nobody else told it is ready —
    // the recipient has no handoff code to be handed at a door, so
    // AWAITING_COLLECTION is the one moment they genuinely need to be
    // nudged to come get their own collection code (recipientCollectionCode
    // / the request-reveal pair below). A no-op for every other status and
    // for an unlinked recipient (no account to notify in-app at all) —
    // see that method's own guard.
    await this.notifyRecipientCollectionReady(result);

    // The journey finished, so the money can stop being held. Outside the
    // transaction above deliberately: settlement posts its own balanced
    // transaction keyed by a reference unique to the shipment, so a retry is
    // absorbed by the ledger rather than needing this one to succeed or fail
    // as a unit with the leg transition.
    if (this.isDelivered(result.status)) {
      await this.settlement.settleShipment(result.shipmentId, actor.userId);
    }

    const fresh = await this.prisma.shipment.findUniqueOrThrow({ where: { id: result.shipmentId }, include: SHIPMENT_INCLUDE });
    const payload = await this.serialize(fresh, { audience: 'STAFF' });
    await this.noticeEtaChange(fresh, payload.eta);
    return payload;
  }

  /** PENDING → READY for the leg whose turn it now is. */
  private async releaseNext(tx: Prisma.TransactionClient, shipmentId: string) {
    const legs = await tx.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' }, select: { id: true, sequence: true, kind: true, mode: true, status: true } });
    const next = legs.find((l) => l.status === 'PENDING' && isLegActionable(legs as LegView[], l.sequence));
    if (next) await tx.shipmentLeg.update({ where: { id: next.id }, data: { status: 'READY' } });
  }

  /**
   * Recompute the shipment's status from its legs and persist it.
   *
   * Three things the legs cannot tell us are layered on top of the pure
   * leg-derived value, never folded into `deriveShipmentStatus` itself:
   *
   *  - whether a recipient has walked into a terminal and picked their
   *    parcel up — no leg moves when that happens, so a journey that would
   *    otherwise sit at AWAITING_COLLECTION forever reads as DELIVERED once
   *    `collectedAt` is set.
   *  - BMPL-356: whether this shipment has a return booked against it — the
   *    returned leg itself stays EXCEPTION forever (deliberately; see
   *    `returnToSender`), so without this a returned shipment would sit at
   *    EXCEPTION forever too, honest but stale. `returnShipment` existing is
   *    the final word: it wins over whatever the legs alone would derive,
   *    because once a return has been booked and charged the original
   *    attempt's own fate is settled.
   *  - BMPL-367: the identical fact for a reroute — `rerouteShipment`
   *    existing wins the same way, for the same reason (the rerouted leg
   *    also stays EXCEPTION forever; see `rerouteShipment`). A shipment is
   *    never both, since each refuses once the other already exists.
   */
  private async recompute(tx: Prisma.TransactionClient, shipmentId: string): Promise<ShipmentStatus> {
    const s = await tx.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
      select: {
        service: true,
        collectedAt: true,
        returnShipment: { select: { id: true } },
        rerouteShipment: { select: { id: true } },
        legs: { select: { sequence: true, kind: true, mode: true, status: true, arrivedAt: true } },
      },
    });
    let status = this.statusFrom(s.legs, !needsLastMile(s.service));
    if (status === 'AWAITING_COLLECTION' && s.collectedAt) status = 'DELIVERED';
    if (s.returnShipment) status = 'RETURNED';
    if (s.rerouteShipment) status = 'REROUTED';
    const done = status === 'DELIVERED' ? { deliveredAt: new Date() } : {};
    await tx.shipment.update({ where: { id: shipmentId }, data: { status, ...done } });
    return status;
  }

  private statusFrom(legs: Array<{ sequence: number; kind: string; mode: string; status: string; arrivedAt?: Date | null }>, endsAtHub: boolean): ShipmentStatus {
    return deriveShipmentStatus(legs as LegView[], endsAtHub) as ShipmentStatus;
  }

  /**
   * BMPL-300: true once the journey has actually finished — the same
   * predicate `transition()` uses to decide whether to call
   * `settlement.settleShipment()`, reused (not re-derived) by `cancel()` so
   * the two can never disagree. `status` here is always what `recompute()`
   * last wrote from `deriveShipmentStatus()` — the schema's own single
   * source for this fact ("never set independently") — never a second,
   * hand-written list of terminal statuses.
   */
  private isDelivered(status: ShipmentStatus): boolean {
    return status === 'DELIVERED' || status === 'AWAITING_COLLECTION';
  }

  private async appendCustody(
    tx: Prisma.TransactionClient,
    shipmentId: string,
    shipmentLegId: string | null,
    e: {
      fromHolder?: CustodyHolder | null;
      toHolder: CustodyHolder;
      hubId?: string | null;
      actorUserId?: string | null;
      actorLabel?: string | null;
      latitude?: number | null;
      longitude?: number | null;
      verification?: 'PENDING' | 'VERIFIED';
      note?: string | null;
    },
  ) {
    await tx.custodyEvent.create({
      data: {
        shipmentId,
        shipmentLegId,
        fromHolder: e.fromHolder ?? null,
        toHolder: e.toHolder,
        hubId: e.hubId ?? null,
        actorUserId: e.actorUserId ?? null,
        actorLabel: e.actorLabel ?? null,
        latitude: e.latitude ?? null,
        longitude: e.longitude ?? null,
        verification: e.verification ?? 'PENDING',
        note: e.note ?? null,
      },
    });
  }

  private async notifyCustomer(r: {
    customerUserId: string | null;
    reference: string;
    status: ShipmentStatus;
    service: ShippingService;
    shipmentId: string;
  }) {
    if (!r.customerUserId) return;
    await this.notifications.notifyUsers(
      [r.customerUserId],
      {
        type: 'MARKETPLACE',
        category: 'DELIVERY',
        event: 'SHIPMENT_STATUS',
        title: `Shipment ${r.reference}`,
        body: shipmentStatusLabel(r.status, r.service),
        data: { shipmentId: r.shipmentId, reference: r.reference, status: r.status },
      },
    );
  }

  /**
   * MDF-709, piece 3: the recipient's own "come get it" nudge, fired at the
   * exact transition `notifyCustomer` above does not reach — a shipment
   * ending at a hub (no LAST_MILE) hands nobody a door-side handoff code,
   * so the recipient's ONLY cue that their parcel is waiting is either this
   * notification (if linked) or the email below (if unlinked but an email
   * is on file). Neither path ever puts the actual code in the message —
   * same discipline as never logging a PIN; the recipient still has to go
   * through `recipientCollectionCode` or the request/reveal pair to read it.
   *
   * MDF-719: a LINKED recipient gets the in-app nudge above. An UNLINKED
   * one (`recipientUserId` null — no BML account, owner's own standing
   * instruction not to assume every recipient has one) previously got
   * nothing proactive at all — only whatever the sender chose to forward.
   * This is the system-initiated counterpart to `requestCollectionCodeEmail`
   * below: same `destinationEmail`, same `EmailService.sendDetailed` path,
   * same "point at the tracking page, never the code" wording, but fired on
   * the STATUS TRANSITION rather than on the recipient's own request. No
   * email on file is still a silent no-op — no paid SMS exists in this
   * system and none is added here (the same owner ruling the request/reveal
   * pair above already honours).
   */
  private async notifyRecipientCollectionReady(r: {
    recipientUserId: string | null;
    reference: string;
    status: ShipmentStatus;
    shipmentId: string;
    destinationEmail: string | null;
    recipientToken: string | null;
  }) {
    if (r.status !== 'AWAITING_COLLECTION') return;
    if (r.recipientUserId) {
      await this.notifications.notifyUsers(
        [r.recipientUserId],
        {
          type: 'MARKETPLACE',
          category: 'DELIVERY',
          event: 'SHIPMENT_STATUS',
          title: `Shipment ${r.reference}`,
          body: 'Your parcel has arrived and is ready for collection. Open the app to get your collection code.',
          data: { shipmentId: r.shipmentId, reference: r.reference, status: r.status },
        },
      );
      return;
    }
    if (!r.destinationEmail || !r.recipientToken) return;
    const link = `${this.env.NEXT_PUBLIC_SITE_URL}/track/${r.recipientToken}`;
    const subject = `Shipment ${r.reference} is ready for collection`;
    const body = `Your parcel (shipment ${r.reference}) has arrived and is ready for collection. Visit your tracking page to get your collection code: ${link}\n\nThis email does not contain your collection code — it only links to the tracking page where you can see it.`;
    const sendResult = await this.email.sendDetailed({ to: r.destinationEmail, subject, body });
    await this.audit.record({
      action: 'SHIPMENT_COLLECTION_READY_EMAIL_SENT',
      newValue: { shipmentId: r.shipmentId, reference: r.reference, delivered: sendResult.delivered, outcome: sendResult.outcome },
    });
  }

  /**
   * BMPL-345, owner ruling 11: tell the customer when the shipment's OWN eta
   * has moved by at least `env.SHIPMENT_ETA_CHANGE_THRESHOLD_MINUTES` from the
   * last instant they were told about — `shipment.etaBaselineAt`, loaded by
   * the caller fresh, in the same read that produced `eta`.
   *
   * No previous value (`etaBaselineAt` null): there is nothing to compare a
   * first value against, so this ESTABLISHES the baseline silently rather
   * than notifying — the first real eta a shipment ever gets is not a
   * "change" from anything.
   *
   * Never fires while the new eta is UNKNOWN: there is no honest arrival
   * instant to put in the message, the same invariant `scheduleLeg` enforces
   * at the point a schedule is recorded (its own comment names it verbatim).
   * An eta that drops BACK to UNKNOWN is left alone entirely — the baseline
   * is not cleared, so the next time it becomes knowable again the
   * comparison is still against the last real information the customer was
   * given, not against nothing, and a small drift either side of a transient
   * gap cannot be mistaken for a fresh "first" value.
   *
   * Below the threshold: no notification AND no baseline update, on purpose
   * — several small moves that individually stay under the threshold must
   * still sum against the ORIGINAL baseline and eventually fire once their
   * total genuinely crosses it, rather than each one silently resetting the
   * reference point a sub-threshold move is compared against next.
   *
   * The actual write is a `updateMany` compare-and-set keyed on the OLD
   * baseline value, not a plain `update` — so two concurrent callers (a
   * second worker, a request that raced a background job) computing the
   * same move can never both win it, and only the one that wins ever sends
   * the notification. This is what makes a restart or a redeploy safe: the
   * baseline this reads is the one actually persisted, not one held in this
   * process's memory.
   */
  private async noticeEtaChange(
    shipment: { id: string; customerUserId: string | null; recipientUserId: string | null; reference: string; etaBaselineAt: Date | null },
    eta: { confidence: EtaConfidence; estimatedArrivalAt: Date | null },
  ) {
    const newAt = eta.confidence === 'UNKNOWN' ? null : eta.estimatedArrivalAt;
    if (newAt === null) return;

    const prevAt = shipment.etaBaselineAt;
    if (prevAt !== null) {
      const deltaMinutes = Math.abs(newAt.getTime() - prevAt.getTime()) / 60_000;
      if (deltaMinutes < this.env.SHIPMENT_ETA_CHANGE_THRESHOLD_MINUTES) return;
    }

    const cas = await this.prisma.shipment.updateMany({
      where: { id: shipment.id, etaBaselineAt: prevAt },
      data: { etaBaselineAt: newAt },
    });
    if (cas.count !== 1) return; // Someone else already moved the baseline first.
    if (prevAt === null) return; // Establishing the first baseline is silent.

    // Sender and, when genuinely linked, the recipient — the same
    // "scoped, not invented" contact list `rerouteShipment`'s own notify
    // already uses for the same reason (Ruling 1): whoever is waiting on
    // either end of a material ETA move deserves to hear about it, not just
    // whoever paid. An unlinked recipient has no account to notify through
    // yet, a real limit, not a decision to invent a channel around it.
    const toNotify = [...(shipment.customerUserId ? [shipment.customerUserId] : []), ...(shipment.recipientUserId ? [shipment.recipientUserId] : [])];
    if (toNotify.length === 0) return;

    await this.notifications.notifyUsers(toNotify, {
      type: 'MARKETPLACE',
      category: 'DELIVERY',
      event: 'SHIPMENT_ETA_CHANGED',
      title: `Shipment ${shipment.reference} — updated arrival estimate`,
      body: `The estimated arrival for shipment ${shipment.reference} has changed.`,
      data: {
        shipmentId: shipment.id,
        reference: shipment.reference,
        previousEstimatedArrivalAt: prevAt.toISOString(),
        newEstimatedArrivalAt: newAt.toISOString(),
        confidence: eta.confidence,
      },
    });
  }

  /**
   * TERM-12 / MDF-645: the pre-check for `recordCollection` below, run
   * BEFORE the collection write rather than inside it — same reasoning as
   * `verifyLegPinOrThrow`, called from `completeLeg` the same way. Status
   * eligibility is checked here too (not just inside the later transaction):
   * a defensive backstop, not the authoritative copy, and an unconditional
   * one regardless of outcome — there is no "not yet eligible" state a
   * wrong-vs-right code could be timed against here (unlike MDF-641's
   * arrival guard), since AWAITING_COLLECTION/collectedAt are the SAME
   * status facts `recordCollection`'s own transaction re-checks afterward,
   * not a narrower one this call could get ahead of.
   */
  private async verifyCollectionPinOrThrow(shipmentId: string, code: string | undefined, actor: { userId: string }): Promise<void> {
    const s = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        reference: true,
        status: true,
        collectedAt: true,
        collectionPin: true,
        collectionPinAttempts: true,
        collectionPinGrandfathered: true,
      },
    });
    if (!s) throw new NotFoundException('Shipment not found.');
    if (s.collectedAt) throw new BadRequestException('That shipment has already been collected.');
    if (s.status !== 'AWAITING_COLLECTION') {
      throw new BadRequestException('That shipment is not waiting to be collected yet.');
    }
    // Migration-day grandfather (packages/database/CLAUDE.md §2's own
    // pattern) — this shipment predates collectionPin entirely and has no
    // code to present, so it collects exactly as it did before this
    // shipped. `bookShipment` always sets this false for a shipment created
    // from here on, so this column — not a null check on collectionPin — is
    // the single, explicit signal that a shipment is exempt.
    if (s.collectionPinGrandfathered) return;

    if (s.collectionPinAttempts >= DELIVERY_PIN_MAX_ATTEMPTS) {
      throw new ForbiddenException('Too many incorrect codes. An administrator has to confirm this collection.');
    }
    if (!code) throw new BadRequestException('Enter the collection code.');

    const codeMatches = !!s.collectionPin && timingSafeEqualStr(code, s.collectionPin);
    if (!codeMatches) {
      const nextAttempts = s.collectionPinAttempts + 1;
      await this.prisma.shipment.update({
        where: { id: s.id },
        data: {
          collectionPinAttempts: { increment: 1 },
          ...(nextAttempts >= DELIVERY_PIN_MAX_ATTEMPTS ? { collectionVerificationStatus: 'FAILED' } : {}),
        },
      });
      // Reuses the existing leg-handoff-pin-failure action rather than
      // adding a new AuditAction value for a shipment-level failure — same
      // reasoning the leg-level SHIPPING-E2E migration gave for reusing
      // 'handoff' across pickup/handoff: `kind` in the payload
      // disambiguates, and this already-populated migration did not need a
      // second enum value to say "collection" too.
      await this.audit.record({
        action: 'SHIPMENT_LEG_HANDOFF_PIN_FAILED',
        actorId: actor.userId,
        newValue: { shipmentId: s.id, reference: s.reference, kind: 'collection' },
      });
      const left = DELIVERY_PIN_MAX_ATTEMPTS - nextAttempts;
      throw new BadRequestException(
        left > 0 ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'That code is not right, and that was the last try.',
      );
    }

    await this.prisma.shipment.update({ where: { id: s.id }, data: { collectionVerificationStatus: 'VERIFIED' } });
  }

  /**
   * TERM-12 / MDF-645 follow-up, and MDF-718 (TERM-UNLOCK-REQ): the one
   * read both `unlockCollection` and `requestCollectionUnlock` below need —
   * a shipment that exists, is not already closed out, and is actually
   * locked. Extracted once both calls needed the identical four checks
   * (apps/api `CLAUDE.md` §3: a second caller means extract, not copy) —
   * MDF-718 added the second caller.
   */
  private async loadLockedShipmentOrThrow(id: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { id },
      select: { id: true, reference: true, collectedAt: true, cancelledAt: true, collectionVerificationStatus: true },
    });
    if (!s) throw new NotFoundException('Shipment not found.');
    if (s.collectedAt) throw new BadRequestException('That shipment has already been collected.');
    if (s.cancelledAt) throw new BadRequestException('That shipment was cancelled.');
    if (s.collectionVerificationStatus !== 'FAILED') {
      throw new BadRequestException('This collection code is not locked, so there is nothing to unlock.');
    }
    return s;
  }

  /**
   * TERM-12 / MDF-645 follow-up: the way back out of a locked collection
   * code. Without this, five wrong guesses bricked a parcel at the counter
   * permanently — `verifyCollectionPinOrThrow`'s own error message promises
   * "an administrator has to confirm this collection," but nothing let one.
   * Same precedent `resolveException`'s RESUME branch already set for a
   * PIN-locked LEG (`handoffPinAttempts`/`pickupPinAttempts` reset only when
   * actually maxed, comment at :2557 above): clear the counter, not the
   * code — there is no reason to believe the code itself was wrong, only
   * that too many guesses were spent finding that out.
   *
   * Conditional update, not an update by id: two operators looking at the
   * same locked shipment, exactly one unlock may land — same shape
   * `resolveException`'s own claim does.
   *
   * Still admin-only (`ShippingController.unlockCollection`,
   * `logistics.operate`) — MDF-718 adds a terminal-facing REQUEST for this,
   * below, and deliberately does not touch who may perform the unlock
   * itself. The owner's own reading to avoid: a MANAGER requesting is not a
   * MANAGER unlocking.
   */
  async unlockCollection(id: string, note: string, actor: { userId: string }) {
    const s = await this.loadLockedShipmentOrThrow(id);
    const claimed = await this.prisma.shipment.updateMany({
      where: { id: s.id, collectionVerificationStatus: 'FAILED' },
      data: { collectionPinAttempts: 0, collectionVerificationStatus: 'PENDING' },
    });
    if (claimed.count === 0) throw new BadRequestException('This collection code was already unlocked.');
    // Reuses the leg-exception-resolved action rather than adding a new
    // AuditAction value — same reasoning the FAILED side of this feature
    // already gave for reusing SHIPMENT_LEG_HANDOFF_PIN_FAILED: `kind` in
    // the payload says this was a shipment, not a leg.
    await this.audit.record({
      action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED',
      actorId: actor.userId,
      reason: note,
      newValue: { shipmentId: s.id, reference: s.reference, kind: 'collection', collectionPinAttemptsReset: true },
    });
    return { shipmentId: s.id, reference: s.reference, collectionVerificationStatus: 'PENDING' as const };
  }

  /**
   * MDF-718 (TERM-UNLOCK-REQ): the gap the card names — a locked collection
   * could only ever be unlocked by an admin holding `logistics.operate`,
   * and a terminal company's own staff had no way to ask for that except
   * out of band (a phone call, an email, nothing this system can see).
   *
   * This is a REQUEST, not the unlock itself: it changes nothing about
   * `collectionVerificationStatus`/`collectionPinAttempts` — only
   * `unlockCollection` above does that, and still only for a
   * `logistics.operate` admin. Keeping the two separate is the owner's own
   * explicit line: a MANAGER-INITIATED request is the gap; a MANAGER
   * PERFORMING the unlock is the one reading of this card the owner ruled
   * out. Reuses `loadLockedShipmentOrThrow` so a MANAGER sees the identical,
   * already-proven refusals (not found / already collected / cancelled /
   * not actually locked) `unlockCollection` gives an admin — one check, not
   * two drifting copies of it.
   *
   * Authorization is layered the same way every other terminal write is
   * (`TerminalShipmentsController.collect`'s own precedent): the controller
   * proves the caller is an ACTIVE MANAGER (`assertActiveMemberRole`, the
   * one mechanism TERM-ROLE/MDF-698 already built for a MANAGER-only
   * terminal capability — not a new permission, not a widened one, exactly
   * per the owner's instruction) AND holds a location grant for the
   * specific hub this shipment is actually waiting at
   * (`shipmentHubForLocationCheck` + `assertStaffLocationAccess`) — a
   * manager at one company's San Pedro counter must not be able to request
   * an unlock for a shipment sitting at a different counter, company or
   * hub.
   *
   * Audited as its own action (`SHIPMENT_COLLECTION_UNLOCK_REQUESTED`) —
   * not reused from `unlockCollection`'s `SHIPMENT_LEG_EXCEPTION_RESOLVED`,
   * because this does not resolve anything; "who asked and why" must stay
   * distinguishable from "who actually unlocked it and why", or an audit
   * query could never again tell a request from the grant it led to. Then
   * routed through `NotificationsService.notifyAdmins`, the exact admin-
   * alert path `flagException` already uses to reach every holder of a
   * permission — here, `logistics.operate`, the same tier that can act on
   * the request, not the wider `logistics.read` `flagException` notifies.
   * `notifyAdmins` always stamps `category: 'ADMIN_ALERT'`
   * (`NotificationsService.notifyAdmins`), already one of
   * `NEVER_SUPPRESSED_CATEGORIES` — a deliberate choice, not an oversight:
   * an operational escalation on a held shipment is exactly the kind of
   * thing a preference must not be able to silence, the same reasoning that
   * put `ADMIN_ALERT` in that set for #1131. No further change there.
   */
  async requestCollectionUnlock(id: string, note: string, actor: { userId: string; terminalCompanyId: string }) {
    const s = await this.loadLockedShipmentOrThrow(id);
    await this.audit.record({
      action: 'SHIPMENT_COLLECTION_UNLOCK_REQUESTED',
      actorId: actor.userId,
      reason: note,
      newValue: { shipmentId: s.id, reference: s.reference, kind: 'collection', terminalCompanyId: actor.terminalCompanyId },
    });
    await this.notifications.notifyAdmins('logistics.operate', {
      type: 'SECURITY',
      category: 'ADMIN_ALERT',
      event: 'SHIPMENT_COLLECTION_UNLOCK_REQUESTED',
      title: `Collection unlock requested for ${s.reference}`,
      body: note,
      data: { shipmentId: s.id, reference: s.reference },
    });
    return { shipmentId: s.id, reference: s.reference, requested: true as const };
  }

  /**
   * The recipient collected their parcel from the terminal.
   *
   * Without this a hub-ending shipment reaches "Ready to collect" and stays
   * there forever: no leg moves when somebody walks into a counter and picks a
   * box up, so nothing in the leg-derived status could ever close it out.
   *
   * TERM-12 / MDF-645: `code` is verified by verifyCollectionPinOrThrow
   * BEFORE this transaction opens — closing the gap where collection took a
   * typed name and verified nothing at all. The transaction's own
   * status/collectedAt checks, on the other hand, were NOT race-safe despite
   * saying so here until SHIP-RECORDCOLLECTION-CONCURRENT: the read above was
   * unlocked and the write that followed was an unconditional tx.shipment.update
   * — three concurrent calls with the right code all read collectedAt null,
   * all passed, and all committed their own HUB->RECIPIENT custody row and
   * their own SHIPMENT_LEG_HANDOFF audit row for one real collection. Fixed
   * below with the same conditional-claim pattern completeLeg/flagException/
   * departLeg/arriveLeg/startLeg/confirmAndStartLeg already use for the
   * identical class of race (MDF-223, SHIP-LEG-CONCURRENT-WRITES): the
   * `updateMany` re-asserts `collectedAt: null` inside the write itself, and
   * a loser whose read already matched this call's own `s.collectedAt`
   * check still fails to claim the row.
   */
  async recordCollection(id: string, collectedByName: string, code: string | undefined, actor: { userId: string }) {
    await this.verifyCollectionPinOrThrow(id, code, actor);
    const shipment = await this.prisma.$transaction(async (tx) => {
      const s = await tx.shipment.findUnique({
        where: { id },
        select: { id: true, reference: true, status: true, collectedAt: true, customerUserId: true, legs: { select: { id: true, sequence: true, destinationHubId: true } } },
      });
      if (!s) throw new NotFoundException('Shipment not found.');
      if (s.collectedAt) throw new BadRequestException('That shipment has already been collected.');
      if (s.status !== 'AWAITING_COLLECTION') {
        throw new BadRequestException('That shipment is not waiting to be collected yet.');
      }

      // SHIP-RECORDCOLLECTION-CONCURRENT: the claim gates the custody write
      // (and everything after it) rather than sitting beside it — refusing
      // here means appendCustody below never runs for a loser.
      const claimed = await tx.shipment.updateMany({ where: { id, collectedAt: null }, data: { collectedAt: new Date() } });
      if (claimed.count === 0) {
        throw new ConflictException('That shipment changed state before the collection could be recorded — reload and try again.');
      }
      const finalLeg = [...s.legs].sort((a, b) => b.sequence - a.sequence)[0];
      await this.appendCustody(tx, s.id, finalLeg?.id ?? null, {
        fromHolder: 'HUB',
        toHolder: 'RECIPIENT',
        hubId: finalLeg?.destinationHubId ?? null,
        actorUserId: actor.userId,
        actorLabel: collectedByName,
        verification: 'VERIFIED',
        note: `Collected by ${collectedByName}.`,
      });
      await this.recompute(tx, s.id);
      return tx.shipment.findUniqueOrThrow({ where: { id }, include: SHIPMENT_INCLUDE });
    });

    await this.audit.record({
      action: 'SHIPMENT_LEG_HANDOFF',
      actorId: actor.userId,
      newValue: { shipmentId: shipment.id, reference: shipment.reference, collectedBy: collectedByName },
    });
    await this.notifyCustomer({
      customerUserId: shipment.customerUserId,
      reference: shipment.reference,
      status: shipment.status,
      service: shipment.service,
      shipmentId: shipment.id,
    });
    return this.serialize(shipment, { audience: 'STAFF' });
  }

  /* ---------------------------------------------------------- cancellation */

  /**
   * Cancel what has not happened yet. Completed legs stay completed — a parcel
   * that genuinely flew to San Pedro did fly to San Pedro, and rewriting that to
   * tidy up a cancellation would put a lie in the custody chain. A shipment
   * that has already reached DELIVERED/AWAITING_COLLECTION is refused
   * outright (BMPL-300) — by then every leg finished and it has already been
   * settled, so "cancelling" it would falsify a delivered, paid shipment's
   * own record rather than stop anything.
   *
   * The DRIVER's half of every live courier job closes with the shipment's
   * half. A leg row carries two views of one fact — `status` for the shipment,
   * `courierStatus` for the driver — and cancelling only the first left a
   * phantom job in the driver's queue: still listed (the feed filters on
   * `courierStatus` alone), impossible to decline (only legal from ASSIGNED)
   * and impossible to work (pickup fails the sequencing rule against a
   * CANCELLED leg). So the assignment is cleared, the offer history is closed,
   * and the driver is told — exactly what DispatchService.cancel already does
   * for a marketplace delivery.
   *
   * BMPL-183 (owner rule, given verbatim): acceptance is not pickup, and
   * cancellation before ACTUAL custody transfer does not incur the delivery
   * fee. "Actual custody" is read from the custody trail itself
   * (`appendCustody`'s own rows), not inferred from leg status — a leg status
   * is a second, derived source for the same fact, and this method already
   * had one bug from trusting a status snapshot instead of the ledger of what
   * really happened (see the class comment on `isDelivered`/BMPL-300 for the
   * same lesson applied to a different guard). A courier merely accepting an
   * offer (`courierStatus: DRIVER_ACCEPTED`) writes no custody row and leaves
   * `status` at READY — no fee is withheld. The first row with a real
   * `fromHolder` (`startLeg` SENDER/HUB -> DRIVER, or `departLeg` HUB ->
   * CARRIER for a hub-only leg) is the moment somebody actually took the
   * parcel; from then on the fee already earned stands and is not released.
   * What happens to that parcel next — an exception state, a hub hold, a
   * fresh return-to-sender charge — is deliberately NOT built here: the
   * return leg is a new transport service with its own disclosed fee, and no
   * fee has been given by the owner to build it with.
   */
  async cancel(id: string, input: CancelShipmentInput, actor: { userId: string; isStaff: boolean }) {
    const { shipment, releasedDriverProfileIds, custodyTransferred } = await this.prisma.$transaction(async (tx) => {
      const s = this.ownShipment(await tx.shipment.findUnique({ where: { id }, include: { legs: true } }), actor, 'Shipment not found.');
      if (s.cancelledAt) throw new BadRequestException('That shipment is already cancelled.');
      // BMPL-300: a shipment that has already delivered has already been
      // settled (see `transition()` below) — drivers and the platform were
      // already paid out of escrow. Refusing here for staff too: nothing
      // about being staff makes it correct to relabel a delivered, paid
      // shipment as cancelled. `s.status` is `isDelivered`'s only input, and
      // it is always what the last `recompute()` wrote — this can never
      // disagree with the fact that decided whether settlement already ran.
      if (this.isDelivered(s.status)) {
        // Same wrong-cause family #880 fixed: `isDelivered` bundles two real
        // endings (DELIVERED and AWAITING_COLLECTION, see its own comment —
        // both are settled, both already ran settlement) into one refusal,
        // but they are not the same fact to the person reading the message.
        // AWAITING_COLLECTION has not been delivered to anyone — the parcel
        // is sitting at a hub, custody with BML, waiting for the recipient
        // to walk in and collect it. Saying "already been delivered" there
        // is false, not merely imprecise.
        throw new BadRequestException(
          s.status === 'AWAITING_COLLECTION'
            ? 'This shipment is ready for the recipient to collect and cannot be cancelled.'
            : 'This shipment has already been delivered and cannot be cancelled.',
        );
      }
      // SHIP-CANCEL-AT-ORIGIN-HUB-INCONSISTENT: the up-front refusal used to
      // be computed from leg STATUS ("is any leg IN_PROGRESS, or EXCEPTION
      // while started") — a snapshot that reads false in the gap between two
      // legs (the first already COMPLETED and handed off to a hub, the next
      // not yet started), even though custody plainly already left the
      // sender. That gap let a self-service cancel through at AT_ORIGIN_HUB
      // specifically — the one custody-transferred stage every other such
      // stage already refuses — with no refund path to match, orphaning the
      // held fee. BMPL-183: read from the custody trail itself instead, the
      // same ledger `custodyTransferred` below already uses for the refund
      // decision. One signal, not two sources for one fact that can
      // disagree — exactly the lesson the class comment on
      // `isDelivered`/BMPL-300 already draws for a different guard. A real
      // transfer is any custody row with a non-null `fromHolder`; the one
      // row every shipment starts with (`null` -> `SENDER`, written at
      // booking) is not a transfer, just the parcel's starting point.
      const custodyTransferred =
        (await tx.custodyEvent.count({ where: { shipmentId: id, fromHolder: { not: null } } })) > 0;
      if (custodyTransferred && !actor.isStaff) {
        throw new BadRequestException('This shipment is already moving. Contact support to stop it.');
      }

      // SHIP-CONCURRENT-CANCEL-TRIPLE-AUDIT: claimed HERE, before any leg or
      // offer write and before the refund decision — not as a late,
      // unconditional `update` every concurrent transaction used to commit in
      // turn. Three simultaneous cancels all read `cancelledAt` as null, all
      // passed every guard above, and all committed their own unconditional
      // shipment write and their own SHIPMENT_CANCELLED audit row for one real
      // cancellation — money stayed correct only because
      // `releaseForShipment` happens to guard itself independently; nothing
      // here protected the shipment record or the audit trail from the same
      // race class `shipmentLeg`'s own writes were already fixed for
      // (SHIP-LEG-CONCURRENT-WRITES/MDF-223). A loser now fails fast, before
      // touching a single leg, offer or wallet hold — the same "already
      // cancelled" refusal the early read-based check above gives, just
      // closing the race window that check alone cannot.
      const claimed = await tx.shipment.updateMany({
        where: { id, cancelledAt: null },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: input.reason },
      });
      if (claimed.count === 0) {
        throw new BadRequestException('That shipment is already cancelled.');
      }

      // Who is being released. Read BEFORE the rows are rewritten — afterwards
      // there is nobody left on the leg to notify. Covers a driver who merely
      // holds the offer (ASSIGNED) as well as one who accepted: both have the
      // job in their feed, so both must see it leave.
      const released = s.legs.filter(
        (l) => l.assignedDriverProfileId != null && l.status !== 'COMPLETED' && l.status !== 'CANCELLED',
      );

      // Close the driver's half of any leg a driver has ever seen: the courier
      // view goes terminal, the assignment and the offer window are cleared.
      // EXCEPTION is in both lists deliberately. It is a live state, not
      // history: a leg stuck in exception still has a driver's half that must
      // close with the shipment's, and leaving it out stranded exactly the
      // phantom job this block exists to prevent — listed in the driver's feed
      // (which filters on courierStatus alone), impossible to work, impossible
      // to decline. Completed legs stay completed, as ever.
      await tx.shipmentLeg.updateMany({
        where: {
          shipmentId: id,
          status: { in: ['PENDING', 'READY', 'IN_PROGRESS', 'EXCEPTION'] },
          OR: [{ assignedDriverProfileId: { not: null } }, { courierStatus: { not: null } }],
        },
        data: {
          courierStatus: 'CANCELLED',
          assignedDriverProfileId: null,
          assignedVehicleId: null,
          offerExpiresAt: null,
          driverQueuePosition: null,
        },
      });

      await tx.shipmentLeg.updateMany({
        where: { shipmentId: id, status: { in: ['PENDING', 'READY', 'IN_PROGRESS', 'EXCEPTION'] } },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });

      // History closes with the leg, as the delivery side already does for its
      // DeliveryAssignment rows. `endedAt` says when; the audit row below says
      // why. (ShipmentLegOffer has no endReason column; declineReason is left
      // alone because a cancellation is not a decline.)
      await tx.shipmentLegOffer.updateMany({
        where: { shipmentLeg: { shipmentId: id }, status: { in: ['ACTIVE', 'ACCEPTED'] } },
        data: { status: 'CANCELLED', endedAt: new Date() },
      });

      // Give the money back — but only when nobody actually took the parcel
      // yet (BMPL-183). Before custody, the release is idempotent and returns
      // the whole amount, exactly as it always has. Once custody has
      // transferred, the fee already earned stands: this is not a second
      // charge and not a settlement, it is simply the absence of a release —
      // no wallet mutation happens on this branch at all, staff or customer.
      // Reversing it later (or charging a new fee for a return trip) is the
      // still-blocked return-leg work, not this one.
      if (!custodyTransferred) {
        await this.payments.releaseForShipment(tx, id, actor.userId);
      }
      // The shipment row itself was already claimed above — re-read rather
      // than write it a second time, so there is exactly one write to this
      // row per real cancellation, not two.
      const updated = await tx.shipment.findUniqueOrThrow({ where: { id }, include: SHIPMENT_INCLUDE });
      return {
        shipment: updated,
        releasedDriverProfileIds: [...new Set(released.map((l) => l.assignedDriverProfileId!))],
        custodyTransferred,
      };
    });

    await this.audit.record({
      action: 'SHIPMENT_CANCELLED',
      actorId: actor.userId,
      reason: input.reason,
      newValue: {
        shipmentId: shipment.id,
        reference: shipment.reference,
        releasedDriverProfileIds,
        // BMPL-183: whether the delivery fee was released (false) or stands
        // because custody had already transferred (true) — the fact this
        // whole card exists to get right, worth being able to read back.
        custodyTransferred,
      },
    });

    // Tell the released drivers, after the commit — a notification for a
    // cancellation that rolled back would be a lie. The payload deliberately
    // carries no driverJobId and no reference: the job no longer resolves for
    // this driver, and a notification that deep-links to a 404 is worse than
    // one that links nowhere. The reference lives in the words instead.
    if (releasedDriverProfileIds.length > 0) {
      const profiles = await this.prisma.driverProfile.findMany({
        where: { id: { in: releasedDriverProfileIds } },
        select: { userId: true },
      });
      await this.notifications.notifyUsers(
        profiles.map((p) => p.userId),
        {
          type: 'MARKETPLACE',
          category: 'DELIVERY',
          event: 'SHIPMENT_LEG_CANCELLED',
          title: 'Job cancelled',
          body: `Shipment ${shipment.reference} was cancelled. The job has been removed from your queue.`,
          data: { shipmentId: shipment.id },
        },
      );
    }
    return this.serialize(shipment, { audience: actor.isStaff ? 'STAFF' : 'CUSTOMER' });
  }

  /**
   * BMPL-284/285/288 + Edward requirement 11 (unblocked by BMPL-179): replace
   * the CALLER's own role(s)' availability windows in one call — same
   * "replace all, not patch one row" shape as setHubWeeklyHours: a window no
   * longer submitted is gone, never a stale row sitting beside new ones.
   *
   * WHO MAY TOUCH WHOSE WINDOW is the authorization rule, not merely "who
   * may call this at all" — that was the bug (BMPL-288's own deferred
   * decision, recorded on that card): the whole call used to 404 on anyone
   * but the sender before it ever looked at which role's window was being
   * set, so a recipient with a genuine BML account still could not set
   * their own.
   *   - The booking customer (SENDER) may set or clear EITHER role's window
   *     — unchanged. They book for a recipient who may never hold an
   *     account, so they remain the fallback authority for both.
   *   - A genuinely LINKED recipient (`shipment.recipientUserId ===
   *     actor.userId`, set only by the audited `claimAsRecipient` step) may
   *     set or clear ONLY the RECIPIENT role's window. Never derived from
   *     holding the tracking token: a token holder who has not claimed is
   *     not a recipient for this purpose (owner ruling 12) — checking the
   *     LINK rather than the token is the one thing that makes exposing
   *     this to an unauthenticated-by-role caller safe at all.
   *   - Anyone else gets the same neutral 404 the rest of this file uses
   *     for "not yours", never a 403 that would confirm the shipment
   *     exists to a stranger.
   *
   * THE WRITE ITSELF is scoped to the caller's own allowed role(s) —
   * deleting only `{shipmentId, role: IN allowedRoles}`, never the whole
   * shipment's rows — so a recipient setting their own window can never
   * wipe the sender's, and vice versa. For the sender this changes nothing
   * observable (their allowed roles are still both, so the delete still
   * spans the same two rows it always did); for a recipient it is the only
   * thing that makes a second, independent caller safe to add to a
   * replace-all endpoint at all.
   *
   * GATING, per BMPL-284's own authorization finding, UNCHANGED and applied
   * identically regardless of who is calling — a recipient gets the same
   * rule as the sender, not a softer one: a role's window may only be set
   * or changed while the leg that role governs has not started (SENDER ->
   * FIRST_MILE or, on a door-to-door DIRECT leg, that leg; RECIPIENT ->
   * LAST_MILE or that same DIRECT leg). CLEARING is exempt from this:
   * dropping a role from the submitted set only widens back toward "no
   * constraint", which is always safe, so a role whose leg has already
   * started may still be cleared (by simply not including it), just never
   * newly set.
   *
   * DELIVERY LOCATION IS DELIBERATELY NOT HERE. Ruling 11 permits a
   * recipient-updated availability window explicitly; it permits a changed
   * delivery location only "where policy permits", and no policy has been
   * given for changing a destination address after booking — a different
   * address can mean a different district, a different fee and a different
   * courier. That is custody and pricing territory this card does not
   * decide.
   */
  /**
   * Edward-reported dead end, recovery-path half: the sender's own way to
   * add or correct the recipient's name/phone/email already on file for an
   * EXISTING shipment — in particular, the email
   * `requestDeliveryCodeEmail`/`requestCollectionCodeEmail` depend on to
   * give an unlinked recipient (no BML account) any automatic way to
   * retrieve their code at all. `runCreate`'s own `fulfilmentNotices` catch
   * this at booking time when the sender is still filling in the form; this
   * is the one place it can still be fixed afterward.
   *
   * Authorized on `customerUserId`, the authenticated caller's own user id
   * (apps/api CLAUDE.md §2) — never the recipientToken, and never a value
   * from the request body. Ownership is checked inline, the permitted
   * single-call-site form (apps/api CLAUDE.md §3): this is the only caller.
   *
   * ADDITIVE ONLY, by construction: this writes `destinationName` /
   * `destinationPhone` / `destinationEmail` and nothing else. It never
   * reads `handoffPin`/`collectionPin`, and the `serialize()` call at the
   * end goes through the SAME `audience: 'CUSTOMER'` redaction every other
   * sender-facing read already uses — a sender who corrects the recipient's
   * email here is exactly as blind to the code afterward as before.
   *
   * SELF-REDIRECT GUARD: a sender who learns the recipientToken (already
   * returned to them as `recipientTrackingToken`) and sets the recipient's
   * email to their OWN account email could otherwise use the unlinked-
   * recipient email flow (`requestDeliveryCodeEmail`/`revealDeliveryCode`)
   * to read the code themselves, defeating the entire point of a recipient-
   * held code. This refuses that one case explicitly. It is NOT a new risk
   * this endpoint invents — a sender could already set the recipient's
   * email to their own at the ORIGINAL booking (`create()`), where no
   * equivalent check exists today; closing that pre-existing booking-time
   * version of the same gap is a separate, larger decision (the booking
   * form has no account-email comparison to make at that point for a
   * not-yet-registered sender in every case) and is out of scope here. This
   * guard narrows the specific channel this card adds, nothing wider.
   */
  async updateRecipientContact(reference: string, userId: string, input: UpdateRecipientContactInput) {
    const shipment = await this.prisma.shipment.findUnique({ where: { reference }, include: SHIPMENT_INCLUDE });
    // Intentionally narrower than ownShipment() (:1299) — no staff bypass. This is the sender's own
    // self-service correction, not a staff action, so the check stays inline rather than calling a
    // helper that would let staff through too. See ownShipment()'s own comment for why. (MDF-1436)
    if (!shipment || shipment.customerUserId !== userId) throw new NotFoundException('No shipment with that reference.');
    if (!RECIPIENT_CONTACT_EDITABLE_STATUSES.includes(shipment.status)) {
      throw new BadRequestException('This shipment is already finished, so its recipient contact details can no longer be changed.');
    }

    if (input.email !== undefined) {
      const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (me && normalizeEmail(me.email) === normalizeEmail(input.email)) {
        throw new BadRequestException(
          "The recipient's email cannot be your own account email — the delivery code is for whoever receives the parcel, not the sender.",
        );
      }
    }

    // MDF-1844: an unlock token already mailed to the old address must die with
    // it, and the new address must not wait out the old one's cooldown (which
    // starts even when there was no address to send to).
    const emailChanged = input.email !== undefined && normalizeEmail(input.email) !== normalizeEmail(shipment.destinationEmail);
    const phoneChanged = input.phone !== undefined && normalizePhone(input.phone) !== normalizePhone(shipment.destinationPhone);
    let unlinkedRecipientUserId: string | null = null;
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.shipment.update({
      where: { id: shipment.id },
      data: {
        ...(input.name !== undefined ? { destinationName: input.name } : {}),
        ...(input.phone !== undefined ? { destinationPhone: input.phone } : {}),
        ...(input.email !== undefined ? { destinationEmail: input.email } : {}),
        ...(emailChanged
          ? {
              deliveryCodeRevealToken: null,
              deliveryCodeRevealTokenExpiresAt: null,
              deliveryCodeRevealRequestedAt: null,
              collectionCodeRevealToken: null,
              collectionCodeRevealTokenExpiresAt: null,
              collectionCodeRevealRequestedAt: null,
            }
          : {}),
      },
      include: SHIPMENT_INCLUDE,
      });
      // MDF-1875: a linked account must still pass the rule that let it link
      // (claimAsRecipient: email or phone matches). Read from the updated row,
      // inside the transaction, so a claim landing just before is seen.
      if (!(emailChanged || phoneChanged) || !row.recipientUserId) return row;
      const linked = await tx.user.findUnique({ where: { id: row.recipientUserId }, select: { email: true, phone: true } });
      const email = normalizeEmail(linked?.email);
      const phone = normalizePhone(linked?.phone);
      if ((email != null && email === normalizeEmail(row.destinationEmail)) || (phone != null && phone === normalizePhone(row.destinationPhone))) {
        return row;
      }
      unlinkedRecipientUserId = row.recipientUserId;
      await this.unlinkRecipient(tx, row.id, { actorId: null, cause: 'SENDER_CONTACT_CHANGE' });
      return tx.shipment.findUniqueOrThrow({ where: { id: row.id }, include: SHIPMENT_INCLUDE });
    });
    if (unlinkedRecipientUserId) await this.sendRecipientInstruction(updated);

    await this.audit.record({
      action: 'SHIPMENT_RECIPIENT_CONTACT_UPDATED',
      actorId: userId,
      // MDF-1844: a sender who controls the address can obtain the code, so
      // this records the change rather than blocking it (a sender may properly
      // be their own recipient). Addresses stay in the audit log only.
      previousValue: emailChanged ? { email: shipment.destinationEmail } : undefined,
      newValue: {
        ...(emailChanged
          ? {
              email: input.email,
              unlockCodeHadBeenSent:
                !!shipment.destinationEmail && !!(shipment.deliveryCodeRevealRequestedAt || shipment.collectionCodeRevealRequestedAt),
            }
          : {}),
        shipmentId: shipment.id,
        reference: shipment.reference,
        ...(unlinkedRecipientUserId ? { unlinkedRecipientUserId } : {}),
        fieldsChanged: Object.keys(input),
        // Specifically callable out: this is the one fact that matters for
        // the gap this card closes — did a shipment that had no delivery-
        // code email channel just get one.
        emailChannelAdded: input.email !== undefined && !shipment.destinationEmail && !!input.email,
      },
    });

    return this.serialize(updated, { audience: 'CUSTOMER' });
  }

  /**
   * MDF-1875: the one way a linked recipient comes off a shipment. Besides the
   * link, it replaces every code that account could read (collection code,
   * door-delivery code) and cancels outstanding reveal tokens: a code a wrong
   * person has seen is compromised. The sender's pickup code is untouched, and
   * so are the attempt counters — unlinking must never clear a lock.
   */
  private async unlinkRecipient(
    tx: Prisma.TransactionClient,
    shipmentId: string,
    opts: { actorId: string | null; cause: 'SENDER_CONTACT_CHANGE' | 'STAFF'; reason?: string; clearContact?: { email?: null; phone?: null } },
  ) {
    const s = await tx.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
      select: {
        reference: true,
        recipientUserId: true,
        collectedAt: true,
        collectionPinGrandfathered: true,
        legs: { select: { id: true, kind: true, status: true } },
      },
    });
    const replaceCollection = !s.collectedAt && !s.collectionPinGrandfathered;
    const deliveryLegs = s.legs.filter(
      (l) => (l.kind === 'LAST_MILE' || l.kind === 'DIRECT') && l.status !== 'COMPLETED' && l.status !== 'CANCELLED',
    );
    for (const leg of deliveryLegs) {
      await tx.shipmentLeg.update({ where: { id: leg.id }, data: { handoffPin: this.genPin() } });
    }
    await tx.shipment.update({
      where: { id: shipmentId },
      data: {
        recipientUserId: null,
        recipientClaimedAt: null,
        ...(replaceCollection ? { collectionPin: this.genPin() } : {}),
        ...(opts.clearContact && 'email' in opts.clearContact ? { destinationEmail: null } : {}),
        ...(opts.clearContact && 'phone' in opts.clearContact ? { destinationPhone: null } : {}),
        deliveryCodeRevealToken: null,
        deliveryCodeRevealTokenExpiresAt: null,
        deliveryCodeRevealRequestedAt: null,
        collectionCodeRevealToken: null,
        collectionCodeRevealTokenExpiresAt: null,
        collectionCodeRevealRequestedAt: null,
      },
    });
    await this.audit.record(
      {
        action: 'SHIPMENT_RECIPIENT_UNLINKED',
        actorId: opts.actorId,
        reason: opts.reason,
        newValue: {
          shipmentId,
          reference: s.reference,
          cause: opts.cause,
          unlinkedRecipientUserId: s.recipientUserId,
          deliveryCodeReplaced: deliveryLegs.length > 0,
          collectionCodeReplaced: replaceCollection,
        },
      },
      tx,
    );
  }

  /** Tells the recipient on file where to get their code. Never carries one.
   *  Returns false when there is no email on file (no SMS exists here). */
  private async sendRecipientInstruction(s: { id: string; reference: string; destinationEmail: string | null; recipientToken: string | null }) {
    if (!s.destinationEmail || !s.recipientToken) return false;
    const result = await this.email.sendDetailed({
      to: s.destinationEmail,
      subject: `Shipment ${s.reference}: get your current code`,
      body: `You are listed as the recipient of shipment ${s.reference}. Any code for it that you were given before no longer works. Get your current code from your tracking page: ${this.env.NEXT_PUBLIC_SITE_URL}/track/${s.recipientToken}\n\nThis email does not contain a code.`,
    });
    await this.audit.record({
      action: 'SHIPMENT_RECIPIENT_INSTRUCTION_SENT',
      newValue: { shipmentId: s.id, reference: s.reference, delivered: result.delivered, outcome: result.outcome },
    });
    return result.delivered;
  }

  /** MDF-1875: staff take a wrong recipient off a shipment. Also clears the
   *  contact detail that account matched on, or it could simply link again. */
  async unlinkRecipientByStaff(id: string, note: string, actor: { userId: string }) {
    const s = await this.prisma.$transaction(async (tx) => {
      // Row lock: two operators must not both unlink, and a second rotation
      // would silently replace the code the first one just issued.
      await tx.$queryRaw`SELECT id FROM shipments WHERE id = ${id} FOR UPDATE`;
      const row = await tx.shipment.findUnique({
        where: { id },
        select: { recipientUserId: true, destinationEmail: true, destinationPhone: true },
      });
      if (!row) throw new NotFoundException('Shipment not found.');
      if (!row.recipientUserId) throw new BadRequestException('No account is linked to this shipment as its recipient.');
      const linked = await tx.user.findUnique({ where: { id: row.recipientUserId }, select: { email: true, phone: true } });
      const email = normalizeEmail(linked?.email);
      const phone = normalizePhone(linked?.phone);
      await this.unlinkRecipient(tx, id, {
        actorId: actor.userId,
        cause: 'STAFF',
        reason: note,
        clearContact: {
          ...(email != null && email === normalizeEmail(row.destinationEmail) ? { email: null } : {}),
          ...(phone != null && phone === normalizePhone(row.destinationPhone) ? { phone: null } : {}),
        },
      });
      return tx.shipment.findUniqueOrThrow({
        where: { id },
        select: { id: true, reference: true, destinationEmail: true, recipientToken: true },
      });
    });
    return { shipmentId: s.id, reference: s.reference, instructionSent: await this.sendRecipientInstruction(s) };
  }

  async setAvailabilityWindows(id: string, input: SetAvailabilityWindowsInput, actor: { userId: string }) {
    const shipment = await this.prisma.shipment.findUnique({ where: { id }, include: { legs: true } });
    if (!shipment) throw new NotFoundException('Shipment not found.');

    const isSender = shipment.customerUserId === actor.userId;
    const isRecipient = !isSender && shipment.recipientUserId === actor.userId;
    if (!isSender && !isRecipient) throw new NotFoundException('Shipment not found.');

    const allowedRoles: AvailabilityWindowRole[] = isSender ? ['SENDER', 'RECIPIENT'] : ['RECIPIENT'];
    const submittedRoles = new Set(input.windows.map((w) => w.role));
    for (const role of submittedRoles) {
      if (!allowedRoles.includes(role)) {
        throw new BadRequestException(
          role === 'SENDER'
            ? "Only the sender's own account can set the pickup window."
            : 'You can only set the delivery window for your own account.',
        );
      }
    }

    const NOT_STARTED: LegStatus[] = ['PENDING', 'READY'];
    const direct = shipment.legs.find((l) => l.kind === 'DIRECT');
    const firstMile = shipment.legs.find((l) => l.kind === 'FIRST_MILE');
    const lastMile = shipment.legs.find((l) => l.kind === 'LAST_MILE');

    if (submittedRoles.has('SENDER')) {
      const leg = direct ?? firstMile;
      if (!leg) throw new BadRequestException('This shipment has no pickup leg for a sender window to apply to.');
      if (!NOT_STARTED.includes(leg.status)) {
        throw new BadRequestException('The pickup has already started; its window can no longer be changed.');
      }
    }
    if (submittedRoles.has('RECIPIENT')) {
      const leg = direct ?? lastMile;
      if (!leg) throw new BadRequestException('This shipment has no delivery leg for a recipient window to apply to.');
      if (!NOT_STARTED.includes(leg.status)) {
        throw new BadRequestException('The delivery has already started; its window can no longer be changed.');
      }
    }

    await this.prisma.$transaction([
      this.prisma.shipmentAvailabilityWindow.deleteMany({ where: { shipmentId: id, role: { in: allowedRoles } } }),
      this.prisma.shipmentAvailabilityWindow.createMany({
        data: input.windows.map((w) => ({ shipmentId: id, role: w.role, startTime: w.startTime, endTime: w.endTime })),
      }),
    ]);
    await this.audit.record({
      action: 'SHIPMENT_AVAILABILITY_WINDOWS_SET',
      actorId: actor.userId,
      newValue: {
        shipmentId: id,
        reference: shipment.reference,
        actorRole: isSender ? 'SENDER' : 'RECIPIENT',
        windows: input.windows,
      },
    });

    // Edward requirement 12 (owner priority): a window is one of the
    // configured signals `estimateShipmentEta` anchors LAST_MILE/DIRECT to
    // (projectLastMile/projectDirect, packages/shared/src/shipment-eta.ts),
    // so replacing it can genuinely move the baseline the same way a
    // carrier's own `scheduleLeg` commitment or a real `transition()` can —
    // this was the gap: those two were `noticeEtaChange`'s only callers,
    // and this write reached neither, so a window change silently moved the
    // real ETA while the customer went on believing the old one.
    const fresh = await this.prisma.shipment.findUniqueOrThrow({ where: { id }, include: SHIPMENT_INCLUDE });
    const payload = await this.serialize(fresh, { audience: 'CUSTOMER' });
    await this.noticeEtaChange(fresh, payload.eta);

    if (isSender) {
      return payload;
    }

    // The recipient's own ack: exactly what is now stored for THEIR role,
    // never the sender's row or any other shipment field. A write
    // confirmation, not a widened read — deliberately NOT routed through
    // `recipientView()`, whose allowlist is pinned identical whether reached
    // by token or by account (recipient-tracking.integration.spec.ts); an
    // authenticated-only field like this one would break that parity rather
    // than extend it.
    const myWindows = await this.prisma.shipmentAvailabilityWindow.findMany({
      where: { shipmentId: id, role: 'RECIPIENT' },
      orderBy: { startTime: 'asc' },
      select: { startTime: true, endTime: true },
    });
    return { reference: shipment.reference, windows: myWindows };
  }

  /**
   * The thin recipient-facing entry point: resolves the shipment's public
   * `reference` to its internal id (the recipient does not otherwise know
   * or need it) and defers the REAL authorization check — is this account
   * genuinely linked as recipient? — to `setAvailabilityWindows` itself, so
   * there is exactly one place that decision is made.
   */
  async setRecipientAvailabilityWindows(reference: string, input: SetAvailabilityWindowsInput, actor: { userId: string }) {
    const s = await this.prisma.shipment.findUnique({ where: { reference }, select: { id: true } });
    if (!s) throw new NotFoundException('No shipment with that reference.');
    return this.setAvailabilityWindows(s.id, input, actor);
  }

  /**
   * A linked recipient's own currently-stored delivery window — read-only,
   * scoped to their own RECIPIENT-role rows, never the sender's. Same
   * genuinely-linked gate as the write path: `recipientUserId`, never the
   * token.
   */
  async recipientAvailabilityWindow(reference: string, userId: string) {
    const s = await this.prisma.shipment.findUnique({ where: { reference }, select: { id: true, recipientUserId: true } });
    if (!s || s.recipientUserId !== userId) throw new NotFoundException('No shipment with that reference.');
    const windows = await this.prisma.shipmentAvailabilityWindow.findMany({
      where: { shipmentId: s.id, role: 'RECIPIENT' },
      orderBy: { startTime: 'asc' },
      select: { startTime: true, endTime: true },
    });
    return { reference, windows };
  }

  /**
   * CLOSE-2: a genuinely linked recipient's own copy of their delivery
   * (handoff) code — the gap `recipientView()`'s own deliberate exclusion
   * leaves open. That exclusion is correct and untouched: its header says
   * "the two-party handoff survives a leaked link only if the link cannot
   * complete one," which is about the ANONYMOUS token view. A recipient who
   * has been through the audited `claimAsRecipient` step is a materially
   * stronger authorization than merely holding the link, so this is its own
   * narrow method — deliberately NOT folded into `recipientView()` or
   * `trackAsRecipient()`, exactly as `setAvailabilityWindows`'s own recipient
   * ack already is not (that method's own comment: "an authenticated-only
   * field like this one would break that parity rather than extend it").
   * Same genuinely-linked gate (`recipientUserId`) every other recipient-
   * account method in this file uses.
   *
   * Reuses `pinFor`'s exact reveal rule — hidden once the leg is
   * COMPLETED/CANCELLED, never shown for a hub-ending leg — so a recipient
   * is never shown anything the sender's own `serialize()` view would not
   * also show them. Every read is audited, same standard the existing staff
   * `revealHandoffPin` already holds itself to.
   */
  async recipientDeliveryCode(reference: string, userId: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { reference },
      select: {
        id: true,
        recipientUserId: true,
        service: true,
        legs: { select: { kind: true, status: true, handoffPin: true } },
      },
    });
    if (!s || s.recipientUserId !== userId) throw new NotFoundException('No shipment with that reference.');

    const endsAtHub = !needsLastMile(s.service);
    const leg = s.legs.find((l) => (l.kind === 'LAST_MILE' || l.kind === 'DIRECT') && l.status !== 'CANCELLED') ?? null;
    const deliveryCode = leg ? this.pinFor(leg, 'CUSTOMER', endsAtHub) : null;

    await this.audit.record({
      action: 'SHIPMENT_HANDOFF_PIN_REVEALED',
      actorId: userId,
      newValue: { shipmentId: s.id, reference, revealedTo: 'RECIPIENT' },
    });
    return { reference, deliveryCode };
  }

  /**
   * MDF-709, piece 1: the exact counterpart to `recipientDeliveryCode`
   * above, for a shipment that ends AT A HUB instead of at a door. The gap
   * this closes: `track()`'s CUSTOMER audience reaches only `customerUserId`
   * (the sender/booker) — a linked RECIPIENT calling it gets the same 404 a
   * stranger would, same as every other recipient-facing read in this file
   * (`trackAsRecipient`, `recipientDeliveryCode`, `recipientAvailabilityWindow`).
   * So CUSTOMER audience does NOT reach the recipient today, and the fix is
   * the same one already established for the delivery code: a dedicated,
   * narrowly-scoped method, never a widened `track()` check.
   *
   * Reuses `serialize()`'s own exact CUSTOMER-audience gate for
   * `collectionCode` (`:4639-4642` as of this card) rather than re-deriving
   * it: null once collected, cancelled-equivalent, or grandfathered, live
   * only while genuinely `AWAITING_COLLECTION`. Every read is audited, same
   * standard `recipientDeliveryCode`/`revealHandoffPin` already hold
   * themselves to.
   */
  async recipientCollectionCode(reference: string, userId: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { reference },
      select: {
        id: true,
        recipientUserId: true,
        status: true,
        collectedAt: true,
        collectionPin: true,
        collectionPinGrandfathered: true,
        collectionVerificationStatus: true,
      },
    });
    if (!s || s.recipientUserId !== userId) throw new NotFoundException('No shipment with that reference.');

    // MDF-926: this route is a different, narrower path than serialize()'s
    // own CUSTOMER audience — it had never picked up that method's own
    // FAILED-lockout gate, so a locked-out recipient asking HERE was still
    // handed the real, no-longer-valid code. Same gate, same coarse
    // sentence, same reasoning as COLLECTION_LOCKED_CUSTOMER_MESSAGE's own
    // doc comment: never the attempt count or the raw status.
    const locked = s.collectionVerificationStatus === 'FAILED';
    const collectionCode =
      s.status !== 'AWAITING_COLLECTION' || s.collectedAt || s.collectionPinGrandfathered || locked ? null : s.collectionPin;
    const collectionHoldMessage =
      s.status === 'AWAITING_COLLECTION' && !s.collectedAt && !s.collectionPinGrandfathered && locked
        ? ShipmentService.COLLECTION_LOCKED_CUSTOMER_MESSAGE
        : null;

    await this.audit.record({
      action: 'SHIPMENT_COLLECTION_CODE_REVEALED',
      actorId: userId,
      newValue: { shipmentId: s.id, reference, revealedTo: 'RECIPIENT' },
    });
    return { reference, collectionCode, collectionHoldMessage };
  }

  /**
   * CLOSE-2, unlinked-recipient path, step 1 of 2: email a fresh, short-lived,
   * single-use reveal token to the shipment's ON-FILE `destinationEmail` —
   * never a client-supplied address, the same non-oracle discipline
   * `claimAsRecipient` already uses for its own matching signal. Holding the
   * public `recipientToken` (Ruling 12: proves possession of the link,
   * never identity) is enough to trigger this, because the response is the
   * SAME neutral shape whatever is actually on file: a leaked link can
   * cause at most one email to the LEGITIMATE recipient's own already-known
   * inbox, never a direct reveal — only `revealDeliveryCode` below, gated on
   * a second, separately-delivered token, can do that.
   *
   * No paid SMS exists in this system and none is added here (owner ruling)
   * — a recipient with no account and no email on file has no automatic
   * path through this endpoint at all. That is a known, reported boundary,
   * not silently papered over with an invented channel.
   *
   * CLOSE-19: the audit row records the send OUTCOME (`delivered`/`outcome`
   * from `EmailService.sendDetailed()`), not just that a request happened.
   * Before this, the row fired unconditionally regardless of whether the
   * email was ever accepted by the provider — a recipient whose mail
   * silently failed had no code and nobody, not an admin, not the sender,
   * could tell the difference from a request nobody had made. No retry: one
   * request is still exactly one send attempt, recorded honestly.
   */
  async requestDeliveryCodeEmail(token: string): Promise<{ requested: true }> {
    const s = await this.prisma.shipment.findUnique({
      where: { recipientToken: token },
      select: { id: true, reference: true, destinationEmail: true, deliveryCodeRevealRequestedAt: true },
    });
    if (!s) throw new NotFoundException('No shipment for that link.');

    const cooldownUntil = s.deliveryCodeRevealRequestedAt
      ? new Date(s.deliveryCodeRevealRequestedAt.getTime() + DELIVERY_CODE_REVEAL_COOLDOWN_MINUTES * 60_000)
      : null;
    // Same neutral response during the cooldown as a genuine send — telling
    // the caller "you already asked" would be a timing oracle on top of the
    // one `recipientToken` already necessarily carries.
    if (cooldownUntil && cooldownUntil > new Date()) return { requested: true };

    if (s.destinationEmail) {
      const revealToken = this.generateDeliveryCodeRevealToken();
      const expiresAt = new Date(Date.now() + DELIVERY_CODE_REVEAL_TTL_MINUTES * 60_000);
      // Written only while the address is still the one read above, so a
      // correction landing in between cannot leave a live token at the old one.
      const stored = await this.prisma.shipment.updateMany({
        where: { id: s.id, destinationEmail: s.destinationEmail },
        data: {
          deliveryCodeRevealToken: revealToken,
          deliveryCodeRevealTokenExpiresAt: expiresAt,
          deliveryCodeRevealRequestedAt: new Date(),
        },
      });
      if (stored.count === 0) return { requested: true };
      // CLOSE-19: sendDetailed(), not send() — the plain boolean told nobody
      // apart from the Nest logger whether this actually reached Resend. The
      // outcome is recorded below in the SAME audit row rather than a new
      // action or a retry: a failed send is still exactly one send attempt.
      const subject = `Your delivery code for shipment ${s.reference}`;
      // MDF-709 adjacent tightening (optional, Stanley flagged this one as
      // harmless but equally loose): this token is NOT the delivery code
      // either — same "enter it on the tracking page to reveal the real
      // code" shape as the collection-code email above.
      const body = `Enter this code on your shipment's tracking page to see your delivery code: ${revealToken}\n\nThis is NOT the code to give your driver — it only unlocks your tracking page so you can see your own delivery code there. It expires in ${DELIVERY_CODE_REVEAL_TTL_MINUTES} minutes and can only be used once. If you did not request this, you can ignore this email.`;
      // MDF-709 follow-up: the dev mailbox capture lives inside
      // EmailService.sendDetailed itself now, for every caller — this is
      // the flow whose absence from it was the actual root cause of the
      // 404 Stanley found (nothing had ever recorded this send anywhere).
      const sendResult = await this.email.sendDetailed({ to: s.destinationEmail, subject, body });
      await this.audit.record({
        action: 'SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED',
        newValue: {
          shipmentId: s.id,
          reference: s.reference,
          delivered: sendResult.delivered,
          outcome: sendResult.outcome,
        },
      });
    } else {
      // Still record the cooldown timestamp so a repeated request against a
      // shipment with no email on file cannot be used to distinguish that
      // case by timing either — same neutral response, same side effect
      // shape, whether or not there was anything to send.
      await this.prisma.shipment.update({ where: { id: s.id }, data: { deliveryCodeRevealRequestedAt: new Date() } });
      // Edward-reported dead end: this branch used to record NOTHING — the
      // one case where the request can never be fulfilled (no email to send
      // to) was the one case nobody, not an admin, not the sender, could
      // later tell had ever happened. This method's own doc comment above
      // already claimed the record "fires on the request alone, whether or
      // not an email was actually on file" — the code just never did it.
      // Reuses the SAME action the real-send branch writes, exactly as that
      // comment always said: a null channel is simply another reason
      // `delivered` came out false, same as `missing_credential` or
      // `provider_error` below, not a materially different event needing
      // its own action. Never a recovery path by itself — see
      // `updateRecipientContact` for the one a sender can actually act on.
      await this.audit.record({
        action: 'SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED',
        newValue: { shipmentId: s.id, reference: s.reference, delivered: false, outcome: 'no_email_on_file' },
      });
    }
    return { requested: true };
  }

  /**
   * CLOSE-2, unlinked-recipient path, step 2 of 2: exchange the emailed
   * reveal token for the actual code. Single-use — cleared the instant it is
   * spent, so a replayed request cannot read the code a second time — and
   * time-boxed. Deliberately no attempts counter: unlike `handoffPin` or
   * `recipientClaimAttempts`, which gate a short, human-guessable secret,
   * this token carries its own entropy (10 chars, the same 32-symbol
   * alphabet `recipientToken` uses) and was never typed by a human choosing
   * it — a lockout here would protect against a threat that is not the real
   * one, and would only give a legitimate recipient a way to lock themselves
   * out.
   */
  async revealDeliveryCode(token: string, revealToken: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { recipientToken: token },
      select: {
        id: true,
        reference: true,
        service: true,
        deliveryCodeRevealToken: true,
        deliveryCodeRevealTokenExpiresAt: true,
        legs: { select: { kind: true, status: true, handoffPin: true } },
      },
    });
    if (!s) throw new NotFoundException('No shipment for that link.');
    const valid =
      s.deliveryCodeRevealToken != null &&
      s.deliveryCodeRevealToken === revealToken &&
      s.deliveryCodeRevealTokenExpiresAt != null &&
      s.deliveryCodeRevealTokenExpiresAt > new Date();
    if (!valid) throw new BadRequestException('That code is invalid or has expired. Request a new one.');

    await this.prisma.shipment.update({
      where: { id: s.id },
      data: { deliveryCodeRevealToken: null, deliveryCodeRevealTokenExpiresAt: null },
    });

    const endsAtHub = !needsLastMile(s.service);
    const leg = s.legs.find((l) => (l.kind === 'LAST_MILE' || l.kind === 'DIRECT') && l.status !== 'CANCELLED') ?? null;
    const deliveryCode = leg ? this.pinFor(leg, 'CUSTOMER', endsAtHub) : null;

    await this.audit.record({
      action: 'SHIPMENT_HANDOFF_PIN_REVEALED',
      actorId: null,
      newValue: { shipmentId: s.id, reference: s.reference, revealedTo: 'RECIPIENT_UNLINKED' },
    });
    return { reference: s.reference, deliveryCode };
  }

  private generateDeliveryCodeRevealToken(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 — same alphabet recipientToken uses
    return Array.from({ length: 10 }, () => alphabet[randomInt(0, alphabet.length)]).join('');
  }

  /**
   * MDF-709, piece 2, step 1 of 2: the collection-code counterpart to
   * `requestDeliveryCodeEmail` above — same shipment-level token columns
   * (`collectionCodeRevealToken`/`...TokenExpiresAt`/`...RequestedAt`,
   * kept SEPARATE from the delivery-code ones rather than reused, so a
   * request for one code can never clear or race the other), same
   * `recipientToken`-keyed lookup, same cooldown, same neutral response
   * whether or not an email was actually on file. Reuses
   * `generateDeliveryCodeRevealToken` — its entropy/alphabet has nothing
   * delivery-specific about it, and a second copy of the same ten-line
   * generator would be the duplicate functionality root CLAUDE.md §12 rules
   * out, not a genuinely different concern.
   */
  async requestCollectionCodeEmail(token: string): Promise<{ requested: true }> {
    const s = await this.prisma.shipment.findUnique({
      where: { recipientToken: token },
      select: { id: true, reference: true, destinationEmail: true, collectionCodeRevealRequestedAt: true },
    });
    if (!s) throw new NotFoundException('No shipment for that link.');

    const cooldownUntil = s.collectionCodeRevealRequestedAt
      ? new Date(s.collectionCodeRevealRequestedAt.getTime() + DELIVERY_CODE_REVEAL_COOLDOWN_MINUTES * 60_000)
      : null;
    if (cooldownUntil && cooldownUntil > new Date()) return { requested: true };

    if (s.destinationEmail) {
      const revealToken = this.generateDeliveryCodeRevealToken();
      const expiresAt = new Date(Date.now() + DELIVERY_CODE_REVEAL_TTL_MINUTES * 60_000);
      // Written only while the address is still the one read above, so a
      // correction landing in between cannot leave a live token at the old one.
      const stored = await this.prisma.shipment.updateMany({
        where: { id: s.id, destinationEmail: s.destinationEmail },
        data: {
          collectionCodeRevealToken: revealToken,
          collectionCodeRevealTokenExpiresAt: expiresAt,
          collectionCodeRevealRequestedAt: new Date(),
        },
      });
      if (stored.count === 0) return { requested: true };
      const subject = `Your collection code for shipment ${s.reference}`;
      // MDF-709 follow-up (urgent): this token is NOT the collection code
      // — it only unlocks the tracking page so the real code can be
      // shown there. The old wording ("use this code at the counter")
      // told the recipient to hand the TOKEN to a terminal clerk, who
      // would enter it as the collection code, get refused, and burn one
      // of DELIVERY_PIN_MAX_ATTEMPTS — with no terminal-side unlock at
      // all (that's admin-only). Five obedient attempts following our
      // own email would permanently lock a shipment nobody at the
      // counter could clear. Never say "counter" or imply this token is
      // presentable to staff.
      const body = `Enter this code on your shipment's tracking page to see your collection code: ${revealToken}\n\nThis is NOT your collection code — never give it to a terminal clerk. It only unlocks your tracking page so you can see your own collection code there. It expires in ${DELIVERY_CODE_REVEAL_TTL_MINUTES} minutes and can only be used once. If you did not request this, you can ignore this email.`;
      // Same centralized dev-mailbox capture (EmailService.sendDetailed) as
      // requestDeliveryCodeEmail above — this flow had never been recorded
      // anywhere before, which is exactly how the counter/clerk wording
      // defect shipped with no test able to catch it.
      const sendResult = await this.email.sendDetailed({ to: s.destinationEmail, subject, body });
      await this.audit.record({
        action: 'SHIPMENT_COLLECTION_CODE_EMAIL_REQUESTED',
        newValue: {
          shipmentId: s.id,
          reference: s.reference,
          delivered: sendResult.delivered,
          outcome: sendResult.outcome,
        },
      });
    } else {
      await this.prisma.shipment.update({ where: { id: s.id }, data: { collectionCodeRevealRequestedAt: new Date() } });
      // Edward-reported dead end, collection-code counterpart: same hole,
      // same fix as requestDeliveryCodeEmail's own `else` branch above —
      // a no-email request used to leave no trace at all.
      await this.audit.record({
        action: 'SHIPMENT_COLLECTION_CODE_EMAIL_REQUESTED',
        newValue: { shipmentId: s.id, reference: s.reference, delivered: false, outcome: 'no_email_on_file' },
      });
    }
    return { requested: true };
  }

  /**
   * MDF-709, piece 2, step 2 of 2: exchange the emailed reveal token for the
   * actual collection code. Same single-use, time-boxed, no-attempts-
   * counter shape as `revealDeliveryCode` above, for the identical
   * reasoning (the token carries its own entropy; a lockout here would only
   * let a legitimate recipient lock themselves out). Re-checks the SAME
   * status/collected/grandfathered/FAILED-lockout gate `recipientCollectionCode`
   * and `serialize()`'s own CUSTOMER audience use — a code requested while
   * AWAITING_COLLECTION but revealed after someone else already collected
   * it (or staff cancelled it, or the lockout fired) must come back null,
   * not the stale value.
   *
   * MDF-926: of the three readers of this value, a reveal-token holder is
   * the LEAST authenticated — no account, no session, just possession of a
   * link plus a mailed token. So the same coarse, count-free sentence
   * matters most here: telling this caller the code is on hold is fine;
   * telling them how many guesses are left anywhere in this system is a
   * brute-force oracle, which is exactly what the lockout exists to deny.
   *
   * MDF-941: the lockout branch alone does NOT consume the reveal token.
   * Every other null-reason here (not yet AWAITING_COLLECTION, already
   * collected, grandfathered) still does, exactly as before — consuming it
   * is what makes this single-use. But a locked-out caller gets nothing
   * usable from this call regardless, so spending their one mailed token
   * just to be told "ask staff" left them needing a brand new email after
   * the hold cleared, even though the original token was still unexpired.
   * The token is still spent the FIRST time this call would otherwise
   * succeed — this is one free pass through the locked window, not a
   * second single-use grant.
   */
  async revealCollectionCode(token: string, revealToken: string) {
    const s = await this.prisma.shipment.findUnique({
      where: { recipientToken: token },
      select: {
        id: true,
        reference: true,
        status: true,
        collectedAt: true,
        collectionPin: true,
        collectionPinGrandfathered: true,
        collectionVerificationStatus: true,
        collectionCodeRevealToken: true,
        collectionCodeRevealTokenExpiresAt: true,
      },
    });
    if (!s) throw new NotFoundException('No shipment for that link.');
    const valid =
      s.collectionCodeRevealToken != null &&
      s.collectionCodeRevealToken === revealToken &&
      s.collectionCodeRevealTokenExpiresAt != null &&
      s.collectionCodeRevealTokenExpiresAt > new Date();
    if (!valid) throw new BadRequestException('That code is invalid or has expired. Request a new one.');

    const locked = s.collectionVerificationStatus === 'FAILED';
    const isLockedOut = s.status === 'AWAITING_COLLECTION' && !s.collectedAt && !s.collectionPinGrandfathered && locked;

    // MDF-941: the lockout branch must NOT consume the token. Without this,
    // a recipient who is locked out burns their one mailed token just by
    // reading the lock message, and needs a brand new one after staff clear
    // the hold even though the original token is still unexpired. Every
    // other null-reason below (already collected, grandfathered, not yet
    // AWAITING_COLLECTION) still consumes the token exactly as before --
    // only this branch is exempt.
    if (!isLockedOut) {
      await this.prisma.shipment.update({
        where: { id: s.id },
        data: { collectionCodeRevealToken: null, collectionCodeRevealTokenExpiresAt: null },
      });
    }

    const collectionCode =
      s.status !== 'AWAITING_COLLECTION' || s.collectedAt || s.collectionPinGrandfathered || locked ? null : s.collectionPin;
    const collectionHoldMessage = isLockedOut ? ShipmentService.COLLECTION_LOCKED_CUSTOMER_MESSAGE : null;

    await this.audit.record({
      action: 'SHIPMENT_COLLECTION_CODE_REVEALED',
      actorId: null,
      newValue: { shipmentId: s.id, reference: s.reference, revealedTo: 'RECIPIENT_UNLINKED' },
    });
    return { reference: s.reference, collectionCode, collectionHoldMessage };
  }

  /* ------------------------------------------------------------- reading */

  /**
   * MDF-243 follow-up: `cancellationReason` is free text written through the
   * SAME method (`cancel()`) by either the customer cancelling their own
   * shipment or staff cancelling on their behalf — the column itself cannot
   * say which. Unlike `exceptionReason`, this one must NOT be blanket-gated:
   * a customer reading back their own stated reason is legitimate and
   * arguably desirable, so the gate has to actually determine authorship,
   * not just hide the field.
   *
   * Authorship is recovered from the one place it IS recorded: the
   * `SHIPMENT_CANCELLED` audit row's `actorId`, correlated via
   * `newValue.shipmentId` (checked: `AuditLog` has no indexed scalar column
   * identifying the subject entity — only `action` and `actorId` are
   * indexed, so the JSON path is the only way in). The ownership guard in
   * `cancel()` (`ownShipment`: a non-staff caller whose id is not `customerUserId` gets
   * NotFoundException) is what makes `actorId === customerUserId` an
   * EXACT test rather than a heuristic: a non-staff caller can only ever
   * reach `cancel()` as the shipment's own customer, so there is no third
   * case to misread.
   *
   * Fails closed on every other outcome, including the one nobody writes a
   * test for: a missing audit row (a historical cancellation from before
   * this gate existed, or any other reason the row isn't there) is
   * UNDETERMINABLE, not "assume customer" — it maps to `false`, same as a
   * staff-authored row.
   *
   * Batched, never per-row: `listMine` can return up to 50 shipments, and
   * Prisma's `JsonFilter` has no `in`/`notIn` (checked against the
   * generated client for the version installed here), so this is one `OR`
   * of per-id equality checks — one query, filtered first by the indexed
   * `action` column — rather than one query per shipment. Skipped entirely
   * when no shipment on the page is both cancelled and reasoned, which is
   * the overwhelmingly common case.
   */
  private async cancellationAuthorshipFor(
    shipments: Array<{ id: string; cancellationReason: string | null; customerUserId: string | null }>,
  ): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const candidates = shipments.filter((s) => s.cancellationReason != null);
    if (candidates.length === 0) return result; // zero extra queries — the common case
    const rows = await this.prisma.auditLog.findMany({
      where: {
        action: 'SHIPMENT_CANCELLED',
        OR: candidates.map((s) => ({ newValue: { path: ['shipmentId'], equals: s.id } })),
      },
      select: { actorId: true, newValue: true },
    });
    const actorByShipmentId = new Map<string, string | null>();
    for (const r of rows) {
      const shipmentId = (r.newValue as { shipmentId?: string } | null)?.shipmentId;
      if (shipmentId) actorByShipmentId.set(shipmentId, r.actorId);
    }
    for (const s of candidates) {
      const actorId = actorByShipmentId.get(s.id);
      result.set(s.id, actorId != null && actorId === s.customerUserId);
    }
    return result;
  }

  /**
   * MDF-926: the one sentence a customer reads once their own collection
   * code has locked out (`verifyCollectionPinOrThrow`'s own 403, five wrong
   * attempts). Nulling `collectionCode` below on its own recreates the same
   * complaint in a new shape — the code silently disappears and the
   * customer still does not know why, so they still travel to the counter
   * and are still refused. This says why, in one coarse, human sentence,
   * without naming the attempt count or the raw `collectionVerificationStatus`
   * — those stay staff-only exactly as the test at
   * apps/api/test/shipping.integration.spec.ts:976-988 already pins; this
   * constant must never grow to include either.
   *
   * LOAD-BEARING FOR apps/web TOO (MDF-942): `CollectionHoldMessageText`
   * (apps/web/components/shipping/CollectionHoldMessage.tsx) cannot import
   * this constant — it is private, and apps/web can't import from apps/api
   * at all — so it finds the trailing phrase "contact support" inside this
   * exact string at runtime, by matching the text, and turns it into a
   * mailto: link. Removing or rewording "contact support" (or changing its
   * case beyond what that component's case-insensitive match already
   * tolerates) silently breaks that link — the sentence still ends up on
   * screen, just without anything to act on — and NO API test will catch
   * it, because the API's own test coverage only exercises this string's
   * content, never what apps/web does with it.
   */
  private static readonly COLLECTION_LOCKED_CUSTOMER_MESSAGE =
    'Too many incorrect codes were entered for this collection. Our team needs to confirm it with you directly before it can be completed — contact support.';

  /**
   * One journey, told once.
   *
   * The handoff PIN is the only field that differs by audience, and it never
   * appears for a customer except on the leg that ends at their own door — that
   * is the code THEY hold, and the driver has to produce it.
   */
  private async serialize(
    s: ShipmentWithGraph,
    opts: {
      audience: 'CUSTOMER' | 'STAFF';
      conversationIds?: Map<string, string>;
      cancellationAuthorship?: Map<string, boolean>;
      hubHours?: Map<string, HubHoursStatusOut>;
    },
  ) {
    const endsAtHub = !needsLastMile(s.service);
    const startsAtHub = !needsFirstMile(s.service);
    const live = s.legs.filter((l) => l.status !== 'CANCELLED');
    const current = live.find((l) => l.status !== 'COMPLETED') ?? null;
    // Callers serving a LIST (listMine) resolve this once across every shipment
    // on the page and pass it in; a single-shipment caller has none to pass, so
    // it is resolved here, bounded to this one shipment's own legs.
    const conversationIds = opts.conversationIds ?? (await this.legConversationIds(s.legs.map((l) => l.id)));
    // Same batching discipline as conversationIds above: a single-shipment
    // caller resolves this bounded to just this one row (0 or 1 candidate),
    // listMine resolves it once for the whole page and passes it in.
    const cancellationAuthorship = opts.cancellationAuthorship ?? (await this.cancellationAuthorshipFor([s]));
    // HUB-HOURS-NO-CONSUMER: the same "single-shipment caller resolves its own
    // small batch, listMine resolves once for the whole page" discipline as
    // conversationIds/cancellationAuthorship above — display/report only,
    // never a gate, and composed from the SAME resolution hubHoursStatus uses.
    const hubIds = [...new Set(s.legs.flatMap((l) => [l.originHub?.id, l.destinationHub?.id]).filter((id): id is string => !!id))];
    const hubHours = opts.hubHours ?? (await this.network.hubHoursStatusBatch(hubIds));
    const eta = await this.etaFor(
      this.toEtaLegInputs(s.legs),
      s.availabilityWindows.map((w) => ({ role: w.role, startTime: w.startTime, endTime: w.endTime })),
    );
    const etaBySequence = new Map(eta.legs.map((l) => [l.sequence, l]));
    // MDF-500: which carrier ORG operates a line-haul leg,
    // staff-only like assignedDriverProfileId just below — a customer gets no
    // operational detail about who BML subcontracts to. Resolved bounded to
    // this one shipment's own legs, same "single-shipment caller resolves its
    // own small batch" discipline as conversationIds/cancellationAuthorship
    // above; skipped entirely for a customer or a shipment with no operator
    // set, so the common case costs nothing extra. A bare id with no name
    // would repeat the exact "opaque id, not a name" defect fixed elsewhere
    // in this admin console — so the business name travels with the id.
    const operatorIds =
      opts.audience === 'STAFF'
        ? [...new Set(s.legs.map((l) => l.operatedByProviderId).filter((id): id is string => id != null))]
        : [];
    const operatorNames = operatorIds.length
      ? new Map(
          (
            await this.prisma.shippingProviderProfile.findMany({
              where: { id: { in: operatorIds } },
              select: { id: true, businessName: true },
            })
          ).map((p) => [p.id, p.businessName]),
        )
      : new Map<string, string>();
    // The sender and staff both already see the whole story here (ownership /
    // permission was checked before `serialize` was ever called) — the pickup
    // photo needs no extra gate on top, same as every other leg field below.
    const legs = await Promise.all(
      s.legs.map(async (l) => ({
        id: l.id,
        sequence: l.sequence,
        kind: l.kind,
        mode: l.mode,
        modeLabel: TRANSPORT_MODE_LABELS[l.mode],
        status: l.status,
        description: l.description,
        priceMinor: money(l.priceMinor),
        durationMinutes: l.durationMinutes,
        isCurrent: current?.id === l.id,
        originHub: l.originHub ? { ...l.originHub, hours: hubHours.get(l.originHub.id) ?? null } : null,
        destinationHub: l.destinationHub ? { ...l.destinationHub, hours: hubHours.get(l.destinationHub.id) ?? null } : null,
        // MDF-849: the LEG's own district — the same value a driver has to be
        // IN to take it (ShipmentDispatchService.districtFor's rule, reused
        // via legOriginDistrict so the two can never drift), never a
        // candidate driver's own declared home district. Staff-only: this
        // exists as the admin assign-driver modal's assignment context, and
        // a customer has no screen that assigns a driver to be in need of it.
        district: opts.audience === 'STAFF' ? legOriginDistrict(l, s.originDistrict) : null,
        carrier: l.carrierName ?? l.route?.carrierName ?? null,
        carrierBookingRef: opts.audience === 'STAFF' ? l.carrierBookingRef : null,
        // Ops must be able to see whether a courier leg already has a driver
        // before acting on it; the courier pipeline is staff-facing detail.
        courierStatus: opts.audience === 'STAFF' ? l.courierStatus : null,
        assignedDriverProfileId: opts.audience === 'STAFF' ? l.assignedDriverProfileId : null,
        // DISPATCH-2: a manual assign deliberately never expires
        // (assignManual sets offerExpiresAt: null on purpose), so nothing
        // else here tells staff a leg has sat ASSIGNED with no answer for
        // days — these two raw timestamps are what a reader derives that
        // from (assignedAt set, acceptedAt still null). Staff-only, same
        // line this serializer already draws field by field above; not
        // secret, just operational detail a customer has no use for.
        assignedAt: opts.audience === 'STAFF' ? l.assignedAt : null,
        acceptedAt: opts.audience === 'STAFF' ? l.acceptedAt : null,
        // MDF-624: the exact expression `listForOps` emits (:1743-1744) for
        // the same fact — not a re-derivation, because `offerExpiresAt`
        // itself is never serialized here, so a two-clause approximation on
        // the detail page silently dropped it and could call a healthy
        // automatic offer (which has its own offerExpiresAt) a stale manual
        // assignment. If these two expressions ever disagree, that is the
        // bug this field exists to prevent — keep them identical.
        manualAssignmentPendingSince:
          opts.audience === 'STAFF' && l.courierStatus === 'ASSIGNED' && l.offerExpiresAt == null && l.acceptedAt == null
            ? l.assignedAt
            : null,
        // P2-PARITY-API: the same two raw markers and the one derived reason
        // `listForOps` (:1669-1670, :1748-1754) already sends on the ops
        // board, now also on this single-shipment detail page — same admin
        // audience both times, so this is staff-gated like every other
        // operational field above, not a new redaction decision. Before this,
        // the board could call a leg "No driver found" while this page showed
        // only the bare leg status for the SAME leg — the admin saw two
        // different descriptions of one fact depending which screen they
        // were on. `needsDriverReason`'s precedence (EXHAUSTED checked before
        // UNAVAILABLE) and its null-on-closed-leg rule are copied verbatim
        // from `listForOps` rather than re-derived, for the same reason
        // `manualAssignmentPendingSince` above already does — if these two
        // expressions ever disagree, that is the bug this field exists to
        // prevent.
        dispatchExhaustedAt: opts.audience === 'STAFF' ? l.dispatchExhaustedAt : null,
        dispatchUnavailableAt: opts.audience === 'STAFF' ? l.dispatchUnavailableAt : null,
        needsDriverReason:
          opts.audience === 'STAFF'
            ? LEG_NEVER_NEEDS_DRIVER_STATUSES.includes(l.status)
              ? null
              : l.dispatchExhaustedAt != null
                ? ('EXHAUSTED' as const)
                : l.dispatchUnavailableAt != null
                  ? ('UNAVAILABLE' as const)
                  : null
            : null,
        // WS-F2-TERMINAL-HOURS: raw marker, staff-only like the two above —
        // see the select comment on listForOps's dispatchDeferredAt for why
        // this is NOT folded into needsDriverReason.
        dispatchDeferredAt: opts.audience === 'STAFF' ? l.dispatchDeferredAt : null,
        // The customer-safe fact a reader needs: this leg is waiting, and
        // (if the resolver can say so) when it is expected to proceed. Shown
        // to EVERY audience, unlike dispatchDeferredAt above — structured
        // data only, never a rendered sentence, and carrying no hub id, hub
        // name, operator note or address, per the owner's explicit ruling
        // that the customer-facing state names no internal identifiers. The
        // relevant hub is the SAME one dispatchLeg's own hub-hours check
        // reads for this leg kind (destinationHub for FIRST_MILE,
        // originHub for LAST_MILE — see shipment-dispatch.service.ts), and
        // `hours` here is the identical resolution that check uses, never a
        // re-derivation — display/report only, same HUB-HOURS-NO-CONSUMER
        // discipline as originHub/destinationHub's own `hours` field above.
        // Null nextOpenDate/nextOpenTime means either the deferral is not a
        // hub-hours one (e.g. an availability-window cause) or the resolver
        // has no open window configured within its own two-week horizon —
        // either way, "say only that it is waiting" is the honest fallback.
        awaitingReopening: (() => {
          if (LEG_NEVER_NEEDS_DRIVER_STATUSES.includes(l.status) || l.dispatchDeferredAt == null) return null;
          const relevantHub = l.kind === 'FIRST_MILE' ? l.destinationHub : l.kind === 'LAST_MILE' ? l.originHub : null;
          const relevantHours = relevantHub ? (hubHours.get(relevantHub.id) ?? null) : null;
          return {
            nextOpenDate: relevantHours?.nextOpen?.date ?? null,
            nextOpenTime: relevantHours?.nextOpen?.openTime ?? null,
          };
        })(),
        // MDF-1709: P2-PARITY-API — the same additive signal `listForOps`
        // sends on the ops board for the SAME leg (see that method's own
        // comment). `l.arrivedAt` is already on this object (SHIPMENT_INCLUDE
        // uses `include`, not `select`, so every leg scalar is present),
        // unlike listForOps which had to add it explicitly.
        awaitingHandoff: legAwaitingHandoff(l),
        // The carrier org operating this LINE_HAUL leg, staff-only — see the
        // batched resolution just above `legs` for why operatorName always
        // travels with the id rather than the admin console showing a bare one.
        operatedByProviderId: opts.audience === 'STAFF' ? l.operatedByProviderId : null,
        operatorName:
          opts.audience === 'STAFF' && l.operatedByProviderId ? operatorNames.get(l.operatedByProviderId) ?? null : null,
        // Who is actually showing up, once someone is (BMPL-180). Same shape and
        // same privacy line as the marketplace delivery card in
        // delivery-core.service.ts: face + first name + rating, never legal
        // name, phone, or documents. Null before a courier is assigned.
        courier: this.courierSummary(l.assignedDriver),
        courierVehicle: await this.courierVehicleSummary(l.assignedVehicle),
        // BMPL-290: the customer<->courier thread for THIS leg, or null before
        // one exists (the driver hasn't accepted yet). Resolved on the same
        // compound key ensureShipmentLegThread writes on — SHIPMENT_LEG plus
        // this leg's own id plus the CUSTOMER_DRIVER pairing — never matched on
        // context alone, which would silently pick the wrong thread the day a
        // second pairing exists on a leg. Never a fabricated id: a leg with no
        // thread yet returns null, not a placeholder a link could follow.
        conversationId: conversationIds.get(l.id) ?? null,
        scheduleNote: l.route?.scheduleNote ?? null,
        scheduledDepartureAt: l.scheduledDepartureAt,
        // BMPL-346: departure's own counterpart was exposed here already;
        // arrival was not — caught by the new writer's own read-back test,
        // not assumed fine because departure already worked.
        scheduledArrivalAt: l.scheduledArrivalAt,
        departedAt: l.departedAt,
        arrivedAt: l.arrivedAt,
        startedAt: l.startedAt,
        completedAt: l.completedAt,
        // BMPL-340: null for a CANCELLED leg (excluded from the ETA walk
        // entirely) or one that was never reached because an earlier leg
        // is EXCEPTION/UNKNOWN — never a guess standing in for a real gap.
        eta: etaBySequence.get(l.sequence) ?? null,
        handoffReceivedByName: l.handoffReceivedByName,
        // MDF-243 (owner ruling): staff alone see the operator's own typed
        // words. Everyone else gets the one approved sentence — see
        // `customerFacingExceptionReason`'s own doc for why there is only one.
        exceptionReason: opts.audience === 'STAFF' ? l.exceptionReason : customerFacingExceptionReason(l.exceptionReason),
        // MDF-1040: never the raw code to whoever is looking at serialize()'s
        // output — audience here is always the shipment's SENDER
        // (customerUserId, the only non-staff viewer track() admits) or
        // STAFF (pinFor already nulls this for STAFF; staff reveal it
        // deliberately via the admin handoff-desk route instead). The
        // RECIPIENT's own path to this code never goes through serialize():
        // recipientDeliveryCode() for a linked account,
        // requestDeliveryCodeEmail()/revealDeliveryCode() for an unlinked
        // one. Handing the raw code to the sender let a sender read it out
        // to a driver who never reached the recipient, defeating the one
        // thing this code exists to prove.
        handoffPin: null,
        // Existence only, never the digits — lets the sender's UI say "your
        // recipient has a code" without being able to relay it. Same
        // lifecycle pinFor already computes (hidden once
        // COMPLETED/CANCELLED, hidden for a leg that ends at a hub);
        // reused, not re-derived.
        handoffPinIssued: this.pinFor(l, opts.audience, endsAtHub) !== null,
        // The sender's own collection code — this one IS theirs: they read it
        // to the driver who collects FROM them, so the sender holding it is
        // correct, not the bug MDF-1040 closes.
        pickupPin: this.pickupPinFor(l, opts.audience, startsAtHub),
        // Per-leg, never pooled: a pickup photo belongs to the leg it was taken
        // on and must not appear on any sibling leg of the same shipment.
        pickupPhotoUrls: await this.photoUrls(l.handoffPhotoKeys),
      })),
    );

    return {
      id: s.id,
      reference: s.reference,
      service: s.service,
      serviceLabel: SHIPPING_SERVICE_LABELS[s.service],
      status: s.status,
      statusLabel: shipmentStatusLabel(s.status, s.service),
      // BMPL-367: null unless this shipment's fate was settled by one of
      // these — a caller deciding whether to still offer "return" or
      // "reroute" on an exception needs this, not just the status string,
      // to link straight to the shipment that already exists.
      returnShipment: s.returnShipment,
      rerouteShipment: s.rerouteShipment,
      isTest: s.isTest,
      endsAtHub,
      quotedTotalMinor: money(s.quotedTotalMinor),
      quotedMinutes: s.quotedMinutes,
      explanation: s.planExplanation,
      // The recipient's share link, as a token: the sender forwards it (or the
      // web app renders it as a copyable URL). Support can re-read it for a
      // customer, so both audiences carry it. Null on shipments booked before
      // the token existed.
      recipientTrackingToken: s.recipientToken,
      description: s.description,
      pieces: s.pieces,
      weightGrams: s.weightGrams,
      bookedAt: s.bookedAt,
      deliveredAt: s.deliveredAt,
      cancelledAt: s.cancelledAt,
      // TERM-12 / MDF-645: the recipient's own collection code, same secrecy
      // rule as handoffPin/pickupPin — staff reveal it deliberately (never
      // by listing), and even for the customer it only exists while there is
      // something to present: live while AWAITING_COLLECTION and uncollected,
      // null once collected, cancelled, or for a grandfathered shipment that
      // predates this column and has no code at all.
      collectionCode:
        opts.audience === 'STAFF' ||
        s.status !== 'AWAITING_COLLECTION' ||
        s.collectedAt ||
        s.collectionPinGrandfathered ||
        // MDF-926: a locked code is no longer a valid one to hand anyone —
        // see COLLECTION_LOCKED_CUSTOMER_MESSAGE just below for what the
        // customer is told instead.
        s.collectionVerificationStatus === 'FAILED'
          ? null
          : s.collectionPin,
      // MDF-926: the plain-language counterpart to the null above — present
      // for exactly the cases collectionCode just went null FOR THIS REASON,
      // never for any of the gate's other reasons (not yet AWAITING_COLLECTION,
      // already collected, grandfathered, or a STAFF caller, who already has
      // the real fields two lines below). Never the attempt count or the raw
      // status — this must not become a second door back to either.
      collectionHoldMessage:
        s.status === 'AWAITING_COLLECTION' && !s.collectedAt && !s.collectionPinGrandfathered && s.collectionVerificationStatus === 'FAILED'
          ? ShipmentService.COLLECTION_LOCKED_CUSTOMER_MESSAGE
          : null,
      // TERM-12 follow-up: the lockout itself, STAFF-only — the whole reason
      // `unlockCollection` existed as a defect before it existed as a fix is
      // that nothing let staff SEE a shipment was locked without attempting
      // a collection and reading the error. CUSTOMER gets null for both:
      // this is staff-operational state, not something the booking customer
      // needs to track. `collectionPinAttemptsRemaining` mirrors the
      // existing `pinAttemptsRemaining` shape (shipment-driver.service.ts
      // :726) — remaining, not the raw counter, so staff read "how much
      // budget is left" directly rather than doing the subtraction
      // themselves. Never the code: collectionCode above is computed
      // independently and already excludes STAFF unconditionally, so adding
      // these two fields cannot widen that gate.
      collectionVerificationStatus: opts.audience === 'STAFF' ? s.collectionVerificationStatus : null,
      collectionPinAttemptsRemaining:
        opts.audience === 'STAFF' ? Math.max(0, DELIVERY_PIN_MAX_ATTEMPTS - s.collectionPinAttempts) : null,
      // MDF-243 follow-up: fails closed — raw only when authorship is
      // positively established as the customer's own. See
      // `cancellationAuthorshipFor()`'s own doc for why there is no third
      // case, and why a missing audit row must not read as "show it".
      cancellationReason:
        opts.audience === 'STAFF' || cancellationAuthorship.get(s.id) === true ? s.cancellationReason : null,
      // MDF-243: same gate, shipment-level. See the leg-level comment above.
      exceptionReason: opts.audience === 'STAFF' ? s.exceptionReason : customerFacingExceptionReason(s.exceptionReason),
      origin: {
        name: s.originName,
        phone: s.originPhone,
        address: s.originAddress,
        city: s.originCity,
        district: s.originDistrict,
        latitude: s.originLatitude,
        longitude: s.originLongitude,
        instructions: s.originInstructions,
        landmark: s.originLandmark,
      },
      destination: {
        name: s.destinationName,
        phone: s.destinationPhone,
        address: s.destinationAddress,
        city: s.destinationCity,
        district: s.destinationDistrict,
        latitude: s.destinationLatitude,
        longitude: s.destinationLongitude,
        instructions: s.destinationInstructions,
        landmark: s.destinationLandmark,
      },
      currentLegSequence: current?.sequence ?? null,
      // BMPL-340: the journey's own ETA, same confidence/reason shape each
      // leg below carries. UNKNOWN whenever any live leg cannot be honestly
      // anchored to configured data — never a guess.
      eta: { confidence: eta.confidence, estimatedArrivalAt: eta.estimatedArrivalAt },
      legs,
      custody: s.custodyEvents.map((c) => ({
        id: c.id,
        fromHolder: c.fromHolder,
        toHolder: c.toHolder,
        hubId: c.hubId,
        actorLabel: c.actorLabel,
        note: c.note,
        verification: c.verification,
        occurredAt: c.occurredAt,
      })),
      // BMPL-285: empty means unconstrained — attempt pickup/delivery at any
      // time, exactly as every shipment behaves today. Not a default this
      // serializer invents: the absence of a row already means that with no
      // code change here at all, the same way an absent field always has.
      availabilityWindows: s.availabilityWindows.map((w) => ({
        id: w.id,
        role: w.role,
        startTime: w.startTime,
        endTime: w.endTime,
      })),
    };
  }

  /**
   * BMPL-290: legId -> conversation id, for every SHIPMENT_LEG/CUSTOMER_DRIVER
   * thread among the given legs. One query for however many legs are passed in
   * — callers serving a list batch across every shipment's legs up front rather
   * than calling this per shipment. A leg with no accepted driver yet simply
   * has no row and is absent from the map; the caller reads that as null.
   */
  private async legConversationIds(legIds: string[]): Promise<Map<string, string>> {
    if (legIds.length === 0) return new Map();
    const rows = await this.prisma.conversation.findMany({
      where: { contextType: 'SHIPMENT_LEG', contextId: { in: legIds }, pairing: 'CUSTOMER_DRIVER' },
      select: { id: true, contextId: true },
    });
    return new Map(rows.map((r) => [r.contextId, r.id]));
  }

  /**
   * Who is showing up (BMPL-180). Display name + rating only — never legal
   * name, phone, or licence/document fields, mirroring driverSummary() in
   * delivery-core.service.ts. The face is the same APPROVED + moderated user
   * avatar the marketplace delivery card already uses, not
   * DriverProfile.profilePhotoKey (an unmoderated verification document).
   * Null whenever no driver is assigned yet.
   */
  private courierSummary(d: ShipmentWithGraph['legs'][number]['assignedDriver']) {
    if (!d) return null;
    return {
      displayName: d.displayName,
      ratingAverage: d.ratingAverage,
      completedDeliveries: d.completedDeliveries,
      initials: userInitials(d.user.firstName, d.user.lastName),
      avatarUrl: publicAvatarUrl(d.user),
    };
  }

  /**
   * What they are driving. Type/make/model/colour/plate are shown whenever a
   * vehicle is assigned; the photo is shown only once the vehicle itself has
   * cleared admin review (`approvalStatus === 'APPROVED'`) — the same
   * "verified before it's shown" line the avatar uses, applied to the one
   * DriverVehicle field with no existing moderation gate of its own.
   */
  private async courierVehicleSummary(v: ShipmentWithGraph['legs'][number]['assignedVehicle']) {
    if (!v) return null;
    const key = v.approvalStatus === 'APPROVED' ? v.photoKeys[0] : undefined;
    const photoUrl = key
      ? await this.storage
          .presignDownload(key, 'private')
          .then((r) => r.url)
          .catch(() => null)
      : null;
    return { type: v.type, make: v.make, model: v.model, color: v.color, licencePlate: v.licencePlate, photoUrl };
  }

  /**
   * The code is withheld once the leg is COMPLETED or CANCELLED. Because
   * `verifyHandoffPin` is only ever called from `completeLeg`, a verified
   * handoff pin and a completed leg are the same moment — which is why a
   * separate verification-status check here would be redundant, not why
   * one is missing.
   */
  private pinFor(l: { kind: string; status: string; handoffPin: string | null }, audience: 'CUSTOMER' | 'STAFF', endsAtHub: boolean): string | null {
    if (audience === 'STAFF') return null; // staff reveal it deliberately, not by listing
    // A DIRECT leg is last-mile-equivalent: it ends at the RECIPIENT's door, not
    // a counter, so the recipient is the party who must hold the code. Before
    // this, a local door-to-door parcel had a PIN nobody could obtain and the
    // handoff could never legitimately complete.
    if (endsAtHub || (l.kind !== 'LAST_MILE' && l.kind !== 'DIRECT')) return null;
    if (l.status === 'COMPLETED' || l.status === 'CANCELLED') return null;
    return l.handoffPin;
  }

  /**
   * Exact mirror of `pinFor`, for the code the SENDER holds at the START of
   * a leg instead of the code the recipient holds at the END of one.
   * `startsAtHub` is `!needsFirstMile(service)` — the symmetric check to
   * `pinFor`'s own `endsAtHub` (`!needsLastMile(service)`).
   */
  private pickupPinFor(
    l: { kind: string; status: string; pickupPin: string | null; pickupVerificationStatus: string },
    audience: 'CUSTOMER' | 'STAFF',
    startsAtHub: boolean,
  ): string | null {
    if (audience === 'STAFF') return null;
    if (startsAtHub || (l.kind !== 'FIRST_MILE' && l.kind !== 'DIRECT')) return null;
    if (l.status === 'COMPLETED' || l.status === 'CANCELLED') return null;
    if (l.pickupVerificationStatus === 'VERIFIED' || l.pickupVerificationStatus === 'OVERRIDDEN') return null;
    return l.pickupPin;
  }

  /** Short-lived signed URLs for stored pickup-photo keys. A dangling/deleted
   *  key is dropped rather than surfaced as an error — same as delivery POD. */
  private async photoUrls(keys: string[]): Promise<string[]> {
    const urls = await Promise.all(
      keys.map(async (k) => {
        try {
          return (await this.storage.presignDownload(k, 'private')).url;
        } catch {
          return null;
        }
      }),
    );
    return urls.filter((u): u is string => !!u);
  }

  /**
   * The deliberate STAFF reveal the serializer's null promises — now LINE_HAUL
   * only (TERM-5). A line-haul handoff has no assigned courier at all (no
   * carrier user account exists in that flow), so staff are necessarily both
   * the revealer and the eventual submitter — the one case where that is
   * correct, not a leak, because there is no second party to separate it from.
   *
   * FIRST_MILE used to be revealed here too (finding 2 of the original
   * delivery audit: those handoffs could not legitimately complete). That was
   * the wrong direction: staff learning the code and telling the assigned
   * courier verbally made the "proof" circular — whoever staff told would
   * pass, correct courier or not. TERM-5 moved FIRST_MILE to the courier's
   * OWN self-reveal (`revealCourierCode`) instead; staff now only ever SUBMIT
   * a FIRST_MILE code (via `completeLeg`'s `presentedCourierUserId`), never
   * learn it. This narrowing ships atomically with the handoff-desk UI change
   * (TERM-5-UI) that replaces `apps/admin/.../handoff-desk/page.tsx:226`'s
   * call to this endpoint — merging this branch alone, before that UI lands,
   * would turn the FIRST_MILE half of that screen into a dead "could not
   * reveal" with no replacement path. A LAST_MILE or DIRECT leg's own
   * handoff code was never staff's to read either way — it ends at the
   * recipient's door, and the serializer already shows it to them.
   *
   * Mirrors the delivery console's PIN reveal, with one deliberate difference:
   * EVERY reveal writes an audit row, because this module already audits
   * failed PIN attempts and an unaudited reveal would be below its own
   * standard. The audit records THAT the code was revealed and by whom —
   * never the code itself.
   */
  async revealHandoffPin(legId: string, actor: { userId: string }) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        shipmentId: true,
        kind: true,
        status: true,
        handoffPin: true,
        handoffPinAttempts: true,
        handoffVerificationStatus: true,
        assignedDriver: { select: { userId: true } },
        shipment: { select: { reference: true } },
      },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.kind !== 'LINE_HAUL') {
      throw new BadRequestException('This code is held by the courier or the recipient, never by staff, and cannot be revealed here.');
    }
    // A completed or cancelled leg's code is dead — the same rule pinFor
    // applies to the customer's own view.
    if (leg.status === 'COMPLETED' || leg.status === 'CANCELLED') {
      throw new BadRequestException('This leg is finished; its handoff code is no longer valid.');
    }
    // Dead code for LINE_HAUL today (assignedDriver is always null for this
    // kind — no carrier user account exists in that flow), kept as a
    // defensive backstop rather than removed: the self-delivery invariant
    // must still hold if a future change ever gives LINE_HAUL an assignee.
    if (leg.assignedDriver && leg.assignedDriver.userId === actor.userId) {
      throw new ForbiddenException('You are the assigned driver for this leg; the receiving side holds the code.');
    }
    await this.audit.record({
      action: 'SHIPMENT_HANDOFF_PIN_REVEALED',
      actorId: actor.userId,
      newValue: {
        legId: leg.id,
        shipmentId: leg.shipmentId,
        reference: leg.shipment.reference,
        legKind: leg.kind,
        legStatus: leg.status,
        revealedBy: 'STAFF',
      },
    });
    return {
      handoffPin: leg.handoffPin,
      handoffPinAttempts: leg.handoffPinAttempts,
      handoffVerificationStatus: leg.handoffVerificationStatus,
    };
  }

  /**
   * MDF-611: the carrier org's OWN self-reveal of a LINE_HAUL leg's handoff
   * code — the inversion `revealHandoffPin` above never offered, because a
   * LINE_HAUL leg has no `DriverProfile`-backed courier for `revealCourierCode`
   * below to serve either. The org that physically carries the parcel
   * (`ShippingProviderMember`) is the actor here instead.
   *
   * Ownership — an ACTIVE `ShippingProviderMember` in the org operating THIS
   * leg — is asserted by the caller (`ShippingProviderService.revealCode`,
   * which reuses `assertMyLeg`, the same gate `depart`/`arrive`/`schedule`
   * already use) before this method is ever reached. Never re-derived here:
   * two ownership checks that must agree are one bug waiting for a
   * divergence, the same reasoning `depart`/`arrive`/`schedule` already
   * follow by trusting `ShippingProviderService`'s gate rather than
   * repeating it against `ShipmentService`'s own copy of the leg.
   *
   * Deliberately a NARROWER window than `revealHandoffPin`'s staff-facing
   * reveal above, which has no arrival check at all: this refuses until
   * `arrivedAt` is set. Showing the code earlier would be real but useless —
   * `completeLeg`'s own TERM-10 guard refuses the handoff transaction until
   * arrival — so gating the reveal the same way keeps the code's exposure
   * window no wider than the window in which it can actually be used.
   *
   * Audited as its own action (`SHIPMENT_LINE_HAUL_CODE_REVEALED`), not
   * folded into `SHIPMENT_HANDOFF_PIN_REVEALED` with a `revealedBy` tag —
   * see that migration's comment for why the two reveals stay separately
   * queryable.
   */
  async revealCarrierHandoffCode(legId: string, actor: { userId: string }) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        shipmentId: true,
        kind: true,
        status: true,
        arrivedAt: true,
        handoffPin: true,
        handoffPinAttempts: true,
        shipment: { select: { reference: true } },
      },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.kind !== 'LINE_HAUL') {
      throw new BadRequestException('This leg has no carrier handoff code to reveal.');
    }
    if (leg.status === 'COMPLETED' || leg.status === 'CANCELLED') {
      throw new BadRequestException('This leg is finished; its handoff code is no longer valid.');
    }
    if (leg.arrivedAt === null) {
      throw new BadRequestException('This leg has not arrived at its destination terminal yet.');
    }
    await this.audit.record({
      action: 'SHIPMENT_LINE_HAUL_CODE_REVEALED',
      actorId: actor.userId,
      newValue: {
        legId: leg.id,
        shipmentId: leg.shipmentId,
        reference: leg.shipment.reference,
        legKind: leg.kind,
        legStatus: leg.status,
        revealedBy: 'CARRIER',
      },
    });
    return { kind: 'handoff' as const, code: leg.handoffPin, attempts: leg.handoffPinAttempts };
  }

  /**
   * TERM-5: the courier's OWN half of the handoff reversal — the code they
   * must present at a hub counter, read directly rather than relayed through
   * staff. This is the fix for the "wrong direction" defect: before this
   * existed, staff had to reveal a FIRST_MILE leg's code (above) and tell the
   * assigned courier verbally, which made the handoff's "proof" circular.
   *
   * Eligible for exactly the two leg kinds where a courier hands a parcel to,
   * or collects one from, a hub counter with no customer present to hold the
   * code instead: FIRST_MILE (handoffPin, the code staff used to reveal) and
   * LAST_MILE (pickupPin — generated for every leg kind at creation, but
   * never exposed anywhere for LAST_MILE until now, since no leg of this kind
   * had a legitimate reason to show it to anyone before this card).
   *
   * Deliberately NEVER returns a LAST_MILE/DIRECT leg's handoffPin (the
   * RECIPIENT's own delivery code) or a FIRST_MILE/DIRECT leg's pickupPin
   * (the SENDER's own collection code) — the owner's standing boundary that
   * "the driver must never receive the secret code through an API response
   * intended for the driver" is about exactly those two codes, and this
   * method's kind-gate is what keeps it that way: every other leg kind falls
   * through to the refusal below, never to a code lookup.
   */
  async revealCourierCode(legId: string, actor: { userId: string }) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        shipmentId: true,
        kind: true,
        status: true,
        courierStatus: true,
        assignedDriverProfileId: true,
        handoffPin: true,
        handoffPinAttempts: true,
        pickupPin: true,
        pickupPinAttempts: true,
        shipment: { select: { reference: true } },
      },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.status === 'COMPLETED' || leg.status === 'CANCELLED') {
      throw new BadRequestException('This leg is finished; its code is no longer valid.');
    }
    // The inverse of revealHandoffPin's own check: ONLY the assigned courier
    // may read this. Matched on the USER id via their driver profile, never
    // on the active role, same as every other conflict-of-interest check in
    // this codebase — and checked even though the controller route is
    // already driver-scoped (ownedLeg), as a second, self-contained lock.
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId: actor.userId }, select: { id: true } });
    if (!profile || profile.id !== leg.assignedDriverProfileId) {
      throw new ForbiddenException('You are not the courier assigned to this leg.');
    }

    let kind: 'pickup' | 'handoff';
    let code: string | null;
    let attempts: number;
    if (leg.kind === 'FIRST_MILE') {
      kind = 'handoff';
      code = leg.handoffPin;
      attempts = leg.handoffPinAttempts;
    } else if (leg.kind === 'LAST_MILE') {
      kind = 'pickup';
      code = leg.pickupPin;
      attempts = leg.pickupPinAttempts;
    } else {
      // DIRECT and LINE_HAUL never reach a hub counter from the courier's
      // side (DIRECT has none at all; LINE_HAUL has no courier at all) — no
      // code for either belongs to a courier to present.
      throw new BadRequestException('This leg has no terminal code for a courier to present.');
    }

    // MDF-777: the driver app's own page effect (`showsOwnHandoffCode`,
    // apps/web/lib/driver-shipping-job.ts) already refuses to SHOW this
    // button outside FIRST_MILE/ARRIVING and LAST_MILE/DRIVER_ACCEPTED — but
    // until this check existed, the endpoint behind that button had no stage
    // gate of its own and would serve the code at any courierStatus a probe
    // asked for, before the courier had even accepted the job or after the
    // leg had already been released. This condition is additive: it never
    // widens or replaces the kind gate above or the ownership/status checks
    // below it, and it mirrors the frontend's two eligible pairs exactly, so
    // a legitimate courier is never refused inside the window the page
    // already trusts.
    const eligible = (leg.kind === 'FIRST_MILE' && leg.courierStatus === 'ARRIVING') || (leg.kind === 'LAST_MILE' && leg.courierStatus === 'DRIVER_ACCEPTED');
    if (!eligible) {
      throw new BadRequestException('This code is not available right now.');
    }

    await this.audit.record({
      action: 'SHIPMENT_HANDOFF_PIN_REVEALED',
      actorId: actor.userId,
      newValue: {
        legId: leg.id,
        shipmentId: leg.shipmentId,
        reference: leg.shipment.reference,
        legKind: leg.kind,
        legStatus: leg.status,
        pinKind: kind,
        revealedBy: 'COURIER',
      },
    });
    return { kind, code, attempts };
  }

  /**
   * TERM-5/TERM-8: which hub a leg's terminal-scoped action actually happens
   * at — for the terminal module's own location-scoped authorization ONLY
   * (TerminalLegsController, via TerminalService.assertStaffLocationAccess),
   * never for a customer-facing or `logistics.operate` read.
   *
   * HANDOFF: a FIRST_MILE or LINE_HAUL handoff happens at the RECEIVING hub
   * (destinationHubId). RELEASE_TO_COURIER: a LAST_MILE release happens at
   * the hub the courier is COLLECTING from (originHubId) — TERM-5's two
   * staff-submit actions. DEPART (TERM-8): a line-haul leaves FROM its own
   * origin terminal (originHubId) — the same hub `departLeg` itself writes
   * the HUB->CARRIER custody row against. ARRIVE (TERM-8): symmetric with
   * HANDOFF — the leg is confirmed at the hub it is arriving AT
   * (destinationHubId). DIRECT has no hub at all and returns null for every
   * action, which the caller must refuse on.
   */
  async legHubForLocationCheck(legId: string, action: 'HANDOFF' | 'RELEASE_TO_COURIER' | 'DEPART' | 'ARRIVE'): Promise<string | null> {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: { kind: true, originHubId: true, destinationHubId: true },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (action === 'RELEASE_TO_COURIER' || action === 'DEPART') return leg.originHubId;
    if (action === 'HANDOFF') return leg.kind === 'LAST_MILE' ? leg.originHubId : leg.destinationHubId;
    return leg.destinationHubId;
  }

  /**
   * TERM-8: which hub a SHIPMENT's own collection happens at — the same
   * "final leg's destination hub" `recordCollection` itself resolves, so the
   * authorization check and the write never disagree about which hub a
   * given collection is scoped to.
   */
  async shipmentHubForLocationCheck(shipmentId: string): Promise<string | null> {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { legs: { select: { destinationHubId: true, sequence: true } } },
    });
    if (!shipment) throw new NotFoundException('Shipment not found.');
    const finalLeg = [...shipment.legs].sort((a, b) => b.sequence - a.sequence)[0];
    return finalLeg?.destinationHubId ?? null;
  }

  /**
   * TERM-8: the terminal operator's own work queue — every leg or shipment
   * waiting on a terminal action at one of the caller's granted ACTIVE
   * locations. `hubIds` is TerminalService's own read of the caller's
   * current grants (re-checked at call time, same discipline as
   * `assertStaffLocationAccess`); this method never trusts a hub id it was
   * not explicitly handed, and an empty list returns an empty queue rather
   * than querying "every hub" by omission.
   *
   * Each predicate below mirrors the guard the matching write already
   * enforces (`departLeg`, `arriveLeg`, `completeLeg`/handoff,
   * `staffReleaseToCourier`, `recordCollection`), so a leg can appear here
   * if and only if the matching action would actually succeed — never a
   * preview of a write that would then refuse.
   *
   * MDF-700/T-7: every item now carries `isTest` (the one piece of
   * demo-data labelling this endpoint was missing — selected from each
   * query's own `shipment`, nothing new derived).
   *
   * TERM-QUEUE-TRUNCATION: the five `take` limits below are a pre-existing
   * silent-truncation defect (a busy terminal can lose rows off the end
   * with nothing on screen saying so) — reported, then carded with this
   * name. MDF-700's three NEW endpoints (`terminalInbound`/
   * `terminalOutbound`/`terminalCustody`) answered it with an explicit
   * `hasMore` from day one; reshaping THIS method's response from a flat
   * array to a paginated `{items, hasMore}` would still be a breaking
   * change for `apps/web`'s already-shipped Terminal Workspace queue tab,
   * which reads it as an array today, so this method still returns `items`
   * as that exact same flat array. The completeness signal instead rides
   * the `hasMore` return field the CONTROLLER reads and republishes as the
   * `X-Queue-Has-More` response header (see `TerminalController.queue`) —
   * the body shape every existing caller already depends on never changes,
   * so there is nothing to coordinate or half-land; a caller that wants the
   * truth reads the header, one that doesn't is unaffected either way.
   *
   * Each category requests one row past its own cap (`take: limit + 1`) and
   * slices back down to `limit` before building `items` — so `items` is
   * byte-for-byte what this method always returned, and the overflow check
   * costs one extra row per category rather than a second COUNT query.
   * `collecting`'s cap applies to the SUPERSET query (any leg touching one
   * of my hubs), one step before `collectAtMyHubs` re-derives the true
   * final-leg owner below — so an overflow there is reported as "maybe
   * more", even though the per-hub-filtered count could end up smaller:
   * the rows lost to the cap might all have belonged to some other hub, but
   * since this method cannot tell which, it never claims completeness it
   * cannot back up.
   */
  async terminalQueue(hubIds: string[]) {
    if (hubIds.length === 0) return { items: [], hasMore: false };
    const DEPART_TAKE = 100;
    const ARRIVE_TAKE = 100;
    const HANDOFF_TAKE = 100;
    const RELEASE_TAKE = 100;
    const COLLECT_TAKE = 200;
    const [departingRaw, arrivingRaw, handoffRaw, releaseRaw, collectingRaw] = await Promise.all([
      this.prisma.shipmentLeg.findMany({
        where: { kind: 'LINE_HAUL', originHubId: { in: hubIds }, departedAt: null, status: { in: ['READY', 'IN_PROGRESS'] } },
        orderBy: { createdAt: 'asc' },
        take: DEPART_TAKE + 1,
        include: { shipment: { select: { reference: true, description: true, pieces: true, isTest: true } }, destinationHub: { select: { name: true } } },
      }),
      this.prisma.shipmentLeg.findMany({
        where: { kind: 'LINE_HAUL', destinationHubId: { in: hubIds }, status: 'IN_PROGRESS', arrivedAt: null },
        orderBy: { departedAt: 'asc' },
        take: ARRIVE_TAKE + 1,
        include: { shipment: { select: { reference: true, description: true, pieces: true, isTest: true } }, originHub: { select: { name: true } } },
      }),
      this.prisma.shipmentLeg.findMany({
        // FIRST_MILE has no separate arrive step — a courier walking in IS the
        // arrival, so READY/IN_PROGRESS alone is enough. LINE_HAUL does have one
        // (`arriveLeg`), and `completeLeg` itself has no guard tying handoff to
        // having actually arrived — `isLegActionable` only checks EARLIER legs,
        // never this leg's own travel state — so a never-departed LINE_HAUL leg
        // would otherwise show up here as "ready to hand off" at a hub it has
        // not reached. Requiring `arrivedAt` is this query's own fix for that;
        // `completeLeg`'s write-side gap is unchanged and reported separately.
        //
        // TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: EXCEPTION is
        // included alongside READY/IN_PROGRESS so a leg that locked here (five
        // wrong handoff codes, or a staff-flagged hold) stays visible to the
        // terminal physically holding it instead of vanishing from the tab —
        // `locked` below is how a caller tells it apart from an actionable row.
        // `resolveException`'s RESUME path is the only way out (already
        // audited, already the same permission tier as collection's unlock);
        // this query does not add a second one and does not touch the 5-try
        // lockout or `completeLeg`'s own guards.
        where: {
          destinationHubId: { in: hubIds },
          status: { in: ['READY', 'IN_PROGRESS', 'EXCEPTION'] },
          OR: [{ kind: 'FIRST_MILE' }, { kind: 'LINE_HAUL', arrivedAt: { not: null } }],
        },
        orderBy: [{ arrivedAt: { sort: 'desc', nulls: 'last' } }, { sequence: 'asc' }],
        take: HANDOFF_TAKE + 1,
        include: {
          shipment: { select: { reference: true, description: true, pieces: true, isTest: true } },
          originHub: { select: { name: true } },
          assignedDriver: { select: { displayName: true } },
        },
      }),
      this.prisma.shipmentLeg.findMany({
        where: { kind: 'LAST_MILE', originHubId: { in: hubIds }, courierStatus: 'DRIVER_ACCEPTED' },
        orderBy: { createdAt: 'asc' },
        take: RELEASE_TAKE + 1,
        include: { shipment: { select: { reference: true, description: true, pieces: true, isTest: true } }, assignedDriver: { select: { displayName: true } } },
      }),
      // `destinationHubId` lives on the LEG, not the shipment. The `some`
      // clause here is a cheap SUPERSET filter only (any leg touching one of
      // my hubs, including one merely passed through) — `collectAtMyHubs`
      // below re-derives the true FINAL leg (by sequence) and checks THAT
      // one's destinationHubId, which `some`/`every` cannot express directly.
      this.prisma.shipment.findMany({
        where: { status: 'AWAITING_COLLECTION', collectedAt: null, legs: { some: { destinationHubId: { in: hubIds } } } },
        select: { id: true, reference: true, description: true, pieces: true, isTest: true, legs: { select: { destinationHubId: true, sequence: true } } },
        take: COLLECT_TAKE + 1,
      }),
    ]);
    const departingOverflow = departingRaw.length > DEPART_TAKE;
    const arrivingOverflow = arrivingRaw.length > ARRIVE_TAKE;
    const handoffOverflow = handoffRaw.length > HANDOFF_TAKE;
    const releaseOverflow = releaseRaw.length > RELEASE_TAKE;
    const collectingOverflow = collectingRaw.length > COLLECT_TAKE;
    const departing = departingOverflow ? departingRaw.slice(0, DEPART_TAKE) : departingRaw;
    const arriving = arrivingOverflow ? arrivingRaw.slice(0, ARRIVE_TAKE) : arrivingRaw;
    const handoff = handoffOverflow ? handoffRaw.slice(0, HANDOFF_TAKE) : handoffRaw;
    const release = releaseOverflow ? releaseRaw.slice(0, RELEASE_TAKE) : releaseRaw;
    const collecting = collectingOverflow ? collectingRaw.slice(0, COLLECT_TAKE) : collectingRaw;
    const hasMore = departingOverflow || arrivingOverflow || handoffOverflow || releaseOverflow || collectingOverflow;
    const collectAtMyHubs = collecting.filter((s) => {
      const finalLeg = [...s.legs].sort((a, b) => b.sequence - a.sequence)[0];
      return finalLeg?.destinationHubId != null && hubIds.includes(finalLeg.destinationHubId);
    });
    const items = [
      ...departing.map((l) => ({
        action: 'DEPART' as const,
        legId: l.id,
        hubId: l.originHubId!,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        to: l.destinationHub?.name ?? 'Unknown',
        isTest: l.shipment.isTest,
      })),
      ...arriving.map((l) => ({
        action: 'ARRIVE' as const,
        legId: l.id,
        hubId: l.destinationHubId!,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        from: l.originHub?.name ?? 'Unknown',
        isTest: l.shipment.isTest,
      })),
      ...handoff.map((l) => ({
        action: 'HANDOFF' as const,
        legId: l.id,
        hubId: l.destinationHubId!,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        from: l.originHub?.name ?? 'Door collection',
        broughtBy: l.assignedDriver?.displayName ?? l.carrierName ?? 'Carrier',
        arrived: l.arrivedAt != null || l.courierStatus === 'ARRIVING',
        isTest: l.shipment.isTest,
        // TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: true once this
        // leg has locked (five wrong handoff codes, or a staff-flagged hold).
        // A locked row is still shown, never hidden, so the terminal physically
        // holding the parcel can see it — but it is not actionable through the
        // Hand off form; only an admin's audited RESUME clears it.
        locked: l.status === 'EXCEPTION',
        // MDF-747: `broughtBy` above is for DISPLAY only — it falls back to
        // the literal 'Carrier' and is indistinguishable, client-side, from
        // a real carrier named "Carrier". `courier` mirrors
        // RELEASE_TO_COURIER's own field below (same name, same shape:
        // the assigned driver's display name, or genuinely null) so a
        // client can tell whether `completeLeg`'s guard at ~line 2135
        // would actually refuse this leg's handoff with "No courier is
        // assigned to this leg; there is no code to present."
        //
        // That guard only fires for a NON-LINE_HAUL kind — a LINE_HAUL leg
        // is carrier-operated, never has an assignedDriverProfileId by
        // design, and is exempt from the guard entirely (completeLeg sets
        // presentedCourierUserId = undefined for it and proceeds on the
        // code alone). So `courier: null` on a LINE_HAUL row is normal and
        // must NOT be read the same way as `courier: null` on a FIRST_MILE
        // row. `kind` is included for exactly that reason: the correct
        // client-side rule is "offer the Hand off form unless kind ===
        // 'FIRST_MILE' and courier === null" — never "unless courier ===
        // null" alone, which would also hide every legitimate LINE_HAUL
        // handoff.
        kind: l.kind,
        courier: l.assignedDriver?.displayName ?? null,
      })),
      ...release.map((l) => ({
        action: 'RELEASE_TO_COURIER' as const,
        legId: l.id,
        hubId: l.originHubId!,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        courier: l.assignedDriver?.displayName ?? null,
        isTest: l.shipment.isTest,
      })),
      ...collectAtMyHubs.map((s) => ({
        action: 'COLLECT' as const,
        shipmentId: s.id,
        hubId: [...s.legs].sort((a, b) => b.sequence - a.sequence)[0]!.destinationHubId!,
        reference: s.reference,
        parcel: this.parcelLabel(s),
        isTest: s.isTest,
      })),
    ];
    return { items, hasMore };
  }

  /** Shared with terminalInbound/terminalOutbound/terminalCustody below. */
  private parcelLabel(s: { description: string | null; pieces: number }): string {
    return s.description || `${s.pieces} ${s.pieces === 1 ? 'parcel' : 'parcels'}`;
  }

  /**
   * MDF-700 (TERM-INBOUND), piece 1: the manifest `terminalQueue` cannot show
   * — its own `arriving` query only surfaces a LINE_HAUL leg once it is
   * IN_PROGRESS (departed, confirm-on-arrival actionable NOW). A leg that is
   * still READY (scheduled, not yet departed its origin) is invisible
   * anywhere today, which is the owner's exact complaint: "a parcel not
   * awaiting your action is invisible." This widens the SAME predicate
   * `arriving` already uses (LINE_HAUL, destinationHubId in hubIds,
   * arrivedAt: null) by one status value, READY, rather than inventing a
   * new shape — "scheduled or in motion, not yet arrived".
   *
   * Scoped to LINE_HAUL only, not every leg kind: FIRST_MILE/LAST_MILE have
   * no `arrivedAt`/`departedAt` concept at all (driver-worked legs track
   * progress via `pickedUpAt`/courierStatus instead — see terminalQueue's own
   * `handoff` query, which already treats a READY FIRST_MILE leg as
   * actionable the moment it exists, because there is no separate "it is on
   * its way but not here yet" state for a courier leg the way there is for a
   * carrier-operated LINE_HAUL run).
   *
   * MDF-700 overflow rule: `take: limit + 1`, sliced to `limit`, with
   * `hasMore` carrying the truncation explicitly — terminalQueue's own
   * silent 100-row `take` is a pre-existing defect, not a shape to repeat
   * here.
   */
  async terminalInbound(hubIds: string[], limit = 200) {
    if (hubIds.length === 0) return { items: [], hasMore: false };
    const rows = await this.prisma.shipmentLeg.findMany({
      where: { kind: 'LINE_HAUL', destinationHubId: { in: hubIds }, arrivedAt: null, status: { in: ['READY', 'IN_PROGRESS'] } },
      orderBy: { scheduledArrivalAt: { sort: 'asc', nulls: 'last' } },
      take: limit + 1,
      include: { shipment: { select: { reference: true, description: true, pieces: true, isTest: true } }, originHub: { select: { name: true } } },
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((l) => ({
      legId: l.id,
      hubId: l.destinationHubId!,
      reference: l.shipment.reference,
      parcel: this.parcelLabel(l.shipment),
      from: l.originHub?.name ?? 'Unknown',
      scheduledArrivalAt: l.scheduledArrivalAt,
      departed: l.departedAt != null,
      isTest: l.shipment.isTest,
    }));
    return { items, hasMore };
  }

  /**
   * MDF-700 (TERM-INBOUND), piece 2: the outbound counterpart, same "widen
   * the existing actionable query by one status/field rather than invent a
   * new predicate" approach, combining two leg kinds the way `terminalQueue`
   * already returns multiple kinds in one flat list:
   *
   *  - LINE_HAUL, originHubId in hubIds, not yet departed — exactly
   *    `terminalQueue`'s own `departing` query, unchanged scope (it already
   *    includes READY, so there is no silent gap here the way inbound had).
   *  - LAST_MILE, originHubId in hubIds, not yet physically taken by a
   *    courier. "Not yet released" is `pickedUpAt: null` rather than a
   *    courierStatus value — `pickedUpAt` is the one unambiguous moment a
   *    driver actually has the parcel in hand, regardless of which
   *    pre-pickup DeliveryStatus (PENDING_ASSIGNMENT, ASSIGNED,
   *    DRIVER_ACCEPTED) the leg is currently in, so this is deliberately
   *    BROADER than `terminalQueue`'s own `release` query (DRIVER_ACCEPTED
   *    only, the actionable-now case) — an outbound parcel still waiting
   *    for a driver to be assigned at all is exactly the kind of row that
   *    was invisible before this card.
   */
  async terminalOutbound(hubIds: string[], limit = 200) {
    if (hubIds.length === 0) return { items: [], hasMore: false };
    const [departing, releasing] = await Promise.all([
      this.prisma.shipmentLeg.findMany({
        where: { kind: 'LINE_HAUL', originHubId: { in: hubIds }, departedAt: null, status: { in: ['READY', 'IN_PROGRESS'] } },
        orderBy: { scheduledDepartureAt: { sort: 'asc', nulls: 'last' } },
        take: limit + 1,
        include: { shipment: { select: { reference: true, description: true, pieces: true, isTest: true } }, destinationHub: { select: { name: true } } },
      }),
      this.prisma.shipmentLeg.findMany({
        where: { kind: 'LAST_MILE', originHubId: { in: hubIds }, pickedUpAt: null, status: { in: ['READY', 'IN_PROGRESS'] } },
        orderBy: { createdAt: 'asc' },
        take: limit + 1,
        include: { shipment: { select: { reference: true, description: true, pieces: true, isTest: true } }, assignedDriver: { select: { displayName: true } } },
      }),
    ]);
    const hasMore = departing.length > limit || releasing.length > limit;
    const items = [
      ...departing.slice(0, limit).map((l) => ({
        kind: 'LINE_HAUL' as const,
        legId: l.id,
        hubId: l.originHubId!,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        to: l.destinationHub?.name ?? 'Unknown',
        scheduledDepartureAt: l.scheduledDepartureAt,
        isTest: l.shipment.isTest,
      })),
      ...releasing.slice(0, limit).map((l) => ({
        kind: 'LAST_MILE' as const,
        legId: l.id,
        hubId: l.originHubId!,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        courier: l.assignedDriver?.displayName ?? null,
        isTest: l.shipment.isTest,
      })),
    ];
    return { items, hasMore };
  }

  /**
   * MDF-700 (TERM-INBOUND), piece 3: "what this terminal physically holds
   * right now" — inventory row 10, answered from `CustodyEvent` rows
   * `appendCustody` already writes, not inferred from leg/shipment status
   * (the same discipline `isDelivered`'s own class comment names: custody
   * is the fact, status is derived from it, never the other way round).
   *
   * Two-step, same SUPERSET-then-re-derive shape `terminalQueue`'s own
   * `collectAtMyHubs` already uses for an analogous problem (a cheap filter
   * Prisma CAN express, followed by the exact rule in application code that
   * it cannot):
   *
   *  1. Find shipments with ANY custody event at one of my hubs — a cheap
   *     candidate set, deliberately wider than the true answer.
   *  2. For exactly those candidates, read each shipment's OWN latest
   *     custody event (by `occurredAt`, unconstrained by holder/hub this
   *     time) via `distinct: ['shipmentId']` + a matching `orderBy` —
   *     Prisma's documented way to get "the first row per group under this
   *     ordering," i.e. "the latest event," per shipment.
   *  3. Keep only the shipments whose TRUE latest event is still
   *     `toHolder: HUB` at a hub in `hubIds` — a parcel that passed through
   *     one of my hubs and has since moved on (to a driver, to another hub,
   *     to the recipient) correctly drops off, because step 1's match on
   *     it is no longer its latest event.
   *
   * Skipping step 1 and scanning every shipment's latest event globally
   * would answer the same question but at the cost of a system-wide table
   * scan for every terminal read; step 1 exists purely to bound step 2 to
   * shipments that could possibly still be mine.
   */
  async terminalCustody(hubIds: string[], limit = 200) {
    if (hubIds.length === 0) return { items: [], hasMore: false };
    const candidates = await this.prisma.custodyEvent.findMany({
      where: { toHolder: 'HUB', hubId: { in: hubIds } },
      select: { shipmentId: true },
      distinct: ['shipmentId'],
    });
    if (candidates.length === 0) return { items: [], hasMore: false };
    const candidateIds = candidates.map((c) => c.shipmentId);
    const latest = await this.prisma.custodyEvent.findMany({
      where: { shipmentId: { in: candidateIds } },
      orderBy: [{ shipmentId: 'asc' }, { occurredAt: 'desc' }],
      distinct: ['shipmentId'],
      select: {
        shipmentId: true,
        toHolder: true,
        hubId: true,
        occurredAt: true,
        shipment: { select: { reference: true, description: true, pieces: true, isTest: true } },
      },
    });
    const held = latest.filter((e) => e.toHolder === 'HUB' && e.hubId != null && hubIds.includes(e.hubId));
    const hasMore = held.length > limit;
    const items = held.slice(0, limit).map((e) => ({
      shipmentId: e.shipmentId,
      hubId: e.hubId!,
      reference: e.shipment.reference,
      parcel: this.parcelLabel(e.shipment),
      heldSince: e.occurredAt,
      isTest: e.shipment.isTest,
    }));
    return { items, hasMore };
  }

  /**
   * MDF-701 (TERM-HISTORY): the owner's required section list names
   * "Shipment lookup, tracking, and history" and bans a placeholder — this
   * is the missing third. `terminalQueue`/`terminalInbound`/
   * `terminalOutbound`/`terminalCustody` above all answer "what needs my
   * attention right now"; nothing anywhere answered "what has already
   * passed through my counter," so this is a genuinely new read, not a
   * widened existing one.
   *
   * Same hub-scoping discipline as every other terminal-facing read on this
   * service: `hubIds` is handed in by the caller (`TerminalController`,
   * from `TerminalService.myActiveHubIds`, re-read at call time) and this
   * method never trusts a hub id it was not explicitly given. The "touches
   * one of my hubs" predicate is the exact one `lookupForTerminal` already
   * uses (either end of any leg) — reused, not reinvented, so a shipment
   * this method lists is always one `lookupForTerminal` could also find for
   * the same caller.
   *
   * Cursor-paginated on `Shipment.id`, ordered newest-created-first — the
   * same shape `NotificationsService.listForUser` already established
   * (`take: limit + 1`, `cursor`/`skip: 1`, `nextCursor` from the last row
   * kept), reused rather than inventing a second pagination convention for
   * this codebase. No schema change: both the hub-touch filter and the
   * ordering key already exist on `Shipment`/`ShipmentLeg`.
   *
   * `touchedHubs` names which of the CALLER's own hubs this shipment
   * touched (never a hub the caller does not hold) — useful the moment a
   * caller holds more than one location, and impossible to get wrong since
   * it is derived from the same `hubIds` the filter itself used, not
   * re-queried.
   *
   * Same minimal, fact-only shape `lookupForTerminal` already settled on:
   * no pin, code, token, money, or the counterparty's contact details —
   * only what a terminal clerk reviewing their own counter's past work
   * needs to see.
   *
   * P2-PARITY-API: same root cause as `lookupForTerminal` (below) — this
   * method selected `status` but never `service` or the label, so History
   * rows rendered the same ambiguous raw `AWAITING_PICKUP` enum. Confirmed
   * by reading this method directly rather than assuming the fix there
   * also covers here: the two were hand-built separately and select
   * differently in every other field, but both omitted the same one.
   */
  async terminalHistory(hubIds: string[], opts: { cursor?: string; limit?: number } = {}) {
    if (hubIds.length === 0) return { items: [], nextCursor: null };
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    // MDF-1653-FOLLOWUP-2: same tie-safe pattern as MessagingService.getConversation
    // and NotificationsService.listForUser — Prisma's `cursor: { id }, skip: 1` locates
    // position by id while ordering by createdAt alone, so two shipments created in the
    // same millisecond could skip or repeat at a page boundary. The wire cursor stays a
    // bare Shipment.id (the web dashboard's history tab only round-trips it); it's
    // resolved here to its own (createdAt, id) and the range applied by hand.
    //
    // The hub-scoping OR (inside legs.some) and the cursor-tiebreak OR are kept as two
    // separate entries of a top-level AND, never merged into one OR list — flattening
    // them would let a shipment match on EITHER "touches one of my hubs" OR "is old
    // enough for this page", silently handing a terminal shipments from hubs it does
    // not hold. Both must hold at once; this is an authorization boundary, not a
    // cosmetic grouping choice.
    const cursorRow = opts.cursor
      ? await this.prisma.shipment.findUnique({ where: { id: opts.cursor }, select: { createdAt: true, id: true } })
      : null;
    if (opts.cursor && !cursorRow) throw new BadRequestException('Invalid cursor.');
    const rows = await this.prisma.shipment.findMany({
      where: {
        AND: [
          { legs: { some: { OR: [{ originHubId: { in: hubIds } }, { destinationHubId: { in: hubIds } }] } } },
          ...(cursorRow
            ? [{ OR: [{ createdAt: { lt: cursorRow.createdAt } }, { createdAt: cursorRow.createdAt, id: { lt: cursorRow.id } }] }]
            : []),
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        reference: true,
        status: true,
        service: true,
        description: true,
        pieces: true,
        isTest: true,
        createdAt: true,
        originName: true,
        destinationName: true,
        legs: {
          select: {
            originHubId: true,
            destinationHubId: true,
            originHub: { select: { name: true } },
            destinationHub: { select: { name: true } },
          },
        },
      },
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((s) => {
      const touchedHubs = new Set<string>();
      for (const l of s.legs) {
        if (l.originHubId != null && hubIds.includes(l.originHubId) && l.originHub) touchedHubs.add(l.originHub.name);
        if (l.destinationHubId != null && hubIds.includes(l.destinationHubId) && l.destinationHub) touchedHubs.add(l.destinationHub.name);
      }
      return {
        shipmentId: s.id,
        reference: s.reference,
        status: s.status,
        // P2-PARITY-API: same root cause and same fix as `lookupForTerminal`
        // — see that method's doc for why this is the server-computed label
        // and not the raw `service` enum.
        statusLabel: shipmentStatusLabel(s.status, s.service),
        parcel: this.parcelLabel(s),
        isTest: s.isTest,
        createdAt: s.createdAt,
        senderName: s.originName,
        recipientName: s.destinationName,
        touchedHubs: [...touchedHubs],
      };
    });
    return { items, nextCursor: hasMore ? items[items.length - 1]!.shipmentId : null };
  }

  /**
   * MDF-699 (TERM-LOOKUP): the search `terminal-feature-inventory.md` row 5
   * named as "the most basic counter task" and genuinely missing — no query
   * parameter existed anywhere, so a counter clerk could not look up a
   * parcel by the reference a customer actually hands them.
   *
   * SEC-SHIPMENT-REF-DISCLOSURE (Stanley, found while probing TERM-STAFF-API):
   * this used to throw two distinguishable refusals — 404 for no such
   * reference, 403 "not at one of your terminal locations" for a real
   * shipment belonging to another company — which let an outsider tell a
   * real reference from a made-up one by the refusal alone. Same principle
   * already ruled on `TerminalService.revokeInvite`/`resendInvite`: those
   * scope the lookup's own WHERE to `{ id, terminalCompanyId }` so a
   * cross-company id and a nonexistent one hit the identical `findFirst`
   * and the identical 404 — never two code paths to keep in sync. Fixed the
   * same way here: the hub-membership filter moved INTO the query's WHERE
   * (below), so "not mine" and "doesn't exist" are now one `findFirst`
   * returning `null`, one `NotFoundException`, one message, always. A
   * caller who IS entitled still gets the full record; a caller who is not
   * cannot distinguish "wrong location" from "never existed," by design.
   * The "touches" test mirrors `terminalQueue`'s own superset filter above
   * (any leg's origin OR destination hub in `hubIds`) rather than the
   * narrower "final leg only" rule `shipmentHubForLocationCheck` uses for
   * collection — lookup must find a parcel whether it is inbound,
   * outbound, mid-transfer or already sitting in AWAITING_COLLECTION at my
   * counter, not only the one specific moment collection is legal.
   *
   * The response is a HAND-BUILT allowlist, deliberately not `serialize()`
   * — same reason `TerminalShipmentsController.collect` already reshapes
   * `recordCollection`'s result instead of returning it raw: a terminal
   * company's own third-party staff see less than BML's own ops staff do,
   * regardless of audience-based pin redaction. `senderName`/
   * `recipientName` are the shipment's own typed `originName`/
   * `destinationName` snapshot fields — never the linked account's email,
   * phone or address, and never money, cancellation/exception text, or any
   * PIN/code/token.
   *
   * `isTest` carries the same simulation-boundary label MDF-707/MDF-700
   * require on `myWorkspace`/`terminalQueue` — a lookup result is exactly
   * where a clerk could otherwise mistake a demo parcel for a real one.
   *
   * P2-PARITY-API: `statusLabel` is the one addition to this allowlist since
   * the comment above was written. AWAITING_PICKUP means two opposite things
   * depending on `service` (see `shipmentStatusLabel`'s own doc) and this
   * endpoint selected neither `service` nor the label, so the raw enum
   * title-cased by the terminal page's `StatusBadge` could not tell a clerk
   * whether a courier is en route or the sender still has to walk the parcel
   * in. Sending the server-computed label (not the raw `service` value)
   * keeps the correction in the one function every other audience already
   * goes through, rather than giving the terminal page its own copy of the
   * rule to drift out of sync with.
   */
  async lookupForTerminal(reference: string, hubIds: string[]) {
    // TERM-SEARCH-CASE: every generated reference is uppercase
    // (uniqueReference's own alphabet is A-Z/2-9), but a counter clerk typing
    // one in from memory or a handwritten note has no reason to match that
    // case. `findUnique` is an exact Postgres equality match, so a lowercase
    // or mixed-case entry for a shipment that genuinely exists used to come
    // back 404 "No shipment with that reference" — a false negative on the
    // one thing this route exists to answer.
    const shipment = await this.prisma.shipment.findFirst({
      where: {
        reference: reference.trim().toUpperCase(),
        legs: { some: { OR: [{ originHubId: { in: hubIds } }, { destinationHubId: { in: hubIds } }] } },
      },
      select: {
        id: true,
        reference: true,
        status: true,
        service: true,
        description: true,
        pieces: true,
        isTest: true,
        originName: true,
        destinationName: true,
        legs: {
          select: {
            sequence: true,
            kind: true,
            status: true,
            departedAt: true,
            arrivedAt: true,
            completedAt: true,
            originHubId: true,
            destinationHubId: true,
            originHub: { select: { id: true, name: true } },
            destinationHub: { select: { id: true, name: true } },
          },
          orderBy: { sequence: 'asc' },
        },
      },
    });
    if (!shipment) throw new NotFoundException('No shipment with that reference.');
    return {
      shipmentId: shipment.id,
      reference: shipment.reference,
      status: shipment.status,
      // P2-PARITY-API: server-computed, not the raw `service` enum — see the
      // doc above this method for why.
      statusLabel: shipmentStatusLabel(shipment.status, shipment.service),
      description: shipment.description,
      pieces: shipment.pieces,
      isTest: shipment.isTest,
      senderName: shipment.originName,
      recipientName: shipment.destinationName,
      legs: shipment.legs.map((l) => ({
        sequence: l.sequence,
        kind: l.kind,
        status: l.status,
        originHub: l.originHub,
        destinationHub: l.destinationHub,
        departedAt: l.departedAt,
        arrivedAt: l.arrivedAt,
        completedAt: l.completedAt,
      })),
    };
  }

  /**
   * EDW-P2 (MDF-1173): this endpoint's own, independent, per-caller rate
   * limit — see `lookupByHandoffCode`'s own doc for why `handoffPinAttempts`
   * cannot do this job (no leg is identified until AFTER a lookup succeeds,
   * so there is nothing to burn an attempt against on a miss or an ambiguous
   * match). Plain fixed-window counter: INCR, and PEXPIRE only on the first
   * increment in a window, same two-env-var shape THROTTLE_TTL_SECONDS/
   * THROTTLE_AUTH_LIMIT already establish for the per-IP guard — this is a
   * second, separate limit, keyed on the actor's own user id rather than an
   * IP, because several terminal staff can share one counter's network path.
   */
  private async checkLookupRate(userId: string): Promise<void> {
    const key = `terminal:lookup-rate:${userId}`;
    const count = await this.redis.client.incr(key);
    if (count === 1) {
      await this.redis.client.pexpire(key, this.env.TERMINAL_LOOKUP_RATE_WINDOW_SECONDS * 1000);
    }
    if (count > this.env.TERMINAL_LOOKUP_RATE_LIMIT) {
      throw new HttpException('Too many lookups. Wait a moment and try again.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /**
   * EDW-P2 (MDF-1173): the "lead with the code" lookup — identifies a parcel
   * from its handoff code ALONE, before any leg, reference or shipment id is
   * known. The scenario this answers: a courier is standing at the counter
   * holding a code and nothing else, and staff need to find which parcel
   * that is without already knowing which parcel that is.
   *
   * Settled contract (god, EDW-P2 dispatch):
   *  - Hub scope is SERVER-DERIVED (`hubIds`, from `TerminalService.
   *    myActiveHubIds`, re-read at call time) — never request-supplied.
   *  - OPAQUE: a code that matches nothing, and a code that matches only a
   *    leg at a hub outside `hubIds`, produce the IDENTICAL response (an
   *    empty `candidates` array). This falls out of the WHERE clause's own
   *    hub filter below — there is no separate "does this code exist
   *    anywhere" check that could leak the difference between the two.
   *  - 1-5 matches: return the candidate list. 6+: refuse and ask for the
   *    shipment reference instead of guessing. `handoffPin` has NO
   *    uniqueness constraint (4 digits, a 10,000-value space, generated by
   *    `genPin()`) — a collision across several of the caller's own
   *    eligible legs is possible, by design, not a bug this method works
   *    around; six or more sharing one code is the threshold past which
   *    "pick one" stops being a reasonable ask of the clerk.
   *  - Eligibility is LINE_HAUL only, destination at one of the caller's
   *    hubs, already arrived, not yet handed off — mirrors `terminalQueue`'s
   *    own LINE_HAUL handoff-bucket predicate (TERM-HANDOFF-LOCK-STRANDS-THE-
   *    PARCEL-WITH-NO-UNLOCK: EXCEPTION included so a locked leg stays
   *    findable) narrowed to LINE_HAUL, the exact terminal-to-terminal
   *    scenario EDW-P4 closed the self-completion hole for. `kind` is
   *    deliberately absent from the candidate shape below: it is constant
   *    by construction of this scope, not a fact worth sending.
   *  - This IDENTIFIES, never AUTHORIZES: zero state change, zero custody
   *    event, no path around `verifyLegPinOrThrow` — a candidate's `legId`
   *    is only ever a starting point for the ordinary `POST .../handoff`
   *    call, which still runs every check it always has.
   *  - `locked` is a DERIVED boolean (`handoffPinAttempts >=
   *    DELIVERY_PIN_MAX_ATTEMPTS`) — never the raw attempt count, same
   *    discipline as every other PIN-adjacent read in this service.
   *  - Excluded from the candidate shape: `broughtBy`/courier identity
   *    (discloses a person with no disambiguation value) and `kind`
   *    (uninformative, see above).
   *  - Every call is audited — hit, miss or refused-as-ambiguous — via
   *    `SHIPMENT_HANDOFF_CODE_LOOKUP`, never carrying the submitted code.
   */
  async lookupByHandoffCode(
    code: string,
    hubIds: string[],
    actor: { userId: string },
  ): Promise<{
    candidates: Array<{
      legId: string;
      reference: string;
      parcel: string;
      from: string;
      hub: { code: string; name: string };
      arrivedAt: Date | null;
      locked: boolean;
    }>;
  }> {
    await this.checkLookupRate(actor.userId);

    if (hubIds.length === 0) {
      await this.audit.record({
        action: 'SHIPMENT_HANDOFF_CODE_LOOKUP',
        actorId: actor.userId,
        newValue: { hubIds, outcome: 'MISS', candidateCount: 0 },
      });
      return { candidates: [] };
    }

    const MAX_RETURNED = 5;
    const legs = await this.prisma.shipmentLeg.findMany({
      where: {
        kind: 'LINE_HAUL',
        destinationHubId: { in: hubIds },
        arrivedAt: { not: null },
        status: { in: ['READY', 'IN_PROGRESS', 'EXCEPTION'] },
        handoffPin: code,
      },
      take: MAX_RETURNED + 1,
      orderBy: { arrivedAt: 'asc' },
      select: {
        id: true,
        arrivedAt: true,
        handoffPinAttempts: true,
        originHub: { select: { name: true } },
        destinationHub: { select: { code: true, name: true } },
        shipment: { select: { reference: true, description: true, pieces: true } },
      },
    });

    if (legs.length > MAX_RETURNED) {
      await this.audit.record({
        action: 'SHIPMENT_HANDOFF_CODE_LOOKUP',
        actorId: actor.userId,
        newValue: { hubIds, outcome: 'AMBIGUOUS', candidateCount: legs.length },
      });
      throw new BadRequestException('Too many parcels match that code. Ask for the shipment reference instead.');
    }

    await this.audit.record({
      action: 'SHIPMENT_HANDOFF_CODE_LOOKUP',
      actorId: actor.userId,
      newValue: { hubIds, outcome: legs.length === 0 ? 'MISS' : 'HIT', candidateCount: legs.length },
    });

    return {
      candidates: legs.map((l) => ({
        legId: l.id,
        reference: l.shipment.reference,
        parcel: this.parcelLabel(l.shipment),
        from: l.originHub?.name ?? 'Unknown',
        hub: { code: l.destinationHub!.code, name: l.destinationHub!.name },
        arrivedAt: l.arrivedAt,
        locked: l.handoffPinAttempts >= DELIVERY_PIN_MAX_ATTEMPTS,
      })),
    };
  }

  /**
   * TERM-5's second gap: a LAST_MILE `confirmPickup` (ShipmentDriverService)
   * is the courier's own self-submit call and takes no code at all for this
   * leg kind — measured live, the hub-to-courier handover had no
   * verification whatsoever. This is staff's SUBMIT side of the same
   * reversal `completeLeg`'s `presentedCourierUserId` gives the hub-to-staff
   * direction: the courier self-reveals their own `pickupPin` above, presents
   * it verbally at the counter, and staff submit it here — staff never learn
   * the code independently, and `presentedCourierUserId` is required (not
   * optional, unlike `completeLeg`'s): this route has no self-submit
   * fallback to fall back to.
   *
   * Mirrors `ShipmentDriverService.confirmPickup`'s own writes (courierStatus
   * DRIVER_ACCEPTED -> PICKUP_CONFIRMED, pickedUpAt, pickupVerifiedAt/
   * pickupVerificationStatus) followed by `startLeg` for the status
   * transition and custody — reused as-is, not reimplemented: `startLeg`
   * already re-derives the assigned courier from whatever userId its own
   * actor carries (BMPL-174, "closes the same gap for the admin desk"), so
   * passing the already-verified presented identity as that actor makes
   * `startLeg`'s own check pass naturally and attributes the resulting
   * custody event to the courier who now actually holds the parcel — exactly
   * who custody is supposed to name, not the staff member who processed the
   * release. Staff's own part is recorded on the audit row below instead.
   *
   * TERM-7: the presenting courier is derived from `assignedDriverProfileId`
   * below and used whenever the client names no one. When the client DOES
   * name someone, that claim is left exactly as given rather than
   * overwritten, so a wrong claim is caught by `verifyLegPinOrThrow`'s own
   * `isAssignedCourier` comparison — refused through the same failure path
   * as everything else — instead of being silently ignored. See
   * `completeLeg`'s own comment for the full reasoning.
   *
   * TERM-LAST-MILE-PICKUP-BYPASSES-THE-TERMINAL-RELEASE-GATE: once
   * `ShipmentDriverService.confirmPickup` refuses self-submit for a LAST_MILE
   * leg, THIS method becomes the only release path for one — including a
   * migration-day grandfathered leg (`pickupPinGrandfathered`, the same
   * owner-ruled exemption `confirmPickup` already applies) that has no
   * `pickupPin` and never will. Without the exemption below, closing
   * self-submit would strand that leg: unpickupable by either path. The
   * exemption is narrow — only a grandfathered leg skips the pin check;
   * one created by this feature always has a real pin and still must match
   * it — and it is named on the audit row so an exempted release stays
   * distinguishable from a verified one.
   */
  async staffReleaseToCourier(legId: string, input: { pin: string; presentedCourierUserId?: string }, actor: { userId: string }) {
    const leg = await this.prisma.shipmentLeg.findUnique({
      where: { id: legId },
      select: {
        id: true,
        shipmentId: true,
        kind: true,
        status: true,
        courierStatus: true,
        assignedDriverProfileId: true,
        pickupPinGrandfathered: true,
        shipment: { select: { reference: true } },
      },
    });
    if (!leg) throw new NotFoundException('Leg not found.');
    if (leg.kind !== 'LAST_MILE') {
      throw new BadRequestException('Only a last-mile leg is released to a courier at a terminal.');
    }
    if (leg.assignedDriverProfileId == null) {
      throw new BadRequestException('No courier is assigned to this leg yet.');
    }

    const presentedCourierUserId = input.presentedCourierUserId ?? (
      await this.prisma.driverProfile.findUniqueOrThrow({ where: { id: leg.assignedDriverProfileId }, select: { userId: true } })
    ).userId;

    // SHIP-S1: a loose, deliberate duplicate of the strict check below —
    // not a stray leftover. flagException now also writes courierStatus, so
    // a leg locked out by five bad codes reads courierStatus === 'EXCEPTION'
    // by the time a later attempt arrives. verifyLegPinOrThrow's wrong-code
    // branch is NOT side-effect-free (it increments the attempt counter,
    // writes an audit row, and can itself call flagException on the
    // exhausting attempt) — so a leg that is "not ready" for any OTHER
    // reason (already released, already IN_TRANSIT, ...) must be refused
    // HERE, before the pin call, or a wrong code against it would consume an
    // attempt and could flag a brand-new exception on a leg nobody is
    // actually PIN-locking. EXCEPTION is the one status let through to the
    // pin call anyway, so the lockout's own specific 403 ("too many
    // incorrect codes") still fires first for a genuinely locked leg — the
    // strict check below is what catches it for every other non-EXCEPTION,
    // non-DRIVER_ACCEPTED status.
    if (leg.courierStatus !== 'DRIVER_ACCEPTED' && leg.courierStatus !== 'EXCEPTION') {
      throw new BadRequestException('This leg is not ready to be released to its courier.');
    }

    // Only a grandfathered leg skips this — see the method's own comment.
    // A leg with a real pin still must match it, exactly as before.
    if (!leg.pickupPinGrandfathered) {
      // Checked BEFORE the write below, in its own write — same reasoning as
      // completeLeg's own call: a failed attempt recorded only inside a later
      // transaction would roll back when that transaction throws, and the
      // counter would never climb.
      await this.verifyLegPinOrThrow(legId, 'pickup', input.pin, actor, presentedCourierUserId);
    }

    // SHIP-S1: the strict half of the pair above — this is what actually
    // catches an EXCEPTION leg once it's past the loose check. Kept BELOW
    // verifyLegPinOrThrow, not above it: checking first would throw this
    // generic "not ready" 400 and bury verifyLegPinOrThrow's own specific,
    // correct 403 for a locked leg — the identical assertNotException-vs-
    // assertAction shadowing this PR already fixed in ShipmentDriverService,
    // one call site this file's own audit missed. Checking it here means
    // the lockout's 403 still wins.
    if (leg.courierStatus !== 'DRIVER_ACCEPTED') {
      throw new BadRequestException('This leg is not ready to be released to its courier.');
    }

    // MDF-926 item 3: folded into ONE transaction with the leg-start write —
    // see confirmAndStartLeg's own doc comment. The audit row below now
    // runs only after BOTH writes have actually landed, not between them
    // the way the old two-call shape did, so it can no longer assert a
    // pickup that the leg-start half then refused.
    const result = await this.confirmAndStartLeg(
      legId,
      // Left unset on the grandfather exemption — so the record still shows
      // an unverified pickup rather than claiming a verification that never
      // happened.
      leg.pickupPinGrandfathered ? {} : { pickupVerifiedAt: new Date(), pickupVerificationStatus: 'VERIFIED' },
      'This leg has an open exception and must be resolved by staff before it can be released.',
      { userId: presentedCourierUserId, label: 'Courier (verified at terminal)' },
    );
    await this.audit.record({
      action: 'SHIPMENT_LEG_PICKED_UP',
      actorId: actor.userId,
      newValue: {
        legId,
        shipmentId: leg.shipmentId,
        reference: leg.shipment.reference,
        releasedBy: 'STAFF',
        presentedCourierUserId,
        // Named explicitly so an exempted release stays distinguishable from
        // a verified one (owner ruling).
        pickupPinGrandfathered: leg.pickupPinGrandfathered,
      },
    });
    return result;
  }
}
