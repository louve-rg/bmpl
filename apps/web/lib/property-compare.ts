/**
 * Property comparison selection. Persisted per-browser in localStorage (slugs only —
 * the compare page re-reads each listing from the API, so nothing stale is compared).
 */
export const COMPARE_KEY = 'bmpl.property-compare';
export const COMPARE_MAX = 4;
export const COMPARE_EVENT = 'bmpl:compare-changed';

export function parseCompareSlugs(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const s of raw.split(',')) {
    const t = s.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, COMPARE_MAX);
}

export function toggleSlug(list: string[], slug: string): { list: string[]; full: boolean } {
  if (list.includes(slug)) return { list: list.filter((s) => s !== slug), full: false };
  if (list.length >= COMPARE_MAX) return { list, full: true };
  return { list: [...list, slug], full: false };
}

export function readCompare(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(COMPARE_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, COMPARE_MAX) : [];
  } catch {
    return [];
  }
}

export function writeCompare(list: string[]): void {
  try {
    window.localStorage.setItem(COMPARE_KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable — selection just won't persist */
  }
  window.dispatchEvent(new Event(COMPARE_EVENT));
}
