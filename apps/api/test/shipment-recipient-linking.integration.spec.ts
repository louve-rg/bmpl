/**
 * Recipient account linking, against real Postgres.
 *
 * The owner's boundary, restated because it decides every test here:
 * POSSESSING A PUBLIC OR SHAREABLE TRACKING LINK IS NOT AUTHORIZATION. The
 * capability token (`recipientToken`) only ever authorises reading the
 * anonymous status-only view (`recipient-tracking.integration.spec.ts`
 * proves that payload never widens). Becoming the shipment's linked
 * recipient is a second, deliberate, authenticated step — this suite proves
 * that step is: keyed on the token AND a matching signal (the claiming
 * account's own email or phone must equal destinationEmail/destinationPhone
 * — 2026-09-30 owner decision, see claimAsRecipient's own comment); never a
 * reference or id; race-safe against two accounts; idempotent for the same
 * account; open to any signed-in account regardless of role (account
 * creation stays optional, and the recipient need not hold CUSTOMER); rate-
 * limited per shipment rather than silently unlimited; never an oracle for
 * the real destinationEmail/destinationPhone on a failed match; and that it
 * changes nothing about what the anonymous link itself returns.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, findPinLeak, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { EmailService } from '../src/email/email.service';

let ctx: TestContext;
let admin: string[];
let customer: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const patch = (c: string[], p: string, b: object = {}) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c).send(b);
const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
/** Anonymous on purpose — the same surface `recipient-tracking` pins. */
const publicTrack = (token: string) => request(ctx.server).get(`/api/shipping/track/${token}`);
const claim = (c: string[], token: string) => request(ctx.server).post(`/api/shipping/track/${token}/claim`).set('Cookie', c).send({});
const claimAnon = (token: string) => request(ctx.server).post(`/api/shipping/track/${token}/claim`).send({});

let hub: Record<string, string> = {};

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/**
 * A registered account whose own PHONE genuinely matches what a sender
 * typed for the recipient — the common positive-path fixture for the
 * 2026-09-30 matching-signal rule. Phone, not email: `User.email` is the
 * unique login identifier, so setting it to a shared constant after
 * registration would collide the moment a second test did the same; phone
 * carries no such constraint. `phone` defaults to RECIPIENT's own value but
 * accepts a differently-formatted-but-equivalent one, for the
 * normalization-specific tests below.
 */
async function registerMatchingRecipient(loginEmail: string, phone: string = RECIPIENT.phone) {
  const r = await registerUser(loginEmail);
  await ctx.prisma.user.update({ where: { id: r.userId }, data: { phone } });
  return r;
}

async function seedNetwork() {
  hub = {};
  for (const h of [
    { code: 'RMUN', name: 'Belize City Municipal Airstrip', district: 'BELIZE', city: 'Belize City', fee: 1000 },
    { code: 'RSPA', name: 'San Pedro Airstrip', district: 'BELIZE', city: 'San Pedro', fee: 1500 },
    { code: 'RPLA', name: 'Placencia Airstrip', district: 'STANN_CREEK', city: 'Placencia', fee: 1200 },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
      courierFeeMinor: h.fee, instructions: 'Counter beside the departure gate.',
    });
    expect(r.status).toBe(201);
    hub[h.code] = r.body.id;
  }
  for (const r of [
    { from: 'RPLA', to: 'RMUN', minutes: 45, price: 8000 },
    { from: 'RMUN', to: 'RSPA', minutes: 20, price: 6000 },
  ]) {
    expect((await post(admin, 'admin/logistics/routes', {
      originHubId: hub[r.from], destinationHubId: hub[r.to], mode: 'AIR',
      durationMinutes: r.minutes, priceMinor: r.price, carrierName: 'Tropic Air',
    })).status).toBe(201);
  }
}

let testHub: Record<string, string> = {};

/** The mirror network a TEST-mode booking needs — the boundary refuses to
 *  route a simulation customer over the real network at all. */
