/**
 * MDF-1842 (owner directive 2026-12-29 §9, workstream E): the owner asked for
 * a parcel demonstrated end to end with SEPARATE sender, driver, recipient,
 * terminal operator and administrator accounts. This suite could not do that
 * before this file, and the reason is uniform across every journey-shaped
 * spec in it:
 *
 *   - shipping-driver.integration.spec.ts flies every line haul with
 *     `POST admin/logistics/legs/:id/{depart,arrive,handoff}`, releases the
 *     last mile with `admin/logistics/legs/:id/release-to-courier`, and
 *     collects with `admin/logistics/shipments/:id/collect`. Its only
 *     declared actors are `admin` and drivers.
 *   - terminal-queue.integration.spec.ts's own `bookedReadyToDepart` fixture
 *     calls `completeFirstMileAsAdmin`.
 *   - shipment-journey-two-line-haul and shipment-dispatch-multi-leg are the
 *     same shape.
 *
 * The real operator routes (`POST terminal/legs/:id/{handoff,depart,arrive,
 * release-to-courier}`) and the carrier's own consent route
 * (`POST shipping/provider/legs/:id/accept`) are each well covered IN
 * ISOLATION — terminal-queue, terminal-role, carrier-org-access — and have
 * never been strung together into one journey. So the suite proved the admin
 * override path works end to end, and proved the operator routes authorize
 * correctly, without ever proving a parcel can cross the country through the
 * hands the product actually gives it to.
 *
 * THE SECOND HALF, and the reason the money is asserted here rather than in
 * its own file: nothing in this suite has ever looked at the financial
 * records produced by a journey that really happened.
 *   - multimodal-simulation's "settles once the journey finishes" writes every
 *     leg status and the shipment status straight into the database and then
 *     calls `SettlementService.settleShipment()` by hand (its own comment says
 *     so). Strong money assertions, simulated journey.
 *   - settlement.integration is nearly end-to-end for a MARKETPLACE order but
 *     finishes with `markDeliveredUnsettled()`, a prisma update, deliberately
 *     so that settlement has not already fired.
 *   - shipping-driver walks the real journey and asserts nothing positive
 *     about money at all — its only money assertions are a negative case.
 * Meanwhile `ShipmentService` settles automatically the moment a leg
 * transition delivers the shipment (shipment.service.ts, `isDelivered` →
 * `settlement.settleShipment`). The records were always being produced; no
 * test ever read them. This file closes that join, which is why one test does
 * the journey AND the money rather than splitting them: the point being made
 * is that they belong to each other.
 *
 * NOT RE-TESTED HERE, deliberately: every authorization refusal on these
 * routes (terminal-queue has the wrong-location, deactivated and ended-member
 * cases; carrier-org-access has the membership ones), the invite-and-accept
 * onboarding flow for a terminal operator (terminal-role, terminal), and the
 * settlement arithmetic itself (settlement.integration). This file asserts
 * that a real journey produces the records, and reads the rate from the
 * config row rather than restating it.
 *
 * Codes: the courier pickup and handoff pins are read off the row, the same
 * stand-in every spec in this suite uses for "the person was handed it".
 * The RECIPIENT's delivery code is the exception and is obtained the way a
 * recipient gets it — request, then reveal — because that is the one code
 * whose whole purpose is that staff cannot produce it.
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
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(prefix: string) {
  const email = `${prefix}_${uniq()}@example.com`;
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'A', lastName: 'B', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { email, userId: user.id, cookies: cookiesOf(reg) };
}

/** The sender: a real account with simulation credit, who pays from the wallet. */
async function fundedSender() {
  const u = await registerUser('sender');
  expect((await post(admin, 'admin/wallet/test-credit', { userId: u.userId, amountMinor: 100_000, reason: 'MDF-1842 journey fixture.' })).status).toBe(201);
  return u;
}

/** The driver: approved role, a profile, an approved vehicle, online, serving the district. */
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
      homeDistrict: 'BELIZE', licenceNumber: `JRL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true, isTest: false,
    },
  });
  await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Hilux',
      licencePlate: `JR-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { ...u, driverProfileId: profile.id };
}

/**
 * A terminal operator at exactly the hubs given — their own account, their own
 * company, OPERATOR not MANAGER. Created directly rather than through the
 * invite email, the same convention terminal-queue uses: the onboarding flow
 * has its own coverage in terminal-role/terminal, and this file is about what
 * the operator can MOVE once they exist.
 */
