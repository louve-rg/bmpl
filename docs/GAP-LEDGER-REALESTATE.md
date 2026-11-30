# Gap ledger: the Real Estate module

Read against `origin/main` at `2c56a48b812fa27132a9dc1e9ffc1d20aa3bbbf4` (fresh
`git fetch origin main`; not a cached checkout — `#1032`, `#1035`, `#1037` and `#1027`
all landed in this module the same night this was written, so an older checkout would
show gaps that are already closed). Read-only throughout — no mutation, no code
change, nothing in `apps/web` touched (Creed owns it and is actively working in it).

**The standard: a step is CLOSED only when both sides can be cited** — the server
route AND the real caller that reaches it. Not "the endpoint exists." Not "the page
exists." A dynamically built path (e.g. a component posting to a path handed to it by
the server, or a value passed through a shared `lister`/`api` prop rather than called
by a literal name at the call site) still counts as a caller once the actual
call-through is read, the same way the shipping ledger's `act(legId, path)` dispatch
did — checked for that shape before anything below was booked OPEN.

Scope, per dispatch: **the seeker and property-owner journeys only.** The module has
two more actors (agent, agency) not covered by this pass — ship two actors verified
to this standard rather than four skimmed.

No business data, valuation or currency-conversion was invented or exercised; nothing
here reads or depends on any specific listing's real content.

## 1. Seeker (`apps/api/src/realestate/{property-seeker,property-public}.controller.ts`)

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| Search / browse | `GET properties` | `apps/web/app/properties/page.tsx:48` (server component, literal path) | CLOSED |
| View a listing | `GET properties/:slug` | `apps/web/app/properties/[slug]/page.tsx:33` | CLOSED |
| Compare up to 4 listings | `GET properties/:slug` ×N | `apps/web/app/properties/compare/page.tsx:54` | CLOSED |
| Browse agents / view one | `GET properties/agents`, `GET properties/agents/:slug` | `apps/web/app/properties/agents/page.tsx:27`, `apps/web/app/properties/agents/[slug]/page.tsx:14` | CLOSED |
| Browse agencies / view one | `GET properties/agencies`, `GET properties/agencies/:slug` | `apps/web/app/properties/agencies/page.tsx:26`, `apps/web/app/properties/agencies/[slug]/page.tsx:13` | CLOSED |
| Save / unsave a listing | `POST`/`DELETE properties-seeker/saved/:listingId` | `components/realestate/SaveButton.tsx:58-59` | CLOSED |
| See which listings are saved | `GET property-seeker/saved/ids` | `SaveButton.tsx:40` (heart state) | CLOSED |
| View the saved-listings list | `GET property-seeker/saved` | `app/dashboard/properties/saved/page.tsx:17` | CLOSED |
| Record a view (write) | `POST property-seeker/recently-viewed/:listingId` | `components/realestate/RecentlyViewedTracker.tsx:9`, fired on every detail-page visit | CLOSED |
| **See the recently-viewed list (read)** | `GET property-seeker/recently-viewed` | *(none)* | **GAP** |
| Save a search + alerts toggle / remove | `POST/PATCH/DELETE saved-searches` (kind `PROPERTIES`) | `components/realestate/SaveSearchButton.tsx:32`, `SavedSearches.tsx:17,29,38`, hosted at `dashboard/properties/saved/page.tsx:33` | CLOSED |
| Inquire about a listing | `POST property-seeker/enquiries` | `components/realestate/EnquiryForm.tsx:28` | CLOSED |
| Open the enquiry conversation | `POST property-seeker/enquiries/:id/conversation` | `EnquiryForm.tsx:50` and `app/dashboard/properties/enquiries/[id]/page.tsx:43` | CLOSED |
| View my enquiries / one enquiry | `GET property-seeker/enquiries`, `GET property-seeker/enquiries/:id` | `app/dashboard/properties/enquiries/page.tsx:23`, `enquiries/[id]/page.tsx:27` | CLOSED |
| Request a viewing | `POST property-seeker/viewing-requests` | `components/realestate/ViewingRequestForm.tsx:28` | CLOSED |
| View my viewing requests | `GET property-seeker/viewing-requests` | `app/dashboard/properties/viewings/page.tsx:24` | CLOSED |
| Cancel a viewing request | `POST property-seeker/viewing-requests/:id/cancel` | `viewings/page.tsx:38` | CLOSED |
| Report a listing | `POST property-seeker/report/:listingId` | `components/realestate/ReportDialog.tsx:25` | CLOSED |

**GAP — a seeker can never see their own recently-viewed list.**
`GET property-seeker/recently-viewed`
(`apps/api/src/realestate/property-seeker.controller.ts:52-55`, backed by
`PropertyDiscoveryService.listRecentlyViewed`) has no caller anywhere in `apps/web`.
The *write* half works everywhere — `RecentlyViewedTracker` fires
`POST .../recently-viewed/:listingId` on every detail-page view, so the server is
building a real, per-user history — but nothing ever reads it back. Checked
specifically for the marketplace's own, unrelated "recently viewed" feature
(`apps/web/app/wishlist/page.tsx:65`, `lib/saved.ts:101`) to make sure this wasn't a
same-name false match: it is a different namespace (`savedApi`, products, filtered on
`.product`), not this one. Size: **small** (one list screen or a section on the saved
page, reusing `PropertyCard` and the already-correct client method,
`realEstateApi.seeker.recentlyViewed()`, `lib/realestate.ts:915`).

