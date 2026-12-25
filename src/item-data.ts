/**
 * search_items / get_item_text / list_item_mods / build_item: Path of Building's own item
 * data (its unique list, item bases, affixes with their spawn weights, crafting bench mods)
 * through the bridge's read-only item commands (`itemSearch`, `itemText`, `itemMods`,
 * `itemBuild` in lua/bridge.lua). Item text comes from PoB's Item class (BuildRaw), so it
 * can go straight into swap_item, compare_items, evaluate_changes or apply_changes.
 * Nothing here changes the build: no undo entry, no crash-journal record.
 */
import { z } from 'zod';
import type { BuildSession } from './build-session.js';
import type { Game } from './game.js';
import type { ToolRegistrar } from './tool-registry.js';
import { UserError } from './validation.js';

export interface ItemDataCommand {
  cmd: 'itemSearch' | 'itemText' | 'itemMods' | 'itemBuild';
  [key: string]: unknown;
}

export const ROLLS = ['max', 'min', 'avg'] as const;
export type Roll = (typeof ROLLS)[number];
export const INFLUENCES = ['Shaper', 'Elder', 'Crusader', 'Redeemer', 'Hunter', 'Warlord', 'Searing Exarch', 'Eater of Worlds'] as const;
export type Influence = (typeof INFLUENCES)[number];

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const DEFAULT_MODS_LIMIT = 50;
export const MAX_MODS_LIMIT = 200;
export const DEFAULT_ITEM_LEVEL = 86;
export const MAX_ITEM_MODS = 12;
export const MAX_CRAFTED_MODS = 3;
export const MAX_IMPLICITS = 6;
/** PoE2 rune sockets on one item (PoB-PoE2 bases have socketLimit up to 6, corruption aside). */
export const MAX_RUNE_SOCKETS = 6;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const oneLine = (max: number) =>
  z.string().trim().min(1).max(max).refine((s) => !CONTROL.test(s), { message: 'must be one line with no control characters' });
/** A mod id or mod text; " / " (or a newline) separates the lines of a multi-line mod. */
const modSpec = z.string().trim().min(1).max(300);
const rollSchema = z.enum(ROLLS).optional()
  .describe('Where ranged values roll (default "max", the last number of each range as written, usually the best roll).');
const influencesSchema = z.array(z.enum(INFLUENCES)).max(2).optional()
  .describe('[PoE1 only] Influences on the item; they unlock more mods.');
const itemLevelSchema = z.number().int().min(1).max(100).optional().describe(`Default ${DEFAULT_ITEM_LEVEL}. Mods above it cannot roll.`);

export interface SearchItemsArgs {
  query?: string;
  kind?: 'unique' | 'base' | 'any';
  slot?: string;
  modQuery?: string;
  limit?: number;
}

export const searchItemsSchema = {
  query: z.string().trim().max(100).optional()
    .describe('In the name, base or item type, e.g. "kaom", "two handed sword".'),
  kind: z.enum(['unique', 'base', 'any']).optional().describe('Default "any".'),
  slot: oneLine(60).optional().describe('Slot ("Ring 1", "Weapon 2") or item type ("Bow", "Jewel: Abyss").'),
  modQuery: z.string().trim().max(100).optional().describe('Text in a mod line or base implicit, e.g. "maximum power charges".'),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional().describe(`Default ${DEFAULT_SEARCH_LIMIT}.`),
};

export interface ItemTextArgs {
  unique?: string;
  variant?: string | number;
  base?: string;
  roll?: Roll;
  anoint?: string;
  slot?: string;
  position?: number;
}

export const itemTextSchema = {
  unique: oneLine(100).optional().describe('E.g. "Kaom\'s Heart"; "Name, Base" when several uniques share the name.'),
  variant: z.union([oneLine(100), z.number().int().min(1).max(100)]).optional()
    .describe('Name, a unique part of it ("Current") or 1-based index. Default: Path of Building\'s, usually the current version.'),
  base: oneLine(100).optional().describe('E.g. "Vaal Regalia".'),
  roll: rollSchema,
  anoint: oneLine(100).optional().describe('Name of the notable to anoint; needs `slot`.'),
  slot: oneLine(60).optional().describe('With `anoint`: slot of the item.'),
  position: z.number().int().min(1).max(4).optional().describe('With `anoint`: which one to replace when the item holds several (default 1).'),
};

export interface ListItemModsArgs {
  base: string;
  affix?: 'prefix' | 'suffix' | 'any';
  query?: string;
  itemLevel?: number;
  influences?: Influence[];
  includeCrafted?: boolean;
  limit?: number;
}

