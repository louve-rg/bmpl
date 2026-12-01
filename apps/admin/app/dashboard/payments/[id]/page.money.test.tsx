// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins what the payment detail screen prints
 * for money today. Amount line is `${money(amountMinor)} ${currency}` -- a
 * hand-appended currency CODE after a bare "$" (so USD prints "$2500.00 USD",
 * BZD prints "$1234.56 BZD"). Holds, ledger rows and vendor-order subtotals
 * print bare money() with no currency at all, even though each hold row
 * carries its own `currency` field.
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'pay_1' }),
}));

const { default: AdminPaymentDetailPage } = await import('./page');

function payment(currency: string) {
  return {
    id: 'pay_1',
    paymentNumber: 'PAY-ABC',
    status: 'CAPTURED',
    methodType: 'WALLET',
    amountMinor: currency === 'USD' ? 250000 : 123456,
    currency,
    createdAt: '2026-11-01T12:00:00.000Z',
    customer: { name: 'Jane Customer', email: 'jane@example.bz' },
    order: {
      id: 'o1',
      orderNumber: 'ORD-ABC',
      totalMinor: 424242, // not rendered on this screen
      vendorOrders: [
        { id: 'vo1', orderNumber: 'ORD-ABC-V1', businessName: 'Ambergris Grill', subtotalMinor: 654321 }, // $6543.21
        { id: 'vo2', orderNumber: 'ORD-ABC-V2', businessName: 'Tiny Stall', subtotalMinor: 5 }, // $0.05
      ],
    },
    holds: [
      { id: 'h1', status: 'HELD', amountMinor: 100050, currency, heldAt: '2026-11-01T12:00:00.000Z', releasedAt: null, releaseReason: null }, // $1000.50
      { id: 'h2', status: 'RELEASED', amountMinor: 0, currency: 'USD', heldAt: '2026-11-01T12:00:00.000Z', releasedAt: null, releaseReason: null }, // $0.00
    ],
    ledgerReferences: [
      { id: 'l1', purpose: 'CAPTURE', direction: 'DEBIT', amountMinor: 777700, status: 'POSTED', walletTransactionId: 'wtx_1' }, // $7777.00
      { id: 'l2', purpose: 'REFUND', direction: 'CREDIT', amountMinor: 9, status: 'PENDING', walletTransactionId: null }, // $0.09
    ],
    events: [{ type: 'STATE_CHANGED', fromStatus: 'PENDING', toStatus: 'CAPTURED', createdAt: '2026-11-01T12:00:00.000Z' }],
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(currency: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/payments/pay_1')) return jsonResponse(200, payment(currency));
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
    root!.render(<AdminPaymentDetailPage />);
  });
  await settle();
}

/** The <p> lines under the card whose label is `label`, label excluded. */
function cardLines(label: string): string[] {
  const labelEl = Array.from(document.body.querySelectorAll('p')).find((p) => p.textContent === label);
  if (!labelEl) throw new Error(`card ${label} not found`);
  return Array.from(labelEl.parentElement!.querySelectorAll('p'))
    .filter((p) => p !== labelEl)
    .map((p) => p.textContent ?? '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe('payment detail money output today (bare "$")', () => {
  it('BZD payment: Amount (page.tsx:72), holds (:78), ledger (:84), vendor-order subtotals (:94)', async () => {
    stubFetch('BZD');
    await mount();
    expect(cardLines('Amount')).toEqual(['BZ$1234.56', 'Platform wallet']);
    expect(cardLines('Wallet holds')).toEqual(['BZ$1000.50 — HELD', 'US$0.00 — RELEASED']);
    expect(cardLines('Ledger references')).toEqual(['DEBIT BZ$7777.00 — POSTED · tx wtx_1', 'CREDIT BZ$0.09 — PENDING']);
    const vendorItems = Array.from(document.body.querySelectorAll('li'))
      .filter((li) => li.textContent?.includes('ORD-ABC-V'))
      .map((li) => li.textContent);
    expect(vendorItems).toEqual(['Ambergris Grill · ORD-ABC-V1BZ$6543.21', 'Tiny Stall · ORD-ABC-V2BZ$0.05']);
    // order.totalMinor (424242) is in the payload but never rendered here
    expect(document.body.textContent).not.toContain('4242.42');
  });

  it('USD payment: Amount line is a bare "$" amount followed by the literal code "USD" (page.tsx:72)', async () => {
    stubFetch('USD');
    await mount();
    expect(cardLines('Amount')[0]).toBe('US$2500.00');
    // USD hold row (:78) -- hold currency is ignored, still bare "$"
    expect(cardLines('Wallet holds')).toEqual(['US$1000.50 — HELD', 'US$0.00 — RELEASED']);
  });
});
