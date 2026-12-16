/**
 * A MARKETPLACE delivery as a driver sees it (GET /driver/jobs/:id). Pure: no
 * React Native, no network. Which action is allowed in which status is
 * @bmpl/shared's `canPerform` (the table the API enforces), never restated here;
 * what is shown is exactly what the API returned for this audience: the customer's
 * street address, name, phone, pin and instructions arrive only once the driver
 * has accepted, and nothing here fills in what is missing.
 */
import { canPerform, type DeliveryStatus } from '@bmpl/shared';
import { isLegSummary, type JobSummary } from './driver-legs';

export interface DeliveryAddress {
  fullName?: string | null;
  phone?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  district?: string | null;
}

export interface DeliveryPickup {
  label?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  district?: string | null;
  navigationUrl?: string | null;
  pickupInstructions?: string | null;
}

/** The fields of GET /driver/jobs/:id the phone shows. */
export interface DeliveryJob {
  id: string;
  status: string;
  statusLabel: string;
  orderNumber: string;
  vendor: { businessName: string };
  feeMinor: number;
  currency: string | null;
  isTest?: boolean;
  deliveryAddress: DeliveryAddress | null;
  addressUnlocked?: boolean;
  navigationUrl?: string | null;
  deliveryInstructions?: string | null;
  pickupLocation: DeliveryPickup | null;
  items: Array<{ productTitle: string; variantTitle?: string | null; quantity: number }>;
  requiresPickupPin?: boolean;
  requiresDeliveryPin?: boolean;
}

/** A marketplace delivery on this driver's own plate (an unclaimed one carries `claim` and stays on the website). */
export const isOwnMarketplaceSummary = (j: JobSummary): boolean => j.kind === 'MARKETPLACE' && !j.claim;

/** What the driver's list shows: shipment work and their own marketplace deliveries. Unclaimed work stays on the website. */
export const isShownSummary = (j: JobSummary): boolean => isLegSummary(j) || isOwnMarketplaceSummary(j);

export const canAcceptDelivery = (j: Pick<DeliveryJob, 'status'>): boolean => canPerform('ACCEPT', j.status as DeliveryStatus);
export const canDeclineDelivery = (j: Pick<DeliveryJob, 'status'>): boolean => canPerform('DECLINE', j.status as DeliveryStatus);

/** The steps after accepting are not on the phone yet; say so rather than leave a driver at a dead end. */
export const laterStepsOnWebOnly = (j: Pick<DeliveryJob, 'status'>): boolean =>
  ['DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING'].includes(j.status);

/**
 * What the screen may show of the customer's end. The API sends area only before the driver
 * accepts and the full address, pin and instructions after; that asymmetry is a privacy boundary.
 * Defence in depth: this reads `addressUnlocked` as well as trusting the payload, so a precise
 * location is shown only when the API says this driver has accepted (anything else, including a
 * missing flag, gets the area only).
 */
export function customerEnd(j: DeliveryJob): { place: DeliveryAddress | null; unlocked: boolean } {
  const a = j.deliveryAddress;
  if (j.addressUnlocked === true) return { place: a, unlocked: true };
  return { place: a ? { city: a.city, district: a.district } : null, unlocked: false };
}

/** Non-empty address parts, in reading order, as the API gave them. */
export const addressParts = (a: DeliveryAddress | DeliveryPickup | null | undefined): string[] =>
  a ? [a.addressLine1, a.addressLine2, a.city, a.district?.replace(/_/g, ' ')].filter((p): p is string => !!p && p.trim().length > 0) : [];