async function seedTestNetwork() {
  testHub = {};
  for (const h of [
    { code: 'TMUN', name: 'Test Belize City Municipal Airstrip', district: 'BELIZE', city: 'Belize City', fee: 1000 },
    { code: 'TSPA', name: 'Test San Pedro Airstrip', district: 'BELIZE', city: 'San Pedro', fee: 1500 },
    { code: 'TPLA', name: 'Test Placencia Airstrip', district: 'STANN_CREEK', city: 'Placencia', fee: 1200 },
  ]) {
    const r = await post(admin, 'admin/logistics/hubs', {
      code: h.code, name: h.name, type: 'AIRSTRIP', district: h.district, city: h.city, modes: ['LAND', 'AIR'],
      courierFeeMinor: h.fee, instructions: 'Counter beside the departure gate.', isTest: true,
    });
    expect(r.status).toBe(201);
    testHub[h.code] = r.body.id;
  }
  for (const r of [
    { from: 'TPLA', to: 'TMUN', minutes: 45, price: 8000 },
    { from: 'TMUN', to: 'TSPA', minutes: 20, price: 6000 },
  ]) {
    expect((await post(admin, 'admin/logistics/routes', {
      originHubId: testHub[r.from], destinationHubId: testHub[r.to], mode: 'AIR',
      durationMinutes: r.minutes, priceMinor: r.price, carrierName: 'Tropic Air Test', isTest: true,
    })).status).toBe(201);
  }
}

async function disableDispatch() {
  const row = await ctx.prisma.platformSetting.findFirst();
  const data = { dispatchAutomatic: false };
  if (row) await ctx.prisma.platformSetting.update({ where: { id: row.id }, data });
  else await ctx.prisma.platformSetting.create({ data });
}

const SENDER = { district: 'STANN_CREEK', city: 'Placencia', address: '1 Sidewalk Street', name: 'Sonia Sender', phone: '501-2223333' };
const RECIPIENT = { district: 'BELIZE', city: 'San Pedro', address: '5 Barrier Reef Drive', name: 'Rory Recipient', phone: '501-4445555' };

async function book(as: string[] = customer, destinationOverrides: Record<string, unknown> = {}) {
  const r = await post(as, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { ...SENDER },
    destination: { ...RECIPIENT, ...destinationOverrides },
    preferredMode: 'AIR',
    description: 'Prescription refill',
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

async function fundWallet(userId: string, reason: string) {
  expect((await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason })).status).toBe(201);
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
  await ctx.prisma.shipmentLegOffer.deleteMany();
  await ctx.prisma.custodyEvent.deleteMany();
  await ctx.prisma.driverEarning.deleteMany();
  await ctx.prisma.shipmentLeg.deleteMany();
  await ctx.prisma.shipment.deleteMany();
  await ctx.prisma.logisticsRoute.deleteMany();
  await ctx.prisma.logisticsHub.deleteMany();
  const c = await registerUser(`rlcust_${uniq()}@example.com`);
  customer = c.cookies;
  await fundWallet(c.userId, 'Recipient linking fixture.');
  await disableDispatch();
  await seedNetwork();
});

/* ------------------------------------------------------------------------- */

