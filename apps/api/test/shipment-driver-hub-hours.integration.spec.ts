/**
 * MDF-1776, confirmed by the client: a shipping delivery requiring collection
 * from a terminal (his example: Belize City Municipal) showed the courier the
 * terminal's name, address, pickup instructions, and Navigate/Call buttons —
 * but never its opening hours. The customer's own view of the SAME shipment
 * (`ShipmentService#serialize`, every leg's `originHub`/`destinationHub`) has
 * carried `hours` since PR #1019 (HUB-HOURS-NO-CONSUMER); the driver-facing
 * view (`ShipmentDriverService#serialize`, `shipment-driver.service.ts`) never
 * did — confirmed by reading that file before this fix, where `hubPlace()`
 * built every hub stop (`pickup`/`dropoff`/`routeStops`) with no `hours`
 * field at all.
 *
 * Fix: `hubPlace()` now attaches the SAME batched resolution the customer
 * side uses (`LogisticsNetworkService.hubHoursStatusBatch`), never a
 * re-derivation — display/report only, exactly the HUB-HOURS-NO-CONSUMER
 * discipline `shipment.service.ts`'s own `hours` field already follows.
 *
 * This is purely a visibility fix. It does not touch dispatch (the hub-hours
 * DISPATCH gate, BMPL-287, is a completely separate code path in
 * `shipment-dispatch.service.ts`) or custody — nothing here changes which leg
 * is offered, assigned, or handed off.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedBaselineCourierCoverage, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let customer: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);

let hub: Record<string, string> = {};

/** Belize is UTC-6, no DST — same shift carrier-provider-lifecycle.spec.ts and
 *  route-schedule-wiring.spec.ts already use to name "today" in Belize terms. */
