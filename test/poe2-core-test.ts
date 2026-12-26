// Path of Exile 2 core engine paths, on Path of Building Community (PoE2)
// (POB2_PATH; skipped without it, failed with REQUIRE_POB=1) and the fixture
// test/fixtures/poe2/Core.xml, which PoB-PoE2 made: a level 70 Deadeye with
// main-tree, weapon set 1 (20831 Catlike Agility + 29843) and weapon set 2
// (37408 Staunching + 60738) passives, attribute nodes switched to Dexterity
// (6772), Intelligence (16460) and Strength (24825), a rare bow with two rune
// sockets, Tabula Rasa (six gear jewel sockets) with a jewel in socket 1, a
// belt with charm slots, an active charm and life flask, Lightning Arrow on
// stat set 2 with two supports (group 2, the main group) and Herald of Thunder
// (Spirit) in group 3. Release.xml is a native 1_0 Assassin with Spark.
//
//   1. Boot: the ready line is exactly {"ok":true,"ready":true,"game":"poe2"};
//      PoB-PoE2's "missing node" boot lines are filtered.
//   2. Load / export round trip: the re-export of the export equals it (node
//      lists sorted and the tree URL dropped: both follow Lua table order; the
//      skills section byte for byte), with the same stats.
//   3. Roots: a PoE1 build is refused naming game 'poe1'; the new_build
//      request (always <PathOfBuilding><MCPNewBuild/>) works on PoE2 (class,
//      ascendancy, level; a 0_1 tree keeps the class through classInternalId)
//      and a bloodline is refused as PoE1 only.
//   4. Tree restore exactness: deallocating weapon-set nodes and attribute
//      nodes, then undo / restoreTreeState, gives back the exact tree (weapon
//      sets, attribute choices), the same export, stats and probe fingerprint.
//   5. Weapon set 2 without weapon set 1: the export keeps <WeaponSet2>
//      (PoB-PoE2's save drops it), and loading it gives the same weapon sets
//      and stats.
//   6. Skills restore exactness with stat sets: a gem change and undo leave
//      the skills export byte-identical (stat set 2 kept).
//   7. New gems: createSocketGroup / addGem default to the gem's natural
//      maximum level, not corrupted; a level the gem lacks is refused; undo
//      gives the skills export back.
//   8. Stats: Spirit, SpiritUnreserved, DeflectChance are reported.
//   9. Gear jewel sockets: Tabula Rasa's six sockets are listed with
//      parentSlot, other gear's are not; equipping into a socket the parent's
//      item lacks is refused.
//  10. Probe parity: a one-node calculator variant gives the same numbers as
//      allocating it and recalculating; the build is unchanged afterwards.
//  11. Masteries are refused as PoE1 only.
//  12. convert_tree_to_latest from a 0_3 tree keeps the class and the attribute
//      choices (by name, reported as droppedAttributeChoices when lost); undo
//      gives the 0_3 tree back exactly.
//  13. Conversion keeps the ascendancy by PoB-PoE2's internal id where its
//      number moved (0_4 Invoker, 0_4 Ritualist, 0_1 Witchhunter to 0_5).
//  14. setGem without a level: a kept level the new gem lacks becomes its
//      natural maximum (reported); the probe's `set` does the same, with the
//      same numbers as setGem and a recalculation, and reports levelChanged.
//  15. Recalculations (in an engine of its own): a load stops after the second
//      when that gave the first one's results and left the build as it was,
//      else runs the third; a slow variant with node changes recalculates its
//      final state once, with the committed change's numbers; LuaJIT's raised
//      code cache limits come after PoB's.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuildSession } from '../src/build-session.js';
import { bridgeWorkingDir, LuaBridge, Stats } from '../src/lua-bridge.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = readFileSync(env.fixturePath, 'utf8');
const releaseXml = readFileSync(new URL('./fixtures/poe2/Release.xml', import.meta.url), 'utf8');

const SET1 = [20831, 29843];
const SET2 = [37408, 60738];
const ATTRIBUTES: Record<number, string> = { 6772: 'Dexterity', 16460: 'Intelligence', 24825: 'Strength' };
const KEY_STATS = ['Life', 'CombinedDPS', 'TotalEHP', 'Spirit', 'SpiritUnreserved', 'Mana', 'Evasion'];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/**
 * Export with node lists, attribute lists and each config set's lines sorted
 * and the tree URL dropped: all follow Lua table order, which a reload
 * reshuffles (PoB's own export of a reloaded build moves them too).
 */
