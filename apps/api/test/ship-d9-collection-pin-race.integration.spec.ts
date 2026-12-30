/**
 * SHIP-D9. Holly reproduced this at a terminal counter in 6 of 8 rounds:
 * after three wrong collection codes, a clerk and a manager each submit one
 * more wrong code at the same instant. `verifyCollectionPinOrThrow`
 * (shipment.service.ts) used to compute `nextAttempts` from the row it had
 * already read, and only wrote `collectionVerificationStatus: 'FAILED'` when
 * THAT stale value crossed `DELIVERY_PIN_MAX_ATTEMPTS`. Two callers who both
 * read `collectionPinAttempts: 3` both compute `nextAttempts: 4`, neither
 * writes FAILED, and the real counter — each individual increment is still
 * atomic — lands on 5 anyway. With the status never written, EVERY recovery
 * path keyed off it disagrees with the counter: the right code 403s off the
 * attempts guard, the admin unlock's own claim finds nothing to unlock
 * (`loadLockedShipmentOrThrow` requires `collectionVerificationStatus:
 * 'FAILED'`), and — god's own follow-up finding — the MANAGER's unlock
 * REQUEST hits the identical guard and refuses too, so there is no recovery
 * path left at all, not merely a degraded one. Fixed the same way
 * confirmImage's CAS claims an image slot (MDF-1827): the FAILED transition
 * is now decided inside one atomic `UPDATE ... RETURNING`, from the row's
 * own post-increment value, never from a value read before the statement
 * ran. Scope note: an earlier version of this task also asked for the
 * collection code to be rotated on unlock; that was withdrawn (the leg path
 * deliberately does NOT rotate on RESUME, and diverging the two paths for no
 * decided reason would have been its own defect) — this file does not touch
 * rotation.
 *
 * CALIBRATION (per raceWithRequiredOverlap's own doc in ./helpers.ts): this
 * is a two-party race — there is no "twenty of a two-party race" available,
 * so the lever is TRIALS via raceTrialWithOverlapRetry, not a larger N. The
 * margin against the reverted guard, and the reconfirmation against the fix,
 * are recorded in the PR description, not restated here as a number that
 * would go stale the moment someone reruns it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { DELIVERY_PIN_MAX_ATTEMPTS } from '@bmpl/shared';
import {
  bootApp, cookiesOf, raceOverSeparateConnections, raceTrialWithOverlapRetry, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext,
} from './helpers';

let ctx: TestContext;
let admin: string[];
let operateAdminCookies: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

const tokenFromBody = (body: string) => /token=([A-Za-z0-9_-]+)/.exec(body)?.[1];

async function readLastEmailLinkToken(toEmail: string): Promise<string> {
  const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: toEmail });
  expect(inbox.status).toBe(200);
  const token = tokenFromBody(inbox.body.body);
  if (!token) throw new Error(`No token found in email to ${toEmail}: ${JSON.stringify(inbox.body)}`);
  return token;
}

/** Same shape terminal-collection-unlock-request.integration.spec.ts already
 *  uses — duplicated, not imported, same reason every spec file here keeps
 *  its helpers private. */
async function inviteAndAccept(companyId: string, locationIds: string[], memberRole: 'MANAGER' | 'OPERATOR') {
  const email = `member_${uniq()}@example.com`;
  const invited = await post(admin, `admin/terminal/companies/${companyId}/invites`, { email, memberRole, locationIds });
  expect(invited.status).toBe(201);
  const token = await readLastEmailLinkToken(email);
  await request(ctx.server).post('/api/terminal/invites/accept').send({ token, password: 'MemberPass123', firstName: 'M', lastName: 'E' });
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  const cookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: 'MemberPass123' }));
  return { email, userId: user.id, cookies };
}

