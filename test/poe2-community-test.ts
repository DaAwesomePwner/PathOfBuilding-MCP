// compare_builds and community_gap_report on Path of Building Community
// (PoE2) (POB2_PATH; skipped without it, failed with REQUIRE_POB=1). The
// sample is made in the test with PoB-PoE2 itself from the fixture
// test/fixtures/poe2/Core.xml (a level 70 Deadeye: weapon set 1 holds 20831
// Catlike Agility + 29843, weapon set 2 holds 37408 Staunching + 60738,
// attribute nodes 6772 Dexterity, 16460 Intelligence, 24825 Strength; Tabula
// Rasa with a jewel in Body Armour Jewel Socket 1; Stone Charm in Charm 1, a
// belt with two charm slots):
//
//   A = the fixture as PoB-PoE2 re-reads it.
//   B = A + a Ruby Ring in Ring 1, a Ruby Charm in Charm 2 (turned on), a
//       Ruby jewel in Body Armour Jewel Socket 2, Chain I in the main group,
//       Clean Shot on the main tree, a notable in weapon set 1, attribute
//       node 6772 switched to Strength, a notable in weapon set 2 (the set
//       the build does not use), usePowerCharges; level 71.
//   C = B + a Ball Lightning group (another skill).
//
//   1. Share rules (unit, no engine): PoE2 limb slots pooled (PoE1 ignores
//      them), charms counted only in an active slot, gear jewel sockets and
//      `gearSocket` (non-unique), tree gaps split by weapon set, a node you
//      have in another place unmeasured with a note, attribute rows only on
//      nodes both allocate, granted passives skipped; chooseJewelSocket puts a
//      non-unique jewel in an empty gear jewel socket first.
//   2. compareSnapshot / compare_builds: rune sockets "S S", {rune} lines and
//      `runes`, weapon-set and attribute fields on nodes, stat sets on gems;
//      the diff of A against a changed export (runes, a charm turned off, an
//      attribute switch, weapon-set nodes moved to the main tree by a
//      main-tree path through them), `against` mode (B against C's parts), a
//      PoE1 build refused; the loaded build, undo and journal unchanged.
//   2a. What only a comparison reads: rolled mod lines (two rolls of one
//      unique), Affinity tags (equal to PoB's AffinityItem<tag> counts over the
//      items it counts; items that differ only in tags are changed), weapon
//      sets a group is enabled for, its selected skill as PoB counts it, the stats of a switched attribute node, an
//      item text swap_item takes, the main skill's `calcs` (an Affinity one
//      build alone meets, an added damage line); none of it in the other
//      snapshots.
//   2b. compare_builds reads the other build next to the loaded one, exactly as
//      a real load in an engine of its own gives it: both fixtures, A, B, C
//      and X, a build with a limb, one with choice nodes, a Weapon Mastery
//      and a campaign reward, and variants of the fixtures (automatic level,
//      party tab, weapon set 2 in use, another tree version, two trees, two
//      skill sets, new_build requests on an older tree, quest options,
//      missing sections, saved views); what a real load refuses is refused.
//      The loaded build and PoB's own state stay as they are, and 20
//      comparisons do not grow the engine's memory.
//   2c. Loading builds again and again does not grow the engine's memory (the
//      bridge's trimMemory) and the numbers stay the same.
//   3. add_sample_builds + community_gap_report: every planted gap (gear,
//      charm, jewel, support, other skill, main-tree and weapon-set
//      notables, attribute choice, config) with its share; the weapon set
//      2 notable measured with a note that weapon set 1 is in use and a zero
//      delta (the weapon set 1 one with none); parity of each
//      measured row with evaluate_changes; `apply` variants committed with
//      apply_changes give the same delta (the weapon-set notable lands in
//      weapon set 1), then undo; the build unchanged by the report.
//      A body armour taking only Emerald jewels sends the Ruby jewel to an
//      allocated tree socket instead (full recalculation), at parity.
//   4. The charm limit: a charm slot that would leave too many charms active
//      is named in the charm row's note; a build already over its limit is
//      refused up front, nothing read or written.
//   5. Budget: rows past a lowered budget are unmeasured "budget", after the
//      measured ones, with a note.
//   6. End to end over MCP with game: 'poe2' (both tools tagged [PoE1+PoE2]).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { BuildSession } from '../src/build-session.js';
import { decodeBuildCode } from '../src/build-source.js';
import { chooseJewelSocket } from '../src/community-gaps-plan.js';
import { type GapCandidate, sampleShares, type SampleEntry } from '../src/community-gaps-shares.js';
import { communityGapReport, type CommunityGapArgs, type GapLimits } from '../src/community-gaps.js';
import { addSampleBuilds, listSamples } from '../src/community-samples.js';
import { type BuildSnapshot, compareBuilds, compareStatKeys, diffBuilds, MAX_CALCS_CHARS, normalizeSnapshot, type RawSnapshot, type SnapshotItem, type SnapshotNode } from '../src/compare-builds.js';
import { EngineManager } from '../src/engine-manager.js';
import { evaluateChanges } from '../src/evaluate-changes.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { SampleStore, sampleSnapshotFormat } from '../src/sample-store.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { UserError } from '../src/validation.js';
import { campaignRewardsOnTree, setupTestEnv } from './_skip.js';

process.env.POB_MCP_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-community-'));
const env = setupTestEnv('poe2');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');
const fixtureXml = readFileSync(env.fixturePath, 'utf8').trim();
const poe1Xml = readFileSync(path.join(testDir, 'fixtures', 'OccVortex.xml'), 'utf8').trim();

const RING = ['Rarity: RARE', 'Gap Loop', 'Ruby Ring', 'Item Level: 70', '+40 to maximum Life', '+20% to Fire Resistance', '+12% to Lightning Resistance'].join('\n');
const RUBY_CHARM = ['Rarity: MAGIC', 'Ruby Charm'].join('\n');
const SAPPHIRE_CHARM = ['Rarity: MAGIC', 'Sapphire Charm'].join('\n');
const JEWEL = ['Rarity: RARE', 'Gap Gem', 'Ruby', 'Item Level: 70', '+15 to maximum Life', '10% increased Projectile Damage'].join('\n');
const RUNE_BOW = ['Rarity: RARE', 'Storm Thirst', 'Recurve Bow', 'Item Level: 70', 'Quality: 10', 'Sockets: S S', 'Rune: Storm Rune', 'Rune: None',
  'Implicits: 2', '{rune}Adds 1 to 20 Lightning Damage', '{rune}Bonded: 30% increased Magnitude of Shock you inflict',
  '80% increased Physical Damage', 'Adds 10 to 60 Lightning Damage', '+15% to Critical Damage Bonus', '10% increased Attack Speed'].join('\n');
