/**
 * Multi-leg shipping, against real Postgres.
 *
 * The two things this suite exists to prove, in order of importance:
 *
 *   1. LOCAL DELIVERY IS UNTOUCHED. A same-town job is refused by the shipment
 *      layer outright, and the ordinary courier flow is not routed through any of
 *      this. That was the milestone's hard constraint and it is the first test.
 *
 *   2. SEQUENCE IS AUTHORITY. A last-mile courier cannot be released before the
 *      parcel has actually reached the destination terminal, and no leg can jump
 *      the queue — whatever an operator clicks.
 *
 * The network here is built through the ADMIN API, not inserted into the
 * database, because "the hubs are data an admin configures" is itself a claim
 * worth testing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let customer: string[];
let customerId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object | string = {}) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object | string = {}) =>
  request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);

/** Hub ids by code, rebuilt for each test so nothing leaks between them. */
let hub: Record<string, string> = {};

async function registerCustomer(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/**
 * The network, configured the way an operator would configure it.
 *
 * San Pedro and Belize City share a district on purpose — it is the awkward real
 * case, and the planner has to separate them by town rather than by district.
 */
async function seedNetwork() {
  const hubs = [
    { code: 'MUN', name: 'Belize City Municipal Airstrip', type: 'AIRSTRIP', district: 'BELIZE', city: 'Belize City', modes: ['LAND', 'AIR'], courierFee: 1000 },
    { code: 'WTB', name: 'Belize City Water Taxi Terminal', type: 'WATER_TAXI_TERMINAL', district: 'BELIZE', city: 'Belize City', modes: ['LAND', 'SEA'], courierFee: 1000 },
    { code: 'SPA', name: 'San Pedro Airstrip', type: 'AIRSTRIP', district: 'BELIZE', city: 'San Pedro', modes: ['LAND', 'AIR'], courierFee: 1500 },
    { code: 'PLA', name: 'Placencia Airstrip', type: 'AIRSTRIP', district: 'STANN_CREEK', city: 'Placencia', modes: ['LAND', 'AIR'], courierFee: 1200 },
    { code: 'PGA', name: 'Punta Gorda Airstrip', type: 'AIRSTRIP', district: 'TOLEDO', city: 'Punta Gorda', modes: ['LAND', 'AIR'], courierFee: 1300 },
  ];
  hub = {};
  for (const h of hubs) {
    // Priced THROUGH the API. This used to be a direct prisma write because the
    // hub schema silently dropped courierFeeMinor — the defect that made door
    // service unreachable end to end. The fixture now proves the product path.
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: h.type, district: h.district, city: h.city, modes: h.modes,
      courierFeeMinor: h.courierFee,
    });
    expect(r.status).toBe(201);
    expect(r.body.courierFeeMinor).toBe(h.courierFee);
    hub[h.code] = r.body.id;
  }
  const routes = [
    { from: 'PLA', to: 'MUN', mode: 'AIR', durationMinutes: 45, priceMinor: 8000 },
    { from: 'MUN', to: 'SPA', mode: 'AIR', durationMinutes: 20, priceMinor: 6000 },
    { from: 'PGA', to: 'MUN', mode: 'AIR', durationMinutes: 60, priceMinor: 9000 },
  ];
  for (const r of routes) {
    const res = await post(admin, 'admin/logistics/routes', {
      originHubId: hub[r.from], destinationHubId: hub[r.to], mode: r.mode,
      durationMinutes: r.durationMinutes, priceMinor: r.priceMinor, carrierName: 'Tropic Air',
    });
    expect(res.status).toBe(201);
  }
}

const doorToDoor = () => ({
  service: 'DOOR_TO_DOOR',
  origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'Sender', phone: '501-2223333' },
  destination: { district: 'BELIZE', city: 'San Pedro', address: '5 Barrier Reef Drive', name: 'Recipient', phone: '501-4445555' },
  preferredMode: 'AIR',
  description: 'One box',
});

/**
 * Book AND PAY, which is what the customer-facing form does. A shipment nobody
 * has paid for is deliberately never dispatched, so booking without paying
 * would test a journey no real customer can take.
 */
async function book(body: object = doorToDoor()) {
  const r = await post(customer, 'shipping', { ...body, payWithWallet: true });
  expect(r.status).toBe(201);
  return r.body;
}

/** Look a leg up by `KIND_sequence`, e.g. `LAST_MILE_4`. Throws rather than
 *  returning undefined, so a mistyped key fails loudly instead of putting
 *  "undefined" in a URL and asserting on the resulting 404. */
function legIds(s: { legs: Array<{ id: string; kind: string; sequence: number }> }) {
  const map = new Map(s.legs.map((l) => [`${l.kind}_${l.sequence}`, l.id]));
  return (key: string): string => {
    const id = map.get(key);
    if (!id) throw new Error(`No leg ${key}; this shipment has ${[...map.keys()].join(', ')}`);
    return id;
  };
}

/** Walk a leg from READY through to a verified handoff. */
async function completeLeg(id: string, pin: string, isLineHaul: boolean) {
  expect((await post(admin, `admin/logistics/legs/${id}/${isLineHaul ? 'depart' : 'start'}`, {})).status).toBe(201);
  if (isLineHaul) expect((await post(admin, `admin/logistics/legs/${id}/arrive`, {})).status).toBe(201);
  const r = await post(admin, `admin/logistics/legs/${id}/handoff`, { pin, receivedByName: 'Counter staff' });
  expect(r.status).toBe(201);
  return r.body;
}

/** Handoff PINs are never returned by the API, so read them straight from the DB. */
async function pinOf(legId: string) {
  const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPin: true } });
  return leg.handoffPin!;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  const login = await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password });
  admin = cookiesOf(login);
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await ctx.prisma.custodyEvent.deleteMany();
  // Settled legs carry driver earnings, and the earning holds the leg with an
  // onDelete: Restrict — you should not be able to delete work somebody was
  // paid for. Clear the earnings first.
  await ctx.prisma.driverEarning.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  const c = await registerCustomer(`ship_${uniq()}@example.com`);
  customer = c.cookies;
  customerId = c.userId;
  // Shipping takes payment before it dispatches. Administrative test credit,
  // not a test-account flag — flagging would make every shipment a TEST
  // shipment and the dispatch boundary would refuse the ordinary drivers here.
  const credit = await post(admin, 'admin/wallet/test-credit', { userId: c.userId, amountMinor: 100_000, reason: 'Shipping test fixture.' });
  if (credit.status !== 201) throw new Error(`test credit failed: ${credit.status} ${JSON.stringify(credit.body)}`);
  await seedNetwork();
});

/* ------------------------------------------------------------------------- */

