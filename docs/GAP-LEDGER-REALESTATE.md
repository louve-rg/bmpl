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

**Follow-up pass (same standard, same file): the agent and agency journeys.** Read
against `origin/main` at `4b5e65206afd1a39412e0f1aea6a62b7785d49e0` (fresh
`git fetch origin main`; `#1039` had just landed, and `#1041`, `#1043`, `#1044` and
`#1045` — this ledger's own first PR, not yet merged — were all in flight over this
module). Creed walked the same module from the menu inward over the same window and
returned 15/15 WORKS on the agent surface; this pass walks it from the routes, the
same complementary-coverage shape that found the seeker recently-viewed gap above.
One one-sided finding is Creed's, carried forward and cited rather than re-derived
(see the agency section below).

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

## 3. Real-estate agent (`apps/api/src/realestate/agent.controller.ts`, base `real-estate-agent`)

The agent surface reuses the same `listerListingApi('real-estate-agent')` factory as
the owner surface (`apps/web/lib/realestate.ts:954-955`, composed into
`realEstateApi.agentDashboard`) and the same shared components —
`ListerListings`/`ListingManager`/`ImageManager`/`DocumentManager`, and (named
differently from the owner citation but the identical files) `EnquiriesInbox` /
`EnquiryThread` in `ListerEnquiries.tsx` and `ViewingsInbox` in `ListerViewings.tsx`
— each hosted by its own agent dashboard page passing `realEstateApi.agentDashboard`
through the `api` prop. Confirmed by opening each agent host page directly, not by
the shared component's existence alone (the component was already opened once for
the owner section; what's new here is confirming the *agent* page actually passes
the agent base through the prop, rather than assuming a shared component implies a
shared caller).

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| View / update profile | `GET/PUT real-estate-agent/profile` | `app/dashboard/real-estate-agent/profile/page.tsx:40,186` | CLOSED |
| Upload profile photo | `POST profile/photo/upload` → `POST profile/photo` (confirm) | `profile/page.tsx:112` → `uploadAgentPhoto` (`lib/realestate.ts:802-805`) | CLOSED |
| View my assignments | `GET real-estate-agent/assignments` | `app/dashboard/real-estate-agent/assignments/page.tsx:25` | CLOSED |
| Accept / decline an assignment | `POST assignments/:id/accept`, `POST assignments/:id/decline` | `assignments/page.tsx:41-42` | CLOSED |
| List my assigned listings | `GET real-estate-agent/listings` | `components/realestate/ListerListings.tsx` via `api` prop, hosted at `listings/page.tsx:12-13` | CLOSED |
| View / edit an assigned listing | `GET/PATCH real-estate-agent/listings/:id` | `components/realestate/ListingManager.tsx` via `api` prop, hosted at `listings/[id]/page.tsx:14-15` | CLOSED |
| Submit for review / change status | `POST listings/:id/submit`, `POST listings/:id/status` | `ListingManager.tsx` (same lines as the owner citation — one shared component) | CLOSED |
| Upload / manage images | `POST listings/:id/images/upload`, `/images`, `/images/:id/primary`, `/images/reorder`; `DELETE .../images/:id` | `components/realestate/ImageManager.tsx` via `api` prop | CLOSED |
| Upload / open a private document | `POST listings/:id/documents/upload`, `/documents`; `GET .../documents/:id/url` | `components/realestate/DocumentManager.tsx` via `api` prop | CLOSED |
| Work my enquiry pipeline (list / view / reply / close) | `GET real-estate-agent/enquiries(/:id)`, `POST .../reply`, `POST .../close` | `EnquiriesInbox`/`EnquiryThread` (`ListerEnquiries.tsx`), hosted at `enquiries/page.tsx:12-13`, `enquiries/[id]/page.tsx:14-15` | CLOSED |
| Work my viewing pipeline (list / transition) | `GET real-estate-agent/viewings`, `POST .../:id/transition` | `ViewingsInbox` (`ListerViewings.tsx`), hosted at `viewings/page.tsx:12-13` | CLOSED |
| View analytics | `GET real-estate-agent/analytics` | `app/dashboard/real-estate-agent/analytics/page.tsx:18` | CLOSED |

