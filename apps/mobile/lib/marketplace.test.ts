import { describe, expect, it } from 'vitest';
import {
  appendPage,
  availabilityLabel,
  buildProductQuery,
  emptyPaged,
  formatPrice,
  hasMorePages,
  marketplaceApi,
  priceView,
  type Availability,
  type ProductCard,
  type ProductPage,
} from './marketplace';

const card = (id: string): ProductCard => ({
  id,
  title: id,
  slug: id,
  brand: null,
  priceMinor: 1000,
  salePriceMinor: null,
  currency: 'BZD',
  featured: false,
  ratingAverage: null,
  ratingCount: 0,
  category: { name: 'c', slug: 'c' },
  vendor: { businessName: 'v', slug: 'v', storeStatus: 'OPEN' },
  primaryImageUrl: null,
  inStock: true,
});
const page = (ids: string[], p: number, total: number): ProductPage => ({
  total,
  page: p,
  pageSize: 2,
  items: ids.map(card),
});
const avail = (o: Partial<Availability>): Availability => ({
  inStock: true,
  lowStock: false,
  outOfStock: false,
  available: null,
  unlimited: false,
  allowBackorders: false,
  ...o,
});

describe('buildProductQuery (search and filtering are the SERVER\'s job)', () => {
  it('sends the search text and category to the API, trimmed', () => {
    const q = new URLSearchParams(buildProductQuery({ q: '  rice ', categoryId: 'cat1' }, 1));
    expect(q.get('q')).toBe('rice');
    expect(q.get('categoryId')).toBe('cat1');
    expect(q.get('page')).toBe('1');
  });

  it('sends nothing for an empty search or no category', () => {
    const q = new URLSearchParams(buildProductQuery({ q: '   ', categoryId: null }, 2));
    expect(q.has('q')).toBe(false);
    expect(q.has('categoryId')).toBe(false);
    expect(q.get('page')).toBe('2');
  });

  it('inStock is sent only when true (the API reads the string "false" as true)', () => {
    expect(new URLSearchParams(buildProductQuery({ inStock: true }, 1)).get('inStock')).toBe('true');
    expect(new URLSearchParams(buildProductQuery({ inStock: false }, 1)).has('inStock')).toBe(false);
  });

  it('URL-encodes the search text', () => {
    expect(buildProductQuery({ q: 'a&b=c' }, 1)).toContain('q=a%26b%3Dc');
  });
});

describe('marketplaceApi', () => {
  it('asks the server for the query and never filters locally', async () => {
    const calls: string[] = [];
    const api = {
      get: async <T>(path: string) => {
        calls.push(path);
        return page(['a', 'b', 'c'], 1, 3) as unknown as T;
      },
    };
    const res = await marketplaceApi(api).list({ q: 'zzz' }, 1);
    expect(calls[0]).toBe('/marketplace/products?q=zzz&page=1&pageSize=24');
    expect(res.items).toHaveLength(3); // returned as-is, even though none "match" zzz client-side
  });

  it('detail encodes the slug', async () => {
    const calls: string[] = [];
    await marketplaceApi({ get: async <T>(p: string) => (calls.push(p), {} as T) }).detail('a b');
    expect(calls[0]).toBe('/marketplace/products/a%20b');
  });
});

describe('paging', () => {
  it('hasMorePages follows the API total', () => {
    expect(hasMorePages(page(['a', 'b'], 1, 3))).toBe(true);
    expect(hasMorePages(page(['c'], 2, 3))).toBe(false);
    expect(hasMorePages(page([], 1, 0))).toBe(false);
  });

  it('appends pages in order and keeps a repeated id once', () => {
    const one = appendPage(emptyPaged, page(['a', 'b'], 1, 3));
    const two = appendPage(one, page(['b', 'c'], 2, 3));
    expect(two.items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(two.page).toBe(2);
  });
});

describe('money is shown as returned', () => {
  it('formats minor units in the product currency, no conversion', () => {
    expect(formatPrice(1250, 'BZD')).toBe('BZ$12.50');
    expect(formatPrice(1250, 'USD')).toBe('US$12.50');
    expect(formatPrice(1250, 'EUR')).toBe('EUR 12.50');
  });

  it('a missing price says so; it is never zero or a guess', () => {
    expect(formatPrice(null, 'BZD')).toBe('Price not available');
    expect(formatPrice(undefined, 'BZD')).toBe('Price not available');
  });

  it('shows the list price struck through only when the API returned a sale price', () => {
    expect(priceView({ priceMinor: 1000, salePriceMinor: 800, currency: 'BZD' })).toEqual({ current: 'BZ$8.00', was: 'BZ$10.00' });
    expect(priceView({ priceMinor: 1000, salePriceMinor: null, currency: 'BZD' })).toEqual({ current: 'BZ$10.00', was: null });
  });
});

describe('availabilityLabel reads only the API flags', () => {
  it('out of stock wins, then low stock, then in stock', () => {
    expect(availabilityLabel(avail({ outOfStock: true, inStock: false }))).toBe('Out of stock');
    expect(availabilityLabel(avail({ lowStock: true, available: 2 }))).toBe('Low stock (2 left)');
    expect(availabilityLabel(avail({ lowStock: true }))).toBe('Low stock');
    expect(availabilityLabel(avail({}))).toBe('In stock');
  });

  it('no flag set says availability is not available rather than guessing', () => {
    expect(availabilityLabel(avail({ inStock: false }))).toBe('Availability not available');
  });
});
