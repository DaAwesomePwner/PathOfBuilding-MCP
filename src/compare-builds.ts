/**
 * compare_builds: the loaded build (or the `against` build) against another
 * build, both calculated by the loaded build's engine. PoB loads the other
 * build next to the loaded one, as its Compare tab does (the bridge's
 * `compareBuild`, lua/compare-entry.lua), reads it and drops it: the loaded
 * build, its undo stack and its crash journal stay as they are. Each side is
 * one read under the session lock. The diff itself is src/compare-diff.ts.
 */
import { z } from 'zod';
import type { BuildSession } from './build-session.js';
import { resolveBuildSource } from './build-source.js';
import { normalizeCalcs } from './compare-calcs.js';
import { type BuildSnapshot, compareStatKeys, diffBuilds } from './compare-diff.js';
import type { EngineManager } from './engine-manager.js';
import { Game, GAME_INFO, gameOfBuildXML } from './game.js';
import type { BuildInfo } from './lua-bridge.js';
import type { ToolRegistrar } from './tool-registry.js';
import { UserError, validateBuildSource } from './validation.js';

export * from './compare-calcs.js';
export * from './compare-diff.js';

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

export interface CompareBuildsArgs {
  source: string;
  against?: string;
  includeItemText?: boolean;
}

export type RawSnapshot = Omit<BuildSnapshot, 'config'> & { config: Record<string, unknown> | unknown[] };

/** Lists are lists and objects objects, whichever way an empty Lua table was sent (dkjson sends `[]`); no field is added or dropped. */
export function normalizeSnapshot(raw: RawSnapshot): BuildSnapshot {
  const obj = <T>(v: T | unknown[] | undefined | null): T => (Array.isArray(v) || v == null ? ({} as T) : (v as T));
  const arr = <T>(v: T[] | Record<string, never> | undefined | null): T[] => (Array.isArray(v) ? v : []);
  return {
    info: obj<BuildInfo>(raw.info),
    ...(raw.weaponSet ? { weaponSet: raw.weaponSet } : {}),
    stats: obj(raw.stats),
    tree: {
      points: Number(raw.tree?.points ?? 0),
      ascendancyPoints: Number(raw.tree?.ascendancyPoints ?? 0),
      nodes: arr(raw.tree?.nodes).map((n) => (n.stats === undefined ? n : { ...n, stats: arr(n.stats) })),
    },
    items: arr(raw.items).map((i) => ({
      ...i,
      mods: arr(i.mods),
      ...(i.runes !== undefined ? { runes: arr(i.runes) } : {}),
      ...(i.affinityTags !== undefined ? { affinityTags: arr(i.affinityTags) } : {}),
    })),
    groups: arr(raw.groups).map((g) => ({ ...g, gems: arr(g.gems) })),
    config: obj(raw.config),
    ...(raw.calcs ? { calcs: normalizeCalcs(raw.calcs) } : {}),
  };
}

/** validateBuildSource, its UserError prefixed with the argument name. */
export function checkedSource(value: string, arg: string): string {
  try {
    return validateBuildSource(value);
  } catch (e) {
    if (e instanceof UserError) throw new UserError(`${arg}: ${e.message}`);
    throw e;
  }
}

/** resolveBuildSource (downloads, decoding), its UserError prefixed with the argument name. */
export async function resolvedSource(value: string, arg: string): Promise<string> {
  try {
    return await resolveBuildSource(value);
  } catch (e) {
    if (e instanceof UserError) throw new UserError(`${arg}: ${e.message}`);
    throw e;
  }
}

/**
 * Both sides must be builds of the loaded build's game (the engine's): a
 * build of the other game (by its root element) is refused before any
 * engine work. A root of neither game is left to Path of Building to refuse.
 */
function checkSameGame(xml: string, arg: string, game: Game): void {
  const other = gameOfBuildXML(xml);
  if (other && other !== game) {
    throw new UserError(
      `${arg}: this is a ${GAME_INFO[other].label} build, but the loaded build is ${GAME_INFO[game].label}: ` +
        'compare_builds compares builds of the same game.',
    );
  }
}

/** Compare side A (the loaded build, or `against`) with side B (`source`). */
export async function compareBuilds(
  engine: EngineManager,
  session: BuildSession,
  args: CompareBuildsArgs,
): Promise<Record<string, unknown>> {
  const sourceB = checkedSource(args.source, 'source');
  const sourceA = args.against !== undefined ? checkedSource(args.against, 'against') : undefined;
  if (sourceA === undefined && !session.hasBuild()) {
    throw new UserError('No build loaded — call load_build first, or pass `against` to compare two other builds');
  }
  // Downloads and decoding happen before any engine work, outside the session lock.
  const [xmlA, xmlB] = await Promise.all([
    sourceA !== undefined ? resolvedSource(sourceA, 'against') : Promise.resolve(null),
    resolvedSource(sourceB, 'source'),
  ]);
  checkSameGame(xmlB, 'source', engine.game);
  if (xmlA !== null) checkSameGame(xmlA, 'against', engine.game);
  const stats = compareStatKeys(engine.game);
  const itemText = args.includeItemText === true;
  // Both sides are read with the same options.
  const options = { comparison: true, ...(itemText ? { itemText } : {}) };
  // A build PoB cannot load is a UserError naming the argument (the bridge words it).
  const readOther = async (xml: string, label: string): Promise<BuildSnapshot> =>
    normalizeSnapshot(await session.readCompareBuild<RawSnapshot>({ cmd: 'compareBuild', xml, label, stats, ...options }));
  const a = xmlA === null ? normalizeSnapshot(await session.compareSnapshot<RawSnapshot>(stats, options)) : await readOther(xmlA, 'against');
  const b = await readOther(xmlB, 'source');
  return {
    a: xmlA === null ? 'loaded build' : 'against',
    b: 'source',
    ...diffBuilds(a, b, engine.game, { itemText }),
  };
}

const sourceSchema = z
  .string()
  .min(1)
  .describe('As load_build takes it: build code, pobb.in or pastebin URL, or XML.');

export function registerCompareBuilds(tools: ToolRegistrar): void {
  tools.engine<CompareBuildsArgs>(
    'compare_builds',
    {
      description:
        'Compare the loaded build (side a) with another build (`source`, side b), or `against` (a) with `source` (b): stats, passive tree, items, gems and config. The build is not changed. ' +
        'delta = b - a, pct = delta in % of a. Each side is calculated with its own main skill and config (`meta`, `config`): mention differences there before comparing DPS. ' +
        '`calcs` has why the main skill\'s DPS differs: the factors of each damage channel and type, enemy, curses, buffs. ' +
        'Both builds must be of the same game. `more` counts entries cut from long lists. Where an item row has `applySlot`, pass that as the slot to other tools.',
      inputSchema: {
        source: sourceSchema,
        against: sourceSchema.optional().describe('Side a, instead of the loaded build.'),
        includeItemText: z.boolean().optional().describe('Add `itemText` of the differing items, as swap_item takes it (default false; slots left out for length are in `itemTextOmitted`).'),
      },
    },
    async (args, session, { engine }) => compareBuilds(engine, session, args),
  );
}
