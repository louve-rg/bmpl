import { z } from 'zod';
import {
  AVAILABILITY_WINDOW_ROLES,
  HUB_HOURS_EXCEPTION_STATUSES,
  HUB_TYPES,
  isWithinBelize,
  LEG_KINDS,
  OUT_OF_BOUNDS_MESSAGE,
  needsFirstMile,
  needsLastMile,
  SERVICE_OPERATING_STATUSES,
  SHIPPING_SERVICES,
  TRANSPORT_MODES,
  UNLOCATABLE_ADDRESS_MESSAGE,
} from '@bmpl/shared';
import {
  cuidSchema,
  districtSchema,
  isLocatable,
  phoneSchema,
  PLATFORM_MONEY_CEILING_MINOR,
  queryBooleanSchema,
  timeOfDaySchema,
} from './common';

/**
 * Multi-leg shipping input.
 *
 * The network (hubs and routes) is configured by operations, so those schemas
 * are admin-facing and strict. The booking schema is customer-facing and applies
 * the same coordinate rules the rest of the app already enforces — a pin is both
 * coordinates or neither, and it has to be in Belize.
 */

/* ------------------------------------------------------------- the network */

const coordinates = {
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
};

/** Both-or-neither, and inside Belize. Shared by every schema that takes a pin. */
const withPinRules = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .refine((v: { latitude?: number | null; longitude?: number | null }) => (v.latitude == null) === (v.longitude == null), {
      message: 'A pinned location needs both a latitude and a longitude.',
      path: ['latitude'],
    })
    .refine((v: { latitude?: number | null; longitude?: number | null }) => v.latitude == null || isWithinBelize(v.latitude, v.longitude), {
      message: OUT_OF_BOUNDS_MESSAGE,
      path: ['latitude'],
    });

const hubBase = z.object({
  // Uppercased on the way in: the code is an operator handle and a planner
  // tie-break, and "spw" and "SPW" being two hubs would be a quiet disaster.
  code: z
    .string()
    .trim()
    .toUpperCase()
    .min(2, 'A hub code needs at least 2 characters.')
    .max(12)
    .regex(/^[A-Z0-9-]+$/, 'A hub code may only contain letters, numbers and hyphens.'),
  name: z.string().trim().min(2).max(120),
  type: z.enum(HUB_TYPES),
  district: districtSchema,
  city: z.string().trim().min(2).max(80),
  addressLine1: z.string().trim().max(200).optional(),
  addressLine2: z.string().trim().max(200).optional(),
  ...coordinates,
  // At least one, or the hub can never appear in a plan.
  modes: z.array(z.enum(TRANSPORT_MODES)).min(1, 'A hub has to handle at least one mode of transport.'),
  instructions: z.string().trim().max(1000).optional(),
  contactName: z.string().trim().max(120).optional(),
  contactPhone: phoneSchema.optional(),
  // What BML charges for the courier run between this terminal and a door in
  // its town, in minor units. 0 is allowed and MEANS "not priced yet" — the
  // quote flags it and, since the zero-total rule, booking refuses it. This
  // field was missing entirely, which meant the admin Terminals screen's
  // "Courier rate" control was stripped to nothing by this very schema and no
  // hub could EVER be priced through the product.
  courierFeeMinor: z.coerce.number().int().min(0).max(PLATFORM_MONEY_CEILING_MINOR).optional(),
  isActive: z.boolean().optional(),
  // Simulation infrastructure, exactly as courier lanes already accept: this
  // endpoint is admin-only (logistics.manage), so the flag is admin-set, never
  // an ordinary client's assertion. Without it, nothing an admin builds in the
  // console could ever serve a test customer.
  isTest: z.boolean().optional(),
});

export const createHubSchema = withPinRules(hubBase);
export const updateHubSchema = withPinRules(
  hubBase.partial().refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update.' }),
);
export type CreateHubInput = z.infer<typeof createHubSchema>;
export type UpdateHubInput = z.infer<typeof updateHubSchema>;

const routeBase = z.object({
  originHubId: cuidSchema,
  destinationHubId: cuidSchema,
  mode: z.enum(TRANSPORT_MODES),
  // TERM-ROUTE-BLANK-CARRIER-STRANDS-A-READY-LEG: a route created with nobody
  // named to operate it plans a leg that departLeg() then refuses outright
  // (no operatedByProviderId, no carrierName on the leg, no carrierName on
  // the route) — the parcel is stuck at a terminal with no screen left to
  // name a carrier before the next depart attempt. Required at the one point
  // the record is created rather than left recoverable only by chance.
  carrierName: z.string().trim().min(1, 'Name the carrier operating this route.').max(120),
  carrierPhone: phoneSchema.optional(),
  // The standing carrier ORGANIZATION for this route (BMPL-137): copied onto
  // each new leg at booking. Null clears it. Validated in the service.
  operatedByProviderId: cuidSchema.nullable().optional(),
  scheduleNote: z.string().trim().max(200).optional(),
  durationMinutes: z.coerce.number().int().min(1).max(60 * 24 * 7),
  priceMinor: z.coerce.number().int().min(0).max(PLATFORM_MONEY_CEILING_MINOR),
  isActive: z.boolean().optional(),
  // Admin-set simulation flag, consistent with hubs and courier lanes.
  isTest: z.boolean().optional(),
});