function canonical(xml: string): string {
  const sortList = (list: string) => (list === '' ? '' : list.split(',').map(Number).sort((x, y) => x - y).join(','));
  return xml
    .replace(/ (nodes|strNodes|dexNodes|intNodes)="([\d,]*)"/g, (_m, attr: string, list: string) => ` ${attr}="${sortList(list)}"`)
    .replace(/<URL>[\s\S]*?<\/URL>/g, '<URL/>')
    .replace(/(<ConfigSet\b[^>]*>)([\s\S]*?)(<\/ConfigSet>)/g, (_m, open: string, body: string, close: string) =>
      open + body.split('\n').map((l) => l.trim()).filter(Boolean).sort().join('\n') + close);
}

/** The export's <Skills> section, byte for byte. */
function skillsXml(xml: string): string {
  const m = /<Skills\b[\s\S]*?<\/Skills>/.exec(xml);
  assert(m, 'export has no Skills section');
  return m[0];
}

function assertSameStats(label: string, actual: Stats, expected: Stats): void {
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const k of keys) {
    assert(Object.is(actual[k], expected[k]), `${label}: ${k} ${String(actual[k])} != ${String(expected[k])}`);
  }
}

function assertSameExport(label: string, actual: string, expected: string): void {
  assert(skillsXml(actual) === skillsXml(expected), `${label}: skills export differs`);
  const a = canonical(actual);
  const e = canonical(expected);
  if (a !== e) {
    let i = 0;
    while (i < a.length && a[i] === e[i]) i++;
    throw new Error(`${label}: export differs at ${i}: ${JSON.stringify(a.slice(i - 80, i + 80))}\n  vs ${JSON.stringify(e.slice(i - 80, i + 80))}`);
  }
}

interface SpecState {
  nodeIds: number[];
  weaponSets?: Array<[number, number]>;
  hashOverrides: Array<{ nodeId: number; dn: string }>;
}

async function specState(bridge: LuaBridge): Promise<SpecState> {
  return (await bridge.send<{ state: SpecState }>({ cmd: 'captureSpecState' })).state;
}

