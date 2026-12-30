// evaluate_changes: many mixed what-if variants (passive nodes, items, gems,
// config) in one probe call, returned as a compact table ranked by one stat or
// by a weighted multi-stat objective, with optional hard constraints.
// Runs through BuildSession.probeNamed (src/probe.ts): nothing is applied to
// the build and nothing is pushed to undo.

import { z } from 'zod';
import type { BuildSession, NamedProbeVariant } from './build-session.js';
import type { Stats } from './lua-bridge.js';
import { attributeArg, attributesArg, weaponSetArg } from './poe2-tree.js';
import { joinNotes, MAX_FALLBACK_VARIANTS, MAX_PROBE_VARIANTS, projectileDpsNote, type ProbeVariantResult } from './probe.js';
import type { ToolRegistrar } from './tool-registry.js';
import { UserError } from './validation.js';

export const DEFAULT_EVALUATE_STATS = [
  'CombinedDPS', 'TotalEHP', 'Life', 'EnergyShield', 'Mana',
  'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist',
];
export const MAX_EVALUATE_STATS = 50;
/** Most weighted stats in an objective / most constraints in one call. */
export const MAX_OBJECTIVE_WEIGHTS = 20;
export const MAX_CONSTRAINTS = 20;
/** Per-variant input bounds. */
export const MAX_VARIANT_NODES = 50;
export const MAX_VARIANT_ITEMS = 10;
export const MAX_VARIANT_GEMS = 20;
export const MAX_VARIANT_CONFIG_KEYS = 50;
export const MAX_VARIANT_MASTERIES = 20;
export const MAX_LABEL = 100;

/** Stats that count a skill's hits: ranked by one, the reply says what it leaves out of a PoE2 projectile skill. */
const HIT_DPS_STATS = ['CombinedDPS', 'TotalDPS', 'AverageDamage', 'CombinedAvg', 'FullDPS'];

export interface EvaluateChangesVariant extends NamedProbeVariant {
  label?: string;
}

export interface EvaluateObjective {
  weights: Record<string, number>;
  mode?: 'relative' | 'absolute';
}

/** A hard limit on the variant's resulting stat value (min / max) or on its change from the base (minDelta / maxDelta). */
export interface EvaluateConstraint {
  stat: string;
  min?: number;
  max?: number;
  minDelta?: number;
  maxDelta?: number;
}

export interface EvaluateChangesInput {
  variants: EvaluateChangesVariant[];
  stats?: string[];
  rankBy?: string;
  order?: 'desc' | 'asc';
  objective?: EvaluateObjective;
  constraints?: EvaluateConstraint[];
  onlyPassing?: boolean;
}

export interface EvaluateChangesRow {
  index: number;
  label?: string;
  /** Weighted objective score (only with `objective`). */
  score?: number;
  /** Weighted stats this row's value is not a number for; they added nothing to `score`. */
  unscored?: string[];
  /** Constraints the variant breaks, e.g. "FireResist 72 < 75" (only when there are any). */
  violates?: string[];
  /** The variant's value of the rankBy stat (not with `objective`). */
  value?: number | string | boolean | null;
  /** Variant minus base for every requested stat; null when either side is not a number. */
  delta?: Record<string, number | null>;
  pointsAdded?: number;
  pointsRemoved?: number;
  /** PoE2: gem `set` changes whose kept level the new gem lacks (evaluated at its natural maximum). */
  levelChanged?: Array<{ change: number; from: number; to: number }>;
  /** "<slot>: <line>" for item mod lines Path of Building does not count: the row leaves them out. */
  ignoredMods?: string[];
  /** "<slot> (<item>)" for every other slot the variant's items emptied (an off-hand after a two-hander, an abyssal socket the new item lacks). */
  emptied?: string[];
  /** The variant ran as a full recalculation; `fallbackReason` says why (also on a failed row). */
  fallback?: true;
  fallbackReason?: string;
  /** Not run (`error` says so too): why it needs a full recalculation, with the call's limit of those used up. */
  notMeasured?: string;
  error?: string;
  userError?: boolean;
}