const ARM = ['Rarity: NORMAL', 'Guarding Arm'].join('\n');
/** Takes only Emerald jewels in its two jewel sockets (PoB-PoE2's JewelSocketRestriction). */
const EMERALD_BODY = ['Rarity: RARE', 'Gem Coat', 'Garment', 'Item Level: 70', 'Sockets: J J', 'You can only socket Emerald Jewels in this item', '+30 to maximum Life'].join('\n');
/** An allocatable passive-tree jewel socket (path 60505 > 28050 > 63888 > 35901 > 60735). */
const TREE_SOCKET = 60735;
const MAIN = 2;
const ATTRIBUTE_NODE = 6772;
/** Unallocated, on the main tree; its path runs through weapon set 2's nodes (PoB moves them to the main tree). */
const THROUGH_SET2 = 31855;
/** Master at Arms: a choice node, a node only its option Mutewind has, a Weapon Mastery; and a campaign reward (0.27). */
const LESSONS = 635;
const MUTEWIND_NODE = 38214;
const WEAPON_MASTERY = 32805;
const REWARD = 14354;
const SAMPLE = 'PoE2 Gaps';
const STATS = ['CombinedDPS', 'TotalEHP', 'Life'];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}
async function expectUserError(p: Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected UserError, got ${String(e)}`);
    assert(pattern.test(e.message), `${label}: unexpected message: ${e.message}`);
    return;
  }
  throw new Error(`${label}: expected an error`);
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

/** Builds each different in something PoB's CompareEntry treats differently from a real load. */
function otherBuilds(core: string, release: string): Record<string, string> {
  const party = '<Party destination="All"><ImportedBuffs name="EnemyMods">ColdResist\n-30|BASE|ColdResist|0|0||Curse|0</ImportedBuffs>' +
    '<ImportedBuffs name="EnemyConditions">Condition:Shocked</ImportedBuffs></Party>';
  return {
    core, release,
    autoLevel: attr(attr(core, 'Build', 'characterLevelAutoMode', 'true'), 'Build', 'level', '1'),
    levelTooHigh: attr(core, 'Build', 'level', '250'),
    noConfig: drop(core, 'Config'),
    questInput: core.replace(/(<ConfigSet [^>]*[^/]>)/, '$1<Input name="questAct 4Halls Of The DeadNgamahu&#39;s Test" string="+5% to Fire Resistance"/><Input name="enemyIsBoss" string="Pinnacle"/>'),
    otherTree: attr(core, 'Spec', 'treeVersion', '0_4'),
    noTree: drop(core, 'Tree'),
    noItems: drop(core, 'Items'),
    noSkills: drop(core, 'Skills'),
    weaponSet2: attr(attr(core, 'ItemSet', 'useSecondWeaponSet', 'true'), 'Items', 'useSecondWeaponSet', 'true'),
    mainGroup1: attr(core, 'Build', 'mainSocketGroup', '1'),
    mainGroupOutOfRange: attr(core, 'Build', 'mainSocketGroup', '99'),
    party: drop(core, 'Party').replace(/<\/PathOfBuilding2>\s*$/, `${party}\n</PathOfBuilding2>`),
    twoTrees: attr(core.replace(/<\/Spec>/, `</Spec>${/<Spec [^>]*\/>|<Spec [\s\S]*?<\/Spec>/.exec(release)![0]}`), 'Tree', 'activeSpec', '2'),
    secondSkillSet: attr(core.replace('</Skills>', `<SkillSet id="2" title="Two">${/<SkillSet [^>]*>([\s\S]*?)<\/SkillSet>/.exec(release)![1]}</SkillSet></Skills>`), 'Skills', 'activeSkillSet', '2'),
    viewItems: attr(core, 'Build', 'viewMode', 'ITEMS'),
    newBuild: '<PathOfBuilding><MCPNewBuild className="Witch" ascendancy="Lich" level="30"/></PathOfBuilding>',
    newBuildOlderTree: '<PathOfBuilding><MCPNewBuild className="Witch" treeVersion="0_4"/></PathOfBuilding>',
    // Refused, as a real load does.
    newBuildNoClass: '<PathOfBuilding><MCPNewBuild className="Wizard" treeVersion="0_3"/></PathOfBuilding>',
    unknownTree: attr(core, 'Spec', 'treeVersion', '9_9'),
    notClosed: core.replace('</Skills>', ''),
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

type Row = {
  kind: string; name: string; slot?: string; weaponSet?: number; share: number; count: number; measured: boolean;
  delta?: number; deltas?: Record<string, number | null>; points?: number; perPoint?: number; node?: number; value?: unknown; yours?: unknown;
  best?: { delta: number | null; from?: { build: string; slot: string }; replaces?: string }; apply?: Record<string, unknown>; note?: string;
};
type Report = { sample: { size: number; used: number; mainSkillMatched: number }; base: Record<string, number>; gear: Row[]; tree: Row[]; gems: Row[]; settings: Row[]; notes: string[] };

/**
 * A live state with the Spec's `nodes` lists sorted and its tree URL left
 * out: undoing a PoE2 tree allocation restores the same nodes, but PoB-PoE2
 * may save them in another order (the what-if tools never change it: those
 * checks compare exactly).
 */
const sortedNodes = (state: string): string =>
  state.replace(/"committed":\d+/, '').replace(/<URL>.*?<\/URL>/g, '<URL/>').replace(/nodes=\\"([0-9,]*)\\"/g, (_m, list: string) => `nodes=\\"${list.split(',').sort().join(',')}\\"`);

function find(rows: Row[], kind: string, name: string): Row {
  const r = rows.find((x) => x.kind === kind && x.name === name);
  assert(r, `no ${kind} row "${name}" in ${JSON.stringify(rows.map((x) => `${x.kind}:${x.name}`))}`);
  return r;
}

function checkOrder(rows: Row[], label: string): void {
  const firstUnmeasured = rows.findIndex((r) => !r.measured);
  if (firstUnmeasured >= 0) assert(rows.slice(firstUnmeasured).every((r) => !r.measured && typeof r.note === 'string'), `${label}: unmeasured rows must come last, with notes`);
  const measured = rows.filter((r) => r.measured);
  const key = (r: Row): number => (r.perPoint ?? r.delta ?? Number.NEGATIVE_INFINITY);
  for (let i = 1; i < measured.length; i++) assert(key(measured[i - 1]) >= key(measured[i]), `${label}: measured rows not ranked: ${JSON.stringify(measured.map(key))}`);
}

// ---------------------------------------------------------------------------
// 1. Share rules
// ---------------------------------------------------------------------------

function snap(items: Array<Partial<SnapshotItem> & { slot: string }>, nodes: SnapshotNode[]): BuildSnapshot {
  return {
    info: { class: 'Ranger', ascendancy: 'Deadeye', level: 70, mainSkill: 'Lightning Arrow' },
    stats: {},
    tree: { points: nodes.length, ascendancyPoints: 0, nodes },
    items: items.map((i) => ({ mods: [], ...i })),
    groups: [],
    config: {},
  };
}

function test1ShareRules(): void {
  log('Test 1: share rules (unit)');
  const item = (slot: string, base: string, extra: Partial<SnapshotItem> = {}) => ({ slot, base, name: base, rarity: 'NORMAL', text: `Rarity: NORMAL\n${base}`, ...extra });
  const loaded = snap(
    [item('Arm 1', 'Guarding Arm'), item('Charm 1', 'Stone Charm', { flaskActive: true })],
    [
      { id: 1, name: 'Foo', type: 'Notable' },
      { id: 2, name: 'Bar', type: 'Notable', weaponSet: 1 },
      { id: 3, name: 'Dexterity', type: 'Normal', attribute: 'dex' },
      { id: 5, name: 'Strength', type: 'Normal', attribute: 'str' },
    ],
  );
  const sample = snap(
    [
      item('Arm 2', 'Guarding Arm'), item('Leg 1', 'Striding Leg'), item('Charm 3', 'Ruby Charm', { flaskActive: true }),
      item('Charm 2', 'Sapphire Charm', { flaskActive: false }), item('Helmet Jewel Socket 1', 'Emerald', { rarity: 'RARE', name: 'Gap Gem' }),
      item('Tree jewel 100', 'Diamond', { rarity: 'UNIQUE', name: 'From Nothing' }),
    ],
    [
      { id: 1, name: 'Foo', type: 'Notable', weaponSet: 1 },
      { id: 2, name: 'Bar', type: 'Notable', weaponSet: 1 },
      { id: 6, name: 'Qux', type: 'Notable', weaponSet: 2 },
      { id: 9, name: 'Baz', type: 'Notable', granted: true },
      { id: 3, name: 'Intelligence', type: 'Normal', attribute: 'int' },
      { id: 5, name: 'Strength', type: 'Normal', attribute: 'str' },
      { id: 4, name: 'Intelligence', type: 'Normal', attribute: 'int' },
    ],
  );
  const builds: SampleEntry[] = [{ id: 'aaaaaaaaaaaa', snapshot: sample }];
  const opts = { categories: new Set(['gear', 'tree'] as const), minShare: 0.3, configMeta: new Map() };
  const poe2 = sampleShares(loaded, builds, { ...opts, game: 'poe2' }).candidates;
  const by = (kind: string, name: string): GapCandidate | undefined => poe2.find((c) => c.kind === kind && c.name === name);
  assert(!by('item', 'Guarding Arm'), 'the arms are pooled: the loaded build has one');
  assert(by('item', 'Striding Leg')?.slot === 'Leg', `leg gap: ${JSON.stringify(by('item', 'Striding Leg'))}`);
  assert(by('charm', 'Ruby Charm') && !by('charm', 'Sapphire Charm'), 'charms count only in an active slot');
  assert(by('jewel', 'Emerald')?.gearSocket === true && by('jewel', 'From Nothing') && !by('jewel', 'From Nothing')!.gearSocket, 'gearSocket: non-unique jewels only');
  const foo = by('notable', 'Foo');
  assert(foo?.weaponSet === 1 && /your build has it on the main tree and the sample on weapon set 1; Path of Building allocates a node in one place only/.test(foo.unmeasured ?? ''),
    `a node in another place: ${JSON.stringify(foo)}`);
  assert(!by('notable', 'Bar'), 'same node in the same weapon set: no gap');
  assert(by('notable', 'Qux')?.weaponSet === 2 && !by('notable', 'Qux')!.unmeasured, 'weapon set 2 notable');
  assert(!by('notable', 'Baz'), 'granted passives are not tree gaps');
  const attr = poe2.filter((c) => c.kind === 'attribute');
  assert(attr.length === 1 && attr[0].name === 'Intelligence (attribute node 3)' && JSON.stringify(attr[0].attribute) === '{"node":3,"value":"int","yours":"dex"}',
    `attribute rows: ${JSON.stringify(attr)}`);
  // PoE1: no limb slots (and no PoE2 fields on its snapshots).
  const poe1 = sampleShares(loaded, builds, { ...opts, game: 'poe1' }).candidates;
  assert(!poe1.some((c) => c.slot === 'Leg' || c.slot === 'Arm') && !poe1.some((c) => c.gearSocket), 'PoE1 shares unchanged');

  const sockets = [{ id: 9, occupied: false }];
  const gear = [{ slot: 'Body Armour Jewel Socket 2', takes: ['Emerald'] }, { slot: 'Body Armour Jewel Socket 3', takes: ['Emerald'] }];
  const anyGear = [{ slot: 'Body Armour Jewel Socket 2' }];
  const pickSocket = (j: { gearSocket?: boolean; base?: string }, tree: typeof sockets, g: Array<{ slot: string; takes?: string[] }>): string =>
    JSON.stringify(chooseJewelSocket(j, tree, undefined, g));
  assert(pickSocket({ gearSocket: true, base: 'Ruby' }, sockets, anyGear) === '{"slot":"Body Armour Jewel Socket 2"}', 'gear socket first');
  assert(pickSocket({ gearSocket: true, base: 'Emerald' }, sockets, gear) === '{"slot":"Body Armour Jewel Socket 2"}', 'a socket that takes the base');
  assert(pickSocket({ gearSocket: true, base: 'Ruby' }, sockets, [...gear, { slot: 'Helmet Jewel Socket 1', takes: ['Ruby', 'Sapphire'] }]) === '{"slot":"Helmet Jewel Socket 1"}',
    'the next gear socket that takes the base');
  assert(pickSocket({ gearSocket: true, base: 'Ruby' }, sockets, gear) === '{"slot":"Jewel 9"}', 'no gear socket takes it: a tree socket');
  assert(pickSocket({ base: 'Diamond' }, sockets, anyGear) === '{"slot":"Jewel 9"}', 'unique: tree socket');
  assert(/no empty gear jewel socket of the build takes a Ruby \(Body Armour Jewel Socket 2: only Emerald; Body Armour Jewel Socket 3: only Emerald\) and it has no empty allocated passive-tree jewel socket/
    .test(pickSocket({ gearSocket: true, base: 'Ruby' }, [], gear)), `restricted, no tree socket: ${pickSocket({ gearSocket: true, base: 'Ruby' }, [], gear)}`);
  assert(/no empty gear jewel socket or empty allocated passive-tree jewel socket/.test(pickSocket({ gearSocket: true }, [], [])), 'no socket note');
  log('PASS');
}

// ---------------------------------------------------------------------------
// Engine tests
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  test1ShareRules();
  const engine = new EngineManager({ game: 'poe2', env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath } });
  const store = new SampleStore();
  const run = <T>(fn: (s: BuildSession) => Promise<T>): Promise<T> => engine.run(fn);
  const bridgeOf = (s: BuildSession): LuaBridge => (s as unknown as { bridge: LuaBridge }).bridge;
  const report = (args: Partial<CommunityGapArgs> = {}, limits: GapLimits = {}): Promise<Report> =>
    run((s) => communityGapReport(engine, store, s, { sample: SAMPLE, ...args }, limits)) as unknown as Promise<Report>;
  const liveState = (): Promise<string> =>
    run(async (s) => JSON.stringify([await s.exportXML(), s.undoStackDepth(), bridgeOf(s).getRecoveryState(), bridgeOf(s).getSpawnCount()]));
  const snapshotOf = (s: BuildSession): Promise<BuildSnapshot> => s.compareSnapshot<RawSnapshot>(['Life']).then(normalizeSnapshot);

  try {
    // ---- the builds
    let ws1Notable = '';
    let ws2Notable = '';
    const [codeA, codeB, codeC, codeX] = await run(async (s) => {
      await s.loadBuild(fixtureXml);
      await s.loadBuild(await s.exportXML());
      const codeA = await s.exportBuild('code');
      // A notable reachable in a weapon set whose name is unique among the candidates, with a projectile / attack line.
      const pickNotable = async (weaponSet: 1 | 2, not: string[]): Promise<{ id: number; name: string }> => {
        const cand = await bridgeOf(s).send<{ nodes: Array<{ id: number; name: string; type: string; points: number; stats: string[] }> }>(
          { cmd: 'probe', candidates: 'allocate', maxPoints: 8, weaponSet });
        const counts = new Map<string, number>();
        for (const n of cand.nodes) counts.set(n.name.toLowerCase(), (counts.get(n.name.toLowerCase()) ?? 0) + 1);
        const pick = cand.nodes.filter((n) => n.type === 'Notable' && counts.get(n.name.toLowerCase()) === 1 && !not.includes(n.name) &&
          n.stats.some((l) => /Attack Speed|Projectile Damage|Attack Damage/.test(l))).sort((a, b) => a.points - b.points || a.id - b.id)[0];
        assert(pick, `no weapon set ${weaponSet} notable`);
        return pick;
      };
      const pick = await pickNotable(1, ['Clean Shot']);
      ws1Notable = pick.name;
      await s.applyChanges({
        items: [{ slot: 'Ring 1', itemText: RING }, { slot: 'Charm 2', itemText: RUBY_CHARM }, { slot: 'Body Armour Jewel Socket 2', itemText: JEWEL }],
        flasks: [{ slot: 'Charm 2', active: true }],
        gems: [{ op: 'add', group: MAIN, name: 'Chain I' }],
        allocate: ['Clean Shot'],
        config: { usePowerCharges: true },
      });
      await s.applyChanges({ allocate: [pick.id], weaponSet: 1 });
      const pick2 = await pickNotable(2, ['Clean Shot', ws1Notable]);
      ws2Notable = pick2.name;
      await s.applyChanges({ allocate: [pick2.id], weaponSet: 2 });
      await s.setAttributeNodes([{ node: ATTRIBUTE_NODE, attribute: 'str' }]);
      await s.setCharacterLevel(71);
      const codeB = await s.exportBuild('code');
      await s.createSocketGroup({ gems: [{ name: 'Ball Lightning' }] });
      const codeC = await s.exportBuild('code');
      for (let i = 0; i < 6; i++) await s.undoLastChange();
      // X: runes, an inactive charm, an attribute switch, weapon set 2 moved to the main tree.
      await s.swapItemWithDiff('Weapon 1', RUNE_BOW);
      await s.setFlaskActive('Charm 1', false);
      await s.setAttributeNodes([{ node: ATTRIBUTE_NODE, attribute: 'int' }]);
      const moved = await s.allocateNodes([THROUGH_SET2], []);
      assert(JSON.stringify(moved).includes('weaponSetChanged'), `the main-tree path did not move weapon set 2: ${JSON.stringify(moved).slice(0, 300)}`);
      const codeX = await s.exportBuild('code');
      // The loaded build is A again, as PoB re-reads it.
      await s.loadBuild(fixtureXml);
      await s.loadBuild(await s.exportXML());
      return [codeA, codeB, codeC, codeX];
    });
    log(`weapon set 1 notable: ${ws1Notable}; weapon set 2 notable: ${ws2Notable}`);
    const stateA = await liveState();

    log('Test 2: compareSnapshot and compare_builds on PoE2');
    const xSnap = await run(async (s) => {
      await s.applyChanges({ items: [{ slot: 'Weapon 1', itemText: RUNE_BOW }] });
      const out = await snapshotOf(s);
      await s.undoLastChange();
      return out;
    });
    const bow = xSnap.items.find((i) => i.slot === 'Weapon 1')!;
    assert(bow.sockets === 'S S' && JSON.stringify(bow.runes) === '["Storm Rune","None"]' && bow.mods[0] === '{rune}Adds 1 to 20 Lightning Damage', `rune bow: ${JSON.stringify(bow)}`);
    const aSnap = await run(snapshotOf);
    const node = (id: number): SnapshotNode | undefined => aSnap.tree.nodes.find((n) => n.id === id);
    assert(node(20831)?.weaponSet === 1 && node(37408)?.weaponSet === 2 && node(ATTRIBUTE_NODE)?.attribute === 'dex' && node(24825)?.attribute === 'str' && node(30)?.weaponSet === undefined,
      `snapshot nodes: ${JSON.stringify(aSnap.tree.nodes.filter((n) => n.weaponSet || n.attribute))}`);
    const la = aSnap.groups[MAIN - 1].gems.find((g) => g.name === 'Lightning Arrow');
    assert(typeof la?.statSet === 'string' && aSnap.groups[MAIN - 1].gems.filter((g) => g.support).every((g) => g.statSet === undefined), `stat set: ${JSON.stringify(aSnap.groups[MAIN - 1])}`);
    assert(aSnap.items.find((i) => i.slot === 'Charm 1')?.flaskActive === true && aSnap.items.some((i) => i.slot === 'Body Armour Jewel Socket 1'), 'charm / gear jewel socket rows');

    const cmp = (await run((s) => compareBuilds(engine, s, { source: codeX }))) as {
      a: string; tree: Record<string, unknown> & { weaponSetChanges?: Array<{ id: number; a: number | null; b: number | null }>; attributeChanges?: Array<{ id: number; a: string; b: string }>;
        weaponSetNodes?: { a: Record<string, number>; b: Record<string, number> }; onlyB: Record<string, unknown> };
      items: { changed: Array<Record<string, unknown>> }; stats: Record<string, unknown>;
    };
    assert(cmp.a === 'loaded build' && typeof cmp.stats.CombinedDPS === 'object', `compare head: ${JSON.stringify(cmp).slice(0, 300)}`);
    assert(cmp.tree.attributeChanges?.some((c) => c.id === ATTRIBUTE_NODE && c.a === 'dex' && c.b === 'int'), `attributeChanges: ${JSON.stringify(cmp.tree.attributeChanges)}`);
    const wsc = cmp.tree.weaponSetChanges ?? [];
    assert(wsc.some((c) => c.id === 37408 && c.a === 2 && c.b === null) && wsc.some((c) => c.id === 60738 && c.a === 2 && c.b === null), `weaponSetChanges: ${JSON.stringify(wsc)}`);
    assert(cmp.tree.weaponSetNodes?.a['2'] === 2 && cmp.tree.weaponSetNodes.b['2'] === undefined && cmp.tree.weaponSetNodes.b['1'] === 2, `weaponSetNodes: ${JSON.stringify(cmp.tree.weaponSetNodes)}`);
    const wChange = cmp.items.changed.find((c) => c.slot === 'Weapon 1');
    assert(wChange && JSON.stringify(wChange.runes) === '{"a":["Storm Rune","Storm Rune"],"b":["Storm Rune","None"]}' &&
      (wChange.modsOnlyB as string[] | undefined)?.includes('{rune}Adds 1 to 20 Lightning Damage'), `Weapon 1 change: ${JSON.stringify(wChange)}`);
    const cChange = cmp.items.changed.find((c) => c.slot === 'Charm 1');
    assert(cChange && JSON.stringify(cChange.flaskActive) === '{"a":true,"b":false}', `Charm 1 change: ${JSON.stringify(cChange)}`);
    // `against` mode: B against C (only C has the Ball Lightning group); then A against B.
    const ab = (await run((s) => compareBuilds(engine, s, { against: codeA, source: codeB }))) as {
      a: string; tree: { onlyB: { notables?: Array<{ name: string; weaponSet?: number }>; weaponSets?: Record<string, number> }; attributeChanges?: unknown[] };
      items: { onlyB: Array<{ slot: string }> }; gems: { changed: Array<{ supportsAdded?: string[] }> };
    };
    assert(ab.a === 'against' && ab.tree.onlyB.notables?.some((n) => n.name === ws1Notable && n.weaponSet === 1) &&
      ab.tree.onlyB.notables.some((n) => n.name === 'Clean Shot' && n.weaponSet === undefined) && (ab.tree.onlyB.weaponSets?.['1'] ?? 0) >= 1,
      `A vs B tree: ${JSON.stringify(ab.tree).slice(0, 600)}`);
    assert(['Ring 1', 'Charm 2', 'Body Armour Jewel Socket 2'].every((slot) => ab.items.onlyB.some((i) => i.slot === slot)), `A vs B items: ${JSON.stringify(ab.items.onlyB)}`);
    assert(ab.gems.changed.some((g) => g.supportsAdded?.includes('Chain I')) && (ab.tree.attributeChanges?.length ?? 0) >= 1, `A vs B gems / attributes: ${JSON.stringify(ab.gems)}`);
    await expectUserError(run((s) => compareBuilds(engine, s, { source: poe1Xml })), /Path of Exile 1 build, but the loaded build is Path of Exile 2/, 'a PoE1 build');
    assert((await liveState()) === stateA, 'compare_builds changed the build, undo depth or journal');
    log('PASS');

    log('Test 2a: rolled lines, Affinity tags, group weapon sets, node stats, item text');
    interface Changed { slot: string; item?: string; modsOnlyA?: string[]; modsOnlyB?: string[]; affinityTags?: { a: string[]; b: string[] }; itemText?: { a: string; b: string } }
    type Cmp = { tree: { statChanges?: Array<{ name: string; nameB?: string; a: string[]; b: string[]; count: number; ids: number[] }> }; items: { same: string[]; changed: Changed[]; onlyB: Array<{ slot: string; affinityTags?: string[] }> };
      gems: { sameGroups: number; changed: Array<Record<string, unknown>> } };
    const compareTo = (source: string, more: { against?: string; includeItemText?: boolean } = {}): Promise<Cmp> => run((s) => compareBuilds(engine, s, { source, ...more })) as unknown as Promise<Cmp>;
    /** The loaded build with `items`, as a code, with what a comparison reads of it and PoB's own Affinity counts. */
    const withItems = (items: Array<[slot: string, text: string]>): Promise<{ code: string; snap: BuildSnapshot; plain: BuildSnapshot; gap: BuildSnapshot; counts: Record<string, number> }> => run(async (s) => {
      for (const [slot, text] of items) await s.swapItemWithDiff(slot, text);
      const read = async (options: Parameters<BuildSession['compareSnapshot']>[1]): Promise<BuildSnapshot> => normalizeSnapshot(await s.compareSnapshot<RawSnapshot>(['Life'], options));
      const [snap, plain, gap] = [await read({ comparison: true }), await read({}), await read({ gapContext: true })];
      const { multipliers } = await bridgeOf(s).send<{ multipliers: Array<{ name: string; value: number }> }>({ cmd: 'engineSelfTest', op: 'itemMultipliers', prefix: 'AffinityItem' });
      const code = await s.exportBuild('code');
      for (let i = 0; i < items.length; i++) await s.undoLastChange();
      return { code, snap, plain, gap, counts: Object.fromEntries(multipliers.map((m) => [m.name.replace('AffinityItem', ''), m.value])) };
    });
    const blackheart = (lifeTags: string, roll: number): string => ['Rarity: UNIQUE', 'Blackheart', 'Iron Ring', 'Item Level: 70', 'Implicits: 1', '{tags:physical_damage,attack}{range:1}Adds 1 to 4 Physical Damage to Attacks',
      `{tags:${lifeTags}}{range:${roll}}+(20-30) to maximum Life`, '{tags:cold,elemental}+10% to Cold Resistance'].join('\n');
    const planted: Array<[string, string]> = [
      ['Ring 1', blackheart('life,resource', 0)],
      ['Ring 2', ['Rarity: RARE', 'Tag Loop', 'Ruby Ring', 'Item Level: 70', '{tags:life}+40 to maximum Life', '{tags:life,fire}+20% to Fire Resistance'].join('\n')],
      // Neither counts: a jewel, and a weapon of the set not in use.
      ['Body Armour Jewel Socket 2', ['Rarity: RARE', 'Tag Gem', 'Ruby', 'Item Level: 70', '{tags:life}+15 to maximum Life'].join('\n')],
      ['Weapon 1 Swap', ['Rarity: RARE', 'Tag Bow', 'Recurve Bow', 'Item Level: 70', '{tags:speed,life}10% increased Attack Speed'].join('\n')],
    ];
    const lowRoll = await withItems(planted);
    const bySlot = (snap: BuildSnapshot, slot: string): SnapshotItem => snap.items.find((i) => i.slot === slot)!;
    const tagCounts: Record<string, number> = {};
    for (const i of lowRoll.snap.items.filter((x) => !x.inactive && !x.hidden)) for (const tag of i.affinityTags ?? []) tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    assert(tagCounts.life === 2 && tagCounts.cold === 1 && (tagCounts.fire ?? 0) >= 1 && isDeepStrictEqual(tagCounts, lowRoll.counts), `Affinity tags: ${JSON.stringify(tagCounts)}, PoB counts ${JSON.stringify(lowRoll.counts)}`);
    assert(JSON.stringify(bySlot(lowRoll.snap, 'Ring 1').affinityTags) === '["attack","cold","elemental","life","physical_damage","resource"]' &&
      bySlot(lowRoll.snap, 'Body Armour Jewel Socket 2').affinityTags === undefined && bySlot(lowRoll.snap, 'Body Armour').affinityTags === undefined &&
      bySlot(lowRoll.snap, 'Weapon 1 Swap').inactive === true, `rows: ${JSON.stringify(lowRoll.snap.items)}`);
    assert(bySlot(lowRoll.snap, 'Ring 1').mods.includes('+20 to maximum Life') && bySlot(lowRoll.snap, 'Ring 1').mods[0] === '{implicit}Adds 1 to 4 Physical Damage to Attacks', `rolled: ${JSON.stringify(bySlot(lowRoll.snap, 'Ring 1'))}`);
    assert(lowRoll.snap.calcs?.skill?.name === 'Lightning Arrow' && !('calcs' in lowRoll.plain) && !('calcs' in lowRoll.gap), 'calcs belong to a comparison only');
    for (const [label, snap] of [['no option', lowRoll.plain], ['gapContext', lowRoll.gap]] as const) {
      const rows = [...snap.tree.nodes, ...snap.items, ...snap.groups] as object[];
      const added = rows.flatMap((r) => ['stats', 'affinityTags', 'text', 'includeInFullDPS', 'mainActiveSkill', 'activeSkillCount', 'set1', 'set2', 'set3'].filter((k) => k in r));
      assert(added.length === 0 && bySlot(snap, 'Ring 1').mods.includes('+(20-30) to maximum Life'), `${label}: ${added.join()} ${JSON.stringify(bySlot(snap, 'Ring 1').mods)}`);
    }
    const highRoll = await withItems([['Ring 1', blackheart('life,resource', 1)], ...planted.slice(1)]);
    const otherTags = await withItems([['Ring 1', blackheart('mana', 0)], ...planted.slice(1)]);
    const rolls = await compareTo(highRoll.code, { against: lowRoll.code, includeItemText: true });
    const [rolled] = rolls.items.changed;
    assert(rolls.items.changed.length === 1 && rolled.slot === 'Ring 1' && JSON.stringify([rolled.modsOnlyA, rolled.modsOnlyB, rolled.affinityTags]) === '[["+20 to maximum Life"],["+30 to maximum Life"],null]',
      `two rolls: ${JSON.stringify(rolls.items.changed)}`);
    const fromText = await withItems([['Ring 1', rolled.itemText!.b], ...planted.slice(1)]);
    assert((await compareTo(fromText.code, { against: highRoll.code })).items.changed.length === 0, `the returned text gives another item: ${rolled.itemText!.b}`);
    const tagged = await compareTo(otherTags.code, { against: lowRoll.code });
    assert(JSON.stringify(tagged.items.changed) === JSON.stringify([{ slot: 'Ring 1', item: 'Blackheart (Iron Ring)',
      affinityTags: { a: ['attack', 'cold', 'elemental', 'life', 'physical_damage', 'resource'], b: ['attack', 'cold', 'elemental', 'mana', 'physical_damage'] } }]), `tags only: ${JSON.stringify(tagged.items.changed)}`);
    assert(JSON.stringify((await compareTo(lowRoll.code)).items.onlyB.find((i) => i.slot === 'Ring 2')?.affinityTags) === JSON.stringify(bySlot(lowRoll.snap, 'Ring 2').affinityTags), 'tags of a one-sided item');
    // Why the damage differs: an Affinity whose threshold only the second build meets, and the same main skill on both sides.
    const kin = (tags: string): string => ['Rarity: RARE', 'Kin Loop', 'Ruby Ring', 'Item Level: 70', `{tags:${tags}}+40 to maximum Life`, 'Grants Moderate Vitae Affinity', 'Adds 10 to 20 Lightning Damage to Attacks'].join('\n');
    const [oneLife, twoLife] = [await withItems([['Ring 1', kin('life')]]), await withItems([['Ring 1', kin('life')], planted[1]])];
    interface Calcs { a: { skill: object }; b: { skill: object }; damage?: { hit?: { types?: Record<string, { base?: { a: number; b: number } }> } }; affinities?: { changed?: Array<{ threshold: number; count: unknown; active: unknown }>; onlyA?: object[]; onlyB?: object[] } }
    const calcsOf = async (source: string, against?: string): Promise<Calcs> => ((await compareTo(source, { against })) as unknown as { calcs: Calcs }).calcs;
    const kinCalcs = await calcsOf(twoLife.code, oneLife.code);
    assert(isDeepStrictEqual(kinCalcs.a.skill, kinCalcs.b.skill) && kinCalcs.damage === undefined && kinCalcs.affinities?.onlyA === undefined && kinCalcs.affinities?.onlyB === undefined &&
      JSON.stringify(kinCalcs.affinities?.changed?.map((c) => [c.threshold, c.count, c.active])) === '[[1,{"a":1,"b":2},true],[2,{"a":1,"b":2},{"a":false,"b":true}],[3,{"a":1,"b":2},false],[4,{"a":1,"b":2},false]]',
      `calcs of an Affinity: ${JSON.stringify(kinCalcs)}`);
    const ringCalcs = await calcsOf(oneLife.code);
    const lightning = ringCalcs.damage?.hit?.types?.Lightning;
    assert(lightning?.base && lightning.base.b > lightning.base.a && ringCalcs.affinities?.onlyB?.length === 4 && JSON.stringify(ringCalcs).length <= MAX_CALCS_CHARS, `calcs of a ring: ${JSON.stringify(ringCalcs)}`);
    const attributeStats = (cmp.tree as Cmp['tree']).statChanges?.find((c) => c.ids?.includes(ATTRIBUTE_NODE));
    assert(attributeStats && JSON.stringify([attributeStats.a, attributeStats.b]) === '[["+5 to Dexterity"],["+5 to Intelligence"]]', `attribute node stats: ${JSON.stringify((cmp.tree as Cmp['tree']).statChanges)}`);
    const exported = decodeBuildCode(codeA);
    const mainSkill = exported.match(/<Skill [^>]*>/g)![MAIN - 1];
    const setOff = await compareTo(exported.replace(mainSkill, mainSkill.replace('set2="true"', 'set2="false"').replace('includeInFullDPS="false"', 'includeInFullDPS="true"')));
    assert(setOff.gems.changed.length === 1 && setOff.gems.sameGroups >= 2 && JSON.stringify(setOff.gems.changed[0]) ===
      '{"skills":"Lightning Arrow","includeInFullDPS":{"a":false,"b":true},"set2":{"a":true,"b":false}}', `group settings: ${JSON.stringify(setOff.gems)}`);
    // Supports that grant a skill have an attack and a spell version, of which PoB keeps those that fit the group: the
    // main group, one of the set in use, one of the other set, and one that is off.
    const releaseText = readFileSync(path.join(testDir, 'fixtures', 'poe2', 'Release.xml'), 'utf8').trim();
    const granting = '<Gem nameSpec="Mana Flare" skillId="SupportManaFlarePlayer" level="1" quality="0" enabled="true"/><Gem nameSpec="Static Shocks" skillId="SupportStaticShocksPlayer" level="1" quality="0" enabled="true"/></Skill>';
    const spark = releaseText.replace('</Skill>', granting);
    const sparkGem = /<Gem [^>]*nameSpec="Spark"[^>]*>/.exec(releaseText)![0];
    const second = (attrs: string, selected: number): string => releaseText.replace('</SkillSet>', `<Skill ${attrs} set3="false" mainActiveSkill="${selected}">${sparkGem}${granting}</SkillSet>`);
    for (const [label, a, b] of [
      ['main group', spark, spark.replace('mainActiveSkill="1"', 'mainActiveSkill="3"')],
      ...['enabled="true" set1="true" set2="false"', 'enabled="true" set1="false" set2="true"', 'enabled="false" set1="true" set2="true"'].map((attrs) => [attrs, second(attrs, 1), second(attrs, 3)]),
    ]) {
      const { gems } = await compareTo(b, { against: a });
      assert(gems.changed.length === 1 && JSON.stringify(gems.changed[0].mainActiveSkill) === '{"a":"Spark","b":"Static Shocks"}', `selected skill, ${label}: ${JSON.stringify(gems)}`);
    }
    // Turning a group off is no other choice of skill.
    const off = await compareTo(second('enabled="false" set1="true" set2="false"', 3), { against: second('enabled="true" set1="true" set2="false"', 3) });
    assert(JSON.stringify(off.gems.changed) === '[{"skills":"Spark","enabled":{"a":true,"b":false}}]', `a group turned off: ${JSON.stringify(off.gems.changed)}`);
    assert((await liveState()) === stateA, 'the comparison tests changed the build, undo depth or journal');
    log('PASS');

    log('Test 2b: every build reads as a real load of it in an engine of its own');
    const releaseXml = readFileSync(path.join(testDir, 'fixtures', 'poe2', 'Release.xml'), 'utf8').trim();
    const reference = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
    try {
      const live = await run(async (s) => bridgeOf(s));
      const stats = [...compareStatKeys('poe2')];
      interface SharedState { heapMB: number }
      const sharedState = (): Promise<SharedState> => live.send<SharedState>({ cmd: 'engineSelfTest', op: 'sharedState' });
      const fingerprint = (): Promise<string> => live.send({ cmd: 'probe', fingerprint: true }).then((f) => JSON.stringify(f));
      const whatIfs = (): Promise<string> =>
        run(async (s) => JSON.stringify(await s.probe({ stats, variants: [{ allocate: [THROUGH_SET2] }, { items: [{ slot: 'Ring 1', itemText: RING }] }, { config: { usePowerCharges: true } }] }),
          (k, v: unknown) => (/ms$/i.test(k) ? undefined : v)));
      // The what-ifs first: a full recalculation among them gives the build a new output table.
      const whatIfsBefore = await whatIfs();
      const sharedBefore = await sharedState();
      const fingerprintBefore = await fingerprint();
      // B, C and X hold weapon sets, attribute switches, charms, gear jewels and runes; `made`: limbs, and choice nodes,
      // a Weapon Mastery and a campaign reward where this PoB has them.
      const maker = new BuildSession(reference);
      const made: Record<string, string> = {};
      await maker.loadBuild(fixtureXml);
      await maker.applyChanges({ items: [{ slot: 'Arm 1', itemText: ARM }] });
      made.limbs = await maker.exportXML();
      if (campaignRewardsOnTree(env)) {
        await maker.newBuild({ className: 'Duelist', ascendancy: 'Master at Arms', level: 90 });
        await maker.allocateNodes([LESSONS], [], { attributes: [{ node: LESSONS, attribute: 'Mutewind' }] });
        await maker.allocateNodes([MUTEWIND_NODE, REWARD]);
        await maker.allocateNodes([WEAPON_MASTERY], [], { weaponSet: 1 });
        made.choices = await maker.exportXML();
      }
      const builds: Record<string, string> = {
        ...otherBuilds(fixtureXml, releaseXml), ...made, sparkSelected: spark.replace('mainActiveSkill="1"', 'mainActiveSkill="3"'), otherSetGroup: second('enabled="true" set1="false" set2="true"', 3), A: decodeBuildCode(codeA), B: decodeBuildCode(codeB), C: decodeBuildCode(codeC), X: decodeBuildCode(codeX),
      };
      const refused: string[] = [];
      for (const [name, xml] of Object.entries(builds)) {
        const [real, read] = await Promise.allSettled([
          reference.loadBuildXML(xml, name).then(() => reference.send({ cmd: 'compareSnapshot', stats, comparison: true, itemText: true })),
          live.send({ cmd: 'compareBuild', xml, label: 'source', stats, comparison: true, itemText: true }),
        ]);
        assert(real.status === read.status, `${name}: a real load is ${real.status}, compareBuild ${JSON.stringify(read).slice(0, 300)}`);
        if (real.status === 'rejected' || read.status === 'rejected') {
          const e = (read as PromiseRejectedResult).reason as Error;
          assert(e instanceof UserError && /^Path of Building could not load the source build: /.test(e.message), `${name}: ${e.message}`);
          refused.push(name);
        } else {
          const diff = differences(real.value, read.value);
          assert(diff.length === 0, `${name}: a real load | compareBuild\n  ${diff.join('\n  ')}`);
          assert((read.value as { calcs?: { skill?: object } }).calcs?.skill, `${name}: no calcs`);
          const gems = (read.value as { groups: Array<{ gems: Array<{ name: string }> }> }).groups.flatMap((g) => g.gems.map((gem) => gem.name));
          if (name === 'secondSkillSet') assert(gems.includes('Spark') && !gems.includes('Lightning Arrow'), `the second skill set is not the one read: ${gems.join()}`);
        }
        assert((await fingerprint()) === fingerprintBefore, `${name}: the loaded build changed`);
      }
      assert(['unknownTree', 'notClosed', 'newBuildNoClass'].every((n) => refused.includes(n)), `refused: ${refused.join(', ')}`);
      log(`  ${Object.keys(builds).length} builds; refused on both sides: ${refused.join(', ')}`);
      const sharedDiff = differences({ ...sharedBefore, heapMB: 0 }, { ...(await sharedState()), heapMB: 0 });
      assert(sharedDiff.length === 0, `PoB's shared state changed:\n  ${sharedDiff.join('\n  ')}`);
      assert((await whatIfs()) === whatIfsBefore, 'reading other builds changed the next what-ifs');
      const heapBefore = (await sharedState()).heapMB;
      for (let i = 0; i < 20; i++) await run((s) => compareBuilds(engine, s, { source: i % 2 ? codeB : releaseXml }));
      const heapAfter = (await sharedState()).heapMB;
      log(`  memory: ${heapBefore.toFixed(0)} -> ${heapAfter.toFixed(0)} MB after 20 comparisons`);
      assert(heapAfter - heapBefore < 40, `20 comparisons grew the engine by ${(heapAfter - heapBefore).toFixed(0)} MB`);
      assert((await liveState()) === stateA, 'reading other builds changed the build, undo depth or journal');
    } finally {
      await reference.dispose();
    }
    log('PASS');

    log('Test 2c: memory after 45 loads');
    const loads = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
    try {
      const heapMB = async (): Promise<number> => (await loads.send<{ heapMB: number }>({ cmd: 'engineSelfTest', op: 'sharedState' })).heapMB;
      const statsOf = async (xml: string): Promise<unknown> => {
        await loads.loadBuildXML(xml, 'memory');
        return loads.send({ cmd: 'getStats' });
      };
      const first = [await statsOf(fixtureXml), await statsOf(releaseXml)];
      const heapBefore = await heapMB();
      for (let i = 0; i < 45; i++) {
        const diff = differences(first[i % 2], await statsOf(i % 2 ? releaseXml : fixtureXml));
        assert(diff.length === 0, `load ${i + 1} gives other stats:\n  ${diff.join('\n  ')}`);
      }
      const heapAfter = await heapMB();
      log(`  memory: ${heapBefore.toFixed(0)} -> ${heapAfter.toFixed(0)} MB`);
      assert(heapAfter - heapBefore < 150, `45 loads grew the engine by ${(heapAfter - heapBefore).toFixed(0)} MB`);
    } finally {
      await loads.dispose();
    }
    log('PASS');

    log('Test 3: add_sample_builds + community_gap_report with planted gaps');
    const added = (await run(() => addSampleBuilds(engine, store, { sample: SAMPLE, builds: [{ source: codeA, label: 'A' }, { source: codeB, label: 'B' }, { source: codeC, label: 'C' }] }))) as {
      game: string; added: Array<{ id: string }>;
    };
    assert(added.game === 'poe2' && added.added.length === 3, `added: ${JSON.stringify(added)}`);
    const saved = JSON.parse(readFileSync(path.join(store.dir, 'poe2-gaps.json'), 'utf8')) as { builds: Array<{ snapshot: { format: number } }> };
    assert(saved.builds.every((b) => b.snapshot.format === sampleSnapshotFormat('poe2')) && sampleSnapshotFormat('poe2') !== sampleSnapshotFormat('poe1'), 'PoE2 snapshot format');
    const [, idB, idC] = added.added.map((a) => a.id);
    const t0 = Date.now();
    const r = await report();
    log(`  report: ${Date.now() - t0} ms; ${r.gear.length} gear, ${r.tree.length} tree, ${r.gems.length} gems, ${r.settings.length} settings`);
    assert((await liveState()) === stateA, 'the gap report changed the build, undo depth or journal');
    assert(r.sample.size === 3 && r.sample.used === 3 && r.sample.mainSkillMatched === 3, `sample: ${JSON.stringify(r.sample)}`);
    const ring = find(r.gear, 'item', 'Ruby Ring');
    const charm = find(r.gear, 'charm', 'Ruby Charm');
    const jewel = find(r.gear, 'jewel', 'Ruby');
    const support = find(r.gems, 'support', 'Chain I');
    const skill = find(r.gems, 'skill', 'Ball Lightning');
    const clean = find(r.tree, 'notable', 'Clean Shot');
    const wsRow = find(r.tree, 'notable', ws1Notable);
    const ws2Row = find(r.tree, 'notable', ws2Notable);
    const attr = find(r.tree, 'attribute', `Strength (attribute node ${ATTRIBUTE_NODE})`);
    const config = find(r.settings, 'config', 'usePowerCharges');
    for (const [row, share, count] of [[ring, 0.67, 2], [charm, 0.67, 2], [jewel, 0.67, 2], [support, 0.67, 2], [skill, 0.33, 1], [clean, 0.67, 2], [wsRow, 0.67, 2], [ws2Row, 0.67, 2], [attr, 0.67, 2], [config, 0.67, 2]] as const) {
      assert(row.share === share && row.count === count, `${row.name}: share ${row.share} count ${row.count}`);
    }
    for (const row of [ring, charm, jewel, support, clean, wsRow, ws2Row, attr, config]) assert(row.measured && typeof row.delta === 'number' && row.deltas, `${row.name} not measured: ${JSON.stringify(row)}`);
    assert(!skill.measured && /create_socket_group/.test(skill.note ?? ''), `skill row: ${JSON.stringify(skill)}`);
    assert(ring.slot === 'Ring 1' || ring.slot === 'Ring 2', `ring slot: ${ring.slot}`);
    assert(/^Charm [123]$/.test(charm.slot ?? '') && [idB, idC].includes(charm.best!.from!.build) && charm.best!.from!.slot === 'Charm 2', `charm row: ${JSON.stringify(charm)}`);
    assert(jewel.slot === 'Body Armour Jewel Socket 2', `jewel measured in the first empty gear jewel socket: ${JSON.stringify(jewel)}`);
    assert(wsRow.weaponSet === 1 && JSON.stringify(wsRow.apply).includes('"weaponSet":1') && clean.weaponSet === undefined && !JSON.stringify(clean.apply).includes('weaponSet'),
      `weapon-set rows: ${JSON.stringify([wsRow, clean])}`);
    assert(wsRow.note === undefined && (wsRow.points ?? 0) >= 1 && (wsRow.delta ?? 0) > 0, `weapon set 1 is in use: ${JSON.stringify(wsRow)}`);
    // Weapon set 2 is not in use: measured in weapon set 2, adding nothing, with a note saying why.
    assert(ws2Row.weaponSet === 2 && JSON.stringify(ws2Row.apply).includes('"weaponSet":2') && (ws2Row.points ?? 0) >= 1 &&
      /applies weapon set 2 passives only while that weapon set is in use; your build uses weapon set 1/.test(ws2Row.note ?? '') &&
      Math.abs(ws2Row.delta ?? 1) < 1e-6 && Object.values(ws2Row.deltas ?? { x: 1 }).every((v) => Math.abs(v ?? 1) < 1e-6), `weapon set 2 row: ${JSON.stringify(ws2Row)}`);
    assert(attr.node === ATTRIBUTE_NODE && attr.value === 'str' && attr.yours === 'dex' && attr.points === 0 &&
      JSON.stringify(attr.apply) === `{"attributes":[{"node":${ATTRIBUTE_NODE},"attribute":"str"}]}`, `attribute row: ${JSON.stringify(attr)}`);
    assert(config.value === true && config.yours === false, `config row: ${JSON.stringify(config)}`);
    assert(!r.tree.some((x) => x.kind === 'mastery'), 'no masteries on PoE2');
    for (const cat of ['gear', 'tree', 'gems', 'settings'] as const) checkOrder(r[cat], cat);

    // Parity with evaluate_changes.
    const textOf = async (row: Row): Promise<string> =>
      ((await listSamples(engine, store, { sample: SAMPLE, build: row.best!.from!.build, slot: row.best!.from!.slot })) as { item: { itemText: string } }).item.itemText;
    const charmActivated = /is not active in your build; measured with it turned on/.test(charm.note ?? '');
    const ev = await run(async (s) =>
      evaluateChanges(s, {
        variants: [
          { label: 'ring', items: [{ slot: ring.slot!, itemText: await textOf(ring) }] },
          { label: 'charm', items: [{ slot: charm.slot!, itemText: await textOf(charm) }], ...(charmActivated ? { flasks: [{ slot: charm.slot!, active: true }] } : {}) },
          { label: 'jewel', items: [{ slot: jewel.slot!, itemText: await textOf(jewel) }] },
          { label: 'support', ...support.apply },
          { label: 'clean', ...clean.apply },
          { label: 'ws', ...wsRow.apply },
          { label: 'ws2', ...ws2Row.apply },
          { label: 'attr', ...attr.apply },
          { label: 'config', ...config.apply },
        ],
        stats: STATS,
      }),
    );
    for (const [label, row, delta] of [['ring', ring, ring.best!.delta], ['charm', charm, charm.best!.delta], ['jewel', jewel, jewel.best!.delta], ['support', support, support.delta],
      ['clean', clean, clean.delta], ['ws', wsRow, wsRow.delta], ['ws2', ws2Row, ws2Row.delta], ['attr', attr, attr.delta], ['config', config, config.delta]] as const) {
      const er = ev.results.find((x) => x.label === label)!;
      assert(er.error === undefined, `${label}: evaluate_changes refused: ${er.error}`);
      assert(er.delta!.CombinedDPS === delta && er.delta!.CombinedDPS === row.delta, `${label}: gap delta ${delta} / ${row.delta} vs evaluate_changes ${er.delta!.CombinedDPS}`);
      assert(er.delta!.TotalEHP === row.deltas!.TotalEHP && er.delta!.Life === row.deltas!.Life, `${label}: deltas ${JSON.stringify(row.deltas)} vs ${JSON.stringify(er.delta)}`);
    }
    assert((await liveState()) === stateA, 'evaluate_changes changed the build');

    // A body armour taking only Emerald jewels: the Ruby jewel goes in a free allocated tree socket instead.
    const restricted = await run(async (s) => {
      await s.applyChanges({ items: [{ slot: 'Body Armour', itemText: EMERALD_BODY }], allocate: [TREE_SOCKET] });
      try {
        const out = (await communityGapReport(engine, store, s, { sample: SAMPLE, categories: ['gear'] })) as unknown as Report;
        const row = find(out.gear, 'jewel', 'Ruby');
        const evr = row.measured ? await evaluateChanges(s, { variants: [{ items: [{ slot: row.slot!, itemText: await textOf(row) }] }], stats: STATS }) : null;
        return { row, evr };
      } finally {
        await s.undoLastChange();
      }
    });
    assert(restricted.row.measured && restricted.row.slot === `Jewel ${TREE_SOCKET}`, `restricted gear sockets: ${JSON.stringify(restricted.row)}`);
    assert(restricted.evr?.results[0].error === undefined && restricted.evr.results[0].delta!.CombinedDPS === restricted.row.best!.delta,
      `restricted parity: ${JSON.stringify([restricted.row, restricted.evr?.results[0]])}`);

    // apply variants: the same delta committed, then undone.
    for (const row of [support, clean, wsRow, attr, config]) {
      const after = await run(async (s) => {
        await s.applyChanges(row.apply as never);
        const cdps = (await s.getStats()).CombinedDPS as number;
        const nodes = (await snapshotOf(s)).tree.nodes;
        await s.undoLastChange();
        return { cdps, nodes };
      });
      // r.base is rounded to 2 decimals: the applied delta agrees within that rounding.
      const d = after.cdps - r.base.CombinedDPS;
      assert(Math.abs(d - row.delta!) <= 0.011, `${row.name}: applied delta ${d} vs reported ${row.delta}`);
      if (row === wsRow) assert(after.nodes.some((n) => n.name === ws1Notable && n.weaponSet === 1), 'the weapon-set notable is applied in weapon set 1');
      if (row === attr) assert(after.nodes.some((n) => n.id === ATTRIBUTE_NODE && n.attribute === 'str'), 'the attribute switch is applied');
    }
    assert(sortedNodes(await liveState()) === sortedNodes(stateA), 'apply + undo did not restore the build');
    log('PASS');

    log('Test 4: the charm limit');
    // Two charms active of two charm slots: the Ruby Charm fits in Charm 1 / 2 (replacing), not in Charm 3.
    const limitRow = await run(async (s) => {
      await s.applyChanges({ items: [{ slot: 'Charm 2', itemText: SAPPHIRE_CHARM }], flasks: [{ slot: 'Charm 2', active: true }] });
      const out = (await communityGapReport(engine, store, s, { sample: SAMPLE, categories: ['gear'] })) as unknown as Report;
      await s.undoLastChange();
      return find(out.gear, 'charm', 'Ruby Charm');
    });
    assert(limitRow.measured && /^Charm [12]$/.test(limitRow.slot ?? '') && /Not measured in Charm 3: After this change 3 charms are active but the build has 2 charm slots/.test(limitRow.note ?? ''),
      `charm limit row: ${JSON.stringify(limitRow)}`);
    assert(!/Charm [4-6]/.test(limitRow.note ?? ''), `charm slots the build does not have are not mentioned: ${limitRow.note}`);
    // Over the limit already: refused before anything is read.
    const files = readdirSync(store.dir).map((f) => readFileSync(path.join(store.dir, f), 'utf8'));
    await run(async (s) => {
      await s.applyChanges({ items: [{ slot: 'Charm 2', itemText: SAPPHIRE_CHARM }, { slot: 'Charm 3', itemText: SAPPHIRE_CHARM }],
        flasks: [{ slot: 'Charm 2', active: true }, { slot: 'Charm 3', active: true }] });
      const before = await s.exportXML();
      await expectUserError(communityGapReport(engine, store, s, { sample: SAMPLE }),
        /^community_gap_report cannot run on this build: 3 charms are active but the build has 2 charm slots .*set_flask_active/, 'over the charm limit');
      assert((await s.exportXML()) === before, 'the refusal changed the build');
      await s.undoLastChange();
    });
    assert(JSON.stringify(readdirSync(store.dir).map((f) => readFileSync(path.join(store.dir, f), 'utf8'))) === JSON.stringify(files), 'the refusal wrote a sample file');
    assert(sortedNodes(await liveState()) === sortedNodes(stateA), 'the charm-limit tests did not restore the build');
    log('PASS');

    log('Test 5: budget');
    const r5 = await report({ categories: ['tree', 'settings', 'gems'] }, { maxVariants: 3 });
    const all5 = [...r5.tree, ...r5.settings, ...r5.gems];
    assert(all5.some((x) => x.note === 'not measured: budget') && all5.some((x) => x.measured), `budget rows: ${JSON.stringify(all5.map((x) => [x.name, x.measured, x.note]))}`);
    for (const cat of ['tree', 'settings', 'gems'] as const) checkOrder(r5[cat], `budget ${cat}`);
    assert(r5.notes.some((n) => /not measured: at most 3 what-ifs/.test(n)), `budget note: ${JSON.stringify(r5.notes)}`);
    log('PASS');

    const numeric = await run(async (s) => /<ItemSet [^>]*weaponSet="/.test(await s.exportXML()));
    if (numeric) {
      log('Compare and measure active weapon sets 2 and 3');
      const sample = 'Weapon sets';
      const { source, third, second } = await run(async (s) => {
        const { latestTreeVersion } = await s.getBuildInfo();
        assert(latestTreeVersion, 'latest tree');
        const latest = (await s.exportXML()).replace(/treeVersion="[^"]+"/g, `treeVersion="${latestTreeVersion}"`);
        // Supply a valid bow in each set before PoB checks the skill requirements.
        const bows = latest.replace(/<Slot [^>]*\/>/g, (tag) =>
          /name="Weapon 1 (?:Swap|Set 3)"/.test(tag) ? tag.replace('itemId="0"', 'itemId="1"') : tag);
        await s.loadBuild(bows.replaceAll('weaponSet="1"', 'weaponSet="3"'));
        await s.allocateNodes(['Clean Shot'], [], { weaponSet: 3 });
        const third = await snapshotOf(s);
        const source = await s.exportBuild('code');
        await s.loadBuild(bows.replaceAll('weaponSet="1"', 'weaponSet="2"'));
        await s.swapItemWithDiff('Weapon 1 Swap', RUNE_BOW.replace('Recurve Bow', 'Crude Bow'));
        return { source, third, second: await snapshotOf(s) };
      });
      const cmp = diffBuilds(second, third, 'poe2') as {
        meta: { a: { weaponSet: number }; b: { weaponSet: number } };
        tree: { weaponSetNodes: { b: Record<string, number> }; points: { a: number; b: number } };
      };
      assert(cmp.meta.a.weaponSet === 2 && cmp.meta.b.weaponSet === 3 && cmp.tree.weaponSetNodes.b['3'] === 2 &&
        cmp.tree.points.a === cmp.tree.points.b, 'set 3 counted without double charging shared points');
      await run(() => addSampleBuilds(engine, store, { sample, builds: [{ source }] }));
      const gap = await report({ sample, categories: ['gear', 'tree'] });
      const bow = find(gap.gear, 'item', 'Recurve Bow');
      assert(bow.measured && bow.slot === 'Weapon 1 Swap' && bow.best?.from?.slot === 'Weapon 1 Set 3' &&
        (bow.delta ?? 0) !== 0, `set 3 sample bow in set 2: ${JSON.stringify(bow)}`);
      const locked = find(gap.tree, 'notable', 'Clean Shot');
      assert(!locked.measured && locked.weaponSet === 3 && /unavailable/.test(locked.note ?? ''), `locked gap: ${JSON.stringify(locked)}`);
      await run(async (s) => {
        await s.loadBuild(source);
        await s.deallocateNodes([22795]);
        await s.swapItemWithDiff('Weapon 1 Set 3', RUNE_BOW.replace('Recurve Bow', 'Crude Bow'));
      });
      const active = await report({ sample, categories: ['gear', 'tree'] });
      const clean = find(active.tree, 'notable', 'Clean Shot');
      assert(clean.measured && clean.apply?.weaponSet === 3 && (clean.delta ?? 0) > 0, `active gap: ${JSON.stringify(clean)}`);
      assert(find(active.gear, 'item', 'Recurve Bow').slot === 'Weapon 1 Set 3', 'active set 3 gear gap');
      log('PASS');
    }
  } finally {
    await engine.shutdown();
  }

  await test6Mcp();
  log('All PoE2 compare / community tests passed');
}

