#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  BuildSession,
  ComparisonResult,
  DEFAULT_MOD_SLOTS,
  MAX_SUGGEST_TREE_JEWELS,
  computeDiff,
  EquippedItem,
  ItemModLine,
  PassiveTreeInfo,
  SCENARIO_NAMES,
  SkillGemInstance,
  StatDiffResult,
  TreeEditNode,
  TreeEditResult,
  unrankedSlotOnly,
} from './build-session.js';
import { registerBuildEditTools } from './build-edit-tools.js';
import { registerCommunityGaps } from './community-gaps.js';
import { registerCommunitySamples } from './community-samples.js';
import { registerCompareBuilds } from './compare-builds.js';
import { masteriesSchema, registerEvaluateChanges } from './evaluate-changes.js';
import { registerItemDataTools } from './item-data.js';
import { registerSlotSearch } from './slot-search.js';
import { registerTreePlanTools } from './tree-plan.js';
import type { ProbeMasteryChoice } from './probe.js';
import { createPathPrompt, registerEngineTools } from './engine-tools.js';
import { attributeArg, attributesArg, attributeSchema, registerPoE2TreeTools, weaponSetArg, weaponSetSchema, type WeaponSet } from './poe2-tree.js';
import { CHARM_LIMIT_REFUSAL_NOTE, treeOptionsOf, type AttributeChoice, type AttributeKey } from './probe.js';
import { EngineRegistry } from './engine-registry.js';
import { GAMES, type Game } from './game.js';
import { routeLoadBuild } from './build-source.js';
import type { BuildInfo, Stats } from './lua-bridge.js';
import { registerTradeTools } from './trade-search.js';
import { registerStatWeights } from './stat-weights.js';
import { createToolRegistrar } from './tool-registry.js';
import { DEFAULT_LINK_POOL, EXHAUSTIVE_BUDGET, MAX_COMBINATIONS } from './link-search.js';
import { POE2_MAX_LINK_SLOTS } from './poe2-skills.js';
import { POE2_STAT_CATEGORIES, RESOURCE_STATS } from './poe2-stats.js';
import { DEFAULT_MAX_POINTS, MAX_MAX_POINTS, MAX_SEARCH_FALLBACKS } from './tree-search.js';
import { UserError, validateBuildSource, validateItemText, validateSlot } from './validation.js';

// ---------------------------------------------------------------------------
// Stat categories
// ---------------------------------------------------------------------------

const POE1_STAT_CATEGORIES: Record<string, string[]> = {
  offense: [
    'CombinedDPS', 'TotalDPS', 'CombinedAvg', 'AverageDamage', 'Speed', 'HitSpeed',
    'CritChance', 'CritMultiplier', 'HitChance', 'Accuracy',
    'PhysicalDPS', 'ElementalDPS', 'ChaosDPS', 'BleedDPS',
    'PoisonDPS', 'IgniteDPS', 'TotalDot', 'TotalDotDPS', 'ImpaleDPS',
    'WithBleedDPS', 'WithPoisonDPS', 'WithIgniteDPS',
    'ServerTriggerRate', 'ManaCost', 'FullDPS',
  ],
  defense: [
    'Life', 'EnergyShield', 'Ward', 'Mana', 'Evasion', 'Armour',
    'BlockChance', 'SpellBlockChance', 'AttackDodgeChance', 'SpellDodgeChance',
    'SpellSuppressionChance',
    'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist',
    'FireResistOverCap', 'ColdResistOverCap', 'LightningResistOverCap', 'ChaosResistOverCap',
    'TotalEHP', 'PhysicalMaximumHitTaken', 'ElementalMaximumHitTaken',
  ],
  sustain: [
    'LifeRegen', 'NetLifeRegen', 'LifeLeechGainRate', 'LifeLeechRate', 'LifeRecoup',
    'EnergyShieldRegen', 'EnergyShieldLeechRate', 'EnergyShieldRecoup',
    'ManaRegen', 'ManaLeechRate', 'ManaRecoup',
  ],
  charges: [
    'EnduranceChargesMax', 'FrenzyChargesMax', 'PowerChargesMax',
    'EnduranceCharges', 'FrenzyCharges', 'PowerCharges',
  ],
  attributes: [
    'Str', 'Dex', 'Int',
  ],
  movement: [
    'EffectiveMovementSpeedMod', 'MovementSpeedMod',
  ],
  resources: RESOURCE_STATS,
};

/** Each game's categories (the same names; PoE2's keys in poe2-stats.ts). */
export const STAT_CATEGORIES: Record<Game, Record<string, string[]>> = { poe1: POE1_STAT_CATEGORIES, poe2: POE2_STAT_CATEGORIES };
const CATEGORY_NAMES = ['offense', 'defense', 'sustain', 'charges', 'attributes', 'movement', 'resources'] as const;
type StatCategory = (typeof CATEGORY_NAMES)[number];

/** The union of the PoB output keys of the given categories (all categories when none are given). */
function statKeysForCategories(game: Game, categories?: string[]): string[] {
  const cats = categories && categories.length > 0 ? categories : CATEGORY_NAMES;
  const keys = new Set<string>();
  for (const cat of cats) for (const key of STAT_CATEGORIES[game][cat] ?? []) keys.add(key);
  return [...keys];
}

function categorizeStats(game: Game, stats: Stats, categories?: string[]): Record<string, Record<string, unknown>> {
  const cats = categories && categories.length > 0 ? categories : CATEGORY_NAMES;
  const result: Record<string, Record<string, unknown>> = {};
  for (const cat of cats) {
    const keys = STAT_CATEGORIES[game][cat];
    if (!keys) continue;
    const bucket: Record<string, unknown> = {};
    for (const key of keys) {
      const value = stats[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'number' && value === 0) continue;
      bucket[key] = value;
    }
    result[cat] = bucket;
  }
  return result;
}

const KEY_STAT_KEYS = ['CombinedDPS', 'Life', 'EnergyShield', 'TotalEHP'] as const;
type KeyStatKey = (typeof KEY_STAT_KEYS)[number];

function keyDeltas(diff: Record<string, { delta: number } | undefined>): Record<KeyStatKey, number> {
  return {
    CombinedDPS: diff.CombinedDPS?.delta ?? 0,
    Life: diff.Life?.delta ?? 0,
    EnergyShield: diff.EnergyShield?.delta ?? 0,
    TotalEHP: diff.TotalEHP?.delta ?? 0,
  };
}

