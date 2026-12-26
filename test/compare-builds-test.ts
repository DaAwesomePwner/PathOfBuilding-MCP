// compare_builds (src/compare-builds.ts, lua/compare-entry.lua): the loaded
// build against another build, which PoB reads next to it in the same engine.
//
//   0. Output bounds (no engine): long names and mod lines are clipped, long
//      gem lists capped with `...More` counts, mastery changes with a count.
//   0b. Active gems (no engine): groups paired by a shared active skill whose
//      other active gems differ (Fireball + Flame Wall vs Fireball +
//      Frostblink, same supports) are a changed group with `activesAdded` /
//      `activesRemoved`, not a same group.
//   1. B = the fixture with a 2-point notable allocated, a ring swapped, a
//      support gem replaced (apply_changes) and a config option set, exported
//      as a build code and undone. The comparison reports exactly those
//      changes; B's stats are the numbers the live engine showed while B was
//      applied, A's the live build's.
//   2. The live build's export, undo depth and crash journal are unchanged. No
//      test here may start a temporary engine (the factory throws).
//   3. `against`: two external builds give the same comparison.
//   4. Bad sources are UserErrors naming the argument, for `source` and
//      `against`: a bad code, broken XML, a wrong or missing root, no <Build>
//      section, an unknown tree or game version, the other game, a section
//      PoB cannot parse. The loaded build stays as it is.
//   5. A comparison that fails while the other build is loaded is an internal
//      error and leaves the loaded build alone; one that leaves the loaded
//      build changed is an internal error naming reset_build. (An engine that
//      crashes or hangs: crash-recovery-test, test 16.)
//   6. Concurrency: comparisons and other engine tools sent together take
//      turns and give the same results as one by one.
//   6b. No build loaded: refused without `against`, works with it.
//   6b2. A new_build request on a tree PoB has not read yet, refused or
//      accepted, leaves PoB's shared state (its trees, jewel radii) alone.
//   6c. The other build is read exactly as a real load in an engine of its own
//      gives it, for every fixture and for variants of them: automatic level,
//      party tab, bandit and pantheon, config defaults and placeholders, Calcs
//      tab selection, tree versions, several specs / item sets / skill sets /
//      config sets,
//      missing sections, saved views. After each one the loaded build has its
//      fingerprint; after all of them its export, stats, what-ifs, a
//      recalculation and PoB's own state (caches, jewel radii, trees, mode,
//      popups) are what they were.
//   6d. 20 comparisons do not grow the engine's memory.
//   7. Tree jewels: listed once, from allocated sockets only (a swapped jewel
//      is one change; a deallocated socket's jewel is only on side a).
//   8. An item in the weapon set not in use is marked swap + inactive (PoB
//      ignores it: no stat change). (An abyss jewel in a socket its item does
//      not have is marked the same way; PoB 2.68 clears such slots itself on
//      load and on a swap, so no test builds one.)
import { mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import type { BuildSession } from '../src/build-session.js';
import { type BuildSnapshot, compareBuilds, COMPARE_STAT_KEYS, diffBuilds, KEY_STATS } from '../src/compare-builds.js';
import { EngineManager } from '../src/engine-manager.js';
import { EngineCommandError, LuaBridge, Stats } from '../src/lua-bridge.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

process.env.POB_MCP_CONFIG_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-compare-'));

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

const MAIN_GROUP = 5; // Vortex
const TREE_SOCKET = 36634; // holds the fixture's Cataclysm Stone (item 17)
const JEWEL = `Rarity: RARE
Compare Jewel
Cobalt Jewel
+40 to maximum Life
12% increased Spell Damage`;
const WAND = `Rarity: RARE
Compare Wand
Imbued Wand
+20 to maximum Life`;
const RING = `Rarity: RARE
Compare Ring
Coral Ring
Item Level: 63
Implicits: 1
+30 to maximum Life
+150 to maximum Life
+30% to all Elemental Resistances`;

interface StatRow { a: unknown; b: unknown; delta?: number; pct?: number }
interface Comparison {
  a: string;
  b: string;
  meta: { a: Record<string, unknown>; b: Record<string, unknown>; differs: string[] };
  stats: Record<string, StatRow>;
  statsUnchanged: number;
  tree: {
    points: { a: number; b: number };
    sameNodes: number;
    onlyA: Record<string, unknown>;
    onlyB: { notables?: Array<{ id: number; name: string }>; keystones?: unknown[]; masteries?: unknown[]; normal?: number; jewelSockets?: number };
  };
  items: { same: string[]; changed: Array<Record<string, unknown>>; onlyA: unknown[]; onlyB: unknown[] };
  gems: { mainSkill: { a: unknown; b: unknown }; sameGroups: number; changed: Array<Record<string, unknown>>; onlyA: unknown[]; onlyB: unknown[] };
  config: { changed: Record<string, { a: unknown; b: unknown }> };
}

async function expectError<T extends Error>(p: Promise<unknown>, cls: new (...a: never[]) => T, pattern: RegExp, label: string): Promise<T> {
  try {
    await p;
  } catch (e) {
    assert(e instanceof cls, `${label}: expected ${cls.name}, got ${String(e)}`);
    assert(pattern.test(e.message), `${label}: unexpected message: ${e.message}`);
    return e;
  }
  throw new Error(`${label}: expected an error`);
}

function testBounds(): void {
  log('Test 0: output bounds');
  const long = 'x'.repeat(1000);
  const gems = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({ name: `${prefix} ${i} ${long}`, level: 20, quality: 0, enabled: true, support: true }));
  const side = (supports: string, effect: string): BuildSnapshot => ({
    info: { class: 'Witch', mainSkill: long },
    stats: {},
    tree: { points: 0, ascendancyPoints: 0, nodes: Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: long, type: 'Mastery', effect: `${effect}${long}` })) },
    items: [{ slot: 'Ring 1', name: supports + long, base: 'Coral Ring', mods: Array.from({ length: 30 }, (_, i) => `${supports}${i}${long}`) }],
    groups: [{ enabled: true, gems: [{ name: `Vortex ${long}`, level: 20, quality: 0, enabled: true, support: false }, ...gems(30, supports)] }],
    config: {},
  });
  const out = diffBuilds(side('a', 'A'), side('b', 'B')) as {
    tree: { masteryChanges: unknown[]; masteryChangesMore: number };
    items: { changed: Array<{ a: string; modsOnlyA: string[]; more: number }> };
    gems: { mainSkill: { a: string }; changed: Array<{ skills: string; supportsAdded: string[]; supportsAddedMore: number; supportsRemovedMore: number }> };
  };
  const text = JSON.stringify(out);
  assert(text.length < 40_000, `bounded output is ${text.length} bytes`);
  assert(out.tree.masteryChanges.length === 30 && out.tree.masteryChangesMore === 10, `mastery changes: ${out.tree.masteryChanges.length} + ${out.tree.masteryChangesMore}`);
  const ring = out.items.changed[0];
  assert(ring.a.length <= 120 && ring.modsOnlyA.length === 12 && ring.more === 36 && ring.modsOnlyA.every((m) => m.length <= 160), 'item label / mod lines clipped and capped');
  const g = out.gems.changed[0];
  assert(g.skills.length <= 120 && g.supportsAdded.length === 12 && g.supportsAddedMore === 18 && g.supportsRemovedMore === 18 && g.supportsAdded.every((n) => n.length <= 80),
    `gem lists: ${JSON.stringify(g).slice(0, 300)}`);
  assert(out.gems.mainSkill.a.length <= 80, 'main skill clipped');
  log(`PASS (${text.length} bytes)`);
}

