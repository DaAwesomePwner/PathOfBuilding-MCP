// compare_builds (src/compare-builds.ts, lua/compare-entry.lua): the loaded
// build against another build, which PoB reads next to it in the same engine.
//
//   0. Output bounds (no engine): long names and mod lines are clipped, long
//      gem lists capped with `...More` counts, mastery changes with a count.
//   0b. Active gems (no engine): groups paired by a shared active skill whose
//      other active gems differ (Fireball + Flame Wall vs Fireball +
//      Frostblink, same supports) are a changed group with `activesAdded` /
//      `activesRemoved`, not a same group.
//   0c. The comparison-only fields (no engine): normalizeSnapshot keeps them
//      and turns empty Lua tables into lists; small nodes with the same name
//      and stats, and with the same change, are one row with count and ids,
//      long lists capped with `...More`; socket group settings; Affinity tags;
//      the item text budget (nothing cut, slots listed in itemTextOmitted).
//   1. B = the fixture with a 2-point notable allocated, a ring swapped, a
//      support gem replaced (apply_changes) and a config option set, exported
//      as a build code and undone. The comparison reports exactly those
//      changes; B's stats are the numbers the live engine showed while B was
//      applied, A's the live build's. `calcs` has the factors that changed.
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
//   9. A flask slot turned on in one build only.
//  10. Mod lines carry the value PoB counts (range roll, catalyst, corruption),
//      as often as it counts them, with their prefixes and {disabled}; two
//      rolls of one unique differ with both values, equal ones are the same.
//  11. compareSnapshot without `comparison`, and with `gapContext`, has none of
//      the comparison's fields (`calcs` among them) and keeps the unrolled
//      lines.
//  12. `includeItemText`: the texts give the same items in swap_item and
//      evaluate_changes; `applySlot` is the slot evaluate_changes takes.
//  13. Socket group settings (Full DPS, selected active skill) are changed groups;
//      a one-sided group names its selected skill when it has a choice.
//  14. Node stats: one side only, nodes whose stats differ between trees, and
//      masteries with a runegraft.
//  15. The fixture against a build that shares nothing with it stays under
//      30,000 characters; `calcs` says that the main skills differ.
import { mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { type BuildSnapshot, compareBuilds, COMPARE_STAT_KEYS, diffBuilds, ITEM_TEXT_BUDGET, KEY_STATS, MAX_CALCS_CHARS, normalizeSnapshot, type RawSnapshot, type SnapshotGroup, type SnapshotItem, type SnapshotNode } from '../src/compare-builds.js';
import { BuildSession } from '../src/build-session.js';
import { EngineManager } from '../src/engine-manager.js';
import { evaluateChanges } from '../src/evaluate-changes.js';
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
  calcs: Record<string, never>;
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

function testComparisonFields(): void {
  log('Test 0c: comparison-only fields');
  const same = (got: unknown, want: unknown, label: string): void =>
    assert(isDeepStrictEqual(got, want), `${label}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  const side = (part: { nodes?: SnapshotNode[]; items?: SnapshotItem[]; groups?: SnapshotGroup[] }): BuildSnapshot => ({
    info: { class: 'Witch', mainSkill: 'Vortex' }, stats: {},
    tree: { points: 0, ascendancyPoints: 0, nodes: part.nodes ?? [] }, items: part.items ?? [], groups: part.groups ?? [], config: {},
  });
  type Diff = { tree: Record<string, never>; items: Record<string, never>; gems: Record<string, never> };
  const diff = (a: Parameters<typeof side>[0], b: Parameters<typeof side>[0], itemText = false): Diff => diffBuilds(side(a), side(b), 'poe1', { itemText }) as Diff;

  const empty = {} as never;
  const raw = {
    info: { class: 'Witch' }, stats: [], config: [],
    tree: { points: 1, ascendancyPoints: 0, nodes: [{ id: 1, stats: empty }, { id: 2, stats: ['x'] }, { id: 3 }] },
    items: [{ slot: 'Helmet', mods: empty, runes: empty, affinityTags: empty }, { slot: 'Gloves', mods: ['m'], affinityTags: ['fire'], text: 'T' }],
    groups: [{ enabled: true, gems: empty, includeInFullDPS: true, mainActiveSkill: 'Vortex', set1: true, set2: false, set3: true }],
    calcs: { skill: { id: 'Vortex', name: 'Vortex' }, enemy: { curses: empty }, buffs: { names: empty }, debuffs: { names: ['Chill'] } },
  } as unknown as RawSnapshot;
  const norm = normalizeSnapshot(raw);
  same(norm.tree.nodes, [{ id: 1, stats: [] }, { id: 2, stats: ['x'] }, { id: 3 }], 'normalized nodes');
  same(norm.items, [{ slot: 'Helmet', mods: [], runes: [], affinityTags: [] }, { slot: 'Gloves', mods: ['m'], affinityTags: ['fire'], text: 'T' }], 'normalized items');
  same(norm.groups, [{ enabled: true, gems: [], includeInFullDPS: true, mainActiveSkill: 'Vortex', set1: true, set2: false, set3: true }], 'normalized groups');
  same(norm.calcs, { skill: { id: 'Vortex', name: 'Vortex' }, enemy: { curses: [] }, buffs: { names: [] }, debuffs: { names: ['Chill'] } }, 'normalized calcs');
  assert(!('calcs' in normalizeSnapshot({ ...raw, calcs: undefined })) && !('calcs' in diffBuilds(side({}), side({}))), 'calcs without a block');

  const small = (id: number, name: string, stats: string[]): SnapshotNode => ({ id, name, type: 'Normal', stats });
  const tree = diff(
    { nodes: [small(1, 'Str', ['+10 Str']), small(2, 'Str', ['+10 Str']), small(3, 'Dex', ['+10 Dex']), small(7, 'Same', ['s']), { id: 8, name: 'Key', type: 'Keystone', stats: ['old'] },
      { id: 9, name: 'Mast', type: 'Mastery', effect: 'e' }] },
    { nodes: [small(1, 'Int', ['+10 Int']), small(2, 'Int', ['+10 Int']), small(7, 'Same', ['s']), { id: 8, name: 'Key', type: 'Keystone', stats: ['new', 'line'] },
      ...Array.from({ length: 40 }, (_, i) => small(100 + i, 'Life', ['4% Life'])), ...Array.from({ length: 40 }, (_, i) => small(200 + i, `N${i}`, ['x'.repeat(500)])),
      { id: 300, name: 'Big', type: 'Notable', stats: Array.from({ length: 12 }, (_, i) => `line ${i}`) }] },
  ).tree as unknown as {
    onlyA: { normal: number; normalNodes: unknown[]; masteries: unknown[] };
    onlyB: { normal: number; normalNodes: Array<{ name: string; stats: string[]; count: number; ids: number[] }>; normalNodesMore: number; notables: Array<{ stats: string[]; statsMore: number }> };
    statChanges: unknown[];
  };
  same(tree.statChanges, [{ id: 8, name: 'Key', a: ['old'], b: ['new', 'line'] }, { name: 'Str', nameB: 'Int', a: ['+10 Str'], b: ['+10 Int'], count: 2, ids: [1, 2] }], 'statChanges');
  same(tree.onlyA, { masteries: [{ id: 9, name: 'Mast', effect: 'e' }], normal: 1, normalNodes: [{ name: 'Dex', stats: ['+10 Dex'], count: 1, ids: [3] }] }, 'onlyA');
  const life = tree.onlyB.normalNodes[0];
  assert(tree.onlyB.normal === 80 && life.name === 'Life' && life.count === 40 && life.ids.length === 30 && life.ids[0] === 100, `grouped small nodes: ${JSON.stringify(life)}`);
  assert(tree.onlyB.normalNodes.length + tree.onlyB.normalNodesMore === 41 && tree.onlyB.normalNodesMore > 0 && tree.onlyB.normalNodes[1].stats[0].length === 160, 'small nodes capped and clipped');
  assert(tree.onlyB.notables[0].stats.length === 8 && tree.onlyB.notables[0].statsMore === 4, `stat lines capped: ${JSON.stringify(tree.onlyB.notables)}`);

  const group = (extra: Partial<SnapshotGroup>, name = 'Vortex'): SnapshotGroup =>
    ({ enabled: true, gems: [{ name, level: 20, quality: 0, enabled: true, support: false }], includeInFullDPS: false, mainActiveSkill: name, set1: true, set2: true, ...extra });
  const gems = diff({ groups: [group({}), group({}, 'Orb'), group({}, 'Only')] }, { groups: [group({ includeInFullDPS: true, mainActiveSkill: 'Vaal Vortex', set2: false, set3: true }), group({}, 'Orb')] }).gems as unknown as
    { sameGroups: number; changed: unknown[]; onlyA: unknown[] };
  same(gems.changed, [{ skills: 'Vortex', includeInFullDPS: { a: false, b: true }, mainActiveSkill: { a: 'Vortex', b: 'Vaal Vortex' }, set2: { a: true, b: false } }], 'group settings');
  assert(gems.sameGroups === 1, `sameGroups ${gems.sameGroups}`);
  same(gems.onlyA, [{ skills: 'Only', supports: [] }], 'a one-sided group');

  const item = (slot: string, extra: Partial<SnapshotItem> = {}): SnapshotItem => ({ slot, name: 'Thing', base: 'Base', mods: ['m'], ...extra });
  same((diff({ items: [item('Ring 1', { affinityTags: ['cold', 'fire'] }), item('Ring 2', { affinityTags: ['life'] })] }, { items: [item('Ring 1', { affinityTags: ['fire'] }), item('Ring 2', { affinityTags: ['life'] })] }).items as unknown as
    { changed: unknown[]; same: string[] }), { same: ['Ring 2'], changed: [{ slot: 'Ring 1', item: 'Thing (Base)', affinityTags: { a: ['cold', 'fire'], b: ['fire'] } }], onlyA: [], onlyB: [] }, 'Affinity tags');

  // Budget: b of Helmet does not fit whole, smaller ones after it still do; equal slots get no text.
  const text = (n: number, c: string): string => c.repeat(n);
  const items = diff(
    { items: [item('Helmet', { text: text(ITEM_TEXT_BUDGET - 100, 'a') }), item('Boots', { text: 'same' }), item('Tree jewel 77', { text: text(60, 'j') })] },
    { items: [item('Helmet', { mods: ['n'], text: text(101, 'b') }), item('Boots', { text: 'same' }), item('Gloves', { text: text(41, 'g') }), item('Belt', { text: text(40, 'c') })] }, true,
  ).items as unknown as { same: string[]; changed: Array<{ slot: string; itemText?: Record<string, string> }>; onlyA: Array<Record<string, unknown>>; onlyB: Array<Record<string, unknown>>; itemTextOmitted: string[] };
  same(items.itemTextOmitted, ['Helmet', 'Gloves'], 'itemTextOmitted');
  same(items.changed[0].itemText, { a: text(ITEM_TEXT_BUDGET - 100, 'a') }, 'changed item text');
  same(items.onlyA, [{ slot: 'Tree jewel 77', applySlot: 'Jewel 77', item: 'Thing (Base)', itemText: text(60, 'j') }], 'one-sided item text');
  // Rows past the list cap: their slots are named, the caps stay.
  const slots = [...Array.from({ length: 12 }, (_, i) => `Gear ${i}`), ...Array.from({ length: 5 }, (_, i) => `Flask ${i + 1}`), ...Array.from({ length: 14 }, (_, i) => `Tree jewel ${100 + i}`)];
  const many = slots.map((slot) => item(slot, { text: 'Rarity: NORMAL\nRuby' }));
  type Capped = { onlyA: Array<{ slot: string; itemText?: string }>; onlyB: unknown[]; changed: Array<{ slot: string; itemText?: object }>; more: number; itemTextOmitted?: string[] };
  const cutSide = diff({ items: many }, {}, true).items as unknown as Capped;
  assert(cutSide.onlyA.length === 30 && cutSide.onlyA.every((r) => r.itemText === 'Rarity: NORMAL\nRuby') && cutSide.more === 1, `capped rows: ${cutSide.onlyA.length}, more ${cutSide.more}`);
  same(cutSide.itemTextOmitted, ['Tree jewel 113'], 'itemTextOmitted of a cut row');
  const cutChanged = diff({ items: many }, { items: many.map((i) => ({ ...i, mods: ['n'] })) }, true).items as unknown as Capped;
  assert(cutChanged.changed.length === 30, 'capped changed rows');
  same(cutChanged.itemTextOmitted, ['Tree jewel 113'], 'itemTextOmitted of a cut changed row');
  assert(!('itemTextOmitted' in diff({ items: many }, {}).items), 'itemTextOmitted without item texts');
  same(items.onlyB, [{ slot: 'Gloves', item: 'Thing (Base)' }, { slot: 'Belt', item: 'Thing (Base)', itemText: text(40, 'c') }], 'one-sided item text, b');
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
  testComparisonFields();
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
  const compare = (args: { source: string; against?: string; includeItemText?: boolean }, on = engine): Promise<Comparison> =>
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

    const why = cmp.calcs as unknown as { a: { skill: { name: string } }; b: { skill: { name: string } }; note?: string; damage: { dot: { dps: { a: number; b: number }; types: { Cold: Record<string, { a: number; b: number }> } } } };
    const cold = why.damage.dot.types.Cold;
    assert(why.a.skill.name === 'Vortex' && why.b.skill.name === 'Vortex' && why.note === undefined && cold.result.b !== cold.result.a && (cold.moreMult || cold.incPct || cold.dotMulti) && !('base' in cold) &&
      Math.abs(why.damage.dot.dps.b / Number(cmp.stats.TotalDot?.b ?? why.damage.dot.dps.b) - 1) < 0.001 && JSON.stringify(why).length <= MAX_CALCS_CHARS, `calcs: ${JSON.stringify(why)}`);
    log(`  calcs: ${JSON.stringify(why).length} characters, cold damage over time ${JSON.stringify(cold)}`);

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
    const all: Record<string, string> = { ...variants(fixtureXml, itemSetsXml, masteriesXml), liveBuild: liveExport,
      runegraft: masteriesXml.replaceAll('<Overrides>', '<Overrides><Override nodeId="12382" dn="Runegraft of Bellows"/>') };
    const refusedByBoth: string[] = [];
    const withCalcs: string[] = [];
    const gemsOf: Record<string, string> = {};
    for (const [name, xml] of Object.entries(all)) {
      const [real, read] = await Promise.allSettled([
        reference.loadBuildXML(xml, name).then(() => reference.send({ cmd: 'compareSnapshot', stats: statKeys, comparison: true, itemText: true })),
        live.send({ cmd: 'compareBuild', xml, label: 'source', stats: statKeys, comparison: true, itemText: true }),
      ]);
      assert(real.status === read.status, `${name}: a real load is ${real.status}, compareBuild ${JSON.stringify(read).slice(0, 300)} ${String((read as PromiseRejectedResult).reason)}`);
      if (real.status === 'rejected' || read.status === 'rejected') {
        assert((read as PromiseRejectedResult).reason instanceof UserError, `${name}: ${String((read as PromiseRejectedResult).reason)}`);
        refusedByBoth.push(name);
      } else {
        const diff = differences(real.value, read.value);
        assert(diff.length === 0, `${name}: a real load | compareBuild\n  ${diff.join('\n  ')}`);
        if ((read.value as { calcs?: { skill?: unknown } }).calcs?.skill) withCalcs.push(name);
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
    assert(withCalcs.length >= 20, `calcs read for ${withCalcs.join()} only`);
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
    assert(JSON.stringify(unsocketed.items.onlyA) === JSON.stringify([{ slot: `Tree jewel ${TREE_SOCKET}`, applySlot: `Jewel ${TREE_SOCKET}`, item: 'Cataclysm Stone (Cobalt Jewel)' }]),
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

    /** The build with `itemText` in `slot`, as a code; the loaded build is as before. */
    const withItem = (slot: string, itemText: string): Promise<string> => run(async (s) => {
      await s.swapItemWithDiff(slot, itemText);
      const code = await s.exportBuild('code');
      await s.undoLastChange();
      return code;
    });

    log('Test 10: rolled mod lines');
    const berek = (cold: number, life: number): string => ['Rarity: UNIQUE', "Berek's Grip", 'Two-Stone Ring', 'Implicits: 1',
      '{tags:resistance}{range:0.5}+(12-16)% to Cold and Lightning Resistances', `{tags:cold_damage}{range:${cold}}(25-30)% increased Cold Damage`,
      `{tags:resource}{range:${life}}+(30-50) to maximum Life`, 'Adds 1 to 50 Lightning Damage to Spells and Attacks'].join('\n');
    const [low, high, lowAgain] = [await withItem('Ring 1', berek(0, 0.5)), await withItem('Ring 1', berek(1, 0.5)), await withItem('Ring 1', berek(0.01, 0.5))];
    const rolls = await compare({ against: low, source: high });
    assert(JSON.stringify(rolls.items.changed) === JSON.stringify([{ slot: 'Ring 1', item: "Berek's Grip (Two-Stone Ring)",
      modsOnlyA: ['25% increased Cold Damage'], modsOnlyB: ['30% increased Cold Damage'] }]), `two rolls: ${JSON.stringify(rolls.items.changed)}`);
    const equal = await compare({ against: low, source: lowAgain });
    assert(equal.items.changed.length === 0 && equal.items.same.includes('Ring 1'), `equal rolls: ${JSON.stringify(equal.items)}`);
    // Catalyst (x1.2 on life), corruption, a line switched off, a crafted and a fractured one, and a variant selected twice.
    const special = ['Rarity: RARE', 'Rolled Loop', 'Ruby Ring', 'Catalyst: Fertile', 'CatalystQuality: 20',
      'Variant: One', 'Variant: Two', 'Selected Variant: 1', 'Has Alt Variant: true', 'Selected Alt Variant: 1', 'Allow Duplicate Variants: true', 'Implicits: 1',
      '{range:0.5}+(20-30)% to Fire Resistance', '{tags:life}{range:0.2}+(30-50) to maximum Life', '{corruptedRange:1.2}{range:0}+(20-30) to Strength',
      '{variant:1}{range:1}+(5-7) to Intelligence', '{variant:2}+99 to Intelligence', '{disabled}+11 to Dexterity', '{crafted}{range:0.5}+(10-20) to Dexterity', '{fractured}+12 to Strength'].join('\n');
    const WANT_MODS = ['{implicit}+25% to Fire Resistance', '+40 to maximum Life', '+24 to Strength', '+7 to Intelligence', '+7 to Intelligence', '{disabled}+11 to Dexterity',
      '{crafted}+15 to Dexterity', '{fractured}+12 to Strength'];
    const NEW_KEYS = ['stats', 'affinityTags', 'text', 'includeInFullDPS', 'mainActiveSkill', 'activeSkillCount', 'set1', 'set2', 'set3', 'calcs'];
    const [compared, plain, gap] = await run(async (s) => {
      await s.swapItemWithDiff('Ring 1', special);
      const snaps = [await s.compareSnapshot<RawSnapshot>(['Life'], { comparison: true }), await s.compareSnapshot<RawSnapshot>(['Life']), await s.compareSnapshot<RawSnapshot>(['Life'], { gapContext: true })];
      await s.undoLastChange();
      return snaps;
    });
    const ringMods = (snap: RawSnapshot): string[] => snap.items.find((i) => i.slot === 'Ring 1')!.mods;
    assert(isDeepStrictEqual(ringMods(compared), WANT_MODS), `rolled lines: ${JSON.stringify(ringMods(compared))}`);
    log('PASS');

    log('Test 11: other snapshots have none of the comparison\'s fields');
    for (const [label, snap] of [['no option', plain], ['gapContext', gap]] as const) {
      const rows = [...snap.tree.nodes, ...snap.items, ...snap.groups] as object[];
      const added = rows.flatMap((r) => NEW_KEYS.filter((k) => k in r));
      assert(added.length === 0, `${label}: ${added.join()}`);
      assert(isDeepStrictEqual(ringMods(snap), ['{implicit}+(20-30)% to Fire Resistance', '+(30-50) to maximum Life', '+(20-30) to Strength', '+(5-7) to Intelligence',
        '+11 to Dexterity', '{crafted}+(10-20) to Dexterity', '{fractured}+12 to Strength']), `${label}: ${JSON.stringify(ringMods(snap))}`);
    }
    assert(JSON.stringify(Object.keys(plain).sort()) === '["config","groups","info","items","ok","stats","tree"]', `keys: ${Object.keys(plain).join()}`);
    // What the option adds and nothing else: without it (and with the lines unrolled) both are the same.
    const reduced = JSON.parse(JSON.stringify(compared), (k, v: unknown) => (NEW_KEYS.includes(k) && k !== 'stats' ? undefined : v)) as RawSnapshot;
    reduced.tree.nodes.forEach((n) => delete n.stats);
    for (const i of reduced.items) i.mods = plain.items.find((x) => x.slot === i.slot)!.mods;
    assert(isDeepStrictEqual(reduced, plain), `the option changes other fields: ${differences(reduced, plain).join('; ')}`);
    log('PASS');

    log('Test 12: item texts and applySlot');
    type TextRow = { slot: string; applySlot?: string; itemText?: string | { a: string; b: string } };
    const textsOf = (c: Comparison): TextRow[] => c.items.changed as unknown as TextRow[];
    assert(textsOf(swapped).every((r) => r.itemText === undefined) && !('itemTextOmitted' in swapped.items), 'item text without includeItemText');
    const codeSpecial = await withItem('Ring 1', special);
    for (const [slot, applyTo, code] of [['Ring 1', 'Ring 1', codeSpecial], [`Tree jewel ${TREE_SOCKET}`, `Jewel ${TREE_SOCKET}`, codeJewel]] as const) {
      const withText = await compare({ source: code, includeItemText: true });
      const [row] = textsOf(withText);
      assert(withText.items.changed.length === 1 && row.slot === slot && (row.applySlot ?? row.slot) === applyTo && ('applySlot' in row) === (slot !== applyTo), `row: ${JSON.stringify(row)}`);
      const texts = row.itemText as { a: string; b: string };
      assert(/^Rarity: /.test(texts.a) && /^Rarity: /.test(texts.b) && !('itemTextOmitted' in withText.items), `texts: ${JSON.stringify(texts)}`);
      const evaluated = await run((s) => evaluateChanges(s, { variants: [{ items: [{ slot: applyTo, itemText: texts.b }] }], stats: ['CombinedDPS', 'Life', 'TotalEHP'] }));
      const row0 = evaluated.results[0] as unknown as { error?: string; delta: Record<string, number> };
      assert(!row0.error, `${slot}: ${row0.error}`);
      for (const key of ['CombinedDPS', 'Life', 'TotalEHP']) {
        const delta = Number(withText.stats[key].b) - Number(withText.stats[key].a);
        assert(Math.abs(row0.delta[key] - delta) <= Math.max(0.01, Math.abs(delta) * 1e-3), `${slot} ${key}: evaluate_changes ${JSON.stringify(row0)}, compare_builds ${JSON.stringify(withText.stats[key])}`);
      }
      const again = await compare({ source: await withItem(applyTo, texts.b), against: code });
      assert(again.items.changed.length === 0 && again.items.same.includes(slot), `${slot}: swap_item gives another item: ${JSON.stringify(again.items.changed)}`);
    }
    const oneSided = await compare({ source: codeNoSocket, includeItemText: true });
    assert(/^Rarity: RARE\nCataclysm Stone\n/.test(String((oneSided.items.onlyA[0] as TextRow).itemText)), `one-sided text: ${JSON.stringify(oneSided.items.onlyA)}`);
    log('PASS');

    log('Test 13: socket group settings');
    const exported = await run((s) => s.exportXML());
    const skills = exported.match(/<Skill [^>]*>/g)!;
    const setting = (i: number, name: string, value: string): string => exported.replace(skills[i], attr(skills[i], 'Skill', name, value));
    const fullDps = await compare({ source: setting(1, 'includeInFullDPS', 'true') });
    assert(JSON.stringify(fullDps.gems.changed) === JSON.stringify([{ skills: 'Cold Snap + Storm Brand', includeInFullDPS: { a: false, b: true } }]) && fullDps.gems.sameGroups === cmp.gems.sameGroups,
      `Full DPS: ${JSON.stringify(fullDps.gems)}`);
    const selected = await compare({ source: setting(1, 'mainActiveSkill', '2') });
    assert(JSON.stringify(selected.gems.changed) === JSON.stringify([{ skills: 'Cold Snap + Storm Brand', mainActiveSkill: { a: 'Storm Brand', b: 'Cold Snap' } }]), `active skill: ${JSON.stringify(selected.gems)}`);
    // One gem that grants two skills (Vaal Fireball, Fireball): a choice; a gem that grants one is none.
    const oneGem = (gem: string, more = ''): string => exported.replace('</SkillSet>', `<Skill enabled="true" mainActiveSkill="2"><Gem ${gem} level="20" quality="0" enabled="true"${more}/></Skill></SkillSet>`);
    const vaal = await compare({ source: oneGem('gemId="Metadata/Items/Gems/SkillGemVaalFireball" nameSpec="Vaal Fireball"', ' enableGlobal1="true" enableGlobal2="true"') });
    assert(JSON.stringify(vaal.gems.onlyB) === JSON.stringify([{ skills: 'Vaal Fireball', supports: [], mainActiveSkill: 'Fireball' }]), `one gem, two skills: ${JSON.stringify(vaal.gems.onlyB)}`);
    const single = await compare({ source: oneGem('gemId="Metadata/Items/Gems/SkillGemFireball" nameSpec="Fireball"') });
    assert(JSON.stringify(single.gems.onlyB) === JSON.stringify([{ skills: 'Fireball', supports: [] }]), `one gem, one skill: ${JSON.stringify(single.gems.onlyB)}`);
    log('PASS');

    log('Test 14: node stats');
    const listed = cmp.tree.onlyB.notables!.find((n) => n.id === target.id) as unknown as { stats: string[] };
    assert(listed.stats.length > 0 && cmp.tree.onlyB.normal === 1 && (cmp.tree.onlyB as { normalNodes?: Array<{ count: number; ids: number[]; stats: string[] }> }).normalNodes?.[0].stats.length,
      `stats of one-sided nodes: ${JSON.stringify(cmp.tree.onlyB)}`);
    assert(!('statChanges' in cmp.tree), 'statChanges on the same tree');
    const otherTree = (await compare({ source: masteriesXml })).tree as unknown as { statChanges: Array<{ id?: number; name: string; a: string[]; b: string[] }>; treeVersionNote?: string };
    const heart = otherTree.statChanges.find((c) => c.name === 'Heart of Ice');
    assert(heart?.id === 8833 && heart.a.includes('25% increased Cold Damage') && heart.b.includes('30% increased Cold Damage') && otherTree.treeVersionNote, `statChanges: ${JSON.stringify(otherTree.statChanges).slice(0, 600)}`);
    // A runegraft replaces a mastery's chosen effect: its stats are what counts, on one side or both.
    const graft = (dn: string): string => masteriesXml.replaceAll('<Overrides>', `<Overrides><Override nodeId="12382" dn="${dn}"/>`);
    const bellows = ['100% increased Warcry Speed if you have not Warcried Recently', 'Limited to 1 Runegraft of Bellows'];
    const blasphemy = ['30% chance to Curse non-Cursed Enemies with a random Hex on Hit', 'Limited to 1 Runegraft of Blasphemy'];
    type GraftTree = { statChanges?: unknown[]; masteryChanges?: unknown[]; onlyB: { masteries?: Array<{ id: number; effect?: string; stats?: string[] }> } };
    const grafts = async (against: string, source: string): Promise<GraftTree> => (await compare({ against, source })).tree as unknown as GraftTree;
    const both = await grafts(graft('Runegraft of Bellows'), graft('Runegraft of Blasphemy'));
    assert(isDeepStrictEqual(both.statChanges, [{ id: 12382, name: 'Runegraft of Bellows', nameB: 'Runegraft of Blasphemy', a: bellows, b: blasphemy }]) && !both.masteryChanges, `two runegrafts: ${JSON.stringify(both)}`);
    const oneGraft = await grafts(masteriesXml, graft('Runegraft of Blasphemy'));
    assert(isDeepStrictEqual(oneGraft.statChanges, [{ id: 12382, name: 'Life Mastery', nameB: 'Runegraft of Blasphemy', a: ['+50 to maximum Life'], b: blasphemy }]) && !oneGraft.masteryChanges, `one runegraft: ${JSON.stringify(oneGraft)}`);
    const listedMasteries = (await grafts(fixtureXml, graft('Runegraft of Bellows'))).onlyB.masteries!;
    const grafted = listedMasteries.find((m) => m.id === 12382)!;
    assert(isDeepStrictEqual(grafted.stats, bellows) && grafted.effect === undefined && listedMasteries.filter((m) => m !== grafted).every((m) => m.effect && !m.stats), `listed masteries: ${JSON.stringify(listedMasteries)}`);
    log('PASS');

    log('Test 15: size against a build that shares nothing');
    const maker = new BuildSession(reference);
    await maker.newBuild({ className: 'Marauder', ascendancy: 'Juggernaut', level: 95 });
    const far = ['Resolute Technique', 'Unwavering Stance', 'Iron Reflexes', 'Unflinching', 'Golem\'s Blood', 'Cloth and Chain', 'Barbarism', 'Devotion', 'Sanctity', 'Discipline and Training',
      'Bloodless', 'Butchery', 'Robust', 'Juggernaut', 'Hearty', 'Sentinel', 'Art of the Gladiator', 'Bravery', 'Golem Commander', 'Measured Fury', 'Unstoppable', 'Unbreakable'];
    for (const name of far) {
      const points = await maker.getPassiveTree();
      if (((points.summary as { totalPoints?: number }).totalPoints ?? 0) >= 115) break;
      await maker.allocateNodes([name]).catch((e: unknown) => assert(e instanceof UserError, String(e)));
    }
    const slots = ['Weapon 1', 'Weapon 2', 'Helmet', 'Body Armour', 'Gloves', 'Boots', 'Amulet', 'Ring 1', 'Ring 2', 'Belt', 'Flask 1', 'Flask 3', 'Flask 4', 'Flask 5'];
    const bases = ['Vaal Axe', '', 'Royal Burgonet', 'Glorious Plate', 'Titan Gauntlets', 'Titan Greaves', 'Onyx Amulet', 'Diamond Ring', 'Ruby Ring', 'Leather Belt', 'Divine Life Flask', 'Ruby Flask', 'Basalt Flask', 'Diamond Flask'];
    for (const [i, slot] of slots.entries()) {
      if (!bases[i]) continue;
      await maker.swapItemWithDiff(slot, [...(slot.startsWith('Flask') ? ['Rarity: MAGIC', bases[i]] : ['Rarity: RARE', `Far Thing ${i}`, bases[i]]), `+${80 + i} to maximum Life`, `+${30 + i}% to Fire Resistance`, `+${31 + i}% to Cold Resistance`,
        `+${32 + i}% to Lightning Resistance`, `+${40 + i} to Strength`, `Adds ${5 + i} to ${20 + i} Physical Damage to Attacks`].join('\n'));
    }
    for (const gems of [['Cyclone', 'Melee Physical Damage', 'Fortify', 'Brutality', 'Infused Channelling'], ['Leap Slam', 'Faster Attacks', 'Momentum'], ['Determination', 'Enlighten'], ['Pride'],
      ['Molten Shell', 'Steelskin', 'Cast when Damage Taken'], ['Ground Slam', 'Maim', 'Multistrike']]) {
      await maker.createSocketGroup({ gems: gems.map((name) => ({ name })) }).catch((e: unknown) => assert(e instanceof UserError, String(e)));
    }
    await maker.setConfigWithUndo({ usePowerCharges: true, useFrenzyCharges: true, useEnduranceCharges: true, enemyIsBoss: 'Pinnacle' });
    const different = await compare({ source: await maker.exportBuild('code') });
    const size = JSON.stringify(different).length;
    log(`  ${size} characters: ${Object.entries(different).map(([k, v]) => `${k} ${JSON.stringify(v).length}`).join(', ')}; points ${JSON.stringify(different.tree.points)}`);
    assert(different.tree.points.b >= 90 && different.items.changed.length >= 13 && different.gems.onlyB.length >= 5, 'the build is not much different');
    assert(size < 30_000, `a default comparison has ${size} characters`);
    const farCalcs = different.calcs as unknown as { note?: string; a: { skill: { name: string }; level: object; damage: object }; b: { skill: { name: string }; level: object; damage: object } };
    assert(/main skills differ/.test(farCalcs.note ?? '') && farCalcs.a.skill.name === 'Vortex' && farCalcs.b.skill.name === 'Cyclone' && farCalcs.a.level && farCalcs.b.level && farCalcs.a.damage && farCalcs.b.damage &&
      JSON.stringify(farCalcs).length <= MAX_CALCS_CHARS, `calcs of other main skills: ${JSON.stringify(farCalcs)}`);
    assert((await liveState()) === stateNow, 'the comparisons changed the live build, undo depth or journal');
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
