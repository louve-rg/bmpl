# ROLE-MENU-ACCEPTANCE

Verified against a freshly fetched `origin/main` at `9b20c40a` (2026-11-30), never a
stale checkout. Role list taken from `packages/shared/src/roles.ts`'s `ROLE_CODES`
(14 roles) — the single canonical catalog, mirrored exactly by the Prisma
`RoleCode` enum. Web navigation source: `apps/web/lib/dashboard-nav-items.ts`
(`ROLE_GROUPS`, each gated by `requires: RoleCode[]`). Admin console navigation
source: the `NAV` array in `apps/admin/components/AdminShell.tsx` — **a flat,
unconditional list with no role or permission check anywhere in its render path**,
shared identically by all three staff roles (ADMIN, SUPER_ADMIN, SUPPORT_AGENT).
Admin permission source: `packages/shared/src/permissions.ts`'s `PERMISSION_BUNDLES`.

**On Kevin's backend half:** `docs/ROLE-AUTHZ-VERDICT.md` is not yet on `origin/main`,
and his own worktree (`kevin-authz`, branch `docs/role-authz-verdict`) has it
uncommitted/not yet written — his work there is still in progress (modified
`job-seeker.controller.ts`, `properties.service.ts`, `roles.service.ts`,
`terminal.controller.ts`/`.service.ts`, a new untracked
`apps/api/test/role-authz-verdict.integration.spec.ts`). There is nothing yet to
cite. Every permission/role guard below was read directly from the controller
source, not inferred, and not borrowed from his unfinished work.

Every `href` below was checked against `origin/main` for a real route file —
**all 88 checked existed**, so "does the route exist" is a clean yes everywhere
and is not repeated per row below except where it matters to a finding.

## 1. Customer (every signed-in account, `BASE_NAV`)

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Overview, Notifications, Messages, My Orders, Shipments, Incoming Parcels, Passenger Service, Wishlist, Addresses, My Reviews, Wallet, Payments, My Roles, Profile, Settings | 15 routes | none — base nav, every signed-in user | **wired** |

**Clean, with evidence.** Every entry is its own page under `apps/web/app/...`, none
role-gated, none found broken. `Incoming Parcels` and `Passenger Service` are
deliberately in the base nav rather than role-gated groups per the file's own
comment (recipient/rider capability needs no role).

## 2. Vendor

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| My Store | `/dashboard/store` | `@Roles('VENDOR')` | **wired** |
| My Products | `/dashboard/products` | `@Roles('VENDOR')` | **wired** |
| Store Orders | `/dashboard/orders` | `@Roles('VENDOR')` | **wired** |
| Delivery | `/dashboard/delivery` | `@Roles('VENDOR')` | **wired** — vendor's own delivery zones/pricing by district, confirmed by reading the page |
| Settlements | `/dashboard/settlements` | `@Roles('VENDOR')` | **wired, read-only** (money-freeze compliant) |
| Analytics | `/dashboard/analytics` | `@Roles('VENDOR')` | **wired** |
| (Marketing group) | `/dashboard/business/marketing*` | `@Roles('VENDOR','EMPLOYER','REAL_ESTATE_AGENT','PROPERTY_OWNER')` | **wired** |

**Clean.** Note cross-referenced from `GAP-LEDGER-MARKETPLACE.md` (#1001, same
night): a vendor cannot respond to a review of their store from anywhere —
`vendor/reviews/:id/response` has no UI. That is a missing *feature*, not a
missing *menu entry* (there is no page for the menu to point to), so it is not
re-listed as a new finding here; it is the same gap, already routed to Oscar.

## 3. Delivery Driver

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Driver Dashboard, My Deliveries, My Earnings, Driver Profile, Vehicle Profile, Application & Documents, Service Areas | 7 routes under `/dashboard/driver/*` | `@Roles('DELIVERY_DRIVER')` | **wired** |

**Clean, with evidence — checked a specific worry, not assumed.** `DRIVER_NAV` has
no separate entry for the shipping-courier-leg jobs a driver also runs (the 11
`driver/shipping-jobs/*` routes ledgered in `GAP-LEDGER-SHIPPING.md`). Read
`apps/web/app/dashboard/driver/jobs/page.tsx:112` directly: the one list page
behind "My Deliveries" renders BOTH marketplace and shipping jobs, and routes a
shipping job's card to `/dashboard/driver/shipping/${job.id}` itself
(`isShipmentJob(job.kind)` branch). One entry away, not a missing one.

