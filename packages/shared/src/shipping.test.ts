import { describe, expect, it } from 'vitest';
import {
  customerFacingExceptionReason,
  deriveShipmentStatus,
  EXCEPTION_CUSTOMER_MESSAGE,
  isLegActionable,
  legAwaitingHandoff,
  needsFirstMile,
  needsLastMile,
  shipmentStatusLabel,
  SHIPMENT_STATUS_LABELS,
  SHIPPING_SERVICES,
  SHIPPING_SERVICE_DESCRIPTIONS,
  SHIPPING_SERVICE_LABELS,
  type LegKind,
  type LegStatus,
  type LegView,
  SHIPMENT_STATUSES,
  isRecipientContactEditable,
} from './shipping';

/** Terse leg builder: sequence, kind, status. Mode rarely matters here. */
const leg = (sequence: number, kind: LegKind, status: LegStatus): LegView => ({
  sequence,
  kind,
  mode: kind === 'LINE_HAUL' ? 'AIR' : 'LAND',
  status,
});

/** The common door-to-door shape: collect, fly, deliver. */
const d2d = (a: LegStatus, b: LegStatus, c: LegStatus): LegView[] => [
  leg(1, 'FIRST_MILE', a),
  leg(2, 'LINE_HAUL', b),
  leg(3, 'LAST_MILE', c),
];

describe('service types', () => {
  it('covers every service with a label and a customer-facing description', () => {
    for (const s of SHIPPING_SERVICES) {
      expect(SHIPPING_SERVICE_LABELS[s]).toBeTruthy();
      expect(SHIPPING_SERVICE_DESCRIPTIONS[s]).toBeTruthy();
    }
  });

  it('knows which ends BML is responsible for', () => {
    expect([needsFirstMile('DOOR_TO_DOOR'), needsLastMile('DOOR_TO_DOOR')]).toEqual([true, true]);
    expect([needsFirstMile('DOOR_TO_HUB'), needsLastMile('DOOR_TO_HUB')]).toEqual([true, false]);
    expect([needsFirstMile('HUB_TO_DOOR'), needsLastMile('HUB_TO_DOOR')]).toEqual([false, true]);
    expect([needsFirstMile('HUB_TO_HUB'), needsLastMile('HUB_TO_HUB')]).toEqual([false, false]);
  });
});

describe('customerFacingExceptionReason', () => {
  it('maps no exception to no message', () => {
    expect(customerFacingExceptionReason(null)).toBeNull();
  });

  // MDF-243's own trap: a passthrough default looks correct on every reason
  // you happen to try, and leaks on the first one nobody anticipated. These
  // are deliberately varied — operational jargon, a named person, an
  // internal reference, a cause nobody has verified — and every single one
  // must come back as the SAME approved sentence, never its own text.
  it('never returns the raw reason, for any reason staff might type', () => {
    const rawReasons = [
      'Flight cancelled by the carrier.',
      'Driver Marcus Pou reported the recipient was not home at 4pm.',
      'Vendor claims the box was damaged — see internal ticket OPS-4471.',
      'Suspected theft at the San Pedro hub, pending investigation.',
      'x',
    ];
    for (const reason of rawReasons) {
      const result = customerFacingExceptionReason(reason);
      expect(result).toBe(EXCEPTION_CUSTOMER_MESSAGE);
      expect(result).not.toContain(reason);
    }
  });

  it('does not imply the issue is resolved, a new eta, or a refund', () => {
    const message = customerFacingExceptionReason('anything')!;
    expect(message.toLowerCase()).not.toMatch(/resolved|refund|guarantee/);
  });
});

