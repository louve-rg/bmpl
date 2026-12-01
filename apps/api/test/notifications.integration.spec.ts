/**
 * Notifications & Event System (Phase 4 · M16) — integration vs real Postgres.
 * The notification CENTER mechanics: per-user scoping, list + unread count,
 * mark-read / mark-all-read, soft delete, category + unread filters, cursor
 * pagination, per-category preferences, and the normalized event→recipient
 * fan-out (independent read state per recipient). End-to-end event emission
 * (orders/delivery/roles/vendor) is covered by the respective module specs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { NotificationsService } from '../src/notifications/notifications.service';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const patch = (c: string[], p: string) => request(ctx.server).patch(`/api/${p}`).set('Cookie', c);
const del = (c: string[], p: string) => request(ctx.server).delete(`/api/${p}`).set('Cookie', c);
const put = (c: string[], p: string, b: object | string) => request(ctx.server).put(`/api/${p}`).set('Cookie', c).send(b);

async function registerCustomer(email: string): Promise<{ cookies: string[]; userId: string }> {
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'N', lastName: 'C', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

/** Seed one notification event delivered to a single user; returns recipient id. */
async function seedFor(userId: string, over: { category?: string; event?: string; title?: string } = {}) {
  const n = await ctx.prisma.notification.create({
    data: {
      type: 'MARKETPLACE',
      category: (over.category ?? 'ORDER') as never,
      event: over.event ?? 'ORDER_PLACED',
      title: over.title ?? 'Order placed',
      body: 'body',
      recipients: { create: { userId } },
    },
    include: { recipients: true },
  });
  return n.recipients[0]!.id;
}

/** Same as seedFor, but with an explicit recipient createdAt — for forcing timestamp ties. */
async function seedForAt(userId: string, createdAt: Date, over: { category?: string; event?: string; title?: string } = {}) {
  const n = await ctx.prisma.notification.create({
    data: {
      type: 'MARKETPLACE',
      category: (over.category ?? 'ORDER') as never,
      event: over.event ?? 'ORDER_PLACED',
      title: over.title ?? 'Order placed',
      body: 'body',
      recipients: { create: { userId, createdAt } },
    },
    include: { recipients: true },
  });
  return n.recipients[0]!.id;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  await seedSuperAdmin(ctx.prisma);
});
afterAll(async () => {
  await ctx.app.close();
});