function keyStats(stats: Stats): Record<KeyStatKey, number> {
  return {
    CombinedDPS: Number(stats.CombinedDPS ?? 0),
    Life: Number(stats.Life ?? 0),
    EnergyShield: Number(stats.EnergyShield ?? 0),
    TotalEHP: Number(stats.TotalEHP ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Server wiring
// ---------------------------------------------------------------------------

// The engines (LuaJIT + PoB, one per game) are resolved and booted lazily / in
// the background so the MCP transport always comes up — even when PoB or LuaJIT
// cannot be found.
const engines = new EngineRegistry();

const server = new McpServer({
  name: 'pob-mcp',
  version: '0.1.0',
});

const tools = createToolRegistrar(server, engines);

registerEngineTools(tools, engines);
registerTradeTools(tools);
registerStatWeights(tools);
registerEvaluateChanges(tools);
registerItemDataTools(tools);
registerSlotSearch(tools);
registerTreePlanTools(tools);
registerCompareBuilds(tools);
// list_samples (a plain tool) reads each game's engine version from its own engine.
registerCommunitySamples(tools, (g) => engines.get(g));
registerCommunityGaps(tools);

tools.engine<{ source: string }>(
  'load_build',
  {
    description:
      'Load a Path of Building character from a build code (base64), pastebin.com URL, pobb.in URL or raw XML. Use new_build to start from scratch. ' +
      "The game comes from the build (a Path of Exile 2 build loads into the PoE2 engine) and becomes the active game; the reply carries `game`. A `game` argument that disagrees with the build is refused. " +
      "PoE2 reports campaign rewards and the resistance penalty used by PoB. Check disabled fixed rewards and unselected choices before advising on resistances.",
    inputSchema: {
      source: z
        .string()
        .min(1)
        .describe(
          'Build code (base64 string), pastebin URL, pobb.in URL, or raw XML starting with <?xml or <PathOfBuilding',
        ),
    },
  },
  async ({ source }, session) => {
    // Already validated, downloaded and decoded by routeLoadBuild (before the gate).
    const info = await session.loadBuild(source);
    return {
      status: 'loaded',
      ...(info.campaign && { campaign: info.campaign }),
      class: info.class,
      ascendancy: info.ascendancy,
      level: info.level,
      mainSkill: info.mainSkill,
      ...(info.engineRestart ? { engineRestart: info.engineRestart } : {}),
    };
  },
  // The timing covers the whole call: the download / decode in route, then the load.
  { route: routeLoadBuild, timing: 'tool.load_build' },
);

tools.engine<{ className?: string; ascendancy?: string; secondaryAscendancy?: string; level?: number; treeVersion?: string }>(
  'new_build',
  {
    description:
      "Start a new, blank build (what Path of Building's New gives: no passives beyond the class start, no items, no skills, default configuration) with the class, ascendancy, secondary ascendancy (bloodline, 3.25+ trees), level and passive tree chosen. " +
      'It REPLACES the loaded build exactly as load_build does: undo history and stat snapshots are cleared, and reset_build returns to this blank build. ' +
      'Build it up with allocate_nodes / plan_passive_points (passives), create_socket_group (skills), build_item + swap_item (gear) and set_config, then export_build. ' +
      'The level defaults to 1, as in PoB, and is in manual mode (pass the level you plan for, e.g. 90 for an endgame build, or change it later with set_character_level). ' +
      'Unknown class, ascendancy, bloodline or tree names are refused without changing the loaded build, with the choices listed (names ignore case). ' +
      "It runs on `game`'s engine (default: the active game), which becomes the active game; the reply carries `game`.",
    inputSchema: {
      className: z.string().min(1).max(30).optional().describe('Class, e.g. "Witch" (may be left out when an ascendancy is given).'),
      ascendancy: z.string().min(1).max(60).optional().describe('Ascendancy, e.g. "Elementalist" (default none).'),
      secondaryAscendancy: z
        .string()
        .min(1)
        .max(60)
        .optional()
        .describe('Secondary ascendancy (bloodline), e.g. "Aul Bloodline" (default none).'),
      level: z.number().int().min(1).max(100).optional().describe('Character level, 1-100 (default 1).'),
      treeVersion: z
        .string()
        .min(1)
        .max(40)
        .optional()
        .describe('Passive tree version as PoB names it, e.g. "3_30" or "3_30_ruthless" (default: the latest).'),
    },
  },
  async (args, session) => {
    const info = (await session.newBuild(args)) as BuildInfo & { secondaryAscendancy?: string };
    return {
      status: 'created',
      ...(info.campaign && { campaign: info.campaign }),
      class: info.class,
      ascendancy: info.ascendancy,
      ...(info.secondaryAscendancy ? { secondaryAscendancy: info.secondaryAscendancy } : {}),
      level: info.level,
      treeVersion: info.treeVersion,
      ...(info.engineRestart ? { engineRestart: info.engineRestart } : {}),
    };
  },
);

tools.engine<{
  categories?: StatCategory[];
  stats?: string[];
}>(
  'get_stats',
  {
    description:
      'Get calculated stats for the currently loaded build, organized by category. Categories: offense, defense, sustain, charges, attributes, movement, resources (unreserved Life / Mana, Spirit, Rage). Returns only non-zero stats. ' +
      "Each game has its own keys per category (Path of Exile 2: deflection, evade chances, stun / ailment thresholds, per-type maximum hits, missing resistance to the cap, Spirit; no spell suppression or dodge). " +
      "PoE2 already includes configured campaign bonuses. Check get_config with detail 'campaign' for missing choices. " +
      'Pass `stats` instead to read exactly those Path of Building output keys (any key PoB calculates, e.g. ["CombinedDPS","Life","CritChance"]): the result is then `{ stats: { key: value } }` with null for a key PoB does not have, and `categories` is ignored.',
    inputSchema: {
      categories: z
        .array(z.enum(CATEGORY_NAMES))
        .optional()
        .describe('Optional category filter. Omit for all categories.'),
      stats: z
        .array(z.string().min(1))
        .min(1)
        .max(200)
        .optional()
        .describe('Exact PoB output stat keys to return (unknown keys come back as null).'),
    },
  },
  async ({ categories, stats: keys }, session, { game }) => {
    if (keys) {
      const { base } = await session.probe({ stats: [...new Set(keys)], variants: [] });
      return { stats: base };
    }
    // The bridge's default stat list covers only a few keys; read every key of the
    // requested categories through the probe's base read (no recalc, build untouched).
    const { base } = await session.probe({ stats: statKeysForCategories(game, categories), variants: [] });
    return categorizeStats(game, base as Stats, categories);
  },
);

tools.engine<{ skillIndex?: number }>(
  'get_skill_breakdown',
  {
    description:
      'Get detailed breakdown of a skill group: active gem, support gems (with levels and qualities), and DPS stats when it is the main skill group. ' +
      'Path of Exile 2: gems also carry `family` / `familyIds` (support family), `isLineage`, `superseded` (a later support of the same family in the group replaces it), `corrupted` / `corruptLevel`, an active gem its `statSets` and chosen `statSet` and `spiritReservation`; the stats add Spirit, SpiritReserved and SpiritUnreserved (PoE1-only stats are left out).',
    inputSchema: {
      skillIndex: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('1-based index of the socket group. Omit to use the main skill group.'),
    },
  },
  async ({ skillIndex }, session) => {
    return session.getSkillBreakdown(skillIndex);
  },
);

/** A mod line with only its true flags (`{ line, crafted: true }`), so `line` and flag checks keep working. */
function compactMod(mod: ItemModLine): Partial<ItemModLine> & { line: string } {
  const out: Partial<ItemModLine> & { line: string } = { line: mod.line, ...(mod.range !== undefined ? { range: mod.range } : {}) };
  for (const flag of ['crafted', 'fractured', 'enchant', 'implicit'] as const) {
    if (mod[flag]) out[flag] = true;
  }
  return out;
}

/** An equipped item without its item text and false flags (detail: 'full' gives everything). */
function compactItem(item: EquippedItem, includeItemText: boolean): Record<string, unknown> {
  const { raw, implicits, explicits, enchants, corrupted, shaper, elder, ...rest } = item;
  return {
    ...rest,
    ...(corrupted ? { corrupted } : {}),
    ...(shaper ? { shaper } : {}),
    ...(elder ? { elder } : {}),
    implicits: implicits.map(compactMod),
    explicits: explicits.map(compactMod),
    enchants: enchants.map(compactMod),
    ...(includeItemText && raw !== undefined ? { raw } : {}),
  };
}

const detailSchema = z.enum(['summary', 'full']);

const WEAPON_SLOTS = 'Weapon slots and their sockets carry weaponSet and active. PoB counts only the effectiveWeaponSet, which the main skill can override in PoE2. set_weapon_set changes selectedWeaponSet. ';

tools.engine<{ detail?: 'summary' | 'full'; includeItemText?: boolean }>(
  'list_equipped_items',
  {
    description:
      WEAPON_SLOTS +
      'List all currently equipped items by slot, including rarity, base type, mods (implicit/explicit/crafted/fractured/enchant), quality, item level, and sockets. Flask slots carry `active` (an inactive one also a note: PoB does not apply that flask or tincture; set_flask_active turns it on). ' +
      'Path of Exile 2: charm slots (Charm 1-3, and up to Charm 6 while the build has that many charm slots) carry `active` too, and a note when more charms are active than the build has charm slots (PoB then counts only the first ones by slot); each row has a `kind` (gear, flask, charm, gearJewelSocket, treeJewel, treeCharmSocket), and items list their `runeSockets` / `runes` (rune or soul core per socket, "None" when empty), `jewelSockets`, `charmSlots`, `spirit` and sanctified / twiceCorrupted / desecrated when set; jewels in gear jewel sockets ("<slot> Jewel Socket N") carry `parentSlot`. ' +
      'An item in a slot Path of Building hides on this passive tree (Wickerman Head/Body/Arm/Leg off 3.30, Graft 1/2 off 3.27) is listed with hidden: true and a note: PoB still counts a hidden Wickerman item in its calculations but ignores a hidden graft; unequip_item removes either. ' +
      'Abyss jewels in abyssal sockets carry the `parentSlot` of the item that has the socket; a jewel in an unallocated passive-tree socket is listed with `allocated: false` and a note (PoB ignores it). ' +
      'Each mod `line` has the value Path of Building uses; `range` is its unrolled range (e.g. "(30-50)"), before catalysts, corruption and other value scaling. ' +
      'By default each mod is `{ line, range? }` plus only its true flags (e.g. `crafted: true`), false item flags are left out and the item text is not included; ' +
      '`includeItemText: true` adds each item\'s PoB text as `raw`; `detail: "full"` returns every field (all flags and `raw`).',
    inputSchema: {
      detail: detailSchema.optional().describe('"summary" (default) or "full" (every field, including the item text).'),
      includeItemText: z.boolean().optional().describe('Add each item\'s PoB "Copy item" text as `raw` (default false).'),
    },
  },
  async ({ detail, includeItemText }, session) => {
    const { items, ...sets } = await session.equippedItemsWithWeaponSets();
    return { count: items.length, ...sets, items: detail === 'full' ? items : items.map((item) => compactItem(item, includeItemText === true)) };
  },
);

// ---------------------------------------------------------------------------
// Phase 3 tools: item swap / compare
// ---------------------------------------------------------------------------

function summarizeStatDiff(result: StatDiffResult, game: Game = 'poe1'): unknown {
  const summary: Record<string, Record<string, { before: unknown; after: unknown; delta: number }>> = {};
  // The game's categories. PoE1 keeps its categories as before resources was added (every PoE1
  // diff summary keeps its shape); PoE2 uses its own, resources (Spirit) included.
  for (const [cat, keys] of Object.entries(STAT_CATEGORIES[game])) {
    if (game === 'poe1' && cat === 'resources') continue;
    const bucket: Record<string, { before: unknown; after: unknown; delta: number }> = {};
    for (const key of keys) {
      const d = result.diff[key];
      if (d) bucket[key] = d;
    }
    if (Object.keys(bucket).length > 0) summary[cat] = bucket;
  }
  return {
    diff: summary,
    keyDeltas: keyDeltas(result.diff),
    ...(result.ignoredMods !== undefined ? { ignoredMods: result.ignoredMods } : {}),
    ...(result.note !== undefined ? { note: result.note } : {}),
  };
}

function summarizeComparison(result: ComparisonResult): unknown {
  return {
    baseline: {
      slot: result.baseline.item.slot,
      itemId: result.baseline.item.itemId,
      hasItem: result.baseline.item.itemText !== null,
      keyStats: keyStats(result.baseline.stats),
      ...(result.flaskSlotActive !== undefined ? { slotActive: result.flaskSlotActive } : {}),
    },
    ...(result.activated ? { activated: true, note: 'The slot is inactive in the build; the candidates were evaluated with it active (the baseline is the build as it is).' } : {}),
    ...(result.note !== undefined ? { note: result.note } : {}),
    candidates: result.candidates.map((c) => ({
      index: c.index,
      error: c.error,
      ...(c.userError ? { userError: true } : {}),
      ...(c.ignoredMods ? { ignoredMods: c.ignoredMods } : {}),
      keyDeltas: c.error ? null : keyDeltas(c.diff),
      stats: c.stats,
      diff: c.diff,
    })),
    bestForDPS: result.bestForDPS,
    bestForEHP: result.bestForEHP,
    bestForLife: result.bestForLife,
  };
}

tools.engine<Record<string, never>>(
  'list_valid_slots',
  {
    description:
      WEAPON_SLOTS +
      'List all currently valid equipment slot names along with whether each slot is occupied. Slots Path of Building hides on this passive tree are left out: the Wickerman slots (Head, Body, Arm, Leg) appear only on 3.30 trees, Graft 1/2 only on 3.27 trees. ' +
      'Flask slots carry `active` (Path of Building applies a flask or tincture only while its slot is active; set_flask_active changes it). Abyssal sockets ("<slot> Abyssal Socket N") are listed only where the item in their `parentSlot` has them. ' +
      'Path of Exile 2: Flask 1 takes Life flasks and Flask 2 Mana flasks; charm slots (Charm 1-3, and up to Charm 6 while the build has that many charm slots) carry `active` like flask slots; Arm / Leg slots take Transcendent limbs; gear jewel sockets ("<slot> Jewel Socket N", with `parentSlot`) are listed only where the item in that slot has N jewel sockets; every row has a `kind`, and Ring 3 (and its sockets) a note while Path of Building hides it. ' +
      'Every passive-tree jewel socket ("Jewel <nodeId>") is listed with `allocated`: a jewel in an unallocated socket counts for nothing (allocate it with allocate_nodes). A socket a cluster jewel adds that is not on the tree yet also has `requiresClusterIn` (the socket where a cluster jewel with jewel sockets must go first).',
    inputSchema: {},
  },
  async (_args, session) => {
    const listing = await session.validSlotsWithWeaponSets();
    return { count: listing.slots.length, ...listing };
  },
);

tools.engine<{ slot: string }>(
  'get_item_in_slot',
  {
    description:
      'Get the full item text (`raw`) and the parsed mods (rolled values, as list_equipped_items gives them) of whatever is equipped in a slot. Returns null when the slot is empty.',
    inputSchema: {
      slot: z.string().min(1).describe('Equipment slot name (e.g. "Ring 1", "Body Armour").'),
    },
  },
  async ({ slot }, session) => {
    const item = await session.getItemInSlot(slot);
    if (!item) return { slot, empty: true, item: null };
    const { implicits = [], explicits = [], enchants = [], ...rest } = item;
    return {
      slot,
      empty: false,
      item: { ...rest, implicits: implicits.map(compactMod), explicits: explicits.map(compactMod), enchants: enchants.map(compactMod) },
    };
  },
);

tools.engine<{ slot: string; itemText: string }>(
  'swap_item',
  {
    description:
      'A note flags inactive weapon slots and main-skill overrides. Equip an item in a slot and return the before/after stat diff. PERMANENTLY mutates the build (use undo_last_change to revert). The replaced item stays in the build\'s item list, unequipped (as in PoB\'s UI), until undo_last_change, reset_build or a new load_build. An item that cannot go in the slot, a slot Path of Building hides on this passive tree (see list_valid_slots), or text Path of Building cannot parse, is refused without changing anything. `ignoredMods` lists the item\'s mod lines Path of Building does not count (misspelled, unsupported, or an anoint this tree does not have): the diff leaves them out. A jewel can go in an unallocated passive-tree socket (PoB\'s UI hides such sockets, but a build can hold a jewel there) and counts for nothing until the socket is allocated; the result then carries a `note` saying what to do (for a socket a cluster jewel adds: socket that cluster jewel first). Likewise a flask or tincture equipped in an inactive flask slot does nothing until the slot is turned on (set_flask_active); the `note` says so. Path of Exile 2: the same holds for a charm in an inactive charm slot, and the `note` also says when more charms are active than the build has charm slots; item text may start with an `Item Class:` line and carry PoE2 lines (`Sockets: S S` with `Rune:` lines, `Sockets: J`, `Charm Slots:`, `Spirit:`).',
    inputSchema: {
      slot: z.string().min(1).describe('Equipment slot name.'),
      itemText: z
        .string()
        .min(1)
        .describe('Full item text in PoB format (rarity, name, base, mods). Viscera items copied from the game (first line "Item Class: Viscera") need no Rarity line.'),
    },
  },
  async ({ slot, itemText }, session) => {
    validateSlot(slot);
    validateItemText(itemText);
    const result = await session.swapItemWithDiff(slot, itemText);
    return summarizeStatDiff(result, session.game);
  },
);

tools.engine<{ slot: string }>(
  'unequip_item',
  {
    description:
      'A note flags inactive weapon slots and main-skill overrides. Remove the item from a slot and return the before/after stat diff. PERMANENTLY mutates the build (use undo_last_change to revert). Also works on a slot Path of Building hides on this passive tree (see list_equipped_items).',
    inputSchema: {
      slot: z.string().min(1).describe('Equipment slot name to clear.'),
    },
  },
  async ({ slot }, session) => {
    validateSlot(slot);
    const result = await session.unequipItemWithDiff(slot);
    return summarizeStatDiff(result, session.game);
  },
);

tools.engine<{ slot: string; items: string[]; activate?: boolean }>(
  'compare_items',
  {
    description:
      "Compare 2-5 candidate items in a slot against the currently equipped item. Each candidate is equipped as swap_item would (an off-hand or abyss jewels it cannot keep are emptied) and evaluated through Path of Building's own calculator without changing the build (passive-tree jewel sockets, skill-granting items and PoE2 weapon slots with skill reconciliation take a full recalculation). A candidate that does not fit the slot or cannot be parsed gets an `error`; the others are still compared. A candidate's `ignoredMods` lists its mod lines Path of Building does not count (misspelled, unsupported, or an anoint this tree does not have): its numbers leave them out. Read-only: nothing is pushed to undo. A slot Path of Building hides on this passive tree (see list_valid_slots) is refused, and so is an unallocated passive-tree jewel socket (a jewel there counts for nothing; allocate it first with allocate_nodes). An inactive flask slot is refused too (PoB would not apply the flask or tincture) unless `activate: true`, which evaluates the candidates with the slot turned on (the result then has `activated: true`; the baseline is the build as it is); flask slots report `slotActive`. Path of Exile 2: charm slots work like flask slots; a candidate that leaves more charms active than the build has charm slots (a charm, a belt with fewer Charm Slots, or any item while the build is already over that limit) gets an `error` (PoB would leave some of those charms out).",
    inputSchema: {
      slot: z.string().min(1).describe('Equipment slot to compare in.'),
      items: z
        .array(z.string())
        .min(2)
        .max(5)
        .describe('Array of 2-5 item texts to compare (PoB format). Viscera items copied from the game (first line "Item Class: Viscera") need no Rarity line.'),
      activate: z
        .boolean()
        .optional()
        .describe('Flask slots (and charm slots on Path of Exile 2) only: evaluate the candidates with the slot active (needed when it is inactive; set_flask_active commits it).'),
    },
  },
  async ({ slot, items, activate }, session) => {
    validateSlot(slot);
    // Per-item validation is deliberately not run here; compareItems
    // captures per-candidate failures into its results, which lets a
    // partially-bad batch still surface useful diffs for the good entries.
    const result = await session.compareItems(slot, items, activate);
    return summarizeComparison(result);
  },
);

tools.engine<Record<string, never>>(
  'undo_last_change',
  {
    description:
      'Undo the most recent build mutation (swap_item, unequip_item, set_config, allocate_nodes, deallocate_nodes, apply_changes, create_socket_group, delete_socket_group, set_main_skill, set_character_level, set_ascendancy, set_weapon_set, set_flask_active, set_attribute_nodes or convert_tree_to_latest). Returns the stats after undo.',
    inputSchema: {},
  },
  async (_args, session) => {
    const stats = await session.undoLastChange();
    return { status: 'reverted', stats };
  },
);

// ---------------------------------------------------------------------------
// Phase 4 tools: passive tree analysis
// ---------------------------------------------------------------------------

/** get_passive_tree's default: node stats only for keystones, notables and masteries (their chosen effect). */
function compactTree(tree: PassiveTreeInfo): unknown {
  const named = (n: { id: number; name: string; stats?: string[] }) => ({ id: n.id, name: n.name, stats: n.stats ?? [] });
  return {
    summary: tree.summary,
    keystones: tree.keystones.map(named),
    notables: tree.notables.map(named),
    allocatedNodes: tree.allocatedNodes.map((n) => ({
      id: n.id,
      name: n.name,
      type: n.type,
      ...(n.ascendancyName ? { ascendancyName: n.ascendancyName } : {}),
      ...(n.isMastery || n.type === 'Mastery' ? { effect: n.effect, stats: n.stats ?? [] } : {}),
      ...(n.weaponSet !== undefined ? { weaponSet: n.weaponSet } : {}),
      ...(n.attribute !== undefined ? { attribute: n.attribute } : {}),
      ...(n.choice !== undefined ? { choice: n.choice } : {}),
    })),
    ...(tree.masteryOptions ? { masteryOptions: tree.masteryOptions } : {}),
  };
}

tools.engine<{ detail?: 'summary' | 'full'; masteries?: Array<string | number> }>(
  'get_passive_tree',
  {
    description:
      'Return the passive tree state: point counts and class info (`summary`), active keystones and allocated notables with their stats, and every allocated node (`allocatedNodes`: id, name, type; allocated masteries also carry `effect`, the chosen effect id, and `stats`, its text). ' +
      'PoE2: `summary.weaponSets` gives the points spent in each available weapon set and their budget (`maxPoints` each), each weapon-set node carries `weaponSet` (1 / 2 / 3), each attribute node its `attribute` ("str" / "dex" / "int") and each choice node its `choice`. ' +
      '`detail: "full"` returns every allocated node with all its fields and stats. ' +
      '`masteries` (node ids or mastery names, e.g. "Life Mastery") adds `masteryOptions`: per mastery node its id, name, `allocated`, the chosen `effect`, `points` (path cost when unallocated) or `reachable: false`, and `options` [{effect, stats, takenBy?}] (takenBy: another mastery that has that effect chosen; each effect can be chosen once). ' +
      `A name lists every mastery of that name (allocated ones first, then the cheapest; at most 12, then {name, more}). Choose effects with allocate_nodes / evaluate_changes / apply_changes \`masteries\`.`,
    inputSchema: {
      detail: detailSchema.optional().describe('"summary" (default) or "full" (every allocated node with its stats and flags).'),
      masteries: z
        .array(z.union([z.number().int(), z.string().min(1)]))
        .min(1)
        .max(20)
        .optional()
        .describe('[PoE1 only] Mastery node ids or names whose effect options to list.'),
    },
  },
  async ({ detail, masteries }, session) => {
    const tree = await session.getPassiveTree(masteries);
    return detail === 'full' ? tree : compactTree(tree);
  },
);

tools.engine<Record<string, never>>(
  'convert_tree_to_latest',
  {
    description:
      "Convert the build's active passive tree to Path of Building's latest tree version (keeping a ruthless/alternate tree sub-type, like PoB's own convert button), so node advice targets the current league. PERMANENTLY mutates the build (use undo_last_change to revert). Reports the old/new tree version, allocated node and point counts, `lostNodes` (allocated before, not after), `changedNodes` (still allocated but renamed on the new tree), `droppedMasteries` (selections the new tree no longer offers on that node), `droppedTattoos` (PoE1: tattoos the new tree lacks) and key stat deltas. " +
      'PoE2 reports `droppedAttributeChoiceCount` / `droppedAttributeChoices` / `droppedAttributeChoicesOmitted` (attribute node choices and choice node options the new tree lacks) instead of the tattoo fields, `campaignNote` when the new tree holds the campaign rewards as nodes, and `classChanged` / `ascendancyChanged` when the new tree has no such class or ascendancy. ' +
      'Each list is capped at 50 with a total count and an omitted count. A build already on the latest tree is left unchanged.',
    inputSchema: {},
  },
  async (_args, session) => {
    const result = await session.convertTreeToLatest();
    if (!result.converted) {
      return {
        status: 'already-latest',
        treeVersion: result.fromVersion,
        message: `The build is already on the latest tree (${result.fromVersion}); nothing was changed.`,
      };
    }
    const { before: _before, after: _after, diff, ...rest } = result;
    return {
      status: 'converted',
      ...rest,
      keyDeltas: keyDeltas(diff),
      undo: 'Call undo_last_change to return to the previous tree version.',
    };
  },
);

tools.engine<{
  allocate?: Array<string | number>;
  deallocate?: Array<string | number>;
  weaponSet?: WeaponSet;
  attribute?: AttributeKey;
  attributes?: AttributeChoice[];
}>(
  'simulate_passive_change',
  {
    description:
      "Temporarily allocate or deallocate passive nodes and return the stat diff. Allocating a node also allocates its path from the allocated tree; deallocating a node also removes the nodes that depend on it. Validates that the resulting tree is connected. A request that allocates exactly one node (and deallocates none) on a connected tree is evaluated through Path of Building's own calculator without changing the build; every other request is applied, recalculated and the tree restored exactly. The whole request is checked first and refused with an error (nothing changes) if any node is unknown, cannot be allocated because no path from the allocated tree reaches it (e.g. another class's ascendancy), is a second option of the same choice node, or, for deallocation, is not allocated or is a class start. A node name resolves among the nodes the change can apply to (unallocated ones to allocate, allocated ones to deallocate); a name several of them share (e.g. \"Strength\") is refused with the candidate ids, so pass ids for those. At most 50 nodes in each list." +
        ' ' + CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      allocate: z
        .array(z.union([z.string().min(1), z.number().int()]))
        .max(50)
        .optional()
        .describe('Node names (e.g. "Resolute Technique") or numeric node IDs to allocate.'),
      deallocate: z
        .array(z.union([z.string().min(1), z.number().int()]))
        .max(50)
        .optional()
        .describe('Node names or numeric node IDs to deallocate.'),
      weaponSet: weaponSetArg.optional(),
      attribute: attributeArg.optional(),
      attributes: attributesArg(true).optional(),
    },
  },
  async ({ allocate, deallocate, ...treeOpts }, session) => {
    const result = await session.simulatePassiveChange(allocate ?? [], deallocate ?? [], treeOptionsOf(treeOpts));
    return {
      valid: result.valid,
      validationErrors: result.validationErrors,
      keyDeltas: keyDeltas(result.statDiff),
      statDiff: result.statDiff,
    };
  },
);

const nodeRefsSchema = z
  .array(z.union([z.string().min(1), z.number().int()]))
  .min(1)
  .max(50);

/** Passive and ascendancy points a set of nodes costs, as PoB's CountAllocNodes counts them (`pointCost`). */
function pointCounts(nodes: TreeEditNode[]): { points: number; ascendancyPoints: number } {
  return {
    points: nodes.filter((n) => n.pointCost === 'passive').length,
    ascendancyPoints: nodes.filter((n) => n.pointCost === 'ascendancy').length,
  };
}

function treeEditResponse(result: TreeEditResult, verb: 'allocated' | 'deallocated', game: Game): unknown {
  const node = (n: TreeEditNode) => ({
    id: n.id,
    name: n.name,
    type: n.type,
    ...(n.ascendancyName ? { ascendancyName: n.ascendancyName } : {}),
    ...(n.weaponSet !== undefined ? { weaponSet: n.weaponSet } : {}),
    ...(n.attribute !== undefined ? { attribute: n.attribute } : {}),
    ...(n.choice !== undefined ? { choice: n.choice } : {}),
  });
  const s = result.summary;
  const changed = verb === 'allocated' ? result.added : result.removed;
  const cost = pointCounts(changed);
  if (result.unchanged) {
    return { status: 'unchanged', masteries: result.masteries ?? [], message: 'Every mastery already has that effect; nothing was changed or pushed to undo.' };
  }
  return {
    status: verb,
    ...(verb === 'allocated' ? { added: result.added.map(node) } : {}),
    ...(result.removed.length > 0 ? { removed: result.removed.map(node) } : {}),
    ...(result.masteries && result.masteries.length > 0 ? { masteries: result.masteries } : {}),
    ...(result.weaponSetChanged ? { weaponSetChanged: result.weaponSetChanged } : {}),
    ...(result.attributeChanged ? { attributeChanged: result.attributeChanged } : {}),
    ...(verb === 'allocated'
      ? { pointsUsed: cost.points, ascendancyPointsUsed: cost.ascendancyPoints }
      : { pointsRefunded: cost.points, ascendancyPointsRefunded: cost.ascendancyPoints }),
    points: {
      used: s.totalPoints,
      max: s.maxNormalPoints,
      remaining: s.maxNormalPoints - s.totalPoints,
      ascendancyUsed: s.ascendancyPoints,
      ascendancyMax: s.maxAscendancyPoints,
      ...(s.weaponSets ? { weaponSets: s.weaponSets } : {}),
    },
    ...(summarizeStatDiff(result, game) as object),
    undo: 'Call undo_last_change to revert this change.',
  };
}

tools.engine<{
  nodes?: Array<string | number>;
  masteries?: ProbeMasteryChoice[];
  weaponSet?: WeaponSet;
  attribute?: AttributeKey;
  attributes?: AttributeChoice[];
}>(
  'allocate_nodes',
  {
    description:
      "Allocate passive nodes in the build, each together with its shortest path from the allocated tree (as clicking it in PoB, simulate_passive_change and find_best_next_nodes do), and return the nodes added, the points used, the tree's point totals and the before/after stat diff. PERMANENTLY mutates the build (use undo_last_change to revert; export_build includes the change). " +
      '`masteries` [{node, effect}] allocates masteries (with their path, after `nodes`) with the chosen effect, or switches an allocated mastery to another effect (to clear a mastery, deallocate it with deallocate_nodes); get_passive_tree `masteries` lists the effect ids. ' +
      'The whole request is checked first and refused with an error (nothing changes) if any node is unknown, already allocated, a mastery listed in `nodes`, listed twice, cannot be allocated because no path from the allocated tree reaches it, or is a second option of the same choice node, or a mastery effect is not offered by that mastery or already chosen on another one. ' +
      'A node name resolves among the unallocated nodes a path reaches; a name several of them share (e.g. "Strength") is refused with the candidate ids, so pass ids for those (a mastery name, e.g. "Life Mastery", picks the allocated mastery that has the effect, else the only allocated one of that name, else the only reachable one; pass an id to allocate a second one); masteries that already have their effect alone return `status: "unchanged"` and push nothing. `removed` lists any node the change deallocated (another option of a choice node); `masteries` the masteries given an effect (with `previousEffect` when switched). At most 50 nodes and 20 masteries. ' +
      'PoE2: `weaponSet` allocates in weapon set 1, 2 or 3 (when available) and `attribute` / `attributes` choose the attribute nodes\' attributes; nodes carry `weaponSet` / `attribute`, `points.weaponSets` the weapon-set totals, and `weaponSetChanged` lists allocated weapon-set nodes a main-tree path through them moved to the main tree (as in Path of Building), `attributeChanged` allocated attribute nodes the allocation switched.',
    inputSchema: {
      nodes: z
        .array(z.union([z.string().min(1), z.number().int()]))
        .max(50)
        .optional()
        .describe('Node names (e.g. "Resolute Technique") or numeric node IDs to allocate.'),
      masteries: masteriesSchema.optional().describe(`[PoE1 only] ${masteriesSchema.description ?? ''}`),
      weaponSet: weaponSetArg.optional(),
      attribute: attributeArg.optional(),
      attributes: attributesArg(false).optional(),
    },
  },
  async ({ nodes, masteries, ...treeOpts }, session) =>
    treeEditResponse(await session.allocateNodes(nodes ?? [], masteries ?? [], treeOptionsOf(treeOpts)), 'allocated', session.game),
);

tools.engine<{ nodes: Array<string | number> }>(
  'deallocate_nodes',
  {
    description:
      "Deallocate passive nodes in the build, each together with every node that depends on it (as in PoB), and return the nodes removed, the points refunded, the tree's point totals and the before/after stat diff. PERMANENTLY mutates the build (use undo_last_change to revert; export_build includes the change). " +
      'The whole request is checked first and refused with an error (nothing changes) if any node is unknown, not allocated, a class start or listed twice. A node name resolves among the allocated nodes; a name several of them share is refused with the candidate ids. At most 50 nodes.',
    inputSchema: {
      nodes: nodeRefsSchema.describe('Node names or numeric node IDs to deallocate.'),
    },
  },
  async ({ nodes }, session) => treeEditResponse(await session.deallocateNodes(nodes), 'deallocated', session.game),
);

registerBuildEditTools(tools, summarizeStatDiff);
registerPoE2TreeTools(tools, summarizeStatDiff);

const rankBySchema = z.enum(['perPoint', 'total']);

tools.engine<{
  count?: number;
  optimizeFor?: string;
  includeJewelSockets?: boolean;
  maxPoints?: number;
  rankBy?: 'perPoint' | 'total';
  weaponSet?: WeaponSet;
  attribute?: AttributeKey;
}>(
  'find_best_next_nodes',
  {
    description:
      "Rank unallocated passive nodes by how much allocating each one (together with its cheapest path from the allocated tree, as clicking it in PoB does) improves the chosen stat. Every node whose path costs at most `maxPoints` points is evaluated through Path of Building's own calculator (a few seconds; the build never changes); ascendancy nodes, masteries and class starts are skipped, jewel sockets unless `includeJewelSockets`. Each ranking gives `pointsCost`, `delta` (total change of the stat), `deltaPerPoint`, the `path` (node ids and names, tree side first, the node last) and `tradeoffs` (losses in the other kind of stat). `rankBy: \"perPoint\"` (default) ranks by delta per point, `\"total\"` by delta. Nodes that need a full recalculation (cluster jewel nodes, jewel sockets holding a jewel, skill-granting nodes) are capped at the " + MAX_SEARCH_FALLBACKS + " with the fewest points per call; any others are not ranked and are listed in `skipped` (with their points and the reason)." +
        ' ' + CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      count: z.number().int().positive().max(50).optional().describe('Top-N to return (default 10).'),
      optimizeFor: z
        .string()
        .optional()
        .describe('Stat key to optimize (default "CombinedDPS"). Examples: "Life", "TotalEHP", "ManaRegen".'),
      includeJewelSockets: z
        .boolean()
        .optional()
        .describe('Include jewel sockets (default false — they have global radius effects).'),
      maxPoints: z
        .number()
        .int()
        .min(1)
        .max(MAX_MAX_POINTS)
        .optional()
        .describe(`Largest path cost in passive points to consider (default ${DEFAULT_MAX_POINTS}, max ${MAX_MAX_POINTS}); 1 = only nodes next to the allocated tree.`),
      rankBy: rankBySchema.optional().describe('"perPoint" (default): gain per point spent; "total": total gain.'),
      weaponSet: weaponSetSchema
        .optional()
        .describe('[PoE2 only] Rank nodes allocated in set 1, set 2 or an unlocked set 3 (paths through the main tree and that set; keystones and jewel sockets are not candidates there). Omitted: the main tree.'),
      attribute: attributeSchema
        .optional()
        .describe('[PoE2 only] The attribute ("str" / "dex" / "int") the attribute nodes of every path get. Omitted: path attribute nodes get Path of Building\'s default (Strength), and an attribute node itself is tried as each attribute and ranked by the best (its ranking names it in `attribute`).'),
    },
  },
  async ({ count, optimizeFor, includeJewelSockets, maxPoints, rankBy, weaponSet, attribute }, session) => {
    const target = optimizeFor ?? 'CombinedDPS';
    const result = await session.findBestNextNodes(
      count ?? 10,
      target,
      includeJewelSockets ?? false,
      maxPoints ?? DEFAULT_MAX_POINTS,
      rankBy ?? 'perPoint',
      { ...(weaponSet !== undefined ? { weaponSet } : {}), ...(attribute !== undefined ? { attribute } : {}) },
    );
    return {
      optimizeFor: target,
      maxPoints: maxPoints ?? DEFAULT_MAX_POINTS,
      rankBy: rankBy ?? 'perPoint',
      ...(weaponSet !== undefined ? { weaponSet } : {}),
      evaluated: result.evaluated,
      count: result.rankings.length,
      rankings: result.rankings,
      ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
    };
  },
);

tools.engine<{ count?: number; optimizeFor?: string; rankBy?: 'perPoint' | 'total' }>(
  'find_worst_allocated_nodes',
  {
    description:
      "Find the least valuable allocated passive nodes: each allocated node (normal, notable, keystone, or empty jewel socket; not ascendancy nodes, masteries or class starts) is removed together with every node that depends on it (as deallocating it in PoB does) and evaluated through Path of Building's own calculator (a few seconds; the build never changes). Each ranking gives `lossIfRemoved` (drop of the stat), `pointsRefunded`, `lossPerPoint`, and `removedNodes` (ids and names, the node first; at most 25 listed, `removedNodeCount` has the total). `rankBy: \"perPoint\"` (default) lists the lowest loss per refunded point first, `\"total\"` the lowest total loss. Jewel sockets holding a jewel are never candidates themselves. Nodes whose removal needs a full recalculation (cluster jewel nodes, skill-granting nodes, and nodes whose dependents include a jewel socket holding a jewel) are evaluated after the others and capped at " + MAX_SEARCH_FALLBACKS + " per call, picked by a heuristic: alternately the lowest `minLossEstimate` per refunded point (in total for `rankBy: \"total\"`; the largest loss among the evaluated nodes their removal also removes, an estimate, not a bound) and, for nodes with no evaluated dependent (no estimate), the largest refund. Any others are not ranked and are listed in `skipped` with their points, estimate (when there is one) and reason, so a skipped node can still be among the least valuable." +
        ' ' + CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      count: z.number().int().positive().max(50).optional().describe('Top-N to return (default 10).'),
      optimizeFor: z
        .string()
        .optional()
        .describe('Stat key to evaluate value by (default "CombinedDPS").'),
      rankBy: rankBySchema.optional().describe('"perPoint" (default): loss per refunded point; "total": total loss.'),
    },
  },
  async ({ count, optimizeFor, rankBy }, session) => {
    const target = optimizeFor ?? 'CombinedDPS';
    const result = await session.findWorstAllocatedNodes(count ?? 10, target, rankBy ?? 'perPoint');
    return {
      optimizeFor: target,
      rankBy: rankBy ?? 'perPoint',
      evaluated: result.evaluated,
      count: result.rankings.length,
      rankings: result.rankings,
      ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
    };
  },
);

