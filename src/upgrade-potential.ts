/**
 * suggest_upgrades: what a realistic new item would add in each slot, the number its slots are ranked by.
 *
 * Per slot the bridge (`benchmarkSlots`, itemData.benchmark* in lua/bridge.lua) makes a blank rare on the present
 * item's base and lists the mods it can roll, one realistic tier each. The mods are weighed on that blank in the slot
 * (the probe's `itemMode` "weigh": always PoB's calculator, a few ms each, local mods included), the best ones are
 * picked one after the other with the trade searches' default stat weights, and the finished item's text is measured
 * as evaluate_changes would measure it: only that number is reported as a gain. Nothing is applied or recorded.
 */
import { roundStat } from './evaluate-changes.js';
import { EngineCommandError, type Stats } from './lua-bridge.js';
import { PROBE_CHUNK, withoutNulls, type ProbeResponse, type ProbeVariantResult } from './probe.js';
import { ATTRIBUTE_STATS, unmetAttributes, type SlotSearchDeps } from './slot-search.js';
import { DEFAULT_STAT_WEIGHTS } from './trade-search-schema.js';
import { UserError } from './validation.js';

/** Full recalculations (~0.3-1.2 s each: PoE2 weapons, items with a skill, radius jewels) per call for finished benchmarks. */
export const MAX_BENCHMARK_FALLBACKS = 12;
/**
 * No further slot is started after this long; the others say so. The slots started by then are finished: picking and the
 * calculator's measurements take less than the start did, and full recalculations (gear first) stop at twice the budget.
 */
export const BENCHMARK_BUDGET_MS = 20_000;
/** Mods tried together where few can matter (jewels list up to 160); a group that changes something is halved until each is known. */
const GROUP = 8;
/** From this many mods on, a base's mods are tried in groups. */
const GROUP_FROM = 50;
/** Mods tried per pass, for prefixes and for suffixes, in place of the weakest one picked; and the most passes. */
const SWAPS = 3;
const MAX_PASSES = 6;
/** Damage mods multiply: beside the others a mod is worth up to about this many times what it is alone. */
const GROWTH = 2;
/** Smaller worths (in % of the build's DPS) are rounding. */
const EPSILON = 1e-7;
/** Why `benchmark.mods` come without their own worths (see `row`). */
const NO_WORTHS = 'what each mod is worth is left out: the finished item measures differently from the estimate its mods were picked with';

const FULL_DPS = 'FullDPS';
/** What PoB's trade scores sum in place of Full DPS when no skill counts towards it (a minion's too). */
const MAIN_SKILL_DPS = ['TotalDPS', 'TotalDotDPS', 'CombinedDPS'].flatMap((s) => [s, `Minion:${s}`]);
const SCORE_STATS = ['TotalEHP', ...MAIN_SKILL_DPS];
const RESISTS = ['Fire', 'Cold', 'Lightning'] as const;
const RESERVED = ['Mana', 'Spirit'] as const;
/** A benchmark mod's own worth, by the stat each percentage is of. */
const WORTHS = { dpsPct: 'CombinedDPS', ehpPct: 'TotalEHP', fullDpsPct: FULL_DPS, minionDpsPct: 'Minion:CombinedDPS' } as const;
const RESULT_STATS = [
  ...SCORE_STATS, ...ATTRIBUTE_STATS, ...RESISTS.map((r) => `Missing${r}Resist`), ...RESERVED.map((r) => `${r}Unreserved`),
];

export interface UpgradeGain {
  /** DPS % + half of TotalEHP % (the trade searches' default weights): what the slots are ranked by. */
  score: number;
  /** Change of CombinedDPS / TotalEHP, as the contributions; percentages of the build's present values. */
  dps: number;
  dpsPct?: number;
  ehp: number;
  ehpPct?: number;
  /** Builds with skills in Full DPS (the score then uses it instead of CombinedDPS). */
  fullDps?: number;
  fullDpsPct?: number;
  /** Builds whose main skill is a minion's: its CombinedDPS. */
  minionDps?: number;
  minionDpsPct?: number;
}

