import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ORDER_STATUSES, VENDOR_ORDER_STATUSES } from './marketplace';

/** Members of `enum <name> { ... }` in the Prisma schema (comments stripped). */
function prismaEnum(name: string): string[] {
  const schema = readFileSync(resolve(__dirname, '../../database/prisma/schema.prisma'), 'utf8');
  const m = new RegExp(`enum ${name} \{([^}]*)\}`).exec(schema);
  if (!m) throw new Error(`enum ${name} not found in schema.prisma`);
  return m[1]!
    .split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*$/, '').trim())
    .filter(Boolean);
}

describe('shared order status lists match the Prisma enums', () => {
  it('VENDOR_ORDER_STATUSES has exactly the members of VendorOrderStatus', () => {
    expect([...VENDOR_ORDER_STATUSES].sort()).toEqual(prismaEnum('VendorOrderStatus').sort());
  });
  it('ORDER_STATUSES has exactly the members of OrderStatus', () => {
    expect([...ORDER_STATUSES].sort()).toEqual(prismaEnum('OrderStatus').sort());
  });
});
