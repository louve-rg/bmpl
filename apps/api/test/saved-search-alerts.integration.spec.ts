/**
 * Saved-search alerts: a new public listing that matches an alert-enabled saved search
 * creates ONE in-app notification for the search's owner and nobody else; listings that
 * were already published, searches with alerts off, other people's searches and
 * non-matching listings produce nothing; a second run never repeats an alert.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { SavedSearchAlertsService } from '../src/saved-searches/saved-search-alerts.service';

let ctx: TestContext;
let admin: string[];
let alerts: SavedSearchAlertsService;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object = {}) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);

async function login(email: string, pw: string) {
  const r = await request(ctx.server).post('/api/auth/login').send({ email, password: pw });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}
async function register(email: string) {
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(r.status).toBe(201);
  return { cookies: cookiesOf(r), id: (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id };
}
async function withRole(prefix: string, roleCode: 'EMPLOYER' | 'PROPERTY_OWNER') {
  const s = uniq();
  const { id } = await register(`${prefix}_${s}@ex.bz`);
  await ctx.prisma.userRole.create({ data: { userId: id, roleCode, status: 'APPROVED', approvedAt: new Date() } });
  return login(`${prefix}_${s}@ex.bz`, 'CustomerPass123');
}
async function publishJob(employer: string[], city: string) {
  const c = await post(employer, 'employer/jobs', { title: `Role ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
  expect(c.status).toBe(201);
  await post(employer, `employer/jobs/${c.body.id}/submit`);
  expect((await post(admin, `admin/jobs/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  await ctx.prisma.jobListing.update({ where: { id: c.body.id }, data: { city } });
  return c.body.id as string;
}
async function publishHome(owner: string[], locality: string) {
  const c = await post(owner, 'property-owner/listings', {
    purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`,
    description: 'A wonderful family home with a garden and sea views, close to town.',
    priceMinor: 25000000, district: 'BELIZE', locality,
  });
  expect(c.status).toBe(201);
  await post(owner, `property-owner/listings/${c.body.id}/submit`);
  expect((await post(admin, `admin/properties/${c.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');
  return c.body.id as string;
}
const inbox = (userId: string) => ctx.prisma.notificationRecipient.findMany({ where: { userId }, include: { notification: true } });

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
  alerts = ctx.app.get(SavedSearchAlertsService);
});
afterAll(async () => { await ctx.app.close(); });

describe('saved-search alerts', () => {
  it('alerts only the owner of an alert-enabled search, only for listings published after it, and never twice', async () => {
    const employer = await withRole('emp', 'EMPLOYER');
    expect((await put(employer, 'employer/profile', { companyName: `Acme ${uniq()}`, contactEmail: `hr${uniq()}@acme.bz` })).status).toBe(200);
    const owner = await withRole('own', 'PROPERTY_OWNER');
    expect((await put(owner, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);

    // Published BEFORE any alert exists: must never be alerted.
    await publishJob(employer, 'Dangriga');
    await wait(25);

    const a = await register(`a_${uniq()}@ex.bz`);
    const b = await register(`b_${uniq()}@ex.bz`);
    const c = await register(`c_${uniq()}@ex.bz`);
    const jobs = (u: { cookies: string[] }, filters: object, alertsEnabled: boolean) => post(u.cookies, 'saved-searches', { kind: 'JOBS', name: 'Dangriga jobs', filters, alertsEnabled });
    expect((await jobs(a, { city: 'Dangriga' }, true)).status).toBe(201);
    expect((await jobs(b, { city: 'Dangriga' }, false)).status).toBe(201); // same filters, alerts OFF
    expect((await jobs(c, { city: 'Punta Gorda' }, true)).status).toBe(201); // alerts ON, different city
    expect((await post(a.cookies, 'saved-searches', { kind: 'PROPERTIES', name: 'San Pedro homes', filters: { locality: 'San Pedro' }, alertsEnabled: true })).status).toBe(201);
    await wait(25);

    await alerts.runOnce();
    for (const u of [a, b, c]) expect(await inbox(u.id)).toHaveLength(0); // the old listing did not alert

    await wait(25);
    await publishJob(employer, 'Dangriga');
    await publishHome(owner, 'San Pedro');
    await publishHome(owner, 'Belize City'); // does not match A's homes search
    await wait(25);

    const first = await alerts.runOnce();
    expect(first.alerted).toBe(2);
    const mine = await inbox(a.id);
    expect(mine.map((r) => r.notification.event).sort()).toEqual(['SAVED_SEARCH_JOB_MATCH', 'SAVED_SEARCH_PROPERTY_MATCH']);
    expect(mine.every((r) => r.channel === 'IN_APP')).toBe(true);
    expect(mine.find((r) => r.notification.event === 'SAVED_SEARCH_PROPERTY_MATCH')?.notification.data).toMatchObject({ kind: 'PROPERTIES', count: 1 });
    expect(await inbox(b.id)).toHaveLength(0); // alerts off
    expect(await inbox(c.id)).toHaveLength(0); // different filters

    // The cursor advanced: a second run repeats nothing.
    expect((await alerts.runOnce()).alerted).toBe(0);
    expect(await inbox(a.id)).toHaveLength(2);

    // Switching alerts on later starts the clock then: B is not alerted for the listing already published.
    expect((await ctx.prisma.savedSearch.findFirstOrThrow({ where: { userId: b.id } })).lastAlertedAt).toBeNull();
    const bSearch = await ctx.prisma.savedSearch.findFirstOrThrow({ where: { userId: b.id } });
    expect((await request(ctx.server).patch(`/api/saved-searches/${bSearch.id}`).set('Cookie', b.cookies).send({ alertsEnabled: true })).status).toBe(200);
    await alerts.runOnce();
    expect(await inbox(b.id)).toHaveLength(0);
  });

  it('never alerts a user about their OWN job or listing, but still alerts others', async () => {
    const s = uniq();
    const empEmail = `ownemp_${s}@ex.bz`;
    const ownEmail = `ownprop_${s}@ex.bz`;
    const emp = await register(empEmail);
    const own = await register(ownEmail);
    for (const [u, roleCode] of [[emp, 'EMPLOYER'], [own, 'PROPERTY_OWNER']] as const) {
      await ctx.prisma.userRole.create({ data: { userId: u.id, roleCode, status: 'APPROVED', approvedAt: new Date() } });
    }
    const employer = await login(empEmail, 'CustomerPass123');
    const owner = await login(ownEmail, 'CustomerPass123');
    expect((await put(employer, 'employer/profile', { companyName: `Own ${uniq()}`, contactEmail: `hr${uniq()}@acme.bz` })).status).toBe(200);
    expect((await put(owner, 'property-owner/profile', { legalName: `Own ${uniq()}` })).status).toBe(200);
    const other = await register(`other_${uniq()}@ex.bz`);

    const save = (u: { cookies: string[] }, kind: string, filters: object) => post(u.cookies, 'saved-searches', { kind, name: 'mine', filters, alertsEnabled: true });
    expect((await save(emp, 'JOBS', { city: 'Orange Walk' })).status).toBe(201);
    expect((await save(own, 'PROPERTIES', { locality: 'Corozal' })).status).toBe(201);
    expect((await save(other, 'JOBS', { city: 'Orange Walk' })).status).toBe(201);
    expect((await save(other, 'PROPERTIES', { locality: 'Corozal' })).status).toBe(201);
    await wait(25);

    await publishJob(employer, 'Orange Walk');
    await publishHome(owner, 'Corozal');
    await wait(25);
    await alerts.runOnce();

    expect((await inbox(emp.id)).filter((r) => r.notification.event?.startsWith('SAVED_SEARCH'))).toHaveLength(0);
    expect((await inbox(own.id)).filter((r) => r.notification.event?.startsWith('SAVED_SEARCH'))).toHaveLength(0);
    expect((await inbox(other.id)).filter((r) => r.notification.event?.startsWith('SAVED_SEARCH')).map((r) => r.notification.event).sort()).toEqual(['SAVED_SEARCH_JOB_MATCH', 'SAVED_SEARCH_PROPERTY_MATCH']);
  });
});
