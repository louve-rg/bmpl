import { DISTRICT_LABELS, PROPERTY_TYPE_LABELS } from '@bmpl/shared';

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
export function invalidNumericFields(input: Record<string, string | undefined>): string[] {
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
export function normalizeSearch(input: Record<string, string | undefined>): Record<string, string> {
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

/** The filter keys a saved property search may carry (mirrors propertySearchFiltersSchema). */
export const SAVEABLE_FILTER_KEYS = [
  'q', 'purpose', 'propertyType', 'district', 'locality', 'priceMin', 'priceMax', 'bedrooms', 'bathrooms',
  'minPropertySize', 'minLandSize', 'areaUnit', 'furnishing', 'amenities', 'availableNow', 'reference',
  'parking', 'currency', 'sort',
] as const;

/** Filters worth saving: normalised, whitelisted, never paging. */
export function savedFilters(input: Record<string, string | undefined>): Record<string, string> {
  const n = normalizeSearch(input);
  const out: Record<string, string> = {};
  for (const k of SAVEABLE_FILTER_KEYS) if (n[k]) out[k] = n[k];
  return out;
}

/** A saved search's link back to the live, server-side search results. */
export function savedSearchHref(filters: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const k of SAVEABLE_FILTER_KEYS) {
    const v = filters[k];
    if (v !== undefined && v !== null && String(v).trim()) p.set(k, String(v));
  }
  const qs = p.toString();
  return qs ? `/properties?${qs}` : '/properties';
}

/** Short human summary of a saved search; a price range always names its currency. */
export function describeSavedFilters(filters: Record<string, unknown>): string {
  const s = (k: string) => (filters[k] === undefined || filters[k] === null ? '' : String(filters[k]).trim());
  const parts: string[] = [];
  if (s('q')) parts.push(`“${s('q')}”`);
  if (s('purpose')) parts.push(s('purpose') === 'FOR_RENT' ? 'For rent' : 'For sale');
  if (s('propertyType')) parts.push((PROPERTY_TYPE_LABELS as Record<string, string>)[s('propertyType')] ?? s('propertyType'));
  if (s('district')) parts.push((DISTRICT_LABELS as Record<string, string>)[s('district')] ?? s('district'));
  if (s('locality')) parts.push(s('locality'));
  if (s('priceMin') || s('priceMax')) {
    const cur = s('currency') === 'USD' ? 'US$' : 'BZ$';
    const lo = s('priceMin') ? `${cur}${Number(s('priceMin')).toLocaleString('en-US')}` : '';
    const hi = s('priceMax') ? `${cur}${Number(s('priceMax')).toLocaleString('en-US')}` : '';
    parts.push(lo && hi ? `${lo}–${hi}` : lo ? `from ${lo}` : `up to ${hi}`);
  }
  if (s('bedrooms')) parts.push(`${s('bedrooms')}+ bed`);
  if (s('bathrooms')) parts.push(`${s('bathrooms')}+ bath`);
  if (s('amenities')) parts.push(s('amenities'));
  return parts.length ? parts.join(' · ') : 'All properties';
}
