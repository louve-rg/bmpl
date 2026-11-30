# GAP-LEDGER-MARKETPLACE

Verified against a freshly fetched `origin/main` at `2a6f1420` (2026-11-29), never
the shared stale checkout. Method: same as `GAP-LEDGER.md` / `GAP-LEDGER-SHIPPING.md`
— every API route in `apps/api/src/{cart,orders,products,reviews,vendor,settlement,
engagement,discovery}` matched against a real call site in `apps/web`/`apps/admin`/
`apps/mobile`, first by exact literal path, then by wildcarding one dynamic segment
to catch shared-component verb/base interpolation. **A match from the wildcard pass
is a candidate, not a confirmed caller** — every one below was opened and read
before being called real or a gap; two of them turned out to be false positives
(see "Looks missing but is not" and the test-mode finding under Admin/ops).

Real-money activation is frozen. Settlement, vendor earnings and driver-earnings
surfaces exist, are wired, and are correctly **read-only views** with no
balance-writing control anywhere in their UI — exactly what the freeze requires.
Noted as built, not pitched as gaps.

## 1. Shopper

| Step | Route(s) | Screen | Status |
| --- | --- | --- | --- |
| Browse / search storefront | `apps/api/src/discovery/*` | storefront + search UI | **wired** |
| Open a product | `products/:slug` (public) | `apps/web/app/products/[slug]` | **wired** |
| Compare | — (client-side only, no API) | — | n/a |
| Save (wishlist) | `apps/api/src/engagement/*` | wishlist UI | **wired** |
| Cart | `apps/api/src/cart/*` | cart UI | **wired** |
| Checkout | `POST checkout` | `apps/web/app/checkout/page.tsx` | **wired** |

**No gap.** Every step of the shopper journey has a real caller.

## 2. Vendor — store and product management

| Action | Route | Caller | Status |
| --- | --- | --- | --- |
| Store profile, locations, weekly hours | `vendor/profile*`, `vendor/profile/hours` (PUT) | `apps/web/app/dashboard/store/page.tsx` | **wired** |
| Logo / banner upload | `vendor/profile/{logo,banner}/upload` + `/confirm` | same page, `upload()` | **wired** |
| Products, variants, pricing, publish/unpublish | `vendor/products/*`, `/archive`, `/unarchive` | `apps/web/app/dashboard/products/page.tsx` | **wired** |
| Product images | `vendor/products/:id/images/{upload,replace-file,reorder}` | `BrandImageSlot.tsx` via `uploads.ts` | **wired** |
| Stock adjust + settings | `vendor/products/:id/inventory` (GET/PATCH), `/adjust`, `/locations/:id/adjust` | inventory UI | **wired** |

