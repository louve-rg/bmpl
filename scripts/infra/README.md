# Worktree & environment infrastructure (MDF-1705)

The owner's standard: a new employee or temp must never receive a
development assignment in an environment that cannot build or test the
application. This directory holds the permanent fixes for the four items
the owner named, each independently shippable. Root causes below were
confirmed by direct reproduction on this host, not guessed.

## Item 1 — worktree registry (`worktree-audit.mjs`)

**Symptom:** `git worktree list` under `C:/GSP/BMPL` accumulated dozens of
dead temp worktrees; plain `git worktree remove` failed with "Filename too
long" (2 of 3 observed failures) or "Permission denied" (1 of 3).

**Root cause, confirmed:**
- Windows `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled`
  is `0` on this host, and nothing in the normal delete path (`git worktree
  remove`, `rd /s /q`, PowerShell `Remove-Item`) uses the `\\?\`
  extended-length-path prefix. pnpm's `.pnpm` virtual store encodes the full
  dependency-resolution string into each directory name (e.g.
  `next@14.2.35_@opentelemetry+api@1.9.1_@playwright+test@1.63.0_react-dom@18.3.1_react@18.3.1__react@18.3.1`),
  and nesting that under `node_modules/.pnpm/<name>/node_modules/next/dist/
  compiled/...` routinely exceeds the 260-char MAX_PATH. Reproduced directly:
  a file at a 322-character path inside the dead `worker-money-input-1165`
  worktree.
- Worse: when that failure happens mid-`git worktree remove`, git can finish
  removing its OWN admin bookkeeping (the worktree's `.git` file, the
  `.git/worktrees/<id>` metadata) while the bulk of the real files survive
  on disk underneath — a **ghost** directory `git worktree list` no longer
  shows at all, and that git itself has no way to target again. Confirmed:
  `worker-money-input-1165` had no `.git` file. There are ~90 of these under
  `C:/KrisDev/MunderDifflin/worktrees` and `C:/GSP/bmpl-worktrees` alone,
  none of which show up in `git worktree list` — the "76 entries" figure in
  the original card only ever saw half the problem.
- The separate "Permission denied" case is a live, open file handle (an
  orphaned `nest --watch` child, an indexer, antivirus) — a different cause,
  and the tool below never force-deletes past one.

**Permanent fix, verified working without an admin changing the registry
key:** Windows' `\\?\` extended-length-path prefix bypasses MAX_PATH in the
Win32 API layer itself, independent of `LongPathsEnabled` (that key only
governs *unprefixed* paths; a `\\?\`-prefixed path has always supported up
to 32767 chars). Confirmed by reproduction: `cmd /c rd /s /q "\\?\<path>"`,
falling back to a robocopy-mirror-empty-directory trick for anything that
leaves behind, deleted `worker-money-input-1165` cleanly. `worktree-
audit.mjs` uses this for every removal.

**Recommended separately, needs a human (elevation):** setting
`LongPathsEnabled` to `1` would let *every* ordinary tool (Explorer, a plain
`rd`, VS Code) handle these paths too, not just this script. One command,
run as Administrator:
```powershell
Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name LongPathsEnabled -Value 1
```
Not attempted here — it is a system setting change and needs elevation this
agent does not have and should not assume.

**Safety model (default is report-only; nothing is deleted without
`--apply`):** a worktree is only ever a removal candidate if its commit is
an ancestor of `origin/main` (**MERGED**) or reachable from some other
`origin/*` branch (**PUSHED**) — checked fresh against `origin/main`, never
the local `main` ref, which this floor has seen go dozens of commits stale.
A ghost (no `.git`) has no commit to check, so it is instead byte-compared,
file for file, against a fresh export of `origin/main`'s tracked tree; any
difference leaves it alone for a human, which is why today's run safely
found 0 of the ~90 ghosts removable (they're all pre-`.dockerignore` — added
2026-07-23 — snapshots, far older than any file-identity check this script
can safely do automatically; reclaiming that disk space needs a person, or a
follow-up tool that matches ghost content against specific historical
commits, which is more work than was safe to build and ship in the time
available here).  A candidate is additionally skipped if it matches
`--live-agents`, if anything under it changed within `--grace-minutes`
(default 15), or if a running (non-shell) process's command line still
mentions its path.

```bash
node scripts/infra/worktree-audit.mjs                       # report only
node scripts/infra/worktree-audit.mjs --apply --live-agents <id1,id2,...>
```

Always pass `--live-agents` with the hive's own current list of active
agent ids (from `memory-index.md`) on top of the automatic checks — this
script has no other way to know who the hive currently considers "in use."

## Item 2 — provisioning (`provision-worktree.mjs`)

**Symptom:** a new temp worktree has no per-package `node_modules`, so
`pnpm db:generate` refuses and nothing can be typechecked or tested in
place. The workaround five workers used — clone to `C:/GSP/Temp/<id>`,
install and generate there — works but duplicates the whole repo per temp.

**Root cause, confirmed:** a fresh worktree's root `node_modules` is a
Windows **junction pointing directly at `C:/GSP/BMPL/node_modules`** — the
main checkout's own real, physical tree, not pnpm's separate
content-addressable store. Every worktree with this junction is sharing
ONE literal, mutable node_modules tree with the main checkout and with
every other worktree that has the same junction. Any `pnpm install`
anywhere in that set rewrites the one tree everyone else is reading, which
is what dropped the generated Prisma client floor-wide and cross-wired peer
symlinks (MDF-1176, MDF-1702, MDF-1703 — see board.md).

pnpm's OWN sharing mechanism — one global, read-mostly,
content-addressable store (`pnpm store path`; on this host
`C:\Users\Admin\AppData\Local\pnpm\store\v11`) — is a completely different
and safe thing to share; it is designed for exactly this (many projects
installing concurrently). It is never disabled by this fix.

**Fix:** `provision-worktree.mjs` removes only the cross-worktree
**junction itself** (never the target it points at — that's the main
checkout's real data) and runs a real `pnpm install --frozen-lockfile` +
`pnpm db:generate` scoped to that worktree. The result is a private,
real node_modules that only ever reads from the shared pnpm store, and
writes nothing outside itself.

```bash
node scripts/infra/provision-worktree.mjs [worktreeDir]   # defaults to cwd
```

Safe to run in several worktrees **at the same time** — each invocation
only touches its own directory and its own worktree's `node_modules`; it
never writes to `C:/GSP/BMPL/node_modules` or to another worktree.

## Item 3 — services

Docker Desktop, Postgres, Redis and MinIO were all confirmed available and
healthy at the time of this work (`docker compose ps`: all three containers
`Up ... (healthy)`). Recovery is already repeatable and already committed —
nothing new was needed here:

```bash
pnpm infra:up      # docker compose up -d (idempotent; chained into `pnpm setup`)
pnpm infra:down    # scripts/infra-down-guard.mjs -- asks for confirmation,
                   # because this stops the ONE shared Postgres/Redis/MinIO
                   # for every worktree on the host at once, not just yours
```

**Per-worker isolation:** `docker-compose.yml` states this explicitly and
it was verified true by reading it directly — dev infra is **shared on
purpose** across every worktree on this host (the same way a team shares
one dev database); giving each worktree its own containers is explicitly
called out as the wrong fix. The one place isolation already exists, and
is the right place for it, is the **test** database: root `CLAUDE.md`
("Running the integration suite locally") already documents a wrapper that
redirects a local integration run from the shared `bmpl_test` to a
per-worktree `bmpl_test_<worktree>` database, created automatically, so
concurrent integration suites don't truncate each other's data. That
mechanism already existed before this work; it is not new here. Answer to
the owner's question: **per-worker isolation for the shared dev Postgres/
Redis/MinIO is deliberately NOT done** (by design); per-worker isolation
for the **test** database **is already done** and is the reason concurrent
`test:integration` runs don't produce the false-green/transaction-timeout
failures the card described — those come from a *different* worktree's
install corrupting the shared store (item 2), not from database
contention, which this project already isolated.

## Item 4 — preflight (`preflight.mjs`)

One repeatable command a new temp or employee runs before its first
assignment:

```bash
node scripts/infra/preflight.mjs
```

Checks Node/pnpm versions, that `node_modules` is this worktree's own (not
a cross-worktree junction — reuses `scripts/check-node-modules-links.cjs`),
that the Prisma client is generated and fresh (reuses
`scripts/check-prisma-fresh.mjs`), that Postgres/Redis/MinIO are reachable,
and then actually force-builds, typechecks and tests the two smallest real
workspace packages (`packages/shared`, `packages/validation`) — proving the
toolchain works, not just that files exist. Every failure prints the exact
command to fix it. A pass does **not** substitute for the ~15-minute
integration suite before a change that touches `apps/api/src`, the Prisma
schema, money, dispatch or routing — the script says so on success.

## Concurrency proof (owner's explicit acceptance criterion)

See `docs/infra-concurrent-provisioning-proof.md` for the real command
output from provisioning and building/testing from two independent
worktrees at the same time.
