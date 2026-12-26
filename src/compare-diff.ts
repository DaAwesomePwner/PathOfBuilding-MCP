/**
 * The diff of two build snapshots (the bridge's compareSnapshot): what
 * compare_builds (src/compare-builds.ts) reports for the two sides. Pure.
 */
import { diffCalcs, type SkillCalcs } from './compare-calcs.js';
import { roundStat } from './evaluate-changes.js';
import type { Game } from './game.js';
import type { BuildInfo } from './lua-bridge.js';
import type { WeaponSet } from './poe2-tree.js';

// ---------------------------------------------------------------------------
// Snapshots (the bridge's compareSnapshot) and their diff
// ---------------------------------------------------------------------------

export interface SnapshotNode {
  id: number;
  name?: string;
  type?: string;
  ascendancy?: string;
  /** Selected mastery effect text (mastery nodes). */
  effect?: string;
  /** PoE2: the weapon set the node is allocated in (absent: the main tree). */
  weaponSet?: WeaponSet;
  /** PoE2: an attribute node's chosen attribute. */
  attribute?: 'str' | 'dex' | 'int';
  /** PoE2: the option chosen on a choice node. */
  choice?: string;
  /** PoE2: a campaign reward node (free, off the tree). */
  questReward?: boolean;
  /** PoE2: a passive an item grants (Path of Building allocates it from the item). */
  granted?: boolean;
  /** The node's stat lines as allocated; absent on nodes without any and on masteries, except one with a runegraft, which has these instead of its `effect`. (Comparisons only: `comparison`.) */
  stats?: string[];
}

export interface SnapshotItem {
  slot: string;
  name?: string;
  base?: string;
  rarity?: string;
  quality?: number;
  sockets?: string;
  corrupted?: boolean;
  hidden?: boolean;
  /** Weapon-swap slot. */
  swap?: boolean;
  /** PoB ignores this item: the weapon set not in use, or an abyss jewel in a socket its parent item does not have. */
  inactive?: boolean;
  /** Flask slots: whether the slot is active (PoB applies the flask or tincture only then). */
  flaskActive?: boolean;
  /**
   * Active mod lines: {rune} (PoE2), {enchant}, {scourge}, {implicit}, then explicits ({crafted} / {fractured} marked).
   * In a comparison with the values PoB counts, as often as it counts them, and {disabled} first on a line switched off.
   */
  mods: string[];
  /** PoE2: the rune or soul core in each rune socket ("None" for an empty one). */
  runes?: string[];
  /** PoE2, comparisons only: the tags PoB counts the item for in "per Affinity" mods, sorted (absent: none). */
  affinityTags?: string[];
  /** PoB's "Copy item" text (as swap_item takes it): only when read with `itemText`. */
  text?: string;
}

export interface SnapshotGem {
  name: string;
  level?: number;
  quality?: number;
  enabled: boolean;
  support: boolean;
  /** PoE2: the stat set an active gem with several uses (its label). */
  statSet?: string;
}

export interface SnapshotGroup {
  label?: string;
  slot?: string;
  enabled: boolean;
  source?: string;
  main?: boolean;
  gems: SnapshotGem[];
  /** Comparisons only: counted in Full DPS, and the active skill selected in the group (absent: it has none enabled). */
  includeInFullDPS?: boolean;
  mainActiveSkill?: string;
  /** Comparisons only: how many active skills the group has to select from (one gem can grant several). */
  activeSkillCount?: number;
  /** PoE2, comparisons only: enabled for weapon set 1 / 2 / 3 (`set3`: only on a build that has the third set). */
  set1?: boolean;
  set2?: boolean;
  set3?: boolean;
}

export interface BuildSnapshot {
  /** PoE2 weapon set used to calculate the main skill. */
  weaponSet?: WeaponSet;
  info: BuildInfo;
  stats: Record<string, number | string | boolean | null>;
  tree: { points: number; ascendancyPoints: number; nodes: SnapshotNode[] };
  items: SnapshotItem[];
  groups: SnapshotGroup[];
  config: Record<string, unknown>;
  /** Comparisons only: what the main skill's calculation used (lua/calcs-summary.lua). */
  calcs?: SkillCalcs;
}

/** Always reported, in this order. */
export const KEY_STATS = ['CombinedDPS', 'FullDPS', 'TotalDPS', 'TotalDot', 'Life', 'EnergyShield', 'Mana', 'TotalEHP'] as const;

