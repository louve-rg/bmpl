/**
 * MDF-1815 — admin/support: the support console's first integration coverage.
 *
 * `apps/api/src/messaging/admin-messaging.controller.ts` carries seven routes
 * and, before this file, no spec anywhere in apps/api/test referenced the
 * `admin/support` prefix at all. That is not a permission gap — it is a
 * customer-facing support workflow with no test of any kind, by any actor.
 *
 * These tests walk the real workflow a support agent performs — list, open,
 * join, reply, note, close, reopen — and check it against what the CUSTOMER
 * can see at each step, because that is the half a console test would
 * otherwise never look at.
 *
 * The load-bearing assertion is the internal note. A note and a message are
 * written to the same table by the same method (`persistMessage`, with type
 * `INTERNAL_NOTE` vs `USER`); the only thing separating them is a `where`
 * clause on the read side. If that clause ever goes, nothing else in the
 * system notices — the note simply appears in the customer's thread. So the
 * note is proven invisible to the customer AND visible to support, in the same
 * test, over the same conversation: either assertion alone could pass while
 * the feature is broken.
 *
 * Scoped grants use `seedLimitedAdmin` via the local `limitedAdmin()` helper,
 * matching passenger-network / passenger-supply / shipping-driver.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerCustomer(): Promise<{ cookies: string[]; userId: string; email: string }> {
  const email = `sup_c${uniq()}@example.bz`;
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'Casey', lastName: 'Customer', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id, email };
}

/** An admin holding exactly the given permissions, signed in. */
async function limitedAdmin(permissions: string[]): Promise<{ id: string; cookies: string[] }> {
  const seeded = await seedLimitedAdmin(ctx.prisma, `sup_a${uniq()}@example.bz`, permissions);
  const login = await request(ctx.server).post('/api/auth/login').send({ email: seeded.email, password: seeded.password });
  expect(login.status).toBe(201);
  return { id: seeded.id, cookies: cookiesOf(login) };
}

/** A customer-raised support case, the way a customer actually raises one. */
async function openCase(customer: { cookies: string[] }, subject: string, message: string) {
  const res = await post(customer.cookies, 'conversations/support', { subject, message }).expect(201);
  return res.body.id as string;
}

/** Every message body the given cookies can see in a conversation. */
async function bodiesSeenBy(cookies: string[], conversationId: string, viewer: 'customer' | 'support') {
  const path = viewer === 'support' ? `admin/support/${conversationId}` : `conversations/${conversationId}`;
  const res = await get(cookies, path).expect(200);
  return (res.body.messages as { body: string; type: string }[]).map((m) => m.body);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});

afterAll(async () => {
  await ctx.app.close();
});

describe('a support agent can find and open a customer case', () => {
  it('lists the case with its requester, status and message count, and opens it with the customer message', async () => {
    const customer = await registerCustomer();
    const reader = await limitedAdmin(['support.read']);
    const id = await openCase(customer, `Parcel never arrived ${uniq()}`, 'My parcel has not turned up.');

    const list = await get(reader.cookies, 'admin/support').expect(200);
    const row = (list.body as { id: string; status: string; requester: { email: string } | null; messageCount: number }[]).find(
      (r) => r.id === id,
    );
    expect(row).toBeDefined();
    expect(row!.status).toBe('OPEN');
    expect(row!.requester?.email).toBe(customer.email);
    // Two: the SYSTEM "Conversation started — <subject>." line that
    // ensureConversation writes, then the customer's own opening message.
    expect(row!.messageCount).toBe(2);

    // Opening the case shows the customer's own words, not just a stub.
    expect(await bodiesSeenBy(reader.cookies, id, 'support')).toContain('My parcel has not turned up.');
  });

  it('refuses the whole console to a signed-in customer who holds no support permission', async () => {
    const customer = await registerCustomer();
    const id = await openCase(customer, `Refusal check ${uniq()}`, 'Hello.');

    // Their own case, through the admin door: still refused.
    expect((await get(customer.cookies, 'admin/support')).status).toBe(403);
    expect((await get(customer.cookies, `admin/support/${id}`)).status).toBe(403);
  });
});

