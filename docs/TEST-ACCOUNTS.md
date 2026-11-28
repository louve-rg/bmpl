# Reusable test accounts — by role and purpose

Every account below is a reproducible fixture: created by a committed seed
script, re-creatable from a fresh database, never a hand-approved account
that happens to exist on one machine. If a role code you need has no entry
here, there is no reproducible fixture for it yet — build the seed script
before writing a spec that assumes the account exists
(`apps/web/e2e/support/auth.ts:85-92`, re-verified 2026-11-12 — a date, not a
commit anchor — line drifted from `71-79` since this document was first
written; the comment's content is unchanged, only its position in the file
moved).

**No password value appears in this document, including the already-public
committed defaults in the scripts below.** Each entry names the environment
variable that supplies the password; set it in your own environment, never
read it off this page.

Two separate registries hold these accounts, because the two apps they log
into are separate products with separate login surfaces:

- `apps/web/e2e/support/auth.ts` — customer, vendor, driver and every other
  non-admin role.
- `apps/admin/e2e/support/auth.ts` — the admin console's own two roles
  (`apps/web/e2e/support/auth.ts:94-97` explains why ADMIN has no entry in
  the web registry).

**A third kind of account exists on top of these: hand-created through a
real signup/invite flow for a specific one-off test, not from a seed
script.** Those are not reproducible fixtures in the sense above — nobody
should assume they still exist on a fresh database — but the owner has asked
for them recorded too, so the floor stops re-creating the same role by
accident. See **"Manually created accounts"** near the end of this document.

---

## Web app fixtures (`apps/web/e2e/support/auth.ts`)

| Role code | Account | Purpose | Seeded by | Password env var | `isTest` |
| --- | --- | --- | --- | --- | --- |
| CUSTOMER | `uat-customer@bzemarketplace.com` | UAT walkthrough sender: funded test wallet, booked shipments | `seed-uat-logistics.ts` (`USERS.customer`, line 262) | `UAT_SEED_PASSWORD` | `User.isTest` **true** |
| VENDOR | `uat-vendor@bzemarketplace.com` | Approved VENDOR role fixture for role-coverage specs | `seed-uat-roles.ts` (`USERS.vendor`, line 176) | `UAT_SEED_PASSWORD` | `VendorProfile.isTest` true; `User.isTest` **false — see Gaps, below** |
| DELIVERY_DRIVER | `uat-driver@bzemarketplace.com` | **The only fixture with an approved driver profile** (ONLINE, in-district, approved vehicle) — needed for any driver-only surface; SUPER_ADMIN holds no driver role | `seed-uat-logistics.ts` (`USERS.driver`, line 263) | `UAT_SEED_PASSWORD` | `DriverProfile.isTest` **and** `User.isTest` both true |
| JOB_SEEKER | `uat-job-seeker@bzemarketplace.com` | Role-coverage fixture. **Different grant path from every other role on this page**: JOB_SEEKER self-grants on request with no admin approval step (`seed-uat-roles.ts:388`) | `seed-uat-roles.ts` (`USERS.jobSeeker`, line 177) | `UAT_SEED_PASSWORD` | No `isTest` column exists anywhere Belize Connect owns (BMPL-148, open) |
| PASSENGER_DRIVER | `uat-passenger-driver@bzemarketplace.com` | Role-coverage fixture, approved via the real application + review flow | `seed-uat-roles.ts` (`USERS.passengerDriver`, line 178) | `UAT_SEED_PASSWORD` | `PassengerDriverProfile.isTest` true; `User.isTest` **false — see Gaps, below** |
| PASSENGER_PROVIDER | `uat-passenger-provider@bzemarketplace.com` | Role-coverage fixture, approved via the real application + review flow | `seed-uat-roles.ts` (`USERS.passengerProvider`, line 179) | `UAT_SEED_PASSWORD` | `PassengerProviderProfile.isTest` true; `User.isTest` **false — see Gaps, below** |
| **TERMINAL_COMPANY (MANAGER / OPERATOR)** | **none exists** | No committed seed script creates a `TerminalCompanyProfile`, a `TerminalCompanyMember`, or any login tied to one — checked directly: zero references to `TerminalCompany` anywhere in `seed.ts`, `seed-uat-logistics.ts` or `seed-uat-roles.ts`. There is no `TERMINAL_COMPANY` `RoleCode` either; a terminal company's staff are authorized through `TerminalCompanyMember` + `TerminalCompanyMemberLocation` rows, not a role grant (`terminal.controller.ts:144-150`'s own comment). **Before anyone builds one: this is a genuinely new fixture, not a duplicate** — create it via `POST /api/admin/terminal/companies` (`terminal.controller.ts:36-39`, requires the `terminals.manage` permission) with `isTest: true` in the body, then invite a member through the same controller's invite routes. This is exactly the gap MDF-708 is blocked on (no production MANAGER/OPERATOR account to test with, and only the owner holds `SUPER_ADMIN`). | n/a | `TerminalCompanyProfile.isTest` |
| EMPLOYER | `e2e-fixture.employer-with-profile@example.bz` | Approved employer **with** a saved profile — safe to reuse for anything that needs one. No DELETE endpoint exists for an employer profile, so any profile a test creates against this account is permanent, bounded residue, not cleanup debt. | `seed.ts` → `seedEmployerE2eFixtures()` (`packages/database/prisma/seed.ts:234-253`) | `SEED_DEMO_PASSWORD` | No `isTest` column on `EmployerProfile` (BMPL-148, open) |
| SUPER_ADMIN | `admin@bzemarketplace.com` (or `SEED_SUPER_ADMIN_EMAIL`) | Platform administrator | `seed.ts` → `seedSuperAdmin()` (`seed.ts:96-123`) | `SEED_SUPER_ADMIN_PASSWORD` — **no hardcoded fallback** in `auth.ts` (`apps/web/e2e/support/auth.ts:12-22`); a spec must skip, not log in with a guessed value, when it's unset | `User.isTest` **false — correct.** This is the real platform administrator, present in production by design; flagging it would be wrong, not missing. |