describe('claiming the link', () => {
  it('a signed-in account claims via the token, and the shipment shows up in its own account', async () => {
    const s = await book();
    const recipient = await registerMatchingRecipient(`rlrec_${uniq()}@example.com`);

    const claimed = await claim(recipient.cookies, s.recipientTrackingToken);
    expect(claimed.status).toBe(201);
    expect(claimed.body.reference).toBe(s.reference);
    expect(claimed.body.linked).toBe(true);

    const mine = await get(recipient.cookies, 'shipping/incoming');
    expect(mine.status).toBe(200);
    expect(mine.body).toHaveLength(1);
    expect(mine.body[0].reference).toBe(s.reference);

    const one = await get(recipient.cookies, `shipping/incoming/${s.reference}`);
    expect(one.status).toBe(200);
    expect(one.body.reference).toBe(s.reference);
  });

  /**
   * WHAT THIS PROVES, AND WHAT IT CANNOT: this is a PARITY check — the two
   * views produce identical output, with ONE NAMED EXCEPTION (below). Parity
   * proves the linked account's view and the anonymous view AGREE on
   * everything else; it can never prove either one is RESTRICTED, because
   * both still call the SAME `recipientView()` serializer underneath. If
   * that serializer ever widened to include a field it should not — the
   * sender's name, the parcel description, the handoff PIN — this test would
   * still pass: the two sides would agree on the wider payload just as
   * happily as they agree on the correct one today.
   *
   * THE REAL GUARD AGAINST THAT AGREEMENT HAPPENING TO BE WRONG lives
   * elsewhere: recipient-tracking.integration.spec.ts, "never carries the
   * sender, the money, the parcel description, the PIN, or the driver" — a
   * sentinel scan of the RAW serialized response for concrete values that
   * must never appear, regardless of which key they might surface under. Do
   * not delete that test believing this one covers the same ground; do not
   * assume this test alone is sufficient if `recipientView()` ever changes.
   *
   * THE ONE NAMED EXCEPTION, added deliberately, not a drift: the linked
   * account's own `steps` carry `pickupPhotoUrls` (Ruling 7, once requirement
   * 3 made a real recipient audience exist — see `attachPickupPhotos`'s own
   * comment in `shipment.service.ts`); the anonymous token view never gains
   * that field. This fixture books no photo, so the field is merely present
   * and empty here — `shipping-pickup-photo.integration.spec.ts` test 9b is
   * where a real photo is proven to actually appear.
   */
  it('the linked account sees the SAME allowlisted payload the anonymous link would, except the one named exception (the pickup photo)', async () => {
    const s = await book();
    const recipient = await registerMatchingRecipient(`rlparity_${uniq()}@example.com`);
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);

    const viaToken = await publicTrack(s.recipientTrackingToken);
    const viaAccount = await get(recipient.cookies, `shipping/incoming/${s.reference}`);
    expect(viaToken.status).toBe(200);
    expect(viaAccount.status).toBe(200);

    for (const step of viaAccount.body.steps) expect(step.pickupPhotoUrls).toEqual([]);
    for (const step of viaToken.body.steps) expect(step.pickupPhotoUrls).toBeUndefined();

    const stripped = {
      ...viaAccount.body,
      steps: viaAccount.body.steps.map(({ pickupPhotoUrls, ...rest }: Record<string, unknown>) => rest),
    };
    expect(stripped).toEqual(viaToken.body);

    const list = await get(recipient.cookies, 'shipping/incoming');
    expect(list.body[0]).toEqual(viaAccount.body);
  });

  it('claiming requires a real signed-in session — holding the token alone is not enough', async () => {
    const s = await book();
    const anon = await claimAnon(s.recipientTrackingToken);
    expect(anon.status).toBe(401);

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(row.recipientUserId).toBeNull();
  });

  it('claiming needs no BML role at all — the recipient need not be a CUSTOMER', async () => {
    const s = await book();
    const recipient = await registerMatchingRecipient(`rlnorole_${uniq()}@example.com`);
    // Every account is born CUSTOMER (auth.service.ts); suspend it so this
    // account genuinely holds no APPROVED role, then prove the linking
    // surface still works while the CUSTOMER-gated one correctly refuses.
    await ctx.prisma.userRole.update({
      where: { userId_roleCode: { userId: recipient.userId, roleCode: 'CUSTOMER' } },
      data: { status: 'SUSPENDED' },
    });

    expect((await get(recipient.cookies, 'shipping')).status).toBe(403);
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);
    expect((await get(recipient.cookies, 'shipping/incoming')).status).toBe(200);
  });
});

describe('required negative: an unclaimed shipment stays invisible', () => {
  it('an account that never claimed sees nothing — empty list, 404 on direct read', async () => {
    const s = await book();
    const stranger = await registerUser(`rlstranger_${uniq()}@example.com`);

    const list = await get(stranger.cookies, 'shipping/incoming');
    expect(list.status).toBe(200);
    expect(list.body).toEqual([]);

    const one = await get(stranger.cookies, `shipping/incoming/${s.reference}`);
    expect(one.status).toBe(404);
  });

  it('an account that claimed a DIFFERENT shipment cannot read this one by reference', async () => {
    const s1 = await book();
    const s2 = await book();
    const recipient = await registerMatchingRecipient(`rlother_${uniq()}@example.com`);
    expect((await claim(recipient.cookies, s1.recipientTrackingToken)).status).toBe(201);

    const wrongOne = await get(recipient.cookies, `shipping/incoming/${s2.reference}`);
    expect(wrongOne.status).toBe(404);
    const list = await get(recipient.cookies, 'shipping/incoming');
    expect(list.body.map((x: { reference: string }) => x.reference)).toEqual([s1.reference]);
  });
});

describe('required negative: a claim cannot be made from a guessable value', () => {
  it('the shipment reference does not work as a claim token', async () => {
    const s = await book();
    const recipient = await registerUser(`rlrefclaim_${uniq()}@example.com`);
    const attempt = await claim(recipient.cookies, s.reference);
    expect(attempt.status).toBe(404);

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(row.recipientUserId).toBeNull();
  });

  it('the shipment id does not work as a claim token', async () => {
    const s = await book();
    const recipient = await registerUser(`rlidclaim_${uniq()}@example.com`);
    const attempt = await claim(recipient.cookies, s.id);
    expect(attempt.status).toBe(404);
  });

  it('a syntactically plausible but wrong token behaves exactly like a miss', async () => {
    const s = await book();
    const recipient = await registerUser(`rlmissclaim_${uniq()}@example.com`);
    const near = s.recipientTrackingToken as string;
    const flipped = (near[0] === 'A' ? 'B' : 'A') + near.slice(1);
    const attempt = await claim(recipient.cookies, flipped);
    expect(attempt.status).toBe(404);
  });
});