/** A route from a hub to itself would let the planner loop for free. */
const notSelfReferential = <T extends z.ZodTypeAny>(schema: T) =>
  schema.refine(
    (v: { originHubId?: string; destinationHubId?: string }) =>
      v.originHubId == null || v.destinationHubId == null || v.originHubId !== v.destinationHubId,
    { message: 'A route has to go between two different hubs.', path: ['destinationHubId'] },
  );

export const createRouteSchema = notSelfReferential(routeBase);
/** Required on create (above); still optional on an update that touches other fields, but a carrier
 *  name that IS given still has to be non-blank — see TERM-ROUTE-BLANK-CARRIER-STRANDS-A-READY-LEG. */
export const updateRouteSchema = notSelfReferential(
  routeBase.partial().refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update.' }),
);
export type CreateRouteInput = z.infer<typeof createRouteSchema>;
export type UpdateRouteInput = z.infer<typeof updateRouteSchema>;

/* -------------------------------------------------------- courier lanes */

/**
 * Two towns one courier can drive between.
 *
 * Operator-facing and strict, like the rest of the network. The one rule that
 * is not obvious is that a lane must connect two DIFFERENT towns: a town is
 * already local to itself, so a self-lane is a row that changes no answer.
 * That check needs both ends, so it lives on the object rather than a field.
 */
const courierLaneBase = z.object({
  originDistrict: districtSchema,
  originCity: z.string().trim().min(2, 'Name the town we collect from.').max(80),
  destinationDistrict: districtSchema,
  destinationCity: z.string().trim().min(2, 'Name the town we deliver to.').max(80),
  // Minor units. 0 is allowed and MEANS "not priced yet" — a quote says so
  // out loud rather than quietly shipping for free.
  priceMinor: z.coerce.number().int().min(0).max(PLATFORM_MONEY_CEILING_MINOR).optional(),
  durationMinutes: z.coerce.number().int().min(0).max(60 * 24).optional(),
  note: z.string().trim().max(200).optional(),
  isActive: z.boolean().optional(),
  isTest: z.boolean().optional(),
});

/**
 * Typed on the PARSED value, the same way the endpoint refinements above are:
 * the base schema has optional fields, so create and update parse to different
 * shapes and a bound on one would not fit the other.
 */
type CourierLaneShape = Partial<z.infer<typeof courierLaneBase>>;

const sameTown = (a?: string | null, b?: string | null) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

const laneConnectsTwoTowns = <T extends z.ZodTypeAny>(schema: T) =>
  schema.refine(
    (v: CourierLaneShape) =>
      v.originDistrict == null ||
      v.destinationDistrict == null ||
      v.originDistrict !== v.destinationDistrict ||
      !sameTown(v.originCity, v.destinationCity),
    {
      message: 'A lane has to connect two different towns — a town is already local to itself.',
      path: ['destinationCity'],
    },
  );
export const createCourierLaneSchema = laneConnectsTwoTowns(courierLaneBase);
export const updateCourierLaneSchema = laneConnectsTwoTowns(
  courierLaneBase.partial().refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update.' }),
);
export type CreateCourierLaneInput = z.infer<typeof courierLaneBase>;
export type UpdateCourierLaneInput = Partial<CreateCourierLaneInput>;

/* --------------------------------------------------------------- quoting */

/**
 * One end of a journey: either an address we collect from / deliver to, or a
 * terminal the customer handles themselves. Which one is required is decided by
 * the service type, checked in `endpointsMatchService` below.
 */
const endpointSchema = withPinRules(
  z.object({
    hubId: cuidSchema.optional(),
    name: z.string().trim().max(120).optional(),
    phone: phoneSchema.optional(),
    email: z.string().trim().email().max(160).optional(),
    company: z.string().trim().max(120).optional(),
    address: z.string().trim().max(200).optional(),
    address2: z.string().trim().max(200).optional(),
    city: z.string().trim().max(80).optional(),
    district: districtSchema.optional(),
    // A wayfinding reference, distinct from instructions — MDF-485/MDF-533,
    // same reasoning as orderAddressSchema's landmark.
    landmark: z.string().trim().max(200).optional(),
    instructions: z.string().trim().max(1000).optional(),
    ...coordinates,
  }),
);

const quoteBase = z.object({
  service: z.enum(SHIPPING_SERVICES),
  origin: endpointSchema,
  destination: endpointSchema,
  preferredMode: z.enum(TRANSPORT_MODES).optional(),
  weightGrams: z.coerce.number().int().min(1).max(2_000_000).optional(),
  pieces: z.coerce.number().int().min(1).max(500).default(1),
  description: z.string().trim().max(500).optional(),
  // Booking only. Quoting ignores it, which is the point: asking the price must
  // never move money.
  payWithWallet: z.boolean().optional().default(false),
  // The date this journey should travel on (BMPL-283). Optional, and omitting
  // it means "as soon as possible" — shipment.service.ts's travelDate() falls
  // back to now exactly as it always has. A pure calendar date; time-of-day is
  // ignored, matching RouteScheduleException. Shared by quote and create (both
  // derive from this base), so a date checked at quote time is the same date
  // booking plans against.
  requestedDate: z.coerce.date().optional(),
});

type QuoteShape = z.infer<typeof quoteBase>;

/**
 * A door end needs a district (that is how the planner attaches it to a hub); a
 * hub end needs a hub. Checking it here means the planner is never handed an
 * endpoint it cannot resolve, and the customer gets the error against the field
 * they can actually fix.
 *
 * Typed on the PARSED value rather than the schema: `pieces` has a default, so
 * the schema's input and output types differ and a `ZodType<QuoteShape>` bound
 * would only match one of them.
 */
