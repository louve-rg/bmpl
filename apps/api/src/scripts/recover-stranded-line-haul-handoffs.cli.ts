/**
 * CLI entry for recover-stranded-line-haul-handoffs.ts — kept in a separate
 * file so the testable module has no top-level side effects (dotenv loading,
 * NestFactory bootstrap, process.argv reads) for a test's import of `run`
 * to trigger. Run from apps/api:
 *
 *   node dist/scripts/recover-stranded-line-haul-handoffs.cli.js            dry run
 *   node dist/scripts/recover-stranded-line-haul-handoffs.cli.js --run      recover
 */
import 'reflect-metadata';
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
loadDotenv({ path: resolve(process.cwd(), '../../.env') });
loadDotenv();

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { run, printReport } from './recover-stranded-line-haul-handoffs';

async function main() {
  const shouldRun = process.argv.includes('--run');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  try {
    const result = await run(app, { run: shouldRun });
    printReport(result);
    if (result.mode === 'RUN' && result.recovered.length !== result.matched.length) {
      process.exitCode = 1;
      console.error(`WARNING: recovered ${result.recovered.length} but matched ${result.matched.length} — investigate before trusting this run clean.`);
    }
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
