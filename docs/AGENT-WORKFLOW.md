# Agent development workflow

How autonomous agents make changes to BML without breaking production.

Read [`CLAUDE.md`](../CLAUDE.md) first — this document is the *process*; that one
is the *rules*. Where they appear to conflict, `CLAUDE.md` wins.

---

## 1. Roles

| Role | Who | Responsibility |
| --- | --- | --- |
| **Orchestrator** | Michael (`god`) | Decomposes work, assigns owners, reviews, integrates, holds the human's approval gates |
| **Implementer** | A specialist agent | Owns one task end to end: branch, change, tests, verification, report |
| **Reviewer** | A different agent, or Michael | Reviews significant changes before integration. **Never the implementer.** |
| **Approver** | The human product owner | The only one who can approve the gates in §7 |

An agent never reviews or merges its own work.

---

## 2. Branching

**No agent commits to `main`. Ever.** `main` is deployed automatically on merge:
API to Railway (which applies database migrations as its `preDeployCommand`) and
Web + Admin to Vercel. A commit to `main` is a production release.

One branch per task:

```
feat/<short-description>     new capability
fix/<short-description>      defect repair
chore/<short-description>    tooling, config, dependencies
docs/<short-description>     documentation only
test/<short-description>     tests only
```

Branch from an up-to-date `main`:

```bash
git fetch origin
git checkout -b fix/driver-queue-position origin/main
```

### Worktrees for concurrent work

When two or more agents work at the same time, each takes an **isolated
worktree** so they cannot corrupt each other's build output, generated Prisma
client or `node_modules`:

```bash
git worktree add ../bmpl-driver-queue -b fix/driver-queue-position origin/main
cd ../bmpl-driver-queue
pnpm install --frozen-lockfile
pnpm db:generate
```

A worktree needs its own install (`node-linker=isolated`), which costs disk and
about half a minute. For a single agent working alone, a plain branch in the
main checkout is fine. **Two agents in one checkout is not.**

Remove it when the work is integrated: `git worktree remove ../bmpl-driver-queue`.

### A shared worktree can be on someone else's branch when you arrive

A worktree is shared disk, not a lock. Another agent can leave it checked out
on their own branch, mid-task, and the next agent to show up sees that branch's
files, not `main`, with nothing on screen flagging it. Before trusting *any*
file you did not just write yourself in a shared worktree — and before running
`git checkout` in one — confirm what branch it is actually on
(`git branch --show-current`) and read the content you care about straight
from the object store instead of the working directory:
`git show origin/<branch>:<path>`. That command is immune to whatever the
worktree's files currently say, so it tells you whether anything of value sits
on the branch you're about to switch off of, before you switch. If you find a
shared worktree parked on a branch that is not its default, verify first, then
switch back explicitly — don't just start editing on top of what's there.

### After pulling or rebasing `main` into an existing branch

A plain `git pull` or `git rebase origin/main` brings in new source, but
nothing rebuilds for you — if a package you depend on changed, your
worktree's `dist` is now stale and nothing will say so on its own. Rebuild
before trusting anything after a sync:

```bash
pnpm turbo run build --force
```

