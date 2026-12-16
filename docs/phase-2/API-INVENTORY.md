# Marketplace — API Inventory

All routes are under the `/api` prefix. Auth column: **Public** (no auth),
**VENDOR** (`@Roles('VENDOR')`, owner-scoped), or a **permission** name
(`@RequirePermission`). See the machine-readable [OpenAPI spec](../openapi/marketplace.yaml).

## Standard conventions
- **Validation error** (`400`): `{ "message": "Validation failed", "errors": [{ "path", "message" }] }`.
- **Other errors**: Nest default `{ "statusCode", "message", "error" }` — `401` unauth,
  `403` forbidden, `404` not found/not owned, `409` conflict.
- **Paginated list** (public products): `{ total, page, pageSize, items: [...] }`.
  Query: `page` (≥1, default 1), `pageSize` (1–48, default 24).
- **Mutations** require the CSRF token (browser) — handled by the web/admin API clients.
- Money fields are integer **minor units** (cents).

## Public — `@Public()`
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/marketplace/categories` | visible category tree |
| GET | `/api/marketplace/vendors` | approved vendor directory · `?q=&district=` |
| GET | `/api/marketplace/vendors/:slug` | storefront (info, hours, locations, featured products, categories) |
| GET | `/api/marketplace/products` | catalog search · `?q=&categoryId=&vendorSlug=&featured=&inStock=&priceMin=&priceMax=&sort=&page=&pageSize=` |
| GET | `/api/marketplace/products/:slug` | product detail (gallery, options, variants, availability) |

`sort` ∈ `relevance | newest | price_asc | price_desc | featured`. `categoryId`
filters the whole subtree. Prices in the query are **cents**.

## Vendor — `@Roles('VENDOR')` (owner-scoped)
**Profile & storefront**
| Method | Path |
|---|---|
| GET/POST/PATCH | `/api/vendor/profile` |
| POST | `/api/vendor/profile/submit` |
| PATCH | `/api/vendor/settings` |
| POST | `/api/vendor/profile/locations` · PATCH/DELETE `…/locations/:id` |
| PUT | `/api/vendor/profile/hours` (replace-all) |
| POST | `/api/vendor/profile/logo/presign` ⛨ · `/logo/confirm` |
| POST | `/api/vendor/profile/banner/presign` ⛨ · `/banner/confirm` |

**Products**
| Method | Path |
|---|---|
| GET/POST | `/api/vendor/products` (POST creates a **PUBLISHED** product — no review step) |
| GET/PATCH/DELETE | `/api/vendor/products/:id` |
| POST | `/api/vendor/products/:id/archive` · `/unarchive` |

**Images** (`/api/vendor/products/:productId/images`)
| Method | Path |
|---|---|
| GET | `` (list) |
| POST | `/presign` ⛨ · `/confirm` · `/reorder` · `/:imageId/primary` |
| PATCH/DELETE | `/:imageId` |

**Options & variants** (`/api/vendor/products/:productId`)
| Method | Path |
|---|---|
| GET | `/variants` (options + variants view) |
| POST | `/options` · `/options/:optionId/values` · `/variants` |
| PATCH | `/variants/:variantId` |
| DELETE | `/options/:optionId` · `/option-values/:valueId` · `/variants/:variantId` |

**Inventory** (`/api/vendor/products/:productId/inventory`, `?variantId=` targets a variant)
| Method | Path |
|---|---|
| GET | `` · `/history` |
| PATCH | `` (settings: threshold/unlimited/backorders) |
| POST | `/adjust` (delta + reason, writes history + audit) |

⛨ = stricter per-IP rate limit (`@StrictThrottle`).

## Cart — `@Roles('CUSTOMER')` (self-scoped, Phase 3 · M9)
Every authenticated customer has one active cart. All routes act on the caller's
own cart only — there is **no admin or vendor surface** onto customer carts and
**no approval/moderation** anywhere in the flow. Prices are recomputed server-side
on every call; no inventory is reserved.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/cart` | active cart, grouped by vendor (prices + availability re-validated) |
| POST | `/api/cart/items` | add `{ productId, variantId?, quantity }` (merges onto an identical line) |
| PATCH | `/api/cart/items/:itemId` | set a line's quantity (≥1) |
| DELETE | `/api/cart/items/:itemId` | remove a line |
| DELETE | `/api/cart` | clear the cart |

