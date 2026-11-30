# CLAUDE.md — `apps/api`

Read the [root `CLAUDE.md`](../../CLAUDE.md) first. This file covers what is
specific to the API.

NestJS 10. **This is the only application in the monorepo that talks to the
database, and the only place authorization is enforced.** 40 modules, 57
controllers, ~742 routes, 77 services.

---

## 1. The guard chain

Registered globally in `src/app.module.ts` as `APP_GUARD`s, and they run in
this order:

```
BmplThrottlerGuard  ->  CsrfGuard  ->  JwtAuthGuard  ->  RolesGuard  ->  PermissionsGuard
```

**Every route is authenticated by default.** The decorators
(`src/common/decorators.ts`):

| Decorator | Meaning |
| --- | --- |
| `@Public()` | No authentication. Every use is a deliberate, reviewable decision. |
| `@Roles(...codes)` | Caller must hold **at least one** of these roles as `APPROVED`. |
| `@RequirePermission(...perms)` | Caller must hold **all** of these admin permissions. |
| `@CurrentUser()` | Injects the authenticated `AuthContext`. Throws if used on an unguarded route. |
| `@StrictThrottle()` | Tight per-IP rate limit. Use on auth, upload, signed-URL and funding routes. |

Rules:

- **Never** add `@Public()` to reach data that belongs to somebody.
- **Never** reorder, disable or bypass a guard to make a test pass. If a test
  needs a session, build one — see `test/helpers.ts`.
- CSRF applies to browser cookie mutations. Mobile `Bearer` requests are exempt
  by design; do not extend that exemption to cookie auth.

## 2. Authorize on the user id, not the active role

A person holds many roles simultaneously. `AuthContext` carries both the
underlying `userId` and the active role. **Ownership and conflict-of-interest
checks must use `userId`.**

This is the single most-regressed invariant in this codebase: a customer was
once dispatched their own delivery to drive, because the check compared active
roles. It covers automatic dispatch, the available-jobs feed, direct lookup,
direct accept, admin assignment and admin reassignment, for both marketplace
deliveries and shipping courier legs.

If you touch `src/dispatch`, `src/driver`, `src/delivery` or `src/shipping`,
run:

```bash
pnpm --filter @bmpl/api test:integration self-delivery self-courier
```

(No `--` before the filters — vitest 2 discards everything after a literal
`--`, which silently ran the FULL suite until the wrapper began stripping it.)

## 3. Controller naming convention

The prefix tells you the audience, and therefore the guard you should expect:

| Pattern | Audience | Typical guard |
| --- | --- | --- |
| `<domain>-public.controller.ts` | Anonymous browse/search | `@Public()` |
| `<domain>.controller.ts` | The signed-in owner of the data | `@Roles(...)`, self-scoped queries |
| `vendor-<domain>.controller.ts` | Approved vendor, own store only | `@Roles('VENDOR')` + ownership check |
| `driver-<domain>.controller.ts` | Approved driver | `@Roles('DELIVERY_DRIVER')` |
| `admin-<domain>.controller.ts` | Admin console | `@RequirePermission(...)` |

A self-scoped read must filter by `user.userId` in the query. This is the
first and preferred form, and the codebase already has a clean model of it:
`findFirst({ where: { id, enquirerId: userId } })`
(`apps/api/src/realestate/property-enquiries.service.ts:81`).

**Fetch-then-compare in application code is the second, permitted form — but
only when both hold: the comparison runs before any return, and it lives in
one shared private helper reused by every sibling route, never re-derived per
route.** `customerDeliveryOrThrow`
(`apps/api/src/dispatch/delivery-access.service.ts:25-29`) is the model to
copy: one function backs `GET /:id`, `GET /:id/pin` and `GET /:id/proof`, so
the PIN route's check cannot drift away from its siblings' — there is only
one check, not three, so there is nothing for it to drift away from. The
danger was never the shape — it's the duplication. A comparison re-typed per
route is one missing line from an authorization hole; the same comparison as
a single reused function is not.

Never trust an id from the request body, in either form.

**This matters more than it looks on a `@Roles('CUSTOMER')` controller:**
`CUSTOMER` is auto-granted and `APPROVED` on every account at signup, in the
same transaction that creates the account
(`packages/shared/src/roles.ts:68-76`,
`apps/api/src/auth/auth.service.ts:66-68`) — so the role guard restricts
nobody there. The handler's own ownership check **is** the authorization on
those routes. Treat it accordingly, not as a style preference.

## 4. Validation

Request bodies are validated with Zod schemas from `@bmpl/validation`, applied
through `ZodBody(schema)` (`src/common/zod-validation.pipe.ts`).

