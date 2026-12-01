// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins what the order detail screen prints
 * for money today. Every line item / delivery / subtotal is a bare money();
 * only the order Total line gets a hand-appended currency CODE
 * (`${money(totalMinor)} ${order.currency}` -> "$2500.00 USD").
 * deliveryAddress is null throughout, so the map preview never mounts.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'order_1' }),
}));
vi.mock('leaflet', () => ({ default: {} }));
vi.mock('leaflet/dist/leaflet.css', () => ({}));

const { default: AdminOrderDetailPage } = await import('./page');

type Fixture = {
  currency: string;
  deliveryMethod: 'PICKUP' | 'DELIVERY';
  delivery: { status: string; feeMinor: number; freeApplied: boolean; estimate: null; instructions: null } | null;
  items: Array<{ unitPriceMinor: number; quantity: number; subtotalMinor: number; title: string }>;
  subtotalMinor: number;
  deliveryFeeMinor: number;
  totalMinor: number;
};

function build(f: Fixture) {
  return {
    id: 'order_1',
    orderNumber: 'ORD-ABC123',
    status: 'PENDING',
    itemCount: f.items.length,
    subtotalMinor: f.subtotalMinor,
    deliveryFeeMinor: f.deliveryFeeMinor,
    totalMinor: f.totalMinor,
    currency: f.currency,
    placedAt: '2026-11-01T12:00:00.000Z',
    customer: { name: 'Jane Customer', email: 'jane@example.bz' },
    deliveryAddress: null,
    vendorOrders: [
      {
        id: 'vo_1',
        orderNumber: 'ORD-ABC123-V1',
        status: 'PENDING',
        deliveryMethod: f.deliveryMethod,
        delivery: f.delivery,
        customerNotes: null,
        itemCount: f.items.length,
        subtotalMinor: f.subtotalMinor,
        vendor: { businessName: 'Ambergris Grill' },
        items: f.items.map((i) => ({
          productTitle: i.title,
          variantTitle: null,
          sku: null,
          unitPriceMinor: i.unitPriceMinor,
          quantity: i.quantity,
          subtotalMinor: i.subtotalMinor,
        })),
        originLocation: null,
      },
    ],
  };
}

const ITEMS = [
  { title: 'Widget', unitPriceMinor: 123456, quantity: 3, subtotalMinor: 370368 }, // $1234.56 x 3 / $3703.68
  { title: 'Gadget', unitPriceMinor: 5, quantity: 1, subtotalMinor: 5 }, // $0.05 x 1 / $0.05
  { title: 'Freebie', unitPriceMinor: 0, quantity: 2, subtotalMinor: 0 }, // $0.00 x 2 / $0.00
];

let current: ReturnType<typeof build>;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: [] });
      if (url.includes('/api/admin/orders/order_1')) return jsonResponse(200, current);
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

async function mount(f: Fixture) {
  current = build(f);
  stubFetch();
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
  await act(async () => {
    root!.render(<AdminOrderDetailPage />);
  });
  await settle();
}

/** Item rows as [unit price x qty cell, subtotal cell]. */
function itemRows(): string[][] {
  return Array.from(document.body.querySelectorAll('table tbody tr')).map((tr) => {
    const tds = tr.querySelectorAll('td');
    return [tds[2]!.textContent ?? '', tds[3]!.textContent ?? ''];
  });
}

/** Value span next to a label span in the totals card (Subtotal / Delivery / Total). */
function totalsValue(label: string): string {
  const card = document.body.querySelector('.max-w-xs');
  if (!card) throw new Error('totals card not found');
  const labelEl = Array.from(card.querySelectorAll('span')).find((s) => s.textContent === label);
  if (!labelEl) throw new Error(`totals label ${label} not found`);
  return labelEl.nextElementSibling?.textContent ?? '';
}

