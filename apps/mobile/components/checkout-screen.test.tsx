import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Posted = { path: string; body: any; headers?: Record<string, string> };
const posted: Posted[] = [];
const replaced: string[] = [];
let cart: unknown;
let wallet: unknown;
let quote: unknown;
let checkoutResult: (() => unknown) | null = null;
let stored: { key: string; fingerprint: string } | null = null;

vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: () => {}, replace: (p: string) => replaced.push(p) }),
  useFocusEffect: () => {},
}));
vi.mock('../lib/attempt-storage', () => ({
  checkoutAttemptStorage: {
    read: async () => stored,
    write: async (a: { key: string; fingerprint: string }) => void (stored = a),
    clear: async () => void (stored = null),
  },
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      if (path === '/cart') return cart;
      if (path === '/wallet') {
        if (wallet instanceof Error) throw wallet;
        return wallet;
      }
      throw new Error(`unmocked GET ${path}`);
    },
    post: async (path: string, body: any, headers?: Record<string, string>) => {
      posted.push({ path, body, headers });
      if (path === '/checkout/delivery-quote') return quote;
      if (path === '/checkout') {
        const r = checkoutResult!();
        if (r instanceof Error) throw r;
        return r;
      }
      throw new Error(`unmocked POST ${path}`);
    },
  },
}));

// Loads the screen and everything it imports while the file is collected, where no per-test
// timeout applies. Without it the first test paid that cost (seconds on a busy machine) out of
// its 5s, and when it timed out its still-running body rendered a second screen into the next
// tests. The dynamic imports in mount() then only re-evaluate already-transformed modules.
import '../app/checkout';

// ApiError is re-imported after each module reset (see mount) so `instanceof` agrees with the screen's copy.
let E: typeof import('../lib/http').ApiError;
let attemptFingerprint: typeof import('../lib/checkout').attemptFingerprint;

const line = { id: 'l1', productId: 'p1', variantId: null, title: 'Mango', slug: 'mango', variantTitle: null, variantLabel: null, imageUrl: null, currency: 'BZD', quantity: 2, unitPriceMinor: 500, unitPriceMinorSnapshot: 500, priceChanged: false, lineSubtotalMinor: 1000, available: 10, issues: [], purchasable: true };
const fullCart = (o: Record<string, unknown> = {}) => ({ id: 'c1', currency: 'BZD', itemCount: 2, distinctItemCount: 1, subtotalMinor: 1000, hasPriceChanges: false, hasUnavailableItems: false, vendors: [{ vendorProfileId: 'v1', businessName: 'Fruit Co', storeStatus: 'OPEN', subtotalMinor: 1000, itemCount: 2, items: [line] }], ...o });
const walletOf = (availableMinor: number) => ({ currency: 'BZD', availableMinor, onHoldMinor: 0, totalMinor: availableMinor, status: 'ACTIVE', exists: true });
const q1 = (o: Record<string, unknown> = {}) => ({ district: 'BELIZE', subtotalMinor: 1000, deliveryFeeMinor: 300, totalMinor: 1300, vendors: [{ vendorProfileId: 'v1', businessName: 'Fruit Co', deliveryMethod: 'DELIVERY', deliverable: true, reason: null, feeMinor: 300, freeApplied: false, estimate: { minHours: 2, maxHours: 4, label: null }, minimumOrderMinor: null, ...o }] });

async function mount() {
  vi.resetModules();
  E = (await import('../lib/http')).ApiError;
  attemptFingerprint = (await import('../lib/checkout')).attemptFingerprint;
  const mod = await import('../app/checkout');
  const Screen = mod.default;
  render(<Screen />);
  await screen.findByText('Order summary');
}
const checkouts = () => posted.filter((p) => p.path === '/checkout');
const pay = () => fireEvent.click(screen.getByText(/with wallet$/));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  cleanup();
  posted.length = 0;
  replaced.length = 0;
  cart = fullCart();
  wallet = walletOf(5000);
  quote = q1();
  checkoutResult = () => ({ id: 'o1', replayed: false });
  stored = null;
});

