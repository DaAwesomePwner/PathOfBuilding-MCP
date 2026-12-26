// Passive-tree searches (find_best_next_nodes, find_worst_allocated_nodes) on
// the read-only probe engine (src/probe.ts, lua/probe.lua).
//
// The engine lists the candidates (`probe` with `candidates`), then every
// candidate is one variant: `allocate: [id]` (the node together with its PoB
// path from the allocated tree) or `deallocate: [id]` (the node together with
// every node that depends on it). Variants go through PoB's own calculator,
// those that move or drop other nodes (a path or dependents with a socketed
// jewel, PoE2 weapon-set nodes) on the probe's copy of the tree;
// the few that need a full recalculation (cluster jewel nodes, sockets with a
// timeless, cluster or skill-granting jewel, skill-granting nodes, and in
// find_worst_allocated_nodes nodes whose dependents include one) are capped at
// MAX_SEARCH_FALLBACKS per search, in the order most likely to matter for the
// ranking, and the rest are reported as skipped:
//   * find_best_next_nodes: the cheapest paths first (and so are the what-ifs
//     on the copy of the tree, at most MAX_SEARCH_COPIES: on a PoE2 build
//     whose tree is surrounded by weapon-set nodes nearly every path takes
//     one over, which can be over a thousand candidates);
//   * find_worst_allocated_nodes: the calculator candidates are evaluated
//     first; a slow candidate's removal also removes every evaluated
//     candidate among its dependents (with their own dependents), and the
//     largest of their losses is a heuristic estimate of its loss (not a
//     bound: a stat need not drop more when more is removed, e.g. Life when
//     Chaos Inoculation goes too). Slow candidates with an estimate go in
//     order of the lowest estimate per refunded point (or in total, for
//     rankBy "total"), the larger refund on ties: a travel path to a
//     cluster jewel (little lost, many points back) before a node near the
//     class start whose removal takes most of the tree. Those with no
//     evaluated dependent (cluster jewel nodes and the like) have no
//     estimate; they go by refund, largest first, and the two queues
//     alternate, so neither fills every slot.
// PoE2: find_best_next_nodes takes a weapon set (the candidates are allocated
// in it, as allocate_nodes `weaponSet` does) and an attribute for the paths'
// attribute nodes; an attribute node itself is tried as Strength, Dexterity
// and Intelligence (unless `attribute` is given) and ranked by the best,
// which its ranking names.
// Some reasons for a full recalculation show only once a variant was applied
// or calculated (a jewel over its limit, passives an item grants, ...). The
// other what-ifs therefore run with no full recalculation allowed, and a
// candidate that turns out to need one joins the slow ones before they are
// capped, so a search never runs more of them than the cap.
// The build never changes; nothing is pushed to the undo stack or the
// journal. Callers hold the session lock.

import type { WeaponSet } from './poe2-tree.js';
import type { Stats } from './lua-bridge.js';
import {
  MAX_PROBE_VARIANTS,
  type AttributeKey,
  type ProbeRequest,
  type ProbeResponse,
  type ProbeVariant,
  type ProbeVariantResult,
} from './probe.js';
import { toNumber } from './stat-values.js';

export type RankBy = 'perPoint' | 'total';
export const DEFAULT_MAX_POINTS = 3;
export const MAX_MAX_POINTS = 10;
/** Candidates needing a full recalculation (~0.1-0.3 s each) evaluated per search, so a search stays within a few seconds. */
export const MAX_SEARCH_FALLBACKS = 8;
/**
 * find_best_next_nodes: what-ifs on the copy of the tree (~20-50 ms each) per
 * search, so that even a build with a thousand of them takes about 5 s. The
 * default maxPoints rarely has as many.
 */
export const MAX_SEARCH_COPIES = 250;
/** Removed nodes listed per find_worst_allocated_nodes ranking (removedNodeCount has them all). */
const MAX_LISTED_NODES = 25;

export interface NodeRef {
  id: number;
  name: string;
}

