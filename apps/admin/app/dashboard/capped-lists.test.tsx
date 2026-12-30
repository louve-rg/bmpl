// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DispatchPage from './dispatch/page';
import DriversPage from './drivers/page';
import OrdersPage from './orders/page';
import SupportPage from './support/page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * MDF-1843: these four lists are cut off by the API at a fixed size, and the
 * screens showed the cut-off list as though it were everything.
 */
let root: Root | null = null;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const make = (n: number, row: (i: number) => object) => Array.from({ length: n }, (_, i) => row(i));
const at = '2026-12-01T12:00:00.000Z';

async function mount(element: React.ReactElement, answer: (url: string) => unknown) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => json(answer(String(input)))));
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(element);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return document.body.textContent ?? '';
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const SCREENS = [
  {
    name: 'dispatch',
    cap: 300,
    page: <DispatchPage />,
    url: '/api/admin/deliveries',
    row: (i: number) => ({ id: `d${i}`, orderNumber: `ORD-${i}`, status: 'PENDING', feeMinor: 100, createdAt: at }),
  },
  {
    name: 'drivers',
    cap: 300,
    page: <DriversPage />,
    url: '/api/admin/drivers',
    row: (i: number) => ({ id: `r${i}`, name: `Driver ${i}`, email: 'd@example.bz', availability: 'OFFLINE', vehicleCount: 0, approvedVehicles: 0 }),
  },
  {
    name: 'orders',
    cap: 200,
    page: <OrdersPage />,
    url: '/api/admin/orders',
    row: (i: number) => ({ id: `o${i}`, orderNumber: `ORD-${i}`, status: 'PENDING', itemCount: 1, totalMinor: 1, currency: 'BZD', placedAt: at, customer: 'C', customerEmail: 'c@example.bz', vendors: [] }),
  },
  {
    name: 'support',
    cap: 200,
    page: <SupportPage />,
    url: '/api/admin/support?status=OPEN',
    row: (i: number) => ({ id: `s${i}`, subject: `Case ${i}`, status: 'OPEN', requester: null, messageCount: 0, lastMessageAt: null, createdAt: at }),
  },
];

describe.each(SCREENS)('$name list', ({ cap, page, url, row }) => {
  const answer = (n: number) => (u: string) => {
    if (u.includes(url)) return make(n, row);
    if (u.includes('/api/admin/support?status=CLOSED')) return [];
    // Whatever the support screen opens first; the other screens ignore this.
    return { id: 's0', subject: 'Case 0', status: 'OPEN', participants: [], messages: [] };
  };

  it(`says it is cut off when the API returns its limit of ${cap}`, async () => {
    expect(await mount(page, answer(cap))).toContain(`Only the first ${cap}`);
  });

  it('says nothing when the whole list fits', async () => {
    expect(await mount(page, answer(cap - 1))).not.toContain('Only the first');
  });
});