export interface EvaluateChangesResult {
  /** The stat the rows are ranked by; absent when ranked by an `objective`. */
  rankBy?: string;
  order: 'desc' | 'asc';
  /** Present with `objective`: the mode, and the weighted stats ignored for every row (non-numeric base, or base 0 in relative mode). */
  objective?: { mode: 'relative' | 'absolute'; ignored?: string[] };
  base: Stats;
  evaluated: number;
  failed: number;
  fallbacks: number;
  /** Present with `constraints`: the evaluated variants that break one (dropped from `results` with onlyPassing). */
  violating?: number;
  /** "<slot>: <line>" for mod lines Path of Building does not count on the items now equipped in the slots the variants' items go in: `base` and every delta leave them out. */
  baselineIgnoredMods?: string[];
  /** PoE2, ranked by a DPS stat: what the DPS leaves out of a projectile skill (projectileDpsNote). */
  note?: string;
  results: EvaluateChangesRow[];
}

/** Numbers at 2 decimals (4 significant digits below 1), so the table stays short. */
export function roundStat(value: number): number {
  if (Number.isInteger(value) || !Number.isFinite(value)) return value;
  if (Math.abs(value) >= 1) return Math.round(value * 100) / 100;
  return Number(value.toPrecision(4));
}

function roundValue<T>(value: T): T {
  return (typeof value === 'number' ? roundStat(value) : value) as T;
}

export function statDelta(base: unknown, after: unknown): number | null {
  return typeof base === 'number' && typeof after === 'number' ? after - base : null;
}