/** Reported when they differ (the get_stats categories). */
const OTHER_STATS = [
  'CombinedAvg', 'AverageDamage', 'Speed', 'HitSpeed', 'CritChance', 'CritMultiplier', 'HitChance', 'Accuracy',
  'PhysicalDPS', 'ElementalDPS', 'ChaosDPS', 'BleedDPS', 'PoisonDPS', 'IgniteDPS', 'TotalDotDPS', 'ImpaleDPS',
  'WithBleedDPS', 'WithPoisonDPS', 'WithIgniteDPS', 'ManaCost',
  'Ward', 'Evasion', 'Armour', 'BlockChance', 'SpellBlockChance', 'SpellSuppressionChance',
  'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist',
  'FireResistOverCap', 'ColdResistOverCap', 'LightningResistOverCap', 'ChaosResistOverCap',
  'PhysicalMaximumHitTaken', 'ElementalMaximumHitTaken',
  'LifeRegen', 'NetLifeRegen', 'LifeLeechGainRate', 'LifeRecoup', 'EnergyShieldRegen', 'ManaRegen', 'ManaLeechRate',
  'EnduranceChargesMax', 'FrenzyChargesMax', 'PowerChargesMax', 'Str', 'Dex', 'Int', 'EffectiveMovementSpeedMod',
];

/** PoE2's (PoB-PoE2 output keys): no spell suppression, ward or per-type DPS splits; deflection, evasion chance, thresholds, Spirit. */
const POE2_OTHER_STATS = [
  'CombinedAvg', 'AverageDamage', 'AverageHit', 'Speed', 'HitSpeed', 'CritChance', 'CritMultiplier', 'HitChance', 'Accuracy',
  'BleedDPS', 'PoisonDPS', 'IgniteDPS', 'TotalDotDPS', 'ImpaleDPS', 'WithBleedDPS', 'WithPoisonDPS', 'WithIgniteDPS', 'ManaCost',
  'Evasion', 'Armour', 'DeflectionRating', 'DeflectChance', 'EvadeChance', 'PhysicalDamageReduction', 'BlockChance', 'SpellBlockChance',
  'StunThreshold', 'AilmentThreshold',
  'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist',
  'FireResistOverCap', 'ColdResistOverCap', 'LightningResistOverCap', 'ChaosResistOverCap',
  'PhysicalMaximumHitTaken', 'FireMaximumHitTaken', 'ColdMaximumHitTaken', 'LightningMaximumHitTaken', 'ChaosMaximumHitTaken',
  'LifeRegen', 'NetLifeRegen', 'LifeLeechGainRate', 'LifeRecoup', 'EnergyShieldRegen', 'ManaRegen',
  'LifeLeechRateTotal', 'EnergyShieldLeechRateTotal', 'ManaLeechRateTotal',
  'EnduranceChargesMax', 'FrenzyChargesMax', 'PowerChargesMax', 'Spirit', 'SpiritUnreserved', 'Str', 'Dex', 'Int', 'EffectiveMovementSpeedMod',
];

const otherStats = (game: Game): readonly string[] => (game === 'poe2' ? POE2_OTHER_STATS : OTHER_STATS);

/** Every stat key read for both sides (PoE1). */
export const COMPARE_STAT_KEYS: readonly string[] = [...KEY_STATS, ...OTHER_STATS];

/** Every stat key read for both sides of a build of `game`. */
export function compareStatKeys(game: Game): string[] {
  return [...KEY_STATS, ...otherStats(game)];
}

const MAX_NAMED_NODES = 30;
const MAX_ITEM_SLOTS = 30;
const MAX_MOD_LINES = 12;
const MAX_GROUPS = 20;
const MAX_CONFIG = 30;
const MAX_VALUE_CHARS = 120;
const MAX_LABEL_CHARS = 120;
const MAX_MOD_CHARS = 160;
const MAX_NAME_CHARS = 80;
const MAX_GEMS = 12;
const MAX_STAT_LINES = 8;
/** Rows of small nodes (grouped, the largest groups first) and of nodes whose stats differ. */
const MAX_SMALL_ROWS = 15;
const MAX_STAT_CHANGES = 20;
/** Characters of item text in one reply (`includeItemText`). */
export const ITEM_TEXT_BUDGET = 30_000;

/** `text` cut to `max` characters (with an ellipsis). */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The first `max` entries; `more` counts the rest (absent when nothing was cut). */
function capped<T>(list: T[], max: number): { list: T[]; more?: number } {
  return list.length > max ? { list: list.slice(0, max), more: list.length - max } : { list };
}

function statRow(a: unknown, b: unknown): Record<string, unknown> {
  if (typeof a === 'number' && typeof b === 'number') {
    const delta = roundStat(b - a);
    return { a, b, delta, ...(a !== 0 ? { pct: Math.round(((b - a) / Math.abs(a)) * 10000) / 100 } : {}) };
  }
  return { a: a ?? null, b: b ?? null };
}

