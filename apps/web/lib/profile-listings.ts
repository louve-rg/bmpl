import type { PropertyCard } from './realestate';

/**
 * Paging for the public agent and agency profile pages.
 *
 * These two pages call `serverGetSafe` directly with a literal path, they do NOT go through
 * `realEstateApi.agent/agency`. This is the one place the path is built, and both the pages
 * and the wrappers use it, so a paging change cannot reach one and miss the other.
 */
export type ProfileKind = 'agents' | 'agencies';

/** `?page=` from the URL: a positive whole number, otherwise 1. */
export function parsePageParam(raw: string | string[] | undefined): number {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v || !/^\d+$/.test(v)) return 1;
  const n = Number(v);
  return n >= 1 && Number.isSafeInteger(n) ? n : 1;
}

/** API path for a profile page. The limit is left to the API default (50, its maximum). */
export function profilePath(kind: ProfileKind, slug: string, page = 1): string {
  const base = `/properties/${kind}/${encodeURIComponent(slug)}`;
  return page > 1 ? `${base}?page=${page}` : base;
}

/** Browser path for the same page (no `/api` prefix). */
export function profileHref(kind: ProfileKind, slug: string, page = 1): string {
  return profilePath(kind, slug, page);
}

interface PagedResponse {
  items?: PropertyCard[];
  listings: PropertyCard[];
  total?: number;
  page?: number;
  pageSize?: number;
}

export interface ProfileListingsView {
  rows: PropertyCard[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** false when the API sent no total (older deploy): show the rows, claim no count. */
  counted: boolean;
}

/** Reads `items` (the paged array); `listings` is a legacy duplicate that is not trusted for counts. */
export function listingsView(data: PagedResponse): ProfileListingsView {
  const rows = data.items ?? data.listings;
  const counted = typeof data.total === 'number';
  const total = counted ? (data.total as number) : rows.length;
  const pageSize = data.pageSize && data.pageSize > 0 ? data.pageSize : Math.max(rows.length, 1);
  return {
    rows,
    total,
    page: data.page && data.page > 0 ? data.page : 1,
    pageSize,
    totalPages: counted ? Math.max(1, Math.ceil(total / pageSize)) : 1,
    counted,
  };
}

/** "Showing 1–50 of 130"; a one-row range reads "Showing 51 of 51", not "51–51". Empty page: null. */
export function rangeLabel(view: ProfileListingsView): string | null {
  const { rows, page, pageSize, total } = view;
  if (!view.counted || total <= 0 || rows.length === 0) return null;
  const from = (page - 1) * pageSize + 1;
  const to = (page - 1) * pageSize + rows.length;
  return from === to ? `Showing ${from} of ${total}` : `Showing ${from}–${to} of ${total}`;
}
