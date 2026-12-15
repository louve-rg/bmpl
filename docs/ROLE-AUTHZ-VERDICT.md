# Role authorization verdict (backend)

Scope: the API on main `2a6f1420`, read from the ref, not a checkout. Owner requirement: menu visibility is not backend authorization.

## Method

1. **Guard model.** Three global guards (`apps/api/src/auth/guards.ts`): `JwtAuthGuard` (authentication, `@Public()` bypasses), `RolesGuard` (`@Roles`, caller holds the role APPROVED), `PermissionsGuard` (`@RequirePermission`, admin capability from the catalog in `packages/shared/src/permissions.ts`). A route with neither decorator means "any signed-in user" and must scope by caller inside the service.
2. **Route inventory.** Every `@Get/@Post/@Put/@Patch/@Delete` in all 67 controllers was extracted with its class and method decorators: **791 routes**: 48 public, 426 role-guarded, 246 permission-guarded, 71 signed-in-only. A listing is a candidate list, not a verdict.
3. **Question 1 (right permission, not just some guard).** All 246 permission routes were listed with verb and path. Checked: no write sits under a `*.read` permission; no read sits under a write/moderate/verify permission except deliberate ones (PIN reveal under `deliveries.verify`, handoff PIN under `logistics.verify`, driver lists under the assign/operate permission that uses them); every `/admin/*` route carries a permission. **No mismatch found.**
4. **Question 3 (grants).** Read `PERMISSION_BUNDLES`: SUPPORT_AGENT is read-only plus `support.respond`; ADMIN excludes `property_documents.read`, `wallet.credit_test`, `wallet.lock`, `wallet.reconcile`, `admin.manage`; SUPER_ADMIN gets everything. **No grant that should not be there.** (Whether ADMIN should hold `deliveries.verify` and `logistics.verify` PIN reveals is an owner call, not a defect.)
5. **Question 2 (id-in-path ownership).** Every handler taking an id, slug, code or reference was followed into its service, in three independent read-only passes (real estate + jobs + saved searches; terminal + shipping + delivery + dispatch + driver + passenger; orders + vendor + products + cart + payments + wallet + settlement + messaging + notifications + users + roles + reviews + marketing). Confirmed findings were re-read by hand before being fixed. Routes found properly scoped number in the hundreds; the full coverage notes are in the PR description.

## Verdict

No route is unguarded and no cross-user read or write was found on a customer, vendor, employer, owner or driver id in the commerce, jobs, shipping and passenger cores. Findings below are narrower holes: access that outlives its grant, a catch-all that swallows a route, and owner actions that reverse an admin decision.

## Findings

Status: **FIXED** = changed here with a test that fails without the change; **DECISION** = reported, not changed because a fix would remove a capability someone has today or needs a product call.