function diffStats(
  a: BuildSnapshot['stats'],
  b: BuildSnapshot['stats'],
  other: readonly string[],
): { stats: Record<string, unknown>; statsUnchanged: number } {
  const stats: Record<string, unknown> = {};
  for (const key of KEY_STATS) {
    if ((a[key] ?? null) !== null || (b[key] ?? null) !== null) stats[key] = statRow(a[key], b[key]);
  }
  const changed: Array<{ key: string; row: Record<string, unknown>; weight: number }> = [];
  let unchanged = 0;
  for (const key of other) {
    const va = a[key] ?? null;
    const vb = b[key] ?? null;
    if (va === vb) {
      if (va !== null) unchanged++;
      continue;
    }
    const row = statRow(va, vb);
    const weight = typeof row.pct === 'number' ? Math.abs(row.pct) : Number.POSITIVE_INFINITY;
    changed.push({ key, row, weight });
  }
  changed.sort((x, y) => y.weight - x.weight);
  for (const c of changed) stats[c.key] = c.row;
  return { stats, statsUnchanged: unchanged };
}

// ------------------------------------------------------------------ tree

type NamedNode = { id: number; name?: string; effect?: string; weaponSet?: WeaponSet; granted?: true; stats?: string[]; statsMore?: number };
type AttributeKey = NonNullable<SnapshotNode['attribute']>;
const ATTRIBUTE_KEYS: readonly AttributeKey[] = ['str', 'dex', 'int'];

/** PoE2: nodes per weapon set and attribute nodes per attribute (null when the nodes have none, as on PoE1). */
function treeSplit(nodes: SnapshotNode[]): { weaponSets: Record<string, number> | null; attributes: Record<string, number> | null } {
  const sets: Record<string, number> = {};
  const attributes: Record<string, number> = {};
  for (const n of nodes) {
    if (n.weaponSet) sets[n.weaponSet] = (sets[n.weaponSet] ?? 0) + 1;
    if (n.attribute) attributes[n.attribute] = (attributes[n.attribute] ?? 0) + 1;
  }
  const ordered = (keys: readonly string[], counts: Record<string, number>): Record<string, number> | null =>
    Object.keys(counts).length ? Object.fromEntries(keys.filter((k) => counts[k]).map((k) => [k, counts[k]])) : null;
  return { weaponSets: ordered(['1', '2', '3'], sets), attributes: ordered(ATTRIBUTE_KEYS, attributes) };
}

/** A node's stat lines (clipped, at most MAX_STAT_LINES) under `key`, with `<key>More` counting the rest. */
function statLines<K extends string>(key: K, stats: string[]): { [P in K]: string[] } & { [P in `${K}More`]?: number } {
  const c = capped(stats.map((line) => clip(line, MAX_MOD_CHARS)), MAX_STAT_LINES);
  return { [key]: c.list, ...(c.more ? { [`${key}More`]: c.more } : {}) } as { [P in K]: string[] } & { [P in `${K}More`]?: number };
}

/** `nodes` grouped by `key`, the largest groups first: one of the nodes, their count and their ids (at most MAX_NAMED_NODES). */
function groupNodes<T extends { id: number }>(nodes: T[], key: (n: T) => unknown): Array<{ node: T; count: number; ids: number[] }> {
  const groups = new Map<string, { node: T; count: number; ids: number[] }>();
  for (const node of nodes) {
    const k = JSON.stringify(key(node));
    const group = groups.get(k);
    if (!group) groups.set(k, { node, count: 1, ids: [node.id] });
    else {
      group.count++;
      if (group.ids.length < MAX_NAMED_NODES) group.ids.push(node.id);
    }
  }
  return [...groups.values()].sort((x, y) => y.count - x.count);
}

function treeSide(nodes: SnapshotNode[]): Record<string, unknown> {
  const named: Record<'keystones' | 'notables' | 'masteries' | 'ascendancy', NamedNode[]> = {
    keystones: [], notables: [], masteries: [], ascendancy: [],
  };
  const normal: SnapshotNode[] = [];
  let jewelSockets = 0;
  let other = 0;
  for (const n of nodes) {
    if (n.type === 'ClassStart' || n.type === 'AscendClassStart') continue;
    const entry: NamedNode = {
      id: n.id,
      ...(n.name !== undefined ? { name: clip(n.name, MAX_NAME_CHARS) } : {}),
      ...(n.weaponSet ? { weaponSet: n.weaponSet } : {}),
      ...(n.granted ? { granted: true as const } : {}),
      ...(n.stats?.length ? statLines('stats', n.stats) : {}),
    };
    if (n.ascendancy) named.ascendancy.push(entry);
    else if (n.type === 'Keystone') named.keystones.push(entry);
    else if (n.type === 'Notable') named.notables.push(entry);
    else if (n.type === 'Mastery') named.masteries.push(n.effect ? { ...entry, effect: clip(n.effect, MAX_MOD_CHARS) } : entry);
    else if (n.type === 'Socket') jewelSockets++;
    else if (n.type === 'Normal') normal.push(n);
    else other++;
  }
  const out: Record<string, unknown> = {};
  let more = 0;
  for (const [key, list] of Object.entries(named)) {
    if (list.length === 0) continue;
    const c = capped(list, MAX_NAMED_NODES);
    out[key] = c.list;
    more += c.more ?? 0;
  }
  if (normal.length) {
    out.normal = normal.length;
    const small = capped(groupNodes(normal, (n) => [n.name, n.stats, n.weaponSet, n.granted]), MAX_SMALL_ROWS);
    out.normalNodes = small.list.map(({ node, count, ids }) => ({
      ...(node.name !== undefined ? { name: clip(node.name, MAX_NAME_CHARS) } : {}),
      ...(node.weaponSet ? { weaponSet: node.weaponSet } : {}),
      ...(node.granted ? { granted: true } : {}),
      ...(node.stats?.length ? statLines('stats', node.stats) : {}),
      count,
      ids,
    }));
    if (small.more) out.normalNodesMore = small.more;
  }
  if (jewelSockets) out.jewelSockets = jewelSockets;
  if (other) out.other = other;
  const split = treeSplit(nodes);
  if (split.weaponSets) out.weaponSets = split.weaponSets;
  if (split.attributes) out.attributes = split.attributes;
  if (more) out.more = more;
  return out;
}

