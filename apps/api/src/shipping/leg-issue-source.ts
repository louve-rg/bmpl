import { DELIVERY_PIN_MAX_ATTEMPTS, needsFirstMile, type ShippingService } from '@bmpl/shared';
import type { LegKind, LegStatus, VerificationStatus } from '@bmpl/database';
import type { PrismaService } from '../prisma/prisma.service';

interface IssueLeg {
  id: string;
  kind: LegKind;
  status: LegStatus;
  assignedDriverProfileId: string | null;
  pickupVerificationStatus: VerificationStatus;
  pickupPinGrandfathered: boolean;
  pickupPinAttempts: number;
  handoffPinAttempts: number;
}

export function requiresPickupPin(leg: IssueLeg, service: ShippingService): boolean {
  return (
    (leg.kind === 'FIRST_MILE' || leg.kind === 'DIRECT') &&
    needsFirstMile(service) &&
    leg.pickupVerificationStatus === 'PENDING' &&
    !leg.pickupPinGrandfathered
  );
}

/** Which of the leg's codes has run out of tries, read from the counters. */
export function legLockedCode(leg: IssueLeg, service: ShippingService): 'PICKUP' | 'HANDOFF' | null {
  if (leg.status === 'COMPLETED' || leg.status === 'CANCELLED') return null;
  if (requiresPickupPin(leg, service) && leg.pickupPinAttempts >= DELIVERY_PIN_MAX_ATTEMPTS) return 'PICKUP';
  return leg.handoffPinAttempts >= DELIVERY_PIN_MAX_ATTEMPTS ? 'HANDOFF' : null;
}

/** SHIP-D13-API: WHO stopped a leg, never why — the reason is free text. */
export async function legIssueSource(prisma: PrismaService, leg: IssueLeg, service: ShippingService) {
  if (legLockedCode(leg, service)) return 'CODE_LOCK' as const;
  if (leg.status !== 'EXCEPTION') return null;
  const flag = await prisma.auditLog.findFirst({
    where: { action: 'SHIPMENT_LEG_EXCEPTION', newValue: { path: ['legId'], equals: leg.id } },
    orderBy: { createdAt: 'desc' },
    select: { actor: { select: { driverProfile: { select: { id: true } } } } },
  });
  const byThisDriver = !!leg.assignedDriverProfileId && flag?.actor?.driverProfile?.id === leg.assignedDriverProfileId;
  return byThisDriver ? ('DRIVER_REPORT' as const) : ('STAFF_HOLD' as const);
}