## 2. Property owner (`apps/api/src/realestate/property-owner.controller.ts`)

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| View / update profile | `GET/PUT property-owner/profile` | `app/dashboard/property-owner/profile/page.tsx:40,115` | CLOSED |
| List my listings | `GET property-owner/listings` | `components/realestate/ListerListings.tsx:41`, via `realEstateApi.owner` passed as `api` prop at `listings/page.tsx:13` | CLOSED |
| Create a listing | `POST property-owner/listings` | `app/dashboard/property-owner/listings/new/page.tsx:30` | CLOSED |
| View / edit one listing | `GET/PATCH property-owner/listings/:id` | `components/realestate/ListingManager.tsx:77,187`, hosted at `listings/[id]/page.tsx:15` | CLOSED |
| Submit for review | `POST property-owner/listings/:id/submit` | `ListingManager.tsx:140` | CLOSED |
| Change status (under offer / sold / rented / withdraw / archive) | `POST property-owner/listings/:id/status` | `ListingManager.tsx:145-165` | CLOSED |
| Assign an agent | `POST property-owner/listings/:id/assign-agent` | `listings/[id]/page.tsx:20` → `components/realestate/AssignAgent.tsx` via `ListingManager.tsx:200` | CLOSED |
| Revoke an agent assignment | `POST property-owner/listings/:id/assignments/:assignmentId/revoke` | `listings/[id]/page.tsx:21` → `components/realestate/RevokeAgentControl.tsx` via `ListingManager.tsx:214-217` | CLOSED |
| Upload / set primary / reorder / delete an image | `POST property-owner/listings/:id/images/upload`, `/images`, `/images/:id/primary`, `/images/reorder`; `DELETE .../images/:id` | `components/realestate/ImageManager.tsx:55,74,123,127` (prop named `lister`) | CLOSED |
| Upload a private document / get a signed URL | `POST property-owner/listings/:id/documents/upload`, `/documents`; `GET .../documents/:id/url` | `components/realestate/DocumentManager.tsx:51,64` | CLOSED |
| View my enquiries / one enquiry / reply / close | `GET property-owner/enquiries(/:id)`, `POST .../reply`, `POST .../close` | `components/realestate/ListerEnquiries.tsx:127,148,160`, hosted at `enquiries/page.tsx:13` | CLOSED |
| View my viewing requests / transition one | `GET property-owner/viewings`, `POST .../:id/transition` | `components/realestate/ListerViewings.tsx:40,91`, hosted at `viewings/page.tsx:13` | CLOSED |
| View analytics | `GET property-owner/analytics` | `app/dashboard/property-owner/analytics/page.tsx:18` | CLOSED |

**No gap on the owner journey.** Every route in `property-owner.controller.ts` has a
real caller, confirmed by reading the component, not by the existence of a client
wrapper function — `ListerListings`/`ListingManager`/`ImageManager`/`DocumentManager`/
`ListerEnquiries`/`ListerViewings` receive `realEstateApi.owner` (or its individual
methods) through an `api`/`lister` prop rather than calling it by a literal name at
the page level, which is exactly the shape a plain grep on the page file alone would
miss — confirmed by opening each shared component directly, the same discipline
`#1040` used for the shipping ledger's dynamic-dispatch traps.

## Looks missing but is not

- **`listings/:id/documents` (the standalone document-list endpoint) has no caller,
  and that is correct, not a gap.** `DocumentManager.tsx:35` reads `listing.documents`
  straight off the `ManagedProperty` object the page already has from
  `getListing`/`managedDetail` — which embeds the full documents array itself
  (`apps/api/src/realestate/properties.service.ts:734,790`). The capability (an owner
  seeing their own documents) works; the dedicated GET route for it
  (`properties.service.ts:451`) is simply redundant, not broken.
- **A single viewing-request's detail route (`GET property-seeker/viewing-requests/:id`,
  the client's `seeker.viewing(id)`) has no caller, and nothing is missing for it.**
  `app/dashboard/properties/viewings/page.tsx` renders every field a seeker needs —
  property title, dates, status, cancel — straight off the list (`ViewingCard`), and
  cancel acts by id without a prior detail fetch. Unlike the enquiry flow (which has a
  real per-item detail page for its conversation thread), there is nothing on a single
  viewing that the list doesn't already show.
- **`presignImage`/`presignDocument` (`properties.service.ts:351-352,425-426`) have no
  caller, and that is deliberate, not an oversight.** Both are marked `@deprecated` in
  their own doc comment — "the browser PUT is cross-origin and fails as 'Load
  failed'" — and superseded by the raw-body `uploadImage`/`uploadDocument` routes,
  which are the ones every real caller above uses.
