/**
 * Order history and delivery tracking: types for what the EXISTING customer
 * endpoints return (GET /orders, GET /orders/:id, GET /deliveries/:id — the
 * same ones the web app calls) and thin wrappers over them.
 *
 * NOTHING HERE DECIDES WHAT AN ORDER OR DELIVERY IS DOING. The status, the
 * delivery's `statusLabel` and its pre-dispatch `stageLabel`, the timeline and
 * every amount are the API's. The helpers only choose which API-supplied text
 * to show and format it for reading; none maps one status to another, derives a
 * stage, or adds up money.
 */
import { deliveryStatusDisplay } from '@bmpl/shared';
import { isNotCustomerError } from './cart';
import type { ApiClient } from './http';

export interface OrderListItem {
  id: string;
  orderNumber: string;
  status: string;
  currency: string;
  itemCount: number;
  totalMinor: number;
  placedAt: string;
  vendorCount: number;
  vendors: string[];
}

export interface OrderLine {
  productTitle: string;
  variantTitle: string | null;
  unitPriceMinor: number;
  quantity: number;
  subtotalMinor: number;
  currency: string;
  imageUrl: string | null;
}

export interface DeliveryInfo {
  id?: string;
  status: string;
  stage?: string | null;
  stageLabel?: string | null;
  feeMinor: number;
  freeApplied: boolean;
  estimate: { minHours: number | null; maxHours: number | null; label: string | null } | null;
  instructions: string | null;
}

export interface VendorOrderView {
  id: string;
  orderNumber: string;
  status: string;
  deliveryMethod: 'PICKUP' | 'DELIVERY';
  customerNotes: string | null;
  currency: string;
  itemCount: number;
  subtotalMinor: number;
  vendor: { businessName: string; slug: string };
  items: OrderLine[];
  delivery?: DeliveryInfo | null;
}

export interface OrderAddress {
  fullName: string;
  phone: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string;
  district: string;
  country: string;
  landmark: string | null;
}

export interface OrderView {
  id: string;
  orderNumber: string;
  status: string;
  currency: string;
  itemCount: number;
  subtotalMinor: number;
  deliveryFeeMinor: number;
  totalMinor: number;
  placedAt: string;
  /** True when POST /checkout recognised its idempotency key and returned the ORIGINAL order. */
  replayed?: boolean;
  deliveryAddress: OrderAddress | null;
  vendorOrders: VendorOrderView[];
}

export interface DeliveryTimelineEvent {
  event: string;
  toStatus: string;
  actorRole: string | null;
  note: string | null;
  createdAt: string;
}

/** GET /deliveries/:id (customer view). */
export interface DeliveryDetail {
  id: string;
  status: string;
  /** The API's own words for `status`. */
  statusLabel: string;
  /** Pre-dispatch stage and its words, when the API names one. */
  stage?: string | null;
  stageLabel?: string | null;
  driver: { displayName: string; ratingAverage: number | null; completedDeliveries: number | null } | null;
  vehicle: { type: string | null; make: string | null; model: string | null; color: string | null; licencePlate: string | null } | null;
  estimate: { minHours: number | null; maxHours: number | null; label: string | null } | null;
  timeline: DeliveryTimelineEvent[];
}

/** GET /orders/vendor-orders/:id/pickup-pin. The code is present only while the vendor-order is READY_FOR_PICKUP. */
export interface PickupPinView {
  vendorOrderId: string;
  status: string;
  pickupPin: string | null;
  pickedUpAt: string | null;
}

/** GET /deliveries/:id/pin. */
export interface DeliveryPinView {
  deliveryPin: string;
  verificationStatus: string;
  status: string;
}

export function ordersApi(api: Pick<ApiClient, 'get' | 'post'>) {
  return {
    list: () => api.get<OrderListItem[]>('/orders'),
    get: (id: string) => api.get<OrderView>(`/orders/${encodeURIComponent(id)}`),
    delivery: (id: string) => api.get<DeliveryDetail>(`/deliveries/${encodeURIComponent(id)}`),
    deliveryPin: (id: string) => api.get<DeliveryPinView>(`/deliveries/${encodeURIComponent(id)}/pin`),
    pickupPin: (vendorOrderId: string) => api.get<PickupPinView>(`/orders/vendor-orders/${encodeURIComponent(vendorOrderId)}/pickup-pin`),
    cancel: (id: string) => api.post<OrderView>(`/orders/${encodeURIComponent(id)}/cancel`, {}),
  };
}

export const isNoOrders = (list: readonly unknown[]): boolean => list.length === 0;

/** An enum value in reading form ("READY_FOR_PICKUP" -> "Ready for pickup"). Wording only; no mapping. */
export function statusText(status: string): string {
  const s = status.replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The headline for a delivery: which API-supplied text wins is decided by
 * deliveryStatusDisplay in @bmpl/shared — the same function the web tracker
 * uses — so the two apps cannot choose different labels. The phone never works
 * out which party the delivery is waiting on.
 */
export function deliveryHeadline(d: Pick<DeliveryDetail, 'status' | 'stage' | 'stageLabel' | 'statusLabel'>): string {
  const display = deliveryStatusDisplay(d);
  return display.kind === 'stage' ? display.label : d.statusLabel;
}

/** Short delivery line on the order screen, where only the raw status is sent (same rule). */
export function deliveryInlineText(d: Pick<DeliveryInfo, 'status' | 'stage' | 'stageLabel'>): string {
  const display = deliveryStatusDisplay(d);
  return display.kind === 'stage' ? display.label : statusText(display.status);
}

/** The API's recorded history, newest first (a sort, not a derivation). */
export function timelineNewestFirst(t: readonly DeliveryTimelineEvent[]): DeliveryTimelineEvent[] {
  return [...t].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export function estimateText(e: DeliveryInfo['estimate']): string | null {
  if (!e) return null;
  if (e.label) return e.label;
  if (e.minHours != null && e.maxHours != null) return `${e.minHours}–${e.maxHours} h`;
  return null;
}


/** The words for an orders failure that has a known cause: a non-customer is told so. Null = use the default. */
export const ordersErrorMessage = (e: unknown): string | null =>
  isNotCustomerError(e) ? 'A customer account is required to see orders.' : null;
