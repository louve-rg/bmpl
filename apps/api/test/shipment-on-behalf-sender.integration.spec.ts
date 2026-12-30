/**
 * MDF-1842, owner scenario 3 — 'a delivery created on behalf of another
 * sender', on the reading the owner's directive §2 itself uses: the ACCOUNT
 * HOLDER books and pays, the parcel is physically handed over by a THIRD PARTY
 * who has no BML account, and the courier collects from that person.
 *
 * (The other reading — staff booking on a customer's behalf — is not a
 * capability: there is no `createFor`, no `onBehalfOf`, and no admin
 * shipment-create route. `ShipmentService.create` takes `u.userId` from the
 * authenticated caller and `customerUserId` is always that caller
 * (`shipping.controller.ts:382-389`). That is a product gap, reported to the
 * owner rather than tested around.)
 *
 * WHAT THIS PROVES, all of it behaviour rather than shape:
 *   1. the booking belongs to the account holder while the origin contact is
 *      somebody else — two different people on one shipment;
 *   2. a courier who has only been OFFERED the leg cannot see WHO is handing
 *      the parcel over, only WHERE (so they can still judge the job);
 *   3. accepting is the commitment that unlocks the identity;
 *   4. the account holder can read the first-mile collection code out of
 *      their OWN tracking view — the code they must pass to the third party
 *      standing at the door — and the collection then succeeds against that
 *      exact value, not against a value read out of the database;
 *   5. once the collection is verified the code stops being served;
 *   6. custody passes SENDER -> DRIVER exactly as it would for an account
 *      holder standing at their own door.
 *
 * ON §4 ABOVE, AND WHY IT IS ASSERTED THROUGH THE API AND NOT THE ROW. An
 * earlier draft of this test read `pickupPin` off the `ShipmentLeg` row and
 * said in this header that the shipping side gives the account holder no way
 * to obtain their own first-mile code. THAT WAS WRONG, and the correction
 * matters more than the test does: `ShipmentService.pickupPinFor`
 * (`shipment.service.ts:6082-6092`) returns the leg's `pickupPin` to a
 * CUSTOMER audience whenever the leg does not start at a hub, its kind is
 * FIRST_MILE or DIRECT, its status is neither COMPLETED nor CANCELLED, and
 * pickup verification is not already VERIFIED or OVERRIDDEN. It reaches the
 * sender through `serialize()` (`shipment.service.ts:5867`) under a comment
 * that says so in words — "The sender's own collection code — this one IS
 * theirs: they read it to the driver who collects FROM them" — and
 * `GET /api/shipping/:reference` serves exactly that audience
 * (`track()`, `shipment.service.ts:1310-1313`). The earlier search looked for
 * a dedicated route and for notification templates and found neither, because
 * the capability is delivered conditionally through the serializer instead.
 * So this test now reads the code the way the sender does.
 *
 * WHAT IS STILL MISSING, AND IT IS NARROWER: nothing ever TELLS the sender
 * they are holding that code. No notification, no prompt, no instruction at
 * booking — `packages/notifications` has no template that mentions a pickup
 * or collection code for the sender, and the field simply appears in the
 * tracking payload. The owner's §2 complaint, that customers are expected to
 * work the process out unaided, lands exactly here. That is a DISCOVERABILITY
 * defect, not a missing capability, and it is reported as one — this test
 * does not pretend the prompt exists, and does not pretend the code does not.
 *
 * NOT RE-TESTED HERE: the pickup-code refusal paths (`shipping-driver`
 * covers a wrong pin and the attempt counter), the self-courier conflict
 * check (`self-courier`), and the rest of the journey past the first mile
 * (`shipment-journey-real-actors`, this card's E1/E2).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedBaselineCourierCoverage, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(prefix: string) {
  const email = `${prefix}_${uniq()}@example.com`;
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'A', lastName: 'B', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { email, userId: user.id, cookies: cookiesOf(reg) };
}

/** The account holder: a real account with simulation credit, who pays from the wallet. */
async function fundedSender() {
  const u = await registerUser('sender');
  expect((await post(admin, 'admin/wallet/test-credit', { userId: u.userId, amountMinor: 100_000, reason: 'MDF-1842 on-behalf fixture.' })).status).toBe(201);
  return u;
}

/** The courier: approved role, a profile, an approved vehicle, online, serving the district. */
async function makeDriver() {
  const s = uniq();
  const u = await registerUser('driver');
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId: u.userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId: u.userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId: u.userId, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000',
      homeDistrict: 'BELIZE', licenceNumber: `OBL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true, isTest: false,
    },
  });
  await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Hilux',
      licencePlate: `OB-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { ...u, driverProfileId: profile.id };
}

/** Two terminals and one sea route between them — the administrator's job. */
async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `OO ${tag}`;
  const destinationCity = `OD ${tag}`;
  const origin = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}O`, name: `Origin ${tag}`, type: 'WATER_TAXI_TERMINAL', district: 'BELIZE', city: originCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1500,
  });
  const destination = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}D`, name: `Destination ${tag}`, type: 'WATER_TAXI_TERMINAL', district: 'BELIZE', city: destinationCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(origin.status).toBe(201);
  expect(destination.status).toBe(201);
  const route = await post(admin, 'admin/logistics/routes', {
    originHubId: origin.body.id, destinationHubId: destination.body.id, mode: 'SEA', durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  });
  expect(route.status).toBe(201);
  return { originCity, destinationCity };
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });

