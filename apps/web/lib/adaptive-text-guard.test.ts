import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { scanFile, type GuardCategory, type GuardFinding } from './adaptive-text-guard';
import { assertBaseline, type GuardBaseline } from './adaptive-text-guard-ratchet';
import baselineJson from './adaptive-text-guard-baseline.json';

/**
 * WEB-CONTRAST-SWEEP. The rule itself lives in adaptive-text-guard.ts's own
 * header comment, next to components/ui.tsx's Card comment and
 * globals.css's .bmpl-card rule — read that before reading this file.
 *
 * This file has two jobs:
 *  1. Prove the heuristic itself behaves on the two shapes that actually
 *     occur in this codebase (fixture tests below) — a bare Card/shell is
 *     risky, a fixed-bg box (same tag OR an ancestor tag) is safe.
 *  2. ACTUALLY RUN the scanner over the real tree and enforce it (god,
 *     2026-11-29, after finding the first version of this guard had a
 *     passing test and zero consumers — a scanner nobody calls on real
 *     files is not a scan). This executes inside the same vitest run as
 *     every other unit test, which means it already runs inside "Build,
 *     typecheck & unit tests" — a required check — with no new CI step, no
 *     browser, no infra. See adaptive-text-guard-baseline.json and
 *     adaptive-text-guard-ratchet.ts for the baseline/allowlist mechanism,
 *     deliberately the same shape as the Playwright contrast suite's own
 *     known-violations list + ratchet: shrinking a file's count is always
 *     fine; growing it, or a hit in a file not on the baseline at all, is
 *     the failure.
 */

const REPO = resolve(__dirname, '../../..');
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', '.turbo', 'build', 'coverage']);

function tsxFilesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
    }
  };
  walk(join(REPO, root));
  return out;
}

function scanRoot(root: string, categories?: GuardCategory[]): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const file of tsxFilesUnder(root)) {
    findings.push(...scanFile(file, readFileSync(file, 'utf8'), categories));
  }
  return findings;
}

const show = (f: GuardFinding) => `${relative(REPO, f.file).split(sep).join('/')}:${f.line}  ${f.snippet}`;

describe('scanFile — the heuristic itself', () => {
  it('flags a hardcoded dark class on a bare Card (the W1/R3 shape)', () => {
    const src = `<Card className="p-4"><p className="text-belize-navy">hi</p></Card>`;
    expect(scanFile('x.tsx', src).map((f) => f.line)).toEqual([1]);
  });

  it('flags a hardcoded dark class directly on the glass shell, no Card at all', () => {
    const src = `<div className="container-bmpl"><h2 className="text-belize-navy">Transactions</h2></div>`;
    expect(scanFile('x.tsx', src)).toHaveLength(1);
  });

  it('allows a Card that overrides its own background to a fixed colour', () => {
    const src = `<Card className="bg-amber-50/60 p-4"><p className="text-belize-navy">hi</p></Card>`;
    expect(scanFile('x.tsx', src)).toEqual([]);
  });

  it('allows a fixed background on the SAME tag as the dark text', () => {
    const src = `<p className="bg-white text-slate-900">hi</p>`;
    expect(scanFile('x.tsx', src)).toEqual([]);
  });

  it('allows a fixed background on an ANCESTOR tag, dark text two levels down — the common safe shape here', () => {
    const src = `<div className="bg-white p-4"><div><p className="text-slate-900">hi</p></div></div>`;
    expect(scanFile('x.tsx', src)).toEqual([]);
  });

  it('allows a fixed-bg child box nested INSIDE an otherwise-adaptive Card', () => {
    const src = `<Card className="p-4"><div className="bg-white p-3"><p className="text-slate-900">hi</p></div></Card>`;
    expect(scanFile('x.tsx', src)).toEqual([]);
  });

  it('does not let a fixed-bg ancestor leak into a NESTED Card with no override of its own', () => {
    const src = `<div className="bg-white p-4"><Card className="p-3"><p className="text-slate-900">hi</p></Card></div>`;
    expect(scanFile('x.tsx', src)).toHaveLength(1);
  });

  it('treats data-theme="light" as a reset, same as a fixed background', () => {
    const src = `<div data-theme="light"><p className="text-slate-900">hi</p></div>`;
    expect(scanFile('x.tsx', src)).toEqual([]);
  });

  it('does not mistake "=>" or ">=" inside an attribute expression for the end of the tag', () => {
    // Both appear throughout this codebase (onClick handlers, numeric guards).
    // A tokenizer that ends the tag early here would misparse everything after it.
    const src = `<button onClick={() => setOpen(true)} disabled={x >= 5} className="text-belize-navy">Press</button>`;
    expect(scanFile('x.tsx', src)).toHaveLength(1);
  });
});

