/**
 * Core platform workflows — integration against real PostgreSQL + MinIO.
 * Executes the full lifecycle end-to-end and the authorization/abuse matrix.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  bootApp,
  cookiesOf,
  putToPresigned,
  resetDb,
  seedLimitedAdmin,
  seedRoles,
  seedSuperAdmin,
  type TestContext,
} from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let vendorCookies: string[];
let vendorUserId: string;
let applicationId: string;
let documentId: string;
let documentKey: string;

const DOC_BYTES = Buffer.from('%PDF-1.4\nBMPL integration test document\n%%EOF');
const STORAGE_ENDPOINT = process.env.STORAGE_ENDPOINT ?? 'http://localhost:9000';
const STORAGE_BUCKET = process.env.STORAGE_BUCKET ?? 'bmpl-documents';

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}

async function registerCustomer(email: string, password = 'CustomerPass123'): Promise<string[]> {
  const res = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password, firstName: 'Test', lastName: 'User', acceptedTerms: true });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  adminCookies = await login(admin.email, admin.password);

  vendorCookies = await registerCustomer('wf_vendor@example.bz');
  const vendor = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'wf_vendor@example.bz' } });
  vendorUserId = vendor.id;
  // Provider-type applications require a verified email. This spec's subject
  // is the application workflow, not verification (which has its own spec and
  // its own gate test), so the flag is satisfied directly.
  await ctx.prisma.user.update({ where: { id: vendorUserId }, data: { emailVerifiedAt: new Date() } });
});
afterAll(async () => {
  await ctx.app.close();
});

describe('health & readiness', () => {
  it('liveness returns ok', async () => {
    const res = await request(ctx.server).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('readiness confirms database, redis, and storage are reachable', async () => {
    const res = await request(ctx.server).get('/api/health/ready');
    expect(res.status).toBe(200);
    // storage is a tri-state: 'ok' when configured+reachable (MinIO in tests),
    // 'not_configured' when storage is intentionally disabled (optional).
    expect(res.body.checks).toEqual({ database: true, redis: true, storage: 'ok' });
  });
});

describe('role application + private storage', () => {
  it('rejects an unsupported document type at presign', async () => {
    const res = await request(ctx.server)
      .post('/api/roles/applications/VENDOR/documents/presign')
      .set('Cookie', vendorCookies)
      .send({ fileName: 'malware.exe', contentType: 'application/x-msdownload', sizeBytes: 1024 });
    expect(res.status).toBe(400);
  });

  it('rejects an oversized document at presign', async () => {
    const res = await request(ctx.server)
      .post('/api/roles/applications/VENDOR/documents/presign')
      .set('Cookie', vendorCookies)
      .send({ fileName: 'big.pdf', contentType: 'application/pdf', sizeBytes: 11 * 1024 * 1024 });
    expect(res.status).toBe(400);
  });

  it('presigns, uploads to MinIO, and submits with REAL stored metadata', async () => {
    const presign = await request(ctx.server)
      .post('/api/roles/applications/VENDOR/documents/presign')
      .set('Cookie', vendorCookies)
      .send({ fileName: 'trade-licence.pdf', contentType: 'application/pdf', sizeBytes: DOC_BYTES.length });
    expect(presign.status).toBe(201);
    documentKey = presign.body.key;

    const uploadStatus = await putToPresigned(presign.body.uploadUrl, DOC_BYTES, 'application/pdf');
    expect(uploadStatus).toBe(200);

    const submit = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'VENDOR', documentKeys: [documentKey], message: 'Please review my shop.' });
    expect(submit.status).toBe(201);
    expect(submit.body.autoApproved).toBe(false);
    applicationId = submit.body.applicationId;

    // The DB stores the REAL content type + size read from the object, not 0/octet-stream.
    const doc = await ctx.prisma.roleApplicationDocument.findFirstOrThrow({
      where: { application: { id: applicationId } },
    });
    documentId = doc.id;
    expect(doc.contentType).toBe('application/pdf');
    expect(doc.sizeBytes).toBe(DOC_BYTES.length);
  });

  it('shows VENDOR as PENDING and not selectable in the role switcher', async () => {
    const me = await request(ctx.server).get('/api/me').set('Cookie', vendorCookies);
    const vendorRole = me.body.roles.find((r: { roleCode: string }) => r.roleCode === 'VENDOR');
    expect(vendorRole.status).toBe('PENDING');
    expect(vendorRole.isSelectable).toBe(false);
  });

  it('rejects a duplicate active VENDOR application', async () => {
    const res = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'VENDOR', documentKeys: [] });
    expect(res.status).toBe(400);
  });

  it("rejects a document key from another user's namespace", async () => {
    const res = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', vendorCookies)
      .send({
        roleCode: 'SHIPPING_PROVIDER',
        documentKeys: ['applications/someone-else/SHIPPING_PROVIDER/x/forged.pdf'],
      });
    expect(res.status).toBe(400);
  });
});

describe('MDF-1322: MARKETING_CLIENT is withdrawn from the application surface', () => {
  /**
   * Before this fix, MARKETING_CLIENT was a real, approval-required role a
   * customer could apply for, be approved into, and then reach nothing at
   * all — no endpoint anywhere accepts it, including the one marketing
   * module that exists (every route there requires owning a vendor store,
   * employer company, agency or property, which this role creates none of).
   * Reproduced against the unfixed code before this fix: the submit below
   * returned 201 with autoApproved: false, an application was created, and
   * the role showed up in /roles/applicable as a normal, selectable option —
   * exactly the dead-end-after-approval this card withdraws.
   */
  it('cannot be applied for, does not appear in the applicable catalog, and the role code itself is untouched', async () => {
    const email = `mdf1322_${Date.now()}@example.bz`;
    const cookies = await registerCustomer(email);
    // MARKETING_CLIENT also requires a verified email (every approval-gated
    // role does) — verified up front so the refusal below is isolated to
    // the withdrawal, not entangled with the unrelated verification gate.
    const applicant = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
    await ctx.prisma.user.update({ where: { id: applicant.id }, data: { emailVerifiedAt: new Date() } });

    // MARKETING_CLIENT also requires a document — satisfied too, so the only
    // thing left that can refuse this submission is the withdrawal itself.
    const presign = await request(ctx.server)
      .post('/api/roles/applications/MARKETING_CLIENT/documents/presign')
      .set('Cookie', cookies)
      .send({ fileName: 'biz-reg.pdf', contentType: 'application/pdf', sizeBytes: DOC_BYTES.length });
    expect(presign.status).toBe(201);
    expect(await putToPresigned(presign.body.uploadUrl, DOC_BYTES, 'application/pdf')).toBe(200);

    const submit = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', cookies)
      .send({ roleCode: 'MARKETING_CLIENT', documentKeys: [presign.body.key] });
    expect(submit.status).toBe(400);
    expect(submit.body.errors?.[0]?.message ?? submit.body.message).toMatch(/cannot be applied for/i);

    const catalog = await request(ctx.server).get('/api/roles/applicable').set('Cookie', cookies);
    expect(catalog.status).toBe(200);
    expect(catalog.body.find((r: { roleCode: string }) => r.roleCode === 'MARKETING_CLIENT')).toBeUndefined();

    // Withdrawal, not deletion: the role code itself must still exist (it
    // mirrors the Prisma RoleCode enum, which cannot drop a value) — this is
    // what distinguishes "no longer offered" from "no longer a valid value."
    const { ROLE_CODES } = await import('@bmpl/shared');
    expect(ROLE_CODES).toContain('MARKETING_CLIENT');
  });
});

