/**
 * find_best_for_slot: every unique Path of Building offers for a slot, or
 * every anoint of the item in it, measured on the loaded build and ranked as
 * evaluate_changes ranks (rankVariants). The bridge's `slotCandidates` builds
 * all item texts in one command; the probe engine measures them exactly as
 * compare_items does. Nothing is applied, pushed to undo or journaled.
 *
 * Nothing is dropped without a word: `leftOut` counts by reason, with names,
 * what was not measured (level, does not fit, already allocated, refused, past
 * the full-recalculation cap or the time budget).
 */
import { z } from 'zod';
import type { BuildSession, NamedProbeVariant } from './build-session.js';
import {
  rankVariants, roundStat, statDelta, validateObjectiveInput, weightsSchema, type EvaluateObjective,
} from './evaluate-changes.js';
import { ROLLS, type Roll } from './item-data.js';
import type { Stats } from './lua-bridge.js';
import { MAX_FALLBACK_VARIANTS, PROBE_CHUNK, type ProbeRequest, type ProbeResponse, type ProbeVariantResult } from './probe.js';
import type { ToolRegistrar } from './tool-registry.js';
import { UserError, validateSlot } from './validation.js';

export const DEFAULT_SLOT_LIMIT = 10;
export const MAX_SLOT_LIMIT = 50;
/** No further what-if starts after this long; the rows measured so far are ranked. */
export const SLOT_SEARCH_BUDGET_MS = 40_000;
/** Names listed per `leftOut` reason (the bridge uses the same bound). */
export const LEFT_OUT_NAMES = 15;
/** The first calculator chunk, and every chunk after one that needed full recalculations: a chunk cannot be stopped. */
const SMALL_CHUNK = 5;

const KEY_STATS = ['CombinedDPS', 'TotalEHP', 'Life', 'EnergyShield', 'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist'];
const ATTRIBUTES = ['Str', 'Dex', 'Int', 'Omni'] as const;
export const ATTRIBUTE_STATS = ATTRIBUTES.flatMap((a) => [a, `Req${a}`]);
/** Path of Building's Full DPS roll-up runs only when one of these is asked for. */
const FULL_DPS_STATS = ['FullDPS', 'FullDotDPS'];

export type SlotSearchKind = 'unique' | 'anoint';

export interface SlotSearchOptions {
  slot: string;
  kind?: SlotSearchKind;
  rankBy?: string;
  objective?: EvaluateObjective;
  limit?: number;
  query?: string;
  roll?: Roll;
  includeHigherLevel?: boolean;
  position?: number;
  includeText?: number;
}

/** Tests: smaller budgets and the clock they are measured with. Not tool arguments. */
export interface SlotSearchLimits {
  maxFallbacks?: number;
  timeBudgetMs?: number;
  clock?: () => number;
}

/** How the probe engine would run a variant (BuildSession.classifyProbe). */
export interface ProbeClass {
  fallback: boolean;
  error?: string;
  userError?: boolean;
}

export interface SlotSearchDeps {
  send<T>(command: object): Promise<T>;
  probe(request: ProbeRequest): Promise<ProbeResponse>;
  classify(variants: NamedProbeVariant[]): Promise<ProbeClass[]>;
}

export interface LeftOut {
  reason: string;
  count: number;
  names: string[];
}

export interface SlotSearchRow {
  name: string;
  base?: string;
  /** Anoints: what a timeless jewel on the tree has made of the notable. */
  becomes?: string;
  /** Anoints: the oils (PoE1) or emotions (PoE2), and what the notable does (as `becomes`). */
  recipe?: string;
  stats?: string;
  /** Objective score, or the change of rankBy with its percentage of the base. */
  score?: number;
  delta?: number | null;
  pct?: number;
  /** Changes of the other key stats (zero ones left out). */
  deltas: Record<string, number>;
  levelReq?: number;
  /** Attribute requirements not met with the item on: "Str 98 < 155". */
  unmet?: string[];
  /** The default variant measured, and how many current ones there are to choose from. */
  variant?: string;
  variants?: number;
  /** Other slots the item empties (an off-hand next to a two-handed weapon, sockets it lacks); part of the numbers. */
  empties?: string[];
  /** Lines Path of Building does not count. */
  ignoredMods?: string[];
  /** The unique now in the slot, at the rolls of `roll`. */
  equipped?: true;
  unobtainable?: true;
  itemText?: string;
}

