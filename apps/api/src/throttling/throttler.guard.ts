import { Injectable, type ExecutionContext } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ThrottlerLimitDetail } from '@nestjs/throttler';
import type { Request } from 'express';

/**
 * Rate-limit guard with three adjustments:
 *  - Skips in the automated test environment unless THROTTLE_TEST_ENABLED is set,
 *    so the deterministic integration suite is not throttled (the dedicated
 *    rate-limit spec opts in).
 *  - MDF-1258: skips for a request carrying the exact THROTTLE_SEED_BYPASS_TOKEN
 *    value in `x-bmpl-seed-bypass` — exists so the local-only UAT seed scripts
 *    (packages/database/prisma/seed-uat-{roles,logistics}.ts) can log in dozens
 *    of fixture accounts in quick succession without tripping the same per-IP
 *    auth bucket a real attacker would be throttled on. Gated on BOTH a
 *    server-side secret (unset by default, so inert everywhere it is not
 *    deliberately configured — never set in production) AND the request
 *    presenting it: a bare NODE_ENV check would also silently loosen
 *    throttling for every real caller on any non-production deployment, not
 *    just the seed script's own calls, which is the "widened production
 *    exemption" this deliberately avoids.
 *  - Proxy-aware client identification: `trust proxy` is enabled in main.ts, so
 *    `req.ip` already reflects the real client behind Railway's proxy.
 */
@Injectable()
export class BmplThrottlerGuard extends ThrottlerGuard {
  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (
      process.env.NODE_ENV === 'test' &&
      !(process.env.THROTTLE_TEST_ENABLED === 'true' || process.env.THROTTLE_TEST_ENABLED === '1')
    ) {
      return true;
    }
    const seedBypassToken = process.env.THROTTLE_SEED_BYPASS_TOKEN;
    if (seedBypassToken) {
      const req = context.switchToHttp().getRequest<Request>();
      if (req.headers['x-bmpl-seed-bypass'] === seedBypassToken) {
        return true;
      }
    }
    return super.shouldSkip(context);
  }

  protected override async getTracker(req: Request): Promise<string> {
    return req.ip ?? (req.socket?.remoteAddress || 'unknown');
  }

  /**
   * MDF-1258 (Stanley's finding): without this, a throttled request's body is
   * the literal library default `"ThrottlerException: Too Many Requests"` —
   * an internal class name, not a sentence a person can act on. Both web and
   * admin render `message` verbatim (apps/{web,admin}/lib/api.ts), so this
   * one change reaches the end user with no frontend change needed. Status
   * (429) and the `Retry-After` header are untouched — @nestjs/throttler sets
   * `Retry-After` itself, from the real block-expiry time, before this is
   * ever called.
   */
  protected override async getErrorMessage(
    _context: ExecutionContext,
    _throttlerLimitDetail: ThrottlerLimitDetail,
  ): Promise<string> {
    return 'Too many requests. Please wait a moment and try again.';
  }
}
