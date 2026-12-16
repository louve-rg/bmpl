# CLAUDE.md — BML engineering rules

**BML** (Belize Marketplace & Logistics; repo/package name `bmpl`) is a **live,
revenue-path production system** serving real users in Belize. It is not a
prototype and not a greenfield project. Everything below exists because
something in this repository already went wrong once, or because getting it
wrong would harm real people's money, deliveries or data.

Read this file before your first edit. Then read
[`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) for where the project
actually stands today.

---

## 0. Source of truth

**The code is the source of truth.** When documentation and implementation
disagree, the code wins — and then the documentation is wrong and must be fixed
in the same change that discovered it.

Document hierarchy, most authoritative first:

1. **The code and its tests.**
2. `docs/PROJECT_STATUS.md` — current state, live configuration, known gaps.
3. This file and scoped `CLAUDE.md` files (`apps/api`, `packages/database`).
4. `docs/` — architecture, deployment, per-milestone design notes.
5. `docs/history/` — **archived. Historical only. Never cite as current.**

---

## 1. Prime directives

These are absolute. If a task appears to require breaking one, **stop and ask a
human**. Do not find a way around it.

1. **Never move real money, and never enable real-money movement.** BML has no
   payment provider, no card rail, no bank rail, no payout and no withdrawal.
   Building or enabling one requires explicit human product approval. See §4.
2. **Never write a wallet balance directly.** Balances are *derived* from the
   ledger. Every movement is a balanced double-entry transaction through the
   wallet service. See §4.
3. **Never let test money touch real money.** `isTest` is derived from the
   account or the escrow — never taken from a request. See §4.
4. **Never fabricate business or geographic data.** No invented carriers, hubs,
   routes, courier lanes, schedules, rates, distances, towns, or "reasonable
   default" prices. See §5.
5. **Only `apps/api` talks to the database.** See §2.
6. **Never perform destructive production operations.** No deleting wallet
   history, resetting accounts, removing audit records, rewriting settled
   payments, mass-modifying drivers, or dropping/truncating anything.
7. **Never modify production data** — including creating production hubs,
   routes, rates or users — without explicit human authorization for that
   specific change.
8. **Never expose, print, log, commit or transmit secrets.** See §9.
9. **Never run `pnpm format:write`.** See §10.
10. **Never work directly on `main`.** See §11.

---

## 2. Architecture and ownership boundaries

pnpm 9 + Turborepo monorepo. Node 22–24 (`.nvmrc`). ~96k LOC TypeScript.

| Path | What it is | Owns |
| --- | --- | --- |
| `apps/api` | NestJS 10. **The only thing that talks to the database.** | All persistence, all authorization, all money |
| `apps/web` | Next.js 14 App Router. Customer, vendor, driver, employer, property-owner, agent | Public + role dashboards |
| `apps/admin` | Next.js 14. Admin console | Moderation, ops, logistics config |
| `apps/mobile` | Expo 51 / expo-router. A real app, not a skeleton: sign-in and role switching, and four role sections (Shop, Driver, Belize Connect, Real Estate). Shop: browse, cart, checkout, orders and delivery tracking. Driver: shipment legs. Belize Connect: jobs, applications, seeker profile. Real Estate: browse, inquiries with replies, viewings, saved. Calls the API only; rules come from `@bmpl/shared`/`@bmpl/validation`. Verified in jsdom, not on a device | Customer, driver, job-seeker and property-seeker journeys on a phone |
| `packages/database` | Prisma schema, migrations, seed | The schema |
| `packages/shared` | Framework-free domain logic. **The route planner lives here** | Rules both sides must agree on |
| `packages/validation` | Zod schemas imported by API *and* browser | Input rules |
| `packages/authentication` | argon2, JWT, tokens | Credentials |
| `packages/authorization` | Role/permission evaluation | Access decisions |
| `packages/wallet` | Double-entry ledger primitives | Ledger integrity |
| `packages/notifications`, `packages/ui` | Supporting | — |

### The database boundary

`apps/web`, `apps/admin` and `apps/mobile` **must never** import
`@prisma/client`, open a database connection, or read `DATABASE_URL`. They call
the API. The API is the single point where authorization is enforced; a
frontend that reaches the database bypasses every guard in §3.

### Where a rule belongs

Anything the browser and the server must **both** agree about goes in
`packages/validation` or `packages/shared`, and is imported by both.

> A rule stated twice is a rule that will eventually disagree with itself.

Several real defects in this repository were exactly that — a form that accepted
input the API then rejected. Do not re-create one. If you are about to write a
validation rule in `apps/web`, check whether it belongs in
`packages/validation` instead.

---

## 3. Authorization

The API runs a **global guard chain**, in this order
(`apps/api/src/app.module.ts`):

```
Throttle (Redis) -> CSRF -> JWT authenticate (unless @Public) -> Roles -> Permissions
```

- Routes are authenticated **by default**. `@Public()` is the opt-out and every
  use of it is a deliberate decision.
- A person holds **many roles at once** (14 role codes) with independent
  lifecycles. The same human can be a customer, a vendor and a driver.
- **Authorize on the underlying user id, not the active role.** See §6.
- Never weaken, bypass or reorder the guard chain to make a test pass.

---

## 4. Money — the wallet, escrow and settlement

The wallet is a **closed, correct, double-entry ledger** with system/clearing
accounts, escrow, holds, authorization and settlement. It is fully implemented
and heavily tested. What it does not have is any connection to the outside
world.

### Absolute rules

- **No direct balance writes.** Ever. Balances are derived from ledger entries.
  Every movement is a balanced transaction (debits equal credits) through the
  wallet service. `packages/wallet` rejects `UNBALANCED`, `EMPTY`,
  `NON_POSITIVE_AMOUNT` and `SINGLE_SIDED` transactions — do not route around it.
- **Money is integer minor units (BZD cents), always.** Never a float. The
  ledger uses `BigInt`; do not narrow it to `number`.
- **`isTest` is derived, never supplied.** It comes from the account or the
  escrow, and it propagates: payment -> escrow -> vendor settlement -> driver
  earning -> platform fee. Analytics and real reporting exclude it. A real
  customer is never routed over test infrastructure and a test parcel is never
  offered to a real driver.
- **Concurrency is not optional.** Wallet writes use row locks plus unique
  transaction references; checkout is guarded by idempotency keys. A wallet was
  once overspendable by concurrent requests (`95e8498`). Preserve these.
- **Do not build a second funding mechanism.** Two already exist and are
  correct: admin-granted test credit, and self-service UAT funding.

### Real money — requires explicit human approval

There is **no** payment provider, card processor, bank transfer, top-up,
payout, refund-to-source or withdrawal anywhere in this system, and
`PaymentMethodType.CREDIT_CARD` / `BANK_TRANSFER` are enum values with nothing
behind them.

**Do not implement, wire, enable or scaffold any real-money rail.** That
decision is the product owner's and depends on a provider choice, KYC/AML and
regulatory posture. If a task seems to require it, stop and ask.

### `ENABLE_SELF_SERVICE_TEST_FUNDING`

A temporary UAT mechanism letting a tester grant themselves BZ$250 of simulation
money, once, cumulatively. Ledger-backed, `isTest`, audited, no withdrawal path.

- The flag **defaults to off and is off when absent.** It is deliberately not
  keyed on `NODE_ENV`.
- It is **currently ON in production** for UAT. It must be switched off before
  commercial launch by unsetting the variable and redeploying. No code deletion
  is required, and none should be done.

---

## 5. Logistics, geography and business configuration

**Never invent any of the following.** Not for a demo, not to make a test pass,
not to fill an empty screen:

- Terminals, hubs, carriers, vehicles or drivers
- Routes, courier lanes, schedules or departure times
- Prices, rates, fees or delivery times
- Which towns are connected to which, or by what
- Distances, travel times or coverage areas

**Production is no longer an empty network — that was true once, and is the
origin of this section, but it stopped being true before this sentence was
last corrected.** A direct, unauthenticated production read on 2026-11-06
found `GET /api/shipping/hubs` returning two real (`isTest: false`) hubs —
`MZBE` (Belize City Municipal, AIRSTRIP) and `SPR` (San Pedro Airstrip,
AIRSTRIP) — and `GET /api/shipping/modes` returning `[AIR]`, not `[]`. A
separate, read-only production check on 2026-11-18 counted nine
`LogisticsHub` rows in total; three were identified by name as the
`DEMO-SP-TER` / `DEMO-BZ-DC` / `DEMO-OUT-TER` simulation hubs (`isTest: true`);
the rest were not individually identified in that check.

**Both readings are dated snapshots, not a live value, and nobody is keeping
them current.** No production credential exists on this floor and none is to
be sought, so treat the numbers above as "true as of the date given," not as
today's count — get a fresh authorized read before relying on an exact figure.
**The `courier_lanes` row count in production cannot be confirmed from this
repo at all; no reading of it has been recorded anywhere this floor can see,
and this file does not guess at one.**

None of this changes the rule, and it is not conditional on the network being
non-empty: real hubs and routes still require carrier onboarding, and a
courier lane still requires an approved commercial rate, both business
decisions entered by operations through the admin console — never invented,
seeded or inferred here, whatever the current count turns out to be. Watch
for the inverse mistake too: a shared local/dev database can hold rows named
to look like rehearsal fixtures (e.g. hubs named "Rehearsal…") while carrying
`isTest: false` — judge a row by its `isTest` flag, never by its name, and
never by what a local database holds in place of a production read.

### The planner never guesses geography

`packages/shared/src/route-planner.ts` is pure, deterministic and contains **no
place names**. It learns which towns share a road only from configured
`CourierLane` rows. Districts never imply a road — Belize City and San Pedro
share a district and one of them is on an island.

If the planner cannot make a trip, it **refuses with an explanation a customer
can act on**. It does not invent transport. Do not add a fallback that does.

### Do not claim capabilities that do not exist

There is no timetable or scheduled-departure calendar, **no live GPS tracking**
of any bus, boat or aircraft, and no reverse geocoding (a pin cannot fill in its
own town — which is part of why the town is asked for directly). Do not describe
these as working in code comments, UI copy, or reports.

### Classify problems honestly

| Symptom | Classification |
| --- | --- |
| Eligible driver online, dispatch never offers the job | **Engineering defect** |
| No driver onboarded | **Business dependency** |
| No water-taxi route configured | **Business configuration** |
| Planner cannot represent a bus leg | **Engineering gap** |

---

## 6. Named domain invariants — do not regress these

Each was a real defect once. Each has tests. If your change touches these areas,
run the named specs.

**An approved business requirement is not an engineering defect because you
would have designed it differently.** Read
[`docs/PROTECTED-REQUIREMENTS.md`](docs/PROTECTED-REQUIREMENTS.md) before
touching any of the behaviours it lists — it names what is protected, why,
and the test that fails if you reverse it. If a protected requirement
creates a genuine technical, security, legal or financial problem: name the
concern, propose a fix that preserves the business outcome, and escalate —
do not reverse it.

**A requester never fulfils their own delivery.** Matched on the underlying
**user id**, not the active role — the same person may be both customer and
driver. Covers automatic dispatch, the available-jobs feed, direct lookup,
direct accept, admin assignment and reassignment, for both marketplace
deliveries and shipping courier legs.
-> `apps/api/test/self-delivery.integration.spec.ts`, `self-courier.integration.spec.ts`

**No balance is ever written directly.** See §4.

**Test money stays test money.** See §4.
-> `apps/api/test/settlement.integration.spec.ts`, `wallet-authorization.integration.spec.ts`

**A delivery address is written down OR pinned — either alone is complete.**
A dropped pin is a complete answer; in Belize it is frequently the *better* half
of an address. But **town and district are always required**, pin or no pin —
they price the delivery, match the driver and drive the shipment planner. A pin
must never be allowed to imply them, because a mis-dropped pin would then
silently re-price the order.
-> `packages/validation/src/common.ts` (`isLocatable()`), `apps/web/lib/address.test.ts`

**A hub is optional.** Shipping does not require a terminal. `DOOR_TO_DOOR`
supports a completely direct courier run with no terminal at all. Service types
say *which ends BML is responsible for*, not whether a terminal is involved.

**The planner never guesses geography.** See §5.

**Simulation network data is isolated.** Hubs, routes and courier lanes carry
`isTest` and the two sides never mix.

**Marketplace delivery and shipping are deliberately distinct.** Marketplace
delivery (the customer bought goods) is priced by the vendor's own delivery
settings and zones, and **does not** go through the multimodal planner. Shipping
(the customer is sending a parcel) does. Do not force marketplace purchases
through the shipment planner.

---

## 7. Branding and terminology

- The user-facing abbreviation is **BML**, never "BMPL". Enforced by
  `packages/shared/src/brand-copy.test.ts`.
- Identifiers and persisted values are **exempt**: `@bmpl/*` package names, the
  `BMPL_HUB` enum value, the `X-BMPL-Commit` header. **Renaming those renames
  data** — do not.
- The product says **Driver** / **Delivery driver** / **Courier**. "Runman" is
  business shorthand, not product terminology; do not rename anything to it
  without an explicit decision.

---

## 8. Scope

**Passenger transportation is an active, authorized vertical, in foundation
stage.** The product owner has formally authorized it; earlier versions of this
section said the opposite and are void.

Active business areas, in priority order: Marketplace · Shipping & Delivery ·
Delivery driver · Passenger Transportation · Wallet & payments. Also present but
not the current focus: Belize Connect (jobs), real estate, marketing.

The boundaries that remain are exactly the ones an agent would otherwise get
wrong:

- **No real-money passenger payments.** No fare is charged, no commission is
  taken, no cancellation fee is collected. §1 and §4 apply to passengers exactly
  as they do to parcels. `WALLET_MONEY_MOVEMENT_ENABLED`
  (`packages/shared/src/wallet.ts`) exists in code, hard-set to `false`, and
  still has zero consumers anywhere in `apps/` — it is not the gate and never
  was (MDF-1155). The real gate, as of PR #920 (`219d9417`, 2026-11-28), is
  `FinancialActivationService.assertRealMoneyAllowed`, called by
  `WalletService.postTransaction` before every non-simulation (`isTest:
  false`) posting; it fail-closed-refuses unless both the
  `FINANCIAL_REAL_MONEY_ACTIVATION` env key and a DB `FinancialActivation` row
  say real money is on, and no code path sets that row true — enabling real
  money is a code-and-product decision (§4), never a configuration flip. The
  older per-call `assertMoneyMovementEnabled(enabled)` boolean this section
  used to cite as "actually in force" was removed in the same PR (it never
  refused — every caller passed `true`).
- **No invented fare formulas, rates or commercial policy.** Pricing policy is
  unresolved and belongs to the product owner. A plausible fare in this system
  becomes a real charge to a real person — see §12.
- **No invented Belize operators, routes, schedules or geography.** The
  no-fabrication rule in §5 governs passenger transport identically.
- `PASSENGER_DRIVER` and `PASSENGER_PROVIDER` already exist as role codes, and
  the existing role-application, approval and admin machinery is **reused, not
  replaced**. A second application pipeline would be a defect, not a feature
  (§12).

---

## 9. Secrets

- Never print, log, echo, paste into a report, or commit a secret value.
- `.env` and `.env.*.local` are gitignored and must stay that way.
  `.env.example` carries **names and shapes only** — never a real value.
- CI runs a **gitleaks** filesystem scan (`.gitleaks.toml`) that fails the build
  on any finding.
- The API scrubs secrets from structured logs and Sentry. Do not add a log line
  that defeats it.
- When documenting configuration, write the variable **name** and what it does.
  Never its value.

---

## 10. Commands

```bash
pnpm install                 # --frozen-lockfile in CI
pnpm db:generate             # required before typecheck after a schema change
pnpm infra:up                # docker: postgres, redis, minio
pnpm db:migrate && pnpm db:seed
pnpm dev
```

Verification (see §11 for what to run when):

```bash
pnpm turbo run typecheck                  # 21/21 expected (2026-12-16) — derived, not
                                          # fixed; re-derive it, don't retype it (below)
pnpm test:unit                            # all seven test-bearing packages: wallet, authorization,
                                          # shared, validation, web, admin, api (since PR #86)
pnpm --filter @bmpl/api test:integration  # needs TEST_DATABASE_URL + pnpm infra:up
                                          # roughly 15 min — see "Running the integration
                                          # suite locally" below
pnpm --filter @bmpl/api build && pnpm --filter @bmpl/web build && pnpm --filter @bmpl/admin build
```

**The `N/N` after `typecheck` above is a derived count, not a constant — it drifts
every time a workspace package is added, removed, or has its `build`/`typecheck`
script or dependencies changed, which this monorepo does regularly.** `pnpm turbo
run typecheck` runs one `typecheck` task for every workspace package that declares
a `typecheck` script, plus one `build` task for every package in the combined
`^build` dependency closure of those packages that declares a `build` script, plus
any same-package task those build tasks themselves depend on (currently
`@bmpl/database#generate`, a dependency of `@bmpl/database#build`). Do not hand-count
packages to predict this number — ask turbo directly, since it already computes the
exact task graph `typecheck` will run, without running any of it:

```bash
pnpm turbo run typecheck --dry=json 2>/dev/null | node -e \
  'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>console.log(JSON.parse(s).tasks.length))'
```

21, as of 2026-12-16 — 12 `typecheck` tasks (`apps/admin`, `apps/api`, `apps/mobile`,
`apps/web`, `packages/{authentication,authorization,database,notifications,shared,
ui,validation,wallet}`) + 8 `build` tasks in the closure (every `packages/*` above;
`apps/mobile` has no `build` script and no app is itself a build-closure member,
since nothing in the workspace depends on an app) + 1 `@bmpl/database#generate`.
If a forced typecheck run reports a different total than the command above gives
right now, that is the signal to re-run the derivation and see which package
changed — not to update this comment with a new hardcoded figure.

### Known-broken commands — these are not your regression

| Command | Reality |
| --- | --- |
| `pnpm format:write` | **NEVER RUN THIS.** Rewrites ~490 files, destroys `git blame`, collides with every open branch. A repo-wide format is a deliberate, isolated, human-scheduled change. |
| `pnpm format:check` | Fails repo-wide. Pre-existing. Informational in CI. |
| `pnpm test` (`turbo run test`) | Reports 3 failures — `@bmpl/authentication`, `@bmpl/notifications` and `@bmpl/database` declare a `test` script with no test files. Use `pnpm test:unit`. |
| `-t "<name>"` against an integration spec whose tests share state | **A confident red-then-green proof run that means nothing.** `-t` *skips* every test it doesn't match, including an earlier test in the same file that sets state (`let` variables closed over by later `it`s) that the matched test reads. The run doesn't error in a way that points at the cause — it fails on state that's simply absent, or worse, **passes** — and reddening on the broken version first is exactly the outcome you were hoping for, so it's the one you don't examine. Different from the empty-match case below: the filter matches something real here. Run the **whole file** to verify a mutation. A file's own describe-block comment (e.g. `apps/api/test/wallet-authorization.integration.spec.ts`) may already name which of its tests chain this way — that comment is an example of the hazard, not the general rule. |
| `pnpm db:migrate` (`prisma migrate dev`) on a **fresh scratch database** | **Hangs.** Confirmed 13+ minutes with zero CPU growth and nothing wrong with the database itself, standing up a `bmpl_scratch_*`-style database from nothing (MDF-1299). `prisma migrate deploy` — the same command CI and Railway's `preDeployCommand` use — applies all 143 migrations in seconds. Use `migrate deploy`, not `db:migrate`, whenever the database is new rather than an existing dev checkout catching up. |

Do not "fix" any of these as a side effect of unrelated work. Each is tracked
and each needs its own scoped change.

### `pnpm --filter <pkg> typecheck` (or `build`) skips a guarantee `pnpm turbo run <task>` has

**`typecheck` and `test` both declare `"dependsOn": ["^build"]` in
`turbo.json`** — running either *through turbo* rebuilds every workspace
package it depends on first, automatically, so a stale `dist` cannot pass
silently. Running the same script directly with `pnpm --filter <pkg>
typecheck` **skips that entirely**: pnpm invokes the package's script with no
regard for `turbo.json`, so no upstream build happens, and `tsc` checks
whatever `dist` already happens to be sitting on disk — current, stale, or
mid-edit. Confirmed empirically (2026-09-26): breaking `packages/shared`'s
own build (so `pnpm --filter @bmpl/shared build` itself fails) still leaves
`pnpm --filter @bmpl/web typecheck` exiting 0 — clean, and wrong — while
`pnpm turbo run typecheck --filter=@bmpl/web` correctly refuses, failing on
`@bmpl/shared#build` before it ever reaches web's typecheck.

**Prefer `pnpm turbo run typecheck` (optionally `--filter=<pkg>`) over the
per-package form whenever a shared package might have changed** — a branch
switch, a schema edit, someone else's merge. The per-package form is fine
once you already know every dependency is current; it just cannot tell you
that on its own.

**The same bypass applies to `build` itself, not just `typecheck`/`test` —
and it is the more basic case, with no turbo-cache nuance involved.**
`turbo.json`'s `build` task also declares `"dependsOn": ["^build"]`, but that
only fires when the task runs *through turbo* (`pnpm turbo run build`). A
plain `pnpm --filter <pkg> build` runs that package's own `build` script
directly and never asks turbo anything, so it never checks whether the
packages it depends on are current — it just compiles against whatever
already sits in their `dist` folders. This cost real debugging time
(2026-11-23): `apps/api/src/terminal/terminal.service.ts` calls
`templates.terminalInvite(...)`, a method `packages/notifications/src/index.ts`
had gained, but the API had been built with `pnpm --filter @bmpl/api build`
and `packages/notifications/dist` was never rebuilt — the running API still
held the OLD compiled `templates` object without that method, so a real
endpoint failed at runtime with `templates.terminalInvite is not a function`.
The precursor was there and was dismissed: an earlier watch-mode TypeScript
build had already flagged `Property 'terminalInvite' does not exist on
type`, and that was read as a type-only mismatch to fix in the types, not as
evidence the compiled JS being run was itself stale. Fix: `pnpm turbo run
build --filter=@bmpl/api` (add `--force` per below if a cache hit is ever
suspected on top of this).

**This section used to end there, blessing `pnpm turbo run <task>
--filter=<pkg>` as the fix. It is not reliably one.** FLOOR-STALEDIST
(2026-11-10, third recorded occurrence) ran exactly that — `pnpm turbo run
build --filter @bmpl/api`, using turbo, with a filter, as recommended above
— and `packages/validation` still was not rebuilt, with nothing in the
output signalling it. This was checked, not assumed: `turbo.json`'s `build`
task declares `"dependsOn": ["^build"]` (both on the generic task and on
each per-package override), and `apps/api/package.json` correctly lists
`"@bmpl/validation": "workspace:*"` as a real dependency — the task graph
and the dependency edge are both configured correctly, so this is not the
same missing-`dependsOn` config gap the rest of this section describes.
The actual cause is still open and tracked on FLOOR-STALEDIST; the leading
suspect is turbo's build cache treating a changed upstream package as
already satisfied, but that is not yet confirmed by a reproduction for
`@bmpl/validation` specifically.

**A confirmed instance of that same general shape exists, for a different
package, found by direct reproduction (INFRA-TURBO-CACHE-FALSE-SUCCESS,
2026-11-22):** `@bmpl/database`'s `build` task's declared `outputs`
(`dist/**`, `.next/**`) do not cover `prisma generate`'s real output, which
lives outside the package entirely. A cache HIT for that task restores only
the declared outputs and replays the old log — it never re-runs
`prisma generate` and never notices the generated client is missing or
stale, and this propagates: a downstream task (confirmed with `@bmpl/api`'s
own `typecheck`, whose `pretypecheck` hook is the thing meant to catch
exactly this) can ALSO get a cache hit and skip re-executing its own
freshness check entirely. See `packages/database/CLAUDE.md` §7 for the full
reproduction and recovery. This is not confirmed to be the SAME mechanism
behind the `@bmpl/validation` incident above (that package's `build` is a
plain `tsc` compile whose only real output IS `dist/**`, already fully
declared) — it is a sibling confirmation that "a cache hit can report
SUCCESS while a real, consumed artifact silently stays stale" is a real
turbo behavior on this repo, not merely a suspicion, for at least one
concrete case.

Until the cause is found, **the only build guaranteed not to read a stale
cache entry is one run with `--force`**, which is turbo's own documented
flag for skipping cache reads entirely — not an assumption, a stated
property of the flag:

```bash
pnpm turbo run build --filter=<pkg> --force   # or: pnpm turbo run build --force
```

This costs the time of a full rebuild of everything in scope. Reach for it
after pulling or rebasing `main`, after someone else's merge touched a
package you depend on, or whenever a build result needs to be trusted and
not just fast — e.g. before verification in §11, or before relying on a
`dist` to decide a change is safe. Do not treat a filtered, cache-enabled
`pnpm turbo run build` as sufficient proof the build is current until
FLOOR-STALEDIST's root cause is found and this note is updated.

This is a *different* problem from a package that is missing outright — a
dependency present in the lockfile but never installed into this worktree's
`node_modules` (`TS2307 Cannot find module '@bmpl/...'` or a third-party
package such as `@playwright/test`). `^build` builds source into `dist`; it
does not install anything, so turbo does not catch that case either. Fix:
`pnpm install --frozen-lockfile`, then re-run whatever failed. Two different
gaps, two different fixes — a `dist` that's out of date needs a rebuild
(prefer turbo), a `node_modules` that's out of date needs an install (turbo
does not help).

`pnpm --filter @bmpl/api test:integration` closes the install-side half of
this automatically: its wrapper runs `pnpm install --frozen-lockfile` before
anything else and refuses loudly if it fails, so this specific entry point
needs no one to remember the fix above. Every other command in this file
still does.

### A typecheck or test cache hit can predate a file that was just added

Observed 2026-11-30 on PR #1010 (MDF-1323) — a different failure shape from
FLOOR-STALEDIST/INFRA-TURBO-CACHE-FALSE-SUCCESS above, which are both a
stale `dist`. This one is a cached **result**, for a dependency graph that
never included the new file at all. An agent reported `pnpm turbo run
typecheck` green for `apps/web`; CI then failed `Build/typecheck/unit` on a
real `TS2322` in `apps/web/components/marketing/PromotionForm.test.tsx:23:60`
— a file that agent had just added in the same branch. The likely mechanism:
a cached typecheck result from before the file existed is replayed as green,
because turbo never re-reads a file it has no reason to think changed the
input set. Contrast: two runs made deliberately `--force` and unfiltered
(#1005, #999) matched CI's own test/file counts exactly.

**Any typecheck or test run that will be *reported* as verification, on a
branch that has added a file since the last run, must use `--force`.** A
cached green that was never actually measured against the current file set
is worse than a red — it is the one result that makes the rest of an
otherwise-honest report untrustworthy.

### An every-file "Cannot find module" error across a whole worktree is the shared `node_modules` store being rebuilt, not a broken branch

Every worktree on this host symlinks into one shared store at
`C:/GSP/BMPL/node_modules` (MDF-1303). While another agent runs `pnpm
install` there, every *other* worktree's `typecheck`/`test`/`build` fails on
**every file** with `Cannot find module 'react'` (or any other dependency) —
indistinguishable at a glance from a genuinely broken branch, and it invites
exactly the wrong fix: editing imports, adding a dependency, or — worst —
reinstalling the shared store yourself, which re-triggers the same outage
for everyone else mid-rebuild.

**The cheap test, before touching anything**: run the identical check
against a file that is already merged and CI-green on `main` (a prior
occurrence used `apps/web/components/realestate/SaveSearchButton.tsx` from
#983 for this). If that fails the same way, the store is mid-rebuild —
wait and retry. Confirmed the same night: `packages/validation` and
`packages/ui` failed to build the same way minutes later, from the same
install.

### A `beforeAll` timeout in the integration suite can be another worktree's run, not your code

The shared Postgres and Redis described below is shared *load*, not just
shared data (MDF-1303). A 60-second `beforeAll` hook timeout in the
integration suite can mean another worktree is running its own integration
suite against the same containers at that exact moment — not a defect in
the code under test. Confirm with the host's own process list
(`Get-CimInstance Win32_Process` on Windows) for a second
`test:integration`/`jest`/`vitest` process before concluding the failure is
real, and retry once that run finishes.

### Running the integration suite locally

Docker is available on this machine and the suite runs here — **roughly 15
minutes** against real Postgres, Redis and MinIO. (Deliberately no test/spec-file
count here: it moves with every merge — 852 tests/66 files one day, 986/83 the
next, measured a day apart — and a number that's wrong by tomorrow undermines
the claims next to it. The suite's own run output states the current count if
you need it.)

```bash
pnpm infra:up            # postgres 5432, redis 6379, minio 9000/9001
pnpm --filter @bmpl/api test:integration
```

`TEST_DATABASE_URL` is read from the root `.env` by `test/integration.global.ts`,
which then runs `prisma migrate deploy` against it. It **must** name a different
database from `DATABASE_URL` — the suite truncates between tests. When it names
the shared default `bmpl_test`, the wrapper **redirects a local run to a
per-worktree database** (`bmpl_test_<worktree>`, created automatically on first
use — no manual `CREATE DATABASE` step), because concurrent checkouts truncating
one shared database gave each other flakes at best and **false greens at worst**
(BMPL-115). CI and any explicitly custom `TEST_DATABASE_URL` are untouched;
`BMPL_SHARED_TEST_DB=1` restores the shared database if you are coordinating
serial runs yourself.

Targeted runs: append the filter directly — `pnpm test:integration shipping` —
with **no `--` separator** (the npm habit; the wrapper strips it and says so).
And know the one filter that can still lie: **a `-t` name filter matching
nothing exits 0 with every test skipped** — it verified nothing, and the only
tell is the skip count, so read it before believing the green.

**A change to `apps/api/src`, the Prisma schema, money, dispatch or routing is
not verified until this suite has been run.** Unit tests do not cover the same
ground. If you genuinely cannot run it, say so explicitly rather than omitting
it.

### A "this is in the past" fixture needs a margin bigger than the product's widest timezone offset

`apps/api/test/jobs.integration.spec.ts` used `deadline: now - 24h` to mean
"yesterday." Job-listing deadlines are enforced against the Belize-local day
(since #965), and Belize is UTC-6 — so between 00:00Z and 06:00Z, a deadline
set 24 hours in the past by UTC clock math is still *today* in Belize, and
the job stayed open when the test expected it closed. The spec was red in
that six-hour window, every night, on **any** tree, for as long as #965 was
merged — invisible because almost nothing runs then. Fixed 2026-11-30
(`now - 3 days`, the same margin CI and local runs both now use).

**Any fixture asserting "this is unambiguously in the past" needs a margin
larger than the widest timezone offset the product has to account for —
never `now - 24h`.** Two corollaries this cost real time to learn: a fix
merged to `main` does not reach an open PR branch by re-running its CI, only
by merging or rebasing the fix into that branch; and the *same* test failing
across several unrelated PRs at once is a signal to check whether `main`
itself is red before assuming each branch has its own, separate bug.

### Running the API dev server across worktrees — the shared-lock trap (CLOSE-18)

Every worktree on a dev host shares the SAME local Redis and Postgres by
default. The dispatch, shipping-dispatch, and payments-reconciliation
schedulers each guard their tick with a Redis `SET key EX ttl NX` lock whose
key is a plain constant — so **two API processes from two different
worktrees silently fight over each other's lock**, and the loser just looks
like "the sweep ran and found nothing." This cost real debugging time on
CLOSE-12 (dispatch-exhaustion recovery looked broken for six minutes; it
wasn't — four unrelated stray processes across the host were winning ticks
instead of the one under test).

**Before trusting that your API process owns the only scheduler on the
floor:**

```bash
node scripts/dispatch-floor-check.mjs --needs <commit-you're-testing>
```

This joins every listening port to its owning process's full command line,
probes `/api/health` on anything that looks like a real API build (not a
Next.js `/api/*` proxy, which faithfully echoes the backend's health JSON
without running a second scheduler), and separately scans the WHOLE host for
non-listening-but-alive `nest --watch` supervisors or stray `dist/main`
processes that can still respawn into the picture mid-test. `--kill-others`
stops every API-shaped process outside your own worktree.

**Isolating your own worktree's lock (optional, dev-only):** set
`REDIS_LOCK_NAMESPACE` in your worktree's `.env` to something unique (see
`.env.example`) and every scheduler's lock key is prefixed with it
automatically — production leaves this unset, so two production replicas
correctly sharing one lock is unaffected.

**How to actually stop the API dev server — read this before you `taskkill`
a port owner and move on.** `nest start --watch` runs its real HTTP listener
as a SEPARATE `dist/main` CHILD process. Killing that child does **not**
kill the `nest` watch SUPERVISOR — the supervisor just rebuilds and respawns
a fresh child later, on whatever it last compiled, silently re-entering the
shared lock on a stale commit while you're looking elsewhere. One session
accumulated ten of these orphaned supervisors this way. Either:
- Match the whole family by command line before killing (`Get-CimInstance
  Win32_Process | Where-Object CommandLine -match 'nest.*start.*--watch'`,
  then `taskkill /PID <id> /F /T` each one), or
- Start a controlled single process directly — `node apps/api/dist/main`
  (use the **full path**, not a relative one, so tooling like
  `dispatch-floor-check.mjs` can identify which worktree it belongs to) —
  with no watch supervisor in the picture at all, so there is nothing left
  to respawn.

Either way, re-run `dispatch-floor-check.mjs` after stopping anything — a
port going quiet is not the same as the process actually being gone.

---

## 11. Git and verification workflow

Full detail: [`docs/AGENT-WORKFLOW.md`](docs/AGENT-WORKFLOW.md). In short:

- **Never commit to `main`.** One branch per task:
  `feat|fix|chore|docs|test/<short-description>`.
- Commit **coherent** changes with a real message. Follow the existing style: a
  plain-English subject saying what changed for a *user*
  (`fix(shipping): one road could be configured as three lanes at three prices`).
- **Run the verification appropriate to the change before asking for
  integration**, and paste real output. Never claim a check passed without
  having run it.
- Significant changes are reviewed by another agent or by Michael before merge.
- **CI runs only on pull requests into `main` and on pushes to `main`** —
  pushing a feature branch on its own runs nothing and tests nothing. The
  integration suite runs *only* there unless you have local Postgres.
- Merging deploys: API -> Railway (which applies migrations as
  `preDeployCommand`), Web + Admin -> Vercel.

### Requires explicit human approval — never do these autonomously

- Merging to `main`, or anything that triggers a deployment
- Any production database operation, including migrations against production
- Enabling, wiring or activating any real-money movement
- Changing, adding or rotating any secret or production environment variable
- Any destructive operation, anywhere
- `git push --force`, history rewriting, or deleting a remote branch
- Changing `ENABLE_SELF_SERVICE_TEST_FUNDING` or `dispatchAutomatic`

---

## 12. How to work here

**Inspect before you build.** This is a large, mature codebase with a lot of
existing machinery. Before creating any new abstraction, service, helper,
component or table:

1. Search for an existing one. `packages/shared` and `packages/validation` are
   the first places to look.
2. If something close exists, extend it rather than adding a parallel
   implementation.
3. A second way to do something that already works is a defect, not a feature.

**Foreground/background contrast is a permanent, platform-wide design-system
standard**, not a style preference — see
[`docs/design/CONTRAST-STANDARD.md`](docs/design/CONTRAST-STANDARD.md) before
touching any glass-scoped or light-surface color pairing. The platform does
not fully meet it yet; that document records the honest gap rather than
claiming compliance.

**Do not duplicate existing functionality.** Two funding mechanisms, two address
validators, two ways to price a courier leg — each of these has already been a
bug here.

**Write tests for behavioral changes.** A change to business logic, money,
authorization, dispatch, routing or validation lands with a test that fails
before the change and passes after. Follow the existing patterns in
`apps/api/test/*.integration.spec.ts` and `packages/*/src/*.test.ts`.

**A test that has never been observed to fail is a claim, not a check.**
When the test guards a destructive or silent failure, don't stop at green:
reintroduce the exact bug it guards, run the test, confirm it fails loudly
for the right reason — and how *reliably*, because a single red is a sample
of one: state X of N over k consecutive runs against the reverted guard,
and for a concurrency test, where that margin is the whole question, follow
the calibration procedure in `raceWithRequiredOverlap`'s doc
(`apps/api/test/helpers.ts`) rather than restating it here — then revert
and reconfirm green. PR #1022 is the
example worth repeating — a cleanup job that *deletes stored files* needed
a test for its one untested path, because a mistake there deletes real
customer photos while the rest of the suite stays green. The test's author
reintroduced the real failure mode (accumulating owned keys replaced by
reassigning the set each iteration), watched the attached photo get
reported as deleted, reverted, and reconfirmed 20/20 — only then was the
test trusted. The same blind spot shows up as a wildcard matcher that
reports "covered," a cast that asserts a shape without checking it, or a
cached typecheck that never read the new file (`CLAUDE.md` §10) — a result
nobody has watched fail is no stronger than any of those. One concrete,
non-obvious technique from that same test: to force a fixture item into a
**middle** chunk rather than the first, its keys were named with `!` and
`~` so they sort deterministically before and after real cuid-based keys —
a naive fixture would have put the guarded item first and passed against
the broken code regardless.

**The generalisation behind that practice, and behind two more incidents
the same night: the SHAPE of an assertion, not its presence, decides
whether a test can fail. "There is already a test for that" is not
evidence — a test that cannot distinguish the broken state from the
working one is a comment with a green tick.** Three worked examples, same
night:
- Pam, #1022 (above): a fixture ordering that let the guarded item land in
  the first chunk regardless of whether the bug existed.
- Kevin, #1031: asserting an insert fails with Postgres error `23502` proves
  nothing by itself — that code fires for *any* missing `NOT NULL` column.
  The proof is a **positive control**: the identical insert, plus the field
  under test, succeeding — only the pair together shows which column was
  actually missing.
- Pam, #1035: an existing test asserted a signed URL's string contained
  `"http"`. A signed URL for the **wrong bucket** also contains `"http"` —
  the assertion was present, looked reasonable, and could never have
  detected that defect. Replaced with a real fetch of the bytes, then
  proved by reverting the fix and watching a genuine 404.

**Stay in scope.** Do not refactor, rename, reformat or "tidy" code unrelated to
your task. A scoped change that touches 6 files is reviewable; the same change
buried in 200 files of drive-by cleanup is not. If you find unrelated problems,
**report them** — do not fix them silently.

**Report uncertainty; never invent a business rule.** If you do not know what a
price should be, which towns connect, how a fee splits, what a status transition
means commercially, or whether something is allowed — **say so and ask.** A
plausible guess in this system becomes a real charge to a real person. "I don't
know, and here is what I would need to find out" is always an acceptable answer.
Inventing the answer is not.

**Prefer the smallest change that is actually correct.** Then say plainly what
you did, what you verified, and what you did not.