| # | Route(s) | Role | What was wrong, and what the user could do | Status |
|---|---|---|---|---|
| 1 | every `/real-estate-agent/listings/:id/*`, documents, enquiries | REAL_ESTATE_AGENT | `requireManageable` granted access to anyone with an ACCEPTED assignment row, and no code ever ended one. An agent replaced on a listing kept read/write forever: owner phone/email, exact address, private documents and signed URLs, upload/delete, and WITHDRAW/SOLD/ARCHIVE. | **FIXED** `properties.service.ts`: only the listing's current agent (or the owner) manages it; accepting a new agent ends the previous ACCEPTED assignment. Test: `role-authz-verdict`. |
| 2 | `GET /terminal/history` | terminal MANAGER | History is MANAGER-only, but the hub set came from every membership. A person who is MANAGER at company A and OPERATOR at company B read company B's history. | **FIXED** `terminal.controller.ts` / `terminal.service.ts`: hubs limited to the company where the caller is manager. Test in `terminal-history`. The same user still works company B's queue as an operator. |
| 3 | `POST /roles/applications` | any user | Re-applying for a role an admin REVOKED set status straight to APPROVED for auto-approve roles (JOB_SEEKER), undoing the revoke without an admin. | **FIXED** `roles.service.ts`: a REVOKED role always returns to PENDING. First-time applications unchanged. Test: `role-authz-verdict`. |
| 4 | `DELETE /job-seeker/resumes/:id`, `DELETE /job-seeker/saved/:jobId` | JOB_SEEKER / CUSTOMER | Not cross-user: a catch-all `DELETE :kind/:id` was declared first and swallowed both. They returned 200 and deleted nothing (a user could not remove an uploaded résumé or unsave a job; privacy and function). | **FIXED** `job-seeker.controller.ts`: catch-all moved last. Test: `role-authz-verdict`. |
| 5 | `GET /conversations`, `/:id`, `POST /:id/read` | DELIVERY_DRIVER | A driver removed from a delivery or shipment leg keeps a participant row (`canSend=false`, `leftAt` set) and still reads new customer messages and attachments. | **DECISION**: revoking read is correct but removes a capability today; needs your word. One-line fix in `messaging.service.ts authorize` (reject when `leftAt` set). |
| 6 | `POST /business/marketing/promotions/:id/status` RESUME; `.../campaigns/:id/status`; `.../coupons/:id/status` ACTIVE | VENDOR, EMPLOYER, REAL_ESTATE_AGENT, PROPERTY_OWNER | An owner can undo an admin's pause/disable (no marker separates an admin action from an owner action). | **DECISION**: needs a schema marker (admin-locked) and an owner ruling on the intended semantics. |
| 7 | `POST /business/marketing/promotions` and `PATCH .../:id` | same | Owner sets `priority` (0-1000), the field the admin-only priority route controls; serving sorts by it. | **DECISION**: removing it takes a field from the owner UI. |
| 8 | `POST /marketing/promotions/:id/track` | public | Unauthenticated, unthrottled, accepts any promotion id including unapproved ones; forges impressions/clicks/conversions. | **DECISION** (integrity, low): check the promotion is live and add the strict throttle `/report` already has. |
| 9 | `GET /shipping/provider/legs/:id/code` | SHIPPING_PROVIDER | `revealCode` checks leg ownership but not acceptance or suspension, unlike depart/arrive/schedule. | **DECISION** (low): reachable only via the MDF-560 admin path. |
| 10 | `PATCH/PUT /driver/profile`; vehicle make/model/type/photo edits | DELIVERY_DRIVER, passenger provider | Vetted licence/identity and customer-facing vehicle fields can change on an APPROVED driver or vehicle with no re-review (plate/registration/expiry do reset it). | **DECISION**: re-review policy is the owner's. |
| 11 | `POST /passenger/driver/trips/:id/start`, `/complete` | PASSENGER_DRIVER | A profile-deactivated driver (role still APPROVED) can still start and complete assigned trips. | **DECISION** (low). |
| 12 | listings and agent routes | REAL_ESTATE_AGENT | A suspended or inactive agent keeps manage access to listings already assigned (publish checks it; other routes do not). Also: an owner cannot revoke an assignment at all (no endpoint). | **DECISION**: both need product rulings. |
| 13 | `GET /properties?locality=` | public | Locality filter and `q` match a DISTRICT_ONLY listing's hidden locality (probe by filtering). | **DECISION** (low). |
| 14 | `GET /property-seeker/saved`, `GET /job-seeker/saved` | CUSTOMER | Saved lists show listings later suspended/withdrawn (card respects visibility, no private field). | **DECISION** (low). |
| 15 | `GET /jobs/:slug` | public | `applicationEmail` published even when the application method is INTERNAL; applicant sees interview `notes`; employer can fetch a résumé URL after withdrawal. | **DECISION** (low): product intent unclear. |
| 16 | `POST /reviews/:id/helpful`, `POST /vendor/reviews/:id/response`, vendor archive/unarchive of legacy REJECTED products | CUSTOMER / VENDOR | Votes allowed on hidden/own reviews; vendor can respond on a hidden review; legacy rejected products can be re-published via archive+unarchive. | **DECISION** (low). |
| 17 | `POST /real-estate-agent/agency` | REAL_ESTATE_AGENT | An approved agent's new agency is APPROVED immediately; no agency approval step (same pattern for agent and employer profiles, justified in code by the already-approved role). | **DECISION**: owner ruling on whether agencies need review. |

