/**
 * Transport-leg (LINE_HAUL) operation — the untested corner Edward's UAT block
 * lives in (BMPL-138), against real Postgres.
 *
 * qa's BMPL-140 audit found the happy path covered by the journey walks but
 * ZERO negatives: nothing pinned what depart/arrive refuse, and nothing pinned
 * the permission they demand. This suite closes that corner, cause-independent
 * of whatever Edward's live rows turn out to say:
 *
 *  - depart refuses a courier leg, and a leg whose turn has not come;
 *  - arrive refuses a leg that is not in transit;
 *  - both refuse an admin holding logistics.read only (the limited-admin PAIR —
 *    a super-admin-only test proves nothing about the gate);
 *  - the full walk of Edward's journey shape (San Pedro -> Belize City over
 *    SEA) pins the release chain: prior handoff flips the LINE_HAUL
 *    PENDING -> READY, depart stamps departedAt and hands custody HUB ->
 *    CARRIER, arrive stamps arrivedAt, and the arrival handoff makes the
 *    LAST_MILE assignable.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { belizeCalendarDate } from '@bmpl/shared';
import { bootApp, cookiesOf, findPinLeak, resetDb, seedLimitedAdmin, seedRoles, seedBaselineCourierCoverage, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let adminUserId: string;
let readOnlyAdmin: string[];
let customer: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

let hub: Record<string, string> = {};

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** An approved, online driver with a vehicle, serving the Belize district. */
async function makeDriver() {
  const s = uniq();
  const { cookies, userId } = await registerUser(`tdrv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId,
      legalName: 'T Driver',
      displayName: `Tdr${s}`,
      phone: '+5016000000',
      homeDistrict: 'BELIZE',
      licenceNumber: `TDL-${s}`,
      licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED',
      availability: 'ONLINE',
      isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id,
      type: 'CAR', make: 'Toyota', model: 'Hilux',
      licencePlate: `TL-${s}`.slice(0, 18),
      registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/** Edward's geography: two water-taxi terminals, one SEA route between them. */
async function seedWaterTaxiNetwork() {
  hub = {};
  for (const h of [
    { code: 'SPW', name: 'San Pedro Water Taxi Terminal', city: 'San Pedro', fee: 1500 },
    { code: 'BZW', name: 'Belize City Water Taxi Terminal', city: 'Belize City', fee: 1000 },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'WATER_TAXI_TERMINAL', district: 'BELIZE', city: h.city, modes: ['LAND', 'SEA'],
      courierFeeMinor: h.fee,
    });
    expect(r.status).toBe(201);
    hub[h.code] = r.body.id;
  }
  expect((await post(admin, 'admin/logistics/routes', {
    originHubId: hub.SPW, destinationHubId: hub.BZW, mode: 'SEA',
    durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  })).status).toBe(201);
}

/** Manual dispatch, matching production. */
async function disableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: false };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

/** Door to door across the water: courier -> water taxi -> courier. */
async function book() {
  const r = await post(customer, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: 'San Pedro', address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { district: 'BELIZE', city: 'Belize City', address: '2 Albert Street', name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description: 'One box',
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

const legs = (shipmentId: string) =>
  ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

async function pinOf(legId: string) {
  const leg = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPin: true } });
  return leg.handoffPin!;
}

// findPinLeak (BMPL-348 / SEC-1) now lives in ./helpers, shared by every spec
// that checks a PIN never leaks through a whole response body.

const assign = (legId: string, d: { driverProfileId: string; vehicleId: string }) =>
  post(admin, `admin/logistics/legs/${legId}/assign`, { driverProfileId: d.driverProfileId, vehicleId: d.vehicleId });

/** A driver walks a courier leg from offer to handoff. Every leg driven here
 *  ends at a terminal (hub.SPW), so the handoff itself must come from staff
 *  (EDW-P4) — the courier presents the code in person, but it is the desk
 *  that submits it, naming the courier as who presented it. */
async function driveCourierLeg(driver: { cookies: string[]; userId: string }, legId: string) {
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/accept`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/pickup`, { pin: await pickupPinFor(legId) })).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/in-transit`)).status).toBe(201);
  expect((await post(driver.cookies, `driver/shipping-jobs/${legId}/arriving`)).status).toBe(201);
  expect((await post(admin, `admin/logistics/legs/${legId}/handoff`, {
    pin: await pinOf(legId), receivedByName: 'Counter staff', presentedCourierUserId: driver.userId,
  })).status).toBe(201);
}

