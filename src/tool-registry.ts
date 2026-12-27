import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { NoBuildLoadedError, type BuildSession } from './build-session.js';
import type { EngineManager } from './engine-manager.js';
import type { EngineRegistry } from './engine-registry.js';
import { Game, GAME_INFO, otherGame, TOOL_GAME_TAGS, ToolGames, toolSupports } from './game.js';
import { startTimer } from './timing.js';
import { UserError } from './validation.js';

type TextContent = { type: 'text'; text: string };
export type ToolResponse = { content: TextContent[]; isError?: true };

export interface ToolSchema {
  description: string;
  /** The arguments by name. Objects nested in them must be `z.strictObject` too (test:strict-schema checks). */
  inputSchema: Record<string, z.ZodTypeAny>;
}

/** Compact (not pretty-printed) JSON: every byte is a token for the client's model. */
export function textResponse(payload: unknown): ToolResponse {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

/**
 * Leaves the +-2^53 bounds that Zod writes for an integer without bounds of
 * its own out of the JSON schema: up to 57 characters each, in every client's
 * model context, that say nothing. Arguments are checked as before.
 */
function dropIntegerBounds(type: unknown): void {
  if (type instanceof z.ZodOptional) dropIntegerBounds(type.unwrap());
  else if (type instanceof z.ZodArray) dropIntegerBounds(type.element);
  else if (type instanceof z.ZodUnion) type.options.forEach(dropIntegerBounds);
  else if (type instanceof z.ZodObject) Object.values(type.shape).forEach(dropIntegerBounds);
  else if (type instanceof z.ZodNumber) {
    const unbounded = {
      ...(type.minValue === Number.MIN_SAFE_INTEGER ? { minimum: undefined } : {}),
      ...(type.maxValue === Number.MAX_SAFE_INTEGER ? { maximum: undefined } : {}),
    };
    if (Object.keys(unbounded).length > 0) z.globalRegistry.add(type, { ...z.globalRegistry.get(type), ...unbounded });
  }
}

/** Never changes the build, the engine or the session: what-if, read and lookup tools. */
const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Changes the build in a way undo_last_change reverts. */
const UNDOABLE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Replaces the build or the engine and clears undo history. */
const REPLACES: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

/**
 * MCP tool annotations for every tool, by name. A tool registered without an
 * entry gets none (server-test checks that every tool has one).
 */
export const TOOL_ANNOTATIONS: Record<string, ToolAnnotations> = {
  // Engine lifecycle
  configure_pob_path: REPLACES,
  reload_engine: REPLACES,
  get_engine_info: READ_ONLY,
  // Build lifecycle: load_build may fetch a pastebin / pobb.in link.
  load_build: { ...REPLACES, idempotentHint: true, openWorldHint: true },
  reset_build: { ...REPLACES, idempotentHint: true },
  // Replaces the build with a blank one (same arguments, same build).
  new_build: { ...REPLACES, idempotentHint: true },
  // Discards the last change; it cannot be redone.
  undo_last_change: { ...UNDOABLE, destructiveHint: true },
  // Committed changes (undo_last_change reverts them)
  swap_item: UNDOABLE,
  unequip_item: UNDOABLE,
  set_config: UNDOABLE,
  convert_tree_to_latest: UNDOABLE,
  allocate_nodes: UNDOABLE,
  deallocate_nodes: UNDOABLE,
  apply_changes: UNDOABLE,
  create_socket_group: UNDOABLE,
  delete_socket_group: UNDOABLE,
  set_main_skill: UNDOABLE,
  set_character_level: { ...UNDOABLE, idempotentHint: true },
  set_ascendancy: { ...UNDOABLE, idempotentHint: true },
  set_flask_active: { ...UNDOABLE, idempotentHint: true },
  set_weapon_set: { ...UNDOABLE, idempotentHint: true },
  set_attribute_nodes: { ...UNDOABLE, idempotentHint: true },
  // Session-scoped stat snapshots only; the build is untouched.
  snapshot_and_compare: { ...UNDOABLE, idempotentHint: true },
  // Reads
  get_stats: READ_ONLY,
  get_skill_breakdown: READ_ONLY,
  list_equipped_items: READ_ONLY,
  list_valid_slots: READ_ONLY,
  get_item_in_slot: READ_ONLY,
  get_passive_tree: READ_ONLY,
  list_skill_groups: READ_ONLY,
  lookup_gem: READ_ONLY,
  list_available_supports: READ_ONLY,
  get_config: READ_ONLY,
  list_scenarios: READ_ONLY,
  export_build: READ_ONLY,
  diagnose_build: READ_ONLY,
  // What-if probes (the build never changes)
  evaluate_changes: READ_ONLY,
  compare_items: READ_ONLY,
  simulate_passive_change: READ_ONLY,
  find_best_next_nodes: READ_ONLY,
  find_worst_allocated_nodes: READ_ONLY,
  // Steps / respec applied to a temporary tree and restored exactly.
  plan_passive_points: READ_ONLY,
  plan_respec: READ_ONLY,
  // Proposals applied to a temporary tree and restored exactly; `render: "file"` saves a map in the config dir.
  preview_passive_tree: READ_ONLY,
  evaluate_keystone: READ_ONLY,
  swap_gem: READ_ONLY,
  compare_supports: READ_ONLY,
  evaluate_gem_levels: READ_ONLY,
  find_optimal_links: READ_ONLY,
  simulate_scenario: READ_ONLY,
  compare_scenarios: READ_ONLY,
  toggle_buffs: READ_ONLY,
  suggest_upgrades: READ_ONLY,
  stat_weights: READ_ONLY,
  // Uniques and anoints for one slot, measured on the probe engine.
  find_best_for_slot: READ_ONLY,
  // Reads another build (may fetch a pastebin / pobb.in link) in a short-lived second engine.
  compare_builds: { ...READ_ONLY, openWorldHint: true },
  // Community samples (saved in the config dir; read in a short-lived second engine, never the loaded build).
  add_sample_builds: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  list_samples: READ_ONLY,
  remove_sample_builds: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // Measured on the probe engine; stale sample snapshots are re-read and saved, but the loaded build never changes.
  community_gap_report: READ_ONLY,
  // PoB's item data: items are built in the engine, never added to the build.
  search_items: READ_ONLY,
  get_item_text: READ_ONLY,
  list_item_mods: READ_ONLY,
  build_item: READ_ONLY,
  // Trade (offline: builds a search link, never contacts the trade site)
  generate_trade_search: READ_ONLY,
  search_trade_mods: READ_ONLY,
};


/**
 * The games each tool supports, by name; the registrar prefixes its
 * description with the tag (`[PoE1+PoE2]`, `[PoE1 only]`, `[PoE2 only]`).
 * server-test checks that every tool has an entry. A tool stays `poe1`
 * until its PoE2 path is implemented and tested.
 */
export const TOOL_GAMES: Record<string, ToolGames> = {
  // Engine lifecycle and static data (plain tools)
  configure_pob_path: 'both',
  reload_engine: 'both',
  get_engine_info: 'both',
  list_scenarios: 'both',
  // Build lifecycle
  load_build: 'both',
  reset_build: 'both',
  new_build: 'both',
  undo_last_change: 'both',
  export_build: 'both',
  get_stats: 'both',
  // Passive tree, character and config (phase 2 tree task)
  get_passive_tree: 'both',
  allocate_nodes: 'both',
  deallocate_nodes: 'both',
  simulate_passive_change: 'both',
  find_best_next_nodes: 'both',
  find_worst_allocated_nodes: 'both',
  plan_passive_points: 'both',
  plan_respec: 'both',
  preview_passive_tree: 'both',
  evaluate_keystone: 'both',
  convert_tree_to_latest: 'both',
  set_character_level: 'both',
  set_ascendancy: 'both',
  get_config: 'both',
  set_config: 'both',
  snapshot_and_compare: 'both',
  evaluate_changes: 'both',
  apply_changes: 'both',
  set_attribute_nodes: 'poe2',
  // Items and slots (phase 2 items task; charms, gear jewel sockets, runes)
  list_equipped_items: 'both',
  list_valid_slots: 'both',
  get_item_in_slot: 'both',
  swap_item: 'both',
  unequip_item: 'both',
  compare_items: 'both',
  set_flask_active: 'both',
  set_weapon_set: 'both',
  // Skills, diagnostics, what-ifs, comparisons, samples, item data and trade
  create_socket_group: 'both',
  delete_socket_group: 'both',
  set_main_skill: 'both',
  get_skill_breakdown: 'both',
  list_skill_groups: 'both',
  lookup_gem: 'both',
  list_available_supports: 'both',
  diagnose_build: 'both',
  swap_gem: 'both',
  compare_supports: 'both',
  evaluate_gem_levels: 'both',
  find_optimal_links: 'both',
  simulate_scenario: 'both',
  compare_scenarios: 'both',
  toggle_buffs: 'both',
  suggest_upgrades: 'both',
  stat_weights: 'both',
  find_best_for_slot: 'both',
  compare_builds: 'both',
  add_sample_builds: 'both',
  list_samples: 'both',
  remove_sample_builds: 'both',
  community_gap_report: 'both',
  search_items: 'both',
  get_item_text: 'both',
  list_item_mods: 'both',
  build_item: 'both',
  generate_trade_search: 'both',
  search_trade_mods: 'both',
};

/**
 * Tools that change a build: given an explicit `game` they make it the active
 * game at call entry, and their replies carry `game`. Every tool without
 * readOnlyHint is either here or in NOT_BUILD_CHANGING (server-test checks).
 */
export const BUILD_CHANGING_TOOLS: ReadonlySet<string> = new Set([
  'load_build',
  'reset_build',
  'new_build',
  'undo_last_change',
  'swap_item',
  'unequip_item',
  'set_config',
  'convert_tree_to_latest',
  'allocate_nodes',
  'deallocate_nodes',
  'apply_changes',
  'create_socket_group',
  'delete_socket_group',
  'set_main_skill',
  'set_character_level',
  'set_ascendancy',
  'set_flask_active',
  'set_weapon_set',
  'set_attribute_nodes',
]);

/** Tools without readOnlyHint that change no build (engine, sample files, stat snapshots). */
export const NOT_BUILD_CHANGING: ReadonlySet<string> = new Set([
  'configure_pob_path',
  'reload_engine',
  'snapshot_and_compare',
  'add_sample_builds',
  'remove_sample_builds',
]);

/**
 * Engine tools that work without a loaded build: they load one, answer from
 * Path of Building's own data, or give their own refusal. Every other engine
 * tool is refused while its engine holds no build: PoB always has a blank
 * level 1 character open, whose numbers would pass for the user's.
 */
export const WORKS_WITHOUT_BUILD: ReadonlySet<string> = new Set([
  'load_build',
  'new_build',
  'reset_build',
  'undo_last_change',
  'compare_builds', // with `against`; without it the loaded build is one side (runEngine)
  'add_sample_builds',
  'search_items',
  'get_item_text', // except `anoint`, which reads the loaded build's item (runEngine)
  'list_item_mods',
  'build_item',
  'lookup_gem',
  'list_available_supports',
  'search_trade_mods',
]);

/** Engine tools whose reply always carries `game`, besides the build-changing ones. */
const REPLY_CARRIES_GAME = new Set(['export_build']);
/** Tools that make their game the active game when they succeed (load_build's game comes from the build). */
const SETS_ACTIVE_ON_SUCCESS = new Set(['load_build', 'new_build', 'reset_build']);

/** The optional `game` argument the registrar adds to every engine tool. */
export const gameArgument = z
  .enum(['poe1', 'poe2'])
  .optional()
  .describe('Default: the active game (last loaded, or named in a build-changing call), else PoE1.');

/** True when the tool changes a build: an explicit `game` on it makes that game active. */
export function changesBuild(name: string): boolean {
  return BUILD_CHANGING_TOOLS.has(name);
}

/** Refusal of a game-only tool for a game it does not support. */
export function gameRefusal(name: string, games: Game, game: Game, explicit: boolean): UserError {
  const tag = GAME_INFO[games].short;
  return new UserError(
    explicit
      ? `${name} is ${tag} only, so it cannot run with game: '${game}' — pass game: '${games}' to use the ${tag} engine's build.`
      : `${name} is ${tag} only; the active build is ${GAME_INFO[game].short} — pass game: '${games}' to use the ${tag} engine's build.`,
  );
}

const MAX_LOAD_ERROR = 300;

/** Refusal of a tool that reads or changes the loaded build while the call's engine holds none. */
export function noBuildError(name: string, game: Game, engines: EngineRegistry): UserError {
  const { short } = GAME_INFO[game];
  const other = otherGame(game);
  const failed = engines.failedLoad();
  const parts = [`No build loaded in the ${short} engine: ${name} has nothing to work on.`];
  if (failed) {
    const why = failed.message.length > MAX_LOAD_ERROR ? `${failed.message.slice(0, MAX_LOAD_ERROR)}...` : failed.message;
    parts.push(`The last ${failed.tool} failed: ${why}${/[.!?]$/.test(why) ? '' : '.'}`);
  }
  parts.push(
    engines.get(other).hasBuild()
      ? `A ${GAME_INFO[other].short} build is loaded: pass game: '${other}' to use it.`
      : `Load one with load_build, or start a blank one with new_build${game === 'poe2' ? " (game: 'poe2')" : ''}.`,
  );
  if (name === 'compare_builds') parts.push('To compare two other builds, pass `against`.');
  return new UserError(parts.join(' '));
}

export function errorResponse(error: unknown): ToolResponse & { isError: true } {
  if (error instanceof UserError) {
    return { content: [{ type: 'text', text: error.message }], isError: true };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: 'text',
        text:
          `Internal error: ${message}. ` +
          `If this persists the build state may be corrupted — try \`reset_build\` or reload the build.`,
      },
    ],
    isError: true,
  };
}

