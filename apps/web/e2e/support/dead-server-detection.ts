import net from 'node:net';

/**
 * The exact error shape a Chromium navigation produces when nothing is
 * listening on the port at all (ERR_CONNECTION_REFUSED) or the listener
 * went away mid-connection (ERR_CONNECTION_RESET) -- see PR #1269's CI run
 * (49694951473, job 153077748859): the dev server on port 3177 answered for
 * 132 tests, then died, and every test after that failed with one of these
 * two codes in ~160ms. Neither code can be produced by a page assertion
 * (`expect(...)`) against a server that is actually up and serving the
 * page -- a real product defect fails with a DOM/text mismatch, never a
 * connection-level error, so this pattern is unambiguous evidence about the
 * harness, not the product, whenever it appears.
 */
const DEAD_SERVER_PATTERN = /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET/;

export function isDeadServerSignature(message: string): boolean {
  return DEAD_SERVER_PATTERN.test(message);
}

/**
 * Independently re-checks, right now, whether anything is listening on
 * `port` -- a direct TCP connect attempt, not a second reading of the same
 * failed test's own error. A single request can fail transiently for
 * reasons that have nothing to do with the server being down (and
 * Playwright's own retry exists for exactly that); only a fresh probe that
 * ALSO cannot connect turns "this one test failed with a connection error"
 * into "the dev server is confirmed dead".
 */
export function probePortIsDead(port: number, host = '127.0.0.1', timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    let settled = false;
    const finish = (dead: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(dead);
    };
    socket.once('connect', () => finish(false));
    socket.once('error', () => finish(true));
    socket.setTimeout(timeoutMs, () => finish(true));
  });
}