## Not changed, by design

Terminal staff are authorized on a scoped membership axis (not roles or permissions) and every terminal route is checked in the service by `assertActiveMemberRole` / `assertStaffLocationAccess`; the audit found no hub bypass. Real-money activation was not examined or touched.

## Round 2 (owner decisions applied)

| # | Row | Outcome |
|---|---|---|
| 12a | Suspended or deactivated agent kept manage access to assigned listings | **FIXED** `properties.service.ts requireManageable`: the agent branch needs APPROVED and active. Owner unaffected. |
| 6 | Owner lifts an admin pause of a promotion | **FIXED**. New `promotions.pausedByAdmin` (set only by an admin PAUSE, cleared by every other moderation action and by an owner pause); owner RESUME is 403 while it is set. Additive migration `20261130010000_admin_pause_markers`. |
| 6 | Owner lifts an admin pause of a campaign | **FIXED** with no schema change: an owner may leave PAUSED (to RUNNING or SCHEDULED) only if the latest PAUSED history row was their own. |
| 6 | Vendor re-enables an admin-disabled coupon | **FIXED**. New `coupons.disabledByAdmin` (set by admin DISABLED); the vendor gets 403 while it is set. A vendor's own disable stays theirs to undo. |
| 7 | Owner-set promotion priority | **FIXED**. Serving sorts by `priority desc` across ALL owners, so it is a fairness lever: owner create/update now ignore `priority` (always 0); admin `POST admin/marketing/promotions/:id/priority` is the only writer. The priority field in the owner form is now inert; remove it in a follow-up. |
| 8 | Unauthenticated promotion tracking | **FIXED** (`promotion-discovery.service.ts track`): only an APPROVED and active promotion accepts events. Not throttled (impressions are a high-volume beacon). The tracking spec fixture was set to a served promotion. |
| 16 | Helpful votes and responses on reviews | **FIXED**: only PUBLISHED reviews accept a helpful vote or a vendor response; you cannot vote on your own review. |
| 5 | A reassigned driver keeps read of the delivery/leg thread | Tried, reverted, then decided (MDF-1328). First attempt reverted because M17 section 4 deliberately retained read ("a driver who accepted keeps read but loses send"), pinned by `dispatch-engine` and `messaging` specs, and this row originally recorded revoking read as a product decision for the owner. It became that decision: the owner was asked, and the technical director decided under delegated authority that MDF-1328 supersedes M17 section 4's read retention — a driver who no longer holds the delivery has no reason to keep reading the customer's private thread, and the `listForUser()` preview was leaking it besides. **FIXED**: `messaging.service.ts` now revokes read and send both, dynamically, against the current driver. `docs/ARCHITECTURE.md`'s messaging section and `docs/phase-4/M17-messaging-order-communication.md` section 4 are both updated to match. |

### Deliberately not done in this PR

| Row | Why | Recommendation |
|---|---|---|
| 17 | Agencies self-approve: closing it backend-only would strand new agencies, because the admin Agencies tab (#999) offers Restore only on SUSPENDED agencies, not Approve on PENDING | Same fix plus an "Approve" button for a PENDING agency in `apps/admin/.../properties/page.tsx` (the `restore` endpoint already sets APPROVED). Needs the admin tab change in the same PR; carded as the next step. |
| 9 | Carrier `revealCode` skips the acceptance check | Swap `assertMyLeg` for `assertMyAcceptedLeg`; needs a multi-org shipping fixture for a red-first test. |
| 11 | Deactivated passenger driver can start/complete trips | Check `driverProfileOf().isActive`; needs a passenger trip fixture. |
| 10 | Re-review of edited licence / vehicle identity fields | Product ruling on what triggers re-review. |
| 13, 14, 15 | Hidden-locality filter probe; saved lists showing withdrawn listings; `applicationEmail`/interview notes/résumé after withdrawal | Each removes something a user sees today; product ruling. |
| legacy | Archive + unarchive republishes legacy REJECTED/PENDING_REVIEW products | Dead data on current code (new products are created PUBLISHED); no change. |
| 12b | Owner cannot revoke an agent assignment | Missing capability, carded separately by the lead. |
