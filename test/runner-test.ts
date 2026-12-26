// Exercise the real CLI with a tiny package. Never run this repo's test:all recursively.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './_skip.js'; // temporary config folder

// Keep the fixture under the checkout so its children can resolve --import tsx.
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(path.join(root, '.runner-test-'));

function run(expected: number, args: string[] = [], strict = false): string {
  const result = spawnSync(process.execPath, ['scripts/run-tests.mjs', ...args], {
    cwd: dir,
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

  writeFileSync(path.join(dir, 'test/new-test.ts'), '');
  assert.match(run(2, ['pass']), /register test\/new-test\.ts/);
  rmSync(path.join(dir, 'test/new-test.ts'));
  rmSync(path.join(dir, 'test/pass-test.ts'));
  assert.match(run(2, ['skip']), /test:pass.*missing file test\/pass-test\.ts/);
  console.log('Runner tests passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