export interface SlotSearchResult {
  slot: string;
  kind: SlotSearchKind;
  rankBy?: string;
  objective?: { mode: 'relative' | 'absolute'; ignored?: string[] };
  /** The baseline: the item in the slot (null: empty) and the build's stats with it. */
  equipped: Record<string, unknown> | null;
  base: Stats;
  measured: number;
  results: SlotSearchRow[];
  /** Measured rows past `limit`. */
  more?: number;
  leftOut: LeftOut[];
  use: string;
  notes?: string[];
}

interface Candidate {
  name: string;
  base?: string;
  itemText?: string;
  becomes?: string;
  recipe?: string;
  stats?: string;
  levelReq?: number;
  variant?: string;
  variants?: number;
  unobtainable?: boolean;
  /** Of the equipped item's type. */
  alike?: boolean;
  /** Anoints with the same key give the same numbers (the same modifiers, out of every jewel's radius). */
  same?: string;
  req?: Partial<Record<string, number>>;
}

interface CandidateList {
  candidates: Candidate[] | Record<string, never>;
  leftOut: LeftOut[] | Record<string, never>;
  equipped?: { name: string; base: string; corrupted?: boolean; mirrored?: boolean };
  /** The flask or charm slot is off: measured turned on. */
  activate?: boolean;
  anoint?: {
    before: string;
    after: string;
    /** The item without the anoint at this position. */
    without: string;
    present?: { name: string; recipe?: string; allocated?: boolean; /** Switched off on the item: it adds nothing. */ inactive?: boolean };
    replaces?: string;
    /** Why the game lets no anoint be added or changed (PoE2), e.g. "sanctified". */
    lock?: string;
    position: number;
    max: number;
  };
}

/** A probe result with the slots its items emptied (lua/probe.lua `emptied`). */
type SlotProbeResult = ProbeVariantResult & { emptied?: string[] };

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const list = <T>(v: T[] | Record<string, never> | undefined): T[] => (Array.isArray(v) ? v : []);

export function validateSlotSearch(opts: SlotSearchOptions): void {
  validateSlot(opts.slot);
  validateObjectiveInput({ variants: [], rankBy: opts.rankBy, objective: opts.objective });
  if (opts.kind === 'anoint') {
    if (opts.roll !== undefined || opts.includeHigherLevel !== undefined) throw new UserError('roll and includeHigherLevel are only for kind "unique".');
  } else if (opts.position !== undefined) {
    throw new UserError('position is only for kind "anoint".');
  }
}

class LeftOutList {
  private readonly rows = new Map<string, LeftOut>();

  constructor(rows: LeftOut[]) {
    for (const r of rows) this.rows.set(r.reason, { ...r, names: list(r.names) });
  }

  add(reason: string, name: string): void {
    const row = this.rows.get(reason) ?? { reason, count: 0, names: [] };
    this.rows.set(reason, row);
    row.count += 1;
    if (row.names.length < LEFT_OUT_NAMES) row.names.push(name);
  }

  list(): LeftOut[] {
    return [...this.rows.values()];
  }
}

interface Measured {
  base?: Stats;
  results: Array<SlotProbeResult | undefined>;
  /** Per variant without a result, the reason. */
  skipped: string[];
}

/**
 * Measure the variants within the caps; `skipped` says why the others were not. `uniform`: every variant
 * is the same item but for its anoint, so the first one tells how they all run.
 */