tools.engine<{ keystone: string }>(
  'evaluate_keystone',
  {
    description:
      "Toggle a keystone (add it with its path from the allocated tree if not allocated; remove it with the nodes depending on it if allocated) and return the full stat diff, evaluated through Path of Building's own calculator without changing the build. A keystone no path reaches is an error." +
        ' ' + CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      keystone: z
        .string()
        .min(1)
        .describe('Keystone name (e.g. "Resolute Technique", "Chaos Inoculation", "Mind Over Matter").'),
    },
  },
  async ({ keystone }, session) => {
    const result = await session.evaluateKeystone(keystone);
    return {
      keystone: result.keystone,
      currentlyAllocated: result.currentlyAllocated,
      action: result.action,
      nodeStats: result.nodeStats,
      keyDeltas: keyDeltas(result.statDiff),
      statDiff: result.statDiff,
    };
  },
);

// ---------------------------------------------------------------------------
// Phase 5 tools: skill gems
// ---------------------------------------------------------------------------

/** PoE2 gem fields list_skill_groups keeps in its summary (lua/poe2/skills.lua; absent on PoE1). */
const POE2_GEM_SUMMARY_FIELDS = ['family', 'isLineage', 'superseded', 'corrupted', 'corruptLevel', 'statSets', 'statSet', 'spiritReservation'] as const;