async function test6Mcp(): Promise<void> {
  log('Test 6: end to end over MCP with game: poe2');
  assert(TOOL_GAMES.compare_builds === 'both' && TOOL_GAMES.community_gap_report === 'both', 'both tools are tagged both');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'poe2-community-test', version: '0.0.0' });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
    const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: res.content[0].text, isError: res.isError === true };
  };
  try {
    const { tools } = await client.listTools();
    for (const name of ['compare_builds', 'community_gap_report']) {
      const tool = tools.find((t) => t.name === name);
      assert(tool?.description?.startsWith('[PoE1+PoE2] '), `${name}: ${tool?.description?.slice(0, 40)}`);
    }
    const loaded = await call('load_build', { source: fixtureXml, game: 'poe2' });
    assert(!loaded.isError, `load_build: ${loaded.text}`);
    const lowerLevel = fixtureXml.replace('level="70"', 'level="69"');
    assert(lowerLevel !== fixtureXml, 'level edit of the fixture');
    const changed = lowerLevel.replace('</ConfigSet>',
      '<Input name="questAct 4Halls Of The DeadNgamahu&#39;s Test" string="+5% to Fire Resistance"/></ConfigSet>');
    const cmp = await call('compare_builds', { source: changed, game: 'poe2' });
    assert(!cmp.isError && !cmp.text.includes('\n'), `compare_builds: ${cmp.text.slice(0, 300)}`);
    const cmpOut = JSON.parse(cmp.text) as {
      meta: { a: { level: number }; b: { level: number } }; tree: { weaponSetNodes?: unknown }; stats: { FireResist?: { delta: number } };
    };
    // On a PoB that keeps campaign rewards on the tree the saved option is ignored (this tree has no reward nodes).
    assert(cmpOut.stats.FireResist?.delta === (campaignRewardsOnTree(env) ? undefined : 5), 'the other build has the encoded quest choice');
    assert(cmpOut.meta.a.level === 70 && cmpOut.meta.b.level === 69 && cmpOut.tree.weaponSetNodes !== undefined, `compare_builds over MCP: ${cmp.text.slice(0, 300)}`);
    const add = await call('add_sample_builds', { sample: 'MCP PoE2', builds: [{ source: fixtureXml }, { source: changed }] });
    assert(!add.isError && JSON.parse(add.text).game === 'poe2', `add_sample_builds: ${add.text.slice(0, 300)}`);
    const gaps = await call('community_gap_report', { sample: 'MCP PoE2', game: 'poe2', categories: ['tree', 'settings'] });
    assert(!gaps.isError && !gaps.text.includes('\n'), `community_gap_report: ${gaps.text.slice(0, 300)}`);
    const gapOut = JSON.parse(gaps.text) as { sample: { size: number }; tree: unknown[]; settings: unknown[] };
    assert(gapOut.sample.size === 2 && Array.isArray(gapOut.tree) && Array.isArray(gapOut.settings), `gap report over MCP: ${gaps.text.slice(0, 300)}`);
  } finally {
    await client.close();
  }
  log('PASS');
}

main().catch((e) => {
  console.error('FAILED:', e);
  process.exit(1);
});