const BELIZE_OFFSET_MS = -6 * 60 * 60 * 1000;
const isoTodayBelize = () => new Date(Date.now() + BELIZE_OFFSET_MS).toISOString().slice(0, 10);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** An approved, online driver with a vehicle, serving both fixture districts. Verbatim from shipment-driver-data-rules.spec.ts. */
async function makeDriver() {
  const s = uniq();
  const { cookies, userId } = await registerUser(`hhdrv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, legalName: 'D River', displayName: `Hdv${s}`, phone: '+5016000000',
      homeDistrict: 'BELIZE', licenceNumber: `HDL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla',
      licencePlate: `HZ-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  for (const district of ['BELIZE', 'STANN_CREEK']) {
    await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: district as never, isActive: true } });
  }
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

/** Three airstrips, two AIR line-hauls: PLA -> MUN -> SPA. Verbatim from shipment-driver-data-rules.spec.ts — no new geography. */
async function seedNetwork() {
  hub = {};
  for (const h of [
    { code: 'MUN', name: 'Belize City Municipal Airstrip', district: 'BELIZE', city: 'Belize City', fee: 1000 },
    { code: 'SPA', name: 'San Pedro Airstrip', district: 'BELIZE', city: 'San Pedro', fee: 1500 },
    { code: 'PLA', name: 'Placencia Airstrip', district: 'STANN_CREEK', city: 'Placencia', fee: 1200 },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
      courierFeeMinor: h.fee,
    });
    expect(r.status).toBe(201);
    hub[h.code] = r.body.id;
  }
  for (const r of [
    { from: 'PLA', to: 'MUN', minutes: 45, price: 8000 },
    { from: 'MUN', to: 'SPA', minutes: 20, price: 6000 },
  ]) {
    expect((await post(admin, 'admin/logistics/routes', {
      originHubId: hub[r.from], destinationHubId: hub[r.to], mode: 'AIR',
      durationMinutes: r.minutes, priceMinor: r.price, carrierName: 'Tropic Air',
    })).status).toBe(201);
  }
}

/** Every day closed, with a reason — deterministic regardless of the wall-clock day/time the suite runs at. */
async function closeHubAllWeek(hubId: string, reason: string) {
  const days = Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isClosed: true }));
  const r = await put(admin, `admin/logistics/hubs/${hubId}/hours`, { days });
  expect(r.status).toBe(200);
  // One exception row too, so `isException`/`reason` are exercised as well as
  // the plain weekly-closed path — both are part of "closed days ... handled
  // properly" per the card's own acceptance criteria.
  const exc = await post(admin, `admin/logistics/hubs/${hubId}/hours/exceptions`, { date: isoTodayBelize(), status: 'CLOSED', reason });
  expect(exc.status).toBe(201);
}

async function disableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: false };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

const doorToDoor = () => ({
  service: 'DOOR_TO_DOOR',
  origin: { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk', name: 'Sender', phone: '501-2223333' },
  destination: { district: 'BELIZE', city: 'San Pedro', address: '5 Barrier Reef Drive', name: 'Recipient', phone: '501-4445555' },
  preferredMode: 'AIR',
  description: 'One box',
});

async function book() {
  const r = await post(customer, 'shipping', { ...doorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  return r.body as { id: string; reference: string };
}

const legs = (shipmentId: string) =>
  ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

const assign = (legId: string, d: { driverProfileId: string; vehicleId: string }) =>
  post(admin, `admin/logistics/legs/${legId}/assign`, { driverProfileId: d.driverProfileId, vehicleId: d.vehicleId });

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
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
  await ctx.prisma.hubHoursException.deleteMany();
  await ctx.prisma.hubOpeningDay.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  await ctx.prisma.driverServiceArea.deleteMany();
  await ctx.prisma.driverVehicle.deleteMany();
  await ctx.prisma.driverProfile.deleteMany();
  const c = await registerUser(`hhcust_${uniq()}@example.com`);
  customer = c.cookies;
  await post(admin, 'admin/wallet/test-credit', { userId: c.userId, amountMinor: 100_000, reason: 'Hub-hours fixture.' });
  await disableDispatch();
  await seedNetwork();
  await seedBaselineCourierCoverage(ctx.prisma);
});

describe('terminal opening hours reach the courier collecting from or delivering to a hub (MDF-1776)', () => {
  it('the hub end of the courier\'s own GET carries the SAME hours the customer already sees for that hub — not undefined, not blank', async () => {
    const driver = await makeDriver();
    await closeHubAllWeek(hub.PLA!, 'Storm closure for the hub-hours regression test.');

    const shipment = await book();
    const firstMile = (await legs(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;
    expect((await assign(firstMile.id, driver)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);

    const job = await get(driver.cookies, `driver/shipping-jobs/${firstMile.id}`);
    expect(job.status).toBe(200);

    // The FIRST_MILE leg's own hub end is the dropoff (sender's door -> PLA
    // terminal counter) — exactly the "name, address, instructions, Navigate,
    // Call ... but no hours" shape the client reported, just at the other end
    // of the same leg kind as his own LAST_MILE example.
    expect(job.body.dropoff.kind).toBe('HUB');
    const hours = job.body.dropoff.hours;
    expect(hours).toBeDefined();
    expect(hours).not.toBeNull();
    expect(hours.hubId).toBe(hub.PLA);
    expect(hours.configured).toBe(true);
    // Closed every day of the week, so open-right-now must be false regardless
    // of what day or time this suite happens to run at.
    expect(hours.isOpen).toBe(false);
    // Today's own exception row fired (isException), carrying the reason —
    // proving this reads the CORRECT DAY's hours, not a stale/default one.
    expect(hours.isException).toBe(true);
    expect(hours.reason).toBe('Storm closure for the hub-hours regression test.');
    // Closed every day inside the resolver's own 14-day search horizon: a real
    // "no next-open date found" case, which must read as null — never as the
    // string "undefined" the card explicitly warns against — not as a crash.
    expect(hours.nextOpen).toBeNull();

    // The door end (sender's pickup point) is not a hub — it must never be
    // given a fabricated hours object.
    expect(job.body.pickup.kind).toBe('ADDRESS');
    expect(job.body.pickup.hours ?? null).toBeNull();

    // Parity: the customer-facing read of this exact shipment must agree —
    // proving this is the SAME resolution, not a second one that could
    // silently disagree with it (root CLAUDE.md sec 2's "a rule stated twice"
    // concern, applied to a read rather than a validation rule).
    const customerView = await get(customer, `shipping/${shipment.reference}`);
    expect(customerView.status).toBe(200);
    const customerLeg = customerView.body.legs.find((l: { id: string }) => l.id === firstMile.id);
    expect(customerLeg.destinationHub.hours.configured).toBe(true);
    expect(customerLeg.destinationHub.hours.isOpen).toBe(false);
    expect(customerLeg.destinationHub.hours.isException).toBe(true);
    expect(customerLeg.destinationHub.hours.reason).toBe('Storm closure for the hub-hours regression test.');
    expect(customerLeg.destinationHub.hours.nextOpen).toBeNull();
  });

  it('is visible BEFORE the driver accepts — the /driver/jobs available-offer list carries the same hub hours, not only the single-job detail', async () => {
    const driver = await makeDriver();
    await closeHubAllWeek(hub.PLA!, 'Storm closure for the hub-hours regression test.');

    const shipment = await book();
    const firstMile = (await legs(shipment.id)).find((l) => l.kind === 'FIRST_MILE')!;
    expect((await assign(firstMile.id, driver)).status).toBe(201);
    // Deliberately NOT accepted yet — this is DriverJobFeedService.list(), a
    // completely separate serializer from ShipmentDriverService.getJob
    // (exercised above), and the owner's own requirement is that hours are
    // visible before acceptance where applicable.
    const list = await get(driver.cookies, 'driver/jobs?scope=available');
    expect(list.status).toBe(200);
    const row = list.body.find((j: { id: string }) => j.id === firstMile.id);
    expect(row).toBeDefined();
    expect(row.dropoff.kind).toBe('HUB');
    expect(row.dropoff.hours).not.toBeNull();
    expect(row.dropoff.hours.hubId).toBe(hub.PLA);
    expect(row.dropoff.hours.configured).toBe(true);
    expect(row.dropoff.hours.isOpen).toBe(false);
    expect(row.dropoff.hours.isException).toBe(true);
    expect(row.dropoff.hours.reason).toBe('Storm closure for the hub-hours regression test.');
  });
});
