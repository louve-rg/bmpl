/**
 * MDF-718 (TERM-UNLOCK-REQ): before this, a locked collection
 * (`collectionVerificationStatus: 'FAILED'`) could only ever be unlocked by
 * an admin holding `logistics.operate` — a terminal company's own staff had
 * no in-system way to ask for that. This is a REQUEST, never the unlock
 * itself: the owner's explicit reading to avoid is a MANAGER performing the
 * unlock; the gap is a MANAGER-initiated request, and the approval stays
 * exactly where it was (`ShippingController.unlockCollection`,
 * `logistics.operate`, proven unchanged by `shipping.integration.spec.ts`'s
 * own "collecting from a terminal" suite, not re-proven here).
 *
 * This file proves, each with a test that fails on the guard it names
 * removed (confirmed by hand, not merely asserted — see the inline notes):
 *  - only an ACTIVE MANAGER may request (an OPERATOR, and a non-member, are
 *    both refused — `assertActiveMemberRole`, MDF-698's own mechanism, not
 *    a new permission);
 *  - only for a shipment at a hub the MANAGER actually holds a location
 *    grant for (`assertStaffLocationAccess` — a manager elsewhere is
 *    refused even though they ARE a MANAGER somewhere);
 *  - the request changes nothing about the lock itself;
 *  - the request is audited with the actor and the reason;
 *  - the request reaches an admin who can actually act on it
 *    (`logistics.operate`), via the existing #1131 preference-aware
 *    notification path, as an `ADMIN_ALERT` — never-suppressed by design.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[]; // super admin — used only to build company/hub/location fixtures
let operateAdminUserId: string; // holds logistics.operate — the one who should be notified
let operateAdminCookies: string[];
let readAdminUserId: string; // holds logistics.read only — must NOT be notified by this request
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

const tokenFromBody = (body: string) => /token=([A-Za-z0-9_-]+)/.exec(body)?.[1];

async function readLastEmailLinkToken(toEmail: string): Promise<string> {
  const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: toEmail });
  expect(inbox.status).toBe(200);
  const token = tokenFromBody(inbox.body.body);
  if (!token) throw new Error(`No token found in email to ${toEmail}: ${JSON.stringify(inbox.body)}`);
  return token;
}

/** Same shape terminal-role.integration.spec.ts already uses — duplicated,
 *  not imported, same reason every spec file here keeps its helpers private.
 *  `locationIds` are TerminalCompanyLocation ids, never hub ids. */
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

/** A shipment already sitting AWAITING_COLLECTION, locked (FAILED) at `hubId`
 *  — built directly via Prisma, same precedent hub-handoff-desk-privacy.
 *  integration.spec.ts already sets for a narrow authorization test that
 *  doesn't need the full booking/leg-completion flow to reach this state. */