describe('deriveShipmentStatus', () => {
  it('walks a door-to-door journey through every stage', () => {
    expect(deriveShipmentStatus(d2d('READY', 'PENDING', 'PENDING'), false)).toBe('AWAITING_PICKUP');
    expect(deriveShipmentStatus(d2d('IN_PROGRESS', 'PENDING', 'PENDING'), false)).toBe('FIRST_MILE');
    expect(deriveShipmentStatus(d2d('COMPLETED', 'READY', 'PENDING'), false)).toBe('AT_ORIGIN_HUB');
    expect(deriveShipmentStatus(d2d('COMPLETED', 'IN_PROGRESS', 'PENDING'), false)).toBe('IN_TRANSIT');
    expect(deriveShipmentStatus(d2d('COMPLETED', 'COMPLETED', 'READY'), false)).toBe('AT_DESTINATION_HUB');
    expect(deriveShipmentStatus(d2d('COMPLETED', 'COMPLETED', 'IN_PROGRESS'), false)).toBe('OUT_FOR_DELIVERY');
    expect(deriveShipmentStatus(d2d('COMPLETED', 'COMPLETED', 'COMPLETED'), false)).toBe('DELIVERED');
  });

  it('says "ready to collect", not "delivered", when the journey ends at a terminal', () => {
    // Telling a recipient their parcel was delivered when it is sitting at a
    // terminal waiting for them is the one message we must not send.
    const legs = [leg(1, 'FIRST_MILE', 'COMPLETED'), leg(2, 'LINE_HAUL', 'COMPLETED')];
    expect(deriveShipmentStatus(legs, true)).toBe('AWAITING_COLLECTION');
    expect(deriveShipmentStatus(legs, false)).toBe('DELIVERED');
  });

  it('reports an exception on any leg, wherever it is in the journey', () => {
    expect(deriveShipmentStatus(d2d('COMPLETED', 'EXCEPTION', 'PENDING'), false)).toBe('EXCEPTION');
    expect(deriveShipmentStatus(d2d('EXCEPTION', 'PENDING', 'PENDING'), false)).toBe('EXCEPTION');
  });

  it('is CANCELLED only when nothing is left alive', () => {
    expect(deriveShipmentStatus(d2d('CANCELLED', 'CANCELLED', 'CANCELLED'), false)).toBe('CANCELLED');
    // One cancelled leg among live ones is a re-plan, not a cancelled shipment.
    expect(deriveShipmentStatus(d2d('COMPLETED', 'COMPLETED', 'CANCELLED'), false)).toBe('DELIVERED');
  });

  it('does not claim a hub arrival the parcel has not made', () => {
    // A line-haul sitting READY while its first mile is still running means the
    // parcel is with the courier, not at the terminal.
    expect(deriveShipmentStatus(d2d('IN_PROGRESS', 'READY', 'PENDING'), false)).toBe('FIRST_MILE');
    expect(deriveShipmentStatus(d2d('PENDING', 'READY', 'PENDING'), false)).toBe('AWAITING_PICKUP');
  });

  it('is DRAFT with no legs, and reads legs in sequence order however they arrive', () => {
    expect(deriveShipmentStatus([], false)).toBe('DRAFT');
    const shuffled = [leg(3, 'LAST_MILE', 'PENDING'), leg(1, 'FIRST_MILE', 'COMPLETED'), leg(2, 'LINE_HAUL', 'IN_PROGRESS')];
    expect(deriveShipmentStatus(shuffled, false)).toBe('IN_TRANSIT');
  });

  describe('a hub-start journey (HUB_TO_HUB/HUB_TO_DOOR) has no FIRST_MILE leg at all (TERM-ORIGIN-RECEIPT-CLAIMS-CUSTODY-WITH-NO-RECORD)', () => {
    it('never claims the parcel reached the origin hub before anyone dropped it off', () => {
      // `[].every(...)` is vacuously true, so "no leg exists before this one"
      // must never be read as "the leg before this one finished" — there was
      // no prior leg to finish. A LINE_HAUL leg with nothing ahead of it in
      // the sequence is the shipment's very first leg: still unpaid-and-PENDING
      // here, the least-advanced a leg can be.
      expect(deriveShipmentStatus([leg(1, 'LINE_HAUL', 'PENDING')], false)).toBe('AWAITING_PICKUP');
      // Same claim once paid and workable (READY), before it has departed.
      expect(deriveShipmentStatus([leg(1, 'LINE_HAUL', 'READY')], false)).toBe('AWAITING_PICKUP');
    });

    it('still reports IN_TRANSIT once that same first leg actually departs', () => {
      expect(deriveShipmentStatus([leg(1, 'LINE_HAUL', 'IN_PROGRESS')], false)).toBe('IN_TRANSIT');
    });
  });

  it('a FIRST_MILE-bearing journey is bit-for-bit unchanged: AT_ORIGIN_HUB still requires an actually-completed prior leg, not merely an absent one', () => {
    // Pins the exact two cases this card must not regress.
    expect(deriveShipmentStatus(d2d('COMPLETED', 'READY', 'PENDING'), false)).toBe('AT_ORIGIN_HUB');
    expect(deriveShipmentStatus(d2d('IN_PROGRESS', 'READY', 'PENDING'), false)).toBe('FIRST_MILE');
  });

  describe('MDF-926: a LINE_HAUL leg that has arrived is not the same fact as one still in transit', () => {
    // Before this card, `current.status === 'IN_PROGRESS'` on a LINE_HAUL leg
    // meant IN_TRANSIT unconditionally, whether the truck had just left the
    // origin or had been sitting, arrived, at the destination for hours
    // waiting on handoff — arriveLeg stamps `arrivedAt` but deliberately
    // never advances `status` (that only happens at handoff). AT_DESTINATION_HUB
    // already exists, already has a label ("Arrived at the destination
    // terminal"), and docs/DELIVERY-LIFECYCLE.md already documents
    // IN_TRANSIT -> AT_DESTINATION_HUB as the intended order — it was simply
    // unreachable for a shipment's OWN current LINE_HAUL leg, only ever
    // reached via a later LAST_MILE leg looking back at an already-completed
    // one (the existing 'COMPLETED','COMPLETED','READY' case above).
    it('reports IN_TRANSIT while the LINE_HAUL leg has departed but not yet arrived', () => {
      const legs = [leg(1, 'LINE_HAUL', 'IN_PROGRESS')];
      expect(deriveShipmentStatus(legs, true)).toBe('IN_TRANSIT');
    });

    it('reports AT_DESTINATION_HUB once that same leg has arrived, before handoff', () => {
      const legs = [{ ...leg(1, 'LINE_HAUL', 'IN_PROGRESS'), arrivedAt: new Date('2026-01-01T00:00:00Z') }];
      expect(deriveShipmentStatus(legs, true)).toBe('AT_DESTINATION_HUB');
    });

    it('does not apply arrivedAt to any other leg kind — FIRST_MILE/LAST_MILE/DIRECT have no such concept', () => {
      const firstMile = [{ ...leg(1, 'FIRST_MILE', 'IN_PROGRESS'), arrivedAt: new Date('2026-01-01T00:00:00Z') }];
      expect(deriveShipmentStatus(firstMile, true)).toBe('FIRST_MILE');
      const lastMile = [
        leg(1, 'FIRST_MILE', 'COMPLETED'),
        { ...leg(2, 'LAST_MILE', 'IN_PROGRESS'), arrivedAt: new Date('2026-01-01T00:00:00Z') },
      ];
      expect(deriveShipmentStatus(lastMile, false)).toBe('OUT_FOR_DELIVERY');
    });

    it('a stale arrivedAt left over from a previous attempt does not leak forward once the leg departs again', () => {
      // Not reachable through the real lifecycle today (arrivedAt is never
      // cleared once set), but the derivation must not trust a leftover
      // timestamp once the leg is no longer actually IN_PROGRESS at all —
      // covered for completeness, same discipline the rest of this function
      // already applies (read the status that is actually current).
      const legs = [{ ...leg(1, 'LINE_HAUL', 'READY'), arrivedAt: new Date('2026-01-01T00:00:00Z') }];
      expect(deriveShipmentStatus(legs, true)).toBe('AWAITING_PICKUP');
    });
  });
});