/**
 * Automatic dispatch, on, in THIS test database only — the same fixture
 * `shipping-driver.integration.spec.ts` uses, and the reason this file needs
 * it: with dispatch off, a booked first mile is assigned to nobody, so the
 * courier's own accept route cannot find it and the only way to put a courier
 * on the leg is the administrator override. Production's `dispatchAutomatic`
 * is owner-gated (root CLAUDE.md §11) and is not touched by this.
 */
async function enableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: true, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 3, dispatchMaxConcurrentPerDriver: 3 };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

beforeAll(async () => {
  ctx = await bootApp();
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  await enableDispatch();
  // The coverage check every driver-matching query runs is satisfied by one
  // baseline account per side of the simulation boundary; it never wins an
  // offer away from the courier this file creates.
  await seedBaselineCourierCoverage(ctx.prisma);
});

describe('MDF-1842: a parcel handed over by someone other than the account holder', () => {
  it('the account holder books and holds the collection code, and the courier collects from the third party who hands it over', async () => {
    const net = await makeNetwork();
    const accountHolder = await fundedSender();
    const courier = await makeDriver();
    const recipient = await registerUser('recipient');

    const HANDER_NAME = 'Hand Over Sentinelname';
    const HANDER_PHONE = '501-7778888';

    const booked = await post(accountHolder.cookies, 'shipping', {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: HANDER_NAME, phone: HANDER_PHONE },
      destination: { district: 'BELIZE', city: net.destinationCity, address: '7 Front Street', name: 'Recipient', phone: '501-4445555', email: recipient.email },
      preferredMode: 'SEA',
      description: 'One box',
      payWithWallet: true,
    });
    expect(booked.status).toBe(201);
    const shipmentId = booked.body.id as string;

    // 1. The booking is the account holder's; the person at the door is not.
    const shipment = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(shipment.customerUserId).toBe(accountHolder.userId);
    expect(shipment.originName).toBe(HANDER_NAME);
    expect(shipment.originPhone).toBe(HANDER_PHONE);

    const firstMile = (await legsOf(shipmentId)).find((l) => l.kind === 'FIRST_MILE')!;
    expect(firstMile.assignedDriverProfileId).toBe(courier.driverProfileId);

    // 2. OFFERED, not yet accepted: the courier can see WHERE, never WHO.
    const offered = await get(courier.cookies, `driver/shipping-jobs/${firstMile.id}`);
    expect(offered.status).toBe(200);
    expect(offered.body.contactUnlocked).toBe(false);
    expect(offered.body.pickup.name).toBeNull();
    expect(offered.body.pickup.phone).toBeNull();
    expect(offered.body.pickup.area).toContain(net.originCity);

    // 3. Accepting is the commitment that unlocks the identity.
    expect((await post(courier.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
    const accepted = await get(courier.cookies, `driver/shipping-jobs/${firstMile.id}`);
    expect(accepted.body.contactUnlocked).toBe(true);
    expect(accepted.body.pickup.name).toBe(HANDER_NAME);
    expect(accepted.body.pickup.phone).toBe(HANDER_PHONE);

    // 4. The account holder reads the collection code out of their OWN
    //    tracking view — the thing they have to pass to the person at the
    //    door. Asserted against the row so that a serializer returning some
    //    other leg's code, or a stale one, is a failure rather than a pass.
    const tracked = await get(accountHolder.cookies, `shipping/${shipment.reference}`);
    expect(tracked.status).toBe(200);
    const trackedLeg = (tracked.body.legs as Array<{ id: string; pickupPin: string | null }>).find((l) => l.id === firstMile.id)!;
    expect(trackedLeg.pickupPin).toBe(firstMile.pickupPin);
    expect(trackedLeg.pickupPin).not.toBeNull();

    // The collection succeeds against the value the SENDER was served, not
    // one read out of the database behind the product's back.
    expect((await post(courier.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: trackedLeg.pickupPin })).status).toBe(201);
    const collected = await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: firstMile.id } });
    expect(collected.courierStatus).toBe('PICKUP_CONFIRMED');
    expect(collected.pickupVerificationStatus).toBe('VERIFIED');

    // 5. Spent: once the collection is verified the code stops being served,
    //    so a screen left open cannot keep showing a live code.
    const afterPickup = await get(accountHolder.cookies, `shipping/${shipment.reference}`);
    const legAfter = (afterPickup.body.legs as Array<{ id: string; pickupPin: string | null }>).find((l) => l.id === firstMile.id)!;
    expect(legAfter.pickupPin).toBeNull();

    // 6. Custody starts with the sender end and passes to the driver — the
    //    same chain whether the hander-over holds an account or not.
    const chain = await ctx.prisma.custodyEvent.findMany({ where: { shipmentId }, orderBy: { occurredAt: 'asc' }, select: { toHolder: true } });
    expect(chain.map((c) => c.toHolder)).toEqual(['SENDER', 'DRIVER']);
  });
});
