/** generate_trade_search: the offline trade-site URL and the tool response. */
import type { Game } from './game.js';
import { validateLeague } from './trade-search-command.js';
import { applyWeightFilters, round } from './trade-search-filters.js';
import type { TradeQueryRaw, TradeSearchArgs, VisceraRanking } from './trade-search-schema.js';

/** PoB's urlEncode (Modules/Common.lua): every byte outside [A-Za-z0-9_.~-] as %XX. */
function pobUrlEncode(text: string): string {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9_.~-]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/**
 * TradeQuery.lua's browser URL: hostName .. "trade/search" [/realm] /league ?q=<query>. PoE2 (PoB-PoE2's
 * TradeQuery): hostName .. "trade2/search" /poe2 /league ?q=<query>, the poe2 realm.
 */
export function tradeSearchUrl(league: string, realm: string, query: unknown, game: Game = 'poe1'): string {
  const path = game === 'poe2' ? 'trade2/search' : 'trade/search';
  const realmPart = realm === 'pc' ? '' : `/${realm}`;
  return `https://www.pathofexile.com/${path}${realmPart}/${pobUrlEncode(league)}?q=${pobUrlEncode(JSON.stringify(query))}`;
}

/** The generate_trade_search response: URL, final filters and what the cap dropped. */
export function buildTradeSearch(args: TradeSearchArgs, raw: TradeQueryRaw, game: Game = 'poe1'): Record<string, unknown> {
  const league = validateLeague(args.league);
  const poe2 = game === 'poe2';
  const realm = poe2 ? 'poe2' : args.realm ?? 'pc';
  const { query, texts, kept, dropped, budget, pobDefaultMin, minWeightedSum } = applyWeightFilters(args, raw);
  const requiredMods = args.requiredMods ?? [];
  const megalomaniac = args.unique === 'Megalomaniac';
  /** A Megalomaniac filter's notable: "1 Added Passive Skill is <name>" (PoE2: "Allocates <name>"). */
  const notable = (text: string) => (poe2 ? /^Allocates (.+)$/ : /^1 Added Passive Skill is (.+)$/).exec(text)?.[1];
  return {
    url: tradeSearchUrl(league, realm, query, game),
    league,
    realm,
    ...(args.unique !== undefined ? { unique: args.unique } : {}),
    slot: raw.slot !== undefined ? raw.slot : args.slot,
    itemCategory: raw.itemCategory,
    currentItem: raw.currentItem,
    ...(raw.flaskType !== undefined ? { flaskType: raw.flaskType } : {}),
    ...(raw.testBase !== undefined ? { testBase: raw.testBase } : {}),
    ...(raw.baseType !== undefined && raw.itemCategory === 'Charm' ? {
      baseType: raw.baseType,
      baseTypeNote: `The trade site has no charm category, so the search is filtered by the base type of the charm in the slot ` +
        `(${raw.baseType}); its mods are weighed from Path of Building's charm mods.`,
    } : raw.baseType !== undefined ? {
      baseType: raw.baseType,
      baseTypeNote: `Path of Building's trade data has no ${raw.itemCategory === 'Graft' ? 'graft' : 'tincture'} category, so the search ` +
        `is filtered by the base type of the item in the slot (${raw.baseType}) instead; its mods are weighed from Path of Building's ` +
        (raw.itemCategory === 'Graft'
          ? 'graft mods that can roll on that base (graft base implicits have no mod data in Path of Building and are not weighed).'
          : 'tincture mods that can roll on that base and the base\'s implicit.'),
    } : {}),
    ...(Array.isArray(raw.unmatchedMods) && raw.unmatchedMods.length > 0 ? {
      unmatchedMods: { count: raw.unmatchedMods.length, lines: raw.unmatchedMods.slice(0, 10) },
      unmatchedNote: `${raw.unmatchedMods.length} mod line(s) that can roll on this base have no matching stat in Path of Building's ` +
        'trade data, so the search cannot weigh them (lines lists up to 10, numbers as #).',
    } : {}),
    ...(raw.evaluatedActive ? {
      evaluatedActive: true,
      activeNote: `The ${raw.flaskType === 'charm' ? 'charm' : 'flask'} slot is inactive in the build (Path of Building would weigh every mod at 0 there), so the weights were ` +
        'computed with it active; the build is unchanged. set_flask_active turns it on.',
    } : {}),
    statWeights: raw.statWeights,
    minWeightedSum,
    pobDefaultMinWeightedSum: round(pobDefaultMin, 6),
    currentItemWeightedValue: round(pobDefaultMin * 2, 6),
    filterBudget: budget,
    capLifted: raw.capLifted,
    ...(raw.capLifted ? {} : {
      capWarning: 'This Path of Building version returned an already capped weight list (it applies its own filter limit), ' +
        'so droppedByCap only lists filters dropped after that and filters PoB dropped cannot come back.',
    }),
    filters: kept.map((f) => {
      const name = megalomaniac ? notable(f.text) : undefined;
      return { ...f, weight: round(f.weight), ...(name !== undefined ? { notable: name } : {}) };
    }),
    requiredMods: requiredMods.map((m) => ({ tradeId: m.tradeId, text: texts.get(m.tradeId) ?? m.tradeId, min: m.min ?? null })),
    droppedByCap: {
      count: dropped.length,
      top: dropped.slice(0, 5).map((f) => ({ tradeId: f.tradeId, text: f.text, weight: round(f.weight) })),
    },
    note: megalomaniac && poe2
      ? 'Megalomaniac: each filter is a notable it can allocate ("Allocates <notable>"), weight ~ stat-score gain of that notable ' +
        'allocated on the build (score = sum of statWeights x relative stat change x 1000). Results are sorted by weighted sum, highest ' +
        'first, and must reach minWeightedSum (PoB\'s default: half the worth of the jewel in slot, 0 without one).'
      : megalomaniac
      ? 'Megalomaniac: each filter is a cluster notable it can add, weight ~ stat-score gain of that notable allocated on the build ' +
        '(score = sum of statWeights x relative stat change x 1000), plus, when slot holds a jewel, what that jewel is worth (Path of ' +
        'Building measures from the build without it, so every weight includes it). Results are sorted by weighted sum, highest first, ' +
        'and must reach minWeightedSum (PoB\'s default: half the worth of the jewel in slot, 0 without one).'
      : 'weight ~ stat-score gain per 1 point of the mod (score = sum of statWeights x relative stat change x 1000); ' +
        'results are sorted by weighted sum, highest first, and must reach minWeightedSum. ' +
        'PoB scores stats already capped (e.g. resistances) as 0: add weightAdjustments for what the replaced item provided.',
    ...(Array.isArray(raw.notes) && raw.notes.length > 0 ? { notes: raw.notes } : {}),
    calcSeconds: round(raw.calcSeconds, 3),
  };
}

/** generate_trade_search for a Wickerman slot: the ranked Viscera parts (no trade link). */
export function buildVisceraRanking(args: TradeSearchArgs, ranking: VisceraRanking): Record<string, unknown> {
  return {
    url: null,
    league: validateLeague(args.league),
    slot: ranking.slot,
    itemCategory: 'Viscera',
    currentItem: ranking.currentItem,
    statWeights: ranking.statWeights,
    evaluated: ranking.total,
    returned: ranking.candidates.length,
    candidates: ranking.candidates.map((c, i) => ({ rank: i + 1, ...c })),
    ...(ranking.errors.length > 0 ? { errors: ranking.errors } : {}),
    note: 'Viscera parts have fixed implicits and no affixes, so there is no mod search: every Viscera part in Path of Building\'s list that ' +
      'fits the slot was put in it and measured (read-only; compare_items gives the same numbers for its itemText), ranked by score = ' +
      '(sum of statWeights x relative stat change) x 1000, 0 = no change from the build as it is. No trade link: Path of Building\'s ' +
      'trade data has no Viscera category or stats, so search the part\'s name on the trade site yourself; swap_item with itemText equips one.',
  };
}
