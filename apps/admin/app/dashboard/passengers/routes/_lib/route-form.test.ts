import { describe, expect, it } from 'vitest';
import {
  buildCreatePayload,
  buildTripPayload,
  buildUpdatePayload,
  emptyRouteDraft,
  fareToMinor,
  moveItem,
  routeToDraft,
  stopsToDrafts,
  stopsToPayload,
  validateStops,
  type RouteLike,
} from './route-form';

const ROUTE: RouteLike = {
  name: 'Fixture service',
  description: null,
  originDistrict: 'CAYO',
  originCity: 'Town A',
  destinationDistrict: 'BELIZE',
  destinationCity: 'Town B',
  scheduleNote: null,
  durationMinutes: null,
  baseFareMinor: null,
  isActive: true,
};

describe('fareToMinor', () => {
  it('converts by string arithmetic, never a float multiply', () => {
    expect(fareToMinor('12.50')).toBe(1250);
    expect(fareToMinor('12.5')).toBe(1250);
    expect(fareToMinor('0.07')).toBe(7);
    expect(fareToMinor('19.99')).toBe(1999);
    expect(fareToMinor('8')).toBe(800);
  });
  it('blank means unset; junk is NaN, never guessed', () => {
    expect(fareToMinor('  ')).toBeUndefined();
    expect(Number.isNaN(fareToMinor('12.345'))).toBe(true);
    expect(Number.isNaN(fareToMinor('-3'))).toBe(true);
    expect(Number.isNaN(fareToMinor('abc'))).toBe(true);
  });
});

describe('buildCreatePayload', () => {
  const draft = {
    ...emptyRouteDraft(),
    name: 'Fixture service',
    originDistrict: 'CAYO',
    originCity: 'Town A',
    destinationDistrict: 'BELIZE',
    destinationCity: 'Town B',
  };

  it('names the operator, omits blank optionals and sends no fare when blank', () => {
    const r = buildCreatePayload(draft, 'prov_1', []);
    expect(r).toEqual({
      ok: true,
      payload: {
        providerProfileId: 'prov_1',
        name: 'Fixture service',
        originDistrict: 'CAYO',
        originCity: 'Town A',
        destinationDistrict: 'BELIZE',
        destinationCity: 'Town B',
      },
    });
  });

  it('runs the shared schema: a missing origin town is a field error', () => {
    const r = buildCreatePayload({ ...draft, originCity: '' }, 'prov_1', []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.originCity).toBeTruthy();
  });

  it('reports a stop problem under stops.<i>.<field>', () => {
    const stops = stopsToDrafts([{ district: 'CAYO', city: '', name: null }]);
    const r = buildCreatePayload(draft, 'prov_1', stops);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors['stops.0.city']).toBeTruthy();
  });

  it('sends a typed fare as integer cents', () => {
    const r = buildCreatePayload({ ...draft, fare: '15.00' }, 'prov_1', []);
    expect(r.ok && r.payload.baseFareMinor).toBe(1500);
  });
});

describe('buildUpdatePayload', () => {
  it('sends only what changed', () => {
    const d = { ...routeToDraft(ROUTE), name: 'Renamed', fare: '9.00' };
    expect(buildUpdatePayload(ROUTE, d)).toEqual({ ok: true, payload: { name: 'Renamed', baseFareMinor: 900 } });
  });
  it('reports nothing-changed instead of sending an empty PATCH', () => {
    const r = buildUpdatePayload(ROUTE, routeToDraft(ROUTE));
    expect(r.ok).toBe(false);
  });
  it('never sends endpoints that were not touched', () => {
    const d = { ...routeToDraft(ROUTE), scheduleNote: 'Mon-Sat' };
    const r = buildUpdatePayload(ROUTE, d);
    expect(r.ok && Object.keys(r.payload)).toEqual(['scheduleNote']);
  });
});

describe('stops (PUT replaces the whole list)', () => {
  const loaded = [
    { district: 'CAYO', city: 'Stop One', name: 'First', latitude: 17.1, longitude: -88.9 },
    { district: 'BELIZE', city: 'Stop Two', name: null, latitude: null, longitude: null },
  ];

  it('round-trips loaded stops into the payload without losing or reordering any', () => {
    const drafts = stopsToDrafts(loaded);
    expect(drafts[0]!.coordinates).toEqual({ latitude: 17.1, longitude: -88.9 });
    expect(drafts[1]!.coordinates).toBeNull();
    const payload = stopsToPayload(drafts);
    expect(payload).toEqual([
      { district: 'CAYO', city: 'Stop One', name: 'First', latitude: 17.1, longitude: -88.9 },
      { district: 'BELIZE', city: 'Stop Two' },
    ]);
    expect(validateStops(drafts).ok).toBe(true);
  });

  it('a pin placed on the map survives the round trip to the API payload (MDF-admin-pins)', () => {
    const drafts = stopsToDrafts([{ district: 'TOLEDO', city: 'Pinned Stop', name: null }]);
    drafts[0]!.coordinates = { latitude: 16.1, longitude: -88.8 };
    expect(stopsToPayload(drafts)).toEqual([{ district: 'TOLEDO', city: 'Pinned Stop', latitude: 16.1, longitude: -88.8 }]);
    // Removing the pin and re-saving genuinely clears it: unlike a hub's
    // PATCH, PUT resends the whole list, so an omitted pin IS "no pin".
    drafts[0]!.coordinates = null;
    expect(stopsToPayload(drafts)).toEqual([{ district: 'TOLEDO', city: 'Pinned Stop' }]);
  });

  it('keys errors as <index>.<field>', () => {
    const drafts = stopsToDrafts([...loaded, { district: 'TOLEDO', city: '', name: null }]);
    const v = validateStops(drafts);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors['2.city']).toBeTruthy();
  });

  it('an empty list is valid (clearing every stop is a legitimate replace)', () => {
    expect(validateStops([])).toEqual({ ok: true, payload: [] });
  });

  it('moveItem swaps neighbours and ignores out-of-range moves', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(moveItem(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    const same = ['a', 'b'];
    expect(moveItem(same, 0, -1)).toBe(same);
  });
});

describe('buildTripPayload', () => {
  const future = (days: number) => {
    const d = new Date(Date.now() + days * 86_400_000);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  it('requires a departure', () => {
    const r = buildTripPayload('route_1', '', '');
    expect(r.ok).toBe(false);
  });
  it('refuses a departure in the past', () => {
    const r = buildTripPayload('route_1', '2000-01-01T08:00', '');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.scheduledDepartureAt).toMatch(/passed/);
  });
  it('refuses an arrival that is not after departure (the shared schema rule)', () => {
    const r = buildTripPayload('route_1', future(3), future(2));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.scheduledArrivalAt).toMatch(/after departure/);
  });
  it('builds ISO instants for a valid pair', () => {
    const r = buildTripPayload('route_1', future(2), future(3));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payload.routeId).toBe('route_1');
      expect(String(r.payload.scheduledDepartureAt)).toMatch(/Z$/);
    }
  });
});
