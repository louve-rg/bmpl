import { describe, expect, it } from 'vitest';
import { createAttemptKeys, fingerprint, newAttemptKey, type AttemptStorage, type StoredAttempt } from './attempt-key';

function memory(initial: StoredAttempt | null = null) {
  const s = { v: initial };
  const storage: AttemptStorage = {
    read: async () => s.v,
    write: async (a) => {
      s.v = a;
    },
    clear: async () => {
      s.v = null;
    },
  };
  return { s, storage };
}
const counter = () => {
  let n = 0;
  return () => `key-${++n}`;
};
const broken: AttemptStorage = {
  read: async () => {
    throw new Error('storage dead');
  },
  write: async () => {
    throw new Error('storage dead');
  },
  clear: async () => {
    throw new Error('storage dead');
  },
};

describe('attempt keys', () => {
  it('a retry of the SAME request reuses the same key', async () => {
    const { storage } = memory();
    const keys = createAttemptKeys(storage, counter());
    const fp = fingerprint({ a: 1 });
    expect(await keys.keyFor(fp)).toBe('key-1');
    expect(await keys.keyFor(fp)).toBe('key-1');
  });

  it('a request whose body CHANGED gets a different key', async () => {
    const { storage } = memory();
    const keys = createAttemptKeys(storage, counter());
    const first = await keys.keyFor(fingerprint({ a: 1 }));
    const second = await keys.keyFor(fingerprint({ a: 2 }));
    expect(second).not.toBe(first);
  });

  it('is durable BEFORE the request goes out', async () => {
    const { s, storage } = memory();
    const keys = createAttemptKeys(storage, counter());
    const key = await keys.keyFor(fingerprint({ a: 1 }));
    expect(s.v).toEqual({ key, fingerprint: fingerprint({ a: 1 }) });
  });

  it('restores the key after the app was killed (fresh instance, same stored attempt)', async () => {
    const fp = fingerprint({ a: 1 });
    const { storage } = memory({ key: 'from-before-the-crash', fingerprint: fp });
    const keys = createAttemptKeys(storage, counter());
    expect(await keys.keyFor(fp)).toBe('from-before-the-crash');
  });

  it('does NOT restore a stored key for a different request', async () => {
    const { storage } = memory({ key: 'old', fingerprint: fingerprint({ a: 1 }) });
    const keys = createAttemptKeys(storage, counter());
    expect(await keys.keyFor(fingerprint({ a: 2 }))).toBe('key-1');
  });

  it('after a completed order the key is cleared and never restored into a later attempt', async () => {
    const { s, storage } = memory();
    const keys = createAttemptKeys(storage, counter());
    const fp = fingerprint({ a: 1 });
    await keys.keyFor(fp);
    await keys.clear();
    expect(s.v).toBeNull();
    expect(await keys.keyFor(fp)).toBe('key-2');
  });

  it('storage failing never blocks: it degrades to in-memory reuse', async () => {
    const keys = createAttemptKeys(broken, counter());
    const fp = fingerprint({ a: 1 });
    expect(await keys.keyFor(fp)).toBe('key-1');
    expect(await keys.keyFor(fp)).toBe('key-1');
    await expect(keys.clear()).resolves.toBeUndefined();
  });

  it('the fingerprint is a short digest: stable, distinct, and the same size for a huge request', () => {
    const big = { notes: 'y'.repeat(5000) };
    expect(fingerprint(big)).toBe(fingerprint({ notes: 'y'.repeat(5000) }));
    expect(fingerprint(big)).not.toBe(fingerprint({ notes: 'y'.repeat(4999) + 'z' }));
    expect(fingerprint(big).length).toBeLessThan(40);
  });

  it('mints distinct keys', () => {
    expect(newAttemptKey()).not.toBe(newAttemptKey());
    expect(newAttemptKey()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
