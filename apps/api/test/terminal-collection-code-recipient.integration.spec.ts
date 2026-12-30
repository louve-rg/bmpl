/**
 * MDF-709 (TERM-CODE-API), critical: without this, the collection journey
 * cannot be completed by a real person no matter how good the terminal
 * screen is — the recipient had no way to obtain the code a terminal
 * operator asks them for. `serialize()`'s own `collectionCode` field
 * already reaches a CUSTOMER audience (never STAFF), but `track()`'s
 * CUSTOMER check is the SENDER only; a linked recipient got the same 404 a
 * stranger would, and an unlinked recipient (holding only the public
 * tracking token) had no reveal path at all — there was never a handoff
 * code for a shipment that ends at a hub.
 *
 * Four pieces, four groups of tests below: the linked recipient's own
 * read; the unlinked two-step request/reveal; the AWAITING_COLLECTION
 * notification; and that STAFF still never sees the code (unchanged,
 * re-asserted rather than assumed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, findPinLeak, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const postPublic = (p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `SP ${tag}`;
  const destinationCity = `BC ${tag}`;
  const origin = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}O`, name: `San Pedro Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: originCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1500,
  });
  const destination = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}D`, name: `Belize City Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: destinationCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(origin.status).toBe(201);
  expect(destination.status).toBe(201);
  const route = await post(admin, 'admin/logistics/routes', {
    originHubId: origin.body.id, destinationHubId: destination.body.id, mode: 'SEA',
    durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  });
  expect(route.status).toBe(201);
  return { originHubId: origin.body.id as string, destinationHubId: destination.body.id as string, originCity, destinationCity };
}

async function fundedSenderWithId() {
  const { cookies, userId } = await registerUser(`sender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'MDF-709 test fixture.' });
  return { cookies, userId };
}
async function fundedSender() {
  return (await fundedSenderWithId()).cookies;
}

/** Ends AT the destination hub — no LAST_MILE, so the journey closes with
 *  recordCollection, never a door handoff. The one shape this card's gap
 *  actually concerns. An optional `destinationEmail` lets the
 *  email-on-file tests exercise the real send, same as every other
 *  optional destination field. */
async function bookDoorToHub(cookies: string[], net: { originCity: string; destinationHubId: string }, destinationEmail?: string) {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_HUB',
    origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { hubId: net.destinationHubId, name: 'Recipient', phone: '501-4445555', ...(destinationEmail ? { email: destinationEmail } : {}) },
    preferredMode: 'SEA',
    description: 'One box',
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
async function pinOf(legId: string) {
  return (await ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId }, select: { handoffPin: true } })).handoffPin!;
}
async function completeFirstMileAsAdmin(legId: string) {
  expect((await post(admin, `admin/logistics/legs/${legId}/start`, {})).status).toBe(201);
  const r = await post(admin, `admin/logistics/legs/${legId}/handoff`, { pin: await pinOf(legId), receivedByName: 'Counter staff' });
  expect(r.status).toBe(201);
  return r.body;
}

/** Drives an already-BOOKED DOOR_TO_HUB shipment all the way to
 *  AWAITING_COLLECTION. Separate from booking so a test can claim the
 *  recipient in between, the way a real sender shares the link before the
 *  parcel ever arrives. */
