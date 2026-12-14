/**
 * MDF-1084: a provider confirm of a booking racing the provider cancel of its
 * trip, over 8 fresh trials, once left a CONFIRMED booking on a CANCELLED
 * trip in 1 of them. The cause, read from the code rather than inferred:
 * `cancelTrip` updates the trip row and sweeps its bookings (REQUESTED and
 * CONFIRMED) with an unconditional write; `confirmBooking` locks the SAME
 * trip row with `SELECT ... FOR UPDATE` before it writes — so the two paths
 * already serialize — but it never looked at what it had just locked. A
 * cancel that committed first (sweeping the booking to CANCELLED) could be
 * silently overwritten back to CONFIRMED by a confirm that started before
 * the cancel and only checked a stale, pre-transaction read of trip.status.
 *
 * THE PROOF IS THE DELIVERABLE, not just the assertion: a single-shot
 * concurrent test here passes roughly seven times in eight, so it would
 * certify a broken guard. Every trial below is a FRESH trip, driver,
 * vehicle and booking — never reused across trials — and the race itself is
 * proven to have genuinely overlapped at the database level
 * (`raceOverSeparateConnections`, test/helpers.ts, retried with fresh
 * fixtures per attempt until it does — `raceTrialWithOverlapRetry` below),
 * not merely unawaited in application code.
 *
 * The second describe block is a 20-trial REGRESSION guard on a path the
 * card recorded as already safe: a rider cancelling their own booking racing
 * the provider cancelling its trip. Both writers touch the same booking row
 * (the rider's targeted update by id; the provider's updateMany sweep), so
 * Postgres's row lock already serializes them — this proves it stays that
 * way, not that a new guard was added for it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, raceOverSeparateConnections, resetDb, seedRoles, seedSuperAdmin, type ConcurrencyProbe, type TestContext } from './helpers';

/**
 * `raceWithRequiredOverlap` throws on the first non-overlapping attempt,
 * which is fine for a single-shot race but wrong for a multi-trial proof —
 * one inconclusive trial (timing, not a defect) would abort all 20 instead
 * of just that one. This retries the WHOLE trial (fresh fixtures each time,
 * via `attempt`) until the database proves 2+ backends genuinely active at
 * once, up to `maxAttempts`, per the helper's own documented guidance
 * ("rerun, or loosen the setup... never a failing assertion about the guard
 * itself"). A trial whose two calls are both single, fast statements (the
 * rider-cancel/provider-cancel regression) needs more attempts than a
 * heavier one (confirm's lock+fetch+aggregate+update) to reliably overlap.
 */
async function raceTrialWithOverlapRetry<T>(
  attempt: () => Promise<ConcurrencyProbe<T>>,
  maxAttempts = 15,
): Promise<ConcurrencyProbe<T>> {
  let last: ConcurrencyProbe<T> | undefined;
  for (let i = 0; i < maxAttempts; i++) {
    last = await attempt();
    if (last.observed) return last;
  }
  throw new Error(
    `raceTrialWithOverlapRetry: never observed 2+ concurrent active backends in ${maxAttempts} attempts ` +
      `(last peakConcurrentActive=${last?.peakConcurrentActive}) — inconclusive, not a failing assertion.`,
  );
}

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
  const u = await registerUser(`pxr_op_${uniq()}@example.com`);
  await approveRole(u.userId, 'PASSENGER_PROVIDER');
  const prof = await put(u.cookies, 'passenger/provider/profile', { businessName, contactEmail: 'ops@example.com' });
  expect(prof.status).toBe(200);
  return { ...u, profileId: prof.body.id as string };
}

/** A fleet driver, affiliated through the product (operator invites, driver accepts). */
async function makeFleetDriver(operator: { cookies: string[] }) {
  const u = await registerUser(`pxr_drv_${uniq()}@example.com`);
  await approveRole(u.userId, 'PASSENGER_DRIVER');
  const prof = await put(u.cookies, 'passenger/driver/profile', {
    legalName: 'Race Driver',
    displayName: `PXRDrv${uniq()}`,
    phone: '+5016100000',
    homeDistrict: 'TOLEDO',
    licenceNumber: `PXRDL-${uniq()}`,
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
    licencePlate: `PXR-${uniq()}`.slice(0, 18),
    seatCapacity,
  });
  expect(v.status).toBe(201);
  expect((await post(admin, `admin/passengers/vehicles/${v.body.id}/approve`)).status).toBe(201);
  return v.body.id as string;
}