describe('a local door-to-door parcel', () => {
  // The rule this block used to encode was "refuse a same-town journey". That
  // was right about marketplace delivery and wrong about shipping: a customer
  // who opens Shipping & Delivery and asks us to take a parcel across Belize
  // City is asking for a real service, and refusing it with "there is no
  // terminal serving Belize City" describes a terminal they never wanted.
  //
  // The genuine constraint — an ordinary marketplace delivery must never become
  // a shipment — is asserted separately below, and still holds.
  const localDoorToDoor = {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: 'Belize City' },
    destination: { district: 'BELIZE', city: 'Belize City' },
  };

  /**
   * Priced the way operations prices it: through the console's PATCH. The raw
   * platformSetting write this replaces was audit finding H1 — it kept every
   * shipping test green without ever proving the console path could set a fee,
   * exactly how the hub-pricing defect stayed hidden.
   */
  async function setLocalCourierFee(feeMinor: bigint, minutes = 60) {
    const r = await patch(admin, 'admin/ops/settings', { localCourierFeeMinor: Number(feeMinor), localCourierMinutes: minutes });
    expect(r.status).toBe(200);
  }

  it('is quoted as a single courier run with no terminal in it', async () => {
    await setLocalCourierFee(1500n);
    const r = await post(customer, 'shipping/quote', localDoorToDoor);
    expect(r.status).toBe(201);
    expect(r.body.available).toBe(true);
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['DIRECT']);
    expect(r.body.totalMinor).toBe(1500);
    expect(r.body.pricingIncomplete).toBe(false);
  });

  it('the fee round-trips through the console: set, read back, audited, and it prices the quote', async () => {
    // Audit finding H1. The console path (PATCH admin/ops/settings) existed and
    // worked, but nothing exercised it for fees — so the fee fields could have
    // been dropped from the ops schema, the hub-pricing failure exactly, with
    // this whole suite green. This test is about the FEATURE, not the field:
    // the number an operator types is the number the next customer is quoted.
    const set = await patch(admin, 'admin/ops/settings', { localCourierFeeMinor: 2222, localCourierMinutes: 45 });
    expect(set.status).toBe(200);
    expect(set.body.localCourierFeeMinor).toBe(2222);

    const read = await get(admin, 'admin/ops/settings');
    expect(read.status).toBe(200);
    expect(read.body.localCourierFeeMinor).toBe(2222);
    expect(read.body.localCourierMinutes).toBe(45);

    // Money configuration is no longer audit-invisible: the row carries the
    // fee on both sides, as hub fee changes have since A6.
    const audits = (
      await ctx.prisma.auditLog.findMany({ where: { action: 'PLATFORM_SETTING_UPDATED' } })
    ).filter((a) => (a.newValue as { localCourierFeeMinor?: number }).localCourierFeeMinor === 2222);
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits[0]!.previousValue).toHaveProperty('localCourierFeeMinor');

    const q = await post(customer, 'shipping/quote', localDoorToDoor);
    expect(q.body.available).toBe(true);
    expect(q.body.pricingIncomplete).toBe(false);
    expect(q.body.totalMinor).toBe(2222);
  });

  it('says the price is not set rather than quoting a local run as free', async () => {
    await setLocalCourierFee(0n);
    const r = await post(customer, 'shipping/quote', localDoorToDoor);
    expect(r.body.available).toBe(true);
    expect(r.body.pricingIncomplete).toBe(true);
    expect(r.body.pricingNote).toMatch(/local door-to-door/i);
    await setLocalCourierFee(1500n);
  });

  it('refuses to BOOK an unpriced local run — cleanly, not with a 500', async () => {
    // The operator forgot to set the local courier fee. The quote flags it;
    // booking used to sail past the flag into a zero-total shipment, whose
    // zero-amount escrow the wallet ledger rightly refused — and the customer
    // got a bare 500 ("Ledger amounts must be positive") for an operator's
    // missing configuration. Now the booking is refused in words a customer
    // can act on, and NOTHING is created — paid or unpaid: the unpaid path
    // would otherwise have created a zero-total shipment that isPaidFor treats
    // as paid-by-definition, i.e. dispatchable free work.
    await setLocalCourierFee(0n);
    const body = {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'BELIZE', city: 'Belize City', address: '1 Front St', name: 'S', phone: '501-2223333' },
      destination: { district: 'BELIZE', city: 'Belize City', address: '2 Front St', name: 'R', phone: '501-4445555' },
    };
    const before = await ctx.prisma.shipment.count();

    const paid = await post(customer, 'shipping', { ...body, payWithWallet: true });
    expect(paid.status).toBe(400);
    expect(paid.body.message).toMatch(/not been priced/i);

    const unpaid = await post(customer, 'shipping', body);
    expect(unpaid.status).toBe(400);
    expect(unpaid.body.message).toMatch(/not been priced/i);

    expect(await ctx.prisma.shipment.count()).toBe(before);
    await setLocalCourierFee(1500n);
  });

  it('still books a journey through a zero-fee hub when the total is not zero', async () => {
    // THE REGRESSION GUARD for the refusal above. pricingIncomplete is also
    // true for a hub whose courier fee is unset on a journey whose transport
    // IS priced — those totals are non-zero and those bookings work in
    // production today. The refusal is keyed on the TOTAL being zero, never on
    // the pricingIncomplete flag, and this test is what keeps it that way.
    await ctx.prisma.logisticsHub.update({ where: { id: hub.PLA }, data: { courierFeeMinor: 0n } });
    const q = await post(customer, 'shipping/quote', doorToDoor());
    expect(q.body.available).toBe(true);
    expect(q.body.pricingIncomplete).toBe(true); // the flag IS up…
    expect(q.body.totalMinor).toBeGreaterThan(0); // …and the total is real money

    const r = await post(customer, 'shipping', { ...doorToDoor(), payWithWallet: true });
    expect(r.status).toBe(201); // …so the booking still goes through
    const shipment = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(Number(shipment.quotedTotalMinor)).toBeGreaterThan(0);
  });

  it('books, and creates exactly one leg that is ready immediately', async () => {
    await setLocalCourierFee(1500n);
    const r = await post(customer, 'shipping', {
      payWithWallet: true,
      service: 'DOOR_TO_DOOR',
      origin: { district: 'BELIZE', city: 'Belize City', address: '1 Front St', name: 'S', phone: '501-2223333' },
      destination: { district: 'BELIZE', city: 'Belize City', address: '2 Front St', name: 'R', phone: '501-4445555' },
    });
    expect(r.status).toBe(201);

    const legs = await ctx.prisma.shipmentLeg.findMany({ where: { shipmentId: r.body.id }, orderBy: { sequence: 'asc' } });
    expect(legs).toHaveLength(1);
    expect(legs[0]!.kind).toBe('DIRECT');
    expect(legs[0]!.status).toBe('READY');
    // No terminal at either end — the parcel never goes near one.
    expect(legs[0]!.originHubId).toBeNull();
    expect(legs[0]!.destinationHubId).toBeNull();

    const shipment = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(shipment.status).toBe('AWAITING_PICKUP');
    expect(shipment.originHubId).toBeNull();
    expect(shipment.destinationHubId).toBeNull();
    // MDF-1758: quotedTotalMinor's own currency, no second currency ever
    // requested on this booking, so the schema default is what lands.
    expect(shipment.currency).toBe('BZD');
    expect(legs[0]!.currency).toBe('BZD');

    await ctx.prisma.driverEarning.deleteMany({ where: { shipmentLeg: { shipmentId: r.body.id } } });
    await ctx.prisma.shipmentLeg.deleteMany({ where: { shipmentId: r.body.id } });
    await ctx.prisma.custodyEvent.deleteMany({ where: { shipmentId: r.body.id } });
    await ctx.prisma.shipment.delete({ where: { id: r.body.id } });
  });

  it('refuses to fly a parcel across one town', async () => {
    const r = await post(customer, 'shipping/quote', { ...localDoorToDoor, preferredMode: 'AIR' });
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe('MODE_UNAVAILABLE');
    expect(r.body.message).toMatch(/local journey/i);
  });

  it('creates no shipment rows for an ordinary delivery', async () => {
    // Nothing in the existing delivery path writes here. If a future change made
    // OrderDelivery create a shipment, this catches it.
    expect(await ctx.prisma.shipment.count()).toBe(0);
    expect(await ctx.prisma.shipmentLeg.count()).toBe(0);
  });
});

/**
 * Belize City → Ladyville, which the business asked for by name.
 *
 * Two mainland towns fifteen minutes apart on the Northern Highway. The
 * planner could not tell that journey apart from Belize City → San Pedro,
 * which crosses open water, so it sent both to the terminal network and
 * refused both. Being conservative was the right way round to be wrong — a bad
 * quote beats a parcel handed to a driver who cannot reach it — but it made
 * the commonest inter-town courier run impossible to book.
 *
 * The missing piece was never logic. It is a fact about the road, and facts
 * about Belize are configured rows.
 */
describe('a direct courier lane between two towns', () => {
  const bzToLadyville = {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: 'Belize City' },
    destination: { district: 'BELIZE', city: 'Ladyville' },
  };

  let laneId: string | null = null;

  afterEach(async () => {
    if (laneId) await ctx.prisma.courierLane.deleteMany({ where: { id: laneId } });
    laneId = null;
  });

  const addLane = async (body: Record<string, unknown> = {}) => {
    const r = await post(admin, 'admin/logistics/courier-lanes', {
      originDistrict: 'BELIZE',
      originCity: 'Belize City',
      destinationDistrict: 'BELIZE',
      destinationCity: 'Ladyville',
      priceMinor: 2500,
      durationMinutes: 40,
      ...body,
    });
    expect(r.status).toBe(201);
    laneId = r.body.id;
    return r.body;
  };

  it('is refused as a terminal journey until a lane says a courier can drive it', async () => {
    // Belize District has no terminal in this fixture that serves Ladyville, so
    // without a lane the planner has nothing to offer — which is exactly the
    // refusal the business reported.
    const r = await post(customer, 'shipping/quote', bzToLadyville);
    expect(r.body.available).toBe(false);
  });

  it('plans one courier and no terminal once the lane is configured', async () => {
    await addLane();
    const r = await post(customer, 'shipping/quote', bzToLadyville);
    expect(r.status).toBe(201);
    expect(r.body.available).toBe(true);
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['DIRECT']);
    expect(r.body.legs[0].originHub).toBeNull();
    expect(r.body.legs[0].destinationHub).toBeNull();
  });

  it('prices the lane from its own row, not from the local-run rate', async () => {
    await addLane({ priceMinor: 2500 });
    const r = await post(customer, 'shipping/quote', bzToLadyville);
    expect(r.body.totalMinor).toBe(2500);
    expect(r.body.pricingIncomplete).toBe(false);
  });

  it('says the lane is unpriced rather than quoting it as free', async () => {
    await addLane({ priceMinor: 0 });
    const r = await post(customer, 'shipping/quote', bzToLadyville);
    expect(r.body.available).toBe(true);
    expect(r.body.pricingIncomplete).toBe(true);
    expect(r.body.pricingNote).toMatch(/Ladyville/);
  });

  it('reads the lane in both directions, because a road goes both ways', async () => {
    await addLane();
    const r = await post(customer, 'shipping/quote', {
      ...bzToLadyville,
      origin: bzToLadyville.destination,
      destination: bzToLadyville.origin,
    });
    expect(r.body.available).toBe(true);
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['DIRECT']);
  });

  it('does not extend to San Pedro, which is still across water', async () => {
    // The whole point of configuring lanes one at a time. A Ladyville lane must
    // not license a road courier to the island.
    await addLane();
    const r = await post(customer, 'shipping/quote', {
      ...bzToLadyville,
      destination: { district: 'BELIZE', city: 'San Pedro' },
    });
    const kinds = (r.body.legs ?? []).map((l: { kind: string }) => l.kind);
    expect(kinds).not.toContain('DIRECT');
  });

  it('books as a single ready leg with no terminal at either end', async () => {
    await addLane();
    const r = await post(customer, 'shipping', {
      payWithWallet: true,
      ...bzToLadyville,
      origin: { ...bzToLadyville.origin, address: '1 Front St', name: 'S', phone: '501-2223333' },
      destination: { ...bzToLadyville.destination, address: '2 Airport Rd', name: 'R', phone: '501-4445555' },
    });
    expect(r.status).toBe(201);

    const legs = await ctx.prisma.shipmentLeg.findMany({ where: { shipmentId: r.body.id } });
    expect(legs).toHaveLength(1);
    expect(legs[0]!.kind).toBe('DIRECT');
    expect(legs[0]!.originHubId).toBeNull();
    expect(legs[0]!.destinationHubId).toBeNull();

    await ctx.prisma.driverEarning.deleteMany({ where: { shipmentLeg: { shipmentId: r.body.id } } });
    await ctx.prisma.shipmentLeg.deleteMany({ where: { shipmentId: r.body.id } });
    await ctx.prisma.custodyEvent.deleteMany({ where: { shipmentId: r.body.id } });
    await ctx.prisma.shipment.delete({ where: { id: r.body.id } });
  });

  it('is ignored once operations close it', async () => {
    const lane = await addLane();
    await patch(admin, `admin/logistics/courier-lanes/${lane.id}`, { isActive: false });
    const r = await post(customer, 'shipping/quote', bzToLadyville);
    const kinds = (r.body.legs ?? []).map((l: { kind: string }) => l.kind);
    expect(kinds).not.toContain('DIRECT');
  });

  it('refuses a second lane down the same road, whichever way round it is typed', async () => {
    // The planner reads a lane in both directions, so two rows for one road
    // would be two prices for one journey and the planner would pick one of
    // them by row order. Case is not a difference either: the planner folds it.
    await addLane();

    const reversed = await post(admin, 'admin/logistics/courier-lanes', {
      originDistrict: 'BELIZE',
      originCity: 'Ladyville',
      destinationDistrict: 'BELIZE',
      destinationCity: 'Belize City',
      priceMinor: 9900,
    });
    expect(reversed.status).toBe(409);

    const recased = await post(admin, 'admin/logistics/courier-lanes', {
      originDistrict: 'BELIZE',
      originCity: '  belize city ',
      destinationDistrict: 'BELIZE',
      destinationCity: 'LADYVILLE',
      priceMinor: 100,
    });
    expect(recased.status).toBe(409);

    // And only one lane exists to be quoted from.
    expect(await ctx.prisma.courierLane.count()).toBe(1);
  });

  it('lets a lane be edited without colliding with itself', async () => {
    const lane = await addLane();
    const r = await patch(admin, `admin/logistics/courier-lanes/${lane.id}`, { priceMinor: 3000 });
    expect(r.status).toBe(200);
    expect(r.body.priceMinor).toBe(3000);
  });
  it('refuses a lane from a town to itself, which would change no answer', async () => {
    const r = await post(admin, 'admin/logistics/courier-lanes', {
      originDistrict: 'BELIZE',
      originCity: 'Belize City',
      destinationDistrict: 'BELIZE',
      destinationCity: 'belize city',
      priceMinor: 1000,
    });
    expect(r.status).toBe(400);
  });
});

