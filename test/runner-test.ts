// Exercise the real CLI with a tiny package. Never run this repo's test:all recursively.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './_skip.js'; // temporary config folder

// Keep the fixture under the checkout so its children can resolve --import tsx.
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(path.join(root, '.runner-test-'));

function run(expected: number, args: string[] = [], strict = false, cwd = dir): string {
  const result = spawnSync(process.execPath, ['scripts/run-tests.mjs', ...args], {
    cwd,
    env: {
      ...process.env,
      POB_MCP_CONFIG_DIR: path.join(dir, 'config'),
      GITHUB_ACTIONS: 'false',
      REQUIRE_POB: strict ? '1' : '0',
      TEST_JOBS: '2',
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, expected, output);
  return output;
}

/** The names --list prints. */
function list(args: string[], cwd = dir): string[] {
  return run(0, [...args, '--list'], false, cwd).trim().split('\n');
}

/** The parts of a split into `count`: together exactly `all`, every name once. */
function shards(count: number, all: string[], cwd = dir): string[][] {
  const parts = Array.from({ length: count }, (_, i) => list(['--shard', `${i + 1}/${count}`], cwd));
  assert.ok(parts.every((part) => part.length > 0 && part[0] !== ''), `an empty shard of ${count}: ${JSON.stringify(parts)}`);
  assert.deepEqual(parts.flat().sort(), [...all].sort(), `shards of ${count} are not the whole suite, each script once`);
  return parts;
}

try {
  mkdirSync(path.join(dir, 'scripts'));
  mkdirSync(path.join(dir, 'test'));
  copyFileSync(path.join(root, 'scripts/run-tests.mjs'), path.join(dir, 'scripts/run-tests.mjs'));
  const scripts = {
    'test:all': 'node scripts/run-tests.mjs',
    'test:fast': 'node scripts/run-tests.mjs pass',
    'test:startup': 'tsx test/last-test.ts',
    'test:pass': 'tsx test/pass-test.ts',
    'test:skip': 'tsx test/skip-test.ts',
    'test:fail': 'tsx test/fail-test.ts',
  };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts }));
  writeFileSync(path.join(dir, 'test/last-test.ts'), 'console.log("exclusive suite")');
  writeFileSync(path.join(dir, 'test/pass-test.ts'), 'console.log("checked SKIPPED handling")');
  writeFileSync(path.join(dir, 'test/skip-test.ts'), 'console.log("part 1 passed\\nSKIPPED part 2: missing prerequisite")');
  writeFileSync(path.join(dir, 'test/fail-test.ts'), 'console.error("SKIPPED: earlier part"); process.exitCode = 7');

  const all = run(1);
  assert.match(all, /summary: 2 passed, 1 skipped, 1 failed,/);
  assert.match(all, /test:fail — FAILED \(exit 7\)/);
  assert.match(all, /FAILED: test:fail/);
  assert.match(all, /then test:startup alone/);
  assert.ok(all.indexOf('exclusive suite') > all.indexOf('test:fail — FAILED'));

  const subset = run(0, ['--jobs', '1', 'test:pass', 'pass', 'skip']);
  assert.match(subset, /summary: 1 passed, 1 skipped, 0 failed,/);
  assert.match(subset, /test:skip — SKIPPED/);
  assert.match(subset, /^SKIPPED\s+[\d.]+s  test:skip$/m);
  assert.doesNotMatch(subset, /test:fail|test:startup/);

  const strict = run(1, ['skip'], true);
  assert.match(strict, /FAILED \(REQUIRE_POB=1 forbids skips\)/);
  assert.match(strict, /summary: 0 passed, 0 skipped, 1 failed,/);
  assert.match(run(2, ['unknown']), /no script "test:unknown"/);

  // --shard runs its own part only, with the exclusive script still last and alone.
  const names = ['startup', 'pass', 'skip', 'fail'];
  assert.deepEqual(list([]).sort(), [...names].sort());
  for (const count of [1, 2, 3, 4]) shards(count, names);
  const halves = shards(2, names);
  assert.deepEqual(shards(2, names), halves, 'the split changes between runs');
  for (const [i, half] of halves.entries()) {
    const output = run(half.includes('fail') ? 1 : 0, [`--shard=${i + 1}/2`]);
    assert.match(output, new RegExp(`shard ${i + 1}/2, ${half.length} script`));
    const ran = [...output.matchAll(/^===== test:([\w-]+) — /gm)].map((m) => m[1]);
    assert.deepEqual([...ran].sort(), [...half].sort());
    if (half.includes('startup')) assert.equal(ran.at(-1), 'startup');
  }
  assert.deepEqual([...list(['pass', 'skip', '--shard', '1/2']), ...list(['pass', 'skip', '--shard', '2/2'])].sort(), ['pass', 'skip']);
  for (const bad of ['', '1', '0/2', '3/2', '1/0', '-1/2', '1.5/2', '1/2/3', 'a/b', ' 1/2', '01/2']) {
    assert.match(run(2, ['--shard', bad]), /--shard must be <i>\/<n>/, `--shard "${bad}"`);
  }
  assert.match(run(2, ['--shard']), /--shard must be <i>\/<n>/);
  assert.match(run(2, ['--shard', '1/5']), /only 4 script\(s\) to split/);
  assert.match(run(2, ['pass', '--shard', '1/2']), /only 1 script\(s\) to split/);

  writeFileSync(path.join(dir, 'test/new-test.ts'), '');
  assert.match(run(2, ['pass']), /register test\/new-test\.ts/);
  assert.match(run(2, ['--shard', '1/2']), /register test\/new-test\.ts/);
  // A newly registered script joins a shard without being named anywhere else.
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { ...scripts, 'test:new': 'tsx test/new-test.ts' } }));
  shards(2, [...names, 'new']);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts }));
  rmSync(path.join(dir, 'test/new-test.ts'));
  rmSync(path.join(dir, 'test/pass-test.ts'));
  assert.match(run(2, ['skip']), /test:pass.*missing file test\/pass-test\.ts/);

  // This repository: every script is in exactly one shard, and CI runs all shards of one split.
  const registered = Object.keys(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts)
    .filter((name) => name.startsWith('test:') && !['test:all', 'test:fast'].includes(name)).map((name) => name.slice('test:'.length));
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const matrix = /^\s*shard: \[([\d, ]+)\]$/m.exec(workflow)?.[1].split(',').map(Number);
  assert.ok(matrix, 'ci.yml has no shard matrix');
  assert.deepEqual(matrix, matrix.map((_, i) => i + 1), 'ci.yml: the shards are not 1 to n');
  const totals = [...workflow.matchAll(/\$\{\{ matrix\.shard \}\}\/(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(totals.length > 0 && totals.every((n) => n === matrix.length), `ci.yml runs ${matrix.length} shards of ${totals.join(' / ')}`);
  assert.match(workflow, /run: npm run test:all -- --shard \$\{\{ matrix\.shard \}\}\/\d+$/m);
  for (const count of new Set([1, 2, matrix.length, registered.length])) shards(count, registered, root);
  console.log('Runner tests passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
