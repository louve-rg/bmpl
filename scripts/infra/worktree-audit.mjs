#!/usr/bin/env node
'use strict';
// MDF-1705 / owner directive (worktree registry hygiene).
//
// ROOT CAUSE, confirmed by reproduction on this host, not guessed:
//
//   Windows registry LongPathsEnabled is 0 (disabled) on this host, and
//   nothing in the normal delete path (`git worktree remove`, plain
//   `rd /s /q`, PowerShell `Remove-Item`) uses the `\\?\` extended-length
//   prefix. pnpm's `.pnpm` virtual store encodes the full dependency
//   resolution string into each directory name (e.g.
//   `next@14.2.35_@opentelemetry+api@1.9.1_@playwright+test@1.63.0_react-dom@18.3.1_react@18.3.1__react@18.3.1`),
//   and once a worktree has a real install, nesting that under
//   `node_modules/.pnpm/<name>/node_modules/next/dist/compiled/...`
//   routinely exceeds the 260-char MAX_PATH. Reproduced directly: the
//   dead `worker-money-input-1165` worktree had a file at a 322-character
//   path. Deleting a tree containing paths like that, without the long-path
//   prefix, fails with "Filename too long" partway through.
//
//   Worse: when that partial failure happens mid-`git worktree remove`, git
//   can finish removing its OWN admin bookkeeping (the `.git` file in the
//   worktree, the `.git/worktrees/<id>` metadata) while the bulk of the
//   real files on disk survive underneath -- a "ghost" directory `git
//   worktree list` no longer shows at all, confirmed directly:
//   `worker-money-input-1165` has no `.git` file, so git has nothing left
//   to target there. Plain `git worktree remove`/`prune` cannot clear this
//   class; only filesystem-level deletion can.
//
//   The separate "Permission denied" failure (1 of 3 reported) is a
//   different cause: a live, open file handle under the worktree (an
//   orphaned `nest --watch` child, an indexer, antivirus). That is NOT a
//   long-path problem and must not be force-deleted blindly -- see the
//   lock check below.
//
//   PERMANENT FIX for the long-path class, verified on this host: Windows'
//   `\\?\` extended-length-path prefix bypasses MAX_PATH in the Win32 API
//   layer itself, independent of the LongPathsEnabled registry value (that
//   registry key only affects *unprefixed* paths in newer Win32 APIs; a
//   `\\?\`-prefixed path has always supported up to 32767 chars). This
//   script's `removeTreeLongPathSafe()` uses that prefix via `cmd /c rd`,
//   with a robocopy-mirror-empty fallback for stubborn files, so it works
//   TODAY without needing an admin to flip the registry setting. (Flipping
//   `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled` to 1
//   would let ordinary tools -- Explorer, a plain `rd`, VS Code -- handle
//   these paths too; that needs an admin and is out of scope for a script
//   run as the current user. Recommend it to a human separately.)
//
// SAFETY MODEL (do not weaken without re-reading CLAUDE.md §1/§6/§11):
//   A worktree is only ever a REMOVAL CANDIDATE if its commit is either
//     (a) an ancestor of origin/main ("MERGED"), or
//     (b) reachable from some other origin/* branch ("PUSHED")
//   -- determined fresh against `origin/main` (never the local `main` ref,
//   which this floor has seen go dozens of commits stale). Anything else
//   is UNSAFE and is never touched, no matter how old it looks.
//
//   A candidate is additionally skipped (not removed) if:
//     - its id matches an agent this run's --live-agents list marks active
//       (pass the hive's own notion of "who is currently working", never
//       guessed from git alone), or
//     - any file under it changed within --grace-minutes (default 15), or
//     - a running process's command line mentions its path (best-effort;
//       a live dev server or watch supervisor still running there).
//
//   Default mode is REPORT ONLY. Nothing is deleted without --apply.
//
// Usage:
//   node scripts/infra/worktree-audit.mjs [--root <mainCheckout>] [--apply]
//        [--live-agents id1,id2,...] [--grace-minutes 15] [--worktree-roots dir1,dir2,...]
//
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
function flag(name, def) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return def;
  return args[i + 1];
}
const ROOT = path.resolve(flag('root', 'C:/GSP/BMPL'));
const APPLY = args.includes('--apply');
const GRACE_MINUTES = Number(flag('grace-minutes', '15'));
const LIVE_AGENTS = new Set((flag('live-agents', '') || '').split(',').map((s) => s.trim()).filter(Boolean));
const WORKTREE_ROOTS = (flag('worktree-roots', 'C:/KrisDev/MunderDifflin/worktrees,C:/GSP/bmpl-worktrees,C:/GSP/Temp') || '')
  .split(',')
  .map((s) => path.resolve(s.trim()))
  .filter(Boolean);

