import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type {
  PassengerBookingCreateInput,
  PassengerTripAssignInput,
} from '@bmpl/validation';
import { PassengerBookingStatus, PassengerTripStatus } from '@bmpl/database';
import type { PassengerBooking, PassengerCancellationCategory, PassengerCancellationParty, Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

interface Actor {
  userId: string;
  ipAddress?: string | null;
  sessionId?: string | null;
}

/** Trip states a rider may still join or leave. Movement means the doors closed. */
const BOOKABLE_TRIP_STATUSES = ['SCHEDULED', 'ASSIGNED'] as const;

/**
 * What a rider is shown about a departure — one include and one mapper
 * (serializeRiderDeparture), shared by the list and the by-id detail so the
 * two answers can never drift apart.
 */
const RIDER_DEPARTURE_INCLUDE = {
  route: {
    select: {
      name: true, originDistrict: true, originCity: true, destinationDistrict: true,
      destinationCity: true, scheduleNote: true, durationMinutes: true, baseFareMinor: true,
    },
  },
  providerProfile: { select: { businessName: true } },
} satisfies Prisma.PassengerTripInclude;

type RiderDepartureRow = Prisma.PassengerTripGetPayload<{ include: typeof RIDER_DEPARTURE_INCLUDE }>;

/**
 * The ordered stops a rider is shown, on the detail and on discovery: the
 * operator's sequence exactly as stored (replaceStops numbers it from array
 * position, unique per route) — never sorted by geography, deduped or
 * re-derived. This is what answers "does this bus stop for me?" for a person
 * boarding between the endpoints — in Belize the common case, not the edge.
 */
const RIDER_STOPS_ARG = {
  where: { isActive: true },
  orderBy: { sequence: 'asc' },
  select: { sequence: true, district: true, city: true, name: true, latitude: true, longitude: true },
} satisfies Prisma.PassengerRoute$stopsArgs;

/** The detail is the list row plus the route's ordered stops — nothing else differs. */
const RIDER_DEPARTURE_DETAIL_INCLUDE = {
  ...RIDER_DEPARTURE_INCLUDE,
  route: { select: { ...RIDER_DEPARTURE_INCLUDE.route.select, stops: RIDER_STOPS_ARG } },
} satisfies Prisma.PassengerTripInclude;

/**
 * Passenger booking & movement (S3), behind the fare gate.
 *
 * THE FARE GATE (the product owner's ruling — #13 applied to passengers):
 * a booking can be neither CREATED nor CONFIRMED unless the route carries a
 * configured fare. Zero is not a price and null is not a price; the refusal
 * is a plain-words "pricing unavailable" state. Nothing here computes,
 * quotes or charges an amount — fareQuotedMinor stays null, because whether
 * baseFareMinor is per seat or per booking is commercial policy nobody has
 * set, and a guessed multiplication becomes a real charge to a real person.
 *
 * SEATS ARE HELD AT CONFIRMATION, NOT AT REQUEST (Michael's decision,
 * flagged to the product owner): a request reserves nothing; confirmation
 * fails closed if capacity is unknown (no vehicle assigned yet) or spent.
 * The capacity check runs under a row lock on the trip so two confirmations
 * cannot both sell the last seat.
 *
 * NOT HERE, on purpose — their product questions are unanswered: the
 * ON_DEMAND request flow (EXPIRED timing), NO_SHOW (who may say it), and
 * any auto-confirmation rule.
 */
@Injectable()
export class PassengerOperationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /* ----------------------------------------------------------- scoping */

  private async providerOf(userId: string) {
    // isActive is selected AND honoured here (the S2 review's F5): a
    // suspended operator neither confirms seats nor staffs departures.
    const p = await this.prisma.passengerProviderProfile.findUnique({
      where: { userId },
      select: { id: true, userId: true, isTest: true, isActive: true, businessName: true },
    });
    if (!p) throw new NotFoundException('Start your transport-operator application first.');
    return p;
  }

  private async driverProfileOf(userId: string) {
    const d = await this.prisma.passengerDriverProfile.findUnique({
      where: { userId },
      select: { id: true, userId: true, isTest: true, isActive: true, displayName: true },
    });
    if (!d) throw new NotFoundException('No passenger-driver profile found.');
    return d;
  }

  private fareGate(baseFareMinor: bigint | null) {
    // Null is no fare; zero is not a price. Same principle as shipping's
    // zero-total refusal — the gate holds until an operator configures one.
    if (baseFareMinor == null || baseFareMinor <= 0n) {
      throw new BadRequestException(
        'Pricing for this service is not available yet. Seats cannot be booked until the operator publishes a fare — please check back.',
      );
    }
  }

  /**
   * The one visibility predicate of the rider surface: the departures list,
   * the by-id detail and (for routes) the service catalogue all answer from
   * this door — the rider's side of the simulation boundary, an active route,
   * an active operator. A departure this predicate hides is answered exactly
   * like one that does not exist.
   */
  private riderDepartureWhere(isTest: boolean): Prisma.PassengerTripWhereInput {
    return {
      kind: 'SCHEDULED',
      status: { in: [...BOOKABLE_TRIP_STATUSES] },
      isTest,
      scheduledDepartureAt: { gt: new Date() },
      route: { isActive: true },
      providerProfile: { isActive: true },
    };
  }

  private serializeRiderDeparture(t: RiderDepartureRow, seatsConfirmed: number) {
    return {
      id: t.id,
      reference: t.reference,
      status: t.status,
      scheduledDepartureAt: t.scheduledDepartureAt,
      scheduledArrivalAt: t.scheduledArrivalAt,
      route: {
        name: t.route!.name,
        originDistrict: t.route!.originDistrict,
        originCity: t.route!.originCity,
        destinationDistrict: t.route!.destinationDistrict,
        destinationCity: t.route!.destinationCity,
        scheduleNote: t.route!.scheduleNote,
        durationMinutes: t.route!.durationMinutes,
      },
      operator: t.providerProfile?.businessName ?? null,
      // The operator's configured figure, reported verbatim — never computed on.
      baseFareMinor: t.route!.baseFareMinor == null ? null : Number(t.route!.baseFareMinor),
      fareConfigured: t.route!.baseFareMinor != null && t.route!.baseFareMinor > 0n,
      seatCapacity: t.seatCapacity,
      seatsConfirmed,
    };
  }

  /* ------------------------------------------------------ rider surface */

  /** Departures a rider may browse: their side of the boundary, active services only. */
  async listDepartures(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { isTest: true } });
    const trips = await this.prisma.passengerTrip.findMany({
      where: this.riderDepartureWhere(user.isTest),
      orderBy: { scheduledDepartureAt: 'asc' },
      take: 100,
      include: RIDER_DEPARTURE_INCLUDE,
    });
    const seatCounts = await this.prisma.passengerBooking.groupBy({
      by: ['tripId'],
      where: { tripId: { in: trips.map((t) => t.id) }, status: 'CONFIRMED' },
      _sum: { seats: true },
    });
    const confirmedBy = new Map(seatCounts.map((s) => [s.tripId, s._sum.seats ?? 0]));
    return trips.map((t) => this.serializeRiderDeparture(t, confirmedBy.get(t.id) ?? 0));
  }

  /**
   * One departure, in exactly the list's shape plus the route's ordered stops
   * (the one thing the list omits). Anything the list would not show — the
   * other side of the boundary, an inactive route or operator, a departure
   * that already left or stopped taking bookings — is "not found" here too:
   * an id is not a probe, and existence is not a hint.
   */
  async getDeparture(userId: string, tripId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { isTest: true } });
    const trip = await this.prisma.passengerTrip.findFirst({
      where: { id: tripId, ...this.riderDepartureWhere(user.isTest) },
      include: RIDER_DEPARTURE_DETAIL_INCLUDE,
    });
    if (!trip) throw new NotFoundException('Departure not found.');
    const sold = await this.prisma.passengerBooking.aggregate({
      where: { tripId: trip.id, status: 'CONFIRMED' },
      _sum: { seats: true },
    });
    const base = this.serializeRiderDeparture(trip, sold._sum.seats ?? 0);
    return { ...base, route: { ...base.route, stops: trip.route!.stops } };
  }

  /**
   * The services that exist at all — the same PassengerRoute rows the operator
   * manages and every departure hangs off, NOT a second list that could drift.
   * With nothing scheduled the departures list is honestly empty; this is how
   * a rider still learns what runs, when the operator says it runs
   * (scheduleNote is a label, not a calendar), and whether it is priced yet.
   * Scoping matches listDepartures exactly: the rider's side of the boundary,
   * active routes, active operators. An unpriced service is deliberately
   * SHOWN, with fareConfigured false — that is the pricing-unavailable state;
   * booking it still refuses at the fare gate.
   */
  async listServices(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { isTest: true } });
    const routes = await this.prisma.passengerRoute.findMany({
      where: { isTest: user.isTest, isActive: true, providerProfile: { isActive: true } },
      orderBy: [{ originCity: 'asc' }, { name: 'asc' }],
      take: 100,
      include: {
        stops: RIDER_STOPS_ARG,
        providerProfile: { select: { businessName: true } },
      },
    });
    return routes.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      originDistrict: r.originDistrict,
      originCity: r.originCity,
      destinationDistrict: r.destinationDistrict,
      destinationCity: r.destinationCity,
      scheduleNote: r.scheduleNote,
      durationMinutes: r.durationMinutes,
      stops: r.stops,
      operator: r.providerProfile.businessName,
      // Verbatim, never computed on — same reporting rule as the departures list.
      baseFareMinor: r.baseFareMinor == null ? null : Number(r.baseFareMinor),
      fareConfigured: r.baseFareMinor != null && r.baseFareMinor > 0n,
    }));
  }

  async createBooking(actor: Actor, dto: PassengerBookingCreateInput) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId }, select: { id: true, isTest: true } });
    const trip = await this.prisma.passengerTrip.findUnique({
      where: { id: dto.tripId },
      include: {
        route: { select: { isActive: true, baseFareMinor: true, name: true } },
        providerProfile: { select: { userId: true, isActive: true } },
        driverProfile: { select: { userId: true } },
      },
    });
    // Cross-boundary is answered exactly like nonexistent: a real rider is
    // never told a rehearsal departure exists, and vice versa.
    if (!trip || trip.kind !== 'SCHEDULED' || trip.isTest !== user.isTest) {
      throw new NotFoundException('Departure not found.');
    }
    if (!(BOOKABLE_TRIP_STATUSES as readonly string[]).includes(trip.status)) {
      throw new BadRequestException('This departure is no longer taking bookings.');
    }
    if (!trip.scheduledDepartureAt || trip.scheduledDepartureAt.getTime() <= Date.now()) {
      throw new BadRequestException('This departure has already left.');
    }
    if (!trip.route?.isActive || trip.providerProfile?.isActive === false) {
      throw new BadRequestException('This service is not currently operating.');
    }
    this.fareGate(trip.route.baseFareMinor);
    // The self-service invariant, on userId as always: the person driving a
    // departure does not ride it as a passenger.
    if (trip.driverProfile?.userId === user.id) {
      throw new BadRequestException('You are assigned to drive this departure.');
    }
    const existing = await this.prisma.passengerBooking.count({
      where: { tripId: trip.id, passengerUserId: user.id, status: { in: ['REQUESTED', 'CONFIRMED'] } },
    });
    if (existing > 0) {
      throw new BadRequestException('You already have a booking on this departure.');
    }

    const booking = await this.prisma.$transaction(async (tx) => {
      return tx.passengerBooking.create({
        data: {
          reference: await this.uniqueBookingReference(tx),
          // Snapshot of the rider's side of the boundary; the rider's flag is
          // guarded against flips while this booking is open (admin.service).
          isTest: user.isTest,
          passengerUserId: user.id,
          tripId: trip.id,
          seats: dto.seats,
          status: 'REQUESTED',
          // fareQuotedMinor deliberately untouched: no pricing policy exists.
          // Pickup/dropoff (MDF-548): by value, no FK to anything — the same
          // snapshot pattern as OrderAddress and the shipment endpoints, so
          // nothing booked here can ever change retroactively. dto.pickup and
          // dto.dropoff are two separately-validated objects (the schema
          // additionally refuses them being the same place); copied field by
          // field rather than spread so a future field added to one input
          // shape can never silently land on both.
          ...(dto.pickup && {
            pickupDistrict: dto.pickup.district,
            pickupCity: dto.pickup.city,
            pickupAddress: dto.pickup.address ?? null,
            pickupLandmark: dto.pickup.landmark ?? null,
            pickupInstructions: dto.pickup.instructions ?? null,
            pickupLatitude: dto.pickup.latitude ?? null,
            pickupLongitude: dto.pickup.longitude ?? null,
          }),
          ...(dto.dropoff && {
            dropoffDistrict: dto.dropoff.district,
            dropoffCity: dto.dropoff.city,
            dropoffAddress: dto.dropoff.address ?? null,
            dropoffLandmark: dto.dropoff.landmark ?? null,
            dropoffInstructions: dto.dropoff.instructions ?? null,
            dropoffLatitude: dto.dropoff.latitude ?? null,
            dropoffLongitude: dto.dropoff.longitude ?? null,
          }),
        },
      });
    });
    if (trip.providerProfile) {
      await this.notifications.createInApp({
        userId: trip.providerProfile.userId,
        type: 'ACCOUNT',
        category: 'PASSENGER',
        title: 'New seat request',
        body: `${dto.seats} seat(s) requested on ${trip.route.name} (${trip.reference}).`,
        data: { bookingId: booking.id, tripId: trip.id },
      });
    }
    return this.serializeRiderBooking(booking);
  }

  async listOwnBookings(userId: string) {
    const rows = await this.prisma.passengerBooking.findMany({
      where: { passengerUserId: userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { trip: { include: { route: { select: { name: true, originCity: true, destinationCity: true } } } } },
    });
    return rows.map((b) => this.serializeRiderBooking(b));
  }

  async cancelOwnBooking(actor: Actor, bookingId: string, reason?: string, category?: PassengerCancellationCategory) {
    const b = await this.prisma.passengerBooking.findUnique({
      where: { id: bookingId },
      include: { trip: { select: { status: true } } },
    });
    if (!b || b.passengerUserId !== actor.userId) throw new NotFoundException('Booking not found.');
    return this.serializeRiderBooking(await this.cancelBooking(actor, b, 'PASSENGER', reason, category));
  }

  /* ---------------------------------------------------- driver surface */

  /**
   * MDF-548/551: there was no driver-facing read of individual bookings at
   * all before this — `listDriverTrips` is trip-level aggregates only and
   * never touches `passengerBooking`. Scoped the same way
   * `listProviderBookings` scopes to the operator's own: resolve the
   * caller's driver profile first, then filter bookings through
   * `trip.driverProfileId`, never a bare tripId a driver could pass for
   * someone else's departure.
   *
   * ASSIGNMENT IS THE GATE — owner's ruling, no two-stage reveal like the
   * shipment driver flow. That gate exists there because a courier sees a
   * job BEFORE accepting it; a passenger driver is already assigned to the
   * departure before this endpoint has anything to show them, so there is no
   * "offered but not yet accepted" state to hide behind a second gate.
   *
   * `includePassengerName: false` — the owner's ruling is explicit: this
   * payload is location, landmark and instructions, and nothing else
   * personal. No rider name, no phone, no new field without asking first.
   */
  async listDriverTripBookings(userId: string, filter: { tripId?: string; status?: string } = {}) {
    const d = await this.driverProfileOf(userId);
    return this.listBookings({ ...filter, driverProfileId: d.id, includePassengerName: false });
  }

  /* --------------------------------------------------- provider surface */

  async listProviderBookings(userId: string, filter: { tripId?: string; status?: string } = {}) {
    const p = await this.providerOf(userId);
    return this.listBookings({ ...filter, providerProfileId: p.id });
  }

  async confirmBookingAsProvider(actor: Actor, bookingId: string) {
    const p = await this.providerOf(actor.userId);
    if (!p.isActive) throw new BadRequestException('This operator account is suspended.');
    const b = await this.bookingOnProviderTrip(bookingId, p.id);
    return this.confirmBooking(actor, b);
  }

  async cancelBookingAsProvider(actor: Actor, bookingId: string, reason?: string, category?: PassengerCancellationCategory) {
    const p = await this.providerOf(actor.userId);
    const b = await this.bookingOnProviderTrip(bookingId, p.id);
    return this.serializeBooking(await this.cancelBooking(actor, b, 'PROVIDER', reason, category));
  }

  async assignTripAsProvider(actor: Actor, tripId: string, dto: PassengerTripAssignInput) {
    const p = await this.providerOf(actor.userId);
    if (!p.isActive) throw new BadRequestException('This operator account is suspended.');
    const trip = await this.prisma.passengerTrip.findUnique({
      where: { id: tripId },
      include: { providerProfile: { select: { id: true, userId: true, isActive: true } }, route: { select: { name: true } } },
    });
    if (!trip || trip.providerProfileId !== p.id) throw new NotFoundException('Trip not found.');
    return this.assignTrip(actor, trip, dto);
  }

  /* ------------------------------------------------------ admin surface */

  /**
   * MDF-553 gap 2: the previous version just forwarded to `listBookings`,
   * which silently truncated at 300 rows — fine for a rider's or an
   * operator's own bookings (naturally bounded), wrong for a console that
   * must "review and manage passenger bookings" platform-wide. `page`/
   * `pageSize` are real pagination (not a raised cap): `total` says how many
   * rows the filter matches so the console knows there IS a next page,
   * instead of a result that looks complete at exactly the cutoff.
   */
  async listAllBookings(filter: { tripId?: string; status?: string; page?: number; pageSize?: number } = {}) {
    const page = filter.page ?? 1;
    const pageSize = filter.pageSize ?? 300; // unchanged default shape when the caller passes nothing
    const [rows, total] = await Promise.all([
      this.listBookings({ tripId: filter.tripId, status: filter.status, skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.passengerBooking.count({ where: this.bookingWhere({ tripId: filter.tripId, status: filter.status }) }),
    ]);
    return { rows, total, page, pageSize };
  }

  /**
   * Single-booking admin read. Did not exist before (BMPL-548 follow-up): the
   * admin detail page fetched the list and found the row client-side, which
   * only works while the booking is among the 300 most recent — row 301
   * silently read as "not found" for a booking that exists. Admin has no
   * ownership scope to fail closed on, so the only failure mode is a plain
   * not-found for an id that does not resolve, matching the body
   * `bookingOnProviderTrip` already gives a foreign operator's booking id.
   */
  async getBookingAdmin(bookingId: string) {
    const b = await this.prisma.passengerBooking.findUnique({
      where: { id: bookingId },
      include: {
        trip: { include: { route: { select: { name: true, originCity: true, destinationCity: true } } } },
        passenger: { select: { firstName: true, lastName: true } },
      },
    });
    if (!b) throw new NotFoundException('Booking not found.');
    return { ...this.serializeBooking(b), passengerName: b.passenger ? `${b.passenger.firstName} ${b.passenger.lastName}` : null };
  }

  async confirmBookingAsAdmin(actor: Actor, bookingId: string) {
    const b = await this.bookingOrThrow(bookingId);
    return this.confirmBooking(actor, b);
  }

  async cancelBookingAsAdmin(actor: Actor, bookingId: string, reason?: string, category?: PassengerCancellationCategory) {
    const b = await this.bookingOrThrow(bookingId);
    return this.serializeBooking(await this.cancelBooking(actor, b, 'ADMIN', reason, category));
  }

  async assignTripAsAdmin(actor: Actor, tripId: string, dto: PassengerTripAssignInput) {
    const trip = await this.prisma.passengerTrip.findUnique({
      where: { id: tripId },
      include: { providerProfile: { select: { id: true, userId: true, isActive: true } }, route: { select: { name: true } } },
    });
    if (!trip) throw new NotFoundException('Trip not found.');
    return this.assignTrip(actor, trip, dto);
  }

  /**
   * The vehicles `assignTrip` would ACCEPT for this departure — so the console
   * asks the authority instead of guessing (it used to load the driver's OWNED
   * vehicles and show a fleet operator's admin an empty picker).
   *
   * This answers ONE question — what may staff THIS trip — and must stay in
   * lockstep with the pair validation in `assignTrip` directly below it. The
   * rules are stated twice by necessity (one validates a chosen pair with a
   * message per refusal, one queries the acceptable set); the integration
   * suite ties them together by assigning a listed vehicle and asserting an
   * unlisted one is refused. If you change either, change both, and the tests
   * will catch you if you forget.
   *
   * Two kinds of row come back, exactly as assignTrip accepts them:
   *   FLEET  — the operator's own approved active vehicle; any eligible fleet
   *            driver may be paired with it (`usableByDriverProfileId` null).
   *   DRIVER — an eligible fleet driver's own vehicle; assign accepts it ONLY
   *            with that driver, so the row says which.
   * "Eligible" for the owner mirrors assignTrip's driver checks: this
   * operator's fleet, active, same side of the test boundary, PASSENGER_DRIVER
   * approved, and not holding a booking on this very departure.
   */
  async assignableVehiclesForTrip(tripId: string) {
    const trip = await this.prisma.passengerTrip.findUnique({
      where: { id: tripId },
      select: {
        id: true,
        status: true,
        isTest: true,
        providerProfileId: true,
        providerProfile: { select: { isActive: true } },
      },
    });
    if (!trip) throw new NotFoundException('Trip not found.');
    // The same gates assign opens with, in the same words — a picker for a
    // departure that cannot be assigned would only collect a later refusal.
    if (trip.status !== 'SCHEDULED') {
      throw new BadRequestException('Only an unstaffed scheduled departure can be assigned.');
    }
    if (trip.providerProfile?.isActive === false) {
      throw new BadRequestException('This operator account is suspended.');
    }
    // Deliberately NARROWER than assign here: a trip whose operator row was
    // deleted (SetNull) would make "the assignable set" every unaffiliated
    // driver's vehicle on the platform, which is a roster, not an answer.
    // Assign still works on such a trip; this listing declines to enumerate.
    if (!trip.providerProfileId) {
      throw new BadRequestException('This departure has no operator on record; assign it directly.');
    }

    const fleetDrivers = await this.prisma.passengerDriverProfile.findMany({
      where: { providerProfileId: trip.providerProfileId, isActive: true, isTest: trip.isTest },
      select: { id: true, userId: true, displayName: true },
    });
    const userIds = fleetDrivers.map((d) => d.userId);
    const [approved, riding] = await Promise.all([
      this.prisma.userRole.findMany({
        where: { userId: { in: userIds }, roleCode: 'PASSENGER_DRIVER', status: 'APPROVED' },
        select: { userId: true },
      }),
      this.prisma.passengerBooking.findMany({
        where: { tripId: trip.id, passengerUserId: { in: userIds }, status: { in: ['REQUESTED', 'CONFIRMED'] } },
        select: { passengerUserId: true },
      }),
    ]);
    const approvedBy = new Set(approved.map((r) => r.userId));
    const ridingBy = new Set(riding.map((b) => b.passengerUserId));
    const eligibleDrivers = fleetDrivers.filter((d) => approvedBy.has(d.userId) && !ridingBy.has(d.userId));
    const driverNameBy = new Map(eligibleDrivers.map((d) => [d.id, d.displayName]));

    const vehicles = await this.prisma.passengerVehicle.findMany({
      where: {
        isActive: true,
        approvalStatus: 'APPROVED',
        isTest: trip.isTest,
        OR: [
          { providerProfileId: trip.providerProfileId },
          { ownerDriverProfileId: { in: eligibleDrivers.map((d) => d.id) } },
        ],
      },
      orderBy: [{ ownerDriverProfileId: { sort: 'asc', nulls: 'first' } }, { make: 'asc' }, { model: 'asc' }],
      select: {
        id: true,
        type: true,
        make: true,
        model: true,
        year: true,
        color: true,
        licencePlate: true,
        seatCapacity: true,
        providerProfileId: true,
        ownerDriverProfileId: true,
      },
    });

    return vehicles.map((v) => ({
      id: v.id,
      type: v.type,
      make: v.make,
      model: v.model,
      year: v.year,
      color: v.color,
      licencePlate: v.licencePlate,
      seatCapacity: v.seatCapacity,
      ownership: v.ownerDriverProfileId ? ('DRIVER' as const) : ('FLEET' as const),
      // Null means any eligible fleet driver; an id means assign accepts this
      // vehicle only paired with that driver.
      usableByDriverProfileId: v.ownerDriverProfileId,
      usableByDriverName: v.ownerDriverProfileId ? (driverNameBy.get(v.ownerDriverProfileId) ?? null) : null,
    }));
  }

  /* ------------------------------------------------------ driver surface */

  private serializeDriverTrip(t: {
    id: string;
    reference: string;
    status: string;
    scheduledDepartureAt: Date | null;
    completedAt: Date | null;
    seatCapacity: number | null;
    route: { name: string; originCity: string; destinationCity: string } | null;
    providerProfile: { businessName: string } | null;
  }) {
    return {
      id: t.id,
      reference: t.reference,
      status: t.status,
      scheduledDepartureAt: t.scheduledDepartureAt,
      completedAt: t.completedAt,
      routeName: t.route?.name ?? null,
      from: t.route?.originCity ?? null,
      to: t.route?.destinationCity ?? null,
      operator: t.providerProfile?.businessName ?? null,
      seatCapacity: t.seatCapacity,
    };
  }

  private readonly driverTripInclude = {
    route: { select: { name: true, originCity: true, destinationCity: true } },
    providerProfile: { select: { businessName: true } },
  } as const;

  /**
   * `status`/`page`/`pageSize` are additive and optional (MDF-553 gap 3): a
   * completed trip was genuinely unreachable through this endpoint — the
   * default call hardcodes `ASSIGNED`/`IN_PROGRESS`, so a driver's own
   * finished work had nowhere to be read back, even though `completeTrip`
   * writes it. Calling with no filter keeps today's exact shape and rows
   * (bare array, `take: 100`, active trips only) for the existing My
   * Departures surface. Passing `status` opts into a different, explicit
   * query — history can grow without bound, so that path is genuinely
   * paginated (reusing the sitewide `paginationSchema`) rather than given a
   * second silent cap.
   */
  async listDriverTrips(userId: string, filter: { status?: string; page?: number; pageSize?: number } = {}) {
    const d = await this.driverProfileOf(userId);
    if (!filter.status) {
      const rows = await this.prisma.passengerTrip.findMany({
        where: { driverProfileId: d.id, status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
        orderBy: { scheduledDepartureAt: 'asc' },
        take: 100,
        include: this.driverTripInclude,
      });
      return rows.map((t) => this.serializeDriverTrip(t));
    }

    const page = filter.page ?? 1;
    const pageSize = filter.pageSize ?? 20;
    const where: Prisma.PassengerTripWhereInput = {
      driverProfileId: d.id,
      ...(filter.status in PassengerTripStatus ? { status: filter.status as PassengerTripStatus } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.passengerTrip.findMany({
        where,
        orderBy: { scheduledDepartureAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: this.driverTripInclude,
      }),
      this.prisma.passengerTrip.count({ where }),
    ]);
    return { rows: rows.map((t) => this.serializeDriverTrip(t)), total, page, pageSize };
  }

  async startTrip(actor: Actor, tripId: string) {
    const d = await this.driverProfileOf(actor.userId);
    const trip = await this.prisma.passengerTrip.findUnique({ where: { id: tripId }, select: { id: true, status: true, driverProfileId: true } });
    if (!trip || trip.driverProfileId !== d.id) throw new NotFoundException('Trip not found.');
    if (trip.status !== 'ASSIGNED') throw new BadRequestException('Only an assigned departure can start.');
    const updated = await this.prisma.passengerTrip.update({
      where: { id: trip.id },
      data: { status: 'IN_PROGRESS', startedAt: new Date() },
      select: { id: true, reference: true, status: true, startedAt: true },
    });
    return updated;
  }

  async completeTrip(actor: Actor, tripId: string) {
    const d = await this.driverProfileOf(actor.userId);
    const trip = await this.prisma.passengerTrip.findUnique({
      where: { id: tripId },
      include: { providerProfile: { select: { userId: true } } },
    });
    if (!trip || trip.driverProfileId !== d.id) throw new NotFoundException('Trip not found.');
    if (trip.status !== 'IN_PROGRESS') throw new BadRequestException('Only a departure in progress can be completed.');
    const updated = await this.prisma.$transaction(async (tx) => {
      // MDF-1826: the guard above reads trip.status OUTSIDE this
      // transaction, so two concurrent completeTrip calls on the SAME trip
      // both pass it under READ COMMITTED. Claim the row here, before any
      // of the one-time side effects below — same updateMany+count CAS
      // shape as MDF-1821/MDF-1823/MDF-1824. Display-only count (confirmed:
      // completedTrips only feeds the driver's own profile view and the
      // admin passenger-driver detail page, no ranking/dispatch surface —
      // see MDF-1826 report), but still worth getting right rather than
      // silently drifting.
      const claimed = await tx.passengerTrip.updateMany({
        where: { id: trip.id, status: 'IN_PROGRESS' },
        data: { status: 'COMPLETED', completedAt: new Date() },
      });
      if (claimed.count === 0) {
        // Lost the race to a concurrent completeTrip call on the SAME trip
        // — the winner already did everything below. Replay its result
        // rather than refusing: a driver's own double-tap should look like
        // one success from both requests, not one success and one false
        // "only in progress can be completed."
        return tx.passengerTrip.findUniqueOrThrow({
          where: { id: trip.id },
          select: { id: true, reference: true, status: true, completedAt: true },
        });
      }
      // Confirmed riders travelled; their bookings become history. REQUESTED
      // bookings are left untouched — what an unanswered request becomes when
      // the bus leaves is an open product question (EXPIRED timing), not a
      // default to invent here.
      await tx.passengerBooking.updateMany({
        where: { tripId: trip.id, status: 'CONFIRMED' },
        data: { status: 'COMPLETED', completedAt: new Date() },
      });
      await tx.passengerTripAssignment.updateMany({
        where: { tripId: trip.id, status: 'ACTIVE' },
        data: { status: 'COMPLETED', endedAt: new Date() },
      });
      await tx.passengerDriverProfile.update({ where: { id: d.id }, data: { completedTrips: { increment: 1 } } });
      await this.audit.record(
        {
          action: 'PASSENGER_TRIP_COMPLETED',
          actorId: actor.userId,
          targetUserId: trip.providerProfile?.userId ?? null,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          newValue: { tripId: trip.id, reference: trip.reference },
        },
        tx,
      );
      return tx.passengerTrip.findUniqueOrThrow({
        where: { id: trip.id },
        select: { id: true, reference: true, status: true, completedAt: true },
      });
    });
    return updated;
  }

  /* ----------------------------------------------------------- core ops */

  private async bookingOrThrow(bookingId: string) {
    const b = await this.prisma.passengerBooking.findUnique({
      where: { id: bookingId },
      include: { trip: { select: { status: true } } },
    });
    if (!b) throw new NotFoundException('Booking not found.');
    return b;
  }

  private async bookingOnProviderTrip(bookingId: string, providerProfileId: string) {
    const b = await this.prisma.passengerBooking.findUnique({
      where: { id: bookingId },
      include: { trip: { select: { status: true, providerProfileId: true } } },
    });
    if (!b || b.trip?.providerProfileId !== providerProfileId) throw new NotFoundException('Booking not found.');
    return b;
  }

  /**
   * Confirmation is the moment a seat is actually held. Fails closed three
   * ways: no configured fare, no assigned vehicle (capacity unknowable), or
   * not enough seats left. The capacity check runs under a row lock on the
   * trip so concurrent confirmations serialize instead of overselling.
   */
  private async confirmBooking(actor: Actor, b: PassengerBooking & { trip: { status: string } | null }) {
    if (b.status !== 'REQUESTED') throw new BadRequestException('Only a requested booking can be confirmed.');
    if (!b.tripId || !b.trip || !(BOOKABLE_TRIP_STATUSES as readonly string[]).includes(b.trip.status)) {
      throw new BadRequestException('This departure is no longer taking confirmations.');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM passenger_trips WHERE id = ${b.tripId} FOR UPDATE`;
      const trip = await tx.passengerTrip.findUniqueOrThrow({
        where: { id: b.tripId! },
        include: { route: { select: { baseFareMinor: true } }, providerProfile: { select: { userId: true } } },
      });
      // MDF-1084: the check above this transaction reads a stale trip.status
      // taken before the lock. A provider cancel of this same trip takes an
      // equivalent row lock via its own UPDATE, so the two paths already
      // serialize — but without re-checking what confirm just locked, a
      // cancel that committed first (sweeping this booking to CANCELLED)
      // could be silently overwritten back to CONFIRMED below. Re-assert
      // against the fresh, locked read before any write happens.
      if (!(BOOKABLE_TRIP_STATUSES as readonly string[]).includes(trip.status)) {
        throw new BadRequestException('This departure is no longer taking confirmations.');
      }
      // The gate holds at confirmation too: a fare unset since the request
      // was made means the seat cannot be sold now.
      this.fareGate(trip.route?.baseFareMinor ?? null);
      if (trip.seatCapacity == null) {
        throw new BadRequestException('Assign a vehicle to this departure first — confirmations sell its seats.');
      }
      const sold = await tx.passengerBooking.aggregate({
        where: { tripId: b.tripId!, status: 'CONFIRMED' },
        _sum: { seats: true },
      });
      const taken = sold._sum.seats ?? 0;
      if (taken + b.seats > trip.seatCapacity) {
        throw new BadRequestException(
          `Not enough seats left: ${trip.seatCapacity - taken} available, ${b.seats} requested.`,
        );
      }
      const row = await tx.passengerBooking.update({
        where: { id: b.id },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });
      await this.audit.record(
        {
          action: 'PASSENGER_BOOKING_CONFIRMED',
          actorId: actor.userId,
          targetUserId: b.passengerUserId,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          newValue: { bookingId: b.id, reference: b.reference, tripId: b.tripId, seats: b.seats },
        },
        tx,
      );
      return row;
    });
    if (b.passengerUserId) {
      await this.notifications.createInApp({
        userId: b.passengerUserId,
        type: 'ACCOUNT',
        category: 'PASSENGER',
        title: 'Seats confirmed',
        body: `Your booking ${b.reference} is confirmed (${b.seats} seat(s)).`,
        data: { bookingId: b.id },
      });
    }
    return this.serializeBooking(updated);
  }

  private async cancelBooking(
    actor: Actor,
    b: PassengerBooking & { trip: { status: string } | null },
    party: PassengerCancellationParty,
    reason?: string,
    category?: PassengerCancellationCategory,
  ) {
    if (b.status !== 'REQUESTED' && b.status !== 'CONFIRMED') {
      throw new BadRequestException('This booking is already settled.');
    }
    // A rider may always withdraw their own UNANSWERED request, even after the
    // departure has left or been cancelled — completion deliberately leaves
    // REQUESTED bookings untouched (the EXPIRED question is open), and without
    // this exit the request would sit in their list forever. Withdrawing holds
    // no seat and harms nobody; it decides nothing about what an unanswered
    // request BECOMES automatically, which stays an open product question.
    const ownWithdrawal = party === 'PASSENGER' && b.status === 'REQUESTED';
    if (!ownWithdrawal && b.trip && !['SCHEDULED', 'ASSIGNED'].includes(b.trip.status)) {
      throw new BadRequestException('This departure has already begun; the booking can no longer be cancelled.');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.passengerBooking.update({
        where: { id: b.id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: party,
          cancellationReason: reason ?? null,
          cancellationCategory: category ?? null,
        },
      });
      await this.audit.record(
        {
          action: 'PASSENGER_BOOKING_CANCELLED',
          actorId: actor.userId,
          targetUserId: b.passengerUserId,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          newValue: { bookingId: b.id, reference: b.reference, cancelledBy: party, reason: reason ?? null, category: category ?? null },
        },
        tx,
      );
      return row;
    });
    if (party !== 'PASSENGER' && b.passengerUserId) {
      await this.notifications.createInApp({
        userId: b.passengerUserId,
        type: 'ACCOUNT',
        category: 'PASSENGER',
        title: 'Booking cancelled',
        body: `Your booking ${b.reference} was cancelled${reason ? `: ${reason}` : '.'}`,
        data: { bookingId: b.id },
      });
    }
    if (party === 'PASSENGER') {
      // This was DELIBERATE SILENCE until BMPL-112. The rider knows (they
      // acted), but a cancelled CONFIRMED booking frees seats the operator
      // could resell, and they used to discover that only by re-reading their
      // list. Telling them states a fact that already happened — it decides
      // nothing about penalties, refunds or whether a rider may cancel, which
      // stay owner questions. `b.status` is the pre-cancel snapshot, so it
      // still says whether a seat was actually held.
      const trip = b.tripId
        ? await this.prisma.passengerTrip.findUnique({
            where: { id: b.tripId },
            select: { id: true, reference: true, route: { select: { name: true } }, providerProfile: { select: { userId: true } } },
          })
        : null;
      if (trip?.providerProfile) {
        const run = `${trip.route?.name ?? 'A route'} (${trip.reference})`;
        await this.notifications.createInApp({
          userId: trip.providerProfile.userId,
          type: 'ACCOUNT',
          category: 'PASSENGER',
          title: b.status === 'CONFIRMED' ? 'Rider cancelled — seats freed' : 'Seat request withdrawn',
          body:
            b.status === 'CONFIRMED'
              ? `${b.seats} seat(s) freed on ${run} — booking ${b.reference} was cancelled by the rider.`
              : `The request for ${b.seats} seat(s) on ${run} was withdrawn (booking ${b.reference}). No seat was held.`,
          data: { bookingId: b.id, tripId: trip.id },
        });
      }
    }
    // Raw row, deliberately unserialized: the three public callers above
    // (rider/provider/admin) each pick the shape their own audience may see —
    // this shared method must never decide that for them (MDF-1752).
    return updated;
  }

  /**
   * Manual staffing only — the delivery lesson; no automatic dispatch exists
   * for passengers. Fleet drivers only: the affiliation-consent model is now
   * decided and managed (PassengerAffiliationService), so
   * providerProfileId below is only ever set by a mutually consented,
   * ACCEPTED affiliation. An independent driver still cannot be put on an
   * operator's route — join the fleet first.
   */
  private async assignTrip(
    actor: Actor,
    trip: { id: string; reference: string; status: string; isTest: boolean; providerProfileId: string | null; providerProfile: { userId: string; isActive: boolean } | null; route: { name: string } | null },
    dto: PassengerTripAssignInput,
  ) {
    if (trip.status !== 'SCHEDULED') {
      throw new BadRequestException('Only an unstaffed scheduled departure can be assigned.');
    }
    if (trip.providerProfile?.isActive === false) {
      throw new BadRequestException('This operator account is suspended.');
    }
    const driver = await this.prisma.passengerDriverProfile.findUnique({
      where: { id: dto.driverProfileId },
      select: { id: true, userId: true, isTest: true, isActive: true, providerProfileId: true, displayName: true },
    });
    if (!driver) throw new BadRequestException('That driver does not exist.');
    if (!driver.isActive) throw new BadRequestException('That driver profile is deactivated.');
    if (driver.isTest !== trip.isTest) {
      throw new BadRequestException('That driver is on the other side of the test boundary.');
    }
    if (driver.providerProfileId !== trip.providerProfileId) {
      throw new BadRequestException("Only the operator's own fleet drivers can staff this departure.");
    }
    const role = await this.prisma.userRole.findUnique({
      where: { userId_roleCode: { userId: driver.userId, roleCode: 'PASSENGER_DRIVER' } },
      select: { status: true },
    });
    if (role?.status !== 'APPROVED') {
      throw new BadRequestException('That driver is not approved to carry passengers.');
    }
    // The self-service invariant on userId: a person with a seat on this
    // departure cannot also be put behind its wheel.
    const riding = await this.prisma.passengerBooking.count({
      where: { tripId: trip.id, passengerUserId: driver.userId, status: { in: ['REQUESTED', 'CONFIRMED'] } },
    });
    if (riding > 0) {
      throw new BadRequestException('That person holds a booking on this departure and cannot drive it.');
    }
    const vehicle = await this.prisma.passengerVehicle.findUnique({
      where: { id: dto.vehicleId },
      select: { id: true, isTest: true, isActive: true, approvalStatus: true, seatCapacity: true, providerProfileId: true, ownerDriverProfileId: true, make: true, model: true },
    });
    if (!vehicle) throw new BadRequestException('That vehicle does not exist.');
    if (!vehicle.isActive || vehicle.approvalStatus !== 'APPROVED') {
      throw new BadRequestException('That vehicle is not approved for passenger transport.');
    }
    if (vehicle.isTest !== trip.isTest) {
      throw new BadRequestException('That vehicle is on the other side of the test boundary.');
    }
    const ownedByFleet = vehicle.providerProfileId != null && vehicle.providerProfileId === trip.providerProfileId;
    const ownedByDriver = vehicle.ownerDriverProfileId != null && vehicle.ownerDriverProfileId === driver.id;
    if (!ownedByFleet && !ownedByDriver) {
      throw new BadRequestException("Use one of the operator's vehicles, or the assigned driver's own.");
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const t = await tx.passengerTrip.update({
        where: { id: trip.id },
        data: {
          status: 'ASSIGNED',
          driverProfileId: driver.id,
          vehicleId: vehicle.id,
          // Capacity is snapshotted HERE — it is what confirmations sell.
          seatCapacity: vehicle.seatCapacity,
          assignedAt: new Date(),
        },
        select: { id: true, reference: true, status: true, driverProfileId: true, vehicleId: true, seatCapacity: true, assignedAt: true },
      });
      await tx.passengerTripAssignment.create({
        data: {
          tripId: trip.id,
          driverProfileId: driver.id,
          vehicleId: vehicle.id,
          assignedByUserId: actor.userId,
          status: 'ACTIVE',
        },
      });
      await this.audit.record(
        {
          action: 'PASSENGER_TRIP_ASSIGNED',
          actorId: actor.userId,
          targetUserId: driver.userId,
          ipAddress: actor.ipAddress ?? null,
          sessionId: actor.sessionId ?? null,
          newValue: { tripId: trip.id, reference: trip.reference, driverProfileId: driver.id, vehicleId: vehicle.id, seatCapacity: vehicle.seatCapacity },
        },
        tx,
      );
      return t;
    });
    await this.notifications.createInApp({
      userId: driver.userId,
      type: 'ACCOUNT',
      category: 'PASSENGER',
      title: 'You have a departure',
      body: `${trip.route?.name ?? 'A route'} (${trip.reference}) — ${vehicle.make} ${vehicle.model}.`,
      data: { tripId: trip.id },
    });
    return updated;
  }

  /**
   * One where-clause builder shared by the list query and its count, so the
   * two can never drift into counting a different set than they list.
   */
  private bookingWhere(filter: { providerProfileId?: string; driverProfileId?: string; tripId?: string; status?: string }): Prisma.PassengerBookingWhereInput {
    const where: Prisma.PassengerBookingWhereInput = {};
    if (filter.tripId) where.tripId = filter.tripId;
    const tripWhere: Prisma.PassengerTripWhereInput = {};
    if (filter.providerProfileId) tripWhere.providerProfileId = filter.providerProfileId;
    if (filter.driverProfileId) tripWhere.driverProfileId = filter.driverProfileId;
    if (Object.keys(tripWhere).length > 0) where.trip = tripWhere;
    if (filter.status && filter.status in PassengerBookingStatus) where.status = filter.status as PassengerBookingStatus;
    return where;
  }

  /**
   * `skip`/`take` are additive and optional (MDF-553 gap 2): the rider and
   * operator call sites never pass them, so they keep today's single
   * unpaginated page of up to 300 — unchanged. Only the admin surface passes
   * them, through `listAllBookings` below, to reach rows past that cap
   * instead of silently losing them.
   */
  private async listBookings(filter: {
    providerProfileId?: string;
    driverProfileId?: string;
    tripId?: string;
    status?: string;
    includePassengerName?: boolean;
    skip?: number;
    take?: number;
  }) {
    const rows = await this.prisma.passengerBooking.findMany({
      where: this.bookingWhere(filter),
      orderBy: { createdAt: 'desc' },
      skip: filter.skip ?? 0,
      take: filter.take ?? 300,
      include: {
        trip: { include: { route: { select: { name: true, originCity: true, destinationCity: true } } } },
        passenger: { select: { firstName: true, lastName: true } },
      },
    });
    const includePassengerName = filter.includePassengerName ?? true;
    return rows.map((b) => ({
      ...this.serializeBooking(b),
      ...(includePassengerName && { passengerName: b.passenger ? `${b.passenger.firstName} ${b.passenger.lastName}` : null }),
    }));
  }

  /** Booking codes share the reference discipline: unique across every table a BML-… code could name. */
  private async uniqueBookingReference(tx: Prisma.TransactionClient): Promise<string> {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
    for (let attempt = 0; attempt < 8; attempt++) {
      const body = Array.from({ length: 7 }, () => alphabet[randomInt(0, alphabet.length)]).join('');
      const reference = `BML-B${body}`;
      const [asBooking, asShipment] = await Promise.all([
        tx.passengerBooking.findUnique({ where: { reference }, select: { id: true } }),
        tx.shipment.findUnique({ where: { reference }, select: { id: true } }),
      ]);
      if (!asBooking && !asShipment) return reference;
    }
    throw new BadRequestException('Could not allocate a booking reference. Please try again.');
  }

  /**
   * Pickup/dropoff (MDF-548/551): the owner's ruling is that every caller
   * who reaches this function at all — the rider who set the pin, the
   * operator dispatching the vehicle, admins, and (separately,
   * `listDriverTripBookings`) the assigned driver — may see it. What must
   * genuinely gate the data is WHICH ROWS a caller's query can reach
   * (`providerProfileId`/`driverProfileId`/`tripId`/`passengerUserId` in
   * `listBookings` and every by-id lookup above), not a field-level flag
   * here — a flag that every real caller sets the same way is not an
   * access control, it is a trap for whoever reads it next.
   */
  serializeBooking(
    b: PassengerBooking & { trip?: ({ reference: string; scheduledDepartureAt: Date | null; status: string; route?: { name: string; originCity: string; destinationCity: string } | null }) | null },
  ) {
    return {
      id: b.id,
      reference: b.reference,
      status: b.status,
      seats: b.seats,
      isTest: b.isTest,
      tripId: b.tripId,
      tripReference: b.trip?.reference ?? null,
      tripStatus: b.trip?.status ?? null,
      scheduledDepartureAt: b.trip?.scheduledDepartureAt ?? null,
      routeName: b.trip?.route?.name ?? null,
      from: b.trip?.route?.originCity ?? null,
      to: b.trip?.route?.destinationCity ?? null,
      confirmedAt: b.confirmedAt,
      completedAt: b.completedAt,
      cancelledAt: b.cancelledAt,
      cancelledBy: b.cancelledBy,
      cancellationReason: b.cancellationReason,
      cancellationCategory: b.cancellationCategory,
      createdAt: b.createdAt,
      pickup: this.serializeBookingStop(b, 'pickup'),
      dropoff: this.serializeBookingStop(b, 'dropoff'),
    };
  }

  /**
   * The rider's own read of their own booking (MDF-1752) — everything
   * `serializeBooking` carries except `cancellationReason`. Whoever cancels a
   * booking (rider, operator or admin) writes free text AND a fixed
   * `cancellationCategory`; the category is the one fact of the two safe to
   * hand back to a rider, because it is drawn from a fixed, pre-approved set
   * and can never itself be the staff operational wording it exists to keep
   * away from them. Built by removing the one field from the staff shape —
   * one serializer, not two independently maintained field lists that could
   * drift — so a new field added to `serializeBooking` is rider-visible by
   * default unless someone deliberately excludes it here too.
   */
  private serializeRiderBooking(
    b: Parameters<PassengerOperationsService['serializeBooking']>[0],
  ) {
    const { cancellationReason: _cancellationReason, ...rest } = this.serializeBooking(b);
    return rest;
  }

  private serializeBookingStop(
    b: Pick<PassengerBooking, 'pickupDistrict' | 'pickupCity' | 'pickupAddress' | 'pickupLandmark' | 'pickupInstructions' | 'pickupLatitude' | 'pickupLongitude' | 'dropoffDistrict' | 'dropoffCity' | 'dropoffAddress' | 'dropoffLandmark' | 'dropoffInstructions' | 'dropoffLatitude' | 'dropoffLongitude'>,
    end: 'pickup' | 'dropoff',
  ) {
    const district = end === 'pickup' ? b.pickupDistrict : b.dropoffDistrict;
    if (!district) return null; // this booking was not pinned on this end
    return {
      district,
      city: end === 'pickup' ? b.pickupCity : b.dropoffCity,
      address: end === 'pickup' ? b.pickupAddress : b.dropoffAddress,
      landmark: end === 'pickup' ? b.pickupLandmark : b.dropoffLandmark,
      instructions: end === 'pickup' ? b.pickupInstructions : b.dropoffInstructions,
      latitude: end === 'pickup' ? b.pickupLatitude : b.dropoffLatitude,
      longitude: end === 'pickup' ? b.pickupLongitude : b.dropoffLongitude,
    };
  }
}