async function fingerprint(bridge: LuaBridge): Promise<string[]> {
  return (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
}

interface State {
  xml: string;
  stats: Stats;
  spec: SpecState;
  fingerprint: string[];
}

async function state(session: BuildSession, bridge: LuaBridge): Promise<State> {
  const xml = await session.exportXML();
  return { xml, stats: await session.getStats(), spec: await specState(bridge), fingerprint: await fingerprint(bridge) };
}

function assertSameState(label: string, actual: State, expected: State): void {
  assertSameStats(label, actual.stats, expected.stats);
  assert(JSON.stringify(actual.spec) === JSON.stringify(expected.spec), `${label}: tree state differs: ${JSON.stringify(actual.spec)} vs ${JSON.stringify(expected.spec)}`);
  assert(JSON.stringify(actual.fingerprint) === JSON.stringify(expected.fingerprint), `${label}: probe fingerprint differs`);
  assertSameExport(label, actual.xml, expected.xml);
}

async function expectUserError(label: string, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected a UserError, got ${String(e)}`);
    assert(pattern.test((e as Error).message), `${label}: message ${JSON.stringify((e as Error).message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

/** A session on the fixture in PoB's re-read form (its own export loaded back). */
async function primedSession(bridge: LuaBridge): Promise<BuildSession> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  return session;
}

// ---------------------------------------------------------------------------

async function test1Boot(): Promise<void> {
  log('Test 1: the ready line names the game; boot noise is filtered');
  const { pobPath, luajitPath, bridgeLua } = env.paths;
  const proc = spawn(luajitPath, [bridgeLua, pobPath], { cwd: bridgeWorkingDir(pobPath), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d.toString()));
  const firstLine = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no ready line within 60 s')), 60_000);
    proc.stdout.on('data', (d) => {
      stdout += d.toString();
      const i = stdout.indexOf('\n');
      if (i >= 0) {
        clearTimeout(timer);
        resolve(stdout.slice(0, i).replace(/\r$/, ''));
      }
    });
    proc.on('exit', (code) => reject(new Error(`bridge exited (${code}) before ready: ${stderr.slice(-500)}`)));
  });
  proc.stdin.end('{"cmd":"shutdown"}\n');
  await new Promise((r) => proc.on('exit', r));
  assert(firstLine === '{"ok":true,"ready":true,"game":"poe2"}', `ready line: ${firstLine}`);
  assert(!/^missing node \d+$/m.test(stderr), 'PoB-PoE2 "missing node" boot lines reached stderr');
  log('  ok');
}

async function test2RoundTrip(bridge: LuaBridge): Promise<void> {
  log('Test 2: load / export round trip');
  const session = new BuildSession(bridge);
  const info = await session.loadBuild(fixtureXml);
  assert(info.class === 'Ranger' && info.ascendancy === 'Deadeye' && info.level === 70, `fixture info: ${JSON.stringify(info)}`);
  const x0 = await session.exportXML();
  assert(x0.includes('<PathOfBuilding2>') && x0.trimEnd().endsWith('</PathOfBuilding2>'), 'export keeps the PoE2 root');
  const s0 = await session.getStats();
  // As on PoE1, loading a file this process did not write is not
  // byte-idempotent once (config tables follow Lua table order): compare in
  // PoB's re-read form, the export of an export.
  await session.loadBuild(x0);
  const x1 = await session.exportXML();
  const s1 = await session.getStats();
  assertSameStats('export stats', s1, s0);
  await session.loadBuild(x1);
  const x2 = await session.exportXML();
  const s2 = await session.getStats();
  assertSameExport('re-export', x2, x1);
  assertSameStats('re-export stats', s2, s1);
  const spec = await specState(bridge);
  const sets = Object.fromEntries(spec.weaponSets ?? []);
  for (const id of SET1) assert(sets[id] === 1, `node ${id} is in weapon set ${sets[id]}, expected 1`);
  for (const id of SET2) assert(sets[id] === 2, `node ${id} is in weapon set ${sets[id]}, expected 2`);
  const overrides = Object.fromEntries(spec.hashOverrides.map((o) => [o.nodeId, o.dn]));
  for (const [id, dn] of Object.entries(ATTRIBUTES)) assert(overrides[Number(id)] === dn, `attribute node ${id} is ${overrides[Number(id)]}, expected ${dn}`);
  assert(/<StatSetIndex (?=[^>]*grantedEffect="LightningArrowPlayer")(?=[^>]*index="2")/.test(x2), 'stat set choice kept');
  log('  ok');
}

async function testRelease(bridge: LuaBridge): Promise<void> {
  log('PoE2 1.0: native tree, skills and new ascendancies');
  const session = new BuildSession(bridge);
  const info = await session.loadBuild(releaseXml);
  assert(info.treeVersion === '1_0' && info.class === 'Shadow' && info.ascendancy === 'Assassin' && info.mainSkill === 'Spark',
    `native build: ${JSON.stringify(info)}`);
  const stats = await session.getStats();
  assert(Number(stats.CombinedDPS) > 0 && stats.FullDPS === stats.CombinedDPS, 'Spark contributes to Full DPS');
  const exported = await session.exportXML();
  const reloaded = await session.loadBuild(exported);
  assert(reloaded.treeVersion === '1_0' && reloaded.mainSkill === 'Spark', 'native tree and skill survive export');
  assertSameStats('native build round trip', await session.getStats(), stats);
  assert((await fingerprint(bridge)).includes('groupWeaponSets|1|1|true|false|false'), 'fingerprint keeps Spark restricted to set 1');
  assertSameExport('native build re-export', await session.exportXML(), exported);

  for (const [className, ascendancy] of [
    ['Duelist', 'Master at Arms'], ['Duelist', 'Knight'], ['Shadow', 'Assassin'], ['Shadow', 'Infiltrator'],
  ]) {
    const created = await session.newBuild({ className, ascendancy, level: 45, treeVersion: '1_0' });
    const restored = await session.loadBuild(await session.exportXML());
    for (const build of [created, restored]) {
      assert(build.class === className && build.ascendancy === ascendancy && build.level === 45 && build.treeVersion === '1_0',
        `${className} ${ascendancy} round trip: ${JSON.stringify(build)}`);
    }
  }
  log('  ok');
}

async function test3Roots(bridge: LuaBridge): Promise<void> {
  log('Test 3: roots and new_build');
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  const before = await session.exportXML();
  await expectUserError(
    'PoE1 build',
    () => bridge.send({ cmd: 'loadXML', xml: '<?xml version="1.0" encoding="UTF-8"?>\n<PathOfBuilding>\n\t<Build level="1" className="Witch"/>\n</PathOfBuilding>\n' }),
    /Path of Exile 1 build.*game: 'poe1'/,
  );
  assertSameExport('after the refused PoE1 build', await session.exportXML(), before);

  const info = await session.newBuild({ className: 'Ranger', ascendancy: 'Pathfinder', level: 42 });
  assert(info.class === 'Ranger' && info.ascendancy === 'Pathfinder' && info.level === 42, `new_build: ${JSON.stringify(info)}`);
  const blank = await session.exportXML();
  assert(blank.includes('<PathOfBuilding2>'), 'the blank build is a PoE2 build');
  assert(/<Spec [^>]*classInternalId="\d+"/.test(blank) && /<Spec [^>]*ascendancyInternalId="Ranger\d"/.test(blank), 'blank build names its class by internal id');
  // Trees 0_1-0_3 remap a bare classId (PassiveSpec legacyClassIdMap); the internal id keeps the class.
  const old = await session.newBuild({ className: 'Witch', treeVersion: '0_1' });
  assert(old.class === 'Witch' && old.treeVersion === '0_1', `new_build on 0_1: ${JSON.stringify(old)}`);
  await expectUserError('bloodline', () => session.newBuild({ className: 'Ranger', secondaryAscendancy: 'Aul' }), /PoE1 only/);
  await expectUserError('unknown tree', () => session.newBuild({ className: 'Ranger', treeVersion: '3_26' }), /Unknown passive tree version '3_26'/);
  const reset = await session.resetBuild();
  assert(reset.class === 'Witch' && reset.treeVersion === '0_1', 'reset_build gives the last new_build back');
  log('  ok');
}

async function test4TreeRestore(bridge: LuaBridge): Promise<void> {
  log('Test 4: tree restore exactness (weapon sets, attribute choices)');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const snap = await session.snapshotTree();

  // Weapon set 1's notable, weapon set 2's notable and two switched attribute nodes.
  await session.deallocateNodes([SET1[0], SET2[0], 6772, 16460]);
  const changed = await specState(bridge);
  assert(!changed.nodeIds.includes(SET1[0]) && !changed.nodeIds.includes(6772), 'nodes deallocated');
  assert(!changed.hashOverrides.some((o) => o.nodeId === 6772 || o.nodeId === 16460), 'deallocated attribute nodes lose their choice');
  await session.undoLastChange();
  assertSameState('undo deallocate_nodes', await state(session, bridge), base);

  // The same through restoreTreeState (probe fallbacks, rollbacks).
  await session.deallocateNodes([SET1[0], 24825]);
  await session.restoreTree(snap);
  assertSameState('restoreTreeState', await state(session, bridge), base);
  // Weapon-set nodes put back allocated in another set count as a difference.
  const report = await bridge.send<{ exact: boolean }>({ cmd: 'verifyTreeState', state: snap.state });
  assert(report.exact, 'verifyTreeState is exact after the restore');

  // A probe fallback (a jewel in a passive-tree socket, with several node changes) restores exactly too.
  const { nodes } = await bridge.send<{ nodes: Array<{ id: number; type: string; points: number }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 20 });
  const socket = nodes.filter((n) => n.type === 'Socket').sort((a, b) => a.points - b.points || a.id - b.id)[0];
  const jewel = (await session.listEquippedItems()).find((i) => i.slot === 'Body Armour Jewel Socket 1');
  assert(socket && jewel?.raw, 'a tree socket in reach and a jewel to put in it');
  const res = await session.probe({
    variants: [{ deallocate: [SET1[0], 6772], allocate: [socket.id], items: [{ slot: `Jewel ${socket.id}`, itemText: jewel.raw }] }],
  });
  assert(res.results[0].fallback === true && !res.results[0].error, `fallback variant: ${JSON.stringify(res.results[0])}`);
  assertSameState('probe fallback', await state(session, bridge), base);
  log('  ok');
}