/** A gem with its index, name, level and quality, plus disabled / count / error (and the PoE2 fields) only when they apply. */
function compactGem(gem: SkillGemInstance): Record<string, unknown> {
  const out: Record<string, unknown> = {
    index: gem.index,
    name: gem.name,
    level: gem.level,
    quality: gem.quality,
    ...(gem.enabled ? {} : { enabled: false }),
    ...(gem.count !== undefined && gem.count !== 1 ? { count: gem.count } : {}),
    ...(gem.errMsg ? { errMsg: gem.errMsg } : {}),
  };
  for (const key of POE2_GEM_SUMMARY_FIELDS) {
    if (gem[key] !== undefined) out[key] = gem[key];
  }
  return out;
}

tools.engine<{ detail?: 'summary' | 'full' }>(
  'list_skill_groups',
  {
    description:
      'List every socket group (skill setup) with active gems, support gems, slot, label, and which group is the main skill. ' +
      'Each gem has its `index` in the group (the 1-based index swap_gem and evaluate_changes take), name, level and quality, plus `enabled: false` / `count` / `errMsg` only when they apply; ' +
      '`detail: "full"` returns every gem field (gem and skill ids, color, isSupport). ' +
      'Path of Exile 2: `source` identifies granted groups such as Default Attack. Gems can show `family`, `isLineage`, `superseded` (replaced by a later support of that family), `corrupted` / `corruptLevel`, `statSets` and selected `statSet` (change via set_main_skill), and `spiritReservation`. PoB reports lineage and skill slot conflicts in `warnings`.',
    inputSchema: {
      detail: detailSchema.optional().describe('"summary" (default) or "full" (every gem field).'),
    },
  },
  async ({ detail }, session) => {
    const { groups, warnings } = await session.listSkillGroupsReport();
    const gems = (list: SkillGemInstance[]) => (detail === 'full' ? list : list.map(compactGem));
    const formatted = groups.map((g) => ({
      index: g.index,
      label: g.label,
      slot: g.slotName,
      enabled: g.enabled,
      isMainSkill: g.isMainGroup,
      ...(session.game === 'poe2' && g.source ? { source: g.source } : {}),
      activeGems: gems(g.gems.filter((gem) => !gem.isSupport)),
      supportGems: gems(g.gems.filter((gem) => gem.isSupport)),
    }));
    return { count: formatted.length, groups: formatted, ...(warnings ? { warnings } : {}) };
  },
);