async function makeLockedShipmentAt(hubId: string) {
  const reference = `UNLOCKREQ-${uniq()}`;
  const shipment = await ctx.prisma.shipment.create({
    data: {
      reference,
      service: 'DOOR_TO_HUB',
      status: 'AWAITING_COLLECTION',
      description: 'One box',
      pieces: 1,
      collectionPin: '0000',
      collectionPinAttempts: 5,
      collectionVerificationStatus: 'FAILED',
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

  const operate = await seedLimitedAdmin(ctx.prisma, `unlockop_${uniq()}@example.com`, ['logistics.operate']);
  operateAdminUserId = operate.id;
  operateAdminCookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: operate.email, password: operate.password }));

  const reader = await seedLimitedAdmin(ctx.prisma, `unlockread_${uniq()}@example.com`, ['logistics.read']);
  readAdminUserId = reader.id;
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

describe('MDF-718: terminal-initiated collection unlock REQUEST', () => {
  it('a MANAGER at the right hub can request an unlock — and it does not unlock anything', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await makeLockedShipmentAt(hub.id);

    const r = await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, {
      note: 'Recipient called the counter; code was read back correctly, needs an admin to confirm.',
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ shipmentId: s.id, reference: s.reference, requested: true });

    // The whole point: a REQUEST is not the unlock. Still locked afterward.
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.collectionVerificationStatus).toBe('FAILED');
    expect(row.collectionPinAttempts).toBe(5);
  });

  it('is audited with the actor and the reason', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await makeLockedShipmentAt(hub.id);

    await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'Confirmed caller identity by phone.' });

    const entry = (await ctx.prisma.auditLog.findMany({ where: { action: 'SHIPMENT_COLLECTION_UNLOCK_REQUESTED' } })).find(
      (a) => (a.newValue as { shipmentId?: string }).shipmentId === s.id,
    );
    expect(entry).toBeTruthy();
    expect(entry!.actorId).toBe(manager.userId);
    expect(entry!.reason).toBe('Confirmed caller identity by phone.');
  });

  it('notifies an admin who can actually act on it (logistics.operate), never a read-only admin', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await makeLockedShipmentAt(hub.id);

    await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'Needs an admin to confirm and unlock.' });

    const recipients = await ctx.prisma.notificationRecipient.findMany({ include: { notification: true } });
    const mine = recipients.filter((r) => (r.notification.data as { shipmentId?: string } | null)?.shipmentId === s.id);
    expect(mine.map((r) => r.userId)).toContain(operateAdminUserId);
    expect(mine.map((r) => r.userId)).not.toContain(readAdminUserId);
    expect(mine[0]!.notification.category).toBe('ADMIN_ALERT');
    expect(mine[0]!.notification.event).toBe('SHIPMENT_COLLECTION_UNLOCK_REQUESTED');

    // ADMIN_ALERT is one of NEVER_SUPPRESSED_CATEGORIES (packages/shared/src/
    // notifications.ts) — an operational escalation on a held shipment must
    // reach the admin even if their in-app preference for this category is
    // off. Proven, not assumed: switch it off and confirm delivery still
    // happens.
    await ctx.prisma.notificationPreference.upsert({
      where: { userId_category: { userId: operateAdminUserId, category: 'ADMIN_ALERT' } },
      create: { userId: operateAdminUserId, category: 'ADMIN_ALERT', inApp: false, email: false, push: false },
      update: { inApp: false, email: false, push: false },
    });
    await ctx.prisma.notificationRecipient.deleteMany();
    await ctx.prisma.notification.deleteMany();

    const s2 = await makeLockedShipmentAt(hub.id);
    await post(manager.cookies, `terminal/shipments/${s2.id}/request-unlock`, { note: 'Second request, preference switched off.' });
    const recipients2 = await ctx.prisma.notificationRecipient.findMany({ where: { userId: operateAdminUserId } });
    expect(recipients2.length).toBeGreaterThan(0);
  });

  it('requires a reason', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await makeLockedShipmentAt(hub.id);

    const r = await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'no' });
    expect(r.status).toBe(400);
  });

  it('refuses when the collection is not actually locked', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await ctx.prisma.shipment.create({
      data: { reference: `NOTLOCKED-${uniq()}`, service: 'DOOR_TO_HUB', status: 'AWAITING_COLLECTION', description: 'One box', pieces: 1 },
    });
    await ctx.prisma.shipmentLeg.create({
      data: { shipmentId: s.id, sequence: 1, kind: 'LAST_MILE', mode: 'LAND', status: 'COMPLETED', destinationHubId: hub.id },
    });

    const r = await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'Nothing is locked here.' });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/not locked/i);
  });

  /**
   * The authorization proof CLAUDE.md §12/apps/api CLAUDE.md §1 require: a
   * test that fails when the guard it names is actually removed, not merely
   * a green assertion. Confirmed by hand for this file's two gates
   * (reverted one line of terminal.controller.ts at a time, re-ran, watched
   * these two tests go from 403 to 201, then restored and reconfirmed):
   *  - removing `assertActiveMemberRole(['MANAGER'])` lets the OPERATOR test
   *    below pass with 201 instead of refusing with 403;
   *  - removing `assertStaffLocationAccess` lets the wrong-hub-MANAGER test
   *    below pass with 201 instead of refusing with 403.
   */
  describe('authorization — both gates proven, not merely asserted', () => {
    it('an OPERATOR (not a MANAGER) is refused, even at the right hub', async () => {
      const { hub, company, loc } = await makeCompanyWithLocation();
      const operator = await inviteAndAccept(company.id, [loc.id], 'OPERATOR');
      const s = await makeLockedShipmentAt(hub.id);

      const r = await post(operator.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'Operator trying to request an unlock.' });
      expect(r.status).toBe(403);
    });

    it('a MANAGER who holds the role, but at a DIFFERENT hub, is refused', async () => {
      const { hub, company, loc } = await makeCompanyWithLocation();
      const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
      const { hub: otherHub } = await makeCompanyWithLocation();
      // Locked shipment sits at a hub this manager was never granted.
      const s = await makeLockedShipmentAt(otherHub.id);

      const r = await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'Manager at the wrong counter.' });
      expect(r.status).toBe(403);
    });

    it('a non-member (ordinary customer) is refused outright', async () => {
      const { hub } = await makeCompanyWithLocation();
      const s = await makeLockedShipmentAt(hub.id);
      const reg = await request(ctx.server)
        .post('/api/auth/register')
        .send({ email: `cust_${uniq()}@example.com`, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
      expect(reg.status).toBe(201);
      const customer = cookiesOf(reg);

      const r = await post(customer, `terminal/shipments/${s.id}/request-unlock`, { note: 'Not a terminal member at all.' });
      expect(r.status).toBe(403);
    });

    it('the admin-only unlock itself is unaffected — still logistics.operate, never reachable from this request', async () => {
      const { hub, company, loc } = await makeCompanyWithLocation();
      const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
      const s = await makeLockedShipmentAt(hub.id);

      // A MANAGER's own request endpoint cannot double as the admin unlock.
      const asManager = await post(manager.cookies, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Manager trying the admin door.' });
      expect(asManager.status).toBe(403);

      // The admin door still works, unchanged by this card.
      const asAdmin = await post(operateAdminCookies, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Admin confirms and unlocks.' });
      expect(asAdmin.status).toBe(201);
    });
  });
});