async function test5WeaponSet2Only(bridge: LuaBridge): Promise<void> {
  log('Test 5: weapon set 2 without weapon set 1 survives export');
  const session = await primedSession(bridge);
  await session.deallocateNodes([SET1[1]]); // the path node: weapon set 1 is empty afterwards
  const spec = await specState(bridge);
  const sets = Object.fromEntries(spec.weaponSets ?? []);
  assert(!Object.values(sets).includes(1), `weapon set 1 is empty: ${JSON.stringify(spec.weaponSets)}`);
  assert(SET2.every((id) => sets[id] === 2), 'weapon set 2 kept');
  const stats = await session.getStats();
  const xml = await session.exportXML();
  assert(/<WeaponSet2 nodes="[\d,]+"\/>/.test(xml), 'export carries <WeaponSet2>');
  assert(!/<WeaponSet1 /.test(xml), 'no empty <WeaponSet1>');
  await session.loadBuild(xml);
  const reloaded = await specState(bridge);
  assert(JSON.stringify(reloaded.weaponSets) === JSON.stringify(spec.weaponSets), `weapon sets after reload: ${JSON.stringify(reloaded.weaponSets)}`);
  assertSameStats('reloaded stats', await session.getStats(), stats);
  log('  ok');
}

async function test6SkillsRestore(bridge: LuaBridge): Promise<void> {
  log('Test 6: skills restore keeps stat sets');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const snap = await session.snapshotSkills();
  assert(JSON.stringify(snap).includes('__gemTables'), 'the snapshot carries the stat set tables');
  await bridge.send({ cmd: 'replaceSocketGroup', groupIndex: 2, gems: [{ name: 'Lightning Arrow' }, { name: 'Pierce I' }] });
  const changed = await session.exportXML();
  assert(skillsXml(changed) !== skillsXml(base.xml), 'the group changed');
  await session.restoreSkills(snap);
  assertSameState('restoreSkills', await state(session, bridge), base);
  // Through a probe gem variant (calculator path) too.
  const res = await session.probe({ variants: [{ gems: [{ op: 'remove', group: 2, index: 3 }] }] });
  assert(!res.results[0].error && !res.results[0].fallback, `gem variant: ${JSON.stringify(res.results[0])}`);
  assertSameState('gem probe', await state(session, bridge), base);
  log('  ok');
}

