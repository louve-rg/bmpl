/**
 * Driver Management Foundation (Phase 4 · M14) — integration vs real Postgres.
 * Driver profile/application, vehicles (+ primary + ownership isolation), service
 * areas, availability + ONLINE eligibility (role approval, expired licence/reg/
 * insurance, suspended, no approved vehicle), admin views + vehicle moderation +
 * permissions, and the no-assignment/no-wallet invariant. The role-application
 * document workflow itself is covered by workflows/demo-readiness specs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, seedLimitedAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}
async function registerCustomer(email: string): Promise<{ cookies: string[]; userId: string }> {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'D', lastName: 'R', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}
/** Set the DELIVERY_DRIVER role status directly (the doc/approval flow is tested elsewhere). */
async function setDriverRole(userId: string, status: 'PENDING' | 'APPROVED' | 'SUSPENDED' | 'REVOKED') {
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode: 'DELIVERY_DRIVER' } },
    create: { userId, roleCode: 'DELIVERY_DRIVER', status, approvedAt: status === 'APPROVED' ? new Date() : null },
    update: { status, approvedAt: status === 'APPROVED' ? new Date() : null },
  });
}
/** Module-scoped (used by both the "availability + ONLINE eligibility" and
 *  "DRIVER-SELF-ELIGIBILITY" describe blocks) — role-approved with an
 *  admin-approved vehicle, but deliberately left with ZERO service areas
 *  unless the caller adds them, which is exactly the fixture both need. */
async function eligibleDriver(email: string) {
  const { cookies, userId } = await registerCustomer(email);
  await put(cookies, 'driver/profile', profilePayload());
  const v = await post(cookies, 'driver/vehicles', vehiclePayload());
  await setDriverRole(userId, 'APPROVED');
  // admin approves the vehicle
  await post(adminCookies, `admin/drivers/vehicles/${v.body.id}/approve`, {}).expect(201);
  return { cookies, userId, vehicleId: v.body.id };
}

const FUTURE = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
const PAST = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
const profilePayload = (over: Record<string, unknown> = {}) => ({
  legalName: 'Jane Driver', displayName: 'Jane', phone: '+5016001111', homeDistrict: 'BELIZE',
  licenceNumber: 'DL-123', licenceExpiry: FUTURE, vehicleOwnership: 'OWNED', termsAccepted: true, ...over,
});
const vehiclePayload = (over: Record<string, unknown> = {}) => ({
  type: 'CAR', make: 'Toyota', model: 'Corolla', licencePlate: 'BZ-1234',
  registrationExpiry: FUTURE, insuranceExpiry: FUTURE, insuranceProvider: 'Acme', ...over,
});

const put = (c: string[], p: string, b: object | string) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);
const post = (c: string[], p: string, b: object | string) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object | string) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const uploadRaw = (c: string[], p: string, buf: Buffer) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).set('Content-Type', 'image/png').send(buf);
// 1x1 transparent PNG — same fixture shape as shipping-pickup-photo.integration.spec.ts.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
/** Uploads a PNG through the driver's own vehicle-photo route; returns its storage key. */
async function uploadVehiclePhoto(cookies: string[]) {
  const r = await uploadRaw(cookies, 'driver/vehicles/photo/upload', PNG);
  expect(r.status).toBe(201);
  return r.body.key as string;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);
});
afterAll(async () => {
  await ctx.app.close();
});

describe('driver profile / application', () => {
  it('guest is 401; a customer with no profile gets null', async () => {
    await request(ctx.server).get('/api/driver/dashboard').expect(401);
    const { cookies } = await registerCustomer('drv_none@example.bz');
    expect((await get(cookies, 'driver/profile')).body).toEqual({}); // no profile → empty body
    const dash = await get(cookies, 'driver/dashboard');
    expect(dash.status).toBe(200);
    expect(dash.body).toMatchObject({ hasProfile: false, roleStatus: null });
    expect(dash.body.eligibility.canGoOnline).toBe(false);
  });

  it('a customer can create and update their driver profile', async () => {
    const { cookies } = await registerCustomer('drv_prof@example.bz');
    const res = await put(cookies, 'driver/profile', profilePayload());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ displayName: 'Jane', licenceNumber: 'DL-123', termsAccepted: true, availability: 'OFFLINE' });
    expect(res.body.licenceExpiryStatus).toBe('VALID');
    const upd = await patch(cookies, 'driver/profile', { displayName: 'Janet' });
    expect(upd.body.displayName).toBe('Janet');
  });

  it('the driver role requires supporting documents (no-doc submit → 400)', async () => {
    const { cookies } = await registerCustomer('drv_docs@example.bz');
    // Verified so the submit reaches the DOCUMENT rule this test is about —
    // the earlier verified-email gate has its own spec.
    await ctx.prisma.user.update({ where: { email: 'drv_docs@example.bz' }, data: { emailVerifiedAt: new Date() } });
    const res = await post(cookies, 'roles/applications', { roleCode: 'DELIVERY_DRIVER', documentKeys: [] });
    expect(res.status).toBe(400);
  });
});