describe('SHIP-D10/D11: the counter can SEE that a code is locked', () => {
  /** The same parcel on all three reads a clerk uses. */
  async function reads(cookies: string[], s: { id: string; reference: string }) {
    const queue = await get(cookies, 'terminal/queue');
    const lookup = await get(cookies, `terminal/shipments/${s.reference}`);
    const custody = await get(cookies, 'terminal/custody');
    for (const r of [queue, lookup, custody]) expect(r.status).toBe(200);
    const mine = (i: { shipmentId?: string }) => i.shipmentId === s.id;
    return { queue: queue.body.find(mine), lookup: lookup.body, custody: custody.body.items.find(mine), all: [queue.body, lookup.body, custody.body] };
  }

  async function held(hubId: string, data: { collectionPinAttempts: number; collectionVerificationStatus?: 'PENDING' | 'FAILED' }) {
    const made = await makeLockedShipmentAt(hubId);
    // Lookup upper-cases what the clerk types; real references are upper-case.
    const s = await ctx.prisma.shipment.update({ where: { id: made.id }, data: { reference: made.reference.toUpperCase(), collectionPin: '736251', collectionVerificationStatus: 'PENDING', ...data } });
    await ctx.prisma.custodyEvent.create({ data: { shipmentId: s.id, toHolder: 'HUB', hubId } });
    return s;
  }

  it('reports the tries left, from the attempt count and not the status, and whether an unlock was asked for', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const fresh = await held(hub.id, { collectionPinAttempts: 2 });
    // Five tries used but never marked FAILED: the counter still refuses it.
    const stuck = await held(hub.id, { collectionPinAttempts: 5 });

    const open = await reads(manager.cookies, fresh);
    for (const view of [open.queue, open.lookup, open.custody]) {
      expect(view).toMatchObject({ collectionPinAttemptsRemaining: 3, collectionUnlockRequested: false, locked: false });
    }
    const shut = await reads(manager.cookies, stuck);
    for (const view of [shut.queue, shut.lookup, shut.custody]) {
      expect(view).toMatchObject({ collectionPinAttemptsRemaining: 0, locked: true });
    }
    expect(JSON.stringify(shut.all)).not.toContain('736251');
  });

  it('remembers a request until the lock is cleared', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await held(hub.id, { collectionPinAttempts: 5, collectionVerificationStatus: 'FAILED' });
    expect((await post(manager.cookies, `terminal/shipments/${s.id}/request-unlock`, { note: 'ID checked.' })).status).toBe(201);
    expect((await reads(manager.cookies, s)).lookup.collectionUnlockRequested).toBe(true);

    expect((await post(operateAdminCookies, `admin/logistics/shipments/${s.id}/unlock-collection`, { note: 'Confirmed.' })).status).toBe(201);
    await ctx.prisma.shipment.update({ where: { id: s.id }, data: { collectionPinAttempts: 5 } });
    expect((await reads(manager.cookies, s)).lookup.collectionUnlockRequested).toBe(false);
  });

  it('marks a parcel whose release is locked as locked where it sits', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const s = await ctx.prisma.shipment.create({ data: { reference: `REL-${uniq()}`, service: 'DOOR_TO_DOOR', status: 'EXCEPTION' } });
    await ctx.prisma.shipmentLeg.create({
      data: { shipmentId: s.id, sequence: 1, kind: 'LAST_MILE', mode: 'LAND', status: 'EXCEPTION', originHubId: hub.id },
    });
    await ctx.prisma.custodyEvent.create({ data: { shipmentId: s.id, toHolder: 'HUB', hubId: hub.id } });

    const custody = await get(manager.cookies, 'terminal/custody');
    expect(custody.body.items.find((i: { shipmentId: string }) => i.shipmentId === s.id)).toMatchObject({
      locked: true,
      collectionPinAttemptsRemaining: null,
    });
  });
});