describe('administrator approval workflow', () => {
  it('lists the pending application in the queue', async () => {
    const res = await request(ctx.server)
      .get('/api/admin/applications?status=PENDING')
      .set('Cookie', adminCookies);
    expect(res.status).toBe(200);
    const row = res.body.find((a: { id: string }) => a.id === applicationId);
    expect(row).toBeTruthy();
    // BMPL-148: the queue is shared by every role and had no way to tell a
    // rehearsal applicant from a real one. No new column — User.isTest
    // already exists and this query already joins to `user`.
    expect(row.user.isTest).toBe(false);
  });

  it('surfaces a rehearsal applicant in the queue AND the detail view (BMPL-148)', async () => {
    const flag = await request(ctx.server)
      .post('/api/admin/users/test-flag')
      .set('Cookie', adminCookies)
      .send({ userId: vendorUserId, isTest: true, reason: 'BMPL-148 queue-label test.' });
    expect(flag.status).toBe(201);
    try {
      const queue = await request(ctx.server)
        .get('/api/admin/applications?status=PENDING')
        .set('Cookie', adminCookies);
      const row = queue.body.find((a: { id: string }) => a.id === applicationId);
      expect(row?.user.isTest).toBe(true);

      const detail = await request(ctx.server)
        .get(`/api/admin/applications/${applicationId}`)
        .set('Cookie', adminCookies);
      expect(detail.body.user.isTest).toBe(true);
    } finally {
      // Restore: later tests in this file reuse vendorUserId and should not
      // inherit a test-flagged account as a side effect of this one.
      await request(ctx.server)
        .post('/api/admin/users/test-flag')
        .set('Cookie', adminCookies)
        .send({ userId: vendorUserId, isTest: false, reason: 'BMPL-148 queue-label test cleanup.' });
    }
  });

  it('serves a working signed document URL; the object is private otherwise', async () => {
    const signed = await request(ctx.server)
      .get(`/api/admin/documents/${documentId}/url`)
      .set('Cookie', adminCookies);
    expect(signed.status).toBe(200);
    expect(signed.body.url).toContain('X-Amz-Expires=300'); // short-lived

    // The signed URL works and returns the exact bytes.
    const viaSigned = await fetch(signed.body.url);
    expect(viaSigned.status).toBe(200);
    const bytes = Buffer.from(await viaSigned.arrayBuffer());
    expect(bytes.equals(DOC_BYTES)).toBe(true);

    // The same object without a signature is forbidden (private bucket).
    const unsigned = await fetch(`${STORAGE_ENDPOINT}/${STORAGE_BUCKET}/${documentKey}`);
    expect(unsigned.status).toBe(403);
  });

  it('forbids an ordinary customer from requesting a document URL', async () => {
    const res = await request(ctx.server)
      .get(`/api/admin/documents/${documentId}/url`)
      .set('Cookie', vendorCookies);
    expect(res.status).toBe(403);
  });

  it('requests more info → review record + customer notification', async () => {
    const res = await request(ctx.server)
      .post('/api/admin/applications/request-more-info')
      .set('Cookie', adminCookies)
      .send({ applicationId, message: 'Please upload a clearer licence.' });
    expect(res.status).toBe(201);

    const app = await ctx.prisma.roleApplication.findUniqueOrThrow({ where: { id: applicationId } });
    expect(app.status).toBe('MORE_INFO_REQUIRED');

    const notes = await request(ctx.server).get('/api/notifications').set('Cookie', vendorCookies);
    expect(notes.body.items.some((n: { type: string }) => n.type === 'ROLE_APPLICATION')).toBe(true);
  });

  it('lets the customer provide more info, then admin approves', async () => {
    const provide = await request(ctx.server)
      .post(`/api/roles/applications/${applicationId}/more-info`)
      .set('Cookie', vendorCookies)
      .send({ message: 'Re-uploaded a clearer copy.', documentKeys: [] });
    expect(provide.status).toBe(201);

    const approve = await request(ctx.server)
      .post('/api/admin/applications/approve')
      .set('Cookie', adminCookies)
      .send({ applicationId });
    expect(approve.status).toBe(201);

    const role = await ctx.prisma.userRole.findUniqueOrThrow({
      where: { userId_roleCode: { userId: vendorUserId, roleCode: 'VENDOR' } },
    });
    expect(role.status).toBe('APPROVED');
  });

  it('retains full approval history and writes an immutable audit record', async () => {
    const detail = await request(ctx.server)
      .get(`/api/admin/applications/${applicationId}`)
      .set('Cookie', adminCookies);
    const actions = detail.body.reviews.map((r: { action: string }) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining(['SUBMITTED', 'MORE_INFO_REQUESTED', 'INFO_PROVIDED', 'APPROVED']),
    );

    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'ROLE_APPROVED', targetRole: 'VENDOR', targetUserId: vendorUserId },
    });
    expect(audit).toBeTruthy();

    // There is no API surface to delete/modify an audit entry.
    const del = await request(ctx.server)
      .delete(`/api/admin/audit/${audit!.id}`)
      .set('Cookie', adminCookies);
    expect(del.status).toBe(404);
  });
});

