// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const listOwn = vi.fn();
vi.mock('../../lib/payments', async () => {
  const actual = await vi.importActual<typeof import('../../lib/payments')>('../../lib/payments');
  return {
    ...actual,
    paymentsApi: { ...actual.paymentsApi, listOwn: (...args: unknown[]) => listOwn(...args) },
  };
});

const { default: PaymentsPage } = await import('./page');

/**
 * MDF-1803 finding 2: PaymentCard.orderNumber/itemCount were typed required
 * while cardShape() (payments.service.ts:904-906) nulls both for a shipment
 * payment -- before the fix this rendered the literal string "Order null"
 * for every shipment payment row.
 */
function shipmentCard(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pay1',
    paymentNumber: 'BML-PAY-0002',
    resourceType: 'SHIPMENT' as const,
    resourceRef: 'BML-SH-0001',
    orderNumber: null,
    shipmentReference: 'BML-SH-0001',
    itemCount: null,
    status: 'PENDING',
    methodType: 'WALLET',
    amountMinor: 2500,
    currency: 'BZD',
    holdStatus: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  document.body.innerHTML = '';
  root = null;
  container = null;
  listOwn.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<PaymentsPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

describe('PaymentsPage — shipment payment rows (MDF-1803 finding 2)', () => {
  it('shows "Shipment <reference>", never "Order null", for a shipment payment', async () => {
    listOwn.mockResolvedValue([shipmentCard()]);

    const el = await mount();

    expect(el.textContent).toContain('Shipment BML-SH-0001');
    expect(el.textContent).not.toContain('Order null');
  });
});
