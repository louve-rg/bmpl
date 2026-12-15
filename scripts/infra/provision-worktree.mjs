#!/usr/bin/env node
'use strict';
// MDF-1705 (ITEM 2): make the C:/GSP/Temp/<id> clone-and-reinstall workaround
// unnecessary by giving a worktree a REAL, private node_modules tree, instead
// of the harness's current "junction the whole node_modules folder into the
// main checkout" shortcut.
//
// ROOT CAUSE, read directly off this host, not guessed: a fresh worktree's
// top-level `node_modules` is a Windows junction POINTING AT the physical
// `node_modules` directory inside the main checkout (C:/GSP/BMPL/node_modules
// itself -- not pnpm's own content-addressable store, which is a completely
// different, and safe, thing to share). Every worktree that still has this
// junction is therefore sharing ONE literal, mutable node_modules tree with
// every other worktree and with the main checkout. Any `pnpm install`
// anywhere in that set rewrites the one tree everyone else is also reading,
// which is exactly what dropped the generated Prisma client floor-wide and
// cross-wired peer symlinks (MDF-1176, MDF-1702, MDF-1703 in board.md).
//
// pnpm's OWN sharing mechanism -- a single global, content-addressable
// store (`pnpm store path`; on this host
// C:\Users\Admin\AppData\Local\pnpm\store\v11) -- is designed for exactly
// this: many projects installing concurrently from one immutable store,
// without touching each other's node_modules. That store is never disabled
// here and is left as-is. The fix is only to stop junction-sharing the
// *installed tree*, and instead give each worktree its own real node_modules
// that pulls from that shared, read-mostly store like any other pnpm project
// would.
//
// What this script does to a worktree:
//   1. Refuses to run against the main checkout itself (C:/GSP/BMPL) --
//      that tree is real and shared on purpose; this script is for the
//      *other* worktrees that got a hand-rolled junction instead of an
//      install of their own.
//   2. If the worktree's root `node_modules` is a symlink/junction pointing
//      OUTSIDE the worktree (the hazard scripts/check-node-modules-links.cjs
//      already diagnoses), removes just the LINK -- not the target, which
//      is the main checkout's own real data.
//   3. Runs `pnpm install --frozen-lockfile` IN THIS WORKTREE ONLY. This
//      creates a real, private node_modules here, backed by the shared
//      pnpm store. It does not write to, or rely on, any other worktree's
//      node_modules.
//   4. Runs `pnpm db:generate` so the Prisma client is generated into THIS
//      worktree's own node_modules/.prisma/client.
//   5. Re-runs the existing cross-link and freshness diagnostics
//      (scripts/check-node-modules-links.cjs, scripts/check-prisma-fresh.mjs)
//      to prove the result, instead of asserting it.
//
// This is safe to run concurrently in multiple worktrees at once: each
// invocation only ever writes inside its own worktree directory. It never
// touches C:/GSP/BMPL/node_modules or any other worktree's node_modules.
//
// Usage: node scripts/infra/provision-worktree.mjs [worktreeDir]
//        (defaults to cwd)

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAIN_CHECKOUT = path.resolve('C:/GSP/BMPL');
const worktreeDir = path.resolve(process.argv[2] || process.cwd());

function log(msg) {
  console.log(`[provision-worktree] ${msg}`);
}
function run(cmd, cmdArgs, cwd) {
  log(`$ ${cmd} ${cmdArgs.join(' ')}`);
  execFileSync(cmd, cmdArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

function main() {
  if (worktreeDir.toLowerCase() === MAIN_CHECKOUT.toLowerCase()) {
    console.error('[provision-worktree] refusing to run against the main checkout itself; this script is for secondary worktrees only.');
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(path.join(worktreeDir, '.git'))) {
    console.error(`[provision-worktree] ${worktreeDir} has no .git -- is this really a worktree?`);
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(path.join(worktreeDir, 'package.json'))) {
    console.error(`[provision-worktree] ${worktreeDir} has no package.json at its root -- wrong directory?`);
    process.exitCode = 1;
    return;
  }

  const nmPath = path.join(worktreeDir, 'node_modules');
  let removedJunction = false;
  if (fs.existsSync(nmPath)) {
    const lst = fs.lstatSync(nmPath);
    if (lst.isSymbolicLink()) {
      const target = path.resolve(worktreeDir, fs.readlinkSync(nmPath));
      const pointsOutside = !target.toLowerCase().startsWith(worktreeDir.toLowerCase());
      if (pointsOutside) {
        log(`node_modules is a link pointing outside this worktree (-> ${target}); removing the LINK only, not the target.`);
        fs.rmdirSync(nmPath); // a junction/symlink-to-dir removes as an empty dir on Windows; never recurses into target
        removedJunction = true;
      } else {
        log('node_modules is a link but already points inside this worktree; leaving it.');
      }
    } else {
      log('node_modules already exists as a real directory here; leaving it (install will update it in place).');
    }
  } else {
    log('no node_modules yet.');
  }

  run('pnpm', ['install', '--frozen-lockfile'], worktreeDir);
  run('pnpm', ['db:generate'], worktreeDir);

  const nmPathAfter = fs.existsSync(nmPath) ? fs.lstatSync(nmPath) : null;
  if (!nmPathAfter || nmPathAfter.isSymbolicLink()) {
    console.error('[provision-worktree] WARNING: node_modules is still a link after install -- the install may not have landed where expected.');
    process.exitCode = 1;
  }

  try {
    run('node', ['scripts/check-node-modules-links.cjs', worktreeDir], worktreeDir);
  } catch {
    process.exitCode = 1;
  }
  try {
    run('node', ['scripts/check-prisma-fresh.mjs'], worktreeDir);
  } catch {
    process.exitCode = 1;
  }

  if (process.exitCode) {
    console.error(`[provision-worktree] FAILED for ${worktreeDir}`);
  } else {
    log(`OK: ${worktreeDir} has its own real node_modules${removedJunction ? ' (replacing a cross-worktree junction)' : ''} and a fresh Prisma client.`);
  }
}

main();
