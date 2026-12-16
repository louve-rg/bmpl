# Deployment Guide — Development Cloud (Phase 1.5C)

> **Phase 1.5B does not deploy anything.** This guide is the runbook for the next
> phase. Every step that needs provider credentials is flagged **[needs creds]**.
> Architecture + trust boundaries: [`DEPLOYMENT-ARCHITECTURE.md`](./DEPLOYMENT-ARCHITECTURE.md).
> Variables: [`ENVIRONMENT.md`](./ENVIRONMENT.md). One feature's deploy paths
> applied to its own workflows: [`TERMINAL-DEPLOY-MAP.md`](./TERMINAL-DEPLOY-MAP.md).

> **⚠️ The `*-dev.bzemarketplace.com` hosts in this runbook were never the
> deployed reality (noted 2026-09-09).** The live API host is
> **`bmplapi-production.up.railway.app`**, also reachable as
> **`https://www.bzemarketplace.com/api/*`** through the web app's same-origin
> proxy; web is `www.bzemarketplace.com`, admin is `bmpl-admin.vercel.app`.
> `api-dev.bzemarketplace.com` is **dead** (confirmed 2026-09-09 — Vercel
> `DEPLOYMENT_NOT_FOUND`). During an incident, check
> `https://www.bzemarketplace.com/api/health` — never `api-dev`. Current
> deployment state: [`PROJECT_STATUS.md`](./PROJECT_STATUS.md) §2.

Runtime baseline: **Node 24 LTS**, **pnpm 9**, Prisma migrations via
`prisma migrate deploy` (never `db push`).

---

## 1. GitHub repository

1. Create a private repo (e.g. `bzemarketplace/bmpl`). **[needs creds]**
2. Push the existing local history:
   `git remote add origin <url> && git push -u origin main`.
3. Replace `@bmpl-owners` in `.github/CODEOWNERS` with real handles/teams.
4. **Branch protection on `main`** (recommended): require PRs, require the `CI`
   check (build-and-test + integration + secret-scan) to pass, require ≥1
   review, dismiss stale approvals, require branches up to date, disallow force
   pushes. CI is defined in `.github/workflows/ci.yml`.
5. Add repo secrets only if used by CI (none required for the current workflow;
   gitleaks uses the default `GITHUB_TOKEN`).

## 2. Railway — project + API service

1. Create a Railway project `bmpl-dev`. **[needs creds]**
2. Add a service from the repo. Build = **Dockerfile** (`apps/api/Dockerfile`,
   context = repo root). `railway.json` at the repo root already declares this
   plus the health-check path.
3. Service settings:
   - **Root directory:** repo root (the Dockerfile references the whole workspace).
   - **Build:** Dockerfile (multi-stage; installs, generates Prisma, builds).
   - **Start command:** `node apps/api/dist/main.js` (also the image CMD).
   - **Health check path:** `/api/health` · Readiness: `/api/health/ready`.
   - **Port:** Railway injects `PORT`; the app binds `0.0.0.0:$PORT`.
4. Set env vars (see ENVIRONMENT.md → API/Auth/Storage/Email/Monitoring). Generate
   strong secrets: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.

### 2a. Watch patterns — what triggers an API deployment

The API service only rebuilds when a pushed commit touches a **watch pattern**. The
list is kept in two places that must agree — `railway.json` (`build.watchPatterns`,
versioned and reviewable) and the service's **Settings → Build → Watch Paths** in the
Railway dashboard, which is the one that actually gates the trigger (see below):

| Pattern | Why the API build needs it |
| --- | --- |
| `apps/api/**` | the API source, plus `apps/api/Dockerfile` itself |
| `packages/shared/**` | `@bmpl/shared` — compiled into the API bundle |
| `packages/validation/**` | `@bmpl/validation` — every request schema |
| `packages/database/**` | `@bmpl/database` — Prisma client, schema **and migrations** (`prisma migrate deploy` runs pre-deploy) |
| `packages/authentication/**` | `@bmpl/authentication` — password/token handling |
| `packages/authorization/**` | `@bmpl/authorization` — permission checks |
| `packages/wallet/**` | `@bmpl/wallet` — ledger maths |
| `packages/notifications/**` | `@bmpl/notifications` — delivery channels |
| `pnpm-lock.yaml` | the exact dependency tree `pnpm install --frozen-lockfile` resolves |
| `pnpm-workspace.yaml` | which packages exist in the workspace |
| `package.json` | root scripts + pinned toolchain (`packageManager`, engines) |
| `turbo.json` | build-task graph used to build the packages |
| `tsconfig.base.json` | compiler options every package inherits |
| `tsconfig.lib.json` | compiler options the buildable packages inherit |
| `.npmrc` | pnpm resolution settings (hoisting, peer handling) |
| `railway.json` | the build/deploy config itself |