export interface BenchmarkMod {
  mod: string;
  type: 'Prefix' | 'Suffix';
  /** "3/8": tier 3 of 8, 1 the best. */
  tier: string;
  /** Its own worth on the finished item: what the build loses without it, in % (zero ones left out; all left out where the benchmark's `note` says so). */
  dpsPct?: number;
  ehpPct?: number;
  fullDpsPct?: number;
  minionDpsPct?: number;
}

export interface UpgradeBenchmark {
  base: string;
  /** The base was chosen for the build: the slot is empty, or its item's base rolls no affixes. */
  baseChosen?: true;
  mods?: BenchmarkMod[];
  /** Instead of mods: an earlier row whose benchmark has the same base and mods, with the same worths. */
  sameModsAs?: string;
  /** Other slots the benchmark empties (part of the gain). */
  empties?: string[];
  warnings?: string[];
  /** Why the mods come without their own worths. */
  note?: string;
  /** For compare_items / evaluate_changes: only when one slot is asked for. */
  itemText?: string;
}

export type SlotPotential = { gain: UpgradeGain; benchmark: UpgradeBenchmark } | { note: string };

export interface PotentialDeps extends SlotSearchDeps {
  /** Whether the engine still runs (a failure that ended it fails the call). */
  running(): boolean;
}

/** Tests: smaller bounds and the clock they are measured with. Not tool arguments. */
export interface PotentialLimits {
  maxFallbacks?: number;
  timeBudgetMs?: number;
  clock?: () => number;
}

export interface PotentialResult {
  /** What the gains mean (tier rule, roll, item level). */
  rule: string;
  slots: Map<string, SlotPotential>;
}

interface PlannedMod {
  id: string;
  type: 'Prefix' | 'Suffix';
  group?: string;
  tier: number;
  tiers: number;
  text: string;
}

interface SlotPlan {
  slot: string;
  /** Why the slot gets no benchmark. */
  none?: string;
  /** Bases to choose from first (an empty slot). */
  bases?: string[];
  base?: string;
  chosen?: boolean;
  prefixLimit?: number;
  suffixLimit?: number;
  mods?: PlannedMod[] | Record<string, never>;
}

/** An item entry of a "weigh" variant (itemData.benchmarkItem). */
type Crafted = { affixes: string[]; group?: true } | { base: string };

interface Weighed {
  stats: Stats;
  score: number;
}

interface Candidate {
  mod: PlannedMod;
  worth: number;
}

/** A slot with its base and the mods worth something there. */
interface Ready {
  plan: SlotPlan;
  pool: Candidate[];
}

interface Picked {
  plan: SlotPlan;
  picked: PlannedMod[];
  /** The build with the item, and without each of its mods. */
  full: Weighed;
  without: Array<Weighed | undefined>;
}

interface Finished {
  plan: SlotPlan;
  mods: BenchmarkMod[];
  /** The build with these mods as they were weighed. */
  weighed: Stats;
  text: string;
  req?: Partial<Record<string, number>>;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const pct = (change: number, of: number): number | undefined => (of > 0 ? Math.round((change * 10_000) / of) / 100 : undefined);
/** A mod's text without its numbers, to know the same mod on another item kind. */
const template = (text: string): string => text.replace(/\d+(\.\d+)?/g, '#').toLowerCase();
const modsOf = (plan: SlotPlan): PlannedMod[] => (Array.isArray(plan.mods) ? plan.mods : []);

export async function upgradePotential(
  deps: PotentialDeps,
  slots: string[],
  opts: { itemText?: boolean } = {},
  limits: PotentialLimits = {},
): Promise<PotentialResult> {
  return new Potential(deps, limits).run(slots, opts.itemText === true);
}

class Potential {
  private readonly out = new Map<string, SlotPotential>();
  private readonly clock: () => number;
  private readonly budget: number;
  private readonly deadline: number;
  private stats: string[] = SCORE_STATS;
  private useFullDPS = false;
  private base: Stats = {};
  private itemLevel = 0;
  /** Slots being picked side by side, and what they wait for (see weigh). */
  private active = 1;
  private waiting: Array<{ variants: object[]; done: (weighed: Array<Weighed | undefined>) => void; failed: (error: unknown) => void }> = [];
  /**
   * Mod templates by whether they did anything in a slot weighed before. It only decides which mods are tried together:
   * every slot weighs all of its own, as a mod can do nothing in one ring's place and much in the other's.
   */
  private readonly seen = new Map<string, boolean>();