## 4. Shipping Provider

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Carrier Dashboard, My Legs, My Routes, Organization Profile | 4 routes under `/dashboard/shipping-provider/*` | `@Roles('SHIPPING_PROVIDER')` | **wired** |

**Clean.** Route files all exist; shape matches the MDF-526 carrier self-service
surface described in the file's own comment.

## 5. Passenger Driver

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Passenger Dashboard, My Departures, Trip History, Passenger Profile, My Vehicles | 5 routes under `/dashboard/passenger-driver/*` | `@Roles('PASSENGER_DRIVER')` | **wired** |

**Clean.** All route files exist. Passenger transport is foundation-stage per
CLAUDE.md §8; not re-auditing backend completeness here, menu-only scope.

## 6. Passenger Provider

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Operator Dashboard, My Routes, Departures, Bookings, Fleet Vehicles, Business Profile | 6 routes under `/dashboard/passenger-operator/*` | `@Roles('PASSENGER_PROVIDER')` | **wired** |

**Clean.** All route files exist.

## 7. Job Seeker

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Job Profile | `/dashboard/jobs/profile` | `@Roles('JOB_SEEKER')` | **wired** |
| Saved Jobs | `/dashboard/jobs/saved` | `@Roles('JOB_SEEKER')` | **wired** — individual job bookmarks; a different feature from "saved job *searches*" (saved criteria/alerts), which is the already-known, already-assigned-to-Erin gap from `GAP-LEDGER.md`. Not re-listed. |
| My Applications | `/dashboard/jobs/applications` | `@Roles('JOB_SEEKER')` | **wired** |
| Employers (public directory) | `/companies` | public | **wired** |

**Clean**, with the one cross-reference noted rather than re-pitched.

## 8. Employer

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Company | `/dashboard/employer` | `@Roles('EMPLOYER')` | **wired** |
| Job Listings | `/dashboard/employer/jobs` | `@Roles('EMPLOYER')` | **wired** |
| Applicants | `/dashboard/employer/applications` | `@Roles('EMPLOYER')` | **wired** — interview scheduling (`ScheduleInterview`) lives one level in, confirmed reachable from this entry |
| (Marketing group) | `/dashboard/business/marketing*` | shared with Vendor | **wired, with a caveat below** |

**Clean, one good pattern worth naming.** The Marketing group's Coupons tab is
granted to EMPLOYER by the controller (`@Roles('VENDOR','EMPLOYER',...)`), but
coupons are vendor-only by business rule. Read
`apps/web/app/dashboard/business/marketing/coupons/page.tsx:14-29` directly: the
page catches the 403, and its own comment states why — *"The controller admits
any business role, but coupons need a vendor profile"* — and shows a plain
"you need a vendor profile" message instead of a raw failure. **Renders, then
403s, but does not look broken** — the team already built the right answer to
exactly the owner's "renders then 403s" complaint, here. Named because a clean
verdict with evidence is as valuable as a finding.

## 9. Real-Estate Agent

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Agent Profile, Agency, Assignments, Listings, Inquiries, Viewings, Analytics | 7 routes under `/dashboard/real-estate-agent/*` | `@Roles('REAL_ESTATE_AGENT')` | **wired** |
| (Marketing group) | shared with Vendor/Employer | same Coupons caveat as §8 | **wired** |

