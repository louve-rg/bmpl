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

/**
 * MDF-1759: a LIGHT shade (white, or a 50/100/200 tint) at half opacity or more
 * still reads as a light surface over the dark glass shell (measured: slate-50/60
 * composites to ~rgb(153,158,166), where near-white text is 2.5:1 and the dark
 * token is 6.6:1). Below half opacity it composites dark enough that the dark-shell
 * tokens still pass (emerald-50/40 4.69:1, amber-50/40 4.65:1), and bg-white/10..25
 * overlays are dark surfaces that MUST keep the dark tokens -- so those are not
 * matched here and must never be added to glass.css.
 */
const TINT = /(?<![\w:-])(?:hover:)?bg-(?:white|[a-z]+-(?:50|100|200))\/(\d{2})(?![\w/-])/g;
const usedTints = new Set(
  ['apps/web/app', 'apps/web/components', 'apps/admin/app', 'apps/admin/components', 'packages/ui/src']
    .flatMap((d) => files(join(REPO, d)))
    .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(TINT)].filter((m) => Number(m[1]) >= 50).map((m) => m[0])),
);

describe('tinted light backgrounds inside the glass shell (MDF-1759)', () => {
  it('every light shade at >= 50% opacity in use is re-scoped by glass.css, in both rules', () => {
    expect(usedTints.size).toBeGreaterThan(3);
    const missing = [...usedTints].filter((c) => css.split(selector(c)).length - 1 < 2);
    expect(missing).toEqual([]);
  });

  it('dark overlays (bg-white/10..25, black, 500-shade tints) are never light-scoped', () => {
    for (const dark of ['bg-white\\/10', 'bg-white\\/20', 'bg-white\\/25', 'bg-black\\/40', 'bg-teal-500\\/15']) {
      expect(css).not.toContain(`.${dark}`);
    }
  });
});
