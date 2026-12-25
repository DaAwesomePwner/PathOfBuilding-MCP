/**
 * generate_trade_search / search_trade_mods registration. The pieces:
 * trade-search-schema (types, schema), trade-search-command (validation, bridge
 * command), trade-search-filters (adjustments, cap), trade-search-response (URL, response).
 */
import { z } from 'zod';
import type { ToolRegistrar } from './tool-registry.js';
import { poe2TradeModsChecks } from './poe2-trade.js';
import { isWickermanSlot, refusePoE2Options, tradeQueryCommand, visceraRankArgs } from './trade-search-command.js';
import { buildTradeSearch, buildVisceraRanking } from './trade-search-response.js';
import { FLASK_TYPES, JEWEL_TYPES, tradeSearchSchema, UNIQUES, type TradeSearchArgs } from './trade-search-schema.js';
import { UserError } from './validation.js';

export type { TradeModsResult, TradeQueryRaw, TradeSearchArgs } from './trade-search-schema.js';

/** Viscera parts generate_trade_search returns for a Wickerman slot (every part that fits is evaluated). */
const VISCERA_RESULTS = 10;

export function registerTradeTools(tools: ToolRegistrar): void {
  tools.engine<TradeSearchArgs>(
    'generate_trade_search',
    {
      description:
        "Make a pathofexile.com trade link for a slot, sorted by how much each listing's mods are worth to this build (Path of Building measures every mod on the build). " +
        'No site is contacted: give the URL to the user. The build is not changed. ' +
        'The reply lists the weights; adjust them with weightAdjustments, requiredMods or minWeightedSum and call again. The weighted sum is an estimate: check a found item with compare_items. ' +
        'An inactive flask slot is weighed as if active. Grafts, tinctures and PoE2 charms are searched by the base type of the item in the slot, so the slot must hold one. ' +
        'Wickerman slots (Head, Body, Arm, Leg) give no link: `candidates` ranks the Viscera parts on the build. ' +
        'PoE2: flask and charm searches usually need weightAdjustments, as Path of Building weighs few of their mods; belt searches do not weigh charm slots.',
      inputSchema: tradeSearchSchema,
    },
    async (args, session, { game }) => {
      if (isWickermanSlot(args.slot, game)) {
        const { slot, statWeights } = visceraRankArgs(args);
        return buildVisceraRanking(args, await session.rankViscera(slot, statWeights, VISCERA_RESULTS));
      }
      const command = tradeQueryCommand(args, game);
      return buildTradeSearch(args, await session.generateTradeQuery(command), game);
    },
  );

  tools.engine<{
    slot?: string; query: string; limit?: number;
    jewelType?: (typeof JEWEL_TYPES)[number]; flaskType?: (typeof FLASK_TYPES)[number]; unique?: (typeof UNIQUES)[number];
  }>(
    'search_trade_mods',
    {
      description:
        'Find the trade site ids of mods that can appear in a slot, by text, for requiredMods and weightAdjustments in generate_trade_search. ' +
        'PoE1 resistances and attributes: use the pseudo total marked `preferred: true`; entries with `weightable: false` work only in requiredMods.',
      inputSchema: {
        slot: z.string().min(1).optional().describe('As in generate_trade_search. Required without `unique`.'),
        query: z.string().trim().min(1).max(100).describe('Text in the mod, e.g. "fire resistance".'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 25.'),
        jewelType: z.enum(JEWEL_TYPES).optional().describe('Jewel sockets: as in generate_trade_search.'),
        flaskType: z.enum(FLASK_TYPES).optional().describe('[PoE1 only] Flask slots: "tincture" lists tincture mods (the default when one is equipped), every other kind the same flask mods.'),
        unique: z.enum(UNIQUES).optional().describe("List the mods this unique can have, instead of a slot's (which game has which: see generate_trade_search)."),
      },
    },
    async ({ slot, query, limit, jewelType, flaskType, unique }, session, { game }) => {
      if (slot === undefined && unique === undefined) throw new UserError('slot is required unless unique is given; see list_valid_slots');
      if (game === 'poe2') poe2TradeModsChecks({ jewelType, flaskType, unique });
      else refusePoE2Options({ jewelType, unique });
      const result = await session.searchTradeMods(slot, query, limit ?? 25, jewelType, flaskType, unique);
      return { ...(unique !== undefined ? { unique } : {}), slot: slot ?? null, query, ...result, returned: result.mods.length };
    },
  );
}
