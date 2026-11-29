import * as fs from 'node:fs';
import { ensurePortFree, startDevServer, stopDevServer, waitForRealReadiness } from './e2e/support/server';
import { SWEEP_RESULTS_NDJSON_PATH } from './e2e/support/contrast-sweep';

const PORT = 3185;
export default async function globalSetup() {
  fs.rmSync(SWEEP_RESULTS_NDJSON_PATH, { force: true });
  ensurePortFree(PORT);
  const server = startDevServer(PORT);
  let stderr = '';
  server.stderr?.on('data', (c) => {
    stderr += String(c);
  });
  try {
    await waitForRealReadiness(180_000, `http://localhost:${PORT}`);
  } catch (e) {
    stopDevServer(server, PORT);
    throw new Error(`${(e as Error).message}\n${stderr}`);
  }
  return async () => {
    stopDevServer(server, PORT);
  };
}
