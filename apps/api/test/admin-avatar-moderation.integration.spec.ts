/**
 * Admin avatar moderation (`GET admin/avatars`, `POST admin/avatars/:userId/{approve,reject}`)
 * -- MDF-758: existing routes with zero integration coverage at all. No test
 * anywhere called any of the three, not even a happy-path super-admin call,
 * let alone a refusal.
 *
 * Covers the real pipeline end to end: a DELIVERY_DRIVER (an avatar-moderated
 * role -- AVATAR_MODERATED_ROLES, packages/shared/src/avatar.ts) uploads a
 * real picture through `me/avatar/upload`; with no vision provider configured
 * (AVATAR_VISION_PROVIDER defaults to 'none'), AvatarVisionService.check's own
 * REVIEW fallback is what lands every upload in the human queue -- then the
 * admin queue lists it, approve publishes it, reject clears it, and
 * avatars.moderate actually gates all three admin routes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);
const uploadRaw = (c: string[], p: string, buf: Buffer) =>
  request(ctx.server).post(`/api/${p}`).set('Cookie', c).set('Content-Type', 'image/png').send(buf);

// 1x1 transparent PNG -- same fixture shape as driver.integration.spec.ts's uploadVehiclePhoto.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

async function login(email: string, password: string): Promise<string[]> {
  const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}

/** Registers a DELIVERY_DRIVER and uploads a real avatar, landing it in the human queue. */
async function driverWithPendingAvatar() {
  const email = `avtdrv_${uniq()}@example.bz`;
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'DriverPass123', firstName: 'D', lastName: 'R', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = await login(email, 'DriverPass123');
  const up = await uploadRaw(cookies, 'me/avatar/upload?filename=avatar.png', PNG);
  expect(up.status).toBe(201);
  expect(up.body.status).toBe('PENDING');
  return { userId, cookies };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = await login(a.email, a.password);
});
afterAll(async () => {
  await ctx.app.close();
});

describe('admin avatar moderation (MDF-758)', () => {
  it('a real upload lands in the queue, and avatars.moderate gates the queue + approve', async () => {
    const { userId } = await driverWithPendingAvatar();

    // Confirmed first against a super admin -- the happy path nothing proved before this.
    const adminQueue = await get(admin, 'admin/avatars');
    expect(adminQueue.status).toBe(200);
    expect(adminQueue.body.some((r: { userId: string }) => r.userId === userId)).toBe(true);

    // avatars.moderate, not merely some other real permission, is what gates both routes.
    const limited = await seedLimitedAdmin(ctx.prisma, `avtmod_ro_${uniq()}@example.bz`, ['users.read']);
    const lc = await login(limited.email, limited.password);
    expect((await get(lc, 'admin/avatars')).status).toBe(403);
    expect((await post(lc, `admin/avatars/${userId}/approve`)).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `avtmod_ok_${uniq()}@example.bz`, ['users.read', 'avatars.moderate']);
    const gc = await login(granted.email, granted.password);
    const queue = await get(gc, 'admin/avatars');
    expect(queue.status).toBe(200);
    expect(queue.body.some((r: { userId: string }) => r.userId === userId)).toBe(true);

    const approved = await post(gc, `admin/avatars/${userId}/approve`);
    expect(approved.status).toBe(201);
    const row = await ctx.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.avatarStatus).toBe('APPROVED');
    expect(row.avatarPendingKey).toBeNull();
  });

  it('avatars.moderate gates reject, and reject clears the pending picture without publishing it', async () => {
    const { userId } = await driverWithPendingAvatar();

    const limited = await seedLimitedAdmin(ctx.prisma, `avtmod_rej_ro_${uniq()}@example.bz`, ['users.read']);
    const lc = await login(limited.email, limited.password);
    expect((await post(lc, `admin/avatars/${userId}/reject`, { reason: 'ADMIN_REJECTED' })).status).toBe(403);

    const granted = await seedLimitedAdmin(ctx.prisma, `avtmod_rej_ok_${uniq()}@example.bz`, ['avatars.moderate']);
    const gc = await login(granted.email, granted.password);
    const rejected = await post(gc, `admin/avatars/${userId}/reject`, { reason: 'ADMIN_REJECTED' });
    expect(rejected.status).toBe(201);
    const row = await ctx.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.avatarStatus).toBe('REJECTED');
    expect(row.avatarPendingKey).toBeNull();
  });
});