export const listItemModsSchema = {
  base: oneLine(100).describe('E.g. "Vaal Regalia".'),
  affix: z.enum(['prefix', 'suffix', 'any']).optional().describe('Default "any".'),
  query: z.string().trim().max(100).optional().describe('Text in the mod, its id or affix name.'),
  itemLevel: itemLevelSchema,
  influences: influencesSchema,
  includeCrafted: z.boolean().optional().describe('[PoE1 only] Also list crafting bench mods; pass their `text` to build_item `crafted`.'),
  limit: z.number().int().min(1).max(MAX_MODS_LIMIT).optional().describe(`Default ${DEFAULT_MODS_LIMIT}.`),
};

export interface BuildItemArgs {
  base: string;
  rarity?: 'normal' | 'magic' | 'rare';
  name?: string;
  itemLevel?: number;
  quality?: number;
  mods?: string[];
  crafted?: string[];
  implicits?: string[];
  influences?: Influence[];
  corrupted?: boolean;
  roll?: Roll;
  sockets?: number;
  runes?: string[];
}

export const buildItemSchema = {
  base: oneLine(100).describe('E.g. "Vaal Regalia".'),
  rarity: z.enum(['normal', 'magic', 'rare']).optional()
    .describe('Default: the highest the base can be, usually "rare" (3 prefixes, 3 suffixes; jewels 2 and 2). Flasks, tinctures and charms are at most "magic" (1 and 1), PoE2 limbs always "normal".'),
  name: oneLine(60).optional(),
  itemLevel: itemLevelSchema,
  quality: z.number().int().min(0).max(30).optional().describe('Default: as Path of Building makes new items (PoE1: 20 on weapons and armour).'),
  mods: z.array(modSpec).max(MAX_ITEM_MODS).optional()
    .describe('Ids from list_item_mods ("IncreasedLife7"), their text ("+(100-114) to maximum Life", takes `roll`) or a rolled line ("+110 to maximum Life").'),
  crafted: z.array(modSpec).max(MAX_CRAFTED_MODS).optional()
    .describe('[PoE1 only] Crafting bench mods, by text or rolled line as in `mods`. They take up prefixes or suffixes.'),
  implicits: z.array(oneLine(200)).max(MAX_IMPLICITS).optional()
    .describe("Lines that replace the base's implicits (eldritch, corruption, cluster jewel enchant). Not checked against the base."),
  influences: influencesSchema,
  corrupted: z.boolean().optional(),
  roll: rollSchema,
  sockets: z.number().int().min(0).max(MAX_RUNE_SOCKETS).optional()
    .describe('[PoE2 only] Rune sockets (default: as many as the base allows).'),
  runes: z.array(oneLine(100)).max(MAX_RUNE_SOCKETS).optional()
    .describe('[PoE2 only] Runes and soul cores by name, in socket order, e.g. "Storm Rune"; "None" leaves a socket empty.'),
};

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

export async function searchItems(session: BuildSession, args: SearchItemsArgs): Promise<unknown> {
  if (!hasText(args.query) && !hasText(args.slot) && !hasText(args.modQuery)) {
    throw new UserError('Give a query, a slot or a modQuery');
  }
  return session.readItemData({
    cmd: 'itemSearch',
    query: args.query?.trim() ?? '',
    kind: args.kind ?? 'any',
    slot: hasText(args.slot) ? args.slot.trim() : undefined,
    modQuery: hasText(args.modQuery) ? args.modQuery.trim() : undefined,
    limit: args.limit ?? DEFAULT_SEARCH_LIMIT,
  });
}

export async function getItemText(session: BuildSession, args: ItemTextArgs): Promise<unknown> {
  if (hasText(args.anoint)) {
    if (!hasText(args.slot)) throw new UserError('anoint needs `slot`: the slot of the item to anoint');
    if (hasText(args.unique) || hasText(args.base) || args.variant !== undefined || args.roll !== undefined) {
      throw new UserError('anoint works on the item in `slot`: leave out unique, base, variant and roll');
    }
    return session.readItemData({ cmd: 'itemText', anoint: args.anoint.trim(), slot: args.slot.trim(), position: args.position });
  }
  if (args.slot !== undefined || args.position !== undefined) throw new UserError('slot and position are only for `anoint`');
  if (hasText(args.unique) === hasText(args.base)) throw new UserError('Give either unique or base (one of them)');
  if (args.variant !== undefined && !hasText(args.unique)) throw new UserError('variant is only for uniques');
  return session.readItemData({ cmd: 'itemText', unique: args.unique, variant: args.variant, base: args.base, roll: args.roll });
}