async function makeRoute(operator: { cookies: string[] }, fareMinor: number) {
  const route = await post(operator.cookies, 'passenger/provider/routes', {
    name: `Race Run ${uniq()}`,
    originDistrict: 'TOLEDO',
    originCity: 'Race Landing North',
    destinationDistrict: 'TOLEDO',
    destinationCity: 'Race Landing South',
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
});

describe('a provider confirm racing the provider cancel of its trip (MDF-1084)', () => {
  const TRIALS = 20;

  it(`never leaves a CONFIRMED booking on a CANCELLED trip, over ${TRIALS} fresh trials`, async () => {
    // Collected rather than asserted trial-by-trial, so ONE failing trial
    // does not abort the loop before the other 19 have run — the dispatch
    // asks for an actual trial count against unfixed code, not just the
    // first failure.
    const violations: string[] = [];

    for (let trial = 0; trial < TRIALS; trial++) {
      const probe = await raceTrialWithOverlapRetry(async () => {
        const op = await makeProvider(`Race Lines ${uniq()}`);
        const routeId = await makeRoute(op, 2000);
        const tripId = await makeTrip(op, routeId);
        const driver = await makeFleetDriver(op);
        const vehicleId = await makeFleetVehicle(op, 10);
        expect(
          (await post(op.cookies, `passenger/provider/trips/${tripId}/assign`, { driverProfileId: driver.driverProfileId, vehicleId })).status,
        ).toBe(201);

        const rider = await registerUser(`pxr_r_${uniq()}@example.com`);
        const booking = await post(rider.cookies, 'passenger/bookings', { tripId, seats: 1 });
        expect(booking.status).toBe(201);
        const bookingId = booking.body.id as string;

        // The race itself: confirm and cancel fired at the same instant, on
        // separate connections — the probe proves them genuinely overlapped
        // at the database level rather than merely unawaited.
        const p = await raceOverSeparateConnections(ctx.prisma, [
          () => post(op.cookies, `passenger/provider/bookings/${bookingId}/confirm`),
          () => post(op.cookies, `passenger/provider/trips/${tripId}/cancel`, { reason: 'MDF-1084 race trial.' }),
        ]);

        if (p.observed) {
          // cancelTrip's own precondition reads trip.status before confirm
          // ever touches it (confirm never writes trip.status), so cancel
          // always succeeds regardless of ordering — the trip is always
          // CANCELLED here.
          const trip = await ctx.prisma.passengerTrip.findUniqueOrThrow({ where: { id: tripId } });
          if (trip.status !== 'CANCELLED') violations.push(`trial ${trial}: trip ended ${trip.status}, expected CANCELLED`);

          const row = await ctx.prisma.passengerBooking.findUniqueOrThrow({ where: { id: bookingId } });
          // THE INVARIANT THIS CARD EXISTS TO GUARD: whichever call
          // committed last, a CONFIRMED booking must never survive on a
          // trip that is CANCELLED. This is the check that fails ~1 trial
          // in 8 against the unfixed code and must hold in every one of
          // the 20 trials here.
          if (row.status === 'CONFIRMED') violations.push(`trial ${trial}: booking ${bookingId} ended CONFIRMED on a CANCELLED trip`);
        }
        return p;
      });
      expect(probe.peakConcurrentActive).toBeGreaterThanOrEqual(2);
    }

    expect(violations, `${violations.length}/${TRIALS} trials left a CONFIRMED booking on a CANCELLED trip:\n${violations.join('\n')}`).toEqual([]);
  }, 300_000);
});

describe('regression: rider cancel racing the provider cancel of its trip stays SAFE (MDF-1084 note)', () => {
  const TRIALS = 20;

  it(`always ends CANCELLED+CANCELLED, attributed to the rider, one audit row each — ${TRIALS} fresh trials`, async () => {
    const violations: string[] = [];

    for (let trial = 0; trial < TRIALS; trial++) {
      const probe = await raceTrialWithOverlapRetry(async () => {
        const op = await makeProvider(`Safe Lines ${uniq()}`);
        const routeId = await makeRoute(op, 2000);
        const tripId = await makeTrip(op, routeId);
        const rider = await registerUser(`pxs_r_${uniq()}@example.com`);
        const booking = await post(rider.cookies, 'passenger/bookings', { tripId, seats: 1 });
        expect(booking.status).toBe(201);
        const bookingId = booking.body.id as string;

        const p = await raceOverSeparateConnections(ctx.prisma, [
          () => post(rider.cookies, `passenger/bookings/${bookingId}/cancel`, { reason: 'Plans changed.' }),
          () => post(op.cookies, `passenger/provider/trips/${tripId}/cancel`, { reason: 'MDF-1084 regression trial.' }),
        ]);

        if (p.observed) {
          for (const r of p.responses) {
            if (r.status !== 201) violations.push(`trial ${trial}: a racing call answered ${r.status}, expected 201`);
          }
          const trip = await ctx.prisma.passengerTrip.findUniqueOrThrow({ where: { id: tripId } });
          const row = await ctx.prisma.passengerBooking.findUniqueOrThrow({ where: { id: bookingId } });
          if (trip.status !== 'CANCELLED') violations.push(`trial ${trial}: trip ended ${trip.status}, expected CANCELLED`);
          if (row.status !== 'CANCELLED') violations.push(`trial ${trial}: booking ended ${row.status}, expected CANCELLED`);
          // Whichever write commits last, the rider's own attribution
          // survives: the provider's sweep only touches rows still
          // REQUESTED/CONFIRMED, so it never overwrites a booking the
          // rider's own cancel already settled, and if the rider's cancel
          // commits last it simply writes PASSENGER over whatever the
          // sweep set.
          if (row.cancelledBy !== 'PASSENGER') violations.push(`trial ${trial}: cancelledBy was ${row.cancelledBy}, expected PASSENGER`);

          const audits = (await ctx.prisma.auditLog.findMany({ where: { action: 'PASSENGER_BOOKING_CANCELLED' } })).filter(
            (a) => (a.newValue as { bookingId?: string }).bookingId === bookingId,
          );
          if (audits.length !== 1) violations.push(`trial ${trial}: ${audits.length} PASSENGER_BOOKING_CANCELLED audit rows, expected 1`);
        }
        return p;
      });
      expect(probe.peakConcurrentActive).toBeGreaterThanOrEqual(2);
    }

    expect(violations, `${violations.length} violation(s) of the safe rider-cancel/provider-cancel path over ${TRIALS} trials:\n${violations.join('\n')}`).toEqual([]);
  }, 300_000);
});