function requestedStats(input: EvaluateChangesInput, rankBy: string | undefined): string[] {
  const keys = [...new Set(input.stats && input.stats.length > 0 ? input.stats : DEFAULT_EVALUATE_STATS)];
  if (rankBy !== undefined && !keys.includes(rankBy)) keys.unshift(rankBy);
  // A weighted or constrained stat that is already listed is not added again (nor counted twice).
  const added: string[] = [];
  for (const key of [...Object.keys(input.objective?.weights ?? {}), ...(input.constraints ?? []).map((c) => c.stat)]) {
    if (!keys.includes(key)) {
      keys.push(key);
      added.push(key);
    }
  }
  if (added.length > 0 && keys.length > MAX_EVALUATE_STATS) {
    throw new UserError(
      `Too many stats: ${keys.length - added.length} requested plus ${added.length} more used by the objective / constraints (${added.slice(0, 5).join(', ')}${added.length > 5 ? ', ...' : ''}); at most ${MAX_EVALUATE_STATS} in all.`,
    );
  }
  return keys;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Reject bad objective / constraint input (the tool schema checks the same bounds; direct callers get them too). */
export function validateObjectiveInput(input: EvaluateChangesInput): void {
  const { objective, constraints } = input;
  if (objective !== undefined) {
    if (input.rankBy !== undefined) throw new UserError('Pass either `objective` or `rankBy`, not both: with an objective the rows are ranked by its score.');
    const entries = Object.entries(objective.weights ?? {});
    if (entries.length === 0) throw new UserError('objective.weights needs at least one stat.');
    if (entries.length > MAX_OBJECTIVE_WEIGHTS) throw new UserError(`objective.weights has ${entries.length} stats (at most ${MAX_OBJECTIVE_WEIGHTS}).`);
    for (const [stat, weight] of entries) {
      if (stat.length === 0) throw new UserError('objective.weights has an empty stat key.');
      if (!finite(weight)) throw new UserError(`objective.weights.${stat} must be a finite number.`);
    }
    if (entries.every(([, w]) => w === 0)) throw new UserError('objective.weights are all 0, so every variant would score 0.');
    if (objective.mode !== undefined && objective.mode !== 'relative' && objective.mode !== 'absolute') {
      throw new UserError('objective.mode must be "relative" or "absolute".');
    }
  }
  if (constraints !== undefined) {
    if (constraints.length > MAX_CONSTRAINTS) throw new UserError(`${constraints.length} constraints (at most ${MAX_CONSTRAINTS}).`);
    constraints.forEach((c, i) => {
      const where = `constraints[${i}]${c.stat ? ` (${c.stat})` : ''}`;
      if (typeof c.stat !== 'string' || c.stat.length === 0) throw new UserError(`${where}: stat is required.`);
      const bounds = [c.min, c.max, c.minDelta, c.maxDelta];
      if (bounds.every((b) => b === undefined)) throw new UserError(`${where}: give at least one of min, max, minDelta, maxDelta.`);
      if (bounds.some((b) => b !== undefined && !finite(b))) throw new UserError(`${where}: min / max / minDelta / maxDelta must be finite numbers.`);
      if (c.min !== undefined && c.max !== undefined && c.min > c.max) throw new UserError(`${where}: min ${c.min} is above max ${c.max}.`);
      if (c.minDelta !== undefined && c.maxDelta !== undefined && c.minDelta > c.maxDelta) {
        throw new UserError(`${where}: minDelta ${c.minDelta} is above maxDelta ${c.maxDelta}.`);
      }
    });
  }
  if (input.onlyPassing && (constraints === undefined || constraints.length === 0)) {
    throw new UserError('onlyPassing needs `constraints` to filter by.');
  }
}

const NOT_A_NUMBER = 'n/a (not a number)';

/** A broken value for a violation text: rounded like every number, but with enough digits that it never reads equal to the bound it breaks (74.996 vs 75, not "75 < 75"). */
function showBroken(value: number | null, bound: number): string {
  if (value === null) return NOT_A_NUMBER;
  const rounded = roundStat(value);
  return String(rounded === bound ? Number(value.toPrecision(12)) : rounded);
}

/** Why the variant breaks each constraint ("FireResist 72 < 75"); a stat that is not a number breaks every bound. */
export function violations(constraints: EvaluateConstraint[], base: Stats, after: Stats): string[] {
  const out: string[] = [];
  for (const c of constraints) {
    const value = finite(after[c.stat]) ? (after[c.stat] as number) : null;
    const delta = statDelta(base[c.stat], after[c.stat]);
    if (c.min !== undefined && !(value !== null && value >= c.min)) out.push(`${c.stat} ${showBroken(value, c.min)} < ${c.min}`);
    if (c.max !== undefined && !(value !== null && value <= c.max)) out.push(`${c.stat} ${showBroken(value, c.max)} > ${c.max}`);
    if (c.minDelta !== undefined && !(delta !== null && delta >= c.minDelta)) out.push(`${c.stat} change ${showBroken(delta, c.minDelta)} < ${c.minDelta}`);
    if (c.maxDelta !== undefined && !(delta !== null && delta <= c.maxDelta)) out.push(`${c.stat} change ${showBroken(delta, c.maxDelta)} > ${c.maxDelta}`);
  }
  return out;
}

export interface Scorer {
  /** Weighted stats that add nothing for any row. */
  ignored: string[];
  score(after: Stats): { score: number; unscored: string[] };
}

/** score = sum of weight * change: delta / |base| (relative; a base that is 0 or not a number counts for nothing) or the raw delta (absolute). */
export function makeScorer(objective: EvaluateObjective, base: Stats): Scorer {
  const mode = objective.mode ?? 'relative';
  const entries = Object.entries(objective.weights);
  const ignored = entries.filter(([stat]) => !finite(base[stat]) || (mode === 'relative' && base[stat] === 0)).map(([stat]) => stat);
  return {
    ignored,
    score(after) {
      let score = 0;
      const unscored: string[] = [];
      for (const [stat, weight] of entries) {
        if (ignored.includes(stat)) continue;
        const b = base[stat] as number;
        const v = after[stat];
        if (!finite(v)) {
          unscored.push(stat);
          continue;
        }
        score += weight * (mode === 'relative' ? (v - b) / Math.abs(b) : v - b);
      }
      return { score, unscored };
    },
  };
}

/** A probe result with the slots its items emptied (lua/probe.lua `emptied`). */
type RowProbeResult = ProbeVariantResult & { emptied?: string[] };

function toRow(
  index: number,
  label: string | undefined,
  r: RowProbeResult,
  base: Stats,
  keys: string[],
  rankBy: string | undefined,
  extra: { score?: { score: number; unscored: string[] }; violates: string[] },
): EvaluateChangesRow {
  const row: EvaluateChangesRow = { index, ...(label !== undefined ? { label } : {}) };
  const slow = {
    ...(r.fallback ? { fallback: true as const } : {}),
    ...(r.fallbackReason !== undefined ? { fallbackReason: r.fallbackReason } : {}),
  };
  if (r.error !== undefined) {
    return { ...row, error: r.error, userError: r.userError === true, ...slow, ...(r.notMeasured !== undefined ? { notMeasured: r.notMeasured } : {}) };
  }
  const delta: Record<string, number | null> = {};
  for (const key of keys) {
    const d = statDelta(base[key], r.stats[key]);
    delta[key] = d === null ? null : roundStat(d);
  }
  return {
    ...row,
    ...(extra.score ? { score: roundStat(extra.score.score) } : {}),
    ...(extra.score && extra.score.unscored.length > 0 ? { unscored: extra.score.unscored } : {}),
    ...(extra.violates.length > 0 ? { violates: extra.violates } : {}),
    ...(rankBy !== undefined ? { value: roundValue(r.stats[rankBy] ?? null) } : {}),
    delta,
    ...(r.pointsAdded ? { pointsAdded: r.pointsAdded } : {}),
    ...(r.pointsRemoved ? { pointsRemoved: r.pointsRemoved } : {}),
    ...(r.levelChanged && r.levelChanged.length > 0 ? { levelChanged: r.levelChanged } : {}),
    ...(r.ignoredMods ? { ignoredMods: r.ignoredMods } : {}),
    ...(r.emptied && r.emptied.length > 0 ? { emptied: r.emptied } : {}),
    ...slow,
  };
}

export interface RankOptions {
  /** Ranked by this stat's change; ignored with `objective`. */
  rankBy?: string;
  order?: 'desc' | 'asc';
  objective?: EvaluateObjective;
  constraints?: EvaluateConstraint[];
}

export interface VariantRanking {
  scorer?: Scorer;
  /** Indices of the evaluated variants, best first: the ones that pass every constraint, then the violating ones. */
  ranked: number[];
  /** Indices of the refused variants, in order. */
  failed: number[];
  scores: Map<number, { score: number; unscored: string[] }>;
  /** Per evaluated variant, the constraints it breaks. */
  broken: Map<number, string[]>;
}

/** Rank probe results as evaluate_changes does (find_best_for_slot too): by one stat's change or an objective's score. */
export function rankVariants(base: Stats, results: ProbeVariantResult[], opts: RankOptions): VariantRanking {
  const constraints = opts.constraints ?? [];
  const scorer = opts.objective ? makeScorer(opts.objective, base) : undefined;
  const ranked: number[] = [];
  const failed: number[] = [];
  results.forEach((r, i) => (r.error === undefined ? ranked : failed).push(i));
  const scores: VariantRanking['scores'] = new Map();
  const broken: VariantRanking['broken'] = new Map();
  for (const i of ranked) {
    if (scorer) scores.set(i, scorer.score(results[i].stats));
    broken.set(i, constraints.length > 0 ? violations(constraints, base, results[i].stats) : []);
  }
  const rankKey = (i: number): number | null => {
    if (scorer) return scores.get(i)!.score;
    return statDelta(base[opts.rankBy!], results[i].stats[opts.rankBy!]);
  };
  const sign = (opts.order ?? 'desc') === 'desc' ? -1 : 1;
  ranked.sort((a, b) => {
    const va = broken.get(a)!.length > 0 ? 1 : 0;
    const vb = broken.get(b)!.length > 0 ? 1 : 0;
    if (va !== vb) return va - vb;
    const da = rankKey(a);
    const db = rankKey(b);
    if (da === null || db === null) return da === db ? a - b : da === null ? 1 : -1;
    return da === db ? a - b : sign * (da - db);
  });
  return { ...(scorer ? { scorer } : {}), ranked, failed, scores, broken };
}

/**
 * Run every variant through the probe engine and rank them: by the rankBy stat's change, or by the objective's
 * score. With constraints, variants that pass come first, then the violating ones (each group ranked the same
 * way), then the refused ones.
 */
export async function evaluateChanges(session: BuildSession, input: EvaluateChangesInput): Promise<EvaluateChangesResult> {
  validateObjectiveInput(input);
  const rankBy = input.objective ? undefined : (input.rankBy ?? 'CombinedDPS');
  const order = input.order ?? 'desc';
  const keys = requestedStats(input, rankBy);
  const variants: NamedProbeVariant[] = input.variants.map(({ label: _label, ...variant }) => variant);
  const byHitDps = rankBy !== undefined ? HIT_DPS_STATS.includes(rankBy) : HIT_DPS_STATS.some((stat) => input.objective?.weights[stat]);
  // Read for the note only: not a stat of the reply unless asked for.
  const readCount = byHitDps && session.game === 'poe2' && !keys.includes('ProjectileCount');
  const probed = await session.probeNamed({ stats: readCount ? [...keys, 'ProjectileCount'] : keys, variants });
  const { baselineIgnoredMods } = probed;
  const countChanges = probed.results.some((r) => r.error === undefined && !!statDelta(probed.base.ProjectileCount, r.stats.ProjectileCount));
  const projectileNote = byHitDps
    ? projectileDpsNote(probed.projectileDps, countChanges, [...(baselineIgnoredMods ?? []), ...probed.results.flatMap((r) => r.ignoredMods ?? [])])
    : undefined;
  const note = projectileNote && joinNotes([
    baselineIgnoredMods && 'Equipped items have mod lines Path of Building does not count (`baselineIgnoredMods`): `base` and every `delta` leave them out',
    projectileNote,
  ]);
  const constraints = input.constraints ?? [];
  const { scorer, ranked: ok, failed: failedRows, scores, broken } = rankVariants(probed.base, probed.results, {
    rankBy, order, objective: input.objective, constraints,
  });
  const violating = ok.filter((i) => broken.get(i)!.length > 0).length;
  const shown = input.onlyPassing ? ok.filter((i) => broken.get(i)!.length === 0) : ok;

  const base: Stats = {};
  for (const key of keys) base[key] = roundValue(probed.base[key] ?? null);
  return {
    ...(rankBy !== undefined ? { rankBy } : {}),
    order,
    ...(scorer ? { objective: { mode: input.objective!.mode ?? 'relative', ...(scorer.ignored.length > 0 ? { ignored: scorer.ignored } : {}) } } : {}),
    base,
    evaluated: ok.length,
    failed: failedRows.length,
    fallbacks: probed.results.filter((r) => r.fallback).length,
    ...(constraints.length > 0 ? { violating } : {}),
    ...(baselineIgnoredMods ? { baselineIgnoredMods } : {}),
    ...(note !== undefined ? { note } : {}),
    results: [...shown, ...failedRows].map((i) =>
      toRow(i, input.variants[i].label, probed.results[i], probed.base, keys, rankBy, { score: scores.get(i), violates: broken.get(i) ?? [] }),
    ),
  };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export const nodeRef = z.union([z.number().int(), z.string().min(1)]);
const groupIndex = z.number().int().min(1);
export const gemLevel = z.number().int().min(1).max(40);
export const gemQuality = z.number().int().min(0).max(40);
/** A PoE2 stat set: a 1-based index or its label (lookup_gem / list_skill_groups `statSets`). */
export const statSetArg = z.union([z.number().int().min(1).max(20), z.string().min(1).max(60)]);

const gemChange = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('set'),
    group: groupIndex,
    index: groupIndex,
    name: z.string().min(1).optional(),
    level: gemLevel.optional(),
    quality: gemQuality.optional(),
    enabled: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal('remove'), group: groupIndex, index: groupIndex }),
  z.strictObject({
    op: z.literal('add'),
    group: groupIndex,
    name: z.string().min(1),
    level: gemLevel.optional(),
    quality: gemQuality.optional(),
    enabled: z.boolean().optional(),
    position: groupIndex.optional(),
    statSet: statSetArg.optional().describe('[PoE2 only] Index or label.'),
  }),
  z.strictObject({ op: z.literal('clear'), group: groupIndex }),
]);