async function test7NewGems(bridge: LuaBridge): Promise<void> {
  log('Test 7: new gems get PoE2 defaults');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  await session.createSocketGroup({ gems: [{ name: 'Ice Shot' }, { name: 'Pierce I' }] });
  const groups = await bridge.send<{ groups: Array<{ gems: Array<{ name: string; level: number }> }> }>({ cmd: 'getSocketGroups' });
  const added = groups.groups[groups.groups.length - 1];
  const ice = await session.getGemByName('Ice Shot');
  const pierce = await session.getGemByName('Pierce I');
  assert(added.gems[0].level === ice.naturalMaxLevel, `Ice Shot level ${added.gems[0].level}, expected ${ice.naturalMaxLevel}`);
  assert(added.gems[1].level === pierce.naturalMaxLevel && pierce.naturalMaxLevel === 1, `Pierce I level ${added.gems[1].level}`);
  const xml = await session.exportXML();
  assert(/<Gem (?=[^>]*nameSpec="Ice Shot")(?=[^>]*corrupted="false")(?=[^>]*corruptLevel="0")/.test(xml), 'new gems are not corrupted');
  await expectUserError('level a support lacks', () => session.createSocketGroup({ gems: [{ name: 'Pierce I', level: 5 }] }), /Pierce I has no level 5/);
  await session.undoLastChange();
  assertSameState('undo create_socket_group', await state(session, bridge), base);
  // addGem (the gem command) without a level.
  const r = await bridge.send<{ gemIndex: number }>({ cmd: 'addGem', groupIndex: 3, gemName: 'Pierce I' });
  const after = await bridge.send<{ groups: Array<{ gems: Array<{ name: string; level: number }> }> }>({ cmd: 'getSocketGroups' });
  assert(after.groups[2].gems[r.gemIndex - 1].level === 1, 'addGem defaults to the natural maximum level');
  await expectUserError('addGem level', () => bridge.send({ cmd: 'addGem', groupIndex: 3, gemName: 'Pierce I', level: 3 }), /no level 3/);
  log('  ok');
}

async function test8Stats(bridge: LuaBridge): Promise<void> {
  log('Test 8: PoE2 stat keys');
  const session = await primedSession(bridge);
  const stats = await session.getStats();
  for (const key of ['Spirit', 'SpiritUnreserved', 'DeflectChance', 'Life', 'CombinedDPS', 'TotalEHP']) {
    assert(typeof stats[key] === 'number', `${key} missing: ${JSON.stringify(stats)}`);
  }
  assert((stats.SpiritUnreserved as number) < (stats.Spirit as number), 'Herald of Thunder reserves Spirit');
  const summary = (await bridge.send<{ summary: { weaponSets?: { set1Points: number; set2Points: number; maxPoints: number }; maxNormalPoints: number; totalPoints: number } }>({ cmd: 'getPassiveTreeSummary' })).summary;
  assert(summary.weaponSets && summary.weaponSets.set1Points === 2 && summary.weaponSets.set2Points === 2, `weapon set points: ${JSON.stringify(summary)}`);
  assert(summary.maxNormalPoints === 99 + summary.weaponSets.maxPoints, `point budget: ${JSON.stringify(summary)}`);
  log('  ok');
}

