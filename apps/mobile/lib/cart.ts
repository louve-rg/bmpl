/**
 * Cart: types for what GET /cart returns and thin wrappers over the existing
 * cart routes. THE CART TOTAL AND EVERY LINE AMOUNT COME FROM THE API
 * (`subtotalMinor`, `lineSubtotalMinor`, the vendor `subtotalMinor`); nothing
 * here adds line items up. The server leaves unpurchasable lines out of its
 * subtotal, so a locally summed figure would disagree with what is charged.
 */
import type { ApiClient } from './http';
import { formatPrice, type Availability } from './marketplace';

export type CartIssue =
  | 'PRODUCT_UNAVAILABLE'
  | 'VENDOR_INACTIVE'
  | 'VARIANT_REQUIRED'
  | 'VARIANT_UNAVAILABLE'
  | 'OUT_OF_STOCK'
  | 'INSUFFICIENT_STOCK'
  | 'STORE_CLOSED';

export interface CartLine {
  id: string;
  productId: string;
  variantId: string | null;
  title: string;
  slug: string;
  variantTitle: string | null;
  variantLabel: string | null;
  imageUrl: string | null;
  currency: string;
  quantity: number;
  unitPriceMinor: number;
  unitPriceMinorSnapshot: number;
  priceChanged: boolean;
  lineSubtotalMinor: number;
  available: number | null;
  issues: CartIssue[];
  purchasable: boolean;
}

export interface CartVendorGroup {
  vendorProfileId: string;
  businessName: string;
  storeStatus: string;
  subtotalMinor: number;
  itemCount: number;
  items: CartLine[];
}

export interface CartView {
  id: string;
  currency: string;
  itemCount: number;
  distinctItemCount: number;
  subtotalMinor: number;
  hasPriceChanges: boolean;
  hasUnavailableItems: boolean;
  vendors: CartVendorGroup[];
}

export function cartApi(api: Pick<ApiClient, 'get' | 'post' | 'patch' | 'delete'>) {
  return {
    get: () => api.get<CartView>('/cart'),
    add: (productId: string, variantId: string | null, quantity = 1) =>
      api.post<unknown>('/cart/items', { productId, variantId, quantity }),
    setQuantity: (itemId: string, quantity: number) => api.patch<unknown>(`/cart/items/${itemId}`, { quantity }),
    remove: (itemId: string) => api.delete<unknown>(`/cart/items/${itemId}`),
  };
}

export const isCartEmpty = (c: CartView): boolean => c.distinctItemCount === 0;

/** The total, straight from the API. */
export function subtotalLabel(c: Pick<CartView, 'subtotalMinor' | 'currency'>): string {
  return formatPrice(c.subtotalMinor, c.currency);
}

const ISSUE_TEXT: Record<CartIssue, string> = {
  PRODUCT_UNAVAILABLE: 'No longer available.',
  VENDOR_INACTIVE: 'This seller is not currently active.',
  VARIANT_REQUIRED: 'Choose an option on the product page.',
  VARIANT_UNAVAILABLE: 'This option is no longer available.',
  OUT_OF_STOCK: 'Out of stock.',
  INSUFFICIENT_STOCK: 'Not enough in stock for this quantity.',
  STORE_CLOSED: 'This store is closed right now.',
};

/** Plain words for the API issue codes. An unknown code is shown generically, never hidden. */
export const issueText = (i: string): string => (ISSUE_TEXT as Record<string, string>)[i] ?? 'This item has a problem.';

/** A line the API says cannot be bought is left out of its subtotal; say so. */
export const lineNote = (l: CartLine): string | null => {
  if (l.issues.length > 0) return `${l.issues.map(issueText).join(' ')} Not included in the subtotal.`;
  if (l.priceChanged) {
    return `Price changed from ${formatPrice(l.unitPriceMinorSnapshot, l.currency)} to ${formatPrice(l.unitPriceMinor, l.currency)}.`;
  }
  return null;
};

/**
 * The price to show for a chosen variant BEFORE it is added. Mirrors the API
 * precedence (variant sale, variant price, product sale, product price —
 * apps/api/src/products/pricing.util.ts); the cart then returns the
 * authoritative unit price, which is what the customer actually pays.
 */
export function selectedPrice(
  product: { priceMinor: number | null; salePriceMinor: number | null; currency: string | null },
  variant: { priceMinor: number | null; salePriceMinor: number | null } | null,
): { current: string; was: string | null } {
  const c = product.currency;
  if (variant && (variant.salePriceMinor != null || variant.priceMinor != null)) {
    return variant.salePriceMinor != null
      ? { current: formatPrice(variant.salePriceMinor, c), was: variant.priceMinor != null ? formatPrice(variant.priceMinor, c) : null }
      : { current: formatPrice(variant.priceMinor, c), was: null };
  }
  return product.salePriceMinor != null
    ? { current: formatPrice(product.salePriceMinor, c), was: formatPrice(product.priceMinor, c) }
    : { current: formatPrice(product.priceMinor, c), was: null };
}

/** Can this selection be added? Display gate only; the API re-checks stock and variant on add. */
export function addState(
  hasVariants: boolean,
  selected: { availability: Availability } | null,
  productAvailability: Availability,
): { ok: boolean; reason: string | null } {
  if (hasVariants && !selected) return { ok: false, reason: 'Choose an option' };
  const a = hasVariants ? selected!.availability : productAvailability;
  if (a.outOfStock) return { ok: false, reason: 'Out of stock' };
  return { ok: true, reason: null };
}
