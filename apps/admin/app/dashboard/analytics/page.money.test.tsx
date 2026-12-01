// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AnalyticsPage from './page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins the EXACT money strings the analytics
 * screen prints today (via lib/money.ts money()). Nothing here is a statement
 * of what the output SHOULD be -- it records what it IS, so a later change to
 * the shared formatter can be reviewed output by output.
 *
 * MDF-1626-follow-up (ADMIN-ANALYTICS-SETTLEMENTS-CURRENCY-BLIND-AGGREGATION):
 * the API now groups every money figure by currency instead of assuming BZD.
 * With real data that is exactly one BZD entry, so the rendered output below
 * is UNCHANGED from before this fix — same labels, same "BZ$" values, same
 * card count. A second test further down adds a USD entry alongside the BZD
 * one and proves it renders as its own tile/row, never blended into BZD.
 */

const OVERVIEW = {
  gmvByCurrency: [{ currency: 'BZD', gmvMinor: 123456, paidOrders: 7, aovMinor: 5 }], // -> $1234.56 / $0.05
  paidOrders: 7,
  totalOrders: 9,
  cancelledOrders: 1,
  unitsSold: 40,
  settlementByCurrency: [{ currency: 'BZD', platformRevenueMinor: 250000, vendorNetMinor: 111111, settledGrossMinor: 222222 }], // -> $2500.00; vendorNet/settledGross not rendered
  approvedVendors: 3,
  approvedDrivers: 2,
  totalCustomers: 11,
  publishedProducts: 12,
  reviewCount: 0,
  avgRating: 0,
};

const SALES = {
  days: 30,
  byCurrency: [
    {
      currency: 'BZD',
      series: [
        { date: '2026-11-01', orders: 3, grossMinor: 123456 },
        { date: '2026-11-02', orders: 0, grossMinor: 0 },
        { date: '2026-11-03', orders: 1, grossMinor: 5 },
      ],
    },
  ],
};
// total gross = 123461 -> $1234.61 ; peak = 123456 -> $1234.56

const TOP_PRODUCTS = [
  { productId: 'p1', title: 'Conch Fritters', currency: 'BZD', unitsSold: 4, revenueMinor: 777700 }, // BZ$7777.00
  { productId: 'p2', title: 'Free Sample', currency: 'BZD', unitsSold: 1, revenueMinor: 0 }, // BZ$0.00
];

const TOP_VENDORS = [
  { vendorProfileId: 'v1', businessName: 'Ambergris Grill', currency: 'BZD', orders: 5, revenueMinor: 654321 }, // BZ$6543.21
  { vendorProfileId: 'v2', businessName: 'Tiny Stall', currency: 'BZD', orders: 1, revenueMinor: 9 }, // BZ$0.09
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(sales: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/analytics/overview')) return jsonResponse(200, OVERVIEW);
      if (url.includes('/api/admin/analytics/top-products')) return jsonResponse(200, TOP_PRODUCTS);
      if (url.includes('/api/admin/analytics/top-vendors')) return jsonResponse(200, TOP_VENDORS);
      if (url.includes('/api/admin/analytics/sales')) return jsonResponse(200, sales);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<AnalyticsPage />);
  });
  await settle();
}

/** Text of the big value <p> that sits under a KPI card's label <p>. */
function kpi(label: string): string {
  const labelEl = Array.from(document.body.querySelectorAll('p')).find((p) => p.textContent === label);
  if (!labelEl) throw new Error(`KPI ${label} not found`);
  return labelEl.nextElementSibling?.textContent ?? '';
}

function sectionRows(ariaLabel: string): string[][] {
  const section = document.body.querySelector(`section[aria-label="${ariaLabel}"]`);
  if (!section) throw new Error(`section ${ariaLabel} not found`);
  return Array.from(section.querySelectorAll('tbody tr')).map((tr) =>
    Array.from(tr.querySelectorAll('td')).map((td) => td.textContent ?? ''),
  );
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('analytics page money output today (bare "$")', () => {
  it('KPI cards: GMV (page.tsx:160), Platform revenue (:161), Avg order value (:163)', async () => {
    stubFetch(SALES);
    await mount();
    expect(kpi('GMV')).toBe('BZ$1234.56');
    expect(kpi('Platform revenue')).toBe('BZ$2500.00');
    expect(kpi('Avg order value')).toBe('BZ$0.05');
  });

  it('sales chart: header Total gross (:281) and the chart aria-label summary (:275)', async () => {
    stubFetch(SALES);
    await mount();
    const totalGross = Array.from(document.body.querySelectorAll('span')).find((s) => s.textContent?.startsWith('Total gross'));
    expect(totalGross?.textContent).toBe('Total gross BZ$1234.61');
    const chart = document.body.querySelector('[role="img"]');
    expect(chart?.getAttribute('aria-label')).toBe(
      'Daily gross sales from Nov 1 to Nov 3. Total BZ$1234.61 across 4 orders. Peak day BZ$1234.56.',
    );
  });

  it('sales chart: hover tooltip per-day gross (:315) for a normal, a zero and a 5-cent day', async () => {
    stubFetch(SALES);
    await mount();
    const bars = Array.from(document.body.querySelectorAll('.flex.h-56.items-end > div')) as HTMLElement[];
    expect(bars).toHaveLength(3);
    const expected = ['BZ$1234.56', 'BZ$0.00', 'BZ$0.05'];
    for (let i = 0; i < bars.length; i++) {
      await act(async () => {
        bars[i]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }));
      });
      const tip = bars[i]!.querySelector('.pointer-events-none');
      expect(tip, `tooltip for bar ${i}`).not.toBeNull();
      // tooltip children: [date, money, orders]
      expect(tip!.children[1]!.textContent).toBe(expected[i]);
      await act(async () => {
        bars[i]!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }));
      });
    }
  });

  it('all-zero sales period still prints "$0.00" as Total gross, and the aria-label has no money', async () => {
    stubFetch({ days: 30, byCurrency: [{ currency: 'BZD', series: [{ date: '2026-11-01', orders: 0, grossMinor: 0 }, { date: '2026-11-02', orders: 0, grossMinor: 0 }] }] });
    await mount();
    const totalGross = Array.from(document.body.querySelectorAll('span')).find((s) => s.textContent?.startsWith('Total gross'));
    expect(totalGross?.textContent).toBe('Total gross BZ$0.00');
    expect(document.body.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('No sales in this period across 2 days.');
  });

  it('Top products Revenue column (:400)', async () => {
    stubFetch(SALES);
    await mount();
    expect(sectionRows('Top products')).toEqual([
      ['Conch Fritters', '4', 'BZ$7777.00'],
      ['Free Sample', '1', 'BZ$0.00'],
    ]);
  });

  it('Top vendors Revenue column (:439)', async () => {
    stubFetch(SALES);
    await mount();
    expect(sectionRows('Top vendors')).toEqual([
      ['Ambergris Grill', '5', 'BZ$6543.21'],
      ['Tiny Stall', '1', 'BZ$0.09'],
    ]);
  });
});

