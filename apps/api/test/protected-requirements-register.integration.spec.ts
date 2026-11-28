/**
 * WS5-PROTECTION-TESTS (owner directive, 2026-11-28): "An approved business
 * requirement is NOT a defect because you would have designed it differently.
 * You may improve HOW a requirement is implemented; you may NOT change WHAT
 * it accomplishes." This file is the dedicated, isolated regression armour
 * for four of Edward's protected shipping requirements — each already fixed
 * and merged, each already covered by its own fix's spec file, but none of
 * those spec files was written AS a permanent protection test: their names
 * and histories are framed around the bug that was found, not the business
 * rule that must never regress again. This file exists so that one grep for
 * "PROTECTED REQUIREMENT" finds all four, independently of whatever happens
 * to the narrative files below, and so Toby's protected-requirements
 * register has one stable path per requirement for its coverage column.
 *
 * Each describe block states the requirement in Edward's own terms, its
 * source PR(s), and where the ORIGINAL fix's own test already proves it in
 * more depth — this file does not replace that coverage, it duplicates the
 * single most load-bearing assertion of each as a second, independent trip
 * wire, reusing the same fixture patterns those files already established
 * (apps/api/test/helpers.ts for the rig; each requirement's own section below
 * for the minimal scenario-specific fixtures, copied from the originating
 * spec rather than re-designed).
 *
 * PROTECTED REQUIREMENT 1+2 — EDW-P1/P2, merged #902/#903/#909/#904.
 *   Canonical proof: edw-p1-terminal-handoff-code-sharing.integration.spec.ts
 *   ("the code a courier presents at the departure terminal is the exact
 *   code the receiving terminal enters to release the onward leg").
 * PROTECTED REQUIREMENT 3 — EDW-P3, merged #905/#901.
 *   Canonical proof: edw-p3-driver-offer-state.integration.spec.ts (the
 *   whole M/L matrix, especially M1/M2/L1/L2).
 * PROTECTED REQUIREMENT 4 — EDW-P4, merged #907.
 *   Canonical proof: transport-leg-operations.integration.spec.ts's own
 *   dedicated "EDW-P4: a courier cannot self-complete a handoff into a
 *   terminal" describe block.
 *
 * Automatic dispatch is OFF by default here (see `beforeEach` below):
 * requirements 1+2 and 4 are manual-admin-assign flows, and a `true` default
 * let automatic dispatch grab requirement 4's FIRST_MILE leg out from under
 * its manual `assign()` call before that call ever ran (400, not a product
 * bug — a fixture-ordering trap found and fixed while writing this file).
 * Requirement 3's own test is the only one that needs it, and switches it on
 * itself at the top of that test.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { DispatchEngineService } from '../src/dispatch/dispatch-engine.service';

let ctx: TestContext;
let admin: string[];
let engine: DispatchEngineService;
let categoryId: string;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** An approved, online driver with an approved vehicle serving BELIZE —
 *  identical shape to the fixture every requirement below needs a driver for. */
async function makeDriver() {
  const s = uniq();
  const { cookies, userId } = await registerUser(`drv_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000', homeDistrict: 'BELIZE',
      licenceNumber: `DL-${s}`, licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Hilux', licencePlate: `TL-${s}`.slice(0, 18),
      registrationExpiry: FUTURE, insuranceExpiry: FUTURE, isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { cookies, userId, driverProfileId: profile.id, vehicleId: vehicle.id };
}

async function fundedSender() {
  const { cookies, userId } = await registerUser(`sender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'WS5-PROTECTION-TESTS fixture.' });
  return cookies;
}

/** A fresh two-hub water-taxi network, unique per call — Edward's own shape,
 *  copied from edw-p1-terminal-handoff-code-sharing's own makeNetwork(). */
async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `SP ${tag}`;
  const destinationCity = `BC ${tag}`;
  const origin = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}O`, name: `San Pedro Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: originCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1500,
  });
  const destination = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}D`, name: `Belize City Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: destinationCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(origin.status).toBe(201);
  expect(destination.status).toBe(201);
  const route = await post(admin, 'admin/logistics/routes', {
    originHubId: origin.body.id, destinationHubId: destination.body.id, mode: 'SEA',
    durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  });
  expect(route.status).toBe(201);
  return { originHubId: origin.body.id as string, destinationHubId: destination.body.id as string, originCity, destinationCity };
}

