// Read-only what-if probes: request/response types and the orchestration
// BuildSession.probe runs under its lock.
//
// The bridge's `probe` command (lua/probe.lua) evaluates each variant through
// Path of Building's own calculator (CalcsTab:GetMiscCalculator, what PoB's
// tooltips use) without recalculating or changing the committed build.
// The base comes from the classify pass (or a variant-less probe), which
// reads the last full recalc and builds no calculator.
// Variant kinds the calculator cannot reproduce exactly come back marked
// `fallback`; those are run here one at a time through `probeCommit` (apply
// for real, full recalc, read) between a full build snapshot and its exact
// restore — the same path the what-if tools used before (a passive-tree
// snapshot and restore for a single node change touching no skill, as the
// tree what-if tools used). Around every fallback variant the committed state
// is fingerprinted by value (`probe` with `fingerprint`) and compared after the
// restore, so a restore that is not exact in any part (not only the part its
// own check covers) is an internal error naming reset_build. Variants go to
// the engine in chunks (PROBE_CHUNK) so no single bridge command nears its
// timeout. Nothing is pushed to the undo stack or the crash-recovery journal:
// the build never changes.
// Several node changes in one variant, whole other trees and changes that move
// or drop nodes allocated before go through the calculator too, on a copy of
// the passive tree (lua/tree-copy.lua). PoB rebuilds the copy's paths after
// every node change, so such a variant takes longer than the others
// (~50-300 ms): the classify pass reports its `treeSteps`, and commands are
// sized by the expected time (PROBE_CHUNK_MS). They do not count as full
// recalculations.
// Masteries: one mastery change (allocating a mastery with an effect, or a
// new effect on an allocated one) goes through the calculator with a copy of
// the mastery node carrying that effect in place of the node; a main skill
// (`mainSkill`) is set on the build for the calculator and put back, as are
// flask slots' active flags (`flasks`), which PoB's calculator reads from the
// slots when it builds its env, as a full recalculation does.

import type { WeaponSet } from './poe2-tree.js';
import type { Stats } from './lua-bridge.js';
import { UserError, normalizeItemText, validateItemText, validateSlot } from './validation.js';

/** One gem change; group and gem indices are 1-based, as in get_skill_breakdown. */
export type ProbeGemChange =
  /** Change gem `index` of group `group`: another gem by name (as swap_gem does), level, quality, enabled. */
  | { op: 'set'; group: number; index: number; name?: string; level?: number; quality?: number; enabled?: boolean }
  /** Remove gem `index` from group `group`. */
  | { op: 'remove'; group: number; index: number }
  /**
   * Add a gem to group `group` (at `position`, default the end; level defaults to 20 on PoE1 and the
   * gem's natural maximum on PoE2, quality to 0). `statSet` (PoE2): an active gem's stat set, a 1-based
   * index or a label.
   */
  | { op: 'add'; group: number; name: string; level?: number; quality?: number; enabled?: boolean; position?: number; statSet?: number | string }
  /** Remove every gem from group `group` (adds after it build a new gem list, as replaceSocketGroup does). */
  | { op: 'clear'; group: number };

export type ProbeItemChange = { slot: string; itemText: string } | { slot: string; unequip: true };

/**
 * A flask slot (Flask 1-5) turned on or off, as PoB's activate check box
 * does: CalcSetup counts a flask or tincture only while its slot is active.
 * The slot must hold a flask or tincture once the variant's items are in.
 */
export interface ProbeFlaskChange {
  slot: string;
  active: boolean;
}

/**
 * A mastery and the effect to choose on it. `node` is a node id or a mastery
 * name (a name several reachable masteries share is refused with their ids);
 * `effect` an effect id or its text (a whole effect, one of its lines, or a
 * part of its text only one of the node's effects has).
 */
export interface ProbeMasteryChoice {
  node: number | string;
  effect: number | string;
}

/** A PoE2 attribute node choice: Strength, Dexterity or Intelligence. */
export type AttributeKey = 'str' | 'dex' | 'int';

/**
 * An attribute node ("+5 to any Attribute", PoE2) and the attribute to choose
 * on it, or a choice node and one of its options: the option's name (or stat
 * text only it has), its 1-based position or PoB's effect id.
 */
