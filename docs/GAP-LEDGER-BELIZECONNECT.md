# Gap ledger: the Belize Connect module

Read against `origin/main` at `4b5e65206afd1a39412e0f1aea6a62b7785d49e0` (fresh
`git fetch origin main`, new worktree off this commit directly — not stacked on any
open branch, so CI can actually run against this PR). `#1042` (employer test-mode UI)
is open but not yet merged; `#1041`/`#1043`/`#1044`/`#1045`/`#1048` are in flight over
the Real Estate module, not this one.

**The standard: a step is CLOSED only when both sides can be cited** — the server
route AND the real caller that reaches it. Same discipline as the Real Estate and
shipping ledgers: a shared-prop/dynamic-dispatch caller counts once the actual
call-through is read, nothing is booked OPEN on a grep miss alone.

**The specific trap in this module: the public `jobs` and `companies` routes do not
go through the `jobsApi` namespace at all.** `apps/web/app/jobs/page.tsx`,
`app/jobs/[slug]/page.tsx`, `app/companies/page.tsx` and `app/companies/[slug]/page.tsx`
all call `serverGetSafe` directly with a literal path, as server components. A grep for
`jobsApi.` across those files finds nothing and would misreport all four as orphaned —
checked by opening each file, not trusted from a namespace search.

**Scope note: there is no distinct RECRUITER role or journey.** Grepped case-insensitively
for `recruiter` across `apps/api/src`, `apps/web`, `packages/shared/src` and
`packages/validation/src` — zero matches anywhere, not as a role code, a permission, or
a UI label. `EMPLOYER` (`packages/shared/src/roles.ts:138`) is a single-account role with
no team/staff/invite concept (`employer.controller.ts`/`employer.service.ts` grepped for
`team`/`invite`/`staff`/`member` — zero matches): one employer account posts jobs and
runs its own applicant pipeline end to end. So this ledger walks three actors — job
seeker, employer, admin — not four.

No salary figures, employment statistics, or real third-party job listings/personal data
were invented or exercised.

## 1. Job seeker (`apps/api/src/jobs/{job-seeker,jobs-public}.controller.ts`)

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| Search / browse jobs | `GET jobs` | `apps/web/app/jobs/page.tsx:25` (server component, direct `serverGetSafe`, not `jobsApi`) | CLOSED |
| Browse categories | `GET jobs/categories` | `app/jobs/page.tsx:26` | CLOSED |
| View a job | `GET jobs/:slug` | `app/jobs/[slug]/page.tsx:32` | CLOSED |
| Browse companies / view one | `GET jobs/companies`, `GET jobs/companies/:slug` | `app/companies/page.tsx:31`, `app/companies/[slug]/page.tsx:13` | CLOSED |
| View / update profile | `GET/PUT job-seeker/profile` | `app/dashboard/jobs/profile/page.tsx:110,216` | CLOSED |
| Manage skills / education / experience / certifications / languages | `POST {skills,education,experience,certifications,languages}`, `DELETE :kind/:id` | `profile/page.tsx:439` (add), `:413` (remove) | CLOSED |
| Upload / manage résumés | `POST resumes/upload`→`resumes` (confirm), `resumes/:id/primary`, `DELETE resumes/:id`, `GET resumes/:id/url` | `profile/page.tsx:761` (`uploadResume`, `lib/jobs.ts:563`), `:801`, `:812`, `:774` | CLOSED |
| Save / unsave a job | `POST`/`DELETE job-seeker/saved/:jobId` | `components/jobs/SaveJobButton.tsx:58-59` | CLOSED |
| See which jobs are saved | `GET job-seeker/saved/ids` | `SaveJobButton.tsx:40` (heart state) | CLOSED |
| View the saved-jobs list | `GET job-seeker/saved` | `app/dashboard/jobs/saved/page.tsx:17` (`jobsApi.savedJobs()`, chained onto the next line — not visible to a same-line grep) | CLOSED |
| Record a view (write) | `POST job-seeker/recently-viewed/:jobId` | `components/jobs/RecentlyViewedTracker.tsx:9`, fired on every job detail-page visit | CLOSED |
| **See the recently-viewed list (read)** | `GET job-seeker/recently-viewed` | *(none)* | **GAP** |
| Save a search + alerts toggle / remove | `POST/PATCH/DELETE saved-searches` (kind `JOBS`) | `components/jobs/SaveSearchButton.tsx:37`, `SavedSearches.tsx:17,29,38`, hosted at `saved/page.tsx:29` | CLOSED |
| Apply to a job | `POST job-seeker/applications` | `components/jobs/ApplyForm.tsx:102`, hosted via `JobApplyPanel.tsx:126` at `jobs/[slug]/page.tsx:149` | CLOSED |
| View my applications / one application | `GET job-seeker/applications`, `GET job-seeker/applications/:id` | `app/dashboard/jobs/applications/page.tsx:18` (`jobsApi.applications()`, chained), `applications/[id]/page.tsx:32` | CLOSED |
| Withdraw an application | `POST job-seeker/applications/:id/withdraw` | `applications/[id]/page.tsx:48` | CLOSED |
| Open the application conversation | `POST job-seeker/applications/:id/conversation` | `applications/[id]/page.tsx:58` | CLOSED |
| Report a job | `POST job-seeker/report/:jobId` | `components/jobs/ReportJobDialog.tsx:36`, hosted at `jobs/[slug]/page.tsx:153` | CLOSED |

