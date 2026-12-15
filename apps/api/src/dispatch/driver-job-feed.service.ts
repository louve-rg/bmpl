import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  canReorderQueueItem,
  compareDriverJobs,
  DELIVERY_STATUS_LABELS,
  DRIVER_JOB_KIND_LABELS,
  DRIVER_JOB_KIND_SHAPE,
  DRIVER_OPEN_STATUSES,
  driverJobActionLabel,
  driverViewForStatus,
  nextDriverAction,
  queueStopKind,
  recommendRoute,
  reorderBlockedReason,
  mapsDirectionsUrl,
  ROUTE_ESTIMATE_DISCLOSURE,
  TERMINAL_LEG_STATUSES,
  type DeliveryStatus,
  type DriverDeliveryView,
  type DriverJobKind,
  type DriverJobSummary,
  type LocationInput,
} from '@bmpl/shared';
import type { Prisma } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { UnclaimedJobsService } from './unclaimed-jobs.service';
import { hubHoursStatusBatch, type HubHoursStatusOut } from '../shipping/hub-hours-batch';

/** Statuses a driver still has work to do on. Shared by both job kinds. */
const OPEN: DeliveryStatus[] = [...DRIVER_OPEN_STATUSES];

const DELIVERY_ROWS = {
  vendorOrder: {
    select: {
      orderNumber: true,
      itemCount: true,
      currency: true,
      vendorProfile: {
        select: {
          businessName: true,
          locations: { orderBy: { isPrimary: 'desc' as const }, take: 1, select: { city: true, district: true, latitude: true, longitude: true } },
        },
      },
      order: {
        select: { orderNumber: true, isTest: true, addresses: { select: { city: true, district: true, latitude: true, longitude: true } } },
      },
    },
  },
} satisfies Prisma.OrderDeliveryInclude;

const LEG_ROWS = {
  originHub: { select: { id: true, name: true, city: true, district: true, latitude: true, longitude: true } },
  destinationHub: { select: { id: true, name: true, city: true, district: true, latitude: true, longitude: true } },
  shipment: {
    select: {
      reference: true,
      isTest: true,
      pieces: true,
      description: true,
      originName: true, originPhone: true, originAddress: true,
      originCity: true, originDistrict: true, originLatitude: true, originLongitude: true,
      destinationName: true, destinationPhone: true, destinationAddress: true,
      destinationCity: true, destinationDistrict: true, destinationLatitude: true, destinationLongitude: true,
      // SHIP-B: the sender/recipient windows this leg is governed by — see
      // fromLeg's own comment for which role applies to which leg kind.
      availabilityWindows: { select: { role: true, startTime: true, endTime: true } },
    },
  },
} satisfies Prisma.ShipmentLegInclude;

type DeliveryRow = Prisma.OrderDeliveryGetPayload<{ include: typeof DELIVERY_ROWS }>;
type LegRow = Prisma.ShipmentLegGetPayload<{ include: typeof LEG_ROWS }>;

/** A summary plus the coordinates the router needs. Coordinates never go out. */
interface Routable {
  job: DriverJobSummary;
  stop: LocationInput;
  routable: boolean;
}

/**
 * The driver's work, from wherever it came.
 *
 * A driver holds one queue, not two. Their next stop might be a marketplace
 * delivery or the first mile of somebody's parcel to San Pedro, and asking them
 * to check two screens and reconcile the geography themselves would be the
 * platform pushing its own internal seams onto the person in the vehicle.
 *
 * This service PROJECTS. It reads both tables and shapes them into one
 * vocabulary; it never writes, and it never merges the two state machines.
 * Transitions still go to whichever service owns that record, with its own
 * guards intact. The seam stays exactly where it should be — in the backend,
 * invisible from the cab.
 */
/**
 * Keep a driver's own work out of their driver feed.
 *
 * This is the list the driver app actually reads — both halves of it — so the
 * exclusion has to live here and not only on the per-job ownership check. In the
 * query rather than after it, so a self-assigned row cannot be counted in a tab
 * badge, ordered into the queue, or paged past.
 *
 * A row like that should not exist at all: assignment refuses to create one. The
 * filter is what makes a row left behind by an older bug or a bad backfill
 * harmless rather than workable.
 */
function notOwnDelivery(userId: string): Prisma.OrderDeliveryWhereInput {
  return { vendorOrder: { order: { userId: { not: userId } } } };
}