describe('MDF-301: DELIVERY_DRIVER approval requires an existing driver profile', () => {
  /**
   * Before this fix, role approval (admin.service.ts approve()) and
   * driver-profile creation (driver.service.ts upsertProfile(), open to "any
   * customer (applying)") were two unrelated flows with no ordering between
   * them — an applicant could submit documents, be approved, and still have
   * no DriverProfile row, because nothing ever required one to exist first.
   * Reproduced against the unfixed code before this fix: the approve() call
   * below committed a 201 with UserRole flipped to APPROVED and no profile
   * row, which is exactly the account state that then refuses every driver
   * page (DriverService.ownProfileOrThrow). Now approve() refuses to commit
   * at all until a profile exists.
   */
  it('refuses to approve until the applicant has a driver profile, then succeeds once they add one', async () => {
    const driverCookies = await registerCustomer('wf_driver_mdf301@example.bz');
    const driverUser = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'wf_driver_mdf301@example.bz' } });
    // DELIVERY_DRIVER requires approval, so it requires a verified email too
    // (roleRequiresVerifiedEmail) — not what this test is about, so satisfied
    // directly, same as the vendor fixture in beforeAll above.
    await ctx.prisma.user.update({ where: { id: driverUser.id }, data: { emailVerifiedAt: new Date() } });

    const presign = await request(ctx.server)
      .post('/api/roles/applications/DELIVERY_DRIVER/documents/presign')
      .set('Cookie', driverCookies)
      .send({ fileName: 'licence.pdf', contentType: 'application/pdf', sizeBytes: DOC_BYTES.length });
    expect(presign.status).toBe(201);
    const uploadStatus = await putToPresigned(presign.body.uploadUrl, DOC_BYTES, 'application/pdf');
    expect(uploadStatus).toBe(200);

    const submit = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', driverCookies)
      .send({ roleCode: 'DELIVERY_DRIVER', documentKeys: [presign.body.key] });
    expect(submit.status).toBe(201);
    const driverApplicationId = submit.body.applicationId;

    // No driver profile exists yet — approval must refuse, and must not
    // leave the role or the application in a half-approved state.
    const refused = await request(ctx.server)
      .post('/api/admin/applications/approve')
      .set('Cookie', adminCookies)
      .send({ applicationId: driverApplicationId });
    expect(refused.status).toBe(400);

    const roleAfterRefusal = await ctx.prisma.userRole.findUniqueOrThrow({
      where: { userId_roleCode: { userId: driverUser.id, roleCode: 'DELIVERY_DRIVER' } },
    });
    expect(roleAfterRefusal.status).toBe('PENDING');
    const appAfterRefusal = await ctx.prisma.roleApplication.findUniqueOrThrow({ where: { id: driverApplicationId } });
    expect(appAfterRefusal.status).toBe('PENDING'); // still decidable — the whole tx rolled back, not just the role

    // The applicant completes their driver profile...
    const profile = await request(ctx.server)
      .put('/api/driver/profile')
      .set('Cookie', driverCookies)
      .send({
        legalName: 'MDF Driver', displayName: 'MDF301', phone: '+5016001111', homeDistrict: 'BELIZE',
        licenceNumber: 'DL-301', licenceExpiry: new Date(Date.now() + 365 * 86_400_000).toISOString(),
        vehicleOwnership: 'OWNED', termsAccepted: true,
      });
    expect(profile.status).toBe(200);

    // ...and now the identical approval succeeds.
    const approved = await request(ctx.server)
      .post('/api/admin/applications/approve')
      .set('Cookie', adminCookies)
      .send({ applicationId: driverApplicationId });
    expect(approved.status).toBe(201);

    const roleAfterApproval = await ctx.prisma.userRole.findUniqueOrThrow({
      where: { userId_roleCode: { userId: driverUser.id, roleCode: 'DELIVERY_DRIVER' } },
    });
    expect(roleAfterApproval.status).toBe('APPROVED');
  });
});

