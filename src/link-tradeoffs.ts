// What find_optimal_links' best combination changes besides CombinedDPS, which
// is all the search ranks by: a support can double the DPS and give the skill a
// ten second cooldown. Two pure helpers over probe stats; link-search.ts runs
// the evaluations.

import type { Stats } from './lua-bridge.js';

/** Stats compared between the reference and the best combination (a stat neither has is left out). */
export const TRADEOFF_STATS = [
  'CombinedDPS', 'Speed', 'Cooldown', 'CritChance', 'Duration', 'AreaOfEffectRadius',
  'ManaCost', 'LifeCost', 'ESCost',
  'Life', 'EnergyShield', 'Mana', 'ManaUnreserved', 'SpiritUnreserved', 'TotalEHP',
];

/** The best combination is flagged when it leaves the skill at most this share of its uses per second. */
const SLOW_SHARE = 0.5;

export interface StatChange {
  before: number | null;
  after: number | null;
}

const numberOf = (stats: Stats, key: string): number | null => (typeof stats[key] === 'number' ? (stats[key] as number) : null);
const round = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100);

/** The TRADEOFF_STATS that differ (rounded to 2 decimals), CombinedDPS left out: bestDPS and baselineDPS carry it. */
export function statChanges(before: Stats, after: Stats): Record<string, StatChange> {
  const out: Record<string, StatChange> = {};
  for (const key of TRADEOFF_STATS) {
    if (key === 'CombinedDPS') continue;
    const change = { before: round(numberOf(before, key)), after: round(numberOf(after, key)) };
    if (change.before !== change.after) out[key] = change;
  }
  return out;
}

/** Whether the skill is used at most SLOW_SHARE as often as in the reference (never when either has no Speed). */
export function isMuchSlower(before: Stats, after: Stats): boolean {
  const was = numberOf(before, 'Speed');
  const is = numberOf(after, 'Speed');
  return was !== null && is !== null && was > 0 && is <= was * SLOW_SHARE;
}

/**
 * The warning for a much slower best combination. `without` holds the stats of
 * the combination with each support removed: one whose removal alone at least
 * doubles the uses, or leaves no such drop, is named as a cause.
 */
export function slowWarning(skill: string, reference: string, before: Stats, after: Stats, without: Array<{ name: string; stats: Stats }>): string {
  const speed = (stats: Stats): number => round(numberOf(stats, 'Speed')) ?? 0;
  const causes = without.filter((w) => isMuchSlower(w.stats, after) || !isMuchSlower(before, w.stats)).map((w) => `${w.name} (${speed(w.stats)} without it)`);
  return (
    `${skill} is used ${speed(after)} times per second with this combination, ${speed(before)} with ${reference}` +
    (causes.length > 0 ? `, because of ${causes.join(' and ')}` : '') +
    '. The search ranks by DPS alone, so check that the skill still plays the way you want; `fasterAlternative` is the best evaluated combination without such a drop (left out when there is none).'
  );
}