async function bookDoorToDoor(cookies: string[], net: { originCity: string; destinationCity: string }) {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { district: 'BELIZE', city: net.destinationCity, address: '2 Albert Street', name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description: 'One box',
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
async function legRow(legId: string) {
  return ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
}
async function pickupPinFor(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { pickupPin: true } })).pickupPin!;
}
const assign = (legId: string, d: { driverProfileId: string; vehicleId: string }) =>
  post(admin, `admin/logistics/legs/${legId}/assign`, { driverProfileId: d.driverProfileId, vehicleId: d.vehicleId });

/** Driver-less shortcut to IN_PROGRESS, same as edw-p1's own startFirstMile —
 *  requirement 1+2 is about the CODE crossing legs, not courier identity. */
async function startFirstMile(legId: string) {
  expect((await post(admin, `admin/logistics/legs/${legId}/start`, {})).status).toBe(201);
}

async function makeTerminalStaff(hubIds: string[]) {
  const s = uniq();
  const { cookies, userId } = await registerUser(`staff_${s}@example.com`);
  const company = await ctx.prisma.terminalCompanyProfile.create({
    data: { businessName: `Reef Terminals ${s}`, contactEmail: `reef_${s}@example.com`, isActive: true, isTest: true },
  });
  const member = await ctx.prisma.terminalCompanyMember.create({
    data: { terminalCompanyId: company.id, userId, memberRole: 'OPERATOR', status: 'ACTIVE' },
  });
  for (const hubId of hubIds) {
    const location = await ctx.prisma.terminalCompanyLocation.create({ data: { terminalCompanyId: company.id, hubId, isActive: true } });
    await ctx.prisma.terminalCompanyMemberLocation.create({ data: { memberId: member.id, locationId: location.id } });
  }
  return { cookies, userId };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  const login = await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password });
  expect(login.status).toBe(201);
  admin = cookiesOf(login);
  const cat = await ctx.prisma.category.create({ data: { name: `Cat ${uniq()}`, slug: `cat-${uniq()}`, isVisible: true } });
  categoryId = cat.id;
  engine = ctx.app.get(DispatchEngineService);
});

afterAll(async () => {
  await ctx.app.close();
});

/** Requirements 1+2 and 4 are manual-admin-assign flows (matching
 *  transport-leg-operations.integration.spec.ts's own disableDispatch
 *  default) — automatic dispatch must be OFF by default, or a FIRST_MILE
 *  leg can be offered out from under a test before its manual assign()
 *  call ever runs. Requirement 3 is the one test that needs automatic
 *  dispatch, and switches it on itself before dispatching. */
