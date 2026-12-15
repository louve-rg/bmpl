/**
 * Marketplace browse/detail: types for what the existing public API returns
 * (GET /marketplace/products, /marketplace/products/:slug, /marketplace/categories)
 * and the small pure helpers around them. No business rule lives here: search,
 * category filtering, paging and sorting are all done by the API; money is
 * shown exactly as returned, in the currency returned, never converted; and
 * availability is read from the API's own flags, never inferred.
 */
import { formatBZD } from '@bmpl/shared';
import type { ApiClient } from './http';

export interface ProductCard {
  id: string;
  title: string;
  slug: string;
  brand: string | null;
  priceMinor: number | null;
  salePriceMinor: number | null;
  currency: string | null;
  featured: boolean;
  ratingAverage: number | null;
  ratingCount: number;
  category: { name: string; slug: string };
  vendor: { businessName: string; slug: string; storeStatus: string };
  primaryImageUrl: string | null;
  inStock: boolean;
}

export interface ProductPage {
  total: number;
  page: number;
  pageSize: number;
  items: ProductCard[];
}

export interface Availability {
  inStock: boolean;
  lowStock: boolean;
  outOfStock: boolean;
  available: number | null;
  unlimited: boolean;
  allowBackorders: boolean;
}

export interface ProductVariantView {
  id: string;
  title: string;
  priceMinor: number | null;
  salePriceMinor: number | null;
  availability: Availability;
}

export interface ProductImageView {
  id: string;
  url: string | null;
  altText: string | null;
}

export interface ProductDetail extends Omit<ProductCard, 'primaryImageUrl' | 'inStock'> {
  description: string | null;
  tags: string[];
  images: ProductImageView[];
  variants: ProductVariantView[];
  availability: Availability;
}

export interface CategoryNode {
  id: string;
  name: string;
  slug: string;
  children: CategoryNode[];
}

export const PRODUCT_SORTS = ['newest', 'price_asc', 'price_desc', 'featured', 'relevance'] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];

export interface ProductFilters {
  q?: string;
  categoryId?: string | null;
  sort?: ProductSort;
  inStock?: boolean;
}

export const PAGE_SIZE = 24;

/**
 * Query string for GET /marketplace/products. Only what the user chose is sent.
 * `inStock` is sent ONLY when true: the API coerces with z.coerce.boolean(), so
 * the string "false" would read as true.
 */
export function buildProductQuery(f: ProductFilters, page: number, pageSize = PAGE_SIZE): string {
  const p = new URLSearchParams();
  const q = f.q?.trim();
  if (q) p.set('q', q);
  if (f.categoryId) p.set('categoryId', f.categoryId);
  if (f.inStock === true) p.set('inStock', 'true');
  if (f.sort) p.set('sort', f.sort);
  p.set('page', String(page));
  p.set('pageSize', String(pageSize));
  return p.toString();
}

export function marketplaceApi(api: Pick<ApiClient, 'get'>) {
  return {
    list: (f: ProductFilters, page: number) =>
      api.get<ProductPage>(`/marketplace/products?${buildProductQuery(f, page)}`),
    detail: (slug: string) => api.get<ProductDetail>(`/marketplace/products/${encodeURIComponent(slug)}`),
    categories: () => api.get<CategoryNode[]>('/marketplace/categories'),
  };
}

/** Is there another page to ask the server for? */
export const hasMorePages = (p: Pick<ProductPage, 'total' | 'page' | 'pageSize'>): boolean =>
  p.page * p.pageSize < p.total;

/** The house mark for a currency code; an unknown code is shown as itself. */
export const currencyMark = (currency: string): string =>
  currency === 'BZD' ? 'BZ$' : currency === 'USD' ? 'US$' : currency;

/**
 * A price exactly as the API gave it. The currency is the product's own; a
 * missing amount is shown as missing, never as a made-up number or a zero.
 */
export function formatPrice(minor: number | null | undefined, currency: string | null | undefined): string {
  if (minor == null) return 'Price not available';
  const prefix = currency === 'BZD' || currency === 'USD' ? currencyMark(currency) : currency ? `${currency} ` : '';
  // The figure itself is the house form from @bmpl/shared: thousands separated, whole amounts without cents.
  return `${prefix}${formatBZD(minor).replace('BZ$', '')}`;
}

export interface PriceView {
  /** What is charged now, as returned. */
  current: string;
  /** The struck-through list price, only when the API returned a sale price. */
  was: string | null;
}

export function priceView(p: Pick<ProductCard, 'priceMinor' | 'salePriceMinor' | 'currency'>): PriceView {
  if (p.salePriceMinor != null) {
    return { current: formatPrice(p.salePriceMinor, p.currency), was: formatPrice(p.priceMinor, p.currency) };
  }
  return { current: formatPrice(p.priceMinor, p.currency), was: null };
}

/** The API's own availability flags, in words. Nothing is inferred beyond them. */
export function availabilityLabel(a: Availability): string {
  if (a.outOfStock) return 'Out of stock';
  if (a.lowStock) return a.available != null ? `Low stock (${a.available} left)` : 'Low stock';
  if (a.inStock) return 'In stock';
  return 'Availability not available';
}

/** Pages accumulated for one set of filters. Pure, so paging is testable. */
export interface PagedItems {
  items: ProductCard[];
  total: number;
  page: number;
  pageSize: number;
}

export const emptyPaged: PagedItems = { items: [], total: 0, page: 0, pageSize: PAGE_SIZE };

/** Append a page the server returned. A repeated id (a row that moved between pages) is kept once. */
export function appendPage(cur: PagedItems, next: ProductPage): PagedItems {
  const seen = new Set(cur.items.map((i) => i.id));
  return {
    items: [...cur.items, ...next.items.filter((i) => !seen.has(i.id))],
    total: next.total,
    page: next.page,
    pageSize: next.pageSize,
  };
}