describe('required negative: one account cannot claim what another already legitimately claimed', () => {
  it('a second account is refused, and the DATABASE keeps the first claimant — not just the response code', async () => {
    const s = await book();
    const first = await registerMatchingRecipient(`rlfirst_${uniq()}@example.com`);
    // Deliberately NOT a matching account — proves "already claimed by
    // someone else" wins regardless of whether this caller would itself
    // have matched, exactly as claimAsRecipient's own comment says it must
    // (checked before the match logic ever runs).
    const second = await registerUser(`rlsecond_${uniq()}@example.com`);

    expect((await claim(first.cookies, s.recipientTrackingToken)).status).toBe(201);
    const rejected = await claim(second.cookies, s.recipientTrackingToken);
    expect(rejected.status).toBe(400);
    expect(rejected.body.message).toContain('already been linked to another account');

    // State, not status: re-read the row directly, and re-read the FIRST
    // account's own list, so a bug that flips ownership silently (a later
    // read producing a clean 404/200 pair by coincidence) cannot pass.
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(row.recipientUserId).toBe(first.userId);
    const secondsList = await get(second.cookies, 'shipping/incoming');
    expect(secondsList.body).toEqual([]);
    const firstsList = await get(first.cookies, 'shipping/incoming');
    expect(firstsList.body[0].reference).toBe(s.reference);
  });

  it('the same account re-claiming its own shipment is idempotent, not an error', async () => {
    const s = await book();
    const recipient = await registerMatchingRecipient(`rlreplay_${uniq()}@example.com`);
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);

    const replay = await claim(recipient.cookies, s.recipientTrackingToken);
    expect(replay.status).toBe(201);
    expect(replay.body.linked).toBe(true);

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(row.recipientUserId).toBe(recipient.userId);
  });
});

describe('the simulation boundary governs linking too', () => {
  it('a real account cannot claim a TEST shipment', async () => {
    await seedTestNetwork();
    const testCustomer = await registerUser(`rltestcust_${uniq()}@example.com`);
    await ctx.prisma.user.update({ where: { id: testCustomer.userId }, data: { isTest: true } });
    await fundWallet(testCustomer.userId, 'Recipient linking simulation fixture.');
    const s = await book(testCustomer.cookies);
    expect(s.isTest).toBe(true);

    const realRecipient = await registerUser(`rlrealrec_${uniq()}@example.com`);
    const attempt = await claim(realRecipient.cookies, s.recipientTrackingToken);
    expect(attempt.status).toBe(400);

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(row.recipientUserId).toBeNull();
  });

  it('a TEST account cannot claim a real shipment', async () => {
    const s = await book();
    const testRecipient = await registerUser(`rltestrec_${uniq()}@example.com`);
    await ctx.prisma.user.update({ where: { id: testRecipient.userId }, data: { isTest: true } });

    const attempt = await claim(testRecipient.cookies, s.recipientTrackingToken);
    expect(attempt.status).toBe(400);

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(row.recipientUserId).toBeNull();
  });
});

describe('required negative: the anonymous tracking view is unchanged', () => {
  it('claiming a shipment changes nothing about what the public link returns', async () => {
    const s = await book();
    const before = await publicTrack(s.recipientTrackingToken);
    expect(before.status).toBe(200);

    const recipient = await registerMatchingRecipient(`rlanon_${uniq()}@example.com`);
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);

    const after = await publicTrack(s.recipientTrackingToken);
    expect(after.status).toBe(200);
    expect(after.body).toEqual(before.body);
    const raw = JSON.stringify(after.body);
    expect(raw).not.toContain('recipientUserId');
    expect(raw).not.toContain('recipientClaimedAt');
    expect(raw).not.toContain('linked');
  });

  it('the public link still needs no account and still accepts no claim-only fields', async () => {
    const s = await book();
    // A GET against the public surface never accepts or reflects a claim.
    const r = await publicTrack(s.recipientTrackingToken);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body)).not.toContain('recipientUserId');
  });
});

