import { describe, expect, it } from 'vitest';
import { createAttemptKeys, type AttemptStorage, type StoredAttempt } from './attempt-key';
import { ApiError } from './http';
import {
  CONNECTION_LOST_MESSAGE,
  addressProblem,
  attemptFingerprint,
  affordability,
  buildCheckoutRequest,
  checkoutApi,
  emptyAddress,
  placeErrorText,
  placeOrder,
  type AddressForm,
  type Method,
} from './checkout';
import type { CartView } from './cart';

const cart = (vendors = ['v1', 'v2'], qty = 1): CartView =>
  ({
    id: 'c', currency: 'BZD', itemCount: 2, distinctItemCount: 2, subtotalMinor: 3000, hasPriceChanges: false, hasUnavailableItems: false,
    vendors: vendors.map((id) => ({ vendorProfileId: id, businessName: id, storeStatus: 'OPEN', subtotalMinor: 1500, itemCount: 1, items: [{ productId: `p-${id}`, variantId: null, quantity: qty }] })),
  }) as CartView;
const choices = (methods: Record<string, Method>, notes: Record<string, string> = {}, instructions: Record<string, string> = {}) => ({ methods, notes, instructions });
const addr = (o: Partial<AddressForm> = {}): AddressForm => ({ ...emptyAddress(), fullName: ' Ana ', phone: ' 600 ', addressLine1: ' 1 Main ', city: ' Belize City ', ...o });

function memory(): AttemptStorage {
  let v: StoredAttempt | null = null;
  return { read: async () => v, write: async (a) => void (v = a), clear: async () => void (v = null) };
}

describe('request body', () => {
  it('pickup only: no address is sent, empty notes are omitted (never empty strings)', () => {
    const r = buildCheckoutRequest(cart(), choices({ v1: 'PICKUP', v2: 'PICKUP' }, { v1: '   ' }), addr(), true);
    const wire = JSON.parse(JSON.stringify(r));
    expect(wire).toEqual({
      vendors: [
        { vendorProfileId: 'v1', deliveryMethod: 'PICKUP' },
        { vendorProfileId: 'v2', deliveryMethod: 'PICKUP' },
      ],
      payWithWallet: true,
    });
    expect(wire).not.toHaveProperty('deliveryAddress');
  });

  it('delivery: the address is sent trimmed, and empty optional fields are omitted, not empty strings', () => {
    const r = buildCheckoutRequest(cart(['v1']), choices({ v1: 'DELIVERY' }, { v1: ' hi ' }, { v1: ' gate ' }), addr({ addressLine2: '  ' }), false);
    const wire = JSON.parse(JSON.stringify(r));
    expect(wire.deliveryAddress).toEqual({ fullName: 'Ana', phone: '600', addressLine1: '1 Main', city: 'Belize City', district: 'BELIZE' });
    expect(wire.deliveryAddress).not.toHaveProperty('addressLine2');
    expect(wire.vendors[0]).toEqual({ vendorProfileId: 'v1', deliveryMethod: 'DELIVERY', customerNotes: 'hi', deliveryInstructions: 'gate' });
    expect(wire.payWithWallet).toBe(false);
  });

  it('delivery instructions are only sent for a store that delivers', () => {
    const r = buildCheckoutRequest(cart(), choices({ v1: 'DELIVERY', v2: 'PICKUP' }, {}, { v1: 'a', v2: 'b' }), addr(), true);
    expect(r.vendors.map((v) => v.deliveryInstructions)).toEqual(['a', undefined]);
  });
});

describe('address', () => {
  it('names what is missing', () => {
    expect(addressProblem(addr({ fullName: ' ' }))).toMatch(/name/);
    expect(addressProblem(addr({ phone: '' }))).toMatch(/phone/);
    expect(addressProblem(addr({ city: '' }))).toMatch(/city/);
    expect(addressProblem(addr({ addressLine1: '' }))).toMatch(/street address/);
    expect(addressProblem(addr())).toBeNull();
  });
});

describe('affordability', () => {
  const w = (availableMinor: number) => ({ currency: 'BZD', availableMinor, onHoldMinor: 0, totalMinor: availableMinor, status: 'ACTIVE' as const, exists: true });
  it('unknown without a wallet; sufficient at exactly the total; a short balance says what it holds and what is needed', () => {
    expect(affordability(1000, null, 'BZD')).toEqual({ known: false });
    expect(affordability(1000, w(1000), 'BZD')).toMatchObject({ known: true, sufficient: true, message: null });
    const short = affordability(1000, w(999), 'BZD');
    expect(short).toMatchObject({ known: true, sufficient: false });
    expect((short as { message: string }).message).toBe('Your wallet balance is BZ$9.99. This order requires BZ$10.00.');
  });
  it('never compares across currencies: a bigger number in another currency is not "enough", and a smaller one is not "short"', () => {
    for (const held of [5000, 1]) {
      expect(affordability(1000, { ...w(held), currency: 'USD' }, 'BZD')).toEqual({
        known: false,
        message: 'Your wallet balance is in US$ and this order is in BZ$, so we can’t compare them here.',
      });
    }
  });
});

