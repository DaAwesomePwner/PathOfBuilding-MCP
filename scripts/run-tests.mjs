#!/usr/bin/env node
// Runs the `test:*` scripts of package.json in parallel, each in its own
// process (and so its own LuaJIT engine). `npm run test:all` calls this.
//
//   node scripts/run-tests.mjs                 every test:* script
//   node scripts/run-tests.mjs bridge phase4   only test:bridge and test:phase4
//   node scripts/run-tests.mjs --jobs 1        one at a time (also TEST_JOBS=1)
//   node scripts/run-tests.mjs --shard 2/5     the second of five parts of the scripts
//   node scripts/run-tests.mjs --list          print the names (one per line), run nothing
//
// A script is picked up automatically when its command is `tsx test/<file>.ts`.
// Output is buffered per script and printed when that script ends, so logs do
// not interleave. Exit code is 1 when any script fails.

import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_DEFAULT_JOBS = 6;
// A script still running after this is killed and reported as failed with the
// output it produced, so a hang shows which script hung.
// TEST_SCRIPT_TIMEOUT_MS overrides it (used to try the timeout path by hand).
const SCRIPT_TIMEOUT_MS = Number(process.env.TEST_SCRIPT_TIMEOUT_MS) > 0 ? Number(process.env.TEST_SCRIPT_TIMEOUT_MS) : 15 * 60_000;
const isWindows = process.platform === 'win32';
const running = new Set();

// Kills a test script together with everything it started (its LuaJIT engines,
// a built server). Killing only the script would skip its own cleanup and
// leave a stuck engine running. On POSIX each script is its own process group.
function killTree(child) {
  if (child.pid === undefined) return;
  if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

// If the runner itself dies (an uncaught error), nothing may be left running.
process.on('exit', () => { for (const child of running) killTree(child); });

// The scripts are in their own process groups on POSIX, so an interrupt of
// the runner has to be passed on.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    for (const child of running) killTree(child);
    process.exit(130);
  });
}

// Scripts that cannot share the machine with other engines. They run one at a
// time after everything else. test:startup counts every LuaJIT process on the
// machine to prove an engine swap leaves exactly one.
const EXCLUSIVE = ['startup'];

// How many of the `--jobs` slots a script takes. test:crash-recovery and
// test:poe2-tree run their cases in three lanes, so each keeps three engines
// busy at once. Running more engines than cores makes engine commands slow
// enough to hit their timeouts. test:stat-weights runs one engine, but limits
// how long a call may take in real time: with four engines on a 4-vCPU CI
// runner (two cores) it went over that limit now and then.
const SLOTS = { 'crash-recovery': 3, 'poe2-tree': 3, 'stat-weights': 3 };

// About how long each script takes in CI, in seconds (4 vCPUs, 4 slots). Only
// the order of the queue and the split into shards use it, so a wrong or
// missing number costs time and never a test: scripts not listed count as
// DEFAULT_SECONDS. Scripts well under that are listed as well, or they would
// be taken for longer ones.
const SECONDS = {
  'build-edit': 250, 'community-samples': 238, probe: 224, 'crash-recovery': 207, 'tree-edit': 205,
  'poe2-items': 201, trade: 185, 'poe2-community': 152, 'tree-plan': 142, compare: 141,
  'poe2-skills': 122, 'poe2-upgrades': 114, 'item-restore': 111, 'poe2-tree': 105, 'poe2-presets': 102,
  'poe2-trade': 95, 'slot-search': 95, 'stat-weights': 87, 'community-gaps': 80, flasks: 80, phase7: 78,
  'poe2-slot-search': 74, 'new-build': 70, wickerman: 67, 'poe2-core': 54, 'skills-restore': 52,
  phase5: 49, bridge: 44, 'poe2-choices': 41, 'convert-tree': 34, phase4: 32, startup: 32,
  'jewel-sockets': 29, phase3: 28, evaluate: 28, safety: 27, phase6: 26, 'tree-restore': 25, server: 25,
  'poe2-item-data': 23, stats: 21, errors: 18, integrity: 18, 'poe2-routing': 17, session: 15,
  'config-keys': 14, 'item-data': 14, 'source-clone': 11, paths: 2, runner: 2, 'sample-store': 2,
  'poe2-calcs': 20, lookups: 19, calcs: 15, 'strict-schema': 9, url: 1, 'lua-compat': 1,
  'poe2-tree-map': 88, 'tree-map': 55, 'tree-map-html': 1,
};
const DEFAULT_SECONDS = 60;
// An exclusive script leaves the other slots of its machine empty. A constant
// (the slots of a CI runner), not the real number: every shard has to work out
// the same split whatever machine it runs on.
const EXCLUSIVE_SLOTS = 4;

