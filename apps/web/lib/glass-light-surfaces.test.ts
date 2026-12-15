import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(__dirname, '../../..');
const css = readFileSync(join(REPO, 'packages/ui/src/glass.css'), 'utf8');

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.tsx') && !p.includes('.test.') ? [p] : [];
  });

/** Opaque light backgrounds (white, or a 50/100 tint) actually written in either app. */
const LIGHT_BG = /(?<![\w:-])(?:hover:)?bg-(?:white(?:\/(?:70|85|90|95))?|[a-z]+-(?:50|100))(?![\w/-])/g;
const used = new Set(
  ['apps/web/app', 'apps/web/components', 'apps/admin/app', 'apps/admin/components']
    .flatMap((d) => files(join(REPO, d)))
    .flatMap((f) => readFileSync(f, 'utf8').match(LIGHT_BG) ?? []),
);
const selector = (cls: string) => `.${cls.replace(/[:/]/g, '\\$&')}${cls.startsWith('hover:') ? ':hover' : ''}`;

describe('light boxes inside the glass shell get light tokens (MDF-1723)', () => {
  it('every light background utility in use is re-scoped by glass.css, in both rules', () => {
    expect(used.size).toBeGreaterThan(10);
    const missing = [...used].filter((c) => css.split(selector(c)).length - 1 < 2);
    expect(missing).toEqual([]);
  });
});