/**
 * A content-array response (e.g. export_build's text) passes through
 * unchanged. Check for an array `content` rather than key presence so a
 * domain object with a string `content` field isn't misrouted as a
 * multi-part response.
 */
function isContentResponse(result: unknown): result is ToolResponse {
  return !!result && typeof result === 'object' && Array.isArray((result as Record<string, unknown>).content);
}

function toResponse(result: unknown): ToolResponse {
  return isContentResponse(result) ? result : textResponse(result);
}

/**
 * `game` added to a reply: a field of an object reply, or a last text part
 * `{"game":...}` of a content-array reply (export_build's XML / code stays
 * the first part, unchanged).
 */
function withGame(result: unknown, game: Game): unknown {
  if (isContentResponse(result)) {
    return { ...result, content: [...result.content, { type: 'text', text: JSON.stringify({ game }) }] };
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) return { ...(result as object), game };
  return result;
}

/** What an engine tool handler gets besides its arguments and the session. */
export interface EngineCallContext {
  /** The game this call runs on, resolved once at call entry. */
  game: Game;
  /** That game's engine manager (temporary engines, version). */
  engine: EngineManager;
}

export interface EngineToolOptions<TArgs> {
  /**
   * Picks the call's game from its arguments before any gate or lock wait
   * (load_build: the root element of the build it downloads / decodes), and
   * may hand the handler rewritten arguments. `game` undefined: the usual
   * rule (explicit, else active, else PoE1).
   */
  route?: (args: TArgs, explicit: Game | undefined) => Promise<{ game?: Game; args: TArgs }>;
  /** POB_TIMING label timing the whole call, `route` included. */
  timing?: string;
}

