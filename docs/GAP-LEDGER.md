# Gap ledger: Real Estate and Belize Connect

Read against `origin/main` at `12ffb9dd9d8cd4200ef2110ffd7901fe3f548520` (fetched fresh;
not the `C:/GSP/BMPL` checkout, which is ~40 commits behind). Every line below was
confirmed by reading the controller that defines the route and the frontend file(s) that
would call it — never by a grep returning zero alone. Where a path-matching script was
used as a first pass, every one of its hits was hand-verified before being trusted,
because a wildcarded path segment can match a *different* route that happens to share a
prefix — e.g. a pattern built to catch `GET /admin/properties/agencies` by wildcarding the
word "agencies" also matches `GET /admin/properties/${kind}/${id}`'s literal `${kind}`
interpolation, which made that route look used when nothing calls it. Three other
wildcard "hits" turned out to be exactly this kind of false positive and are called out
below rather than silently trusted.

Benchmarks, per the owner: **501 Properties** for Real Estate, **Work in Belize** for
Belize Connect.

## Real Estate

### What a user cannot do

1. **An agency manager cannot build or manage their agent team from the UI — no screen to
   invite an agent, see a pending invite, remove a member, or accept/decline/leave as the
   invited agent.** Endpoints: `GET/POST real-estate-agent/agency/members`,
   `DELETE real-estate-agent/agency/members/:agentId`,
   `DELETE real-estate-agent/agency/invites/:id`, `GET real-estate-agent/agency-invites`,
   `POST real-estate-agent/agency-invites/:id/{accept,decline}`
   (`apps/api/src/realestate/agent.controller.ts:110-134`). Confirmed nothing calls any of
   them by reading `apps/web/app/dashboard/real-estate-agent/agency/page.tsx` (renders
   only a profile form and a logo/banner `AssetManager` — no team component) and
   `apps/web/lib/realestate.ts` (no `agencyMember`/`agencyInvite` helper of any kind) on
   `origin/main`. **Already fixed, not yet merged** — branch `feat/agency-members`,
   commit `51ea5d4a`, adds `apps/web/components/realestate/AgencyTeam.tsx` and wires both
   sides. Do not dispatch this; it needs a merge, not new work. Size: **small** (merge +
   verify).

2. **No admin screen can suspend or restore a real-estate agency.** Endpoints:
   `GET admin/properties/agencies`, `GET admin/properties/agencies/:id`,
   `POST admin/properties/agencies/:id/{suspend,restore}`
   (`apps/api/src/realestate/admin-properties.controller.ts:69-89`, live since #931 /
   `63501222`). Confirmed nothing calls them by reading
   `apps/admin/app/dashboard/properties/page.tsx`: its `Tab` type (line 243) is
   `'moderation' | 'listings' | 'reports' | 'owners' | 'agents' | 'analytics'` — no
   `'agencies'` — and its own in-code comment (lines ~311-315) still says "no
   admin/properties endpoint exists for agencies.moderate/agencies.read," which was true
   when written and has been false since #931 landed; nobody circled back to add the tab
   once the backend caught up. The `ADMIN` permission bundle already grants
   `agencies.moderate`/`agencies.read` — today they gate a real route with no way to
   trigger it. This is a genuinely new, unassigned gap. Size: **medium** (one more tab,
   same shape as the existing Owners/Agents tabs — list, detail, suspend/restore button).

3. **Nobody can save a property search or get notified when a new listing matches one.**
   Endpoint: `GET/POST/PATCH/DELETE saved-searches` with `kind=PROPERTIES`
   (`apps/api/src/saved-searches/saved-searches.controller.ts`), backed by a real,
   wired-in 15-minute alert scheduler
   (`apps/api/src/saved-searches/saved-search-alerts.scheduler.ts`). Confirmed nothing
   calls the properties half: no match for "saved-search" anywhere under `apps/web` on
   `origin/main`. **Already assigned** — Creed (#983) is building the properties side.
   Do not dispatch. Size: **large** (net-new UI), already in progress.

No other gap found against the benchmark feature set (discovery, detail, compare, save,
enquire, request-viewing, owner/agent listing CRUD, documents, enquiry reply, viewing
transitions, moderation of listings/owners/agents/reports) — each of those is exact-called
from the frontend and was spot-checked by reading the call site, not just matched by
pattern.

### Looks missing but is not

- **Public agency profile page.** `GET properties/agencies/:slug`
  (`apps/api/src/realestate/property-public.controller.ts:79`) is rendered at
  `apps/web/app/properties/agencies/[slug]/page.tsx`. The public side of the agency
  feature is complete; only the admin-moderation half (item 2 above) is missing.

## Belize Connect

### What a user cannot do

1. **Nobody can save a job search or get notified when a new listing matches one.** Same
   `saved-searches` model and scheduler as Real Estate, `kind=JOBS`. Confirmed no caller
   anywhere under `apps/web` on `origin/main`. **Already assigned** — Erin is building
   the jobs side. Do not dispatch. Size: **large**, already in progress.

No other gap found against the benchmark feature set (discovery, detail, categories,
saved jobs, recently-viewed, applications, withdraw, applicant messaging, résumé
management, employer job CRUD incl. duplicate/archive/screening questions, applicant
pipeline + notes + interviews, admin moderation of jobs/employers/reports/categories) —
every one of those is exact-called from the frontend, confirmed by reading the call
site.

### Looks missing but is not

- **Employer company profile.** `GET/PUT employer/profile` plus logo/banner upload is a
  full page at `apps/web/app/dashboard/employer/page.tsx` (`ProfileForm` +
  `ImageManager`), reachable from `EMPLOYER_NAV`'s "Company" entry
  (`apps/web/lib/dashboard-nav-items.ts:163-167`). Corrects a claim made earlier tonight
  that this had no UI — verified independently here, not taken on trust.

- **Saved-search alert delivery.** The scheduler that sends the alerts
  (`apps/api/src/saved-searches/saved-search-alerts.scheduler.ts`) is real and wired in:
  `SavedSearchesModule` is imported in `apps/api/src/app.module.ts:35`, and the scheduler
  runs every 15 minutes behind a Redis `SET NX` lock, same shape as the other schedulers
  in this codebase. Corrects a second claim made earlier tonight that alerts never fire.
  The actual, remaining gap is narrower than "alerts are broken": nobody can create a
  saved search in the first place (see the two gap-list entries above) — once Creed's and
  Erin's UIs ship, this scheduler already works and needs nothing further.

- **Employer-side interview scheduling.** `POST employer/applications/:id/interviews` and
  `PATCH employer/interviews/:interviewId` are fully wired to a `ScheduleInterview`
  component and complete/cancel actions in
  `apps/web/app/dashboard/employer/applications/[id]/page.tsx` (via
  `apps/web/lib/interview-actions.ts`). Noting this one on myself: a first grep for
  "interview" across `apps/api/src apps/web apps/admin`, read through a truncated head,
  appeared to return zero `apps/web` hits and almost went in the gap list; reading the
  file directly found 82 matches and a built feature.
