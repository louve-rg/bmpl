/**
 * Server-side search filters added for the Belize Connect and Real Estate frontends:
 * jobs  - city, salaryMax, deadlineBefore (and city in the free-text q match)
 * homes - reference, parking, currency
 * Listings are made through the product path (author -> submit -> admin approve) and the
 * searchable attribute is then set directly, so each test proves the filter, not the form.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const guest = (p: string) => request(ctx.server).get(`/api/${p}`);

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function register(email: string) {
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(r.status).toBe(201);
  return (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
}
async function withRole(prefix: string, roleCode: 'EMPLOYER' | 'PROPERTY_OWNER') {
  const s = uniq();
  const userId = await register(`${prefix}_${s}@ex.bz`);
  await ctx.prisma.userRole.create({ data: { userId, roleCode, status: 'APPROVED', approvedAt: new Date() } });
  return login(`${prefix}_${s}@ex.bz`, 'CustomerPass123');
}
async function publishJob(employer: string[], data: Record<string, unknown>) {
  const c = await post(employer, 'employer/jobs', { title: `Role ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
  expect(c.status).toBe(201);
  expect((await post(employer, `employer/jobs/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  expect((await post(admin, `admin/jobs/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  await ctx.prisma.jobListing.update({ where: { id: c.body.id }, data: data as never });
  return c.body.id as string;
}
async function publishHome(owner: string[], data: Record<string, unknown>) {
  const c = await post(owner, 'property-owner/listings', {
    purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`,
    description: 'A wonderful family home with a garden and sea views, close to town.',
    priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City',
  });
  expect(c.status).toBe(201);
  expect((await post(owner, `property-owner/listings/${c.body.id}/submit`)).body.status).toBe('SUBMITTED');
  expect((await post(admin, `admin/properties/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  await ctx.prisma.propertyListing.update({ where: { id: c.body.id }, data: data as never });
  return c.body.id as string;
}
const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((i) => i.id);

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
});
afterAll(async () => { await ctx.app.close(); });

describe('jobs: city, salaryMax, deadlineBefore', () => {
  it('filters on each, and never matches a job that hides its salary', async () => {
    const employer = await withRole('emp', 'EMPLOYER');
    expect((await put(employer, 'employer/profile', { companyName: `Acme ${uniq()}`, contactEmail: `hr${uniq()}@acme.bz` })).status).toBe(200);
    const soon = new Date(Date.now() + 3 * 86_400_000);
    const later = new Date(Date.now() + 30 * 86_400_000);
    const orange = await publishJob(employer, { city: 'Orange Walk Town', salaryMinMinor: 200000n, salaryMaxMinor: 400000n, salaryVisibility: 'RANGE', applicationDeadline: soon });
    const dangriga = await publishJob(employer, { city: 'Dangriga', salaryMinMinor: 900000n, salaryMaxMinor: 1200000n, salaryVisibility: 'RANGE', applicationDeadline: later });
    const hidden = await publishJob(employer, { city: 'Dangriga', salaryMinMinor: 100000n, salaryMaxMinor: 150000n, salaryVisibility: 'HIDDEN' });

    // city: case-insensitive contains, and part of the free-text q
    expect(ids(await guest('jobs?city=orange'))).toEqual([orange]);
    expect(ids(await guest('jobs?q=dangriga')).sort()).toEqual([dangriga, hidden].sort());

    // salaryMax is in dollars like salaryMin; range must START at or below it; hidden salaries never match
    expect(ids(await guest('jobs?salaryMax=5000'))).toEqual([orange]);
    expect(ids(await guest('jobs?salaryMax=20000')).sort()).toEqual([dangriga, orange].sort());
    expect(ids(await guest('jobs?salaryMax=1500'))).not.toContain(hidden);

    // deadlineBefore: only jobs with a deadline on or before the date; no-deadline jobs excluded
    const cutoff = new Date(Date.now() + 7 * 86_400_000).toISOString();
    expect(ids(await guest(`jobs?deadlineBefore=${encodeURIComponent(cutoff)}`))).toEqual([orange]);

    // a garbage value is ignored rather than erroring
    expect((await guest('jobs?deadlineBefore=not-a-date&salaryMax=abc')).status).toBe(200);
  });
});

describe('homes: reference, parking, currency', () => {
  it('filters on each, and price compares only inside the chosen currency', async () => {
    const owner = await withRole('own', 'PROPERTY_OWNER');
    expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
    const bzd = await publishHome(owner, { parkingSpaces: 1, currency: 'BZD', priceMinor: 25000000n });
    const usd = await publishHome(owner, { parkingSpaces: 3, currency: 'USD', priceMinor: 25000000n });

    const ref = (await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: bzd } })).reference;
    expect(ids(await guest(`properties?reference=${ref.toLowerCase()}`))).toEqual([bzd]); // exact, case-insensitive
    expect(ids(await guest(`properties?reference=${ref.slice(0, ref.length - 1)}`))).toEqual([]); // not a prefix match

    expect(ids(await guest('properties?parking=2'))).toEqual([usd]);
    expect(ids(await guest('properties?parking=1')).sort()).toEqual([bzd, usd].sort());

    expect(ids(await guest('properties?currency=USD'))).toEqual([usd]);
    // both are 250,000.00 in their own currency; a BZD range must not match the USD listing
    expect(ids(await guest('properties?currency=BZD&priceMin=200000&priceMax=300000'))).toEqual([bzd]);
    expect(ids(await guest('properties?currency=USD&priceMin=200000&priceMax=300000'))).toEqual([usd]);

    // an unknown currency is ignored, not an error
    expect((await guest('properties?currency=EUR')).status).toBe(200);
  });
});

describe('homes: malformed numeric query params are a 400, not a crash', () => {
  it('rejects non-numeric priceMin/priceMax/bedrooms/bathrooms with a usable message, and still filters on a valid value', async () => {
    const owner = await withRole('num', 'PROPERTY_OWNER');
    expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
    const twoBed = await publishHome(owner, { bedrooms: 2, bathrooms: 1 });
    const fourBed = await publishHome(owner, { bedrooms: 4, bathrooms: 3 });

    // a mistyped value: 400 with a message naming the field, never the 500 BigInt(NaN) used to throw
    for (const qs of ['priceMin=abc', 'priceMax=abc', 'bedrooms=abc', 'bathrooms=abc']) {
      const r = await guest(`properties?${qs}`);
      expect(r.status).toBe(400);
      expect(typeof r.body.message).toBe('string');
    }
    // a negative or fractional count is refused too, not silently floored
    expect((await guest('properties?bedrooms=-1')).status).toBe(400);
    expect((await guest('properties?bedrooms=2.5')).status).toBe(400);

    // and a valid value still filters (bedrooms is a "at least" threshold) — a rule that
    // rejected everything would also pass the loop above
    expect(ids(await guest('properties?bedrooms=3'))).toEqual([fourBed]);
    expect(ids(await guest('properties?bedrooms=2')).sort()).toEqual([fourBed, twoBed].sort());
  });
});

describe('homes: a price sort never ranks BZ$ against US$, and amenities ignore letter case', () => {
  it('groups a price sort by currency (BZD then USD) and hides nothing', async () => {
    const owner = await withRole('srt', 'PROPERTY_OWNER');
    expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
    const locality = `Sortville${uniq()}`;
    const home = (currency: 'BZD' | 'USD', priceMinor: bigint) => publishHome(owner, { locality, currency, priceMinor });
    // The cheap US$ listing is the trap: its raw number is below both BZ$ ones.
    const usdLow = await home('USD', 10000000n);
    const bzdLow = await home('BZD', 15000000n);
    const usdHigh = await home('USD', 20000000n);
    const bzdHigh = await home('BZD', 30000000n);

    expect(ids(await guest(`properties?locality=${locality}&sort=price_asc`))).toEqual([bzdLow, bzdHigh, usdLow, usdHigh]);
    expect(ids(await guest(`properties?locality=${locality}&sort=price_desc`))).toEqual([bzdHigh, bzdLow, usdHigh, usdLow]);
  });

  it('matches an amenity whatever its letter case, and only the whole name', async () => {
    const owner = await withRole('amn', 'PROPERTY_OWNER');
    expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
    const locality = `Poolville${uniq()}`;
    const pool = await publishHome(owner, { locality, amenities: { create: [{ name: 'Swimming Pool' }] } });
    const search = async (amenities: string) => ids(await guest(`properties?locality=${locality}&amenities=${encodeURIComponent(amenities)}`));

    expect(await search('swimming pool')).toEqual([pool]);
    expect(await search('SWIMMING POOL')).toEqual([pool]);
    expect(await search('Garden,swimming pool')).toEqual([pool]);
    // Still a whole-name match: no partials, and typed wildcard characters are not wildcards.
    expect(await search('swimming')).toEqual([]);
    expect(await search('%')).toEqual([]);
    expect(await search('swimming_pool')).toEqual([]);
  });
});

describe('homes: a listing can be priced in US$ (MDF-1608)', () => {
  it('keeps the currency through create, search, price history and a currency change, converting nothing', async () => {
    const owner = await withRole('usd', 'PROPERTY_OWNER');
    expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
    const locality = `Dollarville${uniq()}`;
    const c = await post(owner, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`,
      description: 'A wonderful family home with a garden and sea views, close to town.',
      priceMinor: 10000000, currency: 'USD', district: 'BELIZE', locality,
    });
    expect(c.status).toBe(201);
    expect(c.body.currency).toBe('USD');
    const id = c.body.id as string;
    await post(owner, `property-owner/listings/${id}/submit`);
    await post(admin, `admin/properties/${id}/moderate`, { action: 'APPROVE' });
    expect(ids(await guest(`properties?locality=${locality}&currency=USD`))).toEqual([id]);
    expect(ids(await guest(`properties?locality=${locality}&currency=BZD`))).toEqual([]);

    // Same number, other currency: a different price, recorded as such.
    const changed = await request(ctx.server).patch(`/api/property-owner/listings/${id}`).set('Cookie', owner).send({ currency: 'BZD' });
    expect(changed.status).toBe(200);
    expect(changed.body.currency).toBe('BZD');
    expect(changed.body.priceMinor).toBe(10000000);
    const history = await ctx.prisma.propertyPriceHistory.findMany({ where: { listingId: id }, orderBy: { createdAt: 'asc' } });
    expect(history.map((h) => [h.currency, h.priceMinor])).toEqual([['USD', 10000000n], ['BZD', 10000000n]]);

    const bad = await post(owner, 'property-owner/listings', { purpose: 'FOR_SALE', propertyType: 'HOUSE', title: 'Euro house', description: 'A wonderful family home with a garden and sea views.', priceMinor: 100, currency: 'EUR' });
    expect(bad.status).toBe(400);
  });
});