/** Arguments of the other game refused (the bridge also refuses them). */
function checkGameArgs(game: Game, args: { influences?: unknown[]; includeCrafted?: boolean; crafted?: unknown[]; sockets?: number; runes?: unknown[] }): void {
  if (game === 'poe2') {
    if ((args.influences?.length ?? 0) > 0) throw new UserError('influences are PoE1 only: Path of Exile 2 items have no influences; leave them out');
    if (args.includeCrafted === true) throw new UserError('includeCrafted is PoE1 only: Path of Building has no crafting bench for Path of Exile 2; leave it out');
    if ((args.crafted?.length ?? 0) > 0) throw new UserError('crafted (crafting bench mods) is PoE1 only: Path of Building has no crafting bench for Path of Exile 2; give the mods in mods');
  } else {
    if (args.sockets !== undefined) throw new UserError('sockets is PoE2 only (rune sockets); leave it out');
    if ((args.runes?.length ?? 0) > 0) throw new UserError('runes is PoE2 only (runes and soul cores); leave it out');
  }
}

export async function listItemMods(session: BuildSession, args: ListItemModsArgs, game: Game = 'poe1'): Promise<unknown> {
  checkGameArgs(game, args);
  return session.readItemData({
    cmd: 'itemMods',
    base: args.base,
    affix: args.affix ?? 'any',
    query: hasText(args.query) ? args.query.trim() : undefined,
    itemLevel: args.itemLevel ?? DEFAULT_ITEM_LEVEL,
    influences: args.influences ?? [],
    includeCrafted: args.includeCrafted === true,
    limit: args.limit ?? DEFAULT_MODS_LIMIT,
  });
}

function checkUnique(list: string[] | undefined, what: string): void {
  if (!list) return;
  const seen = new Set<string>();
  for (const entry of list) {
    const key = entry.trim().toLowerCase();
    if (seen.has(key)) throw new UserError(`${what} lists "${entry.trim()}" twice`);
    seen.add(key);
  }
}

export async function buildItem(session: BuildSession, args: BuildItemArgs, game: Game = 'poe1'): Promise<unknown> {
  checkGameArgs(game, args);
  checkUnique(args.mods, 'mods');
  checkUnique(args.crafted, 'crafted');
  checkUnique(args.influences, 'influences');
  return session.readItemData({
    cmd: 'itemBuild',
    base: args.base,
    rarity: args.rarity,
    name: args.name,
    itemLevel: args.itemLevel ?? DEFAULT_ITEM_LEVEL,
    quality: args.quality,
    mods: args.mods ?? [],
    crafted: args.crafted ?? [],
    implicits: args.implicits,
    influences: args.influences ?? [],
    corrupted: args.corrupted === true,
    roll: args.roll,
    ...(args.sockets !== undefined ? { sockets: args.sockets } : {}),
    ...(args.runes !== undefined ? { runes: args.runes } : {}),
  });
}

export function registerItemDataTools(tools: ToolRegistrar): void {
  tools.engine<SearchItemsArgs>(
    'search_items',
    {
      description:
        "Search Path of Building's unique items and item bases by name, type, slot or mod text: base, slot, level requirement, variants and the first mod lines (`modsMore` counts the rest). " +
        'get_item_text gives the full item; find_best_for_slot ranks uniques on the build.',
      inputSchema: searchItemsSchema,
    },
    (args, session) => searchItems(session, args),
  );

  tools.engine<ItemTextArgs>(
    'get_item_text',
    {
      description:
        "Item text to pass to swap_item, compare_items, evaluate_changes or apply_changes: of a `unique`, of a plain normal `base`, or of the build's item in `slot` with another `anoint`. The build is not changed. " +
        'Ranged mods of a unique take the last number of their range unless `roll` says otherwise, usually better than a real item.',
      inputSchema: itemTextSchema,
    },
    (args, session) => getItemText(session, args),
  );

  tools.engine<ListItemModsArgs>(
    'list_item_mods',
    {
      description:
        'List the prefixes and suffixes that can roll on an item base: id, tier (1 is the best), group (an item takes one mod per group), weight (how often it rolls) and text with ranges. Use the ids or texts in build_item. ' +
        'Not listed: essence, eldritch, fossil, harvest, veiled, delve and (PoE2) desecrated mods.',
      inputSchema: listItemModsSchema,
    },
    (args, session, { game }) => listItemMods(session, args, game),
  );

  tools.engine<BuildItemArgs>(
    'build_item',
    {
      description:
        'Make a normal, magic or rare item from a base and mods, and return its text for swap_item, compare_items, evaluate_changes or apply_changes. The build is not changed. ' +
        'Refused when a mod cannot roll on the base at that item level, for too many prefixes or suffixes, or for two mods of one group. Pass on `warnings`.',
      inputSchema: buildItemSchema,
    },
    (args, session, { game }) => buildItem(session, args, game),
  );
}
