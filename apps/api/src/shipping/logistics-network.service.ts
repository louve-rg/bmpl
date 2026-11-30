import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { nextOpenWindow, resolveHoursStatus, resolveScheduleStatus } from '@bmpl/shared';
import type { HoursException, PlannerHub, PlannerLane, PlannerRoute, ScheduleException, WeeklyOperatingDay, WeeklyOpeningHours } from '@bmpl/shared';
import type {
  AddHubHoursExceptionInput,
  AddRouteScheduleExceptionInput,
  CreateCourierLaneInput,
  CreateHubInput,
  CreateRouteInput,
  SetHubWeeklyHoursInput,
  SetRouteWeeklyScheduleInput,
  UpdateCourierLaneInput,
  UpdateHubInput,
  UpdateRouteInput,
} from '@bmpl/validation';
import { Prisma, type District } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { assertOperableProvider } from './provider-eligibility';

/** What {@link LogisticsNetworkService.hubHoursStatus} and {@link LogisticsNetworkService.hubHoursStatusBatch} return — one hub's hours resolved to one instant. */
export interface HubHoursStatusOut {
  hubId: string;
  at: string;
  configured: boolean;
  isOpen: boolean;
  openTime: string | null;
  closeTime: string | null;
  isException: boolean;
  reason: string | null;
  nextOpen: { date: string; openTime: string | null; closeTime: string | null } | null;
}

/**
 * Minor units leave this service as numbers, matching the rest of the API. The
 * BigInt JSON patch lives in main.ts, which the test harness does not load, so a
 * raw BigInt in a response is a 500 in tests and a landmine in production.
 */
const money = (v: bigint) => Number(v);

/**
 * The logistics network: hubs and the transport services between them.
 *
 * This is the whole reason the route planner has no place names in it. Opening
 * Corozal, grounding a flight for the season, or adding a second carrier on a
 * route is an admin edit here — never a code change and never a deploy.
 */