async function makeOperator(hubIds: string[]) {
  const s = uniq();
  const u = await registerUser('oper');
  const company = await ctx.prisma.terminalCompanyProfile.create({
    data: { businessName: `Reef Terminals ${s}`, contactEmail: `reef_${s}@example.com`, isActive: true, isTest: false },
  });
  const member = await ctx.prisma.terminalCompanyMember.create({
    data: { terminalCompanyId: company.id, userId: u.userId, memberRole: 'OPERATOR', status: 'ACTIVE' },
  });
  for (const hubId of hubIds) {
    const location = await ctx.prisma.terminalCompanyLocation.create({ data: { terminalCompanyId: company.id, hubId, isActive: true } });
    await ctx.prisma.terminalCompanyMemberLocation.create({ data: { memberId: member.id, locationId: location.id } });
  }
  return { ...u, companyId: company.id };
}

/** The carrier: an approved shipping provider org with its own owner account. */
async function makeCarrier(name: string) {
  const owner = await registerUser('carrier');
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId: owner.userId, roleCode: 'SHIPPING_PROVIDER' } },
    create: { userId: owner.userId, roleCode: 'SHIPPING_PROVIDER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const created = await put(owner.cookies, 'shipping/provider/profile', { businessName: name, contactEmail: `ops_${uniq()}@example.com` });
  expect(created.status).toBe(200);
  await ctx.prisma.shippingProviderProfile.update({ where: { id: created.body.id }, data: { status: 'APPROVED', statusChangedAt: new Date() } });
  return { ...owner, profileId: created.body.id as string };
}

/** Two terminals and one sea route between them — the administrator's job. */
async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `JO ${tag}`;
  const destinationCity = `JD ${tag}`;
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
  return { originHubId: origin.body.id as string, destinationHubId: destination.body.id as string, originCity, destinationCity };
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
const pinOf = async (legId: string) => (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPin: true } })).handoffPin!;
const pickupPinOf = async (legId: string) => (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { pickupPin: true } })).pickupPin!;

async function acctBalance(accountId: string) {
  const entries = await ctx.prisma.walletLedgerEntry.findMany({ where: { accountId }, select: { direction: true, amountMinor: true } });
  return entries.reduce((sum, e) => sum + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
}

async function globalNet() {
  const entries = await ctx.prisma.walletLedgerEntry.findMany({ select: { direction: true, amountMinor: true } });
  return entries.reduce((sum, e) => sum + (e.direction === 'CREDIT' ? e.amountMinor : -e.amountMinor), 0n);
}

/**
 * Automatic dispatch, on, in THIS test database only — the same fixture
 * `shipping-driver.integration.spec.ts` uses (`enableDispatch`), and the
 * reason this file needs it: with dispatch off, a booked first mile is
 * assigned to nobody, so the driver's own accept route cannot find it and the
 * only way to put a courier on the leg is the administrator override this
 * file exists to stop relying on. Production's `dispatchAutomatic` is
 * owner-gated (root CLAUDE.md §11) and is not touched by this.
 */
async function enableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: true, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 3, dispatchMaxConcurrentPerDriver: 3 };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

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

