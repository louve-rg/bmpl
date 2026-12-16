import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { isDeadServerSignature, probePortIsDead } from './dead-server-detection';

describe('isDeadServerSignature', () => {
  it('matches the Chromium connection-refused error (nothing listening)', () => {
    expect(isDeadServerSignature('page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3177/')).toBe(true);
  });

  it('matches the Chromium connection-reset error (listener went away mid-request)', () => {
    expect(isDeadServerSignature('page.goto: net::ERR_CONNECTION_RESET at http://localhost:3177/products')).toBe(true);
  });

  it('does not match an ordinary product-assertion failure', () => {
    const assertionFailure =
      'expect(received).toEqual(expected) // deep equality\n\n- Expected\n+ Received\n\n- []\n+ [{"text":"Payment to vendor"}]';
    expect(isDeadServerSignature(assertionFailure)).toBe(false);
  });

  it('does not match an unrelated timeout waiting for a selector', () => {
    expect(isDeadServerSignature('Timeout 30000ms exceeded waiting for locator(\'text=Checkout\')')).toBe(false);
  });
});

describe('probePortIsDead', () => {
  it('reports false (alive) while something is actually listening', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    await expect(probePortIsDead(port)).resolves.toBe(false);

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reports true (dead) once the listener is gone', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await expect(probePortIsDead(port)).resolves.toBe(true);
  });

  it('reports true (dead) for a port nothing was ever bound to', async () => {
    // A high, unlikely-to-be-in-use port picked at random for this one assertion.
    await expect(probePortIsDead(48213)).resolves.toBe(true);
  });
});