/**
 * The matching-signal requirement itself (owner decision, 2026-09-30):
 * holding the token is necessary but no longer sufficient — the claiming
 * account's OWN email or phone, already on file, must equal
 * destinationEmail/destinationPhone. See claimAsRecipient's own comment in
 * shipment.service.ts for the full reasoning (rulings 7 and 12 together).
 */
describe('the matching signal — an authenticated claim needs more than the link', () => {
  it('an account whose own email/phone match neither destination field is refused, with a generic message', async () => {
    const s = await book();
    const stranger = await registerUser(`rlnomatch_${uniq()}@example.com`);

    const attempt = await claim(stranger.cookies, s.recipientTrackingToken);
    expect(attempt.status).toBe(400);
    expect(attempt.body.message).toMatch(/couldn't confirm this parcel is addressed to you/i);
    // Never an oracle: neither the real phone nor any fragment of it appears
    // anywhere in the response. The message names BOTH candidate fields
    // generically ("email or phone") rather than singling one out as the
    // one that failed — it never says which of the two (or that only one)
    // was wrong, which is the part that would otherwise leak a bit per try.
    const raw = JSON.stringify(attempt.body);
    expect(raw).not.toContain(RECIPIENT.phone);
    expect(raw).not.toContain('4445555');

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true, recipientClaimAttempts: true } });
    expect(row.recipientUserId).toBeNull();
    expect(row.recipientClaimAttempts).toBe(1);

    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'SHIPMENT_RECIPIENT_CLAIM_FAILED' }, orderBy: { createdAt: 'desc' } });
    expect(audit?.actorId).toBe(stranger.userId);
  });

  it('matching on phone alone (no email set on the account) succeeds', async () => {
    const s = await book();
    const recipient = await registerMatchingRecipient(`rlmatchphone_${uniq()}@example.com`);
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);
  });

  it('matching on email alone (a non-matching phone on the account) succeeds', async () => {
    const email = `rlmatchemail_${uniq()}@example.bz`;
    const s = await book(customer, { email });
    const recipient = await registerUser(email); // login email IS the matching signal here
    await ctx.prisma.user.update({ where: { id: recipient.userId }, data: { phone: '501-9998888' } }); // deliberately non-matching phone

    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);
  });

  it('phone matching is normalized — country code and separators do not have to match byte-for-byte', async () => {
    const s = await book();
    // RECIPIENT.phone is '501-4445555'; this is the same number with spaces
    // instead of dashes and no country code at all.
    const recipient = await registerMatchingRecipient(`rlnormphone_${uniq()}@example.com`, '444 5555');
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);
  });

  it('email matching is normalized — case does not have to match', async () => {
    const email = `rlnormemail_${uniq()}@example.bz`;
    const s = await book(customer, { email: email.toUpperCase() });
    const recipient = await registerUser(email); // stored lowercase, exactly as typed at registration
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);
  });

  it('five failed attempts lock the claim link for good, even for an account that would have matched', async () => {
    const s = await book();
    for (let i = 0; i < 5; i += 1) {
      const stranger = await registerUser(`rllock${i}_${uniq()}@example.com`);
      const attempt = await claim(stranger.cookies, s.recipientTrackingToken);
      expect(attempt.status).toBe(400);
    }

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientClaimAttempts: true } });
    expect(row.recipientClaimAttempts).toBe(5);

    const wouldHaveMatched = await registerMatchingRecipient(`rllocked_${uniq()}@example.com`);
    const lockedOut = await claim(wouldHaveMatched.cookies, s.recipientTrackingToken);
    expect(lockedOut.status).toBe(403);

    const finalRow = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientUserId: true } });
    expect(finalRow.recipientUserId).toBeNull();
  });

  it('a TEST/real simulation-boundary mismatch is never counted as a matching-signal attempt', async () => {
    const s = await book();
    const testRecipient = await registerMatchingRecipient(`rlboundaryattempt_${uniq()}@example.com`);
    await ctx.prisma.user.update({ where: { id: testRecipient.userId }, data: { isTest: true } });

    expect((await claim(testRecipient.cookies, s.recipientTrackingToken)).status).toBe(400);

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { recipientClaimAttempts: true } });
    expect(row.recipientClaimAttempts).toBe(0);
  });
});