tools.engine<{ name: string }>(
  'lookup_gem',
  {
    description:
      'Look up a gem by name (active or support). Returns what it does as Path of Building\'s tooltip shows it (`description`, and `stats`: cost, cooldown, multipliers and stat lines at `naturalMaxLevel`, quality 0), tags, color, requirements, max level, and whether it is a support / vaal / awakened gem. ' +
      "Path of Exile 2 (no vaal / awakened flags): `gemType`, `family` / `familyIds` (a support's family: Path of Building applies one support of a family per group, the later one), `tier` (a support's tier from its name, e.g. Pierce II = 2), `gemTier`, `weaponRequirements`, `isLineage`, `isMeta`, `maxLevel` (levels Path of Building has; supports have one), an active gem's `statSets` labels and `spiritReservation`.",
    inputSchema: {
      name: z.string().min(1).describe('Gem name. Fuzzy abbreviations supported (e.g. "Mlts" → Multistrike).'),
    },
  },
  async ({ name }, session) => {
    return session.getGemByName(name, true);
  },
);

tools.engine<{ activeSkillTags?: string[]; includeAwakened?: boolean; activeSkill?: string; detail?: 'names' | 'full' }>(
  'list_available_supports',
  {
    description:
      'List support gems. Use `detail: "names"` for a compact string list or omit it for full metadata. ' +
      'Filter by `activeSkill` for PoB compatibility (as in find_optimal_links), `activeSkillTags` for coarse tag overlap, or both. ' +
      'PoE2 metadata includes family, tier and lineage (see lookup_gem). PoE2 refuses `includeAwakened: true`.',
    inputSchema: {
      detail: z.enum(['names', 'full']).optional().describe('Return supports as names or full gem records (default).'),
      activeSkillTags: z
        .array(z.string().min(1))
        .optional()
        .describe('Tags to require on the support (e.g. ["spell","cold"]). Support must share at least one tag.'),
      includeAwakened: z.boolean().optional().describe('[PoE1 only] Include Awakened variants (default false).'),
      activeSkill: z.string().min(1).optional().describe('Active skill gem name: only supports PoB lets support it.'),
    },
  },
  async ({ activeSkillTags, includeAwakened, activeSkill, detail }, session) => {
    const supports = await session.getAvailableSupports(activeSkillTags, includeAwakened ?? false, activeSkill, detail ?? 'full');
    return { count: supports.length, supports };
  },
);

