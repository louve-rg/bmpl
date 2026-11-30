import type { GuardFinding } from './adaptive-text-guard';

/**
 * WEB-CONTRAST-SWEEP (god, 2026-11-29): deliberately the same shape as
 * apps/web/e2e/support/contrast-ratchet.ts's known-violations list plus
 * discovery ratchet -- a design this repo already validated for the
 * Playwright contrast suite, reused here rather than invented fresh.
 *
 * `scanRoots` is the honest boundary of what this check can see: every
 * route that reuses apps/web/app/dashboard/layout.tsx (confirmed by reading
 * each layout.tsx, not assumed -- wallet/orders/payments/wishlist each
 * `export default DashboardLayout`, so they render inside the same
 * `data-theme="glass"` shell even though their URLs sit outside /dashboard),
 * plus apps/web/components/realestate (named explicitly by god/Stanley/Creed
 * as reachable from dashboard property-owner/agent pages).
 *
 * NAMED GAP, not a silent one: a shared component outside these roots
 * (apps/web/components/jobs, products, passenger-driver, passenger-operator,
 * address, marketing, maps, ...) can be rendered from BOTH a plain public
 * page (where a hardcoded dark class is correct) AND a dashboard page
 * (where it is this exact bug) -- the same literal JSX, same file, correct
 * in one mount and wrong in the other. A per-file AST scan has no import
 * graph and cannot tell those two mounts apart, so including those
 * directories in `scanRoots` would baseline ~80 files of mostly-correct
 * public-page text as "known debt", which is a worse lie than leaving them
 * unscanned. This is the honest tradeoff, not an oversight -- see the
 * WEB-CONTRAST-SWEEP report for the actual counts (491 hits/121 files
 * un-scoped vs 124/43 scoped to these roots).
 *
 * `counts` is a MAXIMUM, not an exact count: it is checked file by file --
 * a count DROPPING for a listed file (a fix landing) is always fine and
 * needs no edit here; a count RISING, or a hit appearing in a file not
 * listed at all, is the failure. This is the opposite polarity from
 * contrast's own discovery-drop guard (there, a drop is the failure,
 * because fewer DISCOVERED elements means the instrument stopped looking,
 * not that the UI got better) -- here, fewer FINDINGS always means the bug
 * class actually shrank, so shrinking needs no permission.
 */
export interface GuardAllowlistEntry {
  file: string;
  line: number;
  snippet: string;
  reason: string;
}

export interface GuardBaseline {
  scanRoots: string[];
  /** Specific findings confirmed safe despite being flagged -- Erin's #967
   *  exception (a dark class correctly inside its own data-theme="light"
   *  scope) is the shape this exists for. Matched on (file, line, snippet),
   *  not line alone, so a shifted line number without a content change
   *  still matches, and a real edit to the line correctly stops matching. */
  allowlist: GuardAllowlistEntry[];
  /** file (repo-relative, forward slashes) -> highest finding count ever
   *  accepted for it. A file with no entry here is held at zero: any hit at
   *  all is new. */
  counts: Record<string, number>;
}

export interface GuardBaselineViolation {
  kind: 'new-file' | 'count-increase';
  file: string;
  count: number;
  allowed: number;
}

function isAllowed(finding: GuardFinding, relFile: string, allowlist: GuardAllowlistEntry[]): boolean {
  return allowlist.some((a) => a.file === relFile && a.line === finding.line && a.snippet === finding.snippet);
}

/**
 * Drops every finding matching an allowlist entry, and returns which
 * entries matched nothing -- a stale entry (the line moved, the class was
 * removed, the file was deleted) is exactly as dangerous as a stale
 * known-violations entry in the contrast suite: it silently stops doing
 * anything, and nobody notices unless something keeps checking.
 */
export function applyAllowlist(
  findingsByRelFile: Array<{ relFile: string; finding: GuardFinding }>,
  allowlist: GuardAllowlistEntry[],
): { remaining: Array<{ relFile: string; finding: GuardFinding }>; staleEntries: GuardAllowlistEntry[] } {
  const matchedEntries = new Set<GuardAllowlistEntry>();
  const remaining = findingsByRelFile.filter(({ relFile, finding }) => {
    const entry = allowlist.find((a) => a.file === relFile && a.line === finding.line && a.snippet === finding.snippet);
    if (!entry) return true;
    matchedEntries.add(entry);
    return false;
  });
  const staleEntries = allowlist.filter((a) => !matchedEntries.has(a));
  return { remaining, staleEntries };
}

export function checkBaseline(
  findingsByRelFile: Array<{ relFile: string; finding: GuardFinding }>,
  baseline: Pick<GuardBaseline, 'counts'>,
): GuardBaselineViolation[] {
  const counts = new Map<string, number>();
  for (const { relFile } of findingsByRelFile) counts.set(relFile, (counts.get(relFile) ?? 0) + 1);

  const violations: GuardBaselineViolation[] = [];
  for (const [file, count] of counts) {
    const allowed = baseline.counts[file] ?? 0;
    if (count > allowed) {
      violations.push({ kind: allowed === 0 ? 'new-file' : 'count-increase', file, count, allowed });
    }
  }
  return violations;
}

/**
 * Throws one message covering every problem at once, same philosophy as
 * assertRatchet in the contrast suite -- a single failing run should say
 * everything wrong, not just the first thing found.
 */
export function assertBaseline(findings: GuardFinding[], baseline: GuardBaseline, repoRelative: (file: string) => string): void {
  const withRel = findings.map((finding) => ({ relFile: repoRelative(finding.file), finding }));
  const { remaining, staleEntries } = applyAllowlist(withRel, baseline.allowlist);
  const violations = checkBaseline(remaining, baseline);

  if (violations.length === 0 && staleEntries.length === 0) return;

  const lines: string[] = [];
  if (violations.length > 0) {
    lines.push(`${violations.length} file(s) exceed adaptive-text-guard-baseline.json's recorded count(s):`);
    for (const v of violations) {
      lines.push(
        v.kind === 'new-file'
          ? `  - NEW: ${v.file} now has ${v.count} risky match(es), not in the baseline at all. If real, fix it (see adaptive-text-guard.ts's rule). If this file is legitimately not reachable from the dashboard glass shell, it should not be in scanRoots in the first place.`
          : `  - GREW: ${v.file} now has ${v.count}, baseline allows ${v.allowed}. Shrinking is always fine; growth means either a new instance of this bug, or the baseline needs a deliberate bump with a reason in the commit.`,
      );
    }
  }
  if (staleEntries.length > 0) {
    lines.push(`${staleEntries.length} STALE allowlist entry(ies) -- matched nothing this run (line moved, class removed, or file deleted); remove or update them:`);
    for (const e of staleEntries) {
      lines.push(`  - ${e.file}:${e.line} "${e.snippet}" (reason: ${e.reason})`);
    }
  }
  throw new Error(lines.join('\n'));
}