**Gaps:**
- **Vendor cannot set a date-specific store-hours exception** (holiday closure, early close). `POST/DELETE vendor/profile/hours/exceptions(/:id)` — `apps/api/src/vendor/vendor.controller.ts:116-127` — has zero caller anywhere in `apps/web`. The weekly-hours editor (`PUT .../hours`) is wired; the exception pair next to it in the same controller is not. **Already routed to Oscar from ORPHANED-API — not re-dispatching, carried forward for completeness.** Size: small.
- **Vendor cannot see their own product's stock-adjustment history.** `GET vendor/products/:id/inventory/history` — `apps/api/src/products/product-inventory.controller.ts:53` — no caller; the adjust/settings/locations endpoints on the same controller are all wired. **Already routed to Oscar from ORPHANED-API — carried forward, not new.** Size: small.
- **Vendor cannot respond to a review of their store/product.** `POST vendor/reviews/:id/response` — `apps/api/src/reviews/reviews.controller.ts:102` — zero hits anywhere for the `vendor/reviews` family. **Already routed to Oscar from ORPHANED-API — carried forward, not new.** Size: medium (it's the only vendor-facing reputation control with no UI at all).

**Dead, not a gap:** `vendor/profile/{logo,banner}/presign` and `vendor/products/:id/images/{presign,confirm}` — all four are the repo-wide presign-superseded-by-server-side-upload convention (same shape as ORPHANED-API's 10 dead presign routes). Confirmed by reading `uploads.ts` and `store/page.tsx`: both flows call `/upload` (+`/confirm` for the vendor logo/banner pair) directly, never `/presign`.

## 3. Vendor — order side

| Action | Route | Caller | Status |
| --- | --- | --- | --- |
| See orders, accept | `vendor/orders` (GET), `:id` (GET) | `apps/web/app/dashboard/orders` (vendor view) | **wired** |
| Decline a vendor-order | `vendor/orders/:id/decline` | same | **wired** |
| Fulfil (start preparing, mark ready) | `:id/start-preparing`, `:id/ready` | `VendorPickupPanel.tsx` | **wired** — `:id/ready` is the **unified** endpoint for both delivery methods; marking ready is what starts automatic dispatch for a DELIVERY order |
| Pickup handoff | `:id/confirm-pickup` | `VendorPickupPanel.tsx`, `orders.ts` | **wired** |
| Earnings / settlement | `vendor/settlements`, `vendor/settlements/:id` | `apps/web/app/dashboard/settlements/page.tsx` | **wired, read-only** (money-freeze compliant) |

**No new gap.** `vendor/orders/:id/ready-for-pickup` has no caller but is the controller's **own documented `@deprecated`** route — superseded by `:id/ready`, which already handles both pickup and delivery. `VendorPickupPanel.tsx`'s own file comment states this explicitly. Not a gap; listed in "Looks missing but is not."

## 4. Buyer — post-purchase

| Action | Route | Caller | Status |
| --- | --- | --- | --- |
| Order history, track, receive | `orders` (GET), `:id` (GET), pickup-pin | `apps/web/lib/orders.ts` | **wired** |
| Cancel own order | `orders/:id/cancel` | `apps/web/lib/orders.ts` | **wired** |
| Review (text) | `reviews` (POST), `:id` (PATCH), `eligible`, `mine` | `apps/web/app/dashboard/reviews/page.tsx` | **wired** |
| Settlement status of own order | `orders/:id/settlement` | `apps/web/lib/orders.ts` | **wired, read-only** |
| Report a review (closest thing to a buyer-side dispute) | `reviews/:id/report` | — | see gap below |

**Gap:**
- **A buyer cannot attach a photo to a review.** `POST reviews/media/presign` — `apps/api/src/reviews/reviews.controller.ts:69` — zero callers anywhere in `apps/web`. Read the write-review form directly (`CustomerReviewsPage` / `EligibleItem` in `apps/web/app/dashboard/reviews/page.tsx`): rating, title, body — no image field at all. Unlike the logo/banner/product-image presign routes, there is **no sibling `/upload` route** for review media — this isn't the dead-presign convention, the whole image-attachment feature has no frontend. Size: medium. **New, unassigned.**

**Note on "dispute or return":** there is no separate dispute module (`apps/api/src/*` has no `disputes` directory). A buyer's two real levers are `orders/:id/cancel` (wired) and `reviews/:id/report` → admin `reports/:id/resolve` (wired, see §5). Both work end to end; there is no missing "dispute" feature, just no feature by that name.

## 5. Admin / operations

| Action | Route | Caller | Status |
| --- | --- | --- | --- |
| Product moderation (approve/reject/suspend/restore) | `admin/products/:id/{approve,reject,suspend,restore}` | `ProductModeration.tsx` | **wired** — confirmed by direct read, not the grep match alone |
| Vendor approval/suspension | `admin/vendors/:id/{approve,reject,suspend,restore}` | `VendorModeration.tsx` | **wired** — confirmed by direct read |
| Order intervention (release reservations, cancel) | `admin/orders/:id/{release-reservations,cancel}` | `OrderResolution.tsx` (admin order detail) | **wired** |
| Review moderation + report resolution | `admin/reviews/:id/moderate`, `admin/reviews/reports/:id/resolve` | `apps/admin/app/dashboard/reviews/page.tsx` | **wired** |
| Settlement ops (reconciliation, accounts, exceptions, fee config) | `admin/settlements/*` | `apps/admin/app/dashboard/settlements/page.tsx` | **wired, inert by design** — fee-config write exists but moves no real money; reconciliation/accounts/exceptions are read-only. Money-freeze compliant, noted not flagged. |

**Gaps:**
- **Admin cannot override-confirm a stuck pickup collection.** `POST admin/orders/vendor-orders/:vendorOrderId/confirm-pickup` — `apps/api/src/orders/admin-orders.controller.ts:61` — documented in its own comment as "Admin override to confirm a pickup collection (reason required)". No caller anywhere in `apps/admin`. The admin order detail page (`OrderResolution.tsx`) wires release-reservations and cancel from the *same* controller, but not this one. Size: small. **New, unassigned.**
- **Admin cannot toggle a vendor's `isTest` flag.** `PATCH admin/vendors/:id/test-mode` — `apps/api/src/vendor/admin-vendors.controller.ts:38` — **my own near-miss, caught before finalizing**: the wildcard matcher reported this as resolved against `VendorModeration.tsx`, because that file literally contains the matched route-family text. Reading the file directly (same pass as the approve/reject/suspend/restore check above) showed its `run()` function only handles `'approve'|'reject'|'suspend'|'restore'` — no `test-mode` case anywhere. The real match was a *different* feature in a different domain: `admin/passengers/{drivers,providers}/:id/test-mode` on the passenger pages. Same trap god named in both prior ledgers (a shared literal segment matching an unrelated route), caught the same way — by opening the real file instead of trusting the match. Size: small. **New, unassigned.**

## Looks missing but is not

- **Wishlist, browse/search, cart** (`engagement`, `discovery`, `cart` modules) — not audited by either prior ledger; checked fresh here and fully wired, no gap on the shopper side.
- **`vendor/orders/:id/ready-for-pickup`** — looks dead by the grep, and *is* dead, but deliberately: the controller's own `@deprecated` tag and `VendorPickupPanel.tsx`'s comment both confirm `:id/ready` replaced it for both delivery methods. Not an oversight.
- **`vendor/profile/{logo,banner}/presign` and `vendor/products/:id/images/{presign,confirm}`** — look like 6 separate missing upload flows; are one already-known convention (dead presign, superseded by direct server-side upload), confirmed by reading `uploads.ts` and `store/page.tsx` rather than trusting the route list.
- **`admin/vendors/:id/test-mode`** — see the Admin/ops gap above; the wildcard matcher's false positive is documented there by name rather than quietly fixed.
- **Settlement, vendor-earnings, driver-earnings, and admin fee-config surfaces** — exist and are wired, not stubs. Money-freeze compliant: every write is config (fee schedule) or operational (reconciliation retry), never a balance write. Not gaps; listed so no one re-pitches building them.
- **Marketplace "dispute"** — no feature by that name exists or is missing; `orders/:id/cancel` (buyer) and the review-report → admin-resolve pipeline (both sides) already cover it end to end.

## Summary

6 real gaps, all small-to-medium: 3 carried forward from ORPHANED-API (vendor hours
exceptions, inventory history, vendor review reply — already routed to Oscar, not
re-dispatching) and 3 new, unassigned (buyer review-photo attachment; admin
pickup-confirm override; vendor test-mode toggle). No gap at all on the shopper,
vendor-order-fulfilment, or admin-moderation actors.
