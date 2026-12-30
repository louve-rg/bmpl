import { z } from 'zod';

/**
 * Dispatch & Delivery Execution (Phase 4 · M15) request schemas. All dispatch
 * mutations are Zod-validated at the controller boundary; ownership / role /
 * permission / state-machine checks happen in the services.
 */

const cuid = z.string().cuid2().or(z.string().cuid());
const storageKey = z.string().trim().min(1).max(512);
const reason = z.string().trim().min(1, 'A reason is required.').max(500);

/** A pickup / delivery verification PIN (numeric; leading zeros preserved). */
const pin = z
  .string()
  .trim()
  .regex(/^\d{4,8}$/, 'Enter the numeric code.');

/** Admin assigns an eligible driver (+ one of their approved vehicles) to a delivery. */
export const assignDeliverySchema = z.object({
  driverProfileId: cuid,
  vehicleId: cuid,
});
export type AssignDeliveryInput = z.infer<typeof assignDeliverySchema>;

/** Admin reassigns to a different driver; a reason is mandatory (preserves history). */
export const reassignDeliverySchema = z.object({
  driverProfileId: cuid,
  vehicleId: cuid,
  reason,
});
export type ReassignDeliveryInput = z.infer<typeof reassignDeliverySchema>;

/**
 * Admin cancels an assignment — legal before pickup, or from EXCEPTION
 * (MDF-927: a reported, unresolved post-pickup problem). Reason mandatory.
 */
export const cancelDeliverySchema = z.object({ reason });
export type CancelDeliveryInput = z.infer<typeof cancelDeliverySchema>;

/** Driver declines an assignment; a reason is mandatory. */
export const declineJobSchema = z.object({ reason });
export type DeclineJobInput = z.infer<typeof declineJobSchema>;

/**
 * Admin clears a locked pickup or delivery verification PIN (reached
 * DELIVERY_PIN_MAX_ATTEMPTS wrong attempts — packages/shared/src/dispatch.ts)
 * by setting it to VerificationStatus.OVERRIDDEN. Does not re-attempt the
 * PIN and does not itself move the delivery's lifecycle status; it only
 * clears the lock the driver's own next confirm step is waiting on. Reason
 * mandatory — this is a security-relevant override, same standing as
 * cancelDeliverySchema/reassignDeliverySchema above.
 */
export const overrideDeliveryPinSchema = z.object({
  kind: z.enum(['pickup', 'delivery']),
  reason,
});
export type OverrideDeliveryPinInput = z.infer<typeof overrideDeliveryPinSchema>;

/**
 * Driver reports that a job they already hold (PICKUP_CONFIRMED, IN_TRANSIT
 * or ARRIVING) could not be completed — recipient unreachable, wrong
 * address, unsafe handoff, or similar (MDF-927). Reason mandatory; this is
 * the driver's own account, not a staff-entered one.
 */
export const reportDeliveryExceptionSchema = z.object({ reason });
export type ReportDeliveryExceptionInput = z.infer<typeof reportDeliveryExceptionSchema>;

/** Driver confirms pickup by submitting the vendor-held pickup PIN. Also reused by
 *  vendor pickup-collection confirmation (M18.1). */
export const confirmPickupSchema = z.object({ pin });
export type ConfirmPickupInput = z.infer<typeof confirmPickupSchema>;

/** Admin override for pickup collection (M18.1) — requires a reason, no PIN. */
export const pickupOverrideSchema = z.object({ reason });
export type PickupOverrideInput = z.infer<typeof pickupOverrideSchema>;

/** Driver completes delivery: recipient PIN + recipient name (+ optional notes/POD). */
export const confirmDeliverySchema = z.object({
  pin,
  recipientName: z.string().trim().min(1, 'Recipient name is required.').max(160),
  notes: z.string().trim().max(1000).optional(),
  podPhotoKeys: z.array(storageKey).max(6).optional(),
});
export type ConfirmDeliveryInput = z.infer<typeof confirmDeliverySchema>;

/** Attach proof-of-delivery photo keys (uploaded via presign) before completion. */
export const podConfirmSchema = z.object({
  photoKeys: z.array(storageKey).min(1).max(6),
});
export type PodConfirmInput = z.infer<typeof podConfirmSchema>;

/**
 * A driver's own ordering of their delivery queue.
 *
 * Ids only, in the order the driver wants to work them. The bound matches the
 * queue read's `take: 50`, and duplicates are rejected here rather than in the
 * service: the same delivery listed twice would write two positions for one row
 * and leave the final order dependent on statement ordering.
 */
export const reorderDriverQueueSchema = z.object({
  deliveryIds: z
    .array(cuid)
    .min(1, 'Nothing to reorder.')
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length, 'A delivery cannot appear twice in the queue.'),
});
export type ReorderDriverQueueInput = z.infer<typeof reorderDriverQueueSchema>;