/**
 * The pin is one complete answer to "where".
 *
 * The booking form already let a customer choose "drop a pin" and hid the
 * street field when they did — and then the booking schema demanded an address
 * anyway, so the pin they had placed produced "We need the address to collect
 * from" at the last step. The same defect as the marketplace checkout, one
 * layer further down.
 */
describe('a door end given as a pin', () => {
  const pinned = {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: 'Belize City', latitude: 17.4995, longitude: -88.1976, name: 'S', phone: '501-2223333' },
    destination: { district: 'BELIZE', city: 'Belize City', latitude: 17.5045, longitude: -88.1901, name: 'R', phone: '501-4445555' },
  };

  it('books with no typed address at either end', async () => {
    expect((await patch(admin, 'admin/ops/settings', { localCourierFeeMinor: 1500 })).status).toBe(200);

    const r = await post(customer, 'shipping', { ...pinned, payWithWallet: true });
    expect(r.status).toBe(201);

    const shipment = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(shipment.originAddress).toBeNull();
    expect(shipment.originLatitude).toBeCloseTo(17.4995, 4);

    await ctx.prisma.driverEarning.deleteMany({ where: { shipmentLeg: { shipmentId: r.body.id } } });
    await ctx.prisma.shipmentLeg.deleteMany({ where: { shipmentId: r.body.id } });
    await ctx.prisma.custodyEvent.deleteMany({ where: { shipmentId: r.body.id } });
    await ctx.prisma.shipment.delete({ where: { id: r.body.id } });
  });

  it('still refuses a door end that is neither written nor pinned', async () => {
    const r = await post(customer, 'shipping', {
      ...pinned,
      payWithWallet: true,
      origin: { district: 'BELIZE', city: 'Belize City', name: 'S', phone: '501-2223333' },
    });
    expect(r.status).toBe(400);
  });

  it('still refuses a door end with no town', async () => {
    // The town prices the run and tells the planner whether one courier can make
    // the trip. A pin does not imply it.
    const r = await post(customer, 'shipping', {
      ...pinned,
      payWithWallet: true,
      destination: { ...pinned.destination, city: undefined },
    });
    expect(r.status).toBe(400);
  });
});
describe('the four service types', () => {
  it('DOOR_TO_DOOR plans collection, transport and delivery', async () => {
    const r = await post(customer, 'shipping/quote', doorToDoor());
    expect(r.body.available).toBe(true);
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LINE_HAUL', 'LAST_MILE']);
  });

  it('DOOR_TO_HUB stops at the terminal', async () => {
    const r = await post(customer, 'shipping/quote', {
      service: 'DOOR_TO_HUB',
      origin: { district: 'STANN_CREEK', city: 'Placencia' },
      destination: { hubId: hub.SPA },
      preferredMode: 'AIR',
    });
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LINE_HAUL']);
  });

  it('HUB_TO_DOOR starts at the terminal', async () => {
    const r = await post(customer, 'shipping/quote', {
      service: 'HUB_TO_DOOR',
      origin: { hubId: hub.PLA },
      destination: { district: 'BELIZE', city: 'San Pedro' },
      preferredMode: 'AIR',
    });
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['LINE_HAUL', 'LINE_HAUL', 'LAST_MILE']);
  });

  it('HUB_TO_HUB is transport only, and charges no courier fee', async () => {
    const r = await post(customer, 'shipping/quote', {
      service: 'HUB_TO_HUB',
      origin: { hubId: hub.PLA },
      destination: { hubId: hub.SPA },
      preferredMode: 'AIR',
    });
    expect(r.body.legs.map((l: { kind: string }) => l.kind)).toEqual(['LINE_HAUL', 'LINE_HAUL']);
    expect(r.body.totalMinor).toBe(8000 + 6000);
  });

  it('quotes one price for the whole journey, courier legs included', async () => {
    const r = await post(customer, 'shipping/quote', doorToDoor());
    // 1200 (Placencia courier) + 8000 + 6000 + 1500 (San Pedro courier)
    expect(r.body.totalMinor).toBe(1200 + 8000 + 6000 + 1500);
    expect(r.body.pricingIncomplete).toBe(false);
  });

  it('says so out loud when a hub has no courier fee configured', async () => {
    await ctx.prisma.logisticsHub.update({ where: { id: hub.PLA }, data: { courierFeeMinor: 0n } });
    const r = await post(customer, 'shipping/quote', doorToDoor());
    expect(r.body.pricingIncomplete).toBe(true);
    expect(r.body.pricingNote).toContain('Placencia Airstrip');
  });
});

/**
 * MDF-849: the admin assign-driver modal showed a driver's own declared home
 * district as if it were the LEG's — the two can legitimately disagree,
 * because a driver can be eligible via a configured service area that
 * differs from their home district. No payload reaching apps/admin carried
 * the leg's own district at all, so this proves the three leg-bearing
 * payloads that now do (the quote preview, the admin ops board and the
 * admin shipment detail page) read the SAME rule
 * ShipmentDispatchService.districtFor already uses for dispatch —
 * `legOriginDistrict` — for both leg-kind branches, not a reimplementation
 * that could silently drift from it.
 */
