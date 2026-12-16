/**
 * MDF-1826 (Meredith's MDF-1822 sweep, C2): completeTrip
 * (passenger-operations.service.ts:670) read trip.status OUTSIDE the
 * transaction (:677), then, inside it, wrote passengerDriverProfile's
 * completedTrips with an unconditional `increment: 1` and an unconditional
 * PASSENGER_TRIP_COMPLETED audit row — no claim on the trip row itself. Two
 * concurrent completeTrip calls on the SAME trip (a driver double-tapping
 * "Complete trip", or a flaky client retrying) both read IN_PROGRESS before
 * either commits, and both ran the increment and the audit write.
 *
 * completedTrips is confirmed display-only (grepped apps/api/src and
 * apps/web/apps/admin: the only readers are PassengerDriverService's own
 * profile serializer and the admin passenger-driver detail page's "Completed
 * trips" row — no ranking, no dispatch/assignment eligibility, no surface a
 * driver benefits from) — so this is a stats-accuracy defect, not a fairness
 * one. Fixed with the same updateMany+count CAS shape as MDF-1821/MDF-1823/
 * MDF-1824, claiming the trip row before the increment.
 *
 * FIXTURE WARNING (the same trap MDF-1821/MDF-1823/MDF-1824 named): the
 * trip's own status ends IN_PROGRESS -> COMPLETED whether the race was
 * closed or not — a status assertion on the trip proves nothing. Asserted
 * on the COUNT of completedTrips and of PASSENGER_TRIP_COMPLETED audit rows
 * for this trip instead.
 *
 * completeTrip's OWN pre-transaction guard (`trip.status !== 'IN_PROGRESS'`,
 * unrelated to this fix and not touched by it) reads outside any
 * transaction, so under genuine concurrency a straggler call can legitimately
 * see the trip already COMPLETED and 400 there before ever reaching the CAS
 * — how many of N concurrent calls land inside the transaction varies with
 * real timing, same as the DB-level overlap raceWithRequiredOverlap itself
 * already warns is not reproducible on demand. Retries the WHOLE trial with
 * FRESH fixtures (same pattern as passenger-confirm-cancel-race's
 * raceTrialWithOverlapRetry) until at least two calls provably raced inside
 * the transaction, rather than asserting a specific split that this run's
 * timing may not reproduce.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, raceWithRequiredOverlap, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const TOMORROW = () => new Date(Date.now() + 24 * 3600 * 1000);

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const put = (c: string[], p: string, b: object) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'P', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function approveRole(userId: string, roleCode: 'PASSENGER_DRIVER' | 'PASSENGER_PROVIDER') {
  await ctx.prisma.userRole.upsert({
    where: { userId_roleCode: { userId, roleCode } },
    create: { userId, roleCode, status: 'APPROVED', approvedAt: new Date() },
    update: { status: 'APPROVED', approvedAt: new Date() },
  });
}

async function makeProvider(businessName: string) {
  const u = await registerUser(`pxc_op_${uniq()}@example.com`);
  await approveRole(u.userId, 'PASSENGER_PROVIDER');
  const prof = await put(u.cookies, 'passenger/provider/profile', { businessName, contactEmail: 'ops@example.com' });
  expect(prof.status).toBe(200);
  return { ...u, profileId: prof.body.id as string };
}

async function makeFleetDriver(operator: { cookies: string[] }) {
  const u = await registerUser(`pxc_drv_${uniq()}@example.com`);
  await approveRole(u.userId, 'PASSENGER_DRIVER');
  const prof = await put(u.cookies, 'passenger/driver/profile', {
    legalName: 'Complete Race Driver',
    displayName: `PXCDrv${uniq()}`,
    phone: '+5016100000',
    homeDistrict: 'TOLEDO',
    licenceNumber: `PXCDL-${uniq()}`,
    licenceExpiry: TOMORROW().toISOString(),
    termsAccepted: true,
  });
  expect(prof.status).toBe(200);
  const invite = await post(operator.cookies, 'passenger/provider/affiliations/invite', { driverProfileId: prof.body.id });
  expect(invite.status).toBe(201);
  const accepted = await post(u.cookies, `passenger/driver/affiliations/${invite.body.id}/accept`);
  expect(accepted.status).toBe(201);
  return { ...u, driverProfileId: prof.body.id as string };
}

async function makeFleetVehicle(operator: { cookies: string[] }, seatCapacity: number) {
  const v = await post(operator.cookies, 'passenger/provider/vehicles', {
    type: 'VAN',
    make: 'Toyota',
    model: 'Hiace',
    licencePlate: `PXC-${uniq()}`.slice(0, 18),
    seatCapacity,
  });
  expect(v.status).toBe(201);
  expect((await post(admin, `admin/passengers/vehicles/${v.body.id}/approve`)).status).toBe(201);
  return v.body.id as string;
}

async function makeRoute(operator: { cookies: string[] }, fareMinor: number) {
  const route = await post(operator.cookies, 'passenger/provider/routes', {
    name: `Complete Race Run ${uniq()}`,
    originDistrict: 'TOLEDO',
    originCity: 'Complete Landing North',
    destinationDistrict: 'TOLEDO',
    destinationCity: 'Complete Landing South',
    scheduleNote: 'Daily',
    baseFareMinor: fareMinor,
  });
  expect(route.status).toBe(201);
  return route.body.id as string;
}

async function makeTrip(operator: { cookies: string[] }, routeId: string) {
  const trip = await post(operator.cookies, 'passenger/provider/trips', { routeId, scheduledDepartureAt: TOMORROW().toISOString() });
  expect(trip.status).toBe(201);
  return trip.body.id as string;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
}, 60_000);

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await ctx.prisma.passengerTripAssignment.deleteMany();
  await ctx.prisma.passengerBooking.deleteMany();
  await ctx.prisma.passengerTrip.deleteMany();
  await ctx.prisma.passengerVehicle.deleteMany();
  await ctx.prisma.passengerRouteStop.deleteMany();
  await ctx.prisma.passengerRoute.deleteMany();
  await ctx.prisma.passengerDriverProfile.deleteMany();
  await ctx.prisma.passengerProviderProfile.deleteMany();
  await ctx.prisma.auditLog.deleteMany({ where: { action: 'PASSENGER_TRIP_COMPLETED' } });
});

/**
 * A single trial: fresh provider/route/trip/driver/vehicle, assigned and
 * started, then N concurrent /complete calls. Returns the probe plus the
 * tripId/driverProfileId so the caller can decide whether this attempt
 * raced meaningfully before asserting anything.
 */