describe('MDF-1842: a door-to-door parcel through the real actors, and the money it leaves behind', () => {
  it('sender books, courier collects, operator receives and dispatches, carrier consents, operator releases, recipient signs with their own code — and the ledger balances', async () => {
    // ---- the five accounts, each a separate person ----
    const net = await makeNetwork();                                  // ADMINISTRATOR
    const sender = await fundedSender();                              // SENDER
    const courier = await makeDriver();                               // DRIVER
    const originOp = await makeOperator([net.originHubId]);           // TERMINAL OPERATOR (origin)
    const destOp = await makeOperator([net.destinationHubId]);        // TERMINAL OPERATOR (destination)
    const carrier = await makeCarrier('UAT Water Taxi');              // CARRIER
    const recipient = await registerUser('recipient');                // RECIPIENT

    // ---- the sender books and pays from their own wallet ----
    const booked = await post(sender.cookies, 'shipping', {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
      destination: { district: 'BELIZE', city: net.destinationCity, address: '7 Front Street', name: 'Recipient', phone: '501-4445555', email: recipient.email },
      preferredMode: 'SEA',
      description: 'One box',
      payWithWallet: true,
    });
    expect(booked.status).toBe(201);
    const shipmentId = booked.body.id as string;
    const rows = await legsOf(shipmentId);
    expect(rows.map((l) => l.kind)).toEqual(['FIRST_MILE', 'LINE_HAUL', 'LAST_MILE']);

    // ---- FIRST MILE: the courier collects from the sender's door ----
    const firstMile = rows[0]!;
    expect((await post(courier.cookies, `driver/shipping-jobs/${firstMile.id}/accept`)).status).toBe(201);
    expect((await post(courier.cookies, `driver/shipping-jobs/${firstMile.id}/pickup`, { pin: await pickupPinOf(firstMile.id) })).status).toBe(201);
    expect((await post(courier.cookies, `driver/shipping-jobs/${firstMile.id}/in-transit`)).status).toBe(201);
    expect((await post(courier.cookies, `driver/shipping-jobs/${firstMile.id}/arriving`)).status).toBe(201);

    // ---- the ORIGIN OPERATOR receives it at the counter, not an administrator ----
    const queued = await get(originOp.cookies, 'terminal/queue');
    expect(queued.status).toBe(200);
    expect(queued.body.some((i: { legId: string }) => i.legId === firstMile.id)).toBe(true);
    const received = await post(originOp.cookies, `terminal/legs/${firstMile.id}/handoff`, {
      pin: await pinOf(firstMile.id),
      receivedByName: 'Counter staff',
      presentedCourierUserId: courier.userId,
    });
    expect(received.status).toBe(201);

    // ---- LINE HAUL: the administrator proposes the carrier, the CARRIER consents ----
    const lineHaul = (await legsOf(shipmentId)).find((l) => l.kind === 'LINE_HAUL')!;
    expect(lineHaul.status).toBe('READY');
    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/operator`, { providerProfileId: carrier.profileId })).status).toBe(201);
    expect((await post(carrier.cookies, `shipping/provider/legs/${lineHaul.id}/accept`, {})).status).toBe(201);

    // ---- the two OPERATORS send it and receive it ----
    expect((await post(originOp.cookies, `terminal/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(destOp.cookies, `terminal/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    // Arrival puts the leg in the destination counter's HANDOFF queue; the
    // leg is not COMPLETED, and the last mile not READY, until the operator
    // actually receives the parcel off the boat.
    expect((await post(destOp.cookies, `terminal/legs/${lineHaul.id}/handoff`, { pin: await pinOf(lineHaul.id), receivedByName: 'Counter staff' })).status).toBe(201);

    // ---- LAST MILE: the DESTINATION OPERATOR releases the parcel to the courier ----
    const lastMile = (await legsOf(shipmentId)).find((l) => l.kind === 'LAST_MILE')!;
    expect((await post(courier.cookies, `driver/shipping-jobs/${lastMile.id}/accept`)).status).toBe(201);
    expect((await post(destOp.cookies, `terminal/legs/${lastMile.id}/release-to-courier`, { pin: await pickupPinOf(lastMile.id) })).status).toBe(201);
    expect((await post(courier.cookies, `driver/shipping-jobs/${lastMile.id}/in-transit`)).status).toBe(201);
    expect((await post(courier.cookies, `driver/shipping-jobs/${lastMile.id}/arriving`)).status).toBe(201);

    // ---- the RECIPIENT obtains their own delivery code: request, then reveal ----
    const trackingToken = (await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { recipientToken: true } })).recipientToken!;
    expect((await request(ctx.server).post(`/api/shipping/track/${trackingToken}/delivery-code/request`).send({})).status).toBe(201);
    // Standing in for "the recipient read their email" — the request response
    // deliberately carries neither the token nor the code.
    const revealToken = (await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { deliveryCodeRevealToken: true } })).deliveryCodeRevealToken!;
    const revealed = await request(ctx.server).post(`/api/shipping/track/${trackingToken}/delivery-code/reveal`).send({ revealToken });
    expect(revealed.status).toBe(201);
    const recipientCode: string = revealed.body.deliveryCode;
    expect(recipientCode).toBeTruthy();

    // ---- the courier completes against the code the recipient produced ----
    const delivered = await post(courier.cookies, `driver/shipping-jobs/${lastMile.id}/handoff`, { pin: recipientCode, receivedByName: 'Recipient' });
    expect(delivered.status).toBe(201);

    const shipment = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(shipment.status).toBe('DELIVERED');

    // ---- custody, in the order the parcel actually changed hands ----
    const chain = await ctx.prisma.custodyEvent.findMany({ where: { shipmentId }, orderBy: { occurredAt: 'asc' }, select: { toHolder: true } });
    expect(chain.map((c) => c.toHolder)).toEqual(['SENDER', 'DRIVER', 'HUB', 'CARRIER', 'HUB', 'DRIVER', 'RECIPIENT']);

    // ================= THE MONEY, on this same shipment =================
    // Nothing below is a fixture: every row here was produced by the journey
    // above, settled automatically by the final leg transition.
    const payment = await ctx.prisma.payment.findFirstOrThrow({ where: { shipmentId } });
    expect(payment.status).toBe('SETTLED');

    // Exactly one settlement posting, keyed by the shipment's unique reference.
    expect(await ctx.prisma.walletTransaction.count({ where: { reference: `shipment:${shipmentId}:settle` } })).toBe(1);

    // One earning per courier leg the driver actually completed — the LINE_HAUL
    // earns nobody anything, so this is 2 and not 3. POSITIVE control: the rest
    // of this suite only ever asserts that an earning is ABSENT.
    const earnings = await ctx.prisma.driverEarning.findMany({ where: { driverProfileId: courier.driverProfileId } });
    expect(earnings).toHaveLength(2);
    for (const e of earnings) expect(e.status).toBe('POSTED');
    expect(earnings.every((e) => e.netMinor > 0n)).toBe(true);

    // The amounts follow the configured rate, read from the config row rather
    // than restated here — settlement.integration owns the arithmetic.
    const config = await ctx.prisma.platformFeeConfig.findFirstOrThrow();
    const courierLegs = (await legsOf(shipmentId)).filter((l) => l.kind !== 'LINE_HAUL');
    const expectedTotal = courierLegs.reduce((sum, l) => sum + (l.priceMinor * BigInt(config.driverDeliveryFeeBps)) / 10_000n, 0n);
    expect(earnings.reduce((sum, e) => sum + e.netMinor, 0n)).toBe(expectedTotal);

    // The driver can actually spend it: their wallet holds exactly what they earned.
    const driverAccount = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { userId: courier.userId } });
    expect(await acctBalance(driverAccount.id)).toBe(expectedTotal);

    // Escrow is empty again, the platform kept the remainder, and the ledger balances.
    const escrow = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { type: 'SYSTEM_ESCROW' } });
    expect(await acctBalance(escrow.id)).toBe(0n);
    const platform = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { type: 'SYSTEM_PLATFORM_FEES' } });
    expect(await acctBalance(platform.id)).toBe(payment.amountMinor - expectedTotal);
    expect(await globalNet()).toBe(0n);
  });

  /**
   * MDF-1842, owner scenario 10 (terminal-to-terminal) carried past the point
   * every existing test stops at.
   *
   * `shipping-driver.integration.spec.ts`'s HUB_TO_HUB case asserts the
   * shipment reaches AWAITING_COLLECTION and stops there — it never collects,
   * so the one thing a terminal-to-terminal shipment exists to do has never
   * been demonstrated. Its DOOR_TO_HUB sibling does collect, but through
   * `admin/logistics/shipments/:id/collect` with the code read straight off
   * the row: an administrator holding the recipient's secret and presenting
   * it to themselves.
   *
   * Here the recipient obtains their own collection code (request, then
   * reveal) and the DESTINATION OPERATOR records the collection — which is
   * also the only shape that can show the wrong-code refusal at a counter,
   * because there is no counter in the admin path.
   */
  it('terminal to terminal: the carrier flies it, a wrong code at the counter is refused, and the recipient collects with their own', async () => {
    const net = await makeNetwork();
    const sender = await fundedSender();
    const originOp = await makeOperator([net.originHubId]);
    const destOp = await makeOperator([net.destinationHubId]);
    const carrier = await makeCarrier('UAT Water Taxi');
    const recipient = await registerUser('recipient');

    const booked = await post(sender.cookies, 'shipping', {
      service: 'HUB_TO_HUB',
      origin: { hubId: net.originHubId, name: 'Sender', phone: '501-2223333' },
      destination: { hubId: net.destinationHubId, name: 'Recipient', phone: '501-4445555', email: recipient.email },
      preferredMode: 'SEA',
      description: 'One box',
      payWithWallet: true,
    });
    expect(booked.status).toBe(201);
    const shipmentId = booked.body.id as string;

    // Terminal to terminal is one line haul and no courier at either end.
    const rows = await legsOf(shipmentId);
    expect(rows.map((l) => l.kind)).toEqual(['LINE_HAUL']);
    const lineHaul = rows[0]!;

    expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/operator`, { providerProfileId: carrier.profileId })).status).toBe(201);
    expect((await post(carrier.cookies, `shipping/provider/legs/${lineHaul.id}/accept`, {})).status).toBe(201);
    expect((await post(originOp.cookies, `terminal/legs/${lineHaul.id}/depart`, { carrierName: 'UAT Water Taxi' })).status).toBe(201);
    expect((await post(destOp.cookies, `terminal/legs/${lineHaul.id}/arrive`)).status).toBe(201);
    expect((await post(destOp.cookies, `terminal/legs/${lineHaul.id}/handoff`, { pin: await pinOf(lineHaul.id), receivedByName: 'Counter staff' })).status).toBe(201);

    const waiting = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(waiting.status).toBe('AWAITING_COLLECTION');

    // The recipient gets their own code. Reading the reveal token off the row
    // stands in for reading the email; the request response carries neither
    // the token nor the code, by design.
    const trackingToken = waiting.recipientToken!;
    expect((await request(ctx.server).post(`/api/shipping/track/${trackingToken}/collection-code/request`).send({})).status).toBe(201);
    const revealToken = (await ctx.prisma.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
      select: { collectionCodeRevealToken: true },
    })).collectionCodeRevealToken!;
    const revealed = await request(ctx.server).post(`/api/shipping/track/${trackingToken}/collection-code/reveal`).send({ revealToken });
    expect(revealed.status).toBe(201);
    const collectionCode: string = revealed.body.collectionCode;
    expect(collectionCode).toBeTruthy();

    // A wrong code at the counter is refused and counted. One attempt only —
    // DELIVERY_PIN_MAX_ATTEMPTS is 5, so this cannot lock out the right code
    // below, and the lockout itself is covered in shipping.integration.
    const wrong = String((Number(collectionCode) + 1) % 1_000_000).padStart(collectionCode.length, '0');
    expect(wrong).not.toBe(collectionCode);
    const refused = await post(destOp.cookies, `terminal/shipments/${shipmentId}/collect`, { collectedByName: 'Recipient', code: wrong });
    expect(refused.status).toBe(400);
    const afterWrong = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(afterWrong.collectionPinAttempts).toBe(1);
    expect(afterWrong.collectedAt).toBeNull();
    expect(afterWrong.status).toBe('AWAITING_COLLECTION');

    // The right one, presented by the person it was sent to.
    const collected = await post(destOp.cookies, `terminal/shipments/${shipmentId}/collect`, { collectedByName: 'Recipient', code: collectionCode });
    expect(collected.status).toBe(201);
    const done = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(done.status).toBe('DELIVERED');
    expect(done.collectedAt).not.toBeNull();

    // The money, on this same shipment. No courier drove anything, so nobody
    // earns a courier fee — the whole price is the network's, and the ledger
    // still balances. This is the complement to the first test: there, two
    // earnings had to exist; here, none may.
    const payment = await ctx.prisma.payment.findFirstOrThrow({ where: { shipmentId } });
    expect(payment.status).toBe('SETTLED');
    expect(await ctx.prisma.walletTransaction.count({ where: { reference: `shipment:${shipmentId}:settle` } })).toBe(1);
    expect(await ctx.prisma.driverEarning.count({ where: { shipmentLeg: { shipmentId } } })).toBe(0);

    const escrow = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { type: 'SYSTEM_ESCROW' } });
    expect(await acctBalance(escrow.id)).toBe(0n);
    const platform = await ctx.prisma.walletAccount.findFirstOrThrow({ where: { type: 'SYSTEM_PLATFORM_FEES' } });
    expect(await acctBalance(platform.id)).toBe(payment.amountMinor);
    expect(await globalNet()).toBe(0n);
  });
});