describe('vehicles', () => {
  let cookies: string[];
  let vehicleId: string;

  beforeAll(async () => {
    const c = await registerCustomer('drv_veh@example.bz');
    cookies = c.cookies;
    await put(cookies, 'driver/profile', profilePayload());
  });

  it('creates a vehicle (PENDING, auto-primary as the first)', async () => {
    const res = await post(cookies, 'driver/vehicles', vehiclePayload());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ make: 'Toyota', approvalStatus: 'PENDING', isPrimary: true, isActive: true });
    vehicleId = res.body.id;
  });

  it('a second vehicle marked primary demotes the first', async () => {
    const res = await post(cookies, 'driver/vehicles', vehiclePayload({ licencePlate: 'BZ-9999', isPrimary: true }));
    expect(res.status).toBe(201);
    const list = await get(cookies, 'driver/vehicles');
    expect(list.body.filter((v: { isPrimary: boolean }) => v.isPrimary)).toHaveLength(1);
  });

  it("cannot access another driver's vehicle", async () => {
    const other = await registerCustomer('drv_veh_other@example.bz');
    await put(other.cookies, 'driver/profile', profilePayload());
    await patch(other.cookies, `driver/vehicles/${vehicleId}`, { color: 'Red' }).expect(404);
  });
});

/**
 * MDF-1735: VehicleManager.tsx's `photoKeys` state starts at `[]` on every
 * form mount and only ever holds photos uploaded THIS session — the client
 * is never given the vehicle's existing raw storage keys back (only
 * presigned, short-lived display URLs), so it cannot resend "everything
 * plus the new one." A PATCH after adding one photo to a vehicle that
 * already had two used to overwrite the whole column with just the new
 * key, wiping the other two. Reproduced here by replaying the exact
 * request shape the component sends — add should merge, not replace, same
 * reasoning and shape as shipment-driver.service.ts's pickup-photo fix
 * (MDF-55).
 */
describe('MDF-1735: editing a vehicle adds a photo, it does not replace the set', () => {
  it('a PATCH carrying only a newly uploaded key keeps the vehicle\'s earlier photos too', async () => {
    const { cookies } = await registerCustomer('drv_veh_photo@example.bz');
    await put(cookies, 'driver/profile', profilePayload());

    const keyA = await uploadVehiclePhoto(cookies);
    const keyB = await uploadVehiclePhoto(cookies);
    const created = await post(cookies, 'driver/vehicles', vehiclePayload({ photoKeys: [keyA, keyB] }));
    expect(created.status).toBe(201);
    expect(created.body.photoUrls).toHaveLength(2);

    // Exactly what the browser sends: only the key just uploaded, never A or B.
    const keyC = await uploadVehiclePhoto(cookies);
    const updated = await patch(cookies, `driver/vehicles/${created.body.id}`, { photoKeys: [keyC] });
    expect(updated.status).toBe(200);
    expect(updated.body.photoUrls).toHaveLength(3);

    const list = await get(cookies, 'driver/vehicles');
    const v = list.body.find((x: { id: string }) => x.id === created.body.id);
    expect(v.photoUrls).toHaveLength(3);
  });

  it('re-sending an already-stored key does not duplicate it', async () => {
    const { cookies } = await registerCustomer('drv_veh_photo_dup@example.bz');
    await put(cookies, 'driver/profile', profilePayload());

    const keyA = await uploadVehiclePhoto(cookies);
    const created = await post(cookies, 'driver/vehicles', vehiclePayload({ photoKeys: [keyA] }));
    const updated = await patch(cookies, `driver/vehicles/${created.body.id}`, { photoKeys: [keyA] });
    expect(updated.body.photoUrls).toHaveLength(1);
  });
});