describe('SHIP-D10: a collection that locks tells the logistics admins', () => {
  it('sends one alert on the fifth wrong code, none before, and never the code', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const clerk = await inviteAndAccept(company.id, [loc.id], 'OPERATOR');
    const s = await makeLockedShipmentAt(hub.id);
    await ctx.prisma.shipment.update({ where: { id: s.id }, data: { collectionPin: '736251', collectionPinAttempts: 3, collectionVerificationStatus: 'PENDING' } });
    const guess = () => post(clerk.cookies, `terminal/shipments/${s.id}/collect`, { collectedByName: 'Someone', code: '000000' });
    const alerts = () => ctx.prisma.notification.findMany({ where: { event: 'SHIPMENT_EXCEPTION' }, include: { recipients: true } });

    expect((await guess()).status).toBe(400);
    expect(await alerts()).toHaveLength(0);
    expect((await guess()).status).toBe(400);
    expect((await guess()).status).toBe(403);
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.category).toBe('ADMIN_ALERT');
    expect(sent[0]!.recipients.map((r) => r.userId)).toContain(readAdminUserId);
    expect(JSON.stringify(sent)).not.toContain('736251');
  });

  // Both requests read 3 before either writes: the row lock holds their
  // increments back, so the overlap is forced rather than hoped for.
  it('still sends exactly one alert when two wrong codes race onto the cap', async () => {
    const { hub, company, loc } = await makeCompanyWithLocation();
    const clerk = await inviteAndAccept(company.id, [loc.id], 'OPERATOR');
    const s = await makeLockedShipmentAt(hub.id);
    await ctx.prisma.shipment.update({ where: { id: s.id }, data: { collectionPin: '736251', collectionPinAttempts: 3, collectionVerificationStatus: 'PENDING' } });
    // supertest sends only once awaited or then-ed.
    const guess = () => post(clerk.cookies, `terminal/shipments/${s.id}/collect`, { collectedByName: 'Someone', code: '000000' }).then((r) => r.status);

    let racing: Promise<number[]> | undefined;
    await ctx.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM shipments WHERE id = ${s.id} FOR UPDATE`;
        racing = Promise.all([guess(), guess()]);
        await new Promise((r) => setTimeout(r, 2000));
      },
      { timeout: 15_000 },
    );
    expect(await racing).toEqual([400, 400]);

    expect((await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).collectionPinAttempts).toBe(5);
    expect(await ctx.prisma.notification.count({ where: { event: 'SHIPMENT_EXCEPTION', data: { path: ['shipmentId'], equals: s.id } } })).toBe(1);
  });
});
