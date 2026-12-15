import { Throttle } from '@nestjs/throttler';
import type { ThrottlerGetTrackerFunction } from '@nestjs/throttler';
import type { Request } from 'express';
import { verifyAccessToken } from '@bmpl/authentication';
import { loadEnv } from '../config/env';
import { extractToken } from '../auth/guards';

/**
 * Strict per-IP limit for sensitive auth/abuse-prone routes (login, register,
 * refresh, password reset, verification, signed-URL generation). Values are read
 * from env at module-load time (after dotenv runs in main.ts / test setup), so
 * they stay configurable without a code change.
 */
const TTL_MS = Number(process.env.THROTTLE_TTL_SECONDS ?? 60) * 1000;
const AUTH_LIMIT = Number(process.env.THROTTLE_AUTH_LIMIT ?? 10);

export const StrictThrottle = () =>
  Throttle({ default: { limit: AUTH_LIMIT, ttl: TTL_MS } });

/**
 * MDF-1163: BmplThrottlerGuard's class-level `getTracker` (the default every
 * `@StrictThrottle()` route gets) is IP-only — deliberately, for routes like
 * `TerminalLookupThrottle` below, where several staff accounts sharing one
 * office connection are SUPPOSED to share one bucket. The wallet P2P send
 * route is the opposite case: it moves real ledger balance between two
 * SPECIFIC people, so the bucket must follow the sender, not their IP — one
 * shared connection (an office, a campus NAT) must not let two customers
 * lock each other out, and switching IPs must not hand the same customer a
 * fresh bucket.
 *
 * `getTracker` here is `@nestjs/throttler`'s own per-route override point —
 * `ThrottlerGuard.canActivate` reads a route's `@Throttle({ default: {
 * getTracker } })` metadata BEFORE falling back to the guard's class-level
 * method — so this changes keying for THIS route only. Every other
 * `@StrictThrottle()`/`@TerminalLookupThrottle()` route keeps the per-IP
 * default untouched.
 *
 * The throttle guard runs BEFORE JwtAuthGuard in the chain (app.module.ts),
 * so `req.auth` is never populated yet when this runs. The access token is
 * independently decoded here with the same `verifyAccessToken` helper
 * JwtAuthGuard itself uses — signature + claims only, no DB session lookup,
 * to stay cheap on every request. A missing, malformed or expired token
 * falls back to the IP, exactly what an unauthenticated caller always got;
 * such a request is also one JwtAuthGuard is about to reject with 401 a
 * moment later, so it was never going to reach the handler regardless of
 * which bucket it was counted against.
 */
// Typed as @nestjs/throttler's own ThrottlerGetTrackerFunction rather than
// annotating the parameter: the library hands the tracker a loosely-typed
// request bag, so a parameter narrowed to express's Request is not assignable
// (contravariance). Taking the type from the library infers the parameter
// instead, and it is narrowed once, inside.
const authenticatedUserOrIpTracker: ThrottlerGetTrackerFunction = async (rawReq) => {
  const req = rawReq as unknown as Request;
  const token = extractToken(req);
  if (token) {
    try {
      const claims = await verifyAccessToken(token, loadEnv().JWT_ACCESS_SECRET);
      return `user:${claims.sub}`;
    } catch {
      // Invalid/expired token: fall through to the IP tracker below, the
      // same treatment an unauthenticated caller always got.
    }
  }
  return `ip:${req.ip ?? (req.socket?.remoteAddress || 'unknown')}`;
};

export const WalletTransferThrottle = () =>
  Throttle({ default: { limit: AUTH_LIMIT, ttl: TTL_MS, getTracker: authenticatedUserOrIpTracker } });

/**
 * MDF-1184: the terminal lookup-by-code route's own per-IP limit — distinct
 * from StrictThrottle's auth-route number. The storage key already includes
 * the controller class and handler name (@nestjs/throttler's
 * ThrottlerGuard.generateKey), so this route has always had its own counter,
 * never shared with login/register/handoff/depart/etc — StrictThrottle's
 * 10/min was simply the wrong number for this route's shape, not a shared
 * budget being spent by it.
 *
 * 30/min per IP: several terminal clerks on one office connection,
 * processing a line-haul truck's worth of parcels together (a real surge,
 * not an edge case), each parcel needing one lookup before its handoff —
 * that reaches 10/min in ordinary busy operation. 30 gives that surge real
 * headroom while keeping full-codespace enumeration (10,000 values) at
 * ~5.5 hours for one address — and complements, rather than duplicates,
 * ShipmentService.checkLookupRate's per-USER 20/min: that limiter bounds any
 * one account regardless of address, so this per-IP number only ever binds
 * when several accounts share one connection, which is the legitimate
 * office case. See the PR body (MDF-1184) for the full reasoning.
 */
const TERMINAL_LOOKUP_LIMIT = Number(process.env.THROTTLE_TERMINAL_LOOKUP_LIMIT ?? 30);

export const TerminalLookupThrottle = () =>
  Throttle({ default: { limit: TERMINAL_LOOKUP_LIMIT, ttl: TTL_MS } });