const endpointsMatchService = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .refine((v: QuoteShape) => (v.service === 'DOOR_TO_DOOR' || v.service === 'DOOR_TO_HUB' ? !!v.origin.district : !!v.origin.hubId), {
      message: 'Tell us where to collect from: a district for a door collection, or a terminal.',
      path: ['origin'],
    })
    .refine(
      (v: QuoteShape) =>
        v.service === 'DOOR_TO_DOOR' || v.service === 'HUB_TO_DOOR' ? !!v.destination.district : !!v.destination.hubId,
      {
        message: 'Tell us where it is going: a district for a door delivery, or a terminal.',
        path: ['destination'],
      },
    );

export const shipmentQuoteSchema = endpointsMatchService(quoteBase);
// Stated rather than inferred: the refinement helper is generic over ZodTypeAny
// (see above), so `z.infer` on its result widens to `any`. Refinements never
// change the parsed shape, so the base schema's type IS the type.
export type ShipmentQuoteInput = QuoteShape;

/**
 * Booking is a quote plus the details we only need once it is real.
 *
 * A DOOR end has to answer two separate questions, and conflating them is what
 * broke "drop a pin":
 *
 *   WHERE IS IT — written down or pinned, either one alone. This used to demand
 *   a typed address unconditionally, so a customer who chose "drop a pin", was
 *   shown no street field, and placed their pin was refused at the last step
 *   with "We need the address to collect from". The form and the schema
 *   disagreed about what a complete answer is; the form was right.
 *
 *   WHICH TOWN — always, pin or no pin. The town is not location detail here:
 *   the planner compares towns to decide whether one courier can do the whole
 *   job, and an end with no town reads as "as local as the customer has told
 *   us" — which is how a road courier gets planned for a parcel that has to
 *   cross water. Quoting does not ask for it, because a customer comparing
 *   prices has not filled the form in yet; booking does, because by then the
 *   answer decides the route.
 *
 * A HUB end is asked for neither. The customer is walking into a terminal we
 * already have on file.
 */
export const createShipmentSchema = endpointsMatchService(quoteBase)
  .refine((v: QuoteShape) => !needsFirstMile(v.service) || isLocatable({ street: v.origin.address, latitude: v.origin.latitude, longitude: v.origin.longitude }), {
    message: UNLOCATABLE_ADDRESS_MESSAGE,
    path: ['origin', 'address'],
  })
  .refine((v: QuoteShape) => !needsLastMile(v.service) || isLocatable({ street: v.destination.address, latitude: v.destination.latitude, longitude: v.destination.longitude }), {
    message: UNLOCATABLE_ADDRESS_MESSAGE,
    path: ['destination', 'address'],
  })
  .refine((v: QuoteShape) => !needsFirstMile(v.service) || !!v.origin.city, {
    message: 'Which town are we collecting from?',
    path: ['origin', 'city'],
  })
  .refine((v: QuoteShape) => !needsLastMile(v.service) || !!v.destination.city, {
    message: 'Which town is it going to?',
    path: ['destination', 'city'],
  })
  .refine((v: QuoteShape) => !!v.destination.name && !!v.destination.phone, {
    // Somebody has to be reachable at the far end, whether a driver is knocking
    // on their door or they are collecting from a counter.
    message: 'We need a name and phone number for whoever is receiving this.',
    path: ['destination', 'name'],
  });
export type CreateShipmentInput = QuoteShape;

/**
 * The sender's own recovery path for a gap reported against this shipment
 * (Edward): `destinationEmail` is the ONLY automatic channel a recipient
 * with no BML account has for retrieving their delivery/collection code
 * (`requestDeliveryCodeEmail`/`requestCollectionCodeEmail` in
 * shipment.service.ts) — no SMS channel exists (owner ruling), so a
 * shipment booked with no recipient email on file left that recipient with
 * no way to ever receive one, with no way for the sender to fix it after
 * the fact. This is that fix: at least one field, so a caller cannot submit
 * an empty, no-op update.
 *
 * Deliberately NOT the same shape as `endpointSchema` — this never touches
 * address/district/coordinates. Correcting WHERE a parcel goes is a reroute
 * (`rerouteSchema`), a materially different, priced action; this only
 * corrects WHO can be reached once it is already on its way there.
 */
export const updateRecipientContactSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    phone: phoneSchema.optional(),
    email: z.string().trim().email().max(160).optional(),
  })
  .refine((v) => v.name !== undefined || v.phone !== undefined || v.email !== undefined, {
    message: 'Nothing to update.',
  });
export type UpdateRecipientContactInput = z.infer<typeof updateRecipientContactSchema>;

/* ------------------------------------------------- availability windows */

/**
 * BMPL-284/285: one time range for one door-touching attempt. Deliberately
 * not a weekly pattern — a shipment is a one-time event, so there is no
 * day-of-week to attach this to, only the range itself.
 *
 * startTime !== endTime, DELIBERATELY not startTime < endTime: a strict
 * "before" rule would permanently forbid an overnight window (22:00-02:00)
 * — the same shape Michael already refused for hub exceptions on BMPL-263,
 * because there is no evidence a night-shift sender or recipient is an
 * invalid case, only that nothing consumes this table yet. Only a
 * zero-duration window is rejected.
 *
 * PERMITTING STORAGE OBLIGATES WHOEVER BUILDS THE CONSUMER: an overnight
 * row (endTime < startTime) IS storable, and a future membership check
 * that reaches for `startTime <= t && t < endTime` will silently never
 * match one. Whoever builds that consumer must decide explicitly how to
 * interpret it — same warning repeated in the migration
 * (20261104170400_shipment_availability_windows) and on the Prisma model.
 */