**Clean.** The agency-team invite/accept/decline UI (`GAP-LEDGER.md` gap #2,
`feat/agency-members`) and the agency suspend/restore admin UI (same ledger's
gap #1) are both now merged (**#988**, **#999** — the latter landed on this very
worktree's base, `9b20c40a`) and reachable from "Agency".

## 10. Property Owner

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| Owner Profile, My Listings, Inquiries, Viewings, Analytics | 5 routes under `/dashboard/property-owner/*` | `@Roles('PROPERTY_OWNER')` | **wired** |
| (Marketing group) | shared with Vendor/Employer/Agent | same Coupons caveat as §8 | **wired** |

**Clean.**

## 11. Marketing Client — the headline finding

| Entry | href | Gate | Verdict |
| --- | --- | --- | --- |
| *(none exist)* | — | — | **total dead end** |

**Finding B, and the most serious one in this document.** `MARKETING_CLIENT` is a
real, applied-for, approved role (`requiresApproval: true`, requires a "Business
registration" document, `packages/shared/src/roles.ts:168-176`) that is **never
once referenced anywhere in `apps/web` or `apps/admin`** (`git grep -n
"MARKETING_CLIENT" origin/main -- apps/web apps/admin` returns nothing). This is
not just a missing menu entry — it goes one level deeper: the one marketing
module that exists, `BusinessMarketingController`
(`apps/api/src/marketing/business-marketing.controller.ts:47`), is gated
`@Roles('VENDOR', 'EMPLOYER', 'REAL_ESTATE_AGENT', 'PROPERTY_OWNER')` —
**`MARKETING_CLIENT` is not in that list either.** A full `git grep -n
"MARKETING_CLIENT" origin/main -- apps/api/src` matches nothing but the schema
and role-catalog definitions themselves. A user can apply for this role, be
approved, and then reach **nothing** — no menu entry, no page, and no backend
route anywhere accepts the role at all. What a user hits: they hold an approved
role with a document requirement and a listed description ("Run advertising
campaigns and promote a business, product, or event") and have no way, by menu
or by URL, to do any of it.

## 12. Support Agent

AdminShell's `NAV` (24 items) is shown identically to every staff role — **the admin
console has no per-role or per-permission filtering of its menu at all.**
Cross-referenced against `PERMISSION_BUNDLES.SUPPORT_AGENT`
(`packages/shared/src/permissions.ts:122-149`, 25 permissions, all but two
`*.read`/`*.respond` — explicitly no `*.moderate`/`*.manage`/`*.suspend` anywhere).

| Entry | href | Gate on the underlying GET | Verdict for SUPPORT_AGENT |
| --- | --- | --- | --- |
| Overview, Notifications | `/dashboard`, `/dashboard/notifications` | none | **wired** |
| Operations | `/dashboard/ops` | `ops.read` on every route (`ops.controller.ts:21,27,34,41`) | **dead end** — not in bundle |
| Support | `/dashboard/support` | `support.read`/`support.respond` | **wired** — both held |
| Reviews | `/dashboard/reviews` | `reviews.read` (list); `reviews.moderate` (actions) | **wired, read-only** — page's own `/me` check hides moderate buttons (`page.tsx:104-105`) |
| Belize Connect | `/dashboard/jobs` | `jobs.read` | **wired, read-only** |
| Real Estate | `/dashboard/properties` | `properties.read` | **wired, read-only** |
| Marketing | `/dashboard/marketing` | `promotions.read` (promotions/campaigns tabs); `coupons.manage` (Coupons tab); `homepage.manage` (Homepage tab) | **partial** — two of four tabs 403 outright; `marketing.analytics` tab is held, so the Analytics *tab inside this page* works even though the console's own top-level "Analytics" nav item (below) does not |
| Applications | `/dashboard/applications` | `role_applications.read` (view); `role_applications.review` (act) | **wired, read-only** — matches the bundle's own stated intent |
| Profile Photos | `/dashboard/avatars` | `avatars.moderate` on the **queue GET itself**, no read-only variant exists (`admin.controller.ts:205-207`) | **dead end** — not in bundle, and there is no lesser permission to fall back to |
| Users | `/dashboard/users` | `users.read` (view); `users.suspend`/`restore` (act) | **wired, read-only** |
| Vendors | `/dashboard/vendors` | `vendors.read` | **wired, read-only** |
| Drivers | `/dashboard/drivers` | `drivers.read` | **wired, read-only** |
| Dispatch | `/dashboard/dispatch` | `deliveries.read` (list/detail/timeline/history); `deliveries.assign`/`manage`/`verify` (actions) | **wired, read-only** — detail page's own permission-gated buttons are unit-tested (`page.test.tsx:66-133`) |
| Logistics | `/dashboard/logistics` | `logistics.read` (view); `manage`/`operate`/`verify` (act) | **wired, read-only** |
| Passengers | `/dashboard/passengers` | `passengers.read` | **wired, read-only** |
| Products | `/dashboard/products` | `products.read` | **wired, read-only** |
| Orders | `/dashboard/orders` | `orders.read` | **wired, read-only** |
| Payments | `/dashboard/payments` | `payments.read` | **wired, read-only** |
| Wallet | `/dashboard/wallet` | `wallet.read` | **wired, read-only** |
| Settlements | `/dashboard/settlements` | `settlements.read` | **wired, read-only** |
| **Analytics** | `/dashboard/analytics` | `analytics.read` on every route, controller's own comment: *"ADMIN + SUPER_ADMIN; NOT support — revenue-sensitive"* (`analytics.controller.ts:7-17`) | **dead end** — deliberately excluded by backend design, but the menu does not know that |
| **Categories** | `/dashboard/categories` | `categories.manage` on **every** route including the list GET, no read-only permission exists at all (`admin-categories.controller.ts:11-24`) | **dead end** — not in bundle, no fallback permission exists |
| Audit Log | `/dashboard/audit` | `audit.read` | **wired, read-only** |

**Finding A, the central deliverable for this role.** Four of SUPPORT_AGENT's 24
console nav entries are complete dead ends — click, and every request the page
makes 403s: **Operations**, **Profile Photos**, **Analytics**, **Categories**. Three
of the four (Operations, Profile Photos, Categories) have no lesser read
permission to fall back to even if the page tried; Analytics is deliberately
ADMIN-only by its own source comment, which is a legitimate backend decision the
*menu* simply never learned about. Everything else on the list is a genuine,
well-tested "read-only, actions correctly hidden" pattern — confirmed by direct
code, not assumed from the role's intent.

## 13. Admin

Same flat `NAV`, `PERMISSION_BUNDLES.ADMIN` holds every permission used above
except `admin.manage`, `wallet.credit_test`, `wallet.lock`, `property_documents.read`
(all three/four deliberately SUPER_ADMIN-only per the catalog's own comments).

**Clean for every nav entry** — no dead ends; every menu item an ADMIN can reach
has a working backend permission behind it. The SUPER_ADMIN-only exclusions above
are for actions that are not reachable from any of AdminShell's 24 entries in the
first place (wallet lock/credit are *within* the Wallet page, not separate nav
items), so they are a page-level, not a menu-level, concern — out of this
document's scope.

## 14. Super Admin

Holds `[...PERMISSIONS]` — literally everything in the catalog
(`permissions.ts:224`). **Clean by construction**; every nav entry works.

## Terminal (not a role — included for completeness)

`TERMINAL_NAV` (`dashboard-nav-items.ts:144`) is force-shown by
`useTerminalMembership`, independent of the 14 role codes — terminal staff hold
no account role at all (TERM-6's own membership model). Already verified clean
in `GAP-LEDGER-SHIPPING.md`'s terminal-clerk walk; not re-audited here.

## Looks missing but is not

- **Vendor "Reviews" / review-reply** — not a menu gap, a feature gap (no page
  exists at all); already in `GAP-LEDGER-MARKETPLACE.md`, routed to Oscar.
- **"Saved Jobs" vs. "saved job searches"** — two different features sharing
  similar names; the nav entry that exists (bookmarking) is wired, the one that
  doesn't (saved search alerts) is a different, already-assigned gap.
- **Admin's SUPER_ADMIN-only wallet/document permissions** — not missing from
  any menu; they live inside pages reachable from entries every staff role
  already sees (Wallet, Users), gated at the control level, not the nav level.
- **The Coupons-tab 403 for EMPLOYER/PROPERTY_OWNER/REAL_ESTATE_AGENT** — looks
  like exactly the "renders then 403s" pattern the owner forbids, and isn't: the
  page catches the 403 and explains it in plain language instead of failing
  raw. Named as a clean pattern, not a finding.

## Summary — the two findings lists

**(A) Entries a role sees but cannot use:**
1. SUPPORT_AGENT → **Operations** (`/dashboard/ops`) — every route requires `ops.read`, not in bundle. `apps/api/src/ops/ops.controller.ts:21,27,34,41`.
2. SUPPORT_AGENT → **Profile Photos** (`/dashboard/avatars`) — queue GET itself requires `avatars.moderate`, no read fallback exists. `apps/api/src/admin/admin.controller.ts:205-207`.
3. SUPPORT_AGENT → **Analytics** (`/dashboard/analytics`) — every route requires `analytics.read`, deliberately ADMIN+SUPER_ADMIN only per the controller's own comment. `apps/api/src/analytics/analytics.controller.ts:7-17`.
4. SUPPORT_AGENT → **Categories** (`/dashboard/categories`) — every route including the list requires `categories.manage`, no read permission exists in the catalog at all. `apps/api/src/categories/admin-categories.controller.ts:11-24`.

**(B) Capabilities a role holds with no menu entry — or in this case, none anywhere:**
1. **MARKETING_CLIENT** — an approved, document-requiring role with zero menu entry in `apps/web` or `apps/admin`, and zero backend route anywhere that accepts it in an `@Roles(...)` list, including the one marketing module that exists. Confirmed by exhaustive grep across both frontends and `apps/api/src`. `packages/shared/src/roles.ts:168-176`; `apps/api/src/marketing/business-marketing.controller.ts:47`.

No other role has a dead-end menu entry or an unreachable capability. 12 of 14
roles are clean with evidence; the two findings above cluster at exactly one
step each — the staff permission axis never being checked by the one shared
admin nav, and one role catalog entry never being wired to anything — which is
what makes them worth fixing rather than two items on a long list.
