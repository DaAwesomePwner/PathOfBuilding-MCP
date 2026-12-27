#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  BuildSession,
  ComparisonResult,
  DEFAULT_MOD_SLOTS,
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
import { treeOptionsOf, type AttributeChoice, type AttributeKey } from './probe.js';
import { EngineRegistry } from './engine-registry.js';
import { GAMES, type Game } from './game.js';
import { routeLoadBuild } from './build-source.js';
import type { BuildInfo, Stats } from './lua-bridge.js';
import { registerTradeTools } from './trade-search.js';
import { registerStatWeights } from './stat-weights.js';
import { createToolRegistrar } from './tool-registry.js';
import { DEFAULT_LINK_POOL } from './link-search.js';
import { POE2_MAX_LINK_SLOTS } from './poe2-skills.js';
import { POE2_STAT_CATEGORIES, RESOURCE_STATS } from './poe2-stats.js';
import { DEFAULT_MAX_POINTS, MAX_MAX_POINTS } from './tree-search.js';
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
      'Load a build from a Path of Building code, a pobb.in or pastebin URL, or XML. It replaces the loaded build and clears undo history. To start from nothing use new_build. ' +
      'PoE2: read `campaign` in the reply (quest rewards that are off or not chosen, resistance penalty) before advising on resistances.',
    inputSchema: {
      source: z
        .string()
        .min(1)
        .describe('Build code (base64), URL, or XML starting with <?xml or <PathOfBuilding.'),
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
      'Start a blank build (no passives, items or skills) with the class, ascendancy and level given. It replaces the loaded build and clears undo history; reset_build returns to the blank build. ' +
      'Then add passives with allocate_nodes, skills with create_socket_group, items with swap_item and settings with set_config.',
    inputSchema: {
      className: z.string().min(1).max(30).optional().describe('E.g. "Witch". Not needed with `ascendancy`.'),
      ascendancy: z.string().min(1).max(60).optional().describe('E.g. "Elementalist" (default: none).'),
      secondaryAscendancy: z
        .string()
        .min(1)
        .max(60)
        .optional()
        .describe('[PoE1 only] Bloodline, e.g. "Aul Bloodline" (default: none).'),
      level: z.number().int().min(1).max(100).optional().describe('Default 1: give the level you plan for.'),
      treeVersion: z
        .string()
        .min(1)
        .max(40)
        .optional()
        .describe('E.g. "3_30", PoE2 "1_0" (default: the latest).'),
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
      'Calculated stats of the loaded build by category, without zeros; or, with `stats`, exactly those Path of Building output keys. ' +
      'DPS is for the main skill (FullDPS: the skills the build counts in it) under the current config of enemy, charges and buffs: use it to compare, not as the damage seen in the game. PoE2: campaign rewards that are switched on are already included.',
    inputSchema: {
      categories: z
        .array(z.enum(CATEGORY_NAMES))
        .optional()
        .describe('Default: all.'),
      stats: z
        .array(z.string().min(1))
        .min(1)
        .max(200)
        .optional()
        .describe('E.g. ["CombinedDPS","Life"], instead of `categories`. Unknown keys come back as null.'),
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
      'Gems of one socket group with level and quality, plus its DPS stats when it is the main skill group (for the DPS of another group use evaluate_changes `mainSkill`). ' +
      '`calcs`: how that DPS comes about: gem level and its cap, factors per damage channel (hit, dot) and type, enemy, curses, buffs, PoE2 Affinities. ' +
      'PoE2: a support marked `superseded` does nothing, as a later one of its family replaces it.',
    inputSchema: {
      skillIndex: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('1-based, from list_skill_groups (default: the main skill group).'),
    },
  },
  async ({ skillIndex }, session) => {
    return session.getSkillBreakdown(skillIndex);
  },
);

/** A mod line with only its true flags (`{ line, crafted: true }`), so `line` and flag checks keep working. */
function compactMod(mod: ItemModLine): Partial<ItemModLine> & { line: string } {
  const out: Partial<ItemModLine> & { line: string } = { line: mod.line, ...(mod.range !== undefined ? { range: mod.range } : {}) };
  for (const flag of ['crafted', 'fractured', 'enchant', 'implicit', 'disabled'] as const) {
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

tools.engine<{ detail?: 'summary' | 'full'; includeItemText?: boolean }>(
  'list_equipped_items',
  {
    description:
      'List the equipped items by slot: rarity, base, mods with their values (`range`: what the mod can roll), quality, item level, sockets. ' +
      'Read each `note`: an item can count for nothing where it is (flask or charm slot turned off, weapon set not in use, tree socket not allocated). ' +
      '`effectiveWeaponSet` is the weapon set that counts; set_weapon_set changes it, but on PoE2 the main skill can override it.',
    inputSchema: {
      detail: detailSchema.optional().describe('Default "summary"; "full" gives every field and the item text.'),
      includeItemText: z.boolean().optional().describe('Add the item texts as `raw`.'),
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
      'List the slot names other tools take, and whether each is occupied, including abyssal and gear jewel sockets of the equipped items and passive-tree jewel sockets ("Jewel <nodeId>"). ' +
      'An item counts for nothing in a slot with `active: false` or `allocated: false`. PoE2: Flask 1 takes life flasks, Flask 2 mana flasks.',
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
      'The item in one slot: `item.raw` is the full text to use in other tools, the mod lines are in `item.implicits`, `item.explicits` and `item.enchants`. `empty: true` when there is none.',
    inputSchema: {
      slot: z.string().min(1).describe('E.g. "Ring 1", "Body Armour".'),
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
      'Equip an item and return the stat change. Changes the build; undo_last_change reverts it. To try items first use compare_items. ' +
      'Get the text from get_item_text or build_item, or from the user. `ignoredMods`: item lines Path of Building does not count. ' +
      'Pass on `note`: the item may count for nothing where it is (slot turned off, tree socket not allocated, weapon set not in use).',
    inputSchema: {
      slot: z.string().min(1).describe('As list_valid_slots names it.'),
      itemText: z
        .string()
        .min(1)
        .describe('Full item text in Path of Building format, with its "Rarity:" line, name, base and mods. Viscera text copied from the game needs no "Rarity:" line.'),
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
      'Empty a slot and return the stat change. Changes the build; undo_last_change reverts it.',
    inputSchema: {
      slot: z.string().min(1).describe('As list_valid_slots names it.'),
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
      'Compare 2-5 items you have the text of against the item equipped in one slot. The build is not changed. Keep one with swap_item. To rank all uniques use find_best_for_slot; to combine item, gem and passive changes use evaluate_changes. ' +
      '`ignoredMods`: item lines Path of Building does not count.',
    inputSchema: {
      slot: z.string().min(1).describe('As list_valid_slots names it.'),
      items: z
        .array(z.string())
        .min(2)
        .max(5)
        .describe('Item texts, as for swap_item.'),
      activate: z
        .boolean()
        .optional()
        .describe('Needed for a flask or charm slot that is off: compare as if it were on (set_flask_active turns it on).'),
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
      'Undo the last change made to the build, one step per call, and return the stats. An undone change cannot be redone. load_build, new_build and reset_build cannot be undone.',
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

/**
 * get_passive_tree's default: node stats only for keystones, notables and
 * masteries (their chosen effect); with `nodes` only what was looked up.
 */
function compactTree(tree: PassiveTreeInfo): unknown {
  if (tree.nodeLookup) {
    return { summary: tree.summary, nodeLookup: tree.nodeLookup, ...(tree.masteryOptions ? { masteryOptions: tree.masteryOptions } : {}) };
  }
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

tools.engine<{ detail?: 'summary' | 'full'; nodes?: Array<string | number>; masteries?: Array<string | number> }>(
  'get_passive_tree',
  {
    description:
      'Passive tree of the build: point counts, class, keystones and notables with their stats, and every allocated node with its id. ' +
      'With `nodes`: what those passives do, allocated or not (`nodeLookup`: stats, anoint recipe, options); the lists of allocated nodes, keystones and notables are then left out unless `detail` is "full". ' +
      'With `masteries`: the effects each of those masteries offers, with the effect ids other tools take (`takenBy`: already chosen on another mastery). PoE2: points per weapon set, and the attribute or option chosen on nodes.',
    inputSchema: {
      detail: detailSchema.optional().describe('Default "summary"; "full" gives the stats of every node.'),
      nodes: z
        .array(z.union([z.number().int(), z.string().min(1)]))
        .min(1)
        .max(20)
        .optional()
        .describe("Ids or exact names of any passives on the build's tree version."),
      masteries: z
        .array(z.union([z.number().int(), z.string().min(1)]))
        .min(1)
        .max(20)
        .optional()
        .describe('[PoE1 only] Ids or names, e.g. "Life Mastery".'),
    },
  },
  async ({ detail, nodes, masteries }, session) => {
    const tree = await session.getPassiveTree(masteries, nodes);
    return detail === 'full' ? tree : compactTree(tree);
  },
);

tools.engine<Record<string, never>>(
  'convert_tree_to_latest',
  {
    description:
      "Move a build saved on an old league's passive tree to the latest tree, so that node advice fits the current league. Changes the build; undo_last_change reverts it. " +
      'Tell the user what the new tree dropped: nodes, mastery effects, tattoos, attribute choices.',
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
      'Stat change of allocating and deallocating passive nodes, all as one change. The build is not changed. To keep it pass the same node arguments as `variant` to apply_changes (`game` stays outside `variant`). To compare several alternatives use evaluate_changes; to search for nodes use find_best_next_nodes.',
    inputSchema: {
      allocate: z
        .array(z.union([z.string().min(1), z.number().int()]))
        .max(50)
        .optional()
        .describe('Node ids or unique names, each with its shortest path.'),
      deallocate: z
        .array(z.union([z.string().min(1), z.number().int()]))
        .max(50)
        .optional()
        .describe('Allocated node ids or names; nodes that depend on them go too.'),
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
      'Allocate passive nodes, each with its shortest path, or masteries. Returns the stat change. Changes the build; undo_last_change reverts it. ' +
      'If one node is refused, nothing changes. Masteries go in `masteries`, not in `nodes`. `points.remaining` below 0: more points spent than the build has.',
    inputSchema: {
      nodes: z
        .array(z.union([z.string().min(1), z.number().int()]))
        .max(50)
        .optional()
        .describe('Node ids or unique names, each with its shortest path.'),
      masteries: masteriesSchema.optional(),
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
      'Remove passive nodes, each with the nodes that depend on it. Returns the stat change. Changes the build; undo_last_change reverts it. ' +
      'If one node is refused, nothing changes.',
    inputSchema: {
      nodes: nodeRefsSchema.describe('Allocated node ids or names; nodes that depend on them go too.'),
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
      'Rank unallocated passive nodes by what one stat gains from each, path included. The build is not changed. Keep one with allocate_nodes (PoE2: with the same `weaponSet` and `attribute`; if the row has an `attribute`, give it for that node in `attributes`). To spend several points use plan_passive_points: gains of separate nodes do not add up. ' +
      '`tradeoffs` are losses in other stats. Ascendancy nodes and masteries are left out, and nodes in `skipped` were not measured.',
    inputSchema: {
      count: z.number().int().positive().max(50).optional().describe('Default 10.'),
      optimizeFor: z
        .string()
        .optional()
        .describe('Stat key, e.g. "Life", "TotalEHP" (default CombinedDPS).'),
      includeJewelSockets: z
        .boolean()
        .optional()
        .describe('Also jewel sockets (default false).'),
      maxPoints: z
        .number()
        .int()
        .min(1)
        .max(MAX_MAX_POINTS)
        .optional()
        .describe(`Most points a node may cost, path included (default ${DEFAULT_MAX_POINTS}).`),
      rankBy: rankBySchema.optional().describe('Gain per point (default) or total gain.'),
      weaponSet: weaponSetSchema
        .optional()
        .describe('[PoE2 only] For the points of this weapon set (3 only when unlocked). Default: the main tree.'),
      attribute: attributeSchema
        .optional()
        .describe('[PoE2 only] For attribute nodes. Default: "str" on paths, the best one when the node itself is ranked.'),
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
      'Rank allocated passive nodes by how little one stat loses without them, each removed with the nodes that depend on it. The build is not changed. Remove one with deallocate_nodes. ' +
      'Ascendancy nodes, masteries and sockets with a jewel are left out; nodes in `skipped` were not measured, so one of them can still be the worst.',
    inputSchema: {
      count: z.number().int().positive().max(50).optional().describe('Default 10.'),
      optimizeFor: z
        .string()
        .optional()
        .describe('Stat key (default CombinedDPS).'),
      rankBy: rankBySchema.optional().describe('Loss per refunded point (default) or total loss.'),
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
      'Full stat change of adding a keystone with its path or, if it is allocated, of removing it with the nodes that depend on it. The build is not changed.',
    inputSchema: {
      keystone: z
        .string()
        .min(1)
        .describe('E.g. "Chaos Inoculation".'),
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
      'List the socket groups with their slot, gems, levels and quality, and which one is the main skill. Other tools take the group index and gem `index` given here (both 1-based). ' +
      'PoE2: a group with `source` is granted (by an item or passive, or the Default Attack) and its gems cannot be changed; a support marked `superseded` does nothing, as a later one of its family replaces it. Pass on `warnings`.',
    inputSchema: {
      detail: detailSchema.optional().describe('Default "summary"; "full" gives every gem field.'),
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
      'What a gem does: description, stat lines at its natural maximum level (quality 0), tags, requirements, active or support. ' +
      'Also finds skills only an item or a passive grants (`grantedSkill`, `grantedBy`; stats at `statsLevel` where given); those are no gems, so no other tool can socket them. ' +
      'PoE2: also the support family (only one support of a family works in a group), stat sets and Spirit reservation.',
    inputSchema: {
      name: z.string().min(1).describe('Name or abbreviation ("Mlts" finds Multistrike); for a granted skill its exact name or effect id.'),
    },
  },
  async ({ name }, session) => {
    return session.lookupGem(name);
  },
);

tools.engine<{ activeSkillTags?: string[]; includeAwakened?: boolean; activeSkill?: string; detail?: 'names' | 'full' }>(
  'list_available_supports',
  {
    description:
      'List support gems; `detail: "names"` gives only names. Filter by skill or tags. To rank them on the build use find_optimal_links or compare_supports.',
    inputSchema: {
      detail: z.enum(['names', 'full']).optional().describe('Default "full".'),
      activeSkillTags: z
        .array(z.string().min(1))
        .optional()
        .describe('Supports that share at least one tag, e.g. ["spell","cold"] (a coarse filter).'),
      includeAwakened: z.boolean().optional().describe('[PoE1 only] Default false.'),
      activeSkill: z.string().min(1).optional().describe('Only supports that can support this skill.'),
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
      "Stat change of replacing one gem in a socket group; DPS is the main skill's, whatever the group. The build is not changed. Keep it with apply_changes. " +
      'PoE2: `supersededBy` means the new support does nothing there, as a later one of its family replaces it.',
    inputSchema: {
      skillGroupIndex: z.number().int().positive().describe('1-based, from list_skill_groups.'),
      gemIndex: z.number().int().positive().describe("The gem's `index` in the group."),
      newGemName: z.string().min(1),
      level: z.number().int().min(1).max(40).optional().describe("Default: the old gem's."),
      quality: z.number().int().min(0).max(40).optional().describe("Default: the old gem's."),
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
      'Find the weakest support in a socket group and rank up to 10 replacements for it by CombinedDPS alone (level 20, quality 20; PoE2: their one level, quality 0). The build is not changed. To search all supports use find_optimal_links. ' +
      "The DPS is always the main skill's: for another group use set_main_skill first. PoE2: a candidate of a family already in the group is tried in the place of that support (`replaces`), not of the weakest.",
    inputSchema: {
      skillGroupIndex: z.number().int().positive().describe('1-based, from list_skill_groups.'),
      candidates: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe('Support gem names, e.g. ["Brutality"].'),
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
      'DPS of the main skill with one gem at several levels (for the gems of another skill use set_main_skill first). The build is not changed.',
    inputSchema: {
      skillGroupIndex: z.number().int().positive().describe('1-based, from list_skill_groups.'),
      gemIndex: z.number().int().positive().describe("The gem's `index` in the group."),
      levels: z
        .array(z.number().int().min(1).max(40))
        .optional()
        .describe('Default: from one below the current level to four above it, at most 24.'),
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
      'Search all supports that fit a skill for the combination with the most DPS, in the group that holds the skill, else in the main group. The build is not changed. To rank a few supports use compare_supports. ' +
      "DPS alone decides: pass on `warnings` and `fasterAlternative` (the winner can make the skill much slower) and check `statChanges`. `baselineDPS` is the skill as it is now, or another skill's when `note` says so. " +
      'Supports count at their natural maximum level (at most 20), quality 20; PoE2: their one level, quality 0. PoE2: `lineageConflict` names lineage supports another group already uses.',
    inputSchema: {
      activeSkill: z.string().min(1).describe('E.g. "Vortex".'),
      availableSlots: z
        .number()
        .int()
        .min(1)
        .max(7)
        .describe(`Gems in all, the skill included: 6 for a 6-link. PoE2: at most ${POE2_MAX_LINK_SLOTS}.`),
      constraints: z
        .array(z.string().min(1))
        .optional()
        .describe('Support gems that must be in it.'),
      topN: z.number().int().min(5).max(40).optional().describe(`How many of the best single supports to combine (default ${DEFAULT_LINK_POOL}).`),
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
      'Config of the build. `detail: "raw"` gives only the current values, the default also every option with type and valid choices. ' +
      'PoE2 `detail: "campaign"`: quest rewards and resistance penalty; turn a reward on with set_config (rows with `key`) or allocate_nodes (rows with `node`; a choice needs its option in `attributes`).',
    inputSchema: {
      detail: z.enum(['raw', 'full', 'campaign']).optional().describe('Default "full"; "campaign" is PoE2 only.'),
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
      'Set config options (enemy, charges, buffs, conditions, quest rewards) and return the stat change. Changes the build; undo_last_change reverts it. ' +
      'To try values first use evaluate_changes, toggle_buffs or simulate_scenario.',
    inputSchema: {
      options: z
        .record(z.string(), z.union([z.boolean(), z.number(), z.string()]))
        .optional()
        .describe('Keys and values from get_config, e.g. {"enemyIsBoss":"Pinnacle","usePowerCharges":true}.'),
      enableFixedCampaignRewards: z.boolean().optional().describe('[PoE2 only] Turn on every fixed campaign reward that is off. Rewards with a choice and the resistance penalty stay as they are unless `options` sets them.'),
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
      'List the combat presets that simulate_scenario and compare_scenarios take, with the config options each sets, per game.',
    inputSchema: {
      game: z.enum(['poe1', 'poe2']).optional().describe('Default: both games.'),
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
      'Stats of the build under one combat preset (list_scenarios shows what each sets), against its current config. The build is not changed.',
    inputSchema: {
      scenario: z
        .enum(SCENARIO_NAMES)
        .describe('"delirium" is PoE1 only, "boss_debuffed" PoE2 only.'),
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
      'Stats of the build under 2-6 combat presets side by side, each applied alone to the current config. The build is not changed.',
    inputSchema: {
      scenarios: z
        .array(z.enum(SCENARIO_NAMES))
        .min(2)
        .max(6)
        .describe('"delirium" is PoE1 only, "boss_debuffed" PoE2 only.'),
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
      'Stat change of turning buffs, charges or enemy conditions on or off. The build is not changed. Keep it with set_config (which takes config keys, not these names). ' +
      'Names: powerCharges, frenzyCharges, enduranceCharges, onslaught, unholyMight, shocked, chilled (your own), flasks (the "while using a flask" condition; for the flasks themselves see set_flask_active), PoE1 fortify. Config keys work too. ' +
      'PoE2 also: charms, enemyShocked, enemyChilled, enemyFrozen, electrocuted, armourBreak, brokenArmour (amount), fireExposure, coldExposure, lightningExposure, enemyDazed, enemyHeavyStunned, enemyIntimidated, enemyCrushed, elusive, tailwind, rage, fullLife, enemyFullLife.',
    inputSchema: {
      buffs: z
        .record(z.string(), z.union([z.boolean(), z.number(), z.string()]))
        .describe('E.g. {"powerCharges":true,"onslaught":false}.'),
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
      'Check the build against fixed rules (resistances, EHP, crit and hit chance, gem levels, missing utility skills; PoE2 also Spirit, campaign rewards, weapon sets) and list the problems with severity and a suggestion. ' +
      'An empty list means these rules found nothing, not that the build cannot improve: suggest_upgrades measures that. The build is not changed.',
    inputSchema: {
      focus: z
        .enum(['defense', 'offense', 'qol', 'balance'])
        .optional()
        .describe('Default: all.'),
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
      'Rank the item slots of the build by what a realistic better item would add in DPS and EHP. The build is not changed. ' +
      '`gain` compares the present item with an estimated good rare on the same base (`benchmark`). It is an estimate, not an item on sale: search with generate_trade_search or find_best_for_slot. A score of 0 or less: the present item is already as good. ' +
      '`priority: null` means not ranked, not unimportant (flasks, charms, limbs, grafts, Viscera, empty jewel sockets; `note` says why). `suggestedMods` weights are per 1 point of the mod, so a mod with a small weight but large rolls can be worth more.',
    inputSchema: {
      slot: z.string().optional().describe('Only this slot, as list_valid_slots names it: also gives the item text of the benchmark, and estimates an empty jewel socket.'),
      modSlots: z.number().int().min(0).max(10).optional()
        .describe(`How many of the top slots get suggestedMods (default ${DEFAULT_MOD_SLOTS}; about 1 s each).`),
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
      'Export the build as a text summary, as Path of Building XML, or as an import code the user can paste into Path of Building.',
    inputSchema: {
      format: z.enum(['summary', 'xml', 'code']).optional().describe('Default "summary".'),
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
      'Save the current stats under a label, list the labels, or compare two, to follow the effect of several changes. It saves stats only and cannot bring a build back.',
    inputSchema: {
      action: z.enum(['take', 'compare', 'list']),
      label: z.string().optional().describe('For "take".'),
      labelA: z.string().optional().describe('For "compare".'),
      labelB: z.string().optional().describe('For "compare"; "current" for the stats now.'),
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
      'Return to the build as it was loaded or created, dropping every change since. Undo history is cleared, so this cannot be undone.',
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
  // Only the engine of the game used last pre-warms (PoE1 by default); the
  // other game's boots on its first call.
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