async function measure(
  deps: SlotSearchDeps,
  variants: NamedProbeVariant[],
  stats: string[],
  limits: SlotSearchLimits,
  uniform: boolean,
): Promise<Measured> {
  const clock = limits.clock ?? (() => performance.now());
  const budget = limits.timeBudgetMs ?? SLOT_SEARCH_BUDGET_MS;
  const cap = limits.maxFallbacks ?? MAX_FALLBACK_VARIANTS;
  const deadline = clock() + budget;
  const late = (): boolean => clock() >= deadline;
  const useFullDPS = stats.some((s) => FULL_DPS_STATS.includes(s));
  const out: Measured = { results: new Array(variants.length), skipped: new Array(variants.length) };
  const outOfTime = (i: number): void => {
    out.skipped[i] = `not measured: the ${roundStat(budget / 1000)} s time budget ran out (narrow with query)`;
  };
  const overCap = (i: number): void => {
    out.skipped[i] = `not measured: at most ${cap} full recalculations per call (narrow with query)`;
  };

  const run = async (chunk: number[]): Promise<number> => {
    const res = await deps.probe({ stats, useFullDPS, variants: chunk.map((i) => variants[i]) as ProbeRequest['variants'] });
    out.base ??= res.base;
    chunk.forEach((i, j) => {
      out.results[i] = res.results[j];
    });
    return res.results.filter((r) => r.fallback).length;
  };

  const fast: number[] = [];
  const slow: number[] = [];
  if (uniform && variants.length > 0) {
    const [first] = await deps.classify(variants.slice(0, 1));
    (first.fallback ? slow : fast).push(...variants.keys());
  }
  for (let at = 0; at < variants.length && !uniform; at += PROBE_CHUNK) {
    const chunk = variants.slice(at, at + PROBE_CHUNK);
    if (late()) {
      chunk.forEach((_, j) => outOfTime(at + j));
      continue;
    }
    (await deps.classify(chunk)).forEach((c, j) => {
      if (c.error !== undefined) out.results[at + j] = { stats: {}, error: c.error, userError: c.userError };
      else (c.fallback ? slow : fast).push(at + j);
    });
  }

  let used = 0;
  let size = SMALL_CHUNK;
  for (let at = 0; at < fast.length; ) {
    // A calculator what-if can still turn out to need a full recalculation (PoE2 charm slots), so
    // a chunk never holds more variants than recalculations are left.
    const chunk = fast.slice(at, at + Math.min(size, cap - used));
    if (late() || chunk.length === 0) {
      const reason = late() ? outOfTime : overCap;
      for (const i of fast.slice(at)) reason(i);
      break;
    }
    const recalculated = await run(chunk);
    used += recalculated;
    size = recalculated > 0 ? SMALL_CHUNK : PROBE_CHUNK;
    at += chunk.length;
  }
  for (const i of slow) {
    if (used >= cap) overCap(i);
    else if (late()) outOfTime(i);
    else {
      await run([i]);
      used += 1;
    }
  }
  return out;
}

/** Attributes the build falls short of with the item on, unless it already did by as much without it and the item is not to blame. */
export function unmetAttributes(base: Stats, after: Stats, req: Candidate['req']): string[] {
  const out: string[] = [];
  for (const attr of ATTRIBUTES) {
    const [have, need, had, needed] = [after[attr], after[`Req${attr}`], base[attr], base[`Req${attr}`]];
    if (!num(have) || !num(need) || need <= have) continue;
    const before = num(had) && num(needed) ? needed - had : 0;
    if (need - have > Math.max(before, 0) || (req?.[attr] ?? 0) > have) out.push(`${attr} ${roundStat(have)} < ${roundStat(need)}`);
  }
  return out;
}