Add/update reject an unpublished product or inactive storefront (`409`), a
required/invalid variant (`400`), and insufficient stock (`409`). `GET` never
throws for a stale cart — each line carries `issues[]` / `purchasable` /
`priceChanged` flags instead. Response is the full `Cart` (see OpenAPI `Cart`).

## Orders & checkout (Phase 3 · M10)
**Customer** — `@Roles('CUSTOMER')`, self-scoped:
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/checkout` | cart → PENDING order (transactional; reserves inventory; clears cart). Body: `{ vendors:[{vendorProfileId, deliveryMethod, customerNotes?}], deliveryAddress? }` |
| GET | `/api/orders` | own order history |
| GET | `/api/orders/:id` | own order detail |

**Vendor** — `@Roles('VENDOR')`, owner-scoped:
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/vendor/orders` | the vendor's own vendor orders |
| GET | `/api/vendor/orders/:id` | vendor order detail (+ customer name / delivery address) |

Checkout rejects an empty cart (`400`), an unpublished product / inactive storefront / disabled variant (`409`), and insufficient stock (`409`) — any failure rolls the whole transaction back (no order, no reservation, cart intact). Prices are recomputed + **snapshotted**; the client sends no prices. No tax/shipping/fees. Checkout also creates the **payment + wallet-hold foundation** (M11, no money moves) and accepts an optional **`Idempotency-Key`** header (a duplicate retry replays the same order/payment).

## Payments (Phase 3 · M11 — foundation, read-only)
**Customer** — `@Roles('CUSTOMER')`, self-scoped:
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/payments` | own payment history |
| GET | `/api/payments/for-order/:orderId` | the payment for one of the customer's orders |
| GET | `/api/payments/:id` | payment detail (holds, ledger refs, events) |
| GET | `/api/payments/:id/status` | lightweight status |

No capture/debit/settlement endpoints. Payments are created by checkout (CREATED→PENDING) with a soft `WalletHold` (HELD) and a PENDING `LedgerReference`.

## Wallet authorization & escrow (Phase 3 · M12 — first real money movement)
Money moves **only** customer↔escrow, via balanced double-entry.
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/payments/:id/authorize` | authorize a PENDING payment from the wallet (customer→escrow); PENDING→AUTHORIZED. Idempotent. On validation failure the order rolls back atomically (payment FAILED, order CANCELLED, hold + reservation released), no money moved |
| GET | `/api/wallet/transactions/:id` | a wallet transaction the caller is party to |

Validation: wallet exists / active / correct currency / sufficient balance / not locked / not suspended. Vendor balances are never touched.

## Admin — `@RequirePermission(...)`
| Method | Path | Permission |
|---|---|---|
| GET | `/api/admin/orders` · `/:id` | `orders.read` (read-only; no editing) |
| POST | `/api/admin/orders/:id/release-reservations` | `orders.manage` (M10.1; idempotent; releases an order's inventory reservations + wallet hold, cancels the payment — no money moves) |
| GET | `/api/admin/payments` · `/:id` | `payments.read` (M11; read-only; + holds/events/ledger refs) |
| GET | `/api/admin/payments/stale-holds` | `payments.read` (read-only preview for the stale-hold sweep; filters by hold status + `heldAt` age, server-computed total + server-enforced page size) |
| GET | `/api/admin/wallet/transactions` · `/accounts` · `/users/:userId/accounts` | `wallet.read` (M12; read-only ledger + escrow/system balances + one user's own wallet account(s)) |
| GET/POST | `/api/admin/categories` | `categories.manage` |
| PATCH/DELETE | `/api/admin/categories/:id` | `categories.manage` |
| GET | `/api/admin/vendors` `?status=` · `/:id` | `vendors.read` |
| POST | `/api/admin/vendors/:id/approve\|reject\|suspend\|restore` | `vendors.moderate` |
| GET | `/api/admin/products` `?status=` · `/:id` | `products.read` |
| POST | `/api/admin/products/:id/approve\|reject\|suspend\|restore` | `products.moderate` |

Reject requires a reason (`note`); moderation writes a review-trail row + audit +
a vendor notification.

`approve`/`reject` are inert under the current create path: `POST
/api/vendor/products` (above, :43) publishes directly with no review step, so
no product reaches `PENDING_REVIEW` through live traffic. The two routes still
exist for any `PENDING_REVIEW` row that predates that path. `suspend`/`restore`
are unaffected — they act on `PUBLISHED`/`SUSPENDED` products, which the live
path does produce.