**No gap on the agent's own pipeline.** Every listing-management, enquiry and
viewing route an agent can reach resolves to the same `api`/`lister`-prop-dispatched
components already opened for the owner section — confirmed here by opening the
*agent* page files themselves, since the `#1040`/owner-section lesson is specifically
that the shared component's existence proves nothing about which pages actually wire
it up.

## 4. Agency (same controller — an agency is managed by its member agents, there is no separate agency-actor role)

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| View / create / update my agency profile | `GET/PUT real-estate-agent/agency` | `app/dashboard/real-estate-agent/agency/page.tsx:36,193` | CLOSED |
| Upload agency logo / banner | `POST agency/:kind/upload` → `POST agency/:kind/confirm` | `agency/page.tsx:103` → `uploadAgencyAsset` (`lib/realestate.ts:808-814`) | CLOSED |
| View my agency's members | `GET agency/members` | `components/realestate/AgencyTeam.tsx:21`, hosted at `agency/page.tsx:73` | CLOSED |
| Invite an agent to my agency | `POST agency/members` | `AgencyTeam.tsx:38` | CLOSED |
| Remove a member | `DELETE agency/members/:agentId` | `AgencyTeam.tsx:94,210` | CLOSED |
| Cancel an outstanding invite | `DELETE agency/invites/:id` | `AgencyTeam.tsx:111` | CLOSED |
| View invites sent to me | `GET agency-invites` | `AgencyTeam.tsx:144`, hosted at `agency/page.tsx:85` | CLOSED |
| Accept / decline an invite (join an agency) | `POST agency-invites/:id/accept`, `POST agency-invites/:id/decline` | `AgencyTeam.tsx:156-157` | CLOSED |
| **Assign one of my own listings to my agency, or take it back out** | `POST`/`DELETE real-estate-agent/listings/:id/agency` | *(none)* | **OPEN** |

**OPEN — an agent cannot put a listing under their agency, or take it back out, from
the web app.** `POST`/`DELETE real-estate-agent/listings/:id/agency`
(`agent.controller.ts:137-144`, backed by `AgencyMembersService.assignListing` /
`.unassignListing`) has no caller in `apps/web`, and — unlike the seeker
recently-viewed gap — no client wrapper method for it exists in `realEstateApi`
either (checked `agentDashboard` in `lib/realestate.ts:954-982`: it isn't there).
This is Creed's finding from the menu-side walk, carried forward rather than
re-derived, per dispatch: he reports it parked pending `agencyId`/assignment-status
exposure on the listing payload and his release, not an oversight to fix here. One
user-facing consequence, independently confirmed: `AgentProfile.agencyId`
(`lib/realestate.ts:421`) exists on the *agent's own* profile, but `ManagedProperty`
(the listing payload `ListingManager`/`ImageManager`/`DocumentManager` all read) has
no matching field to tell a UI whether a given listing is already agency-assigned —
so even a button wired to the existing routes would have nothing to decide its own
state from yet.

**No gap otherwise.** Joining an agency (invite → accept) and creating one
(profile upsert) both close; managing members and invites both close.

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
- **The same deprecated-presign shape repeats twice more on the agent/agency
  surface, and is just as deliberate.** `AgentService.presignPhoto`
  (`agent.service.ts:95-96`) and `AgencyService.presignImage`
  (`agency.service.ts:82-83`) carry the identical doc comment and are both
  superseded by the raw-upload routes `uploadAgentPhoto`/`uploadAgencyAsset` use
  (`lib/realestate.ts:802-814`). Their paired `confirm` routes (`POST profile/photo`,
  `POST agency/:kind/confirm`) are not themselves gaps — they're the same route the
  raw-upload flow's confirm step posts to, so they do have a real caller; it's only
  the `presign` half of each pair that's dead and deprecated.
- **There is no `POST real-estate-agent/listings`, and that is correct, not a
  gap.** An agent manages assigned listings only; `listings/page.tsx:18`'s empty
  state reads "Accept an assignment to start managing a listing." Confirmed no such
  route exists in `agent.controller.ts` at all — this is the authorization model
  working as designed, not a missing route.