export interface NodeRanking {
  nodeId: number;
  nodeName: string;
  nodeType: string;
  isKeystone: boolean;
  isNotable: boolean;
  targetStat: string;
  delta: number;
  /** PoE2 find_best_next_nodes: the attribute an attribute node was ranked with (the best of the three, or `attribute`). */
  attribute?: AttributeKey;
  /** find_best_next_nodes: points the node and its path cost, the gain per point, the path (tree side first, the node last). */
  pointsCost?: number;
  deltaPerPoint?: number;
  path?: NodeRef[];
  /** find_worst_allocated_nodes: loss of the stat, points refunded, loss per point, the nodes removed (the node first). */
  lossIfRemoved?: number;
  pointsRefunded?: number;
  lossPerPoint?: number;
  removedNodes?: NodeRef[];
  removedNodeCount?: number;
  tradeoffs?: string[];
  stats?: string[];
}

export interface SkippedNode {
  nodeId: number;
  nodeName: string;
  /** Points the node's variant would add (find_best_next_nodes) or refund (find_worst_allocated_nodes). */
  points: number;
  /**
   * find_worst_allocated_nodes: the largest loss among the evaluated nodes its
   * removal also removes, the heuristic its evaluation order came from (not a
   * bound on its own loss); absent when none of the nodes it removes was evaluated.
   */
  minLossEstimate?: number;
  reason: string;
}

export interface TreeSearchResult {
  rankings: NodeRanking[];
  /** Candidates evaluated. */
  evaluated: number;
  /** Candidates not evaluated because they need a full recalculation, or the copy of the tree, and the cap was reached. */
  skipped: SkippedNode[];
}

export interface TreeSearchDeps {
  send<T>(command: object): Promise<T>;
  probe(request: ProbeRequest): Promise<ProbeResponse>;
}

interface Candidate {
  id: number;
  name: string;
  type: string;
  stats: string[];
  /** allocate: the path, tree side first; deallocate: the node, then its dependents. */
  nodes: number[];
  points: number;
  fallback?: string;
  /** Set when its what-if runs on the probe's copy of the tree. */
  treeSteps?: number;
  /** PoE2: an attribute node. */
  isAttribute?: boolean;
}

/** PoE2 options of an allocation search: the weapon set, the attribute of the paths' attribute nodes. */
export interface SearchTreeOptions {
  weaponSet?: WeaponSet;
  attribute?: AttributeKey;
}

export const ATTRIBUTE_KEYS: readonly AttributeKey[] = ['str', 'dex', 'int'];

/** The given search options only (sent with the candidate list and every variant). */
export function searchTreeFields(opts: SearchTreeOptions): SearchTreeOptions {
  return {
    ...(opts.weaponSet !== undefined ? { weaponSet: opts.weaponSet } : {}),
    ...(opts.attribute !== undefined ? { attribute: opts.attribute } : {}),
  };
}

async function listCandidates(
  deps: TreeSearchDeps,
  kind: 'allocate' | 'deallocate',
  maxPoints?: number,
  treeOpts: SearchTreeOptions = {},
  stats?: string[],
): Promise<{ candidates: Candidate[]; refs: (ids: number[]) => NodeRef[] }> {
  const res = await deps.send<{ nodes: unknown; names: unknown }>({ cmd: 'probe', candidates: kind, maxPoints, stats, ...searchTreeFields(treeOpts) });
  // The engine's JSON encoder writes an empty list as {}.
  const candidates = (Array.isArray(res.nodes) ? res.nodes : []) as Candidate[];
  for (const c of candidates) {
    if (!Array.isArray(c.stats)) c.stats = [];
  }
  const names = new Map<number, string>();
  for (const n of (Array.isArray(res.names) ? res.names : []) as NodeRef[]) names.set(n.id, n.name);
  return { candidates, refs: (ids) => ids.map((id) => ({ id, name: names.get(id) ?? '' })) };
}

/**
 * How many of `sorted` run, from the start, when each takes `tries` what-ifs
 * and at most `max` may run in all.
 */
function firstWithin(sorted: Candidate[], tries: (c: Candidate) => number, max: number): number {
  let count = 0;
  let end = 0;
  while (end < sorted.length && count + tries(sorted[end]) <= max) count += tries(sorted[end++]);
  return end;
}

/**
 * Split the fallback candidates, already in priority order, into the first
 * ones (evaluated; at most MAX_SEARCH_FALLBACKS what-ifs, `tries` per
 * candidate) and the rest (reported as skipped).
 */