describe('checkout screen', () => {
  it('a wallet in another currency is shown in its own currency and never judged against the total', async () => {
    wallet = { ...walletOf(1), currency: 'USD' };
    await mount();
    await screen.findByText('US$0.01');
    screen.getByText('Your wallet balance is in US$ and this order is in BZ$, so we can’t compare them here.');
    expect(screen.queryByText(/This order requires/)).toBeNull();
  });

  it('pickup: pays with the wallet, sends the wallet path and no address, and lands on the order', async () => {
    await mount();
    await screen.findByText('Wallet available');
    pay();
    await waitFor(() => expect(replaced).toEqual(['/orders/o1?placed=1']));
    expect(checkouts()).toHaveLength(1);
    expect(checkouts()[0]!.body.payWithWallet).toBe(true);
    expect(JSON.parse(JSON.stringify(checkouts()[0]!.body))).not.toHaveProperty('deliveryAddress');
    expect(checkouts()[0]!.headers?.['idempotency-key']).toBeTruthy();
  });

  it('placing without paying sends payWithWallet false', async () => {
    await mount();
    fireEvent.click(screen.getByText('Place order without paying now'));
    await waitFor(() => expect(checkouts()).toHaveLength(1));
    expect(checkouts()[0]!.body.payWithWallet).toBe(false);
  });

  it('a replayed order lands marked as the original, not a fresh order', async () => {
    checkoutResult = () => ({ id: 'o9', replayed: true });
    await mount();
    pay();
    await waitFor(() => expect(replaced).toEqual(['/orders/o9?replayed=1']));
  });

  it('delivery: asks for the address, shows the server quote, and will not send an incomplete address', async () => {
    await mount();
    expect(screen.queryByLabelText('Full name')).toBeNull();
    fireEvent.click(screen.getByLabelText('Fruit Co: Delivery'));
    await screen.findByLabelText('Full name');
    await screen.findByText(/Delivery: BZ\$3\.00 · Est\. 2h–4h/);
    expect(screen.getByText('BZ$13.00', { selector: 'div' })).toBeTruthy();
    pay();
    await screen.findByText(/name of whoever is receiving/);
    expect(checkouts()).toHaveLength(0);
  });

  it('delivery: a complete address is sent trimmed with empty optional parts omitted', async () => {
    await mount();
    fireEvent.click(screen.getByLabelText('Fruit Co: Delivery'));
    await screen.findByLabelText('Full name');
    change('Full name', ' Ana ');
    change('Phone', '600');
    change('Street address', '1 Main');
    change('City, town or village', 'Belize City');
    pay();
    await waitFor(() => expect(checkouts()).toHaveLength(1));
    expect(JSON.parse(JSON.stringify(checkouts()[0]!.body)).deliveryAddress).toEqual({ fullName: 'Ana', phone: '600', addressLine1: '1 Main', city: 'Belize City', district: 'BELIZE' });
  });

  it('a store that cannot deliver says why and blocks the order', async () => {
    quote = q1({ deliverable: false, reason: 'PICKUP_ONLY' });
    await mount();
    fireEvent.click(screen.getByLabelText('Fruit Co: Delivery'));
    await screen.findByText('This store does not offer delivery — choose Pickup.');
    pay();
    fireEvent.click(screen.getByText('Place order without paying now'));
    expect(checkouts()).toHaveLength(0);
  });

  it('an unaffordable wallet says what it holds and what is needed, and the wallet path is blocked', async () => {
    wallet = walletOf(500);
    await mount();
    await screen.findByText('Your wallet balance is BZ$5.00. This order requires BZ$10.00.');
    pay();
    expect(checkouts()).toHaveLength(0);
  });

  it('a server refusal is shown in its own words and nothing is navigated to', async () => {
    checkoutResult = () => new E('server', 'This store is closed.', 400);
    await mount();
    pay();
    await screen.findByText('This store is closed.');
    expect(replaced).toEqual([]);
  });

  it('unavailable items block the order', async () => {
    cart = fullCart({ hasUnavailableItems: true });
    await mount();
    await screen.findByText(/Some items are unavailable/);
    pay();
    expect(checkouts()).toHaveLength(0);
  });
});