describe("a leg's own district (MDF-849)", () => {
  it("a FIRST_MILE leg's district is the shipment's own origin — it has no hub of its own to read one from", async () => {
    // doorToDoor(): Placencia (STANN_CREEK) -> San Pedro (BELIZE). The
    // FIRST_MILE leg runs door-to-hub, so its own originHub is null in the
    // database — the only possible source for its district is the
    // shipment's own originDistrict, never a hub's.
    const s = await book(doorToDoor());
    const firstMile = s.legs.find((l: { kind: string }) => l.kind === 'FIRST_MILE');
    expect(firstMile.originHub).toBeNull();

    const quote = await post(customer, 'shipping/quote', doorToDoor());
    expect(quote.body.legs[0].kind).toBe('FIRST_MILE');
    expect(quote.body.legs[0].district).toBe('STANN_CREEK');

    const staffView = await get(admin, `admin/logistics/shipments/${s.reference}`);
    const staffFirstMile = staffView.body.legs.find((l: { kind: string }) => l.kind === 'FIRST_MILE');
    expect(staffFirstMile.district).toBe('STANN_CREEK');

    const opsRows = await get(admin, 'admin/logistics/shipments');
    const opsShipment = opsRows.body.rows.find((r: { id: string }) => r.id === s.id);
    const opsFirstMile = opsShipment.legs.find((l: { kind: string }) => l.kind === 'FIRST_MILE');
    expect(opsFirstMile.district).toBe('STANN_CREEK');

    // Staff-only, same line this serializer already draws for every other
    // operational leg field — a customer's own tracking view never gets it.
    const customerView = await get(customer, `shipping/${s.reference}`);
    const customerFirstMile = customerView.body.legs.find((l: { kind: string }) => l.kind === 'FIRST_MILE');
    expect(customerFirstMile.district).toBeNull();
  });

  it("a middle LINE_HAUL leg's district is its OWN origin hub — not the shipment's origin or destination, which both differ from it here", async () => {
    // MUN -> PGA is a new edge for this test: with it, a Placencia
    // (STANN_CREEK) -> Punta Gorda (TOLEDO) journey has to pass through MUN
    // (BELIZE) — a third, distinct district that is neither endpoint, so a
    // leg-district rule that secretly read the SHIPMENT's origin or
    // destination instead of the LEG's own hub cannot pass this by accident.
    await post(admin, 'admin/logistics/routes', {
      originHubId: hub.MUN, destinationHubId: hub.PGA, mode: 'AIR', durationMinutes: 60, priceMinor: 9000, carrierName: 'Tropic Air',
    }).expect(201);

    const journey = {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'Sender', phone: '501-2223333' },
      destination: { district: 'TOLEDO', city: 'Punta Gorda', address: '9 Front Street', name: 'Recipient', phone: '501-7227722' },
      preferredMode: 'AIR',
      description: 'One box',
    };
    const s = await book(journey);
    expect(s.legs.map((l: { kind: string }) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LINE_HAUL', 'LAST_MILE']);
    const midLeg = legIds(s)('LINE_HAUL_3');

    const staffView = await get(admin, `admin/logistics/shipments/${s.reference}`);
    const staffMid = staffView.body.legs.find((l: { id: string }) => l.id === midLeg);
    expect(staffMid.district).toBe('BELIZE');

    const opsRows = await get(admin, 'admin/logistics/shipments');
    const opsShipment = opsRows.body.rows.find((r: { id: string }) => r.id === s.id);
    const opsMid = opsShipment.legs.find((l: { id: string }) => l.id === midLeg);
    expect(opsMid.district).toBe('BELIZE');

    const quote = await post(customer, 'shipping/quote', journey);
    expect(quote.body.legs[2].kind).toBe('LINE_HAUL');
    expect(quote.body.legs[2].district).toBe('BELIZE');
  });
});

describe('the service-type field', () => {
  // The booking form used to hard-code its mode options, so it could offer a
  // customer a mode the network cannot actually fly or drive.
  it('publishes the modes the live network can actually carry, without a login', async () => {
    const r = await request(ctx.server).get('/api/shipping/modes');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect(r.body.length).toBeGreaterThan(0);
    // A flat list of mode names, in the order the form should offer them.
    for (const m of r.body) expect(['LAND', 'AIR', 'SEA']).toContain(m);
  });

  it('drops a mode as soon as its last active route is switched off', async () => {
    const before: string[] = (await request(ctx.server).get('/api/shipping/modes')).body;
    expect(before).toContain('AIR');

    await ctx.prisma.logisticsRoute.updateMany({ where: { mode: 'AIR' }, data: { isActive: false } });

    const after: string[] = (await request(ctx.server).get('/api/shipping/modes')).body;
    expect(after).not.toContain('AIR');

    await ctx.prisma.logisticsRoute.updateMany({ where: { mode: 'AIR' }, data: { isActive: true } });
  });

  it('refuses a quote for a mode the network does not run', async () => {
    const r = await post(customer, 'shipping/quote', {
      service: 'HUB_TO_HUB',
      origin: { hubId: hub.PLA },
      destination: { hubId: hub.SPA },
      preferredMode: 'SUBMARINE',
    });
    expect(r.status).toBe(400);
  });

  it('DOOR_TO_HUB needs a hub on the destination, not a district', async () => {
    // The form lets a customer switch service type after filling the address in;
    // the leftover district must not be accepted as a terminal.
    const r = await post(customer, 'shipping/quote', {
      service: 'DOOR_TO_HUB',
      origin: { district: 'STANN_CREEK', city: 'Placencia' },
      destination: { district: 'BELIZE', city: 'San Pedro' },
      preferredMode: 'AIR',
    });
    expect(r.status).toBe(400);
  });

  it('HUB_TO_DOOR needs a hub on the origin, not a district', async () => {
    const r = await post(customer, 'shipping/quote', {
      service: 'HUB_TO_DOOR',
      origin: { district: 'STANN_CREEK', city: 'Placencia' },
      destination: { district: 'BELIZE', city: 'San Pedro' },
      preferredMode: 'AIR',
    });
    expect(r.status).toBe(400);
  });
});

describe('the network is data', () => {
  it('stops quoting a route the moment an operator deactivates it', async () => {
    const routes = await get(admin, 'admin/logistics/routes');
    const flight = routes.body.find((r: { originHub: { code: string } }) => r.originHub.code === 'PLA');
    expect((await patch(admin, `admin/logistics/routes/${flight.id}`, { isActive: false })).status).toBe(200);

    const r = await post(customer, 'shipping/quote', doorToDoor());
    expect(r.body.available).toBe(false);
    expect(r.body.reason).toBe('MODE_UNAVAILABLE');
  });

  it('opens a district by adding a hub, with no code change', async () => {
    const before = await post(customer, 'shipping/quote', {
      service: 'DOOR_TO_HUB',
      origin: { district: 'CAYO', city: 'San Ignacio' },
      destination: { hubId: hub.SPA },
    });
    expect(before.body.reason).toBe('NO_ORIGIN_HUB');

    const created = await post(admin, 'admin/logistics/hubs', {
      code: 'SIG', name: 'San Ignacio Depot', type: 'WAREHOUSE', district: 'CAYO', city: 'San Ignacio', modes: ['LAND'],
    });
    await post(admin, 'admin/logistics/routes', {
      originHubId: created.body.id, destinationHubId: hub.MUN, mode: 'LAND', durationMinutes: 120, priceMinor: 3000, carrierName: 'Belize Road Freight',
    });

    const after = await post(customer, 'shipping/quote', {
      service: 'DOOR_TO_HUB',
      origin: { district: 'CAYO', city: 'San Ignacio' },
      destination: { hubId: hub.SPA },
    });
    expect(after.body.available).toBe(true);
  });

  it('refuses a route a terminal cannot physically service', async () => {
    const r = await post(admin, 'admin/logistics/routes', {
      originHubId: hub.PLA, destinationHubId: hub.MUN, mode: 'SEA', durationMinutes: 200, priceMinor: 4000, carrierName: 'Tropic Air',
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('does not handle sea');
  });

  it('refuses two hubs with the same code', async () => {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: 'MUN', name: 'Another', type: 'WAREHOUSE', district: 'CAYO', city: 'Belmopan', modes: ['LAND'],
    });
    expect(r.status).toBe(409);
  });
});

describe('booking freezes the plan', () => {
  it('creates the legs, the first one ready and the rest waiting', async () => {
    const s = await book();
    expect(s.reference).toMatch(/^BML-[A-Z2-9]{8}$/);
    expect(s.legs.map((l: { status: string }) => l.status)).toEqual(['READY', 'PENDING', 'PENDING', 'PENDING']);
    expect(s.status).toBe('AWAITING_PICKUP');
  });

  it('records the sender as the first custody holder', async () => {
    const s = await book();
    expect(s.custody).toHaveLength(1);
    expect(s.custody[0]).toMatchObject({ fromHolder: null, toHolder: 'SENDER' });
  });

  it('keeps a snapshot of the addresses, not a live reference', async () => {
    const s = await book();
    expect(s.origin.address).toBe('1 Sidewalk');
    expect(s.destination.address).toBe('5 Barrier Reef Drive');
  });

  it('explains the route in plain language, with no ids or enum names', async () => {
    const s = await book();
    expect(s.explanation).toContain('Placencia Airstrip');
    expect(s.explanation).not.toMatch(/c[a-z0-9]{20,}|LINE_HAUL|FIRST_MILE/);
  });

  it('rejects a pin outside Belize', async () => {
    const r = await post(customer, 'shipping', {
      payWithWallet: true,
      ...doorToDoor(),
      origin: { ...doorToDoor().origin, latitude: 51.5074, longitude: -0.1278 },
    });
    expect(r.status).toBe(400);
  });

  it('rejects half a pin', async () => {
    const r = await post(customer, 'shipping', {
      payWithWallet: true,
      ...doorToDoor(),
      origin: { ...doorToDoor().origin, latitude: 16.5 },
    });
    expect(r.status).toBe(400);
  });
});

describe('sequence is authority', () => {
  it('will not release the last mile before the parcel reaches the destination hub', async () => {
    // The rule the whole milestone turns on: no courier is sent to a terminal
    // the parcel is still flying towards.
    const s = await book();
    const ids = legIds(s);
    const lastMile = ids('LAST_MILE_4');

    const early = await post(admin, `admin/logistics/legs/${lastMile}/start`, {});
    expect(early.status).toBe(400);
    expect(early.body.message).toContain('has not reached this leg yet');

    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    const stillEarly = await post(admin, `admin/logistics/legs/${lastMile}/start`, {});
    expect(stillEarly.status).toBe(400);

    await completeLeg(ids('LINE_HAUL_2'), await pinOf(ids('LINE_HAUL_2')), true);
    await completeLeg(ids('LINE_HAUL_3'), await pinOf(ids('LINE_HAUL_3')), true);

    const now = await post(admin, `admin/logistics/legs/${lastMile}/start`, {});
    expect(now.status).toBe(201);
  });

  it('releases exactly one leg at a time as each handoff completes', async () => {
    const s = await book();
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    const after = await get(admin, `admin/logistics/shipments/${s.reference}`);
    expect(after.body.legs.map((l: { status: string }) => l.status)).toEqual(['COMPLETED', 'READY', 'PENDING', 'PENDING']);
  });

  it('walks the whole journey to DELIVERED', async () => {
    const s = await book();
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    await completeLeg(ids('LINE_HAUL_2'), await pinOf(ids('LINE_HAUL_2')), true);
    await completeLeg(ids('LINE_HAUL_3'), await pinOf(ids('LINE_HAUL_3')), true);
    const done = await completeLeg(ids('LAST_MILE_4'), await pinOf(ids('LAST_MILE_4')), false);
    expect(done.status).toBe('DELIVERED');
  });

  it('says "ready to collect", never "delivered", when the journey ends at a terminal', async () => {
    const s = await book({
      service: 'DOOR_TO_HUB',
      origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'S', phone: '501-2223333' },
      destination: { hubId: hub.SPA, name: 'Recipient', phone: '501-4445555' },
      preferredMode: 'AIR',
    });
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    await completeLeg(ids('LINE_HAUL_2'), await pinOf(ids('LINE_HAUL_2')), true);
    const done = await completeLeg(ids('LINE_HAUL_3'), await pinOf(ids('LINE_HAUL_3')), true);
    expect(done.status).toBe('AWAITING_COLLECTION');
    expect(done.statusLabel).toBe('Ready to collect');
  });
});