  constructor(private readonly deps: PotentialDeps, private readonly limits: PotentialLimits) {
    this.clock = limits.clock ?? (() => performance.now());
    this.budget = limits.timeBudgetMs ?? BENCHMARK_BUDGET_MS;
    this.deadline = this.clock() + this.budget;
  }

  async run(slots: string[], itemText: boolean): Promise<PotentialResult> {
    if (slots.length > 0) await this.attempt(slots, () => this.measureAll(slots, itemText));
    const rule =
      'gain = replacing the present item by a benchmark: a new rare on the same base (quality, sockets, runes and anoint kept) with the ' +
      '3 prefixes and 3 suffixes (jewels 2 and 2) that help this build most in that slot, each of the third-best tier that item level ' +
      `${this.itemLevel || 82} and the character's level allow, at the middle roll. Slots are ranked by gain.score = DPS % + half of the ` +
      'TotalEHP % (the default weights of the trade searches); priority is that score rounded, 0 when the present item is as good or better.';
    return { rule, slots: this.out };
  }

  private async measureAll(slots: string[], itemText: boolean): Promise<void> {
    const { base } = await this.deps.probe({ stats: [FULL_DPS, ...RESULT_STATS], useFullDPS: true, variants: [] });
    this.base = withoutNulls(base);
    // No skill in Full DPS: without the stat PoB's score uses the main skill's DPS, as its trade searches do.
    if (num(this.base[FULL_DPS]) > 0) {
      this.useFullDPS = true;
      this.stats = [FULL_DPS, ...SCORE_STATS];
    } else delete this.base[FULL_DPS];

    // The mods of every slot, one slot after the other: what did nothing in one is tried in one go in the next.
    const ready: Ready[] = [];
    for (const listed of await this.plans(slots)) {
      if (this.late()) this.outOfTime([listed.slot]);
      else {
        await this.attempt([listed.slot], async () => {
          const plan = listed.bases ? await this.chooseBase(listed) : listed;
          if (plan.none !== undefined || plan.base === undefined) this.note([plan.slot], plan.none ?? 'Path of Building offers no base for the slot');
          else ready.push({ plan, pool: await this.candidates(plan) });
        });
      }
    }
    // Then the picks: all slots side by side, so their what-ifs share commands.
    const picks: Picked[] = [];
    await this.together(ready.map((r) => () => this.attempt([r.plan.slot], async () => {
      picks.push(await this.pick(r));
    })));
    const finished: Finished[] = [];
    for (const p of picks.sort((a, b) => slots.indexOf(a.plan.slot) - slots.indexOf(b.plan.slot))) {
      await this.attempt([p.plan.slot], async () => {
        finished.push(await this.finish(p));
      });
    }
    await this.measure(finished, itemText);
  }

  // ------------------------------------------------------------------
  // Notes and bounds
  // ------------------------------------------------------------------

  private note(slots: string[], why: string): void {
    for (const slot of slots) if (!this.out.has(slot)) this.out.set(slot, { note: `gain not estimated: ${why}` });
  }

  private late(budgets = 1): boolean {
    return this.clock() >= this.deadline + (budgets - 1) * this.budget;
  }

  private outOfTime(slots: string[]): void {
    this.note(slots, `the ${roundStat(this.budget / 1000)} s time budget ran out; pass slot to estimate it`);
  }

