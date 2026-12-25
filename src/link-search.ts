// find_optimal_links on the read-only probe engine (src/probe.ts, lua/probe.lua).
//
// The group searched is the one holding the active skill: the main group when
// the skill is there, else the first other enabled group with it that is not
// granted by an item or the tree (every evaluation then makes the skill the main
// one, so DPS and baseline are its own, not the build's main skill's), else the
// main group, with a `note` that the baseline is another skill's.
//
// Every evaluation is one probe variant that rebuilds that group
// as [active skill, locked supports..., candidate supports...], each gem at
// its natural maximum level capped at 20 (20 for most; 3 for Empower and the
// like) and quality 20 (a `clear` op, then `add` ops: what
// replaceSocketGroup does), evaluated through PoB's own calculator in ~3-5 ms.
// The search:
//   1. every eligible support is scored on its own, in one call. Eligible:
//      every support PoB's own compatibility check lets support the active
//      skill once the locked supports have added their skill types (`probe`
//      with `supportsFor`, lua/probe.lua), minus the locked ones and Awakened
//      gems;
//   2. the `topN` best singles form the pool. When every combination of the
//      free slots from the pool fits EXHAUSTIVE_BUDGET it is searched
//      exhaustively; otherwise the best K singles are (K as large as the
//      budget allows), and then the best combination found is improved by
//      pairwise swaps (each member against each other pool support) until no
//      swap improves it or MAX_COMBINATIONS are evaluated.
// Only CombinedDPS is ranked, so the best combination is evaluated once more for
// what else it changes (`statChanges`, `warnings`; src/link-tradeoffs.ts).
// The build never changes; nothing is pushed to the undo stack or the journal.
// Callers hold the session lock.
//
// Path of Exile 2 (`game: 'poe2'`, src/poe2-skills.ts): "links" are the support
// gems socketed in the skill gem. Supports go in at their one level and quality
// 0. The active skill gem of the main group is kept as it is (every other gem
// removed, then the supports added after it), so its level, quality, stat sets
// and corruption stay and the evaluated group and the baseline agree; when
// removing the other gems and adding the supports would take more gem changes
// than the probe takes in one variant, the group is rebuilt (clear, add) with
// the active gem at its level, quality and stat set, its corruption left out,
// and the result says so in `note`; a disabled one is added again, enabled,
// at its level, quality and stat set (corruption left out), with a `note`;
// without it in the main group it is added at its natural maximum capped at
// 20, quality 0, stat set 1. Path of Building applies one support of a family per
// group, so locked supports must not share a family, pool supports sharing a
// family with a locked one are left out, the pool keeps the best single of
// each family, and no combination holds two of one. After the combination
// search, each member of the best combination is also tried as the other
// members of its family (the FAMILY_ALTERNATES best singles of it, e.g.
// another tier), alternating with the pool swaps until neither improves it or
// MAX_COMBINATIONS are evaluated. A meta gem is refused as the active skill.
// Lineage supports the best group shares with another socket group are flagged
// (`lineageConflict`: Path of Building allows one of each across the build).

import type { GemDataInfo, SkillGroupInfo } from './build-session.js';
import type { Game } from './game.js';
import { isMuchSlower, slowWarning, statChanges, TRADEOFF_STATS, type StatChange } from './link-tradeoffs.js';
import type { Stats } from './lua-bridge.js';
import { sharesFamily } from './poe2-skills.js';
import { MAX_PROBE_VARIANTS, type ProbeGemChange, type ProbeRequest, type ProbeResponse, type ProbeVariant } from './probe.js';
import { toNumber } from './stat-values.js';
import { UserError } from './validation.js';

/** Default pool of best single supports the combination search draws from. */
export const DEFAULT_LINK_POOL = 25;
/** At most this many combinations are searched exhaustively (~4.5 ms each on a typical build). */
export const EXHAUSTIVE_BUDGET = 330;
/** At most this many combinations are evaluated in all (exhaustive part plus swap rounds). */
export const MAX_COMBINATIONS = 550;
/** Gems are added at their natural maximum level, at most this. */
const MAX_GEM_LEVEL = 20;
const GEM_QUALITY = 20;
/** PoE2: other members of a family each best-combination member is tried as (best singles first). */
export const FAMILY_ALTERNATES = 3;
/** The probe takes at most this many gem changes per variant (lua/probe.lua MAX_GEM_CHANGES). */
const MAX_GEM_CHANGES = 20;
const STAT = 'CombinedDPS';
const SEARCH_STATS = [STAT, 'Speed'];