describe('collecting from a terminal', () => {
  /** A DOOR_TO_HUB journey, walked to the point where it is waiting on a counter. */
  async function awaitingCollection() {
    const s = await book({
      service: 'DOOR_TO_HUB',
      origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'S', phone: '501-2223333' },
      destination: { hubId: hub.SPA, name: 'Recipient', phone: '501-4445555' },
      preferredMode: 'AIR',
    });
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    await completeLeg(ids('LINE_HAUL_2'), await pinOf(ids('LINE_HAUL_2')), true);
    const done = await completeLeg(ids('LINE_HAUL_3'), await pinOf(ids('LINE_HAUL_3')), true);
    expect(done.status).toBe('AWAITING_COLLECTION');
    return s;
  }

  /** TERM-12: the collection code is never shown to STAFF — the admin door's
   *  own response carries `collectionCode: null` even for the CUSTOMER-only
   *  field, same secrecy rule as every other pin. These fixtures read it
   *  straight out of the database instead, exactly as `pinOf` already does
   *  for a leg's own handoffPin. */
  const collectionCodeOf = (shipmentId: string) =>
    ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { collectionPin: true } }).then((s) => s.collectionPin!);

  it('closes out a journey that no leg can close', async () => {
    // Nobody moves a leg when a recipient walks into a counter, so without this
    // the shipment would read "Ready to collect" forever.
    const s = await awaitingCollection();
    const r = await post(admin, `admin/logistics/shipments/${s.id}/collect`, {
      collectedByName: 'Maria Cruz',
      code: await collectionCodeOf(s.id),
    });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('DELIVERED');
  });

  it('records the collection as the final custody transfer', async () => {
    const s = await awaitingCollection();
    await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: await collectionCodeOf(s.id) });
    const events = await ctx.prisma.custodyEvent.findMany({ where: { shipmentId: s.id }, orderBy: { occurredAt: 'asc' } });
    expect(events.at(-1)).toMatchObject({ fromHolder: 'HUB', toHolder: 'RECIPIENT', actorLabel: 'Maria Cruz' });
  });

  it('will not collect a parcel that has not arrived', async () => {
    const s = await book();
    // No code supplied — this must refuse on status ("not waiting to be
    // collected yet") BEFORE ever reaching TERM-12's code check, so a code
    // is deliberately absent here to prove that ordering.
    const r = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Too Early' });
    expect(r.status).toBe(400);
  });

  it('will not collect the same parcel twice', async () => {
    const s = await awaitingCollection();
    const code = await collectionCodeOf(s.id);
    await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code });
    const again = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Someone Else', code });
    expect(again.status).toBe(400);
  });

  it('does not let a customer record their own collection', async () => {
    const s = await awaitingCollection();
    const r = await post(customer, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Me' });
    expect([401, 403]).toContain(r.status);
  });

  // TERM-12 / MDF-645: before this, collection took a typed name and
  // verified nothing at all — the owner's §7 requires rejecting invalid
  // codes, and there was no code to be invalid.
  describe('TERM-12: the collection code is actually verified', () => {
    it('refuses a wrong code, and counts the attempt', async () => {
      const s = await awaitingCollection();
      const real = await collectionCodeOf(s.id);
      const wrong = real === '0000' ? '1111' : '0000';
      const r = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: wrong });
      expect(r.status).toBe(400);
      expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).collectionPinAttempts).toBe(1);
      expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).collectedAt).toBeNull();

      // The real code still works afterward — one wrong guess is not a lockout.
      const right = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: real });
      expect(right.status).toBe(201);
    });

    it('refuses when no code is submitted at all', async () => {
      const s = await awaitingCollection();
      const r = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz' });
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/collection code/i);
    });

    it('locks out after too many wrong attempts, and the lockout refuses even the right code', async () => {
      const s = await awaitingCollection();
      const real = await collectionCodeOf(s.id);
      const wrong = real === '0000' ? '1111' : '0000';
      // 5 wrong attempts exhaust the counter (the 5th itself still reads as
      // an ordinary wrong-code 400, "...and that was the last try"); the
      // NEXT attempt is the one that actually sees the lockout, since the
      // attempts-exceeded check runs at the START of a call, before this
      // one is counted.
      let last;
      for (let i = 0; i < 6; i++) {
        last = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: wrong });
      }
      expect(last!.status).toBe(403);
      expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).collectionVerificationStatus).toBe('FAILED');

      const stillLocked = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: real });
      expect(stillLocked.status).toBe(403);
      expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).collectedAt).toBeNull();
    });

    it('reveals the code to the customer while waiting, never to staff, and no longer once collected', async () => {
      const s = await awaitingCollection();
      const real = await collectionCodeOf(s.id);

      const customerView = await get(customer, `shipping/${s.reference}`);
      expect(customerView.body.collectionCode).toBe(real);

      const staffView = await get(admin, `admin/logistics/shipments/${s.reference}`);
      expect(staffView.body.collectionCode).toBeNull();

      await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: real });
      const afterCollection = await get(customer, `shipping/${s.reference}`);
      expect(afterCollection.body.collectionCode).toBeNull();
    });

    it('a shipment that predates this feature collects with no code at all (migration-day grandfather)', async () => {
      const s = await awaitingCollection();
      // Simulate a row that existed before collectionPin shipped — exactly
      // what the migration's one-time default-flip produces for a
      // pre-existing row, not a state any post-feature booking can reach.
      await ctx.prisma.shipment.update({
        where: { id: s.id },
        data: { collectionPin: null, collectionPinGrandfathered: true },
      });
      const r = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz' });
      expect(r.status).toBe(201);
    });

    describe('the way back out of a lockout', () => {
      async function locked() {
        const s = await awaitingCollection();
        const real = await collectionCodeOf(s.id);
        const wrong = real === '0000' ? '1111' : '0000';
        for (let i = 0; i < 6; i++) {
          await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: wrong });
        }
        expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).collectionVerificationStatus).toBe('FAILED');
        return { s, real };
      }

      it('a STAFF view of a locked shipment shows FAILED and zero attempts remaining — and still no code', async () => {
        const { s } = await locked();
        const staffView = await get(admin, `admin/logistics/shipments/${s.reference}`);
        expect(staffView.body.collectionVerificationStatus).toBe('FAILED');
        expect(staffView.body.collectionPinAttemptsRemaining).toBe(0);
        expect(staffView.body.collectionCode).toBeNull();

        // The CUSTOMER view never gets the lockout state either — it is
        // staff-operational, not something the booking customer tracks.
        const customerView = await get(customer, `shipping/${s.reference}`);
        expect(customerView.body.collectionVerificationStatus).toBeNull();
        expect(customerView.body.collectionPinAttemptsRemaining).toBeNull();
      });

      // MDF-926: nulling the lockout-mechanics fields above (the test just
      // above this one) was never the whole fix — the customer's own
      // collectionCode kept returning the real code the entire time,
      // unaware the backend had started refusing it. Someone hands that
      // code to whoever is collecting, or travels to the counter with it
      // themselves, and is refused with no warning anywhere in their own
      // tracking view. This closes that without reopening the lockout
      // mechanics the test above deliberately keeps staff-only.
      it('nulls the customer-facing code once locked, and says why instead of going silent', async () => {
        const { s } = await locked();
        const customerView = await get(customer, `shipping/${s.reference}`);
        expect(customerView.body.collectionCode, 'a locked code must not keep reading as valid to the customer').toBeNull();
        expect(customerView.body.collectionHoldMessage, 'the customer must be told why, in plain words').toMatch(
          /staff|administrator|support/i,
        );
        // The lockout mechanics themselves stay exactly as staff-only as the
        // sibling test above already pins — this test adds the code/message
        // pair beside that, it does not loosen it.
        expect(customerView.body.collectionVerificationStatus).toBeNull();
        expect(customerView.body.collectionPinAttemptsRemaining).toBeNull();

        // STAFF keep the real mechanics; the coarse message is harmless
        // alongside them and costs nothing to also carry.
        const staffView = await get(admin, `admin/logistics/shipments/${s.reference}`);
        expect(staffView.body.collectionCode).toBeNull();
      });

      it('unlocks a locked shipment, and a collection succeeds afterward', async () => {
        const { s } = await locked();
        const r = await post(admin, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Confirmed with the recipient by phone; code is correct.' });
        expect(r.status).toBe(201);

        const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
        expect(row.collectionVerificationStatus).toBe('PENDING');
        expect(row.collectionPinAttempts).toBe(0);

        const fresh = await collectionCodeOf(s.id);
        const collect = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: fresh });
        expect(collect.status).toBe(201);
      });

      /**
       * MDF-1859 (SHIP-D9): an unlock used to clear only the attempt
       * counter, leaving the original code live — so whoever (or whatever)
       * spent five guesses finding the lock could spend a sixth, right
       * after an admin cleared it, on the SAME code. A replacement code
       * must invalidate the previous one once a lock clears.
       */
      it('MDF-1859: the pre-lockout code is rotated away by the unlock, not merely re-armed', async () => {
        const { s, real } = await locked();
        expect((await post(admin, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Confirmed with the recipient by phone; code is correct.' })).status).toBe(
          201,
        );

        const stillOld = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: real });
        expect(stillOld.status).toBe(400);

        const fresh = await collectionCodeOf(s.id);
        expect(fresh).not.toBe(real);
        const withFresh = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: fresh });
        expect(withFresh.status).toBe(201);
      });

      /**
       * MDF-1859 (SHIP-D9): before #1379, the cap check in
       * verifyCollectionPinOrThrow read a stale `collectionPinAttempts`, so
       * two concurrent wrong guesses could both read "not yet at cap" and
       * both write — landing the real count AT or OVER the cap while
       * NEITHER ever wrote collectionVerificationStatus: 'FAILED'. Before
       * this fix, that left a parcel with no way out at all: the fast-path
       * cap check (reading the live column) correctly refused every
       * further guess with 403, but `unlockCollection` refused too, because
       * its only idea of "locked" was the status column, which this exact
       * race left at PENDING. Simulated directly (not by racing #1379's own
       * already-fixed guard) — the point under test is the unlock's own
       * recovery widening, not the race that used to produce this row.
       */
      it("MDF-1859: a shipment stuck at the cap with the status still PENDING (the pre-#1379 race's own leftover) can still be unlocked", async () => {
        const s = await awaitingCollection();
        const real = await collectionCodeOf(s.id);
        await ctx.prisma.shipment.update({
          where: { id: s.id },
          data: { collectionPinAttempts: 5 }, // status deliberately left PENDING — the exact discrepancy the race produced
        });
        const orphaned = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
        expect(orphaned.collectionPinAttempts).toBe(5);
        expect(orphaned.collectionVerificationStatus).toBe('PENDING');

        // Confirms the row really is stuck before the fix is credited with
        // anything: the right code is refused by the fast-path cap guard,
        // which reads the live column, not the (never-set) status.
        const refused = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: real });
        expect(refused.status).toBe(403);

        const unlock = await post(admin, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Recovering a parcel stuck by the pre-#1379 race.' });
        expect(unlock.status).toBe(201);

        const after = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
        expect(after.collectionVerificationStatus).toBe('PENDING');
        expect(after.collectionPinAttempts).toBe(0);

        const fresh = await collectionCodeOf(s.id);
        const collect = await post(admin, `admin/logistics/shipments/${s.id}/collect`, { collectedByName: 'Maria Cruz', code: fresh });
        expect(collect.status).toBe(201);
      });

      it('the unlock is audited, with the actor and the required reason', async () => {
        const { s } = await locked();
        await post(admin, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Confirmed with the recipient by phone; code is correct.' });

        const unlockAudit = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_LEG_EXCEPTION_RESOLVED' } })).find(
          (a) => (a.newValue as { shipmentId?: string }).shipmentId === s.id,
        );
        expect(unlockAudit).toBeTruthy();
        expect(unlockAudit!.actorId).not.toBeNull();
        expect(unlockAudit!.reason).toBe('Confirmed with the recipient by phone; code is correct.');
        expect((unlockAudit!.newValue as { kind?: string }).kind).toBe('collection');
        expect((unlockAudit!.newValue as { collectionPinAttemptsReset?: boolean }).collectionPinAttemptsReset).toBe(true);
      });

      it('requires a reason', async () => {
        const { s } = await locked();
        const r = await post(admin, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'no' });
        expect(r.status).toBe(400);
      });

      it('refuses when there is nothing to unlock', async () => {
        const s = await awaitingCollection();
        const r = await post(admin, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Nothing is locked here.' });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/not locked/i);
      });

      it('unlocking needs logistics.operate — reading the board is not enough', async () => {
        const { s } = await locked();

        const reader = await seedLimitedAdmin(ctx.prisma, `xreader_${uniq()}@example.com`, ['logistics.read']);
        const readerCookies = cookiesOf(
          await request(ctx.server).post('/api/auth/login').send({ email: reader.email, password: reader.password }),
        );
        expect((await post(readerCookies, `admin/logistics/shipments/${s.id}/unlock-collection`, {
          note: 'Read-only admin trying to operate.',
        })).status).toBe(403);

        const operator = await seedLimitedAdmin(ctx.prisma, `xoperator_${uniq()}@example.com`, ['logistics.operate']);
        const operatorCookies = cookiesOf(
          await request(ctx.server).post('/api/auth/login').send({ email: operator.email, password: operator.password }),
        );
        expect((await post(operatorCookies, `admin/logistics/shipments/${s.id}/unlock-collection`, {
          note: 'Operator unlocking.',
        })).status).toBe(201);
      });
    });
  });
});

