/**
 * generate_trade_search / search_trade_mods on Path of Exile 2 (PoB-PoE2's TradeQueryGenerator, through the
 * bridge's `tradeQuery` / `searchTradeMods` and lua/poe2/trade.lua): the argument checks and the bridge command
 * for PoE2, and its trade2 link. PoE1-only options that would change the search are refused (a value that changes
 * nothing, e.g. includeScourge false, is accepted); PoE1's checks stay in trade-search-command.ts.
 */
import { UserError } from './validation.js';
import {
  DEFAULT_STAT_WEIGHTS, POE1_CURRENCIES, POE2_CURRENCIES, POE2_JEWEL_SLOT_RE, POE2_JEWEL_TYPES, POE2_NO_SOCKETS_RE, POE2_UNIQUES,
  RUNE_SLOT_RE, TRADE_ID_RE, type TradeSearchArgs,
} from './trade-search-schema.js';

const POE1_ONLY = 'is PoE1 only (Path of Exile 2 has none); leave it out';

function checkTradeIds(ids: string[], what: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (!TRADE_ID_RE.test(id)) throw new UserError(`Invalid trade stat id in ${what}: "${id}" (expected e.g. "explicit.stat_3299347043"; use search_trade_mods)`);
    if (seen.has(id)) throw new UserError(`Duplicate trade stat id in ${what}: ${id}`);
    seen.add(id);
  }
}

/** The options PoE2 has no use for, when given a value that would change a PoE1 search. */
function refusePoE1Options(args: TradeSearchArgs): void {
  const refused: [string, boolean][] = [
    ['influences', (args.influences?.length ?? 0) > 0],
    ['links', args.links !== undefined],
    ['includeScourge true', args.includeScourge === true],
    ['includeTalisman true', args.includeTalisman === true],
    [`includeEldritch "${args.includeEldritch}"`, args.includeEldritch?.startsWith('keep') === true],
    ['flaskType', args.flaskType !== undefined],
  ];
  for (const [name, given] of refused) {
    if (given) {
      throw new UserError(name === 'flaskType'
        ? 'flaskType is PoE1 only: on Path of Exile 2 the slot decides the flask (Flask 1 holds life flasks, Flask 2 mana flasks); leave it out'
        : `${name} ${POE1_ONLY}`);
    }
  }
  if (args.realm !== undefined && args.realm !== 'pc') {
    throw new UserError(`realm "${args.realm}" is PoE1 only: Path of Exile 2 trade searches run on the trade2 site's poe2 realm (leave realm out)`);
  }
  if (args.jewelType !== undefined && !POE2_JEWEL_TYPES.includes(args.jewelType)) {
    throw new UserError(`jewelType "${args.jewelType}" is PoE1 only: Path of Exile 2 jewel searches take "base", "radius" or "any"`);
  }
  if (args.unique !== undefined && !POE2_UNIQUES.includes(args.unique)) {
    throw new UserError(`unique "${args.unique}" is PoE1 only: Path of Building's Path of Exile 2 trade tab searches ${POE2_UNIQUES.map((u) => `"${u}"`).join(', ')}`);
  }
  const currency = args.maxPrice?.currency;
  if (currency !== undefined && !POE2_CURRENCIES.includes(currency)) {
    throw new UserError(`maxPrice currency "${currency}" ${POE1_CURRENCIES.includes(currency) ? 'is a PoE1 currency' : 'is unknown'}: ` +
      `Path of Exile 2 searches take ${POE2_CURRENCIES.join(', ')}`);
  }
}

/** The bridge's `tradeQuery` command for a PoE2 search (the league is checked by the caller). */
export function poe2TradeQueryCommand(args: TradeSearchArgs): Record<string, unknown> {
  refusePoE1Options(args);
  const slot = args.slot ?? '';
  const unique = args.unique;
  const weights = args.statWeights ?? DEFAULT_STAT_WEIGHTS;
  if (new Set(weights.map((w) => w.stat)).size !== weights.length) throw new UserError('statWeights lists a stat more than once');
  checkTradeIds((args.requiredMods ?? []).map((m) => m.tradeId), 'requiredMods');
  checkTradeIds((args.weightAdjustments ?? []).map((m) => m.tradeId), 'weightAdjustments');
  if (unique === undefined && args.slot === undefined) throw new UserError('slot is required (except for a unique search); see list_valid_slots');
  if (unique !== undefined) {
    for (const [name, given] of [['sockets', args.sockets !== undefined], ['includeRunes true', args.includeRunes === true]] as const) {
      if (given) throw new UserError(`${name} does not apply to ${unique} searches (Path of Building's unique search does not offer it)`);
    }
  }
  const jewelSlot = POE2_JEWEL_SLOT_RE.test(slot);
  if (args.sockets !== undefined && unique === undefined && (jewelSlot || POE2_NO_SOCKETS_RE.test(slot))) {
    throw new UserError(`sockets is not available for ${slot} (Path of Building offers the rune socket filter on weapons and armour only)`);
  }
  if (args.includeRunes === true && unique === undefined && !RUNE_SLOT_RE.test(slot)) {
    throw new UserError(`includeRunes only applies to Weapon 1/2, Helmet, Body Armour, Gloves and Boots (the slots Path of Building's trade ` +
      `popup offers rune weights on), not ${slot}`);
  }
  const currency = args.maxPrice?.currency ?? 'exalted-equivalent';
  return {
    cmd: 'tradeQuery',
    ...(args.slot !== undefined ? { slot: args.slot } : {}),
    ...(unique !== undefined ? { unique } : {}),
    ...(args.jewelType !== undefined ? { jewelType: args.jewelType } : {}),
    statWeights: weights,
    tradeIds: [...(args.requiredMods ?? []), ...(args.weightAdjustments ?? [])].map((m) => m.tradeId),
    adjustmentIds: (args.weightAdjustments ?? []).filter((m) => m.weight !== 0).map((m) => m.tradeId),
    options: {
      tradeType: args.tradeType ?? 'available',
      includeCorrupted: args.includeCorrupted,
      includeMirrored: args.includeMirrored ?? true,
      includeRunes: args.includeRunes === true,
      maxPrice: args.maxPrice?.amount,
      maxPriceType: currency === 'exalted-equivalent' ? undefined : currency,
      maxLevel: args.maxLevel,
      sockets: args.sockets,
    },
  };
}

/** search_trade_mods on PoE2: the PoE1-only arguments refused. */
export function poe2TradeModsChecks(args: { jewelType?: string; flaskType?: string; unique?: string }): void {
  if (args.flaskType !== undefined) {
    throw new UserError('flaskType is PoE1 only: on Path of Exile 2 the slot decides the flask (Flask 1 holds life flasks, Flask 2 mana flasks); leave it out');
  }
  if (args.jewelType !== undefined && !POE2_JEWEL_TYPES.includes(args.jewelType)) {
    throw new UserError(`jewelType "${args.jewelType}" is PoE1 only: Path of Exile 2 jewel searches take "base", "radius" or "any"`);
  }
  if (args.unique !== undefined && !POE2_UNIQUES.includes(args.unique)) {
    throw new UserError(`unique "${args.unique}" is PoE1 only: Path of Building's Path of Exile 2 trade tab searches ${POE2_UNIQUES.map((u) => `"${u}"`).join(', ')}`);
  }
}
