/** generate_trade_search / search_trade_mods: argument and bridge result types, option lists, Zod schema. */
import { z } from 'zod';

/** What the bridge's `tradeQuery` command returns (PoB's TradeQueryGenerator, its filter cap lifted: 2.67's MAX_FILTERS, 2.68's complexity budget). */
export interface TradeQueryRaw {
  /** The full request JSON: {query: {filters, status, stats}, sort, engine}; stats[0] is the weight group, no empty groups. */
  queryJson: string;
  pobMessage: string | null;
  capLifted: boolean;
  itemCategory: string | null;
  currentItem: string | null;
  statWeights: { stat: string; label: string; weight: number }[];
  texts: { id: string; text: string }[];
  /** Requested ids whose stat PoB weighs through a pseudo "total" filter (fire res -> pseudo total fire res). */
  pseudoMap: { from: string; to: string }[];
  calcSeconds: number;
  /** Flask slots: the flask kind searched (flaskType, else the equipped flask's). */
  flaskType?: string;
  /** Grafts and tinctures (no trade category in PoB's data): the base type the search is filtered by. */
  baseType?: string;
  /** Grafts and tinctures: mod lines (numbers as #) PoB's mod processing found no trade stat for, so they are not weighed (an empty list may come as {}). */
  unmatchedMods?: string[] | Record<string, never>;
  /** Flask slots holding no flask of that kind: the blank base the mods were tried on. */
  testBase?: string;
  /** The flask slot is inactive in the build and was evaluated active for the call. */
  evaluatedActive?: true;
  /** A special unique search (`unique`): its name. */
  unique?: (typeof UNIQUES)[number];
  /** The slot the search ran against (null: a Megalomaniac search on a build without a usable socket). */
  slot?: string | null;
  /** PoE2: the generator's MAX_FILTERS or the same 35-filter limit on complexity-based engines. Absent on PoE1. */
  maxFilters?: number;
  /** PoE2: notes on how the search was built (e.g. charm slot mods left out). */
  notes?: string[] | Record<string, never>;
}

/** One Viscera part ranked for a Wickerman slot (BuildSession.rankViscera). */
export interface VisceraCandidate {
  name: string;
  baseName: string;
  /** (PoB's WeightedRatioOutputs of the build with the part - of the build as it is) x 1000; 0 = no change. */
  score: number;
  /** CombinedDPS / TotalEHP / Life with the part in the slot (compare_items' numbers for itemText). */
  stats: Record<string, number>;
  /** Those stats minus the build's. */
  change: Record<string, number>;
  /** PoB's text of the part, for compare_items / swap_item. */
  itemText: string;
}

export interface VisceraRanking {
  slot: string;
  currentItem: string | null;
  statWeights: { stat: string; label: string; weight: number }[];
  /** Parts that fit the slot (all were evaluated). */
  total: number;
  /** The best `limit` parts, highest score first. */
  candidates: VisceraCandidate[];
  /** Parts the probe could not evaluate. */
  errors: { name: string; error: string }[];
}

/** The Wickerman slots (3.30 trees), which hold Viscera parts. */
export const WICKERMAN_SLOTS = new Set(['Head', 'Body', 'Arm', 'Leg']);
/** Graft slots (3.27 trees). */
export const GRAFT_SLOT_RE = /^Graft \d$/;

export interface TradeModsResult {
  itemCategory: string | null;
  total: number;
  /**
   * `preferred`: a pseudo total PoB weighs that stat through (listed first); `preferredTradeId`: use it instead.
   * `weightable: false`: PoB leaves the stat out of weighted searches (all/hybrid resistances and attributes, counted
   * by the pseudo totals in `preferredTradeIds`), so weightAdjustments refuse it; it still works in requiredMods.
   */
  mods: {
    tradeId: string; text: string; type: 'Explicit' | 'Implicit' | 'Corrupted' | 'Enchant' | 'Rune' | 'Pseudo';
    preferred?: true; preferredTradeId?: string; weightable?: false; preferredTradeIds?: string[];
  }[];
}

export const MAX_FILTERS = 36; // PoB 2.67's MAX_FILTERS (TradeQueryGenerator.lua); the server's cap on every PoB version
export const DEFAULT_STAT_WEIGHTS = [{ stat: 'FullDPS', weight: 1 }, { stat: 'TotalEHP', weight: 0.5 }];
export const TRADE_TYPES = ['securable', 'available', 'onlineleague', 'online', 'any'] as const;
export const ELDRITCH = ['copyCurrent', 'keepRegular', 'keepRegularPresence', 'remove'] as const;
const INFLUENCES = ['shaper', 'elder', 'warlord', 'hunter', 'crusader', 'redeemer'] as const;
/** PoE1 currencies (PoB's trade popup) and PoE2's (PoB-PoE2's currencyTable); the schema takes either, checked per game. */
export const POE1_CURRENCIES: readonly string[] = ['chaos-equivalent', 'chaos', 'divine', 'alch', 'alt', 'chrome', 'exalted', 'blessed', 'chisel',
  'gcp', 'jewellers', 'scour', 'regret', 'fusing', 'chance', 'regal', 'vaal'];