export const availabilityWindowRoleSchema = z.enum(AVAILABILITY_WINDOW_ROLES);

const availabilityWindowInputSchema = z
  .object({
    role: availabilityWindowRoleSchema,
    startTime: timeOfDaySchema,
    endTime: timeOfDaySchema,
  })
  .refine((w) => w.startTime !== w.endTime, {
    message: 'A window needs a start time different from its end time.',
    path: ['endTime'],
  });

/**
 * The whole set, replaced in one call — same "replace all, not patch one
 * row" shape as setHubWeeklyHoursSchema below: a window the sender no
 * longer submits is a window that no longer applies, never a stale row
 * sitting beside new ones. Up to 10 across both roles together — "9-12,
 * 2-5" per party is the shape the card describes; ten is room for that
 * twice over with margin, not a number anyone is expected to reach.
 */
export const setAvailabilityWindowsSchema = z.object({
  windows: z.array(availabilityWindowInputSchema).max(10),
});
export type SetAvailabilityWindowsInput = z.infer<typeof setAvailabilityWindowsSchema>;

/**
 * CLOSE-2: the emailed, short-lived, single-use reveal token an unlinked
 * recipient exchanges for their delivery code. 10 characters, the same
 * 32-symbol alphabet `recipientToken` uses (packages/api's
 * ShipmentService#generateDeliveryCodeRevealToken) — bounded length only,
 * never a format assumption that could reject a value the service itself
 * would have generated.
 */
export const revealDeliveryCodeSchema = z.object({
  revealToken: z.string().trim().min(1).max(32),
});
export type RevealDeliveryCodeInput = z.infer<typeof revealDeliveryCodeSchema>;

/** MDF-709: the collection-code counterpart, same shape, separate token. */
export const revealCollectionCodeSchema = z.object({
  revealToken: z.string().trim().min(1).max(32),
});
export type RevealCollectionCodeInput = z.infer<typeof revealCollectionCodeSchema>;

/* ------------------------------------------------------- operating a leg */

/** Confirming a line-haul departed. */
export const legDepartSchema = z.object({
  carrierName: z.string().trim().max(120).optional(),
  carrierBookingRef: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
});
export type LegDepartInput = z.infer<typeof legDepartSchema>;

/**
 * Recording a real carrier commitment for a transport leg's departure and/or
 * arrival (BMPL-346) — the only writer for `ShipmentLeg.scheduledDepartureAt`
 * / `scheduledArrivalAt`. At least one of the two; when both are given,
 * arrival has to be after departure, the same shape `passengerTripCreateSchema`
 * already uses for the same pair of fields on `PassengerTrip`.
 */
export const legScheduleSchema = z
  .object({
    scheduledDepartureAt: z.coerce.date().optional(),
    scheduledArrivalAt: z.coerce.date().optional(),
  })
  .refine((v) => v.scheduledDepartureAt != null || v.scheduledArrivalAt != null, {
    message: 'Give a scheduled departure or arrival time.',
  })
  .refine((v) => !v.scheduledDepartureAt || !v.scheduledArrivalAt || v.scheduledArrivalAt > v.scheduledDepartureAt, {
    message: 'The scheduled arrival must be after the scheduled departure.',
    path: ['scheduledArrivalAt'],
  });
export type LegScheduleInput = z.infer<typeof legScheduleSchema>;

/** A handoff carries at most this many proof-of-delivery photos per call — same cap as marketplace's confirmDeliverySchema.podPhotoKeys. */
export const MAX_HANDOFF_POD_PHOTO_KEYS = 6;

/**
 * Confirming a leg's handoff. The PIN is what the RECEIVER holds, so whoever is
 * handing over has to produce it — the same shape as the delivery PIN that
 * already works.
 */
export const legHandoffSchema = z.object({
  pin: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Enter the handoff code.'),
  receivedByName: z.string().trim().min(2).max(120),
  note: z.string().trim().max(500).optional(),
  /**
   * MDF-1837/MDF-1841: proof-of-delivery photo(s) for THIS handoff, stored on
   * ShipmentLeg.podPhotoKeys — distinct from handoffPhotoKeys (pickup
   * evidence, despite its name; see that column's own schema comment). Taken
   * by whoever is handing over, at the same moment they produce the PIN, so
   * it travels in the same call rather than a separate upload-then-attach
   * round trip — mirroring marketplace's confirmDeliverySchema.podPhotoKeys
   * shape exactly. Optional: most legs still submit none, same as today.
   */
  podPhotoKeys: z.array(z.string().trim().min(1).max(512)).max(MAX_HANDOFF_POD_PHOTO_KEYS).optional(),
  ...coordinates,
  /**
   * TERM-5: who is physically presenting the code, asserted explicitly by
   * the caller rather than inferred from who is signed in. Absent on the
   * courier's own app call (the courier IS the actor there, so
   * ShipmentService.verifyLegPinOrThrow falls back to the actor's own
   * identity, exactly as before this field existed).
   *
   * TERM-7: when supplied, `ShipmentService.completeLeg` leaves this value
   * exactly as given and checks it against the leg's own assignment —
   * never overwrites it with the derived identity, so a wrong claim is
   * refused rather than silently ignored. `presentedByAssignedCourier`
   * below exists for the OTHER case: no identity known at all, so the
   * server derives and fills one in.
   */
  presentedCourierUserId: cuidSchema.optional(),
  /**
   * TERM-7: staff asserting "whoever is currently assigned to this leg is
   * who presented this code" — without the client ever learning or sending
   * that person's user id. Oscar's handoff-desk screen needed a way to
   * submit a FIRST_MILE handoff on a courier's behalf, but `expectedAtHub`
   * deliberately never exposes a courier's user id (BMPL-247's minimum-
   * identity line), so there was no legitimate value to put in
   * `presentedCourierUserId` above. Setting this instead makes
   * `ShipmentService.completeLeg` look the assignment up itself.
   */
  presentedByAssignedCourier: z.literal(true).optional(),
});
export type LegHandoffInput = z.infer<typeof legHandoffSchema>;