Those are exactly the seven `@bmpl/*` packages `apps/api/package.json` depends on
(their transitive closure adds nothing new), plus exactly the root files
`apps/api/Dockerfile` copies in its build stage:
`pnpm-workspace.yaml package.json pnpm-lock.yaml .npmrc turbo.json tsconfig.base.json tsconfig.lib.json`.

Deliberately **absent**: `apps/web/**`, `apps/admin/**`, `apps/mobile/**`,
`packages/ui/**`, `docs/**`, `scripts/**`. `@bmpl/ui` is web-only — the API does not
import it, so a UI change must not redeploy the API. (The Dockerfile does still build
it, so a UI change that breaks compilation surfaces on the next API deploy rather
than immediately.) A dependency change in any app still edits `pnpm-lock.yaml`, which
is watched on purpose: it changes the tree the API image installs.

> **The `packages/*` entries matter most.** The API compiles those packages into its
> bundle, so a change confined to `packages/` alters the deployed API even though
> nothing under `apps/api/` was touched. Without them the API silently keeps serving
> stale code and nothing anywhere reports an error.

**Dashboard vs. repository — the dashboard wins for the trigger.** Railway's
config-as-code reference says *"Configuration defined in code will always override
values from the dashboard"*, and that is true for a deployment that has **started**.
The decision of *whether to start one* is made by Railway's GitHub webhook **before
the repo is cloned**, so `railway.json` has not been read yet and cannot influence
it. Proof: skipped deployments record the dashboard's watch patterns and
`builder: RAILPACK`, while successful ones record `builder: DOCKERFILE` from
`railway.json`. Keep both in sync; if they ever disagree, the dashboard decides
whether a build happens.

Patterns are written **without a leading slash**, matching Railway's own documented
example (`"watchPatterns": ["src/**"]`). The previous value `/apps/api/**` matched
**nothing** — commit `4814015` changed five files under `apps/api/src/` and was still
`SKIPPED`, leaving the API frozen on `e2a46c1` while Vercel kept deploying.

To read or change the live value without the dashboard:

```bash
railway api 'query($s:String!,$e:String!){ serviceInstance(serviceId:$s, environmentId:$e){ watchPatterns } }' \
  --raw-var s=<serviceId> --raw-var e=<environmentId>
```

`serviceInstanceUpdate(serviceId, environmentId, input)` writes it; passing only
`watchPatterns` leaves the builder, start command, health check, pre-deploy hook and
variables untouched.

**Reading the deployment log directly — useful evidence, but not a timing
instrument (see the warning below).** Railway publishes every deployment it makes
as a GitHub Deployment record on this repo, with its own status history. No
Railway credentials are needed — this is plain `gh` against GitHub's API:

```bash
# Every production deployment, newest first. The API service's environment
# name is "carefree-achievement / production" — filter on it explicitly,
# since web/admin deploy through Vercel and never appear here. The per_page
# query string is not optional — see the paging trap below. Put it in the
# URL, never as a -f/-F parameter: gh api switches method to POST as soon
# as any -f/-F is present, and this endpoint's POST verb creates a
# deployment — the one mutation this whole section exists to warn against.
gh api 'repos/louve-rg/bmpl/deployments?per_page=100' \
  -q '.[] | select(.environment == "carefree-achievement / production") | {id, sha: .sha[0:7], created_at}'

# That deployment's own status history, oldest first in the array:
gh api repos/louve-rg/bmpl/deployments/<id>/statuses -q '.[] | {state, created_at}'
```

**This section has now been wrong twice on the night of 2026-10-14, in two
different ways, before the correction below was written** — first a paging bug
that silently returned `null` for a real deployment, then (after that was fixed) a
reasoning error that treated a missing deployment record as a possible production
blocker. Both are recorded here rather than quietly fixed, because a doc that has
already been wrong twice needs its reader to know these claims are hard-won, not
obvious. (A separate, earlier claim in this section — that Railway does not gate a
build's *start* on the GitHub check suite — was correct both times and is restated
below with stronger evidence; it is not part of either mistake.)