/** Booked, with the first mile driven to the terminal: the LINE_HAUL's turn. */
async function bookedWithFirstMileDone(driver: Awaited<ReturnType<typeof makeDriver>>) {
  const s = await book();
  const rows = await legs(s.id);
  const first = rows.find((l) => l.kind === 'FIRST_MILE')!;
  expect((await assign(first.id, driver)).status).toBe(201);
  await driveCourierLeg(driver, first.id);
  return { shipment: s, lineHaul: (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')! };
}

/** SHIPPING-E2E: a FIRST_MILE/DIRECT leg on a needsFirstMile service now
 *  enforces the sender's pickup code. Harmless to send on a leg that does
 *  not enforce one (LAST_MILE, etc.) — it is simply ignored there, same
 *  contract Oscar builds against. */
async function pickupPinFor(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { pickupPin: true } })).pickupPin!;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  adminUserId = a.id;
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  // The PAIR for every permission assertion: an admin who can look but not act.
  const limited = await seedLimitedAdmin(ctx.prisma, `tro_readonly_${uniq()}@example.com`, ['logistics.read']);
  readOnlyAdmin = cookiesOf(
    await request(ctx.server).post('/api/auth/login').send({ email: limited.email, password: limited.password }),
  );
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await ctx.prisma.shipmentLegOffer.deleteMany();
  await ctx.prisma.custodyEvent.deleteMany();
  await ctx.prisma.driverEarning.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  await ctx.prisma.driverServiceArea.deleteMany();
  await ctx.prisma.driverVehicle.deleteMany();
  await ctx.prisma.driverProfile.deleteMany();
  const c = await registerUser(`tcust_${uniq()}@example.com`);
  customer = c.cookies;
  await post(admin, 'admin/wallet/test-credit', { userId: c.userId, amountMinor: 100_000, reason: 'Transport-leg fixture.' });
  await disableDispatch();
  await seedWaterTaxiNetwork();
  await seedBaselineCourierCoverage(ctx.prisma);
});

/* ------------------------------------------------------------------------- */

