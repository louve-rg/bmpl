/**
 * One idempotency key per checkout ATTEMPT, so a retry of the SAME request can never
 * create (or charge for) a second order. POST /checkout may already have created the
 * order and charged the wallet when a request appears to fail, so the rule is:
 *
 *  1. `fingerprint` the full request body.
 *  2. Reuse a stored key ONLY when its fingerprint matches EXACTLY. A changed address,
 *     method, note or pay path is a genuinely new attempt and gets a fresh key; it
 *     never inherits a stale one (or a real second order would replay as the first).
 *  3. Persist the key BEFORE the request goes out: the app can die at any moment
 *     while it is in flight.
 *  4. Clear it on success, so a completed order's key can never be restored into a
 *     later, unrelated attempt.
 *  5. Storage failing never blocks checkout; it degrades to in-memory only.
 *
 * This is the same rule as web's checkout (apps/web/lib/attempt-key.ts) and is
 * deliberately NOT shared code: the storage under it is the whole difference.
 *
 * WHY THE STORAGE IS DIFFERENT HERE. Web uses sessionStorage because it survives a
 * reload but dies with the TAB, where localStorage "would outlive the submission
 * entirely and could resurrect a key days later". A phone has no tab. What ends a
 * phone attempt is not a tab closing; the failure to survive is the OS killing the
 * app (memory pressure, a crash, the person swiping it away) while a payment request
 * is in flight, and the person coming back to the same checkout. So the key must
 * outlive the process, which means on-device persistent storage. The only one this
 * app has is expo-secure-store (no AsyncStorage dependency exists, and adding one is
 * out of scope); a random key is not a secret, but it is durable and fine for this.
 *
 * The "resurrected key" risk web guards against is bounded here by rules 2 and 4, not
 * by a timer: a stored key is only ever reused for a request with an IDENTICAL
 * fingerprint, and it is cleared the moment an order completes. A key can therefore
 * outlive its moment only when the earlier attempt never got a confirmed answer, and
 * in that case replaying the SAME key is the safe direction: the server returns the
 * original order instead of making a second charge. A time limit would be the unsafe
 * choice (an expired key would let an unconfirmed order be paid for twice), so there is
 * none.
 */

export interface StoredAttempt {
  key: string;
  fingerprint: string;
}

/** Durable storage for one attempt. Every call may throw; callers never let that block a checkout. */
export interface AttemptStorage {
  read(): Promise<StoredAttempt | null>;
  write(a: StoredAttempt): Promise<void>;
  clear(): Promise<void>;
}

/**
 * A short digest of whatever identifies an attempt (web stores the whole JSON). The value
 * is persisted in expo-secure-store, which warns past 2048 bytes, and a request with long
 * notes (up to 1000 characters PER vendor) would exceed that: the write would fail and
 * quietly degrade to in-memory, removing the survive-an-OS-kill protection for exactly the
 * largest orders. A digest is always ~30 bytes. A collision could only ever reuse a key for
 * a DIFFERENT body, which the server refuses outright (409 "already used with a different
 * request"), never a second charge. Same input, same digest; no crypto dependency (two
 * independent 32-bit multiply-xor passes plus the input length).
 */
export function fingerprint(request: unknown): string {
  const s = JSON.stringify(request) ?? '';
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${s.length.toString(16)}`;
}

/** A random v4-style key. It needs to be unique, not secret. */
export function newAttemptKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function createAttemptKeys(storage: AttemptStorage, mint: () => string = newAttemptKey) {
  let current: StoredAttempt | null = null;
  return {
    /** The key for a request with this fingerprint; durable before it is returned. */
    async keyFor(fp: string): Promise<string> {
      let key = current?.fingerprint === fp ? current.key : null;
      if (!key) {
        try {
          const stored = await storage.read();
          if (stored && stored.fingerprint === fp) key = stored.key;
        } catch {
          // storage unavailable: no persisted key to restore
        }
      }
      if (!key) key = mint();
      current = { key, fingerprint: fp };
      try {
        await storage.write(current);
      } catch {
        // degrade to in-memory only; this attempt's key still lives in `current`
      }
      return key;
    },
    /** After a COMPLETED order only. A failed or unconfirmed attempt keeps its key. */
    async clear(): Promise<void> {
      current = null;
      try {
        await storage.clear();
      } catch {
        // nothing to degrade to
      }
    },
  };
}
