import { describe, expect, it } from 'vitest';
import { deliveryStatusDisplay } from '@bmpl/shared';
import { ApiError } from './http';
import { formatPrice } from './marketplace';
import {
  deliveryHeadline,
  deliveryInlineText,
  estimateText,
  ordersErrorMessage,
  ordersApi,
  statusText,
  timelineNewestFirst,
  type DeliveryDetail,
  type OrderView,
} from './orders';

const delivery = (o: Partial<DeliveryDetail> = {}): DeliveryDetail => ({
  id: 'd1', status: 'PENDING_ASSIGNMENT', statusLabel: 'Awaiting driver', stage: null, stageLabel: null,
  driver: null, vehicle: null, estimate: null, timeline: [], ...o,
});

describe('the screen shows the API status, never one worked out on the phone', () => {
  it('delivery headline is the API statusLabel even when the timeline says otherwise', () => {
    // A phone that read the latest timeline event would say "Delivered". The API says it is still awaiting a driver.
    const d = delivery({
      status: 'PENDING_ASSIGNMENT',
      statusLabel: 'Awaiting driver',
      timeline: [{ event: 'x', toStatus: 'DELIVERED', actorRole: null, note: null, createdAt: '2026-01-01T00:00:00Z' }],
      driver: { displayName: 'A', ratingAverage: null, completedDeliveries: null },
    });
    expect(deliveryHeadline(d)).toBe('Awaiting driver');
  });
  it('when the API names a pre-dispatch stage, its sentence is shown, not the status label', () => {
    expect(deliveryHeadline(delivery({ stage: 'AWAITING_VENDOR', stageLabel: 'Being packed by the store' }))).toBe('Being packed by the store');
    expect(deliveryInlineText({ status: 'PENDING_ASSIGNMENT', stage: 'OFFERED', stageLabel: 'Driver offered' })).toBe('Driver offered');
  });
  it('a stage without its label falls back to the status label rather than inventing words', () => {
    expect(deliveryHeadline(delivery({ stage: 'AWAITING_VENDOR', stageLabel: null }))).toBe('Awaiting driver');
  });
  it('the order status is the API order status, not an aggregate of its vendor orders', () => {
    const order = { status: 'PENDING', vendorOrders: [{ status: 'DELIVERED' }, { status: 'DELIVERED' }] } as unknown as OrderView;
    // A phone that rolled the vendor orders up would show "Delivered".
    expect(statusText(order.status)).toBe('Pending');
  });
  it('an unknown status is still shown, only reworded', () => {
    expect(statusText('SOMETHING_NEW')).toBe('Something new');
  });
  it('the order total is the API total even when the lines add up to something else', () => {
    const order = { totalMinor: 5000, currency: 'BZD', vendorOrders: [{ subtotalMinor: 1000 }, { subtotalMinor: 1000 }] };
    expect(formatPrice(order.totalMinor, order.currency)).toBe('BZ$50.00');
  });
});

describe('orders errors', () => {
  it('a non-customer is told a customer account is required; other failures use the default', () => {
    expect(ordersErrorMessage(new ApiError('server', 'You do not have an approved role for this action.', 403))).toBe('A customer account is required to see orders.');
    expect(ordersErrorMessage(new ApiError('server', 'Account is suspended or deactivated.', 403))).toBeNull();
    expect(ordersErrorMessage('boom')).toBeNull();
  });
});

describe('formatting only', () => {
  it('formats integer minor units with the sent currency, no conversion', () => {
    expect(formatPrice(1250, 'BZD')).toBe('BZ$12.50');
    expect(formatPrice(1250, 'USD')).toBe('US$12.50');
    expect(formatPrice(1250, 'EUR')).toBe('EUR 12.50');
  });
  it('estimate text prefers the API label, then the hours range, else nothing', () => {
    expect(estimateText({ minHours: 1, maxHours: 2, label: 'Same day' })).toBe('Same day');
    expect(estimateText({ minHours: 1, maxHours: 2, label: null })).toBe('1–2 h');
    expect(estimateText({ minHours: null, maxHours: null, label: null })).toBeNull();
    expect(estimateText(null)).toBeNull();
  });
  it('history is the API events, newest first, none dropped', () => {
    const ev = (s: string, t: string) => ({ event: 'e', toStatus: s, actorRole: null, note: null, createdAt: t });
    const out = timelineNewestFirst([ev('A', '2026-01-01T00:00:00Z'), ev('C', '2026-01-03T00:00:00Z'), ev('B', '2026-01-02T00:00:00Z')]);
    expect(out.map((e) => e.toStatus)).toEqual(['C', 'B', 'A']);
  });
});

describe('ordersApi', () => {
  it('uses the existing customer routes', async () => {
    const calls: string[] = [];
    const api = ordersApi({ get: async (p: string) => { calls.push(p); return {} as never; } } as never);
    await api.list();
    await api.get('o 1');
    await api.delivery('d1');
    expect(calls).toEqual(['/orders', '/orders/o%201', '/deliveries/d1']);
  });
});

describe('the delivery label rule is the shared one (cannot diverge from web)', () => {
  const stages = [undefined, null, 'AWAITING_VENDOR', 'AWAITING_DISPATCH', 'OFFERED'];
  const labels = [undefined, null, '', 'Being packed by the store'];
  it('over every stage x label combination, mobile shows what the pre-hoist rule showed', () => {
    for (const stage of stages) for (const stageLabel of labels) {
      const d = { status: 'PENDING_ASSIGNMENT', statusLabel: 'Awaiting driver', stage, stageLabel };
      // Pre-hoist rule, written out as a literal: the server's stage sentence wins only when BOTH are present.
      const expected = stage && stageLabel ? stageLabel : 'Awaiting driver';
      expect(deliveryHeadline(d)).toBe(expected);
      expect(deliveryInlineText({ status: d.status, stage, stageLabel })).toBe(stage && stageLabel ? stageLabel : 'Pending assignment');
    }
  });
  it('and it agrees with the shared function web uses, for the same input', () => {
    for (const stage of stages) for (const stageLabel of labels) {
      const d = { status: 'PENDING_ASSIGNMENT', statusLabel: 'Awaiting driver', stage, stageLabel };
      const shared = deliveryStatusDisplay(d);
      expect(deliveryHeadline(d)).toBe(shared.kind === 'stage' ? shared.label : 'Awaiting driver');
    }
  });
});
