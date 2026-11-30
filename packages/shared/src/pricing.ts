/**
 * The unit-price precedence rule — the ONE copy. The API (cart and checkout
 * price a line with it, apps/api/src/products/pricing.util.ts) and the mobile
 * app (the price shown before a variant is added) both call this, so the price
 * a screen shows and the price the server charges cannot come from two rules.
 *
 * Precedence: variant sale, variant price, product sale, product price. A
 * variant with neither its own price nor sale inherits the product's pricing.
 * A value of zero is a real price (only null/undefined means "not set").
 *
 * Generic over the number type so the API can pass BigInt minor units and the
 * phone plain numbers; the rule never does arithmetic, it only chooses.
 */
export function effectiveUnitPrice<T>(
  product: { priceMinor: T; salePriceMinor: T | null },
  variant?: { priceMinor: T | null; salePriceMinor: T | null } | null,
): T {
  if (variant) {
    if (variant.salePriceMinor != null) return variant.salePriceMinor;
    if (variant.priceMinor != null) return variant.priceMinor;
  }
  return product.salePriceMinor ?? product.priceMinor;
}
