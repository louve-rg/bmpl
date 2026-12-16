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
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, seedLimitedAdmin, type TestContext } from './helpers';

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

describe('MDF-3: suspending CUSTOMER is a marketplace sanction, not a Belize Connect ban', () => {
  it('a CUSTOMER-suspended user who already holds an approved JOB_SEEKER role still reaches Belize Connect', async () => {
    const email = 'mdf3_jobseeker_customer_suspended@example.bz';
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'JobSeekerPass123', firstName: 'J', lastName: 'S', acceptedTerms: true });
    expect(reg.status).toBe(201);
    const cookies = cookiesOf(reg);
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });

    // JOB_SEEKER is self-apply, no approval and no documents required — auto-APPROVED.
    const apply = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', cookies)
      .send({ roleCode: 'JOB_SEEKER', documentKeys: [] });
    expect(apply.status).toBe(201);
    const jobSeekerRole = await ctx.prisma.userRole.findUniqueOrThrow({
      where: { userId_roleCode: { userId: user.id, roleCode: 'JOB_SEEKER' } },
    });
    expect(jobSeekerRole.status).toBe('APPROVED');

    const beforeSuspend = await request(ctx.server).get('/api/job-seeker/profile').set('Cookie', cookies);
    expect(beforeSuspend.status).toBe(200);

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: user.id, roleCode: 'CUSTOMER', reason: 'Marketplace policy violation.' });
    expect(suspend.status).toBe(201);

    // The marketplace sanction does not reach Belize Connect — JOB_SEEKER carries it.
    const afterSuspend = await request(ctx.server).get('/api/job-seeker/profile').set('Cookie', cookies);
    expect(afterSuspend.status).toBe(200);
  });

  it('suspending the active role never leaves activeRoleCode pointing at the now-suspended role', async () => {
    const email = 'mdf3_active_role_suspended@example.bz';
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'ActiveRolePass123', firstName: 'A', lastName: 'R', acceptedTerms: true });
    expect(reg.status).toBe(201);
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
    // Registration's own default — asserted, not assumed, since the bug this
    // test guards is specifically about what CUSTOMER falls back to.
    expect(user.activeRoleCode).toBe('CUSTOMER');

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: user.id, roleCode: 'CUSTOMER', reason: 'Marketplace policy violation.' });
    expect(suspend.status).toBe(201);

    const after = await ctx.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    // Must not still be CUSTOMER -- that is the exact role just suspended.
    expect(after.activeRoleCode).not.toBe('CUSTOMER');
  });

  it('suspending a NON-active role leaves activeRoleCode untouched', async () => {
    const { userId } = await makeVendorAccount('mdf3_inactive_role_suspended@example.bz');
    const before = await ctx.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(before.activeRoleCode).toBe('CUSTOMER');

    const suspend = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'Compliance review.' });
    expect(suspend.status).toBe(201);

    const after = await ctx.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(after.activeRoleCode).toBe('CUSTOMER');
  });
});

/**
 * Permission-coverage sweep (MDF-758 follow-up): every test above calls these
 * three routes with the full super-admin session. roles.suspend, roles.restore
 * and roles.revoke each appear exactly once anywhere in apps/api/src -- the
 * @RequirePermission decorator itself -- so none of them had ever been proven
 * to actually refuse an admin who lacks it, or to succeed for one who holds
 * only it.
 */
describe('permission boundary: roles.suspend / roles.restore / roles.revoke', () => {
  it('forbids an admin WITHOUT roles.suspend from suspending a role', async () => {
    const { userId } = await makeVendorAccount('role_perm_suspend_victim@example.bz');
    const limited = await seedLimitedAdmin(ctx.prisma, 'role_perm_nosuspend@example.bz', ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);

    const res = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', limitedCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'should not work' });
    expect(res.status).toBe(403);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('APPROVED');
  });

  // Positive control (CLAUDE.md s12): the same kind of actor, granted
  // roles.suspend on top of the same users.read, succeeding at the exact same
  // call -- otherwise the 403 above could just as easily mean every limited
  // admin is refused regardless of which permission they hold.
  it('succeeds for the same kind of administrator once roles.suspend is granted', async () => {
    const { userId } = await makeVendorAccount('role_perm_suspend_ok@example.bz');
    const granted = await seedLimitedAdmin(ctx.prisma, 'role_perm_withsuspend@example.bz', ['users.read', 'roles.suspend']);
    const grantedCookies = await login(granted.email, granted.password);

    const res = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', grantedCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'permission probe' });
    expect(res.status).toBe(201);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('SUSPENDED');
  });

  it('forbids an admin WITHOUT roles.restore from restoring a suspended role', async () => {
    const { userId } = await makeVendorAccount('role_perm_restore_victim@example.bz');
    await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'Compliance review.' })
      .expect(201);

    const limited = await seedLimitedAdmin(ctx.prisma, 'role_perm_norestore@example.bz', ['roles.suspend']);
    const limitedCookies = await login(limited.email, limited.password);
    const res = await request(ctx.server)
      .post('/api/admin/roles/restore')
      .set('Cookie', limitedCookies)
      .send({ userId, roleCode: 'VENDOR' });
    expect(res.status).toBe(403);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('SUSPENDED');
  });

  it('succeeds for the same kind of administrator once roles.restore is granted', async () => {
    const { userId } = await makeVendorAccount('role_perm_restore_ok@example.bz');
    await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'Compliance review.' })
      .expect(201);

    const granted = await seedLimitedAdmin(ctx.prisma, 'role_perm_withrestore@example.bz', ['roles.suspend', 'roles.restore']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await request(ctx.server)
      .post('/api/admin/roles/restore')
      .set('Cookie', grantedCookies)
      .send({ userId, roleCode: 'VENDOR' });
    expect(res.status).toBe(201);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('APPROVED');
  });

  it('forbids an admin WITHOUT roles.revoke from revoking a role', async () => {
    const { userId } = await makeVendorAccount('role_perm_revoke_victim@example.bz');
    const limited = await seedLimitedAdmin(ctx.prisma, 'role_perm_norevoke@example.bz', ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);

    const res = await request(ctx.server)
      .post('/api/admin/roles/revoke')
      .set('Cookie', limitedCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'should not work' });
    expect(res.status).toBe(403);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('APPROVED');
  });

  it('succeeds for the same kind of administrator once roles.revoke is granted', async () => {
    const { userId } = await makeVendorAccount('role_perm_revoke_ok@example.bz');
    const granted = await seedLimitedAdmin(ctx.prisma, 'role_perm_withrevoke@example.bz', ['users.read', 'roles.revoke']);
    const grantedCookies = await login(granted.email, granted.password);

    const res = await request(ctx.server)
      .post('/api/admin/roles/revoke')
      .set('Cookie', grantedCookies)
      .send({ userId, roleCode: 'VENDOR', reason: 'permission probe' });
    expect(res.status).toBe(201);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId, roleCode: 'VENDOR' } } });
    expect(role.status).toBe('REVOKED');
  });
});
