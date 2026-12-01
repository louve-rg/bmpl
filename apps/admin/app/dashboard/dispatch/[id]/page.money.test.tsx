// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Characterization ("oracle") test: pins the EXACT money text of the dispatch
 * detail screen today.
 *  - page.tsx:249 `Fee: {money(d.feeMinor)}`  -> bare "$" (moneyOrDash via lib/dispatch)
 *  - page.tsx:275 `Amount: {money(amountMinor)} {currency}` -> bare "$" amount followed by
 *    the API's own currency code text (so a USD payment prints "$2500.00 USD").
 */

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'delivery_1' }),
}));

const { default: DispatchDetailPage } = await import('./page');

const DELIVERY = {
  id: 'delivery_1',
  status: 'DELIVERED',
  statusLabel: 'Delivered',
  orderNumber: 'ORD-9',
  vendorOrderNumber: null,
  vendor: null,
  orderStatus: null,
  deliveryAddress: null,
  pickupLocation: null,
  recipientName: null,
  timestamps: null,
  feeMinor: 123456,
  items: [],
  driver: null,
  vehicle: null,
  currentDriverEligibility: null,
  payment: { status: 'CAPTURED', amountMinor: 250000, currency: 'BZD' },
  timeline: [],
  assignmentHistory: [],
  podPhotoUrls: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

let root: Root | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function mountWith(detail: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/me')) return jsonResponse(200, { adminPermissions: [] });
      if (url.includes('/api/admin/deliveries/delivery_1')) return jsonResponse(200, detail);
      return jsonResponse(404, { message: 'not mocked: ' + url });
    }),
  );
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root!.render(<DispatchDetailPage />);
  });
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

/** Text of the <p> row whose label span reads `label:`. */
function rowText(label: string): string {
  const spans = Array.from(document.body.querySelectorAll('p > span')).filter((s) => s.textContent === `${label}:`);
  expect(spans.length).toBe(1);
  return spans[0]!.parentElement!.textContent!;
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = null;
  vi.unstubAllGlobals();
});

describe('dispatch detail: money output (characterization)', () => {
  it('Fee and BZD payment amount', async () => {
    await mountWith(DELIVERY);
    expect(rowText('Fee')).toBe('Fee: $1234.56');
    expect(rowText('Amount')).toBe('Amount: $2500.00 BZD');
  });

  it('a USD payment prints a bare $ amount followed by the USD code', async () => {
    await mountWith({ ...DELIVERY, payment: { status: 'CAPTURED', amountMinor: 250000, currency: 'USD' } });
    expect(rowText('Amount')).toBe('Amount: $2500.00 USD');
  });

  it('null fee prints an em dash; small and zero amounts', async () => {
    await mountWith({ ...DELIVERY, feeMinor: null, payment: { status: 'CAPTURED', amountMinor: 5, currency: 'BZD' } });
    expect(rowText('Fee')).toBe('Fee: —');
    expect(rowText('Amount')).toBe('Amount: $0.05 BZD');
  });

  it('zero fee', async () => {
    await mountWith({ ...DELIVERY, feeMinor: 0 });
    expect(rowText('Fee')).toBe('Fee: $0.00');
  });
});
