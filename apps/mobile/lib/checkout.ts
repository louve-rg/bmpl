/**
 * Marketplace checkout on the phone: the SAME journey and request web's
 * apps/web/app/checkout/page.tsx runs, over the same endpoints. Nothing here
 * prices anything: every amount shown is from GET /cart, the delivery quote or the
 * order the server returns. No fees, tax or minimum are computed or invented.
 *
 *   POST /checkout/delivery-quote  { district, vendors: [{ vendorProfileId, deliveryMethod }] }
 *   POST /checkout                 full body + `idempotency-key` header -> OrderView
 *   GET  /wallet                   what the wallet holds (gates the pay-with-wallet path)
 */
import { DISTRICT_LABELS, UNLOCATABLE_ADDRESS_MESSAGE, type District } from '@bmpl/shared';
import { ApiError, type ApiClient } from './http';
import type { CartView } from './cart';
import { currencyMark, formatPrice } from './marketplace';
import type { OrderView } from './orders';
import { fingerprint, type createAttemptKeys } from './attempt-key';

export type Method = 'PICKUP' | 'DELIVERY';

export interface QuoteVendor {
  vendorProfileId: string;
  businessName: string;
  deliveryMethod: Method;
  deliverable: boolean;
  reason: string | null;
  feeMinor: number;
  freeApplied: boolean;
  estimate: { minHours: number; maxHours: number; label: string | null } | null;
  minimumOrderMinor: number | null;
}
export interface QuoteResponse {
  district: string;
  vendors: QuoteVendor[];
  subtotalMinor: number;
  deliveryFeeMinor: number;
  totalMinor: number;
}
export interface WalletSummary {
  currency: string;
  availableMinor: number;
  onHoldMinor: number;
  totalMinor: number;
  status: 'ACTIVE' | 'LOCKED' | 'SUSPENDED';
  exists: boolean;
}

/** What the person types for a delivery address. Typed only: the phone has no map or saved addresses. */
export interface AddressForm {
  fullName: string;
  phone: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  district: District;
}
export const emptyAddress = (): AddressForm => ({ fullName: '', phone: '', addressLine1: '', addressLine2: '', city: '', district: 'BELIZE' });

export interface VendorChoices {
  methods: Record<string, Method>;
  notes: Record<string, string>;
  instructions: Record<string, string>;
}

export interface CheckoutRequest {
  vendors: { vendorProfileId: string; deliveryMethod: Method; customerNotes?: string; deliveryInstructions?: string }[];
  deliveryAddress?: {
    fullName: string;
    phone?: string;
    addressLine1?: string;
    addressLine2?: string;
    city: string;
    district: District;
  };
  payWithWallet: boolean;
}

export function checkoutApi(api: Pick<ApiClient, 'get' | 'post'>) {
  return {
    wallet: () => api.get<WalletSummary>('/wallet'),
    quote: (district: string, vendors: { vendorProfileId: string; deliveryMethod: Method }[]) =>
      api.post<QuoteResponse>('/checkout/delivery-quote', { district, vendors }),
    place: (request: CheckoutRequest, key: string) => api.post<OrderView>('/checkout', request, { 'idempotency-key': key }),
  };
}

export const anyDelivery = (cart: CartView, methods: Record<string, Method>): boolean =>
  cart.vendors.some((v) => methods[v.vendorProfileId] === 'DELIVERY');

/**
 * The request body, as web builds it. Empty optional fields are OMITTED, not sent as
 * empty strings: an empty string would be stored as an address nobody wrote, and a
 * driver would read it as one. The address is sent ONLY when some vendor is DELIVERY.
 */
export function buildCheckoutRequest(cart: CartView, c: VendorChoices, address: AddressForm, payWithWallet: boolean): CheckoutRequest {
  const delivering = anyDelivery(cart, c.methods);
  return {
    vendors: cart.vendors.map((v) => {
      const method = c.methods[v.vendorProfileId] ?? 'PICKUP';
      return {
        vendorProfileId: v.vendorProfileId,
        deliveryMethod: method,
        customerNotes: c.notes[v.vendorProfileId]?.trim() || undefined,
        deliveryInstructions: method === 'DELIVERY' ? c.instructions[v.vendorProfileId]?.trim() || undefined : undefined,
      };
    }),
    deliveryAddress: delivering
      ? {
          fullName: address.fullName.trim(),
          phone: address.phone.trim() || undefined,
          addressLine1: address.addressLine1.trim() || undefined,
          addressLine2: address.addressLine2.trim() || undefined,
          city: address.city.trim(),
          district: address.district,
        }
      : undefined,
    payWithWallet,
  };
}