async function driveToAwaitingCollection(shipmentId: string) {
  const rows = await legsOf(shipmentId);
  await completeFirstMileAsAdmin(rows.find((l) => l.kind === 'FIRST_MILE')!.id);
  const lineHaul = (await legsOf(shipmentId)).find((l) => l.kind === 'LINE_HAUL')!;
  expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/depart`, {})).status).toBe(201);
  expect((await post(admin, `admin/logistics/legs/${lineHaul.id}/arrive`)).status).toBe(201);
  const done = await post(admin, `admin/logistics/legs/${lineHaul.id}/handoff`, { pin: await pinOf(lineHaul.id), receivedByName: 'Counter staff' });
  expect(done.status).toBe(201);
  expect(done.body.status).toBe('AWAITING_COLLECTION');
  return done.body;
}

async function bookedAwaitingCollection(cookies: string[], net: { originCity: string; destinationHubId: string }) {
  const booked = await bookDoorToHub(cookies, net);
  return driveToAwaitingCollection(booked.id);
}

/** A registered account genuinely linked as the shipment's recipient via
 *  the real claim endpoint — same matching-by-phone pattern
 *  shipment-availability-windows.integration.spec.ts already established. */
async function claimedRecipient(shipment: { recipientTrackingToken: string }, email: string) {
  const r = await registerUser(email);
  await ctx.prisma.user.update({ where: { id: r.userId }, data: { phone: '501-4445555' } });
  const claimed = await post(r.cookies, `shipping/track/${shipment.recipientTrackingToken}/claim`, {});
  expect(claimed.status).toBe(201);
  return r;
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

describe('MDF-709 piece 1: GET shipping/incoming/:reference/collection-code — the linked recipient', () => {
  it('a genuinely linked recipient reads the real code once AWAITING_COLLECTION, matching the DB row', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const booked = await bookDoorToHub(senderCookies, net);
    const recipient = await claimedRecipient(booked, `recip_${uniq()}@example.com`);
    await driveToAwaitingCollection(booked.id);

    const res = await get(recipient.cookies, `shipping/incoming/${booked.reference}/collection-code`);
    expect(res.status).toBe(200);
    expect(res.body.reference).toBe(booked.reference);
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: booked.id }, select: { collectionPin: true } });
    expect(res.body.collectionCode).toBe(row.collectionPin);
    expect(res.body.collectionCode).not.toBeNull();
  });

  it('returns null, not an error, before the shipment reaches AWAITING_COLLECTION', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const booked = await bookDoorToHub(senderCookies, net);
    const recipient = await claimedRecipient(booked, `recipearly_${uniq()}@example.com`);

    const res = await get(recipient.cookies, `shipping/incoming/${booked.reference}/collection-code`);
    expect(res.status).toBe(200);
    expect(res.body.collectionCode).toBeNull();
  });

  it('a stranger (not the linked recipient) gets 404, not the code', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const shipment = await bookedAwaitingCollection(senderCookies, net);
    const stranger = await registerUser(`strangercc_${uniq()}@example.com`);

    const res = await get(stranger.cookies, `shipping/incoming/${shipment.reference}/collection-code`);
    expect(res.status).toBe(404);
  });

  it('the sender themself (not the recipient) also gets 404 from this route', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const shipment = await bookedAwaitingCollection(senderCookies, net);

    const res = await get(senderCookies, `shipping/incoming/${shipment.reference}/collection-code`);
    expect(res.status).toBe(404);
  });
});

describe('MDF-709 piece 2: the unlinked recipient, token-gated request/reveal', () => {
  it('with no destinationEmail on file, request still answers {requested:true} and leaves no reveal token to use', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const shipment = await bookedAwaitingCollection(senderCookies, net);

    const reqRes = await postPublic(`shipping/track/${shipment.recipientTrackingToken}/collection-code/request`);
    expect(reqRes.status).toBe(201);
    expect(reqRes.body).toEqual({ requested: true });

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id }, select: { collectionCodeRevealToken: true } });
    expect(row.collectionCodeRevealToken).toBeNull();

    // Edward-reported dead end: before the fix, this exact case (no
    // destinationEmail, so the request can never be fulfilled) recorded
    // NOTHING — the neutral response above hid it from the caller by
    // design, but nothing hid it from an entitled admin either, because
    // nothing was ever written to look at. Now it is: the SAME action the
    // real-send branch writes, with `delivered: false` and an outcome that
    // distinguishes "no channel" from an actual send failure.
    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPMENT_COLLECTION_CODE_EMAIL_REQUESTED', newValue: { path: ['shipmentId'], equals: shipment.id } },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.newValue).toMatchObject({ delivered: false, outcome: 'no_email_on_file' });
  });

  it('with a destinationEmail on file, the request emails a working reveal token that is single-use', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const destEmail = `dest_${uniq()}@example.com`;
    const booked = await bookDoorToHub(senderCookies, net, destEmail);
    await driveToAwaitingCollection(booked.id);

    const reqRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/request`);
    expect(reqRes.status).toBe(201);

    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: destEmail });
    expect(inbox.status).toBe(200);
    const revealToken = /: ([A-Z0-9]{10})/.exec(inbox.body.body)?.[1];
    expect(revealToken).toBeDefined();

    // URGENT fix, Stanley: the token is NOT the collection code — a
    // recipient told to give it "at the counter" would walk the clerk
    // into a wrong-code refusal, burning one of DELIVERY_PIN_MAX_ATTEMPTS
    // with no terminal-side unlock at all. The email must say to use the
    // token on the tracking page, never at a counter or with staff.
    const emailBody = (inbox.body.body as string).toLowerCase();
    expect(emailBody).not.toContain('counter');
    expect(emailBody).not.toContain('give this code');
    expect(emailBody).not.toContain('give this to');
    expect(emailBody).toContain('tracking page');

    const revealRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(revealRes.status).toBe(201);
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: booked.id }, select: { collectionPin: true } });
    expect(revealRes.body.collectionCode).toBe(row.collectionPin);

    // Single-use: the same token again is refused.
    const reuse = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(reuse.status).toBe(400);
  });

  it('an invalid or made-up reveal token is refused', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const shipment = await bookedAwaitingCollection(senderCookies, net);
    const res = await postPublic(`shipping/track/${shipment.recipientTrackingToken}/collection-code/reveal`, { revealToken: 'NOTAREALTOKN' });
    expect(res.status).toBe(400);
  });

  it('a nonexistent tracking token gets 404 on both request and reveal', async () => {
    const res1 = await postPublic('shipping/track/NOSUCHTOKEN00/collection-code/request');
    expect(res1.status).toBe(404);
    const res2 = await postPublic('shipping/track/NOSUCHTOKEN00/collection-code/reveal', { revealToken: 'WHATEVER123' });
    expect(res2.status).toBe(404);
  });
});

