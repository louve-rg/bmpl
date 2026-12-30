/**
 * MDF-1837/MDF-1841: a shipment leg's HANDOFF had no proof-of-delivery photo
 * field at all — `ShipmentLeg.handoffPhotoKeys` already existed, but it is
 * pickup evidence (written only by `ShipmentDriverService.confirmPickupPhoto`,
 * at the START of a leg) despite its name, not delivery proof. This suite
 * proves the new, SEPARATE `podPhotoKeys` column and its upload/submit/read
 * path: a courier (or staff, at a terminal) attaches evidence photos to the
 * handoff call itself — one atomic call, unlike the pickup side's
 * upload-then-confirm pair — and the stored keys become short-lived signed
 * URLs on the same surfaces `pickupPhotoUrls` (the sibling, pickup-side
 * field) already appears on: the courier's own job view, the sender's
 * tracking view, and staff's admin view. The anonymous public tracking link
 * never carries it, same rule as the pickup photo.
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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const uploadRaw = (c: string[], p: string, buf: Buffer) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).set('Content-Type', 'image/png').send(buf);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** An approved, online driver covering BELIZE — enough for a same-district DIRECT leg. */
async function makeCourier() {
  const s = uniq();
  const { cookies, userId } = await registerUser(`hcourier_${s}@example.com`);
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId, isTest: false, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000',
      homeDistrict: 'BELIZE', licenceNumber: `HPDL-${s}`, licenceExpiry: FUTURE,
      vehicleOwnership: 'OWNED', availability: 'ONLINE', isActive: true,
    },
  });
  await ctx.prisma.driverVehicle.create({
    data: {
      driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla',
      licencePlate: `HP-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE,
      isActive: true, isPrimary: true, approvalStatus: 'APPROVED',
    },
  });
  await ctx.prisma.driverServiceArea.create({ data: { driverProfileId: profile.id, district: 'BELIZE', isActive: true } });
  return { cookies, userId, driverProfileId: profile.id };
}

async function enableDispatch(on = true) {
  const row = await ctx.prisma.platformSetting.findFirst();
  // localCourierFeeMinor/-TestMinor price the local DOOR_TO_DOOR DIRECT leg
  // this fixture books — unset, ShipmentService#courierFees reports zero
  // rather than quoting it free, and booking refuses with "not priced yet"
  // (see shipping.integration.spec.ts and siblings for the same setup).
  const data = {
    dispatchAutomatic: on, dispatchOfferTimeoutSeconds: 90, dispatchMaxOffers: 3, dispatchMaxConcurrentPerDriver: 3,
    localCourierFeeMinor: 1500, localCourierFeeTestMinor: 1500, localCourierMinutes: 60,
  };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

/** Same district both ends -> a single DIRECT leg, no terminal at all (confirmed
 *  by shipping-driver.integration.spec.ts's own "quoting a local door-to-door
 *  parcel" test) — the courier self-submits both pickup and handoff. */
const localDoorToDoor = () => ({
  service: 'DOOR_TO_DOOR',
  origin: { district: 'BELIZE', city: 'Belize City', address: '1 Albert St', name: 'Sender', phone: '501-2223333', latitude: 17.4953, longitude: -88.1897 },
  destination: { district: 'BELIZE', city: 'Belize City', address: '9 Regent St', name: 'Recipient', phone: '501-4445555', latitude: 17.4989, longitude: -88.1956 },
  preferredMode: 'LAND',
  description: 'One envelope',
});

async function fundedSender() {
  const { cookies, userId } = await registerUser(`hsender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'Handoff-photo test fixture.' });
  return { cookies, userId };
}

async function book(cookies: string[]) {
  const r = await post(cookies, 'shipping', { ...localDoorToDoor(), payWithWallet: true });
  expect(r.status).toBe(201);
  return r.body;
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
async function legRow(legId: string) {
  return ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });
}
async function pinOf(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPin: true } })).handoffPin!;
}
async function pickupPinFor(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { pickupPin: true } })).pickupPin!;
}

/** Books, dispatches to one courier, accepts and picks up — stops right
 *  before handoff so the test can submit the handoff call itself. */
async function readyForHandoff(courier: { cookies: string[]; userId: string }) {
  const sender = await fundedSender();
  const shipment = await book(sender.cookies);
  const legs = await legsOf(shipment.id);
  expect(legs).toHaveLength(1);
  const leg = legs[0]!;
  expect(leg.kind).toBe('DIRECT');
  // Automatic dispatch is on; the single courier covering BELIZE gets offered.
  expect((await post(courier.cookies, `driver/shipping-jobs/${leg.id}/accept`)).status).toBe(201);
  expect((await post(courier.cookies, `driver/shipping-jobs/${leg.id}/pickup`, { pin: await pickupPinFor(leg.id) })).status).toBe(201);
  expect((await post(courier.cookies, `driver/shipping-jobs/${leg.id}/in-transit`)).status).toBe(201);
  expect((await post(courier.cookies, `driver/shipping-jobs/${leg.id}/arriving`)).status).toBe(201);
  return { sender, shipment, leg };
}

