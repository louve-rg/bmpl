import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { scanFile, type GuardFinding } from './adaptive-text-guard';

/**
 * WEB-CONTRAST-SWEEP. The rule itself lives in adaptive-text-guard.ts's own
 * header comment, next to components/ui.tsx's Card comment and
 * globals.css's .bmpl-card rule — read that before reading this file.
 *
 * This file has three jobs:
 *  1. Prove the heuristic itself behaves on the two shapes that actually
 *     occur in this codebase (fixture tests below) — a bare Card/shell is
 *     risky, a fixed-bg box (same tag OR an ancestor tag) is safe.
 *  2. Guard the pages already fixed for this bug (W1, and the three pages
 *     found to share it) against regressing — real files, zero findings
 *     expected, and it STAYS zero or this fails immediately.
 *  3. Track the two directories god counted and handed to Creed
 *     (apps/web/components/realestate) and Erin (apps/web/app/dashboard)
 *     in parallel: `it.fails` below is deliberately INVERTED — it currently
 *     PASSES because the inner assertion is expected to fail (the bug is
 *     real and not yet fixed there). The moment either sweep lands and the
 *     directory goes clean, that `it.fails` block itself starts failing
 *     (an unexpected pass) — a loud, automatic "flip this to a normal `it`"
 *     signal, rather than a silent green that nobody re-checks.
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

function scanRoot(root: string): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const file of tsxFilesUnder(root)) {
    findings.push(...scanFile(file, readFileSync(file, 'utf8')));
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

describe('W1 and the pages found to share it — must stay fixed', () => {
  const FIXED_ROOTS = ['apps/web/app/wallet', 'apps/web/app/orders', 'apps/web/app/payments', 'apps/web/app/wishlist'];

  it('finds files to check, so a broken path cannot make this pass vacuously', () => {
    const total = FIXED_ROOTS.flatMap(tsxFilesUnder).length;
    expect(total).toBeGreaterThan(5);
  });

  it('has zero risky dark-text-on-adaptive-surface matches', () => {
    const findings = FIXED_ROOTS.flatMap(scanRoot);
    expect(findings.map(show), `Regressed — see adaptive-text-guard.ts's rule:\n${findings.map(show).join('\n')}`).toEqual([]);
  });
});

describe('WEB-CONTRAST-SWEEP — Creed (realestate) and Erin (dashboard), tracked in parallel', () => {
  // Deliberately `it.fails`: today this correctly reports the bug as present
  // (god counted 7 files here). When Creed's sweep lands and this goes
  // clean, `it.fails` flips to an unexpected-pass FAILURE — the signal to
  // convert this block to a plain `it` and close WEB-CONTRAST-SWEEP's
  // realestate half.
  it.fails('apps/web/components/realestate has zero risky matches', () => {
    const findings = scanRoot('apps/web/components/realestate');
    expect(findings.map(show)).toEqual([]);
  });

  // Same shape, Erin's half — apps/web/app/dashboard (god counted 29 files).
  it.fails('apps/web/app/dashboard has zero risky matches', () => {
    const findings = scanRoot('apps/web/app/dashboard');
    expect(findings.map(show)).toEqual([]);
  });
});
