// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShipmentJourney } from './ShipmentJourney';
import type { HubHoursStatus, ShipmentLegHub, ShipmentLegView, ShipmentView } from '../../lib/shipping';

// react-dom's act() checks this flag; see AvailabilityWindows.test.tsx /
// LocationPicker.test.tsx for the same convention (no @testing-library/react
// dependency in this repo).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function leg(over: Partial<ShipmentLegView> = {}): ShipmentLegView {
  return {
    id: 'l1',
    sequence: 1,
    kind: 'FIRST_MILE',
    mode: 'LAND',
    modeLabel: 'Road',
    status: 'PENDING',
    description: null,
    priceMinor: 1000,
    durationMinutes: 30,
    isCurrent: true,
    originHub: null,
    destinationHub: null,
    carrier: null,
    scheduleNote: null,
    departedAt: null,
    arrivedAt: null,
    startedAt: null,
    completedAt: null,
    handoffReceivedByName: null,
    exceptionReason: null,
    handoffPin: null,
    courier: null,
    courierVehicle: null,
    conversationId: null,
    eta: null,
    ...over,
  };
}

function shipment(over: Partial<ShipmentView> = {}): ShipmentView {
  return {
    id: 's1',
    reference: 'BML-ABCD2345',
    service: 'DOOR_TO_DOOR',
    serviceLabel: 'Door to door',
    status: 'AWAITING_PICKUP',
    statusLabel: 'Awaiting pickup',
    endsAtHub: false,
    quotedTotalMinor: 5000,
    quotedMinutes: 60,
    collectionCode: null,
    explanation: null,
    description: null,
    pieces: 1,
    bookedAt: null,
    deliveredAt: null,
    cancelledAt: null,
    cancellationReason: null,
    exceptionReason: null,
    origin: { name: null, phone: null, address: null, city: null, district: null, latitude: null, longitude: null, instructions: null },
    destination: { name: null, phone: null, address: null, city: null, district: null, latitude: null, longitude: null, instructions: null },
    currentLegSequence: 1,
    legs: [leg()],
    custody: [],
    eta: { confidence: 'UNKNOWN', estimatedArrivalAt: null },
    ...over,
  };
}

function hubHoursStatus(over: Partial<HubHoursStatus> = {}): HubHoursStatus {
  return {
    hubId: 'h1',
    at: '2026-11-29T18:00:00.000Z',
    configured: true,
    isOpen: true,
    openTime: null,
    closeTime: null,
    isException: false,
    reason: null,
    nextOpen: null,
    ...over,
  };
}

function hub(over: Partial<ShipmentLegHub> = {}): ShipmentLegHub {
  return {
    id: 'h1',
    code: 'SPA',
    name: 'San Pedro Airstrip',
    city: 'San Pedro',
    instructions: null,
    latitude: null,
    longitude: null,
    hours: hubHoursStatus(),
    ...over,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  if (container) container.remove();
  root = null;
  container = null;
});

function mount(s: ShipmentView) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ShipmentJourney shipment={s} />);
  });
  return container;
}