  /**
   * A failure the engine reported (it answered in step) stays with its slots; one that says the build may differ
   * ("call reset_build"), ended the engine or broke the protocol fails the call, as for the trade queries.
   */
  private async attempt(slots: string[], fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      const reported = e instanceof UserError || (e instanceof EngineCommandError && !e.message.includes('call reset_build'));
      if (!reported || !this.deps.running()) throw e;
      this.note(slots, e.message);
    }
  }

  // ------------------------------------------------------------------
  // Weighing mods on the blank item
  // ------------------------------------------------------------------

  private async plans(slots: string[]): Promise<SlotPlan[]> {
    const res = await this.deps.send<{ slots: SlotPlan[]; itemLevel: number }>({ cmd: 'benchmarkSlots', slots: slots.map((slot) => ({ slot })) });
    this.itemLevel = res.itemLevel;
    return res.slots;
  }

  /** Run the tasks side by side: their `weigh` calls go out together once every task still running waits for one. */
  private async together(tasks: Array<() => Promise<void>>): Promise<void> {
    this.active = tasks.length;
    try {
      await Promise.all(tasks.map((task) => task().finally(() => {
        this.active -= 1;
        this.flushWhenAllWait();
      })));
    } finally {
      this.active = 1;
    }
  }

  /** What-ifs with crafted items in the slot; undefined where PoB refused one. `rough` ones compare with each other only (lua/probe.lua). */
  private weigh(slot: string, items: Crafted[], rough: boolean): Promise<Array<Weighed | undefined>> {
    return new Promise((done, failed) => {
      this.waiting.push({ variants: items.map((item) => ({ items: [{ slot, ...item }], ...(rough ? { rough } : {}) })), done, failed });
      this.flushWhenAllWait();
    });
  }

  private flushWhenAllWait(): void {
    if (this.waiting.length === 0 || this.waiting.length < this.active) return;
    const calls = this.waiting;
    this.waiting = [];
    this.weighAll(calls.flatMap((c) => c.variants)).then(
      (weighed) => {
        let at = 0;
        for (const c of calls) c.done(weighed.slice(at, (at += c.variants.length)));
      },
      (error) => calls.forEach((c) => c.failed(error)),
    );
  }

  private async weighAll(variants: object[]): Promise<Array<Weighed | undefined>> {
    const all: Array<Stats | undefined> = [];
    for (let at = 0; at < variants.length; at += PROBE_CHUNK) {
      const { results } = await this.deps.send<ProbeResponse>({
        cmd: 'probe', itemMode: 'weigh', stats: this.stats, useFullDPS: this.useFullDPS, variants: variants.slice(at, at + PROBE_CHUNK),
      });
      for (const r of results) all.push(r.error === undefined && !r.fallback ? withoutNulls(r.stats) : undefined);
    }
    return all.map((stats) => stats && { stats, score: this.score(stats) });
  }

  /**
   * The change in % with the trade searches' default weights, as PoB's trade scores have it (WeightedRatioOutputs) but
   * without their cap at +100% of a stat, past which every item for a weakly geared build would look the same.
   */
  private score(stats: Stats): number {
    const sum = (of: Stats, keys: string[]): number => keys.reduce((total, key) => total + num(of[key]), 0);
    let score = 0;
    for (const { stat, weight } of DEFAULT_STAT_WEIGHTS) {
      const keys = stat === FULL_DPS && !this.useFullDPS ? MAIN_SKILL_DPS : [stat];
      const [before, after] = [sum(this.base, keys), sum(stats, keys)];
      score += 100 * weight * (before > 0 ? after / before - 1 : Number(after > 0));
    }
    return score;
  }

  private async chooseBase(plan: SlotPlan): Promise<SlotPlan> {
    const weighed = await this.weigh(plan.slot, plan.bases!.map((base) => ({ base })), true);
    let best = 0;
    weighed.forEach((w, i) => {
      if (w && w.score > (weighed[best]?.score ?? -Infinity) + EPSILON) best = i;
    });
    const res = await this.deps.send<{ slots: SlotPlan[] }>({ cmd: 'benchmarkSlots', slots: [{ slot: plan.slot, base: plan.bases![best] }] });
    return res.slots[0];
  }

