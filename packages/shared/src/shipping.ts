/**
 * Multi-leg shipping — the shared domain vocabulary.
 *
 * WHY THIS EXISTS BESIDE OrderDelivery, NOT INSTEAD OF IT.
 *
 * A Belize City vendor delivering to a Belize City customer is one courier and
 * one custody transfer, and the OrderDelivery state machine already models that
 * correctly and is heavily tested. Forcing it through a shipment orchestrator
 * would add legs, hubs and handoffs to a journey that has none of them.
 *
 * Placencia to San Pedro is a different shape: several custody transfers, a
 * carrier BML does not employ, and a parcel that sits at a terminal in between.
 * That needs orchestration ABOVE the courier layer, and each courier leg is
 * still an ordinary OrderDelivery underneath, dispatched by the existing engine
 * to the existing drivers.
 *
 * So: a Shipment is a plan. Its legs are the steps. A courier leg delegates to
 * the proven delivery machinery; a line-haul leg is operated by a carrier and
 * confirmed by an operator. The customer sees one journey.
 *
 * Framework-free so the API, the web app and the tests share one definition.
 */

/* ------------------------------------------------------------ transport */

/** How a leg physically moves. */
export const TRANSPORT_MODES = ['LAND', 'AIR', 'SEA'] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const TRANSPORT_MODE_LABELS: Record<TransportMode, string> = {
  LAND: 'Road',
  AIR: 'Flight',
  SEA: 'Boat',
};

/* ----------------------------------------------------------------- hubs */

/**
 * Somewhere a parcel can be handed over. Deliberately broad: BML does not own
 * airports or water-taxi terminals, it hands parcels to whoever does.
 */
export const HUB_TYPES = [
  'AIRPORT',
  'AIRSTRIP',
  'WATER_TAXI_TERMINAL',
  'SEA_TERMINAL',
  'BUS_TERMINAL',
  'WAREHOUSE',
  'DISTRIBUTION_CENTER',
  'BMPL_HUB',
] as const;
export type HubType = (typeof HUB_TYPES)[number];

export const HUB_TYPE_LABELS: Record<HubType, string> = {
  AIRPORT: 'Airport',
  AIRSTRIP: 'Airstrip',
  WATER_TAXI_TERMINAL: 'Water taxi terminal',
  SEA_TERMINAL: 'Sea terminal',
  BUS_TERMINAL: 'Bus terminal',
  WAREHOUSE: 'Warehouse',
  DISTRIBUTION_CENTER: 'Distribution centre',
  BMPL_HUB: 'BML hub',
};

/* -------------------------------------------------------- service level */

/**
 * What the customer is buying, expressed as which ends BML is responsible for.
 * "Door" means we collect from / deliver to an address; "Hub" means the customer
 * or recipient handles that end at a terminal themselves.
 */
export const SHIPPING_SERVICES = ['DOOR_TO_DOOR', 'DOOR_TO_HUB', 'HUB_TO_DOOR', 'HUB_TO_HUB'] as const;
export type ShippingService = (typeof SHIPPING_SERVICES)[number];

export const SHIPPING_SERVICE_LABELS: Record<ShippingService, string> = {
  DOOR_TO_DOOR: 'Door to door',
  DOOR_TO_HUB: 'Door to terminal',
  HUB_TO_DOOR: 'Terminal to door',
  HUB_TO_HUB: 'Terminal to terminal',
};

/** Customer-facing explanations. No internal jargon. */
export const SHIPPING_SERVICE_DESCRIPTIONS: Record<ShippingService, string> = {
  DOOR_TO_DOOR: 'We collect from the sender and deliver to the door. You do nothing in between.',
  DOOR_TO_HUB: 'We collect from the sender and take it to the terminal. The recipient collects it there.',
  HUB_TO_DOOR: 'You drop it at the terminal. We take it from there and deliver to the door.',
  HUB_TO_HUB: 'You drop it at the terminal and the recipient collects it at the other end.',
};