tools.engine<{ skillGroupIndex: number; gemIndex: number; newGemName: string; level?: number; quality?: number }>(
  'swap_gem',
  {
    description:
      "Swap a single gem in a skill group (as PoB does: the new gem keeps the old one's level, quality and corruption unless given) and return the stat diff, evaluated through Path of Building's own calculator in milliseconds; the build never changes and nothing is pushed to undo. An unknown gem or bad index is an error. " +
      "Path of Exile 2: a kept level the new gem does not have (e.g. a level 20 skill gem replaced by a support, which has one level) becomes the new gem's natural maximum, reported as `levelChanged` {from, to}; a level given that the gem lacks is refused. A support of the same family as another support in the group is reported in `supersedes` (earlier ones it replaces) or `supersededBy` (later ones that replace it: it then does nothing), with a `note`.",
    inputSchema: {
      skillGroupIndex: z.number().int().positive().describe('1-based index from list_skill_groups.'),
      gemIndex: z.number().int().positive().describe('1-based index of the gem within the group.'),
      newGemName: z.string().min(1).describe('Replacement gem name.'),
      level: z.number().int().min(1).max(40).optional().describe('Gem level (default keeps current).'),
      quality: z.number().int().min(0).max(40).optional().describe('Gem quality (default keeps current).'),
    },
  },
  async ({ skillGroupIndex, gemIndex, newGemName, level, quality }, session) => {
    const result = await session.swapGemWithDiff(skillGroupIndex, gemIndex, newGemName, level, quality);
    return {
      ...(summarizeStatDiff(result, session.game) as object),
      ...(result.levelChanged ? { levelChanged: result.levelChanged } : {}),
      ...(result.supersedes ? { supersedes: result.supersedes } : {}),
      ...(result.supersededBy ? { supersededBy: result.supersededBy } : {}),
    };
  },
);

tools.engine<{ skillGroupIndex: number; candidates: string[] }>(
  'compare_supports',
  {
    description:
      "Identify the weakest enabled support in a skill group (the smallest CombinedDPS loss when removed) and rank candidate replacements (each at level 20 / quality 20 in its place) by resulting DPS, evaluated through Path of Building's own calculator in milliseconds; the build never changes. A candidate PoB refuses (e.g. an unknown gem name) is listed with its `error` and null `dps` / `dpsDelta`, after the others. " +
      "Path of Exile 2: candidates go in at their one level and quality 0, and a candidate of the same support family as supports in the group (e.g. Pierce II for Pierce I) is tested in the place of the last of them instead of the weakest one's, reported as `replaces` {name, gemIndex}, and earlier ones of that family it supersedes as `supersedes` (Path of Building applies only the last support of a family in a group)." +
        ' ' + CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      skillGroupIndex: z.number().int().positive().describe('1-based index of the skill group.'),
      candidates: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe('1-10 candidate support gem names (e.g. ["Brutality","Melee Physical Damage"]).'),
    },
  },
  async ({ skillGroupIndex, candidates }, session) => {
    return session.compareSupports(skillGroupIndex, candidates);
  },
);

tools.engine<{ skillGroupIndex: number; gemIndex: number; levels?: number[] }>(
  'evaluate_gem_levels',
  {
    description:
      "Show how DPS scales with gem level for a specific gem, evaluated through Path of Building's own calculator in milliseconds (the build never changes). Default tests the current level -1 through +4 (capped at 24; Path of Exile 2: at the gem's last level, and a support gem, which has one level, gets [1] and a `note`); pass `levels` to override. A level PoB refuses (PoE2: one the gem does not have) has its `error` and null `dps` / `dpsDelta`.",
    inputSchema: {
      skillGroupIndex: z.number().int().positive().describe('1-based skill group index.'),
      gemIndex: z.number().int().positive().describe('1-based gem index within the group.'),
      levels: z
        .array(z.number().int().min(1).max(40))
        .optional()
        .describe('Explicit list of levels to test.'),
    },
  },
  async ({ skillGroupIndex, gemIndex, levels }, session) => {
    const { scaling, note } = await session.evaluateGemLevelReport(skillGroupIndex, gemIndex, levels);
    return { count: scaling.length, scaling, ...(note ? { note } : {}) };
  },
);

tools.engine<{ activeSkill: string; availableSlots: number; constraints?: string[]; topN?: number }>(
  'find_optimal_links',
  {
    description:
      "Find the best support gem combination for an active skill in its own skill group, else in the main group (`mainGroup` names the group; its gems are replaced by the active skill, the locked `constraints` and the candidates, each at its natural maximum level capped at 20, e.g. 3 for Empower, and quality 20), evaluated through Path of Building's own calculator; the build never changes. Every support PoB's own compatibility check lets support the skill (after the locked supports add their skill types; Awakened gems left out) is scored alone, then combinations of the best `topN` are searched: exhaustively when they fit the budget (" + EXHAUSTIVE_BUDGET + " combinations), otherwise exhaustively over the best singles the budget allows and then improved by pairwise swaps with the rest of the pool (at most " + MAX_COMBINATIONS + " combinations in all). About 1-3 seconds for a 6-link. Returns `bestCombination`, `bestDPS`, `baselineDPS` (that skill in the build as it is; when the build does not have it enabled, the current main skill, and `note` says so) and `dpsDelta`, `statChanges` (what the best combination changes besides DPS, against `statChangesFrom`: uses per second as Speed, Cooldown, costs, Life, TotalEHP, ...), `warnings` (the ranking is by DPS alone: a combination that leaves the skill at most half its uses per second is flagged with the support that causes it, and `fasterAlternative` is the best combination without such a drop; pass both on), `bestGroup` (the evaluated group with levels), the `mainGroup` replaced, `singleSupportDPS` (the pool), `topAlternatives` (each with `speed`), and `search` (method, supports and combinations evaluated, skipped supports). " +
      "Path of Exile 2: the links are the support gems socketed in the skill gem, so `availableSlots` is at most " + POE2_MAX_LINK_SLOTS + " (the skill gem and 5 supports); supports go in at their one level and quality 0, the active skill gem is kept as it is (level, quality, stat sets, corruption; a disabled one is evaluated enabled: the group is rebuilt with it at its level, quality and stat set, corruption left out, and `note` says so, while the baseline stays the build as it is); Path of Building applies one support of a family per group, so locked supports of one family are refused and the search never combines two of a family (the pool keeps the best of each, and each member of the best combination is also tried as the other tiers / members of its family: `search.familySwapsEvaluated`); a meta gem is refused as `activeSkill`; `lineageConflict` lists lineage supports of `bestGroup` that another group also uses (Path of Building allows one of each)." +
        ' ' + CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      activeSkill: z.string().min(1).describe('Active skill gem name (e.g. "Vortex").'),
      availableSlots: z
        .number()
        .int()
        .min(1)
        .max(7)
        .describe(`Total gem slots including the active skill (e.g. 6 for a 6-link; Path of Exile 2: at most ${POE2_MAX_LINK_SLOTS}).`),
      constraints: z
        .array(z.string().min(1))
        .optional()
        .describe('Support gems that MUST be included (each a support gem, listed once, not the active skill).'),
      topN: z.number().int().min(5).max(40).optional().describe(`Number of best single supports the combination search draws from (default ${DEFAULT_LINK_POOL}).`),
    },
  },
  async ({ activeSkill, availableSlots, constraints, topN }, session) => {
    return session.findOptimalLinks(
      activeSkill,
      availableSlots - 1, // active skill consumes one slot; remaining are supports
      constraints ?? [],
      { topN },
    );
  },
);