function testActiveGems(): void {
  log('Test 0b: an active gem added / removed in a matched group');
  const gem = (name: string, support = false) => ({ name, level: 20, quality: 0, enabled: true, support });
  const side = (second: string): BuildSnapshot => ({
    info: { class: 'Witch', mainSkill: 'Fireball' },
    stats: {},
    tree: { points: 0, ascendancyPoints: 0, nodes: [] },
    items: [],
    groups: [
      { enabled: true, gems: [gem('Fireball'), gem(second), gem('Spell Echo Support', true)] },
      { enabled: true, gems: [gem('Vortex'), gem('Controlled Destruction Support', true)] },
    ],
    config: {},
  });
  const out = diffBuilds(side('Flame Wall'), side('Frostblink')) as {
    gems: { sameGroups: number; changed: Array<Record<string, unknown>>; onlyA: unknown[]; onlyB: unknown[] };
  };
  const g = out.gems;
  assert(g.sameGroups === 1 && g.changed.length === 1 && g.onlyA.length === 0 && g.onlyB.length === 0, `groups: ${JSON.stringify(g)}`);
  const c = g.changed[0];
  assert(JSON.stringify(c.activesAdded) === '["Frostblink"]' && JSON.stringify(c.activesRemoved) === '["Flame Wall"]', `actives: ${JSON.stringify(c)}`);
  assert(c.supportsAdded === undefined && c.supportsRemoved === undefined && c.gemChanges === undefined, `nothing else changed: ${JSON.stringify(c)}`);
  const same = diffBuilds(side('Flame Wall'), side('Flame Wall')) as { gems: { sameGroups: number; changed: unknown[] } };
  assert(same.gems.sameGroups === 2 && same.gems.changed.length === 0, `identical sides: ${JSON.stringify(same.gems)}`);
  log('PASS');
}

/** `xml` with attribute `name` of its first <elem> set to `value` (null: removed). */
function attr(xml: string, elem: string, name: string, value: string | null): string {
  const out = xml.replace(new RegExp(`<${elem}(\\s[^<>]*?)?(/?)>`), (_m, attrs: string | undefined, end: string) =>
    `<${elem}${(attrs ?? '').replace(new RegExp(`\\s${name}="[^"]*"`), '')}${value === null ? '' : ` ${name}="${value}"`}${end}>`);
  assert(out !== xml, `${elem} ${name}=${value} changes nothing`);
  return out;
}
/** `xml` without its first <elem> section. */
const drop = (xml: string, elem: string): string =>
  xml.replace(new RegExp(`<${elem}(\\s[^<>]*?)?/>|<${elem}(\\s[^<>]*?)?>[\\s\\S]*?</${elem}>`), '');
