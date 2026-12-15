import { describe, expect, it } from 'vitest';
import {
  addState,
  cartErrorMessage,
  cartApi,
  isCartEmpty,
  issueText,
  lineNote,
  selectedPrice,
  subtotalLabel,
  type CartLine,
  type CartView,
} from './cart';
import { effectiveUnitPrice } from '@bmpl/shared';
import { ApiError } from './http';
import { formatPrice, type Availability } from './marketplace';

const avail = (o: Partial<Availability> = {}): Availability => ({
  inStock: true, lowStock: false, outOfStock: false, available: null, unlimited: false, allowBackorders: false, ...o,
});
const line = (o: Partial<CartLine> = {}): CartLine => ({
  id: 'l1', productId: 'p', variantId: null, title: 't', slug: 's', variantTitle: null, variantLabel: null,
  imageUrl: null, currency: 'BZD', quantity: 2, unitPriceMinor: 1000, unitPriceMinorSnapshot: 1000,
  priceChanged: false, lineSubtotalMinor: 2000, available: null, issues: [], purchasable: true, ...o,
});
const cart = (o: Partial<CartView> = {}): CartView => ({
  id: 'c', currency: 'BZD', itemCount: 2, distinctItemCount: 1, subtotalMinor: 2000,
  hasPriceChanges: false, hasUnavailableItems: false, vendors: [], ...o,
});

describe('cart total comes from the API, never summed on the phone', () => {
  it('shows the API subtotal even when the lines would add up to something else', () => {
    // The server leaves an unpurchasable line out of its subtotal; a local sum (3000) would be wrong.
    const c = cart({
      subtotalMinor: 2000,
      vendors: [{
        vendorProfileId: 'v', businessName: 'b', storeStatus: 'OPEN', subtotalMinor: 2000, itemCount: 3,
        items: [line(), line({ id: 'l2', quantity: 1, lineSubtotalMinor: 1000, issues: ['OUT_OF_STOCK'], purchasable: false })],
      }],
    });
    expect(subtotalLabel(c)).toBe('BZ$20');
  });
});

describe('cartApi', () => {
  it('uses the existing cart routes and verbs', async () => {
    const calls: string[] = [];
    const rec = (m: string) => async (p: string, b?: unknown) => {
      calls.push(`${m} ${p} ${JSON.stringify(b ?? null)}`);
      return {} as never;
    };
    const api = cartApi({ get: rec('GET'), post: rec('POST'), patch: rec('PATCH'), delete: rec('DELETE') } as never);
    await api.get();
    await api.add('p1', 'v1', 1);
    await api.add('p2', null);
    await api.setQuantity('i1', 3);
    await api.remove('i1');
    expect(calls).toEqual([
      'GET /cart null',
      'POST /cart/items {"productId":"p1","variantId":"v1","quantity":1}',
      'POST /cart/items {"productId":"p2","variantId":null,"quantity":1}',
      'PATCH /cart/items/i1 {"quantity":3}',
      'DELETE /cart/items/i1 null',
    ]);
  });
});

describe('empty cart', () => {
  it('is decided by the API line count', () => {
    expect(isCartEmpty(cart({ distinctItemCount: 0 }))).toBe(true);
    expect(isCartEmpty(cart())).toBe(false);
  });
});

describe('line notes', () => {
  it('names the API issue and says the line is left out of the subtotal', () => {
    expect(lineNote(line({ issues: ['OUT_OF_STOCK'], purchasable: false }))).toBe('Out of stock. Not included in the subtotal.');
  });
  it('an unknown issue code is still shown', () => {
    expect(issueText('SOMETHING_NEW')).toBe('This item has a problem.');
  });
  it('reports a price change with both prices from the API', () => {
    expect(lineNote(line({ priceChanged: true, unitPriceMinorSnapshot: 1000, unitPriceMinor: 1200 }))).toBe(
      'Price changed from BZ$10 to BZ$12.',
    );
  });
  it('a clean line has no note', () => {
    expect(lineNote(line())).toBeNull();
  });
});