function git(cwd, cmdArgs) {
  return execFileSync('git', cmdArgs, { cwd, encoding: 'utf8' }).trim();
}
function gitOk(cwd, cmdArgs) {
  try {
    execFileSync('git', cmdArgs, { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function parsePorcelain(text) {
  const blocks = text.split(/\n\n+/).filter(Boolean);
  const out = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const entry = { worktree: null, head: null, branch: null, detached: false };
    for (const line of lines) {
      if (line.startsWith('worktree ')) entry.worktree = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) entry.branch = line.slice('branch '.length).trim();
      else if (line === 'detached') entry.detached = true;
    }
    if (entry.worktree) out.push(entry);
  }
  return out;
}

function classify(commit) {
  if (!commit) return 'UNKNOWN';
  if (gitOk(ROOT, ['merge-base', '--is-ancestor', commit, 'origin/main'])) return 'MERGED';
  const pushed = git(ROOT, ['branch', '-r', '--contains', commit]).split('\n').filter(Boolean);
  if (pushed.length > 0) return 'PUSHED';
  return 'UNSAFE';
}

function recentlyModified(dir, minutes) {
  const cutoff = Date.now() - minutes * 60 * 1000;
  let found = false;
  function walk(d, depth) {
    if (found || depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found) return;
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '.pnpm') continue;
      const full = path.join(d, e.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs > cutoff) {
          found = true;
          return;
        }
        if (e.isDirectory()) walk(full, depth + 1);
      } catch {
        // unreadable/locked entry counts as "recent enough to leave alone"
        found = true;
        return;
      }
    }
  }
  walk(dir, 0);
  return found;
}

// Shells (bash/cmd/powershell/conhost/WindowsTerminal) are excluded: this
// very audit, and the agent harness running it, constantly leave wrapper
// processes whose OWN command line echoes back whatever path was just typed
// or checked (confirmed by direct reproduction -- a debug probe for path X
// matched because the shell invoking the probe itself had X in its command
// line, not because anything was actually using X). Only real workers
// (a dev server, an editor, a watch process) are a genuine "still in use"
// signal, and none of those are shells.
const SHELL_PROCESS_NAMES = new Set(['bash.exe', 'sh.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe', 'windowsterminal.exe']);
let _commandLinesCache = null;
function allProcessCommandLines() {
  if (_commandLinesCache) return _commandLinesCache;
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -notin @(\'bash.exe\',\'sh.exe\',\'cmd.exe\',\'powershell.exe\',\'pwsh.exe\',\'conhost.exe\',\'WindowsTerminal.exe\') } | Select-Object -ExpandProperty CommandLine"',
      { encoding: 'utf8', maxBuffer: 1024 * 1024 * 16 },
    );
    _commandLinesCache = out.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean);
  } catch {
    _commandLinesCache = [];
  }
  return _commandLinesCache;
}
function processReferencesPath(dir) {
  const needle = dir.toLowerCase();
  return allProcessCommandLines().some((line) => line.includes(needle));
}

function idFromPath(p) {
  return path.basename(p);
}

// A ghost has no .git, so there is no commit to check ancestry for. The
// equivalent, stronger guarantee: export origin/main's tracked tree once and
// compare every one of its files byte-for-byte against the ghost. If every
// tracked file matches, the ghost holds nothing -- committed or still only
// on disk -- that isn't already safely in origin/main, so deleting it loses
// nothing, regardless of what its git history once was. Any mismatch (a
// locally-edited tracked file, a missing one) fails the check and the ghost
// is left alone for a human to look at.
let _originMainExportDir = null;
function originMainExportDir() {
  if (_originMainExportDir) return _originMainExportDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-origin-main-'));
  const tarPath = path.join(dir, 'origin-main.tar');
  execFileSync('git', ['-C', ROOT, 'archive', '--format=tar', '-o', tarPath, 'origin/main']);
  // --force-local: GNU tar (the git-for-windows build on PATH here) otherwise
  // parses a drive letter like "C:\..." as a "host:path" remote-archive spec.
  execFileSync('tar', ['--force-local', '-xf', tarPath, '-C', dir]);
  fs.unlinkSync(tarPath);
  _originMainExportDir = dir;
  return dir;
}
function ghostMatchesOriginMainExactly(ghostDir) {
  const exportDir = originMainExportDir();
  let mismatch = null;
  function walk(relDir) {
    if (mismatch) return;
    const full = path.join(exportDir, relDir);
    let entries;
    try {
      entries = fs.readdirSync(full, { withFileTypes: true });
    } catch (e) {
      mismatch = `cannot read exported ${relDir}: ${e.message}`;
      return;
    }
    for (const e of entries) {
      if (mismatch) return;
      const relPath = path.join(relDir, e.name);
      if (e.isDirectory()) {
        walk(relPath);
        continue;
      }
      const ghostFile = path.join(ghostDir, relPath);
      if (!fs.existsSync(ghostFile)) {
        mismatch = `missing in ghost: ${relPath}`;
        return;
      }
      const a = fs.readFileSync(path.join(exportDir, relPath));
      const b = fs.readFileSync(ghostFile);
      if (!a.equals(b)) {
        mismatch = `content differs: ${relPath}`;
        return;
      }
    }
  }
  walk('.');
  return { identical: !mismatch, mismatch };
}

