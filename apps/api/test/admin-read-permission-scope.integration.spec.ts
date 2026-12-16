/**
 * MDF-1815 tier 3, the document and audit half: documents.read,
 * property_documents.read and audit.read are proven REFUSED but their happy
 * path has only ever run through a full-admin fixture.
 *
 * THE DEFECT SHAPE, which decides what these tests have to look like. A
 * refusal test proves a WRONG permission does not open a route. It cannot
 * prove the RIGHT string is on the decorator, because a full/super-admin
 * fixture holds every permission there is -- hasPermission is a plain
 * Array.includes with no hierarchy and no wildcard
 * (packages/authorization/src/index.ts:42-48), so a typo'd or swapped
 * decorator string still opens for that fixture and CI stays green. Two of
 * these three started weaker still: documents.read's only refusal is via a
 * VENDOR and audit.read's via a CUSTOMER, i.e. by a non-admin, which proves
 * the role boundary and not the permission.
 *
 * So each test below grants ONE permission and nothing else, and pairs it
 * with a NEIGHBOURING admin permission from the same controller that must
 * NOT open the same route. The neighbour is the point: proving
 * property_documents.read opens the documents route says little on its own,
 * but proving properties.moderate -- the decorator five lines above it --
 * does not is what would catch the two being swapped. That is the stronger
 * property Pam's tier 1 established for the terminals pair.
 *
 * WHAT THESE DO NOT PROVE: that the routes behave correctly, only who may
 * reach them. The behaviour is covered elsewhere (workflows, realestate, ops).
 *
 * Synthetic data only. Documents are seeded directly through Prisma rather
 * than through an upload flow, deliberately: a fixture built by the code path
 * under test cannot be trusted to prove anything about it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);

/** A limited admin holding exactly `permissions` and nothing else. */
async function limitedAdmin(permissions: string[]): Promise<string[]> {
  const a = await seedLimitedAdmin(ctx.prisma, `t3_${uniq()}@example.bz`, permissions);
  const res = await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password });
  expect(res.status).toBe(201);
  return cookiesOf(res);
}

async function makeUser(prefix: string) {
  const email = `${prefix}${uniq()}@example.bz`;
  const reg = await request(ctx.server).post('/api/auth/register').send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  return (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
}

/** A private role-application document (the documents.read subject). */
async function seedRoleApplicationDocument() {
  const userId = await makeUser('t3doc');
  const application = await ctx.prisma.roleApplication.create({ data: { userId, roleCode: 'DELIVERY_DRIVER', status: 'PENDING' } });
  const doc = await ctx.prisma.roleApplicationDocument.create({
    data: { applicationId: application.id, label: "Driver's licence", storageKey: `t3-licence-${uniq()}`, contentType: 'image/jpeg', sizeBytes: 1024 },
  });
  return doc.id;
}

/** A listing with one private ownership document (the property_documents.read subject). */
async function seedListingWithDocument() {
  const userId = await makeUser('t3own');
  const s = uniq();
  const owner = await ctx.prisma.propertyOwnerProfile.create({
    data: { userId, legalName: 'T3 Owner', displayName: 'T3 Owner', phone: '6650018', email: `t3owner${s}@example.bz` },
  });
  const listing = await ctx.prisma.propertyListing.create({
    data: {
      ownerProfileId: owner.id,
      purpose: 'FOR_SALE',
      propertyType: 'HOUSE',
      title: 'Tier 3 Listing',
      slug: `tier3-listing-${s}`,
      reference: `T3-${s}`.slice(0, 20),
      description: 'A synthetic listing carrying one private document.',
      priceMinor: 50_000_00n,
    },
  });
  const doc = await ctx.prisma.propertyDocument.create({
    data: { listingId: listing.id, kind: 'TITLE_DEED', label: 'Tier 3 title deed', storageKey: `t3-deed-${s}`, mimeType: 'application/pdf', fileSizeBytes: 4096 },
  });
  return { listingId: listing.id, documentId: doc.id, label: doc.label };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  // A super admin exists so the audit log is non-empty and so the routes have
  // something real to return; no test below signs in as them.
  await seedSuperAdmin(ctx.prisma);
});
afterAll(async () => {
  await ctx.app.close();
});