function notOwnLeg(userId: string): Prisma.ShipmentLegWhereInput {
  return { shipment: { customerUserId: { not: userId } } };
}

/** Every hub id either end of any of these legs touches, deduped. */
function legHubIds(legs: Array<{ originHub: { id: string } | null; destinationHub: { id: string } | null }>): string[] {
  return [...new Set(legs.flatMap((l) => [l.originHub?.id, l.destinationHub?.id]).filter((id): id is string => !!id))];
}

@Injectable()
export class DriverJobFeedService {
  constructor(
    private readonly prisma: PrismaService,
    // EDW-P3: the one owner of "which exhausted jobs may this driver see, and
    // did they pass on them", for both dispatch surfaces. Injected rather
    // than re-queried here so the Available tab and the Unclaimed list cannot
    // disagree about which jobs exist.
    private readonly unclaimed: UnclaimedJobsService,
  ) {}

  private async myProfileId(userId: string): Promise<string> {
    const p = await this.prisma.driverProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!p) throw new ForbiddenException('No driver profile.');
    return p.id;
  }

  /**
   * Every job in one of the four views, both kinds, in one ordering.
   *
   * EDW-P3: `available` is the one view that is NOT purely "jobs assigned to
   * me". Once automatic dispatch has cycled through every eligible driver
   * without anybody accepting, the job belongs in the Available list of every
   * still-eligible driver who did not explicitly pass on it — including a
   * driver whose offer expired, one who never saw the notification, and one
   * who only became eligible after the rotation ended. That composition is
   * made HERE, on the server, from stored facts; the client is never asked to
   * merge two lists or re-derive who passed. `assigned`, `active`,
   * `completed`, `open` and `all` are unchanged and still mean "work this
   * driver holds".
   */
  async list(userId: string, scope: DriverDeliveryView | 'open' | 'all' = 'open'): Promise<DriverJobSummary[]> {
    const profileId = await this.myProfileId(userId);
    const [deliveries, legs] = await Promise.all([
      this.prisma.orderDelivery.findMany({
        where: { assignedDriverProfileId: profileId, ...notOwnDelivery(userId), ...deliveryScope(scope) },
        take: 200,
        include: DELIVERY_ROWS,
      }),
      this.prisma.shipmentLeg.findMany({
        where: { assignedDriverProfileId: profileId, ...notOwnLeg(userId), ...legScope(scope) },
        take: 200,
        include: LEG_ROWS,
      }),
    ]);

    // MDF-1776 item 2: this feed is a SEPARATE serializer from
    // ShipmentDriverService (the single-leg detail, fixed already) — it has
    // its own hubPlace() builder, so the fix there never reached this list.
    // Resolved here too so a hub's hours are visible from offer time, not
    // only after acceptance.
    const hubHours = await hubHoursStatusBatch(this.prisma, legHubIds(legs));
    const jobs = [...deliveries.map((d) => this.fromDelivery(d)), ...legs.map((l) => this.fromLeg(l, hubHours))];
    if (scope === 'available') {
      // Outstanding offers first — they are the only items with a clock on
      // them, and `compareDriverJobs` already sorts them that way — then the
      // claimable pool, longest-waiting first, in the order the pool service
      // returned it. A claim has no deadline, so it must never push a live
      // offer down the list.
      jobs.sort(compareDriverJobs);
      return [...jobs, ...(await this.unclaimed.availableFromPool(userId))];
    }
    // Completed work reads best newest-first; open work oldest-first, because the
    // thing that has been waiting longest is the thing to do.
    return scope === 'completed'
      ? jobs.sort((a, b) => new Date(b.completedAt ?? 0).getTime() - new Date(a.completedAt ?? 0).getTime())
      : jobs.sort(compareDriverJobs);
  }

  /**
   * Tab badges, counted across both kinds in one round trip each.
   *
   * EDW-P3: the `available` badge counts the same thing `list('available')`
   * returns, claimable pool included. A badge that disagreed with the tab it
   * labels is exactly the dishonesty MDF-1074 was raised for.
   */
  async counts(userId: string): Promise<Record<DriverDeliveryView, number>> {
    const profileId = await this.myProfileId(userId);
    const [deliveries, legs] = await Promise.all([
      this.prisma.orderDelivery.groupBy({
        by: ['status', 'acceptedAt'],
        where: { assignedDriverProfileId: profileId, ...notOwnDelivery(userId), status: { in: [...OPEN, 'DELIVERED'] as never } },
        _count: { _all: true },
      }),
      this.prisma.shipmentLeg.groupBy({
        by: ['courierStatus', 'acceptedAt'],
        where: {
          assignedDriverProfileId: profileId,
          ...notOwnLeg(userId),
          // MDF-1721/MDF-1722, factored so they cannot drift apart again:
          // this used to re-derive its own OPEN/DELIVERED split with its own
          // copy of the DISPATCH-6 terminal-status guard, textually
          // identical to legScope() below but a second, independent copy of
          // it -- the exact shape that let the two sides disagree once
          // already (MDF-1721: a stale-courierStatus leg the count excluded
          // but the list still returned). Calling legScope() here instead
          // means there is only ONE guard, and the count can no longer say
          // anything the list itself would not also say for the same rows.
          // `open` covers every OPEN courierStatus guarded against a stale
          // terminal `status` (the value that can go stale -- a
          // staff/terminal handoff can leave it at whatever it held a
          // moment before completion, typically ARRIVING, on a leg whose
          // own `status` already reached COMPLETED); `completed` is
          // `courierStatus: 'DELIVERED'` alone, carrying no such guard,
          // because DELIVERED is written in the SAME conditional update as
          // `status: 'COMPLETED'` (`ShipmentService.completeLeg`), so the
          // two always agree and a genuinely finished leg needs no status
          // check to be trusted.
          OR: [legScope('open'), legScope('completed')],
        },
        _count: { _all: true },
      }),
    ]);

    const counts: Record<DriverDeliveryView, number> = { available: 0, assigned: 0, active: 0, completed: 0 };
    for (const row of deliveries) {
      const view = driverViewForStatus(row.status as DeliveryStatus, row.acceptedAt);
      if (view) counts[view] += row._count._all;
    }
    for (const row of legs) {
      if (!row.courierStatus) continue;
      const view = driverViewForStatus(row.courierStatus as DeliveryStatus, row.acceptedAt);
      if (view) counts[view] += row._count._all;
    }
    counts.available += await this.unclaimed.availableFromPoolCount(userId);
    return counts;
  }

  /**
   * The driver's actionable queue with a recommended order over BOTH kinds.
   *
   * The safety rule that made the delivery route optimizer sound carries over
   * unchanged, and matters more here: only ONE stop per job is offered to the
   * optimizer — where the driver is actually headed next. A job whose parcel has
   * not been collected contributes its pickup, never its drop-off. That is what
   * makes it impossible for a recommendation to send a driver to a destination
   * before the thing being delivered is in the vehicle.
   *
   * A last-mile leg that the shipment has not released is not in this list at
   * all: it has no driver assigned, because dispatch would not offer it.
   */
  async queue(userId: string) {
    const profileId = await this.myProfileId(userId);
    const [deliveries, legs, profile] = await Promise.all([
      this.prisma.orderDelivery.findMany({
        where: { assignedDriverProfileId: profileId, ...notOwnDelivery(userId), status: { in: OPEN as never } },
        take: 50,
        include: DELIVERY_ROWS,
      }),
      this.prisma.shipmentLeg.findMany({
        where: { assignedDriverProfileId: profileId, ...notOwnLeg(userId), courierStatus: { in: OPEN as never } },
        take: 50,
        include: LEG_ROWS,
      }),
      this.prisma.driverProfile.findUnique({ where: { id: profileId }, select: { homeDistrict: true } }),
    ]);
    // MDF-1776 item 2: same batched hours as list() above — this method has
    // its own independent query, so it needs its own resolution.
    const hubHours = await hubHoursStatusBatch(this.prisma, legHubIds(legs));

    const items: Routable[] = [
      ...deliveries.map((d) => ({
        job: this.fromDelivery(d),
        stop: this.deliveryStop(d),
        // MDF-927: a delivery in EXCEPTION has no legal next physical step —
        // routing it would ask the optimizer to plan a stop the driver
        // cannot act on.
        routable: d.acceptedAt != null && d.status !== 'ASSIGNED' && d.status !== 'EXCEPTION',
      })),
      ...legs.map((l) => ({
        job: this.fromLeg(l, hubHours),
        stop: this.legStop(l),
        // SHIP-S1B: same shape as the marketplace branch above, and for the
        // same reason — EXCEPTION has no legal next physical step, so
        // routing to it would ask the optimizer to plan a stop the driver
        // cannot act on. This exclusion only became meaningful once #834
        // made flagException actually write courierStatus on a leg;
        // before that a flagged leg's courierStatus was often left stale,
        // so there was nothing here to exclude on.
        routable: l.acceptedAt != null && l.courierStatus !== 'ASSIGNED' && l.courierStatus !== 'EXCEPTION',
      })),
    ].sort((a, b) => compareDriverJobs(a.job, b.job));

    // Unaccepted offers are shown but not routed: planning around work that may
    // belong to somebody else in ninety seconds is planning around nothing.
    const routable = items.filter((i) => i.routable);
    const route = recommendRoute(
      routable.map((i) => ({ id: i.job.id, location: i.stop, manualPosition: i.job.queuePosition })),
      // BML has no live driver GPS. The home district is the best legitimate
      // proxy for a starting point, and it is the driver's own data.
      profile?.homeDistrict ? { district: profile.homeDistrict } : null,
    );
    const legByJob = new Map(route.legs.map((l) => [l.id, l]));

    const projected = items.map((i, index) => {
        const leg = legByJob.get(i.job.id);
        const stop = stopKindFor(i.job);
        return {
          ...i.job,
          position: index + 1,
          recommendedPosition: leg?.position ?? null,
          // What the driver is heading to for THIS job, right now.
          stopKind: queueStopKind(i.job.status),
          stopLabel: stop.label,
          stopArea: stop.place,
          legDistanceKm: leg?.legDistanceKm ?? null,
          legMinutes: leg?.legMinutes ?? null,
          estimatePrecision: leg?.precision ?? 'UNKNOWN',
          // `nextAction` keeps its existing OBJECT shape — the driver app reads
          // `.kind` off it. `nextActionLabel` is the new, job-aware wording that
          // sits beside it rather than replacing it.
          nextAction: nextDriverAction(i.job.status, i.job.acceptedAt ? new Date(i.job.acceptedAt) : null),
          nextActionLabel: driverJobActionLabel(i.job.kind, i.job.status),
          canReorder: canReorderQueueItem(i.job.status, i.job.acceptedAt ? new Date(i.job.acceptedAt) : null),
          reorderBlockedReason: reorderBlockedReason(i.job.status, i.job.acceptedAt ? new Date(i.job.acceptedAt) : null),
        };
    });

    return {
      items: projected,
      // True when the driver's own order already matches the recommendation. The
      // UI hides the "use recommended order" action on it, so DROPPING this field
      // silently removed the driver's way back to the suggested route after any
      // manual reorder — which is exactly what happened when this queue replaced
      // the delivery-only one.
      followsRecommendation: projected
        .filter((i) => i.recommendedPosition != null)
        .every((i, index) => i.recommendedPosition === index + 1),
      route: {
        // Existing contract: the ids in recommended order. Kept exactly.
        recommendedOrder: [...route.legs].sort((a, b) => a.position - b.position).map((l) => l.id),
        totalDistanceKm: route.totalDistanceKm,
        totalMinutes: route.totalMinutes,
        precision: route.precision,
        disclosure: ROUTE_ESTIMATE_DISCLOSURE[route.precision],
      },
    };
  }

  /* ------------------------------------------------------------ projection */

  private fromDelivery(d: DeliveryRow): DriverJobSummary {
    const pickup = d.vendorOrder.vendorProfile.locations[0] ?? null;
    const dropoff = d.vendorOrder.order.addresses[0] ?? null;
    const status = d.status as DeliveryStatus;
    return {
      id: d.id,
      kind: 'MARKETPLACE',
      kindLabel: DRIVER_JOB_KIND_LABELS.MARKETPLACE,
      view: driverViewForStatus(status, d.acceptedAt),
      status,
      statusLabel: DELIVERY_STATUS_LABELS[status],
      reference: d.vendorOrder.order.orderNumber,
      // The far end stays an AREA until the driver accepts — same rule the
      // delivery feed already applies, carried over rather than re-decided.
      // A marketplace job never touches a logistics hub, so both ends are
      // always ADDRESS — a vendor's own place of business, not a terminal.
      // SHIP-B's location-at-offer-time ruling (conv-e85d37) was scoped to
      // the shipment leg door end specifically, never measured or raised for
      // marketplace — address/phone/pinnedLocation/navigationUrl are not
      // fetched at this layer for a marketplace job, so they are null here,
      // same as they always were before this field existed.
      pickup: { name: d.vendorOrder.vendorProfile.businessName, area: area(pickup), kind: 'ADDRESS', address: null, phone: null, pinnedLocation: null, navigationUrl: null },
      dropoff: { name: null, area: area(dropoff), kind: 'ADDRESS', address: null, phone: null, pinnedLocation: null, navigationUrl: null },
      load: `${d.vendorOrder.itemCount} ${d.vendorOrder.itemCount === 1 ? 'item' : 'items'}`,
      feeMinor: Number(d.feeMinor),
      currency: d.vendorOrder.currency,
      assignedAt: d.assignedAt,
      acceptedAt: d.acceptedAt,
      completedAt: d.deliveredAt,
      offerExpiresAt: d.offerExpiresAt,
      queuePosition: d.driverQueuePosition,
      isTest: d.vendorOrder.order.isTest,
      // ---- The pre-existing marketplace contract, unchanged. ----
      // The driver app in production reads these today. The normalized fields
      // above are ADDED beside them, never instead of them: renaming a field a
      // live app depends on is the same outage as deleting it.
      ...{
        orderNumber: d.vendorOrder.order.orderNumber,
        vendor: d.vendorOrder.vendorProfile.businessName,
        pickupArea: area(pickup),
        itemCount: d.vendorOrder.itemCount,
        city: dropoff?.city ?? null,
        district: dropoff?.district ?? null,
        deliveredAt: d.deliveredAt,
      },
    };
  }

  private fromLeg(l: LegRow, hubHours: Map<string, HubHoursStatusOut>): DriverJobSummary {
    const kind = l.kind as DriverJobKind;
    const status = (l.courierStatus ?? 'PENDING_ASSIGNMENT') as DeliveryStatus;
    const s = l.shipment;

    // SHIP-B (owner ruling, conv-e85d37): this list is scoped to one
    // driver's own offered/assigned work (every query above filters on
    // `assignedDriverProfileId: profileId`), never a shared board — so
    // there is no wider audience the address protects against by staying
    // hidden here. `pickup`/`dropoff` are always THIS leg's own two action
    // points, never another leg's, so the door end's LOCATION (address,
    // coordinates, navigation) is visible unconditionally, from offer time
    // — a driver cannot judge or reach a job they cannot locate. IDENTITY
    // (name, phone) still waits for acceptance; that was the real privacy
    // interest, not the street. The previous version hardcoded name to
    // null even after acceptance — a straight bug, fixed in the same pass.
    const accepted = l.acceptedAt != null;
    const doorPlace = (
      name: string | null, phone: string | null, address: string | null,
      cityDistrict: { city: string | null; district: string | null }, lat: number | null, lng: number | null,
    ) => ({
      kind: 'ADDRESS' as const,
      name: accepted ? name : null,
      phone: accepted ? phone : null,
      area: area(cityDistrict),
      address,
      pinnedLocation: lat != null && lng != null ? { latitude: lat, longitude: lng } : null,
      navigationUrl: lat != null && lng != null ? mapsDirectionsUrl({ latitude: lat, longitude: lng }) : null,
    });
    // First mile: sender's door to a terminal. Last mile: the mirror image.
    // Direct: sender's door straight to the recipient's door, no terminal.
    const senderArea = doorPlace(s.originName, s.originPhone, s.originAddress, { city: s.originCity, district: s.originDistrict }, s.originLatitude, s.originLongitude);
    const recipientArea = doorPlace(s.destinationName, s.destinationPhone, s.destinationAddress, { city: s.destinationCity, district: s.destinationDistrict }, s.destinationLatitude, s.destinationLongitude);
    const door = kind === 'LAST_MILE' ? recipientArea : senderArea;
    // A hub is a public place — never gated, acceptance or not — unchanged.
    // MDF-1776: its hours are the same public, display-only fact, resolved
    // from the identical batch every row in this call shares — never a
    // re-derivation, never a dispatch gate.
    const hubPlace = (h: { id: string; name: string | null; city: string | null; district: string | null; latitude: number | null; longitude: number | null } | null) => ({
      kind: 'HUB' as const,
      name: h?.name ?? null,
      phone: null,
      area: area(h),
      address: null,
      pinnedLocation: h?.latitude != null && h?.longitude != null ? { latitude: h.latitude, longitude: h.longitude } : null,
      navigationUrl: h?.latitude != null && h?.longitude != null ? mapsDirectionsUrl({ latitude: h.latitude, longitude: h.longitude }) : null,
      hours: h ? (hubHours.get(h.id) ?? null) : null,
    });
    const hub = kind === 'FIRST_MILE' ? hubPlace(l.destinationHub) : hubPlace(l.originHub);

    const pieces = s.pieces ?? 1;
    // SHIP-B: only the role(s) this specific leg is actually governed by —
    // same rule apps/web's AvailabilityWindows.tsx governingLeg() already
    // applies: a FIRST_MILE/DIRECT leg collects, so only SENDER matters to
    // it; a LAST_MILE/DIRECT leg delivers, so only RECIPIENT does. Shown
    // from offer time, not gated on acceptance — a time window is not
    // personally identifying, and a driver deciding whether to take the job
    // needs to know whether they can make it before committing.
    const governingRoles: Array<'SENDER' | 'RECIPIENT'> = [
      ...(kind === 'FIRST_MILE' || kind === 'DIRECT' ? (['SENDER'] as const) : []),
      ...(kind === 'LAST_MILE' || kind === 'DIRECT' ? (['RECIPIENT'] as const) : []),
    ];
    const availabilityWindows = s.availabilityWindows
      .filter((w) => governingRoles.includes(w.role))
      .map((w) => ({ role: w.role, startTime: w.startTime, endTime: w.endTime }));
    return {
      id: l.id,
      kind,
      kindLabel: DRIVER_JOB_KIND_LABELS[kind],
      view: driverViewForStatus(status, l.acceptedAt),
      status,
      statusLabel: DELIVERY_STATUS_LABELS[status],
      reference: s.reference,
      pickup: kind === 'LAST_MILE' ? hub : door,
      dropoff: kind === 'DIRECT' ? recipientArea : kind === 'FIRST_MILE' ? hub : door,
      load: s.description || `${pieces} ${pieces === 1 ? 'parcel' : 'parcels'}`,
      feeMinor: Number(l.priceMinor),
      // No currency reachable for a shipment leg yet — see the field's own
      // doc comment on DriverJobSummary (MDF-1758 is the schema gap).
      currency: null,
      assignedAt: l.assignedAt,
      acceptedAt: l.acceptedAt,
      completedAt: l.completedAt,
      offerExpiresAt: l.offerExpiresAt,
      queuePosition: l.driverQueuePosition,
      isTest: s.isTest,
      availabilityWindows,
    };
  }

  private deliveryStop(d: DeliveryRow): LocationInput {
    const target = queueStopKind(d.status) === 'PICKUP'
      ? d.vendorOrder.vendorProfile.locations[0]
      : d.vendorOrder.order.addresses[0];
    return { latitude: target?.latitude ?? null, longitude: target?.longitude ?? null, district: target?.district ?? null };
  }

  private legStop(l: LegRow): LocationInput {
    const collecting = queueStopKind((l.courierStatus ?? 'PENDING_ASSIGNMENT') as DeliveryStatus) === 'PICKUP';
    const s = l.shipment;
    // A door-to-door run starts and ends at an address; there is no hub either
    // side of it, so routing the driver via one would be actively wrong.
    if (l.kind === 'DIRECT') {
      return collecting
        ? { latitude: s.originLatitude, longitude: s.originLongitude, district: s.originDistrict }
        : { latitude: s.destinationLatitude, longitude: s.destinationLongitude, district: s.destinationDistrict };
    }
    if (l.kind === 'FIRST_MILE') {
      return collecting
        ? { latitude: s.originLatitude, longitude: s.originLongitude, district: s.originDistrict }
        : { latitude: l.destinationHub?.latitude ?? null, longitude: l.destinationHub?.longitude ?? null, district: l.destinationHub?.district ?? null };
    }
    return collecting
      ? { latitude: l.originHub?.latitude ?? null, longitude: l.originHub?.longitude ?? null, district: l.originHub?.district ?? null }
      : { latitude: s.destinationLatitude, longitude: s.destinationLongitude, district: s.destinationDistrict };
  }
}