/** Does this service need us to collect from an address? */
export const needsFirstMile = (s: ShippingService): boolean => s === 'DOOR_TO_DOOR' || s === 'DOOR_TO_HUB';
/** Does this service need us to deliver to an address? */
export const needsLastMile = (s: ShippingService): boolean => s === 'DOOR_TO_DOOR' || s === 'HUB_TO_DOOR';

/* ------------------------------------------------------------ leg kinds */

/** A leg's role in the journey. */
/**
 * DIRECT is one courier taking a parcel from the sender's door straight to the
 * recipient's door. It exists because a local door-to-door journey genuinely has
 * no terminal in it, and the alternative — inventing a hub transfer for a parcel
 * that never goes near a terminal — would both mis-price the job and send the
 * driver somewhere nobody needs them to go.
 */
export const LEG_KINDS = ['DIRECT', 'FIRST_MILE', 'LINE_HAUL', 'LAST_MILE'] as const;
export type LegKind = (typeof LEG_KINDS)[number];

export const LEG_KIND_LABELS: Record<LegKind, string> = {
  DIRECT: 'Collection and delivery',
  FIRST_MILE: 'Collection',
  LINE_HAUL: 'Transport',
  LAST_MILE: 'Final delivery',
};

/** Legs a BML courier drives, as opposed to a carrier's line-haul. */
export const COURIER_LEG_KINDS: readonly LegKind[] = ['DIRECT', 'FIRST_MILE', 'LAST_MILE'];
export const isCourierLeg = (k: LegKind): boolean => COURIER_LEG_KINDS.includes(k);

/* ------------------------------------------------- availability windows */

/**
 * BMPL-284/285: which door-touching attempt a sender/recipient availability
 * window governs. SENDER governs the FIRST_MILE pickup; RECIPIENT governs
 * the LAST_MILE delivery. The resolver lives in
 * `packages/shared/src/availability-windows.ts` (`isAvailable`), not here —
 * this file stays just the string-literal source of truth
 * @bmpl/validation and @bmpl/database's generated Prisma enum agree on, the
 * same role this file already plays for LEG_KINDS. That resolver is read by
 * `ShipmentDispatchService.dispatchLeg` (BMPL-287), which DEFERS a leg
 * whose sender or recipient is outside their configured window at the
 * projected pickup/delivery instant — a dispatch gate, not a display, wired
 * the same PR that first added the resolver.
 */
export const AVAILABILITY_WINDOW_ROLES = ['SENDER', 'RECIPIENT'] as const;
export type AvailabilityWindowRole = (typeof AVAILABILITY_WINDOW_ROLES)[number];

/* --------------------------------------------------------- leg statuses */

export const LEG_STATUSES = [
  'PENDING', // planned, not yet actionable
  'READY', // its turn - a courier may be dispatched / a carrier may load
  'IN_PROGRESS', // parcel is moving on this leg
  'COMPLETED', // custody handed to the next holder
  'CANCELLED',
  'EXCEPTION',
] as const;
export type LegStatus = (typeof LEG_STATUSES)[number];

/** Legs that are finished one way or another. */
export const TERMINAL_LEG_STATUSES: readonly LegStatus[] = ['COMPLETED', 'CANCELLED'];

/* ---------------------------------------------------- shipment statuses */

/**
 * Shipment status is DERIVED from the legs (see `deriveShipmentStatus`), never
 * set independently. Two writable sources for one fact is how they drift.
 */
export const SHIPMENT_STATUSES = [
  'DRAFT',
  'AWAITING_PICKUP',
  'FIRST_MILE',
  'AT_ORIGIN_HUB',
  'IN_TRANSIT',
  'AT_DESTINATION_HUB',
  'OUT_FOR_DELIVERY',
  'AWAITING_COLLECTION', // ends at a hub; the recipient collects
  'DELIVERED',
  'EXCEPTION',
  // BMPL-356/367: neither is derived by deriveShipmentStatus() below — both
  // are layered on top in shipment.service.ts's recompute(), the same way
  // collectedAt already overrides AWAITING_COLLECTION to DELIVERED. See that
  // enum's own comment in schema.prisma for why.
  'RETURNED',
  'REROUTED',
  'CANCELLED',
] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