export interface AttributeChoice {
  node: number;
  attribute: string | number;
}

/**
 * PoE2 passive-tree allocation options (lua/poe2/tree.lua); refused on PoE1.
 * `weaponSet`: the allocations go in set 1, set 2 or an unlocked set 3 (PoB's allocation
 * mode; keystones, jewel sockets and ascendancy nodes are refused there);
 * omitted = the main tree. `attribute`: the attribute every attribute node the
 * allocations add gets (default PoB's: Strength); `attributes`: per node
 * (nodes on the allocated paths; in probe / apply_changes variants also
 * allocated attribute nodes to switch).
 */
export interface TreeAllocOptions {
  weaponSet?: WeaponSet;
  attribute?: AttributeKey;
  attributes?: AttributeChoice[];
}

/** The given tree options only (an empty object when none is given). */
export function treeOptionsOf(args: TreeAllocOptions): TreeAllocOptions {
  return {
    ...(args.weaponSet !== undefined ? { weaponSet: args.weaponSet } : {}),
    ...(args.attribute !== undefined ? { attribute: args.attribute } : {}),
    ...(args.attributes !== undefined && args.attributes.length > 0 ? { attributes: args.attributes } : {}),
  };
}

/** The main skill to evaluate the variant with (as set_main_skill sets it); 1-based. */
export interface ProbeMainSkill {
  group: number;
  activeSkill?: number;
  /** PoE2: the stat set that active skill uses, a 1-based index or a label (as set_main_skill's statSet). */
  statSet?: number | string;
}

/**
 * One what-if variant of the committed build. Changes combine; they apply in
 * this order: config, gems (in list order; indices refer to the group as it
 * is when that change applies), items, passive nodes (deallocations, then
 * allocations and masteries), then the main skill. PoE2: `weaponSet`,
 * `attribute`, `attributes` (TreeAllocOptions) apply to the allocations.
 */
export interface ProbeVariant extends TreeAllocOptions {
  /** Node ids to allocate, each together with its path from the allocated tree. Masteries go in `masteries`. */
  allocate?: number[];
  /** Allocated node ids to remove, each together with every node that depends on it. */
  deallocate?: number[];
  /**
   * Items to put in slots (PoB "Copy item" text), or `{ slot, unequip: true }`
   * to empty a slot as unequip_item does.
   */
  items?: ProbeItemChange[];
  gems?: ProbeGemChange[];
  /** Config options, validated like set_config. */
  config?: Record<string, unknown>;
  /**
   * Masteries to allocate (with their path) with the given effect, or
   * allocated ones to give another effect. Each effect can be chosen on one
   * mastery only.
   */
  masteries?: ProbeMasteryChoice[];
  /** Evaluate the variant with this socket group (and active skill) as the main skill. */
  mainSkill?: ProbeMainSkill;
  /**
   * Flask slots to turn on or off (applied after the items). An item put in a
   * flask slot that is inactive after the variant is refused (PoB would not
   * apply it).
   */
  flasks?: ProbeFlaskChange[];
}

export interface ProbeRequest {
  /** Stat keys to return; defaults to get_stats' keys. Unknown keys come back as null. */
  stats?: string[];
  /** Passed to PoB's calculator; false skips the Full DPS roll-up (FullDPS / FullDotDPS are then null). */
  useFullDPS?: boolean;
  /** Also report `orphans` per variant (simulate_passive_change). */
  connectivity?: boolean;
  /**
   * The most full recalculations this call may run (at most
   * MAX_FALLBACK_VARIANTS): a search's own budget. Variants past it come back
   * with `notMeasured`, those the classify pass found first in line.
   */
  maxFallbacks?: number;
  variants: ProbeVariant[];
}