/**
 * WHAT THE REFUSAL BELOW PROVES, AND WHAT IT DOES NOT (MDF-1815 amendment).
 *
 * The respond routes are DOUBLE-ENFORCED: the
 * @RequirePermission('support.respond') decorator AND an independent service
 * check reading the same AuthContext. canRespondSupport throws
 * ForbiddenException at messaging.service.ts:531, :564 and :888, and isSupport
 * throws at :906.
 *
 * So this test proves the SERVICE CHECK, not the decorator string. The
 * property it claims is true and worth guarding - a support.read admin cannot
 * act - but a later reader would otherwise assume the decorators are covered
 * here, and they are not.
 *
 * Precisely which breakages each test can see, from mutation runs rather than
 * from reading:
 *   - a TYPO'd decorator string is caught by the GRANT side (the end-to-end
 *     test below): the granted actor no longer holds the typo, so the guard
 *     refuses and the happy path reddens.
 *   - a DELETED decorator is INVISIBLE TO BOTH. Removing all five
 *     @RequirePermission('support.respond') decorators reddened nothing: the
 *     guard then requires nothing, the granted actor still passes, and the
 *     read-only actor is still refused by canRespondSupport. Only removing the
 *     decorator AND the service check together turns this test red.
 *
 * That is a limit on what any behaviour test here can deliver, not a gap to
 * write around. Same shape as orders.manage on confirm-pickup
 * (pickup.service.ts:97).
 */
describe('support.read can look but not act — the scoped grant, both sides', () => {
  it('refuses every respond-only route to a support.read admin, and changes nothing', async () => {
    const customer = await registerCustomer();
    const reader = await limitedAdmin(['support.read']);
    const id = await openCase(customer, `Read-only ${uniq()}`, 'Opening message.');

    for (const route of ['join', 'close', 'reopen']) {
      expect((await post(reader.cookies, `admin/support/${id}/${route}`)).status).toBe(403);
    }
    expect((await post(reader.cookies, `admin/support/${id}/messages`, { body: 'Reply attempt.' })).status).toBe(403);
    expect((await post(reader.cookies, `admin/support/${id}/notes`, { body: 'Note attempt.' })).status).toBe(403);

    // A refusal that still wrote something would be worse than no refusal.
    const conv = await ctx.prisma.conversation.findUniqueOrThrow({ where: { id }, select: { status: true } });
    expect(conv.status).toBe('OPEN');
    const after = await bodiesSeenBy(reader.cookies, id, 'support');
    expect(after).toContain('Opening message.');
    expect(after).not.toContain('Reply attempt.');
    expect(after).not.toContain('Note attempt.');
    expect(after).not.toContain('Support joined the conversation.');
    // Still just the system start line and the customer's message.
    expect(after).toHaveLength(2);
  });
});