/**
 * MDF-746: the statuses in which the recipient's contact details are still
 * meaningfully correctable. A POSITIVE allow-list (apps/api CLAUDE.md §6), so a
 * status added later is excluded by default. Shared by the API's write gate,
 * the ops board's "no code channel" flag and the sender's correction form.
 */
const RECIPIENT_CONTACT_EDITABLE_STATUSES: readonly string[] = [
  'DRAFT',
  'AWAITING_PICKUP',
  'FIRST_MILE',
  'AT_ORIGIN_HUB',
  'IN_TRANSIT',
  'AT_DESTINATION_HUB',
  'OUT_FOR_DELIVERY',
  'AWAITING_COLLECTION',
  'EXCEPTION',
] satisfies ShipmentStatus[];

export function isRecipientContactEditable(status: string): boolean {
  return RECIPIENT_CONTACT_EDITABLE_STATUSES.includes(status);
}

export const SHIPMENT_STATUS_LABELS: Record<ShipmentStatus, string> = {
  DRAFT: 'Not yet booked',
  AWAITING_PICKUP: 'Waiting to be collected',
  FIRST_MILE: 'On the way to the terminal',
  AT_ORIGIN_HUB: 'At the departure terminal',
  IN_TRANSIT: 'In transit',
  AT_DESTINATION_HUB: 'Arrived at the destination terminal',
  OUT_FOR_DELIVERY: 'Out for delivery',
  AWAITING_COLLECTION: 'Ready to collect',
  DELIVERED: 'Delivered',
  EXCEPTION: 'Needs attention',
  RETURNED: 'Returned to sender',
  REROUTED: 'Redirected',
  CANCELLED: 'Cancelled',
};

/**
 * The label for a given status, worded for the service it belongs to.
 *
 * TERM-ORIGIN-RECEIPT-CLAIMS-CUSTODY-WITH-NO-RECORD: `SHIPMENT_STATUS_LABELS`
 * on its own says AWAITING_PICKUP is "Waiting to be collected" — true for
 * DOOR_TO_DOOR/DOOR_TO_HUB, where a courier is dispatched to go get it, but
 * HUB_TO_HUB/HUB_TO_DOOR have no FIRST_MILE leg at all: the sender walks the
 * parcel into the terminal themselves, and nobody has been or will be sent to
 * collect it. Every audience that reads a shipment's status label — sender,
 * recipient, staff — must go through this function, not the raw table, or
 * the correction only reaches whichever one call site remembered to apply it.
 */
export function shipmentStatusLabel(status: ShipmentStatus, service: ShippingService): string {
  if (status === 'AWAITING_PICKUP' && !needsFirstMile(service)) {
    return 'Awaiting drop-off at the departure terminal';
  }
  return SHIPMENT_STATUS_LABELS[status] ?? status;
}

/* ------------------------------------------------------- exception copy */

/**
 * Owner ruling (MDF-243): a customer, recipient or courier is told that an
 * issue was reported and is being looked at — never the operator's own typed
 * words, which can name a specific driver, a specific vendor, an internal
 * reference, or a cause nobody has verified yet. Staff alone keep the full
 * `exceptionReason` text; this is the one sentence anyone else ever sees for
 * it. It deliberately does not say the issue is resolved, give a new arrival
 * time, or say a refund is approved — none of those is known to be true the
 * moment an exception is merely reported.
 */
export const EXCEPTION_CUSTOMER_MESSAGE =
  'A delivery issue has been reported. We are reviewing the shipment and will provide an update.';

