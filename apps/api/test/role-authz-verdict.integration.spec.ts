/**
 * ROLE-AUTHZ-VERDICT fixes (see docs/ROLE-AUTHZ-VERDICT.md): each test pins one wrong door that was open.
 * The terminal-history case lives in terminal-history.integration.spec.ts next to its fixtures.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const call = (m: 'get' | 'post' | 'put' | 'delete', c: string[], p: string, b?: object) => {
  const r = request(ctx.server)[m](`/api/${p}`).set('Cookie', c);
  return b ? r.send(b) : r;
};

async function user(prefix: string, roleCode?: 'REAL_ESTATE_AGENT' | 'PROPERTY_OWNER' | 'EMPLOYER') {
  const email = `${prefix.toLowerCase()}_${uniq()}@ex.bz`;
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'A', lastName: 'B', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const id = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  if (roleCode) await ctx.prisma.userRole.create({ data: { userId: id, roleCode, status: 'APPROVED', approvedAt: new Date() } });
  const cookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: 'CustomerPass123' }));
  return { id, cookies };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
});
afterAll(async () => { await ctx.app.close(); });

describe('role authorization fixes', () => {
  it('a replaced agent loses access to the listing; the current agent and the owner keep theirs', async () => {
    const owner = await user('own', 'PROPERTY_OWNER');
    expect((await call('put', owner.cookies, 'property-owner/profile', { legalName: `Owner ${uniq()}` })).status).toBe(200);
    const mkAgent = async (label: string) => {
      const u = await user(label, 'REAL_ESTATE_AGENT');
      expect((await call('put', u.cookies, 'real-estate-agent/profile', { displayName: `Agent ${label} ${uniq()}` })).status).toBe(200);
      const profile = await ctx.prisma.realEstateAgentProfile.update({ where: { userId: u.id }, data: { approvalStatus: 'APPROVED' } });
      return { ...u, profile };
    };
    const a = await mkAgent('agA');
    const b = await mkAgent('agB');
    const c = await call('post', owner.cookies, 'property-owner/listings', {
      purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`, description: 'A wonderful family home with a garden and sea views, close to town.', priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City',
    });
    expect(c.status).toBe(201);
    const listingId = c.body.id as string;

    const assign = async (agent: { profile: { id: string }; cookies: string[] }) => {
      expect((await call('post', owner.cookies, `property-owner/listings/${listingId}/assign-agent`, { agentProfileId: agent.profile.id })).status).toBe(201);
      const asn = await ctx.prisma.propertyListingAssignment.findFirstOrThrow({ where: { listingId, agentProfileId: agent.profile.id, status: 'PENDING' } });
      expect((await call('post', agent.cookies, `real-estate-agent/assignments/${asn.id}/accept`)).status).toBe(201);
      return asn.id;
    };
    const asnA = await assign(a);
    expect((await call('get', a.cookies, `real-estate-agent/listings/${listingId}`)).status).toBe(200); // A manages it
    const asnB = await assign(b);

    expect((await call('get', b.cookies, `real-estate-agent/listings/${listingId}`)).status).toBe(200);
    expect((await call('get', owner.cookies, `property-owner/listings/${listingId}`)).status).toBe(200);
    // A was replaced: no read, no status change, no private documents
    expect((await call('get', a.cookies, `real-estate-agent/listings/${listingId}`)).status).toBe(404);
    expect((await call('post', a.cookies, `real-estate-agent/listings/${listingId}/status`, { action: 'ARCHIVE' })).status).toBe(404);
    expect((await call('get', a.cookies, `real-estate-agent/listings/${listingId}/documents`)).status).toBe(404);
    expect((await ctx.prisma.propertyListingAssignment.findUniqueOrThrow({ where: { id: asnA } })).status).toBe('ENDED');
    expect((await ctx.prisma.propertyListingAssignment.findUniqueOrThrow({ where: { id: asnB } })).status).toBe('ACCEPTED');

    // a SUSPENDED current agent keeps no manage rights; the owner still does; restoring the agent restores access
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: b.profile.id }, data: { approvalStatus: 'SUSPENDED' } });
    expect((await call('get', b.cookies, `real-estate-agent/listings/${listingId}`)).status).toBe(404);
    expect((await call('get', owner.cookies, `property-owner/listings/${listingId}`)).status).toBe(200);
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: b.profile.id }, data: { approvalStatus: 'APPROVED', isActive: false } });
    expect((await call('get', b.cookies, `real-estate-agent/listings/${listingId}`)).status).toBe(404);
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: b.profile.id }, data: { isActive: true } });
    expect((await call('get', b.cookies, `real-estate-agent/listings/${listingId}`)).status).toBe(200);
  });

  it('DELETE /job-seeker/saved/:jobId really unsaves (a catch-all route used to swallow it)', async () => {
    const emp = await user('emp', 'EMPLOYER');
    expect((await call('put', emp.cookies, 'employer/profile', { companyName: `Acme ${uniq()}`, contactEmail: `hr${uniq()}@acme.bz` })).status).toBe(200);
    const j = await call('post', emp.cookies, 'employer/jobs', { title: `Role ${uniq()}`, employmentType: 'FULL_TIME', description: 'Build things. '.repeat(5), workArrangement: 'ONSITE', district: 'BELIZE' });
    expect(j.status).toBe(201);
    await call('post', emp.cookies, `employer/jobs/${j.body.id}/submit`);
    expect((await call('post', admin, `admin/jobs/${j.body.id}/moderate`, { action: 'APPROVE' })).body.status).toBe('PUBLISHED');

    const seeker = await user('seek');
    expect((await call('post', seeker.cookies, `job-seeker/saved/${j.body.id}`)).status).toBe(201);
    expect(await ctx.prisma.savedJob.count({ where: { userId: seeker.id } })).toBe(1);
    expect((await call('delete', seeker.cookies, `job-seeker/saved/${j.body.id}`)).status).toBe(200);
    expect(await ctx.prisma.savedJob.count({ where: { userId: seeker.id } })).toBe(0);
  });

  it('a role an admin REVOKED cannot be re-granted by re-applying, even an auto-approve role', async () => {
    const u = await user('rev');
    // fresh application for the auto-approve role works as before
    expect((await call('post', u.cookies, 'roles/applications', { roleCode: 'JOB_SEEKER', documentKeys: [] })).status).toBe(201);
    expect((await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId: u.id, roleCode: 'JOB_SEEKER' } } })).status).toBe('APPROVED');
    await ctx.prisma.userRole.update({ where: { userId_roleCode: { userId: u.id, roleCode: 'JOB_SEEKER' } }, data: { status: 'REVOKED' } });

    expect((await call('post', u.cookies, 'roles/applications', { roleCode: 'JOB_SEEKER', documentKeys: [] })).status).toBe(201);
    const after = await ctx.prisma.userRole.findUniqueOrThrow({ where: { userId_roleCode: { userId: u.id, roleCode: 'JOB_SEEKER' } } });
    expect(after.status).toBe('PENDING'); // an admin must approve it again
  });
});
