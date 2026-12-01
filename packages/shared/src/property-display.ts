/**
 * Real Estate display and search rules that web and mobile must agree on, moved here
 * verbatim from apps/web/lib (realestate.ts, property-search.ts) so there is one copy.
 * Pure, framework-free.
 *
 *  - `propertyLocationLabel` is a PRIVACY rule: how much of a seller's location may be
 *    shown is decided by the listing's `visibility`. A wrong branch shows more of a
 *    seller's address than they chose. The exact address is never an input.
 *  - `formatPropertyPrice`: a price is labelled in its OWN currency (BZ$ / US$) and is
 *    NEVER converted. There is no exchange rate in this product.
 *  - `normalizePropertySearch`: the query both apps send to GET /properties.
 */
import { DISTRICT_LABELS, type District } from './districts';
import type { ListingPurpose, LocationVisibility, RentalPeriod } from './realestate';

const RENTAL_PERIOD_SUFFIX: Record<RentalPeriod, string> = {
  DAY: '/day',
  WEEK: '/wk',
  MONTH: '/mo',
  YEAR: '/yr',
};

/**
 * Price for display. Money is in MINOR units. Sale → "BZ$250,000"; rent →
 * "BZ$1,200/mo" (period suffix from the rentalPeriod). Whole amounts drop cents.
 */
export function formatPropertyPrice(
  minor: number | null | undefined,
  opts: { purpose: ListingPurpose; rentalPeriod?: RentalPeriod | null; currency?: string | null },
): string {
  if (minor == null) return 'Price on request';
  const dollars = minor / 100;
  const amount = dollars.toLocaleString('en-US', {
    minimumFractionDigits: dollars % 1 === 0 ? 0 : 2,
    maximumFractionDigits: dollars % 1 === 0 ? 0 : 2,
  });
  // BZD vs USD must never be ambiguous: labelled BZ$ / US$, never converted.
  const base = `${opts.currency === 'USD' ? 'US$' : 'BZ$'}${amount}`;
  if (opts.purpose === 'FOR_RENT' && opts.rentalPeriod) {
    return `${base}${RENTAL_PERIOD_SUFFIX[opts.rentalPeriod]}`;
  }
  return base;
}

/** The location fields a label needs; the exact address is never part of it. */
export interface PropertyLocationInput {
  visibility: LocationVisibility;
  district: District | null;
  locality?: string | null;
  generalAddress?: string | null;
}

/**
 * Location string respecting visibility. DISTRICT_ONLY → district; LOCALITY_ONLY →
 * "locality, district"; APPROXIMATE_MAP/EXACT_ADDRESS → generalAddress when present,
 * otherwise "locality, district". The exact address is NEVER returned by the API.
 */
export function propertyLocationLabel(location: PropertyLocationInput | null | undefined): string {
  if (!location) return 'Belize';
  const districtName = location.district ? DISTRICT_LABELS[location.district] : null;
  if (location.visibility === 'DISTRICT_ONLY') {
    return districtName ?? 'Belize';
  }
  if (
    (location.visibility === 'APPROXIMATE_MAP' || location.visibility === 'EXACT_ADDRESS') &&
    location.generalAddress
  ) {
    return location.generalAddress;
  }
  const parts = [location.locality, districtName].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Belize';
}

/**
 * The numeric filters. The API runs Number() on each with no validation, so a typo like
 * "abc" becomes NaN and the request fails (BigInt(NaN) throws; Prisma rejects NaN), which the
 * results page then reports as "temporarily unavailable". Whole numbers for counts (the
 * columns are integers), plain decimals for prices and sizes; thousands commas are tolerated.
 */
const INTEGER_FILTERS = ['bedrooms', 'bathrooms', 'parking'] as const;
const DECIMAL_FILTERS = ['priceMin', 'priceMax', 'minPropertySize', 'minLandSize'] as const;
const isInteger = (k: string) => (INTEGER_FILTERS as readonly string[]).includes(k);

/** The cleaned value for a numeric filter, or null when it is not a valid non-negative number. */
function cleanNumber(raw: string, integer: boolean): string | null {
  const t = raw.replace(/[,\s]/g, '');
  return (integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(t) ? t : null;
}

/** Numeric filters whose non-empty value is not a valid number: the form blocks submit on these. */
export function invalidPropertyNumericFields(input: Record<string, string | undefined>): string[] {
  const bad: string[] = [];
  for (const k of [...INTEGER_FILTERS, ...DECIMAL_FILTERS]) {
    const v = input[k]?.trim();
    if (v && cleanNumber(v, isInteger(k)) === null) bad.push(k);
  }
  return bad;
}

/**
 * The API requires `areaUnit` with a size minimum and scopes a price range by
 * `currency` (default: all currencies, which would compare BZ$ with US$ numbers).
 * So: a price range always carries a currency (BZD unless chosen), a size minimum
 * always carries a unit (sq ft unless chosen), and neither is sent when unused.
 * A malformed number is dropped here and never reaches the API (a hand-edited URL or a
 * stale saved search included). No conversion is ever done here.
 */
export function normalizePropertySearch(input: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    const t = v?.trim();
    if (t) out[k] = t;
  }
  for (const k of [...INTEGER_FILTERS, ...DECIMAL_FILTERS]) {
    if (out[k] === undefined) continue;
    const c = cleanNumber(out[k]!, isInteger(k));
    if (c === null) delete out[k];
    else out[k] = c;
  }
  const hasPrice = Boolean(out.priceMin || out.priceMax);
  const hasSize = Boolean(out.minPropertySize || out.minLandSize);
  if (hasPrice) out.currency = out.currency === 'USD' ? 'USD' : 'BZD';
  else delete out.currency;
  if (hasSize) out.areaUnit = out.areaUnit || 'SQ_FT';
  else delete out.areaUnit;
  return out;
}