describe('scanFile — link-text (text-belize-blue), its own category with its own fix (#972)', () => {
  it('flags a link colour on the glass shell, categorised separately from body-text', () => {
    const src = `<div className="container-bmpl"><a className="text-belize-blue">Wallet</a></div>`;
    const findings = scanFile('x.tsx', src);
    expect(findings.map((f) => f.category)).toEqual(['link-text']);
  });

  it('allows a link colour sitting on its own fixed background, same rule as body-text', () => {
    const src = `<div className="bg-white p-4"><a className="text-belize-blue">Wallet</a></div>`;
    expect(scanFile('x.tsx', src)).toEqual([]);
  });

  it('categories filter independently -- body-text and link-text do not leak into each other', () => {
    const src = `<div className="container-bmpl"><p className="text-belize-navy">Title</p><a className="text-belize-blue">Link</a></div>`;
    expect(scanFile('x.tsx', src, ['body-text']).map((f) => f.category)).toEqual(['body-text']);
    expect(scanFile('x.tsx', src, ['link-text']).map((f) => f.category)).toEqual(['link-text']);
    expect(scanFile('x.tsx', src).map((f) => f.category).sort()).toEqual(['body-text', 'link-text']);
  });
});

describe('W1 and the pages found to share it — must stay fixed', () => {
  const FIXED_ROOTS = ['apps/web/app/wallet', 'apps/web/app/orders', 'apps/web/app/payments', 'apps/web/app/wishlist'];

  it('finds files to check, so a broken path cannot make this pass vacuously', () => {
    const total = FIXED_ROOTS.flatMap(tsxFilesUnder).length;
    expect(total).toBeGreaterThan(5);
  });

  it('has zero risky dark-text-on-adaptive-surface matches', () => {
    // body-text only -- link-text (text-belize-blue) is tracked separately;
    // see adaptive-text-guard.ts's header comment and #972.
    const findings = FIXED_ROOTS.flatMap((root) => scanRoot(root, ['body-text']));
    expect(findings.map(show), `Regressed — see adaptive-text-guard.ts's rule:\n${findings.map(show).join('\n')}`).toEqual([]);
  });
});

describe('WEB-CONTRAST-SWEEP — the real enforcing scan, baseline + allowlist ratchet', () => {
  const baseline = baselineJson as GuardBaseline;

  it('scanRoots resolve to real files, so a typo cannot make this pass vacuously', () => {
    const total = baseline.scanRoots.flatMap(tsxFilesUnder).length;
    expect(total).toBeGreaterThan(30);
  });

  // The actual gate: scans every scanRoot for real (no fixtures), and fails
  // on growth or a brand-new offending file -- see
  // adaptive-text-guard-ratchet.ts's own header for why shrinking a file's
  // count never needs an edit here, and why these roots specifically (not
  // the whole of apps/web/app and apps/web/components) are the honest
  // boundary of what a per-file AST scan can say anything true about.
  //
  // Deliberately `['body-text']` only, not every category: #972 found
  // `'link-text'`'s real surface is dozens of files under
  // apps/web/app/dashboard and apps/web/components/realestate -- Erin's and
  // Creed's territory, not swept here -- and enabling it against the full
  // scanRoots today would mean baselining debt at a scale nobody has signed
  // off on. See adaptive-text-guard.ts's header comment.
  it('has no new or grown risky body-text matches against the committed baseline', () => {
    const findings = baseline.scanRoots.flatMap((root) => scanRoot(root, ['body-text']));
    const repoRelative = (file: string) => relative(REPO, file).split(sep).join('/');
    expect(() => assertBaseline(findings, baseline, repoRelative)).not.toThrow();
  });
});
