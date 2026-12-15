import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** MDF-309: the Real Estate surfaces use Lucide icons, not hand-written SVGs. */
const WEB = join(__dirname, '..', '..');
const ROOTS = [
  'components/realestate',
  'app/properties',
  'app/dashboard/properties',
  'app/dashboard/property-owner',
  'app/dashboard/real-estate-agent',
];

const sources = ROOTS.flatMap((root) =>
  readdirSync(join(WEB, root), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
    .map((f) => join(root, f)),
);

describe('Real Estate icons', () => {
  it('finds the source files it is meant to check', () => {
    expect(sources.length).toBeGreaterThan(30);
  });

  it('has no hand-written inline SVG', () => {
    expect(sources.filter((f) => readFileSync(join(WEB, f), 'utf8').includes('<svg'))).toEqual([]);
  });
});