describe('MDF-709 piece 3: the linked recipient is notified at AWAITING_COLLECTION', () => {
  it('fires an in-app notification to the recipient, and it never contains the actual code', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const booked = await bookDoorToHub(senderCookies, net);
    const recipient = await claimedRecipient(booked, `recipnotif_${uniq()}@example.com`);
    await driveToAwaitingCollection(booked.id);

    const recipientNotif = await ctx.prisma.notificationRecipient.findFirst({
      where: { userId: recipient.userId },
      include: { notification: true },
      orderBy: { id: 'desc' },
    });
    expect(recipientNotif).not.toBeNull();
    expect(recipientNotif!.notification.event).toBe('SHIPMENT_STATUS');

    const code = (await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: booked.id }, select: { collectionPin: true } })).collectionPin!;
    expect(findPinLeak(recipientNotif!.notification, code)).toBeNull();
  });

  it('does not crash and sends only the sender-side notification when there is no linked recipient at all', async () => {
    const net = await makeNetwork();
    const { cookies: senderCookies, userId: senderId } = await fundedSenderWithId();
    await bookedAwaitingCollection(senderCookies, net);

    const senderNotif = await ctx.prisma.notificationRecipient.findFirst({
      where: { userId: senderId },
      orderBy: { id: 'desc' },
    });
    expect(senderNotif).not.toBeNull();
  });
});

describe('MDF-719 (TERM-UNLINKED-NOTIFY): an unlinked recipient with an email on file is told by email', () => {
  it('emails the on-file destinationEmail at AWAITING_COLLECTION, pointing at the tracking page, never the code', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const destEmail = `unlinked_${uniq()}@example.com`;
    const booked = await bookDoorToHub(senderCookies, net, destEmail);

    await driveToAwaitingCollection(booked.id);

    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: destEmail });
    expect(inbox.status).toBe(200);
    expect(inbox.body.subject).toContain(booked.reference);

    const emailBody = inbox.body.body as string;
    expect(emailBody).toContain(`/track/${booked.recipientTrackingToken}`);
    const code = (await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: booked.id }, select: { collectionPin: true } })).collectionPin!;
    expect(emailBody).not.toContain(code);

    const auditRow = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPMENT_COLLECTION_READY_EMAIL_SENT' },
      orderBy: { id: 'desc' },
    });
    expect(auditRow).not.toBeNull();
    expect((auditRow!.newValue as { reference: string }).reference).toBe(booked.reference);
  });

  it('with no destinationEmail on file, still just a no-op — no crash, no email, no audit row', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const before = await ctx.prisma.auditLog.count({ where: { action: 'SHIPMENT_COLLECTION_READY_EMAIL_SENT' } });

    await bookedAwaitingCollection(senderCookies, net);

    const after = await ctx.prisma.auditLog.count({ where: { action: 'SHIPMENT_COLLECTION_READY_EMAIL_SENT' } });
    expect(after).toBe(before);
  });

  it('a LINKED recipient gets the in-app nudge, not this email — no audit row fires for a linked recipient', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const destEmail = `linkedignored_${uniq()}@example.com`;
    const booked = await bookDoorToHub(senderCookies, net, destEmail);
    await claimedRecipient(booked, `reciplinked_${uniq()}@example.com`);
    const before = await ctx.prisma.auditLog.count({ where: { action: 'SHIPMENT_COLLECTION_READY_EMAIL_SENT' } });

    await driveToAwaitingCollection(booked.id);

    const after = await ctx.prisma.auditLog.count({ where: { action: 'SHIPMENT_COLLECTION_READY_EMAIL_SENT' } });
    expect(after).toBe(before);
  });
});

