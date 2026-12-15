import { DISTRICT_LABELS, PROPERTY_TYPE_LABELS } from '@bmpl/shared';

import { normalizePropertySearch as normalizeSearch } from '@bmpl/shared';
export { normalizePropertySearch as normalizeSearch, invalidPropertyNumericFields as invalidNumericFields } from '@bmpl/shared';

/**
 * The query for a search the user asked for. A currency they chose is a filter in its own right,
 * so it survives even with no price range (the shared normalizer only keeps it beside one).
 */
export function searchQuery(input: Record<string, string | undefined>): Record<string, string> {
  const out = normalizeSearch(input);
  const currency = input.currency?.trim();
  if (currency === 'BZD' || currency === 'USD') out.currency = currency;
  return out;
}

export const isPriceSort = (sort?: string): boolean => sort === 'price_asc' || sort === 'price_desc';

/** What the search form calls each numeric filter, for naming one that is not a number. */
export const NUMERIC_FIELD_LABELS: Record<string, string> = {
  priceMin: 'Min. price',
  priceMax: 'Max. price',
  bedrooms: 'Min. bedrooms',
  bathrooms: 'Min. bathrooms',
  parking: 'Min. parking spaces',
  minPropertySize: 'Min. floor area',
  minLandSize: 'Min. lot size',
};

/** The filter keys a saved property search may carry (mirrors propertySearchFiltersSchema). */
export const SAVEABLE_FILTER_KEYS = [
  'q', 'purpose', 'propertyType', 'district', 'locality', 'priceMin', 'priceMax', 'bedrooms', 'bathrooms',
  'minPropertySize', 'minLandSize', 'areaUnit', 'furnishing', 'amenities', 'availableNow', 'reference',
  'parking', 'currency', 'sort',
] as const;

/** Filters worth saving: normalised, whitelisted, never paging. */
export function savedFilters(input: Record<string, string | undefined>): Record<string, string> {
  const n = searchQuery(input);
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
  } else if (s('currency')) {
    parts.push(s('currency') === 'USD' ? 'US$ listings' : 'BZ$ listings');
  }
  if (s('bedrooms')) parts.push(`${s('bedrooms')}+ bed`);
  if (s('bathrooms')) parts.push(`${s('bathrooms')}+ bath`);
  if (s('amenities')) parts.push(s('amenities'));
  return parts.length ? parts.join(' · ') : 'All properties';
}