export interface ToolRegistrar {
  /**
   * Engine-backed tool: gets an optional `game` argument (stripped before the
   * handler) and runs inside that game's engine gate (engine swaps wait for
   * it) with its live session.
   */
  engine<TArgs>(
    name: string,
    schema: ToolSchema,
    handler: (args: TArgs, session: BuildSession, ctx: EngineCallContext) => Promise<unknown>,
    options?: EngineToolOptions<TArgs>,
  ): void;
  /** Tool that must work without a running engine (configuration, info, static data). */
  plain<TArgs>(name: string, schema: ToolSchema, handler: (args: TArgs) => Promise<unknown>): void;
}

/**
 * Test hook: game tags and build-changing names for tools that are not in
 * TOOL_GAMES / BUILD_CHANGING_TOOLS (test-only fake tools), so routing tests
 * do not depend on any real tool's tag. The server never passes it.
 */
export interface TestToolTags {
  games?: Record<string, ToolGames>;
  buildChanging?: Iterable<string>;
}

/**
 * Consistent try/catch → errorResponse wrapping. Handlers throw UserError
 * (surfaced verbatim, includes EngineNotReadyError) or any other Error
 * (wrapped as Internal error).
 */
export function createToolRegistrar(server: McpServer, engines: EngineRegistry, testTags: TestToolTags = {}): ToolRegistrar {
  const gamesOf = (name: string): ToolGames | undefined => TOOL_GAMES[name] ?? testTags.games?.[name];
  const extraBuildChanging = new Set(testTags.buildChanging ?? []);
  const changes = (name: string) => changesBuild(name) || extraBuildChanging.has(name);
  /** The description with the tool's game tag in front. */
  const tagged = (name: string, schema: ToolSchema): ToolSchema => {
    const games = gamesOf(name);
    return games ? { ...schema, description: `${TOOL_GAME_TAGS[games]} ${schema.description}` } : schema;
  };
  const register = (name: string, schema: ToolSchema, run: (args: unknown) => Promise<unknown>) => {
    const annotations = TOOL_ANNOTATIONS[name];
    // Strict: an argument the tool does not have is refused by the SDK, naming it, before anything runs.
    const full = { ...tagged(name, schema), inputSchema: z.strictObject(schema.inputSchema) };
    dropIntegerBounds(full.inputSchema);
    server.registerTool(name, annotations ? { ...full, annotations } : full, async (args: unknown) => {
      try {
        return toResponse(await run(args));
      } catch (error) {
        return errorResponse(error);
      }
    });
  };

  const runEngine = async <TArgs>(
    name: string,
    rawArgs: unknown,
    handler: (args: TArgs, session: BuildSession, ctx: EngineCallContext) => Promise<unknown>,
    options: EngineToolOptions<TArgs> | undefined,
  ): Promise<unknown> => {
    const { game: explicit, ...rest } = (rawArgs ?? {}) as { game?: Game } & Record<string, unknown>;
    let args = rest as TArgs;
    let routed: Game | undefined;
    if (options?.route) ({ game: routed, args } = await options.route(args, explicit));
    // Resolved once, here, before any gate or lock wait; it never changes during the call.
    const game = routed ?? engines.resolveGame(explicit);
    const games = gamesOf(name) ?? 'poe1';
    if (!toolSupports(games, game)) throw gameRefusal(name, games as Game, game, explicit !== undefined);
    // Accepted: a build-changing call given an explicit game makes it the active game, whatever the outcome.
    if (explicit !== undefined && changes(name)) engines.setActive(game);
    const engine = engines.get(game);
    // Tools registered by tests under names of their own are not held to it.
    const comparesLoaded = name === 'compare_builds' && (args as { against?: unknown }).against === undefined;
    const readsLoadedItem = name === 'get_item_text' && (args as { anoint?: unknown }).anoint !== undefined;
    const needsBuild = name in TOOL_GAMES && (!WORKS_WITHOUT_BUILD.has(name) || comparesLoaded || readsLoadedItem);
    const result = await engine.run(async (session) => {
      const run = () => handler(args, session, { game, engine });
      if (!needsBuild) return run();
      try {
        return await session.requireBuild(run);
      } catch (error) {
        if (!(error instanceof NoBuildLoadedError)) throw error;
        await new Promise((resolve) => setImmediate(resolve)); // a load that just failed is recorded first
        throw noBuildError(name, game, engines);
      }
    });
    if (SETS_ACTIVE_ON_SUCCESS.has(name)) engines.setActive(game);
    return REPLY_CARRIES_GAME.has(name) || changes(name) ? withGame(result, game) : result;
  };

  /** `runEngine`, remembering a load that failed (a source refused before any engine work too) for `noBuildError`. */
  const runTracked: typeof runEngine = async (name, args, handler, options) => {
    if (!SETS_ACTIVE_ON_SUCCESS.has(name)) return runEngine(name, args, handler, options);
    try {
      const result = await runEngine(name, args, handler, options);
      engines.setFailedLoad(null);
      return result;
    } catch (error) {
      engines.setFailedLoad({ tool: name, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };

  return {
    engine: (name, schema, handler, options) => {
      if ('game' in schema.inputSchema) throw new Error(`${name}: engine tools get their \`game\` argument from the registrar`);
      const withArg: ToolSchema = { ...schema, inputSchema: { ...schema.inputSchema, game: gameArgument } };
      register(name, withArg, async (args) => {
        const stop = options?.timing ? startTimer(options.timing) : null;
        try {
          return await runTracked(name, args, handler, options);
        } finally {
          stop?.();
        }
      });
    },
    plain: (name, schema, handler) => register(name, schema, (args) => handler(args as never)),
  };
}