/** What is missing from a delivery address, in words; null when complete. Same rule and wording as web's addressGap (no pin on the phone, so a street is required). */
export function addressProblem(a: AddressForm): string | null {
  if (!a.fullName.trim()) return 'Add the name of whoever is receiving this.';
  if (!a.phone.trim()) return 'Add a phone number for whoever is receiving this.';
  if (!a.district) return 'Choose the district.';
  if (!a.city.trim()) return 'Add the city, town or village.';
  if (!a.addressLine1.trim()) return UNLOCATABLE_ADDRESS_MESSAGE;
  return null;
}

/** Shown when the request never got a usable answer: the order may or may not exist. Never guess, never auto-resubmit. */
export const CONNECTION_LOST_MESSAGE =
  'We lost the connection before we could confirm this order. Please do not submit again — check My Orders to see whether it already went through, or contact us if you are not sure.';

export const isNetworkFailure = (e: unknown): boolean => !(e instanceof ApiError) || e.kind === 'network';

/** The words for a failed place-order: the server's reason, or the honest "we do not know". */
export function placeErrorText(e: unknown): string {
  if (isNetworkFailure(e)) return CONNECTION_LOST_MESSAGE;
  return e instanceof Error && e.message ? e.message : 'Checkout failed. Please review your cart and try again.';
}

/**
 * What identifies this attempt: the request body AND what is being bought (vendor,
 * product, variant, quantity per cart line). DELIBERATE DIVERGENCE FROM WEB, whose
 * fingerprint is the body alone. The body names no items, so on a phone, where a stored
 * key can outlive the process, a later order with the same stores, method, address and
 * pay path but DIFFERENT items would reuse an unconfirmed attempt's key; the server would
 * replay the OLD order (no second charge) and the new items would stay in the cart while
 * the person is shown the wrong order. On web the tab dying bounds that; on a phone
 * nothing does, so the items are part of the identity. Do not "fix" this back into line
 * with web.
 */
export function attemptFingerprint(request: CheckoutRequest, cart: CartView): string {
  const lines = cart.vendors
    .flatMap((v) => v.items.map((i) => `${v.vendorProfileId}|${i.productId}|${i.variantId ?? ''}|${i.quantity}`))
    .sort();
  return fingerprint({ request, lines });
}

/**
 * Place the order with its attempt key. The key is made durable BEFORE the request
 * goes out and cleared only after a COMPLETED order; any failure leaves it, so a
 * resubmit of the same request replays instead of duplicating.
 */
export async function placeOrder(
  api: ReturnType<typeof checkoutApi>,
  keys: ReturnType<typeof createAttemptKeys>,
  request: CheckoutRequest,
  cart: CartView,
): Promise<OrderView> {
  const key = await keys.keyFor(attemptFingerprint(request, cart));
  const order = await api.place(request, key);
  await keys.clear();
  return order;
}

/** Same comparison web's `affordability` makes; the server still decides. */
export function affordability(totalMinor: number, wallet: WalletSummary | null, currency: string) {
  if (!wallet) return { known: false as const };
  if (wallet.currency !== currency) {
    return {
      known: false as const,
      message: `Your wallet balance is in ${currencyMark(wallet.currency)} and this order is in ${currencyMark(currency)}, so we can’t compare them here.`,
    };
  }
  const short = totalMinor - wallet.availableMinor;
  return {
    known: true as const,
    sufficient: short <= 0,
    message:
      short <= 0
        ? null
        : `Your wallet balance is ${formatPrice(wallet.availableMinor, currency)}. This order requires ${formatPrice(totalMinor, currency)}.`,
  };
}

export const estimateWords = (e: QuoteVendor['estimate']): string | null => {
  if (!e) return null;
  if (e.label) return e.label;
  const fmt = (h: number) => (h % 24 === 0 ? `${h / 24}d` : `${h}h`);
  return e.minHours === e.maxHours ? fmt(e.minHours) : `${fmt(e.minHours)}–${fmt(e.maxHours)}`;
};

/** Why a vendor cannot deliver, in web's words. */
export function undeliverableText(q: QuoteVendor, district: string, currency: string): string {
  if (q.reason === 'PICKUP_ONLY') return 'This store does not offer delivery — choose Pickup.';
  if (q.reason === 'BELOW_MINIMUM')
    return `Below this store's delivery minimum${q.minimumOrderMinor != null ? ` (${formatPrice(q.minimumOrderMinor, currency)})` : ''}.`;
  return `This store does not deliver to ${DISTRICT_LABELS[district as District] ?? district}.`;
}