const append = (xml: string, text: string): string => xml.replace(/<\/PathOfBuilding>\s*$/, `${text}\n</PathOfBuilding>`);

const PARTY = `<Party destination="All" append="false" ShowAdvanceTools="false">
<ImportedBuffs name="PartyMemberStats">Life=5000\nMana=900</ImportedBuffs>
<ImportedBuffs name="Aura">Hatred\n100\n25|MORE|ColdDamage|0|0|type=GlobalEffect/effectType=Aura/effectName=Hatred|Skill:Hatred|0\n---</ImportedBuffs>
<ImportedBuffs name="EnemyConditions">Condition:Chilled\nCondition:Shocked</ImportedBuffs>
<ImportedBuffs name="EnemyMods">ColdResist\n-30|BASE|ColdResist|0|0||Curse|0</ImportedBuffs></Party>`;

/** Builds PoB loads, each different in something CompareEntry treats differently from a real load. */
function variants(vortex: string, sets: string, masteries: string): Record<string, string> {
  const party = append(drop(masteries, 'Party'), PARTY);
  // A second skill set unlike the first: the Vortex group without one support, then the Storm Brand group.
  const groups = masteries.match(/<Skill [\s\S]*?<\/Skill>/g)!;
  const secondSet = groups[MAIN_GROUP - 1].replace(/<Gem [^>]*nameSpec="Concentrated Effect"[^>]*\/>/, '') + groups[1];
  return {
    vortex, sets, masteries,
    autoLevel: attr(attr(masteries, 'Build', 'characterLevelAutoMode', 'true'), 'Build', 'level', '1'),
    autoLevel2: attr(attr(vortex, 'Build', 'characterLevelAutoMode', 'true'), 'Build', 'level', '20'),
    party,
    partyExport: attr(party, 'Import', 'exportParty', 'true'),
    banditPantheon: attr(attr(attr(vortex, 'Build', 'bandit', 'Alira'), 'Build', 'pantheonMajorGod', 'TheBrineKing'), 'Build', 'pantheonMinorGod', 'Gruthkul'),
    calcsAsConfig: append(drop(drop(vortex, 'Config'), 'Calcs'), '<Calcs><Input name="buff_power" boolean="true"/><Input name="Cond_LowLife" boolean="true"/></Calcs>'),
    calcsSelection: vortex.replace(/<Calcs>/, '<Calcs><Input name="skill_number" number="2"/>'),
    tree325: attr(masteries, 'Spec', 'treeVersion', '3_25'),
    noTreeVersion: attr(vortex, 'Spec', 'treeVersion', null),
    secondTree: attr(masteries, 'Tree', 'activeSpec', '2'),
    treeOutOfRange: attr(masteries, 'Tree', 'activeSpec', '7'),
    secondItemSet: attr(sets, 'Items', 'activeItemSet', '2'),
    secondWeapons: attr(attr(sets, 'ItemSet', 'useSecondWeaponSet', 'true'), 'Items', 'useSecondWeaponSet', 'true'),
    secondSkillSet: attr(masteries.replace('</Skills>', `<SkillSet id="2" title="Two">${secondSet}</SkillSet></Skills>`), 'Skills', 'activeSkillSet', '2'),
    secondConfig: attr(masteries.replace(/<\/Config>/, '<ConfigSet id="2" title="Two"><Input name="enemyIsBoss" string="Pinnacle"/>' +
      '<Input name="usePowerCharges" boolean="true"/><Placeholder name="enemyLevel" number="80"/></ConfigSet></Config>'), 'Config', 'activeConfigSet', '2'),
    noItems: drop(vortex, 'Items'),
    noSkills: drop(vortex, 'Skills'),
    noTree: drop(vortex, 'Tree'),
    mainGroupOther: attr(vortex, 'Build', 'mainSocketGroup', '2'),
    mainGroupOutOfRange: attr(vortex, 'Build', 'mainSocketGroup', '99'),
    viewItems: attr(masteries, 'Build', 'viewMode', 'ITEMS'),
    viewCompare: attr(masteries, 'Build', 'viewMode', 'COMPARE'),
    newBuild: '<PathOfBuilding><MCPNewBuild className="Witch" ascendancy="Occultist" level="30"/></PathOfBuilding>',
  };
}

