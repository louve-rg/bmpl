/**
 * Real Estate discovery on the phone: browse and search the PUBLIC listings and read
 * one listing, over the endpoints web already uses (GET /properties, GET /properties/:slug).
 *
 * Nothing here values, ranks or estimates anything. Every figure shown (price, size,
 * bedrooms) is what the API sent. Filtering, sorting and paging are the server's.
 *
 * MONEY: a listing's price carries its OWN currency and is NEVER converted. A BZD price
 * reads "BZ$200,000", a USD price "US$200,000"; there is no exchange rate in this product.
 * `formatPrice` and `locationLabel` restate apps/web/lib/realestate.ts (web-only code, not
 * in a shared package); the tests pin the same rules so the two cannot quietly disagree.
 * The listing's exact address is never returned by the API and is never read here.
 */
import {
  FURNISHING_LABELS,
  formatPropertyPrice,
  invalidPropertyNumericFields,
  normalizePropertySearch,
  propertyLocationLabel,
  LISTING_PURPOSE_LABELS,
  PROPERTY_STATUS_LABELS,
  PROPERTY_TYPE_LABELS,
  AREA_UNIT_LABELS,
  type AreaUnit,
  type District,
  type Furnishing,
  type ListingPurpose,
  type PropertyStatus,
  type PropertyType,
} from '@bmpl/shared';
import type { ApiClient } from './http';

export type RentalPeriod = 'DAY' | 'WEEK' | 'MONTH' | 'YEAR';

export interface PropertyLocation {
  visibility: 'DISTRICT_ONLY' | 'LOCALITY_ONLY' | 'APPROXIMATE_MAP' | 'EXACT_ADDRESS';
  district: District | null;
  locality?: string | null;
  generalAddress?: string | null;
}

export interface PropertyCard {
  id: string;
  title: string;
  slug: string;
  reference: string;
  purpose: ListingPurpose;
  propertyType: PropertyType;
  priceMinor: number;
  currency: string;
  rentalPeriod: RentalPeriod | null;
  negotiable: boolean;
  bedrooms: number | null;
  bathrooms: number | null;
  propertySize: number | null;
  landSize: number | null;
  areaUnit: AreaUnit | null;
  furnishing: Furnishing | null;
  status: PropertyStatus;
  location: PropertyLocation;
  primaryImageUrl: string | null;
  agent?: { displayName: string; slug: string } | null;
  agency?: { name: string; slug: string } | null;
}

export interface PropertyPage {
  total: number;
  page: number;
  pageSize: number;
  items: PropertyCard[];
}

export interface PropertyImage {
  id: string;
  url: string | null;
  altText: string | null;
  caption: string | null;
  isPrimary: boolean;
}

export interface PropertyDetail extends Omit<PropertyCard, 'agent' | 'agency' | 'primaryImageUrl'> {
  description: string;
  halfBathrooms: number | null;
  parkingSpaces: number | null;
  yearBuilt: number | null;
  petPolicy: string | null;
  availabilityDate: string | null;
  leaseTerm: string | null;
  amenities: string[];
  utilities: string[];
  images: PropertyImage[];
  agent: { displayName: string; slug: string; phone: string | null; email: string | null } | null;
  agency: { name: string; slug: string } | null;
}

/* ------------------------------------------------------------------ money */

/** The rules below are @bmpl/shared's, the same code web runs (one copy; see packages/shared/src/property-display.ts). */
export const formatPrice = formatPropertyPrice;

export const priceOf = (p: Pick<PropertyCard, 'priceMinor' | 'purpose' | 'rentalPeriod' | 'currency'>): string =>
  formatPrice(p.priceMinor, { purpose: p.purpose, rentalPeriod: p.rentalPeriod, currency: p.currency });

export const locationLabel = propertyLocationLabel;

/* ----------------------------------------------------------------- search */

export interface PropertyFilters {
  q?: string;
  purpose?: ListingPurpose;
  propertyType?: PropertyType;
  district?: District;
  priceMin?: string;
  priceMax?: string;
  /** The currency a price range is in. Only ever sent with a price; never converted. */
  currency?: 'BZD' | 'USD';
  bedrooms?: string;
}

/** Numeric filters whose non-empty value is not a valid number (the API would fail on them). */
export const invalidNumericFields = (f: PropertyFilters): string[] => invalidPropertyNumericFields({ ...f });

/**
 * The query web sends: @bmpl/shared's `normalizePropertySearch` (only non-empty filters; a
 * malformed number dropped; a price range ALWAYS carries a currency, BZD unless USD is
 * chosen; never converted), plus the page.
 */
export function buildPropertiesQuery(f: PropertyFilters, page = 1): string {
  const out = normalizePropertySearch({
    q: f.q,
    purpose: f.purpose,
    propertyType: f.propertyType,
    district: f.district,
    bedrooms: f.bedrooms,
    priceMin: f.priceMin,
    priceMax: f.priceMax,
    currency: f.currency,
  });
  out.page = String(page);
  return `?${new URLSearchParams(out).toString()}`;
}

export function propertiesApi(api: Pick<ApiClient, 'get'>) {
  return {
    search: (f: PropertyFilters, page = 1) => api.get<PropertyPage>(`/properties${buildPropertiesQuery(f, page)}`),
    detail: (slug: string) => api.get<PropertyDetail>(`/properties/${encodeURIComponent(slug)}`),
  };
}

export const hasMoreProperties = (p: Pick<PropertyPage, 'page' | 'pageSize' | 'total'>): boolean => p.page * p.pageSize < p.total;

/** Append a page the server returned; a repeated id is kept once. */
export function appendProperties(cur: PropertyPage | null, next: PropertyPage): PropertyPage {
  const seen = new Set((cur?.items ?? []).map((p) => p.id));
  return { ...next, items: [...(cur?.items ?? []), ...next.items.filter((p) => !seen.has(p.id))] };
}

/* ----------------------------------------------------------------- labels */

export const purposeLabel = (p: ListingPurpose): string => LISTING_PURPOSE_LABELS[p] ?? p;
export const typeLabel = (t: PropertyType): string => PROPERTY_TYPE_LABELS[t] ?? t;
export const statusLabel = (s: PropertyStatus): string => PROPERTY_STATUS_LABELS[s] ?? s;
export const furnishingLabel = (f: Furnishing | null): string => (f && f !== 'NOT_APPLICABLE' ? FURNISHING_LABELS[f] : '');

/** "3 bed · 2 bath · 1,200 sq ft" from only the figures the API sent; nothing is derived. */
export function factsLine(p: Pick<PropertyCard, 'bedrooms' | 'bathrooms' | 'propertySize' | 'landSize' | 'areaUnit'>): string {
  const unit = p.areaUnit ? AREA_UNIT_LABELS[p.areaUnit] : '';
  const parts: string[] = [];
  if (p.bedrooms != null) parts.push(`${p.bedrooms} bed`);
  if (p.bathrooms != null) parts.push(`${p.bathrooms} bath`);
  if (p.propertySize != null) parts.push(`${p.propertySize.toLocaleString('en-US')} ${unit}`.trim());
  if (p.landSize != null) parts.push(`${p.landSize.toLocaleString('en-US')} ${unit} land`.replace(/\s+/g, ' ').trim());
  return parts.join(' · ');
}
