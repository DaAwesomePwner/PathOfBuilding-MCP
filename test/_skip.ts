import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLuaJIT } from '../src/luajit-paths.js';
import {
  bridgeLuaPath,
  LuaJITNotFoundError,
  PoBInstallNotFoundError,
  ResolvedPaths,
  resolvePaths,
} from '../src/paths.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));

export interface TestEnv {
  paths: ResolvedPaths;
  fixturePath: string;
  /** The game these paths and the fixture are for: `new LuaBridge(env.paths, t, { game: env.game })`. */
  game: 'poe1' | 'poe2';
}

/** True when REQUIRE_POB=1: missing PoB / LuaJIT / POB_SOURCE_PATH must fail, not skip. */
export function pobRequired(): boolean {
  return process.env.REQUIRE_POB === '1';
}

/**
 * Called wherever a test would skip because PoB, LuaJIT or POB_SOURCE_PATH is
 * missing. Normally prints `SKIPPED<label>: <reason>` and returns, so the caller
 * skips. With REQUIRE_POB=1 prints a FAILED line naming what was missing and
 * exits 1 instead.
 */
export function skipOrFail(label: string, reason: string): void {
  if (pobRequired()) {
    console.error(`FAILED${label}: REQUIRE_POB=1 is set but a prerequisite is missing: ${reason}`);
    process.exit(1);
  }
  console.log(`SKIPPED${label}: ${reason}`);
}

/**
 * Resolves paths for an integration test. If POB_PATH (or autodetect) can't
 * find a PoB install or LuaJIT, prints a SKIP line and exits 0 so the test
 * runner moves on — or exits 1 when REQUIRE_POB=1.
 *
 * `setupTestEnv('poe2')`: Path of Building Community (PoE2) from POB2_PATH (a
 * flattened install or a source clone; no auto-detect), LuaJIT as for PoE1,
 * and the PoE2 fixture test/fixtures/poe2/Core.xml. Skips the same way.
 */
export function setupTestEnv(game: 'poe1' | 'poe2' = 'poe1'): TestEnv {
  if (game === 'poe2') return setupPoE2TestEnv();
  let paths: ResolvedPaths;
  try {
    paths = resolvePaths();
  } catch (e) {
    if (e instanceof PoBInstallNotFoundError || e instanceof LuaJITNotFoundError) {
      skipOrFail('', e.message);
      process.exit(0);
    }
    throw e;
  }
  return {
    paths,
    fixturePath: path.join(testDir, 'fixtures', 'OccVortex.xml'),
    game: 'poe1',
  };
}

function setupPoE2TestEnv(): TestEnv {
  const dir = process.env.POB2_PATH?.trim();
  if (!dir) {
    skipOrFail(' (PoE2)', 'POB2_PATH is not set (point it at a Path of Building Community (PoE2) install or clone)');
    process.exit(0);
  }
  const pobPath = path.resolve(dir);
  if (!existsSync(path.join(pobPath, 'Launch.lua')) && !existsSync(path.join(pobPath, 'src', 'Launch.lua'))) {
    skipOrFail(' (PoE2)', `POB2_PATH=${dir} holds no Launch.lua (nor src/Launch.lua)`);
    process.exit(0);
  }
  let luajitPath: string;
  try {
    luajitPath = resolveLuaJIT(pobPath).luajitPath;
  } catch (e) {
    if (e instanceof LuaJITNotFoundError) {
      skipOrFail(' (PoE2)', e.message);
      process.exit(0);
    }
    throw e;
  }
  return {
    paths: { pobPath, luajitPath, bridgeLua: bridgeLuaPath() },
    fixturePath: path.join(testDir, 'fixtures', 'poe2', 'Core.xml'),
    game: 'poe2',
  };
}
