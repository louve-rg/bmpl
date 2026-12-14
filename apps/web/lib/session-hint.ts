/**
 * Reads the API's `bml_hint` cookie (see `apps/api/src/auth/cookies.ts`) --
 * a non-HttpOnly marker that exists ONLY to decide whether a nav-level call
 * (cart badge, saved count/hearts, recommendations) is worth making at all.
 *
 * It is NEVER an authorization signal: any script, extension or console can
 * write it, so it may only decide "do not bother calling" -- never gate
 * anything privileged, and the API enforces real auth exactly as before
 * regardless of what it says. A forged hint buys nothing but a wasted
 * request that still 401s.
 *
 * Missing means "skip, probably anonymous" -- matching today's anonymous
 * visitor. For an already-authenticated visitor whose hint was lost (or who
 * never got one before this cookie existed), the API's JwtAuthGuard reissues
 * it on the next successful authenticated request -- e.g. this same page's
 * unconditional `/me` call (MDF-1042).
 */
const HINT_COOKIE = 'bml_hint';

export function hasSessionHint(): boolean {
  if (typeof document === 'undefined') return false;
  return document.cookie.split('; ').some((entry) => entry.split('=')[0] === HINT_COOKIE);
}
