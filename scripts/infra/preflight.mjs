#!/usr/bin/env node
'use strict';
// MDF-1705 (ITEM 4): one repeatable command a new employee or temp runs
// before its first assignment, that proves THIS worktree can actually build
// and test -- and fails loudly, with the specific remedy, the moment it
// can't, instead of letting the temp discover it three tool-calls into real
// work (as every C:/GSP/Temp/<id> clone-and-reinstall workaround in
// board.md did).
//
// Deliberately fast: it proves the toolchain works using the two smallest
// real workspace packages (packages/shared, packages/validation) rather
// than building/testing everything. It is not a substitute for
// `pnpm --filter @bmpl/api test:integration` before a change that actually
// touches apps/api/src, the Prisma schema, money, dispatch or routing --
// see root CLAUDE.md "Running the integration suite locally".
//
// Usage: node scripts/infra/preflight.mjs   (run from the worktree root)
// Exit 0: this worktree can build and test. Exit 1: see the printed remedy.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const cwd = process.cwd();
let failures = 0;

function ok(label) {
  console.log(`[preflight] OK   ${label}`);
}
function fail(label, remedy) {
  failures++;
  console.error(`[preflight] FAIL ${label}`);
  console.error(`             remedy: ${remedy}`);
}
function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', ...opts });
}

function checkNodeVersion() {
  const nvmrcPath = path.join(cwd, '.nvmrc');
  let wanted = '22-24';
  if (fs.existsSync(nvmrcPath)) wanted = fs.readFileSync(nvmrcPath, 'utf8').trim();
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22 && major <= 24) ok(`node ${process.versions.node} (wants ${wanted})`);
  else fail(`node ${process.versions.node} (wants ${wanted})`, `install/use Node 22-24, e.g. via nvm: nvm use ${wanted}`);
}

function checkPnpm() {
  try {
    const v = run('pnpm', ['--version']).trim();
    ok(`pnpm ${v} available`);
  } catch {
    fail('pnpm not found on PATH', 'install pnpm: npm i -g pnpm (or corepack enable)');
  }
}

function checkIsWorktree() {
  const gitPath = path.join(cwd, '.git');
  if (!fs.existsSync(gitPath)) {
    fail('no .git here', `run this from a real worktree root, not ${cwd}`);
    return;
  }
  ok('.git present (real worktree)');
}

function checkNodeModulesReal() {
  const nm = path.join(cwd, 'node_modules');
  if (!fs.existsSync(nm)) {
    fail('no node_modules', 'run: node scripts/infra/provision-worktree.mjs');
    return;
  }
  const lst = fs.lstatSync(nm);
  if (lst.isSymbolicLink()) {
    const target = path.resolve(cwd, fs.readlinkSync(nm));
    if (!target.toLowerCase().startsWith(cwd.toLowerCase())) {
      fail(
        `node_modules is a link into another worktree (${target})`,
        'run: node scripts/infra/provision-worktree.mjs  -- gives this worktree its own real install',
      );
      return;
    }
  }
  try {
    run('node', ['scripts/check-node-modules-links.cjs', cwd]);
    ok('node_modules is this worktree\'s own (no dangling cross-worktree links)');
  } catch (e) {
    fail('node_modules has dangling cross-worktree links (MDF-1176)', 'run: node scripts/infra/provision-worktree.mjs');
  }
}

function checkPrismaFresh() {
  try {
    run('node', ['scripts/check-prisma-fresh.mjs']);
    ok('Prisma client generated and fresh');
  } catch {
    fail('Prisma client missing or stale', 'run: pnpm db:generate');
  }
}

function checkPort(host, port, label, remedy) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port, timeout: 2000 });
    socket.on('connect', () => {
      ok(`${label} reachable on ${host}:${port}`);
      socket.destroy();
      resolve();
    });
    socket.on('error', () => {
      fail(`${label} not reachable on ${host}:${port}`, remedy);
      resolve();
    });
    socket.on('timeout', () => {
      fail(`${label} did not respond on ${host}:${port} within 2s`, remedy);
      socket.destroy();
      resolve();
    });
  });
}

async function checkServices() {
  const dockerUp = 'docker compose up -d   (from the repo root; Docker Desktop must be running)';
  await checkPort('127.0.0.1', 5432, 'Postgres', dockerUp);
  await checkPort('127.0.0.1', 6379, 'Redis', dockerUp);
  await checkPort('127.0.0.1', 9000, 'MinIO', dockerUp);
}

function checkBuildAndTypecheck() {
  try {
    run('pnpm', ['turbo', 'run', 'build', '--filter=@bmpl/shared', '--filter=@bmpl/validation', '--force']);
    ok('build: @bmpl/shared + @bmpl/validation (forced, no stale cache)');
  } catch (e) {
    fail('build failed for @bmpl/shared / @bmpl/validation', `inspect: pnpm turbo run build --filter=@bmpl/shared --filter=@bmpl/validation --force\n${String(e.stdout || e.message).slice(-2000)}`);
    return false;
  }
  try {
    run('pnpm', ['turbo', 'run', 'typecheck', '--filter=@bmpl/shared', '--filter=@bmpl/validation']);
    ok('typecheck: @bmpl/shared + @bmpl/validation');
  } catch (e) {
    fail('typecheck failed for @bmpl/shared / @bmpl/validation', `inspect: pnpm turbo run typecheck --filter=@bmpl/shared --filter=@bmpl/validation\n${String(e.stdout || e.message).slice(-2000)}`);
    return false;
  }
  try {
    run('pnpm', ['turbo', 'run', 'test', '--filter=@bmpl/shared', '--filter=@bmpl/validation']);
    ok('test: @bmpl/shared + @bmpl/validation');
    return true;
  } catch (e) {
    fail('test failed for @bmpl/shared / @bmpl/validation', `inspect: pnpm turbo run test --filter=@bmpl/shared --filter=@bmpl/validation\n${String(e.stdout || e.message).slice(-2000)}`);
    return false;
  }
}

async function main() {
  console.log(`[preflight] checking ${cwd}`);
  checkNodeVersion();
  checkPnpm();
  checkIsWorktree();
  checkNodeModulesReal();
  checkPrismaFresh();
  await checkServices();
  checkBuildAndTypecheck();

  console.log('');
  if (failures === 0) {
    console.log('[preflight] PASS -- this worktree can build and test.');
    console.log('[preflight] Note: this does not run the ~15min integration suite. Run');
    console.log('[preflight]   pnpm --filter @bmpl/api test:integration');
    console.log('[preflight] separately before a change that touches apps/api/src, the');
    console.log('[preflight] Prisma schema, money, dispatch or routing.');
  } else {
    console.error(`[preflight] FAIL -- ${failures} check(s) failed. See remedies above. Do not accept a development assignment until this passes.`);
    process.exitCode = 1;
  }
}

main();
