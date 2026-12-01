import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const routes: Record<string, unknown | (() => unknown)> = {};

async function answer(method: string, path: string, body?: any) {
  calls.push({ method, path, body });
  const r = routes[`${method} ${path}`];
  if (r === undefined) throw new Error(`unmocked ${method} ${path}`);
  const v = typeof r === 'function' ? (r as () => unknown)() : r;
  if (v instanceof Error) throw v;
  return v;
}
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useFocusEffect: () => {},
  useLocalSearchParams: () => ({ id: 'o1' }),
}));
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: (p: string) => answer('GET', p),
    post: (p: string, b?: any) => answer('POST', p, b),
  },
}));

import { ApiError } from '../lib/http';
import OrderDetailScreen from '../app/orders/[id]';

const refusal = (m: string) => new ApiError('server', m, 400);
const vendorOrder = (o: Record<string, unknown> = {}) => ({
  id: 'vo1', orderNumber: 'BML-1-A', status: 'PENDING', deliveryMethod: 'DELIVERY', customerNotes: null, currency: 'BZD', itemCount: 1, subtotalMinor: 1000,
  vendor: { businessName: 'River Store', slug: 'river' }, items: [], delivery: { id: 'd1', status: 'PENDING_ASSIGNMENT', feeMinor: 0, freeApplied: true, estimate: null, instructions: null }, ...o,
});
const order = (o: Record<string, unknown> = {}, vo: Record<string, unknown> = {}) => ({
  id: 'o1', orderNumber: 'BML-1', status: 'PENDING', currency: 'BZD', itemCount: 1, subtotalMinor: 1000, deliveryFeeMinor: 0, totalMinor: 1000,
  placedAt: '2027-01-02T00:00:00Z', deliveryAddress: null, vendorOrders: [vendorOrder(vo)], ...o,
});
const tracking = { id: 'd1', status: 'PENDING_ASSIGNMENT', statusLabel: 'Awaiting driver', stage: null, stageLabel: null, driver: null, vehicle: null, estimate: null, timeline: [] };
const of = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

beforeEach(() => {
  cleanup();
  calls.length = 0;
  for (const k of Object.keys(routes)) delete routes[k];
  routes['GET /deliveries/d1'] = tracking;
});

describe('the delivery code', () => {
  it('is hidden until asked for, then shows the value the API returned', async () => {
    routes['GET /orders/o1'] = order();
    routes['GET /deliveries/d1/pin'] = { deliveryPin: '4821', verificationStatus: 'PENDING', status: 'ARRIVING' };
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Show delivery code'));
    expect(await screen.findByLabelText('Delivery code 4821')).toBeTruthy();
    expect(screen.getByText('Share this code with your driver on arrival.')).toBeTruthy();
    expect(of('GET', '/deliveries/d1/pin')).toHaveLength(1);
  });
  it('says verified, and shows no code, once the driver has used it', async () => {
    routes['GET /orders/o1'] = order();
    routes['GET /deliveries/d1/pin'] = { deliveryPin: '4821', verificationStatus: 'VERIFIED', status: 'DELIVERED' };
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Show delivery code'));
    expect(await screen.findByText('Delivery code verified.')).toBeTruthy();
    expect(screen.queryByLabelText('Delivery code 4821')).toBeNull();
  });
  it("shows the server's own words when it will not reveal the code", async () => {
    routes['GET /orders/o1'] = order();
    routes['GET /deliveries/d1/pin'] = refusal('Delivery not found.');
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Show delivery code'));
    expect(await screen.findByText('Delivery not found.')).toBeTruthy();
    expect(screen.getByText('Show delivery code')).toBeTruthy();
  });
});