export async function findBestForSlot(deps: SlotSearchDeps, opts: SlotSearchOptions, limits: SlotSearchLimits = {}): Promise<SlotSearchResult> {
  const kind = opts.kind ?? 'unique';
  const { slot, objective } = opts;
  const rankBy = objective ? undefined : (opts.rankBy ?? 'CombinedDPS');
  const roll = opts.roll ?? 'avg';
  const found = await deps.send<CandidateList>({
    cmd: 'slotCandidates', slot, kind, query: opts.query, roll, includeHigherLevel: opts.includeHigherLevel === true, position: opts.position,
  });
  const { anoint } = found;
  const leftOut = new LeftOutList(list(found.leftOut));
  const candidates = list(found.candidates);
  if (anoint) for (const c of candidates) c.itemText = anoint.before + c.name + anoint.after;
  // Past a cap, items of the equipped one's type and those a player can still get come first.
  const last = (c: Candidate): number => (c.unobtainable ? 2 : 0) + (c.alike ? 0 : 1);
  candidates.sort((a, b) => last(a) - last(b));

  const shown = [...new Set([...(rankBy ? [rankBy] : Object.keys(objective!.weights)), ...KEY_STATS])];
  const stats = [...new Set([...shown, ...ATTRIBUTE_STATS])];
  const variantOf = (itemText: string): NamedProbeVariant => ({
    items: [{ slot, itemText }],
    ...(found.activate ? { flasks: [{ slot, active: true }] } : {}),
  });
  // Each candidate's place among the ones measured: anoints with the same key share one.
  const places = new Map<string, number>();
  const toMeasure: Candidate[] = [];
  const placeOf = candidates.map((c) => {
    const known = c.same === undefined ? undefined : places.get(c.same);
    if (known !== undefined) return known;
    if (c.same !== undefined) places.set(c.same, toMeasure.length);
    return toMeasure.push(c) - 1;
  });
  const variants = toMeasure.map((c) => variantOf(c.itemText!));
  // The present anoint's own worth: the same item without it, measured first.
  const present = anoint?.present;
  if (present) {
    variants.unshift(variantOf(anoint.without));
  }
  const measured = await measure(deps, variants, stats, limits, anoint !== undefined);
  const base = measured.base ?? (await deps.probe({ stats, useFullDPS: false, variants: [] })).base;
  const without = present ? measured.results.shift() : undefined;
  if (present) measured.skipped.shift();

  // Refused what-ifs are counted, not listed as rows.
  const kept: number[] = [];
  candidates.forEach((c, i) => {
    const r = measured.results[placeOf[i]];
    if (r === undefined) leftOut.add(measured.skipped[placeOf[i]], c.name);
    else if (r.error !== undefined) leftOut.add(`${r.userError ? 'refused' : 'failed'}: ${r.error.slice(0, 300)}`, c.name);
    else kept.push(i);
  });
  const results = kept.map((i) => measured.results[placeOf[i]]!);
  const rank = rankVariants(base, results, { rankBy, objective });

  const change = (after: Stats, sign: 1 | -1): Pick<SlotSearchRow, 'score' | 'delta' | 'pct' | 'deltas'> => {
    const deltas: Record<string, number> = {};
    for (const key of shown) {
      const d = key === rankBy ? null : statDelta(base[key], after[key]);
      if (d !== null && roundStat(d) !== 0) deltas[key] = roundStat(sign * d);
    }
    if (rank.scorer) return { score: roundStat(sign * rank.scorer.score(after).score), deltas };
    const d = statDelta(base[rankBy!], after[rankBy!]);
    const b = base[rankBy!];
    return {
      delta: d === null ? null : roundStat(sign * d),
      ...(d !== null && num(b) && b !== 0 ? { pct: Math.round((sign * d * 10_000) / Math.abs(b)) / 100 } : {}),
      deltas,
    };
  };

  const limit = opts.limit ?? DEFAULT_SLOT_LIMIT;
  const rows = rank.ranked.slice(0, limit).map((k, n): SlotSearchRow => {
    const c = candidates[kept[k]];
    const r = results[k] as SlotProbeResult;
    const unmet = unmetAttributes(base, r.stats, c.req);
    // The item's own ignored lines say nothing about an anoint.
    const ignored = (r.ignoredMods ?? []).map((line) => line.slice(slot.length + 2)).filter((line) => !anoint || line.includes(c.name));
    return {
      name: c.name,
      ...(c.base !== undefined ? { base: c.base } : {}),
      ...(c.becomes !== undefined ? { becomes: c.becomes } : {}),
      ...(c.recipe !== undefined ? { recipe: c.recipe } : {}),
      ...(c.stats ? { stats: c.stats } : {}),
      ...change(r.stats, 1),
      ...(c.levelReq !== undefined ? { levelReq: c.levelReq } : {}),
      ...(unmet.length > 0 ? { unmet } : {}),
      ...(c.variants !== undefined ? { variant: c.variant, variants: c.variants } : {}),
      ...(r.emptied && r.emptied.length > 0 ? { empties: r.emptied } : {}),
      ...(ignored.length > 0 ? { ignoredMods: ignored } : {}),
      ...(!anoint && c.name === found.equipped?.name && c.base === found.equipped.base ? { equipped: true as const } : {}),
      ...(c.unobtainable ? { unobtainable: true as const } : {}),
      ...(n < (opts.includeText ?? 0) ? { itemText: c.itemText } : {}),
    };
  });

  let equipped: Record<string, unknown> | null = null;
  if (found.equipped) {
    equipped = { name: found.equipped.name, base: found.equipped.base };
    if (anoint) {
      equipped.anoint = present
        ? { name: present.name, ...(present.recipe ? { recipe: present.recipe } : {}), ...(present.inactive ? { inactive: true } : {}), ...(without && without.error === undefined ? { worth: change(without.stats, -1) } : {}) }
        : null;
      if (anoint.lock) equipped.anointable = false;
    }
  }
  const notes: string[] = [];
  if (anoint?.lock) {
    notes.push(`The equipped ${slot.toLowerCase()} is ${anoint.lock}: in the game it cannot be given a new or different anoint. These rows only help to choose the anoint for a replacement item.`);
  }
  if (found.activate) notes.push(`${slot} is not active in the build; every row is measured with it turned on (flasks [{slot, active: true}] in apply_changes, or set_flask_active).`);
  if (present?.inactive) notes.push(`${present.name} is switched off on the item, so the present anoint adds nothing.`);
  if (present?.allocated) notes.push(`${present.name} is also allocated on the passive tree, so the present anoint adds nothing.`);
  if (anoint?.replaces) notes.push(`The anoint takes the place of the enchantment "${anoint.replaces}".`);
  if (anoint && anoint.max > 1) notes.push(`The item holds ${anoint.max} anoints; these rows are for position ${anoint.position}.`);
  if (anoint && !anoint.lock && (found.equipped?.corrupted || found.equipped?.mirrored)) {
    notes.push(`The item is ${found.equipped.corrupted ? 'corrupted' : 'mirrored'}: Path of Building allows any anoint on it, the game may not.`);
  }
  const place = anoint && anoint.position > 1 ? `, position: ${anoint.position}` : '';
  return {
    slot,
    kind,
    ...(rankBy !== undefined ? { rankBy } : {}),
    ...(rank.scorer ? { objective: { mode: objective!.mode ?? 'relative', ...(rank.scorer.ignored.length > 0 ? { ignored: rank.scorer.ignored } : {}) } } : {}),
    equipped,
    base: Object.fromEntries(shown.map((k) => [k, num(base[k]) ? roundStat(base[k] as number) : (base[k] ?? null)])),
    measured: kept.length,
    results: rows,
    ...(rank.ranked.length > rows.length ? { more: rank.ranked.length - rows.length } : {}),
    leftOut: leftOut.list(),
    use: anoint
      ? `itemText for swap_item / apply_changes: get_item_text {slot: "${slot}", anoint: <name>${place}}`
      : `itemText for swap_item / apply_changes: get_item_text {unique: <name>, roll: "${roll}"}`,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

export function registerSlotSearch(tools: ToolRegistrar): void {
  tools.engine<SlotSearchOptions>(
    'find_best_for_slot',
    {
      description:
        'Rank every unique for a slot, or every anoint (kind "anoint") for the item in it, by what it does for the build. The build is not changed. To find which slot to upgrade first use suggest_upgrades. ' +
        'Rows: `unmet` attributes, `empties` (slots the item clears), `variant` of `variants`; anoints give the recipe, and equipped.anoint.worth is the gain of the present one. ' +
        '`leftOut`: what was not measured, by reason. `use`: how to get the item text of a row.',
      inputSchema: {
        slot: z.string().min(1).describe('As list_valid_slots names it.'),
        kind: z.enum(['unique', 'anoint']).optional().describe('Default "unique".'),
        rankBy: z.string().min(1).optional().describe('Stat key (default CombinedDPS).'),
        objective: z
          .strictObject({ weights: weightsSchema, mode: z.enum(['relative', 'absolute']).optional() })
          .optional()
          .describe('Weighted score instead of `rankBy`, as in evaluate_changes.'),
        limit: z.number().int().min(1).max(MAX_SLOT_LIMIT).optional().describe(`Rows (default ${DEFAULT_SLOT_LIMIT}).`),
        query: z.string().trim().max(100).optional().describe('Only items with this text in the name, type or mods.'),
        roll: z.enum(ROLLS).optional().describe('Default "avg".'),
        includeHigherLevel: z.boolean().optional().describe('Also items above the character level (default false).'),
        position: z.number().int().min(1).max(4).optional().describe('Which anoint to replace, if several.'),
        includeText: z.number().int().min(0).max(MAX_SLOT_LIMIT).optional().describe('Item text for the first N rows.'),
      },
    },
    (args, session: BuildSession) => session.findBestForSlot(args),
  );
}
