import { describe, expect, it } from 'vitest';
import { createTransferSchema, transferRecipientLookupSchema } from './wallet';

const CUID = 'clabcabcabcabcabcabcabca';
const UUID = '00000000-0000-4000-8000-000000000000';

describe('createTransferSchema', () => {
  it('accepts a positive integer amount at or under the platform money ceiling', () => {
    expect(
      createTransferSchema.safeParse({ recipientUserId: CUID, amountMinor: 4_000, idempotencyKey: UUID }).success,
    ).toBe(true);
    expect(
      createTransferSchema.safeParse({ recipientUserId: CUID, amountMinor: 100_000_000, idempotencyKey: UUID })
        .success,
    ).toBe(true);
  });

  it('rejects an amount over the platform money ceiling (MDF-1719: was previously unbounded)', () => {
    const result = createTransferSchema.safeParse({
      recipientUserId: CUID,
      amountMinor: 100_000_001,
      idempotencyKey: UUID,
    });
    expect(result.success).toBe(false);
  });

  it('rejects zero or negative amounts', () => {
    expect(
      createTransferSchema.safeParse({ recipientUserId: CUID, amountMinor: 0, idempotencyKey: UUID }).success,
    ).toBe(false);
    expect(
      createTransferSchema.safeParse({ recipientUserId: CUID, amountMinor: -1, idempotencyKey: UUID }).success,
    ).toBe(false);
  });
});

describe('transferRecipientLookupSchema', () => {
  it('requires a valid email', () => {
    expect(transferRecipientLookupSchema.safeParse({ email: 'not-an-email' }).success).toBe(false);
    expect(transferRecipientLookupSchema.safeParse({ email: 'a@b.com' }).success).toBe(true);
  });
});
