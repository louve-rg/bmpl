/**
 * Agent <-> agency link (RE-AGENCY-LINK). The agency MANAGER invites an approved agent, the AGENT
 * accepts; neither side can force it. An agent belongs to at most one agency; listings follow the
 * agent on accept and revert to the agent alone on leave/removal; every repeat is idempotent; and
 * every refusal (wrong party, unapproved agency, other agency's agent, double membership) is proven.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;
const base = '/api/real-estate-agent';
const get = (c: string[], p: string) => request(ctx.server).get(`${base}/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`${base}/${p}`).set('Cookie', c).send(b);
const del = (c: string[], p: string) => request(ctx.server).delete(`${base}/${p}`).set('Cookie', c);

async function agentUser(label: string, withAgency = false) {
  const email = `${label.toLowerCase()}_${uniq()}@ex.bz`;
  const r = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'A', lastName: 'G', acceptedTerms: true });
  expect(r.status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'REAL_ESTATE_AGENT', status: 'APPROVED', approvedAt: new Date() } });
  const login = await request(ctx.server).post('/api/auth/login').send({ email, password: 'CustomerPass123' });
  const cookies = cookiesOf(login);
  expect((await request(ctx.server).put(`${base}/profile`).set('Cookie', cookies).send({ displayName: `Agent ${label} ${uniq()}` })).status).toBe(200);
  const agent = await ctx.prisma.realEstateAgentProfile.update({ where: { userId }, data: { approvalStatus: 'APPROVED' } });
  let agency: { id: string; name: string } | null = null;
  if (withAgency) {
    expect((await request(ctx.server).put(`${base}/agency`).set('Cookie', cookies).send({ name: `Agency ${label} ${uniq()}`, contactEmail: `ag${uniq()}@x.bz` })).status).toBe(200);
    agency = await ctx.prisma.agencyProfile.update({ where: { managerUserId: userId }, data: { approvalStatus: 'APPROVED' } });
  }
  return { userId, cookies, agent, agency };
}
async function listingFor(agentProfileId: string, status: 'DRAFT' | 'PUBLISHED' = 'DRAFT') {
  const ownerEmail = `own_${uniq()}@ex.bz`;
  const r = await request(ctx.server).post('/api/auth/register').send({ email: ownerEmail, password: 'CustomerPass123', firstName: 'O', lastName: 'W', acceptedTerms: true });
  expect(r.status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email: ownerEmail } })).id;
  await ctx.prisma.userRole.create({ data: { userId, roleCode: 'PROPERTY_OWNER', status: 'APPROVED', approvedAt: new Date() } });
  const cookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: ownerEmail, password: 'CustomerPass123' }));
  expect((await request(ctx.server).put('/api/property-owner/profile').set('Cookie', cookies).send({ legalName: `Owner ${uniq()}` })).status).toBe(200);
  const c = await request(ctx.server).post('/api/property-owner/listings').set('Cookie', cookies).send({
    purpose: 'FOR_SALE', propertyType: 'HOUSE', title: `Villa ${uniq()}`, description: 'A wonderful family home with a garden and sea views, close to town.', priceMinor: 25000000, district: 'BELIZE', locality: 'Belize City',
  });
  expect(c.status).toBe(201);
  await ctx.prisma.propertyListing.update({ where: { id: c.body.id }, data: { agentProfileId, status } });
  return c.body.id as string;
}
const inbox = (userId: string) => ctx.prisma.notificationRecipient.findMany({ where: { userId }, include: { notification: true } });
const kinds = async (userId: string) => (await inbox(userId)).map((r) => (r.notification.data as { kind?: string } | null)?.kind).filter(Boolean);

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});
afterAll(async () => { await ctx.app.close(); });

describe('agency <-> agent link', () => {
  it('invite -> accept links the agent but leaves their listings personal; leaving keeps them with the agent; all repeats are idempotent', async () => {
    const mgr = await agentUser('mgr', true);
    const ag = await agentUser('ag');
    const draft = await listingFor(ag.agent.id, 'DRAFT');
    const live = await listingFor(ag.agent.id, 'PUBLISHED');

    const inv = await post(mgr.cookies, 'agency/members', { agentProfileId: ag.agent.id });
    expect(inv.status).toBe(201);
    expect(inv.body.status).toBe('PENDING');
    const again = await post(mgr.cookies, 'agency/members', { agentSlug: ag.agent.slug });
    expect(again.body.id).toBe(inv.body.id); // same invite, no duplicate
    expect(await ctx.prisma.agencyAgentInvite.count({ where: { agencyId: mgr.agency!.id } })).toBe(1);
    expect((await kinds(ag.userId)).filter((k) => k === 'AGENCY_AGENT_INVITE')).toHaveLength(1); // no second notification

    const mine = await get(ag.cookies, 'agency-invites');
    expect(mine.body).toHaveLength(1);
    expect(mine.body[0]).toMatchObject({ id: inv.body.id, agency: { id: mgr.agency!.id } });
    expect((await get(mgr.cookies, 'agency/members')).body.invites).toHaveLength(1);

    expect((await post(ag.cookies, `agency-invites/${inv.body.id}/accept`)).status).toBe(201);
    expect((await post(ag.cookies, `agency-invites/${inv.body.id}/accept`)).body).toMatchObject({ joined: true }); // idempotent
    expect((await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: ag.agent.id } })).agencyId).toBe(mgr.agency!.id);
    // joining does not hand the agent's existing listings to the agency (the owner did not consent to that)
    for (const id of [draft, live]) expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } })).agencyId).toBeNull();
    expect(await kinds(mgr.userId)).toContain('AGENCY_AGENT_JOINED');
    const members = (await get(mgr.cookies, 'agency/members')).body;
    expect(members.members.map((m: { id: string }) => m.id)).toEqual([ag.agent.id]);
    expect(members.invites).toHaveLength(0);
    expect((await post(mgr.cookies, 'agency/members', { agentProfileId: ag.agent.id })).body).toMatchObject({ alreadyMember: true });

    // a listing that does carry this agency (set explicitly) reverts to the agent alone when they leave
    await ctx.prisma.propertyListing.update({ where: { id: live }, data: { agencyId: mgr.agency!.id } });
    expect((await del(ag.cookies, `agency/members/${ag.agent.id}`)).body).toEqual({ removed: true });
    expect((await del(ag.cookies, `agency/members/${ag.agent.id}`)).body).toEqual({ removed: false }); // repeat
    expect((await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: ag.agent.id } })).agencyId).toBeNull();
    for (const [id, status] of [[draft, 'DRAFT'], [live, 'PUBLISHED']] as const) {
      const l = await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id } });
      expect(l).toMatchObject({ agencyId: null, agentProfileId: ag.agent.id, status });
    }
    expect(await kinds(mgr.userId)).toContain('AGENCY_AGENT_LEFT');

    // a later re-invite reuses the row and works again; the manager can then remove them
    const re = await post(mgr.cookies, 'agency/members', { agentProfileId: ag.agent.id });
    expect(re.body.id).toBe(inv.body.id);
    expect(await ctx.prisma.agencyAgentInvite.count({ where: { agencyId: mgr.agency!.id } })).toBe(1);
    expect((await post(ag.cookies, `agency-invites/${re.body.id}/accept`)).status).toBe(201);
    expect((await del(mgr.cookies, `agency/members/${ag.agent.id}`)).body).toEqual({ removed: true });
    expect((await ctx.prisma.propertyListing.findUniqueOrThrow({ where: { id: live } })).agencyId).toBeNull();
    expect(await kinds(ag.userId)).toContain('AGENCY_AGENT_LEFT');
    expect(await ctx.prisma.auditLog.count({ where: { action: 'AGENCY_AGENT_LINK_CHANGED' } })).toBeGreaterThanOrEqual(6);
  });

  it('declining and cancelling work, and are idempotent', async () => {
    const mgr = await agentUser('mgr2', true);
    const a = await agentUser('a2');
    const b = await agentUser('b2');
    const ia = (await post(mgr.cookies, 'agency/members', { agentProfileId: a.agent.id })).body;
    const ib = (await post(mgr.cookies, 'agency/members', { agentProfileId: b.agent.id })).body;
    expect((await post(a.cookies, `agency-invites/${ia.id}/decline`)).body).toEqual({ status: 'DECLINED' });
    expect((await post(a.cookies, `agency-invites/${ia.id}/decline`)).status).toBe(201); // repeat
    expect(await kinds(mgr.userId)).toEqual(['AGENCY_AGENT_DECLINED']); // notified once
    expect((await post(a.cookies, `agency-invites/${ia.id}/accept`)).status).toBe(409); // declined cannot be accepted
    expect((await del(mgr.cookies, `agency/invites/${ib.id}`)).body).toEqual({ cancelled: true });
    expect((await del(mgr.cookies, `agency/invites/${ib.id}`)).body).toEqual({ cancelled: false });
    expect((await post(b.cookies, `agency-invites/${ib.id}/accept`)).status).toBe(409); // cancelled cannot be accepted
    expect((await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: b.agent.id } })).agencyId).toBeNull();
  });

  it('refuses every wrong party and wrong state', async () => {
    const mgrA = await agentUser('mgrA', true);
    const mgrB = await agentUser('mgrB', true);
    const ag = await agentUser('agx');
    const other = await agentUser('other');
    const plain = await agentUser('plain'); // an agent with no agency of their own

    // a user with no agency cannot invite at all
    expect((await post(plain.cookies, 'agency/members', { agentProfileId: ag.agent.id })).status).toBe(404);
    // the body must name exactly one agent
    expect((await post(mgrA.cookies, 'agency/members', {})).status).toBe(400);
    expect((await post(mgrA.cookies, 'agency/members', { agentProfileId: ag.agent.id, agentSlug: ag.agent.slug })).status).toBe(400);
    // a manager cannot invite their own agent profile
    expect((await post(mgrA.cookies, 'agency/members', { agentProfileId: mgrA.agent.id })).status).toBe(409);
    expect(await ctx.prisma.agencyAgentInvite.count({ where: { agentProfileId: mgrA.agent.id } })).toBe(0);
    // an agent that is not approved cannot be invited
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: other.agent.id }, data: { approvalStatus: 'PENDING' } });
    expect((await post(mgrA.cookies, 'agency/members', { agentProfileId: other.agent.id })).status).toBe(400);
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: other.agent.id }, data: { approvalStatus: 'APPROVED' } });

    // an agency that is not approved cannot invite
    await ctx.prisma.agencyProfile.update({ where: { id: mgrB.agency!.id }, data: { approvalStatus: 'SUSPENDED' } });
    expect((await post(mgrB.cookies, 'agency/members', { agentProfileId: ag.agent.id })).status).toBe(403);
    await ctx.prisma.agencyProfile.update({ where: { id: mgrB.agency!.id }, data: { approvalStatus: 'APPROVED' } });

    const inv = (await post(mgrA.cookies, 'agency/members', { agentProfileId: ag.agent.id })).body;
    // only the invited agent can answer an invite; anyone else sees it as not found
    expect((await post(other.cookies, `agency-invites/${inv.id}/accept`)).status).toBe(404);
    expect((await post(other.cookies, `agency-invites/${inv.id}/decline`)).status).toBe(404);
    expect((await post(mgrA.cookies, `agency-invites/${inv.id}/accept`)).status).toBe(404); // the manager cannot force-link
    // only the inviting agency's manager can cancel it
    expect((await del(mgrB.cookies, `agency/invites/${inv.id}`)).status).toBe(404);
    expect((await ctx.prisma.agencyAgentInvite.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe('PENDING');
    // the agency must still be approved when the agent accepts
    await ctx.prisma.agencyProfile.update({ where: { id: mgrA.agency!.id }, data: { approvalStatus: 'SUSPENDED' } });
    expect((await post(ag.cookies, `agency-invites/${inv.id}/accept`)).status).toBe(409);
    expect((await get(ag.cookies, 'agency-invites')).body).toHaveLength(0); // and it is not offered to them
    await ctx.prisma.agencyProfile.update({ where: { id: mgrA.agency!.id }, data: { approvalStatus: 'APPROVED' } });

    expect((await post(ag.cookies, `agency-invites/${inv.id}/accept`)).status).toBe(201);
    // one agency at a time: B cannot invite A's agent
    expect((await post(mgrB.cookies, 'agency/members', { agentProfileId: ag.agent.id })).status).toBe(409);
    // an invite that was pending when the agent joined elsewhere cannot then be accepted
    const stale = (await post(mgrB.cookies, 'agency/members', { agentProfileId: other.agent.id })).body;
    await ctx.prisma.realEstateAgentProfile.update({ where: { id: other.agent.id }, data: { agencyId: mgrA.agency!.id } });
    expect((await post(other.cookies, `agency-invites/${stale.id}/accept`)).status).toBe(409);
    expect((await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: other.agent.id } })).agencyId).toBe(mgrA.agency!.id);

    // removal: B's manager cannot remove A's agent, a stranger cannot, only A's manager or the agent can
    expect((await del(mgrB.cookies, `agency/members/${ag.agent.id}`)).status).toBe(404);
    expect((await del(plain.cookies, `agency/members/${ag.agent.id}`)).status).toBe(404);
    expect((await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: ag.agent.id } })).agencyId).toBe(mgrA.agency!.id);
    expect((await del(mgrA.cookies, `agency/members/${ag.agent.id}`)).body).toEqual({ removed: true });
  });

  it('two concurrent accepts for different agencies link the agent to exactly one', async () => {
    const mgrA = await agentUser('raceA', true);
    const mgrB = await agentUser('raceB', true);
    const ag = await agentUser('raceAg');
    const ia = (await post(mgrA.cookies, 'agency/members', { agentProfileId: ag.agent.id })).body;
    const ib = (await post(mgrB.cookies, 'agency/members', { agentProfileId: ag.agent.id })).body;
    const [ra, rb] = await Promise.all([post(ag.cookies, `agency-invites/${ia.id}/accept`), post(ag.cookies, `agency-invites/${ib.id}/accept`)]);
    expect([ra.status, rb.status].sort()).toEqual([201, 409]);
    const linked = (await ctx.prisma.realEstateAgentProfile.findUniqueOrThrow({ where: { id: ag.agent.id } })).agencyId;
    expect([mgrA.agency!.id, mgrB.agency!.id]).toContain(linked);
    expect(await ctx.prisma.agencyAgentInvite.count({ where: { agentProfileId: ag.agent.id, status: 'ACCEPTED' } })).toBe(1);
  });
});
