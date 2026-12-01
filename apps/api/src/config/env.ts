import { z } from 'zod';

const boolFromString = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));

/**
 * Tolerant URL field: accepts a full URL, prefixes https:// on a bare host, and
 * falls back to `def` on empty/invalid input — it NEVER throws. A mistyped or
 * blank URL variable (e.g. API_URL, site URLs) must not crash the API at boot;
 * these values are non-critical for an API-only deployment.
 */
const urlWithDefault = (def: string) =>
  z
    .string()
    .optional()
    .transform((v) => {
      const s = (v ?? '').trim();
      if (!s) return def;
      return /^https?:\/\//i.test(s) ? s : `https://${s}`;
    })
    .pipe(z.string().url().catch(def));

/** Validated environment. The API refuses to boot with invalid/missing config. */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Railway (and most PaaS) inject PORT; fall back to API_PORT for local dev.
  PORT: z.coerce.number().int().optional(),
  API_PORT: z.coerce.number().int().default(4000),
  API_URL: urlWithDefault('http://localhost:4000'),
  APP_VERSION: z.string().default('0.1.0'),
  // Comma-separated allow-list of browser origins for CORS + CSRF origin checks.
  CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:3001'),
  LOG_FORMAT: z.enum(['pretty', 'json']).optional(),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  // Railway Redis requires TLS (rediss://). Set true when the URL is not already rediss://.
  REDIS_TLS: boolFromString(false),
  // Dev-only. Every scheduler lock key is prefixed with this when set, so two API
  // processes on different worktrees pointed at the same shared Redis (common on
  // a local dev host) stop contending for each other's lock. RedisService#lockKey
  // IGNORES this structurally when NODE_ENV is production (and logs loudly if set
  // anyway) — a value set here by accident must not be able to split production
  // replicas onto different lock keys, which would let two of them sweep at once
  // (CLOSE-18).
  REDIS_LOCK_NAMESPACE: z.string().optional(),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  // 2h keeps a demo/browsing session alive across page reloads. This is safe:
  // every request re-checks that the DB session still exists (JwtAuthGuard), so a
  // revoked/logged-out session is rejected immediately regardless of token TTL.
  JWT_ACCESS_TTL: z.string().default('2h'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  COOKIE_SECRET: z.string().min(16),
  // Empty string (default) => host-only cookies, correct for an API-only cloud
  // deploy and the same-origin proxy. A leading-dot value (e.g.
  // ".bzemarketplace.com") shares cookies across subdomains once web/admin exist.
  COOKIE_DOMAIN: z.string().default(''),
  COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('strict'),
  // Force Secure cookies regardless of NODE_ENV (needed behind TLS in cloud dev).
  COOKIE_SECURE: boolFromString(false),

  // ---- CSRF ----
  CSRF_ENABLED: boolFromString(true),

  // ---- Rate limiting ----
  THROTTLE_TTL_SECONDS: z.coerce.number().int().default(60),
  THROTTLE_LIMIT: z.coerce.number().int().default(300), // general per-IP per window
  THROTTLE_AUTH_LIMIT: z.coerce.number().int().default(10), // login/register/etc.
  // MDF-1184: the terminal lookup-by-code route's own per-IP number — a
  // read-only, low-privilege lookup a busy office can legitimately call
  // several times a minute, so it is intentionally NOT THROTTLE_AUTH_LIMIT.
  // See apps/api/src/throttling/throttle.decorators.ts (TerminalLookupThrottle)
  // for the full reasoning.
  THROTTLE_TERMINAL_LOOKUP_LIMIT: z.coerce.number().int().default(30),
  // MDF-24: per-ADDRESS (not per-IP) ceiling on password-reset / verification-resend requests
  // for one email within a THROTTLE_TTL_SECONDS window, so a caller spread over many IPs still
  // cannot flood one inbox. Lower than THROTTLE_AUTH_LIMIT: it is scoped to one target.
  EMAIL_NOTICE_ADDRESS_LIMIT: z.coerce.number().int().default(5),
  // In test, throttling is skipped unless this is set (keeps the suite deterministic).
  THROTTLE_TEST_ENABLED: boolFromString(false),
  // MDF-1258: lets the local-only UAT seed scripts (packages/database/prisma/
  // seed-uat-{roles,logistics}.ts) exempt their own dozens-of-logins-in-seconds
  // run from the auth throttle, without loosening it for anyone else. Unset by
  // default — absent means no exemption exists, the same convention as
  // ENABLE_SELF_SERVICE_TEST_FUNDING. Never set this in production. A request
  // must present the exact matching `x-bmpl-seed-bypass` header to be skipped —
  // see BmplThrottlerGuard.shouldSkip — so configuring this alone, with no
  // caller who knows the value, exempts nobody.
  THROTTLE_SEED_BYPASS_TOKEN: z.string().optional(),

  // EDW-P2 (MDF-1173): the terminal lookup-by-code endpoint's OWN per-caller
  // limit. Independent of THROTTLE_* above (per-IP, shared by every route)
  // and of ShipmentLeg.handoffPinAttempts (per-leg, and no leg is identified
  // yet when this limit matters) — a lookup that returns no match or an
  // ambiguous match burns nothing on any leg, so this is the only thing that
  // can slow down someone trying codes against a terminal's hub scope.
  TERMINAL_LOOKUP_RATE_LIMIT: z.coerce.number().int().default(20),
  TERMINAL_LOOKUP_RATE_WINDOW_SECONDS: z.coerce.number().int().default(60),

  NEXT_PUBLIC_SITE_URL: urlWithDefault('http://localhost:3000'),
  ADMIN_SITE_URL: urlWithDefault('http://localhost:3001'),

  // ---- Object storage (S3-compatible: MinIO locally, Cloudflare R2 in cloud) ----
  // 'none' explicitly disables storage; file-upload endpoints then return a clear
  // "storage not configured" error. See storageEnabled() below.
  STORAGE_PROVIDER: z.enum(['none', 'minio', 'r2']).default('minio'),
  STORAGE_ENDPOINT: z.string().default('http://localhost:9000'),
  STORAGE_REGION: z.string().default('us-east-1'), // 'auto' for R2
  // Private bucket (verification documents, admin attachments). NEVER public.
  STORAGE_BUCKET: z.string().default('bmpl-documents'),
  // Public bucket (future: vendor logos, public images). Prep only in Phase 1.
  STORAGE_PUBLIC_BUCKET: z.string().default('bmpl-public'),
  // Optional CDN/custom-domain base for public objects; if empty, a signed URL is used.
  STORAGE_PUBLIC_BASE_URL: z.string().optional(),
  STORAGE_ACCESS_KEY_ID: z.string().default('bmpl'),
  STORAGE_SECRET_ACCESS_KEY: z.string().default('bmpl_dev_password'),
  STORAGE_FORCE_PATH_STYLE: boolFromString(true),
  STORAGE_SIGNED_URL_TTL: z.coerce.number().int().default(300),

  // ---- Profile-picture face check ----
  // 'none' (default) means no vision provider is wired up: every uploaded avatar
  // goes to the admin moderation queue instead of being auto-approved. Setting
  // 'google' + GOOGLE_VISION_API_KEY turns on automatic face + safe-content
  // checking. See avatarVisionEnabled() below.
  AVATAR_VISION_PROVIDER: z.enum(['none', 'google']).default('none'),
  GOOGLE_VISION_API_KEY: z.string().optional(),
  // A slow provider must never hold up an upload; on timeout the picture falls
  // back to the admin queue.
  AVATAR_VISION_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),

  // ---- Email ----
  EMAIL_PROVIDER: z.enum(['console', 'resend', 'smtp']).default('console'),
  EMAIL_FROM: z.string().default('Belize Marketplace & Logistics <no-reply@bzemarketplace.com>'),
  RESEND_API_KEY: z.string().optional(),
  SMTP_URL: z.string().optional(),

  // ---- TEMPORARY UAT FEATURE — MUST BE DISABLED BEFORE COMMERCIAL LAUNCH ----
  //
  // Lets a signed-in person put simulation money into their OWN wallet, once,
  // so that Marketplace and Shipping can be exercised without a payment rail,
  // an administrator, or working email.
  //
  // The kill switch is this flag and it defaults to OFF, including when the
  // variable is absent entirely. Deploying without setting it therefore turns
  // the feature off by itself — nobody has to remember to remove code. Deliberately
  // NOT keyed on NODE_ENV: this runs on the live stack during UAT, so the
  // environment cannot be what decides.
  // Second key of the real-money activation control. Real money can move only
  // when this is "enabled" AND the database flag is on. Absent means disabled.
  FINANCIAL_REAL_MONEY_ACTIVATION: z.enum(['enabled', 'disabled']).default('disabled'),
  ENABLE_SELF_SERVICE_TEST_FUNDING: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // The server owns the amount; the client never sends one. Capped at the
  // authorised BZ$250.00 whatever the variable says, so a fat-fingered
  // deployment cannot mint more than the policy allows.
  SELF_SERVICE_TEST_FUNDING_AMOUNT_MINOR: z.coerce.number().int().positive().max(25_000).default(25_000),
  // Optional belt-and-braces: an ISO timestamp after which the feature turns
  // itself off even if somebody forgets the flag. Absent means no expiry.
  //
  // Blank is read as absent. Clearing a value by emptying it is what an operator
  // naturally does, and refusing to boot the whole API over it would punish the
  // safe direction of the change — the expiry is a belt to the flag's braces, not a
  // secret we cannot run without.
  SELF_SERVICE_TEST_FUNDING_EXPIRES_AT: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .pipe(z.string().datetime().optional()),

  // ---- Shipping ----
  // BMPL-345, owner ruling 11: 30 minutes is the INITIAL DEFAULT, not a
  // hard-coded constant — the owner's own ruling requires this to stay
  // configurable as business policy rather than fixed in code.
  SHIPMENT_ETA_CHANGE_THRESHOLD_MINUTES: z.coerce.number().int().positive().default(30),

  // ---- Error monitoring (Sentry) ----
  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().optional(),
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;

  // Production safety: refuse obviously-insecure dev defaults.
  if (env.NODE_ENV === 'production') {
    const weak = [
      ['JWT_ACCESS_SECRET', env.JWT_ACCESS_SECRET],
      ['JWT_REFRESH_SECRET', env.JWT_REFRESH_SECRET],
      ['COOKIE_SECRET', env.COOKIE_SECRET],
    ].filter(([, v]) => /change-me|dev-only|test-/i.test(String(v)));
    if (weak.length) {
      throw new Error(
        `Refusing to start in production with dev placeholder secrets: ${weak
          .map(([k]) => k)
          .join(', ')}`,
      );
    }
  }
  return env;
}

