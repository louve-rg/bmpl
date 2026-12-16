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

/** The forward steps a driver takes on the phone, in order. Which one is open comes from @bmpl/shared's `canPerform`. */
export type DeliveryStepAction = 'CONFIRM_PICKUP' | 'IN_TRANSIT' | 'ARRIVING';

export interface DeliveryStep {
  action: DeliveryStepAction;
  /** Path after `/driver/jobs/:id/`. */
  path: 'confirm-pickup' | 'in-transit' | 'arriving';
  label: string;
  /** Pickup is confirmed with the code the vendor gives at hand-off. */
  needsPin: boolean;
}

const STEPS: DeliveryStep[] = [
  { action: 'CONFIRM_PICKUP', path: 'confirm-pickup', label: 'Confirm pickup', needsPin: true },
  { action: 'IN_TRANSIT', path: 'in-transit', label: 'Start delivery (on the way)', needsPin: false },
  { action: 'ARRIVING', path: 'arriving', label: 'Mark arriving', needsPin: false },
];

/** The one step open for this status, or null (before accepting, at the door, or finished). */
export const nextDeliveryStep = (j: Pick<DeliveryJob, 'status'>): DeliveryStep | null =>
  STEPS.find((s) => canPerform(s.action, j.status as DeliveryStatus)) ?? null;

/** The pickup code field is checked only for being empty; its format is the server's (packages/validation). */
export const checkPickupPin = (pin: string): string | null => (pin.trim() ? null : 'Enter the pickup code.');

/** Completing a delivery: open only at the door (ARRIVING), by the same table the API enforces. */
export const canCompleteDelivery = (j: Pick<DeliveryJob, 'status'>): boolean => canPerform('DELIVER', j.status as DeliveryStatus);

/** At most this many proof photos per delivery (the API's limit, packages/validation confirmDeliverySchema). */
export const MAX_POD_PHOTOS = 6;

/** Empty-field checks only: the code's format and attempt limit are the server's. */
export function checkCompletion(pin: string, recipientName: string): string | null {
  if (!pin.trim()) return 'Enter the delivery code the recipient gives you.';
  if (!recipientName.trim()) return 'Enter who received the delivery.';
  return null;
}

/** The body of POST /driver/jobs/:id/confirm-delivery. Empty notes and no photos are left out, as the website does. */
export function completionBody(pin: string, recipientName: string, notes: string, photoKeys: string[]) {
  return {
    pin: pin.trim(),
    recipientName: recipientName.trim(),
    notes: notes.trim() || undefined,
    podPhotoKeys: photoKeys.length > 0 ? photoKeys : undefined,
  };
}

/**
 * Reporting a problem: open once the driver holds the goods (picked up, on the way, arriving), by the table the API
 * enforces. It applies to marketplace deliveries only (`entity` 'DELIVERY'), never to shipment legs.
 */
export const canReportProblem = (j: Pick<DeliveryJob, 'status'>): boolean => canPerform('RAISE_EXCEPTION', j.status as DeliveryStatus, 'DELIVERY');

/** Empty check only; the length limit is the server's (packages/validation). */
export const checkProblem = (reason: string): string | null => (reason.trim() ? null : 'Say what went wrong.');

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