describe('the support workflow, end to end, as the customer experiences it', () => {
  it('joins, replies, notes, closes and reopens — and the customer sees exactly the right subset', async () => {
    const customer = await registerCustomer();
    const agent = await limitedAdmin(['support.read', 'support.respond']);
    const id = await openCase(customer, `Full journey ${uniq()}`, 'I was charged twice.');

    // JOIN — the customer is told, in the thread, that a human picked it up.
    await post(agent.cookies, `admin/support/${id}/join`).expect(201);
    expect(await bodiesSeenBy(customer.cookies, id, 'customer')).toContain('Support joined the conversation.');
    const participant = await ctx.prisma.conversationParticipant.findFirst({
      where: { conversationId: id, userId: agent.id },
    });
    expect(participant).not.toBeNull();

    // REPLY — a real message, which the customer must be able to read.
    await post(agent.cookies, `admin/support/${id}/messages`, { body: 'We can see the duplicate and are refunding it.' }).expect(201);
    expect(await bodiesSeenBy(customer.cookies, id, 'customer')).toContain(
      'We can see the duplicate and are refunding it.',
    );

    // NOTE — the whole point of the card. Same table, same writer, different
    // type; only the read filter separates them.
    const noteBody = 'INTERNAL: refund approved by finance, do not tell the customer the reason code.';
    await post(agent.cookies, `admin/support/${id}/notes`, { body: noteBody }).expect(201);

    const customerSees = await bodiesSeenBy(customer.cookies, id, 'customer');
    const supportSees = await bodiesSeenBy(agent.cookies, id, 'support');
    // Both halves together, over one conversation: the note is hidden from the
    // customer AND present for support. Either alone would pass while broken —
    // "customer cannot see it" is also true if the note was never written.
    expect(customerSees).not.toContain(noteBody);
    expect(supportSees).toContain(noteBody);
    // And the customer still sees everything they are supposed to, so the
    // filter is removing the note rather than truncating the thread.
    expect(customerSees).toContain('I was charged twice.');
    expect(customerSees).toContain('We can see the duplicate and are refunding it.');
    expect(supportSees.length).toBe(customerSees.length + 1);

    // The note is really in the database — proving the assertion above is
    // about visibility, not about a write that silently failed.
    const stored = await ctx.prisma.message.findMany({ where: { conversationId: id, type: 'INTERNAL_NOTE' }, select: { body: true } });
    expect(stored.map((m) => m.body)).toEqual([noteBody]);

    // CLOSE — status moves, and the status filter on the list agrees.
    await post(agent.cookies, `admin/support/${id}/close`).expect(201);
    expect((await ctx.prisma.conversation.findUniqueOrThrow({ where: { id }, select: { status: true } })).status).toBe('CLOSED');
    const closedList = await get(agent.cookies, 'admin/support?status=CLOSED').expect(200);
    expect((closedList.body as { id: string }[]).some((r) => r.id === id)).toBe(true);
    const openList = await get(agent.cookies, 'admin/support?status=OPEN').expect(200);
    expect((openList.body as { id: string }[]).some((r) => r.id === id)).toBe(false);

    // REOPEN — and back again, with the filter following it.
    await post(agent.cookies, `admin/support/${id}/reopen`).expect(201);
    expect((await ctx.prisma.conversation.findUniqueOrThrow({ where: { id }, select: { status: true } })).status).toBe('OPEN');
    const reopened = await get(agent.cookies, 'admin/support?status=OPEN').expect(200);
    expect((reopened.body as { id: string }[]).some((r) => r.id === id)).toBe(true);

    // The customer's thread still never contains the note, after all of it.
    expect(await bodiesSeenBy(customer.cookies, id, 'customer')).not.toContain(noteBody);
  });

  it('keeps an internal note out of the customer conversation list preview as well as the thread', async () => {
    // A note is the most recent message here, so a list that previews "the
    // last message" without the same filter would leak it on the index page,
    // with the thread itself still clean.
    const customer = await registerCustomer();
    const agent = await limitedAdmin(['support.read', 'support.respond']);
    const id = await openCase(customer, `Preview leak ${uniq()}`, 'Where is my order?');
    await post(agent.cookies, `admin/support/${id}/join`).expect(201);

    const noteBody = 'INTERNAL: customer is a repeat refunder, flagged for review.';
    await post(agent.cookies, `admin/support/${id}/notes`, { body: noteBody }).expect(201);

    const list = await get(customer.cookies, 'conversations').expect(200);
    expect(JSON.stringify(list.body)).not.toContain(noteBody);
    // The thread is still reachable and still the customer's own.
    expect(await bodiesSeenBy(customer.cookies, id, 'customer')).toContain('Where is my order?');
  });
});

/** An order for `customerUserId`, sold by a fresh vendor and carried by a fresh driver. */
async function makeOrder(customerUserId: string) {
  const vendor = await registerCustomer();
  const driver = await registerCustomer();
  const tag = uniq();
  const store = await ctx.prisma.vendorProfile.create({
    data: { userId: vendor.userId, businessName: `Store ${tag}`, slug: `store-${tag}`, contactEmail: `s${tag}@example.bz` },
  });
  const profile = await ctx.prisma.driverProfile.create({
    data: {
      userId: driver.userId, legalName: 'D', displayName: `D${tag}`, phone: '6650000', homeDistrict: 'BELIZE',
      licenceNumber: `L-${tag}`, licenceExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
    },
  });
  const order = await ctx.prisma.order.create({
    data: { orderNumber: `O-${tag}`, userId: customerUserId, itemCount: 1, subtotalMinor: 1000n, totalMinor: 1000n },
  });
  const vendorOrder = await ctx.prisma.vendorOrder.create({
    data: { orderNumber: `O-${tag}-V1`, orderId: order.id, vendorProfileId: store.id, deliveryMethod: 'DELIVERY', itemCount: 1, subtotalMinor: 1000n },
  });
  const delivery = await ctx.prisma.orderDelivery.create({ data: { vendorOrderId: vendorOrder.id, assignedDriverProfileId: profile.id } });
  return { orderId: order.id, vendorOrderId: vendorOrder.id, deliveryId: delivery.id, vendor, driver };
}

