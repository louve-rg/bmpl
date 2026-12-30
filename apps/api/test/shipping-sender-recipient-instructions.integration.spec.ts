/**
 * MDF-1837 — the SENDER can send or resend the recipient's verification
 * instructions, and neither their response nor the email carries any code or
 * one-time token: it is a link to the tracking page, where the recipient asks
 * for their own.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import { EmailService } from '../src/email/email.service';
import { bootApp, cookiesOf, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
let sender: { cookies: string[]; userId: string };
let stranger: { cookies: string[]; userId: string };
let send: MockInstance<EmailService['sendDetailed']>;
let seq = 0;

const HANDOFF = '481516';
const COLLECTION = '234299';

async function register(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

async function shipment(over: Record<string, unknown> = {}) {
  seq += 1;
  const s = await ctx.prisma.shipment.create({
    data: {
      reference: `SRI-${seq}`, service: 'DOOR_TO_DOOR', status: 'AWAITING_PICKUP', customerUserId: sender.userId,
      destinationEmail: 'recipient@example.bz', recipientToken: `tok-sri-${seq}`, collectionPin: COLLECTION, ...over,
    },
  });
  await ctx.prisma.shipmentLeg.create({ data: { shipmentId: s.id, sequence: 1, kind: 'DIRECT', mode: 'LAND', handoffPin: HANDOFF } });
  return s;
}

const resend = (cookies: string[], reference: string) =>
  request(ctx.server).post(`/api/shipping/${reference}/recipient-instructions`).set('Cookie', cookies).send({});

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  sender = await register('sri_sender@example.bz');
  stranger = await register('sri_stranger@example.bz');
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(() => {
  vi.restoreAllMocks();
  send = vi.spyOn(ctx.app.get(EmailService), 'sendDetailed').mockResolvedValue({ delivered: true, outcome: 'sent' } as never);
});

const sentEmail = () => send.mock.calls[0]![0] as { to: string; subject: string; body: string };

describe('POST /shipping/:reference/recipient-instructions', () => {
  it('emails the recipient a tracking link and no secret, to the sender who booked it', async () => {
    const s = await shipment();
    const res = await resend(sender.cookies, s.reference).expect(201);
    expect(res.body).toEqual({ outcome: 'SENT', retryAfter: expect.any(String) });

    expect(send).toHaveBeenCalledTimes(1);
    expect(sentEmail().to).toBe('recipient@example.bz');
    expect(sentEmail().body).toContain(`/track/${s.recipientToken}`);
    expect(sentEmail().body).toContain('delivery code');
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.deliveryCodeRevealToken).toBeNull();
    const everything = JSON.stringify([res.body, send.mock.calls]);
    expect(everything).not.toContain(HANDOFF);
    expect(everything).not.toContain(COLLECTION);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'SHIPMENT_RECIPIENT_INSTRUCTIONS_SENT' } });
    expect(audit.actorId).toBe(sender.userId);
  });

  it('names the collection code for a parcel collected at a hub', async () => {
    const s = await shipment({ service: 'DOOR_TO_HUB' });
    await resend(sender.cookies, s.reference).expect(201);
    expect(sentEmail().body).toContain('collection code');
  });

  it('allows one send per cooldown, even when two arrive together', async () => {
    const s = await shipment();
    const both = await Promise.all([resend(sender.cookies, s.reference), resend(sender.cookies, s.reference)]);
    expect(both.map((r) => r.body.outcome).sort()).toEqual(['COOLDOWN', 'SENT']);
    expect((await resend(sender.cookies, s.reference)).body.outcome).toBe('COOLDOWN');
    expect(send).toHaveBeenCalledTimes(1);

    // Once the window has passed it is a genuine resend.
    await ctx.prisma.shipment.update({ where: { id: s.id }, data: { recipientInstructionsSentAt: new Date(Date.now() - 6 * 60_000) } });
    expect((await resend(sender.cookies, s.reference)).body.outcome).toBe('SENT');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not start the cooldown when the email did not go out', async () => {
    const s = await shipment();
    send.mockResolvedValueOnce({ delivered: false, outcome: 'provider_error' } as never);
    expect((await resend(sender.cookies, s.reference)).body).toEqual({ outcome: 'SEND_FAILED', retryAfter: null });
    expect((await resend(sender.cookies, s.reference)).body.outcome).toBe('SENT');
  });

  it('refuses anyone but the sender, a finished shipment, and a missing email', async () => {
    const s = await shipment();
    await resend(stranger.cookies, s.reference).expect(404);
    await resend(sender.cookies, (await shipment({ status: 'DELIVERED' })).reference).expect(400);
    await resend(sender.cookies, (await shipment({ destinationEmail: null })).reference).expect(400);
    expect(send).not.toHaveBeenCalled();
  });
});
