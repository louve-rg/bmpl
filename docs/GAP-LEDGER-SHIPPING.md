# Gap ledger: the shipping and logistics journey

**Refreshed against `origin/main` at `1ef76253c0dab082a23000256f282af4bf20f696`
(2026-11-30) — see "Refresh log" at the bottom for exactly what changed and
why.** Gaps are not re-derived on a refresh pass; only items this repo can
show are now closed (or were never actually open) get updated, each with its
own evidence. Everything else below is unchanged from the original read.

Originally read against `origin/main` at
`59355c16f5e318a8759a2a6f42cbad136de185fb` (fresh
`git fetch origin main`; not the shared `C:/GSP/BMPL` checkout). Read-only throughout —
no mutation, no fixture touched, nothing of Edward's real shipment read or changed.
Every "no caller" claim below was confirmed by opening the actual component, not by a
grep's exit code: several of the real routes below are only reachable through a dynamic
verb (`api.post(\`/admin/logistics/legs/${legId}/${path}\`, body)`), so the first pass
(exact literal path) missed them and a second pass (wildcard one segment, then open the
file to see what literal values `path`/`verb` actually takes) was needed before a route
could be called either way.

Scope: the **shipping** journey only (a sender shipping a parcel through hubs and
courier legs) — not marketplace delivery, which CLAUDE.md §6 treats as a deliberately
separate system with its own pricing and its own admin screen
(`apps/admin/app/dashboard/dispatch`). Where a marketplace-delivery gap overlaps the
actor walk the owner asked for (admin "excluded drivers"/"auto-assign"), it is noted
once for completeness and marked as belonging to the other system.

## 1. Sender

| Step | Route | Screen | Status |
| --- | --- | --- | --- |
| Quote | `POST shipping/quote` | `apps/web` shipping create flow (`lib/shipping.ts`) | wired |
| Create | `POST shipping` | same | wired |
| Confirm routing proposal | `GET/POST shipping/:id/routing-proposal(/confirm)` | `components/shipping/RoutingProposalConfirm.tsx` | wired |
| Set availability window | `PUT shipping/:id/availability-windows` | `lib/shipping.ts` | wired |
| Cancel | `POST shipping/:id/cancel` | `lib/shipping.ts` | wired |
| Track | `GET shipping/track/:token`, claim, delivery/collection-code request+reveal | `apps/web` tracking page | wired |

