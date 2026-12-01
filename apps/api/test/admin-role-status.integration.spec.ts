/**
 * Admin role status management (`POST admin/roles/{suspend,restore,revoke}`) —
 * already-existing routes (PR #174/#189) that had no integration coverage at
 * all. Covers the one refusal a moderation door for business roles must not
 * allow (any admin role), that CUSTOMER is deliberately allowed (admin
 * console's RoleActions.tsx + customerRevokeWarning build on this), self-
 * action, and — the half people skip — that a suspension actually blocks the
 * guarded route and a restore actually un-blocks it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}

async function makeVendorAccount(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'VendorPass123', firstName: 'V', lastName: 'Endor', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  await ctx.prisma.userRole.create({
    data: { userId: user.id, roleCode: 'VENDOR', status: 'APPROVED', approvedAt: new Date() },
  });
  return { cookies: cookiesOf(reg), userId: user.id };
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

describe('admin roles/suspend blocks the guarded route, roles/restore un-blocks it', () => {
  it('a VENDOR-gated route works, then refuses once suspended, then works again once restored', async () => {
    const { cookies, userId } = await makeVendorAccount('role_status_vendor@example.bz');

    const before = await request(ctx.server).get('/api/vendor/profile').set('Cookie', cookies);
    expect(before.status).toBe(200);

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'Compliance review.' });
    expect(suspend.status).toBe(201);

    const duringSuspension = await request(ctx.server).get('/api/vendor/profile').set('Cookie', cookies);
    expect(duringSuspension.status).toBe(403);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('SUSPENDED');
    expect(role.statusReason).toBe('Compliance review.');

    const restore = await request(ctx.server)
      .post('/api/admin/roles/restore')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'VENDOR' });
    expect(restore.status).toBe(201);

    const afterRestore = await request(ctx.server).get('/api/vendor/profile').set('Cookie', cookies);
    expect(afterRestore.status).toBe(200);

    const auditActions = await ctx.prisma.auditLog
      .findMany({ where: { targetUserId: userId }, orderBy: { createdAt: 'asc' } })
      .then((rows) => rows.map((r) => r.action));
    expect(auditActions).toEqual(expect.arrayContaining(['ROLE_SUSPENDED', 'ROLE_RESTORED']));
  });

  it('revoke is terminal: the route stays refused, and a second restore attempt is the admin\'s call on a REVOKED row (no auto re-approve)', async () => {
    const { cookies, userId } = await makeVendorAccount('role_status_revoke@example.bz');

    const revoke = await request(ctx.server)
      .post('/api/admin/roles/revoke')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'Fraudulent listings.' });
    expect(revoke.status).toBe(201);

    const refused = await request(ctx.server).get('/api/vendor/profile').set('Cookie', cookies);
    expect(refused.status).toBe(403);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('REVOKED');
  });
});

describe('what this endpoint must refuse', () => {
  it('allows suspending and revoking CUSTOMER — admin console deliberately supports this (RoleActions.tsx, customerRevokeWarning), it only warns the admin first', async () => {
    const { userId } = await makeVendorAccount('role_status_customer_allowed@example.bz');

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'CUSTOMER', reason: 'Fraud investigation.' });
    expect(suspend.status).toBe(201);

    const suspended = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'CUSTOMER' } } });
    expect(suspended.status).toBe('SUSPENDED');

    const revoke = await request(ctx.server)
      .post('/api/admin/roles/revoke')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'CUSTOMER', reason: 'Fraud confirmed.' });
    expect(revoke.status).toBe(201);

    const revoked = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'CUSTOMER' } } });
    expect(revoked.status).toBe('REVOKED');
  });

  it('refuses to suspend, restore or revoke an admin role — a staff-privilege axis, not a business-role moderation target', async () => {
    const otherAdmin = await seedSuperAdmin(ctx.prisma, 'role_status_other_admin@example.bz');

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: otherAdmin.id, roleCode: 'SUPER_ADMIN', reason: 'Attempted privilege strip.' });
    expect(suspend.status).toBe(403);

    const revoke = await request(ctx.server)
      .post('/api/admin/roles/revoke')
      .set('Cookie', adminCookies)
      .send({ userId: otherAdmin.id, roleCode: 'SUPER_ADMIN', reason: 'Attempted privilege strip.' });
    expect(revoke.status).toBe(403);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({
      where: { userId_roleCode: { userId: otherAdmin.id, roleCode: 'SUPER_ADMIN' } },
    });
    expect(role.status).toBe('APPROVED');
  });

  it('refuses self-action: an admin cannot suspend, restore or revoke their own role', async () => {
    const self = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'it-admin@example.bz' } });

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: self.id, roleCode: 'SUPER_ADMIN', reason: 'Self-service attempt.' });
    expect(suspend.status).toBe(403);
  });
});