describe('shipmentStatusLabel (TERM-ORIGIN-RECEIPT-CLAIMS-CUSTODY-WITH-NO-RECORD)', () => {
  it('never tells a hub-start sender a courier is coming for a parcel nobody dispatched one for', () => {
    expect(shipmentStatusLabel('AWAITING_PICKUP', 'HUB_TO_HUB')).toBe('Awaiting drop-off at the departure terminal');
  });

  it('applies the same correction to HUB_TO_DOOR, which also has no FIRST_MILE leg', () => {
    expect(shipmentStatusLabel('AWAITING_PICKUP', 'HUB_TO_DOOR')).toBe('Awaiting drop-off at the departure terminal');
  });

  it('leaves a real courier pickup (DOOR_TO_DOOR/DOOR_TO_HUB) exactly as it reads today', () => {
    expect(shipmentStatusLabel('AWAITING_PICKUP', 'DOOR_TO_DOOR')).toBe('Waiting to be collected');
    expect(shipmentStatusLabel('AWAITING_PICKUP', 'DOOR_TO_HUB')).toBe('Waiting to be collected');
  });

  it('only touches AWAITING_PICKUP — every other status reads SHIPMENT_STATUS_LABELS unchanged, for every service', () => {
    for (const service of SHIPPING_SERVICES) {
      for (const status of Object.keys(SHIPMENT_STATUS_LABELS) as Array<keyof typeof SHIPMENT_STATUS_LABELS>) {
        if (status === 'AWAITING_PICKUP') continue;
        expect(shipmentStatusLabel(status, service)).toBe(SHIPMENT_STATUS_LABELS[status]);
      }
    }
  });
});