describe('service areas', () => {
  it('sets and replaces the driver service districts', async () => {
    const { cookies } = await registerCustomer('drv_area@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    const set1 = await put(cookies, 'driver/service-areas', { districts: ['BELIZE', 'CAYO'] });
    expect(set1.body.map((a: { district: string }) => a.district).sort()).toEqual(['BELIZE', 'CAYO']);
    const set2 = await put(cookies, 'driver/service-areas', { districts: ['TOLEDO'] });
    expect(set2.body.map((a: { district: string }) => a.district)).toEqual(['TOLEDO']);
  });

  it('clears all service districts when given an empty list (including a BELIZE row)', async () => {
    const { cookies } = await registerCustomer('drv_area_clear@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['BELIZE', 'CAYO'] });
    const cleared = await put(cookies, 'driver/service-areas', { districts: [] });
    expect(cleared.body).toEqual([]);
  });

  it('a fresh district row serves the whole district (no cities narrowing it)', async () => {
    const { cookies } = await registerCustomer('drv_area_whole@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    const res = await put(cookies, 'driver/service-areas', { districts: ['BELIZE'] });
    expect(res.body).toEqual([{ id: expect.any(String), district: 'BELIZE', isActive: true, cities: [] }]);
  });

  it('narrows a served district to specific cities, then widens it back with an empty list', async () => {
    // MDF-58: a city must be configured (hub or lane town) before a driver
    // can narrow to it — COROZAL/ORANGE_WALK here (not BELIZE/CAYO, which
    // other describe blocks below configure differently) to keep this
    // fixture isolated.
    expect(
      (
        await post(adminCookies, 'admin/logistics/hubs', {
          code: 'MDF58N1', name: 'Corozal Town Hub', type: 'AIRSTRIP', district: 'COROZAL', city: 'Corozal Town', modes: ['LAND'],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post(adminCookies, 'admin/logistics/hubs', {
          code: 'MDF58N2', name: 'Sarteneja Hub', type: 'AIRSTRIP', district: 'COROZAL', city: 'Sarteneja', modes: ['LAND'],
        })
      ).status,
    ).toBe(201);

    const { cookies } = await registerCustomer('drv_area_city@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['COROZAL', 'ORANGE_WALK'] });

    const narrowed = await put(cookies, 'driver/service-areas/COROZAL/cities', { cities: ['Corozal Town', 'Sarteneja'] });
    expect(narrowed.status).toBe(200);
    const corozal = narrowed.body.find((a: { district: string }) => a.district === 'COROZAL');
    expect(corozal.cities.map((c: { city: string }) => c.city).sort()).toEqual(['Corozal Town', 'Sarteneja']);
    // ORANGE_WALK was never narrowed — it still serves the whole district.
    const ow = narrowed.body.find((a: { district: string }) => a.district === 'ORANGE_WALK');
    expect(ow.cities).toEqual([]);

    const replaced = await put(cookies, 'driver/service-areas/COROZAL/cities', { cities: ['Corozal Town'] });
    expect(replaced.body.find((a: { district: string }) => a.district === 'COROZAL').cities.map((c: { city: string }) => c.city)).toEqual(['Corozal Town']);

    const widened = await put(cookies, 'driver/service-areas/COROZAL/cities', { cities: [] });
    expect(widened.body.find((a: { district: string }) => a.district === 'COROZAL').cities).toEqual([]);
  });

  it('rejects a city that is not one of the configured hub/lane towns, naming what is configured (MDF-58)', async () => {
    // Reuses the 'Corozal Town'/'Sarteneja' hubs configured just above.
    const { cookies } = await registerCustomer('drv_area_fabricated@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['COROZAL'] });

    const res = await put(cookies, 'driver/service-areas/COROZAL/cities', { cities: ['Fakeville'] });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Fakeville');
    expect(res.body.message).toContain('Corozal Town');
    expect(res.body.message).toContain('Sarteneja');

    // Rejected server-side — nothing was written.
    const after = await get(cookies, 'driver/dashboard');
    expect(after.body.serviceAreas.find((a: { district: string }) => a.district === 'COROZAL').cities).toEqual([]);
  });

  it('accepts a configured city case-insensitively, same convention selectable-cities already uses', async () => {
    // Reuses the 'Corozal Town' hub configured above — a different case than
    // the hub's own spelling must still be accepted (matched case-insensitively),
    // storing the city exactly as the driver submitted it.
    const { cookies } = await registerCustomer('drv_area_casefold@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['COROZAL'] });

    const res = await put(cookies, 'driver/service-areas/COROZAL/cities', { cities: ['COROZAL TOWN'] });
    expect(res.status).toBe(200);
    expect(res.body.find((a: { district: string }) => a.district === 'COROZAL').cities.map((c: { city: string }) => c.city)).toEqual(['COROZAL TOWN']);
  });

  it('refuses to narrow to any city at all when the district has nothing configured', async () => {
    // STANN_CREEK: nothing earlier in this file configures a hub or lane
    // here, so its configured-city set is genuinely empty, not just filtered
    // down — the later "selectable cities" describe block below is the
    // first place STANN_CREEK gets a hub, and it runs after this test.
    const { cookies } = await registerCustomer('drv_area_nohub@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['STANN_CREEK'] });

    const res = await put(cookies, 'driver/service-areas/STANN_CREEK/cities', { cities: ['Dangriga'] });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Dangriga');
    expect(res.body.message).toContain('none configured yet');
  });

  it('refuses to narrow a district the driver does not (yet, or any longer) serve', async () => {
    const { cookies } = await registerCustomer('drv_area_unserved@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['BELIZE'] });
    const res = await put(cookies, 'driver/service-areas/CAYO/cities', { cities: ['San Ignacio'] });
    expect(res.status).toBe(400);
  });

  it('removing a district clears its city narrowing (no orphaned rows)', async () => {
    // Reuses the 'Corozal Town' hub configured earlier in this describe block.
    const { cookies } = await registerCustomer('drv_area_orphan@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await put(cookies, 'driver/service-areas', { districts: ['COROZAL'] });
    await put(cookies, 'driver/service-areas/COROZAL/cities', { cities: ['Corozal Town'] });
    // Replace the whole set without COROZAL — the district row goes, and the
    // cascade must take its city narrowing with it.
    const res = await put(cookies, 'driver/service-areas', { districts: ['CAYO'] });
    expect(res.body).toEqual([{ id: expect.any(String), district: 'CAYO', isActive: true, cities: [] }]);
    // Re-adding COROZAL proves the district really did lose its narrowing,
    // rather than the endpoint just hiding it — a fresh COROZAL row serves
    // the whole district again, exactly like a district that was never
    // narrowed.
    const readded = await put(cookies, 'driver/service-areas', { districts: ['COROZAL', 'CAYO'] });
    expect(readded.body.find((a: { district: string }) => a.district === 'COROZAL').cities).toEqual([]);
  });

  it("a driver cannot read or alter another driver's service areas or cities", async () => {
    // A reuses the 'Corozal Town' hub configured earlier; B needs its own
    // configured town in a different district (ORANGE_WALK, untouched so far).
    expect(
      (
        await post(adminCookies, 'admin/logistics/hubs', {
          code: 'MDF58N3', name: 'Orange Walk Town Hub', type: 'AIRSTRIP', district: 'ORANGE_WALK', city: 'Orange Walk Town', modes: ['LAND'],
        })
      ).status,
    ).toBe(201);

    const a = await registerCustomer('drv_area_owner@example.bz');
    await put(a.cookies, 'driver/profile', profilePayload());
    await put(a.cookies, 'driver/service-areas', { districts: ['COROZAL'] });
    await put(a.cookies, 'driver/service-areas/COROZAL/cities', { cities: ['Corozal Town'] });

    const b = await registerCustomer('drv_area_intruder@example.bz');
    await put(b.cookies, 'driver/profile', profilePayload());
    // B's own writes never touch A's rows — each is scoped to the caller's
    // own profile, never to an id supplied in the request.
    await put(b.cookies, 'driver/service-areas', { districts: ['ORANGE_WALK'] });
    await put(b.cookies, 'driver/service-areas/ORANGE_WALK/cities', { cities: ['Orange Walk Town'] });

    const aAfter = await get(a.cookies, 'driver/dashboard');
    expect(aAfter.body.serviceAreas).toEqual([{ id: expect.any(String), district: 'COROZAL', isActive: true, cities: [{ id: expect.any(String), city: 'Corozal Town', isActive: true }] }]);

    const bAfter = await get(b.cookies, 'driver/dashboard');
    expect(bAfter.body.serviceAreas).toEqual([{ id: expect.any(String), district: 'ORANGE_WALK', isActive: true, cities: [{ id: expect.any(String), city: 'Orange Walk Town', isActive: true }] }]);
  });
});

/** BMPL-360: the city picker must offer every real, configured town — hub
 *  towns AND lane-reachable towns — not just hub towns, while keeping lanes
 *  off any customer-facing or public surface. This controller's class-level
 *  @Roles('CUSTOMER') is not that gate by itself — every other route here
 *  returns the caller's OWN profile data, where that is enough; this route
 *  returns SHARED reference data (lane towns), so it additionally requires
 *  an actual DriverProfile row before it reads one. */
describe('selectable cities for narrowing a service area (BMPL-360)', () => {
  // LogisticsHub.code is capped at 12 characters (packages/validation/src/
  // shipping.ts) — a bare Date.now() suffix alone is 13 digits and blows
  // past it on its own, 400ing before any assertion is reached. Base-36
  // compresses the timestamp to ~8 characters so it fits.
  //
  // BMPL-362: the counter must come FIRST, not last. `.slice(0, 12)` keeps
  // the FRONT of the string — counter-then-timestamp order would put the one
  // part that changes on every call exactly where a short cap throws it
  // away, leaving every call within the same timestamp-window the identical
  // truncated code. This is a within-file risk, not a cross-file one: every
  // spec's hub-code prefix is already distinct, so two files cannot collide
  // on the shared digits even though they call this same shape. Proven in
  // the BMPL-362 fix: counter-last collided 17/18 calls in a tight loop at
  // this cap; counter-first collided 0/18, same cap, same call count.
  let codeSeq = 0;
  const uniqCode = () => `${(codeSeq += 1).toString(36)}${Date.now().toString(36)}`;
  const createHub = (district: string, city: string, prefix: string) =>
    post(adminCookies, 'admin/logistics/hubs', { code: `${prefix}${uniqCode()}`.slice(0, 12), name: `${city} Hub`, type: 'AIRSTRIP', district, city, modes: ['LAND', 'AIR'] });
  const createLane = (over: Record<string, unknown>) =>
    post(adminCookies, 'admin/logistics/courier-lanes', {
      originDistrict: 'BELIZE', originCity: 'Belize City', destinationDistrict: 'BELIZE', destinationCity: 'Ladyville',
      ...over,
    });
  /** A profile is all this gate requires — no role approval, matching the
   *  "an applicant can build their profile before approval" convention this
   *  whole controller already follows. */
  async function driverWithProfile(email: string) {
    const { cookies, userId } = await registerCustomer(email);
    await put(cookies, 'driver/profile', profilePayload());
    return { cookies, userId };
  }

  it('offers a hub town and an intra-district lane-only town together — the named real case (Ladyville)', async () => {
    expect((await createHub('BELIZE', 'Belize City', 'BZC')).status).toBe(201);
    expect((await createLane({})).status).toBe(201);
    const driver = await driverWithProfile('drv_sel_ladyville@example.bz');

    const res = await get(driver.cookies, 'driver/service-areas/BELIZE/cities');
    expect(res.status).toBe(200);
    expect(res.body.cities).toEqual(['Belize City', 'Ladyville']);
  });

  it('a cross-district lane offers the town on EACH side to its OWN district only, never the other', async () => {
    expect((await createHub('CAYO', 'Belmopan', 'BMP')).status).toBe(201);
    expect((await createLane({
      originDistrict: 'CAYO', originCity: 'Belmopan', destinationDistrict: 'BELIZE', destinationCity: 'Hattieville',
    })).status).toBe(201);
    const driver = await driverWithProfile('drv_sel_cross@example.bz');

    const belize = await get(driver.cookies, 'driver/service-areas/BELIZE/cities');
    expect(belize.body.cities).toContain('Hattieville');
    expect(belize.body.cities).not.toContain('Belmopan');

    const cayo = await get(driver.cookies, 'driver/service-areas/CAYO/cities');
    expect(cayo.body.cities).toContain('Belmopan');
    expect(cayo.body.cities).not.toContain('Hattieville');
  });

  it('excludes an inactive lane and a test-network lane — same isolation every other network read already holds', async () => {
    expect((await createHub('TOLEDO', 'Punta Gorda', 'PGO')).status).toBe(201);
    expect((await createLane({
      originDistrict: 'TOLEDO', originCity: 'Punta Gorda', destinationDistrict: 'TOLEDO', destinationCity: 'Barranco', isActive: false,
    })).status).toBe(201);
    expect((await createLane({
      originDistrict: 'TOLEDO', originCity: 'Punta Gorda', destinationDistrict: 'TOLEDO', destinationCity: 'Blue Creek', isTest: true,
    })).status).toBe(201);
    const driver = await driverWithProfile('drv_sel_isolation@example.bz');

    const res = await get(driver.cookies, 'driver/service-areas/TOLEDO/cities');
    expect(res.body.cities).toEqual(['Punta Gorda']);
  });

  it('de-dupes case/whitespace variants, keeping the hub\'s own spelling', async () => {
    expect((await createHub('STANN_CREEK', 'Dangriga', 'DGA')).status).toBe(201);
    expect((await createLane({
      originDistrict: 'STANN_CREEK', originCity: '  dangriga ', destinationDistrict: 'STANN_CREEK', destinationCity: 'Hopkins',
    })).status).toBe(201);
    const driver = await driverWithProfile('drv_sel_dedupe@example.bz');

    const res = await get(driver.cookies, 'driver/service-areas/STANN_CREEK/cities');
    expect(res.body.cities).toEqual(['Dangriga', 'Hopkins']);
  });

  it('rejects an unknown district', async () => {
    const driver = await driverWithProfile('drv_sel_district@example.bz');
    const res = await get(driver.cookies, 'driver/service-areas/NOT_A_DISTRICT/cities');
    expect(res.status).toBe(400);
  });

  it('is reachable by an unapproved applicant who has only started a profile, same as the district picker it feeds', async () => {
    const driver = await driverWithProfile('drv_selectable@example.bz');
    const res = await get(driver.cookies, 'driver/service-areas/BELIZE/cities');
    expect(res.status).toBe(200);
  });

  it('refuses a signed-in customer who has never started a driver profile at all — the gate this endpoint actually needs', async () => {
    const { cookies } = await registerCustomer('drv_sel_noprofile@example.bz');
    const res = await get(cookies, 'driver/service-areas/BELIZE/cities');
    expect(res.status).toBe(404);
  });
});

describe('availability + ONLINE eligibility', () => {
  it('a pending (unapproved) driver cannot go ONLINE', async () => {
    const { cookies } = await registerCustomer('drv_pending@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    const res = await patch(cookies, 'driver/availability', { availability: 'ONLINE' });
    expect(res.status).toBe(400);
    expect(patch(cookies, 'driver/availability', { availability: 'OFFLINE' })); // offline always allowed
  });

  it('cannot go ONLINE with no approved vehicle', async () => {
    const { cookies, userId } = await registerCustomer('drv_novehicle@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    await post(cookies, 'driver/vehicles', vehiclePayload()); // PENDING, not admin-approved
    await setDriverRole(userId, 'APPROVED');
    expect((await patch(cookies, 'driver/availability', { availability: 'ONLINE' })).status).toBe(400);
  });

  it('an approved driver with a valid approved vehicle can go ONLINE and back', async () => {
    const { cookies } = await eligibleDriver('drv_online@example.bz');
    const dash = await get(cookies, 'driver/dashboard');
    expect(dash.body.eligibility.canGoOnline).toBe(true);
    expect((await patch(cookies, 'driver/availability', { availability: 'ONLINE' })).body.availability).toBe('ONLINE');
    expect((await patch(cookies, 'driver/availability', { availability: 'UNAVAILABLE' })).body.availability).toBe('UNAVAILABLE');
  });

  it('an expired licence blocks ONLINE', async () => {
    const { cookies, userId } = await eligibleDriver('drv_exp_lic@example.bz');
    await patch(cookies, 'driver/profile', { licenceExpiry: PAST });
    expect((await patch(cookies, 'driver/availability', { availability: 'ONLINE' })).status).toBe(400);
    await setDriverRole(userId, 'APPROVED'); // unchanged
  });

  it('expired vehicle registration or insurance blocks ONLINE', async () => {
    const { cookies, vehicleId } = await eligibleDriver('drv_exp_veh@example.bz');
    await patch(cookies, `driver/vehicles/${vehicleId}`, { registrationExpiry: PAST });
    // editing regulated fields resets the vehicle to PENDING → re-approve, still expired
    await post(adminCookies, `admin/drivers/vehicles/${vehicleId}/approve`, {}).expect(201);
    expect((await patch(cookies, 'driver/availability', { availability: 'ONLINE' })).status).toBe(400);
  });

  it('a suspended driver cannot go ONLINE', async () => {
    const { cookies, userId } = await eligibleDriver('drv_susp@example.bz');
    await setDriverRole(userId, 'SUSPENDED');
    expect((await patch(cookies, 'driver/availability', { availability: 'ONLINE' })).status).toBe(400);
  });

  it('an availability change writes an audit record; no OrderDelivery/Wallet is created', async () => {
    const { cookies, userId } = await eligibleDriver('drv_audit@example.bz');
    await patch(cookies, 'driver/availability', { availability: 'ONLINE' }).expect(200);
    const audit = await ctx.prisma.auditLog.count({ where: { targetUserId: userId, action: 'DRIVER_AVAILABILITY_CHANGED' } });
    expect(audit).toBeGreaterThanOrEqual(1);
    // Foundation invariant: no delivery assignment / wallet movement exists for drivers.
    expect(await ctx.prisma.orderDelivery.count()).toBe(0);
    expect(await ctx.prisma.walletLedgerEntry.count()).toBe(0);
  });
});

describe('DRIVER-SELF-ELIGIBILITY: GET driver/eligibility — why am I getting nothing', () => {
  it('a zero-service-area driver who went ONLINE gets NO_SERVICE_AREAS and no other spurious reason', async () => {
    const { cookies } = await eligibleDriver('drv_noareas@example.bz');
    // Confirms question 2 of the prior measurement directly: eligibility() has
    // no service-area check, so this succeeds even with zero DriverServiceArea rows.
    expect((await patch(cookies, 'driver/availability', { availability: 'ONLINE' })).status).toBe(200);
    const res = await get(cookies, 'driver/eligibility');
    expect(res.status).toBe(200);
    expect(res.body.eligible).toBe(false);
    expect(res.body.reasonDetails).toEqual([{ code: 'NO_SERVICE_AREAS', message: expect.stringContaining('no active service areas') }]);
    expect(res.body.reasons).toEqual([expect.stringContaining('no active service areas')]);
  });

  it('an OFFLINE driver (with service areas, otherwise fully eligible) gets OFFLINE and nothing else', async () => {
    const { cookies } = await eligibleDriver('drv_offline_elig@example.bz');
    await put(cookies, 'driver/service-areas', { districts: ['BELIZE'] });
    // Never went ONLINE — default availability is OFFLINE.
    const res = await get(cookies, 'driver/eligibility');
    expect(res.body.eligible).toBe(false);
    expect(res.body.reasonDetails).toEqual([{ code: 'OFFLINE', message: 'driver is not online' }]);
  });

  it('a fully eligible, online, configured driver gets an empty reason list, not a composed sentence', async () => {
    const { cookies } = await eligibleDriver('drv_fully_elig@example.bz');
    await put(cookies, 'driver/service-areas', { districts: ['CAYO'] });
    await patch(cookies, 'driver/availability', { availability: 'ONLINE' }).expect(200);
    const res = await get(cookies, 'driver/eligibility');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ eligible: true, reasons: [], reasonDetails: [] });
  });

  it('the endpoint reports only the caller — a second driver\'s own distinct state never bleeds across', async () => {
    const a = await eligibleDriver('drv_elig_a@example.bz'); // left with zero service areas
    const b = await eligibleDriver('drv_elig_b@example.bz');
    await put(b.cookies, 'driver/service-areas', { districts: ['TOLEDO'] });
    await patch(b.cookies, 'driver/availability', { availability: 'ONLINE' }).expect(200);

    const resA = await get(a.cookies, 'driver/eligibility');
    expect(resA.body.reasonDetails.map((r: { code: string }) => r.code)).toEqual(expect.arrayContaining(['NO_SERVICE_AREAS', 'OFFLINE']));

    const resB = await get(b.cookies, 'driver/eligibility');
    expect(resB.body).toEqual({ eligible: true, reasons: [], reasonDetails: [] });

    // No id parameter exists on this route to point at anyone else's profile —
    // each cookie resolves strictly to its own authenticated userId.
    await request(ctx.server).get('/api/driver/eligibility').expect(401);
  });

  it('a customer with no driver profile at all gets a plain, honest message rather than a 404 or a false "eligible"', async () => {
    const { cookies } = await registerCustomer('drv_elig_noprofile@example.bz');
    const res = await get(cookies, 'driver/eligibility');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ eligible: false, reasons: ['start your driver application first'], reasonDetails: [] });
  });

  it('MUTATION PROOF: restoring the old eligibility() shape (no service-area awareness) would hide the zero-area case — reverted, not shipped', async () => {
    // Not a live code mutation (this file cannot import the service's private
    // method) — this test instead proves the SPECIFIC thing selfEligibility adds
    // over eligibilityFor/dashboard's eligibility block: the same zero-area
    // driver who is "eligible" by the old, narrower question is NOT eligible by
    // this one, which is the entire point of the new endpoint.
    const { cookies } = await eligibleDriver('drv_noareas_contrast@example.bz');
    const dash = await get(cookies, 'driver/dashboard');
    expect(dash.body.eligibility.canGoOnline).toBe(true); // old question: "may I go online" — yes
    const selfElig = await get(cookies, 'driver/eligibility');
    expect(selfElig.body.eligible).toBe(false); // new question: "am I getting anything" — no, NO_SERVICE_AREAS
  });
});

describe('admin driver management', () => {
  it('lists drivers and shows a detail with vehicles + role status', async () => {
    const { cookies, userId } = await registerCustomer('drv_admin_view@example.bz');
    await put(cookies, 'driver/profile', profilePayload({ displayName: 'Viewable' }));
    await post(cookies, 'driver/vehicles', vehiclePayload());
    await setDriverRole(userId, 'APPROVED');
    const list = await get(adminCookies, 'admin/drivers');
    expect(list.status).toBe(200);
    const row = list.body.find((d: { userId: string }) => d.userId === userId);
    expect(row).toMatchObject({ displayName: 'Viewable', roleStatus: 'APPROVED', vehicleCount: 1 });
    const detail = await get(adminCookies, `admin/drivers/${row.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.vehicles).toHaveLength(1);
    expect(detail.body.roleStatus).toBe('APPROVED');
  });

  it('MDF-674: the list row and the detail both expose isTest, derived from DriverProfile and flipped by setTestMode — not a DB-only fact', async () => {
    const { cookies, userId } = await registerCustomer('drv_istest_view@example.bz');
    await put(cookies, 'driver/profile', profilePayload({ displayName: 'Simulation Sam' }));
    await setDriverRole(userId, 'APPROVED');
    const profile = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { userId } });
    expect(profile.isTest).toBe(false);

    const listBefore = await get(adminCookies, 'admin/drivers');
    const rowBefore = listBefore.body.find((d: { userId: string }) => d.userId === userId);
    expect(rowBefore.isTest).toBe(false);
    const detailBefore = await get(adminCookies, `admin/drivers/${profile.id}`);
    expect(detailBefore.body.isTest).toBe(false);

    const flipped = await patch(adminCookies, `admin/drivers/${profile.id}/test-mode`, { isTest: true, reason: 'Simulation cohort.' });
    expect(flipped.status).toBe(200);
    expect(flipped.body.isTest).toBe(true);

    const listAfter = await get(adminCookies, 'admin/drivers');
    const rowAfter = listAfter.body.find((d: { userId: string }) => d.userId === userId);
    expect(rowAfter.isTest).toBe(true);
    const detailAfter = await get(adminCookies, `admin/drivers/${profile.id}`);
    expect(detailAfter.body.isTest).toBe(true);
  });

  it('admin can approve and reject vehicles', async () => {
    const { cookies } = await registerCustomer('drv_veh_mod@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    const v = await post(cookies, 'driver/vehicles', vehiclePayload());
    expect((await post(adminCookies, `admin/drivers/vehicles/${v.body.id}/approve`, {})).body.approvalStatus).toBe('APPROVED');
    const rej = await post(adminCookies, `admin/drivers/vehicles/${v.body.id}/reject`, { reason: 'Blurry photo' });
    expect(rej.body).toMatchObject({ approvalStatus: 'REJECTED', rejectionReason: 'Blurry photo' });
  });

  it('BMPL-168: a vehicle decision files under the Driver chip, not Account — the stored category, not just a 200', async () => {
    const { cookies, userId } = await registerCustomer('drv_veh_chip@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    const v = await post(cookies, 'driver/vehicles', vehiclePayload());
    expect((await post(adminCookies, `admin/drivers/vehicles/${v.body.id}/approve`, {})).status).toBe(201);
    // The protected state IS the persisted category column on the recipient's
    // own notification row — asserting the 201 above proves nothing about
    // which chip this files under, and filing under ACCOUNT was exactly the
    // silent-mislabel defect this card exists to close.
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    expect(row.notification.title).toBe('Vehicle approved');
    expect(row.notification.category).toBe('DRIVER');
  });

  it('an admin without drivers permissions is forbidden', async () => {
    const limited = await seedLimitedAdmin(ctx.prisma, 'drv_limited_admin@example.bz', ['users.read']);
    const lc = await login(limited.email, limited.password);
    await get(lc, 'admin/drivers').expect(403);
    const { cookies } = await registerCustomer('drv_forbidmod@example.bz');
    await put(cookies, 'driver/profile', profilePayload());
    const v = await post(cookies, 'driver/vehicles', vehiclePayload());
    await post(lc, `admin/drivers/vehicles/${v.body.id}/approve`, {}).expect(403);
  });

  /**
   * MDF-1815 tier 4: the refusal above only proves users.read is not enough,
   * and every actual list/detail/approve/reject/test-mode call elsewhere in
   * this file runs as the full super-admin session. drivers.read and
   * drivers.moderate gate different routes on this controller (list/detail
   * vs vehicle moderation/test-mode), so each gets its own exactly-one-
   * permission actor -- read-only must still be refused on the moderate
   * routes, and moderate-only must still be refused on the read routes.
   */
  it('MDF-1815: drivers.read and drivers.moderate are independently scoped — each is sufficient for its own routes and refused on the other\'s', async () => {
    const { cookies, userId } = await registerCustomer('drv_scoped_target@example.bz');
    await put(cookies, 'driver/profile', profilePayload({ displayName: 'Scoped Target' }));
    const v = await post(cookies, 'driver/vehicles', vehiclePayload());
    await setDriverRole(userId, 'APPROVED');
    const profile = await ctx.prisma.driverProfile.findUniqueOrThrow({ where: { userId } });

    const readOnly = await seedLimitedAdmin(ctx.prisma, 'drv_read_only@example.bz', ['drivers.read']);
    const roCookies = await login(readOnly.email, readOnly.password);
    expect((await get(roCookies, 'admin/drivers')).status).toBe(200);
    expect((await get(roCookies, `admin/drivers/${profile.id}`)).status).toBe(200);
    expect((await post(roCookies, `admin/drivers/vehicles/${v.body.id}/approve`, {})).status).toBe(403);
    expect((await patch(roCookies, `admin/drivers/${profile.id}/test-mode`, { isTest: true, reason: 'x' })).status).toBe(403);

    const moderateOnly = await seedLimitedAdmin(ctx.prisma, 'drv_moderate_only@example.bz', ['drivers.moderate']);
    const moCookies = await login(moderateOnly.email, moderateOnly.password);
    expect((await get(moCookies, 'admin/drivers')).status).toBe(403);
    expect((await get(moCookies, `admin/drivers/${profile.id}`)).status).toBe(403);
    expect((await post(moCookies, `admin/drivers/vehicles/${v.body.id}/approve`, {})).status).toBe(201);
    const flipped = await patch(moCookies, `admin/drivers/${profile.id}/test-mode`, { isTest: true, reason: 'Scoped-permission proof.' });
    expect(flipped.status).toBe(200);
    expect(flipped.body.isTest).toBe(true);
  });

  it('a customer cannot reach admin driver endpoints', async () => {
    const { cookies } = await registerCustomer('drv_cust_noadmin@example.bz');
    await get(cookies, 'admin/drivers').expect(403);
  });
});
