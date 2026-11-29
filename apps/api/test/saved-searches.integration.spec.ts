/**
 * Saved searches for jobs and homes: create / list / update / delete, per-kind filter
 * whitelist, per-account isolation (a foreign id reads as not found, never leaks or
 * mutates), the per-kind cap, and guest denial.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';
import { MAX_SAVED_SEARCHES_PER_KIND } from '../src/saved-searches/saved-searches.service';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const del = (c: string[], p: string) => request(ctx.server).delete(`/api/${p}`).set('Cookie', c);

async function user() {
  const email = `ss_${uniq()}@ex.bz`;
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(r.status).toBe(201);
  return cookiesOf(r);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});
afterAll(async () => { await ctx.app.close(); });

describe('saved searches', () => {
  it('creates, lists (optionally by kind), updates and deletes, for both kinds', async () => {
    const me = await user();
    const job = await post(me, 'saved-searches', { kind: 'JOBS', name: 'Orange Walk dev jobs', filters: { q: 'developer', city: 'Orange Walk', salaryMax: 5000, remote: true } });
    expect(job.status).toBe(201);
    expect(job.body).toMatchObject({ kind: 'JOBS', name: 'Orange Walk dev jobs', alertsEnabled: false, filters: { q: 'developer', city: 'Orange Walk', salaryMax: 5000, remote: true } });
    const home = await post(me, 'saved-searches', { kind: 'PROPERTIES', name: 'Belize homes', filters: { purpose: 'FOR_SALE', parking: 2, currency: 'USD' }, alertsEnabled: true });
    expect(home.status).toBe(201);
    expect(home.body.alertsEnabled).toBe(true);

    expect((await get(me, 'saved-searches')).body).toHaveLength(2);
    expect((await get(me, 'saved-searches?kind=JOBS')).body.map((s: { id: string }) => s.id)).toEqual([job.body.id]);
    expect((await get(me, 'saved-searches?kind=NOPE')).status).toBe(400);

    const up = await patch(me, `saved-searches/${job.body.id}`, { name: 'Renamed', alertsEnabled: true, filters: { q: 'nurse' } });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ name: 'Renamed', alertsEnabled: true, filters: { q: 'nurse' } });

    expect((await del(me, `saved-searches/${job.body.id}`)).status).toBe(200);
    expect((await get(me, 'saved-searches')).body).toHaveLength(1);
  });

  it('rejects unknown filter keys, wrong-kind keys, empty names and empty updates', async () => {
    const me = await user();
    expect((await post(me, 'saved-searches', { kind: 'JOBS', name: 'x', filters: { bedrooms: 3 } })).status).toBe(400); // a homes key on a jobs search
    expect((await post(me, 'saved-searches', { kind: 'PROPERTIES', name: 'x', filters: { salaryMax: 3 } })).status).toBe(400);
    expect((await post(me, 'saved-searches', { kind: 'JOBS', name: 'x', filters: { page: 2 } })).status).toBe(400);
    expect((await post(me, 'saved-searches', { kind: 'JOBS', name: '   ', filters: {} })).status).toBe(400);
    expect((await post(me, 'saved-searches', { kind: 'OTHER', name: 'x', filters: {} })).status).toBe(400);
    const ok = await post(me, 'saved-searches', { kind: 'JOBS', name: 'ok', filters: { q: 'a' } });
    expect((await patch(me, `saved-searches/${ok.body.id}`, {})).status).toBe(400);
    expect((await patch(me, `saved-searches/${ok.body.id}`, { filters: { bedrooms: 3 } })).status).toBe(400); // wrong keys for its kind
    expect((await get(me, 'saved-searches')).body[0].filters).toEqual({ q: 'a' });
  });

  it("isolates accounts: another user's search is invisible and cannot be changed or deleted", async () => {
    const a = await user();
    const b = await user();
    const mine = await post(a, 'saved-searches', { kind: 'JOBS', name: 'private', filters: { q: 'secret' } });
    expect((await get(b, 'saved-searches')).body).toEqual([]);
    expect((await patch(b, `saved-searches/${mine.body.id}`, { name: 'hijack' })).status).toBe(404);
    expect((await del(b, `saved-searches/${mine.body.id}`)).status).toBe(404);
    const still = (await get(a, 'saved-searches')).body;
    expect(still).toHaveLength(1);
    expect(still[0]).toMatchObject({ name: 'private', filters: { q: 'secret' } });
  });

  it('caps saved searches per kind, and a guest is refused', async () => {
    const me = await user();
    for (let i = 0; i < MAX_SAVED_SEARCHES_PER_KIND; i += 1) {
      expect((await post(me, 'saved-searches', { kind: 'JOBS', name: `s${i}`, filters: { q: `q${i}` } })).status).toBe(201);
    }
    expect((await post(me, 'saved-searches', { kind: 'JOBS', name: 'one too many', filters: {} })).status).toBe(400);
    expect((await post(me, 'saved-searches', { kind: 'PROPERTIES', name: 'other kind is separate', filters: {} })).status).toBe(201);
    expect((await request(ctx.server).get('/api/saved-searches')).status).toBe(401);
    expect((await request(ctx.server).post('/api/saved-searches').send({ kind: 'JOBS', name: 'x', filters: {} })).status).toBe(401);
  });
});