/** A mastery and the effect to choose on it (variants, allocate_nodes). */
export const masteryChoiceSchema = z.strictObject({
  node: nodeRef.describe('Id or name (id for a second one of the same name).'),
  effect: z
    .union([z.number().int(), z.string().min(1).max(MAX_LABEL * 3)])
    .describe('Effect id (get_passive_tree `masteries`) or its text.'),
});

export const masteriesSchema = z
  .array(masteryChoiceSchema)
  .max(MAX_VARIANT_MASTERIES)
  .describe('[PoE1 only] Masteries to allocate or give another effect; each effect only once.');

export const mainSkillSchema = z
  .strictObject({
    group: groupIndex,
    activeSkill: groupIndex.optional(),
    statSet: statSetArg.optional().describe('[PoE2 only] Index or label.'),
  })
  .describe('1-based, as in set_main_skill (default: unchanged).');

export const flasksSchema = z
  .array(
    z.strictObject({
      slot: z.string().min(1),
      active: z.boolean(),
    }),
  )
  .max(5)
  .describe('Turn slots ("Flask 1", PoE2 also "Charm 1") on or off; an item put in one needs it on.');

export const weightsSchema = z
  .record(z.string().min(1), z.number().finite())
  .refine((w) => Object.keys(w).length >= 1 && Object.keys(w).length <= MAX_OBJECTIVE_WEIGHTS, { message: `1 to ${MAX_OBJECTIVE_WEIGHTS} weighted stats` });

