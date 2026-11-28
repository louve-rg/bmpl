import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';

/**
 * WS1-CHECKOUT-INTEGRITY: extracted from shipment.service.ts (SHIPPING-E2E),
 * which was itself the first caller of `IdempotencyKey.requestHash` (a
 * column that existed since July with zero callers). orders.service.ts is
 * now the second caller — this is "one mechanism serves both paths", not two
 * copies of the same fix drifting apart.
 *
 * Deterministic key order, recursively — plain JSON.stringify's key order
 * depends on insertion order, which is not a promise this hash can rely on.
 * Arrays keep their own order (position is meaningful there); only object
 * keys are sorted.
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The fingerprint an idempotency key is checked against on replay. Hash the
 * PARSED/validated DTO, not the raw request body — a request that omits an
 * optional field and one that sends its explicit default must hash
 * identically, since Zod already normalized that difference away. Hashing
 * the raw body instead would refuse two requests that mean the same thing
 * and look like a bug in this feature, not a safeguard.
 */
export function hashIdempotentRequest(input: unknown): string {
  return createHash('sha256').update(stableStringify(input)).digest('hex');
}

/**
 * The ONE place a stored requestHash is compared against an incoming one, so
 * every replay site across every scope checks it identically. A null stored
 * hash (a row written before this existed, or a key sent once but never
 * again) is never treated as a mismatch — there is nothing to compare it
 * against, and refusing on absence would turn a missing fact into a false
 * accusation.
 */
export function assertSameIdempotentRequest(stored: string | null, incoming: string | null): void {
  if (stored && incoming && stored !== incoming) {
    throw new ConflictException('This idempotency key was already used with a different request.');
  }
}