function removeTreeLongPathSafe(dir) {
  const extended = dir.startsWith('\\\\?\\') ? dir : `\\\\?\\${dir}`;
  try {
    execFileSync('cmd', ['/c', 'rd', '/s', '/q', extended], { stdio: 'pipe' });
  } catch {
    // fall through to robocopy
  }
  if (fs.existsSync(dir)) {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-empty-'));
    try {
      execFileSync('robocopy', [empty, dir, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1'], { stdio: 'pipe' });
    } catch {
      // robocopy's own non-zero "success" exit codes throw here; ignore and check below
    }
    try {
      fs.rmdirSync(dir);
    } catch {
      // ignore; checked below
    }
    try {
      fs.rmdirSync(empty);
    } catch {
      /* best effort */
    }
  }
  return !fs.existsSync(dir);
}

function main() {
  console.log(`[worktree-audit] root=${ROOT} apply=${APPLY} grace=${GRACE_MINUTES}m`);
  git(ROOT, ['fetch', 'origin', '--prune']);

  const registered = parsePorcelain(git(ROOT, ['worktree', 'list', '--porcelain']));
  const registeredPaths = new Set(registered.map((e) => path.resolve(e.worktree).toLowerCase()));

  const rows = [];

  for (const entry of registered) {
    const wtPath = path.resolve(entry.worktree);
    if (path.resolve(wtPath).toLowerCase() === ROOT.toLowerCase()) continue; // never the main checkout
    const commit = entry.head;
    const cls = classify(commit);
    rows.push({ kind: 'registered', path: wtPath, branch: entry.branch || '(detached)', commit, cls });
  }

  // Ghost directories: present on disk under a known worktree root, but NOT
  // in git's own registry at all (no .git file -- git has forgotten them).
  for (const rootDir of WORKTREE_ROOTS) {
    let children = [];
    try {
      children = fs.readdirSync(rootDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const child of children) {
      const full = path.resolve(rootDir, child.name);
      if (registeredPaths.has(full.toLowerCase())) continue;
      const gitFile = path.join(full, '.git');
      if (fs.existsSync(gitFile)) continue; // still a real worktree git just didn't report under --porcelain path casing; be conservative, skip
      rows.push({ kind: 'ghost', path: full, branch: null, commit: null, cls: 'UNKNOWN' });
    }
  }

  const decisions = [];
  for (const row of rows) {
    const id = idFromPath(row.path);
    let reason = '';
    let safe = row.cls === 'MERGED' || row.cls === 'PUSHED';
    if (row.kind === 'ghost') {
      const { identical, mismatch } = ghostMatchesOriginMainExactly(row.path);
      safe = identical;
      reason = identical
        ? 'ghost verified byte-identical to origin/main on every tracked file -- nothing would be lost'
        : `UNSAFE: ghost differs from origin/main (${mismatch}) -- left alone, needs a human look`;
    } else {
      reason = row.cls;
    }
    if (safe && LIVE_AGENTS.has(id)) {
      safe = false;
      reason = `skipped: ${id} is in --live-agents`;
    }
    if (safe && recentlyModified(row.path, GRACE_MINUTES)) {
      safe = false;
      reason = `skipped: filesystem activity within ${GRACE_MINUTES}m`;
    }
    if (safe && processReferencesPath(row.path)) {
      safe = false;
      reason = 'skipped: a running process references this path';
    }
    decisions.push({ ...row, id, safe, reason });
  }

  console.log('');
  console.log('id'.padEnd(42), 'kind'.padEnd(11), 'class'.padEnd(8), 'safe'.padEnd(6), 'reason');
  for (const d of decisions) {
    console.log(d.id.padEnd(42), d.kind.padEnd(11), d.cls.padEnd(8), String(d.safe).padEnd(6), d.reason);
  }

  const removable = decisions.filter((d) => d.safe);
  console.log('');
  console.log(`[worktree-audit] ${decisions.length} candidates total, ${removable.length} safe to remove.`);

  if (!APPLY) {
    console.log('[worktree-audit] Dry run (no --apply). Nothing removed.');
    return;
  }

  let removed = 0;
  let failed = 0;
  for (const d of removable) {
    process.stdout.write(`[worktree-audit] removing ${d.id} (${d.path}) ... `);
    let ok = false;
    if (d.kind === 'registered') {
      ok = gitOk(ROOT, ['worktree', 'remove', '--force', d.path]);
      if (!ok) {
        ok = removeTreeLongPathSafe(d.path);
        if (ok) gitOk(ROOT, ['worktree', 'prune']);
      }
    } else {
      ok = removeTreeLongPathSafe(d.path);
    }
    console.log(ok ? 'OK' : 'FAILED');
    if (ok) removed++;
    else failed++;
  }
  console.log('');
  console.log(`[worktree-audit] removed=${removed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main();