export const variantSchema = z.strictObject({
  label: z.string().max(MAX_LABEL).optional(),
  allocate: z.array(nodeRef).max(MAX_VARIANT_NODES).optional().describe('Ids or unique names, with their shortest paths; no masteries.'),
  deallocate: z.array(nodeRef).max(MAX_VARIANT_NODES).optional().describe('Ids or unique names; dependent nodes go too.'),
  items: z
    .array(
      z.strictObject({
        slot: z.string().min(1),
        // Checked per variant (validateItemText), so one bad text refuses only its variant.
        itemText: z.string().optional(),
        unequip: z.literal(true).optional(),
      }),
    )
    .max(MAX_VARIANT_ITEMS)
    .optional()
    .describe('{slot, itemText} equips (text as for swap_item), {slot, unequip: true} empties.'),
  gems: z
    .array(gemChange)
    .max(MAX_VARIANT_GEMS)
    .optional()
    .describe('`group`, `index` from list_skill_groups; each change sees those before it.'),
  config: z
    .record(z.string(), z.union([z.boolean(), z.number(), z.string()]))
    .refine((options) => Object.keys(options).length <= MAX_VARIANT_CONFIG_KEYS, {
      message: `at most ${MAX_VARIANT_CONFIG_KEYS} config keys per variant`,
    })
    .optional()
    .describe('As set_config `options`.'),
  masteries: masteriesSchema.optional(),
  mainSkill: mainSkillSchema.optional(),
  flasks: flasksSchema.optional(),
  weaponSet: weaponSetArg.optional(),
  attribute: attributeArg.optional(),
  attributes: attributesArg(true).optional(),
});