describe('notification center', () => {
  it('guest is 401', async () => {
    await request(ctx.server).get('/api/notifications').expect(401);
  });

  it('lists a user\'s own notifications with an unread count; scoped per user', async () => {
    const a = await registerCustomer(`nc_a_${uniq()}@example.bz`);
    const b = await registerCustomer(`nc_b_${uniq()}@example.bz`);
    await seedFor(a.userId);
    await seedFor(a.userId);
    const listA = await get(a.cookies, 'notifications');
    expect(listA.status).toBe(200);
    expect(listA.body.items).toHaveLength(2);
    expect(listA.body.unreadCount).toBe(2);
    // B sees none of A's
    const listB = await get(b.cookies, 'notifications');
    expect(listB.body.items).toHaveLength(0);
    expect((await get(b.cookies, 'notifications/unread-count')).body.count).toBe(0);
  });

  it('marks one read, then all read', async () => {
    const a = await registerCustomer(`nc_read_${uniq()}@example.bz`);
    const id1 = await seedFor(a.userId);
    await seedFor(a.userId);
    expect((await patch(a.cookies, `notifications/${id1}/read`)).status).toBe(200);
    expect((await get(a.cookies, 'notifications/unread-count')).body.count).toBe(1);
    expect((await patch(a.cookies, 'notifications/read-all')).status).toBe(200);
    expect((await get(a.cookies, 'notifications/unread-count')).body.count).toBe(0);
  });

  it('soft-deletes (dismiss) so it drops from the list', async () => {
    const a = await registerCustomer(`nc_del_${uniq()}@example.bz`);
    const id1 = await seedFor(a.userId);
    await seedFor(a.userId);
    expect((await del(a.cookies, `notifications/${id1}`)).status).toBe(200);
    const list = await get(a.cookies, 'notifications');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items.some((n: { id: string }) => n.id === id1)).toBe(false);
  });

  it('filters by category and unread', async () => {
    const a = await registerCustomer(`nc_filter_${uniq()}@example.bz`);
    await seedFor(a.userId, { category: 'ORDER' });
    const payId = await seedFor(a.userId, { category: 'PAYMENT', event: 'PAYMENT_AUTHORIZED', title: 'Paid' });
    const pay = await get(a.cookies, 'notifications?category=PAYMENT');
    expect(pay.body.items).toHaveLength(1);
    expect(pay.body.items[0].category).toBe('PAYMENT');
    await patch(a.cookies, `notifications/${payId}/read`);
    const unread = await get(a.cookies, 'notifications?unread=true');
    expect(unread.body.items.every((n: { read: boolean }) => !n.read)).toBe(true);
    expect(unread.body.items).toHaveLength(1); // only the ORDER one remains unread
  });

  it('paginates with a cursor', async () => {
    const a = await registerCustomer(`nc_page_${uniq()}@example.bz`);
    for (let i = 0; i < 25; i += 1) await seedFor(a.userId);
    const p1 = await get(a.cookies, 'notifications?limit=10');
    expect(p1.body.items).toHaveLength(10);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await get(a.cookies, `notifications?limit=10&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(10);
    // no overlap between pages
    const ids1 = new Set(p1.body.items.map((n: { id: string }) => n.id));
    expect(p2.body.items.some((n: { id: string }) => ids1.has(n.id))).toBe(false);
  });

  it('a tied createdAt straddling a page boundary is neither skipped nor repeated (MDF-1653-FOLLOWUP)', async () => {
    const a = await registerCustomer(`nc_tie_${uniq()}@example.bz`);
    const base = Date.now() + 10_000;
    // 6 distinct timestamps, each shared by exactly 2 notifications — with limit=5
    // below, the boundary between page 1 and page 2 is forced to land INSIDE a tied
    // pair. This is exactly the shape a one-shot admin fan-out writes (several rows
    // in the same millisecond), which is what made the bare `cursor: { id }, skip: 1`
    // form unsafe: it locates position by id while ordering by createdAt alone.
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push(await seedForAt(a.userId, new Date(base + Math.floor(i / 2) * 1000)));
    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(a.cookies, `notifications?limit=5${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      collected.push(...res.body.items.map((n: { id: string }) => n.id));
      cursor = res.body.nextCursor ?? null;
      pages += 1;
      expect(pages).toBeLessThan(10); // guard against an infinite loop if nextCursor never terminates
    } while (cursor);
    expect(collected).toHaveLength(12);
    expect(new Set(collected).size).toBe(12); // no repeat
    for (const id of ids) expect(collected).toContain(id); // no skip
  });

  it('a malformed cursor is a 400, not a silent empty page (MDF-1653-FOLLOWUP)', async () => {
    const a = await registerCustomer(`nc_badcursor_${uniq()}@example.bz`);
    const res = await get(a.cookies, 'notifications?cursor=not-a-real-recipient-id');
    expect(res.status).toBe(400);
  });

  it('reads and updates per-category preferences', async () => {
    const a = await registerCustomer(`nc_pref_${uniq()}@example.bz`);
    const prefs = await get(a.cookies, 'notifications/preferences');
    expect(prefs.status).toBe(200);
    expect(prefs.body.length).toBeGreaterThanOrEqual(10); // one per category
    expect(prefs.body.every((p: { inApp: boolean }) => p.inApp === true)).toBe(true);
    const upd = await put(a.cookies, 'notifications/preferences', { category: 'ORDER', email: true, inApp: false });
    expect(upd.status).toBe(200);
    const order = upd.body.find((p: { category: string }) => p.category === 'ORDER');
    expect(order).toMatchObject({ email: true, inApp: false });
  });

  it('fan-out: one event to many recipients has independent read state', async () => {
    const a = await registerCustomer(`nc_fan_a_${uniq()}@example.bz`);
    const b = await registerCustomer(`nc_fan_b_${uniq()}@example.bz`);
    const event = await ctx.prisma.notification.create({
      data: { type: 'SECURITY', category: 'ADMIN_ALERT', event: 'ADMIN_ROLE_APPLICATION', title: 'Alert', body: 'x', recipients: { create: [{ userId: a.userId }, { userId: b.userId }] } },
      include: { recipients: true },
    });
    expect(event.recipients).toHaveLength(2);
    const aRecip = event.recipients.find((r) => r.userId === a.userId)!;
    // A marks read → B still unread; both still see the same event
    await patch(a.cookies, `notifications/${aRecip.id}/read`);
    expect((await get(a.cookies, 'notifications/unread-count')).body.count).toBe(0);
    expect((await get(b.cookies, 'notifications/unread-count')).body.count).toBe(1);
    expect((await get(b.cookies, 'notifications')).body.items[0].notificationId).toBe(event.id);
  });

  it('cannot mark or delete another user\'s notification', async () => {
    const a = await registerCustomer(`nc_x_a_${uniq()}@example.bz`);
    const b = await registerCustomer(`nc_x_b_${uniq()}@example.bz`);
    const aId = await seedFor(a.userId);
    // B attempts to read/delete A's recipient — no-op (200 but A's state unchanged)
    await patch(b.cookies, `notifications/${aId}/read`);
    await del(b.cookies, `notifications/${aId}`);
    expect((await get(a.cookies, 'notifications/unread-count')).body.count).toBe(1);
    expect((await get(a.cookies, 'notifications')).body.items).toHaveLength(1);
  });
});

describe('notifyUsers honours the stored inApp preference, except for the never-off set', () => {
  it('a suppressible category with inApp:false creates no IN_APP recipient for that user', async () => {
    const a = await registerCustomer(`nc_sup_${uniq()}@example.bz`);
    await put(a.cookies, 'notifications/preferences', { category: 'PROMOTION', inApp: false });
    const notifications = ctx.app.get(NotificationsService);
    await notifications.notifyUsers([a.userId], {
      type: 'MARKETPLACE',
      category: 'PROMOTION',
      event: 'PROMOTION_SUBMITTED',
      title: 'A promo',
      body: 'x',
    });
    const list = await get(a.cookies, 'notifications?category=PROMOTION');
    expect(list.body.items).toHaveLength(0);
  });

  it('a never-off category (SECURITY) still delivers in-app even with inApp:false stored', async () => {
    const a = await registerCustomer(`nc_never_${uniq()}@example.bz`);
    await put(a.cookies, 'notifications/preferences', { category: 'SECURITY', inApp: false });
    const notifications = ctx.app.get(NotificationsService);
    await notifications.notifyUsers([a.userId], {
      type: 'SECURITY',
      category: 'SECURITY',
      event: 'ADMIN_SECURITY_ALERT',
      title: 'Security event',
      body: 'x',
    });
    const list = await get(a.cookies, 'notifications?category=SECURITY');
    expect(list.body.items).toHaveLength(1);
  });
});