/**
 * The controlled mapping from a stored exception to what a non-staff
 * audience is told. There is exactly one approved category today — nothing
 * in `legExceptionSchema` classifies a reason beyond the free text an
 * operator typed, so there is nothing safe to vary the wording on. An
 * unset reason (no exception) maps to `null`, same as the field it stands
 * in for; any non-empty reason — recognised or not, since none are
 * "recognised" — maps to the one approved sentence, never to its own text.
 */
export function customerFacingExceptionReason(reason: string | null): string | null {
  return reason ? EXCEPTION_CUSTOMER_MESSAGE : null;
}

/* -------------------------------------------------------------- custody */

/** Who is holding the parcel. Every transfer is recorded. */
export const CUSTODY_HOLDERS = ['SENDER', 'DRIVER', 'HUB', 'CARRIER', 'RECIPIENT'] as const;
export type CustodyHolder = (typeof CUSTODY_HOLDERS)[number];

/* ---------------------------------------------------------- derivations */

export interface LegView {
  sequence: number;
  kind: LegKind;
  mode: TransportMode;
  status: LegStatus;
  /**
   * MDF-926: optional — `isLegActionable` never reads it, so every existing
   * caller that builds a `LegView` without this field (it is cast, not
   * assigned, at every call site) keeps working unchanged. Only
   * `deriveShipmentStatus`'s own LINE_HAUL branch below reads it, and only
   * to tell "departed, still moving" apart from "arrived, waiting on
   * handoff" — the one leg kind where `status` alone cannot, since
   * `arriveLeg` deliberately stamps this without advancing `status` (that
   * only happens at handoff; see shipment.service.ts's own `arriveLeg`).
   */
  arrivedAt?: Date | string | null;
}

/**
 * The shipment's status, computed from its legs.
 *
 * `endsAtHub` distinguishes "delivered to the door" from "waiting to be
 * collected at a terminal" — both are successful completions, and calling the
 * second one DELIVERED would tell the recipient their parcel had arrived
 * somewhere it has not.
 */
export function deriveShipmentStatus(legs: readonly LegView[], endsAtHub: boolean): ShipmentStatus {
  if (legs.length === 0) return 'DRAFT';
  if (legs.some((l) => l.status === 'EXCEPTION')) return 'EXCEPTION';

  const ordered = [...legs].sort((a, b) => a.sequence - b.sequence);
  const live = ordered.filter((l) => l.status !== 'CANCELLED');
  if (live.length === 0) return 'CANCELLED';

  if (live.every((l) => l.status === 'COMPLETED')) return endsAtHub ? 'AWAITING_COLLECTION' : 'DELIVERED';

  // The first leg that has not finished is the one that describes the shipment.
  const current = live.find((l) => l.status !== 'COMPLETED')!;
  const priorLegs = live.filter((l) => l.sequence < current.sequence);
  // TERM-ORIGIN-RECEIPT-CLAIMS-CUSTODY-WITH-NO-RECORD: `[].every(...)` is
  // vacuously true, so when `current` is the shipment's own first live leg
  // (HUB_TO_HUB/HUB_TO_DOOR have no FIRST_MILE before their LINE_HAUL leg)
  // "no prior leg exists" was reading as "every prior leg finished" — true
  // the instant a leg is created, unpaid, before anyone has dropped anything
  // off. `priorDone` now requires an actual completed prior leg, not merely
  // the absence of one.
  const priorDone = priorLegs.length > 0 && priorLegs.every((l) => l.status === 'COMPLETED');

  // One courier, door to door. Before they set off the parcel is still with the
  // sender; once they have it, it is on its way to the recipient. Falling through
  // to the LAST_MILE branch below would report "at the destination terminal" for
  // a journey that has no terminal and has not even been collected yet.
  if (current.kind === 'DIRECT') {
    return current.status === 'IN_PROGRESS' ? 'OUT_FOR_DELIVERY' : 'AWAITING_PICKUP';
  }
  if (current.kind === 'FIRST_MILE') {
    return current.status === 'IN_PROGRESS' ? 'FIRST_MILE' : 'AWAITING_PICKUP';
  }
  if (current.kind === 'LINE_HAUL') {
    // MDF-926: IN_PROGRESS alone does not distinguish "just departed" from
    // "arrived hours ago, sitting at the destination hub waiting for a
    // handoff" — both read IN_PROGRESS because arrival only stamps
    // `arrivedAt`; it does not advance `status` (see arriveLeg's own
    // comment in shipment.service.ts). AT_DESTINATION_HUB already exists for
    // exactly this fact (reachable before this fix only via a LATER leg
    // looking back at an already-completed LINE_HAUL) — this routes the
    // shipment's OWN current LINE_HAUL leg to it too, the case
    // docs/DELIVERY-LIFECYCLE.md already documents as the intended order.
    if (current.status === 'IN_PROGRESS') return current.arrivedAt ? 'AT_DESTINATION_HUB' : 'IN_TRANSIT';
    // Waiting to depart: at the origin hub if it actually got there, otherwise
    // still being collected.
    return priorDone ? 'AT_ORIGIN_HUB' : 'AWAITING_PICKUP';
  }
  // LAST_MILE
  if (current.status === 'IN_PROGRESS') return 'OUT_FOR_DELIVERY';
  return priorDone ? 'AT_DESTINATION_HUB' : 'IN_TRANSIT';
}

