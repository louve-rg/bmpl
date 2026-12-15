import { nextOpenWindow, resolveHoursStatus, type HoursException, type WeeklyOpeningHours } from '@bmpl/shared';
import type { PrismaService } from '../prisma/prisma.service';
import type { HubHoursStatusOut } from './logistics-network.service';

export type { HubHoursStatusOut };

/**
 * MDF-1776 item 2: the SAME batched resolution `LogisticsNetworkService.
 * hubHoursStatusBatch` composes, pulled out as a plain function (not
 * `@Injectable`, not exported from `ShippingModule`) so a dispatch-side
 * consumer (`DriverJobFeedService`, the `/driver/jobs` list and queue — a
 * separate serializer from `ShipmentDriverService`, which already has this
 * fix) can call it without `DispatchModule` importing `ShippingModule`.
 * `ShippingModule` already imports `DispatchModule`
 * (`shipping.module.ts`) — the other direction would be circular, exactly
 * the wall `UnclaimedJobsService`'s own header comment describes for why it
 * reads `shipmentLeg` via Prisma directly instead of injecting
 * `ShipmentService`.
 *
 * Never a second RESOLUTION: this composes the identical pure resolvers
 * (`resolveHoursStatus`, `nextOpenWindow`) from `packages/shared` that
 * `LogisticsNetworkService.resolveHoursOut` itself composes — only the
 * NestJS-provider assembly around them is duplicated here, because the
 * module graph leaves no other way to share that one class between these
 * two call sites.
 */
export async function hubHoursStatusBatch(
  prisma: Pick<PrismaService, 'hubOpeningDay' | 'hubHoursException'>,
  hubIds: readonly string[],
  at: Date = new Date(),
): Promise<Map<string, HubHoursStatusOut>> {
  const out = new Map<string, HubHoursStatusOut>();
  const ids = [...new Set(hubIds)];
  if (!ids.length) return out;
  const [days, exceptions] = await Promise.all([
    prisma.hubOpeningDay.findMany({ where: { hubId: { in: ids } } }),
    prisma.hubHoursException.findMany({ where: { hubId: { in: ids } } }),
  ]);
  for (const id of ids) {
    const weeklyPattern: WeeklyOpeningHours[] = days
      .filter((d) => d.hubId === id)
      .map((d) => ({ dayOfWeek: d.dayOfWeek, openTime: d.openTime, closeTime: d.closeTime, isClosed: d.isClosed }));
    const hoursExceptions: HoursException[] = exceptions
      .filter((e) => e.hubId === id)
      .map((e) => ({ date: e.date, status: e.status as HoursException['status'], openTime: e.openTime, closeTime: e.closeTime, reason: e.reason }));
    const resolution = resolveHoursStatus(at, weeklyPattern, hoursExceptions);
    const next = resolution.isOpen ? null : nextOpenWindow(at, weeklyPattern, hoursExceptions);
    out.set(id, {
      hubId: id,
      at: at.toISOString(),
      configured: weeklyPattern.length > 0 || hoursExceptions.length > 0,
      isOpen: resolution.isOpen,
      openTime: resolution.openTime,
      closeTime: resolution.closeTime,
      isException: resolution.isException,
      reason: resolution.reason,
      nextOpen: next ? { date: next.date.toISOString().slice(0, 10), openTime: next.openTime, closeTime: next.closeTime } : null,
    });
  }
  return out;
}