function capFallbacks(
  slow: Candidate[],
  which: string,
  estimate?: (c: Candidate) => number | undefined,
  tries: (c: Candidate) => number = () => 1,
): { kept: Candidate[]; skipped: SkippedNode[] } {
  const end = firstWithin(slow, tries, MAX_SEARCH_FALLBACKS);
  return {
    kept: slow.slice(0, end),
    skipped: slow.slice(end).map((c) => {
      const est = estimate?.(c);
      return {
        nodeId: c.id,
        nodeName: c.name,
        points: c.points,
        ...(est !== undefined ? { minLossEstimate: est } : {}),
        reason: `needs a full recalculation (${c.fallback}); at most ${MAX_SEARCH_FALLBACKS} such nodes, ${which}, are evaluated per call`,
      };
    }),
  };
}

/**
 * The candidates whose what-ifs (`tries` each) run on the copy of the tree,
 * fewest points first, up to MAX_SEARCH_COPIES what-ifs; the rest as skipped.
 */
function capCopies(copied: Candidate[], tries: (c: Candidate) => number): { kept: Candidate[]; skipped: SkippedNode[] } {
  const sorted = [...copied].sort((a, b) => a.points - b.points || a.id - b.id);
  const end = firstWithin(sorted, tries, MAX_SEARCH_COPIES);
  return {
    kept: sorted.slice(0, end),
    skipped: sorted.slice(end).map((c) => ({
      nodeId: c.id,
      nodeName: c.name,
      points: c.points,
      reason: `its path changes nodes allocated before (slower to evaluate); at most ${MAX_SEARCH_COPIES} such what-ifs, those with the fewest points, are run per call: lower maxPoints`,
    })),
  };
}

/** a[0], b[0], a[1], b[1], ...; the rest of the longer list at the end. */
function interleave<T>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

/** The stats a search reads: the default ones (undefined), plus `optimizeFor` when it is not one of them; and their base. */
async function searchStats(deps: TreeSearchDeps, optimizeFor: string): Promise<{ base: Stats; stats: string[] | undefined }> {
  const { base } = await deps.probe({ variants: [] }); // the base only: builds no calculator
  if (optimizeFor in base) return { base, stats: undefined };
  const stats = [...Object.keys(base), optimizeFor];
  return { base: (await deps.probe({ stats, variants: [] })).base, stats };
}

/**
 * Run the candidates' variants (calls of at most MAX_PROBE_VARIANTS), each
 * candidate's results in order. With `maxFallbacks` 0 no full recalculation
 * runs: see `late`.
 */
async function evaluate(
  deps: TreeSearchDeps,
  candidates: Candidate[],
  variantsOf: (c: Candidate) => ProbeVariant[],
  stats: string[] | undefined,
  maxFallbacks: number,
): Promise<Map<Candidate, ProbeVariantResult[]>> {
  const variants = candidates.flatMap(variantsOf);
  const results: ProbeVariantResult[] = [];
  for (let i = 0; i < variants.length; i += MAX_PROBE_VARIANTS) {
    results.push(...(await deps.probe({ stats, maxFallbacks, variants: variants.slice(i, i + MAX_PROBE_VARIANTS) })).results);
  }
  let at = 0;
  return new Map(candidates.map((c) => [c, results.slice(at, (at += variantsOf(c).length))]));
}

/** The candidates of `measured` that turned out to need a full recalculation, taken out of it and marked with the reason. */
function takeLate(measured: Map<Candidate, ProbeVariantResult[]>): Candidate[] {
  const late: Candidate[] = [];
  for (const [c, results] of measured) {
    const reason = results.find((r) => r.notMeasured !== undefined)?.notMeasured;
    if (reason === undefined) continue;
    measured.delete(c);
    late.push({ ...c, fallback: reason });
  }
  return late;
}

/** False for a variant refused as user input (unreachable node, ...): skipped. Any other error fails the search. */
function usable(tool: string, c: Candidate, r: ProbeVariantResult): boolean {
  if (r.error === undefined) return true;
  if (r.userError) return false;
  throw new Error(`${tool}: evaluating node ${c.id} (${c.name}) failed: ${r.error}`);
}

function perPoint(value: number, points: number): number {
  return points > 0 ? value / points : value;
}