export const POE2_CURRENCIES: readonly string[] = ['exalted-equivalent', 'exalted', 'chaos', 'divine', 'aug', 'transmute', 'regal', 'vaal', 'annul',
  'alch', 'mirror'];
const CURRENCIES = ['chaos-equivalent', 'chaos', 'divine', 'alch', 'alt', 'chrome', 'exalted', 'blessed', 'chisel',
  'gcp', 'jewellers', 'scour', 'regret', 'fusing', 'chance', 'regal', 'vaal', 'exalted-equivalent', 'aug', 'transmute', 'annul',
  'mirror'] as const;
const onlyIn = (own: readonly string[], other: readonly string[]): string => own.filter((c) => !other.includes(c)).join(', ');
const MAX_PRICE_TEXT = 'Default currency: PoE1 "chaos-equivalent", PoE2 "exalted-equivalent". ' +
  `PoE1 only: ${onlyIn(POE1_CURRENCIES, POE2_CURRENCIES)}. PoE2 only: ${onlyIn(POE2_CURRENCIES, POE1_CURRENCIES)}.`;
export const ELDRITCH_SLOTS = new Set(['Body Armour', 'Helmet', 'Gloves', 'Boots']);
export const JEWEL_TYPES = ['base', 'abyss', 'radius', 'any'] as const;
export const POE1_JEWEL_TYPES: readonly string[] = ['base', 'abyss', 'any'];
export const POE2_JEWEL_TYPES: readonly string[] = ['base', 'radius', 'any'];
/** The special uniques of PoB's trade tab ("Other trades"), searched with the generator's options.special: PoE1's, then PoE2's. */
export const UNIQUES = ["Watcher's Eye", 'Megalomaniac', 'Pearl of Tsoatha', 'Heart of the Well', 'Against the Darkness'] as const;
export const POE1_UNIQUES: readonly string[] = ["Watcher's Eye", 'Megalomaniac', 'Pearl of Tsoatha'];
export const POE2_UNIQUES: readonly string[] = ['Megalomaniac', 'Heart of the Well', 'Against the Darkness'];
/** PoE2: the slots PoB-PoE2's trade popup offers rune weights on (includeRunes) and the slots it offers no socket filter on. */
export const RUNE_SLOT_RE = /^(Weapon [12](?: Swap| Set 3)?|Helmet|Body Armour|Gloves|Boots)$/;
export const POE2_NO_SOCKETS_RE = /Flask|Belt|Ring|Amulet|Charm/;
/** PoE2 gear jewel sockets ("Body Armour Jewel Socket 1") and passive-tree sockets. */
export const POE2_JEWEL_SLOT_RE = /^Jewel \d+$|Jewel Socket \d+$/;
const UNIQUE_TEXT = "Search for one of these uniques by its mods instead. PoE1: Watcher's Eye (`slot`: an allocated tree socket without a cluster jewel), Pearl of Tsoatha (a ring slot), Megalomaniac (`slot` optional). " +
  'PoE2: Megalomaniac, Heart of the Well, Against the Darkness (`slot`: an allocated tree socket, optional). ' +
  'Most options about the item (sockets, influences, jewelType and so on) are refused with it.';
/** "tincture" searches the tincture in the slot (the bridge refuses it when there is none: slotChecks.tinctureTradeRefusal). */
export const FLASK_TYPES = ['life', 'mana', 'hybrid', 'utility', 'tincture'] as const;
const FLASK_TYPE_TEXT = '[PoE1 only] Flask slots: the kind of flask to weigh mods on (default: the equipped kind; required for an empty slot). ' +
  'Results can still include other kinds. "tincture" needs a tincture in the slot.';
/** Passive-tree jewel sockets ("Jewel <nodeId>") and abyssal sockets ("<slot> Abyssal Socket N"). */
export const JEWEL_SLOT_RE = /^Jewel \d+$|Abyssal Socket \d+$/;
/** Up to two `|` suffixes: option stats (one) and Pearl of Tsoatha's support filters (`explicit.stat_4089743927|<slot>|<support>`). */
export const TRADE_ID_RE = /^[a-z]+\.[a-z0-9_]+(?:\|[a-z0-9_]+){0,2}$/;

const JEWEL_TYPE_TEXT = 'Tree jewel sockets: which jewels to search (cluster jewels cannot be searched, except by `unique` Megalomaniac on PoE1). PoE1: "base", "abyss" or "any"; PoE2: "base", "radius" or "any". ' +
  'Default: the kind socketed there, else "base". Abyssal sockets take only "abyss", PoE2 gear jewel sockets only "base".';