/** PoE2: nodes allocated on both sides in another weapon set (null: the main tree) or with another attribute or option. */
function nodeChanges(a: BuildSnapshot, byIdB: Map<number, SnapshotNode>): Record<string, unknown> {
  const sets: Array<Record<string, unknown>> = [];
  const attributes: Array<Record<string, unknown>> = [];
  for (const n of a.tree.nodes) {
    const m = byIdB.get(n.id);
    if (!m) continue;
    const name = n.name !== undefined ? { name: clip(n.name, MAX_NAME_CHARS) } : {};
    if ((n.weaponSet ?? null) !== (m.weaponSet ?? null)) sets.push({ id: n.id, ...name, a: n.weaponSet ?? null, b: m.weaponSet ?? null });
    const [chosenA, chosenB] = [n.attribute ?? n.choice ?? null, m.attribute ?? m.choice ?? null];
    if (chosenA !== chosenB) attributes.push({ id: n.id, ...(n.choice !== undefined || m.choice !== undefined ? name : {}), a: chosenA, b: chosenB });
  }
  const sc = capped(sets, MAX_NAMED_NODES);
  const ac = capped(attributes, MAX_NAMED_NODES);
  const splitA = treeSplit(a.tree.nodes);
  const splitB = treeSplit([...byIdB.values()]);
  return {
    ...(splitA.weaponSets || splitB.weaponSets ? { weaponSetNodes: { a: splitA.weaponSets ?? {}, b: splitB.weaponSets ?? {} } } : {}),
    ...(splitA.attributes || splitB.attributes ? { attributeNodes: { a: splitA.attributes ?? {}, b: splitB.attributes ?? {} } } : {}),
    ...(sc.list.length ? { weaponSetChanges: sc.list } : {}),
    ...(sc.more ? { weaponSetChangesMore: sc.more } : {}),
    ...(ac.list.length ? { attributeChanges: ac.list } : {}),
    ...(ac.more ? { attributeChangesMore: ac.more } : {}),
  };
}

/** A mastery whose chosen effect a runegraft replaces: it has the runegraft's stats. */
const runegrafted = (n: SnapshotNode): boolean => n.type === 'Mastery' && n.stats !== undefined;

/** The lines a node counts for: its stats, or an ordinary mastery's effect. */
const countedLines = (n: SnapshotNode): string[] => n.stats ?? (n.type === 'Mastery' && n.effect !== undefined ? [n.effect] : []);

/**
 * Nodes allocated on both sides with other stats (tree version, tattoo,
 * runegraft (a mastery without one has its effect here), timeless jewel, attribute or other choice): both sides' lines, small nodes
 * with the same change as one row. `nameB`: side b calls the node something else.
 */
