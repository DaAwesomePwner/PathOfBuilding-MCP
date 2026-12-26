import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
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

// Importing this module gives the test process, and the servers it starts, a
// temporary config folder unless the environment names one, so no suite ever
// writes to the user's own (saved paths, samples, rewritten PoB files). A suite
// that needs nothing else from here imports it for this alone.
if (!process.env.POB_MCP_CONFIG_DIR) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-test-config-'));
  process.env.POB_MCP_CONFIG_DIR = dir;
  process.on('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows: a process that is still ending may hold a file. Never fail the test for it.
    }
  });
}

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

/**
 * Whether a source file of the PoB under test (path from its Launch.lua
 * folder) contains `text`: for expectations that follow what this PoB version
 * does (never its version number).
 */
export function pobSourceHas(env: TestEnv, file: string, text: string): boolean {
  const { pobPath } = env.paths;
  const root = existsSync(path.join(pobPath, 'Launch.lua')) ? pobPath : path.join(pobPath, 'src');
  return readFileSync(path.join(root, file), 'utf8').includes(text);
}

/** The fixed campaign rewards PoB-PoE2 counts by default while they are config options (Data/QuestRewards.lua, up to 0.26). */
const FIXED_CAMPAIGN_REWARDS = [
  '+10% to Cold Resistance', '+30 to Spirit', '+20 to maximum Life', '+10% to Lightning Resistance', '+30 to Spirit',
  '+10% to Fire Resistance', '5% increased Maximum Mana', '5% increased maximum Life', '+40 to Spirit',
];

/** Whether the PoB-PoE2 under test keeps campaign rewards on the passive tree (0.27) instead of in its config options. */
export function campaignRewardsOnTree(env: TestEnv): boolean {
  return !pobSourceHas(env, 'Modules/Data.lua', 'questRewards');
}

/**
 * The PoE2 fixture (Core.xml) with the same campaign rewards on every PoB:
 * its 0_5 tree has no reward nodes, so where PoB keeps rewards on the tree
 * they are saved as custom modifiers. `extra` lines are saved with them (PoB
 * ignores a later customMods option once saved ones exist).
 */
export function poe2FixtureXml(env: TestEnv, extra: string[] = []): string {
  const xml = readFileSync(env.fixturePath, 'utf8');
  const lines = [...(campaignRewardsOnTree(env) ? FIXED_CAMPAIGN_REWARDS : []), ...extra];
  if (lines.length === 0) return xml;
  const open = '<ConfigSet id="1" title="Default">';
  if (!xml.includes(open)) throw new Error('Core.xml has no default config set');
  return xml.replace(open, `${open}\n\t\t\t<Input name="customMods" string="${lines.join('\n')}"/>`);
}