async function completeTripRaceTrial(N: number) {
  const op = await makeProvider(`Complete Race Lines ${uniq()}`);
  const routeId = await makeRoute(op, 2500);
  const tripId = await makeTrip(op, routeId);
  const driver = await makeFleetDriver(op);
  const vehicleId = await makeFleetVehicle(op, 10);
  expect(
    (await post(op.cookies, `passenger/provider/trips/${tripId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId })).status,
  ).toBe(201);
  expect((await post(driver.cookies, `passenger/driver/trips/${tripId}/start`)).status).toBe(201);

  const probe = await raceWithRequiredOverlap(
    ctx.prisma,
    Array.from({ length: N }, () => () => post(driver.cookies, `passenger/driver/trips/${tripId}/complete`)),
  );
  return { probe, tripId, driverProfileId: driver.driverProfileId };
}

describe('completeTrip concurrency (MDF-1826)', () => {
  it('five concurrent completions of the SAME trip increment completedTrips exactly once and write exactly one audit row', async () => {
    const N = 5;
    const maxAttempts = 15;
    let result: Awaited<ReturnType<typeof completeTripRaceTrial>> | undefined;
    let okCount = 0;

    for (let i = 0; i < maxAttempts; i++) {
      result = await completeTripRaceTrial(N);
      // Every call that reaches the transaction succeeds — a winner or a
      // replaying loser, both 201; see the fix's own comment for why a
      // double-tap should never look like a refusal. A call whose OWN
      // pre-transaction read happens to run late, after some other call has
      // already committed COMPLETED, gets a 400 there instead — real, and
      // not this fix's to close (see file header). Any OTHER status is a
      // genuine failure, not timing, and must not be swallowed by the retry.
      for (const r of result.probe.responses) {
        if (r.status !== 201) expect(r.status).toBe(400);
      }
      okCount = result.probe.responses.filter((r) => r.status === 201).length;
      if (okCount >= 2) break;
    }
    if (!result || okCount < 2) {
      throw new Error(
        `never got 2+ concurrent 201s inside the transaction in ${maxAttempts} attempts (last okCount=${okCount}) — inconclusive, not a failing assertion.`,
      );
    }

    // THE PROPERTY. Not the trip's status (IN_PROGRESS -> COMPLETED either
    // way, proving nothing) — the count of the side effect the race could
    // duplicate.
    const after = await ctx.prisma.passengerDriverProfile.findUniqueOrThrow({ where: { id: result.driverProfileId } });
    expect(after.completedTrips).toBe(1);

    const trip = await ctx.prisma.passengerTrip.findUniqueOrThrow({ where: { id: result.tripId } });
    expect(trip.status).toBe('COMPLETED');

    const audits = (await ctx.prisma.auditLog.findMany({ where: { action: 'PASSENGER_TRIP_COMPLETED' } })).filter(
      (a) => (a.newValue as { tripId?: string }).tripId === result!.tripId,
    );
    expect(audits).toHaveLength(1);
  }, 120_000);
});