function statChanges(a: BuildSnapshot, byIdB: Map<number, SnapshotNode>): Record<string, unknown> {
  const pairs: Array<{ id: number; a: SnapshotNode; b: SnapshotNode }> = [];
  for (const n of a.tree.nodes) {
    const m = byIdB.get(n.id);
    // Another effect on an ordinary mastery is a masteryChanges row.
    if (!m || ((n.type === 'Mastery' || m.type === 'Mastery') && !runegrafted(n) && !runegrafted(m))) continue;
    if (JSON.stringify(countedLines(n)) !== JSON.stringify(countedLines(m))) pairs.push({ id: n.id, a: n, b: m });
  }
  const small = (p: { a: SnapshotNode; b: SnapshotNode }): boolean => p.a.type === 'Normal' && p.b.type === 'Normal';
  const c = capped([
    ...pairs.filter((p) => !small(p)).map((node) => ({ node, count: 0, ids: [] as number[] })),
    ...groupNodes(pairs.filter(small), (p) => [p.a.name, p.b.name, p.a.stats, p.b.stats]),
  ], MAX_STAT_CHANGES);
  if (!c.list.length) return {};
  return {
    statChanges: c.list.map(({ node: p, count, ids }) => ({
      ...(count ? {} : { id: p.id }),
      ...(p.a.name !== undefined ? { name: clip(p.a.name, MAX_NAME_CHARS) } : {}),
      ...(p.b.name !== undefined && p.b.name !== p.a.name ? { nameB: clip(p.b.name, MAX_NAME_CHARS) } : {}),
      ...statLines('a', countedLines(p.a)),
      ...statLines('b', countedLines(p.b)),
      ...(count ? { count, ids } : {}),
    })),
    ...(c.more ? { statChangesMore: c.more } : {}),
  };
}

function diffTree(a: BuildSnapshot, b: BuildSnapshot): Record<string, unknown> {
  const byIdA = new Map(a.tree.nodes.map((n) => [n.id, n]));
  const byIdB = new Map(b.tree.nodes.map((n) => [n.id, n]));
  const onlyA = a.tree.nodes.filter((n) => !byIdB.has(n.id));
  const onlyB = b.tree.nodes.filter((n) => !byIdA.has(n.id));
  const masteryChanges = a.tree.nodes
    .filter((n) => n.type === 'Mastery' && byIdB.has(n.id) && !runegrafted(n) && !runegrafted(byIdB.get(n.id)!) && (byIdB.get(n.id)!.effect ?? null) !== (n.effect ?? null))
    .map((n) => {
      const effectB = byIdB.get(n.id)!.effect;
      return {
        id: n.id,
        name: n.name !== undefined ? clip(n.name, MAX_NAME_CHARS) : undefined,
        a: n.effect !== undefined ? clip(n.effect, MAX_MOD_CHARS) : null,
        b: effectB !== undefined ? clip(effectB, MAX_MOD_CHARS) : null,
      };
    });
  const mc = capped(masteryChanges, MAX_NAMED_NODES);
  const versionA = a.info.treeVersion ?? null;
  const versionB = b.info.treeVersion ?? null;
  return {
    points: { a: a.tree.points, b: b.tree.points },
    ascendancyPoints: { a: a.tree.ascendancyPoints, b: b.tree.ascendancyPoints },
    sameNodes: a.tree.nodes.length - onlyA.length,
    onlyA: treeSide(onlyA),
    onlyB: treeSide(onlyB),
    ...(mc.list.length ? { masteryChanges: mc.list } : {}),
    ...(mc.more ? { masteryChangesMore: mc.more } : {}),
    ...nodeChanges(a, byIdB),
    ...statChanges(a, byIdB),
    ...(versionA !== versionB
      ? { treeVersionNote: `The two sides use different passive tree versions (${versionA} / ${versionB}); nodes are compared by id.` }
      : {}),
  };
}

// ------------------------------------------------------------------ items

function itemLabel(item: SnapshotItem): string {
  const name = item.name ?? item.base ?? '(unnamed item)';
  return clip(item.base && item.base !== name ? `${name} (${item.base})` : name, MAX_LABEL_CHARS);
}

/** `applySlot`: the name other tools take for a slot this comparison names differently (tree jewels). */
function applySlot(slot: string): { applySlot?: string } {
  const socket = /^Tree jewel (\d+)$/.exec(slot);
  return socket ? { applySlot: `Jewel ${socket[1]}` } : {};
}

/** Entries of `x` not matched by an entry of `y` (multiset difference). */
function multisetMinus(x: string[], y: string[]): string[] {
  const counts = new Map<string, number>();
  for (const v of y) counts.set(v, (counts.get(v) ?? 0) + 1);
  const out: string[] = [];
  for (const v of x) {
    const n = counts.get(v) ?? 0;
    if (n > 0) counts.set(v, n - 1);
    else out.push(v);
  }
  return out;
}