describe('MDF-709 piece 4: STAFF still never sees the collection code (re-asserted, not assumed)', () => {
  it('a staff track() read keeps collectionCode null at AWAITING_COLLECTION', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const shipment = await bookedAwaitingCollection(senderCookies, net);

    const staffRead = await get(admin, `admin/logistics/shipments/${shipment.reference}`);
    expect(staffRead.status).toBe(200);
    expect(staffRead.body.collectionCode).toBeNull();
    const code = (await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipment.id }, select: { collectionPin: true } })).collectionPin!;
    expect(findPinLeak(staffRead.body, code)).toBeNull();
  });
});

/**
 * MDF-926: `serialize()`'s own CUSTOMER audience got the FAILED-lockout
 * null-and-explain treatment in this card's first fix. These two routes
 * are different, narrower endpoints — `recipientCollectionCode` and
 * `revealCollectionCode` above — that never got the same gate, so a
 * locked-out recipient asking either one was still handed the real,
 * no-longer-valid PIN. The lockout exists to stop guessing; handing the
 * code out anyway makes it meaningless for the two paths an actual
 * recipient uses (the sender/staff serialize() path was the least exposed
 * of the three). Both close the same way: null the code, add one coarse
 * sentence, never a count or a status string — a reveal token holder is
 * the LEAST authenticated of the three readers, so the oracle discipline
 * matters most here.
 */
