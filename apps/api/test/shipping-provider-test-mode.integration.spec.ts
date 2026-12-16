/**
 * MDF-758: the admin-set-only simulation-flag repair door for a
 * ShippingProviderProfile, mirroring AdminPassengerService.setProviderTestMode's
 * gate exactly (see ShippingProviderService.setProviderTestMode's own comment
 * for why there is no cascade here, unlike the passenger sibling).
 *
 * The claims this suite exists to defend:
 *  - logistics.manage may flip isTest when the carrier holds no live route or
 *    open transport leg, and the flip is audited.
 *  - Flipping to the value already stored is a no-op (idempotent), not an error.
 *  - A carrier that still operates a LogisticsRoute, or still has a non-terminal
 *    ShipmentLeg assigned, is refused rather than silently flipped underneath
 *    live network state.
 *  - A nonexistent carrier id is 404.
 *  - An admin WITHOUT logistics.manage is refused (403) — the wrong-permission
 *    case, not just the happy path.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function approveProviderRole(userId: string) {
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'SHIPPING_PROVIDER' } },
    create: { userId, roleCode: 'SHIPPING_PROVIDER', status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
}

/** An admin-approved carrier org, owned by a real (non-test) account. */
async function makeCarrier(name: string) {
  const owner = await registerUser(`tmown_${uniq()}@example.com`);
  await approveProviderRole(owner.userId);
  const created = await put(owner.cookies, 'shipping/provider/profile', {
    businessName: name,
    contactEmail: `tmops_${uniq()}@example.com`,
  });
  expect(created.status).toBe(200);
  expect(created.body.isTest).toBe(false);
  expect((await post(admin, `admin/logistics/providers/${created.body.id}/approve`)).status).toBe(201);
  return { ...owner, profileId: created.body.id as string };
}