describe('role switching', () => {
  it('offers both CUSTOMER and VENDOR once approved', async () => {
    const me = await request(ctx.server).get('/api/me').set('Cookie', vendorCookies);
    const selectable = me.body.roles.filter((r: { isSelectable: boolean }) => r.isSelectable);
    expect(selectable.map((r: { roleCode: string }) => r.roleCode).sort()).toEqual(['CUSTOMER', 'VENDOR']);
  });

  it('switches to VENDOR and persists the active role', async () => {
    const sw = await request(ctx.server)
      .post('/api/roles/switch')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'VENDOR' });
    expect(sw.status).toBe(201);
    expect(sw.body.activeRole).toBe('VENDOR');
    const me = await request(ctx.server).get('/api/me').set('Cookie', vendorCookies);
    expect(me.body.activeRole).toBe('VENDOR');
  });

  it('suspends VENDOR → not selectable, active role falls back to CUSTOMER', async () => {
    const res = await request(ctx.server)
      .post('/api/admin/roles/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: vendorUserId, roleCode: 'VENDOR', reason: 'Compliance review.' });
    expect(res.status).toBe(201);

    const me = await request(ctx.server).get('/api/me').set('Cookie', vendorCookies);
    const vendorRole = me.body.roles.find((r: { roleCode: string }) => r.roleCode === 'VENDOR');
    expect(vendorRole.isSelectable).toBe(false);
    expect(me.body.activeRole).toBe('CUSTOMER');

    const sw = await request(ctx.server)
      .post('/api/roles/switch')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'VENDOR' });
    expect(sw.status).toBe(403);
  });

  it('restores VENDOR → selectable again, and the affected user is notified (BMPL-231)', async () => {
    // Snapshot the newest existing row for this user BEFORE the action, so the
    // assertion below can prove this action created a row (id greater than the
    // snapshot) rather than merely that some row exists (BMPL-237: an
    // unscoped `orderBy: id desc` reads whatever the latest row happens to be —
    // including a prior test's — and a coincidence of differing titles was
    // masking that). `id: { gt: sinceId }` below only means "created after"
    // because NotificationRecipient.id is @default(cuid()) — a fixed-width,
    // timestamp-prefixed string whose lexical order matches creation order.
    // The original unscoped `orderBy: id desc` depended on that same property,
    // just less precisely; a uuid() id would silently break this comparison.
    const before = await ctx.prisma.notificationRecipient.findFirst({
      where: { userId: vendorUserId },
      orderBy: { id: 'desc' },
    });
    const sinceId = before?.id ?? '';

    await request(ctx.server)
      .post('/api/admin/roles/restore')
      .set('Cookie', adminCookies)
      .send({ userId: vendorUserId, roleCode: 'VENDOR' })
      .expect(201);
    const sw = await request(ctx.server)
      .post('/api/roles/switch')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'VENDOR' });
    expect(sw.status).toBe(201);

    // The 201 above only proves the API accepted the request — it was already
    // correct before BMPL-231. The protected behaviour is that the vendor is
    // actually told: changeRoleStatus() notified only inside its SUSPENDED
    // branch, so restore (and revoke, below) audited the change and told
    // nobody. Assert the notification row itself, not the response code —
    // and assert it is NEW, not merely latest.
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: vendorUserId, id: { gt: sinceId } },
      include: { notification: true },
      orderBy: { id: 'asc' },
    });
    expect(row.notification.title).toBe('Vendor restored');
    expect(row.notification.event).toBe('ROLE_STATUS_CHANGED');
  });

  it('revokes VENDOR → cannot be activated via the API, and the affected user is notified (BMPL-231)', async () => {
    const before = await ctx.prisma.notificationRecipient.findFirst({
      where: { userId: vendorUserId },
      orderBy: { id: 'desc' },
    });
    const sinceId = before?.id ?? '';

    await request(ctx.server)
      .post('/api/admin/roles/revoke')
      .set('Cookie', adminCookies)
      .send({ userId: vendorUserId, roleCode: 'VENDOR', reason: 'Terminated.' })
      .expect(201);
    const sw = await request(ctx.server)
      .post('/api/roles/switch')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'VENDOR' });
    expect(sw.status).toBe(403);

    // Same reasoning as restore above: revocation is the more severe action of
    // the two, and it was the one that stayed silent while suspension spoke.
    const row = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { userId: vendorUserId, id: { gt: sinceId } },
      include: { notification: true },
      orderBy: { id: 'asc' },
    });
    expect(row.notification.title).toBe('Vendor revoked');
    expect(row.notification.event).toBe('ROLE_STATUS_CHANGED');
  });

  it('rejects an invalid enum and a not-held role', async () => {
    const invalid = await request(ctx.server)
      .post('/api/roles/switch')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'NOT_A_ROLE' });
    expect(invalid.status).toBe(400);

    const notHeld = await request(ctx.server)
      .post('/api/roles/switch')
      .set('Cookie', vendorCookies)
      .send({ roleCode: 'EMPLOYER' });
    expect(notHeld.status).toBe(404);
  });
});

