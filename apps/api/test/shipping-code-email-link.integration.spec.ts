/**
 * MDF-1840 — the two code-unlock emails tell the recipient to use the tracking
 * page, so they must say where it is. The link carries the tracking token only:
 * never the unlock token or a handover code.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { EmailService } from '../src/email/email.service';
import { bootApp, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});

afterAll(async () => {
  await ctx.app.close();
});

describe('code-unlock emails name the tracking page', () => {
  it.each(['delivery', 'collection'] as const)('%s code', async (kind) => {
    const token = `tok-link-${kind}`;
    const s = await ctx.prisma.shipment.create({
      data: { reference: `LNK-${kind}`, service: 'DOOR_TO_DOOR', destinationEmail: 'r@example.bz', recipientToken: token },
    });
    const send = vi.spyOn(ctx.app.get(EmailService), 'sendDetailed').mockResolvedValue({ delivered: true, outcome: 'sent' } as never);

    await request(ctx.server).post(`/api/shipping/track/${token}/${kind}-code/request`).send({}).expect(201);

    const { body } = send.mock.calls[0]![0];
    const row = await ctx.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
    const unlock = kind === 'delivery' ? row.deliveryCodeRevealToken! : row.collectionCodeRevealToken!;
    const links = body.match(/https?:\/\/\S+/g) ?? [];
    expect(links).toEqual([expect.stringMatching(new RegExp(`/track/${token}$`))]);
    expect(links[0]).not.toContain(unlock);
    expect(body).toContain(unlock);
    expect(body).toContain('This is NOT');
    send.mockRestore();
  });
});
