/**
 * MDF-1837 — GET /admin/audit filters: by shipment, by action, with paging.
 *
 * Audit rows name a shipment four different ways (shipmentId, reference, or only
 * a legId, in newValue or previousValue). A filter that knows one of them hides
 * part of a parcel's history, so each shape is seeded here, next to a second
 * shipment whose rows must never appear.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let cookies: string[];
let shipmentId: string;
const reference = 'AUD-ONE-1';

const list = (query: string) => request(ctx.server).get(`/api/admin/audit${query}`).set('Cookie', cookies);
const reasons = (body: { items: { reason: string }[] }) => body.items.map((i) => i.reason);

async function makeShipment(ref: string) {
  const shipment = await ctx.prisma.shipment.create({ data: { reference: ref, service: 'DOOR_TO_DOOR' } });
  const leg = await ctx.prisma.shipmentLeg.create({ data: { shipmentId: shipment.id, sequence: 1, kind: 'DIRECT', mode: 'LAND' } });
  return { shipment, leg };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedLimitedAdmin(ctx.prisma, 'audit_q@example.bz', ['audit.read']);
  const login = await request(ctx.server).post('/api/auth/login').send({ email: admin.email, password: admin.password });
  cookies = cookiesOf(login);

  const one = await makeShipment(reference);
  const two = await makeShipment('AUD-TWO-2');
  shipmentId = one.shipment.id;

  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));
  const row = (n: number, reason: string, data: object, action: 'SHIPMENT_CREATED' | 'SHIPMENT_LEG_ACCEPTED' = 'SHIPMENT_CREATED') =>
    ctx.prisma.auditLog.create({ data: { action, reason, createdAt: at(n), ...data } });
  await row(1, 'by-id', { newValue: { shipmentId } });
  await row(2, 'by-reference', { newValue: { reference } }, 'SHIPMENT_LEG_ACCEPTED');
  await row(3, 'by-leg', { newValue: { legId: one.leg.id } }, 'SHIPMENT_LEG_ACCEPTED');
  await row(4, 'by-previous', { previousValue: { shipmentId } });
  await row(5, 'other-shipment', { newValue: { shipmentId: two.shipment.id, reference: 'AUD-TWO-2', legId: two.leg.id } });
});

afterAll(async () => {
  await ctx.app.close();
});

describe('GET /admin/audit', () => {
  it('returns every row about one shipment, newest first, by id or by tracking reference', async () => {
    for (const key of [shipmentId, reference]) {
      const res = await list(`?shipment=${key}`).expect(200);
      expect(reasons(res.body)).toEqual(['by-previous', 'by-leg', 'by-reference', 'by-id']);
      expect(res.body.total).toBe(4);
    }
  });

  it('returns nothing, not everything, for a shipment that does not exist', async () => {
    const res = await list('?shipment=NOPE-000').expect(200);
    expect(res.body).toMatchObject({ total: 0, items: [] });
  });

  it('filters by action, alone and combined with a shipment', async () => {
    const res = await list('?action=SHIPMENT_LEG_ACCEPTED').expect(200);
    expect(reasons(res.body)).toEqual(['by-leg', 'by-reference']);
    const both = await list(`?shipment=${reference}&action=SHIPMENT_CREATED`).expect(200);
    expect(reasons(both.body)).toEqual(['by-previous', 'by-id']);
  });

  it('pages through the matches', async () => {
    const res = await list(`?shipment=${reference}&page=2&pageSize=3`).expect(200);
    expect(res.body).toMatchObject({ total: 4, page: 2, pageSize: 3 });
    expect(reasons(res.body)).toEqual(['by-id']);
  });

  it('refuses a query it cannot honour', async () => {
    for (const q of ['?action=NOT_AN_ACTION', '?pageSize=101', '?page=0', '?page=abc']) {
      expect((await list(q)).status, q).toBe(400);
    }
  });
});
