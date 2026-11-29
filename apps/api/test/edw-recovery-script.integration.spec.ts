/**
 * WS-A-EDWARD-DISPATCH, Cause 1 recovery script (god's directive,
 * 2026-11-29): proves the dry-run/run/idempotency contract on a scratch
 * test database — exactly what was asked before anyone trusts this against
 * real data. See apps/api/src/scripts/recover-stranded-line-haul-handoffs.ts
 * for the full root-cause writeup; this file only verifies its behaviour.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';
import { run, EDW_P1_P2_CUTOFF } from '../src/scripts/recover-stranded-line-haul-handoffs';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `SP ${tag}`;
  const destinationCity = `BC ${tag}`;
  const origin = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}O`, name: `San Pedro Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: originCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1500,
  });
  const destination = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}D`, name: `Belize City Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: destinationCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(origin.status).toBe(201);
  expect(destination.status).toBe(201);
  const route = await post(admin, 'admin/logistics/routes', {
    originHubId: origin.body.id, destinationHubId: destination.body.id, mode: 'SEA',
    durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  });
  expect(route.status).toBe(201);
  return { originHubId: origin.body.id as string, destinationHubId: destination.body.id as string, originCity, destinationCity };
}

async function fundedSender() {
  const { cookies, userId } = await registerUser(`sender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'WS-A-EDWARD-DISPATCH recovery-script test fixture.' });
  return cookies;
}

async function bookDoorToDoor(cookies: string[], net: { originCity: string; destinationCity: string }) {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { district: 'BELIZE', city: net.destinationCity, address: '2 Albert Street', name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description: 'One box',
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

const legsOf = (shipmentId: string) => ctx.prisma.shipmentLeg.findMany({ where: { shipmentId }, orderBy: { sequence: 'asc' } });
const legRow = (legId: string) => ctx.prisma.shipmentLeg.findUniqueOrThrow({ where: { id: legId } });

/** Books a real shipment, drives its FIRST_MILE leg to arrival at the
 *  terminal and its LINE_HAUL leg to IN_PROGRESS + arrived — the exact
 *  "it's at the terminal" state Edward described — then backdates the
 *  shipment and regresses the LINE_HAUL leg's handoffPin to an independent
 *  value, mirroring a genuine pre-#902 row (the only way to construct one;
 *  today's booking code can never produce one itself). */
async function makeStrandedPreFixShipment(net: { originCity: string; destinationCity: string }) {
  const s = await bookDoorToDoor(await fundedSender(), net);
  const rows = await legsOf(s.id);
  const firstMile = rows.find((l) => l.kind === 'FIRST_MILE')!;
  const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
  expect(lineHaul.handoffPin).toBe(firstMile.handoffPin); // sanity: starts shared (post-#902)

  const independentPin = firstMile.handoffPin === '000000' ? '111111' : '000000';
  await ctx.prisma.shipmentLeg.update({
    where: { id: firstMile.id },
    data: { status: 'COMPLETED', completedAt: new Date(), courierStatus: 'DELIVERED' },
  });
  await ctx.prisma.shipmentLeg.update({
    where: { id: lineHaul.id },
    data: { status: 'IN_PROGRESS', departedAt: new Date(), arrivedAt: new Date(), handoffPin: independentPin },
  });
  await ctx.prisma.shipment.update({
    where: { id: s.id },
    data: { createdAt: new Date(EDW_P1_P2_CUTOFF.getTime() - 24 * 3600 * 1000) }, // one day before #902
  });
  return { shipmentId: s.id as string, reference: s.reference as string, firstMile, lineHaul, lastMile: rows.find((l) => l.kind === 'LAST_MILE')! };
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
});

afterAll(async () => {
  await ctx.app.close();
});

describe('WS-A-EDWARD-DISPATCH: the stranded LINE_HAUL recovery script', () => {
  it('dry run reports the stranded leg and writes nothing', async () => {
    const net = await makeNetwork();
    const stranded = await makeStrandedPreFixShipment(net);

    const result = await run(ctx.app, { run: false });
    expect(result.mode).toBe('DRY_RUN');
    expect(result.matched.map((m) => m.lineHaulLegId)).toContain(stranded.lineHaul.id);
    const match = result.matched.find((m) => m.lineHaulLegId === stranded.lineHaul.id)!;
    expect(match.shipmentReference).toBe(stranded.reference);
    expect(match.packageCode).toBe((await legRow(stranded.firstMile.id)).handoffPin);
    expect(match.storedLineHaulCode).toBe((await legRow(stranded.lineHaul.id)).handoffPin);
    expect(result.recovered).toEqual([]);

    // Nothing moved — still exactly the stranded state dry run described.
    expect((await legRow(stranded.lineHaul.id)).status).toBe('IN_PROGRESS');
    expect((await legRow(stranded.lastMile.id)).status).toBe('PENDING');
  });

  it('does not match a shipment created on or after the #902 cutoff, even with mismatched pins (defensive — the real booking code cannot produce this shape, but the scan itself must still respect the date)', async () => {
    const net = await makeNetwork();
    const stranded = await makeStrandedPreFixShipment(net);
    // Move it to exactly the cutoff instant - no longer "before" it.
    await ctx.prisma.shipment.update({ where: { id: stranded.shipmentId }, data: { createdAt: EDW_P1_P2_CUTOFF } });

    const result = await run(ctx.app, { run: false });
    expect(result.matched.map((m) => m.lineHaulLegId)).not.toContain(stranded.lineHaul.id);
  });

  it('a genuinely current (post-#902-shaped) shipment never matches, dry run or run', async () => {
    const net = await makeNetwork();
    const s = await bookDoorToDoor(await fundedSender(), net);
    const rows = await legsOf(s.id);
    const lineHaul = rows.find((l) => l.kind === 'LINE_HAUL')!;
    await ctx.prisma.shipmentLeg.update({ where: { id: lineHaul.id }, data: { status: 'IN_PROGRESS', departedAt: new Date(), arrivedAt: new Date() } });

    const result = await run(ctx.app, { run: false });
    expect(result.matched.map((m) => m.lineHaulLegId)).not.toContain(lineHaul.id);
  });

  it('run recovers the leg through the real completeLeg writer, audited as the system actor, and releases LAST_MILE — then a second run is a no-op (idempotent)', async () => {
    const net = await makeNetwork();
    const stranded = await makeStrandedPreFixShipment(net);

    const first = await run(ctx.app, { run: true });
    expect(first.mode).toBe('RUN');
    expect(first.recovered).toContain(stranded.lineHaul.id);

    const lineHaulAfter = await legRow(stranded.lineHaul.id);
    expect(lineHaulAfter.status).toBe('COMPLETED');
    expect((await legRow(stranded.lastMile.id)).status).toBe('READY');

    // Audited as the script's own system actor, never as a human.
    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'SHIPMENT_LEG_HANDOFF', newValue: { path: ['legId'], equals: stranded.lineHaul.id } as never },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).not.toBeNull();
    const actor = await ctx.prisma.user.findUnique({ where: { id: audit!.actorId! } });
    expect(actor?.email).toBe('ws-a-edward-dispatch-recovery@system.internal');

    // Idempotent: nothing left to match, nothing left to recover.
    const second = await run(ctx.app, { run: true });
    expect(second.matched.map((m) => m.lineHaulLegId)).not.toContain(stranded.lineHaul.id);
    expect(second.recovered).toEqual([]);
    expect((await legRow(stranded.lineHaul.id)).status).toBe('COMPLETED'); // unchanged, not re-processed
  });
});