/** Where the driver is headed for this job right now, in plain words. */
function stopKindFor(job: DriverJobSummary): { label: string; place: string | null } {
  const collecting = queueStopKind(job.status) === 'PICKUP';
  const end = collecting ? job.pickup : job.dropoff;
  return {
    label: collecting ? `Collect · ${DRIVER_JOB_KIND_SHAPE[job.kind]}` : 'Deliver',
    place: end.name ?? end.area,
  };
}

function area(v: { city?: string | null; district?: string | null } | null | undefined): string | null {
  if (!v) return null;
  return [v.city, v.district?.replace(/_/g, ' ')].filter(Boolean).join(', ') || null;
}

/**
 * Scope filters, mirroring the delivery feed's EXACTLY.
 *
 * `assigned` is the subtle one and was got wrong first time: a job the driver
 * has taken is ASSIGNED-with-an-acceptedAt only momentarily, and spends most of
 * its life as DRIVER_ACCEPTED. Both belong in the same tab, which is why this is
 * an OR and not a single status.
 */
function deliveryScope(scope: DriverDeliveryView | 'open' | 'all'): Prisma.OrderDeliveryWhereInput {
  switch (scope) {
    case 'available':
      return { status: 'ASSIGNED', acceptedAt: null };
    case 'assigned':
      return { OR: [{ status: 'ASSIGNED', acceptedAt: { not: null } }, { status: 'DRIVER_ACCEPTED' }] };
    case 'active':
      // MDF-927: EXCEPTION stays in `active` — see DRIVER_VIEW_STATUSES.
      return { status: { in: ['PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING', 'EXCEPTION'] as never } };
    case 'completed':
      return { status: 'DELIVERED' };
    case 'open':
      return { status: { in: OPEN as never } };
    default:
      return {};
  }
}

