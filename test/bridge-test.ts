import { Buffer } from 'buffer';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { rejects } from 'node:assert/strict';
import os from 'os';
import path from 'path';
import { deflateRawSync } from 'zlib';
import { BuildSession } from '../src/build-session.js';
import { decodeBuildCode, LuaBridge } from '../src/lua-bridge.js';
import { setupTestEnv } from './_skip.js';

const RADIANT_CRUSADE = 4494;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function encodeBuildCode(xml: string): string {
  return deflateRawSync(Buffer.from(xml, 'utf8')).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/**
 * LUA_INIT for an engine this test starts: a command's `testLua` text runs in
 * the engine before the command, its result comes back as `testResult`.
 * `jitCalls` lists the options given to jit.opt.start; `refuse` makes it
 * raise for that option.
 */
function luaHook(refuse = ''): string {
  return `
jitCalls = { }
local start = jit.opt.start
jit.opt.start = function(...)
  for _, o in ipairs({ ... }) do
    if ${JSON.stringify(refuse)} ~= "" and o:find(${JSON.stringify(refuse)}, 1, true) then error("refused " .. o) end
  end
  start(...)
  for _, o in ipairs({ ... }) do jitCalls[#jitCalls + 1] = o end
end
package.preload["dkjson"] = function()
  local json = assert(loadfile(assert(package.searchpath("dkjson", package.path))))("dkjson")
  local decode, encode, result = json.decode, json.encode, nil
  json.decode = function(...)
    local cmd, pos, err = decode(...)
    if type(cmd) == "table" and cmd.testLua then result = { assert(loadstring(cmd.testLua))() } end
    return cmd, pos, err
  end
  json.encode = function(value, ...)
    if result and type(value) == "table" and value.ok then value.testResult, result = result[1], nil end
    return encode(value, ...)
  end
  return json
end
-- Every value of the main output, nested tables included (links to engine objects left out).
function flatOutput()
  local out = { }
  local function walk(t, path)
    for k, v in pairs(t) do
      local at = path .. "." .. tostring(k)
      if type(v) == "table" then
        if not tostring(k):find("^source") then walk(v, at) end
      else
        out[#out + 1] = at .. "=" .. (type(v) == "number" and string.format("%.17g", v) or tostring(v))
      end
    end
  end
  walk(build.calcsTab.mainOutput, "")
  table.sort(out)
  return table.concat(out, "\\n")
end
function recalc() build.buildFlag = true; runCallback("OnFrame") end
-- Runs fn(self, n) after the n-th recalculation from now on.
function afterRecalc(fn)
  local class = getmetatable(build.calcsTab)
  original = original or class.BuildOutput
  local n = 0
  class.BuildOutput = function(self, ...)
    original(self, ...)
    n = n + 1
    if fn then fn(self, n) end
  end
end
`;
}

/** An engine started with the hook; `lua` runs Lua text in it. */
async function hookedEngine(refuse?: string, hook?: string): Promise<{ bridge: LuaBridge; lua: <T>(code: string) => Promise<T> }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-recalc-'));
  const file = path.join(dir, 'hook.lua');
  writeFileSync(file, hook ?? luaHook(refuse));
  const before = process.env.LUA_INIT;
  process.env.LUA_INIT = `@${file}`;
  try {
    const bridge = new LuaBridge(setupTestEnv().paths, 60000);
    await bridge.start();
    return { bridge, lua: async <T>(code: string) => (await bridge.send<{ testResult: T }>({ cmd: 'ping', testLua: code })).testResult };
  } finally {
    if (before === undefined) delete process.env.LUA_INIT;
    else process.env.LUA_INIT = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Loads whose results are stable after two recalculations stop there; any difference runs the third. */
async function testStableLoads(bridge: LuaBridge, lua: <T>(code: string) => Promise<T>, builds: Record<string, string>): Promise<void> {
  const exportXML = async () => (await bridge.send<{ xml: string }>({ cmd: 'exportXML' })).xml;
  const count = () => lua<number>('return build.outputRevision'); // 1 after the load's first recalculation
  // Twice: only a later load can meet what an earlier build left in PoB's caches.
  for (const [name, xml] of [...Object.entries(builds), ...Object.entries(builds)]) {
    await bridge.loadBuildXML(xml);
    assert((await count()) === 2, `${name}: ${await count()} recalculations for a load with stable results, expected 2`);
    const [output, exported] = [await lua<string>('return flatOutput()'), await exportXML()];
    assert(output.split('\n').length > 500, `${name}: only ${output.split('\n').length} output values`);
    await lua('recalc()');
    assert((await lua<string>('return flatOutput()')) === output, `${name}: a third recalculation changed the output`);
    assert((await exportXML()) === exported, `${name}: a third recalculation changed the export`);
  }
  const xml = Object.values(builds)[0];
  const cases: Array<[string, string, number]> = [
    ['the same extra values (NaN too)', 'self.mainOutput.Test = { Deep = { 1, 0 / 0, "x", false } }', 2],
    ['a nested value that differs once', 'self.mainOutput.Test = { Deep = { n == 1 and 1 or 1 + 2 ^ -52 } }', 3],
    ['a Minion value only the first has', 'self.mainOutput.Minion = { Life = n == 1 and 5 or nil }', 3],
    ['a SkillDPS row only later ones have', 'self.mainOutput.SkillDPS = n > 1 and { { name = "x", dps = 1, count = 1 } } or { }', 3],
    ['a socket group that changed', 'if n == 2 then build.skillsTab.socketGroupList[1].enabled = not build.skillsTab.socketGroupList[1].enabled end', 3],
    ['a slot that was emptied', 'if n == 2 then build.itemsTab.slots.Belt.selItemId = 0 end', 3],
    ['a character level that changed', 'if n == 2 then build.characterLevel = build.characterLevel + 1 end', 3],
    ['a config input that changed', 'if n == 2 then build.configTab.input.testInput = 1 end', 3],
    ['PoB asking for another one', 'if n == 2 then build.buildFlag = true end', 3],
  ];
  for (const [name, code, expected] of cases) {
    await lua(`afterRecalc(function(self, n) ${code} end)`);
    await bridge.loadBuildXML(xml);
    assert((await count()) === expected, `${name}: ${await count()} recalculations, expected ${expected}`);
  }
  await lua('afterRecalc(nil)');

  // Automatic level: PoB sets it from the allocated points after a
  // recalculation, so a build saved with another level needs the third.
  const withLevel = (level: number) => xml.replace(/<Build\b[^>]*>/, (tag) =>
    tag.replace(/ (level|characterLevelAutoMode)="[^"]*"/g, '').replace('<Build', `<Build level="${level}" characterLevelAutoMode="true"`));
  await bridge.loadBuildXML(withLevel(1));
  const level = await lua<number>('return build.characterLevel');
  assert(level > 1, `automatic level still ${level}`);
  for (const [saved, expected] of [[1, 3], [level, 2]]) {
    await bridge.loadBuildXML(withLevel(saved));
    assert((await count()) === expected, `automatic level saved as ${saved}: ${await count()} recalculations, expected ${expected}`);
    const output = await lua<string>('return flatOutput()');
    await lua('recalc()');
    assert((await lua<string>('return flatOutput()')) === output, `automatic level saved as ${saved}: a further recalculation changed the output`);
  }
}

interface NodeVariant {
  allocate?: number[];
  deallocate?: number[];
  mainSkill?: { group: number };
}

/**
 * A slow variant's recalculations (`expected`), and its output against the
 * same change committed step by step with one more recalculation after it.
 */
async function assertSlowVariant(
  bridge: LuaBridge, lua: <T>(code: string) => Promise<T>, load: () => Promise<unknown>, name: string, variant: NodeVariant, expected: number, before = '',
): Promise<void> {
  await load();
  if (variant.deallocate) await bridge.send({ cmd: 'deallocNodes', nodeIds: variant.deallocate });
  if (variant.allocate) await bridge.send({ cmd: 'allocNodes', nodeIds: variant.allocate });
  if (variant.mainSkill) await bridge.send({ cmd: 'setMainSkill', group: variant.mainSkill.group });
  await lua('recalc()');
  const committed = await lua<string>('return flatOutput()');
  await load();
  assert((await lua<string>('return flatOutput()')) !== committed, `${name}: the change does nothing, so it proves nothing`);
  await lua(`first = build.outputRevision ${before}`);
  await bridge.send({ cmd: 'probeCommit', variant });
  const recalcs = await lua<number>('return build.outputRevision - first');
  const output = await lua<string>('return flatOutput()');
  await lua('afterRecalc(nil) recalc()');
  assert(recalcs === expected, `${name}: ${recalcs} recalculations, expected ${expected}`);
  assert(output === committed, `${name}: the variant's output differs from the committed change`);
  assert((await lua<string>('return flatOutput()')) === output, `${name}: a further recalculation changed the output`);
}

/** Node ids a one-point change can use, each through the calculator (no jewel, skill or choice involved). */
async function plainNodes(bridge: LuaBridge, candidates: 'allocate' | 'deallocate'): Promise<number[]> {
  const { nodes } = await bridge.send<{ nodes: Array<{ id: number; points: number; fallback?: string; stats: string[] }> }>({ cmd: 'probe', candidates, maxPoints: 1 });
  const ids = nodes.filter((n) => n.points === 1 && !n.fallback && n.stats.length > 0).map((n) => n.id);
  assert(ids.length >= 2, `only ${ids.length} plain nodes to ${candidates}`);
  return ids;
}

async function testRecalculations(): Promise<void> {
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.xml`, import.meta.url), 'utf8');
  const builds = { OccVortex: fixture('OccVortex'), OccVortexItemSets: fixture('OccVortexItemSets'), ConvertTreeMasteries: fixture('ConvertTreeMasteries') };
  const { bridge, lua } = await hookedEngine();
  try {
    log('Test 9: LuaJIT code cache limits, after the ones PoB sets');
    const options = await lua<string[]>('return jitCalls');
    const last = (name: string) => Number(options.filter((o) => o.startsWith(`${name}=`)).pop()?.split('=')[1]);
    assert(options.indexOf('maxmcode=8192') >= 0, `PoB's own limit not seen: ${options}`);
    assert(last('maxmcode') === 32768 && last('maxtrace') === 60000, `limits in effect: ${options}`);
    log('PASS: maxmcode 32768 KB, maxtrace 60000');

    log('Test 10: A load recalculates twice when that is stable, else three times');
    await testStableLoads(bridge, lua, builds);
    log('PASS: stable loads');

    log('Test 11: A slow variant recalculates its final state once');
    const load = () => bridge.loadBuildXML(builds.OccVortex);
    await load();
    const [a, b] = await plainNodes(bridge, 'allocate');
    const [c, d] = await plainNodes(bridge, 'deallocate');
    const check = (name: string, variant: NodeVariant, expected: number) =>
      assertSlowVariant(bridge, lua, load, name, variant, expected);
    await check('two allocations', { allocate: [a, b] }, 1);
    await check('two deallocations', { deallocate: [c, d] }, 1);
    // Kept: the pass the allocation's paths follow, and the one the main skill is chosen after.
    await check('a swap', { deallocate: [c], allocate: [a] }, 2);
    await check('two allocations and the main skill', { allocate: [a, b], mainSkill: { group: 5 } }, 2);
    // A granted skill's group exists only once a recalculation made it: the next one counts.
    const guardian = new BuildSession(bridge);
    await assertSlowVariant(bridge, lua, () => guardian.newBuild({ className: 'Templar', ascendancy: 'Guardian', level: 90 }),
      'a node granting a skill', { allocate: [RADIANT_CRUSADE] }, 2);
    // PoB sets an automatic level from the points after the recalculation: the next one counts.
    const loadAuto = async () => {
      await guardian.newBuild({ className: 'Witch', level: 1 });
      await bridge.send({ cmd: 'setCharacterLevel', level: 1, autoMode: true });
    };
    await loadAuto();
    await assertSlowVariant(bridge, lua, loadAuto, 'auto level', { allocate: (await plainNodes(bridge, 'allocate')).slice(0, 2) }, 2);
    log('PASS: slow variants');
  } finally {
    bridge.killProcess();
  }

  log('Test 12: A LuaJIT that refuses an option, PoB\'s own value too, still boots with the others');
  for (const [refused, kept] of [['maxmcode', 'maxtrace=60000'], ['maxtrace', 'maxmcode=32768']]) {
    const refusing = await hookedEngine(refused);
    try {
      const options = await refusing.lua<string[]>('return jitCalls');
      assert(!options.some((o) => o.startsWith(refused)) && options.includes(kept), `${refused} refused: ${options}`);
      await refusing.bridge.loadBuildXML(builds.OccVortex);
    } finally {
      refusing.bridge.killProcess();
    }
  }
  // No jit library, or one without jit.opt and (for the memory trim) jit.flush.
  for (const missing of ['jit = nil', 'jit.opt, jit.flush = nil']) {
    const without = await hookedEngine(undefined, missing);
    try {
      await without.bridge.loadBuildXML(builds.OccVortex);
    } finally {
      without.bridge.killProcess();
    }
  }
  log('PASS: boots without it');
}

async function main(): Promise<void> {
  const { paths, fixturePath } = setupTestEnv();
  const xml = readFileSync(fixturePath, 'utf8');
  const bridge = new LuaBridge(paths, 60000);

  try {
    log('Test 1: Spawn and init');
    await bridge.start();
    assert(bridge.isRunning(), 'Bridge should be running after start');
    log('PASS: Bridge started');

    log('Test 2: Verify data');
    const data = await bridge.verifyData();
    assert(data.treeNodes > 0, 'Passive tree data should be loaded');
    assert(data.gemsLoaded, 'Gem data should be loaded');
    assert(data.itemBasesLoaded, 'Item base data should be loaded');
    log(`PASS: Data verified (${data.treeNodes} tree nodes)`);

    log('Test 3: Load XML');
    const info = await bridge.loadBuildXML(xml, 'OccVortex');
    assert(info.class === 'Witch', `Expected Witch, got ${info.class}`);
    assert(info.ascendancy === 'Occultist', `Expected Occultist, got ${info.ascendancy}`);
    assert(info.level === 99, `Expected level 99, got ${info.level}`);
    const versions = info as unknown as { treeVersion?: unknown; latestTreeVersion?: unknown };
    assert(versions.treeVersion === '3_13', `Expected treeVersion 3_13, got ${versions.treeVersion}`);
    assert(typeof versions.latestTreeVersion === 'string', 'latestTreeVersion should be reported');
    log('PASS: XML loaded');

    log('Test 4: Get stats');
    const stats = await bridge.getStats();
    assert(Object.prototype.hasOwnProperty.call(stats, 'Life'), 'Stats should include Life');
    assert(Object.prototype.hasOwnProperty.call(stats, 'CombinedDPS'), 'Stats should include CombinedDPS');
    assert(Number(stats.Life ?? 0) > 0, `Expected non-zero Life, got ${stats.Life}`);
    assert(Number(stats.Mana) > 0 && Number(stats.CombinedDPS) > 0, 'Expected fixture mana and damage');
    log(`PASS: Stats retrieved (Life=${stats.Life}, CombinedDPS=${stats.CombinedDPS})`);

    const assertFixtureStats = async (label: string) => {
      const actual = await bridge.getStats();
      for (const key of ['Life', 'Mana', 'CombinedDPS']) {
        assert(actual[key] === stats[key], `${label}: expected ${key}=${stats[key]}, got ${actual[key]}`);
      }
    };

    log('Test 5: Build code round-trip');
    const code = encodeBuildCode(xml);
    assert(decodeBuildCode(code) === xml, 'Build code round-trip should preserve XML');
    log('PASS: Build code round-trip');

    log('Test 6: Error handling');
    const spawns = bridge.getSpawnCount();
    const expectRejects = async (fn: () => Promise<unknown>, message: string) => {
      await rejects(fn, message);
      await assertFixtureStats(message);
      assert(bridge.getSpawnCount() === spawns, `${message} without restarting the engine`);
    };
    await expectRejects(() => bridge.loadBuildCode(''), 'Empty build code should reject');
    await expectRejects(() => bridge.loadBuildXML('<not-valid'), 'Malformed XML should reject');
    // Passes the bridge's shape check but PoB itself fails to parse it.
    await expectRejects(
      () => bridge.loadBuildXML('<PathOfBuilding><Build level="1"></PathOfBuilding>'),
      'XML that PoB cannot parse should reject',
    );
    await expectRejects(
      () => bridge.loadBuildXML(xml.replace(/treeVersion="3_13"/g, 'treeVersion="9_99"')),
      'A tree version this PoB does not know should reject',
    );
    log('PASS: Error handling');

    log('Test 7: Auto-restart');
    // Do not reload here: the rejected loads must also leave the recovery build intact.
    bridge.killProcess();
    log('Process killed, requesting stats (should trigger restart)...');
    await assertFixtureStats('Auto-restart');
    assert(bridge.getSpawnCount() === spawns + 1, 'Expected a fresh engine after killing the process');
    log('PASS: Auto-restart');

    // The fixture's item ids have a gap (1-7, 9-19), and PoB gives a new item
    // the lowest free id. The first equip after a fresh load must select the
    // item it just added, not the one with the highest id (a jewel, which the
    // Helmet slot rejects and so ends up empty).
    log('Test 7b: equipItem selects the item it added (id gap in fixture)');
    type SlotItem = { itemId: number; raw?: string | null; baseName?: string };
    const getHelmet = async (): Promise<SlotItem> =>
      (await bridge.send<{ ok: true; item: SlotItem }>({ cmd: 'getItemInSlot', slot: 'Helmet' })).item;
    const helmetBefore = await getHelmet();
    assert(helmetBefore.itemId !== 0 && !!helmetBefore.raw, 'Fixture should have a helmet equipped');
    await bridge.send({ cmd: 'equipItem', slot: 'Helmet', itemText: helmetBefore.raw });
    const helmetAfter = await getHelmet();
    assert(helmetAfter.itemId !== 0, 'Helmet slot should not be empty after equipItem');
    assert(helmetAfter.itemId !== helmetBefore.itemId, 'equipItem should select the newly added item');
    assert(
      helmetAfter.baseName === helmetBefore.baseName && helmetAfter.raw === helmetBefore.raw,
      `Helmet slot should hold the equipped item, got ${helmetAfter.baseName}`,
    );
    log(`PASS: equipItem selected new item id ${helmetAfter.itemId} (was ${helmetBefore.itemId})`);

    log('Test 8: Shutdown');
    await bridge.shutdown();
    assert(!bridge.isRunning(), 'Bridge should not be running after shutdown');
    log('PASS: Shutdown');
  } finally {
    bridge.killProcess();
  }
}

main().then(testRecalculations).then(() => {
  log('ALL TESTS PASSED');
  process.exit(0);
}).catch((error: unknown) => {
  log(`FAILED: ${error instanceof Error ? error.stack : error}`);
  process.exit(1);
});
