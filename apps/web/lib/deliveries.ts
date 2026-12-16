import { DRIVER_OPEN_STATUSES, isTerminalDeliveryStatus, type DeliveryStatus } from '@bmpl/shared';
import { api } from './api';
import type { Address, DeliveryEstimate, OrderItemView } from './orders';

/** Driver info surfaced to customers/vendors — display name only, never phone,
 *  legal name, or documents. */
export interface DeliveryDriver {
  displayName: string;
  ratingAverage: number | null;
  completedDeliveries: number | null;
  initials: string;
  /** Approved profile picture — lets the customer check who is at the door. */
  avatarUrl: string | null;
}

export interface DeliveryVehicle {
  type: string | null;
  make: string | null;
  model: string | null;
  color: string | null;
  licencePlate: string | null;
  /** Optional: only shipping legs currently return this (BMPL-180), and only
   *  once the vehicle itself has cleared admin review. */
  photoUrl?: string | null;
}

export interface DeliveryTimelineEvent {
  event: string;
  toStatus: string;
  actorRole: string | null;
  note: string | null;
  createdAt: string;
}

/** GET /deliveries/:id */
export interface CustomerDeliveryDetail {
  id: string;
  status: string;
  statusLabel: string;
  /** Pre-dispatch stage (BMPL-128), when the endpoint provides it. The tracker
   *  prefers the stage sentence over statusLabel so the customer never reads
   *  "Awaiting driver" while the store is still packing. */
  stage?: string | null;
  stageLabel?: string | null;
  driver: DeliveryDriver | null;
  vehicle: DeliveryVehicle | null;
  estimate: DeliveryEstimate | null;
  timeline: DeliveryTimelineEvent[];
  recipientName: string | null;
  deliveryAddress: Address | null;
  items: OrderItemView[];
  podPhotoUrls: string[];
}

/** GET /deliveries/:id/pin */
export interface DeliveryPin {
  /**
   * MDF-1806: null for the whole pre-dispatch window, and this field was
   * typed `string`. `OrderDelivery.deliveryPin` is nullable and is written
   * only when an assignment is made — admin assign/reassign, or a driver
   * claiming the job — so a delivery nobody holds yet has no code to reveal
   * and this endpoint returns null. Same shape, and the same reason, as
   * `PickupPinView.pickupPin` in lib/orders.ts. Callers must handle null
   * rather than render it: a reveal control that sets its state straight
   * from this shows the customer nothing at all.
   */
  deliveryPin: string | null;
  verificationStatus: string;
  status: string;
}

/** GET /deliveries/:id/proof and GET /vendor/deliveries/:id/proof */
export interface DeliveryProof {
  recipientName: string | null;
  deliveredAt: string | null;
  podPhotoUrls: string[];
}

/** GET /vendor/deliveries/:id */
export interface VendorDeliveryDetail {
  id?: string;
  status: string;
  statusLabel: string;
  driver: DeliveryDriver | null;
  vehicle: DeliveryVehicle | null;
  timeline: DeliveryTimelineEvent[];
  pickupVerificationStatus: string | null;
  deliveryVerificationStatus: string | null;
  podPhotoUrls: string[];
  deliveryAddress: Address | null;
  items: OrderItemView[];
}

/** GET /vendor/deliveries/:id/pickup-pin */
export interface VendorPickupPin {
  /** MDF-1806: nullable for the same reason as `DeliveryPin.deliveryPin`
   *  above — `OrderDelivery.pickupPin` is written with the assignment, so it
   *  is null until a driver holds the job. */
  pickupPin: string | null;
  verificationStatus: string;
  status: string;
}

/** GET /vendor/deliveries?scope=active */
export interface VendorDeliveryListItem {
  id: string;
  status: string;
  statusLabel: string;
  orderNumber: string;
  vendorOrderNumber: string;
  itemCount: number;
  driver: DeliveryDriver | null;
  pickupConfirmed: boolean;
  feeMinor: number;
  createdAt: string;
}

export const deliveriesApi = {
  // customer
  get: (id: string) => api.get<CustomerDeliveryDetail>(`/deliveries/${id}`),
  pin: (id: string) => api.get<DeliveryPin>(`/deliveries/${id}/pin`),
  proof: (id: string) => api.get<DeliveryProof>(`/deliveries/${id}/proof`),
  // vendor
  vendorGet: (id: string) => api.get<VendorDeliveryDetail>(`/vendor/deliveries/${id}`),
  vendorList: (scope: 'active' | 'all' = 'active') =>
    api.get<VendorDeliveryListItem[]>(`/vendor/deliveries?scope=${scope}`),
  vendorPickupPin: (id: string) => api.get<VendorPickupPin>(`/vendor/deliveries/${id}/pickup-pin`),
  vendorProof: (id: string) => api.get<DeliveryProof>(`/vendor/deliveries/${id}/proof`),
};

/** Canonical customer-facing delivery journey. Used to render a resilient
 *  stepper — steps not matching the live status simply stay un-highlighted. */
export const DELIVERY_STEPS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'AWAITING_DRIVER', label: 'Awaiting driver' },
  { key: 'ASSIGNED', label: 'Assigned' },
  { key: 'ACCEPTED', label: 'Accepted' },
  { key: 'PICKED_UP', label: 'Picked up' },
  { key: 'ON_THE_WAY', label: 'On the way' },
  { key: 'ARRIVING', label: 'Arriving' },
  { key: 'DELIVERED', label: 'Delivered' },
];

export function isDelivered(status: string): boolean {
  return status === 'DELIVERED';
}

/**
 * MDF-1809: is a driver holding this delivery right now, so that the PIN
 * stored on the row is the CURRENT assignment's and can still be used?
 *
 * Deliberately a positive allow-list, re-using `DRIVER_OPEN_STATUSES` from
 * `@bmpl/shared` — "every status that puts a delivery on a driver's plate
 * right now" — rather than a second hand-written status list, and rather than
 * a negative check. apps/api/CLAUDE.md §6: a negative check ("not delivered")
 * reads TRUE again once a lifecycle reaches a terminal state, because nothing
 * is in progress there either. That is exactly how a cancelled delivery kept
 * offering a code: CANCELLED is not DELIVERED, so `!isDelivered` let it
 * through. A terminal status was never a member of this list to begin with,
 * so it cannot make that mistake.
 *
 * It also subsumes the pre-dispatch gate added in MDF-1806: PENDING_ASSIGNMENT
 * and DRIVER_DECLINED are both absent from the list, which is the same answer
 * the `driver`-field check gave, from the single source the API already uses.
 */
export function hasLiveDeliveryAssignment(status: string): boolean {
  return (DRIVER_OPEN_STATUSES as readonly string[]).includes(status);
}

/**
 * MDF-1809: is this delivery over, one way or the other? DELIVERED or
 * CANCELLED — `isTerminalDeliveryStatus` from `@bmpl/shared`, the same list
 * the API's own write guards use, not a second copy of it.
 *
 * The code reveal asks TWO questions, and collapsing them into one is what
 * produced both defects in this area. "Is there a code right now?"
 * (`hasLiveDeliveryAssignment`) decides button-or-explanation. "Will there
 * ever be one?" (this) decides whether to say anything at all: on a finished
 * delivery the honest answer is silence, because "your code appears once a
 * driver is assigned" would be a promise nothing can keep.
 */
export function isFinishedDelivery(status: string): boolean {
  return isTerminalDeliveryStatus(status as DeliveryStatus);
}