async function makeHub(code: string, city: string) {
  const r = await post(admin, 'admin/logistics/hubs', {
    code, name: `${code} Terminal`, type: 'WATER_TAXI_TERMINAL', district: 'BELIZE', city,
    modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

async function makeRoute(originHubId: string, destinationHubId: string) {
  const r = await post(admin, 'admin/logistics/routes', {
    originHubId, destinationHubId, mode: 'SEA', durationMinutes: 60, priceMinor: 3000, carrierName: 'Test Mode Water Taxi',
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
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
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  await ctx.prisma.shippingProviderMember.deleteMany();
  await ctx.prisma.shippingProviderProfile.deleteMany();
});

describe('setProviderTestMode (MDF-758)', () => {
  it('flips a clean carrier (no routes, no open legs) to isTest and audits it', async () => {
    const carrier = await makeCarrier('Clean Freight Co');
    const res = await patch(admin, `admin/logistics/providers/${carrier.profileId}/test-mode`, { isTest: true, reason: 'MDF-758 regression' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: carrier.profileId, businessName: 'Clean Freight Co', isTest: true });

    const stored = await ctx.prisma.shippingProviderProfile.findUniqueOrThrow({ where: { id: carrier.profileId } });
    expect(stored.isTest).toBe(true);

    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPPING_PROVIDER_TEST_MODE_CHANGED', targetUserId: carrier.userId },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).not.toBeNull();
    expect(audit!.previousValue).toMatchObject({ providerProfileId: carrier.profileId, isTest: false });
    expect(audit!.newValue).toMatchObject({ providerProfileId: carrier.profileId, isTest: true, reason: 'MDF-758 regression' });
  });

  it('flipping to the value already stored is a no-op, not an error', async () => {
    const carrier = await makeCarrier('Already This Way Co');
    const before = await ctx.prisma.auditLog.count({ where: { action: 'SHIPPING_PROVIDER_TEST_MODE_CHANGED' } });

    const res = await patch(admin, `admin/logistics/providers/${carrier.profileId}/test-mode`, { isTest: false });
    expect(res.status).toBe(200);
    expect(res.body.isTest).toBe(false);

    // No write, no audit row -- the method returns early before touching the row.
    expect(await ctx.prisma.auditLog.count({ where: { action: 'SHIPPING_PROVIDER_TEST_MODE_CHANGED' } })).toBe(before);
    expect((await ctx.prisma.shippingProviderProfile.findUniqueOrThrow({ where: { id: carrier.profileId } })).isTest).toBe(false);
  });

  it('refuses to flip a carrier that still operates a LogisticsRoute', async () => {
    const carrier = await makeCarrier('Routed Freight Co');
    const origin = await makeHub(`TM1${uniq()}`.slice(0, 8), 'San Pedro');
    const destination = await makeHub(`TM2${uniq()}`.slice(0, 8), 'Belize City');
    const routeId = await makeRoute(origin, destination);
    await ctx.prisma.logisticsRoute.update({ where: { id: routeId }, data: { operatedByProviderId: carrier.profileId } });

    const res = await patch(admin, `admin/logistics/providers/${carrier.profileId}/test-mode`, { isTest: true });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/route/i);
    expect((await ctx.prisma.shippingProviderProfile.findUniqueOrThrow({ where: { id: carrier.profileId } })).isTest).toBe(false);
  });

  it('refuses to flip a carrier that still has a non-terminal transport leg assigned', async () => {
    const carrier = await makeCarrier('Mid-Leg Freight Co');
    const origin = await makeHub(`TM3${uniq()}`.slice(0, 8), 'San Pedro');
    const destination = await makeHub(`TM4${uniq()}`.slice(0, 8), 'Belize City');
    await makeRoute(origin, destination);

    const customer = await registerUser(`tmcust_${uniq()}@example.com`);
    await post(admin, 'admin/wallet/test-credit', { userId: customer.userId, amountMinor: 100_000, reason: 'MDF-758 fixture.' });
    const shipment = await post(customer.cookies, 'shipping', {
      service: 'HUB_TO_HUB',
      origin: { hubId: origin, name: 'Sender Sentinelname', phone: '501-2223333' },
      destination: { hubId: destination, name: 'Recipient Sentinelname', phone: '501-4445555' },
      preferredMode: 'SEA',
      description: 'One box',
      payWithWallet: true,
    });
    expect(shipment.status).toBe(201);
    const [leg] = await ctx.prisma.shipmentLeg.findMany({ where: { shipmentId: shipment.body.id } });
    expect(leg).toBeDefined();
    expect((await post(admin, `admin/logistics/legs/${leg!.id}/operator`, { providerProfileId: carrier.profileId })).status).toBe(201);
    expect(['COMPLETED', 'CANCELLED']).not.toContain((await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: leg!.id } })).status);

    const res = await patch(admin, `admin/logistics/providers/${carrier.profileId}/test-mode`, { isTest: true });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/leg/i);
    expect((await ctx.prisma.shippingProviderProfile.findUniqueOrThrow({ where: { id: carrier.profileId } })).isTest).toBe(false);
  });

  it('404s a nonexistent carrier id', async () => {
    const res = await patch(admin, 'admin/logistics/providers/not-a-real-id/test-mode', { isTest: true });
    expect(res.status).toBe(404);
  });

  it('refuses an admin without logistics.manage (wrong-permission state, not just missing auth)', async () => {
    const carrier = await makeCarrier('Permission Check Freight Co');
    const readOnlyEmail = `tmro_${uniq()}@example.bz`;
    const readOnly = await seedLimitedAdmin(ctx.prisma, readOnlyEmail, ['logistics.read']);
    const readOnlyCookies = cookiesOf(
      await request(ctx.server).post('/api/auth/login').send({ email: readOnly.email, password: readOnly.password }),
    );

    const res = await patch(readOnlyCookies, `admin/logistics/providers/${carrier.profileId}/test-mode`, { isTest: true });
    expect(res.status).toBe(403);
    expect((await ctx.prisma.shippingProviderProfile.findUniqueOrThrow({ where: { id: carrier.profileId } })).isTest).toBe(false);
  });
});