/**
 * Confirming a leg's pickup. Mirrors legHandoffSchema's pin shape exactly —
 * the SENDER holds this one, the collecting driver must produce it. Only
 * enforced server-side for a leg that genuinely starts at a door
 * (ShipmentService.verifyLegPinOrThrow decides that, not this schema); every
 * other leg kind/service combination accepts and ignores this field.
 */
// `pin` is OPTIONAL at the schema level on purpose: a leg where no pickup
// code was ever enforceable must keep working with no body at all (the
// driver app's existing call shape everywhere this does not apply). The
// service layer, which alone knows whether THIS leg enforces one, is what
// turns a missing/empty/malformed pin into a hard rejection on a leg that
// does — never a silent pass-through either way.
export const legPickupSchema = z.object({
  pin: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Enter the collection code.')
    .optional(),
});
export type LegPickupInput = z.infer<typeof legPickupSchema>;

/**
 * TERM-5: staff release a LAST_MILE leg to the courier presenting their own
 * terminal code at a hub counter — the second half of the handoff reversal,
 * closing the gap where `confirmPickup` (the courier's own self-submit path)
 * takes no code at all for this leg kind.
 *
 * TERM-7: `presentedCourierUserId` is now optional. When omitted,
 * `ShipmentService.staffReleaseToCourier` derives the presenting courier
 * from the leg's own assignment (this route only ever exists for a leg
 * that already has one). When supplied, it is left as given and checked
 * against that same assignment — like `legHandoffSchema`'s own field, a
 * wrong claim is refused, not silently overwritten.
 */
export const legReleaseToCourierSchema = z.object({
  pin: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Enter the collection code.'),
  presentedCourierUserId: cuidSchema.optional(),
});
export type LegReleaseToCourierInput = z.infer<typeof legReleaseToCourierSchema>;

/** An operator recording that something went wrong on a leg. */
export const legExceptionSchema = z.object({
  reason: z.string().trim().min(4, 'Say what happened.').max(500),
});
export type LegExceptionInput = z.infer<typeof legExceptionSchema>;

/** A leg carries at most this many pickup-evidence photos, total — not per call (MDF-55). */
export const MAX_PICKUP_PHOTO_KEYS = 6;

/** Attach pickup-evidence photo keys (server-side upload) to the courier's own leg. */
export const legPickupPhotoSchema = z.object({
  photoKeys: z.array(z.string().trim().min(1).max(512)).min(1).max(MAX_PICKUP_PHOTO_KEYS),
});
export type LegPickupPhotoInput = z.infer<typeof legPickupPhotoSchema>;

/**
 * Resolving a leg exception — the way back out of the state legExceptionSchema
 * records the way into.
 *
 * RESUME says the problem was dealt with where the parcel stands and the same
 * actors continue. RELEASE_DRIVER says the assigned driver cannot do the job
 * and the leg goes back to the dispatch pool — only legal while the parcel has
 * not moved, which the service enforces (custody is not a validation question).
 */
export const resolveLegExceptionSchema = z.object({
  resolution: z.enum(['RESUME', 'RELEASE_DRIVER']),
  note: z.string().trim().min(4, 'Say how it was resolved.').max(500),
});
export type ResolveLegExceptionInput = z.infer<typeof resolveLegExceptionSchema>;

/**
 * MDF-1074: recovering a leg stranded because its own shipment was already
 * resolved another way (returned/rerouted) — `resolveLegExceptionSchema`'s
 * RESUME/RELEASE_DRIVER both deliberately refuse that case (the original
 * attempt is over), so this is its own, narrower action. No `resolution`
 * field, same reasoning `unlockShipmentCollectionSchema` already gives: there
 * is only one way out of this specific dead end.
 */
export const recoverStrandedLegSchema = z.object({
  note: z.string().trim().min(4, 'Say why this leg is being recovered.').max(500),
});
export type RecoverStrandedLegInput = z.infer<typeof recoverStrandedLegSchema>;

/**
 * Confirming a return-to-sender (BMPL-183/343). Deliberately its own action,
 * not a third `resolveLegExceptionSchema` resolution: RESUME/RELEASE_DRIVER
 * restore the SAME leg to an active state and create no charge, while a
 * return books a wholly new shipment and charges the customer — owner Ruling
 * 2 requires the stricter `logistics.manage` for exactly that reason, one
 * permission tier below where RESUME/RELEASE_DRIVER sit. No price field
 * here: the price is never taken from the client (see `previewReturn`,
 * which is read-only and moves nothing), it is always recalculated fresh at
 * confirmation, the same rule `create()` already applies to every shipment.
 */