describe('isLegActionable', () => {
  it('will not release the last mile before the parcel reaches the destination hub', () => {
    // The whole point of the sequencing rule: no courier is sent to collect from
    // a terminal the parcel is still flying towards.
    expect(isLegActionable(d2d('COMPLETED', 'IN_PROGRESS', 'PENDING'), 3)).toBe(false);
    expect(isLegActionable(d2d('COMPLETED', 'COMPLETED', 'PENDING'), 3)).toBe(true);
  });

  it('releases the first leg immediately and holds the rest', () => {
    const fresh = d2d('PENDING', 'PENDING', 'PENDING');
    expect([1, 2, 3].map((s) => isLegActionable(fresh, s))).toEqual([true, false, false]);
  });

  it('skips over a cancelled earlier leg rather than deadlocking the shipment', () => {
    const legs = d2d('CANCELLED', 'COMPLETED', 'PENDING');
    expect(isLegActionable(legs, 3)).toBe(true);
  });

  it('refuses legs that are already finished or in trouble', () => {
    expect(isLegActionable(d2d('COMPLETED', 'PENDING', 'PENDING'), 1)).toBe(false);
    expect(isLegActionable(d2d('CANCELLED', 'PENDING', 'PENDING'), 1)).toBe(false);
    expect(isLegActionable(d2d('EXCEPTION', 'PENDING', 'PENDING'), 1)).toBe(false);
  });

  it('refuses a leg that is not part of the shipment', () => {
    expect(isLegActionable(d2d('COMPLETED', 'COMPLETED', 'COMPLETED'), 9)).toBe(false);
  });
});

describe('legAwaitingHandoff (MDF-1709)', () => {
  it('is true only for a LINE_HAUL leg that has arrived but not yet been handed off', () => {
    expect(legAwaitingHandoff({ kind: 'LINE_HAUL', status: 'IN_PROGRESS', arrivedAt: new Date() })).toBe(true);
  });

  it('is false before arrival — still genuinely in transit', () => {
    expect(legAwaitingHandoff({ kind: 'LINE_HAUL', status: 'IN_PROGRESS', arrivedAt: null })).toBe(false);
  });

  it('is false once handed off — status has moved on to COMPLETED', () => {
    expect(legAwaitingHandoff({ kind: 'LINE_HAUL', status: 'COMPLETED', arrivedAt: new Date() })).toBe(false);
  });

  it('is false for a kind that has no separate arrival step at all', () => {
    expect(legAwaitingHandoff({ kind: 'FIRST_MILE', status: 'IN_PROGRESS', arrivedAt: new Date() })).toBe(false);
    expect(legAwaitingHandoff({ kind: 'LAST_MILE', status: 'IN_PROGRESS', arrivedAt: new Date() })).toBe(false);
    expect(legAwaitingHandoff({ kind: 'DIRECT', status: 'IN_PROGRESS', arrivedAt: new Date() })).toBe(false);
  });
});

describe('isRecipientContactEditable', () => {
  it('is false only for finished shipments', () => {
    const editable = SHIPMENT_STATUSES.filter(isRecipientContactEditable);
    expect(SHIPMENT_STATUSES.filter((s) => !editable.includes(s))).toEqual(['DELIVERED', 'RETURNED', 'REROUTED', 'CANCELLED']);
  });
});