/** Where two snapshots differ: "path: a | b", a few of them. */
function differences(a: unknown, b: unknown, at = '', out: string[] = []): string[] {
  if (out.length >= 8 || isDeepStrictEqual(a, b)) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      differences((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`, out);
    }
  } else out.push(`${at}: ${JSON.stringify(a)} | ${JSON.stringify(b)}`);
  return out;
}

async function main(): Promise<void> {
  testBounds();
  testActiveGems();
  const { paths, fixturePath } = setupTestEnv();
  const fixtureXml = readFileSync(fixturePath, 'utf8');

  const itemSetsXml = readFileSync(path.join(path.dirname(fixturePath), 'OccVortexItemSets.xml'), 'utf8');
  const masteriesXml = readFileSync(path.join(path.dirname(fixturePath), 'ConvertTreeMasteries.xml'), 'utf8');

  // The other build is read in the live engine: no call may start a second one.
  const noTemporaryEngine = (): never => {
    throw new Error('compare_builds started a temporary engine');
  };
  const engine = new EngineManager({ temporaryBridgeFactory: noTemporaryEngine });
  const run = <T>(fn: (s: BuildSession) => Promise<T>): Promise<T> => engine.run(fn);
  const compare = (args: { source: string; against?: string }, on = engine): Promise<Comparison> =>
    on.run((s) => compareBuilds(on, s, args)) as unknown as Promise<Comparison>;
  const liveBridge = (s: BuildSession): LuaBridge => (s as unknown as { bridge: LuaBridge }).bridge;
  const statKeys = [...COMPARE_STAT_KEYS];
  const liveStats = (): Promise<Stats> => run(async (s) => (await s.probe({ stats: statKeys, variants: [] })).base as Stats);
  const liveState = (on = engine): Promise<string> =>
    on.run(async (s) => JSON.stringify([await s.exportXML(), s.undoStackDepth(), liveBridge(s).getRecoveryState(), liveBridge(s).getSpawnCount(),
      liveBridge(s).getCrashCount(), await liveBridge(s).send({ cmd: 'probe', fingerprint: true })]));
  interface SharedState { heapMB: number }
  const sharedState = (): Promise<SharedState> => run((s) => liveBridge(s).send<SharedState>({ cmd: 'engineSelfTest', op: 'sharedState' }));
  const withoutHeap = (state: SharedState): object => ({ ...state, heapMB: 0 });
  const spare: Array<EngineManager | LuaBridge> = [];

  try {
    // Primed as build-edit-test does: the fixture, then its own export, so the
    // export of B differs from A only by the changes made.
    await run(async (s) => {
      await s.loadBuild(fixtureXml);
      await s.loadBuild(await s.exportXML());
    });
    const statsA = await liveStats();

    log('Test 1: B = A + a notable, a ring, a support gem and a config option');
    const groupsBefore = await run((s) => liveBridge(s).send<{ groups: Array<{ gems: Array<{ name: string; isSupport: boolean }> }> }>({ cmd: 'getSocketGroups' }));
    const replaced = groupsBefore.groups[MAIN_GROUP - 1].gems[1];
    assert(replaced.isSupport && replaced.name !== 'Elemental Focus', `group ${MAIN_GROUP} gem 2: ${JSON.stringify(replaced)}`);
    const target = await run(async (s) => {
      const r = await liveBridge(s).send<{ nodes: Array<{ id: number; name: string; type: string; points: number; nodes: number[]; fallback?: string }> }>({
        cmd: 'probe', candidates: 'allocate', maxPoints: 2,
      });
      const t = r.nodes.find((c) => c.type === 'Notable' && c.points === 2 && !c.fallback);
      assert(t, 'a 2-point notable');
      return t;
    });
    const { statsB, codeB } = await run(async (s) => {
      await s.allocateNodes([target.id]);
      await s.swapItemWithDiff('Ring 1', RING);
      await s.applyChanges({ gems: [{ op: 'set', group: MAIN_GROUP, index: 2, name: 'Elemental Focus' }] });
      await s.setConfigWithUndo({ usePowerCharges: true });
      const stats = (await s.probe({ stats: statKeys, variants: [] })).base as Stats;
      const code = await s.exportBuild('code');
      for (let i = 0; i < 4; i++) await s.undoLastChange();
      return { statsB: stats, codeB: code };
    });
    assert(JSON.stringify(await liveStats()) === JSON.stringify(statsA), 'undo did not return to A');
    const stateBefore = await liveState();

    const t0 = Date.now();
    const cmp = await compare({ source: codeB });
    log(`  compare_builds: ${Date.now() - t0} ms, ${JSON.stringify(cmp).length} bytes`);
    assert(cmp.a === 'loaded build' && cmp.b === 'source', 'side labels');
    assert(cmp.meta.differs.length === 0, `meta differs: ${JSON.stringify(cmp.meta)}`);
    for (const key of KEY_STATS) assert(key in cmp.stats, `key stat ${key} missing`);
    let numeric = 0;
    for (const [key, row] of Object.entries(cmp.stats)) {
      assert(Object.is(row.a ?? null, statsA[key] ?? null), `${key}: a ${String(row.a)} != live A ${String(statsA[key])}`);
      assert(Object.is(row.b ?? null, statsB[key] ?? null), `${key}: b ${String(row.b)} != live B ${String(statsB[key])}`);
      if (typeof row.a === 'number' && typeof row.b === 'number') {
        numeric++;
        assert(Math.abs((row.delta ?? NaN) - (row.b - row.a)) <= Math.max(0.01, Math.abs(row.b - row.a) * 1e-3), `${key}: delta ${row.delta}`);
      }
    }
    for (const key of statKeys) {
      if (!(key in cmp.stats)) assert(Object.is(statsA[key] ?? null, statsB[key] ?? null), `${key} differs but is not reported`);
    }
    assert(numeric > 5 && (cmp.stats.CombinedDPS.delta ?? 0) !== 0 && (cmp.stats.Life.delta ?? 0) > 0, `stat deltas: ${JSON.stringify(cmp.stats)}`);
    log(`  CombinedDPS ${String(cmp.stats.CombinedDPS.a)} -> ${String(cmp.stats.CombinedDPS.b)} (${cmp.stats.CombinedDPS.pct}%), Life ${String(cmp.stats.Life.a)} -> ${String(cmp.stats.Life.b)}`);

    assert(JSON.stringify(cmp.tree.onlyA) === '{}', `tree onlyA: ${JSON.stringify(cmp.tree.onlyA)}`);
    assert(cmp.tree.points.b - cmp.tree.points.a === target.nodes.length, `points ${JSON.stringify(cmp.tree.points)} for ${target.nodes.length} nodes`);
    assert(cmp.tree.onlyB.notables?.some((n) => n.id === target.id && n.name === target.name), `the notable is not listed: ${JSON.stringify(cmp.tree.onlyB)}`);
    const listedB = (cmp.tree.onlyB.notables?.length ?? 0) + (cmp.tree.onlyB.keystones?.length ?? 0) + (cmp.tree.onlyB.masteries?.length ?? 0) +
      (cmp.tree.onlyB.normal ?? 0) + (cmp.tree.onlyB.jewelSockets ?? 0);
    assert(listedB === target.nodes.length, `onlyB lists ${listedB} nodes, want ${target.nodes.length}: ${JSON.stringify(cmp.tree.onlyB)}`);

    assert(cmp.items.onlyA.length === 0 && cmp.items.onlyB.length === 0, `items on one side: ${JSON.stringify(cmp.items)}`);
    assert(cmp.items.changed.length === 1 && cmp.items.changed[0].slot === 'Ring 1', `changed items: ${JSON.stringify(cmp.items.changed)}`);
    const ring = cmp.items.changed[0];
    assert(String(ring.b).startsWith('Compare Ring') && (ring.modsOnlyB as string[]).includes('+150 to maximum Life'), `ring: ${JSON.stringify(ring)}`);
    assert(cmp.items.same.length > 5, 'unchanged slots listed as same');

    assert(cmp.gems.onlyA.length === 0 && cmp.gems.onlyB.length === 0, `groups on one side: ${JSON.stringify(cmp.gems)}`);
    assert(cmp.gems.changed.length === 1, `changed groups: ${JSON.stringify(cmp.gems.changed)}`);
    const g = cmp.gems.changed[0];
    assert(JSON.stringify(g.supportsAdded) === '["Elemental Focus"]' && JSON.stringify(g.supportsRemoved) === JSON.stringify([replaced.name]),
      `gem change: ${JSON.stringify(g)}`);
    assert(g.gemChanges === undefined, `unexpected gem level changes: ${JSON.stringify(g)}`);
    assert(cmp.gems.mainSkill.a === cmp.gems.mainSkill.b, 'main skill');

    assert(JSON.stringify(Object.keys(cmp.config.changed)) === '["usePowerCharges"]' && cmp.config.changed.usePowerCharges.b === true,
      `config: ${JSON.stringify(cmp.config)}`);
    log('PASS: the comparison reports exactly the changes, with the live engine\'s numbers');

    log('Test 2: live build, undo and journal unchanged');
    assert((await liveState()) === stateBefore, 'compare_builds changed the live build, undo depth or journal');
    log('PASS');

    log('Test 3: against (two external builds)');
    const codeA = await run((s) => s.exportBuild('code'));
    const ext = await compare({ source: codeB, against: codeA });
    assert(ext.a === 'against', 'side a label');
    const strip = (c: Comparison): string => JSON.stringify({ ...c, a: undefined });
    assert(strip(ext) === strip(cmp), `against differs:\n${strip(ext)}\n${strip(cmp)}`);
    assert((await liveState()) === stateBefore, 'against changed the live build');
    log('PASS');

    log('Test 4: bad sources');
    await expectError(compare({ source: 'definitely not a build' }), UserError, /^source: /, 'bad code');
    await expectError(compare({ source: codeB, against: 'x' }), UserError, /^against: /, 'bad against');
    const refused: Array<[label: string, xml: string, pattern: RegExp]> = [
      ['truncated XML', '<PathOfBuilding><Build level="1"', /Invalid Path of Building XML/],
      ['not closed', fixtureXml.replace('</Skills>', ''), /Path of Building error: .+/],
      ['another root', '<?xml version="1.0"?><Foo><PathOfBuilding></PathOfBuilding></Foo>', /Invalid Path of Building XML/],
      ['empty root', '<PathOfBuilding></PathOfBuilding>', /the XML has no <Build> section/],
      ['no Build section', drop(fixtureXml, 'Build'), /the XML has no <Build> section/],
      ['unknown tree version', attr(fixtureXml, 'Spec', 'treeVersion', '9_99'), /unrecogni[sz]ed version of the passive skill tree/],
      ['another game version', attr(fixtureXml, 'Build', 'targetVersion', '2_6'), /Game Version/],
      ['no game version', attr(fixtureXml, 'Build', 'targetVersion', null), /Game Version/],
      ['an input without a name', fixtureXml.replace(/<Config>/, '<Config><Input boolean="true"/>'), /missing name attribute/],
      ['a passive tree without a class', attr(fixtureXml, 'Spec', 'classId', null), /missing 'classId' attribute/],
      ['a new_build request for no class', '<PathOfBuilding><MCPNewBuild className="Wizard"/></PathOfBuilding>', /Wizard/],
    ];
    // The same texts are refused by a real load.
    const refusing = new LuaBridge(paths, 60_000);
    spare.push(refusing);
    for (const [label, xml, pattern] of refused) {
      const e = await expectError(compare({ source: xml }), UserError, pattern, label);
      log(`  ${label}: ${e.message}`);
      assert(e.message.startsWith('Path of Building could not load the source build: ') && !e.message.includes('CompareEntry') && !e.message.includes('\n'), `${label}: ${e.message}`);
      const a = await expectError(compare({ source: codeB, against: xml }), UserError, pattern, `${label}, against`);
      assert(a.message === e.message.replace('the source build', 'the against build'), `${label}, against: ${a.message}`);
      if (!/no <Build> section/.test(e.message)) {
        assert(await refusing.loadBuildXML(xml, 'refused').then(() => false, () => true), `${label}: a real load accepts it`);
      }
    }
    await expectError(compare({ source: '<PathOfBuilding2><Build/></PathOfBuilding2>' }), UserError, /^source: this is a Path of Exile 2 build/, 'other game');
    await expectError(compare({ source: codeB, against: '<PathOfBuilding2><Build/></PathOfBuilding2>' }), UserError, /^against: this is a Path of Exile 2 build/, 'other game, against');
    assert((await liveState()) === stateBefore, 'bad sources changed the live build');
    log('PASS');

    log('Test 5: a comparison that fails, or leaves the loaded build changed');
    const faulty = async (testFaults: string, pattern: RegExp): Promise<void> => {
      const other = new EngineManager({ temporaryBridgeFactory: noTemporaryEngine, bridgeFactory: (p, o) => new LuaBridge(p, 60_000, { ...o, testFaults }) });
      spare.push(other);
      await other.run((s) => s.loadBuild(fixtureXml));
      const before = await liveState(other);
      await expectError(compare({ source: codeB }, other), EngineCommandError, pattern, testFaults);
      assert((await liveState(other)) === before, `${testFaults}: the loaded build changed`);
      await other.run((s) => s.resetBuild());
    };
    await Promise.all([
      faulty('compareFails', /test fault: reading the other build failed/),
      faulty('compareRestoreInexact', /changed the loaded build \(test fault\); call reset_build/),
    ]);
    log('PASS');

    log('Test 6: concurrency');
    const [again, pair, stats6, probed] = await Promise.all([
      compare({ source: codeB }),
      compare({ source: codeB, against: codeA }),
      run((s) => s.getStats()),
      run((s) => s.probe({ stats: ['Life'], variants: [{ config: { usePowerCharges: true } }] })),
      compare({ source: '<PathOfBuilding></PathOfBuilding>' }).then(() => assert(false, 'expected a refusal'), (e: unknown) => assert(e instanceof UserError, String(e))),
    ]);
    assert(strip(again) === strip(cmp) && strip(pair) === strip(cmp), 'concurrent compares differ');
    assert(stats6.Life === statsA.Life && stats6.CombinedDPS === statsA.CombinedDPS && probed.base.Life === statsA.Life, 'a read sent with comparisons saw another build');
    assert((await liveState()) === stateBefore, 'concurrency changed the live build');
    log('PASS');

    log('Test 6b: no build loaded');
    const empty = new EngineManager({ temporaryBridgeFactory: noTemporaryEngine });
    spare.push(empty);
    await expectError(compare({ source: codeB }, empty), UserError, /No build loaded/, 'no build');
    assert(strip(await compare({ source: codeB, against: codeA }, empty)) === strip(cmp), 'against without a loaded build differs');
    assert(!(await empty.run(async (s) => s.hasBuild())), 'a comparison loaded a build');
    log('PASS');

    log('Test 6b2: new_build requests on an older tree');
    const sharedAtFirst = withoutHeap(await sharedState());
    const older = (className: string): string => `<PathOfBuilding><MCPNewBuild className="${className}" treeVersion="3_25"/></PathOfBuilding>`;
    const sameShared = async (label: string): Promise<void> => {
      const diff = differences(sharedAtFirst, withoutHeap(await sharedState()));
      assert(diff.length === 0, `${label}: PoB's shared state changed:\n  ${diff.join('\n  ')}`);
      assert((await liveState()) === stateBefore, `${label}: the live build changed`);
    };
    await expectError(compare({ source: older('Wizard') }), UserError, /Wizard/, 'older tree refusal');
    await sameShared('a refused request');
    assert((await compare({ source: older('Witch') })).meta.b.class === 'Witch', 'an accepted request');
    await sameShared('an accepted request');
    log('PASS');

    log('Test 6c: every build reads as a real load of it in an engine of its own');
    const reference = new LuaBridge(paths, 60_000);
    spare.push(reference);
    const live = await run(async (s) => liveBridge(s));
    const whatIfs = (): Promise<string> =>
      run(async (s) => JSON.stringify(await s.probe({
        stats: statKeys,
        variants: [{ config: { usePowerCharges: true } }, { allocate: [target.id] }, { items: [{ slot: 'Ring 1', itemText: RING }] }, { deallocate: [TREE_SOCKET] }],
      }), (k, v: unknown) => (/ms$/i.test(k) ? undefined : v)));
    const whatIfsBefore = await whatIfs();
    const sharedBefore = await sharedState();
    const fingerprint = (): Promise<string> => live.send({ cmd: 'probe', fingerprint: true }).then((f) => JSON.stringify(f));
    const fingerprintBefore = await fingerprint();
    const liveExport = await run((s) => s.exportXML());
    const all: Record<string, string> = { ...variants(fixtureXml, itemSetsXml, masteriesXml), liveBuild: liveExport };
    const refusedByBoth: string[] = [];
    const gemsOf: Record<string, string> = {};
    for (const [name, xml] of Object.entries(all)) {
      const [real, read] = await Promise.allSettled([
        reference.loadBuildXML(xml, name).then(() => reference.send({ cmd: 'compareSnapshot', stats: statKeys })),
        live.send({ cmd: 'compareBuild', xml, label: 'source', stats: statKeys }),
      ]);
      assert(real.status === read.status, `${name}: a real load is ${real.status}, compareBuild ${JSON.stringify(read).slice(0, 300)} ${String((read as PromiseRejectedResult).reason)}`);
      if (real.status === 'rejected' || read.status === 'rejected') {
        assert((read as PromiseRejectedResult).reason instanceof UserError, `${name}: ${String((read as PromiseRejectedResult).reason)}`);
        refusedByBoth.push(name);
      } else {
        const diff = differences(real.value, read.value);
        assert(diff.length === 0, `${name}: a real load | compareBuild\n  ${diff.join('\n  ')}`);
        gemsOf[name] = (read.value as { groups: Array<{ gems: Array<{ name: string }> }> }).groups.map((g) => g.gems.map((gem) => gem.name).join()).join(' | ');
      }
      assert((await fingerprint()) === fingerprintBefore, `${name}: the loaded build changed`);
    }
    const sharedDiff = differences(withoutHeap(sharedBefore), withoutHeap(await sharedState()));
    assert(sharedDiff.length === 0, `PoB's shared state changed:\n  ${sharedDiff.join('\n  ')}`);
    assert((await liveState()) === stateBefore, 'reading other builds changed the live build');
    assert((await whatIfs()) === whatIfsBefore, 'reading other builds changed the next what-ifs');
    await run(async (s) => {
      await s.setConfigWithUndo({ usePowerCharges: true });
      await s.undoLastChange();
    });
    assert(JSON.stringify(await liveStats()) === JSON.stringify(statsA), 'a recalculation after the comparisons gives other numbers');
    assert(gemsOf.secondSkillSet.startsWith('Hypothermia,Controlled Destruction,Swift Affliction,Efficacy,Vortex | Storm Brand,Increased Critical Strikes,Cold Snap'),
      `the second skill set is not the one read: ${gemsOf.secondSkillSet}`);
    // PoB fails on a jewel in the tree whose item is missing.
    assert(refusedByBoth.join() === 'noItems', `refused: ${refusedByBoth.join(', ')}`);
    log(`PASS: ${Object.keys(all).length} builds`);

    log('Test 6d: memory after 20 comparisons');
    await compare({ source: codeB });
    const heapBefore = (await sharedState()).heapMB;
    const t20 = Date.now();
    for (let i = 0; i < 20; i++) await compare({ source: i % 2 ? codeB : masteriesXml });
    const heapAfter = (await sharedState()).heapMB;
    log(`  ${heapBefore.toFixed(0)} -> ${heapAfter.toFixed(0)} MB, ${Math.round((Date.now() - t20) / 20)} ms each`);
    assert(heapAfter - heapBefore < 40, `20 comparisons grew the engine by ${(heapAfter - heapBefore).toFixed(0)} MB`);
    const stateNow = await liveState();
    log('PASS');

    log('Test 7: tree jewels');
    const snapA = await run((s) => s.compareSnapshot<{ items: Array<{ slot: string; name?: string }> }>(statKeys));
    const socketItems = snapA.items.filter((i) => i.slot.includes(String(TREE_SOCKET)));
    assert(socketItems.length === 1 && socketItems[0].slot === `Tree jewel ${TREE_SOCKET}` && socketItems[0].name === 'Cataclysm Stone',
      `tree jewel listed: ${JSON.stringify(socketItems)}`);
    assert(!snapA.items.some((i) => /^Jewel \d+$/.test(i.slot)), "PoB's tree socket slots are listed as items");
    const { codeJewel, codeNoSocket } = await run(async (s) => {
      await s.swapItemWithDiff(`Jewel ${TREE_SOCKET}`, JEWEL);
      const jewel = await s.exportBuild('code');
      await s.undoLastChange();
      await s.deallocateNodes([TREE_SOCKET]);
      const noSocket = await s.exportBuild('code');
      await s.undoLastChange();
      return { codeJewel: jewel, codeNoSocket: noSocket };
    });
    const swapped = await compare({ source: codeJewel });
    assert(JSON.stringify(swapped.tree.onlyA) === '{}' && JSON.stringify(swapped.tree.onlyB) === '{}', 'jewel swap changed the tree');
    assert(swapped.items.onlyA.length === 0 && swapped.items.onlyB.length === 0, `jewel swap: items on one side ${JSON.stringify(swapped.items)}`);
    assert(swapped.items.changed.length === 1 && swapped.items.changed[0].slot === `Tree jewel ${TREE_SOCKET}` &&
      swapped.items.changed[0].a === 'Cataclysm Stone (Cobalt Jewel)' && swapped.items.changed[0].b === 'Compare Jewel (Cobalt Jewel)',
      `jewel swap: ${JSON.stringify(swapped.items.changed)}`);
    const unsocketed = await compare({ source: codeNoSocket });
    assert(unsocketed.items.changed.length === 0 && unsocketed.items.onlyB.length === 0, `deallocated socket: ${JSON.stringify(unsocketed.items)}`);
    assert(JSON.stringify(unsocketed.items.onlyA) === JSON.stringify([{ slot: `Tree jewel ${TREE_SOCKET}`, item: 'Cataclysm Stone (Cobalt Jewel)' }]),
      `deallocated socket: ${JSON.stringify(unsocketed.items.onlyA)}`);
    assert(((unsocketed.tree.onlyA as { jewelSockets?: number }).jewelSockets ?? 0) >= 1 && JSON.stringify(unsocketed.tree.onlyB) === '{}',
      `deallocated socket tree: ${JSON.stringify(unsocketed.tree)}`);
    log('PASS');

    log('Test 8: an item in the weapon set not in use is marked swap + inactive');
    const codeSwap = await run(async (s) => {
      await s.swapItemWithDiff('Weapon 1 Swap', WAND);
      const code = await s.exportBuild('code');
      await s.undoLastChange();
      return code;
    });
    assert((await liveState()) === stateNow, 'the weapon swap edit was not undone');
    const swapSet = await compare({ source: codeSwap });
    assert(JSON.stringify(swapSet.items.onlyB) === JSON.stringify([{ slot: 'Weapon 1 Swap', item: 'Compare Wand (Imbued Wand)', swap: true, inactive: true }]),
      `weapon swap item: ${JSON.stringify(swapSet.items)}`);
    assert(swapSet.items.changed.length === 0 && swapSet.stats.Life.delta === 0 && swapSet.stats.CombinedDPS.delta === 0,
      `an inactive weapon-swap item changed stats: ${JSON.stringify(swapSet.stats)}`);
    log('PASS');

    log('Test 9: a flask slot that is on in one build only is a changed slot (flaskActive)');
    const codeFlask = await run(async (s) => {
      await s.setFlaskActive('Flask 2', false);
      const code = await s.exportBuild('code');
      await s.undoLastChange();
      return code;
    });
    assert((await liveState()) === stateNow, 'the flask edit was not undone');
    const flaskDiff = await compare({ source: codeFlask });
    const flaskChanged = flaskDiff.items.changed as Array<Record<string, unknown>>;
    assert(flaskChanged.length === 1 && flaskChanged[0].slot === 'Flask 2'
      && JSON.stringify(flaskChanged[0].flaskActive) === JSON.stringify({ a: true, b: false })
      && flaskChanged[0].modsOnlyA === undefined && flaskChanged[0].modsOnlyB === undefined,
      `flask slot diff: ${JSON.stringify(flaskDiff.items.changed)}`);
    assert(!flaskDiff.items.same.includes('Flask 2') && flaskDiff.items.same.includes('Flask 3'), 'only Flask 2 differs');
    assert((flaskDiff.stats.TotalEHP?.delta ?? 0) < 0, `turning the Granite Flask off lowers defences: ${JSON.stringify(flaskDiff.stats.TotalEHP)}`);
    log('PASS');

    console.log('\nALL COMPARE BUILDS TESTS PASSED');
  } finally {
    for (const e of spare) await (e instanceof LuaBridge ? e.dispose() : e.shutdown());
    await engine.shutdown();
    engine.killProcess();
  }
}

main().then(() => process.exit(0)).catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
