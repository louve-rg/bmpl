// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// react-dom's act() checks this flag; see orders/[id]/page.test.tsx for the
// same convention (no @testing-library/react dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'pay1' }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const getOwn = vi.fn();
vi.mock('../../../lib/payments', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/payments')>('../../../lib/payments');
  return {
    ...actual,
    paymentsApi: { ...actual.paymentsApi, getOwn: (...args: unknown[]) => getOwn(...args) },
  };
});

const { default: PaymentDetailPage } = await import('./page');

/**
 * MDF-1803 finding 1: PaymentDetail.order was typed as a required, non-null
 * object while detailShape() (payments.service.ts:927-929) returns it null
 * for a shipment payment -- a payment belongs to an order or a shipment,
 * never both. This page dereferenced p.order.id/p.order.orderNumber with no
 * null guard, so a shipment payment's detail page threw at render time.
 */
function orderPayment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pay1',
    paymentNumber: 'BML-PAY-0001',
    status: 'PENDING',
    methodType: 'WALLET',
    amountMinor: 1000,
    currency: 'BZD',
    authorizedAt: null,
    createdAt: new Date().toISOString(),
    resourceType: 'ORDER' as const,
    order: { id: 'order1', orderNumber: 'BML-ORD-0001', itemCount: 1, totalMinor: 1000, vendorOrders: [] },
    shipment: null,
    holds: [],
    ledgerReferences: [],
    events: [],
    ...overrides,
  };
}

function shipmentPayment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pay1',
    paymentNumber: 'BML-PAY-0002',
    status: 'PENDING',
    methodType: 'WALLET',
    amountMinor: 2500,
    currency: 'BZD',
    authorizedAt: null,
    createdAt: new Date().toISOString(),
    resourceType: 'SHIPMENT' as const,
    order: null,
    shipment: { id: 'ship1', reference: 'BML-SH-0001', service: 'DOOR_TO_DOOR', status: 'IN_TRANSIT', totalMinor: 2500 },
    holds: [],
    ledgerReferences: [],
    events: [],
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
  getOwn.mockReset();
});

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<PaymentDetailPage />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

describe('PaymentDetailPage — order-vs-shipment payment shape (MDF-1803 finding 1)', () => {
  it('renders a shipment payment without throwing, linking to the shipment by reference', async () => {
    getOwn.mockResolvedValue(shipmentPayment());

    const el = await mount();

    expect(el.textContent).toContain('Shipment BML-SH-0001');
    expect(el.querySelector('a[href="/dashboard/shipments/BML-SH-0001"]')).not.toBeNull();
    expect(el.textContent).not.toContain('Order ');
  });

  it('still renders an order payment linking to the order (regression guard)', async () => {
    getOwn.mockResolvedValue(orderPayment());

    const el = await mount();

    expect(el.textContent).toContain('Order BML-ORD-0001');
    expect(el.querySelector('a[href="/orders/order1"]')).not.toBeNull();
  });
});