export interface LinkSearchDeps {
  send<T>(command: object): Promise<T>;
  probe(request: ProbeRequest): Promise<ProbeResponse>;
}

export interface LinkSearchOptions {
  activeSkill: string;
  /** Support gem slots (the link count minus the active skill). */
  supportSlots: number;
  /** Supports that must be part of every combination. */
  constraints: string[];
  /** Pool of best single supports for the combination search (default DEFAULT_LINK_POOL). */
  topN?: number;
  /** Best combinations listed in topAlternatives (default 5). */
  topAlternatives?: number;
  /** The engine's game (default poe1); PoE2 applies the rules in the header. */
  game?: Game;
}

export interface OptimalLinksResult {
  activeSkill: string;
  lockedSupports: string[];
  bestCombination: string[];
  /** CombinedDPS of the active skill with its group (`mainGroup`) set to the active skill, the locked supports and bestCombination. */
  bestDPS: number;
  /** CombinedDPS of the active skill as the build has it; of the current main skill (`note` says so) when the build does not have it enabled. */
  baselineDPS: number;
  /** bestDPS - baselineDPS. */
  dpsDelta: number;
  /** The socket group the combinations replace (1-based; the active skill's group, else the main one) and its gems now. */
  mainGroup: { index: number; gems: string[] };
  /** That group as evaluated for bestDPS: the active skill, the locked supports, bestCombination, with levels. */
  bestGroup: Array<{ name: string; level: number; quality: number; statSet?: number; corruptLevel?: number }>;
  /** The group searched is not the main one, the baseline is another skill's, or (PoE2) the group was rebuilt instead of keeping its active gem as it is (see the header). */
  note?: string;
  /** What bestGroup changes besides DPS: the stats that differ from `statChangesFrom`. */
  statChanges: Record<string, StatChange>;
  statChangesFrom: string;
  /** Downsides the DPS ranking hides (the skill used far less often). */
  warnings?: string[];
  /** With that warning: the best evaluated combination that keeps more than half the uses per second. */
  fasterAlternative?: { combo: string[]; dps: number; speed?: number };
  /** PoE2: lineage supports of bestGroup also socketed in another enabled group (Path of Building allows one of each). */
  lineageConflict?: Array<{ name: string; groups: number[] }>;
  /** The pool: the best single supports (active skill + locked supports + that one), best first. */
  singleSupportDPS: Array<{ name: string; dps: number }>;
  /** `speed`: uses per second. */
  topAlternatives: Array<{ combo: string[]; dps: number; speed?: number }>;
  search: {
    /** "exhaustive": every combination of the pool; "exhaustive+swap": every combination of the best `exhaustiveOver` singles, then pairwise swaps with the rest of the pool. */
    method: 'exhaustive' | 'exhaustive+swap';
    supportsEvaluated: number;
    poolSize: number;
    exhaustiveOver: number;
    combinationsEvaluated: number;
    /** PoE2: combinations evaluated with a member replaced by another member of its family. */
    familySwapsEvaluated?: number;
    /** Supports the engine refused, or whose compatibility check failed (each with its error); they are left out of the search. */
    skipped?: Array<{ name: string; error: string }>;
  };
}

/** n choose k, as a float (only compared against small budgets). */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
}

/** Every k-subset of [0, n) in lexicographic order. */
function* combinations(n: number, k: number): Generator<number[]> {
  const idx = Array.from({ length: k }, (_, i) => i);
  if (k > n) return;
  while (true) {
    yield [...idx];
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i--;
    if (i < 0) return;
    idx[i]++;
    for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1] + 1;
  }
}

async function gemByName(deps: LinkSearchDeps, name: string, what: string): Promise<GemDataInfo> {
  try {
    const res = await deps.send<{ gem: GemDataInfo }>({ cmd: 'getGemByName', name });
    if (!res.gem) throw new UserError(`${what} not found: "${name}"`);
    return res.gem;
  } catch (error) {
    if (error instanceof UserError) throw new UserError(`${what} "${name}": ${error.message}`);
    throw error;
  }
}