export const returnToSenderSchema = z.object({
  note: z.string().trim().min(4, 'Say why this is being returned.').max(500),
});
export type ReturnToSenderInput = z.infer<typeof returnToSenderSchema>;

/**
 * Confirming (or previewing) a reroute (BMPL-343). A reroute is not a
 * return: it redirects to a NEW destination the operator supplies here,
 * never back to the original sender, so it needs the destination endpoint a
 * return never asks for. The origin side is never asked for either — it is
 * always wherever the parcel currently sits (the original shipment's own
 * destination), the same fixed point `reversedReturnInput` uses, derived in
 * shipment.service.ts, never taken from a caller.
 *
 * There is no explicit `service` field to say whether this new destination
 * is a door or a terminal, unlike a fresh booking — a reroute has no
 * `service` of its own to choose, so hubId's presence IS the answer: filled
 * in means a terminal, left out means a door, exactly how `endpointSchema`
 * is used everywhere else a caller already knows which one they mean.
 *
 * The destination-only checks are shared by preview (price only, no note
 * needed — asking never moves money, same rule `shipmentQuoteSchema`
 * follows) and confirm, so what counts as a valid redirect cannot drift
 * between the two the way `loadRerouteLeg` already keeps it from drifting on
 * the service side.
 */
const rerouteDestinationChecks = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .refine((v: { destination: z.infer<typeof endpointSchema> }) => !!v.destination.hubId || !!v.destination.district, {
      message: 'Tell us where to redirect it: a district for a door delivery, or a terminal.',
      path: ['destination'],
    })
    .refine(
      (v: { destination: z.infer<typeof endpointSchema> }) =>
        !!v.destination.hubId || isLocatable({ street: v.destination.address, latitude: v.destination.latitude, longitude: v.destination.longitude }),
      { message: UNLOCATABLE_ADDRESS_MESSAGE, path: ['destination', 'address'] },
    )
    .refine((v: { destination: z.infer<typeof endpointSchema> }) => !!v.destination.hubId || !!v.destination.city, {
      message: 'Which town is it going to?',
      path: ['destination', 'city'],
    })
    .refine((v: { destination: z.infer<typeof endpointSchema> }) => !!v.destination.name && !!v.destination.phone, {
      message: 'We need a name and phone number for whoever is receiving this.',
      path: ['destination', 'name'],
    });

export const previewRerouteSchema = rerouteDestinationChecks(z.object({ destination: endpointSchema }));
export type PreviewRerouteInput = z.infer<typeof previewRerouteSchema>;

export const rerouteSchema = rerouteDestinationChecks(
  z.object({
    destination: endpointSchema,
    note: z.string().trim().min(4, 'Say why this is being rerouted.').max(500),
  }),
);
export type RerouteInput = z.infer<typeof rerouteSchema>;

/**
 * Recording that a recipient collected their parcel from a terminal.
 *
 * TERM-12 / MDF-645: `code` is optional, not required, because a shipment
 * that predates this feature (`collectionPinGrandfathered`) genuinely has no
 * code to present — ShipmentService.verifyCollectionPinOrThrow is the single
 * place that decides whether an absent code is a refusal or a no-op,
 * exactly as `legHandoffSchema`'s `pin` required-ness is decided by its own
 * caller rather than by this schema needing two shapes.
 */
export const collectShipmentSchema = z.object({
  collectedByName: z.string().trim().min(2, 'Who collected it?').max(120),
  code: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Enter the collection code.')
    .optional(),
});
export type CollectShipmentInput = z.infer<typeof collectShipmentSchema>;

/**
 * TERM-12 / MDF-645 follow-up: the way back out of a locked collection code.
 * Same shape as `resolveLegExceptionSchema`'s mandatory `note` — an
 * administrator overriding a security lockout leaves a reason, same as
 * resolving a leg exception does. No `resolution` field: unlike a leg
 * exception, there is only one way out of a maxed collection-code counter.
 */
export const unlockShipmentCollectionSchema = z.object({
  note: z.string().trim().min(4, 'Say why this is being unlocked.').max(500),
});
export type UnlockShipmentCollectionInput = z.infer<typeof unlockShipmentCollectionSchema>;

/**
 * MDF-718 (TERM-UNLOCK-REQ): the terminal-facing REQUEST counterpart to
 * `unlockShipmentCollectionSchema` above — same shape, because the one
 * thing a MANAGER must state is identical to what an admin must state
 * (why), not because the two actions are the same action. Kept as its own
 * schema, not a reuse of `unlockShipmentCollectionSchema`, so the two can
 * diverge later without one silently constraining the other.
 */
export const requestCollectionUnlockSchema = z.object({
  note: z.string().trim().min(4, 'Say why this unlock is being requested.').max(500),
});
export type RequestCollectionUnlockInput = z.infer<typeof requestCollectionUnlockSchema>;

/**
 * EDW-P2 (MDF-1173): the "lead with the code" lookup — a terminal clerk has
 * a courier standing at the counter holding a code and nothing else (no
 * reference, no shipment id). Same shape check as `legHandoffSchema`'s own
 * `pin` field — client and server both validate the code's shape, per the
 * owner's ruling, so a malformed code is rejected before it ever reaches the
 * lookup and burns no attempt against anything.
 */
export const legLookupByCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Enter the handoff code.'),
});
export type LegLookupByCodeInput = z.infer<typeof legLookupByCodeSchema>;

/* ------------------------------------------- carrier organizations (137) */

