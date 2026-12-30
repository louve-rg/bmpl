#!/usr/bin/env node
/**
 * CI-FLAKY-GATE -- fail a browser-test step that exited 0 while reporting a
 * FLAKY or FAILED test.
 *
 * Why this exists. ci.yml's browser step is `run: pnpm --filter @bmpl/web
 * test:e2e` and nothing else, so its only gate is that command's exit code.
 * With `retries: process.env.CI ? 1 : 0` (apps/web/playwright.config.ts) a
 * test that fails and then passes on retry is reported FLAKY and the command
 * still exits 0 -- measured on this repo's own Playwright 1.63.0, not
 * assumed: a two-spec probe with one deliberately fail-once-then-pass test
 * printed "1 flaky / 1 skipped / 1 passed" and exited 0. ci.yml's comment
 * argued at length that the gate must require zero flaky as well as zero
 * failed; no code ever implemented that, so the run it describes as caught
 * is the run that passes.
 *
 * Why it counts instead of comparing a total. The same comment proposed
 * `passed + skipped + flaky == 151` as the instrument. A hardcoded total
 * reddens on every pull request that legitimately adds a web test -- the
 * first one in flight already takes the suite to 153 -- so the floor would
 * learn to bump the number, which turns a gate into a ritual. There is no
 * expected total anywhere in here. The counts the reporter already produces
 * answer the question directly.
 *
 * Why it also refuses an empty run. A gate that cannot tell "nothing was
 * wrong" from "nothing ran" has the same defect it was written to close, so
 * a report with no executed test is a failure, not a pass. `spec.ok` is no
 * help either: the probe's flaky spec came back `ok: true`, because `ok`
 * describes the final attempt.
 *
 * Usage:
 *   node scripts/assert-clean-browser-run.mjs <path-to-playwright-json-report>
 */
import { readFileSync } from 'node:fs';
import { argv, exit } from 'node:process';

const reportPath = argv[2];
if (!reportPath) {
  console.error('assert-clean-browser-run: no report path given.');
  console.error('usage: node scripts/assert-clean-browser-run.mjs <playwright-json-report>');
  exit(2);
}

let raw;
try {
  raw = readFileSync(reportPath, 'utf8');
} catch (error) {
  console.error(`assert-clean-browser-run: cannot read ${reportPath} -- ${error.message}`);
  console.error(
    "The browser step exited 0 but wrote no JSON report. Check that playwright.config.ts still lists the 'json' reporter and that its outputFile matches the path above; an exit code on its own is not evidence the suite ran.",
  );
  exit(1);
}

let report;
try {
  report = JSON.parse(raw);
} catch (error) {
  console.error(`assert-clean-browser-run: ${reportPath} is not valid JSON -- ${error.message}`);
  exit(1);
}

const stats = report.stats;
const counts = ['expected', 'unexpected', 'flaky', 'skipped'];
if (!stats || counts.some((key) => typeof stats[key] !== 'number')) {
  console.error(
    `assert-clean-browser-run: ${reportPath} has no usable stats block (expected numeric ${counts.join(', ')}).`,
  );
  console.error(
    'Playwright changed the shape of its JSON report, or a different reporter wrote this file. Fix this script against the new shape rather than removing the gate.',
  );
  exit(1);
}

const { expected, unexpected, flaky, skipped } = stats;
const executed = expected + unexpected + flaky;

// Walk the suite tree so the message names the tests, not just a count.
// A spec's own `ok` is true for a recovered flake, so read each test's status.
const offenders = [];
const walk = (suites) => {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (test.status === 'unexpected' || test.status === 'flaky') {
          offenders.push(`${test.status.toUpperCase()}  ${spec.file}:${spec.line}  ${spec.title}`);
        }
      }
    }
    walk(suite.suites);
  }
};
walk(report.suites);

console.log(
  `assert-clean-browser-run: ${reportPath} -- ${expected} passed, ${skipped} skipped, ${unexpected} failed, ${flaky} flaky (${executed} executed).`,
);

if (executed === 0) {
  console.error(
    'assert-clean-browser-run: no test actually executed. A run that only skips has verified nothing; the step must not report success for it.',
  );
  exit(1);
}

if (unexpected > 0 || flaky > 0) {
  console.error('');
  console.error('assert-clean-browser-run: the browser suite was not clean.');
  for (const line of offenders) console.error(`  ${line}`);
  console.error('');
  if (flaky > 0) {
    console.error(
      'A FLAKY result means the test failed once and passed on retry. The retry is deliberate (apps/web/playwright.config.ts, MDF-906) so the occurrence stays visible instead of being silently retried to green -- it is not a reason to ignore it.',
    );
  }
  console.error(
    'Each failed attempt\'s trace is in this run\'s uploaded "playwright-report" artifact.',
  );
  exit(1);
}