// ---------------------------------------------------------------------------
// Phase 6 tools: configuration and combat scenarios
// ---------------------------------------------------------------------------

tools.engine<{ detail?: 'raw' | 'full' | 'campaign' }>(
  'get_config',
  {
    description:
      'Use `detail: "raw"` for current config inputs only (`raw`). The default also lists all options in `sections` with types, labels, values and valid choices. ' +
      'PoE2 only, `detail: "campaign"` shows the resistance penalty and quest rewards including disabled fixed rewards and choices. Rewards are config options (`key`: use it with a value in evaluate_changes or set_config) or, where Path of Building keeps them on the passive tree, free nodes (`node`: allocate_nodes / deallocate_nodes, with the option of a choice in `attributes`; set_attribute_nodes switches one). `ignoredOptions` lists saved campaign options this Path of Building version ignores.',
    inputSchema: {
      detail: z.enum(['raw', 'full', 'campaign']).optional().describe('Raw inputs, full metadata (default) or PoE2 campaign rewards.'),
    },
  },
  async ({ detail }, session) => {
    if (detail === 'raw') return { raw: await session.getRawConfig() };
    if (detail === 'campaign') return session.getCampaignConfig();
    return session.getConfigOrganized();
  },
);

tools.engine<{ options?: Record<string, boolean | number | string>; enableFixedCampaignRewards?: boolean }>(
  'set_config',
  {
    description:
      'PERMANENTLY apply config changes (with undo). Returns a categorized stat diff. Pair with `undo_last_change` to revert. Pass raw PoB config keys (e.g. {"enemyIsBoss":"Pinnacle","usePowerCharges":true}) or enableFixedCampaignRewards: true (PoE2 only).',
    inputSchema: {
      options: z
        .record(z.string(), z.union([z.boolean(), z.number(), z.string()]))
        .optional()
        .describe('Map of config key → value (boolean / number / string). Explicit values take precedence.'),
      enableFixedCampaignRewards: z.boolean().optional().describe(
        '[PoE2 only] Enable disabled fixed campaign rewards in one step and list them in enabledCampaignRewards. Keeps choice rewards and the resistance penalty unless overridden in options.',
      ),
    },
  },
  async ({ options, enableFixedCampaignRewards }, session) => {
    const result = await session.setConfigWithUndo(options, enableFixedCampaignRewards);
    return {
      ...(summarizeStatDiff(result, session.game) as object),
      ...(result.enabledCampaignRewards && { enabledCampaignRewards: result.enabledCampaignRewards }),
      ...(result.unchanged && { unchanged: true }),
    };
  },
);

tools.plain<{ game?: Game }>(
  'list_scenarios',
  {
    description:
      'List the named combat scenarios understood by `simulate_scenario` and `compare_scenarios`. Each entry returns the underlying config option overrides applied. ' +
      "Each game has its own presets (Path of Exile 2: charms instead of Fortification, no delirium, and boss_debuffed); `game` lists one game's (`{ game, count, scenarios }`), without it both games' are listed, each entry with its `game`. Needs no engine.",
    inputSchema: {
      game: z.enum(['poe1', 'poe2']).optional().describe("Only this game's presets (default: both games')."),
    },
  },
  async ({ game }) => {
    if (game) {
      const scenarios = BuildSession.listScenarios(game);
      return { game, count: scenarios.length, scenarios };
    }
    const scenarios = GAMES.flatMap((g) => BuildSession.listScenarios(g).map((s) => ({ game: g, ...s })));
    return { count: scenarios.length, scenarios };
  },
);

tools.engine<{ scenario: string }>(
  'simulate_scenario',
  {
    description:
      "Apply a named combat scenario preset (e.g. 'mapping', 'pinnacle_boss') as set_config would and return the stat diff vs the current config, evaluated through Path of Building's own calculator in milliseconds; the build never changes. " +
      "The preset is the game's own (see `list_scenarios`): Path of Exile 2 has no delirium and adds boss_debuffed; a name of the other game only is refused.",
    inputSchema: {
      scenario: z
        .enum(SCENARIO_NAMES)
        .describe("Scenario preset name of the build's game (see `list_scenarios`)."),
    },
  },
  async ({ scenario }, session) => {
    const result = await session.simulateScenario(scenario);
    const diffSummary = summarizeStatDiff({ before: result.before, after: result.after, diff: result.diff }, session.game);
    return {
      scenario: result.scenario,
      description: result.description,
      appliedOptions: result.options,
      ...(diffSummary as Record<string, unknown>),
    };
  },
);

tools.engine<{ scenarios: string[] }>(
  'compare_scenarios',
  {
    description:
      "Compare 2-6 named scenarios side-by-side, each applied on its own to the current config and evaluated through Path of Building's own calculator in one call (milliseconds; the build never changes). Returns baseline stats plus one entry per scenario with its key deltas and stats; a scenario PoB refuses has an `error` instead.",
    inputSchema: {
      scenarios: z
        .array(z.enum(SCENARIO_NAMES))
        .min(2)
        .max(6)
        .describe('Scenario preset names (e.g. ["mapping","pinnacle_boss","uber_boss"]).'),
    },
  },
  async ({ scenarios }, session) => {
    const result = await session.compareScenarios(scenarios);
    const rows = result.scenarios.map((s) =>
      s.after && s.diff
        ? { scenario: s.scenario, description: s.description, keyDeltas: keyDeltas(s.diff), keyStats: keyStats(s.after) }
        : { scenario: s.scenario, description: s.description, error: s.error ?? 'refused' },
    );
    return { baseline: keyStats(result.baseline), scenarios: rows };
  },
);

tools.engine<{ buffs: Record<string, boolean | number | string> }>(
  'toggle_buffs',
  {
    description:
      "Toggle individual buffs / charges (as config options) and return the stat impact, evaluated through Path of Building's own calculator in milliseconds; the build never changes. Friendly aliases: powerCharges, frenzyCharges, enduranceCharges, onslaught, fortify, flasks (the \"while using a flask\" condition, not which flask slots are active: see set_flask_active / evaluate_changes `flasks`), unholyMight; raw PoB config keys also accepted. " +
      'Path of Exile 2 (no fortify): also charms (the "while using a charm" condition), shocked / chilled (you), enemyShocked, enemyChilled, enemyFrozen, electrocuted, armourBreak (brokenArmour: the amount), fireExposure, coldExposure, lightningExposure, enemyDazed, enemyHeavyStunned, enemyIntimidated, enemyCrushed, elusive, tailwind, rage, fullLife, enemyFullLife.',
    inputSchema: {
      buffs: z
        .record(z.string(), z.union([z.boolean(), z.number(), z.string()]))
        .describe('Map of buff name → desired value (e.g. {"powerCharges":true,"onslaught":false}).'),
    },
  },
  async ({ buffs }, session) => {
    const result = await session.toggleBuffs(buffs);
    return summarizeStatDiff(result, session.game);
  },
);

// ---------------------------------------------------------------------------
// Phase 7: Optimization advisor
// ---------------------------------------------------------------------------

tools.engine<{ focus?: 'defense' | 'offense' | 'qol' | 'balance' }>(
  'diagnose_build',
  {
    description:
      'Run a comprehensive read-only analysis of the current build. Identifies uncapped resistances, low EHP, crit/hit-chance issues, sub-level-20 main gems, missing movement/guard skills, etc. Pass `focus` to narrow to defense, offense, qol, or balance. Returns `checks` (severity, category, message, suggestion), most severe first; an empty list means no issues were found. ' +
      'Path of Exile 2: warnings under every focus identify disabled fixed campaign rewards, main skill weapon set overrides and excluded equipment. Resistances are checked against their maximum as Path of Building computes it (the resistance penalty of the config included), no spell suppression check, a build without evade, deflect or block chance is flagged, Spirit or Mana reserved past the pool is critical (category resources, reported under every focus), a stun threshold no higher than maximum Life is noted; the PoE1 movement / guard skill checks are replaced by an unreserved Spirit note.',
    inputSchema: {
      focus: z
        .enum(['defense', 'offense', 'qol', 'balance'])
        .optional()
        .describe('Limit checks to a specific category. Defaults to all.'),
    },
  },
  async ({ focus }, session) => {
    const checks = await session.diagnoseBuild(focus);
    return { checks };
  },
);