  /** The mods worth something on the blank item, best first. */
  private async candidates(plan: SlotPlan): Promise<Candidate[]> {
    const mods = modsOf(plan);
    // Mods that did nothing in an earlier slot are tried together first: usually they do nothing here either.
    const idle = mods.filter((m) => this.seen.get(template(m.text)) === false);
    const known = mods.filter((m) => !idle.includes(m));
    const size = mods.length >= GROUP_FROM ? GROUP : 1;
    let groups = idle.length > 0 ? [idle] : [];
    for (const m of known) {
      // One that did something before is weighed alone.
      const last = groups[groups.length - 1];
      if (last && last !== idle && last.length < size && !this.seen.get(template(m.text)) && !this.seen.get(template(last[0].text))) last.push(m);
      else groups.push([m]);
    }
    const pool: Candidate[] = [];
    let blank: Weighed | undefined;
    while (groups.length > 0) {
      const weighed = await this.weigh(plan.slot, [
        ...(blank ? [] : [{ affixes: [] }]),
        ...groups.map((g) => ({ affixes: g.map((m) => m.id), ...(g.length > 1 ? { group: true as const } : {}) })),
      ], true);
      blank ??= weighed.shift();
      if (!blank) throw new UserError('Path of Building could not calculate the build with the benchmark item');
      const next: PlannedMod[][] = [];
      groups.forEach((group, i) => {
        const w = weighed[i];
        const moves = w !== undefined && this.differs(w.stats, blank!.stats);
        if (group.length === 1 || (w && !moves)) {
          for (const m of group) this.seen.set(template(m.text), this.seen.get(template(m.text)) === true || moves);
          const worth = w ? w.score - blank!.score : 0;
          if (group.length === 1 && worth > EPSILON) pool.push({ mod: group[0], worth });
        } else {
          const half = Math.ceil(group.length / 2);
          next.push(group.slice(0, half), group.slice(half));
        }
      });
      groups = next;
    }
    return pool.sort((a, b) => b.worth - a.worth);
  }

  private differs(a: Stats, b: Stats): boolean {
    return this.stats.some((s) => Math.abs(num(a[s]) - num(b[s])) > 1e-9 * Math.abs(num(b[s])));
  }

  /**
   * The best mods for the item's prefixes and suffixes together, and what each is worth on it. Starting from the ones
   * worth most alone, each pass weighs the item without each of its mods,
   * then other mods in place of the weakest prefix and suffix, until none is better: a mod's worth changes with the
   * others on the item, usually it falls.
   */
  private async pick({ plan, pool }: Ready): Promise<Picked> {
    const clash = (a: PlannedMod, b: PlannedMod): boolean => a.id === b.id || (a.group !== undefined && a.group === b.group);
    const limit = { Prefix: plan.prefixLimit ?? 0, Suffix: plan.suffixLimit ?? 0 };
    const fits = (mods: PlannedMod[], m: PlannedMod): boolean =>
      mods.filter((o) => o.type === m.type).length < limit[m.type] && !mods.some((o) => clash(o, m));
    let picked: PlannedMod[] = [];
    for (const { mod } of pool) if (fits(picked, mod)) picked.push(mod);

    const idsOf = (mods: PlannedMod[]): Crafted => ({ affixes: mods.map((m) => m.id) });
    const without = (mods: PlannedMod[], out: PlannedMod | undefined): PlannedMod[] => mods.filter((m) => m !== out);
    for (let pass = 1; ; pass += 1) {
      const [full, ...less] = await this.weigh(plan.slot, [idsOf(picked), ...picked.map((m) => idsOf(without(picked, m)))], false);
      if (!full) {
        // Mods that cannot roll together: go on without the one worth least alone.
        if (picked.length === 0) throw new UserError('Path of Building could not calculate the build with the benchmark item');
        picked = picked.slice(0, -1);
        continue;
      }
      const own = picked.map((_, i) => full.score - (less[i]?.score ?? -Infinity));
      const tries: PlannedMod[][] = [];
      for (const type of ['Prefix', 'Suffix'] as const) {
        const mine = picked.map((m, i) => ({ m, own: own[i] })).filter(({ m }) => m.type === type).sort((a, b) => a.own - b.own);
        const weakest = mine.length < limit[type] ? undefined : mine[0];
        // One that costs more than it gives beside the others (or nothing at all) goes, whatever takes its place.
        const worst = mine.find((x) => x.own <= EPSILON);
        if (worst) tries.push(without(picked, worst.m));
        const rest = without(picked, weakest?.m);
        tries.push(...pool.filter((c) => c.mod !== weakest?.m && c.worth * GROWTH > (weakest?.own ?? 0) && fits(rest, c.mod)).slice(0, SWAPS).map((c) => [...rest, c.mod]));
      }
      const [now, ...results] = pass < MAX_PASSES && tries.length > 0 ? await this.weigh(plan.slot, [picked, ...tries].map((mods) => idsOf(mods)), true) : [];
      let best = -1;
      results.forEach((w, i) => {
        // An item with fewer mods only has to be as good.
        const over = tries[i].length < picked.length ? -EPSILON : EPSILON;
        if (w && now && w.score > now.score + over && w.score > (results[best]?.score ?? -Infinity)) best = i;
      });
      if (best < 0) return { plan, picked, full, without: less };
      picked = tries[best];
    }
  }

