/**
 * MDF-1837 — an admin can SEE what a terminal holds and what has passed
 * through it, under logistics.read. Read only: no route here writes custody.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedLimitedAdmin, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let reader: string[];
let other: string[];
let hubId: string;
let otherHubId: string;
let held: string;
let gone: string;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/admin/logistics/hubs/${p}`).set('Cookie', c);

async function adminWith(email: string, permissions: string[]) {
  const a = await seedLimitedAdmin(ctx.prisma, email, permissions);
  return cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
}

const makeHub = async (code: string) =>
  (await ctx.prisma.logisticsHub.create({ data: { code, name: code, type: 'WATER_TAXI_TERMINAL', district: 'BELIZE', city: code } })).id;

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  reader = await adminWith('hub_reader@example.bz', ['logistics.read']);
  other = await adminWith('hub_other@example.bz', ['audit.read']);
  hubId = await makeHub('CUSTODY-A');
  otherHubId = await makeHub('CUSTODY-B');

  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));
  const parcel = async (reference: string) =>
    (await ctx.prisma.shipment.create({ data: { reference, service: 'DOOR_TO_DOOR', description: 'One box' } })).id;
  const move = (shipmentId: string, n: number, fromHolder: 'DRIVER' | 'HUB', toHolder: 'HUB' | 'CARRIER', hub: string) =>
    ctx.prisma.custodyEvent.create({ data: { shipmentId, occurredAt: at(n), fromHolder, toHolder, hubId: hub, note: `step ${n}` } });

  held = await parcel('CUS-HELD');
  gone = await parcel('CUS-GONE');
  const elsewhere = await parcel('CUS-ELSE');
  await move(gone, 1, 'DRIVER', 'HUB', hubId);
  await move(held, 2, 'DRIVER', 'HUB', hubId);
  await move(gone, 3, 'HUB', 'CARRIER', hubId);
  await move(elsewhere, 4, 'DRIVER', 'HUB', otherHubId);
});

afterAll(async () => {
  await ctx.app.close();
});

describe('GET /admin/logistics/hubs/:id/custody', () => {
  it('lists only what that hub is holding now', async () => {
    const res = await get(reader, `${hubId}/custody`).expect(200);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.items.map((i: { shipmentId: string }) => i.shipmentId)).toEqual([held]);
    expect(res.body.items[0]).toMatchObject({ hubId, reference: 'CUS-HELD', isTest: false });
  });

  it('pages through every transfer at that hub, newest first', async () => {
    const first = await get(reader, `${hubId}/custody/history?limit=2`).expect(200);
    expect(first.body.items.map((i: { note: string }) => i.note)).toEqual(['step 3', 'step 2']);
    expect(first.body.items[0]).toMatchObject({ shipmentId: gone, reference: 'CUS-GONE', fromHolder: 'HUB', toHolder: 'CARRIER' });
    const next = await get(reader, `${hubId}/custody/history?limit=2&cursor=${first.body.nextCursor}`).expect(200);
    expect(next.body.items.map((i: { note: string }) => i.note)).toEqual(['step 1']);
    expect(next.body.nextCursor).toBeNull();
  });

  it('refuses a cursor from another hub, and 404s an unknown hub', async () => {
    const foreign = await ctx.prisma.custodyEvent.findFirstOrThrow({ where: { hubId: otherHubId } });
    await get(reader, `${hubId}/custody/history?cursor=${foreign.id}`).expect(400);
    await get(reader, 'nope/custody').expect(404);
    await get(reader, 'nope/custody/history').expect(404);
  });

  it('needs logistics.read', async () => {
    await get(other, `${hubId}/custody`).expect(403);
    await get(other, `${hubId}/custody/history`).expect(403);
  });
});