/**
 * CLOSE-2: secure recipient access to the delivery (handoff) code, without
 * exposing it publicly — the gap left open on purpose by `recipientView()`
 * (see that method's own header). Two paths: a linked account reads it off
 * `shipping/incoming/:reference/delivery-code`; an unlinked recipient
 * exchanges an emailed, short-lived, single-use token via
 * `shipping/track/:token/delivery-code/{request,reveal}`. Neither path is
 * reachable from the token alone without the second, separately-delivered
 * secret, and the code itself is read straight from the row, never from a
 * response the public link could produce on its own.
 */
describe('the delivery code (CLOSE-2)', () => {
  const myDeliveryCode = (c: string[], reference: string) => get(c, `shipping/incoming/${reference}/delivery-code`);
  const requestCode = (token: string) => request(ctx.server).post(`/api/shipping/track/${token}/delivery-code/request`).send({});
  const revealCode = (token: string, revealToken: string) =>
    request(ctx.server).post(`/api/shipping/track/${token}/delivery-code/reveal`).send({ revealToken });

  async function handoffPinOf(shipmentId: string): Promise<string> {
    const leg = await ctx.prisma.shipmentLeg.findFirstOrThrow({
      where: { shipmentId, kind: { in: ['LAST_MILE', 'DIRECT'] }, status: { not: 'CANCELLED' } },
      select: { handoffPin: true },
    });
    return leg.handoffPin!;
  }

  it('a genuinely linked recipient reads their own delivery code', async () => {
    const s = await book();
    const recipient = await registerMatchingRecipient(`dccode_${uniq()}@example.com`);
    expect((await claim(recipient.cookies, s.recipientTrackingToken)).status).toBe(201);

    const res = await myDeliveryCode(recipient.cookies, s.reference);
    expect(res.status).toBe(200);
    expect(res.body.deliveryCode).toBe(await handoffPinOf(s.id));
  });

  it('(wrong state) an account that never claimed this shipment is denied the reveal — 404, never the code', async () => {
    const s = await book();
    const stranger = await registerUser(`dcstranger_${uniq()}@example.com`);

    const res = await myDeliveryCode(stranger.cookies, s.reference);
    expect(res.status).toBe(404);
    expect(findPinLeak(res.body, await handoffPinOf(s.id))).toBeNull();
  });

  it('an unlinked recipient requests the code by email and reveals it with the emailed token', async () => {
    const email = `dcunlinked_${uniq()}@example.bz`;
    const s = await book(customer, { email });

    const requested = await requestCode(s.recipientTrackingToken);
    expect(requested.status).toBe(201); // POST defaults to 201 (same convention as `claim` above)
    // The request response itself never carries the reveal token or the
    // code — only the (simulated) email does (`toEqual` above already pins
    // the full, minimal shape). The test reads the row directly to stand in
    // for "received the email," the same way other specs read
    // handoffPin/pickupPin straight off the row rather than intercepting an
    // SMS.
    expect(requested.body).toEqual({ requested: true });

    const row = await ctx.prisma.shipment.findUniqueOrThrow({
      where: { id: s.id },
      select: { deliveryCodeRevealToken: true, deliveryCodeRevealTokenExpiresAt: true },
    });
    expect(row.deliveryCodeRevealToken).toBeTruthy();
    expect(row.deliveryCodeRevealTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());

    const revealed = await revealCode(s.recipientTrackingToken, row.deliveryCodeRevealToken!);
    expect(revealed.status).toBe(201);
    expect(revealed.body.deliveryCode).toBe(await handoffPinOf(s.id));

    // Single-use: the same token cannot be replayed.
    const replay = await revealCode(s.recipientTrackingToken, row.deliveryCodeRevealToken!);
    expect(replay.status).toBe(400);

    // CLOSE-19: the audit row records the actual send outcome, not just that
    // a request happened. The test environment's default EMAIL_PROVIDER is
    // `console`, so a genuine send here is `delivered: true, outcome: 'simulated'`.
    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED', newValue: { path: ['shipmentId'], equals: s.id } },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.newValue).toMatchObject({ delivered: true, outcome: 'simulated' });
  });

  it('CLOSE-19: a delivery-code email that fails to send is recorded as failed, not as a bare request', async () => {
    const email = `dcfailed_${uniq()}@example.bz`;
    const s = await book(customer, { email });

    const emailService = ctx.app.get(EmailService);
    const spy = vi
      .spyOn(emailService, 'sendDetailed')
      .mockResolvedValueOnce({ delivered: false, outcome: 'provider_error' });

    // Same neutral response as a genuine send — a failed send must not leak
    // through the response shape either (see the cooldown case above).
    const res = await requestCode(s.recipientTrackingToken);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ requested: true });
    spy.mockRestore();

    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED', newValue: { path: ['shipmentId'], equals: s.id } },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.newValue).toMatchObject({ delivered: false, outcome: 'provider_error' });
  });

  it('(wrong state) an incorrect reveal token is rejected, and never reveals the code', async () => {
    const email = `dcwrongtoken_${uniq()}@example.bz`;
    const s = await book(customer, { email });
    expect((await requestCode(s.recipientTrackingToken)).status).toBe(201);

    const attempt = await revealCode(s.recipientTrackingToken, 'NOTTHEREALTOKEN1');
    expect(attempt.status).toBe(400);
    expect(findPinLeak(attempt.body, await handoffPinOf(s.id))).toBeNull();

    // The real token (from the genuine request above) is UNCHANGED by the
    // wrong guess and still works — no lockout on a guess against a
    // high-entropy token that was never typed by a human.
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { deliveryCodeRevealToken: true } });
    const real = await revealCode(s.recipientTrackingToken, row.deliveryCodeRevealToken!);
    expect(real.status).toBe(201);
  });

  it('requesting against a shipment with no destination email on file is a safe no-op, with the same response shape', async () => {
    const s = await book(); // RECIPIENT fixture carries no `email` override
    const res = await requestCode(s.recipientTrackingToken);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ requested: true });

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { deliveryCodeRevealToken: true } });
    expect(row.deliveryCodeRevealToken).toBeNull();

    // Edward-reported dead end: before the fix, this exact branch recorded
    // NOTHING — the one case the request can never be fulfilled was the one
    // case nobody, not an admin, not the sender, could later tell had ever
    // happened. Reuses the SAME action the real-send branch writes, with
    // `delivered: false` and an outcome distinguishing "no channel" from an
    // actual send failure (CLOSE-19's `provider_error`/etc. above).
    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPMENT_DELIVERY_CODE_EMAIL_REQUESTED', newValue: { path: ['shipmentId'], equals: s.id } },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.newValue).toMatchObject({ delivered: false, outcome: 'no_email_on_file' });
  });

  it('a wrong or expired link token behaves exactly like a miss on both delivery-code routes', async () => {
    const s = await book(customer, { email: `dcmiss_${uniq()}@example.bz` });
    const near = s.recipientTrackingToken as string;
    const flipped = (near[0] === 'A' ? 'B' : 'A') + near.slice(1);

    expect((await requestCode(flipped)).status).toBe(404);
    expect((await revealCode(flipped, 'WHATEVER12')).status).toBe(404);
  });
});

