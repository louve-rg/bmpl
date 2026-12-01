import { effectiveUnitPrice as sharedEffectiveUnitPrice } from '@bmpl/shared';

/**
 * Server-authoritative unit-price resolution — the single source of truth for
 * how a product/variant price is computed. Reused by the cart (M9) and checkout
 * (M10) so there is exactly one pricing rule.
 *
 * Precedence: variant sale → variant price → product sale → product price.
 * A variant with neither its own price nor sale inherits the product's pricing.
 * All values are BigInt minor units (cents).
 */
// The precedence rule itself lives in @bmpl/shared so the mobile app shows
// prices from the very same function. This wrapper only fixes the type to BigInt.
export function effectiveUnitPrice(
  product: { priceMinor: bigint; salePriceMinor: bigint | null },
  variant?: { priceMinor: bigint | null; salePriceMinor: bigint | null } | null,
): bigint {
  return sharedEffectiveUnitPrice(product, variant);
}