async function uploadHandoffPhoto(courier: { cookies: string[] }, legId: string) {
  const r = await uploadRaw(courier.cookies, `driver/shipping-jobs/${legId}/handoff-photo/upload`, PNG);
  expect(r.status).toBe(201);
  return r.body.key as string;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  const c = await registerUser(`hcustomer_${uniq()}@example.com`);
  customer = c.cookies;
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
  await ctx.prisma.driverServiceArea.deleteMany();
  await ctx.prisma.driverVehicle.deleteMany();
  await ctx.prisma.driverProfile.deleteMany();
  await enableDispatch(true);
  await seedBaselineCourierCoverage(ctx.prisma);
});

describe('shipment leg handoff proof-of-delivery photo (MDF-1837/MDF-1841)', () => {
  it('1 · a handoff with no photo works exactly as before — every viewer sees an empty array, not an error', async () => {
    const courier = await makeCourier();
    const { sender, shipment, leg } = await readyForHandoff(courier);
    const handoff = await post(courier.cookies, `driver/shipping-jobs/${leg.id}/handoff`, { pin: await pinOf(leg.id), receivedByName: 'Jane Recipient' });
    expect(handoff.status).toBe(201);

    const senderView = await get(sender.cookies, `shipping/${shipment.reference}`);
    expect(senderView.status).toBe(200);
    expect(senderView.body.legs.find((l: { id: string }) => l.id === leg.id).podPhotoUrls).toEqual([]);

    const staffView = await get(admin, `admin/logistics/shipments/${shipment.reference}`);
    expect(staffView.status).toBe(200);
    expect(staffView.body.legs.find((l: { id: string }) => l.id === leg.id).podPhotoUrls).toEqual([]);

    expect((await legRow(leg.id)).podPhotoKeys).toEqual([]);
  });

  it('2 · the courier submits a proof-of-delivery photo with the handoff, and it shows up for the sender and staff', async () => {
    const courier = await makeCourier();
    const { sender, shipment, leg } = await readyForHandoff(courier);
    const key = await uploadHandoffPhoto(courier, leg.id);
    expect(key.startsWith(`shipments/handoff-proof/${courier.userId}/`)).toBe(true);

    const handoff = await post(courier.cookies, `driver/shipping-jobs/${leg.id}/handoff`, {
      pin: await pinOf(leg.id),
      receivedByName: 'Jane Recipient',
      podPhotoKeys: [key],
    });
    expect(handoff.status).toBe(201);

    expect((await legRow(leg.id)).podPhotoKeys).toEqual([key]);
    // The pre-existing pickup-evidence column is untouched by this call.
    expect((await legRow(leg.id)).handoffPhotoKeys).toEqual([]);

    const senderView = await get(sender.cookies, `shipping/${shipment.reference}`);
    expect(senderView.body.legs.find((l: { id: string }) => l.id === leg.id).podPhotoUrls).toHaveLength(1);

    const staffView = await get(admin, `admin/logistics/shipments/${shipment.reference}`);
    expect(staffView.body.legs.find((l: { id: string }) => l.id === leg.id).podPhotoUrls).toHaveLength(1);
  });

  it('3 · a storage key uploaded under a DIFFERENT driver\'s namespace is refused, and the handoff itself does not complete', async () => {
    const courier = await makeCourier();
    const otherCourier = await makeCourier();
    const { leg } = await readyForHandoff(courier);
    const foreignKey = await uploadHandoffPhoto(otherCourier, leg.id);

    const handoff = await post(courier.cookies, `driver/shipping-jobs/${leg.id}/handoff`, {
      pin: await pinOf(leg.id),
      receivedByName: 'Jane Recipient',
      podPhotoKeys: [foreignKey],
    });
    expect(handoff.status).toBe(400);

    // The whole handoff is refused, not just the photo — the pin was never
    // consumed and the leg never completed.
    const row = await legRow(leg.id);
    expect(row.status).not.toBe('COMPLETED');
    expect(row.podPhotoKeys).toEqual([]);
  });

  it('4 · the public recipient tracking link never carries the proof-of-delivery photo', async () => {
    const courier = await makeCourier();
    const { shipment, leg } = await readyForHandoff(courier);
    const key = await uploadHandoffPhoto(courier, leg.id);
    expect((await post(courier.cookies, `driver/shipping-jobs/${leg.id}/handoff`, {
      pin: await pinOf(leg.id),
      receivedByName: 'Jane Recipient',
      podPhotoKeys: [key],
    })).status).toBe(201);

    const track = await request(ctx.server).get(`/api/shipping/track/${shipment.recipientTrackingToken}`);
    expect(track.status).toBe(200);
    expect(JSON.stringify(track.body)).not.toContain('podPhotoUrl');
    expect(JSON.stringify(track.body)).not.toContain(key);
  });
});