function identifyTradeoffs(before: Stats, after: Stats, primaryStat: string): string[] {
  const tradeoffs: string[] = [];
  const defensiveKeys = ['TotalEHP', 'Life', 'EnergyShield', 'Armour', 'Evasion', 'Ward'];
  const offensiveKeys = ['CombinedDPS', 'TotalDPS', 'AverageDamage'];
  const isOffenseFocus = /DPS|Damage|Crit|Speed/i.test(primaryStat);
  const checkKeys = isOffenseFocus ? defensiveKeys : offensiveKeys;
  for (const key of checkKeys) {
    const delta = toNumber(after[key]) - toNumber(before[key]);
    if (delta < -0.5) {
      tradeoffs.push(`${key}: ${delta.toFixed(1)}`);
    }
  }
  return tradeoffs;
}

export interface BestNodesOptions extends SearchTreeOptions {
  count: number;
  optimizeFor: string;
  includeJewelSockets: boolean;
  maxPoints: number;
  rankBy: RankBy;
}

/** Unallocated nodes whose path costs at most maxPoints, ranked by gain per point (or total gain). */
export async function findBestNextNodes(deps: TreeSearchDeps, opts: BestNodesOptions): Promise<TreeSearchResult> {
  const fields = searchTreeFields(opts);
  const { base, stats } = await searchStats(deps, opts.optimizeFor);
  const { candidates: all, refs } = await listCandidates(deps, 'allocate', opts.maxPoints, fields, stats);
  const candidates = all.filter((c) => opts.includeJewelSockets || c.type !== 'Socket');
  // One variant per candidate; a PoE2 attribute node one per attribute (unless `attribute` is given).
  const keysOf = (c: Candidate) => (c.isAttribute && opts.attribute === undefined ? ATTRIBUTE_KEYS : [undefined]);
  const triesOf = (c: Candidate): number => keysOf(c).length;
  const variantsOf = (c: Candidate): ProbeVariant[] =>
    keysOf(c).map((key) => ({ allocate: [c.id], ...fields, ...(key ? { attributes: [{ node: c.id, attribute: key }] } : {}) }));
  const quick = candidates.filter((c) => c.fallback === undefined);
  const copies = capCopies(quick.filter((c) => c.treeSteps !== undefined), triesOf);
  const keptCopies = new Set(copies.kept);
  const measured = await evaluate(deps, quick.filter((c) => c.treeSteps === undefined || keptCopies.has(c)), variantsOf, stats, 0);
  const slow = [...candidates.filter((c) => c.fallback !== undefined), ...takeLate(measured)].sort((a, b) => a.points - b.points || a.id - b.id);
  const capped = capFallbacks(slow, 'those with the fewest points', undefined, triesOf);
  for (const [c, results] of await evaluate(deps, capped.kept, variantsOf, stats, MAX_SEARCH_FALLBACKS)) measured.set(c, results);
  const skipped = [...capped.skipped, ...copies.skipped];
  const baseValue = toNumber(base[opts.optimizeFor]);
  const rankings: NodeRanking[] = [];
  measured.forEach((results, c) => {
    // The best of the candidate's tries (the first on ties); a refused try is skipped.
    let r: ProbeVariantResult | undefined;
    let attribute: AttributeKey | undefined = opts.attribute !== undefined && c.isAttribute ? opts.attribute : undefined;
    for (const [i, key] of keysOf(c).entries()) {
      const res = results[i];
      if (!usable('find_best_next_nodes', c, res)) continue;
      if (r === undefined || toNumber(res.stats[opts.optimizeFor]) > toNumber(r.stats[opts.optimizeFor])) {
        r = res;
        if (key) attribute = key;
      }
    }
    if (r === undefined) return;
    const delta = toNumber(r.stats[opts.optimizeFor]) - baseValue;
    const points = r.pointsAdded ?? c.points;
    rankings.push({
      nodeId: c.id,
      nodeName: c.name,
      nodeType: c.type,
      isKeystone: c.type === 'Keystone',
      isNotable: c.type === 'Notable',
      targetStat: opts.optimizeFor,
      delta,
      ...(attribute ? { attribute } : {}),
      pointsCost: points,
      deltaPerPoint: perPoint(delta, points),
      path: refs(c.nodes),
      tradeoffs: identifyTradeoffs(base, r.stats, opts.optimizeFor),
      stats: c.stats,
    });
  });
  const byTotal = (a: NodeRanking, b: NodeRanking): number =>
    b.delta - a.delta || (a.pointsCost ?? 0) - (b.pointsCost ?? 0) || a.nodeId - b.nodeId;
  rankings.sort(opts.rankBy === 'total' ? byTotal : (a, b) => (b.deltaPerPoint ?? 0) - (a.deltaPerPoint ?? 0) || byTotal(a, b));
  return { rankings: rankings.slice(0, opts.count), evaluated: measured.size, skipped };
}