function itemChange(slot: string, a: SnapshotItem, b: SnapshotItem): Record<string, unknown> | null {
  const removed = multisetMinus(a.mods, b.mods).map((m) => clip(m, MAX_MOD_CHARS));
  const added = multisetMinus(b.mods, a.mods).map((m) => clip(m, MAX_MOD_CHARS));
  const fields: Record<string, unknown> = {};
  for (const key of ['rarity', 'quality', 'sockets', 'corrupted', 'inactive', 'flaskActive'] as const) {
    if ((a[key] ?? null) !== (b[key] ?? null)) fields[key] = { a: a[key] ?? null, b: b[key] ?? null };
  }
  // PoE2 rune sockets: the runes socketed in them.
  if (JSON.stringify(a.runes ?? null) !== JSON.stringify(b.runes ?? null)) fields.runes = { a: a.runes ?? null, b: b.runes ?? null };
  if (JSON.stringify(a.affinityTags ?? []) !== JSON.stringify(b.affinityTags ?? [])) {
    fields.affinityTags = { a: a.affinityTags ?? [], b: b.affinityTags ?? [] };
  }
  const sameLabel = itemLabel(a) === itemLabel(b);
  if (sameLabel && removed.length === 0 && added.length === 0 && Object.keys(fields).length === 0) return null;
  const r = capped(removed, MAX_MOD_LINES);
  const ad = capped(added, MAX_MOD_LINES);
  const more = (r.more ?? 0) + (ad.more ?? 0);
  return {
    slot,
    ...applySlot(slot),
    ...(b.swap ? { swap: true } : {}),
    ...(sameLabel ? { item: itemLabel(a) } : { a: itemLabel(a), b: itemLabel(b) }),
    ...(r.list.length ? { modsOnlyA: r.list } : {}),
    ...(ad.list.length ? { modsOnlyB: ad.list } : {}),
    ...(more ? { more } : {}),
    ...fields,
  };
}

function oneSide(slot: string, item: SnapshotItem): Record<string, unknown> {
  return {
    slot,
    ...applySlot(slot),
    item: itemLabel(item),
    ...(item.swap ? { swap: true } : {}),
    ...(item.inactive ? { inactive: true } : {}),
    ...(item.flaskActive === false ? { flaskActive: false } : {}),
    ...(item.affinityTags?.length ? { affinityTags: item.affinityTags } : {}),
  };
}

/**
 * Adds the items' whole texts to the rows (`itemText`: { a, b } on a changed
 * slot), in the order given, while they fit ITEM_TEXT_BUDGET. An item that
 * does not fit is left out; returns the slots of those and of the `cut` rows
 * (past the list caps), whose items have no row to carry a text.
 */
function addItemTexts(
  changed: Array<Record<string, unknown>>,
  onlyA: Array<Record<string, unknown>>,
  onlyB: Array<Record<string, unknown>>,
  itemsA: Map<string, SnapshotItem>,
  itemsB: Map<string, SnapshotItem>,
  cut: Array<Record<string, unknown>>,
): string[] {
  const omitted = new Set<string>();
  let left = ITEM_TEXT_BUDGET;
  const take = (slot: string, items: Map<string, SnapshotItem>): string | undefined => {
    const text = items.get(slot)?.text;
    if (text === undefined || text.length > left) {
      omitted.add(slot);
      return undefined;
    }
    left -= text.length;
    return text;
  };
  for (const row of changed) {
    const [a, b] = [take(row.slot as string, itemsA), take(row.slot as string, itemsB)];
    if (a !== undefined || b !== undefined) row.itemText = { ...(a !== undefined ? { a } : {}), ...(b !== undefined ? { b } : {}) };
  }
  for (const [rows, items] of [[onlyA, itemsA], [onlyB, itemsB]] as const) {
    for (const row of rows) {
      const text = take(row.slot as string, items);
      if (text !== undefined) row.itemText = text;
    }
  }
  for (const row of cut) omitted.add(row.slot as string);
  return [...omitted];
}

function diffItems(a: SnapshotItem[], b: SnapshotItem[], itemText: boolean): Record<string, unknown> {
  const mapA = new Map(a.map((i) => [i.slot, i]));
  const mapB = new Map(b.map((i) => [i.slot, i]));
  const slots = [...new Set([...a.map((i) => i.slot), ...b.map((i) => i.slot)])];
  const same: string[] = [];
  const changed: Array<Record<string, unknown>> = [];
  const onlyA: Array<Record<string, unknown>> = [];
  const onlyB: Array<Record<string, unknown>> = [];
  for (const slot of slots) {
    const ia = mapA.get(slot);
    const ib = mapB.get(slot);
    if (ia && ib) {
      const change = itemChange(slot, ia, ib);
      if (change) changed.push(change);
      else same.push(slot);
    } else if (ia) onlyA.push(oneSide(slot, ia));
    else if (ib) onlyB.push(oneSide(slot, ib));
  }
  const c = capped(changed, MAX_ITEM_SLOTS);
  const oa = capped(onlyA, MAX_ITEM_SLOTS);
  const ob = capped(onlyB, MAX_ITEM_SLOTS);
  const more = (c.more ?? 0) + (oa.more ?? 0) + (ob.more ?? 0);
  const cut = [changed, onlyA, onlyB].flatMap((rows) => rows.slice(MAX_ITEM_SLOTS));
  const omitted = itemText ? addItemTexts(c.list, oa.list, ob.list, mapA, mapB, cut) : [];
  return {
    same,
    changed: c.list,
    onlyA: oa.list,
    onlyB: ob.list,
    ...(more ? { more } : {}),
    ...(omitted.length ? { itemTextOmitted: omitted } : {}),
  };
}