function fail(message) {
  console.error(`run-tests: ${message}`);
  process.exit(2);
}

function discover() {
  const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts ?? {};
  const tests = new Map();
  const files = new Set(readdirSync(path.join(root, 'test')).map((file) => `test/${file}`));
  for (const [name, command] of Object.entries(scripts)) {
    // Both aggregate scripts invoke this runner. Only schedule individual tests.
    if (!name.startsWith('test:') || name === 'test:all' || name === 'test:fast') continue;
    const m = /^tsx (test\/[\w.-]+\.ts)$/.exec(command);
    if (!m) fail(`cannot run "${name}": expected "tsx test/<file>.ts", got "${command}"`);
    if (!files.has(m[1])) fail(`"${name}" refers to missing file ${m[1]}`);
    tests.set(name.slice('test:'.length), m[1]);
  }
  const registered = new Set(tests.values());
  for (const file of files) {
    if (file.endsWith('-test.ts') && !registered.has(file)) fail(`register ${file} as a test:* script in package.json`);
  }
  return tests;
}

/** Slot-seconds a script takes: what the queue is ordered by and the shards are balanced by. */
function cost(name) {
  const seconds = Object.hasOwn(SECONDS, name) ? SECONDS[name] : DEFAULT_SECONDS;
  const slots = EXCLUSIVE.includes(name) ? EXCLUSIVE_SLOTS : Object.hasOwn(SLOTS, name) ? SLOTS[name] : 1;
  return seconds * slots;
}

/**
 * Splits the names, costliest first, into `count` parts: each name goes to the
 * part with the least work so far. Depends on nothing but the names, so the
 * parts of separate machines together hold every name exactly once.
 */
function partition(names, count) {
  const parts = Array.from({ length: count }, () => ({ names: [], cost: 0 }));
  for (const name of names) {
    const part = parts.reduce((least, p) => (p.cost < least.cost ? p : least));
    part.names.push(name);
    part.cost += cost(name);
  }
  return parts.map((p) => p.names);
}

function parseArgs(argv, tests) {
  let jobs = process.env.TEST_JOBS;
  let shard;
  let list = false;
  const wanted = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--jobs' || arg === '-j') jobs = argv[++i] ?? '';
    else if (arg.startsWith('--jobs=')) jobs = arg.slice('--jobs='.length);
    else if (arg === '--shard') shard = argv[++i] ?? '';
    else if (arg.startsWith('--shard=')) shard = arg.slice('--shard='.length);
    else if (arg === '--list') list = true;
    else if (arg.startsWith('-')) fail(`unknown option ${arg}`);
    else wanted.push(arg.replace(/^test:/, ''));
  }
  for (const name of wanted) {
    if (!tests.has(name)) fail(`no script "test:${name}" (have: ${[...tests.keys()].join(', ')})`);
  }
  let jobCount = Math.min(os.availableParallelism(), MAX_DEFAULT_JOBS);
  if (jobs !== undefined) {
    jobCount = Number(jobs);
    if (!Number.isInteger(jobCount) || jobCount < 1) fail(`--jobs / TEST_JOBS must be a positive integer, got "${jobs}"`);
  }
  let names = wanted.length > 0 ? [...new Set(wanted)] : [...tests.keys()];
  // Costliest first, so the slow scripts never end up queued behind each other
  // and one that needs several slots starts while they are free. Equal costs go
  // by name (not by locale, which could differ between the shards' machines).
  names.sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1));
  if (shard !== undefined) {
    const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
    if (!m || Number(m[1]) > Number(m[2])) fail(`--shard must be <i>/<n> with 1 <= i <= n, got "${shard}"`);
    // A shard without a script would pass without testing anything.
    if (Number(m[2]) > names.length) fail(`--shard ${shard}: only ${names.length} script(s) to split`);
    names = partition(names, Number(m[2]))[Number(m[1]) - 1];
  }
  return { names, jobCount, shard, list };
}