export interface WorstNodesOptions {
  count: number;
  optimizeFor: string;
  rankBy: RankBy;
}

/** Allocated nodes ranked by the loss of removing each with its dependents, per refunded point (or in total). */
export async function findWorstAllocatedNodes(deps: TreeSearchDeps, opts: WorstNodesOptions): Promise<TreeSearchResult> {
  const { base, stats } = await searchStats(deps, opts.optimizeFor);
  const { candidates, refs } = await listCandidates(deps, 'deallocate', undefined, {}, stats);
  const variantsOf = (c: Candidate): ProbeVariant[] => [{ deallocate: [c.id] }];
  const measured = await evaluate(deps, candidates.filter((c) => c.fallback === undefined), variantsOf, stats, 0);
  const slow = [...candidates.filter((c) => c.fallback !== undefined), ...takeLate(measured)];
  const baseValue = toNumber(base[opts.optimizeFor]);

  // Slow candidates, most promising first (see the header).
  const knownLoss = new Map<number, number>();
  measured.forEach(([r], c) => {
    if (r.error === undefined) knownLoss.set(c.id, baseValue - toNumber(r.stats[opts.optimizeFor]));
  });
  const estimate = (c: Candidate): number | undefined => {
    let est: number | undefined;
    for (const id of c.nodes) {
      const loss = knownLoss.get(id);
      if (loss !== undefined && (est === undefined || loss > est)) est = loss;
    }
    return est;
  };
  const estimates = new Map(slow.map((c) => [c, estimate(c)]));
  const key = (c: Candidate): number => (opts.rankBy === 'total' ? estimates.get(c)! : perPoint(estimates.get(c)!, c.points));
  const byPoints = (a: Candidate, b: Candidate): number => b.points - a.points || a.id - b.id;
  const withEstimate = [...estimates.keys()].filter((c) => estimates.get(c) !== undefined)
    .sort((a, b) => key(a) - key(b) || byPoints(a, b));
  const withoutEstimate = [...estimates.keys()].filter((c) => estimates.get(c) === undefined).sort(byPoints);
  const { kept: keptSlow, skipped } = capFallbacks(
    interleave(withEstimate, withoutEstimate),
    'alternately those whose evaluated dependents lose the least' +
      `${opts.rankBy === 'total' ? '' : ' per refunded point'} (a heuristic) and those with no evaluated dependent, largest refund first`,
    (c) => estimates.get(c),
  );
  for (const [c, results] of await evaluate(deps, keptSlow, variantsOf, stats, MAX_SEARCH_FALLBACKS)) measured.set(c, results);

  const rankings: NodeRanking[] = [];
  measured.forEach(([r], c) => {
    if (!usable('find_worst_allocated_nodes', c, r)) return;
    const loss = baseValue - toNumber(r.stats[opts.optimizeFor]);
    const points = r.pointsRemoved ?? c.points;
    rankings.push({
      nodeId: c.id,
      nodeName: c.name,
      nodeType: c.type,
      isKeystone: c.type === 'Keystone',
      isNotable: c.type === 'Notable',
      targetStat: opts.optimizeFor,
      delta: -loss,
      lossIfRemoved: loss,
      pointsRefunded: points,
      lossPerPoint: perPoint(loss, points),
      removedNodes: refs(c.nodes.slice(0, MAX_LISTED_NODES)),
      removedNodeCount: c.nodes.length,
      stats: c.stats,
    });
  });
  const byTotal = (a: NodeRanking, b: NodeRanking): number =>
    (a.lossIfRemoved ?? 0) - (b.lossIfRemoved ?? 0) || (b.pointsRefunded ?? 0) - (a.pointsRefunded ?? 0) || a.nodeId - b.nodeId;
  rankings.sort(opts.rankBy === 'total' ? byTotal : (a, b) => (a.lossPerPoint ?? 0) - (b.lossPerPoint ?? 0) || byTotal(a, b));
  return { rankings: rankings.slice(0, opts.count), evaluated: measured.size, skipped };
}