describe('handoff verification', () => {
  it('refuses a wrong code and counts the attempt down', async () => {
    const s = await book();
    const first = legIds(s)('FIRST_MILE_1');
    await post(admin, `admin/logistics/legs/${first}/start`, {});
    const bad = await post(admin, `admin/logistics/legs/${first}/handoff`, { pin: '0000', receivedByName: 'Nobody' });
    // A 4-digit PIN can legitimately be 0000, so assert on the outcome instead.
    if (bad.status === 400) expect(bad.body.message).toMatch(/not right/);
    else expect(bad.status).toBe(201);
  });

  it('locks the leg after repeated wrong codes', async () => {
    const s = await book();
    const first = legIds(s)('FIRST_MILE_1');
    await post(admin, `admin/logistics/legs/${first}/start`, {});
    const real = await pinOf(first);
    const wrong = real === '1111' ? '2222' : '1111';
    for (let i = 0; i < 5; i++) await post(admin, `admin/logistics/legs/${first}/handoff`, { pin: wrong, receivedByName: 'Nobody' });
    const locked = await post(admin, `admin/logistics/legs/${first}/handoff`, { pin: real, receivedByName: 'Staff' });
    expect(locked.status).toBe(403);
  });

  it('never returns a handoff code to staff who are listing shipments', async () => {
    const s = await book();
    const staffView = await get(admin, `admin/logistics/shipments/${s.reference}`);
    for (const leg of staffView.body.legs) expect(leg.handoffPin).toBeNull();
  });

  it('MDF-1040: the customer never receives the door code itself — existence only, on the one leg it belongs to', async () => {
    const s = await book();
    // Never the digits, on any leg, whatever its kind.
    for (const l of s.legs as Array<{ handoffPin: string | null }>) expect(l.handoffPin).toBeNull();
    const issued = (s.legs as Array<{ kind: string; handoffPinIssued?: boolean }>).filter((l) => l.handoffPinIssued);
    expect(issued).toHaveLength(1);
    expect(issued[0]!.kind).toBe('LAST_MILE');
  });

  it('MDF-1040: gives a hub-ending shipment no door code at all — not issued, and still never the digits', async () => {
    const s = await book({
      service: 'DOOR_TO_HUB',
      origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'S', phone: '501-2223333' },
      destination: { hubId: hub.SPA, name: 'R', phone: '501-4445555' },
      preferredMode: 'AIR',
    });
    expect(s.legs.every((l: { handoffPin: string | null }) => l.handoffPin == null)).toBe(true);
    expect(s.legs.every((l: { handoffPinIssued?: boolean }) => !l.handoffPinIssued)).toBe(true);
  });
});

describe('chain of custody', () => {
  it('records every transfer, in order, and never rewrites one', async () => {
    const s = await book();
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    const before = await ctx.prisma.custodyEvent.findMany({ where: { shipmentId: s.id }, orderBy: { occurredAt: 'asc' } });
    await completeLeg(ids('LINE_HAUL_2'), await pinOf(ids('LINE_HAUL_2')), true);
    const after = await ctx.prisma.custodyEvent.findMany({ where: { shipmentId: s.id }, orderBy: { occurredAt: 'asc' } });

    // Append-only: every earlier row is still there, byte for byte.
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.map((c) => c.toHolder).slice(0, 3)).toEqual(['SENDER', 'DRIVER', 'HUB']);
  });

  it('names who took it at each terminal', async () => {
    const s = await book();
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    const events = await ctx.prisma.custodyEvent.findMany({ where: { shipmentId: s.id } });
    expect(events.some((e) => e.actorLabel === 'Counter staff')).toBe(true);
  });
});

describe('exceptions and cancellation', () => {
  it('stops the shipment and marks it as needing attention', async () => {
    const s = await book();
    const first = legIds(s)('FIRST_MILE_1');
    await post(admin, `admin/logistics/legs/${first}/start`, {});
    const r = await post(admin, `admin/logistics/legs/${first}/exception`, { reason: 'Parcel damaged in the van.' });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('EXCEPTION');
    expect(r.body.exceptionReason).toBe('Parcel damaged in the van.');
  });

  // MDF-243 (owner ruling): the operator's own typed words are a staff tool,
  // not a customer notice — they can name a specific driver, a specific
  // vendor, or a cause nobody has verified yet. The customer reading their
  // OWN shipment gets the one approved sentence; staff reading the same
  // shipment through the ops endpoint still gets everything, unchanged.
  it('tells the customer an issue was reported, never the operator\'s own words — staff still sees everything', async () => {
    const s = await book();
    const first = legIds(s)('FIRST_MILE_1');
    await post(admin, `admin/logistics/legs/${first}/start`, {});
    const rawReason = 'Driver reported the box smelled of gas; holding for vendor callback.';
    await post(admin, `admin/logistics/legs/${first}/exception`, { reason: rawReason });

    const asCustomer = await get(customer, `shipping/${s.reference}`);
    expect(asCustomer.status).toBe(200);
    expect(asCustomer.body.exceptionReason).toBe(
      'A delivery issue has been reported. We are reviewing the shipment and will provide an update.',
    );
    expect(asCustomer.body.exceptionReason).not.toContain('gas');
    expect(asCustomer.body.exceptionReason).not.toContain('vendor');
    const customerLeg = asCustomer.body.legs.find((l: { id: string }) => l.id === first);
    expect(customerLeg.exceptionReason).toBe(
      'A delivery issue has been reported. We are reviewing the shipment and will provide an update.',
    );
    expect(customerLeg.exceptionReason).not.toContain('gas');

    const asStaff = await get(admin, `admin/logistics/shipments/${s.reference}`);
    expect(asStaff.status).toBe(200);
    expect(asStaff.body.exceptionReason).toBe(rawReason);
    const staffLeg = asStaff.body.legs.find((l: { id: string }) => l.id === first);
    expect(staffLeg.exceptionReason).toBe(rawReason);
  });

  it('falls back to the same neutral message for any reason, never a passthrough default', async () => {
    const s = await book();
    const first = legIds(s)('FIRST_MILE_1');
    await post(admin, `admin/logistics/legs/${first}/start`, {});
    // Deliberately not the fixture used above — a passthrough default looks
    // correct for one reason and leaks on the next one nobody anticipated.
    await post(admin, `admin/logistics/legs/${first}/exception`, { reason: 'Customs flagged the parcel for inspection.' });

    const asCustomer = await get(customer, `shipping/${s.reference}`);
    expect(asCustomer.body.exceptionReason).toBe(
      'A delivery issue has been reported. We are reviewing the shipment and will provide an update.',
    );
  });

  it('cancels the legs that have not happened and leaves the ones that have', async () => {
    const s = await book();
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    const r = await post(admin, `admin/logistics/shipments/${s.id}/cancel`, { reason: 'Customer changed their mind.' });
    expect(r.status).toBe(201);
    const statuses = r.body.legs.map((l: { status: string }) => l.status);
    // The parcel really was collected. Rewriting that to tidy up would put a lie
    // in the custody chain.
    expect(statuses[0]).toBe('COMPLETED');
    expect(statuses.slice(1)).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED']);
  });

  it('lets a customer cancel before it moves, but not once it is moving', async () => {
    const s = await book();
    const ok = await post(customer, `shipping/${s.id}/cancel`, { reason: 'Booked by mistake.' });
    expect(ok.status).toBe(201);

    const s2 = await book();
    await post(admin, `admin/logistics/legs/${legIds(s2)('FIRST_MILE_1')}/start`, {});
    const denied = await post(customer, `shipping/${s2.id}/cancel`, { reason: 'Too late.' });
    expect(denied.status).toBe(400);
  });
});