describe('what depart and arrive refuse', () => {
  it('depart refuses a courier leg — only a transport leg departs from a terminal', async () => {
    const s = await book();
    const first = (await legs(s.id)).find((l) => l.kind === 'FIRST_MILE')!;
    const r = await post(admin, `admin/logistics/legs/${first.id}/depart`, {});
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('Only a transport leg');
  });

  it('depart refuses a transport leg whose turn has not come', async () => {
    const s = await book();
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;
    expect(lineHaul.status).toBe('PENDING'); // the first mile has not moved
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {});
    expect(r.status).toBe(400);
    // Sequence is authority: the refusal names the ordering, not a vague state.
    expect(r.body.message).toContain('has not reached this leg');
  });

  it('arrive refuses a leg that is not in transit', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    expect(lineHaul.status).toBe('READY'); // ready, but it has not departed
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`);
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('not in transit');
  });

  it('depart and arrive demand logistics.operate — logistics.read alone is refused', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    // The leg is genuinely workable — so the ONLY thing refusing is the permission.
    expect(lineHaul.status).toBe('READY');
    expect((await post(readOnlyAdmin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(403);
    expect((await post(readOnlyAdmin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(403);
    // And the pair's other half: the operating admin is accepted.
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
  });
});

/**
 * MDF-560 (owner-escalated): Oscar found departLeg does not gate on a formal
 * operator assignment and pulled a false "cannot move until a carrier is
 * assigned" sentence rather than ship it. The owner's own ruling: a formal
 * assignment first is correctly NOT required — an admin confirming a
 * departure arranged with a carrier by phone is ordinary operational work —
 * but a leg must never depart with genuinely nobody on record as carrying
 * it. These pin that line exactly: refused only when operator, leg-level
 * carrier name AND the route's own carrier label are all absent at once;
 * accepted the moment any one of the three names someone.
 */
describe('a transport leg must name a carrier somewhere before it can depart (MDF-560)', () => {
  it('refuses when nobody is on record anywhere — no operator, no carrier name on the leg or the route', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    // Blank the route's own "Carrier" field — reachable through the real
    // admin form today (it is optional there), unlike the structurally-
    // unreachable no-routeId state pinned elsewhere in this suite.
    await ctx.prisma.logisticsRoute.update({ where: { id: lineHaul.routeId! }, data: { carrierName: null } });
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {});
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/no carrier is identified/i);
    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(after.status).toBe('READY');
    expect(after.departedAt).toBeNull();
  });

  it('accepts a carrier name typed at departure — the phone-arranged case the owner wants kept open', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    await ctx.prisma.logisticsRoute.update({ where: { id: lineHaul.routeId! }, data: { carrierName: null } });
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, { carrierName: 'Arranged by phone — Coastal Carriers' });
    expect(r.status).toBe(201);
    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(after.status).toBe('IN_PROGRESS');
    expect(after.carrierName).toBe('Arranged by phone — Coastal Carriers');
  });

  it('accepts a formally assigned operator even with no carrier name anywhere else', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    await ctx.prisma.logisticsRoute.update({ where: { id: lineHaul.routeId! }, data: { carrierName: null } });
    // The real assignment flow (setLegOperator + the carrier's own accept) is
    // already covered end-to-end in carrier-provider-lifecycle.integration.spec.ts;
    // this only needs departLeg to trust operatedByProviderId once it is set,
    // not re-prove how it gets there.
    const op = await registerUser(`tro_operator_${uniq()}@example.com`);
    const provider = await ctx.prisma.shippingProviderProfile.create({
      data: { userId: op.userId, businessName: 'Synthetic Test Carrier Org', contactEmail: `tro_operator_${uniq()}@example.com` },
    });
    // MDF-1177: this fixture's subject (MDF-560) is that a formal operator
    // assignment alone names a carrier, independent of carrierName — it was
    // never an assertion about acceptance, which did not exist as a concept
    // when MDF-560 was written (d9fd2dd9: "require at least one of
    // operatedByProviderId, carrierName..., or the route's own carrierName").
    // operatorAcceptedAt is set here so this still represents "a carrier is
    // formally on record" under MDF-1177's own, now-stricter reading of
    // that phrase, without weakening either guard's assertion.
    await ctx.prisma.shipmentLeg.update({
      where: { id: lineHaul.id },
      data: { operatedByProviderId: provider.id, operatorAcceptedAt: new Date() },
    });
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {});
    expect(r.status).toBe(201);
    // MDF-500/TERM-DEPARTED-LEG-FORGETS-THE-CARRIER-THAT-CLEARED-IT: a formal
    // operator org is NOT blended into the display label — carrierName stays
    // exactly what it was (null), untouched by this depart.
    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(after.carrierName).toBeNull();
  });

  it('still departs normally when the route names its own carrier — unchanged from before this check', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    // seedWaterTaxiNetwork() already names 'UAT Water Taxi' on this route.
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {});
    expect(r.status).toBe(201);
  });

  /**
   * TERM-DEPARTED-LEG-FORGETS-THE-CARRIER-THAT-CLEARED-IT: the guard above
   * accepts the ROUTE's own carrier name as identifying who carries this leg
   * — so the leg that just departed on that basis must end up recording it,
   * not stay null forever while every later reader (the admin ops list
   * included) sees a carrier-less departed leg that in fact departed
   * correctly.
   */
  it('backfills the route\'s own carrier name onto the leg once it departs on that basis alone', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    expect(lineHaul.carrierName).toBeNull();
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {});
    expect(r.status).toBe(201);
    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(after.carrierName).toBe('UAT Water Taxi');
  });

  it('keeps an explicit carrier name supplied at departure — does not get overwritten by the route\'s', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, { carrierName: 'Relief Carrier — not the route default' });
    expect(r.status).toBe(201);
    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(after.carrierName).toBe('Relief Carrier — not the route default');
  });
});

describe('recording a transport leg\'s scheduled departure/arrival (BMPL-346)', () => {
  it('demands logistics.operate — logistics.read alone is refused', async () => {
    const s = await book();
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect((await post(readOnlyAdmin, `admin/logistics/legs/${lineHaul.id}/schedule`, { scheduledDepartureAt: future })).status).toBe(403);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, { scheduledDepartureAt: future })).status).toBe(201);
  });

  it('never leaks the leg\'s own handoff PIN back through the response, holding logistics.operate alone', async () => {
    const s = await book();
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;
    const pin = await pinOf(lineHaul.id);
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
      scheduledDepartureAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(r.status).toBe(201);
    expect(findPinLeak(r.body, pin)).toBeNull();
  });

  it('refuses a courier leg — there is nothing here for a driver-worked leg to commit to', async () => {
    const s = await book();
    const firstMile = (await legs(s.id)).find((l) => l.kind === 'FIRST_MILE')!;
    const r = await post(admin, `admin/logistics/legs/${firstMile.id}/schedule`, {
      scheduledDepartureAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('Only a transport leg');
  });

  it('accepts a commitment on a leg whose turn has not even come yet — a carrier\'s fixed sailing is real before the first mile finishes', async () => {
    const s = await book();
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;
    expect(lineHaul.status).toBe('PENDING'); // the first mile has not moved — depart itself would refuse here
    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
      scheduledDepartureAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(r.status).toBe(201);
    const row = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(row.status).toBe('PENDING'); // scheduling is not a state transition
    expect(row.scheduledDepartureAt).not.toBeNull();
  });

  it('rejects an empty patch, a past time, and arrival before departure', async () => {
    const s = await book();
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;

    const empty = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {});
    expect(empty.status).toBe(400);

    const past = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
      scheduledDepartureAt: new Date(Date.now() - 3600_000).toISOString(),
    });
    expect(past.status).toBe(400);
    expect(past.body.message).toContain('already passed');

    const departureAt = new Date(Date.now() + 7200_000);
    const backwards = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
      scheduledDepartureAt: departureAt.toISOString(),
      scheduledArrivalAt: new Date(departureAt.getTime() - 60_000).toISOString(),
    });
    expect(backwards.status).toBe(400);
    expect(JSON.stringify(backwards.body)).toContain('after the scheduled departure');
  });

  /**
   * Named invariant (owner ruling, BMPL-346 CI review): A RECORDED SCHEDULE
   * MAY DESCRIBE THE PAST ONLY FOR AN EVENT THAT HAS ALREADY HAPPENED —
   * equivalently, a scheduled time must never create a knowingly false ETA.
   * Each test name below states the half of the invariant it proves, so a
   * failure message teaches the rule rather than just naming a symptom.
   */
  describe('the invariant: a recorded schedule may describe the past only for an event that already happened', () => {
    it('REFUSES a past scheduledArrivalAt on a leg that has not arrived — that would be a knowingly false ETA', async () => {
      const driver = await makeDriver();
      const { lineHaul } = await bookedWithFirstMileDone(driver);
      expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
      const departed = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
      expect(departed.arrivedAt).toBeNull(); // the event this field describes has not happened

      // A past scheduledArrivalAt here would be read DIRECTLY as a
      // confident KNOWN ETA (projectLineHaul, no clamp) for a shipment that
      // has not arrived — worse than UNKNOWN. This is the knowingly-false
      // case the invariant exists to refuse.
      const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
        scheduledArrivalAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(r.status).toBe(400);
      expect(r.body.message).toContain('already passed');
    });

    it('ACCEPTS a past scheduledDepartureAt on a leg that has departed — that event already happened, so it is history, not a false ETA', async () => {
      const driver = await makeDriver();
      const { lineHaul } = await bookedWithFirstMileDone(driver);
      expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
      const departed = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
      expect(departed.departedAt).not.toBeNull(); // the event this field describes already happened

      // projectLineHaul only ever uses this field clamped to
      // max(scheduledDepartureAt, anchor) — a past value here can never
      // produce a false ETA, only fall back to "now". Refusing it was the
      // bug the invariant caught, and an EXCEPTION leg is exactly where a
      // time gets fixed after the fact.
      const pastDeparture = new Date(Date.now() - 3600_000);
      const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
        scheduledDepartureAt: pastDeparture.toISOString(),
      });
      expect(r.status).toBe(201);
      expect(
        (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } })).scheduledDepartureAt?.toISOString(),
      ).toBe(pastDeparture.toISOString());
    });

    it('ACCEPTS a past scheduledArrivalAt too, once the leg has actually arrived (even before handoff) — that event already happened', async () => {
      const driver = await makeDriver();
      const { lineHaul } = await bookedWithFirstMileDone(driver);
      expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
      expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
      const arrived = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
      expect(arrived.arrivedAt).not.toBeNull(); // the event this field describes already happened
      expect(arrived.status).toBe('IN_PROGRESS'); // arrive stamps only; handoff still pending

      const pastArrival = new Date(Date.now() - 1800_000);
      const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
        scheduledArrivalAt: pastArrival.toISOString(),
      });
      expect(r.status).toBe(201);
      expect(
        (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } })).scheduledArrivalAt?.toISOString(),
      ).toBe(pastArrival.toISOString());
    });
  });

  it('a partial update leaves the other field exactly as it stood', async () => {
    const s = await book();
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;
    const departureAt = new Date(Date.now() + 3600_000);
    const arrivalAt = new Date(Date.now() + 7200_000);

    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, { scheduledDepartureAt: departureAt.toISOString() })).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, { scheduledArrivalAt: arrivalAt.toISOString() })).status).toBe(201);

    const row = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(row.scheduledDepartureAt?.toISOString()).toBe(departureAt.toISOString());
    expect(row.scheduledArrivalAt?.toISOString()).toBe(arrivalAt.toISOString());

    // Readable on the staff shipment view, not just the raw row.
    const view = await request(ctx.server).get(`/api/admin/logistics/shipments/${s.reference}`).set('Cookie', admin);
    const legOut = view.body.legs.find((l: { id: string }) => l.id === lineHaul.id);
    expect(legOut.scheduledDepartureAt).toBe(departureAt.toISOString());
    expect(legOut.scheduledArrivalAt).toBe(arrivalAt.toISOString());
  });

  it('refuses once the leg is COMPLETED — a finished journey does not get a schedule rewritten onto it', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, {
      pin: await pinOf(lineHaul.id), receivedByName: 'Desk BZW',
    })).status).toBe(201);

    const r = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
      scheduledDepartureAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('completed');
  });

  it('leaves depart/arrive behaving exactly as before when nothing was ever scheduled — absence still means unconstrained', async () => {
    // No call to /schedule anywhere in this test. If this ever behaves any
    // differently from the pre-existing walk above, BMPL-346 broke a leg
    // that never opted into the new field.
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    expect(lineHaul.scheduledDepartureAt).toBeNull();
    expect(lineHaul.scheduledArrivalAt).toBeNull();
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    const row = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(row.status).toBe('IN_PROGRESS');
    expect(row.departedAt).not.toBeNull();
    expect(row.arrivedAt).not.toBeNull();
    // And scheduling AFTER a real departure does not disturb the real stamps.
    const scheduled = await post(admin, `admin/logistics/legs/${lineHaul.id}/schedule`, {
      scheduledArrivalAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(scheduled.status).toBe(201);
    const after = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(after.departedAt?.toISOString()).toBe(row.departedAt!.toISOString());
    expect(after.arrivedAt?.toISOString()).toBe(row.arrivedAt!.toISOString());
  });
});

describe("Edward's journey shape: San Pedro -> Belize City by water taxi", () => {
  it('plans as courier -> SEA line-haul -> courier, and only the first mile is workable', async () => {
    const s = await book();
    const rows = await legs(s.id);
    expect(rows.map((l) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LAST_MILE']);
    expect(rows[1]!.mode).toBe('SEA');
    expect(rows.map((l) => l.status)).toEqual(['READY', 'PENDING', 'PENDING']);
  });

  it('the first-mile handoff releases the line-haul: PENDING -> READY', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    // THE release regression. If this ever fails on a journey of this shape,
    // Edward's cause (a) is reproduced right here.
    expect(lineHaul.status).toBe('READY');
  });

  it('departs, arrives, hands off — and the last mile becomes assignable', async () => {
    const driver = await makeDriver();
    const { shipment, lineHaul } = await bookedWithFirstMileDone(driver);

    // Depart: stamps, custody, shipment status.
    const departed = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {
      carrierName: 'UAT Water Taxi', carrierBookingRef: 'WT-07', note: 'On the 09:00 boat.',
    });
    expect(departed.status).toBe(201);
    let row = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(row.status).toBe('IN_PROGRESS');
    expect(row.departedAt).not.toBeNull();
    expect(row.carrierBookingRef).toBe('WT-07');
    const custody = await ctx.prisma.custodyEvent.findFirst({
      where: { shipmentLegId: lineHaul.id, toHolder: 'CARRIER' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(custody?.fromHolder).toBe('HUB');
    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id } })).status).toBe('IN_TRANSIT');

    // Arrive: the stamp, nothing completed yet.
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    row = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } });
    expect(row.arrivedAt).not.toBeNull();
    expect(row.status).toBe('IN_PROGRESS');

    // Handoff at the far terminal completes the leg and releases the last mile.
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, {
      pin: await pinOf(lineHaul.id), receivedByName: 'Desk BZW',
    })).status).toBe(201);
    const after = await legs(shipment.id);
    expect(after.find((l) => l.kind === 'LINE_HAUL')!.status).toBe('COMPLETED');
    const lastMile = after.find((l) => l.kind === 'LAST_MILE')!;
    expect(lastMile.status).toBe('READY');

    // "Assignable" proven by assigning: the manual path production actually uses.
    expect((await assign(lastMile.id, driver)).status).toBe(201);
  });
});

/**
 * Edward REQ 6: the complete chain, proven in one continuous walk rather than
 * as a set of individually-tested links. Sender -> FIRST_MILE courier ->
 * terminal -> LINE_HAUL carrier -> destination terminal -> LAST_MILE courier
 * -> recipient. "Collection" here means the recipient's own door handoff (the
 * LAST_MILE leg's completeLeg, toHolder RECIPIENT) — the chain this ticket
 * names ends at "recipient", not at a hub-side AWAITING_COLLECTION pickup
 * (that is `recordCollection`, a different ending for a different service
 * shape, exercised in shipping-collection.integration.spec.ts).
 *
 * At every real handoff: (a) a courier who is NOT the currently assigned one
 * is refused, (b) a wrong code is refused and counted against the same
 * lockout a wrong courier uses, (c) the custody trail gains exactly one row
 * per real transfer — none for a rejected attempt, (d) the raw code never
 * appears in a response that has no business holding it.
 */
describe('the complete chain, sender to recipient, every handoff proven (Edward REQ 6)', () => {
  const custodyCount = (shipmentId: string) => ctx.prisma.custodyEvent.count({ where: { shipmentId } });
  const custodyTrail = async (shipmentId: string) =>
    (await ctx.prisma.custodyEvent.findMany({ where: { shipmentId }, orderBy: { occurredAt: 'asc' } })).map((c) => ({
      from: c.fromHolder,
      to: c.toHolder,
    }));
  const attemptsOn = async (legId: string) =>
    (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPinAttempts: true } })).handoffPinAttempts;
  const otherPin = (real: string) => (real === '0000' ? '1111' : '0000');

  it('books, walks the full journey, and refuses every wrong courier and wrong code along the way', async () => {
    const driver1 = await makeDriver(); // first mile
    const bumped = await makeDriver(); // assigned to the last mile, then displaced
    const driver2 = await makeDriver(); // the courier who actually finishes it

    const s = await book();
    const rows = await legs(s.id);
    const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
    const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
    const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;
    // Booking itself writes the chain's first row (null -> SENDER, "the sender
    // holds it until somebody collects it") — the chain has no gap at its
    // start, so the count begins at 1, not 0.
    expect(await custodyCount(s.id)).toBe(1);

    /* ---------------------------------------------------- FIRST_MILE leg */
    expect((await assign(firstMile.id, driver1)).status).toBe(201);

    // (a) A courier never offered this leg cannot touch it — 404, not 403, so
    // a stranger cannot even learn that a job exists there.
    expect((await post(bumped.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(404);
    expect((await post(driver1.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
    expect((await post(bumped.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: await pickupPinFor(firstMile.id) })).status).toBe(404);
    expect((await post(driver1.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: await pickupPinFor(firstMile.id) })).status).toBe(201);
    // (c) Sender -> courier: exactly one NEW custody row, the moment it really happened.
    expect(await custodyCount(s.id)).toBe(2);

    expect((await post(driver1.cookies, `driver/shipping-jobs/${firstMile.id}/in-transit`)).status).toBe(201);
    expect((await post(driver1.cookies, `driver/shipping-jobs/${firstMile.id}/arriving`)).status).toBe(201);

    const firstMilePin = await pinOf(firstMile.id);
    // (d) The courier who must PRODUCE this code never reads it off their own
    // screen — they have to be told it by the desk. Their own job view must
    // not carry it in any form.
    const ownJob = await request(ctx.server).get(`/api/driver/shipping-jobs/${firstMile.id}`).set('Cookie', driver1.cookies);
    expect(ownJob.status).toBe(200);
    expect(findPinLeak(ownJob.body, firstMilePin)).toBeNull();

    // Staff can no longer read a FIRST_MILE code at all (TERM-5 narrowed the
    // staff reveal to LINE_HAUL only — staff relaying it verbally made the
    // handoff "proof" circular). The one legitimate way anyone reads it now:
    // the assigned courier's own self-reveal.
    const staffReveal = await request(ctx.server).get(`/api/admin/logistics/legs/${firstMile.id}/handoff-pin`).set('Cookie', admin);
    expect(staffReveal.status).toBe(400);

    const revealed = await request(ctx.server).get(`/api/driver/shipping-jobs/${firstMile.id}/code`).set('Cookie', driver1.cookies);
    expect(revealed.status).toBe(200);
    expect(revealed.body.code).toBe(firstMilePin);

    // (b) A wrong code: refused, and counted. Submitted by staff naming the
    // assigned courier (EDW-P4: the courier's own direct call is refused
    // before the pin is even looked at, so it cannot exercise THIS lockout —
    // the legitimate desk submission is what actually reaches the pin check
    // in production now).
    expect(
      (
        await post(admin, `admin/logistics/legs/${firstMile.id}/handoff`, {
          pin: otherPin(firstMilePin),
          receivedByName: 'Desk',
          presentedCourierUserId: driver1.userId,
        })
      ).status,
    ).toBe(400);
    expect(await attemptsOn(firstMile.id)).toBe(1);
    expect(await custodyCount(s.id)).toBe(2); // a rejected attempt moves nothing

    // (a) The right code, from someone who is NOT the assigned courier — here,
    // the desk itself trying to complete a courier's own leg on their behalf,
    // naming itself (an explicit, genuine, WRONG identity claim) rather than
    // submitting with no claim at all — is ALSO refused, with the SAME message
    // shape and the SAME shared counter (BMPL-174): wrong-courier and
    // wrong-code are one failure path on purpose, so neither can be used to
    // probe for the other. An explicit claim is what keeps this submission on
    // that shared path; SHIP-COLLECTION-FAILED-NONATTEMPT-BURNS-LOCKOUT (#890)
    // added an earlier, counter-free refusal only for the "nobody asserted
    // anything" shape — naming presentedCourierUserId here means this
    // submission is not that shape, so the original assertions still hold.
    const staffAttempt = await post(admin, `admin/logistics/legs/${firstMile.id}/handoff`, {
      pin: firstMilePin,
      receivedByName: 'Desk',
      presentedCourierUserId: adminUserId,
    });
    expect(staffAttempt.status).toBe(400);
    expect(staffAttempt.body.message).toMatch(/not right/i);
    expect(await attemptsOn(firstMile.id)).toBe(2);
    expect(await custodyCount(s.id)).toBe(2);

    // EDW-P4: the courier can no longer self-complete a handoff into a
    // terminal — only staff may receive custody there (the pickup side
    // already had this; the handoff side did not). Refused before the pin
    // is even checked (`destinationHubId != null`, self-asserted), so it
    // does not burn an attempt — this is not a wrong-code guess.
    const selfSubmit = await post(driver1.cookies, `driver/shipping-jobs/${firstMile.id}/handoff`, { pin: firstMilePin, receivedByName: 'Desk SPW' });
    expect(selfSubmit.status).toBe(400);
    expect(await attemptsOn(firstMile.id)).toBe(2); // unchanged
    expect(await custodyCount(s.id)).toBe(2); // nothing moved

    // The right code, from STAFF, naming the actual currently-assigned
    // courier as who presented it: succeeds — a terminal desk genuinely
    // receiving the parcel, actor (staff) and presented identity (courier)
    // being two different people.
    expect(
      (
        await post(admin, `admin/logistics/legs/${firstMile.id}/handoff`, {
          pin: firstMilePin,
          receivedByName: 'Desk SPW',
          presentedCourierUserId: driver1.userId,
        })
      ).status,
    ).toBe(201);
    expect(await custodyCount(s.id)).toBe(3); // courier -> hub

    /* -------------------------------------------------------- LINE_HAUL leg */
    expect((await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } })).status).toBe('READY');

    expect(
      (await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi', carrierBookingRef: 'WT-42' })).status,
    ).toBe(201);
    expect(await custodyCount(s.id)).toBe(4); // hub -> carrier

    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    expect(await custodyCount(s.id)).toBe(4); // arrival stamps only — custody has not moved yet

    const lineHaulPin = await pinOf(lineHaul.id);
    expect((await request(ctx.server).get(`/api/admin/logistics/legs/${lineHaul.id}/handoff-pin`).set('Cookie', admin)).body.handoffPin).toBe(
      lineHaulPin,
    );

    expect(
      (await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, { pin: otherPin(lineHaulPin), receivedByName: 'Desk BZW' })).status,
    ).toBe(400);
    expect(await attemptsOn(lineHaul.id)).toBe(1);
    expect(await custodyCount(s.id)).toBe(4);

    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, { pin: lineHaulPin, receivedByName: 'Desk BZW' })).status).toBe(
      201,
    );
    expect(await custodyCount(s.id)).toBe(5); // carrier -> hub

    /* --------------------------------------------------------- LAST_MILE leg */
    // Assigned, then genuinely REASSIGNED before the original courier ever
    // touches it — "currently assigned" has to be a live column, not a record
    // of who was first picked, or a legitimate reassignment would break.
    expect((await assign(lastMile.id, bumped)).status).toBe(201);
    expect(
      (
        await post(admin, `admin/logistics/legs/${lastMile.id}/reassign`, {
          driverProfileId: driver2.driverProfileId,
          vehicleId: driver2.vehicleId,
          reason: 'Original courier unavailable.',
        })
      ).status,
    ).toBe(201);

    // (a) The displaced courier — who really was assigned a moment ago — is
    // now refused, exactly like a stranger.
    expect((await post(bumped.cookies, `driver/shipping-jobs/${lastMile.id}/accept`)).status).toBe(404);
    // The newly assigned courier proceeds with no special case.
    expect((await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/accept`)).status).toBe(201);
    // TERM-LAST-MILE-PICKUP-BYPASSES-THE-TERMINAL-RELEASE-GATE: a LAST_MILE
    // leg is terminal-held, so self-submit pickup is refused outright — only
    // staff release (admin/logistics/legs/:id/release-to-courier) may move
    // it to PICKUP_CONFIRMED.
    expect((await post(admin, `admin/logistics/legs/${lastMile.id}/release-to-courier`, { pin: await pickupPinFor(lastMile.id) })).status).toBe(201);
    expect(await custodyCount(s.id)).toBe(6); // hub -> courier
    expect((await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/in-transit`)).status).toBe(201);
    expect((await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/arriving`)).status).toBe(201);

    const lastMilePin = await pinOf(lastMile.id);
    // MDF-1040: this code is the RECIPIENT's proof the parcel reached them —
    // a LAST_MILE leg ends at a door, not a desk, so the sender holding the
    // digits would let them read it out to a courier who never got there.
    // The sender's own view may say a code exists; it must never say what
    // it is.
    const customerView = await request(ctx.server).get(`/api/shipping/${s.reference}`).set('Cookie', customer);
    const customerLeg = customerView.body.legs.find((l: { id: string }) => l.id === lastMile.id);
    expect(customerLeg.handoffPin).toBeNull();
    expect(customerLeg.handoffPinIssued).toBe(true);
    expect(findPinLeak(customerView.body, lastMilePin)).toBeNull();

    // (d) Staff never see it listed (pinFor is null for STAFF unconditionally),
    // and there is nothing for them to deliberately reveal either — a
    // desk-reveal only ever applies to a code a DESK holds.
    const staffView = await request(ctx.server).get(`/api/admin/logistics/shipments/${s.reference}`).set('Cookie', admin);
    expect(staffView.body.legs.find((l: { id: string }) => l.id === lastMile.id).handoffPin).toBeNull();
    expect((await request(ctx.server).get(`/api/admin/logistics/legs/${lastMile.id}/handoff-pin`).set('Cookie', admin)).status).toBe(400);
    // And the anonymous public tracking link — reachable by anyone who has
    // ever seen the URL, proving nothing about who they are (owner ruling 12)
    // — never carries it, at the exact moment the code is live and real.
    const publicView = await request(ctx.server).get(`/api/shipping/track/${s.recipientTrackingToken}`);
    expect(publicView.status).toBe(200);
    expect(findPinLeak(publicView.body, lastMilePin)).toBeNull();

    // (b) Wrong code, refused and counted; then the right one, from the right
    // courier, completes the chain.
    expect(
      (await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/handoff`, { pin: otherPin(lastMilePin), receivedByName: 'Recipient' }))
        .status,
    ).toBe(400);
    expect(await attemptsOn(lastMile.id)).toBe(1);
    expect(await custodyCount(s.id)).toBe(6);

    expect(
      (await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/handoff`, { pin: lastMilePin, receivedByName: 'Recipient' })).status,
    ).toBe(201);
    expect(await custodyCount(s.id)).toBe(7); // courier -> recipient: the parcel's actual collection

    // The whole trail, in order, exactly once each — "one row per real
    // transfer" proven positively, not merely "nothing looked wrong".
    expect(await custodyTrail(s.id)).toEqual([
      { from: null, to: 'SENDER' },
      { from: 'SENDER', to: 'DRIVER' },
      { from: 'DRIVER', to: 'HUB' },
      { from: 'HUB', to: 'CARRIER' },
      { from: 'CARRIER', to: 'HUB' },
      { from: 'HUB', to: 'DRIVER' },
      { from: 'DRIVER', to: 'RECIPIENT' },
    ]);

    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('DELIVERED');
  });
});