**A second EMPLOYER-role account exists outside the table above on purpose,
and it is a landmine by design:** `do-not-create-a-profile.e2e-fixture@example.bz`
(same script, `seed.ts:255-266`, exported as `EMPLOYER_NO_PROFILE_EMAIL` in
`auth.ts`). Its entire value to the empty-state regression test is that it
has **never** had a profile created. There is no endpoint to undo a profile
once one exists, so creating one here — for this test or any future,
unrelated one — permanently and silently breaks the empty-state test it
exists for. **Never call `PUT /employer/profile` for this account.**

**SUPER_ADMIN is not like the rest of this table.** `seed.ts`'s `main()`
(`seed.ts:441-456`) calls `seedSuperAdmin()` unconditionally, in every
environment including production, and only guards `seedDemoData()` — the
function that creates the EMPLOYER fixtures and the unrelated
`maya.customer@example.bz` / `deshawn.vendor@example.bz` demo accounts —
behind `NODE_ENV=production`. The platform administrator account exists in
production by design; the e2e/demo fixtures above it in this table do not.

---

## Admin console fixtures (`apps/admin/e2e/support/auth.ts`)

| Role code | Account | Purpose | Seeded by | Password env var | `isTest` |
| --- | --- | --- | --- | --- | --- |
| ADMIN | `uat-ops-full@bzemarketplace.com` | Full `logistics.read`/`manage`/`operate`/`verify` — the default ADMIN fixture | `seed-uat-logistics.ts` (`USERS.opsFull`, line 260; permissions line 274) | `UAT_SEED_PASSWORD` — see **Finding 1 (closed)**, below | `User.isTest` **false — see Gaps, below. Flagged nowhere.** |
| ADMIN | `uat-ops-limited@bzemarketplace.com` | `logistics.read`/`operate` only — deliberately missing `logistics.verify`, so the permission split (#12) can be demonstrated rather than asserted | `seed-uat-logistics.ts` (`USERS.opsLimited`, line 261; permissions line 275) | `UAT_SEED_PASSWORD` — see **Finding 1 (closed)**, below | `User.isTest` **false — see Gaps, below. Flagged nowhere.** |
| SUPER_ADMIN | `admin@bzemarketplace.com` | Same account as the web table above — the admin console is one of the two places it logs into | `seed.ts` → `seedSuperAdmin()` | `SEED_SUPER_ADMIN_PASSWORD`, same no-fallback rule | `User.isTest` **false — correct**, same reasoning as the web table |

---

## Seeding scripts — what runs when

| Script | Run with | Production behavior |
| --- | --- | --- |
| `packages/database/prisma/seed.ts` | `pnpm db:seed` | Always run. `seedSuperAdmin()` runs unconditionally; `seedDemoData()` is skipped when `NODE_ENV=production` (`seed.ts:452-456`). |
| `packages/database/prisma/seed-uat-logistics.ts` | `pnpm --filter @bmpl/database seed:uat` | **Refuses to run at all** — `process.exit(1)` — unless `NODE_ENV!=production`, `DATABASE_URL` points at `localhost`/`127.0.0.1` on a database literally named `bmpl`, AND `UAT_SEED_API_URL` is explicitly set to a local API (`assertDevelopmentEnvironment()`, lines 52-95; FLOOR-SEEDTARGET, 2026-11-10 — no `localhost:4000` default anymore, since every local stack's database is also named `bmpl`, so a missing API target used to fall through to whatever happened to be listening, not necessarily the caller's own API). A stronger guarantee than `seed.ts`'s simple skip: this script cannot touch production regardless of what calls it. |
| `packages/database/prisma/seed-uat-roles.ts` | `pnpm --filter @bmpl/database seed:uat-roles` | Same refusal guard, same reasoning (lines 44-91). |

---

## `isTest` is six different flags, not one

The "`isTest`" column above names which flag, because there is no single
`isTest` — each one gates something different, confirmed by reading the
code each gates, not assumed from the name:

| Flag | Where | Gates |
| --- | --- | --- |
| `User.isTest` | `schema.prisma:568` (comment 565-567) | **The only thing that gates self-service test wallet funding.** Read directly, and alone — no profile flag is consulted — at `apps/api/src/wallet/wallet.controller.ts:105-106` (gating comment at 67-73). |
| `VendorProfile.isTest` | `schema.prisma:1227` (comment at 1226) | Storefront reachability (an `isTest` store 404s on its own public slug), and whether an order placed against that vendor becomes an `isTest` order. Nothing to do with funding. |
| `DriverProfile.isTest` | `schema.prisma:2243` | Which deliveries a driver is offered — test deliveries go only to `isTest` drivers, and an `isTest` driver is offered only test deliveries. Nothing to do with funding. **Re-checked 2026-11-12: the API now returns it** (`apps/api/src/driver/admin-driver.service.ts:63,207` — PR #662, merged 2026-11-10T05:52:22Z), **but the admin frontend still renders nothing with it** — `apps/admin/app/dashboard/drivers/page.tsx` and `drivers/[id]/page.tsx` contain zero references to `isTest`. So this document's earlier claim that it is "now visible in the admin console" was wrong even as a prediction: the merged PR turned out to be API-only (its own diff touches exactly `admin-driver.service.ts` and its integration spec, no `.tsx` file). Telling a test driver from a real one in the admin UI still requires a direct database read today. |
| `PassengerDriverProfile.isTest` / `PassengerProviderProfile.isTest` | `schema.prisma:6000`, `schema.prisma:6049` | Same symmetric isolation as `DriverProfile.isTest`, for passenger trips instead of deliveries. Nothing to do with funding. |
| `TerminalCompanyProfile.isTest` | `schema.prisma:5864` | **New, not in this document's first version.** Simulation boundary for a terminal company, enforced at write time, not just stored: `terminal.service.ts:155` refuses to place a company at a hub whose `isTest` doesn't match the company's own, and `terminal.service.ts:315` refuses to let an existing user *accept* an invite (inside `acceptInvite`, not at invite-sending time — corrected 2026-11-12, god's own dispatch had said "invite time" and I'd reasonably carried it) whose `User.isTest` doesn't match the company's. Nothing to do with funding — a terminal company has no wallet. **No visibility anywhere yet**: `terminal.service.ts:537-556` (`myWorkspace`, backing `GET /terminal/me`) selects `terminalCompany.isTest` (line 541) but the object it actually returns (lines 546-555) drops it before the response leaves the method, and the frontend's `Workspace` type (`apps/web/app/dashboard/terminal/page.tsx:44-49`) has no field to hold it even if it arrived. Separately, `GET /terminal/queue` (`apps/api/src/shipping/shipment.service.ts:5111-5214`, `terminalQueue`, corrected from `5111-5192` which cut the function mid-return) never selects `shipment.isTest` in any of its five queries, so no queue row can be labelled without a backend change first either. See `docs/TERMINAL-DEMO-DATA-LABELLING.md` for the requirement this gap is tracked against (MDF-707). |

**A fixture can hold one of these without the other, and three of the
fixtures above do:**

- **VENDOR, PASSENGER_DRIVER and PASSENGER_PROVIDER are flagged on their
  profile but not on the owning `User` row.** `seed-uat-roles.ts` calls each
  role's own test-mode endpoint (`/admin/vendors/:id/test-mode`,
  `/admin/passengers/drivers/:id/test-mode`,
  `/admin/passengers/providers/:id/test-mode`) but never calls
  `POST /admin/users/test-flag` for the `User` row underneath — unlike
  `seed-uat-logistics.ts`, which flags both for `uat-driver@`. Practical
  effect: **none of these three fixtures can fund their own test wallet**,
  because that path reads `User.isTest` alone. Tracked as **MDF-681** — a
  seed-script omission, not a two-sources-of-truth defect (a different
  model, `ShippingProviderProfile`, does enforce `User.isTest` / profile-flag
  symmetry at `shipping-provider.service.ts:350-353`; BML has chosen not to
  require the same symmetry for these three). The fix waits on nothing now
  that FLOOR-SEEDTARGET is merged, but building it is not this document's
  job — recorded here as the gap it is.
- **`uat-ops-full@` and `uat-ops-limited@` are flagged nowhere at all** —
  not on `User`, and there is no profile-level flag for an ADMIN role to
  hold. These are the same two accounts the FLOOR-SEEDTARGET incident wrote
  simulation-network permissions for by accident. Likely low-risk today,
  since the only confirmed effect of `User.isTest` is gating wallet funding
  and an ADMIN account has no customer-style wallet to fund — but that is
  this document's own read of the current code, not a guarantee against
  every future feature that might filter on `User.isTest` (analytics,
  reporting, an audit query) and would silently treat these two as real
  staff.

## Findings — code and documentation disagree

**1. CLOSED 2026-11-12. `apps/admin/e2e/support/auth.ts` used to read the
wrong environment variable for the OPS fixtures' password; it no longer
does.**

This document's first version (2026-11-09) reported that the comment at
`apps/admin/e2e/support/auth.ts:3-9` promised both OPS accounts shared
`UAT_SEED_PASSWORD`, while the code actually read a different, unset
variable (`UAT_OPS_PASSWORD`) — silently reporting "this environment can't
run the spec" even when the account, the seed, and the real password were
all fine. Re-checked 2026-11-12: `apps/admin/e2e/support/auth.ts:13` now
reads `export const OPS_PASSWORD = process.env.UAT_SEED_PASSWORD;` — the
same variable the comment always described and the seed script
(`seed-uat-logistics.ts:258`, which reads `UAT_SEED_PASSWORD` with its own
hardcoded fallback if unset — value not repeated here, same rule as the
rest of this document) actually sets it from. Fixed by **PR #642**,
merged **2026-11-10T00:53:34Z** — a few hours *before* this document's own
first version merged (PR #665, 2026-11-10T05:51), so the finding was already
stale the moment it shipped. Recorded here as closed rather than deleted
outright, so a future reader who remembers the old finding can see it was
real, and is now fixed, rather than wondering which is true.

No other fixture in either registry disagreed with its seed script this
pass: every email, role grant, and password variable named above was
re-verified against the script that creates it on 2026-11-12, not assumed
from the previous pass or from a comment.

---

## Manually created accounts — real flows, not seed fixtures (local stack only)

**These are not reproducible — and tonight proved exactly how not-reproducible,
not just in theory.** Each one is created by hand, through the real
signup/invite page rather than a seed script, which is the opposite of the
reproducible-fixture rule at the top of this document. **2026-11-13: an
untracked embedded-Postgres data directory inside a git worktree was
destroyed by a `git stash -u` (MDF-737) and the stack was wiped and rebuilt
from zero.** Every seed-made account in the tables above — `uat-customer@`,
`uat-driver@`, the SUPER_ADMIN, all of it — came back automatically the
moment `seed.ts` and `seed-uat-logistics.ts` ran again. Every hand-made
terminal-company row did not: `TerminalCompanyProfile`, `TerminalCompanyMember`
and `TerminalCompanyInvite` were all counted at **zero** after the rebuild
(Dwight, counted directly, not inferred from the seed scripts' own
comments), and the entire MANAGER/OPERATOR/sender trio below had to be
re-created by hand, by Stanley, before any terminal row in the acceptance
matrix could be exercised again. **That is the practical meaning of "not a
reproducible fixture": a seed survives a rebuild, a hand-made account does
not, and this is the proof, not a hypothetical.** The accounts below are
the *current, post-rebuild* set.

Recorded here because the owner's standing instruction is to reuse an
existing test account wherever practical, and that is impossible if the
only record of one is a single agent's own memory or acceptance-matrix
file. **No password, token or invitation token appears below, for any
entry — not even a redacted placeholder that hints at a format.** Sourced
from `hive/agents/stanley-mwe4jkri/acceptance-matrix.md` (Updates 34, 41–42)
and Stanley's own direct report of the addresses (2026-11-13, not relayed
through anyone else's paraphrase), plus `tasks.json`; the two `*.local`
credential files on this host were not opened for this document and are
not the source of anything here.

**Two empty duplicate companies exist alongside the real one, and there is
no delete endpoint to remove them** (TERM-4 gap, Stanley's Update 34):
`MDF697 Stanley Co 1794535082566` is one of them. **The company actually
holding the three accounts below is `MDF697 Stanley Co 1794535105877`** —
if you look it up in the admin console and see more than one row with a
similar name, the duplicates are empty and not a sign these accounts moved.

| Account | Role | Purpose | Stack | Created by / when | Safe to reuse for |
| --- | --- | --- | --- | --- | --- |
| `stanley-manager-1794527832794@example.bz` | Terminal **MANAGER** | Terminal Workspace MANAGER-vs-OPERATOR permission checks (MDF-698) | **Local stack only** — company `MDF697 Stanley Co 1794535105877` (`isTest`), holds active membership at **both** `UATBC` (Belize City UAT Depot) and `UATBP` (Belmopan UAT Depot) | Re-created by Dwight through the real admin-console company-and-invite flow; accepted by Stanley through the real invite-accept flow, 2026-11-13 (post-rebuild). **Same address as the pre-wipe MANAGER** — the old `User` row was destroyed with the rest of the database, so re-registering this email created a fresh account; it is not a survivor. | Any Terminal Workspace check that needs an active MANAGER on an `isTest` terminal company holding both hubs. **Cannot** be used for a terminal-scope-enforcement test — see the single-hub account below for why. Do not assume it exists on a fresh database. |
| `stanley-operator-1794527832794@example.bz` | Terminal **OPERATOR** | Same purpose, OPERATOR side of the same role comparison | Same company, same both-hub membership, local stack only | Dwight invited, Stanley accepted, same flow and date. Same address as the pre-wipe OPERATOR, same re-registration note as the MANAGER above. | Any check that needs an active OPERATOR on the same `isTest` company, paired with the MANAGER above for a same-company role comparison. **Cannot** be used for a terminal-scope-enforcement test, for the same reason as the MANAGER. |
| `stanley-single-1794527832794@example.bz` | Terminal **OPERATOR**, single-hub | **The only account on this stack that can test terminal scope enforcement.** The two accounts above hold memberships at *both* hubs, so neither one can produce a genuine "acting outside my hub" case — there is no hub either of them is outside of. This account exists specifically to fill that gap. | **Local stack only** — same company, `isTest`, `UATBC` only (`locationCount: 1`, confirmed by `GET /api/terminal/me` listing only Belize City for this account) | Invited by Dwight through the real admin-console invite flow; accepted by Stanley through the real invite-accept flow, 2026-11-13 | Any terminal scope-enforcement check. Confirmed so far (Stanley, acceptance-matrix Updates 41–42): read-scope PASS — `GET /api/terminal/queue` as this account excludes a parcel at the other hub; write-scope PASS — `POST /api/terminal/legs/<id>/handoff` against a leg at `UATBP` returned 403 "You do not hold this terminal location." **Do not widen this account's memberships for convenience** — a second hub would destroy the one thing it is for. |

**Two stray, non-test carrier organizations exist in this stack and are NOT
usable test fixtures — do not reuse either, and do not mistake either for
a real carrier.** Both exist for the same underlying reason, confirmed at
`shipping-provider.service.ts:79-88`: `ShippingProviderProfile.isTest` is
read from the owning user exactly once, on the **first-ever save of that
user's provider profile** — `upsertProfile`'s `create` branch of a Prisma
upsert keyed on `userId`. **The trigger is the first save, not a formal
"submit application" step** — a user who merely saves a profile as a
draft, never submitting anything, stamps `isTest` at that moment, silently
and permanently; every later save of the same profile hits the upsert's
`update` branch, which never touches the flag again. There is **no repair
path and no delete endpoint** for an existing `ShippingProviderProfile`
once this has happened (the same TERM-4 gap as the two empty duplicate
terminal companies above) — unlike `VendorProfile`, which has an admin
`/test-mode` endpoint for exactly this, and unlike the sibling passenger
module (`PassengerProviderProfile`), which has its own equivalent at
`admin-passenger.controller.ts:71`. (The comment directly above the
`isTest`-derivation code claims "admin flips it thereafter, as before" —
checked, and no such admin endpoint exists anywhere in
`shipping-provider.service.ts` or any controller for this model; that
comment describes the passenger sibling's behavior, not this one's, and
is itself stale.)

1. `stanley-carrier-1794527832794@example.bz` — applied for SHIPPING_PROVIDER
   during the carrier-chain experiment (MDF-755/MDF-760) and Dwight approved
   it, deliberately, as SUPER_ADMIN. That applicant's own `User.isTest` was
   `false` when the profile was first saved, so the org is permanently
   `isTest: false`.
2. `uat-dispatch-vendor@bzemarketplace.com` — the seeded, load-bearing VENDOR
   fixture MDF-410's admin-dispatch console depends on (see the VENDOR row
   in the web-app fixtures table above). During the same experiment its
   `User.isTest` was deliberately flipped to `true` and then back to
   `false` (its correct, pre-experiment state, where it stays) to test
   whether the ordering rule held — but a provider profile, "UAT Simulation
   Carrier B (MDF-697)", had already been saved on it, so it too is
   permanently `isTest: false`. **Never use this account to test a carrier
   flow or flip its `User.isTest` for any reason** — it is load-bearing for
   MDF-410's unrelated dispatch fixture, which must keep measuring under
   its original, non-test state.

The ordering that *would* have worked, and is the actionable rule to carry
forward: flip the **applicant's** `User.isTest` to `true` *before* they
ever save a provider profile for the first time, via the existing
`POST /admin/users/test-flag` (`admin.controller.ts:140`, permission
`users.suspend`) — then the first save creates the org already
`isTest: true`. A third account, created specifically to get this right
(`stanley-carrier2-1794527832794@example.bz`, `User.isTest` flipped `true`
*before* any profile save), is in progress as of 2026-11-13 and may become
the actual reusable carrier fixture this section is missing — **not yet
recorded here; wait for it to be reported complete**, and when it is, keep
it clearly separate from the two artifacts above rather than letting a
reader conflate any of the three.

The practical effect of both artifacts, observed: each sits as a row in
`GET /admin/logistics/providers` that the Assign-carrier picker lists but
disables — "not a simulation carrier" — so neither can ever select onto a
simulation leg. **If you open that list and see an entry, it may well be
one of these, not evidence that a usable carrier exists to test with.**

**The sender role no longer has — or needs — a hand-made account.** The
pre-wipe sender, `stanley-sender-1794527832794@example.bz`, was destroyed in
the same wipe along with the terminal company and was **not** re-created.
In its place, Stanley set his own password on the already-seeded
`uat-customer@bzemarketplace.com` (via the real forgot-password/reset flow)
and is using that account as the sender for Terminal Workspace booking —
see the CUSTOMER row in the web-app fixtures table above for the account
itself. This is a strictly better outcome than the account it replaced:
`uat-customer@` is a reproducible seed fixture, so it survives the next
rebuild without anyone re-registering it by hand.

**Explicitly out of scope — never use for QA, under any circumstance:**
`edwardbroaster@bzemarketplace.com` (Edward Broaster) is a **real client**,
not a test account. The owner has been emphatic that Edward is the client,
not a tester for this floor to exercise. No future shift should create test
data on his account, book a test parcel to it, or otherwise treat it as
reusable fixture.

**Starting points already established elsewhere, not re-derived here:** the
seeded `SUPER_ADMIN` default is `admin@bzemarketplace.com`
(`packages/database/prisma/seed.ts:97`, same default read again at
`seed-uat-logistics.ts:369` and `seed-uat-roles.ts:252` — both current line
numbers, re-checked rather than copied from the dispatch that named earlier
ones) — see the seed-script table above for the full account. That one *is*
a reproducible fixture; it belongs in the main tables above, not this
section, and is listed here only to avoid a reader assuming it was missed.
