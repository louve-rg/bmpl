/**
 * CUSTOMER-SCOPE-CENSUS: `@Roles('CUSTOMER')` means "authenticated", so on these routes the ownership check inside
 * the handler is the real authorization. Account B must get 404 (not 200, not 403) on account A's cart line,
 * vehicle and shipment ids, and the answer must be the SAME as for an id that does not exist (no enumeration).
 * Every case also proves the OWNER still succeeds on the same id, so a route that 404s everything cannot pass.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000);
const call = (m: 'get' | 'post' | 'patch' | 'delete' | 'put', c: string[], p: string, b?: object) => request(ctx.server)[m](`/api/${p}`).set('Cookie', c).send(b);

async function user(label: string) {
  const email = `${label}_${uniq()}@example.com`;
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  return { cookies: cookiesOf(reg), userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id, email };
}

/** An account with a driver profile and one vehicle, so a 404 on someone else's vehicle can only be the ownership check. */
async function driverWithVehicle(label: string) {
  const u = await user(label);
  const s = uniq();
  const profile = await ctx.prisma.driverProfile.create({
    data: { userId: u.userId, isTest: false, legalName: 'D River', displayName: `Drv${s}`, phone: '+5016000000', homeDistrict: 'BELIZE', licenceNumber: `HDL-${s}`, licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', availability: 'OFFLINE', isActive: true },
  });
  const vehicle = await ctx.prisma.driverVehicle.create({
    data: { driverProfileId: profile.id, type: 'CAR', make: 'Toyota', model: 'Corolla', licencePlate: `HV-${s}`.slice(0, 18), registrationExpiry: FUTURE, insuranceExpiry: FUTURE, isActive: true, isPrimary: true, approvalStatus: 'APPROVED' },
  });
  return { ...u, vehicleId: vehicle.id };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  const r = await request(ctx.server).patch('/api/admin/ops/settings').set('Cookie', admin).send({ localCourierFeeMinor: 1500, localCourierFeeTestMinor: 1500, localCourierMinutes: 60 });
  expect(r.status).toBe(200);
});
afterAll(async () => { await ctx.app.close(); });

describe('cart line', () => {
  it('another account gets 404 on PATCH/DELETE/move-to-wishlist; the owner gets 200', async () => {
    const vEmail = `v_${uniq()}@example.bz`;
    const vendor = await user('vend');
    await ctx.prisma.userRole.create({ data: { userId: vendor.userId, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() } });
    const prof = await call('post', vendor.cookies, 'vendor/profile', { businessName: `Shop ${uniq()}`, contactEmail: vEmail });
    expect((await call('post', vendor.cookies, 'vendor/profile/submit')).status).toBe(201);
    expect((await call('post', admin, `admin/vendors/${prof.body.profile.id}/approve`, {})).status).toBe(201);
    expect((await call('patch', vendor.cookies, 'vendor/profile', { storeStatus: 'OPEN' })).status).toBe(200);
    const cat = await call('post', admin, 'admin/categories', { name: `Cat ${uniq()}` });
    const product = await call('post', vendor.cookies, 'vendor/products', { title: 'Widget', sku: `W${uniq()}`, categoryId: cat.body.id, priceMinor: 2500 });
    expect(product.status).toBe(201);

    const a = await user('a');
    const b = await user('b');
    const line = async () => (await call('post', a.cookies, 'cart/items', { productId: product.body.id, quantity: 1 })).body.vendors[0].items[0].id as string;
    let id = await line();
    expect((await call('patch', b.cookies, `cart/items/${id}`, { quantity: 3 })).status).toBe(404);
    expect((await call('post', b.cookies, `cart/items/${id}/move-to-wishlist`)).status).toBe(404);
    const strangerDelete = await call('delete', b.cookies, `cart/items/${id}`);
    expect(strangerDelete.status).toBe(404);
    const missing = await call('delete', b.cookies, 'cart/items/does-not-exist');
    expect(strangerDelete.body.message).toBe(missing.body.message); // same answer as a miss
    expect((await ctx.prisma.cartItem.findUniqueOrThrow({ where: { id } })).quantity).toBe(1); // B changed nothing
    expect((await call('patch', a.cookies, `cart/items/${id}`, { quantity: 3 })).status).toBe(200); // the owner still can
    expect((await call('post', a.cookies, `cart/items/${id}/move-to-wishlist`)).status).toBe(201);
    id = await line();
    expect((await call('delete', a.cookies, `cart/items/${id}`)).status).toBe(200);
  });
});

