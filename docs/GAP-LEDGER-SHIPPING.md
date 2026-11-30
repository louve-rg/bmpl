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

| Step | Route | Screen | Status |
| --- | --- | --- | --- |
| Track by token | `GET shipping/track/:token` | `apps/web` tracking page | wired |
| Claim | `POST shipping/track/:token/claim` | same | wired |
| Delivery / collection code | `POST shipping/track/:token/{delivery,collection}-code/{request,reveal}` | same | wired |

**No gap.** All exact, literal call sites.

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
