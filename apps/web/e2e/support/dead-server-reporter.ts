import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { isDeadServerSignature, probePortIsDead } from './dead-server-detection';

export interface DeadServerReporterOptions {
  port: number;
  host?: string;
}

/**
 * BMPL-217 residual: turns a dev server dying mid-run into ONE clear
 * infrastructure failure instead of N scattered assertion failures.
 *
 * Evidence this guards against (PR #1269, run 49694951473, job
 * 153077748859): port 3177 answered fine for 132 tests, then died: every
 * test after that failed in ~160ms with net::ERR_CONNECTION_REFUSED/RESET,
 * reported as 19 individually failing assertions in
 * zero-width-text-sweep.spec.ts -- a real regression guard that was never
 * wrong. A reviewer seeing ~30 failing layout assertions is tempted to
 * weaken or delete that spec; that would be the wrong fix for an
 * infrastructure problem. An unmodified rerun of the same commit passed
 * clean, confirming it.
 *
 * On each failing test, this checks the error against the known
 * connection-dead signature and, only if it matches, re-probes the port
 * live (dead-server-detection.ts's `probePortIsDead` -- see its own
 * comment for why a fresh probe is required, not just the one failed
 * test's own error). Once that probe ALSO confirms nothing is listening,
 * the dev server is dead by construction, not by inference: every
 * remaining queued test would fail the exact same way and prove nothing
 * further about the product, so this prints one unambiguous banner naming
 * the first test it happened after and stops the run there (`process.exit`
 * -- Playwright's reporter API has no graceful "cancel the remaining
 * queue" call) rather than burning CI minutes relearning the same fact
 * dozens more times.
 */
export default class DeadServerReporter implements Reporter {
  private readonly port: number;
  private readonly host: string;
  private confirmedDead = false;
  private testIndex = 0;

  constructor(options: DeadServerReporterOptions) {
    if (!options?.port) {
      throw new Error('DeadServerReporter requires a `port` option naming the harness-managed dev server port.');
    }
    this.port = options.port;
    this.host = options.host ?? '127.0.0.1';
  }

  async onTestEnd(test: TestCase, result: TestResult): Promise<void> {
    this.testIndex += 1;
    if (this.confirmedDead) return;
    if (result.status !== 'failed' && result.status !== 'timedOut') return;

    const message = result.errors.map((e) => e.message ?? '').join('\n');
    if (!isDeadServerSignature(message)) return;

    const stillDead = await probePortIsDead(this.port, this.host);
    if (!stillDead) return; // Looked like the signature, but the port answers right now -- treat as an ordinary (possibly flaky) failure.

    this.confirmedDead = true;
    const title = test.titlePath().join(' › ');

    // eslint-disable-next-line no-console
    console.error(
      [
        '',
        '='.repeat(72),
        `DEV SERVER DIED MID-RUN (port ${this.port})`,
        `First confirmed after: "${title}" (test #${this.testIndex})`,
        'A live re-probe of the port just failed to connect, independent of',
        "this test's own error -- the dev server this suite started is no",
        'longer answering. Every remaining queued test would fail the same',
        'way and prove nothing new, so the run stops here instead of listing',
        'each one as its own product-assertion failure.',
        'This is an infrastructure failure (the harness-managed dev server',
        'went away), not a regression in the specs still queued behind it.',
        '='.repeat(72),
        '',
      ].join('\n'),
    );

    process.exitCode = 1;
    process.exit(1);
  }
}