// ------------------------------------------------------------------ gems

function activeNames(g: SnapshotGroup): string[] {
  return g.gems.filter((x) => !x.support).map((x) => x.name).sort();
}

/** Matching key of a group: its active skills (full names; shown clipped by groupLabel). */
function groupKey(g: SnapshotGroup): string {
  const active = activeNames(g);
  if (active.length) return active.join(' + ');
  return `supports in ${g.label ?? g.slot ?? 'a group'}`;
}

function groupLabel(g: SnapshotGroup): string {
  return clip(groupKey(g), MAX_LABEL_CHARS);
}

/** Gem names (clipped), at most MAX_GEMS, under `key`, with `<key>More` counting the rest. */
function gemList(key: string, names: string[]): Record<string, unknown> {
  if (!names.length) return {};
  const c = capped(names.map((n) => clip(n, MAX_NAME_CHARS)), MAX_GEMS);
  return { [key]: c.list, ...(c.more ? { [`${key}More`]: c.more } : {}) };
}

/** PoE2: the weapon sets a group can be enabled for. */
const WEAPON_SET_KEYS = ['set1', 'set2', 'set3'] as const;

function groupSummary(g: SnapshotGroup): Record<string, unknown> {
  return {
    skills: groupLabel(g),
    ...(g.slot ? { slot: clip(g.slot, MAX_NAME_CHARS) } : {}),
    supports: [],
    ...gemList('supports', g.gems.filter((x) => x.support).map((x) => x.name)),
    ...(g.enabled ? {} : { enabled: false }),
    ...(g.includeInFullDPS ? { includeInFullDPS: true } : {}),
    ...(g.mainActiveSkill !== undefined && (g.activeSkillCount ?? 0) > 1 ? { mainActiveSkill: clip(g.mainActiveSkill, MAX_NAME_CHARS) } : {}),
    ...Object.fromEntries(WEAPON_SET_KEYS.filter((k) => g[k] === false).map((k) => [k, false])),
  };
}

/** "level/quality", plus " disabled" for a disabled gem and PoE2's " stat set <label>". */
function gemText(gem: SnapshotGem): string {
  return `${gem.level ?? '?'}/${gem.quality ?? 0}${gem.enabled ? '' : ' disabled'}${gem.statSet !== undefined ? ` stat set ${clip(gem.statSet, MAX_NAME_CHARS)}` : ''}`;
}

function groupChange(a: SnapshotGroup, b: SnapshotGroup): Record<string, unknown> | null {
  const supA = a.gems.filter((x) => x.support).map((x) => x.name);
  const supB = b.gems.filter((x) => x.support).map((x) => x.name);
  const supportsRemoved = multisetMinus(supA, supB);
  const supportsAdded = multisetMinus(supB, supA);
  // Groups paired by one shared active skill can differ in their other actives.
  const activesRemoved = multisetMinus(activeNames(a), activeNames(b));
  const activesAdded = multisetMinus(activeNames(b), activeNames(a));
  const gemChanges: string[] = [];
  const used = new Set<SnapshotGem>();
  for (const ga of a.gems) {
    const gb = b.gems.find((x) => x.name === ga.name && !used.has(x));
    if (!gb) continue;
    used.add(gb);
    if (gemText(ga) !== gemText(gb)) gemChanges.push(`${clip(ga.name, MAX_NAME_CHARS)}: ${gemText(ga)} -> ${gemText(gb)}`);
  }
  const fields: Record<string, unknown> = {};
  if ((a.slot ?? null) !== (b.slot ?? null)) {
    fields.slot = { a: a.slot !== undefined ? clip(a.slot, MAX_NAME_CHARS) : null, b: b.slot !== undefined ? clip(b.slot, MAX_NAME_CHARS) : null };
  }
  if (a.enabled !== b.enabled) fields.enabled = { a: a.enabled, b: b.enabled };
  // Settings only one side has (no enabled active skill, no third weapon set) are no difference of the group's own.
  for (const key of ['includeInFullDPS', 'mainActiveSkill', ...WEAPON_SET_KEYS] as const) {
    const [va, vb] = [a[key], b[key]];
    if (va === undefined || vb === undefined || va === vb) continue;
    fields[key] = { a: typeof va === 'string' ? clip(va, MAX_NAME_CHARS) : va, b: typeof vb === 'string' ? clip(vb, MAX_NAME_CHARS) : vb };
  }
  const gemDiffs = [supportsRemoved, supportsAdded, activesRemoved, activesAdded, gemChanges];
  if (gemDiffs.every((list) => !list.length) && !Object.keys(fields).length) return null;
  const changes = capped(gemChanges, MAX_GEMS);
  return {
    skills: groupLabel(a),
    ...gemList('supportsAdded', supportsAdded),
    ...gemList('supportsRemoved', supportsRemoved),
    ...gemList('activesAdded', activesAdded),
    ...gemList('activesRemoved', activesRemoved),
    ...(changes.list.length ? { gemChanges: changes.list } : {}),
    ...(changes.more ? { gemChangesMore: changes.more } : {}),
    ...fields,
  };
}