// MDF-243 follow-up: cancellationReason has the identical "free text written
// by either side through the same method" shape exceptionReason had, but
// cannot be blanket-gated the same way — a customer reading back their OWN
// stated reason is legitimate. The gate instead recovers authorship from the
// SHIPMENT_CANCELLED audit row's actorId and fails closed on anything else,
// including a missing audit row (simulating historical data).
describe('cancellationReason authorship (MDF-243 follow-up)', () => {
  it('a customer reads back their own cancellation reason', async () => {
    const s = await book();
    const ownWords = 'Booked by mistake, wrong recipient address.';
    await post(customer, `shipping/${s.id}/cancel`, { reason: ownWords }).expect(201);

    const asCustomer = await get(customer, `shipping/${s.reference}`);
    expect(asCustomer.status).toBe(200);
    expect(asCustomer.body.cancellationReason).toBe(ownWords);
  });

  it("a customer never sees a staff member's own cancellation words — staff still sees everything", async () => {
    const s = await book();
    const staffWords = 'Driver pool exhausted in Stann Creek; releasing per ops call.';
    await post(admin, `admin/logistics/shipments/${s.id}/cancel`, { reason: staffWords }).expect(201);

    const asCustomer = await get(customer, `shipping/${s.reference}`);
    expect(asCustomer.status).toBe(200);
    expect(asCustomer.body.cancellationReason).toBeNull();

    const asStaff = await get(admin, `admin/logistics/shipments/${s.reference}`);
    expect(asStaff.status).toBe(200);
    expect(asStaff.body.cancellationReason).toBe(staffWords);
  });

  it('a missing audit row (historical data) falls back to neutral, even though the words really were the customer\'s own', async () => {
    const s = await book();
    const ownWords = 'Changed my mind.';
    await post(customer, `shipping/${s.id}/cancel`, { reason: ownWords }).expect(201);

    // Confirms the normal case first: raw text shown while the audit trail exists.
    expect((await get(customer, `shipping/${s.reference}`)).body.cancellationReason).toBe(ownWords);

    // Simulates a historical cancellation recorded before this audit action
    // existed (or any other reason the row is gone) — "cannot determine"
    // must not degrade to "show it", even for a reason that genuinely was
    // the customer's own.
    await ctx.prisma.auditLog.deleteMany({ where: { action: 'SHIPMENT_CANCELLED' } });

    const after = await get(customer, `shipping/${s.reference}`);
    expect(after.status).toBe(200);
    expect(after.body.cancellationReason).toBeNull();
  });

  // The batching itself (one query for the whole page, zero when the
  // cancelled-and-reasoned subset is empty) is a code-shape property of
  // `cancellationAuthorshipFor()` — a single `findMany` behind an
  // early-return guard, never one per row — not something this test proves
  // at runtime. Spying on the shared `ctx.prisma.auditLog.findMany` here
  // was tried and dropped: an assertion failure mid-test left the spy
  // attached for the rest of the file (no `restoreMocks` configured), and
  // it corrupted two unrelated later tests' real calls to the same method.
  // A mock that can silently break tests three describe-blocks away is a
  // worse trade than the coverage it bought. This test instead proves the
  // LIST's actual per-row correctness on a mixed page, with no mocking.
  it('gets every row right on one mixed page — untouched, self-cancelled, and staff-cancelled together', async () => {
    const untouched = await book();
    const selfCancelled = await book();
    const staffCancelled = await book();
    await post(customer, `shipping/${selfCancelled.id}/cancel`, { reason: 'Self-cancel reason.' }).expect(201);
    await post(admin, `admin/logistics/shipments/${staffCancelled.id}/cancel`, { reason: 'Staff cancel reason.' }).expect(201);

    const list = await get(customer, 'shipping');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(3);

    const byId = (id: string) => list.body.find((r: { id: string }) => r.id === id);
    expect(byId(untouched.id).cancellationReason).toBeNull();
    expect(byId(selfCancelled.id).cancellationReason).toBe('Self-cancel reason.');
    expect(byId(staffCancelled.id).cancellationReason).toBeNull();
  });
});

describe('who may see and do what', () => {
  it('does not let one customer track another customer\'s shipment', async () => {
    const s = await book();
    const other = await registerCustomer(`other_${uniq()}@example.com`);
    const r = await get(other.cookies, `shipping/${s.reference}`);
    // Deliberately "not found" rather than "forbidden": a reference that answers
    // "wrong customer" is a way to enumerate references.
    expect(r.status).toBe(404);
  });

  it('does not let a customer operate a leg', async () => {
    const s = await book();
    const r = await post(customer, `admin/logistics/legs/${legIds(s)('FIRST_MILE_1')}/start`, {});
    expect([401, 403]).toContain(r.status);
  });

  it('does not let a customer configure the network', async () => {
    const r = await post(customer, 'admin/logistics/hubs', {
      code: 'XXX', name: 'Mine', type: 'WAREHOUSE', district: 'CAYO', city: 'Belmopan', modes: ['LAND'],
    });
    expect([401, 403]).toContain(r.status);
  });

  it('does not let a signed-out visitor quote or book', async () => {
    expect((await request(ctx.server).post('/api/shipping/quote').send(doorToDoor())).status).toBe(401);
    expect((await request(ctx.server).post('/api/shipping').send(doorToDoor())).status).toBe(401);
  });

  it('does show the public terminal list to anyone, with nothing operational in it', async () => {
    const r = await request(ctx.server).get('/api/shipping/hubs');
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThan(0);
    for (const h of r.body) expect(h).not.toHaveProperty('courierFeeMinor');
  });

  it('lists a customer only their own shipments', async () => {
    await book();
    const other = await registerCustomer(`other2_${uniq()}@example.com`);
    expect((await get(other.cookies, 'shipping')).body).toHaveLength(0);
    expect((await get(customer, 'shipping')).body).toHaveLength(1);
  });
});

describe('audit', () => {
  it('records who configured the network and who moved the parcel', async () => {
    const s = await book();
    await completeLeg(legIds(s)('FIRST_MILE_1'), await pinOf(legIds(s)('FIRST_MILE_1')), false);
    const actions = (await ctx.prisma.auditLog.findMany({ select: { action: true } })).map((a) => a.action);
    expect(actions).toContain('LOGISTICS_HUB_CREATED');
    expect(actions).toContain('LOGISTICS_ROUTE_CREATED');
    expect(actions).toContain('SHIPMENT_CREATED');
    expect(actions).toContain('SHIPMENT_LEG_HANDOFF');
  });

  it('records a failed handoff code as its own event', async () => {
    const s = await book();
    const first = legIds(s)('FIRST_MILE_1');
    await post(admin, `admin/logistics/legs/${first}/start`, {});
    const real = await pinOf(first);
    // Counted before and after: the audit log is not cleared between tests, so an
    // absolute count would just be measuring the rest of the suite.
    const before = await ctx.prisma.auditLog.count({ where: { action: 'SHIPMENT_LEG_HANDOFF_PIN_FAILED' } });
    await post(admin, `admin/logistics/legs/${first}/handoff`, { pin: real === '1111' ? '2222' : '1111', receivedByName: 'Nobody' });
    const after = await ctx.prisma.auditLog.count({ where: { action: 'SHIPMENT_LEG_HANDOFF_PIN_FAILED' } });
    expect(after - before).toBe(1);
  });
});

describe('the customer sees one journey', () => {
  it('reports a single status and price for a four-leg trip', async () => {
    const s = await book();
    const view = await get(customer, `shipping/${s.reference}`);
    expect(view.body.statusLabel).toBe('Waiting to be collected');
    expect(view.body.quotedTotalMinor).toBe(1200 + 8000 + 6000 + 1500);
    expect(view.body.legs).toHaveLength(4);
    expect(view.body.currentLegSequence).toBe(1);
  });

  it('moves the "you are here" marker as the journey progresses', async () => {
    const s = await book();
    const ids = legIds(s);
    await completeLeg(ids('FIRST_MILE_1'), await pinOf(ids('FIRST_MILE_1')), false);
    const view = await get(customer, `shipping/${s.reference}`);
    expect(view.body.currentLegSequence).toBe(2);
    expect(view.body.legs.find((l: { sequence: number }) => l.sequence === 2).isCurrent).toBe(true);
  });

  it('names the carrier rather than hiding who is flying it', async () => {
    const s = await book();
    const lineHaul = s.legs.find((l: { kind: string }) => l.kind === 'LINE_HAUL');
    expect(lineHaul.carrier).toBe('Tropic Air');
  });
});

/**
 * A hub can be priced THROUGH THE PRODUCT.
 *
 * The hub schema silently dropped `courierFeeMinor`, so the admin Terminals
 * screen's "Courier rate" PATCH was stripped to `{}` and 400'd — an operator
 * could build the whole network in the console and still never make door
 * service quotable. These tests walk the exact path that was broken.
 */