/**
 * May this leg start?
 *
 * The rule that stops a final-mile courier being dispatched to a terminal the
 * parcel has not reached: a leg is actionable only once every earlier live leg
 * has completed. Sequence is authority; nothing may jump the queue.
 */
export function isLegActionable(legs: readonly LegView[], sequence: number): boolean {
  const ordered = [...legs].sort((a, b) => a.sequence - b.sequence);
  const target = ordered.find((l) => l.sequence === sequence);
  if (!target) return false;
  if (TERMINAL_LEG_STATUSES.includes(target.status) || target.status === 'EXCEPTION') return false;
  return ordered
    .filter((l) => l.sequence < sequence && l.status !== 'CANCELLED')
    .every((l) => l.status === 'COMPLETED');
}

/**
 * MDF-1709: has this LINE_HAUL leg's carrier physically arrived at the
 * destination terminal with nobody having yet recorded the custody handoff?
 *
 * `arriveLeg` deliberately stamps `arrivedAt` without advancing `status`
 * (handoff is a separate, staff-verified event — see shipment.service.ts's
 * own `arriveLeg` comment), so `status` alone cannot tell "still in transit"
 * apart from "landed, sitting at the terminal" for this leg kind.
 * `deriveShipmentStatus` above already makes this exact distinction for the
 * shipment's own customer-facing status (AT_DESTINATION_HUB); this is the
 * per-LEG equivalent, so admin's leg-level label can read in agreement with
 * the shipment-level one instead of falling back to a generic "in progress"
 * reading that implies movement which is not, in fact, happening — the
 * actual root cause behind Edward's repeated "shipment silently
 * disappears" report (terminal operating hours are unrelated: hours are
 * read only by ShipmentDispatchService.dispatchLeg, which is never called
 * for a leg that has not yet been released by this handoff in the first
 * place).
 *
 * Deliberately narrow: only the kind and the exact gap this card
 * investigated. FIRST_MILE's own analogous "driver is physically at the
 * origin terminal, not yet handed off" moment is represented differently
 * (`courierStatus: 'ARRIVING'`, no separate `arrivedAt` column) and is not
 * part of what was reported or tested here.
 */
export function legAwaitingHandoff(leg: { kind: string; status: string; arrivedAt?: Date | string | null }): boolean {
  return leg.kind === 'LINE_HAUL' && leg.status === 'IN_PROGRESS' && leg.arrivedAt != null;
}
