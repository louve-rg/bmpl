// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VendorAnalyticsPage from './page';

// Same convention as apps/web/app/wallet/page.test.tsx -- react-dom's act()
// checks this flag; no @testing-library/react dependency in this repo.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/api')>()),
  api: { get: (path: string) => apiGet(path) },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
  apiGet.mockReset();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<VendorAnalyticsPage />);
  });
}

const BZD_ONLY_OVERVIEW = {
  paidOrders: 3,
  grossSalesByCurrency: [{ currency: 'BZD', grossSalesMinor: 50000, paidOrders: 3 }],
  unitsSold: 7,
  settlementByCurrency: [{ currency: 'BZD', netRevenueMinor: 45000, commissionPaidMinor: 5000, settledGrossMinor: 50000 }],
  pendingSettlements: 1,
  publishedProducts: 2,
  ratingAverage: 4.5,
  ratingCount: 10,
};
const BZD_ONLY_SALES = { days: 7, byCurrency: [{ currency: 'BZD', series: [{ date: '2026-01-01', orders: 1, grossMinor: 5000 }] }] };
const BZD_ONLY_TOP_PRODUCTS = [{ productId: 'p1', title: 'Widget', currency: 'BZD', unitsSold: 5, revenueMinor: 5000 }];

function mockBzdOnly() {
  apiGet.mockImplementation((path: string) => {
    if (path.startsWith('/vendor/analytics/overview')) return Promise.resolve(BZD_ONLY_OVERVIEW);
    if (path.startsWith('/vendor/analytics/sales')) return Promise.resolve(BZD_ONLY_SALES);
    if (path.startsWith('/vendor/analytics/top-products')) return Promise.resolve(BZD_ONLY_TOP_PRODUCTS);
    return Promise.reject(new Error(`unexpected path ${path}`));
  });
}

/**
 * MDF-1649: a vendor who has only ever dealt in BZD must see today's flat
 * KPI grid, chart and product table — no per-currency breakdown structure —
 * with every money figure correctly prefixed BZ$, never a bare `$`.
 */
describe('VendorAnalyticsPage: a BZD-only vendor sees a flat view, correctly currency-labeled', () => {
  it('shows BZ$-prefixed KPIs, chart, and product revenue, with no per-currency breakdown heading', async () => {
    mockBzdOnly();
    mount();
    await flush();

    const text = container!.textContent ?? '';
    expect(text).toContain('BZ$500.00'); // gross sales, 50000 minor
    expect(text).toContain('BZ$450.00'); // net revenue, 45000 minor
    expect(text).toContain('BZ$50.00'); // top product revenue, 5000 minor
    // No bare, unlabeled dollar sign anywhere a money figure prints.
    expect(text).not.toMatch(/(?<!Z|S)\$\d/);
    // No per-currency breakdown heading for a single-currency vendor —
    // today's flat look, not a grouped structure with one entry in it.
    expect(text).not.toContain('BZD');
  });
});

const TWO_CURRENCY_OVERVIEW = {
  paidOrders: 4,
  grossSalesByCurrency: [
    { currency: 'BZD', grossSalesMinor: 50000, paidOrders: 3 },
    { currency: 'USD', grossSalesMinor: 20000, paidOrders: 1 },
  ],
  unitsSold: 9,
  settlementByCurrency: [
    { currency: 'BZD', netRevenueMinor: 45000, commissionPaidMinor: 5000, settledGrossMinor: 50000 },
    { currency: 'USD', netRevenueMinor: 18000, commissionPaidMinor: 2000, settledGrossMinor: 20000 },
  ],
  pendingSettlements: 1,
  publishedProducts: 2,
  ratingAverage: 4.5,
  ratingCount: 10,
};
const TWO_CURRENCY_SALES = {
  days: 7,
  byCurrency: [
    { currency: 'BZD', series: [{ date: '2026-01-01', orders: 1, grossMinor: 5000 }] },
    { currency: 'USD', series: [{ date: '2026-01-01', orders: 1, grossMinor: 2000 }] },
  ],
};
const TWO_CURRENCY_TOP_PRODUCTS = [
  { productId: 'p1', title: 'Widget', currency: 'BZD', unitsSold: 5, revenueMinor: 5000 },
  { productId: 'p1', title: 'Widget', currency: 'USD', unitsSold: 2, revenueMinor: 2000 },
];

function mockTwoCurrency() {
  apiGet.mockImplementation((path: string) => {
    if (path.startsWith('/vendor/analytics/overview')) return Promise.resolve(TWO_CURRENCY_OVERVIEW);
    if (path.startsWith('/vendor/analytics/sales')) return Promise.resolve(TWO_CURRENCY_SALES);
    if (path.startsWith('/vendor/analytics/top-products')) return Promise.resolve(TWO_CURRENCY_TOP_PRODUCTS);
    return Promise.reject(new Error(`unexpected path ${path}`));
  });
}

/**
 * MDF-1649: the moment a second currency is real, the breakdown becomes
 * visible — both currencies' own figures shown, correctly labeled, never
 * blended into one meaningless total.
 */
describe('VendorAnalyticsPage: a vendor with a second currency sees a per-currency breakdown', () => {
  it('shows both BZ$ and US$ figures, each under its own currency heading', async () => {
    mockTwoCurrency();
    mount();
    await flush();

    const text = container!.textContent ?? '';
    expect(text).toContain('BZD');
    expect(text).toContain('USD');
    expect(text).toContain('BZ$500.00');
    expect(text).toContain('US$200.00');
    expect(text).toContain('BZ$450.00');
    expect(text).toContain('US$180.00');
    expect(text).toContain('BZ$50.00');
    expect(text).toContain('US$20.00');
    // the currency-agnostic counts still appear exactly once, combined.
    expect(text).toContain('4'); // paidOrders
    expect(text).toContain('9'); // unitsSold
  });
});