describe('the store pickup code', () => {
  const pickup = { deliveryMethod: 'PICKUP', delivery: null };
  it('shows the code while the order is ready for pickup', async () => {
    routes['GET /orders/o1'] = order({}, pickup);
    routes['GET /orders/vendor-orders/vo1/pickup-pin'] = { vendorOrderId: 'vo1', status: 'READY_FOR_PICKUP', pickupPin: '7314', pickedUpAt: null };
    render(<OrderDetailScreen />);
    expect(await screen.findByLabelText('Pickup code 7314')).toBeTruthy();
    expect(screen.getByText('Show this code to the store to collect your order.')).toBeTruthy();
  });
  it('says collected once picked up, and shows nothing for any other state', async () => {
    routes['GET /orders/o1'] = order({}, pickup);
    routes['GET /orders/vendor-orders/vo1/pickup-pin'] = { vendorOrderId: 'vo1', status: 'PICKED_UP', pickupPin: null, pickedUpAt: '2027-01-03T10:00:00Z' };
    render(<OrderDetailScreen />);
    expect(await screen.findByText('Collected')).toBeTruthy();
    cleanup();
    routes['GET /orders/vendor-orders/vo1/pickup-pin'] = { vendorOrderId: 'vo1', status: 'PREPARING', pickupPin: '7314', pickedUpAt: null };
    render(<OrderDetailScreen />);
    await waitFor(() => expect(of('GET', '/orders/vendor-orders/vo1/pickup-pin').length).toBe(2));
    expect(screen.queryByText('Collected')).toBeNull();
    expect(screen.queryByText(/Pickup code/)).toBeNull(); // a code is shown only while READY_FOR_PICKUP, whatever else the payload carries
  });
  it('does not even ask for a pickup code on a delivery order', async () => {
    routes['GET /orders/o1'] = order();
    render(<OrderDetailScreen />);
    await screen.findByText('Show delivery code');
    expect(calls.filter((c) => c.path.includes('pickup-pin'))).toHaveLength(0);
  });
});

describe('cancel order', () => {
  it('asks first, cancels on the server, and shows the cancelled order with no cancel control', async () => {
    let cancelled = false;
    routes['GET /orders/o1'] = () => order({ status: cancelled ? 'CANCELLED' : 'PENDING' });
    routes['POST /orders/o1/cancel'] = () => { cancelled = true; return order({ status: 'CANCELLED' }); };
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Cancel order'));
    expect(of('POST', '/orders/o1/cancel')).toHaveLength(0); // asking is not cancelling
    expect(screen.getByText(/returned to your BML wallet balance/)).toBeTruthy();
    fireEvent.click(screen.getByText('Yes, cancel order'));
    await waitFor(() => expect(of('POST', '/orders/o1/cancel')).toHaveLength(1));
    expect(await screen.findByText('Cancelled')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Cancel order')).toBeNull());
  });
  it('keep order sends nothing', async () => {
    routes['GET /orders/o1'] = order();
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Cancel order'));
    fireEvent.click(screen.getByText('Keep order'));
    expect(of('POST', '/orders/o1/cancel')).toHaveLength(0);
    expect(screen.getByText('Cancel order')).toBeTruthy();
  });
  it("shows the server's own refusal, in its words, when the window has closed", async () => {
    routes['GET /orders/o1'] = order(); // looked cancellable when loaded...
    routes['POST /orders/o1/cancel'] = refusal('This order can no longer be cancelled because a store has started preparing it.'); // ...not now
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Cancel order'));
    fireEvent.click(screen.getByText('Yes, cancel order'));
    expect(await screen.findByText('This order can no longer be cancelled because a store has started preparing it.')).toBeTruthy();
  });
  it('offers cancel on an order whose store has started preparing it, and shows the server refusal verbatim', async () => {
    // OrderStatus is only PENDING | CANCELLED, so the order itself is still PENDING. Web hides cancel once any store order has
    // left PENDING; the phone holds no copy of that rule, so it still offers the control and the server decides, in its words.
    const words = 'The store has already started preparing this order, so it can no longer be cancelled.';
    routes['GET /orders/o1'] = order({ status: 'PENDING' }, { status: 'PREPARING' });
    routes['POST /orders/o1/cancel'] = refusal(words);
    render(<OrderDetailScreen />);
    fireEvent.click(await screen.findByText('Cancel order'));
    fireEvent.click(screen.getByText('Yes, cancel order'));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(of('POST', '/orders/o1/cancel')).toHaveLength(1);
  });
  it('an order that is already cancelled offers no cancel', async () => {
    routes['GET /orders/o1'] = order({ status: 'CANCELLED' });
    render(<OrderDetailScreen />);
    await screen.findByText('Cancelled');
    expect(screen.queryByText('Cancel order')).toBeNull();
  });
});