describe('account suspension', () => {
  it('suspends an account → sessions revoked, login blocked, then restores', async () => {
    const cookies = await registerCustomer('wf_suspendee@example.bz');
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'wf_suspendee@example.bz' } });

    // Works before suspension.
    await request(ctx.server).get('/api/me').set('Cookie', cookies).expect(200);

    await request(ctx.server)
      .post('/api/admin/users/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: user.id, reason: 'Abuse report.' })
      .expect(201);

    // Existing session is revoked; new login is blocked.
    const after = await request(ctx.server).get('/api/me').set('Cookie', cookies);
    expect(after.status).toBe(401);
    const blocked = await request(ctx.server)
      .post('/api/auth/login')
      .send({ email: 'wf_suspendee@example.bz', password: 'CustomerPass123' });
    expect(blocked.status).toBe(401);

    await request(ctx.server)
      .post('/api/admin/users/restore')
      .set('Cookie', adminCookies)
      .send({ userId: user.id })
      .expect(201);
    const relogin = await request(ctx.server)
      .post('/api/auth/login')
      .send({ email: 'wf_suspendee@example.bz', password: 'CustomerPass123' });
    expect(relogin.status).toBe(201);

    const suspended = await ctx.prisma.auditLog.findFirst({
      where: { action: 'USER_SUSPENDED', targetUserId: user.id },
    });
    const restored = await ctx.prisma.auditLog.findFirst({
      where: { action: 'USER_RESTORED', targetUserId: user.id },
    });
    expect(suspended).toBeTruthy();
    expect(restored).toBeTruthy();
  });

  // Permission-coverage sweep (MDF-758 follow-up): 'users.restore' appears
  // exactly once anywhere in apps/api/src -- the @RequirePermission decorator
  // -- and every existing call to this route in this file uses the full
  // super-admin session. Nothing had proven an admin without it refused, or
  // isolated it from users.suspend (a DIFFERENT admin granted only
  // users.suspend, the permission that unlocked the suspend half of this
  // same cycle, is used here specifically so the refusal is shown to track
  // users.restore and not just "any limited admin").
  it('forbids an admin WITHOUT users.restore from restoring a suspended account', async () => {
    await registerCustomer('wf_restoreperm_victim@example.bz');
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'wf_restoreperm_victim@example.bz' } });
    await request(ctx.server)
      .post('/api/admin/users/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: user.id, reason: 'Abuse report.' })
      .expect(201);

    const limited = await seedLimitedAdmin(ctx.prisma, 'wf_norestore@example.bz', ['users.suspend']);
    const limitedCookies = await login(limited.email, limited.password);
    const res = await request(ctx.server).post('/api/admin/users/restore').set('Cookie', limitedCookies).send({ userId: user.id });
    expect(res.status).toBe(403);

    const stillBlocked = await request(ctx.server)
      .post('/api/auth/login')
      .send({ email: 'wf_restoreperm_victim@example.bz', password: 'CustomerPass123' });
    expect(stillBlocked.status).toBe(401);
  });

  // Positive control: the same kind of actor, granted users.restore on top of
  // the same users.suspend, succeeding at the exact same call.
  it('succeeds for the same kind of administrator once users.restore is granted', async () => {
    await registerCustomer('wf_restoreperm_victim2@example.bz');
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'wf_restoreperm_victim2@example.bz' } });
    await request(ctx.server)
      .post('/api/admin/users/suspend')
      .set('Cookie', adminCookies)
      .send({ userId: user.id, reason: 'Abuse report.' })
      .expect(201);

    const granted = await seedLimitedAdmin(ctx.prisma, 'wf_withrestore@example.bz', ['users.suspend', 'users.restore']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await request(ctx.server).post('/api/admin/users/restore').set('Cookie', grantedCookies).send({ userId: user.id });
    expect(res.status).toBe(201);

    const relogin = await request(ctx.server)
      .post('/api/auth/login')
      .send({ email: 'wf_restoreperm_victim2@example.bz', password: 'CustomerPass123' });
    expect(relogin.status).toBe(201);
  });

  it('users/restore rejects a wrong-shaped body cleanly instead of reaching Prisma (MDF-1220)', async () => {
    // Every neighbour route (suspend, test-flag) validates its body with
    // ZodBody; this one didn't. A malformed userId used to fall through to
    // Prisma's own query validation — an ungraceful 500, not a bypass, but
    // still inconsistent with the rest of this controller.
    const res = await request(ctx.server)
      .post('/api/admin/users/restore')
      .set('Cookie', adminCookies)
      .send({ userId: { not: 'a string' } });
    expect(res.status).toBe(400);
  });
});