**Do not write a validation rule inline in a controller if the browser also
needs it.** It belongs in `packages/validation`, imported by both. A rule stated
twice is a rule that will eventually disagree with itself — that is exactly how
the pin-only address defect happened: the form accepted a dropped pin and the
API schema then demanded a typed street.

## 5. Money

See root `CLAUDE.md` §4 — all of it applies. API-specific:

- All ledger movement goes through `WalletService`. Nothing else writes
  `WalletAccount` balances, and balances are derived, not stored-and-updated.
- Amounts are `BigInt` minor units. Do not convert to `number`.
- `isTest` is read from the account or escrow inside the service. **Never accept
  it from a request body**, and never pass it through a DTO.
- Wallet writes take row locks and unique transaction references; checkout uses
  idempotency keys. Preserve both — a wallet was once overspendable by
  concurrent requests.
- `src/payments`, `src/settlement` and `src/wallet` deliberately have **no**
  capture, refund, payout or withdrawal endpoints. Do not add one.

## 6. Guarding a write that must not fire once a lifecycle has ended

A guard that asks **"is something currently active?"** is not the same
question as **"is this thing still changeable?"** — they agree in the middle
of a lifecycle and diverge at the end. A negative check ("nothing is in
progress") reads true again once a lifecycle reaches its terminal state,
because nothing is active there either, so the guard silently lets through the
exact write it existed to block. A **positive allow-list** ("this status is
one of the specific ones still eligible") cannot make that mistake, because a
terminal status was never a member of the set to begin with.

Real instance (BMPL-300): `ShipmentService.cancel()`'s only guard checked
whether a leg was currently `IN_PROGRESS`. Once every leg reached its own
terminal `COMPLETED` state, none were `IN_PROGRESS`, so the guard read
"nothing is moving" and let a customer — or staff — cancel a shipment that
had already delivered and settled, writing a false `CANCELLED` status and
audit row over one that had legitimately finished.

**Reuse an existing allow-list before writing a new check.**
`packages/shared/src/dispatch.ts`'s `DELIVERY_ACTIONS` is the pattern to
follow: each action states its own explicit list of statuses it may fire
from, a terminal status is never in any list, and `canPerform()` is the one
place that checks it — every delivery/courier-leg write path shares that
single table rather than re-deriving "is this still open" for itself. A
second, hand-written status list is how two sources for one fact drift apart.

## 7. Audit

Privileged and money-touching actions are recorded through `AuditService.record()`,
which accepts an optional Prisma transaction client:

```ts
await this.audit.record({ action, actorId, targetUserId, previousValue, newValue, reason }, tx);
```

- Pass `tx` when the audit must land atomically with the change it describes.
- `actorId: null` means "no signed-in person did this" — record that truthfully
  rather than attributing a system action to a user.
- New audit actions are added to the `AuditAction` enum via a migration (see
  `packages/database/CLAUDE.md`).
- **Never delete or rewrite an audit record.**

## 8. Tests

Two suites, two configs:

```bash
pnpm --filter @bmpl/api test              # vitest, unit, no infrastructure
pnpm --filter @bmpl/api test:integration  # vitest.integration.config.ts
```

The integration suite (**691 tests across 55 spec files**) runs against **real
Postgres, Redis and MinIO**. It requires `TEST_DATABASE_URL` and fails loudly
without it; `globalSetup` runs `prisma migrate deploy` against that database.

Use `test/helpers.ts` rather than rolling your own setup — it provides
`bootApp()`, `resetDb()`, `seedRoles()`, `seedSuperAdmin()`, `seedLimitedAdmin()`,
`seedJobCategories()`, `cookiesOf()`, `cookieValue()` and `putToPresigned()`.

**A behavioral change lands with a test.** Money, authorization, dispatch,
routing and validation changes land with an *integration* test.

`typecheck` covers both source and tests:
`tsc --noEmit && tsc --noEmit -p tsconfig.test.json`.

## 9. Configuration

Environment is parsed and validated once by a Zod schema in `src/config/env.ts`
and injected as `ENV`. **Never read `process.env` directly in a service** — add
the variable to the schema, with a safe default, and inject it.

A blank or malformed value once stopped the API booting (`9f6697a`); the schema
is where that gets caught. Optional flags must be safe when absent, and
security-relevant flags must default to **off** when absent.

Dev-only modules (`src/dev`) are excluded at runtime when `NODE_ENV=production`.
Keep it that way.

## 10. Deployment

Railway, from `apps/api/Dockerfile`, configured by the root `railway.json`.

- `preDeployCommand` runs `prisma migrate deploy`, so a failed migration fails
  the deploy rather than half-applying it.
- Health: `/api/health` (reports the commit being served);
  readiness: `/api/health/ready` (probes database, redis, storage).
  **`/api/health/live` does not exist** — do not look for it or add a caller.
- Deployment happens on merge to `main`. That requires human approval (root
  `CLAUDE.md` §11).