async function makeHub() {
  const code = `U${uniq()}`.slice(0, 10);
  return ctx.prisma.logisticsHub.create({
    data: { code, name: `${code} Terminal`, type: 'BMPL_HUB', district: 'BELIZE', city: 'Belize City', modes: ['LAND'], isActive: true, isTest: false },
  });
}

async function makeCompanyWithLocation() {
  const hub = await makeHub();
  const created = await post(admin, 'admin/terminal/companies', { businessName: `Co ${uniq()}`, contactEmail: `co_${uniq()}@example.com` });
  expect(created.status).toBe(201);
  const company = created.body;
  const locRes = await post(admin, `admin/terminal/companies/${company.id}/locations`, { hubId: hub.id });
  expect(locRes.status).toBe(201);
  return { hub, company, loc: locRes.body };
}

/** A shipment AWAITING_COLLECTION at `hubId`, already three wrong codes in —
 *  built directly via Prisma, same precedent terminal-collection-unlock-
 *  request.integration.spec.ts's own makeLockedShipmentAt sets for a state
 *  that doesn't need the full booking/leg-completion flow to reach. */
async function makeShipmentAwaitingCollection(hubId: string, attemptsSoFar: number) {
  const reference = `D9-${uniq()}`;
  const shipment = await ctx.prisma.shipment.create({
    data: {
      reference, service: 'DOOR_TO_HUB', status: 'AWAITING_COLLECTION', description: 'One box', pieces: 1,
      collectionPin: '9999', collectionPinAttempts: attemptsSoFar, collectionVerificationStatus: 'PENDING',
    },
  });
  await ctx.prisma.shipmentLeg.create({
    data: { shipmentId: shipment.id, sequence: 1, kind: 'LAST_MILE', mode: 'LAND', status: 'COMPLETED', destinationHubId: hubId },
  });
  return shipment;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
  const operate = await seedLimitedAdmin(ctx.prisma, `d9op_${uniq()}@example.com`, ['logistics.operate']);
  operateAdminCookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: operate.email, password: operate.password }));
});
afterAll(async () => {
  await ctx.app.close();
});
beforeEach(async () => {
  await ctx.prisma.notificationRecipient.deleteMany();
  await ctx.prisma.notification.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
});