/**
 * Edward's reported gap was never that the code leaks — the audit above
 * confirms it does not — it was "there is no sufficiently reliable
 * alternative method of retrieving the code when it is needed." These four
 * describe blocks cover the rest of that fix: warn the sender at booking
 * (cheapest), let them add/correct the channel afterward, let an admin see
 * the gap exists, and prove none of that widens what the sender can see.
 */
describe('the booking-time warning for a missing recipient email (Edward-reported dead end)', () => {
  // Not `toEqual([...])`: this network's baseline coverage fixture
  // (seedBaselineCourierCoverage, permanently OFFLINE) independently adds
  // its OWN "no courier online" notice for STANN_CREEK/BELIZE to every
  // booking in this file, driver-availability concerns this card does not
  // touch — asserting the email notice is PRESENT (or absent) is the
  // precise claim, not asserting the whole array's exact contents.
  it('warns when the recipient has no email on file, and does not raise that specific warning when they do', async () => {
    const noEmail = await book(); // RECIPIENT fixture carries no email override
    expect(noEmail.fulfilmentNotices ?? []).toEqual(expect.arrayContaining([expect.stringMatching(/no email on file/i)]));

    const withEmail = await book(customer, { email: `bktw_${uniq()}@example.bz` });
    const notices: string[] = withEmail.fulfilmentNotices ?? [];
    expect(notices.some((n) => /no email on file/i.test(n))).toBe(false);
  });
});

describe('admin visibility of the gap (Edward-reported dead end, requirement 3)', () => {
  it('flags a shipment with no recipient email on the ops board, and the flag clears once one is added', async () => {
    const s = await book();
    const rowOf = async () => {
      const list = await get(admin, 'admin/logistics/shipments?pageSize=100');
      expect(list.status).toBe(200);
      return list.body.rows.find((r: { id: string }) => r.id === s.id);
    };
    expect((await rowOf()).noDeliverableCodeChannel).toBe(true);

    expect((await patch(customer, `shipping/${s.reference}/recipient-contact`, { email: `admflag_${uniq()}@example.bz` })).status).toBe(200);
    expect((await rowOf()).noDeliverableCodeChannel).toBe(false);
  });
});