describe('admin permission changes (BMPL-232)', () => {
  it('changing a permission set is audited and alerts every admin.manage holder', async () => {
    const target = await seedLimitedAdmin(ctx.prisma, 'wf_permtarget@example.bz', ['users.read']);

    const res = await request(ctx.server)
      .post('/api/admin/permissions')
      .set('Cookie', adminCookies)
      .send({ userId: target.id, permissions: ['users.read', 'vendors.read'] })
      .expect(201);
    expect(res.body.permissions.sort()).toEqual(['users.read', 'vendors.read']);

    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'ADMIN_PERMISSION_GRANTED', targetUserId: target.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.previousValue).toEqual({ permissions: ['users.read'] });
    expect(audit.newValue).toEqual({ permissions: ['users.read', 'vendors.read'], added: ['vendors.read'] });
    // A pure grant writes no REVOKED row at all (BMPL-336).
    expect(await ctx.prisma.auditLog.count({ where: { action: 'ADMIN_PERMISSION_REVOKED', targetUserId: target.id } })).toBe(0);

    // Real security event, no heuristic: restated to every admin.manage
    // holder (SUPER_ADMIN only), including the actor who made the change.
    const alert = await ctx.prisma.notificationRecipient.findFirstOrThrow({
      where: { notification: { event: 'ADMIN_SECURITY_ALERT', title: 'Admin permissions changed' } },
      include: { notification: true },
      orderBy: { notification: { createdAt: 'desc' } },
    });
    expect(alert.notification.category).toBe('SECURITY');
    expect(alert.notification.data).toMatchObject({
      targetUserId: target.id,
      previousPermissions: ['users.read'],
      newPermissions: ['users.read', 'vendors.read'],
      added: ['vendors.read'],
      removed: [],
    });
  });

  it('a pure revoke is audited as REVOKED, never GRANTED (BMPL-336)', async () => {
    const target = await seedLimitedAdmin(ctx.prisma, 'wf_permrevoke@example.bz', ['users.read', 'vendors.read']);

    await request(ctx.server)
      .post('/api/admin/permissions')
      .set('Cookie', adminCookies)
      .send({ userId: target.id, permissions: ['users.read'] })
      .expect(201);

    // The exact failure this card exists to prevent: an admin who lost a
    // permission must never read "GRANTED" on their own audit row.
    expect(await ctx.prisma.auditLog.count({ where: { action: 'ADMIN_PERMISSION_GRANTED', targetUserId: target.id } })).toBe(0);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'ADMIN_PERMISSION_REVOKED', targetUserId: target.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.previousValue).toEqual({ permissions: ['users.read', 'vendors.read'] });
    expect(audit.newValue).toEqual({ permissions: ['users.read'], removed: ['vendors.read'] });
  });

  it('a call that both adds and removes writes one row per direction, and a no-op writes neither (BMPL-336)', async () => {
    const target = await seedLimitedAdmin(ctx.prisma, 'wf_permmixed@example.bz', ['users.read', 'vendors.read']);

    // Mixed: drop vendors.read, pick up orders.read, keep users.read.
    await request(ctx.server)
      .post('/api/admin/permissions')
      .set('Cookie', adminCookies)
      .send({ userId: target.id, permissions: ['users.read', 'orders.read'] })
      .expect(201);

    const granted = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'ADMIN_PERMISSION_GRANTED', targetUserId: target.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(granted.newValue).toMatchObject({ added: ['orders.read'] });
    const revoked = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'ADMIN_PERMISSION_REVOKED', targetUserId: target.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(revoked.newValue).toMatchObject({ removed: ['vendors.read'] });

    const countBefore = await ctx.prisma.auditLog.count({ where: { targetUserId: target.id } });

    // No-op: re-submit the exact same set. Nothing changed, so nothing is
    // recorded and nobody is alerted — a no-op save is not a grant either.
    await request(ctx.server)
      .post('/api/admin/permissions')
      .set('Cookie', adminCookies)
      .send({ userId: target.id, permissions: ['users.read', 'orders.read'] })
      .expect(201);
    expect(await ctx.prisma.auditLog.count({ where: { targetUserId: target.id } })).toBe(countBefore);
    expect(
      await ctx.prisma.notificationRecipient.count({
        where: { notification: { event: 'ADMIN_SECURITY_ALERT', data: { path: ['targetUserId'], equals: target.id } } },
      }),
    ).toBe(1); // only the one alert from the mixed change above, none from the no-op
  });

  /**
   * MDF-1815: admin.manage itself — the permission that gates handing out
   * every OTHER permission — had no refusal test at all, and its only
   * happy-path coverage was the full super-admin fixture used throughout
   * this describe block. A wrong or missing decorator string here would
   * have gone unnoticed: the thing that grants privilege would itself be
   * unguarded.
   */
  it('forbids an admin WITHOUT admin.manage from granting or reading another admin\'s permissions', async () => {
    const target = await seedLimitedAdmin(ctx.prisma, 'wf_adminmanage_target@example.bz', ['users.read']);
    const limited = await seedLimitedAdmin(ctx.prisma, 'wf_adminmanage_none@example.bz', ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);

    const read = await request(ctx.server).get(`/api/admin/users/${target.id}/permissions`).set('Cookie', limitedCookies);
    expect(read.status).toBe(403);

    const grant = await request(ctx.server)
      .post('/api/admin/permissions')
      .set('Cookie', limitedCookies)
      .send({ userId: target.id, permissions: ['users.read', 'vendors.read'] });
    expect(grant.status).toBe(403);
    expect((await ctx.prisma.adminPermissionGrant.findMany({ where: { userId: target.id } })).map((g) => g.permission)).toEqual(['users.read']);
  });

  it('an admin granted exactly admin.manage can read and grant another admin\'s permissions', async () => {
    const target = await seedLimitedAdmin(ctx.prisma, 'wf_adminmanage_target2@example.bz', ['users.read']);
    const granted = await seedLimitedAdmin(ctx.prisma, 'wf_adminmanage_ok@example.bz', ['admin.manage']);
    const grantedCookies = await login(granted.email, granted.password);

    const read = await request(ctx.server).get(`/api/admin/users/${target.id}/permissions`).set('Cookie', grantedCookies);
    expect(read.status).toBe(200);
    expect(read.body).toEqual(['users.read']);

    const grant = await request(ctx.server)
      .post('/api/admin/permissions')
      .set('Cookie', grantedCookies)
      .send({ userId: target.id, permissions: ['users.read', 'vendors.read'] });
    expect(grant.status).toBe(201);
    expect(grant.body.permissions.sort()).toEqual(['users.read', 'vendors.read']);
  });
});