describe('selectedPrice follows the SELECTED variant, not the product default', () => {
  const product = { priceMinor: 1000, salePriceMinor: null, currency: 'BZD' };
  it('variant with its own price shows that price', () => {
    expect(selectedPrice(product, { priceMinor: 1500, salePriceMinor: null }).current).toBe('BZ$15');
  });
  it('variant sale beats variant price', () => {
    expect(selectedPrice(product, { priceMinor: 1500, salePriceMinor: 1200 })).toEqual({ current: 'BZ$12', was: 'BZ$15' });
  });
  it('variant with neither inherits the product price', () => {
    expect(selectedPrice(product, { priceMinor: null, salePriceMinor: null }).current).toBe('BZ$10');
  });
  it('no variant selected shows the product price', () => {
    expect(selectedPrice({ ...product, salePriceMinor: 800 }, null)).toEqual({ current: 'BZ$8', was: 'BZ$10' });
  });
  it('a missing price is stated, not guessed', () => {
    expect(selectedPrice({ priceMinor: null, salePriceMinor: null, currency: 'BZD' }, null).current).toBe('Price not available');
  });
});

describe('addState uses the SELECTED variant availability', () => {
  it('needs an option chosen when the product has variants', () => {
    expect(addState(true, null, avail())).toEqual({ ok: false, reason: 'Choose an option' });
  });
  it('the chosen variant decides, not the product-level flag', () => {
    expect(addState(true, { availability: avail({ outOfStock: true }) }, avail())).toEqual({ ok: false, reason: 'Out of stock' });
    expect(addState(true, { availability: avail() }, avail({ outOfStock: true }))).toEqual({ ok: true, reason: null });
  });
  it('a product without variants uses the product availability', () => {
    expect(addState(false, null, avail({ outOfStock: true })).ok).toBe(false);
    expect(addState(false, null, avail()).ok).toBe(true);
  });
});

describe('selectedPrice and the shared rule cannot disagree', () => {
  const prices = [null, 0, 800, 1000, 1500];
  it('over every combination, the amount shown is the shared effectiveUnitPrice', () => {
    for (const pp of prices) for (const ps of prices) for (const vp of prices) for (const vs of prices) {
      if (pp === null) continue;
      const product = { priceMinor: pp, salePriceMinor: ps, currency: 'BZD' };
      for (const variant of [null, { priceMinor: vp, salePriceMinor: vs }]) {
        expect(selectedPrice(product, variant).current).toBe(
          formatPrice(effectiveUnitPrice<number | null>(product, variant), 'BZD'),
        );
      }
    }
  });
});

describe('cartErrorMessage', () => {
  it('a non-customer is told a customer account is required', () => {
    const e = new ApiError('server', 'You do not have an approved role for this action.', 403);
    expect(cartErrorMessage(e, 'x')).toBe('A customer account is required to use the cart.');
  });
  it('other 403s keep the server message (e.g. a suspended account)', () => {
    expect(cartErrorMessage(new ApiError('server', 'Account is suspended or deactivated.', 403), 'x')).toBe('Account is suspended or deactivated.');
  });
  it('other failures keep their own message, or the fallback for non-errors', () => {
    expect(cartErrorMessage(new ApiError('server', 'Only 2 in stock.', 400), 'x')).toBe('Only 2 in stock.');
    expect(cartErrorMessage('boom', 'fallback')).toBe('fallback');
  });
});

describe('one money form across the app', () => {
  it('separates thousands and drops cents only when there are none, as job and property figures do', () => {
    expect(formatPrice(150000, 'BZD')).toBe('BZ$1,500');
    expect(formatPrice(150050, 'BZD')).toBe('BZ$1,500.50');
    expect(formatPrice(150000, 'USD')).toBe('US$1,500');
  });
});
