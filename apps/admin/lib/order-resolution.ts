import { releaseReservationsSchema } from '@bmpl/validation';

/**
 * Admin order resolution (WS6): the shape GET /admin/orders/:id returns for
 * what a stuck order holds and which resolutions the SERVER will accept. The
 * screen never re-derives the post-collection rule — it shows `resolution`.
 */
export interface OrderHold {
  id: string;
  status: string;
  amountMinor: number;
  authorizedAt: string | null;
  releasedAt: string | null;
}
export interface OrderPayment {
  id: string;
  paymentNumber: string;
  status: string;
  amountMinor: number;
  holds: OrderHold[];
}
export interface OrderResolutionState {
  canCancel: boolean;
  cannotCancelReason: string | null;
  canRelease: boolean;
  cannotReleaseReason: string | null;
}

export const REASON_MIN = 4;
export const REASON_MAX = 500;

/**
 * Client-side mirror of the API's reason rule, taken from the shared schema
 * (releaseReservationsSchema; adminCancelOrderSchema is the identical rule) so
 * the form and the server cannot disagree. Returns an error message or null.
 */
export function reasonError(reason: string): string | null {
  const r = releaseReservationsSchema.safeParse({ reason });
  if (r.success) return null;
  return reason.trim().length > REASON_MAX ? `Keep the reason under ${REASON_MAX} characters.` : `Say why, in at least ${REASON_MIN} characters.`;
}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

/** What happens to the customer's money, from the holds actually on record. */
export function moneyEffect(payment: OrderPayment | null | undefined): string {
  const live = (payment?.holds ?? []).filter((h) => h.status === 'HELD' || h.status === 'AUTHORIZED');
  if (!payment || live.length === 0) return 'No money is currently held for this order, so none moves.';
  const authorized = live.filter((h) => h.status === 'AUTHORIZED').reduce((n, h) => n + h.amountMinor, 0);
  if (authorized > 0) return `${money(authorized)} held in escrow returns to the customer's wallet. The payment is cancelled.`;
  return "The customer's wallet hold is released and the payment is cancelled. No money has moved yet, so none moves back.";
}