describe('authorization & abuse', () => {
  it('forbids a customer from admin endpoints', async () => {
    await request(ctx.server).get('/api/admin/summary').set('Cookie', vendorCookies).expect(403);
  });

  it('forbids an unauthenticated request to a protected route', async () => {
    await request(ctx.server).get('/api/me').expect(401);
  });

  it('prevents an admin from approving their OWN application (no self-approval)', async () => {
    const admin = await ctx.prisma.user.findFirstOrThrow({ where: { email: 'it-admin@example.bz' } });
    // REAL_ESTATE_AGENT requires a document, so upload one first (M12.1
    // enforcement). Was MARKETING_CLIENT before MDF-1322 withdrew it from
    // the application surface — any other document-requiring role proves
    // the same self-approval refusal just as well.
    const presign = await request(ctx.server)
      .post('/api/roles/applications/REAL_ESTATE_AGENT/documents/presign')
      .set('Cookie', adminCookies)
      .send({ fileName: 'licence.pdf', contentType: 'application/pdf', sizeBytes: DOC_BYTES.length });
    expect(presign.status).toBe(201);
    expect(await putToPresigned(presign.body.uploadUrl, DOC_BYTES, 'application/pdf')).toBe(200);
    const submit = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', adminCookies)
      .send({ roleCode: 'REAL_ESTATE_AGENT', documentKeys: [presign.body.key] });
    expect(submit.status).toBe(201);
    const ownAppId = submit.body.applicationId;

    const approveSelf = await request(ctx.server)
      .post('/api/admin/applications/approve')
      .set('Cookie', adminCookies)
      .send({ applicationId: ownAppId });
    expect(approveSelf.status).toBe(403);
    expect(admin.id).toBeTruthy();
  });

  it('forbids an admin WITHOUT the review permission from approving', async () => {
    const limited = await seedLimitedAdmin(ctx.prisma, 'wf_limited@example.bz', ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);
    // Reads allowed by users.read but application review is not.
    const approve = await request(ctx.server)
      .post('/api/admin/applications/approve')
      .set('Cookie', limitedCookies)
      .send({ applicationId });
    expect(approve.status).toBe(403);
  });

  /**
   * MDF-1815 tier 4: the refusal above only proves users.read is not enough.
   * Nothing in this file grants role_applications.review alone and succeeds
   * with it -- every approve/reject/more-info call elsewhere uses the full
   * super-admin session. A fresh application (the module-level one is
   * already decided by other tests in this file by now) plus an actor
   * holding EXACTLY role_applications.review closes that gap across all
   * three routes the permission gates.
   */
  it('MDF-1815: role_applications.review alone (no users.read, no role_applications.read) is sufficient for approve/reject/request-more-info', async () => {
    async function freshVendorApplication(email: string) {
      const cookies = await registerCustomer(email);
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
      await ctx.prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
      const presign = await request(ctx.server)
        .post('/api/roles/applications/VENDOR/documents/presign')
        .set('Cookie', cookies)
        .send({ fileName: 'trade-licence.pdf', contentType: 'application/pdf', sizeBytes: DOC_BYTES.length });
      expect(presign.status).toBe(201);
      expect(await putToPresigned(presign.body.uploadUrl, DOC_BYTES, 'application/pdf')).toBe(200);
      const submit = await request(ctx.server)
        .post('/api/roles/applications')
        .set('Cookie', cookies)
        .send({ roleCode: 'VENDOR', documentKeys: [presign.body.key] });
      expect(submit.status).toBe(201);
      return submit.body.applicationId as string;
    }

    const granted = await seedLimitedAdmin(ctx.prisma, 'wf_reviewonly@example.bz', ['role_applications.review']);
    const grantedCookies = await login(granted.email, granted.password);

    const approveId = await freshVendorApplication('wf_rev_approve@example.bz');
    const approve = await request(ctx.server).post('/api/admin/applications/approve').set('Cookie', grantedCookies).send({ applicationId: approveId });
    expect(approve.status).toBe(201);
    expect(approve.body.ok).toBe(true);

    const rejectId = await freshVendorApplication('wf_rev_reject@example.bz');
    const reject = await request(ctx.server).post('/api/admin/applications/reject').set('Cookie', grantedCookies).send({ applicationId: rejectId, reason: 'Scoped-permission proof.' });
    expect(reject.status).toBe(201);

    const moreInfoId = await freshVendorApplication('wf_rev_moreinfo@example.bz');
    const moreInfo = await request(ctx.server).post('/api/admin/applications/request-more-info').set('Cookie', grantedCookies).send({ applicationId: moreInfoId, message: 'Please provide a clearer scan.' });
    expect(moreInfo.status).toBe(201);
  });

  // Permission-coverage sweep (MDF-758 follow-up): grep for 'role_applications.read'
  // across apps/api/src and apps/api/test found the @RequirePermission decorator
  // itself plus this file's OWN GET /admin/applications calls -- every one of
  // those calls used the full super-admin session, so the gate on the
  // application QUEUE (distinct from role_applications.review, which gates
  // approve/reject/more-info and already had its own pair above) had never
  // actually been exercised.
  it('forbids an admin WITHOUT role_applications.read from viewing the application queue', async () => {
    const limited = await seedLimitedAdmin(ctx.prisma, 'wf_noappread@example.bz', ['users.read']);
    const limitedCookies = await login(limited.email, limited.password);
    const res = await request(ctx.server).get('/api/admin/applications?status=PENDING').set('Cookie', limitedCookies);
    expect(res.status).toBe(403);
  });

  // Positive control (CLAUDE.md s12): the 403 above could just as easily mean
  // this route refuses every limited admin outright. The same kind of actor,
  // granted role_applications.read on top of the same users.read, succeeding
  // at the exact same call is what shows that permission specifically is the
  // gate.
  it('succeeds for the same kind of administrator once role_applications.read is granted', async () => {
    // A fresh application, not the module-level `applicationId` -- that one
    // was already approved by the 'administrator approval workflow' suite
    // above and so is no longer PENDING by the time this test runs.
    const freshCookies = await registerCustomer('wf_freshapplicant@example.bz');
    const freshUser = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'wf_freshapplicant@example.bz' } });
    await ctx.prisma.user.update({ where: { id: freshUser.id }, data: { emailVerifiedAt: new Date() } });
    const presign = await request(ctx.server)
      .post('/api/roles/applications/VENDOR/documents/presign')
      .set('Cookie', freshCookies)
      .send({ fileName: 'trade-licence.pdf', contentType: 'application/pdf', sizeBytes: DOC_BYTES.length });
    expect(presign.status).toBe(201);
    expect(await putToPresigned(presign.body.uploadUrl, DOC_BYTES, 'application/pdf')).toBe(200);
    const submit = await request(ctx.server)
      .post('/api/roles/applications')
      .set('Cookie', freshCookies)
      .send({ roleCode: 'VENDOR', documentKeys: [presign.body.key], message: 'Fresh pending application.' });
    expect(submit.status).toBe(201);
    const freshApplicationId = submit.body.applicationId;

    const granted = await seedLimitedAdmin(ctx.prisma, 'wf_withappread@example.bz', ['users.read', 'role_applications.read']);
    const grantedCookies = await login(granted.email, granted.password);
    const res = await request(ctx.server).get('/api/admin/applications?status=PENDING').set('Cookie', grantedCookies);
    expect(res.status).toBe(200);
    expect(res.body.find((a: { id: string }) => a.id === freshApplicationId)).toBeTruthy();
  });

  it('enforces the CORS allow-list (rejects a disallowed origin)', async () => {
    const allowed = await request(ctx.server).get('/api/health').set('Origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');

    const disallowed = await request(ctx.server).get('/api/health').set('Origin', 'http://evil.example.com');
    expect(disallowed.headers['access-control-allow-origin']).toBeUndefined();
  });
});