describe('ShipmentJourney — pickup code (SHIPPING-E2E)', () => {
  it('shows the pickup code while the first-mile leg still needs to be collected', () => {
    const el = mount(shipment({ legs: [leg({ pickupPin: '4821' })] }));
    expect(el.textContent).toContain('Your pickup code');
    expect(el.textContent).toContain('4821');
    expect(el.textContent).toContain('Read this to the driver when they collect the parcel from you.');
  });

  it('shows nothing once pickup is confirmed (API nulls pickupPin — no card, no stale code)', () => {
    const el = mount(shipment({ legs: [leg({ pickupPin: null, status: 'IN_PROGRESS' })] }));
    expect(el.textContent).not.toContain('Your pickup code');
  });

  it('does not crash when pickupPin is absent from the wire entirely (web/api deploy independently)', () => {
    const raw = JSON.parse(JSON.stringify(shipment())) as Record<string, unknown>;
    expect(() => mount(raw as unknown as ShipmentView)).not.toThrow();
    const el = mount(raw as unknown as ShipmentView);
    expect(el.textContent).not.toContain('Your pickup code');
  });

  it('MDF-1040: never renders the recipient\'s own delivery code to the sender, even if the wire somehow still carried the digits', () => {
    const el = mount(shipment({ legs: [leg({ kind: 'LAST_MILE', handoffPin: '1357', handoffPinIssued: true })] }));
    expect(el.textContent).toContain('Your recipient has a delivery code');
    expect(el.textContent).not.toContain('1357');
  });

  it('MDF-1040: says nothing at all once there is no delivery code to speak of', () => {
    const el = mount(shipment({ legs: [leg({ kind: 'LAST_MILE', handoffPin: null, handoffPinIssued: false })] }));
    expect(el.textContent).not.toContain('delivery code');
  });

  it('MDF-1040: falls back to the old field\'s presence when handoffPinIssued is absent (web shipped before api)', () => {
    const raw = JSON.parse(JSON.stringify(shipment({ legs: [leg({ kind: 'LAST_MILE', handoffPin: '1357' })] }))) as Record<string, unknown>;
    const el = mount(raw as unknown as ShipmentView);
    expect(el.textContent).toContain('Your recipient has a delivery code');
    expect(el.textContent).not.toContain('1357');
  });

  it('shows both at once when a shipment has not yet been picked up AND the final leg already has a delivery code issued', () => {
    const el = mount(
      shipment({
        legs: [
          leg({ kind: 'FIRST_MILE', pickupPin: '4821' }),
          leg({ id: 'l2', sequence: 2, kind: 'LAST_MILE', handoffPinIssued: true }),
        ],
      }),
    );
    expect(el.textContent).toContain('Your pickup code');
    expect(el.textContent).toContain('4821');
    expect(el.textContent).toContain('Your recipient has a delivery code');
  });
});

/**
 * HUB-HOURS-NO-CONSUMER: the four rendering states `apps/api`'s
 * `HubHoursStatusOut` can be in, proven at the DOM level via the "ready to
 * collect" card — the single place a customer most needs this (CLAUDE.md
 * requirement 3: an exception's reason is the most useful thing in the
 * payload). Display/report only throughout: none of these change whether
 * the hub is selectable or remove it from anything.
 */
