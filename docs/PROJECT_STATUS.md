# BML — project status

**Read this first.** It exists so a new session, on a new machine, can pick the
project up from the repository alone. It carries no secrets, no credentials and
no customer data — only what is true about the code and how it is run.

Last reviewed: 2026-09-07, against `main` at **`3c41e1e`** — **36 PRs**
(#20–#55) landed since the 2026-09-04 review at `111cd4b`. The largest
change: the passenger vertical grew a working, simulation-money-free product
surface on every side — rider booking (#47), operator, fleet and driver apps
(#40–#44), departures and the fare gate (#23, #32), admin oversight and
vetting (#28, #34) — see §1. Also landed: rehearsal/simulation isolation
fixes (#33, #35, #45), the verified-email provider-role gate (#52, #53),
self-service resend-verification (#29, #30), the admin wallet lock (#54,
§4), dispatch load fairness (#22), and deployment identity and drift
tooling (#48–#51, §2); production email delivery now works (§12). This
review also **corrected a claim the 2026-09-04 review got wrong**: the
zero-total booking 500 was already fixed on `main` at that review (#13),
while this document and the gap register still called it open — see §12.
Deployment state of any commit is a live value; check `/api/health` or run
`pnpm deploy:status`. What is still unverified is listed in §12.

**One distinction to hold onto before reading anything else — carrying a
correction this document owes its readers.** An earlier revision of this
paragraph claimed production's missing shipping network was entirely
"unconfigured operations, not missing code". **That was wrong for hub
pricing**: `courierFeeMinor` appeared nowhere in the hub schemas in
`packages/validation`, so the admin console's "Courier rate" field was
stripped from every request and the update 400'd — an operator who tried to
price a terminal **could not have succeeded**. That was a code defect,
unreachable through the product until PR #19 fixed it (which also made the
`isTest` practice network buildable through the console). The distinction
itself still holds and still matters: production has no *road* shipping
network configured. **Updated 2026-11-06, re-verified by unauthenticated
public read:** production now has two real terminals (`/api/shipping/hubs`
→ MZBE Belize City Municipal, SPR San Pedro Airstrip), but both are AIR-only
and `/api/shipping/modes` → `["AIR"]` — no LAND mode, no route, no courier
lane and no approved carrier exist for any road link. Entering a road link,
rates and a carrier is operations' work the code cannot do for them — see
§6, "Administrator setup — same-town door-to-door shipping" and "Cross-town
shipping — awaiting configuration", and §12, "Business configuration, not
defects". But "the configuration is missing" and "the configuration could
be entered" are separate claims, and this document now verifies the second
before asserting the first.

When this document and the code disagree, **the code wins** — and then this
document is wrong and should be fixed in the same change.

**Before changing anything, read [`../CLAUDE.md`](../CLAUDE.md)** — the
engineering rules and the invariants that must not regress. Scoped rules live in
[`apps/api/CLAUDE.md`](../apps/api/CLAUDE.md) and
[`packages/database/CLAUDE.md`](../packages/database/CLAUDE.md). How work gets
branched, verified, reviewed and integrated is
[`AGENT-WORKFLOW.md`](./AGENT-WORKFLOW.md). All twelve of the owner's
2026-09-28 rulings on logistics privacy, addresses and ETAs — most
importantly that a tracking link proves possession, not identity or
authorization — are [`OWNER-RULINGS.md`](./OWNER-RULINGS.md), each against
the card it answered (if any) and what it has settled since; check there
before treating one of those questions as unanswered. Where the production
UAT batch's twelve requirements actually stand, each against a named commit
or an honest "not built" — including the twelfth, which was never even
carded until this document found it missing — is
[`EDWARD-REQUIREMENTS.md`](./EDWARD-REQUIREMENTS.md).

Superseded status documents from earlier phases are archived in
[`history/`](./history/README.md). **Nothing in there is current** — in
particular `REMAINING_WORK.md` still describes marketplace, shipping, jobs, real
estate and marketing as not started, and all five have shipped.

---

## 1. What BML is

Belize Marketplace & Logistics: a multi-role commerce and logistics platform for
Belize. One account, many roles — a person can be a customer, a vendor and a
delivery driver at once, and switch between them.

Active business areas, in the order they matter right now. Below, some items
are tagged **on `main`** vs **in production** — read that split with caution.
It was written on the assumption that a CI gate held a merge back from
deploying; that assumption was **false**. Merging to `main` deploys the API to
production immediately (`railway.json` watches `apps/api` and every shared
package, and runs migrations as part of the deploy) — there is no held-back
gap to report a commit count for. Whether each surface (API, web, admin) is
actually at `main`'s current tip right now is **under review** (BMPL-298),
not asserted here. `pnpm deploy:status` is the live source; this note is not.

1. **Marketplace** — vendors, products, cart, checkout, orders. **On `main`,
   not yet in production**: a customer can cancel an order until the store
   starts preparing it, with a guard so a cancelled order cannot be
   resurrected by a later vendor write (`fa92b74`, `6059972`).
2. **Shipping & Delivery** — sending a parcel, possibly across several legs.
   Grew a self-service carrier/service-provider vertical (BMPL-137): a
   carrier's own organization and membership can run their transport legs
   without BMPL Admin access, scoped to what their organization actually
   operates. **In production** since `1f23e9a`:
   `ShippingProviderProfile`/`ShippingProviderMember`, org-scoped legs
   (`75ef500`), and the owner-demotion guard, lapsed-carrier booking
   re-check and member simulation boundary (`1f23e9a` itself). **On `main`,
   not yet in production**: courier-identity verification at handoff and
   pickup, where a correct code alone is no longer enough — the actor must
   also be the leg's live assigned courier (`6676d68`, `25044bd`); courier
   and vehicle identification shown to the customer (`a4fb20d`); a delivery
   driver's service-area coverage narrowed from a whole district to specific
   towns (`3950db0`); a private, sender/courier/staff-scoped pickup photo
   (`682b501`); the real multi-leg journey map with lettered stops,
   replacing a placeholder (`4eac6e8`, `c99a596`); route operating-day
   scheduling, now actually consulted by route planning and line-haul
   departure rather than merely configurable (`fcc3592`, `509d664`); and a
   multi-leg ETA on every tracking payload — customer, staff and the
   public/recipient link alike — derived only from configured data, never
   a guess, with `UNKNOWN` where nothing configured can anchor a leg
   (`f1bbfce`, Edward requirement 12 phase 1). This describes the contract
   on `main`, not the deployed API — see the note at the top of this
   section.
3. **Delivery driver** — the courier who actually moves it.
4. **Passenger Transportation** — moving people rather than parcels. Formally
   authorized by the product owner and now a working vertical end to end,
   **with no real money anywhere in it**. An earlier revision of this item
   said "no rider-facing product exists: no trip search, no booking, no
   fares, no passenger UI" — true at `111cd4b`, superseded since: riders
   discover what services run and where they stop, open a departure and
   read its stops in the operator's stored order, request seats, and follow
   and cancel their bookings (`/dashboard/passenger`, `/services`,
   `/departures/[id]`, My Bookings — #47, #63, #64); operators describe
   services, publish departures,
   staff them with consenting fleet drivers and approved vehicles, and
   confirm or decline bookings (#23, #32, #41, #42, #44 — confirmation is
   **manual only**, the delivery lesson); drivers run the trip (#40); admins
   oversee it at seat level under the `passengers.read`/`passengers.moderate`
   split (#28, #34). **Seats are held at confirmation, not at request**,
   under a row lock so the last seat cannot be oversold. **Fares are gated,
   never charged**: a booking is refused unless the route carries an
   operator-entered `baseFareMinor` (zero is not a price), a configured fare
   renders verbatim, and `fareQuotedMinor` stays null on every booking —
   nothing computes, quotes or charges an amount, because **per-seat versus
   per-booking is undecided commercial policy**
   (`apps/api/src/passenger/passenger-operations.service.ts`). Full
   walkthrough: [`PASSENGER-LIFECYCLE.md`](./PASSENGER-LIFECYCLE.md).

   **The rider journey is verified end to end** (2026-09-08, QA re-walk at
   `46ecc29` — BMPL-88, hive record `bmpl-rider-journey-2.md`; every rider
   endpoint's guard is pinned by
   `apps/api/test/passenger-rider-auth.integration.spec.ts`, so removing a
   guard fails a spec). bmpl-qa's summary, quoted verbatim because both
   halves matter and neither may be read without the other:

   > A signed-in customer can complete the entire rider journey today —
   > discover what services run and where they stop, open a departure and
   > read its stops in the operator's order, request seats on a priced
   > departure, follow the booking's status, and cancel it — the moment any
   > operator has configured a route with a fare and published a departure.
   > The capability is live in production now (API `1c425bd`, measured);
   > the configuration is zero (no operator, route or fare exists), so
   > today the journey ends, correctly and honestly, at an empty services
   > list.

   **Capability and configuration are different claims — do not blur
   them.** Nobody is riding today, because no service exists to ride;
   operator onboarding is with the owner (BMPL-86). And nothing about that
   is a defect: the empty services list is the system answering truthfully.
5. **Wallet & payments** — a ledger, escrow and settlement behind all of it.

Also present, and **not** the current focus: Belize Connect (jobs), real estate,
marketing/promotions.

**Passenger transportation is an active, authorized vertical.** Earlier versions
of this document said it was out of scope; the product owner has since
authorized it, and those versions are superseded. What has **not** changed:

- No real-money passenger payments — no fare is charged, no commission is
  taken, no cancellation fee is collected. (`WALLET_MONEY_MOVEMENT_ENABLED`
  exists in `packages/shared/src/wallet.ts`, hard-set to `false`, and remains
  a dead export today — zero consumers anywhere in `apps/`, MDF-1155 — not a
  global money switch anyone leaves untouched. The gate actually in force is
  `FinancialActivationService.assertRealMoneyAllowed`, called by
  `WalletService.postTransaction` for every non-simulation posting — see
  §10's `FINANCIAL_REAL_MONEY_ACTIVATION` row below for the mechanics — and
  no real-money rail exists behind it.)
- No invented fare formulas, rates or commercial policy. Pricing is an
  unresolved product-owner decision; a plausible fare here becomes a real charge
  to a real person.
- No invented Belize operators, routes, schedules or geography — the same
  no-fabrication rule that governs logistics (§9) applies identically.
- `PASSENGER_DRIVER` / `PASSENGER_PROVIDER` already exist as role codes, and the
  existing role-application, approval and admin machinery is reused, not
  replaced. See [`../CLAUDE.md`](../CLAUDE.md) §8.

---

## 2. Architecture

pnpm + Turborepo monorepo. Node 22–24, pnpm 9.

| Path | What it is |
| --- | --- |
| `apps/api` | NestJS API. The only thing that talks to the database. |
| `apps/web` | Next.js 14 customer + vendor + driver app. |
| `apps/admin` | Next.js admin console. |
| `apps/mobile` | Expo 51 / expo-router app. Same `/auth` as web, SecureStore bearer tokens, an expired session sends the person to sign-in from any screen, forgot-password and resend-verification requests from sign-in with the emailed link opening and completing in the app, and the API stays the only authority (the app holds no business rules of its own; shared rules come from `@bmpl/shared` and `@bmpl/validation`). Tabs follow the approved roles a person holds: **Shop** (browse, cart, wallet checkout with an idempotency key, orders and delivery tracking), **Driver** (go online/offline, see why no work is offered when ineligible, shipment legs by Offered/Assigned/Active/Completed, run a leg: accept, pickup with code, start trip, arrived, handover with code, report issue, pass on), **Belize Connect** (job search and detail, apply with questions, applications, seeker profile, kinds of work), **Real Estate** (browse and search, property detail in the listing's own currency, inquiries with the lister's replies, viewing requests with cancel, saved properties, saved searches with in-app alerts, report a listing, recently viewed). From Home, for every role: an in-app notification centre (filter by category or unread, dismiss) and conversations about orders and deliveries (list and thread). Not on the phone: marketplace deliveries, claiming unclaimed jobs and the pickup photo (driver, web-only); owner, agent, vendor, employer and admin tools. **Verified in jsdom component tests and unit tests only; rendering has not been verified on a device or emulator (none on the build machine).** Leg action rules live in `@bmpl/shared` `driver-leg-actions`. |
| `packages/database` | Prisma schema, migrations, seed. |
| `packages/shared` | Framework-free domain logic. **The route planner lives here.** |
| `packages/validation` | Zod schemas shared by API and browser. |
| `packages/authentication`, `packages/authorization` | Sessions, roles, permissions. |
| `packages/wallet` | Ledger primitives. |
| `packages/notifications`, `packages/ui` | Supporting. |

**Where a rule belongs.** Anything both the browser and the server must agree
about goes in `packages/validation` or `packages/shared`, and is imported by
both. A rule stated twice is a rule that will eventually disagree with itself —
several of the defects fixed in this repo were exactly that.

### Deployment

| Service | Where | How |
| --- | --- | --- |
| API | Railway | Docker, `railway.json`. `preDeployCommand` runs `prisma migrate deploy`. Health at `/api/health`. |
| Web | Vercel | `apps/web/vercel.json`. |
| Admin | Vercel | `apps/admin/vercel.json`. |

Every service reports the commit it is serving, so a deploy can be confirmed
rather than assumed:

```
curl -s https://www.bzemarketplace.com/api/health
# {"status":"ok","commit":"a2bab27", ...}
curl -s https://www.bzemarketplace.com/api/health/ready
# {"status":"ready","checks":{"database":true,"redis":true,"storage":"ok"}}

# Web and Admin carry it as a header, from VERCEL_GIT_COMMIT_SHA.
curl -sI https://www.bzemarketplace.com/ | grep -i x-bmpl-commit
curl -sI https://bmpl-admin.vercel.app/ | grep -i x-bmpl-commit
# X-Bmpl-Commit: a2bab27e703c

# Web and Admin also answer it as JSON, shaped like the API's health endpoint.
# commit is null when the build has no commit identity — unknown, not "dev".
curl -s https://www.bzemarketplace.com/health
curl -s https://bmpl-admin.vercel.app/health
# {"status":"ok","commit":"a2bab27"}
```

`/api/health/live` does not exist — do not look for it.

**`pnpm deploy:status`** (`scripts/deploy-status.mjs`, #48, extended by
BMPL-316) compares the commit EACH of the API, web and admin origins reports
against `origin/main` read live from the remote and answers **CURRENT /
NOTHING_TO_DELIVER / BEHIND / UNKNOWN / DIVERGED** with distinct exit codes
(the API's alone — web/admin are always reported, never scored), both
commits named. Web and admin were an opt-in flag until BMPL-316; they are
checked by default now, because the opt-in was itself how two customer-facing
apps went unwatched. Each service is scoped to what actually rebuilds it — API:
railway.json watchPatterns (#51); web/admin: `turbo query affected` against
that app's own package, the identical query each app's `vercel.json`
`ignoreCommand` runs — so a merge outside that app's dependency graph does
not read as BEHIND for a deployment its own platform rightly did not rebuild;
unreachable is UNKNOWN, never BEHIND.

CI (`.github/workflows/ci.yml`): build + typecheck + `pnpm test:unit`, then
integration tests against real Postgres/Redis/MinIO. `format:check` and `lint`
are **informational** and currently fail repo-wide; do not treat that as a
regression, and do not run `format:write` as a side effect of unrelated work
(it rewrites ~490 files).

---

## 3. Invariants — do not regress these

These were each a real defect once. Each has tests.

**A requester never fulfils their own delivery.** Matched on underlying **user
id**, not active role. The same person may be both customer and driver; they
must not be sent their own job. Covers automatic dispatch, the available-jobs
feed, direct lookup, direct accept, admin assignment and reassignment, for both
marketplace deliveries and shipping courier legs.
→ `apps/api/test/self-delivery.integration.spec.ts`, `self-courier.integration.spec.ts`

**No balance is ever written directly.** Every movement is a balanced
double-entry transaction through the wallet service. Balances are derived.

**Test money stays test money.** `isTest` is derived from the account or the
escrow, never taken from a request. It propagates through payment → escrow →
vendor settlement → driver earning → platform fee, and analytics exclude it.
→ `apps/api/test/settlement.integration.spec.ts`, `wallet-authorization.integration.spec.ts`

**A delivery address is written down OR pinned — either alone is complete.**
The town and district are required in their own right, because they price the
delivery and match the driver. See §5.

**A hub is optional.** Shipping does not require a terminal. See §6.

**The planner never guesses geography.** Towns it has not been told about do not
become "local". A road courier is only planned where a configured lane, or the
same town, says one can make the trip.

**Simulation network data is isolated.** Hubs, routes and courier lanes carry
`isTest`; a real customer is never routed over a test node and vice versa.

---

## 4. Wallet

Ledger-backed, double-entry, with system/clearing accounts, escrow, holds,
authorization, settlement and full transaction history. Concurrency is handled
with row locks plus unique transaction references; idempotency keys guard
checkout.

### Admin wallet lock — a fraud/security lever that moves no money

`WalletAccountStatus.LOCKED` existed since the wallet shipped and the
movement paths always refused a non-ACTIVE wallet, but nothing could set the
status; #54 (`a1ad211`) added the lever, on the owner's approval. An
administrator holding the new **`wallet.lock`** permission — deliberately
unbundled, held only by SUPER_ADMIN, the `wallet.credit_test` precedent —
can lock and unlock a **user** wallet by user id; system, clearing and
escrow accounts are out of reach. The lever moves no money, ever: no ledger
entry, no hold, no amount read or written. Locking removes the wallet's
permission to *originate* new movement — spend authorization refuses (the
order fails cleanly, holds released, nothing escrows) and every credit path
refuses (admin test credit, self-service UAT funding) — while money already
authorized keeps moving on its existing rails, unchanged. Both directions
demand a reason and write one `WALLET_ACCOUNT_STATUS_CHANGED` audit row
naming actor, subject, direction and reason; a double lock refuses rather
than writing a second, misleading record. `SUSPENDED` is a different state
with **undefined semantics** — the lever refuses to enter or leave it, and
what it should mean is an unmade product decision, not a gap to fill.

### Temporary self-service UAT funding — **must be off before launch**

Already built and shipped (`fdf3e82`). Do not build a second mechanism.

- Endpoints: `GET /api/wallet/test-funding` (status), `POST /api/wallet/test-fund`.
- The client sends **nothing** — no user, no wallet, no amount. All three come
  from the session and server configuration.
- Cap is **cumulative**: BZ$250.00 once per account. Spending it does not earn
  another. A second attempt is a 409, not a top-up.
- Ledger-backed, `isTest`, audited as `WALLET_SELF_SERVICE_TEST_FUNDING_GRANTED`,
  excluded from real reporting, and there is no withdrawal path in the product
  at all.
- Kill switch `ENABLE_SELF_SERVICE_TEST_FUNDING`, **default off**, off when
  absent, and deliberately not keyed on `NODE_ENV` (UAT runs on the live stack).
  Optional `SELF_SERVICE_TEST_FUNDING_EXPIRES_AT` disarms it on a date.
- → `apps/api/test/self-service-funding.integration.spec.ts`

Administrative UAT credits are a **separate** mechanism with a separate audit
action, and do not consume anyone's self-service allowance.

**It is currently ON in production** (checked 2026-09-03). That is correct for
UAT and wrong for launch.

**Before commercial launch:** unset `ENABLE_SELF_SERVICE_TEST_FUNDING` on the
API service and redeploy. Nothing else has to be remembered — the flag is off
when absent, so removing it is enough, and no code has to be deleted.

---

## 5. Addresses

One model, one component, one rule, used by marketplace checkout and shipment
booking alike.

The customer picks **how** they give the address:

| Method | Asks for | Does not ask for |
| --- | --- | --- |
| Drop a pin | town, district, map pin | any street line |
| Type the address | street, town, district (+ geocoded pin) | — |
| Saved address | pick one; fields and pin are copied in | — |

**A pin is a complete answer.** In Belize it is frequently the better half of
the address — "behind the old bridge" is a real address and a useless navigation
target. Requiring a typed street as well is what made "drop a pin" pointless.

**The town and the district are always required**, pin or no pin. They are not
location detail: they price the delivery, match the driver, and tell the shipment
planner whether one courier can make the trip. A pin is never allowed to imply
them, because a mis-dropped pin would then silently re-price the order.

Where it lives:

- `packages/validation/src/common.ts` — `isLocatable()`, the one rule.
- `packages/validation/src/marketplace.ts` — `orderAddressSchema`.
- `packages/validation/src/shipping.ts` — `createShipmentSchema`.
- `apps/web/lib/address.ts` — `addressGap()` (says what is missing, in the
  customer's words) and `switchMethod()` (changing method leaves no stale
  answer behind). Unit-tested without a browser.
- `apps/web/components/address/AddressField.tsx` — the shared form.
- `packages/shared/src/geo.ts` — `addressLines()` for rendering an address that
  may have no street line, and `UNLOCATABLE_ADDRESS_MESSAGE`.

`order_addresses.addressLine1` is **nullable**; `city` is not.

---

## 6. Shipping & routing

### A hub is a node, not a requirement

A journey is: origin → *optional* courier → *optional* terminal → *optional*
transport leg(s) → *optional* terminal → *optional* courier → destination. All
of these are valid:

```
Sender → Courier → Recipient
Sender → Transport → Recipient collects at the terminal
Sender → Courier → Transport → Recipient collects
Sender → Transport → Courier → Recipient
Sender → Courier → Transport → Courier → Recipient
```

Service types (`DOOR_TO_DOOR`, `DOOR_TO_HUB`, `HUB_TO_DOOR`, `HUB_TO_HUB`) say
**which ends BML is responsible for**, not whether a terminal is involved.
`DOOR_TO_DOOR` supports a completely direct courier run with no terminal at all.

"Recipient meets the transport" is `DOOR_TO_HUB` / `HUB_TO_HUB` plus the
`AWAITING_COLLECTION` status and the collect endpoint — it is supported today,
and a last-mile courier is genuinely optional.

### How the planner decides (`packages/shared/src/route-planner.ts`)

Pure, deterministic, no place names in the file. In order:

1. **Same town, door to door** → one `DIRECT` courier leg. No terminal.
2. **A configured `CourierLane` connects the two towns** → one `DIRECT` leg,
   priced and timed from the lane's own row. Lanes are read in both directions.
3. Otherwise each door attaches to a hub in its own town (falling back to its
   district), and the cheapest chain of configured routes is found between them.
4. No chain → refused, with an explanation a customer can act on. **It never
   invents transport.**

Districts are never used to imply a road. Belize City and San Pedro share the
Belize District and one of them is on an island; the planner learns which towns
share a road from `CourierLane` rows, entered by operations at
`/dashboard/logistics/courier-lanes` in the admin console.

**Belize City → Ladyville** is exactly the case lanes exist for. Configure a lane
and it plans as one direct courier (Option A). Configure hubs and a route instead
and it plans as first-mile → line-haul → last-mile (Options B/C). The available
**service**, not the geography, decides the workflow.

### Transport modes

`LAND`, `AIR`, `SEA`. `/api/shipping/modes` is derived from **active configured
routes**, so the UI never offers a mode nothing runs. "Best available" picks the
cheapest chain that can actually make the trip.

### Not yet modelled

There is no scheduled-departure calendar and **no live vehicle tracking** for
buses, boats or aircraft, because no data source exists. `scheduleNote` is a
label operations write, and the leg state machine
(`PENDING → READY → IN_PROGRESS → COMPLETED`, plus `EXCEPTION`) can carry
departed/arrived/ready-for-collection without a rewrite when a real integration
arrives. **Do not claim live tracking.**

### Administrator setup — same-town door-to-door shipping

Added 2026-11-06 (MDF-560), source-verified, not derived. Two configuration
items, both with an admin screen that already exists — no code, schema or
API change needed:

1. **Local courier rate.** `/dashboard/ops` → "Local courier pricing" card →
   the **"Production rate (BZ$)"** field. `PATCH /admin/ops/settings` with
   `localCourierFeeMinor`, typed as decimal BZ$, stored as integer BZD-cent
   minor units. Requires `ops.manage`. **When unset, the page says so in
   words**, directly under the field: "Currently unset — local journeys are
   quoted as 'price not configured'." A same-town journey cannot be priced
   until this is a nonzero value. The rate itself is the owner's decision —
   this document names the field, not a number.

   **The trap on the same card:** immediately next to it sits a second
   field, **"Simulation rate (BZ$)"** (`localCourierFeeTestMinor`), same
   endpoint, same screen. It prices *test-account bookings only* and is
   never charged to a real customer. Setting the simulation rate instead of
   the production rate leaves every real customer's local journey
   unpriceable, while looking — at a glance — like the job is done.

2. **One approved driver who has declared coverage for the district.** This
   is the one item no admin screen can create, and it is two separate
   actions by two separate people:
   - **Admin approves the role.** A `DELIVERY_DRIVER` role application is
     reviewed and approved at `/dashboard/applications` — the same staff
     review screen every role application goes through.
   - **Only the driver declares where they serve.** After approval, the
     driver — never an admin — adds a district on their own `Service Areas`
     screen (`/dashboard/driver/service-areas`). There is no admin write
     path for this: the admin-side driver API (`GET /admin/drivers`,
     `GET /admin/drivers/:id`, `PATCH /admin/drivers/:id/test-mode`, plus the
     vehicle-approval endpoints) only ever *reads* a driver's declared
     service areas — there is no endpoint to set one. An admin who needs
     coverage in a district can approve an applicant and ask them to declare
     it; an admin cannot declare it on their behalf.

   District matching is exact-code equality against six fixed values
   (`BELIZE`, `CAYO`, `COROZAL`, `ORANGE_WALK`, `STANN_CREEK`, `TOLEDO`) — a
   plain code match, not geometry or free text, so there is no near-miss or
   spelling risk. The only way this item goes unmet is the ordinary one: no
   approved driver has declared that district yet.

Nothing else is required for same-town: no terminal, no planner route, no
courier lane, no carrier account. (A funded customer wallet is also required
before a booking completes, but that is the customer's own wallet, not an
administrator setup step.)

### Cross-town shipping — awaiting configuration

Added 2026-11-06 (MDF-560). **Status: neither broken nor done — correct and
awaiting business configuration.** The code path is proven working end to
end on simulation data: a real three-leg door-to-door journey (first-mile
courier → line-haul → last-mile courier) was quoted, booked to a real
reference, and confirmed visible with full per-leg detail on both the
customer shipment page and the admin logistics board — booking, multi-leg
admin rendering and per-leg status all work as built.

It is unavailable in production for one reason: **production has no road
network.** Re-verified by unauthenticated public read, 2026-11-06T00:18:01Z:
`/api/shipping/hubs` lists exactly two terminals, both AIR-only (MZBE Belize
City Municipal, SPR San Pedro Airstrip); `/api/shipping/modes` returns
`["AIR"]` only. There is no LAND mode and no approved carrier for a road
link anywhere in production today.

Three additional items are needed, beyond the two same-town items above,
before a cross-town journey can be both booked and actually moved:

1. **A road link between the two towns — one of two paths; pick one per
   link, not both.**
   - *Path A — terminals plus a route.* A terminal in each town at
     `/dashboard/logistics/hubs` (`POST /admin/logistics/hubs`), each with
     its own courier fee; then a planner route between them at
     `/dashboard/logistics/routes` (`POST /admin/logistics/routes`).
     **Zero terminals and zero routes render as an empty list with no
     message at all** on these two screens — on those, emptiness itself is
     the signal, not a sentence.
   - *Path B — a single courier lane, no terminal at all.*
     `/dashboard/logistics/courier-lanes`: from-district/from-town,
     to-district/to-town, a rate, and an unchecked "Simulation lane" box
     (leave unchecked for a real lane). Substantially less setup than
     Path A — one form, nothing else to create. A lane saved with no rate is
     accepted and listed but will not be quoted until a rate is added; zero
     lanes configured shows "No courier lanes configured."
2. **An approved driver covering the far-end district too**, not only the
   origin's. The coverage requirement above applies separately to every
   leg's district — a cross-town journey has an origin district and a
   destination district, each needing its own approved,
   coverage-declaring driver. The same two-actor split applies: admin
   approves the role, only the driver declares the district.
3. **An approved carrier to run the road link itself** — a *fulfilment*
   dependency, not a *booking* one. A line-haul leg is created `pending`,
   with no operator, and the journey can still book to a real reference
   before any carrier is assigned; it cannot move until one is. A
   `SHIPPING_PROVIDER` organization applies and is approved at
   `/dashboard/logistics/providers` (`POST
   /admin/logistics/providers/:id/approve`); only after approval does it
   appear in the "Assign Carrier" control on that leg's own detail page.
   **Zero approved carriers shows "No carriers yet — a carrier appears here
   once a SHIPPING_PROVIDER application is approved."** An admin screen that
   invented a carrier — like one that invented a driver — would be
   fabricating a qualification; no such form exists, and none is proposed
   here.

A production journey booked before item 3 is satisfied must be read as
**awaiting fulfilment**, not stalled or broken: the admin logistics board
marks an unassigned road leg with its own "No carrier assigned" warning,
distinct from an ordinary queued leg (PR #582).

### Terminal operator companies and the handoff reversal (TERM-3/4/5, 2026-11-08)

Three merges today (`a80adf43` backend, `ef88a565` admin console, `a1d73791`
handoff reversal) added a domain with no prose anywhere before now.

**A `TerminalCompanyProfile` is not a `LogisticsHub`.** A hub (above) is the
*physical* terminal a route or a courier fee is configured against. A terminal
company is the *organization* staffing one — distinct membership, distinct
authorization, distinct admin pages. The admin nav carries both, deliberately
named apart: **"Terminals"** opens `/dashboard/logistics/hubs`
(`apps/admin/app/dashboard/logistics/page.tsx:178-179`, the physical-hub
console already described above); **"Terminal companies"** opens
`/dashboard/logistics/terminal-companies` (`page.tsx:181-182`), a company
directory with its own list and detail pages
(`apps/admin/app/dashboard/logistics/terminal-companies/page.tsx`,
`.../terminal-companies/[id]/page.tsx`).

A company has members (`MANAGER`|`OPERATOR`) and locations (which hubs it is
authorized to work) — two separate axes
(`apps/api/src/terminal/terminal.service.ts:20-44`, class doc comment). **No
membership implies any location by default, not even `MANAGER`.** A location
grant is set per invite
(`inviteTerminalCompanyMemberSchema.locationIds.min(1)`,
`packages/validation/src/terminal.ts:35`) and re-checked at every read against
the location's own `isActive` flag, never cached from grant time
(`terminal.service.ts:362-371` `assertStaffLocationAccess`, `:386-390`
`myWorkspace`) — a location deactivated a moment ago stops authorizing
immediately, with no cleanup pass needed.

8 admin endpoints exist (`AdminTerminalController`,
`apps/api/src/terminal/terminal.controller.ts:24-83`): create/list/get a
company, add/remove a location, invite/revoke a member, end a membership.
Invites are single-use, hashed at rest (`issueToken` at creation,
`terminal.service.ts:178`; `hashToken` to look one up at acceptance, `:234`
— the same primitives password-reset and email-verification tokens already
use, per the raw token never being logged or persisted, `:190-192`), with a
7-day expiry
(`INVITE_TTL_MS`, `terminal.service.ts:18`). Acceptance is public and
unauthenticated (`TerminalInviteController`, `terminal.controller.ts:151-161`)
and either creates a new account or re-activates an ended membership on an
existing one, by email (`terminal.service.ts:233-327`); the new account's
`isTest` is derived from the inviting company, never from the invitee
(`:269`).

**The handoff reversal is the conceptually hard part.** Before today, staff
revealed a `FIRST_MILE` leg's handoff code and told the assigned courier
verbally, then the courier submitted it back — a circular "proof" that passed
whoever staff told, correct courier or not
(`shipment.service.ts:4543-4546`, doc comment on `revealHandoffPin`). The fix
reverses who reveals and who submits: the courier now self-reveals their own
code (`ShipmentService.revealCourierCode`, `shipment.service.ts:4640`, exposed
to the driver app as `GET /driver/shipping-jobs/:id/code` via
`ShipmentDriverService.revealOwnCode`,
`shipment-driver.service.ts:513`/`driver-shipping.controller.ts:60-64`) and
*presents* it verbally; staff *submit* it, never having learned it
independently (`ShipmentService.completeLeg`'s new optional
`presentedCourierUserId`, `shipment.service.ts:2057-2063`, and the new
`staffReleaseToCourier`, `:4747-4788`, for a `LAST_MILE` hub pickup that
`confirmPickup` never verified at all before this card).

**Two different secrets, and a trap worth stating explicitly:** a courier MAY
receive their OWN terminal handoff code — that is the entire point of
`revealCourierCode`. The RECIPIENT's own delivery code must NEVER reach a
driver. **The same `handoffPin` column holds both, depending on the leg:** the
courier's own presented code on a `FIRST_MILE` leg, the recipient's delivery
code on a `LAST_MILE`/`DIRECT` leg — the leg's `kind` decides whose secret it
is, never the column name
(`revealCourierCode`'s own kind-gate, `shipment.service.ts:4673-4686`, refuses
every leg kind except `FIRST_MILE`/`LAST_MILE`, by construction never reaching
a `LAST_MILE`/`DIRECT` `handoffPin` or a `FIRST_MILE`/`DIRECT` `pickupPin` —
see the method's own doc comment, `:4632-4638`, for the full reasoning).
`verifyLegPinOrThrow`'s new `presentedCourierUserId` parameter is what makes a
staff submission mean something: it checks the *presented* identity against
the leg's live `assignedDriverProfileId`, not the submitting staff member's
own identity (`shipment.service.ts:2189-2200`, doc comment; `:2258-2262`, the
check itself).

Both staff-submit actions are reachable two ways: BML's own ops staff, via the
existing `logistics.operate` routes (`POST admin/logistics/legs/:id/handoff`
and `.../release-to-courier`, `apps/api/src/shipping/shipping.controller.ts:788-811`,
unrestricted by location), and a terminal company's own staff, via new
location-scoped routes (`POST terminal/legs/:id/handoff` and
`/release-to-courier`, `apps/api/src/terminal/terminal.controller.ts:117-143`)
gated by `TerminalService.assertStaffLocationAccess` against the specific hub
the leg's handoff/pickup actually happens at — a company's own staff member
authorized for one of their locations can never submit for a different one,
even within their own company.

**Gaps, stated as gaps, not papered over:**

- **No edit-company and no delete-company endpoint.** A mistyped company name
  is uncorrectable through the product today — there is no `PATCH`/`DELETE`
  on `TerminalCompanyProfile`
  (`apps/admin/.../terminal-companies/[id]/page.tsx:205`, the console's own
  note: "there is no update endpoint for this on the current backend").
- **No admin reactivate and no per-member location change.** Ending a
  membership and sending a fresh invite to the same email does both — the
  invite's own acceptance path reactivates an `ENDED` row and resets its
  locations to whatever the new invite grants
  (`terminal.service.ts:290-314`) — but there is no direct action for either.
  The console states the working path explicitly rather than offering a dead
  control: an `ACTIVE` member's row reads "To change \[name\]'s locations or
  role, end this membership and send a new invite"
  (`[id]/page.tsx:473`), an `ENDED` member's row reads "there is no direct
  reactivate action yet — sending a new invite \[...\] restores the
  membership" (`[id]/page.tsx:478-479`).
- **The `FIRST_MILE` staff reveal is still open on `main`.** The secure path
  (courier self-reveal, staff presented-identity submit) exists, but nothing
  forces its use yet: `revealHandoffPin` still permits staff to reveal a
  `FIRST_MILE` code directly, exactly as before this change
  (`shipment.service.ts:4581`, `leg.kind !== 'FIRST_MILE' && leg.kind !==
  'LINE_HAUL'` — the refusal, not a narrowing to `LINE_HAUL`-only). This is
  deliberate, not an oversight: narrowing it would break a live staff screen
  that still calls it for `FIRST_MILE`
  (`apps/admin/app/dashboard/logistics/handoff-desk/page.tsx:226`,
  `r.kind === 'FIRST_MILE' || r.kind === 'LINE_HAUL'`) with no replacement
  path yet. The narrowing ships on its own branch (TERM-5-UI), merged
  atomically with that screen's replacement — see the doc comment at
  `shipment.service.ts:4535-4557` for the full reasoning. Until that merges,
  the original leak this card exists to close — staff revealing a `FIRST_MILE`
  code and relaying it verbally — remains structurally possible for that one
  leg kind, even though the correct path now also exists alongside it.

---

## 7. Marketplace delivery vs shipping

Related, deliberately distinct.

- **Marketplace delivery**: the customer bought goods. Vendor → courier →
  customer, priced by the vendor's own delivery settings and zones. It does not
  go through the multimodal planner.
- **Shipping**: the customer is sending a parcel. May involve couriers,
  carriers, terminals, recipient pickup, or combinations.

Do not force marketplace purchases through the shipment planner.

---

## 8. Terminology

The product says **Driver** / **Delivery driver** / **Courier**. "Runman" is
business shorthand heard in conversation, **not** current product terminology —
do not rename anything to it without an explicit decision. The concept is the
local first/last/direct courier.

The abbreviation is **BML**, never BMPL, in anything a person reads. Enforced by
`packages/shared/src/brand-copy.test.ts`. Identifiers and persisted enum values
(`BMPL_HUB`, package names `@bmpl/*`) are exempt — renaming those renames data.

---

## 9. Simulation vs real data

| Never fabricate | Use instead |
| --- | --- |
| Production terminals, carriers, routes, schedules, commercial rates | `isTest` rows, clearly marked, configured through the admin console — or, for a carrier's own routes and schedules, through their org-scoped self-service surface (§1, BMPL-137/186) |
| Driver accounts | Onboard a real driver, or use a designated test account — see [`docs/TEST-ACCOUNTS.md`](TEST-ACCOUNTS.md) for every reusable role fixture and what seeds it |
| Wallet balances | The ledger, via the self-service or admin test-credit path |

`isTest` exists on users, vendors, drivers, orders, shipments, hubs, routes,
courier lanes and wallet transactions, and the two sides never mix: a real
customer is not routed over a test node, and a test parcel is never offered to a
real driver.

Distinguish carefully when reporting:

- Eligible driver online but dispatch never offers → **engineering defect**.
- No driver onboarded → **business dependency**.
- No water-taxi route configured → **business configuration**.
- Planner cannot represent a bus leg → **engineering gap**.

---

## 10. Configuration that changes behaviour

Read the live value; do not assume.

| Setting | Where | Notes |
| --- | --- | --- |
| `dispatchAutomatic` | `platform_settings` row, admin → Dispatch | Shipped **off** by migration `20261009120000_dispatch_default_off`. Whether it is on today must be read from the live row, not assumed. |
| `localCourierFeeMinor` / `localCourierFeeTestMinor` / `localCourierMinutes` | `platform_settings` | Prices a same-town direct courier run. 0 means "unset" and the quote says so rather than shipping free. |
| `LogisticsHub.courierFeeMinor` | per hub | Prices a door leg at that terminal. 0 = unset, flagged in the quote. |
| `CourierLane.priceMinor` | per lane | Prices a direct inter-town run. 0 = unset, flagged in the quote. |
| `ENABLE_SELF_SERVICE_TEST_FUNDING` | API env | Default off. See §4. |
| `FINANCIAL_REAL_MONEY_ACTIVATION` | API env | Default `disabled`. Second key of the real-money gate in `WalletService.postTransaction`; the first is the `FinancialActivation` row (default off, no API can set it on). Simulation (`isTest`) postings are not governed. Admin status: `GET /api/admin/wallet/financial-activation`. |

---

## 11. Milestone record — PR #1, merged and deployed 2026-09-03

A dated record of the address/lanes/funding milestone's ship and its
verification; work merged since is summarized in this document's header.

PR [#1](https://github.com/louve-rg/bmpl/pull/1), merged as **`a2bab27`**.

| | |
| --- | --- |
| Merge commit | `a2bab27` |
| API (Railway) | `a2bab27` · ready · database, redis, storage all ok |
| Web (Vercel) | `a2bab27e703c` |
| Admin (Vercel) | `a2bab27e703c` |
| CI on the PR | green — build/typecheck/unit, integration, secret scan |
| CI on `main` after merge | green |

### What shipped

1. **Marketplace address-method parity.** Checkout uses the shared
   `AddressField` — drop a pin / type the address / use a saved one. A pin with
   no street line is now accepted by the browser, the API schema and the
   database. This is Edward's report.
2. **Shipping pin-only booking.** The form had accepted a pin and the booking
   schema had then demanded a typed address. One rule both sides now, with the
   town required at every door end.
3. **`CourierLane`.** Operations can state that two towns are connected by road,
   which is what Belize City ↔ Ladyville needed. **The table is deployed and
   empty**, so routing is unchanged until a lane is entered.
4. **Recipient-meets-transport and optional last mile** — already supported, no
   model change made.
5. **Self-service BZ$250 UAT funding** — verified, not rebuilt; its kill switch
   is now documented in `.env.example`.

### Migrations, applied

Railway runs `prisma migrate deploy` as `preDeployCommand`, so the container
only takes traffic if both applied. It did, and readiness reports
`database: true`.

- `20261102090000_pin_only_delivery_address` — `DROP NOT NULL` on
  `order_addresses.addressLine1`. Loosening only; every existing row keeps its
  value, and the town stays `NOT NULL`.
- `20261102093000_courier_lanes` — an empty `courier_lanes` table with no
  foreign key to anything existing, plus two `AuditAction` values added with
  `IF NOT EXISTS`.

Corroborated from outside: `/api/admin/logistics/courier-lanes` answered `404`
before the deploy and `401` after, so the new route is live; and the same
migrations were applied by CI against real Postgres before the merge.

### Test evidence

- **691 integration tests across 55 spec files**, green — the first time they
  had ever run. Includes `orders` (18 → 20 tests, the two new pin-only checkout
  cases) and `shipping` (56 → 70, pin-only booking, courier-lane routing in both
  directions, lane pricing, and refusal of reversed and re-cased duplicates).
- **442 unit tests**, green. Typecheck 19/19. All builds.
- **Self-delivery regression green in CI**: `self-delivery` (6) and
  `self-courier` (5). `apps/api/src/dispatch` and both specs are byte-identical
  to the pre-merge `main`, so the invariant is unregressed by construction.
- **Money paths green in CI**: `shipment-payments` (16), `wallet-authorization`
  (11), `wallet-activation` (37), `settlement` (9), `self-service-funding` (10).

## 12. Known gaps and what still needs a person

### Five end-to-end journeys are now proven — on a local stack, not production

Marketplace purchase-to-delivery, a three-leg shipping route with hub
handoffs, passenger request-and-confirm transport, the failure/deviation
paths for each, and the one real gap found along the way (a working
order-cancel endpoint with no UI) are all written up in
[`END-TO-END-JOURNEYS.md`](./END-TO-END-JOURNEYS.md), sourced from an
agent's local walkthroughs. **Behaviour-verified on a local stack, not
production-verified** — see that document for the distinction and for what
it does not claim.

### The one thing blocking sign-off

**Deployed browser and mobile QA of marketplace checkout has not been done.**
Everything about the fix is proven in CI against real Postgres, and it is live
on production — but nobody has yet opened it in a phone browser and watched the
pin drop. Edward reported the bug from a phone, so that is the test that
settles it. A real-browser Playwright harness exists now (`apps/web/e2e`) but
is deliberately never pointed at deployed production — this walk touches real
data and a real payment path — so this is waiting on a person, not on tooling.

**The script to run is [`docs/quality/MARKETPLACE-ADDRESS-QA.md`](quality/MARKETPLACE-ADDRESS-QA.md)**
— step by step, with what a pass looks like at each width, and a UAT account
that already holds BZ$250 of test money.

The server half is already verified against deployed production. A pin-only
address passes validation and reaches the business layer; an address that is
neither written nor pinned is refused with "Tell us where to go: type the street
address, or drop a pin on the map."; a pin with no town is refused; and a pin
outside Belize is still rejected. What remains is the browser half — that the
form no longer asks for a street, and the pay button is not blocked.

### Live configuration

- **`ENABLE_SELF_SERVICE_TEST_FUNDING` is ON in production** (read 2026-09-03
  from a signed-in session). `GET /api/wallet/test-funding` returns
  `{"enabled": true, "amountMinor": 25000, "capMinor": 25000}`. Verified end to
  end on production: a fresh account claimed BZ$250, the wallet showed
  available 25000 / on hold 0 / total 25000, the ledger entry is described
  `Self-Service Test Credit` and carries `isTest: true`, the state survived a
  refresh, and a second claim was refused `409 Your test credit has already
  been issued.` — a cumulative grant, not a balance topped back up.
  **This must be switched off before commercial launch** (see §4).
- **`dispatchAutomatic` is ON in production** (the owner switched it on
  2026-09-13; confirmed by an admin read — Admin → Dispatch /
  `GET /api/admin/ops/settings` — on 2026-09-15). It shipped off by migration
  and off remains the code default; the live row stays the only truth — read
  it again rather than trusting this note's date.
- **Production email delivery works** (added 2026-09-07, BMPL-73). The API
  sends through Resend: the owner corrected the Railway email configuration,
  rotated the Resend API key, redeployed, and tested the resend-verification
  flow end to end — the message was delivered and the link verified the
  account. Until that fix, production ran the `console` email transport — a
  dev transport that logs the message, reports success and delivers nothing —
  so verification emails never reached anyone. **That was a deployment
  configuration gap, not a code defect**: the API-side implementation
  (single-use hashed token, 24-hour TTL, replay rejected) was correct
  throughout and is unchanged by the fix. The owner's standing instruction:
  no further email configuration changes unless a new defect is observed.
- **A verified email is now required to apply for or activate a provider-type
  role** (#52, `36b05bc`; the roles screen states the requirement before the
  form, #53, `2c8994a` — both landed after this document's last full review).
  Provider-type is **derived, not hand-listed**: exactly the approval-gated,
  non-staff roles (`roleRequiresVerifiedEmail`,
  `packages/shared/src/roles.ts`). `CUSTOMER` and `JOB_SEEKER` are
  deliberately outside the gate; ordinary customer use never demands
  verification. This gate only became honest once production email delivery
  worked (previous bullet) — a gate a person cannot satisfy is a lockout.

### Delivery & courier lifecycle

The full gap register lives in
[`DELIVERY-LIFECYCLE.md`](./DELIVERY-LIFECYCLE.md) §6 — one place, so the two
documents cannot drift. **They drifted anyway.** This section's own "Open"
bullet went unchecked against that register from 2026-09-07 to 2026-09-26 and
was flatly wrong on both items it named the whole time, while §6 had both
correct. **When this section and `DELIVERY-LIFECYCLE.md` §6 disagree, §6 is
authoritative** — it is the register kept against the code; this section is
only a dated pointer into it, and a stale pointer is a smaller failure than a
stale duplicate. Status summary re-checked 2026-09-07 against `3c41e1e`,
corrected 2026-09-26 against `cfc4d7a`:

- **Closed on `main`**: manual courier-leg assignment (PR #11) and its admin
  UI (#17); handoff-PIN access (DIRECT legs last-mile-equivalent for the
  customer; audited staff reveal under `logistics.verify`, refused to the
  leg's own assigned driver, #12) and its handoff-desk screen (#18, which
  also consumes the expected-parcels feed); cancellation now releases the
  driver instead of stranding them with a phantom job (#15); hub courier
  fees are enterable through the admin console (#19 — a code defect until
  then, see the header of this document); and a leg `EXCEPTION` has had a
  way back out since BMPL-103 — `RESUME` or `RELEASE_DRIVER`
  (`ShipmentService.resolveException`, `DELIVERY-LIFECYCLE.md` §6 gap 4).
  **This document previously and wrongly called that last one "Open".**
- **Closed since the last review**: dispatch load fairness (#22, `fb17b17`)
  — a driver's real load now counts marketplace deliveries and courier legs
  together, and a driver whose load is unknown no longer wins the queue.
- **Partially closed**: the recipient can now **see** their shipment coming
  — a public, unauthenticated, capability-token tracking link
  (`GET /shipping/track/{token}`, BMPL-111) that answers with a deliberate
  allowlist (status, step progress, destination town, the terminal only
  while waiting there) and one fixed 404 for every miss. The recipient is
  still not **told**: pushing a notification needs `destinationEmail` /
  `destinationPhone`, contact details BML holds only because a customer
  typed them for someone who never signed up, and whether to contact them,
  on which channel, with what consent posture, is an owner decision nothing
  has made yet (`DELIVERY-LIFECYCLE.md` §6 gap 5). **This document
  previously and wrongly called this fully open, with no tracking channel
  at all** — the tracking half has existed since BMPL-111; only the telling
  half is still a real gap.
- **Corrected 2026-09-07 — this list was wrong at the last review.** It said
  "booking a shipment whose total is zero crashes with a 500 instead of
  refusing (a fix exists on an unmerged branch — it is open until merged)".
  **The fix was already merged**: #13 (`f1d7553`, 2026-09-04) is an ancestor
  of `111cd4b`, the very commit that review was made against. The guard is
  live in `ShipmentService.create` (`apps/api/src/shipping/shipment.service.ts`,
  the "ZERO IS NOT A PRICE" guard) — an unpriced
  journey (`plan.totalMinor <= 0`) is refused with a plain-words 400, and
  zero remains "not a price", so an operator's missing configuration can no
  longer surface as a customer's 500. Read the code, not a review's summary
  of it.
- **Awaiting a product decision, not code**: what a driver who completed a leg
  is owed when staff cancel the rest of the journey. The full escrow currently
  returns to the customer. Do not write or imply a refund/earnings policy —
  none exists.
- **Belize Connect**, for calibration: the frontend is substantially complete
  and the one known role-gating issue is low severity, reachable only when an
  admin suspends a user's CUSTOMER role. Any document implying Belize Connect
  is broadly broken or unbuilt is wrong.

### Business configuration, not defects

- **Production has two real terminals, both AIR-only, and no road network.**
  Re-verified by unauthenticated public read, 2026-11-06T00:18:01Z:
  `/api/shipping/hubs` → MZBE Belize City Municipal, SPR San Pedro Airstrip
  (both AIRSTRIP, modes `[AIR]`); `/api/shipping/modes` → `["AIR"]`; no LAND
  mode, no route, no courier lane and no approved carrier for any road link.
  Production Shipping can therefore quote a same-town direct courier and
  nothing cross-town yet. That is the expected state, not a defect — see §6,
  "Administrator setup — same-town door-to-door shipping" and "Cross-town
  shipping — awaiting configuration" for the exact fields, screens and the
  items still missing.
- **No Belize City ↔ Ladyville lane exists, and no rate has been chosen.** The
  model supports it; the price is a business decision. Do not invent one to make
  a demo work. Create it at admin → Logistics → Courier lanes when there is a
  confirmed origin, destination, rate and authorisation.
- **No passenger operator, route, departure or fare exists in production.**
  The rider journey is built and verified (§1) and today ends, correctly, at
  an empty services list — the empty state is the system answering
  truthfully, not a bug to fix with seed data. Operator onboarding is a
  business step with the owner (BMPL-86); do not invent an operator, route
  or fare to fill the screen.

### Standing limitations — do not describe these as working

- No timetables or scheduled departures. `scheduleNote` is a label an operator
  types, not a calendar.
- **No live GPS tracking of any bus, boat or aircraft.** No data source exists.
  The leg state machine can carry departed / arrived / ready-for-collection when
  a real integration arrives.
- No reverse geocoding: a pin cannot fill in its own town, which is part of why
  the town is asked for directly.
- No transport network is fabricated anywhere. Real hubs and routes need carrier
  onboarding; real courier lanes need an approved rate.

### Leftover from verification

- A production account **bml-uat-pinfix-20260903@example.com** was created on
  2026-09-03 to read the funding flag and exercise the deployed address rules.
  It holds BZ50 of correctly-marked test money. It is a real user row and is
  **not** flagged `isTest`, so flag or delete it (Admin -> Users) once the
  mobile QA in docs/quality/MARKETPLACE-ADDRESS-QA.md has been run with it.

### Repository housekeeping

- `format:check` fails repo-wide (~490 files). Pre-existing; informational in CI.
- `@bmpl/authentication`, `@bmpl/notifications` and `@bmpl/database` declare a
  `test` script but have no test files, so `turbo run test` reports them as
  failures. Pre-existing; CI runs `pnpm test:unit`, which excludes them.
- **ESLint has a foundation, deliberately inert** (PR #10): a root
  `eslint.config.mjs` (eslint 10 + typescript-eslint 8, type-aware via
  `projectService`) with `packages/wallet` as the working pilot. No package's
  `lint` script is wired to it yet, so `pnpm lint` still fails repo-wide and
  stays `continue-on-error` in CI — that is the documented current state, not a
  regression. Packages are onboarded **one at a time** so existing debt stays
  visible; do not mass-fix or blanket-disable violations.
- **The integration suite runs locally.** Docker Desktop was installed on
  2026-09-03 and the full suite was executed on this machine for the first time:
  **691 tests across 55 spec files, all passing**, against real Postgres 16,
  Redis 7 and MinIO from the repository's own `docker-compose.yml` (~8 min).
  One local-setup gap worth knowing: compose provisions the `bmpl` dev database
  but **not** the disposable test database `TEST_DATABASE_URL` names, so
  `CREATE DATABASE bmpl_test OWNER bmpl;` is a one-time step. See
  [`AGENT-WORKFLOW.md`](./AGENT-WORKFLOW.md) §4.
- **One flaky assertion was found and fixed** by that first full run:
  `variant-workflow.integration.spec.ts` compared two presigned URLs whole, so
  it failed whenever the two signing calls straddled a second boundary. It now
  compares the object path. No product behaviour changed. Branch
  `fix/flaky-presigned-url-assertion`.
- **There is now a real-browser test suite** (BMPL-217/228): `apps/web/e2e`,
  three committed Playwright specs, run with `pnpm --filter @bmpl/web test:e2e`.
  - `dialog-focus-trap.spec.ts` proves what only a real browser can prove —
    genuine `inert` enforcement and genuine pointer hit-testing. Its own scope
    note is explicit that it "deliberately does NOT re-prove the 'opener
    disconnected' fallback... that is already a committed jsdom test... since
    it is ordinary DOM-connectivity logic, not a real-inert or real-hit-testing
    question." It runs for real in CI, as the "Browser tests (BMPL-217,
    informational)" step in `.github/workflows/ci.yml` —
    `continue-on-error: true` so a flaky browser run cannot block the Railway
    deploy gate, not because the step doesn't execute.
  - `employer-empty-state.spec.ts` and `employer-job-draft-defaults.spec.ts`
    prove the real request/response shape against a live API and the seeded
    dev database. **These two do not run in CI today, on purpose**: CI's e2e
    step deliberately provisions no Postgres/Redis (adding it would duplicate
    the integration job), so `tryLogin` fails fast and each test reports
    `test.skip(...)` with that reason instead of failing red. They run for
    real locally: `pnpm infra:up && pnpm db:seed`, a running API, then
    `pnpm --filter @bmpl/web test:e2e`.
  `apps/admin` has no component-rendering test framework, but it is not
  untested: 11 committed `vitest` spec files cover pure-function logic (access
  control, dispatch assignment, hub editing, and more) — ten under
  `apps/admin/lib/`, plus `next.config.mjs`'s own default-guard test at the app
  root, which `vitest.config.ts` deliberately includes with a second pattern
  (`'*.test.mjs'`) because that file "can't move into `lib/` (Next loads it
  directly as plain Node ESM, not through the app's TS build) but still needs
  its own default-guard behavior under test." No admin UI is verified by
  rendering it in a test. Every UI
  behaviour in both apps is verified by a pure-function unit test of the logic
  behind it, a real-browser Playwright spec (web only, and only where listed
  above), or a person.
- **Tooling drift resolved 2026-09-03.** An uncommitted `shadcn` devDependency
  had been added at the repo root, which pulled ~1,047 lines into
  `pnpm-lock.yaml` and — the reason it mattered — re-resolved `next@14.2.35` in
  **both** `apps/web` and `apps/admin` to carry a `(@babel/core@7.29.7)` peer
  suffix. The package was unused (no `components.json`, no `@/components/ui`, no
  radix/cva/tailwind-merge anywhere), and the shadcn MCP server in `.mcp.json`
  invokes it via `npx` and never needed the dependency. The devDependency,
  lockfile and the `.npmrc` `ignore-workspace-root-check` flag added alongside it
  were reverted; `.mcp.json` and the `.gstack/` gitignore entry were kept.
  `pnpm install --frozen-lockfile` passes.
- **MinIO's public container images were gone; fixed (2026-09-27/28).** MinIO
  Inc. discontinued `quay.io/minio/minio` and `docker.io/minio/minio` on
  2026-09-24 — the registries refuse every pull, anonymous or not, and no
  public copy survives on any other registry (confirmed empirically, not
  assumed). CI (`.github/workflows/ci.yml`) and local dev
  (`docker-compose.yml`) both now pull the same byte-identical image from
  this repo's own GHCR mirror, `ghcr.io/louve-rg/minio-mirror`, pinned by
  digest — its config digest and every layer diffID were proven identical to
  the original, in order; only the manifest digest differs, because a
  docker-save/load round trip re-serialises the manifest, not the image (see
  `.github/workflows/mirror-minio.yml`). The mirror package is public, so
  neither CI nor a fresh local clone needs a login or a token. BMPL-188 (CI)
  and BMPL-294 (local dev) — both closed. **Production is unaffected**:
  deployed environments use Cloudflare R2 (`STORAGE_PROVIDER` defaults to
  `r2` — see `ENVIRONMENT.md`), and MinIO is a local-and-CI stand-in only.
- **Local dev Postgres/Redis/MinIO is shared on purpose, and was silently
  forking (2026-09-28, BMPL-297).** `docker-compose.yml`'s `container_name`
  is fixed, not project-namespaced, so every git worktree on this machine
  intentionally points at the SAME three containers — deliberate, not
  incidental: platform config and admin actions here are meant to be
  dev-wide (see BMPL-292/293 for a real example), the same way a team would
  share one dev database. This is the opposite of the integration suite's
  test database, which is deliberately ISOLATED per worktree
  (`bmpl_test_<worktree>`, see "Running the integration suite locally"
  below) because concurrent truncation there caused false-green results —
  both are intentional, in different directions, for different reasons.
  Without a pinned Compose project name, though, each worktree's directory
  name became its own project, so `docker compose up` from different
  worktrees silently created DIFFERENT named volumes for the same
  containers — found live: Postgres/Redis were on the main checkout's
  volumes, MinIO was on a different worktree's, after one worktree recreated
  it alone. Fixed by pinning `name: bmpl` at the top of `docker-compose.yml`,
  so every worktree's compose invocation now resolves to the same volumes.
  `pnpm infra:down` (not `infra:up`, which is idempotent and runs
  non-interactively inside `pnpm setup`) now asks for confirmation before
  stopping infra every other worktree may be using — and refuses outright,
  rather than hanging on a prompt, when run without a terminal attached
  (`scripts/infra-down-guard.mjs`). Does not prevent a raw `docker rm`/
  `docker compose down` run outside the `pnpm` script — that remains a
  process question, not a technical one, at this layer.

---
## 13. Working on this repo

```bash
pnpm install
pnpm db:generate
pnpm infra:up          # Docker: Postgres, Redis, MinIO
pnpm db:migrate && pnpm db:seed
pnpm dev
```

Before pushing:

```bash
pnpm turbo run typecheck
pnpm test:unit
pnpm turbo run test --filter=@bmpl/shared --filter=@bmpl/validation --filter=@bmpl/web
pnpm --filter @bmpl/api test:integration    # needs TEST_DATABASE_URL
pnpm --filter @bmpl/api build && pnpm --filter @bmpl/web build && pnpm --filter @bmpl/admin build
```

**Never commit to `main`.** One branch per task; integration is by pull request,
after review and verification. Full process: [`AGENT-WORKFLOW.md`](./AGENT-WORKFLOW.md).

**CI runs on pull requests into `main`, and on pushes to `main` — not on feature
branches.** Pushing a branch on its own runs nothing and tests nothing; open the
PR, which is what starts the integration job. That job is the only place the
integration suite runs at all unless you have local Postgres.

Merging deploys API (Railway) and Web/Admin (Vercel). Railway applies migrations
as `preDeployCommand`, so a failed migration fails the deploy rather than
half-applying. Afterwards confirm all three are actually serving your commit —
`/api/health` for the API, the `X-BMPL-Commit` header for Web and Admin.

**Never** delete legitimate wallet history, reset real accounts, remove audit
records, rewrite settled payments, mass-modify drivers, or create production
hubs, routes or rates that no real carrier operates.