@Injectable()
export class LogisticsNetworkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------------------------------------ planning */

  /**
   * Everything the planner needs, in the shape it wants.
   *
   * Loaded per plan rather than cached: the network is a few dozen rows, and an
   * operator who has just grounded a flight must not have it quoted to the next
   * customer because a cache had not expired.
   */
  /**
   * The network the planner may route over.
   *
   * Scoped to one side of the simulation boundary. A real customer is never
   * routed through a TEST terminal, and a simulated shipment never consumes a
   * real lane — which is what makes it safe to configure a fake air route
   * between two invented terminals in order to prove the multimodal engine.
   */
  async plannerInputs(
    opts: { isTest?: boolean } = {},
  ): Promise<{ hubs: PlannerHub[]; routes: PlannerRoute[]; lanes: PlannerLane[] }> {
    const isTest = opts.isTest ?? false;
    const [hubs, routes, lanes] = await Promise.all([
      this.prisma.logisticsHub.findMany({ where: { isTest }, orderBy: { code: 'asc' } }),
      this.prisma.logisticsRoute.findMany({ where: { isTest }, orderBy: { id: 'asc' } }),
      this.prisma.courierLane.findMany({ where: { isTest }, orderBy: { id: 'asc' } }),
    ]);
    // The planner needs each route's BMPL-186 schedule to decide whether it
    // runs on the date it is asked about (BMPL-196) - loaded alongside the
    // routes themselves, same "no cache" reasoning as the rest of this
    // method: an operator who has just closed a route must not have it
    // planned over for the next customer.
    const routeIds = routes.map((r) => r.id);
    const [days, exceptions] = routeIds.length
      ? await Promise.all([
          this.prisma.routeOperatingDay.findMany({ where: { routeId: { in: routeIds } } }),
          this.prisma.routeScheduleException.findMany({ where: { routeId: { in: routeIds } } }),
        ])
      : [[], []];
    const daysByRoute = new Map<string, WeeklyOperatingDay[]>();
    for (const d of days) {
      const list = daysByRoute.get(d.routeId) ?? [];
      list.push({ dayOfWeek: d.dayOfWeek, status: d.status, note: d.note });
      daysByRoute.set(d.routeId, list);
    }
    const exceptionsByRoute = new Map<string, ScheduleException[]>();
    for (const e of exceptions) {
      const list = exceptionsByRoute.get(e.routeId) ?? [];
      list.push({ date: e.date, status: e.status, reason: e.reason });
      exceptionsByRoute.set(e.routeId, list);
    }
    return {
      hubs: hubs.map((h) => ({
        id: h.id,
        code: h.code,
        name: h.name,
        district: h.district,
        city: h.city,
        modes: h.modes,
        isActive: h.isActive,
      })),
      routes: routes.map((r) => ({
        id: r.id,
        originHubId: r.originHubId,
        destinationHubId: r.destinationHubId,
        mode: r.mode,
        durationMinutes: r.durationMinutes,
        priceMinor: Number(r.priceMinor),
        isActive: r.isActive,
        weeklyPattern: daysByRoute.get(r.id) ?? [],
        scheduleExceptions: exceptionsByRoute.get(r.id) ?? [],
      })),
      lanes: lanes.map((l) => ({
        id: l.id,
        originDistrict: l.originDistrict,
        originCity: l.originCity,
        destinationDistrict: l.destinationDistrict,
        destinationCity: l.destinationCity,
        priceMinor: Number(l.priceMinor),
        durationMinutes: l.durationMinutes,
        isActive: l.isActive,
      })),
    };
  }

  /* --------------------------------------------------------------- hubs */

  /**
   * HUB-HOURS-NO-CONSUMER: hours were writable (admin's hours-editor) and
   * resolvable (`hubHoursStatus`) but surfaced to no customer or dispatcher
   * anywhere — this is the hub read a customer actually uses when choosing
   * one, so `hours` rides along here. Display/report only: it informs the
   * picker, it does not remove a hub from the list or gate anything.
   */
  private async hubsForSide(isTest: boolean) {
    const hubs = await this.prisma.logisticsHub.findMany({
      where: { isActive: true, isTest },
      orderBy: [{ district: 'asc' }, { name: 'asc' }],
    });
    const hours = await this.hubHoursStatusBatch(hubs.map((h) => h.id));
    return hubs.map((h) => ({
      id: h.id,
      code: h.code,
      name: h.name,
      type: h.type,
      district: h.district,
      city: h.city,
      address: h.addressLine1,
      latitude: h.latitude,
      longitude: h.longitude,
      modes: h.modes,
      instructions: h.instructions,
      hours: hours.get(h.id) ?? null,
    }));
  }

  /**
   * The terminals a customer can pick, with nothing operational in the payload.
   *
   * REAL side only, matching how availableModes and the planner already decide
   * (isTest defaults false on every public surface): this endpoint is @Public
   * and carries no caller identity, and a rehearsal terminal must never be
   * offered to a real customer as a place to send a parcel. A test account
   * does not use this picker — see `hubsForAccount` below.
   */
  async publicHubs() {
    return this.hubsForSide(false);
  }

  /**
   * The same picker, scoped to the signed-in caller's own side (TERM-SIM-
   * NETWORK-INVISIBLE). `publicHubs` above is real-only by design because it
   * carries no caller identity; quote and booking already derive isTest from
   * the account, but until this existed the picker that feeds them never
   * showed a test hub, so a test customer could choose one in the API that
   * their own account could never actually reach. `isTest` here is always the
   * caller's own, read server-side — never a request parameter.
   */
  async hubsForAccount(isTest: boolean) {
    return this.hubsForSide(isTest);
  }

  /**
   * Which ways a parcel can actually travel right now.
   *
   * Derived from ACTIVE routes, not from the enum. Offering "Flight" when no
   * flight is configured produces a quote that always fails, and a customer who
   * concludes the site is broken rather than that the service does not exist.
   */
  async availableModes(opts: { isTest?: boolean } = {}): Promise<Array<'LAND' | 'AIR' | 'SEA'>> {
    const rows = await this.prisma.logisticsRoute.groupBy({
      by: ['mode'],
      where: {
        isActive: true,
        isTest: opts.isTest ?? false,
        originHub: { isActive: true },
        destinationHub: { isActive: true },
      },
    });
    const order = ['LAND', 'AIR', 'SEA'] as const;
    return order.filter((m) => rows.some((r) => r.mode === m));
  }

  async listHubs() {
    const hubs = await this.prisma.logisticsHub.findMany({ orderBy: [{ isActive: 'desc' }, { code: 'asc' }] });
    return hubs.map((h) => this.hubOut(h));
  }

  private hubOut<T extends { courierFeeMinor: bigint }>(h: T) {
    return { ...h, courierFeeMinor: money(h.courierFeeMinor) };
  }

  private routeOut<T extends { priceMinor: bigint }>(r: T) {
    return { ...r, priceMinor: money(r.priceMinor) };
  }

  async createHub(input: CreateHubInput, actorId: string) {
    const hub = await this.prisma.logisticsHub
      .create({
        data: {
          ...input,
          // Money is BigInt minor units; absent means "not priced yet" (0).
          courierFeeMinor: BigInt(input.courierFeeMinor ?? 0),
          isActive: input.isActive ?? true,
        },
      })
      .catch((e: unknown) => {
        throw this.hubCodeConflict(e, input.code);
      });
    await this.audit.record({ action: 'LOGISTICS_HUB_CREATED', actorId, newValue: { hubId: hub.id, code: hub.code } });
    return this.hubOut(hub);
  }

  async updateHub(id: string, input: UpdateHubInput, actorId: string) {
    const before = await this.prisma.logisticsHub.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Hub not found.');
    const hub = await this.prisma.logisticsHub
      .update({
        where: { id },
        data: { ...input, ...(input.courierFeeMinor != null ? { courierFeeMinor: BigInt(input.courierFeeMinor) } : {}) },
      })
      .catch((e: unknown) => {
        throw this.hubCodeConflict(e, input.code ?? before.code);
      });
    await this.audit.record({
      action: 'LOGISTICS_HUB_UPDATED',
      actorId,
      // The courier fee is money configuration; a change to it must be visible
      // in the trail, not just the fact that "something" changed.
      previousValue: { code: before.code, isActive: before.isActive, modes: before.modes, courierFeeMinor: money(before.courierFeeMinor) },
      newValue: { hubId: hub.id, code: hub.code, isActive: hub.isActive, modes: hub.modes, courierFeeMinor: money(hub.courierFeeMinor) },
    });
    return this.hubOut(hub);
  }

  private hubCodeConflict(e: unknown, code: string): Error {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return new ConflictException(`A hub with the code "${code}" already exists.`);
    }
    return e as Error;
  }

  /* -------------------------------------------------------------- routes */

  async listRoutes() {
    const routes = await this.prisma.logisticsRoute.findMany({
      orderBy: [{ isActive: 'desc' }, { id: 'asc' }],
      include: {
        originHub: { select: { id: true, code: true, name: true, modes: true } },
        destinationHub: { select: { id: true, code: true, name: true, modes: true } },
      },
    });
    return routes.map((r) => this.routeOut(r));
  }

  async createRoute(input: CreateRouteInput, actorId: string) {
    const hubsIsTest = await this.assertRouteIsPossible(input.originHubId, input.destinationHubId, input.mode);
    const isTest = this.resolveRouteIsTest(input.isTest, hubsIsTest);
    // A standing carrier org must be real, active, approved, and on this
    // route's side of the simulation boundary — the one shared rule
    // (assertOperableProvider), not a local copy of it. Uses the RESOLVED
    // isTest, not the raw input, for the identical reason resolveRouteIsTest
    // exists at all: an omitted input.isTest must never be read as false.
    if (input.operatedByProviderId) {
      await assertOperableProvider(this.prisma, input.operatedByProviderId, isTest);
    }
    const route = await this.prisma.logisticsRoute.create({
      data: { ...input, isTest, priceMinor: BigInt(input.priceMinor), isActive: input.isActive ?? true },
    });
    await this.audit.record({
      action: 'LOGISTICS_ROUTE_CREATED',
      actorId,
      newValue: { routeId: route.id, mode: route.mode, originHubId: route.originHubId, destinationHubId: route.destinationHubId },
    });
    return this.routeOut(route);
  }

  async updateRoute(id: string, input: UpdateRouteInput, actorId: string) {
    const before = await this.prisma.logisticsRoute.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Route not found.');
    const originHubId = input.originHubId ?? before.originHubId;
    const destinationHubId = input.destinationHubId ?? before.destinationHubId;
    const mode = input.mode ?? before.mode;
    if (originHubId === destinationHubId) throw new BadRequestException('A route has to go between two different hubs.');
    const hubsIsTest = await this.assertRouteIsPossible(originHubId, destinationHubId, mode);
    // A caller that isn't re-pointing either hub and sends back isTest exactly
    // as it was already stored (e.g. a form that round-trips the whole row)
    // has not asserted anything new - treat it the same as omitted so a route
    // written isTest=false before this invariant existed self-heals on its
    // next ordinary edit instead of being permanently stuck refusing. A value
    // that actually differs from what's stored, or that comes with a hub
    // re-point, is a deliberate choice and stays subject to refusal below.
    const hubsUntouched = input.originHubId === undefined && input.destinationHubId === undefined;
    const requestedIsTest = hubsUntouched && input.isTest === before.isTest ? undefined : input.isTest;
    const isTest = this.resolveRouteIsTest(requestedIsTest, hubsIsTest);
    if (input.operatedByProviderId) {
      await assertOperableProvider(this.prisma, input.operatedByProviderId, isTest);
    }

    const route = await this.prisma.logisticsRoute.update({
      where: { id },
      data: { ...input, isTest, ...(input.priceMinor != null ? { priceMinor: BigInt(input.priceMinor) } : {}) },
    });
    await this.audit.record({
      action: 'LOGISTICS_ROUTE_UPDATED',
      actorId,
      previousValue: { isActive: before.isActive, priceMinor: before.priceMinor.toString(), durationMinutes: before.durationMinutes },
      newValue: { routeId: route.id, isActive: route.isActive, priceMinor: route.priceMinor.toString(), durationMinutes: route.durationMinutes },
    });
    return this.routeOut(route);
  }

  /**
   * Both hubs must exist, both must handle the mode, and both must be on the
   * same side of the simulation boundary — the two sides never mix, the same
   * rule TerminalService.addLocation already enforces one level in, for a
   * hub-to-company pairing rather than this hub-to-hub one
   * (TERM-SIM-ROUTE-FORM-CREATES-REAL-ROUTE). Returns the shared isTest so a
   * caller can derive a route's own isTest from its hubs instead of letting
   * the column default to false.
   *
   * Caught here rather than at plan time because a route an airstrip cannot
   * service is a configuration mistake, and the person who can fix it is the one
   * making it right now — not the customer who gets a strange quote next week.
   */
  private async assertRouteIsPossible(originHubId: string, destinationHubId: string, mode: 'LAND' | 'AIR' | 'SEA'): Promise<boolean> {
    const hubs = await this.prisma.logisticsHub.findMany({
      where: { id: { in: [originHubId, destinationHubId] } },
      select: { id: true, name: true, modes: true, isTest: true },
    });
    const originHub = hubs.find((h) => h.id === originHubId);
    if (!originHub) throw new NotFoundException('One of those hubs does not exist.');
    const destinationHub = hubs.find((h) => h.id === destinationHubId);
    if (!destinationHub) throw new NotFoundException('One of those hubs does not exist.');
    if (!originHub.modes.includes(mode)) {
      throw new BadRequestException(`${originHub.name} does not handle ${mode.toLowerCase()} transport.`);
    }
    if (!destinationHub.modes.includes(mode)) {
      throw new BadRequestException(`${destinationHub.name} does not handle ${mode.toLowerCase()} transport.`);
    }
    if (originHub.isTest !== destinationHub.isTest) {
      throw new BadRequestException('A route cannot connect a real hub to a simulation hub — the two sides never mix.');
    }
    return originHub.isTest;
  }

  /**
   * TERM-SIM-ROUTE-FORM-CREATES-REAL-ROUTE: an omitted `isTest` is DERIVED
   * from the hubs (never left to the column's own `false` default), and an
   * EXPLICIT, contradicting `isTest` is refused rather than silently
   * overridden — a caller that asserts a value the hubs disagree with has a
   * bug worth being told about, not a value worth correcting quietly.
   */
  private resolveRouteIsTest(requestedIsTest: boolean | undefined, hubsIsTest: boolean): boolean {
    if (requestedIsTest === undefined) return hubsIsTest;
    if (requestedIsTest !== hubsIsTest) {
      throw new BadRequestException(
        hubsIsTest
          ? 'These hubs are simulation hubs; isTest must be true (or omitted) to match them.'
          : 'These hubs are real hubs; isTest must be false (or omitted) to match them.',
      );
    }
    return requestedIsTest;
  }

  /* ------------------------------------------------------ route schedule */
  //
  // Whether a route actually runs on a given day (BMPL-186). Ownership is
  // NOT checked here - this service is the shared write path for both the
  // admin console (logistics.manage, any route) and the carrier's own
  // surface (ShippingProviderService.assertMyRoute, called before every one
  // of these). Two callers, one rule, so a carrier and an admin can never
  // see the schedule computed two different ways.

  async routeSchedule(routeId: string) {
    const route = await this.prisma.logisticsRoute.findUnique({ where: { id: routeId }, select: { id: true } });
    if (!route) throw new NotFoundException('Route not found.');
    const [days, exceptions] = await Promise.all([
      this.prisma.routeOperatingDay.findMany({ where: { routeId }, orderBy: { dayOfWeek: 'asc' } }),
      this.prisma.routeScheduleException.findMany({ where: { routeId }, orderBy: { date: 'asc' } }),
    ]);
    return {
      routeId,
      days: days.map((d) => ({ dayOfWeek: d.dayOfWeek, status: d.status, note: d.note })),
      exceptions: exceptions.map((e) => this.exceptionOut(e)),
    };
  }

  /**
   * Replaces the ENTIRE weekly pattern in one transaction - deleting what is
   * not resubmitted rather than patching day-by-day, so a stale day from a
   * previous version can never sit alongside new ones (the same "partial
   * submission disagrees with itself" reasoning as the Zod schema's
   * duplicate-day refusal).
   */
  async setWeeklySchedule(routeId: string, input: SetRouteWeeklyScheduleInput, actorId: string) {
    const route = await this.prisma.logisticsRoute.findUnique({ where: { id: routeId }, select: { id: true } });
    if (!route) throw new NotFoundException('Route not found.');
    const before = await this.prisma.routeOperatingDay.findMany({ where: { routeId } });
    await this.prisma.$transaction([
      this.prisma.routeOperatingDay.deleteMany({ where: { routeId } }),
      this.prisma.routeOperatingDay.createMany({
        data: input.days.map((d) => ({ routeId, dayOfWeek: d.dayOfWeek, status: d.status, note: d.note ?? null })),
      }),
    ]);
    const exceptions = await this.prisma.routeScheduleException.findMany({ where: { routeId } });
    const affected = await this.affectedAcceptedLegs(
      routeId,
      input.days.map((d) => ({ dayOfWeek: d.dayOfWeek, status: d.status, note: d.note ?? null })),
      exceptions.map((e) => ({ date: e.date, status: e.status, reason: e.reason })),
    );
    await this.audit.record({
      action: 'ROUTE_SCHEDULE_CHANGED',
      actorId,
      previousValue: { routeId, verb: 'WEEKLY_PATTERN_SET', days: before.map((d) => ({ dayOfWeek: d.dayOfWeek, status: d.status })) },
      // MDF-528 (owner ruling, 2026-11-04): "allow-and-surface, not refuse" -
      // this write is never blocked for closing a date an accepted leg is
      // scheduled on; collisionLegIds names exactly which legs, in the one
      // trail an administrator can already read.
      newValue: {
        routeId,
        verb: 'WEEKLY_PATTERN_SET',
        days: input.days.map((d) => ({ dayOfWeek: d.dayOfWeek, status: d.status })),
        collisionLegIds: affected.map((a) => a.legId),
      },
    });
    await this.notifyScheduleCollision(routeId, affected);
    const schedule = await this.routeSchedule(routeId);
    return { ...schedule, affectedAcceptedLegs: affected };
  }

  /** One date-specific override. Re-submitting the same date replaces it. */
  async addScheduleException(routeId: string, input: AddRouteScheduleExceptionInput, actorId: string) {
    const route = await this.prisma.logisticsRoute.findUnique({ where: { id: routeId }, select: { id: true } });
    if (!route) throw new NotFoundException('Route not found.');
    const date = new Date(Date.UTC(input.date.getUTCFullYear(), input.date.getUTCMonth(), input.date.getUTCDate()));
    const exception = await this.prisma.routeScheduleException.upsert({
      where: { routeId_date: { routeId, date } },
      create: { routeId, date, status: input.status, reason: input.reason ?? null, createdByUserId: actorId },
      update: { status: input.status, reason: input.reason ?? null, createdByUserId: actorId },
    });
    const affected = await this.scheduleCollisionsAfterWrite(routeId);
    await this.audit.record({
      action: 'ROUTE_SCHEDULE_CHANGED',
      actorId,
      newValue: {
        routeId,
        verb: 'EXCEPTION_SET',
        exceptionId: exception.id,
        date: date.toISOString(),
        status: exception.status,
        collisionLegIds: affected.map((a) => a.legId),
      },
    });
    await this.notifyScheduleCollision(routeId, affected);
    return { ...this.exceptionOut(exception), affectedAcceptedLegs: affected };
  }

  /** Removing an exception falls back to the weekly default for that date, not to OPERATING. */
  async removeScheduleException(routeId: string, exceptionId: string, actorId: string) {
    const exception = await this.prisma.routeScheduleException.findUnique({ where: { id: exceptionId } });
    if (!exception || exception.routeId !== routeId) throw new NotFoundException('Exception not found.');
    await this.prisma.routeScheduleException.delete({ where: { id: exceptionId } });
    // MDF-528: removing an exception can CLOSE a date too - if the weekly
    // default underneath it is NOT_OPERATING, deleting an OPERATING/REDUCED
    // override reinstates that closure immediately. Checked the same way as
    // the other two writes, not assumed safe just because this one deletes
    // rather than adds a row.
    const affected = await this.scheduleCollisionsAfterWrite(routeId);
    await this.audit.record({
      action: 'ROUTE_SCHEDULE_CHANGED',
      actorId,
      previousValue: {
        routeId,
        verb: 'EXCEPTION_REMOVED',
        exceptionId,
        date: exception.date.toISOString(),
        status: exception.status,
        collisionLegIds: affected.map((a) => a.legId),
      },
    });
    await this.notifyScheduleCollision(routeId, affected);
    return { removed: true, affectedAcceptedLegs: affected };
  }

  /** Reloads a route's current weekly pattern + exceptions and runs
   *  affectedAcceptedLegs against exactly what the write just left in place -
   *  shared by addScheduleException/removeScheduleException, which (unlike
   *  setWeeklySchedule) don't already have the post-write shape in hand. */
  private async scheduleCollisionsAfterWrite(routeId: string) {
    const [days, exceptions] = await Promise.all([
      this.prisma.routeOperatingDay.findMany({ where: { routeId } }),
      this.prisma.routeScheduleException.findMany({ where: { routeId } }),
    ]);
    return this.affectedAcceptedLegs(
      routeId,
      days.map((d) => ({ dayOfWeek: d.dayOfWeek, status: d.status, note: d.note })),
      exceptions.map((e) => ({ date: e.date, status: e.status, reason: e.reason })),
    );
  }

  /**
   * MDF-528 (owner ruling, 2026-11-04): "ensure schedule changes cannot
   * silently invalidate accepted shipments." Checked against the schedule
   * the write just left in place, so all three callers agree on what counts
   * as a collision.
   *
   * Scope: ACCEPTED (operatorAcceptedAt set, never rejected) LINE_HAUL legs
   * on THIS route, not yet departed (once departed the carrier has already
   * physically left - there is nothing left to strand), with a real
   * committed departure time (`scheduledDepartureAt`, BMPL-346) to resolve a
   * date against. A leg with no scheduledDepartureAt yet has no date to
   * collide on.
   */
  private async affectedAcceptedLegs(
    routeId: string,
    weeklyPattern: readonly WeeklyOperatingDay[],
    exceptions: readonly ScheduleException[],
  ) {
    const legs = await this.prisma.shipmentLeg.findMany({
      where: { routeId, operatorAcceptedAt: { not: null }, operatorRejectedAt: null, departedAt: null, scheduledDepartureAt: { not: null } },
      select: { id: true, scheduledDepartureAt: true, shipment: { select: { id: true, reference: true } } },
    });
    return legs
      .filter((l) => resolveScheduleStatus(l.scheduledDepartureAt!, weeklyPattern, exceptions).status === 'NOT_OPERATING')
      .map((l) => ({
        legId: l.id,
        shipmentId: l.shipment.id,
        reference: l.shipment.reference,
        scheduledDepartureAt: l.scheduledDepartureAt!.toISOString(),
      }));
  }

  /** Admin visibility for a collision affectedAcceptedLegs just found - same
   *  ADMIN_ALERT shape ShippingProviderService.rejectLeg already uses for the
   *  sibling "something just put a shipment at risk" case. No-op when there
   *  is nothing to report. */
  private async notifyScheduleCollision(routeId: string, affected: Array<{ legId: string; reference: string }>) {
    if (affected.length === 0) return;
    await this.notifications.notifyAdmins('logistics.read', {
      type: 'SECURITY',
      category: 'ADMIN_ALERT',
      event: 'ROUTE_SCHEDULE_CHANGED',
      title: `A route schedule change put ${affected.length} accepted ${affected.length === 1 ? 'shipment' : 'shipments'} at risk`,
      body: affected.map((a) => a.reference).join(', '),
      data: { routeId, legIds: affected.map((a) => a.legId) },
    });
  }

  private exceptionOut(e: { id: string; date: Date; status: string; reason: string | null }) {
    return { id: e.id, date: e.date.toISOString().slice(0, 10), status: e.status, reason: e.reason };
  }

  /* ---------------------------------------------------------- hub hours */
  //
  // A terminal's structured opening hours and date exceptions (BMPL-260/
  // 262/263). Read, not just configured: ShipmentDispatchService.dispatchLeg
  // DEFERS a FIRST_MILE leg whose destination hub is closed at the projected
  // arrival instant (BMPL-287) — a dispatch gate, not a display — and the
  // same resolution (hubHoursStatus/hubHoursStatusBatch below) also feeds the
  // customer-facing terminal picker, an active shipment's journey view, and
  // the admin hours editor's own "right now" status line (#1052). Under
  // logistics.manage/logistics.read, the same permission that already
  // governs hub configuration above — hub hours are operations configuring a
  // terminal, not a vendor's self-service surface, which is the whole reason
  // HubOpeningDay has its own table rather than sharing VendorOpeningHours'.

  async hubHours(hubId: string) {
    const hub = await this.prisma.logisticsHub.findUnique({ where: { id: hubId }, select: { id: true } });
    if (!hub) throw new NotFoundException('Hub not found.');
    const [days, exceptions] = await Promise.all([
      this.prisma.hubOpeningDay.findMany({ where: { hubId }, orderBy: { dayOfWeek: 'asc' } }),
      this.prisma.hubHoursException.findMany({ where: { hubId }, orderBy: { date: 'asc' } }),
    ]);
    return {
      hubId,
      days: days.map((d) => ({ dayOfWeek: d.dayOfWeek, isClosed: d.isClosed, openTime: d.openTime, closeTime: d.closeTime })),
      exceptions: exceptions.map((e) => this.hubExceptionOut(e)),
    };
  }

  /**
   * Replaces the ENTIRE weekly pattern in one transaction — deleting what is
   * not resubmitted rather than patching day-by-day, the same reasoning as
   * setWeeklySchedule above and vendor.service.ts's setHours (:271-273): a
   * weekly pattern is a SET, not seven independently-edited rows, and a
   * stale day from a previous version must never sit alongside new ones.
   */
  async setHubWeeklyHours(hubId: string, input: SetHubWeeklyHoursInput, actorId: string) {
    const hub = await this.prisma.logisticsHub.findUnique({ where: { id: hubId }, select: { id: true } });
    if (!hub) throw new NotFoundException('Hub not found.');
    const before = await this.prisma.hubOpeningDay.findMany({ where: { hubId } });
    await this.prisma.$transaction([
      this.prisma.hubOpeningDay.deleteMany({ where: { hubId } }),
      this.prisma.hubOpeningDay.createMany({
        data: input.days.map((d) => ({
          hubId,
          dayOfWeek: d.dayOfWeek,
          isClosed: d.isClosed,
          openTime: d.isClosed ? null : (d.openTime ?? null),
          closeTime: d.isClosed ? null : (d.closeTime ?? null),
        })),
      }),
    ]);
    await this.audit.record({
      action: 'HUB_HOURS_CHANGED',
      actorId,
      previousValue: { hubId, verb: 'WEEKLY_PATTERN_SET', days: before.map((d) => ({ dayOfWeek: d.dayOfWeek, isClosed: d.isClosed })) },
      newValue: { hubId, verb: 'WEEKLY_PATTERN_SET', days: input.days.map((d) => ({ dayOfWeek: d.dayOfWeek, isClosed: d.isClosed })) },
    });
    return this.hubHours(hubId);
  }

  /**
   * One date-specific override. Re-submitting the same date replaces it.
   * MODIFIED carries both openTime and closeTime, CLOSED carries neither —
   * the Zod schema already refuses anything else, and this forces the same
   * shape onto the write regardless, so the database CHECK
   * (hub_hours_exceptions_times_match_status) is never the only thing
   * standing between a malformed request and a stored row.
   */
  async addHubHoursException(hubId: string, input: AddHubHoursExceptionInput, actorId: string) {
    const hub = await this.prisma.logisticsHub.findUnique({ where: { id: hubId }, select: { id: true } });
    if (!hub) throw new NotFoundException('Hub not found.');
    const date = new Date(Date.UTC(input.date.getUTCFullYear(), input.date.getUTCMonth(), input.date.getUTCDate()));
    const openTime = input.status === 'MODIFIED' ? (input.openTime ?? null) : null;
    const closeTime = input.status === 'MODIFIED' ? (input.closeTime ?? null) : null;
    const exception = await this.prisma.hubHoursException.upsert({
      where: { hubId_date: { hubId, date } },
      create: { hubId, date, status: input.status, openTime, closeTime, reason: input.reason ?? null, createdByUserId: actorId },
      update: { status: input.status, openTime, closeTime, reason: input.reason ?? null, createdByUserId: actorId },
    });
    await this.audit.record({
      action: 'HUB_HOURS_CHANGED',
      actorId,
      newValue: { hubId, verb: 'EXCEPTION_SET', exceptionId: exception.id, date: date.toISOString(), status: exception.status },
    });
    return this.hubExceptionOut(exception);
  }

  /** Removing an exception falls back to the weekly default for that date, not to unconstrained. */
  async removeHubHoursException(hubId: string, exceptionId: string, actorId: string) {
    const exception = await this.prisma.hubHoursException.findUnique({ where: { id: exceptionId } });
    if (!exception || exception.hubId !== hubId) throw new NotFoundException('Exception not found.');
    await this.prisma.hubHoursException.delete({ where: { id: exceptionId } });
    await this.audit.record({
      action: 'HUB_HOURS_CHANGED',
      actorId,
      previousValue: { hubId, verb: 'EXCEPTION_REMOVED', exceptionId, date: exception.date.toISOString(), status: exception.status },
    });
    return { removed: true };
  }

  private hubExceptionOut(e: { id: string; date: Date; status: string; openTime: string | null; closeTime: string | null; reason: string | null }) {
    return { id: e.id, date: e.date.toISOString().slice(0, 10), status: e.status, openTime: e.openTime, closeTime: e.closeTime, reason: e.reason };
  }

  /**
   * Read-only: is this hub open at `at` (server clock if omitted), and if
   * not, when does it next open (BMPL-271). Composes the two pure resolvers
   * from packages/shared/src/hub-hours.ts — no resolution logic lives here,
   * and nothing here writes anything or is called from anywhere but the one
   * admin endpoint above.
   *
   * `configured` answers the exact question the admin console already had to
   * get right: a hub with zero HubOpeningDay/HubHoursException rows is
   * UNCONSTRAINED, not open-by-schedule and not closed. `isOpen` is still
   * `true` for an unconfigured hub (unconstrained means nothing blocks it),
   * but collapsing that into a bare boolean would teach operations the
   * opposite of what the console's own UI already carefully distinguishes —
   * `configured: false` is what lets a caller tell the two apart.
   */
  async hubHoursStatus(hubId: string, at?: Date) {
    const hub = await this.prisma.logisticsHub.findUnique({ where: { id: hubId }, select: { id: true } });
    if (!hub) throw new NotFoundException('Hub not found.');
    const instant = at ?? new Date();
    const [days, exceptions] = await Promise.all([
      this.prisma.hubOpeningDay.findMany({ where: { hubId } }),
      this.prisma.hubHoursException.findMany({ where: { hubId } }),
    ]);
    const weeklyPattern: WeeklyOpeningHours[] = days.map((d) => ({
      dayOfWeek: d.dayOfWeek,
      openTime: d.openTime,
      closeTime: d.closeTime,
      isClosed: d.isClosed,
    }));
    const hoursExceptions: HoursException[] = exceptions.map((e) => ({
      date: e.date,
      status: e.status as HoursException['status'],
      openTime: e.openTime,
      closeTime: e.closeTime,
      reason: e.reason,
    }));
    return this.resolveHoursOut(hubId, weeklyPattern, hoursExceptions, instant);
  }

  /** The exact resolution `hubHoursStatus` returns, pinned to one instant — factored out so a
   *  batched caller (`hubHoursStatusBatch`) composes the SAME resolution rather than a second
   *  one that could silently disagree with the admin diagnostic (`hubHoursStatus` itself). */
  private resolveHoursOut(hubId: string, weeklyPattern: WeeklyOpeningHours[], hoursExceptions: HoursException[], instant: Date): HubHoursStatusOut {
    const resolution = resolveHoursStatus(instant, weeklyPattern, hoursExceptions);
    const next = resolution.isOpen ? null : nextOpenWindow(instant, weeklyPattern, hoursExceptions);
    return {
      hubId,
      at: instant.toISOString(),
      configured: weeklyPattern.length > 0 || hoursExceptions.length > 0,
      isOpen: resolution.isOpen,
      openTime: resolution.openTime,
      closeTime: resolution.closeTime,
      isException: resolution.isException,
      reason: resolution.reason,
      nextOpen: next ? { date: next.date.toISOString().slice(0, 10), openTime: next.openTime, closeTime: next.closeTime } : null,
    };
  }

  /**
   * Batched hours STATUS (not raw config) for several hubs at once, each pinned to the
   * same instant — for a hub picker or a shipment/leg payload showing several hubs at
   * once, so a page with N hubs costs the same two queries as one (`hubHoursConfig`
   * below), not N. Composes `resolveHoursOut` per hub — the identical resolution
   * `hubHoursStatus` uses, never a re-derivation.
   */
  async hubHoursStatusBatch(hubIds: readonly string[], at?: Date): Promise<Map<string, HubHoursStatusOut>> {
    const instant = at ?? new Date();
    const config = await this.hubHoursConfig(hubIds);
    const out = new Map<string, HubHoursStatusOut>();
    for (const [hubId, { weeklyPattern, exceptions }] of config) {
      out.set(hubId, this.resolveHoursOut(hubId, weeklyPattern, exceptions, instant));
    }
    return out;
  }

  /**
   * Batched RAW hours data for several hubs at once (BMPL-340): unlike
   * `hubHoursStatus` above, this returns the weekly pattern + exceptions
   * themselves rather than a resolution already pinned to one instant —
   * `estimateShipmentEta` (packages/shared) needs to resolve hours at a
   * PROJECTED instant it computes internally, possibly different for every
   * leg, so the raw data is what it needs, not a pre-resolved status. Two
   * queries total regardless of hub count, the same batching shape
   * InventoryService.locationMapFor (BMPL-175) uses for the equivalent
   * per-product fan-out.
   */
  async hubHoursConfig(hubIds: readonly string[]): Promise<Map<string, { weeklyPattern: WeeklyOpeningHours[]; exceptions: HoursException[] }>> {
    const out = new Map<string, { weeklyPattern: WeeklyOpeningHours[]; exceptions: HoursException[] }>();
    const ids = [...new Set(hubIds)];
    if (!ids.length) return out;
    const [days, exceptions] = await Promise.all([
      this.prisma.hubOpeningDay.findMany({ where: { hubId: { in: ids } } }),
      this.prisma.hubHoursException.findMany({ where: { hubId: { in: ids } } }),
    ]);
    for (const id of ids) {
      out.set(id, {
        weeklyPattern: days.filter((d) => d.hubId === id).map((d) => ({ dayOfWeek: d.dayOfWeek, openTime: d.openTime, closeTime: d.closeTime, isClosed: d.isClosed })),
        exceptions: exceptions
          .filter((e) => e.hubId === id)
          .map((e) => ({ date: e.date, status: e.status as HoursException['status'], openTime: e.openTime, closeTime: e.closeTime, reason: e.reason })),
      });
    }
    return out;
  }

  /* -------------------------------------------------------- courier lanes */

  /**
   * Two towns one courier can drive between.
   *
   * A lane is NOT a terminal and never appears in the hub list a customer picks
   * from. It exists so the planner can be told something true about the road —
   * that Belize City and Ladyville are connected by one — without inventing a
   * bus station at each end in order to say it.
   */
  async listCourierLanes() {
    const lanes = await this.prisma.courierLane.findMany({
      orderBy: [{ isActive: 'desc' }, { originDistrict: 'asc' }, { originCity: 'asc' }],
    });
    return lanes.map((l) => this.laneOut(l));
  }

  private laneOut<T extends { priceMinor: bigint }>(l: T) {
    return { ...l, priceMinor: money(l.priceMinor) };
  }

  async createCourierLane(input: CreateCourierLaneInput, actorId: string) {
    this.assertLaneGoesSomewhere(
      input.originDistrict,
      input.originCity,
      input.destinationDistrict,
      input.destinationCity,
    );
    await this.assertPairIsFree(input);
    const lane = await this.prisma.courierLane
      .create({
        data: { ...input, priceMinor: BigInt(input.priceMinor ?? 0), isActive: input.isActive ?? true },
      })
      .catch((e: unknown) => {
        throw this.laneConflict(e);
      });
    await this.audit.record({
      action: 'COURIER_LANE_CREATED',
      actorId,
      newValue: {
        laneId: lane.id,
        origin: [lane.originCity, lane.originDistrict].join(", "),
        destination: [lane.destinationCity, lane.destinationDistrict].join(", "),
        priceMinor: lane.priceMinor.toString(),
      },
    });
    return this.laneOut(lane);
  }

  async updateCourierLane(id: string, input: UpdateCourierLaneInput, actorId: string) {
    const before = await this.prisma.courierLane.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Courier lane not found.');
    this.assertLaneGoesSomewhere(
      input.originDistrict ?? before.originDistrict,
      input.originCity ?? before.originCity,
      input.destinationDistrict ?? before.destinationDistrict,
      input.destinationCity ?? before.destinationCity,
    );
    await this.assertPairIsFree(
      {
        originDistrict: input.originDistrict ?? before.originDistrict,
        originCity: input.originCity ?? before.originCity,
        destinationDistrict: input.destinationDistrict ?? before.destinationDistrict,
        destinationCity: input.destinationCity ?? before.destinationCity,
      },
      id,
    );
    const lane = await this.prisma.courierLane
      .update({
        where: { id },
        data: { ...input, ...(input.priceMinor != null ? { priceMinor: BigInt(input.priceMinor) } : {}) },
      })
      .catch((e: unknown) => {
        throw this.laneConflict(e);
      });
    await this.audit.record({
      action: 'COURIER_LANE_UPDATED',
      actorId,
      previousValue: {
        isActive: before.isActive,
        priceMinor: before.priceMinor.toString(),
        durationMinutes: before.durationMinutes,
      },
      newValue: {
        laneId: lane.id,
        isActive: lane.isActive,
        priceMinor: lane.priceMinor.toString(),
        durationMinutes: lane.durationMinutes,
      },
    });
    return this.laneOut(lane);
  }

  /**
   * A lane from a town to itself says nothing. Same-town journeys are already
   * direct with no configuration at all, so such a row could only ever be a
   * line in the table that changes no answer.
   */
  private assertLaneGoesSomewhere(
    originDistrict: string,
    originCity: string,
    destinationDistrict: string,
    destinationCity: string,
  ) {
    if (
      originDistrict === destinationDistrict &&
      originCity.trim().toLowerCase() === destinationCity.trim().toLowerCase()
    ) {
      throw new BadRequestException(
        'A lane has to connect two different towns — a town is already local to itself.',
      );
    }
  }

  /**
   * One road, one row.
   *
   * The planner reads a lane in BOTH directions — a road that carries a parcel
   * one way carries it back — but a unique index can only see the columns as
   * they were written. Without this an operator could configure "Belize City to
   * Ladyville" at one rate, "Ladyville to Belize City" at another, and
   * "belize city to Ladyville" at a third: three rows describing one road, with
   * the planner taking whichever sorted first. A customer would be quoted an
   * arbitrary one of three prices for the same journey.
   *
   * Matched unordered and case-insensitively, because that is exactly how the
   * planner matches. A rule enforced differently from the way it is read is not
   * enforced at all.
   *
   * The index stays as the backstop for the same-direction case. This is an
   * admin configuration table written by one person at a time, so check-then-
   * write is proportionate here in a way it would not be on a customer path.
   */
  private async assertPairIsFree(
    pair: {
      originDistrict: District;
      originCity: string;
      destinationDistrict: District;
      destinationCity: string;
    },
    excludeId?: string,
  ) {
    const sameTown = (v: string) => ({ equals: v.trim(), mode: Prisma.QueryMode.insensitive });
    const existing = await this.prisma.courierLane.findFirst({
      where: {
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
        OR: [
          {
            originDistrict: pair.originDistrict,
            originCity: sameTown(pair.originCity),
            destinationDistrict: pair.destinationDistrict,
            destinationCity: sameTown(pair.destinationCity),
          },
          // The same road, entered the other way round.
          {
            originDistrict: pair.destinationDistrict,
            originCity: sameTown(pair.destinationCity),
            destinationDistrict: pair.originDistrict,
            destinationCity: sameTown(pair.originCity),
          },
        ],
      },
    });
    if (existing) {
      throw new ConflictException(
        `${existing.originCity} and ${existing.destinationCity} are already connected by a lane. ` +
          "Edit that one rather than adding a second — a lane already works in both directions.",
      );
    }
  }

  private laneConflict(e: unknown): Error {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return new ConflictException('That lane is already configured.');
    }
    return e as Error;
  }
}