export function registerEvaluateChanges(tools: ToolRegistrar): void {
  tools.engine<EvaluateChangesInput>(
    'evaluate_changes',
    {
      description:
        `Compare up to ${MAX_PROBE_VARIANTS} what-if variants (any mix), ranked by a stat or weighted \`objective\`. The build is not changed. Keep one with apply_changes. ` +
        'For ideas: find_best_for_slot, find_best_next_nodes or find_optimal_links. ' +
        'Rows: `delta` is the change of each stat, `value` the ranked stat (use it with `mainSkill`: `delta` is against the current main skill). `ignoredMods`: item lines not counted (`baselineIgnoredMods`: the equipped items\'); `emptied`: other slots cleared. ' +
        `\`fallback\`: a slower full recalculation (\`fallbackReason\`), at most ${MAX_FALLBACK_VARIANTS} per call. ` +
        'Pass on `note` (PoE2: uncounted projectiles).',
      inputSchema: {
        variants: z.array(variantSchema).min(1).max(MAX_PROBE_VARIANTS),
        stats: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_EVALUATE_STATS)
          .optional()
          .describe('Stat keys to report (default CombinedDPS, TotalEHP, Life, EnergyShield, Mana, resistances, e.g. FireResist); unknown keys give null.'),
        rankBy: z.string().min(1).optional().describe('Default CombinedDPS.'),
        order: z.enum(['desc', 'asc']).optional().describe('Default "desc".'),
        objective: z
          .strictObject({
            weights: weightsSchema
              .describe('E.g. {"CombinedDPS":1,"TotalEHP":0.5}; negative penalises.'),
            mode: z.enum(['relative', 'absolute']).optional().describe('"relative" (default): change / |current value|: near 0 a stat dominates, at 0 it is ignored; "absolute": the plain change.'),
          })
          .optional()
          .describe('Weighted sum of changes (`score`) instead of `rankBy`.'),
        constraints: z
          .array(
            z.strictObject({
              stat: z.string().min(1),
              min: z.number().finite().optional(),
              max: z.number().finite().optional(),
              minDelta: z.number().finite().optional(),
              maxDelta: z.number().finite().optional(),
            }),
          )
          .max(MAX_CONSTRAINTS)
          .optional()
          .describe('Limits on the stat or its change (Delta). Rows that break one come last, with `violates`.'),
        onlyPassing: z.boolean().optional().describe('Leave out rows that break a constraint.'),
      },
    },
    (args, session) => evaluateChanges(session, args),
  );
}