/**
 * The operating profile behind an approved SHIPPING_PROVIDER role. Mirrors
 * passengerProviderProfileSchema field for field — the same idea gets the same
 * shape. isTest deliberately absent: admin-set only.
 */
export const shippingProviderProfileSchema = z.object({
  businessName: z.string().trim().min(1, 'Business name is required.').max(160),
  description: z.string().trim().max(2000).optional(),
  contactEmail: z.string().trim().email('A valid contact email is required.').max(320),
  contactPhone: phoneSchema.optional(),
  district: districtSchema.optional(),
  city: z.string().trim().max(120).optional(),
  addressLine1: z.string().trim().max(200).optional(),
  operatingLicenceNumber: z.string().trim().max(60).optional(),
  operatingLicenceExpiry: z.coerce.date().optional(),
});
export type ShippingProviderProfileInput = z.infer<typeof shippingProviderProfileSchema>;

export const shippingProviderProfileUpdateSchema = shippingProviderProfileSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update.' });
export type ShippingProviderProfileUpdateInput = z.infer<typeof shippingProviderProfileUpdateSchema>;

/**
 * Admin sets (or clears, with null) the carrier ORGANIZATION operating a
 * transport leg. The org must be active, its owner's SHIPPING_PROVIDER role
 * approved, and its simulation flag matching the shipment's — all enforced in
 * the service, where the facts live.
 */
export const setLegOperatorSchema = z.object({
  providerProfileId: cuidSchema.nullable(),
});
export type SetLegOperatorInput = z.infer<typeof setLegOperatorSchema>;

/**
 * Route operating-day configuration (BMPL-186). Same schema whether the
 * caller is the carrier (own route only, checked in the service) or admin
 * acting on any route - one rule, not two that could disagree.
 */
export const serviceOperatingStatusSchema = z.enum(SERVICE_OPERATING_STATUSES);

const routeOperatingDayInputSchema = z.object({
  dayOfWeek: z.number().int().min(0, '0=Sunday .. 6=Saturday.').max(6, '0=Sunday .. 6=Saturday.'),
  status: serviceOperatingStatusSchema,
  note: z.string().trim().max(300).optional(),
});

/**
 * The whole weekly pattern, replaced in one call: partial submission would
 * leave stale days from a previous version sitting alongside new ones,
 * silently disagreeing about the same day-of-week.
 */
export const setRouteWeeklyScheduleSchema = z.object({
  days: z
    .array(routeOperatingDayInputSchema)
    .min(1, 'At least one day is required.')
    .max(7)
    .refine((days) => new Set(days.map((d) => d.dayOfWeek)).size === days.length, {
      message: 'Each day of the week may appear only once.',
    }),
});
export type SetRouteWeeklyScheduleInput = z.infer<typeof setRouteWeeklyScheduleSchema>;

/**
 * A single date-specific override - a known future closure, a holiday the
 * carrier observes, a one-off reduced run. `date` truncates to a calendar
 * date server-side; there is no time-of-day component to a service-level
 * exception.
 */
export const addRouteScheduleExceptionSchema = z.object({
  date: z.coerce.date(),
  status: serviceOperatingStatusSchema,
  reason: z.string().trim().max(300).optional(),
});
export type AddRouteScheduleExceptionInput = z.infer<typeof addRouteScheduleExceptionSchema>;

/**
 * Hub weekly opening hours (BMPL-260/262/263). Same field shape as
 * vendorHoursSchema (marketplace.ts) — a counter's hours are a continuous
 * open/close window, not a route's run/reduced/not-run status, which is why
 * hubs get this schema rather than routeOperatingDayInputSchema above. Same
 * "replace the whole week in one call" reasoning too: a partial submission
 * would leave a stale day sitting alongside new ones.
 */
const hubOpeningDayInputSchema = z
  .object({
    dayOfWeek: z.number().int().min(0, '0=Sunday .. 6=Saturday.').max(6, '0=Sunday .. 6=Saturday.'),
    isClosed: z.boolean().default(false),
    openTime: timeOfDaySchema.optional(),
    closeTime: timeOfDaySchema.optional(),
  })
  .refine((h) => h.isClosed || (h.openTime && h.closeTime && h.openTime < h.closeTime), {
    message: 'Open days need an open time earlier than the close time.',
  });

export const setHubWeeklyHoursSchema = z.object({
  days: z
    .array(hubOpeningDayInputSchema)
    .max(7)
    .refine((days) => new Set(days.map((d) => d.dayOfWeek)).size === days.length, {
      message: 'Each day of the week may appear only once.',
    }),
});
export type SetHubWeeklyHoursInput = z.infer<typeof setHubWeeklyHoursSchema>;

/**
 * A single hub hours exception (BMPL-262/263). MODIFIED needs BOTH an open
 * and a close time, never one alone — the resolver (packages/shared/src/
 * hub-hours.ts) requires both before it will compare an instant against
 * them, and the database CHECK (hub_hours_exceptions_times_match_status)
 * enforces the same rule. This refine exists so a caller gets a real
 * validation message instead of a 500 from that constraint — it does not
 * replace the constraint, which stays as the backstop for every writer that
 * is not this endpoint.
 */
export const hubHoursExceptionStatusSchema = z.enum(HUB_HOURS_EXCEPTION_STATUSES);