describe('SHIP-D9: two wrong collection codes at the same instant', () => {
  it('still converges on a locked shipment every recovery path can find, not a stuck one none of them can see', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const clerk = await inviteAndAccept(company.id, [loc.id], 'OPERATOR');
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');

    let shipmentId = '';
    const probe = await raceTrialWithOverlapRetry(async () => {
      const s = await makeShipmentAwaitingCollection(hub.id, DELIVERY_PIN_MAX_ATTEMPTS - 2);
      shipmentId = s.id;
      // Two wrong guesses, fired at the same instant — the clerk and the
      // manager, exactly as Holly's reproduction had it.
      return raceOverSeparateConnections(ctx.prisma, [
        () => post(clerk.cookies, `terminal/shipments/${s.id}/collect`, { collectedByName: 'Someone at the counter', code: '0001' }),
        () => post(manager.cookies, `terminal/shipments/${s.id}/collect`, { collectedByName: 'Someone at the counter', code: '0002' }),
      ]);
    });
    for (const r of probe.responses) expect(r.status).toBe(400);

    const after = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    // THE invariant the fix restores: once the real count reaches the cap,
    // the status says so too — never attempts >= 5 with PENDING still
    // sitting there, which is the exact state that left every recovery path
    // (right code, admin unlock, manager unlock-request, admin collect)
    // disagreeing in Holly's report.
    expect(after.collectionPinAttempts).toBe(DELIVERY_PIN_MAX_ATTEMPTS);
    expect(after.collectionVerificationStatus).toBe('FAILED');

    // The right code is refused off the attempts guard, not the (now correct) status.
    const rightCodeRefused = await post(clerk.cookies, `terminal/shipments/${shipmentId}/collect`, { collectedByName: 'Real recipient', code: '9999' });
    expect(rightCodeRefused.status).toBe(403);

    // god's own follow-up finding: the MANAGER's unlock REQUEST keys off the
    // identical status and used to refuse right alongside the admin unlock —
    // not a second, independent bug, the same one reachable from a second
    // door. Fixing the FAILED transition reopens this door too.
    const requested = await post(manager.cookies, `terminal/shipments/${shipmentId}/request-unlock`, {
      note: 'Recipient is at the counter; the two simultaneous wrong guesses locked this with no visible status.',
    });
    expect(requested.status).toBe(201);

    // Still locked afterward — a REQUEST is not the unlock itself.
    const stillLocked = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(stillLocked.collectionVerificationStatus).toBe('FAILED');

    // And the admin unlock — the one Holly found 400 "not locked, so there
    // is nothing to unlock" against this exact state — now actually finds it.
    const unlocked = await post(operateAdminCookies, `admin/logistics/shipments/${shipmentId}/unlock-collection`, {
      note: 'Confirmed the two simultaneous counter attempts; clearing the lock.',
    });
    expect(unlocked.status).toBe(201);

    const afterUnlock = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    expect(afterUnlock.collectionPinAttempts).toBe(0);
    expect(afterUnlock.collectionVerificationStatus).toBe('PENDING');
    // No rotation (withdrawn from scope) — the ORIGINAL code still works,
    // same as the leg path's own RESUME deliberately leaves its code alone.
    expect(afterUnlock.collectionPin).toBe('9999');
    const rightCodeWorksNow = await post(clerk.cookies, `terminal/shipments/${shipmentId}/collect`, { collectedByName: 'Real recipient', code: '9999' });
    expect(rightCodeWorksNow.status).toBe(201);
  });

  it('a shipment already stuck at the cap before this fix existed recovers through the guard, with no data rewrite', async () => {
    // Built directly via Prisma, never touched by verifyCollectionPinOrThrow
    // or any race — this is god's third-message scenario: a row the bug
    // already produced before today, sitting at attempts === cap with
    // collectionVerificationStatus still PENDING because the old stale-read
    // code never wrote FAILED. The guard must recover it on count alone;
    // nothing here is allowed to rewrite collectionVerificationStatus by hand.
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const legacyStuck = await makeShipmentAwaitingCollection(hub.id, DELIVERY_PIN_MAX_ATTEMPTS);
    expect(legacyStuck.collectionVerificationStatus).toBe('PENDING');

    // The manager's unlock-request used to 400 here ("not locked, so there
    // is nothing to unlock") because it only trusted the status, not the
    // count the status was supposed to mirror.
    const requested = await post(manager.cookies, `terminal/shipments/${legacyStuck.id}/request-unlock`, {
      note: 'Attempts are already at the cap but the status never flipped — this parcel predates the fix.',
    });
    expect(requested.status).toBe(201);

    // The request alone changes nothing on the shipment itself.
    const stillPending = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: legacyStuck.id } });
    expect(stillPending.collectionPinAttempts).toBe(DELIVERY_PIN_MAX_ATTEMPTS);
    expect(stillPending.collectionVerificationStatus).toBe('PENDING');

    // The admin unlock's own claim used to find zero rows for this exact
    // shape too (`updateMany({ where: { collectionVerificationStatus:
    // 'FAILED' } })` never matches a row that is still PENDING) — the
    // widened OR on attempts is what makes the claim land.
    const unlocked = await post(operateAdminCookies, `admin/logistics/shipments/${legacyStuck.id}/unlock-collection`, {
      note: 'Legacy stuck parcel, attempts at cap with PENDING status — recovering via the widened guard.',
    });
    expect(unlocked.status).toBe(201);

    const afterUnlock = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: legacyStuck.id } });
    expect(afterUnlock.collectionPinAttempts).toBe(0);
    expect(afterUnlock.collectionVerificationStatus).toBe('PENDING');
    expect(afterUnlock.collectionPin).toBe('9999');
  });
});