export async function findOptimalLinks(deps: LinkSearchDeps, opts: LinkSearchOptions): Promise<OptimalLinksResult> {
  if (opts.supportSlots < 0) throw new UserError('availableSlots must be >= 1');
  const poe2 = opts.game === 'poe2';
  const active = await gemByName(deps, opts.activeSkill, 'Active skill');
  if (active.isSupport) throw new UserError(`"${opts.activeSkill}" is a support gem, not an active skill`);
  if (poe2 && active.isMeta) {
    throw new UserError(
      `"${active.name}" is a meta gem: the skills socketed in it are not supported through it the way a skill gem's supports are; name the skill gem whose supports to choose`,
    );
  }
  const levelOf = new Map<string, number>([[active.name, Math.min(MAX_GEM_LEVEL, active.naturalMaxLevel ?? MAX_GEM_LEVEL)]]);
  const lockedGems: GemDataInfo[] = [];
  const locked: string[] = [];
  for (const name of opts.constraints) {
    const gem = await gemByName(deps, name, 'Locked support');
    if (gem.name === active.name) throw new UserError(`Locked support "${name}" is the active skill itself`);
    if (!gem.isSupport) throw new UserError(`Locked support "${name}" (${gem.name}) is an active skill gem, not a support`);
    if (locked.includes(gem.name)) throw new UserError(`Locked support "${name}" (${gem.name}) is listed more than once`);
    const mate = poe2 ? lockedGems.find((other) => sharesFamily(other, gem)) : undefined;
    if (mate) {
      throw new UserError(
        `Locked supports "${mate.name}" and "${gem.name}" are of the same support family: Path of Building applies only one of them in a group`,
      );
    }
    locked.push(gem.name);
    lockedGems.push(gem);
    levelOf.set(gem.name, Math.min(MAX_GEM_LEVEL, gem.naturalMaxLevel ?? MAX_GEM_LEVEL));
  }

  const groups = (await deps.send<{ groups: SkillGroupInfo[] }>({ cmd: 'getSocketGroups' })).groups ?? [];
  let mainIndex = groups.findIndex((g) => g.isMainGroup);
  if (mainIndex < 0) mainIndex = 0;
  const buildMainIndex = mainIndex;
  const holds = (g: SkillGroupInfo | undefined): boolean => g?.gems.some((gem) => gem.enabled && gem.name === active.name) ?? false;
  if (!holds(groups[mainIndex])) {
    const own = groups.findIndex((g) => g.enabled && !g.source && holds(g));
    if (own >= 0) mainIndex = own;
  }
  const main = groups[mainIndex];
  if (!main) throw new UserError('The build has no skill groups');
  if (main.source) {
    throw new UserError(`The main skill group (${mainIndex + 1}) is granted by an item or the passive tree; its gems cannot be replaced`);
  }
  const group = mainIndex + 1;

  // The active skill among those PoB makes from the group (`mainSkill.activeSkill` counts them): `now` in the
  // group as it is, `then` once its other gems are gone (a gem can grant several; the selected one is kept).
  const inGroup = main.gems.find((g) => g.enabled && g.name === active.name);
  let now: { group: number; activeSkill: number } | undefined;
  let then: { group: number; activeSkill: number } | undefined;
  let isBuildMain = false;
  if (inGroup) {
    const listedSkills = (await deps.send<{ gems: unknown }>({ cmd: 'getGroupActiveSkills', group })).gems;
    const skills = (Array.isArray(listedSkills) ? listedSkills : []) as number[];
    const selected = Math.min(main.mainActiveSkill ?? 1, skills.length) - 1;
    const isSelected = skills[selected] === inGroup.index;
    const first = skills.indexOf(inGroup.index);
    if (first >= 0) {
      now = { group, activeSkill: (isSelected ? selected : first) + 1 };
      then = { group, activeSkill: now.activeSkill - first };
      isBuildMain = isSelected && mainIndex === buildMainIndex;
    }
  }

  // PoE2: the active skill gem of the group, kept as it is (see the header); a disabled one (`source`)
  // lends its level, quality and stat set to the gem added in its place.
  const source = poe2 ? (main.gems.find((g) => !g.isSupport && g.enabled && g.name === active.name) ?? main.gems.find((g) => !g.isSupport && g.name === active.name)) : undefined;
  const current = source?.enabled ? source : undefined;
  const removals: ProbeGemChange[] = current
    ? main.gems.filter((g) => g.index !== current.index).map((g) => g.index).sort((a, b) => b - a).map((index) => ({ op: 'remove', group, index }))
    : [];
  // supportSlots counts the locked supports: the adds are at most supportSlots.
  const keep = current !== undefined && removals.length + opts.supportSlots <= MAX_GEM_CHANGES ? current : undefined;
  if (source?.level !== undefined) levelOf.set(active.name, source.level);
  const corruptionLost = (g: { corruptLevel?: number }): string =>
    g.corruptLevel ? ` but not its corruption level (${g.corruptLevel > 0 ? '+' : ''}${g.corruptLevel}), so the numbers can differ from the group as it is` : '';
  const groupName = mainIndex === buildMainIndex ? 'main group' : `group ${group}`;
  let rebuiltNote: string | undefined;
  if (current !== undefined && keep === undefined) {
    rebuiltNote = `The ${groupName} has ${main.gems.length} gems, more than one evaluation can remove, so it was rebuilt: ${active.name} keeps its level, quality and stat set${corruptionLost(current)}`;
  } else if (source !== undefined && current === undefined) {
    rebuiltNote = `${active.name} is disabled in the main group, so it was evaluated enabled: the group was rebuilt with ${active.name} at its level, quality and stat set${corruptionLost(source)}; the baseline is the build as it is (the gem disabled)`;
  }
  let baselineNote: string | undefined;
  if (now && !isBuildMain) {
    baselineNote = `${active.name} is not the build's main skill: it was evaluated as the main skill in its own group (${group}), so bestDPS and baselineDPS are its own DPS`;
  } else if (!now && source === undefined) {
    baselineNote = `${active.name} is not an enabled skill of a group whose gems can be replaced, so it was evaluated in place of the main group (${group}); baselineDPS is the build's current main skill's DPS, not ${active.name}'s`;
  }
  const notes = [baselineNote, rebuiltNote].filter((n) => n !== undefined);
  const noteField = notes.length > 0 ? { note: notes.join('. ') } : {};
  const gemSpec = (name: string): { name: string; level: number; quality: number; statSet?: number; corruptLevel?: number } => {
    const level = levelOf.get(name) ?? MAX_GEM_LEVEL;
    if (!poe2) return { name, level, quality: GEM_QUALITY };
    if (name !== active.name || !source) return { name, level, quality: 0 };
    return {
      name,
      level,
      quality: source.quality ?? 0,
      ...(source.statSet !== undefined ? { statSet: source.statSet } : {}),
      ...(keep?.corruptLevel !== undefined ? { corruptLevel: keep.corruptLevel } : {}),
    };
  };
  const addOf = (name: string): ProbeGemChange => {
    const { corruptLevel: _corruptLevel, ...spec } = gemSpec(name);
    return { op: 'add', group, ...spec };
  };

  /** The group with the active skill and exactly `supports`. */
  const groupVariant = (supports: string[]): ProbeVariant => ({
    gems: keep ? [...removals, ...supports.map(addOf)] : [{ op: 'clear', group }, ...[active.name, ...supports].map(addOf)],
    ...(then ? { mainSkill: then } : {}),
  });
  const variant = (supports: string[]): ProbeVariant => groupVariant([...locked, ...supports]);

  /** Speed per evaluated combination (its key), for topAlternatives. */
  const speeds = new Map<string, number>();
  const speedKey = (combo: string[]): string => [...combo].sort().join('|');
  /** DPS per combination (null: refused as input); internal errors fail the search. */
  async function evaluate(combos: string[][]): Promise<Array<{ dps: number | null; error?: string }>> {
    const out: Array<{ dps: number | null; error?: string }> = [];
    for (let i = 0; i < combos.length; i += MAX_PROBE_VARIANTS) {
      const chunk = combos.slice(i, i + MAX_PROBE_VARIANTS);
      const res = await deps.probe({ stats: SEARCH_STATS, variants: chunk.map(variant) });
      res.results.forEach((r, j) => {
        if (r.error === undefined) {
          out.push({ dps: toNumber(r.stats[STAT]) });
          if (typeof r.stats.Speed === 'number') speeds.set(speedKey(chunk[j]), r.stats.Speed);
        }
        else if (r.userError) out.push({ dps: null, error: r.error });
        else throw new Error(`find_optimal_links: evaluating [${chunk[j].join(', ')}] failed: ${r.error}`);
      });
    }
    return out;
  }

  /** The stats of a few variants the search needs in full; a refusal here is an internal error (they were accepted before). */
  async function measure(variants: ProbeVariant[]): Promise<{ base: Stats; stats: Stats[] }> {
    const res = await deps.probe({ stats: TRADEOFF_STATS, variants });
    const failed = res.results.find((r) => r.error !== undefined);
    if (failed) throw new Error(`find_optimal_links: measuring ${active.name} failed: ${failed.error}`);
    return { base: res.base, stats: res.results.map((r) => r.stats) };
  }
  /** The baseline and what the best combination changes besides DPS. */
  async function compareBest(
    combo: string[],
  ): Promise<{ before: Stats } & Pick<OptimalLinksResult, 'baselineDPS' | 'statChanges' | 'statChangesFrom' | 'warnings'>> {
    const names = [...locked, ...combo];
    // Skill stats only compare with the same skill: the group as it is, else the skill without the searched supports.
    const reference: ProbeVariant[] = isBuildMain ? [] : [now ? { mainSkill: now } : variant([])];
    const measured = await measure([variant(combo), ...reference]);
    const best = measured.stats[0];
    const before = isBuildMain ? measured.base : measured.stats[1];
    const statChangesFrom = now ? 'the current group' : `${active.name} with ${locked.length > 0 ? 'only the locked supports' : 'no supports'}`;
    const warnings: string[] = [];
    if (isMuchSlower(before, best)) {
      const without = (await measure(names.map((name) => groupVariant(names.filter((n) => n !== name))))).stats;
      warnings.push(slowWarning(active.name, statChangesFrom, before, best, names.map((name, i) => ({ name, stats: without[i] }))));
    }
    return {
      before,
      baselineDPS: toNumber((now ? before : measured.base)[STAT]),
      statChanges: statChanges(before, best),
      statChangesFrom,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const currentGems = main.gems.map((g) => g.name);
  const base = {
    activeSkill: opts.activeSkill,
    lockedSupports: opts.constraints,
    mainGroup: { index: group, gems: currentGems },
  };
  const speedOf = (combo: string[]): { speed?: number } => {
    const speed = speeds.get(speedKey(combo));
    return speed === undefined ? {} : { speed: Math.round(speed * 100) / 100 };
  };
  const freeSlots = Math.max(0, opts.supportSlots - locked.length);
  /** Supports by name with their families and lineage flag (PoE2). */
  const supportInfo = new Map<string, { familyIds?: string[]; isLineage?: boolean }>();
  for (const gem of lockedGems) supportInfo.set(gem.name, gem);
  const lineageConflicts = (names: string[]): { lineageConflict?: OptimalLinksResult['lineageConflict'] } => {
    if (!poe2) return {};
    const out: NonNullable<OptimalLinksResult['lineageConflict']> = [];
    for (const name of names) {
      if (!supportInfo.get(name)?.isLineage) continue;
      const elsewhere = groups
        .filter((g, i) => i !== mainIndex && g.enabled && g.gems.some((gem) => gem.enabled && gem.name === name))
        .map((g) => g.index);
      if (elsewhere.length > 0) out.push({ name, groups: elsewhere });
    }
    return out.length > 0 ? { lineageConflict: out } : {};
  };
  if (freeSlots === 0) {
    const [r] = await evaluate([[]]);
    if (r.dps === null) throw new UserError(r.error ?? 'the combination was refused');
    const { baselineDPS, before: _before, ...tradeoffs } = await compareBest([]);
    return {
      ...base,
      bestCombination: [],
      bestDPS: r.dps,
      baselineDPS,
      dpsDelta: r.dps - baselineDPS,
      ...tradeoffs,
      bestGroup: [active.name, ...locked].map(gemSpec),
      ...lineageConflicts(locked),
      singleSupportDPS: [],
      topAlternatives: [{ combo: [], dps: r.dps, ...speedOf([]) }],
      ...noteField,
      search: { method: 'exhaustive', supportsEvaluated: 0, poolSize: 0, exhaustiveOver: 0, combinationsEvaluated: 1 },
    };
  }

  // 1. Every eligible support on its own.
  const listed = await deps.send<{ supports: unknown; errors: unknown }>({
    cmd: 'probe',
    supportsFor: { active: active.name, locked },
  });
  // The engine's JSON encoder writes an empty list as {}.
  const supports = (Array.isArray(listed.supports) ? listed.supports : []) as Array<{
    name: string;
    naturalMaxLevel?: number;
    isAwakened: boolean;
    familyIds?: string[];
    isLineage?: boolean;
  }>;
  const lockedSet = new Set(locked);
  const eligible: string[] = [];
  for (const s of supports) {
    if (s.isAwakened || lockedSet.has(s.name) || s.name === active.name) continue;
    const familyIds = Array.isArray(s.familyIds) ? s.familyIds : undefined;
    // PoE2: a support of a locked support's family would replace it (or be replaced).
    if (poe2 && lockedGems.some((gem) => sharesFamily(gem, { familyIds }))) continue;
    eligible.push(s.name);
    supportInfo.set(s.name, { familyIds, isLineage: s.isLineage === true });
    levelOf.set(s.name, Math.min(MAX_GEM_LEVEL, s.naturalMaxLevel ?? MAX_GEM_LEVEL));
  }
  const singleRes = await evaluate(eligible.map((name) => [name]));
  const skipped: Array<{ name: string; error: string }> = [];
  for (const e of (Array.isArray(listed.errors) ? listed.errors : []) as Array<{ name: string; error: string }>) {
    skipped.push({ name: e.name, error: `PoB's support check failed: ${e.error}` });
  }
  const singles: Array<{ name: string; dps: number }> = [];
  eligible.forEach((name, i) => {
    const r = singleRes[i];
    if (r.dps === null) skipped.push({ name, error: r.error ?? 'refused' });
    else singles.push({ name, dps: r.dps });
  });
  singles.sort((a, b) => b.dps - a.dps || a.name.localeCompare(b.name));
  if (singles.length === 0) throw new UserError(`No support gem could be evaluated with "${active.name}"`);

  // 2. Combinations of the pool (PoE2: the best single of each support family).
  const ranked = poe2
    ? singles.filter((s, i) => !singles.slice(0, i).some((better) => sharesFamily(supportInfo.get(better.name) ?? {}, supportInfo.get(s.name) ?? {})))
    : singles;
  const pool = ranked.slice(0, Math.max(opts.topN ?? DEFAULT_LINK_POOL, freeSlots)).map((s) => s.name);
  const k = Math.min(freeSlots, pool.length);
  let exhaustiveOver = pool.length;
  while (exhaustiveOver > k && choose(exhaustiveOver, k) > EXHAUSTIVE_BUDGET) exhaustiveOver--;

  // Every single by rank (family alternates outside the pool too).
  const rank = new Map(singles.map((s, i) => [s.name, i]));
  /** PoE2: two members of one family (Path of Building would apply only one). */
  const clashes = (combo: string[]): boolean =>
    poe2 && combo.some((a, i) => combo.slice(i + 1).some((b) => sharesFamily(supportInfo.get(a) ?? {}, supportInfo.get(b) ?? {})));
  /** PoE2: the best singles of `name`'s family other than it. */
  const alternatesOf = (name: string): string[] =>
    singles
      .filter((s) => s.name !== name && sharesFamily(supportInfo.get(name) ?? {}, supportInfo.get(s.name) ?? {}))
      .slice(0, FAMILY_ALTERNATES)
      .map((s) => s.name);
  const keyOf = (combo: string[]): string => [...combo].sort((a, b) => rank.get(a)! - rank.get(b)!).join('|');
  const seen = new Map<string, number>();
  let best: { combo: string[]; dps: number } | null = null;
  let evaluated = 0;
  async function run(combos: string[][]): Promise<boolean> {
    const fresh = combos.filter((c) => !seen.has(keyOf(c)));
    if (fresh.length === 0) return false;
    const res = await evaluate(fresh);
    evaluated += fresh.length;
    let improved = false;
    fresh.forEach((combo, i) => {
      const dps = res[i].dps;
      if (dps === null) {
        seen.set(keyOf(combo), -Infinity);
        return;
      }
      seen.set(keyOf(combo), dps);
      if (best === null || dps > best.dps) {
        best = { combo: [...combo].sort((a, b) => rank.get(a)! - rank.get(b)!), dps };
        improved = true;
      }
    });
    return improved;
  }

  const core: string[][] = [];
  for (const idx of combinations(exhaustiveOver, k)) core.push(idx.map((i) => pool[i]));
  await run(core);
  const method: OptimalLinksResult['search']['method'] = exhaustiveOver < pool.length ? 'exhaustive+swap' : 'exhaustive';
  /** Each member of the best combination replaced by each of `candidatesFor(member)` (no family clash, not seen). */
  const swapsOf = (candidatesFor: (member: string) => string[]): string[][] => {
    const combo0: string[] = (best as unknown as { combo: string[] }).combo;
    const swaps: string[][] = [];
    for (let slot = 0; slot < combo0.length; slot++) {
      for (const candidate of candidatesFor(combo0[slot])) {
        if (combo0.includes(candidate)) continue;
        const combo = [...combo0];
        combo[slot] = candidate;
        if (!seen.has(keyOf(combo)) && !clashes(combo)) swaps.push(combo);
      }
    }
    return swaps;
  };
  let familySwapsEvaluated = 0;
  // Pairwise swaps with the rest of the pool ("exhaustive+swap") and, on PoE2, with the members' family
  // alternates, until neither improves the best combination.
  while (best !== null && evaluated < MAX_COMBINATIONS) {
    let improved = false;
    if (method === 'exhaustive+swap') improved = await run(swapsOf(() => pool).slice(0, MAX_COMBINATIONS - evaluated));
    if (poe2 && best !== null && evaluated < MAX_COMBINATIONS) {
      const before = evaluated;
      if (await run(swapsOf(alternatesOf).slice(0, MAX_COMBINATIONS - evaluated))) improved = true;
      familySwapsEvaluated += evaluated - before;
    }
    if (!improved) break;
  }
  if (best === null) throw new UserError(`No combination of supports could be evaluated with "${active.name}"`);
  const winner = best as { combo: string[]; dps: number };

  const topAlternatives = [...seen.entries()]
    .filter(([, dps]) => dps !== -Infinity)
    .sort((a, b) => b[1] - a[1])
    .slice(0, opts.topAlternatives ?? 5)
    .map(([key, dps]) => ({ combo: key.split('|'), dps, ...speedOf(key.split('|')) }));
  const { baselineDPS, before, ...tradeoffs } = await compareBest(winner.combo);
  const faster = tradeoffs.warnings
    ? [...seen.entries()]
        .filter(([key, dps]) => dps !== -Infinity && !isMuchSlower(before, { Speed: speeds.get(speedKey(key.split('|'))) ?? 0 }))
        .sort((a, b) => b[1] - a[1])[0]
    : undefined;

  return {
    ...base,
    bestCombination: winner.combo,
    bestDPS: winner.dps,
    baselineDPS,
    dpsDelta: winner.dps - baselineDPS,
    ...tradeoffs,
    ...(faster ? { fasterAlternative: { combo: faster[0].split('|'), dps: faster[1], ...speedOf(faster[0].split('|')) } } : {}),
    bestGroup: [active.name, ...locked, ...winner.combo].map(gemSpec),
    ...lineageConflicts([...locked, ...winner.combo]),
    singleSupportDPS: ranked.slice(0, pool.length),
    topAlternatives,
    ...noteField,
    search: {
      method,
      supportsEvaluated: eligible.length,
      poolSize: pool.length,
      exhaustiveOver,
      combinationsEvaluated: evaluated,
      ...(poe2 ? { familySwapsEvaluated } : {}),
      ...(skipped.length > 0 ? { skipped } : {}),
    },
  };
}