describe('a case can only be raised about your own record (MDF-1852)', () => {
  const raise = (cookies: string[], relatedType: string | undefined, relatedId: string | undefined) =>
    post(cookies, 'conversations/support', { subject: 'Help', message: 'About this.', relatedType, relatedId });
  const casesBy = (userId: string) => ctx.prisma.conversation.count({ where: { createdById: userId, contextType: 'SUPPORT_CASE' } });

  it('refuses a stranger for every type, with the same answer as a record that does not exist', async () => {
    const owner = await registerCustomer();
    const stranger = await registerCustomer();
    const o = await makeOrder(owner.userId);
    for (const [type, id] of [['ORDER', o.orderId], ['VENDOR_ORDER', o.vendorOrderId], ['DELIVERY', o.deliveryId]] as const) {
      const theirs = await raise(stranger.cookies, type, id).expect(404);
      const none = await raise(stranger.cookies, type, 'cmzzzzzzzzzzzzzzzzzzzzzzz').expect(404);
      expect(theirs.body.message).toBe(none.body.message);
    }
    expect(await casesBy(stranger.userId)).toBe(0);
  });

  it('accepts everyone who is a party to it', async () => {
    const owner = await registerCustomer();
    const o = await makeOrder(owner.userId);
    await raise(owner.cookies, 'ORDER', o.orderId).expect(201);
    for (const party of [owner, o.vendor]) await raise(party.cookies, 'VENDOR_ORDER', o.vendorOrderId).expect(201);
    for (const party of [owner, o.vendor, o.driver]) await raise(party.cookies, 'DELIVERY', o.deliveryId).expect(201);
    await raise(o.vendor.cookies, 'ORDER', o.orderId).expect(201);
  });

  it('refuses half a link', async () => {
    const owner = await registerCustomer();
    const o = await makeOrder(owner.userId);
    await raise(owner.cookies, 'ORDER', undefined).expect(400);
    await raise(owner.cookies, undefined, o.orderId).expect(400);
  });
});

describe('the order a case was raised about (MDF-1837)', () => {
  it('returns relatedType and relatedId to support, and only on the support route', async () => {
    const customer = await registerCustomer();
    const reader = await limitedAdmin(['support.read']);
    const relatedId = (await makeOrder(customer.userId)).orderId;
    const linked = (
      await post(customer.cookies, 'conversations/support', {
        subject: `Linked ${uniq()}`,
        message: 'About my order.',
        relatedType: 'ORDER',
        relatedId,
      }).expect(201)
    ).body.id as string;
    const unlinked = await openCase(customer, `Unlinked ${uniq()}`, 'General question.');

    const a = await get(reader.cookies, `admin/support/${linked}`).expect(200);
    expect(a.body).toMatchObject({ id: linked, relatedType: 'ORDER', relatedId });

    // A second case exists, so a lookup not scoped to this conversation would show here.
    const b = await get(reader.cookies, `admin/support/${unlinked}`).expect(200);
    expect(b.body.relatedType).toBeNull();
    expect(b.body.relatedId).toBeNull();

    const own = await get(customer.cookies, `conversations/${linked}`).expect(200);
    expect(own.body).not.toHaveProperty('relatedId');
  });
});

describe('a case raised about a shipment (MDF-1843)', () => {
  it('accepts SHIPMENT and returns the tracking reference the admin screen is keyed on', async () => {
    const customer = await registerCustomer();
    const reader = await limitedAdmin(['support.read']);
    const shipment = await ctx.prisma.shipment.create({ data: { reference: `SUPSHIP-${uniq()}`, service: 'DOOR_TO_DOOR', customerUserId: customer.userId } });
    const id = (
      await post(customer.cookies, 'conversations/support', {
        subject: 'My parcel', message: 'Where is it?', relatedType: 'SHIPMENT', relatedId: shipment.id,
      }).expect(201)
    ).body.id as string;

    const res = await get(reader.cookies, `admin/support/${id}`).expect(200);
    expect(res.body).toMatchObject({ relatedType: 'SHIPMENT', relatedId: shipment.id, relatedReference: shipment.reference });
  });
});

describe('a shipment case can only be raised by a party to the shipment (MDF-1852)', () => {
  it('accepts sender and linked recipient, and tells a stranger nothing', async () => {
    const [sender, recipient, stranger] = [await registerCustomer(), await registerCustomer(), await registerCustomer()];
    const s = await ctx.prisma.shipment.create({
      data: { reference: `SUPOWN-${uniq()}`, service: 'DOOR_TO_DOOR', customerUserId: sender.userId, recipientUserId: recipient.userId },
    });
    const raise = (cookies: string[]) =>
      post(cookies, 'conversations/support', { subject: 'Parcel', message: 'Help.', relatedType: 'SHIPMENT', relatedId: s.id });
    await raise(sender.cookies).expect(201);
    await raise(recipient.cookies).expect(201);
    await raise(stranger.cookies).expect(404);
  });
});