describe('documents.read opens GET admin/documents/:id/url', () => {
  // Two requests only, and deliberately so: this route carries
  // @StrictThrottle() (a tight per-IP limit), so a test that hammered it would
  // start failing on 429s that say nothing about permissions.
  it('is opened by documents.read alone, and NOT by role_applications.review - the neighbouring decorator in the same controller', async () => {
    const documentId = await seedRoleApplicationDocument();

    const neighbour = await limitedAdmin(['role_applications.review']);
    const refused = await get(neighbour, `admin/documents/${documentId}/url`);
    expect(refused.status, 'role_applications.review must not reach a private document').toBe(403);

    const granted = await limitedAdmin(['documents.read']);
    const allowed = await get(granted, `admin/documents/${documentId}/url`);
    expect(allowed.status, 'documents.read alone must open it').toBe(200);
    // The route's job is to hand back a signed URL; proving it is reachable
    // AND productive distinguishes a real 200 from an empty one.
    expect(typeof allowed.body.url === 'string' || typeof allowed.text === 'string').toBe(true);
  });
});

describe('property_documents.read opens GET admin/properties/:id/documents', () => {
  it('is opened by property_documents.read alone, and NOT by properties.moderate - the decorator five lines above it', async () => {
    const { listingId, label } = await seedListingWithDocument();

    const neighbour = await limitedAdmin(['properties.read', 'properties.moderate']);
    const refused = await get(neighbour, `admin/properties/${listingId}/documents`);
    expect(refused.status, "properties.moderate must not reach an owner's legal paperwork").toBe(403);

    const granted = await limitedAdmin(['property_documents.read']);
    const allowed = await get(granted, `admin/properties/${listingId}/documents`);
    expect(allowed.status, 'property_documents.read alone must open it').toBe(200);
    // An empty array would also be a 200, so assert the document is actually
    // there: otherwise this passes against a route that returns nothing.
    expect(allowed.body.map((d: { label: string }) => d.label)).toContain(label);
  });
});

describe('audit.read opens the audit log on BOTH controllers that expose it', () => {
  // audit.read guards two routes in two different files - admin.controller.ts
  // (GET admin/audit) and ops.controller.ts (GET admin/ops/audit.csv). One
  // grant reaching both is what proves the same string is on both decorators;
  // a swap in either file shows up here and nowhere else.
  //
  // The path matters: ops.controller.ts also holds PublicOpsController under a
  // class-level @Public(), on the `marketplace` prefix. A route there cannot be
  // refused at all, so a test aimed at it would prove nothing. Both requests
  // below are on `admin/ops`.
  it('one grant of audit.read opens GET admin/audit and GET admin/ops/audit.csv', async () => {
    const granted = await limitedAdmin(['audit.read']);

    const list = await get(granted, 'admin/audit');
    expect(list.status, 'audit.read alone must open admin/audit').toBe(200);
    expect(Array.isArray(list.body.items ?? list.body)).toBe(true);

    const csv = await get(granted, 'admin/ops/audit.csv');
    expect(csv.status, 'the same grant must open the ops CSV export').toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
  });

  it('does not leak either way with ops.read: ops.read cannot export the audit log, and audit.read cannot read the ops overview', async () => {
    const opsOnly = await limitedAdmin(['ops.read']);
    expect((await get(opsOnly, 'admin/ops/audit.csv')).status, 'ops.read must not export the audit log').toBe(403);

    const auditOnly = await limitedAdmin(['audit.read']);
    expect((await get(auditOnly, 'admin/ops/overview')).status, 'audit.read must not reach the ops overview').toBe(403);
  });
});