describe('ShipmentJourney — hub hours (HUB-HOURS-NO-CONSUMER)', () => {
  // The device clock is read against the snapshot's `at` to tell fresh data from old: serve and read at the same moment.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T18:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  const collectingAt = (destinationHub: ShipmentLegHub) =>
    shipment({
      status: 'AWAITING_COLLECTION',
      statusLabel: 'Ready to collect',
      endsAtHub: true,
      legs: [leg({ status: 'COMPLETED', destinationHub })],
    });

  it('shows nothing for an unconfigured hub -- never "open" or "closed" for one nobody entered hours for', () => {
    const el = mount(collectingAt(hub({ hours: hubHoursStatus({ configured: false, isOpen: true }) })));
    expect(el.textContent).not.toContain('Open now');
    expect(el.textContent).not.toContain('Closed');
  });

  it('shows open, visibly distinct from closed', () => {
    const el = mount(collectingAt(hub({ hours: hubHoursStatus({ isOpen: true, openTime: '09:00', closeTime: '17:00' }) })));
    expect(el.textContent).toContain('Open now');
    expect(el.textContent).not.toContain('Closed');
  });

  it('shows closed with when it next opens', () => {
    const el = mount(
      collectingAt(
        hub({ hours: hubHoursStatus({ isOpen: false, nextOpen: { date: '2026-12-02', openTime: '08:00', closeTime: '16:00' } }) }),
      ),
    );
    expect(el.textContent).toContain('Closed');
    // Locale-formatted month/day order is an ICU detail (see shipping.test.ts
    // for the same note) — only that the right month and day made it in.
    expect(el.textContent).toMatch(/Dec/);
    expect(el.textContent).toMatch(/\b0?2\b/);
  });

  it('shows the exception reason -- a holiday closure, read verbatim', () => {
    const el = mount(
      collectingAt(
        hub({
          hours: hubHoursStatus({ isOpen: false, isException: true, reason: 'Closed for Garifuna Settlement Day', nextOpen: null }),
        }),
      ),
    );
    expect(el.textContent).toContain('Closed');
    expect(el.textContent).toContain('Closed for Garifuna Settlement Day');
  });

  // MDF-1776: a label left on screen must not outlive its own closing time. Belize is UTC-6:
  // the snapshot below is 09:00 Belize, open until 17:00.
  describe('while the screen stays open', () => {
    const snap = { at: '2026-12-16T15:00:00.000Z', isOpen: true, openTime: '08:00', closeTime: '17:00' };
    const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
    it('says Open now before closing and not after it', () => {
      vi.setSystemTime(new Date(snap.at));
      const el = mount(collectingAt(hub({ hours: hubHoursStatus(snap) })));
      expect(el.textContent).toMatch(/Open now · closes (5:00|17:00)/i);
      later(7 * 3_600_000 + 59 * 60_000); // 16:59
      expect(el.textContent).toContain('Open now');
      later(2 * 60_000); // 17:01
      expect(el.textContent).not.toContain('Open now');
      expect(el.textContent).toContain('Closed');
    });

    it('says a neutral "may be out of date" once the Belize day has changed, never a guess', () => {
      vi.setSystemTime(new Date(snap.at));
      const el = mount(collectingAt(hub({ hours: hubHoursStatus(snap) })));
      later(16 * 3_600_000); // 01:00 next day
      expect(el.textContent).toContain('Hours may be out of date');
      expect(el.textContent).not.toContain('Open now');
    });
  });

  it('a snapshot already an hour old when the screen opens (remount from cache) is neutral, not "Open now"', () => {
    vi.setSystemTime(new Date(Date.parse('2026-11-29T18:00:00.000Z') + 3_600_000));
    const el = mount(collectingAt(hub({ hours: hubHoursStatus({ isOpen: true, openTime: '09:00', closeTime: '23:00' }) })));
    expect(el.textContent).toContain('Hours may be out of date');
    expect(el.textContent).not.toContain('Open now');
  });

  it('does not crash when hours is absent entirely (web/api deploy independently)', () => {
    const raw = JSON.parse(JSON.stringify(collectingAt(hub({ hours: null })))) as Record<string, unknown>;
    expect(() => mount(raw as unknown as ShipmentView)).not.toThrow();
  });
});

describe('ShipmentJourney — telling the sender about their pickup code (MDF-1883)', () => {
  const booked = (justBooked: boolean, pickupPin: string | null) => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const r = createRoot(el);
    act(() => r.render(<ShipmentJourney shipment={shipment({ legs: [leg({ pickupPin })] })} justBooked={justBooked} />));
    const text = el.textContent ?? '';
    act(() => r.unmount());
    el.remove();
    return text;
  };

  it('says to read the current code from this page, because a code can be replaced', () => {
    const el = mount(shipment({ legs: [leg({ pickupPin: '4821' })] }));
    expect(el.textContent).toContain('The code can change, so read it from this page at the time rather than from a copy you saved earlier.');
  });

  it('prompts a sender who has just booked to expect the code', () => {
    expect(booked(true, '4821')).toContain('Shipment booked. The driver will need a code from you at collection. It is here on this shipment page; later, open it from All shipments.');
  });

  it('does not prompt on a later visit', () => {
    expect(booked(false, '4821')).not.toContain('Shipment booked.');
  });

  it('does not promise a code to a sender who has none, such as a terminal drop-off', () => {
    expect(booked(true, null)).not.toContain('Shipment booked.');
  });
});