export interface ProbeVariantResult {
  /** Requested stats for the variant ({} when the variant failed). */
  stats: Stats;
  nodesAdded?: number[];
  nodesRemoved?: number[];
  /** Passive points the added / removed nodes use (ascendancy and class-start nodes are not counted). */
  pointsAdded?: number;
  pointsRemoved?: number;
  /** PoE2: `set` changes (by 1-based position in `gems`) whose kept level the new gem lacks, evaluated at its natural maximum. */
  levelChanged?: Array<{ change: number; from: number; to: number }>;
  /** "<slot>: <line>" for every mod line of the variant's items PoB does not count (misspelled, unsupported, unknown anoint). */
  ignoredMods?: string[];
  /** With `connectivity`: allocated nodes that reach no class start once the variant is applied. */
  orphans?: number;
  /** The variant needed a full recalculation (applied, recalculated and restored); why. */
  fallback?: boolean;
  fallbackReason?: string;
  /** Not run (`error` says so too): the reason it needs a full recalculation, with the call's limit of those used up. */
  notMeasured?: string;
  error?: string;
  /** The variant's input was refused (bad node, item, gem or config); the other variants still ran. */
  userError?: boolean;
}

/** PoE2: how the committed main skill's DPS counts its projectiles (lua/poe2/calcs.lua projectileDpsInfo). */
export interface ProjectileDpsInfo {
  projectileCount: number;
  /** The DPS grows with the projectile count (projectiles fired one after another); else `note` says what it leaves out. */
  projectilesCountedInDps: boolean;
  /** Left out when 1. */
  dpsMultiplier?: number;
  quantityMultiplier?: number;
  note?: string;
}

/**
 * The projectile note for a comparison by DPS, or undefined. Given only when
 * the DPS does not count projectiles and that can matter here: a what-if
 * changes the count, an item line PoB does not count is about projectiles, or
 * the skill fires more than one.
 */
export function projectileDpsNote(info: ProjectileDpsInfo | undefined, countChanges: boolean, ignoredMods: string[]): string | undefined {
  if (info?.projectilesCountedInDps !== false) return undefined;
  return countChanges || info.projectileCount > 1 || ignoredMods.some((line) => /projectile|arrow/i.test(line)) ? info.note : undefined;
}

/** `notes` as one text; undefined when there is none. */
export function joinNotes(notes: Array<string | undefined>): string | undefined {
  const given = notes.filter((n): n is string => n !== undefined);
  return given.length > 0 ? given.map((n, i) => (i < given.length - 1 && !n.endsWith('.') ? `${n}.` : n)).join(' ') : undefined;
}

export interface ProbeResponse {
  /** Requested stats of the committed build. */
  base: Stats;
  results: ProbeVariantResult[];
  /** "<slot>: <line>" for every mod line PoB does not count on the items now equipped in the slots the variants' `items` name. */
  baselineIgnoredMods?: string[];
  projectileDps?: ProjectileDpsInfo;
}

export const MAX_PROBE_VARIANTS = 500;
/** Variants that need a full recalculation each take ~0.3-0.5 s. */
export const MAX_FALLBACK_VARIANTS = 50;
/**
 * Variants per bridge command. Calculator variants take ~3-5 ms on a typical
 * build; 50 keeps one command far below the 30 s bridge timeout even on a
 * build 50x heavier, so a large request never times out (and strikes) the engine.
 */
export const PROBE_CHUNK = 50;
/**
 * Expected calculation time per bridge command, in ms on a heavy build: a
 * command stays far below the bridge timeout even on one ten times heavier.
 * A variant on the copy of the tree takes about COPY_MS plus COPY_STEP_MS per
 * listed node (`treeSteps`).
 */
export const PROBE_CHUNK_MS = 4_000;
const FAST_MS = PROBE_CHUNK_MS / PROBE_CHUNK;
const COPY_MS = 60;
const COPY_STEP_MS = 15;
/** A variant's expected time in a bridge command, from the classify pass (or the candidate list). */
export function probeCost(treeSteps: number | undefined): number {
  return Math.max(FAST_MS, treeSteps === undefined ? 0 : COPY_MS + COPY_STEP_MS * treeSteps);
}
/**
 * Item text per bridge command, in characters, unless one variant alone has
 * more: PoB can take seconds to parse 100,000 characters of long mod lines.
 */
export const PROBE_CHUNK_TEXT = 100_000;