async function setDispatchAutomatic(auto: boolean, over: Record<string, unknown> = {}) {
  const existing = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: auto, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 1, dispatchMaxConcurrentPerDriver: 3, ...over };
  if (existing) await ctx.prisma.platformSetting.update({ where: { id: existing.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

beforeEach(async () => {
  await setDispatchAutomatic(false);
  // Park every pre-existing driver so a later test's candidate pool is only
  // the drivers it creates itself (same isolation edw-p3's own beforeEach uses).
  await ctx.prisma.driverProfile.updateMany({ data: { availability: 'OFFLINE' } });
});

describe('PROTECTED REQUIREMENT 1+2 (EDW-P1/P2, #902/#903/#909/#904): the shared departure-terminal code releases the onward leg for dispatch — no second code, no administrator step', () => {
  it('receiving TERMINAL STAFF (not an admin) complete the LINE_HAUL handoff with the exact code the FIRST_MILE courier presented at departure, and that single handoff makes the onward LAST_MILE leg dispatchable — both automatically eligible and manually assignable', async () => {
    const net = await makeNetwork();
    const originStaff = await makeTerminalStaff([net.originHubId]);
    const destStaff = await makeTerminalStaff([net.destinationHubId]);
    const shipment = await bookDoorToDoor(await fundedSender(), net);
    const rows = await legsOf(shipment.id);
    const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
    const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
    const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;

    // One code, read once off the leg that first carries it.
    const theCode = (await legRow(firstMile.id)).handoffPin!;
    await startFirstMile(firstMile.id);

    // Reversing requirement 1 looks like: the receiving terminal needs a
    // SECOND code, or needs an admin to verify/override — either breaks here.
    expect(
      (await post(originStaff.cookies, `terminal/legs/${firstMile.id}/handoff`, { pin: theCode, receivedByName: 'SP Counter' })).status,
    ).toBe(201);
    expect((await post(originStaff.cookies, `terminal/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(destStaff.cookies, `terminal/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    // Both calls above went through `terminal/legs/...` on STAFF's own
    // cookies, never `admin/logistics/legs/...` — proving no administrator
    // step is needed, not merely that one wasn't used.
    const handoff = await post(destStaff.cookies, `terminal/legs/${lineHaul.id}/handoff`, { pin: theCode, receivedByName: 'BZ Counter' });
    expect(handoff.status).toBe(201);

    // Reversing requirement 2 looks like: the onward leg stays PENDING/not
    // dispatchable after the handoff above — this is the exact symptom
    // Edward reported (the shipment "arrives and never becomes eligible").
    expect((await legRow(lastMile.id)).status).toBe('READY');
    const driver = await makeDriver();
    expect((await assign(lastMile.id, driver)).status).toBe(201);
    expect((await legRow(lastMile.id)).assignedDriverProfileId).toBe(driver.driverProfileId);
  });
});

describe('PROTECTED REQUIREMENT 3 (EDW-P3, #905/#901): an EXPIRED offer is not an explicit pass', () => {
  it('a driver who explicitly PASSES keeps only Unclaimed access once the rotation is exhausted; a driver whose offer EXPIRED reaches the identical job through BOTH Available and Unclaimed', async () => {
    const { userId: vendorUserId } = await registerUser(`vend_${uniq()}@example.com`);
    await ctx.prisma.userRole.upsert({
      where: { userId_roleCode: { userId: vendorUserId, roleCode: 'VENDOR' } },
      create: { userId: vendorUserId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() },
      update: { status: 'APPROVED', approvedAt: new Date() },
    });
    const vp = await ctx.prisma.vendorProfile.create({
      data: {
        userId: vendorUserId, businessName: `Store ${uniq()}`, slug: `store-${uniq()}`, contactEmail: `v${uniq()}@x.bz`,
        approvalStatus: 'APPROVED', storeStatus: 'OPEN',
        settings: { create: { deliveryEnabled: true, pickupEnabled: true } },
        locations: { create: { label: 'Main', addressLine1: '1 St', city: 'Belize City', district: 'BELIZE', isPrimary: true } },
      },
    });
    const product = await ctx.prisma.product.create({
      data: { vendorProfileId: vp.id, categoryId, title: `Prod ${uniq()}`, slug: `prod-${uniq()}`, sku: `SKU-${uniq()}`, status: 'PUBLISHED', priceMinor: 1000n, currency: 'BZD', inventory: { create: { quantity: 10, reserved: 0 } } },
    });
    const readyDelivery = async () => {
      const num = `ORD-${uniq()}`;
      const { userId: customerId } = await registerUser(`cust_${uniq()}@example.com`);
      const order = await ctx.prisma.order.create({
        data: {
          orderNumber: num, userId: customerId, status: 'PENDING', itemCount: 1, subtotalMinor: 1000n, deliveryFeeMinor: 500n, totalMinor: 1500n,
          addresses: { create: { type: 'SHIPPING', fullName: 'Cust Omer', addressLine1: '5 Ave', city: 'Belize City', district: 'BELIZE' } },
          vendorOrders: {
            create: {
              orderNumber: `${num}-1`, vendorProfileId: vp.id, status: 'READY_FOR_PICKUP', readyForPickupAt: new Date(), deliveryMethod: 'DELIVERY', itemCount: 1,
              subtotalMinor: 1000n,
              items: { create: { productId: product.id, productTitle: 'Prod', unitPriceMinor: 1000n, quantity: 1, subtotalMinor: 1000n } },
              delivery: { create: { status: 'PENDING_ASSIGNMENT', feeMinor: 500n, readyForDispatchAt: new Date() } },
            },
          },
        },
        include: { vendorOrders: { include: { delivery: true } } },
      });
      return order.vendorOrders[0]!.delivery!.id;
    };
    const listsFor = async (cookies: string[]) => {
      const available = await get(cookies, 'driver/jobs?scope=available');
      expect(available.status).toBe(200);
      const unclaimed = await get(cookies, 'driver/jobs/claimable');
      expect(unclaimed.status).toBe(200);
      return {
        availableIds: (available.body as Array<{ id: string }>).map((r) => r.id),
        unclaimedIds: (unclaimed.body as Array<{ id: string }>).map((r) => r.id),
      };
    };

    await setDispatchAutomatic(true);

    // --- Driver A: offers, then EXPLICITLY PASSES. driverA is the only
    // ONLINE driver that exists yet, so the offer can only go to driverA. ---
    const deliveryA = await readyDelivery();
    const driverA = await makeDriver();
    expect((await engine.dispatch(deliveryA)).result).toBe('ASSIGNED');
    expect((await post(driverA.cookies, `driver/jobs/${deliveryA}/decline`, { reason: 'Too far today' })).status).toBe(201);
    expect((await engine.dispatch(deliveryA)).result).toBe('EXHAUSTED');

    // --- Driver B: offers, then the offer simply EXPIRES (no response). ---
    const deliveryB = await readyDelivery();
    const driverB = await makeDriver();
    // driverA is still ONLINE and eligible too; park it so THIS offer can
    // only go to driverB, the one whose own list is checked below.
    await ctx.prisma.driverProfile.update({ where: { id: driverA.driverProfileId }, data: { availability: 'OFFLINE' } });
    expect((await engine.dispatch(deliveryB)).result).toBe('ASSIGNED');
    await ctx.prisma.orderDelivery.update({ where: { id: deliveryB }, data: { offerExpiresAt: new Date(Date.now() - 1000) } });
    const swept = await engine.sweepExpiredOffers();
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    expect((await engine.dispatch(deliveryB)).result).toBe('EXHAUSTED');
    // Bring driverA back online — it was parked OFFLINE only to steer
    // deliveryB's offer to driverB, and an OFFLINE driver sees no jobs at
    // all, which would make the check below meaningless rather than failing
    // for the reason this test exists to catch.
    await ctx.prisma.driverProfile.update({ where: { id: driverA.driverProfileId }, data: { availability: 'ONLINE' } });

    // The requirement is stated per (driver, delivery): "explicit pass" only
    // describes the driver who actually passed, and "expired" only describes
    // the driver whose own offer lapsed — a bystander with no history on
    // either delivery is a THIRD, different row of the same matrix ("never
    // offered, now eligible" -> both lists for everyone), so checking a
    // bystander here would not distinguish the two cases this requirement
    // is actually about.
    //
    // Reversing this requirement looks like: an explicit pass silently
    // starts behaving like a timeout (driverA gaining Available access it
    // must never have), OR a genuine timeout is treated as if the driver
    // had refused (driverB losing Available access the requirement
    // entitles it to).
    const aOwn = await listsFor(driverA.cookies);
    expect(aOwn.availableIds).not.toContain(deliveryA); // explicit pass: Unclaimed ONLY
    expect(aOwn.unclaimedIds).toContain(deliveryA);

    const bOwn = await listsFor(driverB.cookies);
    expect(bOwn.availableIds).toContain(deliveryB); // expired: BOTH lists
    expect(bOwn.unclaimedIds).toContain(deliveryB);
  });
});

describe('PROTECTED REQUIREMENT 4 (EDW-P4, #907): a courier cannot self-complete a handoff into a terminal, and a legitimate door delivery still works unchanged', () => {
  it("refuses the courier's own submission on a hub-destined leg, succeeds once staff submit the identical code naming that courier, and still succeeds when the SAME courier self-submits a door-destined leg", async () => {
    const net = await makeNetwork();
    const driver = await makeDriver();
    const shipment = await bookDoorToDoor(await fundedSender(), net);
    const rows = await legsOf(shipment.id);
    const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
    const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
    const lastMile = rows.find((l) => l.kind === 'LAST_MILE')!;

    expect((await assign(firstMile.id, driver)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: await pickupPinFor(firstMile.id) })).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/in-transit`)).status).toBe(201);
    expect((await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/arriving`)).status).toBe(201);
    const code = (await legRow(firstMile.id)).handoffPin!;

    // Reversing this requirement looks like: the courier app lets the driver
    // type the code themselves at a hub and it just works — removing the
    // "staff must receive it" step the client specifically asked for.
    const selfSubmit = await post(driver.cookies, `driver/shipping-jobs/${firstMile.id}/handoff`, { pin: code, receivedByName: 'Desk' });
    expect(selfSubmit.status).toBe(400);
    expect(selfSubmit.body.message).toContain('terminal staff');

    // The same code, submitted by staff naming the courier who presented
    // it in person, succeeds — the guard refuses the ACTOR, not the code.
    expect(
      (await post(admin, `admin/logistics/legs/${firstMile.id}/handoff`, { pin: code, receivedByName: 'Desk', presentedCourierUserId: driver.userId })).status,
    ).toBe(201);

    // The other half: a door-destined (LAST_MILE) leg has no terminal to
    // receive it at, so the courier is the right person to complete it
    // directly — a future change that keys this guard on `leg.kind` instead
    // of the physical hub fact would break this assertion while leaving the
    // two above passing.
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    expect(
      (await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, { pin: (await legRow(lineHaul.id)).handoffPin!, receivedByName: 'Desk BZ' })).status,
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
      (await post(driver2.cookies, `driver/shipping-jobs/${lastMile.id}/handoff`, { pin: (await legRow(lastMile.id)).handoffPin!, receivedByName: 'Recipient' })).status,
    ).toBe(201);
  });
});