describe('error words', () => {
  it('a dropped connection is the honest "we do not know", never a guess', () => {
    expect(placeErrorText(new ApiError('network', 'No connection to the server.'))).toBe(CONNECTION_LOST_MESSAGE);
    expect(placeErrorText(new TypeError('x'))).toBe(CONNECTION_LOST_MESSAGE);
  });
  it('a server refusal is shown in its own words', () => {
    expect(placeErrorText(new ApiError('server', 'Insufficient wallet balance.', 400))).toBe('Insufficient wallet balance.');
  });
});

/** Records every POST /checkout key. `failFirst` simulates a dropped connection on the first call. */
function recorder(failFirst = false) {
  const keys: string[] = [];
  let calls = 0;
  const api = checkoutApi({
    get: async () => ({}) as never,
    post: async (_p: string, _b?: unknown, headers?: Record<string, string>) => {
      keys.push(headers?.['idempotency-key'] ?? '');
      if (failFirst && ++calls === 1) throw new ApiError('network', 'No connection to the server.');
      return { id: 'o1' } as never;
    },
  } as never);
  return { keys, api };
}

describe('placing the order (the double-charge guard)', () => {
  const base = () => buildCheckoutRequest(cart(['v1']), choices({ v1: 'PICKUP' }), addr(), true);

  it('a retry of the SAME request after a lost connection sends the SAME key', async () => {
    const { keys, api } = recorder(true);
    const k = createAttemptKeys(memory());
    await expect(placeOrder(api, k, base(), cart(['v1']))).rejects.toBeInstanceOf(ApiError);
    await placeOrder(api, k, base(), cart(['v1']));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('a retry after the request CHANGES sends a DIFFERENT key', async () => {
    const { keys, api } = recorder(true);
    const k = createAttemptKeys(memory());
    await expect(placeOrder(api, k, base(), cart(['v1']))).rejects.toBeInstanceOf(ApiError);
    const changed = buildCheckoutRequest(cart(['v1']), choices({ v1: 'PICKUP' }, { v1: 'now with a note' }), addr(), true);
    await placeOrder(api, k, changed, cart(['v1']));
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('paying vs placing without paying is a different attempt, with a different key', async () => {
    const { keys, api } = recorder(true);
    const k = createAttemptKeys(memory());
    await expect(placeOrder(api, k, base(), cart(['v1']))).rejects.toBeInstanceOf(ApiError);
    await placeOrder(api, k, buildCheckoutRequest(cart(['v1']), choices({ v1: 'PICKUP' }), addr(), false), cart(['v1']));
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('the key survives the app being killed mid-request (new instance, same device storage)', async () => {
    const storage = memory();
    const { keys, api } = recorder(true);
    await expect(placeOrder(api, createAttemptKeys(storage), base(), cart(['v1']))).rejects.toBeInstanceOf(ApiError);
    await placeOrder(api, createAttemptKeys(storage), base(), cart(['v1']));
    expect(keys[1]).toBe(keys[0]);
  });

  it('the SAME request for DIFFERENT items (same stores, method, address, pay path) is a different attempt with a different key', async () => {
    const { keys, api } = recorder(true);
    const k = createAttemptKeys(memory());
    await expect(placeOrder(api, k, base(), cart(['v1'], 1))).rejects.toBeInstanceOf(ApiError);
    await placeOrder(api, k, base(), cart(['v1'], 2)); // same body, quantity changed in the cart
    expect(keys[1]).not.toBe(keys[0]);
    expect(attemptFingerprint(base(), cart(['v1'], 1))).not.toBe(attemptFingerprint(base(), cart(['v1'], 2)));
    expect(attemptFingerprint(base(), cart(['v1'], 1))).toBe(attemptFingerprint(base(), cart(['v1'], 1)));
  });

  it('a stored attempt stays small even with the longest notes (so secure storage never refuses it)', () => {
    const long = 'x'.repeat(1000);
    const request = buildCheckoutRequest(cart(['v1', 'v2', 'v3']), choices({ v1: 'PICKUP', v2: 'PICKUP', v3: 'PICKUP' }, { v1: long, v2: long, v3: long }), addr(), true);
    expect(JSON.stringify(request).length).toBeGreaterThan(3000);
    expect(attemptFingerprint(request, cart(['v1', 'v2', 'v3'])).length).toBeLessThan(40);
  });

  it('paying vs placing without paying differ in the fingerprint itself (payWithWallet is part of it)', () => {
    const c = cart(['v1']);
    const a = buildCheckoutRequest(c, choices({ v1: 'PICKUP' }), addr(), true);
    const b = buildCheckoutRequest(c, choices({ v1: 'PICKUP' }), addr(), false);
    expect(attemptFingerprint(a, c)).not.toBe(attemptFingerprint(b, c));
  });

  it('a COMPLETED order clears the key, so the next identical order is a new attempt', async () => {
    const { keys, api } = recorder();
    const k = createAttemptKeys(memory());
    await placeOrder(api, k, base(), cart(['v1']));
    await placeOrder(api, k, base(), cart(['v1']));
    expect(keys[1]).not.toBe(keys[0]);
  });
});
