/** Shared types for the variant-centric product editor (Phase M6.1). */

export interface OptionValue {
  id: string;
  value: string;
}

export interface ProductOption {
  id: string;
  name: string;
  values: OptionValue[];
}

export interface Variant {
  id: string;
  title: string;
  displayName: string | null;
  optionLabel: string | null;
  sku: string | null;
  barcode: string | null;
  priceMinor: number | null;
  salePriceMinor: number | null;
  isActive: boolean;
  optionValueIds: string[];
  quantity: number;
}

export interface ManageView {
  productTitle: string;
  currency: string;
  options: ProductOption[];
  variants: Variant[];
}

export interface ProductImage {
  id: string;
  variantId: string | null;
  url: string | null;
  altText: string | null;
  caption: string | null;
  position: number;
  isPrimary: boolean;
  width: number | null;
  height: number | null;
  isBrandImage?: boolean;
  role?: 'BRAND' | 'GENERAL' | 'VARIANT';
}

export interface InvRow {
  inventoryId: string;
  variantId?: string | null;
  sku?: string | null;
  /** Has at least one InventoryLocation child row (BMPL-175/372) — once true,
   *  the legacy product-level adjustment is refused server-side, and the
   *  quantity/reserved below are already the SUM across locations, not this
   *  row's own (stale) columns. */
  hasLocations: boolean;
  quantity: number;
  reserved: number;
  available: number | null;
  unlimited: boolean;
  allowBackorders: boolean;
  lowStockThreshold: number;
  inStock: boolean;
  lowStock: boolean;
  outOfStock: boolean;
}

export interface Inventory {
  product: InvRow;
  variants: InvRow[];
}

/** One vendor location's stock for a single product/variant (BMPL-175/354) —
 *  one row per vendor location, present even if never stocked there. */
export interface LocationStock {
  locationId: string;
  label: string;
  isPrimary: boolean;
  /** Whether this product has adopted per-location tracking at this location
   *  (has at least one InventoryLocation row) — false means it reads as zero,
   *  not "unknown". */
  adopted: boolean;
  inventoryLocationId: string | null;
  quantity: number;
  reserved: number;
  available: number | null;
  unlimited: boolean;
  allowBackorders: boolean;
  lowStockThreshold: number;
  inStock: boolean;
  lowStock: boolean;
  outOfStock: boolean;
}