async function test9JewelSockets(bridge: LuaBridge): Promise<void> {
  log('Test 9: gear jewel sockets');
  const session = await primedSession(bridge);
  const slots = await session.getValidSlots();
  const sockets = slots.filter((s) => / Jewel Socket \d$/.test(s.slot));
  const names = sockets.map((s) => s.slot);
  assert(names.length === 6 && names.every((n) => n.startsWith('Body Armour Jewel Socket ')), `listed jewel sockets: ${names.join(', ')}`);
  assert(sockets.every((s) => (s as { parentSlot?: string }).parentSlot === 'Body Armour'), 'sockets name their parent slot');
  assert(sockets.find((s) => s.slot === 'Body Armour Jewel Socket 1')?.occupied === true, 'socket 1 holds the jewel');
  const jewel = await session.getItemInSlot('Body Armour Jewel Socket 1');
  assert(jewel && jewel.raw, 'the jewel text');
  await expectUserError('socket the helmet lacks', () => session.equipItem('Helmet Jewel Socket 1', jewel.raw as string), /there is no item in Helmet/);
  log('  ok');
}

async function test10ProbeParity(bridge: LuaBridge): Promise<void> {
  log('Test 10: probe parity on a calculator variant');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const cands = await bridge.send<{ nodes: Array<{ id: number; name: string; points: number; fallback?: string; stats?: string[] }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 1 });
  const pick = cands.nodes.find((n) => n.points === 1 && !n.fallback && !/attribute/i.test(n.name) && !(n.stats ?? []).some((s) => /any Attribute/i.test(s)));
  assert(pick, 'a one-point calculator candidate');
  const res = await session.probe({ stats: KEY_STATS, variants: [{ allocate: [pick.id] }] });
  const r = res.results[0];
  assert(!r.error && !r.fallback, `variant: ${JSON.stringify(r)}`);
  assertSameState('after the probe', await state(session, bridge), base);
  await session.allocateNodes([pick.id]);
  const real = await session.getStats();
  for (const k of KEY_STATS) assert(Object.is(r.stats[k], real[k]), `${k}: probe ${String(r.stats[k])} vs commit ${String(real[k])} (node ${pick.id} ${pick.name})`);
  await session.undoLastChange();
  assertSameState('undo allocate_nodes', await state(session, bridge), base);
  log('  ok');
}

async function test11Masteries(bridge: LuaBridge): Promise<void> {
  log('Test 11: masteries are PoE1 only');
  const session = await primedSession(bridge);
  await expectUserError('allocate masteries', () => session.allocateNodes([], [{ node: 1, effect: 1 }]), /Masteries are PoE1 only/);
  await expectUserError('probe masteries', async () => {
    const res = await session.probe({ variants: [{ masteries: [{ node: 1, effect: 1 }] }] });
    if (res.results[0].userError) throw new UserError(res.results[0].error ?? '');
  }, /Masteries are PoE1 only/);
  log('  ok');
}