export const addHubHoursExceptionSchema = z
  .object({
    date: z.coerce.date(),
    status: hubHoursExceptionStatusSchema,
    openTime: timeOfDaySchema.optional(),
    closeTime: timeOfDaySchema.optional(),
    reason: z.string().trim().max(300).optional(),
  })
  .refine(
    (e) =>
      e.status === 'MODIFIED'
        ? !!e.openTime && !!e.closeTime && e.openTime < e.closeTime
        : e.openTime == null && e.closeTime == null,
    { message: 'MODIFIED needs both an open time and a close time (open before close); CLOSED needs neither.' },
  );
export type AddHubHoursExceptionInput = z.infer<typeof addHubHoursExceptionSchema>;

/** Admin adds (or reactivates) a member of a carrier organization. */
export const addProviderMemberSchema = z.object({
  userId: cuidSchema,
  memberRole: z.enum(['OWNER', 'STAFF']).optional(),
});
export type AddProviderMemberInput = z.infer<typeof addProviderMemberSchema>;

/**
 * MDF-COURIER D5. Every provider-status endpoint is a separate route named
 * for its action (mirrors admin.service.ts's approve/reject/suspendRole/
 * restoreRole/revokeRole — a generic `{ to }` body would let a caller name
 * any target status and push the "is this edge legal" check entirely into
 * the service, same reason those role endpoints are already split this
 * way). REJECT/SUSPEND/REVOKE carry the reason the CARRIER will see on
 * their own profile (D5's carrier-visible-reason rule) so it is required,
 * not optional, on exactly those three.
 */
export const providerStatusOptionalNoteSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type ProviderStatusOptionalNoteInput = z.infer<typeof providerStatusOptionalNoteSchema>;

export const providerStatusRequiredReasonSchema = z.object({
  reason: z.string().trim().min(1, 'A reason is required.').max(500),
});
export type ProviderStatusRequiredReasonInput = z.infer<typeof providerStatusRequiredReasonSchema>;

/** D3: the carrier rejects an assigned LINE_HAUL leg. Required — this leg
 *  returns to unassigned and the reason is what operations sees on the
 *  resulting exception. */
export const legOperatorRejectSchema = z.object({
  reason: z.string().trim().min(1, 'A reason is required.').max(500),
});
export type LegOperatorRejectInput = z.infer<typeof legOperatorRejectSchema>;

/**
 * Self-service route claim/release. `providerProfileId` is optional: almost
 * every carrier belongs to exactly one organization (born as its OWNER),
 * so the common case needs no id at all — the service resolves "my org" and
 * only asks for one when the caller genuinely belongs to more than one.
 * Never a route to CREATE a route or set its price — those stay
 * admin-entered business configuration; this only claims or releases one
 * that already exists and is currently unassigned. (Schedule is separate:
 * the weekly-schedule/exception routes ARE carrier self-service and DO
 * reach a real customer quote — see the MDF-528 migration comment in
 * `packages/database`.)
 */
export const claimRouteOperatorSchema = z.object({
  providerProfileId: cuidSchema.optional(),
});
export type ClaimRouteOperatorInput = z.infer<typeof claimRouteOperatorSchema>;

/**
 * Admin assigns a driver (+ one of their approved vehicles) to a courier leg by
 * hand — the production path while automatic dispatch is off. Same shape as the
 * delivery console's assign, deliberately: one vocabulary for one job.
 */
export const assignShipmentLegSchema = z.object({
  driverProfileId: cuidSchema,
  vehicleId: cuidSchema,
});
export type AssignShipmentLegInput = z.infer<typeof assignShipmentLegSchema>;

/** Admin reassigns a courier leg; a reason is mandatory (preserves history). */
export const reassignShipmentLegSchema = z.object({
  driverProfileId: cuidSchema,
  vehicleId: cuidSchema,
  reason: z.string().trim().min(1, 'A reason is required.').max(500),
});
export type ReassignShipmentLegInput = z.infer<typeof reassignShipmentLegSchema>;

export const cancelShipmentSchema = z.object({
  reason: z.string().trim().min(4, 'Say why it is being cancelled.').max(500),
});
export type CancelShipmentInput = z.infer<typeof cancelShipmentSchema>;

/** Admin listing filters. */
export const shipmentListSchema = z.object({
  status: z.string().trim().max(40).optional(),
  service: z.enum(SHIPPING_SERVICES).optional(),
  includeTest: queryBooleanSchema.optional(),
  // MDF-500: the owner's ruling requires a SUSPENDED/REVOKED carrier's
  // existing shipments to remain visible to administrators and support
  // safe completion, reassignment or controlled recovery — this is the
  // discovery filter that makes that possible. Matches any shipment with
  // at least one leg operated by this carrier org (see `listForOps`).
  // Named for the underlying leg column it matches, not `providerProfileId`
  // — the admin console (Oscar, MDF-524) was already built against this
  // name before the two sides reconciled, and the name is arbitrary either
  // way, so this side matched his rather than making him rework it.
  operatedByProviderId: cuidSchema.optional(),
  /**
   * CLOSE-21: a leg of this shipment is EXHAUSTED or UNAVAILABLE (the same
   * two causes `needsDriver` on the response already collapses). A separate
   * filter rather than a sort — Prisma cannot order by "some related leg
   * matches a filter," only by a plain column, and a blended sort would only
   * push a stranded shipment nearer the top of a paginated list, not
   * guarantee it is findable at all. This puts every one on one page.
   */
  needsDriver: queryBooleanSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ShipmentListInput = z.infer<typeof shipmentListSchema>;

export const legKindSchema = z.enum(LEG_KINDS);