**Use `--force`, not a filtered, cache-enabled `pnpm turbo run build
--filter=<pkg>`.** FLOOR-STALEDIST recorded a filtered turbo build — run
exactly as this document used to recommend, with a correct `dependsOn` in
`turbo.json` and a correct workspace dependency — still skip rebuilding
`packages/validation`, with no signal in the output that it had happened.
The cause is still open (see `CLAUDE.md`'s note on this), so until it is
found, `--force` is the only build in this repo documented to not read a
stale cache entry; a filtered build without it is not proof the result is
current.

---

## 3. Committing

Commit **coherent** changes — one commit should be one comprehensible step, not
a day's worth of unrelated edits, and not thirty commits of "wip".

Follow the existing message style. The subject says, in plain English, what
changed **for a person using the product** — not which function was edited:

```
fix(shipping): one road could be configured as three lanes at three prices
fix(payments): a wallet could be overspent by concurrent requests
feat(wallet): a tester can fund their own wallet, and test money stays test money
```

The body explains *why*, what was rejected, and what deliberately did not
change. Migrations carry the same explanation in their SQL (see
`packages/database/CLAUDE.md`).

Do not include unrelated files. If `git status` shows something you did not
intend to change, find out why before committing it.

### A script-driven edit can silently eat non-ASCII characters in a comment

Nothing catches this on its own: no test fails, typecheck passes, ESLint is
silent. Em dashes, arrows and ellipses in **code comments** can be dropped
by an edit script, and the only evidence is deleted comment lines sitting in
a diff — exactly the part of a diff people skim past. Confirmed tonight
(2026-11-30) on `apps/api/src/realestate/properties.service.ts` across two
PRs, found only because its author read their own diff and noticed the
deleted lines.

Before pushing a branch where an edit script (not a hand-typed change)
touched a file with non-ASCII comments, check it rather than skim it:

```bash
git show <ref>:<path> | grep -cP '[^\x00-\x7F]'   # run on your branch AND on main
```

**The counts must match.** 15 on `main` and 12 on your branch means three
lines lost their characters. Also grep the branch for the classic signs of
*double*-encoding rather than loss — `â€`, `Ã`, the replacement character —
since those indicate a different failure than deletion. And the one that
gets skipped because it is the obvious one: **read the deleted lines in
your own diff before you push.**

This is the same shape as `grep -c` miscounting a one-line JSON array and a
cached typecheck that never read a newly added file (`CLAUDE.md` §10): the
tooling reports success while the thing you actually cared about did not
happen. git-bash heredocs have the same failure mode for non-ASCII in a
*commit message* — use the `Write` tool plus `git commit -F <file>` there
instead of a heredoc.

---

## 4. Verification — run it before you claim it

**Never state that a check passed without having run it and read the output.**
Paste the real result into your report. "Should pass" is not a result.

Run the checks appropriate to what you touched. Cheapest useful set, always:

```bash
pnpm turbo run typecheck    # 21/21 expected (2026-12-16) — this drifts; see
                            # CLAUDE.md §10 for how to re-derive it rather than
                            # trusting this comment
pnpm test:unit
```

| If you changed… | Also run |
| --- | --- |
| `packages/shared` or `packages/validation` | `pnpm turbo run test --filter=@bmpl/shared --filter=@bmpl/validation --filter=@bmpl/web` |
| Anything in `apps/api/src` | `pnpm --filter @bmpl/api test:integration` and `pnpm --filter @bmpl/api build` |
| The Prisma schema or a migration | `pnpm db:generate`, then the integration suite (its `globalSetup` applies migrations to a real database) |
| Money, escrow or settlement | integration: `shipment-payments`, `wallet-authorization`, `wallet-activation`, `settlement`, `self-service-funding` |
| Dispatch, driver, delivery or shipping | integration: `self-delivery`, `self-courier`, `dispatch`, `dispatch-engine`, `driver-queue` |
| Addresses or checkout | integration: `orders`, `shipping`; unit: `apps/web/lib/address.test.ts` |
| `apps/web` | `pnpm --filter @bmpl/web test` and `pnpm --filter @bmpl/web build` |
| `apps/admin` | `pnpm --filter @bmpl/admin build` (no test suite exists yet) |
| Any user-facing copy | `pnpm turbo run test --filter=@bmpl/shared` (brand copy: it is **BML**, never BMPL) |

**Any foreground/background color pairing** (glass-scoped or light-surface)
is governed by a permanent owner standard, not style preference —
[`docs/design/CONTRAST-STANDARD.md`](design/CONTRAST-STANDARD.md). **This
paragraph used to say the automated check wasn't built yet — it is now**:
`apps/web/lib/adaptive-text-guard.ts` (plus `.test.ts`, `-ratchet.ts` and
`-baseline.json`, all four real, confirmed on `origin/main`) runs inside
`apps/web`'s unit-test job, which is part of the required `Build, typecheck
& unit tests` check, and a new risky body-text class on a page the guard
scans **fails that required check**, not just a style nit. Verify any
touched pairing by hand against its actual rendered background, not its
parent's declared theme, before relying on the guard alone — that
distinction is exactly how the platform's known violations were missed in
the first place.

### A brand-new `apps/web` component with ordinary Tailwind text colours can fail a required check your own component's tests never see

Measured (2026-11-30, PR #1032): the author's own component tests (8/8) and
a forced `typecheck` (4/4) both passed; CI's `Build, typecheck & unit
tests` still failed. The full `apps/web` suite reproduced it — 142 files
passed, 1 failed: `adaptive-text-guard`'s own test, reporting a *new* risky
match not in its baseline, from two ordinary classes (`text-slate-700`,
`text-slate-600`) on a component nobody had touched the guard for.

**The fix goes in the component, never in the baseline.** Replace the
ordinary Tailwind color class with the adaptive token
(`text-[color:var(--bmpl-text)]`, `text-[color:var(--bmpl-text-muted-strong)]`,
etc. — see `CONTRAST-STANDARD.md` for the token list) and re-run the full
suite. **Editing a baseline entry or `scanRoots` in
`adaptive-text-guard-baseline.json`/`-ratchet.ts` to make a specific new
file pass is the forbidden move**, not a shortcut — it widens what the
ratchet accepts platform-wide for every future file, not just this one.

**Why "my tests passed" didn't catch this: a component-scoped run and the
repo's required unit job are different claims.** The full `apps/web` suite
is on the order of 143 files / ~1200 tests at time of writing (this count
moves with every merge, same caveat as `CLAUDE.md` §10's integration-suite
count) — **if your own verification run reports a number anywhere near your
own file's test count, you ran the wrong scope** and have not actually
exercised this guard at all.

Unlike every other entry in this file and in `CLAUDE.md` §10/§12, this trap
is **loud, not silent** — a required check genuinely reddens. What makes it
worth writing down anyway: the failure names the file you just wrote, and
the obvious-looking fix (add a baseline entry so the red goes away) is
exactly the one that is forbidden.

The integration suite needs `TEST_DATABASE_URL` and a live Postgres, Redis and
MinIO (`pnpm infra:up`). **If you cannot run it, say so explicitly in your
report** — do not silently omit it, and do not present unit tests as though they
covered the same ground.

**That Postgres/Redis/MinIO is shared, on purpose, by every worktree on this
host** (BMPL-297) — `pnpm infra:up` is safe to run any time (idempotent), but
`pnpm infra:down` stops it for every other worktree too, and asks for
confirmation before doing that; on a non-interactive agent it refuses outright
rather than hanging on a prompt nobody can answer (pass `-- --yes` if you
genuinely mean to stop it). See `docker-compose.yml`'s own top comment before
touching this infra directly with `docker` commands instead of the `pnpm`
scripts.

> **Docker is installed and the suite runs on this machine** — 691 tests across
> 55 spec files, about 8 minutes, against real Postgres, Redis and MinIO.
> Verified 2026-09-03.
>
> ```bash
> pnpm infra:up
> # One-time only: compose provisions the `bmpl` dev database but not the
> # disposable test database that TEST_DATABASE_URL names.
> docker exec bmpl-postgres psql -U bmpl -d postgres -c "CREATE DATABASE bmpl_test OWNER bmpl;"
> pnpm --filter @bmpl/api test:integration
> ```
>
> So there is no excuse for an unverified API change. **Run it before you hand
> the work back**, and paste the tail of the output. A change to `apps/api/src`,
> the Prisma schema, money, dispatch or routing that has not been through this
> suite is not verified, however green the unit tests are.
>
> It is still not the whole story: CI additionally runs it on a clean database
> from scratch, which catches migration and ordering problems a warm local
> database can hide. Local green is necessary, not sufficient.

### Checks that are already red — not your regression

`pnpm lint` (no ESLint config exists), `pnpm format:check` (~490 files) and
`pnpm test` / `turbo run test` (three packages declare a `test` script with no
tests). See `CLAUDE.md` §10. Do not fix these as a side effect; do not let them
mask a real failure either — read the output.

**Never run `pnpm format:write`.**

### Counting results — a compact JSON array is one line, and a harness notice is not a measurement

**`grep -c` counts matching *lines*, not matches.** A CI job-results array
fetched as compact JSON is a single line, so `grep -c success` returns `1`
whether it holds one success or twenty — silent, confident, and wrong. Count
tokens, not lines: `tr ',' '\n' | grep -cx success`, or parse the JSON
properly. This one habit has produced more false confidence on this floor
than any other single thing.

**A harness notice's commit count is not a measurement, however precise it
looks.** Two were wrong the same night: a worktree-reap notice claimed a
branch was 50 commits ahead of `main` when the truth was 0 commits ahead
with six uncommitted files; a temp-branch notice claimed `main` was missing
103 commits a branch held, when `git rev-list --count origin/main..<branch>`
returned `1`. **Always measure both directions yourself** —
`git rev-list --count A..B` and `git rev-list --count B..A` — and read
`git diff --name-only` before trusting either a stated count or a claim
about what a branch contains.

**`gh api .../actions/jobs/<id>/logs` can print NOTHING and still exit 0.**
A job log containing terminal escape sequences (color codes — almost any
real CI log) makes the CLI refuse to print it, but **the refusal message
goes to stderr**, not stdout: `"the response contains terminal escape
sequences; pass --allow-escape-sequences to output it anyway."` Redirect
stdout to a file the ordinary way and you get a silent zero-byte file —
indistinguishable from "the run hasn't produced a log yet," which
`gh run view --log-failed` genuinely does say while a run is still
incomplete. Those two different situations print the same nothing; this
cost two full rounds of wrongly concluding "still in progress" one night.
**The working recipe:**

```bash
gh api repos/<owner>/<repo>/actions/jobs/<id>/logs --allow-escape-sequences \
  | sed -e 's/\x1b\[[0-9;]*[a-zA-Z]//g' -e 's/[^[:print:]\t]//g' > out.txt
```

To find which step failed with no log at all (fastest, and confirms which
commit was actually measured):

```bash
gh api repos/<owner>/<repo>/actions/jobs/<id> \
  --jq '.head_sha, (.steps[]|select(.conclusion=="failure")|.name)'
```

---

## 5. Handing work back

The implementer reports: what changed, why, the verification commands run and
their **actual output**, what was *not* verified, and anything found but
deliberately left alone.

**If verification fails, the work goes back to the implementing agent.** It is
not the reviewer's job to fix it, and a failing check is never "flaky" until
somebody has proved it. Re-run, diagnose, fix, re-verify, re-report.

### Review

Significant changes are reviewed by a different agent or by Michael before
integration. "Significant" means any of:

- money, escrow, settlement or the ledger
- authorization, authentication or a guard
- dispatch, driver assignment or routing
- a Prisma migration
- anything touching a named invariant in `CLAUDE.md` §6
- more than ~200 changed lines, or more than ~10 files

The reviewer checks: does it do what the task asked; does it break a named
invariant; is a rule now stated twice; is there a test that would have caught
the original defect; is the scope clean; were the right checks actually run.

Documentation-only and test-only changes may be integrated on the implementer's
own verification, with Michael's sign-off.

---

## 6. Integration

Only verified, reviewed work is integrated. Michael integrates; implementers do
not merge their own branches.

The route to `main` is a **pull request**, because CI runs on pull requests into
`main` and on pushes to `main` — **and nowhere else**. Pushing a feature branch
runs nothing and tests nothing. The integration suite runs in CI *only* on the
PR, so for anyone without local Postgres the PR is the first real test.

### A stacked pull request (base = another feature branch, not `main`) gets ZERO CI — not deferred, absent

`.github/workflows/ci.yml` declares `on.pull_request.branches: [main]`. A PR
whose base is a feature branch never triggers a run at all. Measured
tonight: two stacked PRs (one based on a feature branch, one based on
*that* PR's branch) showed only the two Vercel preview-deploy checks — none
of the six required checks existed on either, while a sibling PR based
directly on `main` had all six. **In the GitHub UI a PR like this shows no
failures, which reads as healthy. It is not healthy — it is untested.**
Same shape as the rest of this section: nothing reported a problem because
nothing ran.

**Retargeting a stacked PR's base to `main` does not start its CI either.**
`gh pr edit <n> --base main` changes the base and `mergeable` recomputes,
but the check list is unchanged seconds later. The reason: a base change
fires GitHub's `edited` pull-request activity type, and `ci.yml`'s trigger
only listens for the default set — `opened`, `synchronize`, `reopened` —
which does not include `edited`.

**What actually starts it: close the PR, then reopen it** (`gh pr close
<n>` then `gh pr reopen <n>`) — `reopened` *is* in the default set, so all
six required checks appear and start immediately, with no new commit and
review state intact. An empty commit (`git commit --allow-empty`) also
works, by firing `synchronize` instead, at the cost of a junk commit in the
history. `workflow_dispatch` is not an option here — `ci.yml` has no manual
trigger (tracked separately as MDF-679).

**The practical consequence:** a stack of three PRs is three *sequential*
CI cycles, not three parallel ones, and every retarget in that stack needs
its own close/reopen to actually begin — assuming a retarget alone is
enough means sitting and waiting on checks that were never going to appear.

CI must be green: build + typecheck + unit, the integration job, and the
gitleaks secret scan. (`format:check` and `lint` are `continue-on-error` and are
expected to be red.)

**Merging is not a separate deployment decision to make later** — merging to
`main` deploys the API automatically and runs its migrations (§2), so there is
no staging pause between a merge and real users. The product owner has
delegated approval for merging an ordinary implementation pull request to
Michael — a recorded decision, not new latitude. A pull request that runs a
database migration is not covered by that delegation: it still needs
Michael's own personal safety review before it merges, and stays gated under
the human-approval rules in §7.

After a merge, confirm all three services are actually serving the new commit
rather than assuming it:

```bash
curl -s https://www.bzemarketplace.com/api/health          # {"status":"ok","commit":"..."}
curl -s https://www.bzemarketplace.com/api/health/ready    # database, redis, storage
curl -sI https://www.bzemarketplace.com/ | grep -i x-bmpl-commit
curl -sI https://bmpl-admin.vercel.app/  | grep -i x-bmpl-commit
```

**Do not delete the branch, and do not remove the worktree — return it to a
detached HEAD at `origin/main` instead.** A remote branch left undeleted
costs nothing. Why this matters: `gh pr merge --delete-branch` tries to
remove the *worktree* along with the branch when that branch is still
checked out there, and on this host the removal can die partway through a
long path, leaving the worktree half-stripped and unregistered rather than
cleanly gone (2026-09-28: this exact sequence destroyed three long-lived
worktrees — bmpl-qa, bmpl-web and bmpl-docs — the same morning; all three
were repaired the same day). A worktree left at a detached HEAD, with no
branch checked out, has nothing for a future `--delete-branch` to chase.

Immediately after a merge, on the host, run:

```bash
node scripts/detect-tracked-deletions.mjs
```

This runs after a merge, by hand, rather than in CI, because it checks `git
status` across every worktree linked to this repo **on the machine it runs
on** — a GitHub Actions runner is one fresh, ephemeral clone with no
visibility into any other checkout, so the question this script answers has
no meaning there (see that job's own comment in `.github/workflows/ci.yml`
for why it is deliberately excluded).

---

## 7. Gates — require the human's explicit approval

An agent must **stop and ask**, every time, for:

- **Merging to `main`**, opening a PR for merge, or anything that deploys —
  except an ordinary implementation pull request, whose merge Michael may now
  do without the owner's separate sign-off (a delegated decision, not new
  latitude; see §6). A pull request that runs a database migration is not
  part of that exception: it stays gated under "any production database
  operation," below, exactly as it was.
- **Any production database operation**, including running a migration against
  production and any read that requires production credentials
- **Enabling, wiring or scaffolding real-money movement** — payment provider,
  card or bank rail, top-up, payout, refund-to-source, withdrawal
- **Changing, adding or rotating any secret or production environment variable**,
  including `ENABLE_SELF_SERVICE_TEST_FUNDING` and `dispatchAutomatic`
- **Any destructive operation**, anywhere: `git push --force`, history rewriting,
  deleting a remote branch, dropping or truncating data, deleting wallet or
  audit history, mass-modifying records
- **Creating production business configuration** — hubs, routes, courier lanes,
  rates, carriers, drivers
- **A repo-wide mechanical change** such as formatting or a rename
- **Spending money** or signing up for a third-party service

Michael holds these gates and asks the human directly, except the ordinary-
implementation-merge exception noted above, which the owner has delegated to
Michael outright. An agent that believes a gate should open writes the
request; it does not open it.

When blocked on the human, the task moves to `blocked` on the board with the ask
recorded on the card. Work continues on everything that does not depend on the
answer.

---

## 8. Uncertainty

If an agent does not know what a price should be, which towns are connected, how
a fee splits, what a status transition means commercially, or whether something
is permitted — it **reports that and asks**. It does not guess, and it does not
invent a business rule to make a test pass or fill a screen. See `CLAUDE.md` §12.

A plausible invention in this system becomes a real charge to a real person.