function runOne(name, file) {
  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    const child = spawn(process.execPath, ['--import', 'tsx', file], {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWindows,
    });
    running.add(child);
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    const done = (code, note) => {
      const output = Buffer.concat(chunks).toString('utf8');
      // Match the line prefix from test/_skip.ts, even for a skipped part of a suite.
      let status = code === 0 ? 'ok' : 'FAILED';
      if (code === 0 && /^SKIPPED\b/m.test(output)) {
        if (process.env.REQUIRE_POB === '1') {
          status = 'FAILED';
          note = 'REQUIRE_POB=1 forbids skips';
        } else status = 'SKIPPED';
      }
      resolve({ name, status, code, note, seconds: (Date.now() - started) / 1000, output });
    };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, SCRIPT_TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(timer); running.delete(child); done(1, `could not start: ${e.message}`); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running.delete(child);
      if (timedOut) done(1, `killed with its child processes after ${Math.round(SCRIPT_TIMEOUT_MS / 1000)} s`);
      else done(code ?? 1, signal ? `killed by ${signal}` : undefined);
    });
  });
}

function report(result) {
  const inActions = process.env.GITHUB_ACTIONS === 'true';
  const details = [result.code && `exit ${result.code}`, result.note].filter(Boolean).join(', ');
  const status = details ? `${result.status} (${details})` : result.status;
  const title = `test:${result.name} — ${status} — ${result.seconds.toFixed(1)}s`;
  // A failed script's output stays outside a folded group so it is seen at once.
  const fold = inActions && result.status === 'ok';
  console.log(fold ? `::group::${title}` : `\n===== ${title} =====`);
  process.stdout.write(result.output.endsWith('\n') || result.output === '' ? result.output : `${result.output}\n`);
  if (fold) console.log('::endgroup::');
}

const tests = discover();
const { names, jobCount, shard, list } = parseArgs(process.argv.slice(2), tests);
if (list) {
  writeSync(1, `${names.join('\n')}\n`); // console.log may lose a pipe's tail on exit
  process.exit(0);
}
const startedAll = Date.now();
const queue = names.filter((n) => !EXCLUSIVE.includes(n));
const alone = names.filter((n) => EXCLUSIVE.includes(n));
console.log(`run-tests: ${shard ? `shard ${shard}, ` : ''}${names.length} script(s), ${jobCount} slot(s)${alone.length > 0 && queue.length > 0 ? `, then ${alone.map((n) => `test:${n}`).join(', ')} alone` : ''}`);

const results = [];
async function run(name) {
  const result = await runOne(name, tests.get(name));
  results.push(result);
  report(result);
}
// Start the first queued script that fits the free slots, until none is left.
await new Promise((resolve) => {
  let free = jobCount;
  let active = 0;
  const fill = () => {
    for (let i = 0; i < queue.length;) {
      const slots = Math.min(Object.hasOwn(SLOTS, queue[i]) ? SLOTS[queue[i]] : 1, jobCount);
      if (slots > free) { i++; continue; }
      const [name] = queue.splice(i, 1);
      free -= slots;
      active++;
      run(name).then(() => { free += slots; active--; fill(); });
    }
    if (active === 0 && queue.length === 0) resolve();
  };
  fill();
});
for (const name of alone) await run(name);

const failed = results.filter((r) => r.status === 'FAILED');
const skipped = results.filter((r) => r.status === 'SKIPPED');
const passed = results.length - failed.length - skipped.length;
console.log(`\n===== summary: ${passed} passed, ${skipped.length} skipped, ${failed.length} failed, ${((Date.now() - startedAll) / 1000).toFixed(0)}s =====`);
for (const r of results.sort((a, b) => b.seconds - a.seconds)) {
  console.log(`${r.status.padEnd(7)}  ${r.seconds.toFixed(1).padStart(6)}s  test:${r.name}`);
}
if (skipped.length > 0) console.log(`SKIPPED: ${skipped.map((r) => `test:${r.name}`).join(', ')}`);
if (failed.length > 0) console.log(`FAILED: ${failed.map((r) => `test:${r.name}`).join(', ')}`);
process.exitCode = failed.length > 0 ? 1 : 0;