/** The "Delivery:" line inside the vendor-order card. */
function vendorDeliveryLine(): string {
  const labelEl = Array.from(document.body.querySelectorAll('span')).find((s) => s.textContent === 'Delivery:');
  if (!labelEl) throw new Error('vendor delivery line not found');
  return labelEl.nextElementSibling?.textContent ?? '';
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('order detail money output today (bare "$")', () => {
  it('BZD delivery order with a paid fee: items (page.tsx:260,261), vendor delivery fee (:271), subtotal (:289), delivery (:292), total + code (:294)', async () => {
    await mount({
      currency: 'BZD',
      deliveryMethod: 'DELIVERY',
      delivery: { status: 'PENDING', feeMinor: 75, freeApplied: false, estimate: null, instructions: null },
      items: ITEMS,
      subtotalMinor: 370373,
      deliveryFeeMinor: 75,
      totalMinor: 370448,
    });
    expect(itemRows()).toEqual([
      ['BZ$1234.56 × 3', 'BZ$3703.68'],
      ['BZ$0.05 × 1', 'BZ$0.05'],
      ['BZ$0.00 × 2', 'BZ$0.00'],
    ]);
    expect(vendorDeliveryLine()).toBe('BZ$0.75');
    expect(totalsValue('Subtotal')).toBe('BZ$3703.73');
    expect(totalsValue('Delivery')).toBe('BZ$0.75');
    expect(totalsValue('Total')).toBe('BZ$3704.48');
  });

  it('USD order with free delivery: "Free delivery" (:271), "Free" (:292), and total prints bare "$" + literal "USD" (:294)', async () => {
    await mount({
      currency: 'USD',
      deliveryMethod: 'DELIVERY',
      delivery: { status: 'PENDING', feeMinor: 0, freeApplied: true, estimate: null, instructions: null },
      items: [{ title: 'Widget', unitPriceMinor: 250000, quantity: 1, subtotalMinor: 250000 }],
      subtotalMinor: 250000,
      deliveryFeeMinor: 0,
      totalMinor: 250000,
    });
    expect(itemRows()).toEqual([['US$2500.00 × 1', 'US$2500.00']]);
    expect(vendorDeliveryLine()).toBe('Free delivery');
    expect(totalsValue('Subtotal')).toBe('US$2500.00');
    expect(totalsValue('Delivery')).toBe('Free');
    expect(totalsValue('Total')).toBe('US$2500.00');
  });

  it('delivery order, fee 0 but freeApplied=false: vendor line prints "BZ$0.00" (:271) while the order line prints "Free" (:292)', async () => {
    await mount({
      currency: 'BZD',
      deliveryMethod: 'DELIVERY',
      delivery: { status: 'PENDING', feeMinor: 0, freeApplied: false, estimate: null, instructions: null },
      items: [{ title: 'Widget', unitPriceMinor: 1000, quantity: 1, subtotalMinor: 1000 }],
      subtotalMinor: 1000,
      deliveryFeeMinor: 0,
      totalMinor: 1000,
    });
    expect(vendorDeliveryLine()).toBe('BZ$0.00');
    expect(totalsValue('Delivery')).toBe('Free');
    expect(totalsValue('Total')).toBe('BZ$10.00');
  });

  it('pickup-only order: Delivery line is an em dash and no vendor delivery line renders (:292 non-money branch)', async () => {
    await mount({
      currency: 'BZD',
      deliveryMethod: 'PICKUP',
      delivery: null,
      items: [{ title: 'Widget', unitPriceMinor: 1000, quantity: 1, subtotalMinor: 1000 }],
      subtotalMinor: 1000,
      deliveryFeeMinor: 0,
      totalMinor: 1000,
    });
    expect(totalsValue('Delivery')).toBe('—');
    expect(totalsValue('Subtotal')).toBe('BZ$10.00');
    expect(totalsValue('Total')).toBe('BZ$10.00');
    expect(Array.from(document.body.querySelectorAll('span')).some((s) => s.textContent === 'Delivery:')).toBe(false);
  });
});
