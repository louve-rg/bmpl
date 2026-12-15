import { DISTRICT_LABELS, PROPERTY_TYPE_LABELS, normalizePropertySearch } from '@bmpl/shared';
import type { ApiClient } from './http';
import { currencyMark } from './marketplace';
import type { PropertyFilters } from './realestate';

/**
 * Saved property searches: the shared /saved-searches API with kind PROPERTIES (jobs use the
 * same controller). A saved search stores the same flat query keys GET /properties accepts,
 * exactly as web's SaveSearchButton sends them (normalised, never converted). A saved search
 * with alerts on is a live promise, not a bookmark.
 */
export interface SavedPropertySearch {
  id: string;
  kind: 'PROPERTIES';
  name: string;
  filters: Record<string, string | number | boolean>;
  alertsEnabled: boolean;
  lastAlertedAt: string | null;
  createdAt: string;
}

/** The keys this screen's filters can express. Anything else in a saved search came from web. */
const PHONE_KEYS = ['q', 'purpose', 'propertyType', 'district', 'bedrooms', 'priceMin', 'priceMax', 'currency'] as const;

/** What gets saved: web's normalisation (non-empty only, bad numbers dropped, a price always with its currency). */
export function savedFiltersOf(f: PropertyFilters): Record<string, string> {
  return normalizePropertySearch({
    q: f.q, purpose: f.purpose, propertyType: f.propertyType, district: f.district,
    bedrooms: f.bedrooms, priceMin: f.priceMin, priceMax: f.priceMax, currency: f.currency,
  });
}

export const hasSavableFilters = (f: PropertyFilters): boolean => Object.keys(savedFiltersOf(f)).length > 0;

/** Short summary; a price range always names its currency. Same wording rules as web's describeSavedFilters. */
export function describeSavedFilters(filters: Record<string, unknown>): string {
  const s = (k: string) => (filters[k] === undefined || filters[k] === null ? '' : String(filters[k]).trim());
  const parts: string[] = [];
  if (s('q')) parts.push(`"${s('q')}"`);
  if (s('purpose')) parts.push(s('purpose') === 'FOR_RENT' ? 'For rent' : 'For sale');
  if (s('propertyType')) parts.push((PROPERTY_TYPE_LABELS as Record<string, string>)[s('propertyType')] ?? s('propertyType'));
  if (s('district')) parts.push((DISTRICT_LABELS as Record<string, string>)[s('district')] ?? s('district'));
  if (s('locality')) parts.push(s('locality'));
  if (s('priceMin') || s('priceMax')) {
    // The search's own currency. One saved without any shows its numbers bare: no currency is assumed.
    const code = s('currency');
    const cur = code === 'BZD' || code === 'USD' ? currencyMark(code) : code ? `${code} ` : '';
    const lo = s('priceMin') ? `${cur}${Number(s('priceMin')).toLocaleString('en-US')}` : '';
    const hi = s('priceMax') ? `${cur}${Number(s('priceMax')).toLocaleString('en-US')}` : '';
    parts.push(lo && hi ? `${lo}–${hi}` : lo ? `from ${lo}` : `up to ${hi}`);
  }
  if (s('bedrooms')) parts.push(`${s('bedrooms')}+ bed`);
  if (s('bathrooms')) parts.push(`${s('bathrooms')}+ bath`);
  if (s('amenities')) parts.push(s('amenities'));
  return parts.length ? parts.join(' · ') : 'All properties';
}

/** Saved filters this phone's search cannot show or apply (saved on web with more filters). */
export const unsupportedSavedKeys = (filters: Record<string, unknown>): string[] =>
  Object.keys(filters).filter((k) => !(PHONE_KEYS as readonly string[]).includes(k) && String(filters[k] ?? '').trim() !== '');

/** Saved filters back into the search screen's filters (route params are strings). */
export function toPropertyFilters(p: Record<string, unknown>): PropertyFilters {
  const g = (k: string) => (p[k] === undefined || p[k] === null || String(p[k]).trim() === '' ? undefined : String(p[k]));
  return {
    q: g('q'), purpose: g('purpose') as PropertyFilters['purpose'], propertyType: g('propertyType') as PropertyFilters['propertyType'],
    district: g('district') as PropertyFilters['district'], bedrooms: g('bedrooms'), priceMin: g('priceMin'), priceMax: g('priceMax'),
    currency: g('currency') === 'USD' ? 'USD' : g('currency') === 'BZD' ? 'BZD' : undefined,
  };
}

export function savedSearchesApi(api: Pick<ApiClient, 'get' | 'post' | 'patch' | 'delete'>) {
  return {
    list: () => api.get<SavedPropertySearch[]>('/saved-searches?kind=PROPERTIES'),
    create: (name: string, filters: Record<string, string>, alertsEnabled: boolean) =>
      api.post<SavedPropertySearch>('/saved-searches', { kind: 'PROPERTIES', name, filters, alertsEnabled }),
    setAlerts: (id: string, alertsEnabled: boolean) =>
      api.patch<SavedPropertySearch>(`/saved-searches/${encodeURIComponent(id)}`, { alertsEnabled }),
    remove: (id: string) => api.delete<unknown>(`/saved-searches/${encodeURIComponent(id)}`),
  };
}

/** What alerts really are, said on the screen: the API creates an in-app notification only. */
export const ALERT_CHANNEL_NOTE = 'Alerts arrive as in-app notifications on your BML account. You will find them under Notifications on Home. No email or push is sent.';