function diffGems(a: BuildSnapshot, b: BuildSnapshot): Record<string, unknown> {
  const groupsA = a.groups.filter((g) => g.gems.length > 0);
  const groupsB = b.groups.filter((g) => g.gems.length > 0);
  const pairs: Array<[SnapshotGroup, SnapshotGroup]> = [];
  const freeB = new Set(groupsB);
  const unmatchedA: SnapshotGroup[] = [];
  // Same active skills first, then any shared active skill.
  for (const ga of groupsA) {
    const gb = groupsB.find((x) => freeB.has(x) && groupKey(x) === groupKey(ga));
    if (gb) {
      freeB.delete(gb);
      pairs.push([ga, gb]);
    } else unmatchedA.push(ga);
  }
  const onlyA: SnapshotGroup[] = [];
  for (const ga of unmatchedA) {
    const names = new Set(activeNames(ga));
    const gb = groupsB.find((x) => freeB.has(x) && activeNames(x).some((n) => names.has(n)));
    if (gb) {
      freeB.delete(gb);
      pairs.push([ga, gb]);
    } else onlyA.push(ga);
  }
  const changed = pairs.map(([x, y]) => groupChange(x, y)).filter((c): c is Record<string, unknown> => c !== null);
  const c = capped(changed, MAX_GROUPS);
  const oa = capped(onlyA.map(groupSummary), MAX_GROUPS);
  const ob = capped([...freeB].map(groupSummary), MAX_GROUPS);
  const more = (c.more ?? 0) + (oa.more ?? 0) + (ob.more ?? 0);
  return {
    mainSkill: {
      a: a.info.mainSkill != null ? clip(a.info.mainSkill, MAX_NAME_CHARS) : null,
      b: b.info.mainSkill != null ? clip(b.info.mainSkill, MAX_NAME_CHARS) : null,
    },
    sameGroups: pairs.length - changed.length,
    changed: c.list,
    onlyA: oa.list,
    onlyB: ob.list,
    ...(more ? { more } : {}),
  };
}

// ------------------------------------------------------------------ meta / config

/** Config options most often behind a stat difference, listed first. */
const NOTABLE_CONFIG = /^(enemyIs|use[A-Z].*Charges|buff|condition|multiplier|customMods)/;

function shortValue(v: unknown): unknown {
  if (typeof v === 'string' && v.length > MAX_VALUE_CHARS) return `${v.slice(0, MAX_VALUE_CHARS)}…`;
  return v ?? null;
}

function diffConfig(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => (a[k] ?? null) !== (b[k] ?? null))
    .sort((x, y) => Number(NOTABLE_CONFIG.test(y)) - Number(NOTABLE_CONFIG.test(x)) || x.localeCompare(y));
  const c = capped(keys, MAX_CONFIG);
  const changed: Record<string, unknown> = {};
  for (const k of c.list) changed[k] = { a: shortValue(a[k]), b: shortValue(b[k]) };
  return { changed, ...(c.more ? { more: c.more } : {}) };
}

function metaSide(s: BuildSnapshot): Record<string, unknown> {
  return {
    class: s.info.class ?? null,
    ascendancy: s.info.ascendancy ?? null,
    level: s.info.level ?? null,
    mainSkill: s.info.mainSkill != null ? clip(s.info.mainSkill, MAX_NAME_CHARS) : null,
    treeVersion: s.info.treeVersion ?? null,
    ...(s.weaponSet ? { weaponSet: s.weaponSet } : {}),
  };
}

/** The comparison of two build snapshots (a = before, b = after) of `game`; `itemText` adds the texts of differing items. */
export function diffBuilds(
  a: BuildSnapshot,
  b: BuildSnapshot,
  game: Game = 'poe1',
  options: { itemText?: boolean } = {},
): Record<string, unknown> {
  const ma = metaSide(a);
  const mb = metaSide(b);
  return {
    meta: { a: ma, b: mb, differs: Object.keys(ma).filter((k) => ma[k] !== mb[k]) },
    ...diffStats(a.stats, b.stats, otherStats(game)),
    ...(a.calcs && b.calcs ? { calcs: diffCalcs(a.calcs, b.calcs) } : {}),
    tree: diffTree(a, b),
    items: diffItems(a.items, b.items, options.itemText === true),
    gems: diffGems(a, b),
    config: diffConfig(a.config, b.config),
  };
}