describe("the sender's own recovery path: updateRecipientContact (Edward-reported dead end, requirement 2)", () => {
  it("adding an email after booking is what actually makes the unlinked recipient's request/reveal flow work — it was a genuine dead end before this", async () => {
    const s = await book(); // no email on file: the unlinked flow has nothing to send to yet
    const email = `recov_${uniq()}@example.bz`;

    const upd = await patch(customer, `shipping/${s.reference}/recipient-contact`, { email });
    expect(upd.status).toBe(200);
    expect(upd.body.reference).toBe(s.reference);

    const requested = await request(ctx.server).post(`/api/shipping/track/${s.recipientTrackingToken}/delivery-code/request`).send({});
    expect(requested.status).toBe(201);
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { deliveryCodeRevealToken: true } });
    // Before the email existed, this exact call left `deliveryCodeRevealToken`
    // null (asserted above in the no-destination-email test) — the only
    // thing that changed between the two is this endpoint.
    expect(row.deliveryCodeRevealToken).toBeTruthy();

    const revealed = await request(ctx.server)
      .post(`/api/shipping/track/${s.recipientTrackingToken}/delivery-code/reveal`)
      .send({ revealToken: row.deliveryCodeRevealToken });
    expect(revealed.status).toBe(201);
    expect(revealed.body.deliveryCode).toBeTruthy();
  });

  it('(wrong state) a stranger cannot update another customer\'s shipment — 404, and nothing changes', async () => {
    const s = await book();
    const stranger = await registerUser(`rcstranger_${uniq()}@example.com`);
    const res = await patch(stranger.cookies, `shipping/${s.reference}/recipient-contact`, { email: `rcstrange_${uniq()}@example.bz` });
    expect(res.status).toBe(404);
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { destinationEmail: true } });
    expect(row.destinationEmail).toBeNull();
  });

  it('refuses an empty update', async () => {
    const s = await book();
    expect((await patch(customer, `shipping/${s.reference}/recipient-contact`, {})).status).toBe(400);
  });

  it('refuses a shipment that has already finished', async () => {
    const s = await book();
    await ctx.prisma.shipment.update({ where: { id: s.id }, data: { status: 'DELIVERED' } });
    const res = await patch(customer, `shipping/${s.reference}/recipient-contact`, { email: `toolate_${uniq()}@example.bz` });
    expect(res.status).toBe(400);
  });

  describe('required negative: the self-redirect guard, and the sender still cannot obtain the code through anything added here', () => {
    it("refuses the recipient's new email equalling the sender's own account email", async () => {
      const s = await book();
      const senderRow = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { customerUserId: true } });
      const sender = await ctx.prisma.user.findUniqueOrThrow({ where: { id: senderRow.customerUserId! } });

      const res = await patch(customer, `shipping/${s.reference}/recipient-contact`, { email: sender.email });
      expect(res.status).toBe(400);

      // Refused, not silently ignored: the field this endpoint exists to
      // add is still unset.
      const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, select: { destinationEmail: true } });
      expect(row.destinationEmail).toBeNull();
    });

    it("the sender's own view of the shipment never carries the delivery code, before or after correcting the recipient's contact details", async () => {
      const s = await book();
      const correctedEmail = `genuine_${uniq()}@example.bz`; // a real third-party address, not the sender's own
      expect((await patch(customer, `shipping/${s.reference}/recipient-contact`, { email: correctedEmail })).status).toBe(200);

      const mine = await get(customer, `shipping/${s.reference}`);
      expect(mine.status).toBe(200);
      const leg = await ctx.prisma.shipmentLeg.findFirstOrThrow({
        where: { shipmentId: s.id, kind: { in: ['LAST_MILE', 'DIRECT'] }, status: { not: 'CANCELLED' } },
        select: { handoffPin: true },
      });
      // MDF-1040's own guarantee, re-asserted after this card's write path
      // specifically: correcting recipient contact details is not a new
      // route to the code.
      expect(findPinLeak(mine.body, leg.handoffPin!)).toBeNull();
      for (const l of mine.body.legs as Array<{ handoffPin: string | null }>) expect(l.handoffPin).toBeNull();
    });
  });
});