describe('MDF-926 piece 5: a locked-out recipient gets neither code through either path, and the same coarse sentence', () => {
  async function lockOut(shipmentId: string) {
    const real = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { collectionPin: true } }).then((s) => s.collectionPin!);
    const wrong = real === '0000' ? '1111' : '0000';
    for (let i = 0; i < 6; i++) {
      await post(admin, `admin/logistics/shipments/${shipmentId}/collect`, { collectedByName: 'Maria Cruz', code: wrong });
    }
    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } })).collectionVerificationStatus).toBe('FAILED');
    return real;
  }

  it('a linked recipient reading their own code once locked gets null and the sentence, never the real code', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const booked = await bookDoorToHub(senderCookies, net);
    const recipient = await claimedRecipient(booked, `reciplocked_${uniq()}@example.com`);
    await driveToAwaitingCollection(booked.id);
    const real = await lockOut(booked.id);

    const res = await get(recipient.cookies, `shipping/incoming/${booked.reference}/collection-code`);
    expect(res.status).toBe(200);
    // Exact key set, not just "the two fields I expect are absent" -- a
    // test that enumerates what must be PRESENT fails on ANY future field
    // added to this response, named or not, instead of relying on the
    // author having imagined every leak shape in advance.
    expect(Object.keys(res.body).sort()).toEqual(['collectionCode', 'collectionHoldMessage', 'reference']);
    expect(res.body.collectionCode).toBeNull();
    expect(res.body.collectionHoldMessage).toMatch(/staff|administrator|support/i);
    // findPinLeak (BMPL-348 / SEC-1): a stringify+substring scan can collide
    // with digits inside an unrelated field (e.g. the reference) by chance.
    expect(findPinLeak(res.body, real)).toBeNull();
  });

  it('the unlinked reveal path answers the same way once locked, even for a token requested before the lockout', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const destEmail = `revealocked_${uniq()}@example.com`;
    const booked = await bookDoorToHub(senderCookies, net, destEmail);
    await driveToAwaitingCollection(booked.id);

    // Real-world order: the recipient (or anyone holding the same link)
    // emails themselves a reveal token, THEN burns the five wrong attempts
    // at the counter before ever using it.
    const reqRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/request`);
    expect(reqRes.status).toBe(201);
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: destEmail });
    const revealToken = /: ([A-Z0-9]{10})/.exec(inbox.body.body)?.[1];
    expect(revealToken).toBeDefined();

    const real = await lockOut(booked.id);

    const revealRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(revealRes.status).toBe(201);
    // Exact key set -- the same closed assertion as the linked-recipient
    // test above. A reveal token holder is the least-authenticated of the
    // three readers, so this is the one response that must never acquire
    // an attempt count, a remaining-tries hint, or the raw verification
    // status, under ANY future field name, not just the two named here.
    expect(Object.keys(revealRes.body).sort()).toEqual(['collectionCode', 'collectionHoldMessage', 'reference']);
    expect(revealRes.body.collectionCode).toBeNull();
    expect(revealRes.body.collectionHoldMessage).toMatch(/staff|administrator|support/i);
    // findPinLeak (BMPL-348 / SEC-1), same reason as above.
    expect(findPinLeak(revealRes.body, real)).toBeNull();
  });
});

/**
 * MDF-941: before this fix, `revealCollectionCode` consumed the single-use
 * reveal token BEFORE checking the lockout, on every call — including the
 * one above that only ever gets the null+sentence answer. A locked-out
 * recipient who reveals once (getting nothing usable) had already burned
 * their one mailed token, and needed staff to send a brand new email after
 * clearing the hold even though the original token was still unexpired.
 * The fix exempts ONLY the lockout branch from consuming the token; every
 * other null-reason (not yet AWAITING_COLLECTION, already collected,
 * grandfathered) must keep consuming it exactly as before.
 */
describe('MDF-941: the lockout branch alone spares the reveal token, so it survives for reuse', () => {
  async function lockOut(shipmentId: string) {
    const real = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { collectionPin: true } }).then((s) => s.collectionPin!);
    const wrong = real === '0000' ? '1111' : '0000';
    for (let i = 0; i < 6; i++) {
      await post(admin, `admin/logistics/shipments/${shipmentId}/collect`, { collectedByName: 'Maria Cruz', code: wrong });
    }
    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } })).collectionVerificationStatus).toBe('FAILED');
    return real;
  }

  it('the same reveal token still works after staff clears the lockout, within its original TTL', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const destEmail = `survives_${uniq()}@example.com`;
    const booked = await bookDoorToHub(senderCookies, net, destEmail);
    await driveToAwaitingCollection(booked.id);

    const reqRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/request`);
    expect(reqRes.status).toBe(201);
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: destEmail });
    const revealToken = /: ([A-Z0-9]{10})/.exec(inbox.body.body)?.[1];
    expect(revealToken).toBeDefined();

    const real = await lockOut(booked.id);

    // First reveal while locked: null + the coarse sentence, as piece 5
    // above already covers. The point of THIS test is what happens to the
    // token itself.
    const whileLocked = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(whileLocked.status).toBe(201);
    expect(whileLocked.body.collectionCode).toBeNull();

    const tokenRow = await ctx.prisma.shipment.findUniqueOrThrow({
      where: { id: booked.id },
      select: { collectionCodeRevealToken: true },
    });
    expect(tokenRow.collectionCodeRevealToken).toBe(revealToken);

    const unlock = await post(admin, `admin/logistics/shipments/${booked.id}/unlock-collection`, {
      note: 'Confirmed with the recipient by phone; code is correct.',
    });
    expect(unlock.status).toBe(201);

    // Same token, no new request — this is the whole point.
    const afterUnlock = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(afterUnlock.status).toBe(201);
    expect(afterUnlock.body.collectionCode).toBe(real);

    // And now it IS spent — the lockout exemption is one free pass through
    // the locked window, not a second single-use grant.
    const reuse = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(reuse.status).toBe(400);
  });

  it('every other null-reason still consumes the token as before — not yet AWAITING_COLLECTION', async () => {
    const net = await makeNetwork();
    const senderCookies = await fundedSender();
    const destEmail = `stillconsumed_${uniq()}@example.com`;
    const booked = await bookDoorToHub(senderCookies, net, destEmail);
    // Deliberately NOT driven to AWAITING_COLLECTION yet.

    const reqRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/request`);
    expect(reqRes.status).toBe(201);
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: destEmail });
    const revealToken = /: ([A-Z0-9]{10})/.exec(inbox.body.body)?.[1];
    expect(revealToken).toBeDefined();

    const revealRes = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(revealRes.status).toBe(201);
    expect(revealRes.body.collectionCode).toBeNull();

    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: booked.id }, select: { collectionCodeRevealToken: true } });
    expect(row.collectionCodeRevealToken).toBeNull();

    const reuse = await postPublic(`shipping/track/${booked.recipientTrackingToken}/collection-code/reveal`, { revealToken });
    expect(reuse.status).toBe(400);
  });
});


describe('MDF-1875: correcting a recipient cuts off a linked account that no longer matches', () => {
  async function linkedByEmail() {
    const net = await makeNetwork();
    const sender = await fundedSender();
    const wrongEmail = `wrong_${uniq()}@example.com`;
    const booked = await bookDoorToHub(sender, net, wrongEmail);
    const linked = await registerUser(wrongEmail);
    expect((await post(linked.cookies, `shipping/track/${booked.recipientTrackingToken}/claim`, {})).status).toBe(201);
    const correct = (body: object) =>
      request(ctx.server).patch(`/api/shipping/${booked.reference}/recipient-contact`).set('Cookie', sender).send(body);
    const read = () => get(linked.cookies, `shipping/incoming/${booked.reference}/collection-code`);
    const linkedId = async () => (await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: booked.id } })).recipientUserId;
    return { booked, linked, correct, read, linkedId };
  }

  it('unlinks the wrong account, which can no longer read the code, and lets the right one link', async () => {
    const { booked, linked, correct, read } = await linkedByEmail();
    const rightEmail = `right_${uniq()}@example.com`;
    expect((await correct({ email: rightEmail })).status).toBe(200);
    await driveToAwaitingCollection(booked.id);
    expect((await read()).status).toBe(404);
    expect((await post(linked.cookies, `shipping/track/${booked.recipientTrackingToken}/claim`, {})).status).toBe(400);
    const right = await registerUser(rightEmail);
    expect((await post(right.cookies, `shipping/track/${booked.recipientTrackingToken}/claim`, {})).status).toBe(201);
    const audit = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_RECIPIENT_CONTACT_UPDATED' } })).find(
      (a) => (a.newValue as { shipmentId?: string }).shipmentId === booked.id,
    );
    expect((audit!.newValue as { unlinkedRecipientUserId?: string }).unlinkedRecipientUserId).toBe(linked.userId);
  });

  it('keeps an account that still matches on phone, and ignores a name-only or case-only change', async () => {
    const { linked, correct, linkedId } = await linkedByEmail();
    expect((await correct({ name: 'New Name' })).status).toBe(200);
    const email = (await ctx.prisma.user.findUniqueOrThrow({ where: { id: linked.userId } })).email;
    expect((await correct({ email: email.toUpperCase() })).status).toBe(200);
    expect(await linkedId()).toBe(linked.userId);
    await ctx.prisma.user.update({ where: { id: linked.userId }, data: { phone: '501-4445555' } });
    expect((await correct({ email: `other_${uniq()}@example.com` })).status).toBe(200);
    expect(await linkedId()).toBe(linked.userId);
  });
});

describe('MDF-1875: unlinking a recipient also replaces the codes they could read', () => {
  const codes = async (shipmentId: string) => {
    const s = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, include: { legs: true } });
    return {
      s,
      collection: s.collectionPin,
      delivery: s.legs.find((l) => l.kind === 'LAST_MILE' || l.kind === 'DIRECT')?.handoffPin,
      pickup: s.legs.map((l) => l.pickupPin),
    };
  };
  const inbox = async (email: string) => (await request(ctx.server).get('/api/dev/emails/latest').query({ email })).body?.body as string | undefined;
  const audits = async (shipmentId: string, action: 'SHIPMENT_RECIPIENT_UNLINKED' | 'SHIPMENT_RECIPIENT_INSTRUCTION_SENT') =>
    (await ctx.prisma.auditLog.findMany({ where: { action } })).filter((a) => (a.newValue as { shipmentId?: string }).shipmentId === shipmentId);

  async function doorToDoorLinked() {
    const net = await makeNetwork();
    const sender = await fundedSender();
    const wrongEmail = `wrongd_${uniq()}@example.com`;
    const r = await post(sender, 'shipping', {
      service: 'DOOR_TO_DOOR',
      origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
      destination: { district: 'BELIZE', city: net.destinationCity, address: '5 Front Street', name: 'Recipient', phone: '501-4445555', email: wrongEmail },
      preferredMode: 'SEA',
      description: 'One box',
      payWithWallet: true,
    });
    expect(r.status).toBe(201);
    const wrong = await registerUser(wrongEmail);
    expect((await post(wrong.cookies, `shipping/track/${r.body.recipientTrackingToken}/claim`, {})).status).toBe(201);
    const read = () => get(wrong.cookies, `shipping/incoming/${r.body.reference}/delivery-code`);
    const correct = (body: object) => request(ctx.server).patch(`/api/shipping/${r.body.reference}/recipient-contact`).set('Cookie', sender).send(body);
    return { booked: r.body, sender, wrong, wrongEmail, read, correct };
  }

  it('automatic: new delivery and collection codes, pickup code and counters untouched, instruction sent, audited as the system', async () => {
    const { booked, read, correct } = await doorToDoorLinked();
    const before = await codes(booked.id);
    expect((await read()).body.deliveryCode).toBe(before.delivery);
    await ctx.prisma.shipmentLeg.updateMany({ where: { shipmentId: booked.id }, data: { handoffPinAttempts: 3 } });
    await ctx.prisma.shipment.update({ where: { id: booked.id }, data: { collectionPinAttempts: 2 } });

    const rightEmail = `rightd_${uniq()}@example.com`;
    expect((await correct({ email: rightEmail })).status).toBe(200);

    const after = await codes(booked.id);
    expect(after.delivery).not.toBe(before.delivery);
    expect(after.collection).not.toBe(before.collection);
    expect(after.pickup).toEqual(before.pickup);
    expect(after.s.collectionPinAttempts).toBe(2);
    expect(after.s.legs.every((l) => l.handoffPinAttempts === 3)).toBe(true);
    expect((await read()).status).toBe(404);

    const mail = await inbox(rightEmail);
    expect(mail).toContain(`/track/${booked.recipientTrackingToken}`);
    expect(findPinLeak(mail, after.delivery!)).toBeNull();
    const [row] = await audits(booked.id, 'SHIPMENT_RECIPIENT_UNLINKED');
    expect(row!.actorId).toBeNull();
    expect(row!.newValue).toMatchObject({ cause: 'SENDER_CONTACT_CHANGE', deliveryCodeReplaced: true, collectionCodeReplaced: true });
    expect((await audits(booked.id, 'SHIPMENT_RECIPIENT_INSTRUCTION_SENT'))[0]!.newValue).toMatchObject({ outcome: 'simulated' });
  });

  it('staff: clears the link and the contact that matched, so the same account cannot link again', async () => {
    const { booked, sender, wrong, read } = await doorToDoorLinked();
    const before = await codes(booked.id);
    const unlink = (cookies: string[], body: object) => post(cookies, `admin/logistics/shipments/${booked.id}/unlink-recipient`, body);
    expect((await unlink(sender, { note: 'Wrong person.' })).status).toBe(403);
    expect((await unlink(wrong.cookies, { note: 'Let me off.' })).status).toBe(403);
    expect((await unlink(admin, {})).status).toBe(400);

    const res = await unlink(admin, { note: 'Sender reports a stranger linked this parcel.' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ shipmentId: booked.id, reference: booked.reference, instructionSent: false });
    const after = await codes(booked.id);
    expect(after.s.recipientUserId).toBeNull();
    expect(after.s.destinationEmail).toBeNull();
    expect(after.s.destinationPhone).toBe('501-4445555'); // not what matched
    expect(after.delivery).not.toBe(before.delivery);
    expect((await read()).status).toBe(404);
    expect((await post(wrong.cookies, `shipping/track/${booked.recipientTrackingToken}/claim`, {})).status).toBe(400);
    const [row] = await audits(booked.id, 'SHIPMENT_RECIPIENT_UNLINKED');
    expect(row!.actorId).not.toBeNull();
    expect(row!.reason).toBe('Sender reports a stranger linked this parcel.');
    expect((await unlink(admin, { note: 'Again, to check.' })).status).toBe(400);
  });
});