/**
 * MDF-1721: a leg whose own `status` has already reached COMPLETED or
 * CANCELLED is done, whatever its driver-facing `courierStatus` still says —
 * a staff/terminal handoff (or any other terminal write that does not also
 * clear `courierStatus`) can leave it stale at whatever it held a moment
 * before (typically ARRIVING). `counts()` above already guards every
 * non-completed bucket against exactly this (its own DISPATCH-6 comment);
 * `legScope`'s `available`/`assigned`/`active`/`open` cases — every case
 * that pulls a leg in by an still-open `courierStatus` value — had no
 * equivalent, so the SAME stale row that the badge correctly hid still
 * surfaced in the Active tab's own list. Deliberately NOT applied to
 * `completed` or the default fallback: a leg that finished through the
 * normal path has `courierStatus: 'DELIVERED'` alongside `status:
 * 'COMPLETED'` (set together, in the same write, by
 * `ShipmentService.completeLeg`) — excluding on terminal `status` there
 * would hide every real completion, not just a stale one.
 */
const NOT_STALE_TERMINAL: Prisma.ShipmentLegWhereInput = { status: { notIn: [...TERMINAL_LEG_STATUSES] } };

/** The same shapes over `courierStatus`, so both kinds land in the same tabs. */
function legScope(scope: DriverDeliveryView | 'open' | 'all'): Prisma.ShipmentLegWhereInput {
  switch (scope) {
    case 'available':
      return { courierStatus: 'ASSIGNED', acceptedAt: null, ...NOT_STALE_TERMINAL };
    case 'assigned':
      return {
        OR: [{ courierStatus: 'ASSIGNED', acceptedAt: { not: null } }, { courierStatus: 'DRIVER_ACCEPTED' }],
        ...NOT_STALE_TERMINAL,
      };
    case 'active':
      // MDF-1074: this had drifted from deliveryScope('active') below, which
      // already includes EXCEPTION (MDF-927) — this one did not. The result
      // was dishonest in exactly the owner's complaint's shape: counts()
      // (grouped over DRIVER_OPEN_STATUSES, which has always included
      // EXCEPTION) told a driver they had one active job, while tapping the
      // Active tab — this filter — returned no rows for it at all. Not a
      // cosmetic mismatch: DRIVER_VIEW_STATUSES.active in driver-queue.ts
      // already names EXCEPTION as belonging here; this filter just never
      // matched what that shared mapping already said.
      return { courierStatus: { in: ['PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING', 'EXCEPTION'] as never }, ...NOT_STALE_TERMINAL };
    case 'completed':
      return { courierStatus: 'DELIVERED' };
    case 'open':
      return { courierStatus: { in: OPEN as never }, ...NOT_STALE_TERMINAL };
    default:
      return { courierStatus: { not: null } };
  }
}