> **THE GITHUB DEPLOYMENT RECORD IS NOT A TIMING INSTRUMENT. ABSENCE OF A RECORD
> PROVES NOTHING.** Its `created_at` has been observed on both sides of the app
> actually going live, for the same endpoint and the same environment:
> - `6c1ea8f` (#405): pushed 04:06:40Z, deployment record created 04:06:42Z — **2
>   seconds after the push**, with a normal `in_progress` phase.
> - `1fec2bb` (#417): pushed 20:31:00, main CI concluded 20:40:33, the API process
>   started serving the commit at 20:45:12.584 — and the deployment record was
>   created 20:45:22, marked `success` 20:45:23: **10 seconds after the app was
>   already live**, with **no `in_progress` phase at all**.
>
> Same mechanism, opposite ordering. A record that can be created before the build
> even starts or after the app is already serving traffic cannot be read as "when
> this deploy started or finished," and its absence from a query cannot be read as
> "no deployment happened" — the paging trap below is one concrete way a real
> deployment disappears from the query without ever failing.

**The only valid proof a commit is live in production:**

- `GET /api/health` reporting that commit **with a dropped/reset `uptime`** —
  compare `uptime`, not `startedAt`. `startedAt` is a derived timestamp string and
  can jitter by a millisecond between otherwise-identical reads; `uptime` resetting
  to near-zero is the actual signal that the process restarted on the new commit.
- The `X-Bmpl-Api-Commit` response header at the edge.

Nothing else. Not the deployment record's existence, not its `created_at`, not its
`state`.

**The paging trap — the kind of bug that returns a confident wrong answer, not an
error.** A **bare** `gh api repos/.../deployments`, with neither `--paginate` nor
`per_page` in the query string, returns only the newest ~30 records across *all*
environments. Vercel writes **four** deployment records per commit that touches
`apps/web` or `apps/admin` (Preview web, Preview admin, Production web, Production
admin) against Railway's **one** — so after only a handful of pushes, an older
commit's single Railway record falls off that default page, and the
`select(.environment == ...)` filter above returns `null`. That `null` is
**indistinguishable from "Railway never created a deployment for this commit"**
unless `per_page=100` (as a query-string parameter, never as `-f`/`-F` — see
above) or `--paginate` is in the command. (`--paginate` alone already defaults to
`per_page=100` and follows every page to the end — confirmed by running it and
counting full pages of 100 down to a final partial page; the exact page count
isn't worth citing here, since it grows with every commit that touches
`apps/web` or `apps/admin`.)

**A second trap sits on top of the first one, with the same shape.** With
`--paginate`, `-q`/`--jq` is applied **to each page separately**, not to the
combined result. `gh api ...deployments --paginate -q 'length'` prints one
number **per page** (confirmed by running it — several lines, not one total)
— so an index filter such as `[...][0]` returns the first match **per page**,
silently yielding several answers where the reader expects exactly one. Use
`--slurp` to combine pages before filtering, or query a single `?per_page=100`
page directly when the question has one answer.

**Railway does not wait for GitHub check suites — restated with the structural
argument, not arrival order.** `1fec2bb`: pushed 20:31:00, CI concluded 20:40:33,
app live 20:45:12 — **14m12s push-to-live**, inside the 11–16 minute window
measured at the time from five clean deploys (`817bf5c` 11m18s, `90dadc5`
15m33s, `fbd8e7f` 14m20s, `04a0f8e` 16m07s, `1fec2bb` 14m12s). (That 11–16
minute figure is itself superseded — see the "Railway build duration" bullet
below and §2c.) A build that only *started* when CI
concluded at 20:40:33 would have gone live around 20:52–20:57; it went live at
20:45:12. The build was already running while the check suite was still
`in_progress`. Watch patterns (§2a above)
still decide **whether** a build starts; nothing measured so far decides **when**,
except the push itself. What remains genuinely unestablished is whether the check
suite's pass/fail *result* affects a deployment's outcome at all — do not assume a
different, equally unverified mechanism (e.g. "it gates success instead of start")
in its place. If this is ever pinned down, document the evidence here rather than
inferring it again.

**One thing the record is still useful for, once the uptime/header check above has
already confirmed what is actually live: telling a normal supersede apart from a
failure.**

- `in_progress` → **`inactive`** means the deployment was **superseded by a later
  push**, not that it failed — there is no separate "it broke" status distinct from
  this one. `6c1ea8f` went `in_progress` → `inactive` at 04:18:53Z, 28 seconds after
  the *next* main push's own CI run started (04:18:25Z). That next push (`510c783`,
  web-only) matched none of §2a's watch patterns and has **no `carefree-achievement
  / production` (API) deployment record of its own** — confirmed by the same query
  above returning nothing for its SHA under that environment, even though it has the
  Vercel web/admin deployment records a web-only commit always gets. A web-only merge
  superseded an in-flight API deployment without replacing it, and the API then kept
  serving the deployment *before* the superseded one (`817bf5c`) for the next ~15
  hours. The owner authorised rerunning `6c1ea8f`'s cancelled CI suite and it came
  back `success` — but that produced **no new deployment attempt**: `6c1ea8f`'s
  deployment record above never gained a status past that original `inactive`. A CI
  suite rerun does not revive or recreate a Railway deployment for a commit that is
  no longer `main`'s tip. The freeze actually ended when the next API-touching commit
  (`fbd8e7f`, #407) reached `main` and deployed cleanly on its own.

**The rule this evidence establishes — unchanged by the correction above, for a
reason that has nothing to do with record timing:** never merge anything to `main`
while a production API deployment is in flight, **regardless of what the new
commit touches**. A web-only or docs-only merge is the *dangerous* kind, because it
supersedes an in-flight API deployment **without creating a replacement** — that is
the exact mechanism that froze the API on a stale commit for ~15 hours on
2026-10-14 (`6c1ea8f` superseded by the web-only `510c783`). The rule was never
justified by how fast or how visibly the deployment record appeared; it is
justified by this supersede-without-replace behaviour, which this correction has
not disproved.

**How to tell a deploy is in flight — the test itself changes, not just the rule
it serves:** an API deployment is in flight if **an API-touching commit (§2a) has
landed on `main` whose sha `/api/health` is not yet reporting** — not "if the
deployment record says `in_progress`." Check `/api/health` before any merge to
`main`, not the deployment record.

### Three pipelines, not one — Vercel's own mechanism, and the measured gap

§2a above documents Railway's trigger. It is one of **three independent
pipelines** that all react to the same `main` push — Railway (this API
service) and two separate Vercel projects, `bmpl-web` and `bmpl-admin` —
**with no sequencing between any of them.** Each decides for itself whether
to build, and the two platforms decide it in structurally different ways:

- **Railway**: a static path list (§2a's `watchPatterns`) — a glob match,
  nothing more. It has no idea whether a matched file is application code
  or prose. **Evidence**: `8a6019cb` (#720) changed exactly
  `apps/api/CLAUDE.md` (2 lines) and `docs/openapi/shipping.yaml` (411
  lines) — zero application code — and still triggered a full Railway
  rebuild+redeploy, because `apps/api/CLAUDE.md` matches `apps/api/**`. A
  documentation-only edit under `apps/api/` costs the same build cycle as a
  real code change — see the "Railway build duration" bullet below for the
  current measured length of that cycle.
- **Vercel** (`apps/web/vercel.json`, `apps/admin/vercel.json`): each
  project's own `ignoreCommand` runs `turbo query affected
  --base="$VERCEL_GIT_PREVIOUS_SHA" --packages @bmpl/web` (or
  `@bmpl/admin`) and skips the build on a non-zero exit — a real
  dependency-graph query, not a path list. `git.deploymentEnabled`
  restricts both projects to the `main` branch only.

**Two different waste classes here, and they take two different fixes — do
not conflate them.** The `apps/api/CLAUDE.md` case above is a **markdown-only
commit matching a watched path that was never meant to gate on prose.**
That one is fixable without touching application behavior: `railway.json`'s
`watchPatterns` are gitignore-style and support negation (Railway's own
docs: *"negations will only work if you include files in a preceding
rule"*), so appending `!apps/api/CLAUDE.md` (and the same for
`apps/api/DEPLOYMENT.md` and `packages/database/CLAUDE.md` — the only other
markdown files under any currently-watched directory) stops those three
files alone from triggering a build, with no other path affected. **A
lockfile change for a dev-only dependency is a separate, harder case and
this fix does not touch it.** `4a7ecb93` (#730, an embedded-Redis
`devDependency`) touched `package.json` and `pnpm-lock.yaml` — both
genuinely changed, so `pnpm-lock.yaml`'s watch entry correctly matches, and
no negation on *that* commit's content would be honest: the lockfile is
exactly the file this repo's own watch list treats as "the exact dependency
tree `pnpm install --frozen-lockfile` resolves" (§2a above), and a
`devDependency`-only bump still rewrites it. Distinguishing "this dev-only
package changed" from "a package `apps/api` actually ships changed" from
the lockfile diff alone is a real, unsolved problem, not a one-line
negation — recorded here as open, not folded into the markdown fix above.

**A GitHub deployment record existing is not proof a build ran — read its
`state`/`description`, never just its presence.** Two confirmed shapes,
read directly from the Deployments API:

- `f682b1d3` (#714) touches only `apps/web` (3 files — confirmed by `git
  show --stat`, zero `apps/admin`/`apps/api` lines). It produced a real
  `bmpl-web` build (`state: success`) AND a separate `bmpl-admin` record
  for the same commit — `state: inactive`, `description: "Skipped - Not
  affected"` (deployment id 7769163494, created 15:30:34Z). The unaffected
  project still gets a record; it just says plainly that it skipped.
- `118d136b` (#723) touches neither app's source nor anything either
  depends on (`docs/test-accounts.md` only). It produced **zero**
  deployment records for `bmpl-web` or `bmpl-admin` — not a skipped one,
  none at all — confirmed across a 100-row page of deployment history
  spanning well before and after its push time, so this is not the paging
  trap described above. **What exactly decides "skip-with-a-record" versus
  "no record at all" is not established by this evidence** — left open
  rather than guessed at, the same standard this section already holds
  itself to elsewhere.

**The consequence for merge order — measured, not "usually faster."**
Vercel has no migration step; Railway's `preDeployCommand` runs `prisma
migrate deploy` before the Docker image takes traffic.

- Railway build duration (`in_progress` → `success`), eight clean
  measurements through 2026-11-13: `817bf5c` 11m18s, `90dadc5` 15m33s,
  `fbd8e7f` 14m20s, `04a0f8e` 16m07s, `1fec2bb` 14m12s, `503732c8` 16m23s
  (2026-11-13 03:45:43Z→04:02:06Z), `88d59ac7` 16m21s
  (15:30:58Z→15:47:19Z), `43df841e` 13m14s (16:15:50Z→16:29:04Z). That
  series held an **11–16 minute** range and is the origin of the "11–16
  minutes" figure quoted elsewhere in this file and in
  `apps/api/DEPLOYMENT.md` / `TERMINAL-DEPLOY-MAP.md` — it is this repo's
  own historical measurement, not a Railway-published figure.
- **That figure no longer describes this pipeline.** A second round of
  measurements, nine clean landings taken 2026-12-16, found **34m36s to
  56m27s** — every one of the nine above the old 11–16 minute ceiling, by
  roughly 2× to 3.5×: `59ce15e7` 41m46s (04:39:17Z→05:21:03Z), `10771389`
  47m52s (04:43:36Z→05:31:28Z), `2aaa36a` 56m27s (04:48:26Z→05:44:53Z),
  `56ff29e8` 51m26s (05:24:02Z→06:15:28Z), `feb9b5a8` 39m40s
  (05:58:03Z→06:37:43Z), `d9e7382` 51m32s (06:00:01Z→06:51:33Z), `8895fd7`
  45m27s (06:11:12Z→06:56:39Z), `8621414` 46m13s (06:19:04Z→07:05:17Z),
  `5236ab1` 34m36s (06:34:51Z→07:09:27Z). **34m36s–56m27s is the current
  measured band for this pipeline — treat it as observed, not contracted:
  nine points with no clean monotonic trend (the series goes up, down, and
  back up again) support a range, not a cause and not a prediction. The
  11–16 minute figure above is kept as the historical record it is, not
  deleted, but it is no longer the number to plan around.** See §2c below
  for the tooling traps that have to be avoided to take any of these
  measurements correctly in the first place.
- The gap this produces — web/admin's own success timestamp versus the
  API-touching commit's Railway success, for the same merge window —
  measured **twice** on 2026-11-13, not once: **15m12s** (`88d59ac7`: web
  success 15:32:07Z, Railway success 15:47:19Z) and **12m02s** (`43df841e`:
  the window's last web success, `39baaf19`/#729, at 16:17:02Z, Railway
  success 16:29:04Z). Two independent measurements, same order of
  magnitude — a rule with evidence behind it now, not a single anecdote.

**A single merge that adds both an API route and the web code calling it
can therefore put the caller live before the route exists — every time, by
the ordinary, correct operation of both pipelines, never a failure on
either side.** The 12–15 minute figure above is the 2026-11-13 measurement
of how long that window was then; §2a's current build-duration band
(34m36s–56m27s, 2026-12-16) suggests the window is not still 12–15
minutes, but it has not itself been re-measured, so no new number is
stated here — only that the old one should not be relied on. §2b's
sequencing rule exists regardless of the window's exact current size.

### 2b. Deployment sequencing — changes that span API and web

The API (Railway, Docker build) end-to-end duration is **currently measured
at 34m36s–56m27s** (nine samples, 2026-12-16 — see the "Railway build
duration" bullet in §2a above; the 11–16 minute figure quoted below in the
"12–15 minute window" line is the older, 2026-11-13 figure and has **not**
been re-measured against tonight's longer band — treat that specific gap
number as stale rather than assuming it scaled with the rest); the web app
(Vercel) has no migration step and is typically live within a minute or two
of its own success record. A change that spans both therefore has a
window — of unknown current size, since the specific web-vs-API gap has
not been re-measured — in which the new web build is live against the old
API; the 12–15 minute figure immediately below is the 2026-11-13 reading
of that gap, not a current one. If the web build calls an endpoint the API
has not shipped yet, users get `Cannot POST /api/...` — a hard 404, not a
graceful failure.

Rules, in order:

1. **Deploy and verify the API first.** Confirm with
   `curl -sI https://www.bzemarketplace.com/api/health` → the `X-BMPL-Api-Commit`
   header must show the intended commit. `X-BMPL-Commit` is the web build's commit;
   the two are independent and routinely differ. The web and admin builds also
   serve their commit as JSON at `/health` on their own origins (`commit` is
   `null` for a build with no commit identity, never a placeholder).
2. **Only then deploy the web app** that depends on the new endpoint.
3. **For breaking API changes, keep the old path working** for the length of the
   transition — add the new endpoint alongside the old one and remove the old one in a
   later release, or gate the new client path behind a feature flag. The faster Vercel
   deployment must never be able to call something that is not live yet.

### 2c. Tooling warnings — four traps, each already cost someone a wrong conclusion

All four below were hit while taking the measurements in §2a's "Railway
build duration" bullet, on 2026-12-16. Each one produces a confident wrong
answer, not an error — read this before trusting any reading of the
deployment pipeline.

1. **A GitHub deployment record's `state` reads `inactive` on a deployment
   that genuinely completed — not only on a superseded one.** Confirmed on
   4 of 4 samples checked: `2aaa36a` (`8589974424`, `inactive` at
   05:44:53Z), `56ff29e8` (`8590569126`, `inactive` at 06:15:28Z),
   `883e95b5` (`8590741545`, `inactive` at 06:22:04Z), and `feb9b5a8`
   (`8591123390`) all actually landed — confirmed in every case by
   `/api/health` reporting that exact commit with a reset `uptime` — while
   their own deployment record said `inactive`, the status this doc
   elsewhere (§2a above) also uses for "superseded, never built." A
   terminal `inactive` is **not** reliable evidence either way. `/api/health`
   (plus the `X-Bmpl-Api-Commit` header) remains the only valid proof a
   commit is live — see the callout above; this is that same rule, now with
   four more confirmations that it is not a rare edge case.
2. **Reading the queue without `per_page=100` undercounts it.** Already
   documented above as "the paging trap"; reconfirmed on 2026-12-16 — a
   bare-paged read of the queue dropped older Railway entries behind newer
   Vercel ones, understating how many production deploys were actually
   queued. Always put `per_page=100` in the query string (never `-f`/`-F`).
3. **A Vercel-only commit appears in the same `deployments` list and can be
   miscounted as an API deploy.** `#1287` (`592ae4d7`) touched only
   `apps/web`/`apps/admin` paths, produced Vercel deployment records only,
   and no Railway record — but a queue count that filtered on "is this
   commit on `main`" rather than on environment counted it as a queued API
   deploy anyway, producing an off-by-one queue size. **Always filter on
   the `carefree-achievement / production` environment** (as the `gh api`
   examples in this file already do), never on whether the commit reached
   `main`.
4. **A deployment record can pick up a second `inactive` entry well after
   its first terminal status, when a later deployment lands.** `56ff29e8`'s
   own record (`8590569126`) went `inactive` at 06:15:28Z (see warning 1),
   then logged a **second** `inactive` entry at 06:22:10Z — two seconds
   after a *different* deployment (`883e95b5`) went `inactive`. Reads like
   Railway re-stamping older, already-superseded records each time a newer
   one lands, not a second build. Anyone counting status transitions as
   build events will double-count. **Count landings from `/api/health`'s
   `startedAt`, never from status transitions.**

**The pipeline is concurrent, not serial — proven directly, not inferred.**
On 2026-12-16, three separate deployment ids carried `in_progress`
simultaneously: `56ff29e8` (`in_progress` from 05:24:02Z), `883e95b5`
(`in_progress` from 05:34:51Z — 10m49s after `56ff29e8` started, and
40m37s before `56ff29e8` finished at 06:15:28Z), and `171023f1`
(`in_progress` from 05:37:27Z, overlapping both). A strictly serial/FIFO
pipeline cannot have a second build's `in_progress` status begin while the
first is still running — so it does not describe this one. Earlier
guidance assumed merge order fixes build order and, by extension, deploy
order; that assumption does not hold under concurrency and should not be
carried into future reasoning about this pipeline. (Landings so far have
tended to arrive in roughly merge order, but that is a coincidence of the
samples seen, not a property of a concurrent pipeline, and is not something
to plan around.)

## 3. Railway PostgreSQL

1. Add a **PostgreSQL** plugin/service to the project. **[needs creds]**
2. Copy its connection string into `DATABASE_URL` **and** `DIRECT_URL` on the API
   service (Railway PG is a single instance; use the same URL for both).
3. This is a **dev-only** database, isolated from any future production DB.

## 4. Railway Redis

1. Add a **Redis** service. **[needs creds]**
2. Set `REDIS_URL` on the API. Railway Redis uses `rediss://` (TLS) — ioredis
   detects that automatically. If a plain `redis://` URL is issued, also set
   `REDIS_TLS=true`.

## 5. Cloudflare R2 (object storage)  — R2 SETUP GUIDE

1. In Cloudflare, create an **R2** bucket set for dev: **[needs creds]**
   - `bmpl-dev-documents` — **PRIVATE** (verification documents, admin attachments).
   - `bmpl-dev-public` — public assets (future; no public objects in Phase 1).
2. Create an **R2 API token** (Account → R2 → Manage API Tokens) with
   Object Read & Write scoped to these buckets → get **Access Key ID** + **Secret**.
3. Find your **Account ID** (R2 overview). Endpoint format:
   `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
4. Set API env:
   ```
   STORAGE_PROVIDER=r2
   STORAGE_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
   STORAGE_REGION=auto
   STORAGE_BUCKET=bmpl-dev-documents
   STORAGE_PUBLIC_BUCKET=bmpl-dev-public
   STORAGE_ACCESS_KEY_ID=<r2 key id>          # secret
   STORAGE_SECRET_ACCESS_KEY=<r2 secret>      # secret
   STORAGE_FORCE_PATH_STYLE=true
   STORAGE_SIGNED_URL_TTL=300
   ```
5. **CORS policy (R2 bucket):** only needed if the browser uploads directly to R2
   via presigned URLs. Allow the web/admin origins, methods `PUT,GET`, headers
   `content-type`, short max-age. Private documents are never listed publicly.
6. **Custom domain** (optional, public bucket only): map a domain (e.g.
   `cdn-dev.bzemarketplace.com`) to `bmpl-dev-public` and set
   `STORAGE_PUBLIC_BASE_URL`. The **private** bucket must NOT get a public domain.

**R2 handling requirements already enforced in code** (`apps/api/src/storage`):
private bucket, signed URLs generated only by the API, short expiry, ownership +
namespace checks before signing, MIME allow-list, size validation, randomized
keys, no user-controlled raw paths, real metadata verified via `HEAD`.
**Object deletion & retention** policies are documented as follow-ups in
[`SECURITY.md`](../SECURITY.md) under current known limitations (add lifecycle
rules + an authenticated delete path).

## 6–7. Vercel — web and admin (two separate projects)

For **each** app (`apps/web`, `apps/admin`): **[needs creds]**
1. Import the repo as a Vercel project; **Root Directory** = `apps/web` (and a
   second project with `apps/admin`).
2. Build settings come from each app's `vercel.json` (monorepo-aware:
   `pnpm turbo run build --filter=@bmpl/web|@bmpl/admin`, output `.next`).
3. Env vars:
   - web: `NEXT_PUBLIC_API_URL=https://bmplapi-production.up.railway.app`,
     `NEXT_PUBLIC_SITE_URL=https://www.bzemarketplace.com` (+ optional Sentry/asset host).
   - admin: `ADMIN_PUBLIC_API_URL=https://bmplapi-production.up.railway.app`,
     `ADMIN_SITE_URL=https://bmpl-admin.vercel.app`.
   (Earlier revisions named the never-provisioned `*-dev.bzemarketplace.com`
   hosts here — see the banner at the top.)
4. Security headers ship from each app's `next.config.mjs`. A strict CSP is
   planned (see §16) and intentionally not yet enforced.
5. **Preview deployments** get per-deploy URLs. Because auth cookies are
   host-only/first-party via the proxy, preview URLs authenticate against
   whatever `*_API_URL` they point to — keep previews pointed at the dev API and
   add preview origins to the API `CORS_ORIGINS` if a preview must call the API
   cross-origin. Prefer the same-origin proxy to avoid preview cookie issues.

## 8–9. Development domains & DNS  **[needs creds]**

**This step was never carried out** — none of these dev CNAMEs is the deployed
reality, and `api-dev.bzemarketplace.com` is confirmed dead (2026-09-09). The
table is kept as the original plan only; the live hosts are in the banner above.

| Host | Points to | Record |
|---|---|---|
| `dev.bzemarketplace.com` | Vercel (web) | CNAME → Vercel |
| `admin-dev.bzemarketplace.com` | Vercel (admin) | CNAME → Vercel |
| `api-dev.bzemarketplace.com` | Railway (api) | CNAME → Railway domain |
| `cdn-dev.bzemarketplace.com` | R2 public bucket (optional) | CNAME → R2 |

After DNS resolves, set the API `CORS_ORIGINS` to the exact web + admin HTTPS origins.

## 10. Environment variables

Fill every ✅ value from [`ENVIRONMENT.md`](./ENVIRONMENT.md) in Railway (API) and
Vercel (web/admin). Never place secrets in `NEXT_PUBLIC_`/`EXPO_PUBLIC_` vars.

## 11. Database migration  — MIGRATION STRATEGY

> **REQUIRED PROCESS (all future DB migrations).** Every production schema change
> ships as a committed Prisma migration and is applied **only** by the Railway
> `deploy.preDeployCommand` hook below — never by a hand-run command against a
> production `DATABASE_URL`. Author the migration locally, commit it, and push;
> the hook applies it before the new code serves traffic. Do not add code that
> depends on a schema change without the migration in the same (or an earlier)
> deploy, and keep breaking changes expand→migrate→contract so the running code
> tolerates both shapes during rollout.

- **Command (always):** `prisma migrate deploy` (never `db push` in cloud).
- **Wired as a Railway pre-deploy hook (as of M9):** `railway.json` →
  `deploy.preDeployCommand` runs
  `sh -c 'DIRECT_URL=${DIRECT_URL:-$DATABASE_URL} pnpm --filter @bmpl/database exec prisma migrate deploy'`
  **inside the built image, before the new deployment serves traffic.** This
  guarantees schema changes land **before** the code that depends on them, on
  every deploy, with **no production credential leaving Railway** (the internal
  `DATABASE_URL` is injected into the hook). A failed migration **halts the
  deploy** — the previous version keeps serving.
- **Future migrations:** author locally with `pnpm db:migrate` (dev), commit the
  generated folder, push — the pre-deploy hook applies it automatically. No manual
  step and no direct DB URL needed. (Out-of-band fallback: `migrate deploy` against
  the Railway Postgres **public proxy URL**.)
- **Migration failure:** `migrate deploy` is transactional per migration and
  stops on error, leaving prior migrations applied. Fix forward with a new
  migration; investigate `_prisma_migrations`. Do not hand-edit applied migrations.
- **Rollback limitations:** Prisma has no auto down-migrations. Roll back by (a)
  restoring a DB backup, or (b) shipping a corrective forward migration. Plan
  expand→migrate→contract for breaking changes.
- **Backups:** enable Railway PostgreSQL backups; take a manual snapshot before
  each migration in cloud dev.
- **Zero-downtime:** use additive (expand) migrations first, deploy code that
  tolerates both shapes, then contract in a later migration.
- **Data migrations:** write as explicit, idempotent scripts (a follow-up `tsx`
  script), not inside schema migrations.
- **Seed restrictions:** the development `seed` is **never** run in cloud. Use the
  bootstrap below.

## 12. Initial administrator bootstrap (cloud-safe)

Instead of the dev seed, run the guarded bootstrap **once**:
```
BOOTSTRAP_ADMIN_EMAIL=ops@bzemarketplace.com \
BOOTSTRAP_ADMIN_PASSWORD='<strong temp, ≥12, symbol>' \
  pnpm --filter @bmpl/database bootstrap
# In production add: BOOTSTRAP_ALLOW_PRODUCTION=true
```
It seeds the role catalog + system wallet accounts, creates one SUPER_ADMIN,
rejects weak/known-dev passwords, is idempotent, and refuses to run in production
without explicit authorization. Rotate the temporary password after first login.

## 13. Cloud verification

- `GET https://www.bzemarketplace.com/api/health` → `{"status":"ok"}` (or the
  Railway host directly: `https://bmplapi-production.up.railway.app/api/health`;
  the `api-dev` host an earlier revision named here is dead).
- `GET .../api/health/ready` → `{"status":"ready","checks":{"database":true,"redis":true,"storage":true}}`.
- Web loads at `dev.…`; register/login sets HttpOnly cookies; dashboard renders.
- Admin loads at `admin-dev.…`; sign in as the bootstrap admin; the applications
  queue is reachable; a document signed URL opens and the object is 403 when unsigned.
- Confirm rate limiting (repeated bad logins → 429) and CSRF (cross-origin
  mutation → 403) on the real domains.

## 14. Rollback

- **API (Railway):** redeploy the previous image/commit (Railway keeps prior
  deploys → "Rollback"). If a migration caused it, restore the DB snapshot taken
  in §11 or ship a corrective migration.
- **Web/Admin (Vercel):** "Promote" a previous production deployment (instant).
- **Storage:** objects are immutable keys; no rollback needed for R2.

## 15. Log access

- **API:** structured JSON logs (set `LOG_FORMAT=json`) in Railway's log viewer —
  each request logs id/method/route/status/duration/userId/role. Secrets, tokens,
  cookies, and signed URLs are **never** logged. Retention: use Railway's
  retention or forward to a log sink; see [`MONITORING.md`](./MONITORING.md).
- **Web/Admin:** Vercel function/build logs.

## 16. Error monitoring & CSP

- Sentry setup for API/web/admin/mobile: [`MONITORING.md`](./MONITORING.md).
  No DSNs are committed; the API is a no-op without `SENTRY_DSN`.
- **CSP plan:** enforce a nonce-based `Content-Security-Policy` once the exact
  script/style/inline surface is finalized (Next requires nonces for its runtime).
  Start in `Content-Security-Policy-Report-Only` with a report endpoint, then
  enforce. Baseline security headers already ship from `next.config.mjs`.

## 17. Stopping / removing the environment

- **Vercel:** delete the web + admin projects (or pause deployments).
- **Railway:** delete the API, PostgreSQL, and Redis services (this destroys the
  dev database — snapshot first if needed), then the project.
- **Cloudflare R2:** empty and delete the dev buckets and revoke the R2 API token.
- **Email/Sentry:** revoke the API key / disable the project.
- Rotate any secret that was ever set, even in dev.
