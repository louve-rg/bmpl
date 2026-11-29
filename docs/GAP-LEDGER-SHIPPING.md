# Gap ledger: the shipping and logistics journey

Read against `origin/main` at `59355c16f5e318a8759a2a6f42cbad136de185fb` (fresh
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
| **Claim a leg nobody accepted** | `POST driver/jobs/legs/:id/claim` | *(none)* | **GAP** |
| Pickup / in-transit / arriving / handoff | `POST driver/shipping-jobs/:id/{pickup,in-transit,arriving,handoff}` | same page, via a dynamic `action.path` dispatch — confirmed by reading the page, not just the pattern | wired |
| Pickup-evidence photo | `POST driver/shipping-jobs/:id/pickup-photo/{upload,confirm}` | same page | wired |
| Report an issue | `POST driver/shipping-jobs/:id/report-issue` | same page | wired |

**GAP — driver cannot claim an abandoned leg.** `POST driver/jobs/legs/:id/claim`
(`apps/api/src/dispatch/driver-jobs.controller.ts:120`, comment: "claim a shipment
courier LEG automatic dispatch has given up on") has no caller anywhere in `apps/web`.
The driver's claimable-jobs list (`apps/web/app/dashboard/driver/claimable/page.tsx`)
reads a server-provided `claim.claimPath` per item rather than templating a literal
path, which is exactly why a plain grep would miss this either way — confirmed by
reading that page directly. **Already surfaced in ORPHANED-API and routed to Jim** as a
possible second root cause alongside his eligibility finding; not re-dispatching it here.
Size: **small** (one button + the one already-built endpoint).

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
| **See which operators are eligible before picking one** | `GET admin/logistics/legs/:id/eligible-operators` | *(none)* | **GAP** |
| Set a leg's carrier/operator | `POST admin/logistics/legs/:id/operator` | `[reference]/page.tsx`, picks from the full unfiltered provider list | wired, but see the gap above |
| Depart / arrive / handoff / release to courier | `POST admin/logistics/legs/:id/{depart,arrive,handoff,release-to-courier}` | `[reference]/page.tsx` | wired |
| **Start a leg** | `POST admin/logistics/legs/:id/start` | *(none)* | **GAP, unclear why** |
| Flag an exception | `POST admin/logistics/legs/:id/exception` | `components/logistics/ExceptionResolution.tsx` | wired |
| Resume / release driver after an exception | `POST admin/logistics/legs/:id/resolve-exception` | `components/logistics/ExceptionRecovery.tsx` | wired |
| Return to sender / reroute | `POST admin/logistics/legs/:id/{return-to-sender,reroute}` | `ExceptionResolution.tsx` | wired |
| **Recover a leg stranded by its own shipment's resolution** | `POST admin/logistics/legs/:id/recover-stranded` | *(none)* | **GAP — the standout finding of this ledger** |
| Cancel a shipment | `POST admin/logistics/shipments/:id/cancel` | *(none)* | **GAP** (already found in ORPHANED-API, routed to Phyllis) |
| See a hub's open/closed status | `GET admin/logistics/hubs/:id/hours/status` | *(none)* | **GAP** (already found in ORPHANED-API, routed to Phyllis) |

**GAP — a leg stranded by its own shipment's resolution has no way out of the admin
console.** `POST admin/logistics/legs/:id/recover-stranded`
(`apps/api/src/shipping/shipping.controller.ts:929`) exists specifically because
`resolve-exception` *refuses* this one case by design — its own comment (MDF-1074)
says so: "the one way out of a leg stranded because its OWN shipment was already
resolved another way (returned/rerouted) — `resolve-exception` above refuses both of
its resolutions for exactly this leg, by design." `ExceptionRecovery.tsx` implements
RESUME and RELEASE_DRIVER against `resolve-exception` only; nothing in `apps/admin` or
`apps/web` calls `recover-stranded`. If Edward's leg landed in this specific state —
its shipment already returned or rerouted while the leg itself was still mid-flight —
there is today **no button anywhere that can move it off "stranded."** This is the
single most load-bearing finding in this ledger: it sits exactly at the step the owner
named as broken, it is a real endpoint built for a named, specific failure mode, and it
is completely unreachable. Size: **small** (one more action in `ExceptionRecovery.tsx`,
same shape as RESUME/RELEASE_DRIVER).

**GAP — operator assignment has no eligibility check, unlike driver assignment.**
`eligible-operators`'s own comment calls itself "the check an admin runs immediately
before `setOperator`" — but the operator picker in `[reference]/page.tsx` (line ~756)
is populated from the full, unfiltered `GET admin/logistics/providers` list fetched on
page load, never from `eligible-operators`. The parallel driver flow does this
correctly (`LegAssignModal` calls both `eligible-drivers` and `excluded-drivers` before
offering a choice); the operator flow was never given the same treatment. Size:
**small** (swap the picker's source list; the filtering logic already exists server-side).

**`start` — genuinely no caller found, purpose unclear from this read.** Distinct from
`depart` (both exist, both `logistics.operate`-gated, no comment explains the
difference, and no UI calls either `start` specifically — only `depart`). Flagging
rather than guessing what it's for.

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
- **Leg exception recovery** (`resolve-exception`, `return-to-sender`, `reroute`).
  These three have their own real, already-shipped components
  (`ExceptionRecovery.tsx`, `ExceptionResolution.tsx`) — a leg exception test file's own
  comment records that `resolve-exception` itself was once exactly this kind of gap
  ("had zero UI callers") and was fixed. `recover-stranded`, its narrower sibling added
  later (MDF-1074), was not given the same fix — see section 4.