**GAP — a job seeker can never see their own recently-viewed list.**
`GET job-seeker/recently-viewed` (`apps/api/src/jobs/job-seeker.controller.ts:123-126`,
backed by `JobDiscoveryService.listRecentlyViewed`) has no caller anywhere in
`apps/web`. The client wrapper exists (`jobsApi.recentlyViewed()`, `lib/jobs.ts:637`)
but nothing calls it. The *write* half works everywhere — `RecentlyViewedTracker`
fires `POST .../recently-viewed/:jobId` on every job detail-page view, so the server
is building a real, per-user browsing history — but nothing ever reads it back. This
is the identical gap shape found in the Real Estate ledger (`GET
property-seeker/recently-viewed`), found independently here rather than assumed from
that precedent — checked the actual client call sites, same as there. Checked
specifically against the marketplace's own, unrelated "recently viewed" (products,
`savedApi.recentlyViewed()` at `apps/web/app/wishlist/page.tsx:65`, `lib/saved.ts:101`)
to rule out a same-name false match: confirmed a different namespace (`saved.ts`, not
`jobs.ts`), not this one. Size: **small**, same shape as the Real Estate fix — one
list screen or a saved-page section, reusing `JobCard` and the already-correct client
method.

**One difference from the Real Estate case is worth keeping, because it points to a
different history**: here the client wrapper exists (`jobsApi.recentlyViewed()`,
`lib/jobs.ts:637`) with no caller, where Real Estate had no wrapper method at all. A
dead wrapper means someone started this and stopped; no wrapper means it was never
begun.

**There are now three similarly-named "recently viewed" implementations across this
codebase** — this one (jobs, dead wrapper), Real Estate's (`property-seeker`, no
wrapper), and the marketplace's unrelated one above (`saved.ts`/products, the only one
with a real caller). Worth stating once here: the next person to grep "recently
viewed" will find all three, and needs to know only one of them works end to end.

## 2. Employer (`apps/api/src/jobs/employer.controller.ts`)

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| View / update company profile | `GET/PUT employer/profile` | `app/dashboard/employer/page.tsx:37,234` | CLOSED |
| Upload logo / banner | `POST profile/:kind/upload`→`/confirm` | `page.tsx:138` → `uploadEmployerImage` (`lib/jobs.ts:572`) | CLOSED |
| List / create / view / update a job | `GET/POST employer/jobs`, `GET/PATCH employer/jobs/:id` | `jobs/page.tsx:23` (list); `components/jobs/EmployerJobForm.tsx:164,168`, hosted at `jobs/new/page.tsx:16` (create) and `jobs/[id]/page.tsx:125,38` (edit/get) | CLOSED |
| Submit / close / archive / duplicate a job | `POST jobs/:id/{submit,close,archive,duplicate}` | `jobs/page.tsx:38-41` and `jobs/[id]/page.tsx:55-59` | CLOSED |
| Add / remove a screening question | `POST jobs/:id/questions`, `DELETE jobs/:id/questions/:questionId` | `components/jobs/QuestionsManager.tsx:47,66`, hosted at `jobs/[id]/page.tsx:156` | CLOSED |
| View applicant pipeline / one application | `GET employer/applications`, `GET employer/applications/:id` | `applications/page.tsx:33`, `applications/[id]/page.tsx:52` | CLOSED |
| Get a candidate's résumé URL | `GET applications/:id/resume-url` | `applications/[id]/page.tsx:167` | CLOSED |
| Move an application through its states | `POST applications/:id/status` | `applications/[id]/page.tsx:223` | CLOSED |
| Add an internal note | `POST applications/:id/notes` | `applications/[id]/page.tsx:277` | CLOSED |
| Open the application conversation | `POST applications/:id/conversation` | `applications/[id]/page.tsx:195` | CLOSED |
| Schedule / update an interview | `POST applications/:id/interviews`, `PATCH interviews/:interviewId` | `applications/[id]/page.tsx:334,431` | CLOSED |
| View analytics | `GET employer/analytics` | `app/dashboard/employer/page.tsx:38` | CLOSED |