describe('idempotency, through the screen (this spends money)', () => {
  it('a retry with DIFFERENT cart items (body unchanged) sends a DIFFERENT key, not the lost attempt\'s', async () => {
    let n = 0;
    checkoutResult = () => (++n === 1 ? new E('network', 'No connection to the server.') : { id: 'o1' });
    await mount();
    pay();
    await screen.findByText(/lost the connection/);
    cart = fullCart({ vendors: [{ vendorProfileId: 'v1', businessName: 'Fruit Co', storeStatus: 'OPEN', subtotalMinor: 1000, itemCount: 2, items: [{ ...line, productId: 'p2' }] }] });
    cleanup();
    await mount();
    pay();
    await waitFor(() => expect(checkouts()).toHaveLength(2));
    expect(checkouts()[1]!.body).toEqual(checkouts()[0]!.body);
    expect(checkouts()[1]!.headers?.['idempotency-key']).not.toBe(checkouts()[0]!.headers?.['idempotency-key']);
  });

  it('a retry of the SAME request after a lost connection sends the SAME key, with the honest message', async () => {
    let n = 0;
    checkoutResult = () => (++n === 1 ? new E('network', 'No connection to the server.') : { id: 'o1' });
    await mount();
    pay();
    await screen.findByText(/lost the connection before we could confirm this order/);
    expect(replaced).toEqual([]);
    pay();
    await waitFor(() => expect(checkouts()).toHaveLength(2));
    expect(checkouts()[1]!.headers?.['idempotency-key']).toBe(checkouts()[0]!.headers?.['idempotency-key']);
    expect(checkouts()[0]!.headers?.['idempotency-key']).toBeTruthy();
  });

  it('a retry after the request CHANGES (a note was added) sends a DIFFERENT key', async () => {
    let n = 0;
    checkoutResult = () => (++n === 1 ? new E('network', 'No connection to the server.') : { id: 'o1' });
    await mount();
    pay();
    await screen.findByText(/lost the connection/);
    change('Notes for Fruit Co', 'leave at the gate');
    pay();
    await waitFor(() => expect(checkouts()).toHaveLength(2));
    expect(checkouts()[1]!.headers?.['idempotency-key']).not.toBe(checkouts()[0]!.headers?.['idempotency-key']);
  });

  it('the key is saved to storage before the request is answered, and cleared once the order completes', async () => {
    let saw: unknown = 'unset';
    checkoutResult = () => {
      saw = stored;
      return { id: 'o1' };
    };
    await mount();
    pay();
    await waitFor(() => expect(replaced).toHaveLength(1));
    expect(saw).toMatchObject({ key: expect.any(String), fingerprint: expect.any(String) });
    expect(stored).toBeNull();
  });

  it('after the app is restarted mid-request, the same request reuses the stored key', async () => {
    await mount();
    pay();
    await waitFor(() => expect(replaced).toHaveLength(1));
    const first = checkouts()[0]!.headers?.['idempotency-key'];
    // simulate: the previous process died before it cleared; the same request is rebuilt in a new process
    stored = { key: 'survived-the-crash', fingerprint: attemptFingerprint(checkouts()[0]!.body, cart as never) };
    cleanup();
    posted.length = 0;
    await mount();
    pay();
    await waitFor(() => expect(checkouts()).toHaveLength(1));
    expect(first).not.toBe('survived-the-crash');
    expect(checkouts()[0]!.headers?.['idempotency-key']).toBe('survived-the-crash');
  });
});