  /** The finished item: its mods with their own worth, and its text. */
  private async finish({ plan, picked, full, without }: Picked): Promise<Finished> {
    const mods = picked.map((m, i) => ({ m, w: without[i], own: full.score - (without[i]?.score ?? 0) }))
      .sort((a, b) => b.own - a.own)
      .map(({ m, w }): BenchmarkMod => {
        const worth = (stat: string): number | undefined => (w ? pct(num(full.stats[stat]) - num(w.stats[stat]), num(this.base[stat])) || undefined : undefined);
        const parts = Object.entries(WORTHS).map(([key, stat]) => [key, worth(stat)] as const);
        return { mod: m.text, type: m.type, tier: `${m.tier}/${m.tiers}`, ...Object.fromEntries(parts.filter(([, v]) => v !== undefined)) };
      });
    const { text, req } = await this.deps.send<{ text: string; req?: Finished['req'] }>({ cmd: 'benchmarkText', slot: plan.slot, affixes: picked.map((m) => m.id) });
    return { plan, mods, weighed: full.stats, text, req };
  }

  // ------------------------------------------------------------------
  // Measuring the finished items, as evaluate_changes does
  // ------------------------------------------------------------------

  private async measure(finished: Finished[], itemText: boolean): Promise<void> {
    if (finished.length === 0) return;
    const variantOf = (f: Finished) => ({ items: [{ slot: f.plan.slot, itemText: f.text }] });
    const run = async (list: Finished[]): Promise<number> => {
      let recalculated = 0;
      await this.attempt(list.map((f) => f.plan.slot), async () => {
        const { results } = await this.deps.probe({ stats: [...(this.useFullDPS ? [FULL_DPS] : []), ...RESULT_STATS], useFullDPS: this.useFullDPS, variants: list.map(variantOf) });
        recalculated = results.filter((r) => r.fallback).length;
        const ok = list.map((f, i) => ({ f, r: results[i] as ProbeVariantResult & { emptied?: string[] } })).filter(({ f, r }) => {
          if (r.error !== undefined) this.note([f.plan.slot], r.error);
          return r.error === undefined;
        });
        for (const { f, r } of ok) this.out.set(f.plan.slot, this.row(f, r, itemText));
      });
      return recalculated;
    };
    const classes = await this.deps.classify(finished.map(variantOf));
    const fast = finished.filter((_, i) => !classes[i].fallback);
    if (fast.length > 0) await run(fast);
    const cap = this.limits.maxFallbacks ?? MAX_BENCHMARK_FALLBACKS;
    let used = 0;
    for (const f of finished.filter((_, i) => classes[i].fallback)) {
      if (used >= cap) this.note([f.plan.slot], `at most ${cap} benchmarks that need a full recalculation are measured per call; pass slot to estimate it`);
      else if (this.late(2)) this.outOfTime([f.plan.slot]);
      else used += await run([f]);
    }
  }