const tradeId = z.string().max(80).describe('From search_trade_mods, e.g. "explicit.stat_3299347043".');

export interface TradeSearchArgs {
  /** Required except for a Megalomaniac search (`unique`). */
  slot?: string;
  league: string;
  realm?: 'pc' | 'xbox' | 'sony';
  includeRunes?: boolean;
  statWeights?: { stat: string; weight: number }[];
  tradeType?: (typeof TRADE_TYPES)[number];
  includeCorrupted?: boolean;
  includeEldritch?: (typeof ELDRITCH)[number];
  includeScourge?: boolean;
  includeTalisman?: boolean;
  includeMirrored?: boolean;
  influences?: (typeof INFLUENCES)[number][];
  maxPrice?: { amount: number; currency?: (typeof CURRENCIES)[number] };
  maxLevel?: number;
  sockets?: number;
  links?: number;
  jewelType?: (typeof JEWEL_TYPES)[number];
  flaskType?: (typeof FLASK_TYPES)[number];
  unique?: (typeof UNIQUES)[number];
  requiredMods?: { tradeId: string; min?: number }[];
  weightAdjustments?: { tradeId: string; weight: number }[];
  minWeightedSum?: number;
}

export const tradeSearchSchema = {
  slot: z.string().min(1).optional().describe('As list_valid_slots names it: gear or flask slot, abyssal socket ("Belt Abyssal Socket 1"), allocated tree socket ("Jewel 26725"); PoE2 also charm slot, gear jewel socket. Required, except for `unique` Megalomaniac (PoE2: any `unique`).'),
  league: z.string().describe('Exactly as on the trade site, e.g. "Standard" or the current challenge league.'),
  realm: z.enum(['pc', 'xbox', 'sony']).optional().describe('Default "pc"; the consoles are PoE1 only.'),
  statWeights: z.array(z.object({ stat: z.string().min(1).max(64), weight: z.number().gt(0).lte(10) })).min(1).max(20).optional()
    .describe('What to optimise: Path of Building stat names with multipliers (default FullDPS 1, TotalEHP 0.5).'),
  tradeType: z.enum(TRADE_TYPES).optional().describe('Default "available": instant buyout and in person.'),
  includeCorrupted: z.boolean().optional().describe('Weigh corrupted implicits (default: true unless the current item is corrupted).'),
  includeEldritch: z.enum(ELDRITCH).optional().describe('[PoE1 only] Body armour, helmet, gloves, boots: "keep..." weighs eldritch implicits (default "copyCurrent": not weighed).'),
  includeScourge: z.boolean().optional().describe('[PoE1 only] Weigh scourge mods (default: only in Standard and Hardcore).'),
  includeTalisman: z.boolean().optional().describe('[PoE1 only] Amulets: weigh talisman implicits (default false).'),
  includeMirrored: z.boolean().optional().describe('Default true; PoE1 `unique` searches always leave mirrored items out.'),
  includeRunes: z.boolean().optional().describe('[PoE2 only] Weapons, helmet, body armour, gloves, boots: also weigh rune and soul core mods (default false).'),
  influences: z.array(z.enum(INFLUENCES)).max(2).optional().describe('[PoE1 only] Influences the item must have (required; Path of Building 2.68 and newer do not weigh them).'),
  maxPrice: z.object({ amount: z.number().int().positive().max(1_000_000), currency: z.enum(CURRENCIES).optional() }).optional()
    .describe(MAX_PRICE_TEXT),
  maxLevel: z.number().int().min(1).max(100).optional().describe('Highest level requirement.'),
  sockets: z.number().int().min(1).max(6).optional().describe('PoE1: exact number of empty sockets. PoE2: minimum number of rune sockets.'),
  links: z.number().int().min(1).max(6).optional().describe('[PoE1 only] Exact number of links (armour and weapons).'),
  jewelType: z.enum(JEWEL_TYPES).optional().describe(JEWEL_TYPE_TEXT),
  flaskType: z.enum(FLASK_TYPES).optional().describe(FLASK_TYPE_TEXT),
  unique: z.enum(UNIQUES).optional().describe(UNIQUE_TEXT),
  requiredMods: z.array(z.object({ tradeId, min: z.number().optional() })).max(10).optional()
    .describe('Every listed mod must be on the item, at `min` or more when given.'),
  weightAdjustments: z.array(z.object({ tradeId, weight: z.number().min(-1000).max(1000) })).max(MAX_FILTERS).optional()
    .describe('Change the measured weights: set one, add a mod, or drop it (weight 0). Use it for example for resistances, which weigh 0 while yours are capped. PoE1: single resistances and attributes count through their pseudo total; combined ones cannot be weighed.'),
  minWeightedSum: z.number().optional().describe("Default: half the current item's weighted sum, 0 without one."),
};