**No gap on the employer journey.** Every route in `employer.controller.ts` has a
real, confirmed caller — job authoring and the applicant pipeline both share one
component each (`EmployerJobForm`, used by both the create and edit pages) exactly
the owner/agent shared-component shape the Real Estate ledger already names, and
each hosting page was opened directly to confirm it, not assumed from the component.

## 3. Admin (`apps/api/src/jobs/admin-jobs.controller.ts`, one admin page, five tabs)

All five tabs live in one file, `apps/admin/app/dashboard/jobs/page.tsx` (1698 lines):
`moderation`, `reports`, `employers`, `categories`, `analytics` (`Tab` type,
`page.tsx:154`).

| Step | Route | Caller | Status |
| --- | --- | --- | --- |
| List / view a job for moderation | `GET admin/jobs`, `GET admin/jobs/:id` | `page.tsx:296` (list), `:475` (detail) | CLOSED |
| Moderate a job | `POST admin/jobs/:id/moderate` | `page.tsx:496` | CLOSED |
| View / resolve the report queue | `GET admin/jobs/reports`, `POST reports/:id/resolve` | `page.tsx:766`, `:857` | CLOSED |
| View / create / update a job category | `GET/POST admin/jobs/categories`, `PATCH categories/:id` | `page.tsx:1329`, `:1350`, `:1467` | CLOSED |
| View admin analytics | `GET admin/jobs/analytics` | `page.tsx:1589` | CLOSED |
| List / view an employer | `GET admin/jobs/employers`, `GET employers/:id` | `page.tsx:982`, `:1126` | CLOSED |
| Suspend / restore an employer | `POST employers/:id/suspend`, `POST employers/:id/restore` | `page.tsx:1145-1146` | CLOSED |
| Flag an employer as a simulation account | `PATCH employers/:id/test-mode` | *(none on this fresh main — see note)* | **in flight** |
| Delete an employer | `DELETE employers/:id` | *(none — see note)* | **ruled, not a gap** |

**Two items are not fresh findings, carried forward rather than re-derived, per
dispatch:** `PATCH employers/:id/test-mode` has no caller on this freshly fetched
`main` — confirmed directly, not assumed — because the UI for it is `#1042`, open but
not yet merged at the time of this read; not booked as a new gap. `DELETE
employers/:id` (`admin-jobs.controller.ts:88-92`, backed by
`EmployerAdminService.remove`) also has no caller anywhere in `apps/admin`, confirmed
directly — but this one is a deliberate ruling, not an oversight: god's own call is
that it stays unwired. Documented here so a future reader doesn't rediscover it and
file it as new.

**Otherwise no gap on the admin journey.** Every other route in
`admin-jobs.controller.ts` has a real, confirmed caller inside the one admin jobs
page.

## Looks missing but is not

- **The deprecated-presign shape, already named in the Real Estate ledger, has two
  more instances here — a fourth and fifth, making it a module-spanning convention
  rather than a per-module coincidence.** `EmployerService.presignImage`
  (`employer.service.ts:95-96`) and `JobSeekerService.presignResume`
  (`job-seeker.service.ts:153-154`) both carry the identical `@deprecated` doc
  comment — "the browser PUT is cross-origin and fails as 'Load failed'" — and are
  both superseded by the raw-body `uploadImage`/`uploadResume` routes every real
  caller above actually uses. Neither is a gap.
- **`GET jobs?q=<company name>` on the company detail page is a workaround, not a
  missing route.** `app/companies/[slug]/page.tsx:35-40`'s own comment says why: "the
  public search has no company filter, so match by company name then keep only
  listings that belong to this exact company slug." The capability (a visitor seeing
  a company's open listings) works correctly end to end; there's no dedicated
  `jobs?employerId=` filter to add, because the existing search route plus a
  client-side slug filter already delivers the right result for every company this
  was checked against.