/** What probe needs from BuildSession; every call runs under its lock. */
export interface ProbeDeps {
  send<T>(command: object): Promise<T>;
  /** Throws a UserError when the options are not valid set_config options. */
  validateConfig(options: Record<string, unknown>): Promise<void>;
  /** Full build snapshot / exact restore (restore throws when it is not exact). */
  snapshot(): Promise<unknown>;
  restore(snapshot: unknown): Promise<void>;
  /** Passive-tree snapshot / exact restore, for a fallback the engine marks `treeOnly`. */
  snapshotTree(): Promise<unknown>;
  restoreTree(snapshot: unknown): Promise<void>;
  /** BuildSession's probeThenRestore, so errors read like the other what-if tools'. */
  probeThenRestore<T>(probe: () => Promise<T>, restore: () => Promise<void>): Promise<T>;
}

interface BridgeProbeResult extends Partial<ProbeVariantResult> {
  reason?: string;
  /** A single node change touching no skill: a passive-tree snapshot/restore is enough around it. */
  treeOnly?: boolean;
  /** The variant runs on the copy of the tree, whose paths PoB rebuilds at most this many times. */
  treeSteps?: number;
}

interface PendingFallback {
  index: number;
  reason?: string;
  treeOnly: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Request-level shape checks; variant contents are checked per variant (by the engine). */
export function validateProbeRequest(request: unknown): ProbeRequest {
  if (!isPlainObject(request)) throw new UserError('probe request must be an object');
  const { variants, stats, useFullDPS } = request;
  if (!Array.isArray(variants)) throw new UserError('variants must be an array');
  if (variants.length > MAX_PROBE_VARIANTS) {
    throw new UserError(`variants has ${variants.length} entries; at most ${MAX_PROBE_VARIANTS} are allowed per call`);
  }
  if (stats !== undefined && (!Array.isArray(stats) || stats.some((s) => typeof s !== 'string' || s === ''))) {
    throw new UserError('stats must be an array of stat names');
  }
  if (useFullDPS !== undefined && typeof useFullDPS !== 'boolean') {
    throw new UserError('useFullDPS must be a boolean');
  }
  return request as unknown as ProbeRequest;
}

/**
 * Checks done here rather than in the engine, with the rules the mutating
 * tools use: swap_item's slot and item-text checks, set_config's config
 * validation (set_config's schema takes booleans, numbers and strings only,
 * so a null value is refused here too). Returns the variant to send to the
 * engine: item text normalized as swap_item sends it (a leading BOM removed).
 * apply_changes checks its variant with it too.
 */
export async function checkVariant(deps: Pick<ProbeDeps, 'validateConfig'>, variant: unknown): Promise<ProbeVariant> {
  if (!isPlainObject(variant)) throw new UserError('each variant must be an object');
  let toEngine = variant;
  if (Array.isArray(variant.items)) {
    const items: unknown[] = [];
    for (const entry of variant.items) {
      if (!isPlainObject(entry)) throw new UserError('each item must be { slot, itemText } or { slot, unequip: true }');
      validateSlot(entry.slot);
      if (entry.unequip === true && entry.itemText === undefined) {
        items.push(entry);
        continue;
      }
      if (entry.unequip !== undefined) throw new UserError('an item entry takes either itemText or unequip: true');
      validateItemText(entry.itemText);
      items.push({ ...entry, itemText: normalizeItemText(entry.itemText as string) });
    }
    toEngine = { ...variant, items };
  }
  if (variant.config !== undefined) {
    if (!isPlainObject(variant.config)) throw new UserError('config must be an object of config keys');
    for (const [key, value] of Object.entries(variant.config)) {
      if (value === null || !['boolean', 'number', 'string'].includes(typeof value)) {
        throw new UserError(`Invalid value for config key "${key}": expected a boolean, number or string, got ${JSON.stringify(value)}`);
      }
    }
    await deps.validateConfig(variant.config);
  }
  return toEngine as unknown as ProbeVariant;
}

function checkFallbackCap(count: number): void {
  if (count > MAX_FALLBACK_VARIANTS) {
    throw new UserError(
      `${count} variants need a full recalculation each (a mastery with other node changes, items in tree jewel ` +
        `sockets, cluster jewel sockets, skill-granting nodes or items); at most ${MAX_FALLBACK_VARIANTS} are allowed per call`,
    );
  }
}

/** Probe stats in get_stats' shape: a stat the engine does not report (null) is left out. */
export function withoutNulls(stats: Stats): Stats {
  const out: Stats = {};
  for (const [key, value] of Object.entries(stats)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function failed(error: unknown): ProbeVariantResult {
  return { stats: {}, error: errorText(error), userError: error instanceof UserError };
}

/**
 * `indices` of `variants` in bridge commands of at most PROBE_CHUNK variants,
 * about PROBE_CHUNK_TEXT characters of item text and about PROBE_CHUNK_MS of
 * expected time (`cost` per variant, probeCost; left out when nothing is calculated).
 */
export function variantChunks(indices: number[], variants: ProbeVariant[], cost?: (index: number) => number): number[][] {
  const out: number[][] = [];
  let text = 0;
  let time = 0;
  for (const i of indices) {
    const length = (variants[i].items ?? []).reduce((sum, item) => sum + ('itemText' in item ? item.itemText.length : 0), 0);
    const ms = cost?.(i) ?? 0;
    const last = out.at(-1);
    if (last === undefined || last.length >= PROBE_CHUNK || text + length > PROBE_CHUNK_TEXT || time + ms > PROBE_CHUNK_MS) {
      out.push([i]);
      text = length;
      time = ms;
    } else {
      last.push(i);
      text += length;
      time += ms;
    }
  }
  return out;
}

/** The committed state by value (lua/probe.lua's fingerprint); apply_changes compares it around a rollback too. */
export async function committedFingerprint(deps: Pick<ProbeDeps, 'send'>): Promise<string[]> {
  const res = await deps.send<{ fingerprint: unknown }>({ cmd: 'probe', fingerprint: true });
  return Array.isArray(res.fingerprint) ? (res.fingerprint as string[]) : [];
}

/** The first line that differs between two fingerprints, or null. */
export function fingerprintDiff(a: string[], b: string[]): string | null {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `${a[i] ?? '(none)'} -> ${b[i] ?? '(none)'}`;
  }
  return null;
}

/**
 * Run one fallback variant between a snapshot and its exact restore
 * (probeThenRestore): the passive tree's alone for a `treeOnly` variant, the
 * whole build's otherwise. A variant error with an exact restore is that
 * variant's error; a restore that fails, or leaves the committed fingerprint
 * different, ends the whole call (the build may differ).
 */
async function runFallback(
  deps: ProbeDeps,
  variant: ProbeVariant,
  request: ProbeRequest,
  { reason, treeOnly }: PendingFallback,
): Promise<ProbeVariantResult> {
  const before = await committedFingerprint(deps);
  const snapshot = treeOnly ? await deps.snapshotTree() : await deps.snapshot();
  let restoreFailed = false;
  const restore = async (): Promise<void> => {
    try {
      await (treeOnly ? deps.restoreTree(snapshot) : deps.restore(snapshot));
      const diff = fingerprintDiff(before, await committedFingerprint(deps));
      if (diff !== null) {
        throw new Error(
          `restoring the build after a full-recalculation probe variant was not exact (${diff}); call reset_build`,
        );
      }
    } catch (error) {
      restoreFailed = true;
      throw error;
    }
  };
  try {
    const raw = await deps.probeThenRestore(
      () => deps.send<BridgeProbeResult & { ok: true }>({
        cmd: 'probeCommit',
        variant,
        stats: request.stats,
        useFullDPS: request.useFullDPS,
        connectivity: request.connectivity,
      }),
      restore,
    );
    const { ok: _ok, reason: _reason, treeOnly: _treeOnly, ...rest } = raw;
    return { ...(rest as ProbeVariantResult), stats: raw.stats ?? {}, fallback: true, fallbackReason: reason };
  } catch (error) {
    if (restoreFailed) throw error;
    return { ...failed(error), fallback: true, fallbackReason: reason };
  }
}

/** BuildSession.probe's body; the caller holds the session lock for all of it. */
export async function runProbe(deps: ProbeDeps, input: unknown): Promise<ProbeResponse> {
  const request = validateProbeRequest(input);
  const results: Array<ProbeVariantResult | undefined> = new Array(request.variants.length);
  /** Reported by the classify pass, for the calculator and the fallback variants alike. */
  const ignoredMods = new Map<number, string[]>();
  // What each variant sends to the engine (checked, item text normalized).
  const variants: ProbeVariant[] = request.variants.slice();
  const toEngine: number[] = [];
  for (let i = 0; i < request.variants.length; i++) {
    try {
      variants[i] = await checkVariant(deps, request.variants[i]);
      toEngine.push(i);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      results[i] = failed(error);
    }
  }

  // Classify first (validation only), so the fallback cap fails before any work.
  const fast: number[] = [];
  const treeSteps = new Map<number, number>();
  const fallbacks: PendingFallback[] = [];
  let base: Stats | undefined;
  let projectileDps: ProjectileDpsInfo | undefined;
  const baselineIgnoredMods = new Set<string>();
  for (const chunk of variantChunks(toEngine, variants)) {
    const res = await deps.send<{ ok: true } & Omit<ProbeResponse, 'results'> & { results: BridgeProbeResult[] }>({
      cmd: 'probe',
      classifyOnly: true,
      stats: request.stats,
      variants: chunk.map((i) => variants[i]),
    });
    base ??= res.base;
    projectileDps ??= res.projectileDps;
    for (const line of res.baselineIgnoredMods ?? []) baselineIgnoredMods.add(line);
    chunk.forEach((i, j) => {
      const raw = res.results?.[j] ?? {};
      if (raw.error !== undefined) results[i] = { stats: {}, error: raw.error, userError: raw.userError === true };
      else if (raw.fallback) fallbacks.push({ index: i, reason: raw.reason, treeOnly: raw.treeOnly === true });
      else fast.push(i);
      if (raw.treeSteps !== undefined) treeSteps.set(i, raw.treeSteps);
      if (Array.isArray(raw.ignoredMods) && raw.ignoredMods.length > 0) ignoredMods.set(i, raw.ignoredMods);
    });
  }
  // (A caller with a budget of its own gets the rest back as not measured.)
  if (request.maxFallbacks === undefined) checkFallbackCap(fallbacks.length);
  if (base === undefined) {
    // No variant reached the engine: a variant-less probe only reads the base.
    ({ base, projectileDps } = await deps.send<{ ok: true } & ProbeResponse>({ cmd: 'probe', stats: request.stats, variants: [] }));
  }

  for (const chunk of variantChunks(fast, variants, (i) => probeCost(treeSteps.get(i)))) {
    const res = await deps.send<{ ok: true; base: Stats; results: BridgeProbeResult[] }>({
      cmd: 'probe',
      stats: request.stats,
      useFullDPS: request.useFullDPS,
      connectivity: request.connectivity,
      variants: chunk.map((i) => variants[i]),
    });
    chunk.forEach((i, j) => {
      const raw = res.results?.[j] ?? {};
      if (raw.fallback) {
        // Seen only once the variant was applied or calculated (jewel limits, granted passives, charm slots).
        fallbacks.push({ index: i, reason: raw.reason, treeOnly: raw.treeOnly === true });
      } else if (raw.error !== undefined) {
        results[i] = { stats: {}, error: raw.error, userError: raw.userError === true };
      } else {
        results[i] = { ...(raw as ProbeVariantResult), stats: raw.stats ?? {} };
      }
    });
  }

  // The run pass can find fallbacks the classify pass did not: those beyond the
  // cap fail alone, the measured variants stay.
  const limit = Math.min(MAX_FALLBACK_VARIANTS, request.maxFallbacks ?? MAX_FALLBACK_VARIANTS);
  for (const [n, fallback] of fallbacks.entries()) {
    const reason = fallback.reason ?? 'the calculator cannot reproduce it';
    results[fallback.index] = n < limit
      ? await runFallback(deps, variants[fallback.index], request, fallback)
      : { ...failed(new UserError(`not measured: needs a full recalculation (${reason}); at most ${limit} are allowed per call`)), notMeasured: reason };
  }

  for (const [i, lines] of ignoredMods) {
    const result = results[i];
    if (result && result.error === undefined) result.ignoredMods = lines;
  }
  return {
    base,
    results: results.map((r) => r ?? { stats: {}, error: 'variant was not run' }),
    ...(baselineIgnoredMods.size > 0 ? { baselineIgnoredMods: [...baselineIgnoredMods] } : {}),
    ...(projectileDps ? { projectileDps } : {}),
  };
}