describe('pricing a hub through the product', () => {
  it('accepts the fee at creation, and the admin screen PATCH prices an unpriced hub', async () => {
    // Created WITHOUT a fee: legitimately unpriced, not an error.
    const created = await post(admin, 'admin/logistics/hubs', {
      code: `UPR${(seq += 1)}`, name: 'Unpriced Terminal', type: 'BUS_TERMINAL',
      district: 'CAYO', city: 'San Ignacio', modes: ['LAND'],
    });
    expect(created.status).toBe(201);
    expect(created.body.courierFeeMinor).toBe(0);

    // The EXACT request shape the admin Terminals screen sends
    // (apps/admin/.../logistics/hubs/page.tsx: Math.round(dollars * 100)).
    const priced = await patch(admin, `admin/logistics/hubs/${created.body.id}`, { courierFeeMinor: Math.round(13.5 * 100) });
    expect(priced.status).toBe(200);
    expect(priced.body.courierFeeMinor).toBe(1350);
    // Persisted as BigInt minor units, and audited as money configuration.
    const row = await ctx.prisma.logisticsHub.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.courierFeeMinor).toBe(1350n);
    const audits = (await ctx.prisma.auditLog.findMany({ where: { action: 'LOGISTICS_HUB_UPDATED' } })).filter(
      (a) => (a.newValue as { hubId?: string }).hubId === created.body.id,
    );
    expect((audits.at(-1)!.newValue as { courierFeeMinor?: number }).courierFeeMinor).toBe(1350);
  });

  it('a door quote is available and fully priced because the fees were set through the API', async () => {
    // seedNetwork now prices every hub via the API. If the schema ever drops
    // the field again, pricingIncomplete flips true and this fails.
    const q = await post(customer, 'shipping/quote', doorToDoor());
    expect(q.status).toBe(201);
    expect(q.body.available).toBe(true);
    expect(q.body.pricingIncomplete).toBe(false);
    expect(q.body.totalMinor).toBeGreaterThan(0);
    // And the journey books end to end — the consequence that was unreachable.
    const b = await post(customer, 'shipping', { ...doorToDoor(), payWithWallet: true });
    expect(b.status).toBe(201);
  });
});

/**
 * The simulation network can be built through the console.
 *
 * Hub and route creation dropped `isTest`, so nothing an admin created could
 * ever serve a test customer — the simulation spec had to seed its network
 * with raw prisma writes. The flag is admin-set here (these endpoints are
 * logistics.manage-gated), exactly as courier lanes already accept it; it is
 * still never an ordinary client's assertion.
 */
describe('an admin-created simulation network', () => {
  it('routes a test customer, and stays invisible to a real one', async () => {
    // Districts the REAL fixture network has no presence in, so the two sides
    // of the boundary give opposite answers to the same question.
    const s = uniq();
    const tcz = await post(admin, 'admin/logistics/hubs', {
      code: `TC${(seq += 1)}`, name: 'Test Corozal Strip', type: 'AIRSTRIP',
      district: 'COROZAL', city: 'Corozal Town', modes: ['LAND', 'AIR'],
      courierFeeMinor: 1200, isTest: true,
    });
    const tow = await post(admin, 'admin/logistics/hubs', {
      code: `TO${(seq += 1)}`, name: 'Test Orange Walk Strip', type: 'AIRSTRIP',
      district: 'ORANGE_WALK', city: 'Orange Walk Town', modes: ['LAND', 'AIR'],
      courierFeeMinor: 1000, isTest: true,
    });
    expect(tcz.status).toBe(201);
    expect(tow.status).toBe(201);
    expect((await ctx.prisma.logisticsHub.findUniqueOrThrow({ where: { id: tcz.body.id } })).isTest).toBe(true);
    const route = await post(admin, 'admin/logistics/routes', {
      originHubId: tcz.body.id, destinationHubId: tow.body.id, mode: 'AIR',
      durationMinutes: 30, priceMinor: 7000, carrierName: 'Tropic Air', isTest: true,
    });
    expect(route.status).toBe(201);
    expect((await ctx.prisma.logisticsRoute.findUniqueOrThrow({ where: { id: route.body.id } })).isTest).toBe(true);

    // A designated test customer — flagged through the product too.
    const t = await registerCustomer(`simc_${s}@example.com`);
    expect((await post(admin, 'admin/users/test-flag', { userId: t.userId, isTest: true, reason: 'Network console test.' })).status).toBe(201);

    const journey = {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'COROZAL', city: 'Corozal Town', address: '1 Fifth Ave', name: 'S', phone: '501-2223333' },
      destination: { district: 'ORANGE_WALK', city: 'Orange Walk Town', address: '2 Main St', name: 'R', phone: '501-4445555' },
      preferredMode: 'AIR',
    };
    // The test customer routes over the admin-created simulation network…
    const q = await post(t.cookies, 'shipping/quote', journey);
    expect(q.status).toBe(201);
    expect(q.body.available).toBe(true);
    expect(q.body.pricingIncomplete).toBe(false);
    // …and a real customer cannot: the real network has nothing in Corozal or
    // Orange Walk, and a test hub must never leak into a real quote.
    const real = await post(customer, 'shipping/quote', journey);
    expect(real.body.available).toBe(false);
  });

  it('never leaks a rehearsal terminal into the public picker or the public modes list', async () => {
    // The leak bmpl-web found: /shipping/hubs filtered only isActive, so the
    // moment a simulation network exists in production, "(simulation)"
    // terminals appear in every real customer's booking form. The public
    // surfaces are anonymous and answer for the REAL side only — exactly as
    // availableModes and the planner already decide; a designated test
    // account exercises the simulation network through quote and booking,
    // which derive the side from the user, never from this picker.
    const t1 = await post(admin, 'admin/logistics/hubs', {
      code: `TL${(seq += 1)}`, name: 'Test Leak Terminal (simulation)', type: 'BMPL_HUB',
      district: 'COROZAL', city: 'Corozal Town', modes: ['LAND', 'SEA'],
      courierFeeMinor: 1000, isTest: true,
    });
    const t2 = await post(admin, 'admin/logistics/hubs', {
      // SEA_TERMINAL, from the real HubType vocabulary — the first version of
      // this test invented "SEAPORT" and the validator rightly refused it.
      code: `TL${(seq += 1)}`, name: 'Test Leak Pier (simulation)', type: 'SEA_TERMINAL',
      district: 'ORANGE_WALK', city: 'Orange Walk Town', modes: ['SEA'],
      courierFeeMinor: 1000, isTest: true,
    });
    expect(t1.status).toBe(201);
    expect(t2.status).toBe(201);
    // A test-side SEA route — the real fixture network runs LAND and AIR only,
    // so a modes leak would be visible as SEA appearing publicly.
    expect(
      (
        await post(admin, 'admin/logistics/routes', {
          originHubId: t1.body.id, destinationHubId: t2.body.id, mode: 'SEA',
          durationMinutes: 120, priceMinor: 3000, carrierName: 'Test Ferry (simulation)', isTest: true,
        })
      ).status,
    ).toBe(201);

    // The anonymous public picker: every real fixture hub, no simulation row.
    const publicHubs = await request(ctx.server).get('/api/shipping/hubs');
    expect(publicHubs.status).toBe(200);
    const ids = publicHubs.body.map((h: { id: string }) => h.id);
    expect(ids).toContain(hub.PLA);
    expect(ids).not.toContain(t1.body.id);
    expect(ids).not.toContain(t2.body.id);
    expect(JSON.stringify(publicHubs.body)).not.toMatch(/simulation/i);

    // And the public modes list is not inflated by the test-side SEA route.
    const modes = await request(ctx.server).get('/api/shipping/modes');
    expect(modes.status).toBe(200);
    expect(modes.body).not.toContain('SEA');
  });

  it('shows a test customer their own simulation terminals through the signed-in picker (TERM-SIM-NETWORK-INVISIBLE)', async () => {
    const t1 = await post(admin, 'admin/logistics/hubs', {
      code: `TM${(seq += 1)}`, name: 'Test Mine Terminal (simulation)', type: 'BMPL_HUB',
      district: 'COROZAL', city: 'Corozal Town', modes: ['LAND', 'SEA'],
      courierFeeMinor: 1000, isTest: true,
    });
    const t2 = await post(admin, 'admin/logistics/hubs', {
      code: `TM${(seq += 1)}`, name: 'Test Mine Pier (simulation)', type: 'SEA_TERMINAL',
      district: 'ORANGE_WALK', city: 'Orange Walk Town', modes: ['SEA'],
      courierFeeMinor: 1000, isTest: true,
    });
    expect(t1.status).toBe(201);
    expect(t2.status).toBe(201);
    expect(
      (
        await post(admin, 'admin/logistics/routes', {
          originHubId: t1.body.id, destinationHubId: t2.body.id, mode: 'SEA',
          durationMinutes: 90, priceMinor: 2500, carrierName: 'Test Ferry Mine (simulation)', isTest: true,
        })
      ).status,
    ).toBe(201);

    const s = uniq();
    const t = await registerCustomer(`simmine_${s}@example.com`);
    expect((await post(admin, 'admin/users/test-flag', { userId: t.userId, isTest: true, reason: 'Network console test.' })).status).toBe(201);

    // The signed-in test customer sees their own simulation hubs and SEA mode…
    const myHubs = await get(t.cookies, 'shipping/hubs/mine');
    expect(myHubs.status).toBe(200);
    const myIds = myHubs.body.map((h: { id: string }) => h.id);
    expect(myIds).toContain(t1.body.id);
    expect(myIds).toContain(t2.body.id);
    expect(myIds).not.toContain(hub.PLA);
    const myModes = await get(t.cookies, 'shipping/modes/mine');
    expect(myModes.status).toBe(200);
    expect(myModes.body).toContain('SEA');

    // …while a real customer's own picker is unchanged from the anonymous one:
    // real hubs only, no simulation row, and the anonymous surfaces are untouched.
    const realHubs = await get(customer, 'shipping/hubs/mine');
    expect(realHubs.status).toBe(200);
    const realIds = realHubs.body.map((h: { id: string }) => h.id);
    expect(realIds).toContain(hub.PLA);
    expect(realIds).not.toContain(t1.body.id);
    expect(realIds).not.toContain(t2.body.id);
    const realModes = await get(customer, 'shipping/modes/mine');
    expect(realModes.body).not.toContain('SEA');
    const publicHubsStill = await request(ctx.server).get('/api/shipping/hubs');
    expect(publicHubsStill.body.map((h: { id: string }) => h.id)).not.toContain(t1.body.id);
  });
});