async function test12ConvertTree(bridge: LuaBridge): Promise<void> {
  log('Test 12: convert_tree_to_latest on PoE2 (0_3 to the latest)');
  const session = new BuildSession(bridge);
  await session.newBuild({ className: 'Witch', treeVersion: '0_3', level: 30 });
  // Grow the tree a few steps, attribute nodes included (PoB allocates them as Strength).
  for (let i = 0; i < 4; i++) {
    const cands = await bridge.send<{ nodes: Array<{ id: number; points: number; fallback?: string }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 1 });
    const next = cands.nodes.find((n) => n.points === 1);
    assert(next, 'a reachable node');
    await session.allocateNodes([next.id]);
  }
  const before = await specState(bridge);
  const baseStats = await session.getStats();
  const res = await session.convertTreeToLatest();
  assert(res.converted === true && res.fromVersion === '0_3', `conversion: ${JSON.stringify(res)}`);
  assert(res.droppedAttributeChoiceCount !== undefined && res.droppedTattooCount === undefined, `PoE2 report keys: ${JSON.stringify(res)}`);
  assert(!res.ascendancyChanged && !res.classChanged, `no class change reported: ${JSON.stringify(res)}`);
  const info = await session.getBuildInfo();
  assert(info.class === 'Witch' && info.treeVersion === res.toVersion, `after conversion: ${JSON.stringify(info)}`);
  const after = await specState(bridge);
  const keptOverrides = after.hashOverrides.filter((o) => before.hashOverrides.some((b) => b.nodeId === o.nodeId && b.dn === o.dn));
  const expectedKept = before.hashOverrides.filter((o) => after.nodeIds.includes(o.nodeId));
  assert(keptOverrides.length === expectedKept.length, `attribute choices kept by name: ${JSON.stringify(before.hashOverrides)} -> ${JSON.stringify(after.hashOverrides)}`);
  await session.undoLastChange();
  const undone = await specState(bridge);
  assert(JSON.stringify(undone) === JSON.stringify(before), `undo of the conversion: ${JSON.stringify(undone)} vs ${JSON.stringify(before)}`);
  assertSameStats('undo of the conversion', await session.getStats(), baseStats);
  log('  ok');
}

async function test13ConvertAscendancy(bridge: LuaBridge): Promise<void> {
  log('Test 13: conversion keeps the ascendancy when its number moves between tree versions');
  const session = new BuildSession(bridge);
  // Ascendancy numbers: Monk 0_4 [Invoker, Acolyte] vs 0_5 [Martial Artist, Invoker, Acolyte];
  // Huntress 0_4 [Amazon, Ritualist] vs 0_5 [Amazon, Spirit Walker, Ritualist];
  // Mercenary 0_1 [Witchhunter, Gemling] vs 0_5 [Tactician, Witchhunter, Gemling].
  const cases = [
    { className: 'Monk', ascendancy: 'Invoker', treeVersion: '0_4' },
    { className: 'Huntress', ascendancy: 'Ritualist', treeVersion: '0_4' },
    { className: 'Mercenary', ascendancy: 'Witchhunter', treeVersion: '0_1' },
  ];
  for (const c of cases) {
    const info = await session.newBuild({ ...c, level: 40 });
    assert(info.ascendancy === c.ascendancy && info.treeVersion === c.treeVersion, `new_build ${JSON.stringify(c)}: ${JSON.stringify(info)}`);
    const before = await specState(bridge);
    const res = await session.convertTreeToLatest();
    assert(res.converted === true, `${c.ascendancy}: not converted`);
    assert(!res.ascendancyChanged && !res.classChanged, `${c.ascendancy}: ${JSON.stringify(res)}`);
    const after = await session.getBuildInfo();
    assert(after.class === c.className && after.ascendancy === c.ascendancy, `${c.ascendancy} on ${res.toVersion}: ${JSON.stringify(after)}`);
    assert(res.lostNodeCount === 0, `${c.ascendancy}: lost nodes ${JSON.stringify(res.lostNodes)}`);
    await session.undoLastChange();
    assert(JSON.stringify(await specState(bridge)) === JSON.stringify(before), `${c.ascendancy}: undo of the conversion`);
    assert((await session.getBuildInfo()).ascendancy === c.ascendancy, `${c.ascendancy}: ascendancy after undo`);
  }
  log('  ok');
}

