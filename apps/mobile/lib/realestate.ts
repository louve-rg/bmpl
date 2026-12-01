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
  DISTRICT_LABELS,
  FURNISHING_LABELS,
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

const RENTAL_PERIOD_SUFFIX: Record<RentalPeriod, string> = { DAY: '/day', WEEK: '/wk', MONTH: '/mo', YEAR: '/yr' };

/**
 * Price for display, from MINOR units, in the listing's OWN currency: BZD is "BZ$", USD is
 * "US$". Never converted. A rent carries its period suffix. No price: "Price on request".
 */
export function formatPrice(
  minor: number | null | undefined,
  opts: { purpose: ListingPurpose; rentalPeriod?: RentalPeriod | null; currency?: string | null },
): string {
  if (minor == null) return 'Price on request';
  const dollars = minor / 100;
  const amount = dollars.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dollars % 1 === 0 ? 0 : 2 });
  const base = `${opts.currency === 'USD' ? 'US$' : 'BZ$'}${amount}`;
  return opts.purpose === 'FOR_RENT' && opts.rentalPeriod ? `${base}${RENTAL_PERIOD_SUFFIX[opts.rentalPeriod]}` : base;
}

export const priceOf = (p: Pick<PropertyCard, 'priceMinor' | 'purpose' | 'rentalPeriod' | 'currency'>): string =>
  formatPrice(p.priceMinor, { purpose: p.purpose, rentalPeriod: p.rentalPeriod, currency: p.currency });

/** Location respecting the listing's visibility (as web's `locationLabel`); the exact address never arrives. */
export function locationLabel(location: PropertyLocation | null | undefined): string {
  if (!location) return 'Belize';
  const districtName = location.district ? DISTRICT_LABELS[location.district] : null;
  if (location.visibility === 'DISTRICT_ONLY') return districtName ?? 'Belize';
  if ((location.visibility === 'APPROXIMATE_MAP' || location.visibility === 'EXACT_ADDRESS') && location.generalAddress) return location.generalAddress;
  const parts = [location.locality, districtName].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Belize';
}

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

const INTEGER_FILTERS = ['bedrooms'] as const;
const DECIMAL_FILTERS = ['priceMin', 'priceMax'] as const;

function cleanNumber(raw: string, integer: boolean): string | null {
  const t = raw.replace(/[,\s]/g, '');
  return (integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(t) ? t : null;
}

/** Numeric filters whose non-empty value is not a valid number (the API would fail on them). */
export function invalidNumericFields(f: PropertyFilters): string[] {
  const bad: string[] = [];
  for (const k of INTEGER_FILTERS) if (f[k]?.trim() && cleanNumber(f[k]!.trim(), true) === null) bad.push(k);
  for (const k of DECIMAL_FILTERS) if (f[k]?.trim() && cleanNumber(f[k]!.trim(), false) === null) bad.push(k);
  return bad;
}

/**
 * The query web sends (apps/web/lib/property-search.ts `normalizeSearch`): only non-empty
 * filters; a malformed number is dropped; a price range ALWAYS carries a currency (BZD
 * unless USD is chosen), so a BZ$ range is never compared with US$ listings. No conversion.
 */
export function buildPropertiesQuery(f: PropertyFilters, page = 1): string {
  const out: Record<string, string> = {};
  const put = (k: string, v: string | undefined) => {
    const t = v?.trim();
    if (t) out[k] = t;
  };
  put('q', f.q);
  put('purpose', f.purpose);
  put('propertyType', f.propertyType);
  put('district', f.district);
  for (const k of INTEGER_FILTERS) {
    const c = f[k]?.trim() ? cleanNumber(f[k]!.trim(), true) : null;
    if (c) out[k] = c;
  }
  for (const k of DECIMAL_FILTERS) {
    const c = f[k]?.trim() ? cleanNumber(f[k]!.trim(), false) : null;
    if (c) out[k] = c;
  }
  if (out.priceMin || out.priceMax) out.currency = f.currency === 'USD' ? 'USD' : 'BZD';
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
