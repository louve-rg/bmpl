/**
 * sessionStorage-backed persistence for a client-generated idempotency key,
 * so a submit flow can reuse the SAME key across a same-tab retry AND a
 * page reload that happens before any response arrives -- `sessionStorage`
 * is the one piece of client storage that survives a reload but still dies
 * with the tab (unlike `localStorage`, which would outlive the submission
 * entirely and could resurrect a key days later).
 *
 * Lifted out of `apps/web/app/dashboard/shipments/new/page.tsx`'s own
 * WEB-BOOKING-NO-IDEMPOTENCY-KEY fix (2026-11-23) so a second submit flow
 * (checkout) does not hand-rewrite the same storage/degrade logic.
 *
 * Every call is wrapped by the caller in try/catch, never here -- private
 * browsing, blocked site data and a quota error all throw on `sessionStorage`
 * itself, and a submit flow must still work with storage dead (degrading to
 * in-memory-only key reuse for the component's own lifetime, i.e. a reload
 * mid-submit is no longer covered, but a same-tab retry still is).
 */

export interface StoredAttempt {
  key: string;
  fingerprint: string;
}

export function readStoredAttempt(storageKey: string): StoredAttempt | null {
  const raw = sessionStorage.getItem(storageKey);
  if (!raw) return null;
  const parsed = JSON.parse(raw) as { key?: unknown; fingerprint?: unknown };
  return typeof parsed.key === 'string' && typeof parsed.fingerprint === 'string'
    ? { key: parsed.key, fingerprint: parsed.fingerprint }
    : null;
}

export function writeStoredAttempt(storageKey: string, attempt: StoredAttempt): void {
  sessionStorage.setItem(storageKey, JSON.stringify(attempt));
}

export function clearStoredAttempt(storageKey: string): void {
  sessionStorage.removeItem(storageKey);
}

/** Deterministic enough: two calls that build the same request the same way serialize identically. */
export function fingerprint(request: unknown): string {
  return JSON.stringify(request);
}