export const isProd = (env: Env) => env.NODE_ENV === 'production';

/** Effective listen port: PaaS PORT wins, else API_PORT. */
export const listenPort = (env: Env): number => env.PORT ?? env.API_PORT;

/** Whether cookies should carry the Secure attribute. */
export const cookiesSecure = (env: Env): boolean => env.COOKIE_SECURE || isProd(env);

/**
 * Normalize an origin for exact-match comparison (CORS + CSRF origin check).
 * Browsers send a canonical `scheme://host[:port]` Origin with no path or
 * trailing slash, but operator-configured allow-list entries are hand-typed and
 * routinely drift (trailing slash, upper-case, an accidental path). We collapse
 * both sides to `URL.origin` (lower-cased scheme+host, default ports dropped, no
 * path/trailing slash) so a legitimate origin is never rejected over cosmetics.
 * An unparseable value falls back to a trimmed, lower-cased, slash-stripped form.
 */
export function normalizeOrigin(value: string): string {
  const s = value.trim();
  if (!s) return s;
  try {
    return new URL(s).origin.toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

export const corsOrigins = (env: Env): string[] =>
  env.CORS_ORIGINS.split(',')
    .map((o) => normalizeOrigin(o))
    .filter(Boolean);

/**
 * Whether object storage is configured/usable.
 *  - 'none'  → disabled (explicit).
 *  - 'minio' → local-dev backend only; in PRODUCTION it would be a localhost
 *              placeholder, so it is treated as NOT configured (the API starts
 *              without storage and upload endpoints return a clear error).
 *  - 'r2'    → enabled (operator supplies real endpoint/credentials).
 * This lets the initial Railway (API-only) deploy start with no storage vars,
 * and never point at localhost/minio placeholders in production.
 */
export const storageEnabled = (env: Env): boolean => {
  if (env.STORAGE_PROVIDER === 'none') return false;
  if (env.STORAGE_PROVIDER === 'minio') return !isProd(env);
  return true; // 'r2'
};

/**
 * Whether automatic profile-picture face checking is configured.
 *
 * When this is false the feature still works end to end — uploads are simply
 * queued for an admin instead of being auto-approved — so the platform ships and
 * runs with no vision credentials, and switches on the moment they are set.
 */
export const avatarVisionEnabled = (env: Env): boolean =>
  env.AVATAR_VISION_PROVIDER === 'google' && !!env.GOOGLE_VISION_API_KEY;