async function test14KeptGemLevel(bridge: LuaBridge): Promise<void> {
  log('Test 14: a replaced gem keeps its level only when the new gem has it');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const snap = await session.snapshotSkills();
  // Lightning Arrow (level 20) replaced by Pierce II, which has level 1 only.
  const r = await bridge.send<{ levelChanged?: { from: number; to: number } }>({ cmd: 'setGem', groupIndex: 2, gemIndex: 1, gemName: 'Pierce II' });
  assert(r.levelChanged && r.levelChanged.from === 20 && r.levelChanged.to === 1, `setGem levelChanged: ${JSON.stringify(r)}`);
  const kept = await bridge.send<{ levelChanged?: unknown }>({ cmd: 'setGem', groupIndex: 2, gemIndex: 2, gemName: 'Lightning Attunement' });
  assert(kept.levelChanged === undefined, 'a level the new gem has is kept, unreported');
  await session.restoreSkills(snap);
  assertSameState('restore after setGem', await state(session, bridge), base);
  // The probe's `set` with a name gives the same numbers as setGem + a recalculation (level 1, not a silent
  // clamp of 20), and reports the level change as setGem does.
  const res = await session.probe({ stats: KEY_STATS, variants: [
    { gems: [{ op: 'set', group: 2, index: 2, name: 'Pierce II' }] },
    { gems: [{ op: 'set', group: 2, index: 1, name: 'Pierce II' }] },
  ] });
  assert(!res.results[0].error && !res.results[1].error, `probe set: ${JSON.stringify(res.results)}`);
  assert(res.results[0].levelChanged === undefined, `a kept level the new gem has is unreported: ${JSON.stringify(res.results[0])}`);
  const lc = res.results[1].levelChanged;
  assert(lc?.length === 1 && lc[0].change === 1 && lc[0].from === 20 && lc[0].to === 1, `probe levelChanged: ${JSON.stringify(lc)}`);
  assertSameState('after the probe', await state(session, bridge), base);
  for (const [i, gemIndex] of [[0, 2], [1, 1]] as const) {
    await bridge.send({ cmd: 'setGem', groupIndex: 2, gemIndex, gemName: 'Pierce II' });
    const real = await session.getStats();
    for (const k of KEY_STATS) {
      assert(Object.is(res.results[i].stats[k], real[k]), `gem ${gemIndex} -> Pierce II, ${k}: probe ${String(res.results[i].stats[k])} vs setGem ${String(real[k])}`);
    }
    await session.restoreSkills(snap);
  }
  assertSameState('restore after the parity check', await state(session, bridge), base);
  log('  ok');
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
async function hookedEngine(refuse?: string): Promise<{ bridge: LuaBridge; lua: <T>(code: string) => Promise<T> }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-recalc-'));
  const file = path.join(dir, 'hook.lua');
  writeFileSync(file, luaHook(refuse));
  const before = process.env.LUA_INIT;
  process.env.LUA_INIT = `@${file}`;
  try {
    const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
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

async function test15Recalculations(): Promise<void> {
  log('15. Recalculations per load and per slow variant');
  const { bridge, lua } = await hookedEngine();
  try {
    const options = await lua<string[]>('return jitCalls');
    assert(options.lastIndexOf('maxmcode=32768') > options.indexOf('maxmcode=8192') && options.includes('maxtrace=60000'), `JIT options: ${options}`);
    await testStableLoads(bridge, lua, { Core: fixtureXml, Release: releaseXml });
    const load = () => bridge.loadBuildXML(fixtureXml);
    await load();
    const [a, b] = await plainNodes(bridge, 'allocate');
    const [c, d] = await plainNodes(bridge, 'deallocate');
    const check = (name: string, variant: NodeVariant, expected: number, before?: string) =>
      assertSlowVariant(bridge, lua, load, name, variant, expected, before);
    await check('two allocations', { allocate: [a, b] }, 1);
    await check('two deallocations', { deallocate: [c, d] }, 1);
    // Kept: the pass between them can change the allocated tree (item-granted passives).
    await check('a swap', { deallocate: [c], allocate: [a] }, 2);
    await check('two allocations, and a recalculation that changes the build', { allocate: [a, b] }, 2,
      'afterRecalc(function(_, n) if n == 1 then build.skillsTab.socketGroupList[1].label = "changed" end end)');
    // PoB sets an automatic level from the points after the recalculation: the next one counts.
    const session = new BuildSession(bridge);
    const loadAuto = async () => {
      await session.newBuild({ className: 'Witch', level: 1 });
      await bridge.send({ cmd: 'setCharacterLevel', level: 1, autoMode: true });
    };
    await loadAuto();
    await assertSlowVariant(bridge, lua, loadAuto, 'auto level', { allocate: (await plainNodes(bridge, 'allocate')).slice(0, 2) }, 2);
  } finally {
    bridge.killProcess();
  }
}

async function main(): Promise<void> {
  await test1Boot();
  const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
  await bridge.start();
  try {
    await test2RoundTrip(bridge);
    await testRelease(bridge);
    await test3Roots(bridge);
    await test4TreeRestore(bridge);
    await test5WeaponSet2Only(bridge);
    await test6SkillsRestore(bridge);
    await test7NewGems(bridge);
    await test8Stats(bridge);
    await test9JewelSockets(bridge);
    await test10ProbeParity(bridge);
    await test11Masteries(bridge);
    await test12ConvertTree(bridge);
    await test13ConvertAscendancy(bridge);
    await test14KeptGemLevel(bridge);
  } finally {
    await bridge.shutdown();
  }
  await test15Recalculations();
  log('All PoE2 core tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