**No gap.** Every sender-facing route is an exact, literal call site — confirmed, not
just matched (spot-checked `routing-proposal` and its `confirm` directly against
`lib/shipping.ts:488,495` and the component's own test).

## 2. Origin terminal clerk

| Step | Route | Screen | Status |
| --- | --- | --- | --- |
| See what's expected/queued | `GET terminal/queue`, `terminal/inbound` | `apps/web/app/dashboard/terminal/page.tsx` | wired |
| Look a parcel up by code | `POST terminal/legs/lookup-by-code` | `code-lookup-panel.tsx` | wired |
| Dispatch onto a leg | `POST terminal/legs/:id/depart` | same page | wired |
| Hand off / release to courier | `POST terminal/legs/:id/{handoff,release-to-courier}` | same page | wired |

**No gap.** All 36 `terminal/*` + `admin/terminal/*` routes (staff invite/role/location
management included) are exact, literal call sites in one page — confirmed by reading
the page directly, which also matches what the already-shipped
`docs/EDWARD-DEMO-WORKSPACE-GUIDE.md` describes.

## 3. Driver (the courier leg itself)

| Step | Route | Screen | Status |
| --- | --- | --- | --- |
| Accept / decline an offered leg | `POST driver/shipping-jobs/:id/{accept,decline}` | `apps/web/app/dashboard/driver/shipping/[id]/page.tsx` | wired |
| **Claim a leg nobody accepted** | `POST driver/jobs/legs/:id/claim` | `apps/web/app/dashboard/driver/claimable/page.tsx` | **CLOSED — see below** |
| Pickup / in-transit / arriving / handoff | `POST driver/shipping-jobs/:id/{pickup,in-transit,arriving,handoff}` | same page, via a dynamic `action.path` dispatch — confirmed by reading the page, not just the pattern | wired |
| Pickup-evidence photo | `POST driver/shipping-jobs/:id/pickup-photo/{upload,confirm}` | same page | wired |
| Report an issue | `POST driver/shipping-jobs/:id/report-issue` | same page | wired |

**CLOSED (refresh, 2026-11-30) — driver can now claim an abandoned leg.**
`POST driver/jobs/legs/:id/claim` (`apps/api/src/dispatch/driver-jobs.controller.ts:120`)
has a real caller as of **PR #901, merge commit `d0dcfd66`** ("claim dispatch-exhausted
jobs from Available, and courier legs on Unclaimed Jobs", EDW-P3):
`apps/web/app/dashboard/driver/claimable/page.tsx` posts to a server-provided
`job.claim.claimPath` (line 149) rather than a literal path, and
`apps/api/src/dispatch/unclaimed-jobs.service.ts:558` builds that path as
`` `/driver/jobs/legs/${l.id}/claim` `` for a courier-leg row — the exact route this
ledger flagged as having no caller. The controller's own comment at the route now says
so directly: "the list above hands the client the right one in `claim.claimPath`, so
nothing has to guess." Not a new finding to route anywhere; already shipped.

## 4. Transit / hub terminal — the step reported broken

This is the terminal clerk's `depart`/`arrive`/`handoff` (section 2 above) PLUS the
admin console's leg-management screen,
`apps/admin/app/dashboard/logistics/[reference]/page.tsx` — most of this controller
(`AdminLogisticsController`, `apps/api/src/shipping/shipping.controller.ts`) is only
reachable through that page's own `act(legId, path, body)` dispatcher, so every "wired"
row below was confirmed by finding the literal `path` string passed to it, not by the
route existing.

| Step | Route | Screen | Status |
| --- | --- | --- | --- |
| See who's eligible for a leg | `GET admin/logistics/legs/:id/{eligible,excluded}-drivers` | `components/logistics/LegAssignModal.tsx` | wired |
| Assign / reassign a driver | `POST admin/logistics/legs/:id/{assign,reassign}` | same | wired |
| **See which operators are eligible before picking one** | `GET admin/logistics/legs/:id/eligible-operators` | `[reference]/page.tsx:286` | **CLOSED — see below** |
| Set a leg's carrier/operator | `POST admin/logistics/legs/:id/operator` | `[reference]/page.tsx`, now filtered by eligibility | wired |
| Depart / arrive / handoff / release to courier | `POST admin/logistics/legs/:id/{depart,arrive,handoff,release-to-courier}` | `[reference]/page.tsx` | wired |
| **Start a leg** | `POST admin/logistics/legs/:id/start` | `[reference]/page.tsx:676` | **NOT A GAP — see below** |
| Flag an exception | `POST admin/logistics/legs/:id/exception` | `components/logistics/ExceptionResolution.tsx` | wired |
| Resume / release driver after an exception | `POST admin/logistics/legs/:id/resolve-exception` | `components/logistics/ExceptionRecovery.tsx` | wired |
| Return to sender / reroute | `POST admin/logistics/legs/:id/{return-to-sender,reroute}` | `ExceptionResolution.tsx` | wired |
| **Recover a leg stranded by its own shipment's resolution** | `POST admin/logistics/legs/:id/recover-stranded` | `components/logistics/ExceptionRecovery.tsx` | **CLOSED — see below** |
| Cancel a shipment | `POST admin/logistics/shipments/:id/cancel` | *(none)* | **GAP** (already found in ORPHANED-API, routed to Phyllis) |
| See a hub's open/closed status | `GET admin/logistics/hubs/:id/hours/status` | *(none)* | **GAP** (already found in ORPHANED-API, routed to Phyllis) |

**CLOSED (refresh, 2026-11-30) — a leg stranded by its own shipment's resolution now
has a way out of the admin console.** `POST admin/logistics/legs/:id/recover-stranded`
(`apps/api/src/shipping/shipping.controller.ts:929`) is wired as of **PR #1005, merge
commit `9f089ded`**. `apps/admin/components/logistics/ExceptionRecovery.tsx` now takes
a `stranded` prop (line 57) and, when true, renders a distinct `RECOVER_STRANDED`
action posting to `recover-stranded` instead of `resolve-exception` (lines 73-87,
114-122). The caller, `[reference]/page.tsx:942`, computes
`stranded = s.status === 'RETURNED' || s.status === 'REROUTED'` inside the
`leg.status === 'EXCEPTION'` branch — an exact mirror of the server's own
`isStrandedDeadEnd` (`apps/api/src/shipping/shipment.service.ts:3096`, same two-part
condition) — and passes it straight through at line 946. This was the single most
load-bearing finding in the original ledger; it is no longer open. Whether any
particular shipment (including the owner's reported one) is actually in this state is
a separate, production question this repo cannot answer — not resolved here.

**CLOSED (refresh, 2026-11-30) — operator assignment now has an eligibility check,
matching driver assignment.** `GET admin/logistics/legs/:id/eligible-operators` is
called per `LINE_HAUL` leg at `[reference]/page.tsx:286`, and the result now gates the
picker itself: `selectable` (line 804) filters the provider list to
`p.eligible || p.providerProfileId === leg.operatedByProviderId` — the same
already-assigned-stays-selectable shape `LegAssignModal`'s driver flow uses, by the
same comment's own description ("mirrors `LegAssignModal`'s own split exactly"). The
picker is no longer populated from the unfiltered provider list.

**NOT A GAP (refresh, 2026-11-30) — `start` was always wired; the original read missed
it the same way several other rows in this table did.** The admin leg page dispatches
many of §4's actions through one dynamic `act(legId, path)` call rather than a literal
per-action handler, which this ledger's own header already names as the reason a plain
grep can miss a real caller. `start` is exactly that case:
`[reference]/page.tsx:676-677` renders a button labelled **"Mark picked up"** that
calls `act(leg.id, 'start')`. It is also a genuinely distinct transition from `depart`,
not a duplicate: `startLeg` (`apps/api/src/shipping/shipment.service.ts:1866`) refuses
`LINE_HAUL` legs ("A transport leg does not start here — record its departure
instead."), while `departLeg` (`apps/api/src/shipping/shipment.service.ts:2018`)
refuses everything *except* `LINE_HAUL` — the two routes split the same step by leg
kind. Recorded as a resolved question, not a closed gap, because nothing here was ever
actually broken.

## 5. Destination terminal

Same `TerminalLegsController`/`TerminalShipmentsController` as section 2 —
`collect`/`handoff`/`release-to-courier` on the receiving side of a leg, confirmed wired
by the same page read. **No gap.**

## 6. Recipient

**Coverage correction (Pam, re-derived against `origin/main`): this section
previously scoped "Recipient" to the anonymous token flow only, which documents 3
of the module's real recipient-facing routes. A second, larger controller —
`ShipmentRecipientController` (`shipping/incoming`), for a genuinely LINKED
recipient account — appeared under no section at all. Both flows are real, both
are distinct (a visitor holding a tracking link vs. a signed-in account that has
claimed a shipment), and both are listed below by name rather than merged, per
the correction.** Cited to Pam's verification; re-traced two rows myself (noted
where, below) rather than copying every line uninspected.

### 6a. Anonymous recipient (holds a tracking link, no account required)

| Step | Route | Screen | Status |
| --- | --- | --- | --- |
| Track by token | `GET shipping/track/:token` | `apps/web` tracking page | wired |
| Claim | `POST shipping/track/:token/claim` | same | wired |
| Delivery / collection code | `POST shipping/track/:token/{delivery,collection}-code/{request,reveal}` | same | wired |

No gap. All exact, literal call sites — 6 literal routes behind these 3 rows
(`claim`, and `{delivery,collection}-code` each have a separate `request` and
`reveal` route).

### 6b. Linked recipient (signed in, has claimed the shipment to their own account)

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| List my incoming shipments | `GET shipping/incoming` | `app/dashboard/incoming/page.tsx:46` (`shippingApi.incoming()`, chained) | CLOSED |
| View one claimed shipment | `GET shipping/incoming/:reference` | `app/dashboard/incoming/[reference]/page.tsx:38-39` (`incomingOne`) | CLOSED |
| View / set my availability window | `GET/PUT shipping/incoming/:reference/availability-window` | `components/shipping/RecipientAvailabilityWindow.tsx:55-56,94`, hosted at `[reference]/page.tsx:80` | CLOSED |
| View my delivery (handoff) code | `GET shipping/incoming/:reference/delivery-code` | `components/shipping/RecipientDeliveryCode.tsx:26-27`, hosted at `[reference]/page.tsx:69` | CLOSED |
| View my collection code | `GET shipping/incoming/:reference/collection-code` | `components/shipping/RecipientCollectionCode.tsx:40-41`, hosted at `[reference]/page.tsx:74` | CLOSED |
| See whether a courier conversation is open | `GET shipping/incoming/:reference/courier-conversation` | `components/shipping/RecipientCourierMessage.tsx:19-20`, hosted at `[reference]/page.tsx:75` | CLOSED |
| **Open / join the courier conversation** | `POST shipping/incoming/:reference/courier-conversation` | *(none)* | **see note below** |

**Re-traced this row myself rather than booking it as a fresh gap, because the
count mattered: `ShipmentRecipientController` (`shipping.controller.ts:236-328`)
has 8 routes, not 9 — direct read, twice, to be sure. The 8th is the POST above,
and it genuinely has no caller anywhere in `apps/web`/`apps/admin`/`apps/mobile`
(`grep -rn "courier-conversation"` finds only the one `GET` wrapper in
`lib/shipping.ts`). That reads exactly like the seeker/job-seeker recently-viewed
shape — a route with no caller — but it is not the same shape underneath, and the
service's own comments say why: `MessagingService.authorize()`
(`messaging.service.ts:427-438`) grants the recipient RELATIONSHIP-based access to
the conversation "even before a participant row exists," so the GET above plus
this relationship check already deliver the full capability (see the open
conversation, reply in it) without the POST ever needing to fire. The POST's own
doc comment (`messaging.service.ts:215-253`) says it exists to give the recipient
"a discovery path" into a conversation they're not an initial member of — but
`RecipientCourierMessage.tsx` ended up solving discovery with the GET read
instead, superseding the join step it was written for. Booked under
"Looks missing but is not" below, not as a gap, on that evidence — not on the
precedent of the other recently-viewed findings alone.**

No other gap on the linked-recipient journey.

## 7. Admin / operations — exceptions, excluded drivers, auto-assign, re-routing

Re-routing and exceptions are covered in section 4 (they're the same screen as leg
management) — not repeated here. "Excluded drivers" and "auto-assign" as the owner
named them belong to a **different system**, already ledgered once this week: they are
`apps/api/src/dispatch/admin-dispatch.controller.ts`'s `admin/deliveries/:id/
{timeline,history,excluded-drivers,auto-assign-preview,proof}` — **marketplace delivery**
dispatch diagnostics, not shipping. Confirmed still missing a UI (no caller in
`apps/admin`) on this fresh read of `origin/main`, same as the ORPHANED-API finding;
**already routed to Phyllis**, not re-dispatching here. Noted so this document doesn't
read as silent on something the owner explicitly asked about by name.

## Looks missing but is not

- **The terminal clerk's whole workspace.** Given how much of this walk turned up gaps
  in the admin console, it's worth saying plainly: `apps/web/app/dashboard/terminal/
  page.tsx` wires all 36 terminal/admin-terminal routes with no gap. This is the
  opposite of a surprise — it matches `docs/EDWARD-DEMO-WORKSPACE-GUIDE.md`, written and
  verified earlier this project — but it's included because "no gap found" against a
  thorough read is exactly the honest, checked answer this document exists to give,
  not an assumption carried over from that guide.
- **Driver-side leg execution** (`driver/shipping-jobs`, 11 routes). Looks orphaned on a
  literal-path grep because five of its own transitions are posted through one dynamic
  `${job.id}/${action.path}` call in `apps/web/app/dashboard/driver/shipping/[id]/
  page.tsx` — reading that file directly found all 11 wired, including
  `pickup-photo/upload`+`confirm` and `report-issue`.
- **Leg exception recovery** (`resolve-exception`, `return-to-sender`, `reroute`,
  `recover-stranded`). All four now have real, shipped UI callers in
  `ExceptionRecovery.tsx`/`ExceptionResolution.tsx` — a leg exception test file's own
  comment records that `resolve-exception` itself was once exactly this kind of gap
  ("had zero UI callers") and was fixed; `recover-stranded`, its narrower sibling added
  later (MDF-1074), got the same fix in PR #1005 — see section 4.
- **`GET terminal/outbound` has no caller, and that is by deliberate design, not an
  oversight.** `apps/web/app/dashboard/terminal/page.tsx:124-126` names the reason in
  its own comment: "the one MDF-700 endpoint deliberately NOT surfaced — the owner
  never named departures, and god was explicit it stays out." Flagged (Pam) only so a
  future pass doesn't rediscover it as a gap — same family as the deprecated-presign
  routes: a documented decision that looks exactly like a defect.
- **`POST shipping/incoming/:reference/courier-conversation` (the linked recipient's
  join/open route) has no caller, and the capability it would provide already works
  without it.** See section 6b for the full trace — the recipient's relationship-based
  authorization in `MessagingService.authorize()` already grants read + reply access
  to the conversation the moment it exists, so the route this ledger might otherwise
  have flagged as a second "write exists, read missing" recently-viewed-shaped gap
  turned out, on inspection, to be a superseded discovery step instead.

## Refresh log

2026-11-30, against `origin/main` at `1ef76253c0dab082a23000256f282af4bf20f696`:
only items this repo can show are now closed, or were never actually open, were
updated; no gap was re-derived and none was added.

- **Section 4 — `recover-stranded`: CLOSED.** PR #1005, merge `9f089ded`.
- **Section 4 — `eligible-operators`: CLOSED.** Same PR #1005/`9f089ded`.
- **Section 4 — `start`: NOT A GAP.** Was always wired, via the same dynamic
  `act(legId, path)` dispatch this ledger already names as a source of false
  negatives elsewhere in this table; corrected the original read rather than
  recording it as newly fixed.
- **Section 3 — driver leg claim: CLOSED.** PR #901, merge `d0dcfd66` (EDW-P3).
- **Checked and still open, unchanged:** `admin/logistics/shipments/:id/cancel`
  (still no caller), `GET admin/logistics/hubs/:id/hours/status` (still no
  caller — `hours-editor.tsx` reads `/hours` and `/hours/exceptions`, neither
  is `/hours/status`), and the marketplace-delivery `excluded-drivers`/
  `auto-assign-preview` diagnostics in section 7 (different system, still
  routed to Phyllis).
- **Not re-checked this pass:** sections 1, 2, 5, 6 and the rest of section 7
  — no dispatch named them as possibly closed, and re-deriving every "no gap"
  verdict on every refresh is exactly the repetitive auditing this refresh is
  meant to avoid repeating.

2026-11-30, against `origin/main` at `e1fbcef1feb79b878a4e92cdea55e9cf0cdf593c`
(coverage correction, not a re-derivation of the above — Pam independently
re-verified sections 1, 2, 5, 6 and the section-7 remainder, all clean, no new
gaps there):

- **Section 6 — scope correction.** The section previously covered only the
  anonymous tracking-token flow (3 rows / 6 literal routes). Split into 6a
  (unchanged) and 6b, adding the 8-route `ShipmentRecipientController`
  (`shipping/incoming`) for a linked recipient account, which the ledger had not
  listed under any section. 7 of 8 close with real callers (Pam's citations,
  re-traced here against the actual source rather than copied uninspected); the
  8th (`POST .../courier-conversation`) has no caller but is resolved as a
  near-miss, not a gap — see 6b and "Looks missing but is not" for why.
- **Near-miss added: `GET terminal/outbound`** — no caller, by the owner's own
  explicit, documented decision (`terminal/page.tsx:124-126`), not an oversight.