tools.engine<{ slot?: string; modSlots?: number }>(
  'suggest_upgrades',
  {
    description:
      "Rank item slots by what a realistic better item would add: gear of the weapon set in use (Ring 3 while Path of Building shows it), flask slots, allocated passive-tree jewel sockets, abyssal sockets the item in their slot has, and the tree-gated slots (Wickerman, grafts) while shown. For gear, weapons and jewels, `gain` is what a benchmark rare on the present item's base adds over that item (score, dps / ehp with percentages); `benchmark` lists its mods with their own worth (or sameModsAs an earlier slot), warnings (a resistance cap lost, attributes missing) and, with `slot`, its itemText for compare_items / evaluate_changes; the reply's top-level `benchmark` states the rule (tier, roll, item level). An empty gear slot is ranked on a base chosen for the build. The build is not changed. " +
      `Other slots have no estimate and are listed after the ranked ones (priority null, with a note): flasks, tinctures, grafts, Viscera, empty jewel / abyssal sockets and empty Wickerman slots (\`slot\` estimates an empty socket), passive-tree jewel sockets past ${MAX_SUGGEST_TREE_JEWELS}, and slots past the call's bounds. ` +
      `The first modSlots slots Path of Building's trade query generator supports (default ${DEFAULT_MOD_SLOTS}; the given slot when \`slot\` is set) also get suggestedMods: the mods it weighs highest for that slot on this build ({mod, weight}: weight = stat-score gain per 1 point of the mod, FullDPS 1 + TotalEHP 0.5; listed by a typical roll's gain), about 0.5-1 s a slot. ` +
      'Grafts and tinctures are weighed from Path of Building\'s graft / tincture mods (its trade data has no category for them); Wickerman slots get suggestedViscera instead ({name, score}: the best Viscera parts for the slot, as generate_trade_search ranks them, about 2 s). Empty flask and graft slots get a modsError instead. ' +
      'A slot that cannot be measured is listed last with an `error`. Each of `suggestions` has slot, kind (gear / flask / treeJewel / abyssal / treeGated; PoE2 also charm / jewel / limb), parentSlot (abyssal, jewel), active (flask, charm), currentItemName, empty, dpsContribution and ehpContribution (what the present item gives, measured by emptying the slot), priority (0-100, from gain.score), gain, benchmark, note, suggestedMods / suggestedViscera / modsError; ' +
      'list_equipped_items / get_item_in_slot give the items themselves, generate_trade_search the full weighted search, stat_weights the worth of any mod line. ' +
      'Path of Exile 2: charm slots are kind charm (an inactive one is not measured, as flasks), gear jewel sockets kind jewel (like abyssal sockets), Transcendent Limb slots kind limb (no mods); charms and limbs have no estimate; emptying an item that gives charm slots (the belt) is measured with the active charms past the slots left turned off (noted); flask and charm slots get a modsError (their mods move none of the weighed stats on most builds) unless asked for with `slot`. ' +
      CHARM_LIMIT_REFUSAL_NOTE,
    inputSchema: {
      slot: z.string().optional().describe('Focus on one slot (e.g. "Body Armour", "Flask 2", "Jewel 26725", "Belt Abyssal Socket 1"). Omit for all slots.'),
      modSlots: z.number().int().min(0).max(10).optional()
        .describe(`How many of the highest-priority supported slots get suggestedMods (default ${DEFAULT_MOD_SLOTS}, 0 for none, at most 10; each takes about 0.5-1 s).`),
    },
  },
  async ({ slot, modSlots }, session) => {
    const { suggestions, benchmark } = await session.suggestUpgradesReport(slot, { modSlots });
    // Slots the trade generator was run for, and supported slots it was not
    // (unsupported ones carry their modsError without a query): the ones a
    // larger modSlots reaches, and empty or unmeasured jewel / abyssal sockets
    // and empty Wickerman slots (priority null), which get suggestedMods /
    // suggestedViscera only when asked for with `slot`.
    const queried = suggestions.filter((s) => s.modsQueried).length;
    const notQueried = suggestions.filter((s) => s.error === undefined && !s.modsQueried && s.modsError === undefined);
    const slotOnly = notQueried.filter(unrankedSlotOnly);
    const wickermanOnly = slotOnly.filter((s) => s.kind === 'treeGated').length;
    const socketsOnly = slotOnly.length - wickermanOnly;
    const reachable = notQueried.length - slotOnly.length;
    let modsNote: string | undefined;
    if (suggestions.some((s) => s.error !== undefined)) {
      modsNote = 'slots that could not be measured (error) get no suggestedMods';
    }
    if (notQueried.length > 0) {
      const how = [
        ...(reachable > 0 ? [`pass a larger modSlots (or slot) for the other ${reachable} ranked or listed slot(s)`] : []),
        ...(socketsOnly > 0 ? [`pass slot for the ${socketsOnly} empty or unmeasured jewel / abyssal socket(s), which modSlots never reaches`] : []),
        ...(wickermanOnly > 0 ? [`pass slot for the ${wickermanOnly} empty Wickerman slot(s) (suggestedViscera), which modSlots never reaches`] : []),
      ];
      modsNote = `${modsNote ? `${modsNote}; ` : ''}suggestedMods were computed for ${queried} supported slot(s) only; ${how.join('; ')}`;
    }
    return {
      benchmark,
      suggestions: suggestions.map(({ currentItem: _item, modsQueried: _queried, ...rest }) => rest),
      ...(suggestions.some((s) => s.suggestedMods !== undefined)
        ? { suggestedModsFrom: "Path of Building's trade search weights (per point of the mod), not the benchmark; benchmark.mods are the mods each gain was measured with" } : {}),
      ...(modsNote ? { modsNote } : {}),
    };
  },
);

tools.engine<{ format?: 'summary' | 'xml' | 'code' }>(
  'export_build',
  {
    description:
      'Export the current build state. Format "summary" returns a human-readable stat summary (default), "xml" returns raw PoB XML, and "code" returns a base64-deflated PoB import code. ' +
      'The first content part is the summary / XML / code; a second part carries {"game": ...}.',
    inputSchema: {
      format: z.enum(['summary', 'xml', 'code']).optional().describe('Export format. Defaults to "summary".'),
    },
  },
  async ({ format }, session) => {
    const text = await session.exportBuild(format ?? 'summary');
    return { content: [{ type: 'text', text }] };
  },
);

tools.engine<{ action: 'take' | 'compare' | 'list'; label?: string; labelA?: string; labelB?: string }>(
  'snapshot_and_compare',
  {
    description:
      'Take a labeled snapshot of current stats, list saved snapshots, or diff two snapshots. Use to track cumulative impact of multiple changes. Snapshots are session-scoped and store stats only (not items/tree).',
    inputSchema: {
      action: z.enum(['take', 'compare', 'list']).describe('"take" saves a snapshot; "compare" diffs two; "list" shows labels.'),
      label: z.string().optional().describe('Label for "take".'),
      labelA: z.string().optional().describe('First snapshot label for "compare".'),
      labelB: z.string().optional().describe('Second snapshot label for "compare". Use "current" for live stats.'),
    },
  },
  async ({ action, label, labelA, labelB }, session) => {
    switch (action) {
      case 'take': {
        if (!label) throw new UserError('label required for action "take"');
        const stats = await session.takeSnapshot(label);
        return { status: 'saved', label, stats };
      }
      case 'list': {
        return { snapshots: session.listSnapshotLabels() };
      }
      case 'compare': {
        if (!labelA || !labelB) throw new UserError('labelA and labelB required for action "compare"');
        if (labelB === 'current') {
          // Diff against live stats directly: nothing is stored, so nothing can leak into "list".
          const current = await session.getStats();
          const a = session.getSnapshot(labelA);
          if (!a) throw new UserError(`Snapshot not found: ${labelA}`);
          return { from: labelA, to: labelB, diff: computeDiff(a, current) };
        }
        const diff = session.diffSnapshots(labelA, labelB);
        return { from: labelA, to: labelB, diff };
      }
    }
  },
);

tools.engine<Record<string, never>>(
  'reset_build',
  {
    description:
      'Reset the build to its original state (as it was when first loaded, or as new_build created it). All session mutations (item swaps, tree changes, gem swaps, config changes) are reverted. ' +
      "It runs on `game`'s engine (default: the active game), which becomes the active game; the reply carries `game`.",
    inputSchema: {},
  },
  async (_args, session) => {
    const info = await session.resetBuild();
    return {
      status: 'reset',
      ...(info.campaign && { campaign: info.campaign }),
      class: info.class,
      ascendancy: info.ascendancy,
      level: info.level,
      mainSkill: info.mainSkill,
      ...(info.engineRestart ? { engineRestart: info.engineRestart } : {}),
    };
  },
);

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Connect the MCP transport FIRST so the client always sees a working server
  // (with configure_pob_path / get_engine_info), even when PoB or LuaJIT can't
  // be found. Engine-backed tools await the background boot via
  // engine.ensureReady(), so no tool call can race the end-of-init replay.
  // Only PoE1 pre-warms; the PoE2 engine boots on the first call for PoE2.
  const transport = new StdioServerTransport();
  await server.connect(transport);
  engines.setPathPrompts((game) => createPathPrompt(server, engines, game));
  setImmediate(() => engines.init());

  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.race([engines.shutdown(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    } catch {
      // fall through to the hard kill
    }
    engines.killProcess();
    process.exit(reason === 'error' ? 1 : 0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // Stdin EOF means the MCP client disconnected. On Windows there is no
  // reliable SIGTERM from a parent on pipe close, so without this the lua
  // subprocess leaks and keeps the parent's stdout pipe open — orphaning
  // the whole process tree from the spawner's point of view.
  process.stdin.on('end', () => void shutdown('stdin-eof'));
  process.stdin.on('close', () => void shutdown('stdin-close'));
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('pob-mcp failed to start:', error);
  engines.killProcess();
  process.exit(1);
});
