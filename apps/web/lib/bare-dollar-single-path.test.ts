import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { amountWithoutCurrency, driverFee } from './driver-fee';
import { confirmLabel } from './routing-proposal';

/**
 * MDF-1635. A record that carries no currency (a shipment leg's fee, a
 * return/reroute price until MDF-1758) is shown through ONE path,
 * `amountWithoutCurrency`. These tests pin that path and fail if a second
 * bare-dollar formatter is added back to apps/web.
 */
describe('amountWithoutCurrency', () => {
  it('shows the figure with no currency asserted', () => {
    expect(amountWithoutCurrency(1250)).toBe('$12.50');
    expect(amountWithoutCurrency(0)).toBe('$0.00');
  });

  it('is what a currency-less driver fee and a proposal price both use', () => {
    expect(driverFee(4575, null)).toBe(amountWithoutCurrency(4575));
    expect(confirmLabel({ available: true, kind: 'RETURN', totalMinor: 4575 } as never)).toBe(
      `Confirm and pay ${amountWithoutCurrency(4575)}`,
    );
  });

  it('a record that DOES carry a currency never takes the bare path', () => {
    expect(driverFee(4575, 'USD')).toBe('US$45.75');
    expect(driverFee(4575, 'BZD')).toBe('BZ$45.75');
    expect(driverFee(4575, 'USD')).not.toBe(amountWithoutCurrency(4575));
  });
});

describe('no second bare-dollar formatter in apps/web', () => {
  const root = join(__dirname, '..');
  const skip = new Set(['node_modules', '.next', 'e2e', 'coverage']);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) files.push(p);
    }
  };
  walk(join(root, 'app'));
  walk(join(root, 'components'));
  walk(join(root, 'lib'));

  it('only driver-fee.ts renders a bare "$" from minor units', () => {
    // a template literal that starts with a "$" then "${(x / 100)": `$${(minor / 100)...`
    const bare = /(^|[^A-Za-z])\$\$\{\(?[A-Za-z.]+ ?\/ ?100/;
    const offenders = files
      .filter((f) => bare.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(root.length + 1).replace(/\\/g, '/'));
    expect(offenders).toEqual(['lib/driver-fee.ts']);
  });
});
