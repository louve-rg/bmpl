/**
 * minPropertySize / minLandSize used to compare the raw stored number whatever unit the
 * listing was entered in (a 2-acre lot lost to "min 1000", a 1,200 sq ft lot passed it).
 * Now the threshold is converted into each listing's own unit with exact arithmetic, and a
 * listing with a size but no unit is excluded rather than guessed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let owner: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);
const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((i) => i.id).sort();

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function home(data: Record<string, unknown>) {
  const c = await post(owner, 'property-owner/listings', {
    purpose: 'FOR_SALE', propertyType: 'LAND', title: `Lot ${uniq()}`,
    description: 'A parcel of land with road access, close to town and services.',
    priceMinor: 5000000, district: 'BELIZE', locality: 'Belize City',
  });
  expect(c.status).toBe(201);
  expect((await post(owner, `property-owner/listings/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  expect((await post(admin, `admin/properties/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  await ctx.prisma.propertyListing.update({ where: { id: c.body.id }, data: data as never });
  return c.body.id as string;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
  const email = `own_${uniq()}@ex.bz`;
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'PROPERTY_OWNER', status: 'APPROVED', approvedAt: new Date() } });
  owner = await login(email, 'CustomerPass123');
  expect(r.status).toBe(201);
  expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
});
afterAll(async () => { await ctx.app.close(); });

describe('size filters respect each listing\'s areaUnit', () => {
  it('compares like with like across SQ_FT, SQ_M, ACRE and HECTARE, and excludes an unknown unit', async () => {
    const twoAcres = await home({ landSize: 2, areaUnit: 'ACRE' }); // 87,120 sq ft
    const smallFt = await home({ landSize: 1200, areaUnit: 'SQ_FT' });
    const bigFt = await home({ landSize: 50000, areaUnit: 'SQ_FT' });
    const halfHa = await home({ landSize: 0.5, areaUnit: 'HECTARE' }); // 5,000 m2
    const sqm = await home({ landSize: 800, areaUnit: 'SQ_M' });
    const noUnit = await home({ landSize: 999999, areaUnit: null }); // size but unknown unit
    const noSize = await home({ landSize: null, areaUnit: 'ACRE' });

    // "at least 1 acre" (43,560 sq ft): the 2-acre lot, the 50,000 sq ft lot and the half-hectare lot (1.24 acre); not 1,200 sq ft or 800 m2
    expect(ids(await guest('properties?minLandSize=1&areaUnit=ACRE'))).toEqual([bigFt, halfHa, twoAcres].sort());
    // the old bug: "min 1000 sq ft" used to drop the 2-acre lot (raw 2 < 1000); now it is in, as is everything else of at least 1,000 sq ft
    expect(ids(await guest('properties?minLandSize=1000&areaUnit=SQ_FT'))).toEqual([bigFt, halfHa, smallFt, sqm, twoAcres].sort());
    // hectares: 0.4 ha = 4,000 m2 -> half a hectare (5,000 m2) and the 2-acre lot (8,093 m2) qualify; 800 m2 does not
    expect(ids(await guest('properties?minLandSize=0.4&areaUnit=HECTARE'))).toEqual([bigFt, halfHa, twoAcres].sort());
    // exact boundary stays in: 800 m2 listing matches "min 800 sq m"
    expect(ids(await guest('properties?minLandSize=800&areaUnit=SQ_M'))).toContain(sqm);
    // a listing with an unknown unit is NEVER returned by a size filter, however big its number
    for (const u of ['SQ_FT', 'SQ_M', 'ACRE', 'HECTARE']) {
      const r = ids(await guest(`properties?minLandSize=1&areaUnit=${u}`));
      expect(r).not.toContain(noUnit);
      expect(r).not.toContain(noSize);
    }
    // and without a size filter nothing changes: both still appear
    expect(ids(await guest('properties'))).toEqual(expect.arrayContaining([noUnit, noSize]));
  });

  it('floor area uses the same rule, and a size filter without a unit is refused', async () => {
    const a = await home({ propertySize: 2000, areaUnit: 'SQ_FT' });
    const b = await home({ propertySize: 100, areaUnit: 'SQ_M' }); // 1,076 sq ft
    expect(ids(await guest('properties?minPropertySize=150&areaUnit=SQ_M'))).toEqual([a]); // 2000 sq ft = 185.8 m2
    expect(ids(await guest('properties?minPropertySize=1000&areaUnit=SQ_FT'))).toEqual([a, b].sort());
    expect((await guest('properties?minPropertySize=100')).status).toBe(400);
    expect((await guest('properties?minLandSize=1')).status).toBe(400);
    expect((await guest('properties?minLandSize=1&areaUnit=ACRES')).status).toBe(400);
    expect((await guest('properties?areaUnit=ACRE')).status).toBe(200); // a unit alone is harmless
  });
});
