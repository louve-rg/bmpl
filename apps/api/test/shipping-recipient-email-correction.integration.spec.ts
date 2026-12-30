/**
 * MDF-1844 D5/D6 — correcting the recipient's email kills any unlock token
 * already sent to the old address, and does not leave the new address waiting
 * out the old cooldown.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import { EmailService } from '../src/email/email.service';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let sender: { cookies: string[]; userId: string };
let send: MockInstance<EmailService['sendDetailed']>;
let seq = 0;

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email: 'corr_sender@example.bz', password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'corr_sender@example.bz' } });
  sender = { cookies: cookiesOf(reg), userId: user.id };
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(() => {
  vi.restoreAllMocks();
  send = vi.spyOn(ctx.app.get(EmailService), 'sendDetailed').mockResolvedValue({ delivered: true, outcome: 'sent' } as never);
});

async function shipment(email: string | null) {
  seq += 1;
  const s = await ctx.prisma.shipment.create({
    data: {
      reference: `COR-${seq}`, service: 'DOOR_TO_DOOR', status: 'AWAITING_PICKUP', customerUserId: sender.userId,
      destinationEmail: email, recipientToken: `tok-cor-${seq}`,
    },
  });
  await ctx.prisma.shipmentLeg.create({ data: { shipmentId: s.id, sequence: 1, kind: 'DIRECT', mode: 'LAND', handoffPin: '123456' } });
  return s;
}

const track = (token: string, path: string, body: object = {}) =>
  request(ctx.server).post(`/api/shipping/track/${token}/${path}`).send(body);
const correct = (reference: string, body: object) =>
  request(ctx.server).patch(`/api/shipping/${reference}/recipient-contact`).set('Cookie', sender.cookies).send(body);
const row = (id: string) => ctx.prisma.shipment.findUniqueOrThrow({ where: { id } });

describe('correcting the recipient email', () => {
  it('kills the unlock tokens sent to the wrong address', async () => {
    const s = await shipment('wrong@example.bz');
    await track(s.recipientToken!, 'delivery-code/request').expect(201);
    await track(s.recipientToken!, 'collection-code/request').expect(201);
    const before = await row(s.id);

    await correct(s.reference, { email: 'right@example.bz' }).expect(200);

    await track(s.recipientToken!, 'delivery-code/reveal', { revealToken: before.deliveryCodeRevealToken }).expect(400);
    await track(s.recipientToken!, 'collection-code/reveal', { revealToken: before.collectionCodeRevealToken }).expect(400);
  });

  it('lets the new address be emailed at once, including after a request that had no address', async () => {
    const s = await shipment(null);
    await track(s.recipientToken!, 'delivery-code/request').expect(201);
    expect(send).not.toHaveBeenCalled();

    await correct(s.reference, { email: 'added@example.bz' }).expect(200);
    await track(s.recipientToken!, 'delivery-code/request').expect(201);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].to).toBe('added@example.bz');
  });

  it('leaves the token and cooldown alone when the address does not change', async () => {
    const s = await shipment('same@example.bz');
    await track(s.recipientToken!, 'delivery-code/request').expect(201);
    const before = await row(s.id);

    await correct(s.reference, { name: 'New Name', email: 'Same@Example.bz' }).expect(200);

    const after = await row(s.id);
    expect(after.deliveryCodeRevealToken).toBe(before.deliveryCodeRevealToken);
    expect(after.deliveryCodeRevealRequestedAt).toEqual(before.deliveryCodeRevealRequestedAt);
  });
});