describe('a USD entry renders as its own tile/row, never blended into BZD', () => {
  const OVERVIEW_USD = {
    ...OVERVIEW,
    gmvByCurrency: [...OVERVIEW.gmvByCurrency, { currency: 'USD', gmvMinor: 50000, paidOrders: 2, aovMinor: 25000 }],
    settlementByCurrency: [...OVERVIEW.settlementByCurrency, { currency: 'USD', platformRevenueMinor: 1000, vendorNetMinor: 0, settledGrossMinor: 0 }],
  };
  const SALES_USD = {
    days: 30,
    byCurrency: [...SALES.byCurrency, { currency: 'USD', series: [{ date: '2026-11-01', orders: 1, grossMinor: 50000 }] }],
  };
  const TOP_PRODUCTS_USD = [...TOP_PRODUCTS, { productId: 'p3', title: 'Lobster Plate', currency: 'USD', unitsSold: 1, revenueMinor: 50000 }];
  const TOP_VENDORS_USD = [...TOP_VENDORS, { vendorProfileId: 'v3', businessName: 'Reef Dive Shop', currency: 'USD', orders: 1, revenueMinor: 50000 }];

  function stubFetchUsd() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/admin/analytics/overview')) return jsonResponse(200, OVERVIEW_USD);
        if (url.includes('/api/admin/analytics/top-products')) return jsonResponse(200, TOP_PRODUCTS_USD);
        if (url.includes('/api/admin/analytics/top-vendors')) return jsonResponse(200, TOP_VENDORS_USD);
        if (url.includes('/api/admin/analytics/sales')) return jsonResponse(200, SALES_USD);
        return jsonResponse(404, { message: 'not mocked: ' + url });
      }),
    );
  }

  it('KPI cards: BZD tiles unchanged, a second US$ tile appears for GMV/platform revenue/avg order value', async () => {
    stubFetchUsd();
    await mount();
    const gmvValues = Array.from(document.body.querySelectorAll('p'))
      .filter((p) => p.textContent === 'GMV')
      .map((p) => p.nextElementSibling?.textContent);
    expect(gmvValues).toEqual(['BZ$1234.56', 'US$500.00']);
    const platformValues = Array.from(document.body.querySelectorAll('p'))
      .filter((p) => p.textContent === 'Platform revenue')
      .map((p) => p.nextElementSibling?.textContent);
    expect(platformValues).toEqual(['BZ$2500.00', 'US$10.00']);
    const aovValues = Array.from(document.body.querySelectorAll('p'))
      .filter((p) => p.textContent === 'Avg order value')
      .map((p) => p.nextElementSibling?.textContent);
    expect(aovValues).toEqual(['BZ$0.05', 'US$250.00']);
  });

  it('sales chart: a separate US$ chart appears, labelled with its currency, BZD chart unaffected', async () => {
    stubFetchUsd();
    await mount();
    const totals = Array.from(document.body.querySelectorAll('span')).filter((s) => s.textContent?.startsWith('Total gross'));
    expect(totals.map((s) => s.textContent)).toEqual(['Total gross BZ$1234.61', 'Total gross US$500.00']);
    expect(document.body.textContent).toContain('USD');
  });

  it('Top products/vendors: a USD row appears alongside the BZD rows, each priced in its own currency', async () => {
    stubFetchUsd();
    await mount();
    expect(sectionRows('Top products')).toEqual([
      ['Conch Fritters', '4', 'BZ$7777.00'],
      ['Free Sample', '1', 'BZ$0.00'],
      ['Lobster Plate', '1', 'US$500.00'],
    ]);
    expect(sectionRows('Top vendors')).toEqual([
      ['Ambergris Grill', '5', 'BZ$6543.21'],
      ['Tiny Stall', '1', 'BZ$0.09'],
      ['Reef Dive Shop', '1', 'US$500.00'],
    ]);
  });
});