  private row(f: Finished, r: ProbeVariantResult & { emptied?: string[] }, itemText: boolean): SlotPotential {
    const { base } = this;
    const after = withoutNulls(r.stats);
    const change = (stat: string): number => num(after[stat]) - num(base[stat]);
    const part = <K extends string>(key: K, stat: string): Record<string, number> => {
      const p = pct(change(stat), num(base[stat]));
      return { [key]: roundStat(change(stat)), ...(p !== undefined ? { [`${key}Pct`]: p } : {}) };
    };
    const gain = {
      score: Math.round(this.score(after) * 100) / 100,
      ...part('dps', 'CombinedDPS'),
      ...part('ehp', 'TotalEHP'),
      ...(this.useFullDPS ? part('fullDps', FULL_DPS) : {}),
      ...(num(base['Minion:CombinedDPS']) > 0 ? part('minionDps', 'Minion:CombinedDPS') : {}),
    } as unknown as UpgradeGain;
    const warnings = this.warnings(base, after, f.req);
    // Weighing keeps the committed build's granted skills and tree, so the mods' own worths hold only where the weighed item gives the measured numbers.
    const differs = (stat: string): boolean => {
      const [now, measured, weighed] = [base, after, f.weighed].map((stats) => num(stats[stat]));
      return !!pct(measured - weighed, now > 0 ? now : Math.max(Math.abs(measured), Math.abs(weighed)));
    };
    const unsound = f.mods.length > 0 && Object.values(WORTHS).some(differs);
    return {
      gain,
      benchmark: {
        base: f.plan.base!,
        ...(f.plan.chosen ? { baseChosen: true as const } : {}),
        mods: unsound ? f.mods.map(({ mod, type, tier }): BenchmarkMod => ({ mod, type, tier })) : f.mods,
        ...(r.emptied && r.emptied.length > 0 ? { empties: r.emptied } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(unsound ? { note: NO_WORTHS } : {}),
        ...(itemText ? { itemText: f.text } : {}),
      },
    };
  }

  /** What the build has now and would lose with the benchmark: a capped resistance, attribute requirements, enough mana or Spirit. */
  private warnings(base: Stats, after: Stats, req: Finished['req']): string[] {
    const out: string[] = [];
    for (const element of RESISTS) {
      const missing = num(after[`Missing${element}Resist`]);
      if (missing > 0 && base[`Missing${element}Resist`] === 0) out.push(`${element} resistance would fall ${roundStat(missing)}% below its cap`);
    }
    for (const unmet of unmetAttributes(base, after, req)) out.push(`attribute requirement not met: ${unmet}`);
    for (const pool of RESERVED) {
      const left = num(after[`${pool}Unreserved`]);
      if (left < 0 && num(base[`${pool}Unreserved`]) >= 0) out.push(`${roundStat(-left)} ${pool} too little for what the build reserves`);
    }
    return out;
  }
}

/** Rows in ranked order: a benchmark with the base and mods of an earlier row, each worth the same in both slots, names that row instead of listing them again. */
export function foldSameMods(rows: Array<{ slot: string; benchmark?: UpgradeBenchmark }>): void {
  const first = new Map<string, string>();
  for (const { slot, benchmark } of rows) {
    if (!benchmark?.mods || benchmark.mods.length === 0) continue;
    const key = [benchmark.base, benchmark.note ?? '', ...benchmark.mods.map((m) => JSON.stringify(m)).sort()].join('\n');
    const same = first.get(key);
    if (same === undefined) first.set(key, slot);
    else {
      delete benchmark.mods;
      benchmark.sameModsAs = same;
    }
  }
}