describe('driver vehicle', () => {
  it('another driver-profile holder gets 404 on PATCH/DELETE; the owner gets 200', async () => {
    const a = await driverWithVehicle('da');
    const b = await driverWithVehicle('db'); // has a profile, so a 404 can only be the ownership check
    expect((await call('patch', b.cookies, `driver/vehicles/${a.vehicleId}`, { make: 'Hacked' })).status).toBe(404);
    expect((await call('delete', b.cookies, `driver/vehicles/${a.vehicleId}`)).status).toBe(404);
    expect((await ctx.prisma.driverVehicle.findUniqueOrThrow({ where: { id: a.vehicleId } })).make).toBe('Toyota');
    expect((await call('patch', a.cookies, `driver/vehicles/${a.vehicleId}`, { make: 'Honda' })).status).toBe(200);
    expect((await ctx.prisma.driverVehicle.findUniqueOrThrow({ where: { id: a.vehicleId } })).make).toBe('Honda');
    expect((await call('delete', a.cookies, `driver/vehicles/${a.vehicleId}`)).status).toBe(200);
  });
});

describe('shipment', () => {
  it('another account gets the SAME 404 as a missing id on track / cancel / routing-proposal / confirm / windows; the owner is served', async () => {
    const a = await user('sa');
    const b = await user('sb');
    expect((await call('post', admin, 'admin/wallet/test-credit', { userId: a.userId, amountMinor: 100000, reason: 'Ownership spec.' })).status).toBe(201);
    const booked = await call('post', a.cookies, 'shipping', {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'BELIZE', city: 'Belize City', address: '5 Barrack Road', name: 'Sender', phone: '501-222-3333' },
      destination: { district: 'BELIZE', city: 'Belize City', address: '18 Newtown Barracks', name: 'Recipient', phone: '501-444-5555' },
      description: 'Documents', pieces: 1, payWithWallet: true,
    });
    expect(booked.status).toBe(201);
    const { id, reference } = booked.body as { id: string; reference: string };

    const probes: Array<['get' | 'post' | 'put', string, object | undefined, string]> = [
      ['get', `shipping/${reference}`, undefined, 'shipping/NOSUCHREF'],
      ['post', `shipping/${id}/cancel`, { reason: 'no longer needed' }, 'shipping/nosuchid/cancel'],
      ['get', `shipping/${id}/routing-proposal`, undefined, 'shipping/nosuchid/routing-proposal'],
      ['post', `shipping/${id}/routing-proposal/confirm`, {}, 'shipping/nosuchid/routing-proposal/confirm'],
      ['put', `shipping/${id}/availability-windows`, { windows: [] }, 'shipping/nosuchid/availability-windows'],
    ];
    for (const [m, path, body, missingPath] of probes) {
      const asB = await call(m, b.cookies, path, body);
      const missing = await call(m, b.cookies, missingPath, body);
      expect(asB.status, path).toBe(404);
      expect(asB.body.message, path).toBe(missing.body.message); // a stranger learns nothing a miss does not tell them
    }
    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id } })).cancelledAt).toBeNull(); // B cancelled nothing
    expect((await call('get', a.cookies, `shipping/${reference}`)).status).toBe(200); // the owner is served
    const own = await call('get', a.cookies, `shipping/${id}/routing-proposal`);
    expect(own.status).toBe(404);
    expect(own.body.message).toMatch(/awaiting your confirmation/); // the owner got PAST the ownership check; a stranger never sees this text
    expect((await call('post', a.cookies, `shipping/${id}/cancel`, { reason: 'changed mind' })).status).toBe(201);
    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id } })).cancelledAt).not.toBeNull();
  });
});