/**
 * EDW-P4: Edward's instruction, in his own words — "Ensure that the API also
 * prevents the courier from performing a terminal-only receipt action." The
 * Edward REQ 6 journey above proves both halves too, but inline inside a
 * large end-to-end walk; this is the isolated, minimal case so the guard has
 * its own dedicated test rather than coverage by implication alone.
 */
describe('EDW-P4: a courier cannot self-complete a handoff into a terminal', () => {
  it("refuses the courier's own submission at a hub-destined leg, succeeds for staff on that same leg, and still succeeds for a courier completing a door-destined leg", async () => {
    const driver = await makeDriver();
    const s = await book();
    const firstMile = (await legs(s.id)).find((l) => l.kind === 'FIRST_MILE')!;
    const lineHaul = (await legs(s.id)).find((l) => l.kind === 'LINE_HAUL')!;
    const lastMile = (await legs(s.id)).find((l) => l.kind === 'LAST_MILE')!;
    expect((await assign(firstMile.id, driver)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: await pickupPinFor(firstMile.id) })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/in-transit`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/arriving`)).status).toBe(201);

    const pin = await pinOf(firstMile.id);

    // (1) The guard FIRES: the courier presents the code to the desk in
    // person, but the courier submitting it THEMSELVES — bypassing staff
    // entirely — is refused before the pin is even checked
    // (destinationHubId != null, actor is the leg's own assigned courier).
    const selfSubmit = await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/handoff`, { pin, receivedByName: 'Desk' });
    expect(selfSubmit.status).toBe(400);
    expect(selfSubmit.body.message).toContain('terminal staff');

    // (2) The SAME leg, the SAME code, submitted by staff naming the courier
    // who presented it: succeeds. Proves the guard refuses the actor, not
    // the code or the leg.
    expect(
      (
        await post(admin, `admin/logistics/legs/${firstMile.id}/handoff`, {
          pin,
          receivedByName: 'Desk',
          presentedCourierUserId: driver.userId,
        })
      ).status,
    ).toBe(201);

    // (3) The guard is SCOPED, not merely firing: a LAST_MILE leg ends at a
    // door, not a terminal (no destinationHubId), so the courier is the
    // right — and only — person to complete it, and that must keep
    // working. This is what proves the guard keys on the physical hub
    // fact rather than `leg.kind` or some wider condition: a later change
    // that drops the destinationHub check, keys on kind instead, or
    // inverts a null test would still pass assertions (1) and (2) but fail
    // this one immediately.
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    expect(
      (await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, { pin: await pinOf(lineHaul.id), receivedByName: 'Desk BZW' })).status,
    ).toBe(201);

    const driver2 = await makeDriver();
    expect((await assign(lastMile.id, driver2)).status).toBe(201);
    expect((await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/accept`)).status).toBe(201);
    expect(
      (await post(admin, `admin/logistics/legs/${lastMile.id}/release-to-courier`, { pin: await pickupPinFor(lastMile.id) })).status,
    ).toBe(201);
    expect((await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/in-transit`)).status).toBe(201);
    expect((await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/arriving`)).status).toBe(201);
    expect(
      (
        await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/handoff`, {
          pin: await pinOf(lastMile.id),
          receivedByName: 'Recipient',
        })
      ).status,
    ).toBe(201);
  });
});

/**
 * BMPL-138 classification: reproducing the exact symptom (a transport leg
 * that will not depart) under a condition that is genuinely DATA, not code —
 * a carrier-reported non-operating day (BMPL-196) — to test the hypothesis
 * directly rather than only by reasoning about it. The four production facts
 * Edward's own block is waiting on (his shipment reference, that leg's rows,
 * his account's grants, which screen he used) were never supplied and are not
 * reproduced here — nothing below stands in for them, and nothing here
 * invents a schedule for his real route. This only proves what the code does
 * when a route is genuinely configured NOT_OPERATING, so that fact can be
 * ruled in or out once someone can read his actual RouteOperatingDay /
 * RouteScheduleException rows.
 */
describe('BMPL-138 classification: a route configured NOT_OPERATING today refuses departure — data, not code', () => {
  it('refuses with the schedule reason, and departs again once the exception is gone', async () => {
    const driver = await makeDriver();
    const { lineHaul } = await bookedWithFirstMileDone(driver);
    const route = await ctx.prisma.logisticsRoute.findUniqueOrThrow({ where: { id: lineHaul.routeId! } });

    // BMPL-363: "today" has to be the BELIZE calendar day the depart check
    // will actually look up (resolveScheduleStatus resolves `now` through
    // belizeCalendarDateKey, Belize-shifted) — not a bare UTC instant. Posting
    // `new Date().toISOString()` here used to pass this test's own date
    // through addScheduleException's UTC-only truncation, which agrees with
    // Belize's calendar day eighteen hours out of twenty-four and disagrees
    // for the six hours (00:00-06:00 UTC == 18:00-00:00 Belize) where the UTC
    // and Belize calendar days differ — a real window, not a flake, and this
    // test ran inside it. `belizeCalendarDate` is the same normalization
    // `addScheduleException` itself SHOULD apply (see the card filed
    // alongside this fix) — using it here makes the fixture agree with the
    // resolver regardless of wall-clock time, rather than agreeing with it by
    // coincidence most of the day.
    const belizeToday = belizeCalendarDate(new Date());
    const belizeTodayKey = belizeToday.toISOString().slice(0, 10);

    const ex = await post(admin, `admin/logistics/routes/${route.id}/schedule/exceptions`, {
      date: belizeToday.toISOString(),
      status: 'NOT_OPERATING',
      reason: 'UAT: carrier reported no service today.',
    });
    expect(ex.status, `expected a NOT_OPERATING exception for ${belizeTodayKey} to be created`).toBe(201);

    const refused = await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {});
    // Named so a future failure here reads as "the exception we just set for
    // this date was not found/enforced" rather than an opaque 400-vs-201 —
    // a missing exception, not a behaviour change, unless proven otherwise.
    expect(refused.status, `expected the ${belizeTodayKey} NOT_OPERATING exception to block departure`).toBe(400);
    expect(refused.body.message).toContain('not operating today');
    expect(refused.body.message).toContain('UAT: carrier reported no service today.');
    // Refusing to depart must not silently move anything.
    expect((await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: lineHaul.id } })).status).toBe('READY');

    // Not a permanent block: once the exception is gone (the real-world
    // equivalent of the carrier correcting or withdrawing the report), the
    // exact same leg departs with no other change anywhere.
    await ctx.prisma.routeScheduleException.deleteMany({ where: { routeId: route.id } });
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
  });
});
