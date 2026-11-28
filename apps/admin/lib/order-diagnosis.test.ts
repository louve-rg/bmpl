import { describe, expect, it } from 'vitest';
import { diagnoseOrder, type DiagVendorOrder } from './order-diagnosis';

const vo = (over: Partial<DiagVendorOrder> & { id: string }): DiagVendorOrder => ({
  orderNumber: `ORD-${over.id}`,
  status: 'PENDING',
  deliveryMethod: 'PICKUP',
  delivery: null,
  vendor: { businessName: `Vendor ${over.id}` },
  ...over,
});

describe('diagnoseOrder', () => {
  it('names the vendor order that is still holding the order', () => {
    const d = diagnoseOrder({ status: 'PENDING', vendorOrders: [vo({ id: 'a', status: 'PICKED_UP' }), vo({ id: 'b', status: 'PENDING' })] });
    expect(d.state).toBe('in-progress');
    expect(d.headline).toBe('1 of 2 vendor orders is holding this order open.');
    expect(d.vendorOrders.filter((v) => v.holding).map((v) => v.id)).toEqual(['b']);
    expect(d.vendorOrders[1]?.waitingOn).toMatch(/start preparing/);
  });

  it('a ready delivery order waits on its delivery, not on the vendor', () => {
    const d = diagnoseOrder({
      status: 'PENDING',
      vendorOrders: [vo({ id: 'a', status: 'READY_FOR_PICKUP', deliveryMethod: 'DELIVERY', delivery: { status: 'PENDING_ASSIGNMENT' } })],
    });
    expect(d.vendorOrders[0]?.waitingOn).toBe('Waiting for a driver to be assigned.');
  });

  it('a delivered delivery order is not holding the order', () => {
    const d = diagnoseOrder({
      status: 'PENDING',
      vendorOrders: [vo({ id: 'a', status: 'READY_FOR_PICKUP', deliveryMethod: 'DELIVERY', delivery: { status: 'DELIVERED' } })],
    });
    expect(d.state).toBe('done');
  });

  it('says a cancelled order is cancelled and flags an unknown status instead of guessing', () => {
    expect(diagnoseOrder({ status: 'CANCELLED', vendorOrders: [vo({ id: 'a', status: 'CANCELLED' })] }).state).toBe('cancelled');
    const d = diagnoseOrder({ status: 'PENDING', vendorOrders: [vo({ id: 'a', status: 'WEIRD_NEW' })] });
    expect(d.vendorOrders[0]?.waitingOn).toContain('not recognised');
  });
});
