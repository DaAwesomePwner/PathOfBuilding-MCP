/**
 * diagnose_build on Path of Exile 2 (PoB-PoE2's outputs). The PoE1 checks
 * stay in build-session.ts, unchanged. What differs:
 *   - Resistances are measured against the build's own maximum (PoB's
 *     Missing<Elem>Resist = max − current; PoB applies the campaign
 *     resistance penalty from the config), not a fixed 75%.
 *   - No spell suppression (PoE2 has none); a build with no evade, deflect
 *     or block chance gets an avoidance note instead; a stun threshold no
 *     higher than maximum Life (PoE2's base) is noted.
 *   - Spirit or Mana reserved past the pool is critical (category
 *     `resources`, under every focus).
 *   - Gem advice names uncut gems; the crit / hit / life / ES heuristics are
 *     PoE1's numbers. hitChecksThatMatter (both games) decides whether the
 *     main skill's damage depends on crit and accuracy at all.
 *   - The PoE1 quality-of-life checks (Flame Dash, guard skills) do not
 *     apply; unreserved Spirit is noted instead.
 */
import type { DiagnosticCheck, EquippedItem, PassiveTreeInfo, SkillGroupInfo, WeaponSetStatus } from './build-session.js';
import type { FixedCampaignReward, Stats } from './lua-bridge.js';
import { toNumber } from './stat-values.js';

/** PoB output keys the crit and hit checks read, on both games. */
export const HIT_CHECK_STATS = [
  'CritChance', 'HitChance', 'AccuracyHitChance',
  'TotalDPS', 'ImpaleDPS', 'MirageDPS', 'TotalDot', 'TotalDotDPS',
] as const;

/** Least share of the main skill's DPS that must depend on crit / accuracy for its check to be reported. */
const MIN_DEPENDENT_SHARE = 0.2;

/**
 * DPS the main skill's hits deal besides TotalDPS and ImpaleDPS, from the
 * bridge (`gameCompat.hitInflictedDPS`): the ailments they inflict (with the
 * ground made from an ignite or poison), those of them that crits raise, and
 * the hits of its mirages (MirageDPS also has their damage over time).
 */
export interface HitInflictedDPS { ailments: number; critAilments: number; mirageHits: number }

/**
 * Which hit checks concern the main skill: each part's share of the skill's
 * total DPS (TotalDPS + ImpaleDPS + MirageDPS + TotalDotDPS; PoB multiplies
 * culling and the like onto all of it alike). Crit changes hits and
 * `critAilments`; landing a hit, hits and all `ailments`. Everything else
 * (the skill's own damage over time, ground effects, corrupting blood, decay)
 * depends on neither. Only attacks use accuracy (AccuracyHitChance leaves out
 * the enemy's block chance, which HitChance has). `resolute`: Resolute
 * Technique is an option, i.e. an attack whose ailments from crits do not
 * outweigh its hits.
 */
export function hitChecksThatMatter(stats: Stats, attack: boolean, inflicted: HitInflictedDPS): { crit: boolean; accuracy: boolean; resolute: boolean } {
  const n = (key: string): number => Math.max(0, toNumber(stats[key] ?? 0));
  const direct = n('TotalDPS') + n('ImpaleDPS');
  const total = direct + n('MirageDPS') + Math.max(n('TotalDotDPS'), n('TotalDot'));
  const hits = direct + Math.min(inflicted.mirageHits, n('MirageDPS'));
  const ailments = Math.min(inflicted.ailments, total - hits);
  const critAilments = Math.min(inflicted.critAilments, ailments);
  const enough = (part: number): boolean => total > 0 && part / total >= MIN_DEPENDENT_SHARE;
  return {
    crit: enough(hits + critAilments),
    accuracy: attack && toNumber(stats.AccuracyHitChance ?? stats.HitChance ?? 100) < 95 && enough(hits + ailments),
    resolute: attack && critAilments <= hits,
  };
}

/** PoB-PoE2 output keys the checks read besides the bridge's default stat list. */
export const POE2_DIAGNOSTIC_EXTRA_STATS = [
  ...HIT_CHECK_STATS,
  'MissingFireResist', 'MissingColdResist', 'MissingLightningResist',
  'SpiritUnreserved', 'Spirit', 'ManaUnreserved',
  'EvadeChance', 'DeflectChance', 'EffectiveBlockChance',
  'StunThreshold', 'AilmentThreshold',
] as const;

const pct = (n: Stats[string]): number => Math.round(toNumber(n));
const has = (stats: Stats, key: string): boolean => typeof stats[key] === 'number';

export function runPoE2WeaponDiagnostics({
  items, selectedWeaponSet, effectiveWeaponSet,
}: WeaponSetStatus & { items: EquippedItem[] }): DiagnosticCheck[] {
  if (selectedWeaponSet === effectiveWeaponSet) return [];
  const excluded = items.filter((item) => item.weaponSet === selectedWeaponSet && item.active === false)
    .map((item) => item.slot);
  return [{
    category: 'defense',
    severity: 'warning',
    message: `Weapon set ${selectedWeaponSet} is selected, but the main skill uses weapon set ${effectiveWeaponSet}. ` +
      (excluded.length ? `PoB excludes ${excluded.join(', ')} from calculations, including any defenses they grant.`
        : 'PoB excludes the selected weapon set from calculations.'),
    suggestion: 'Check the main skill’s weapon requirements and enabled sets in PoB. Use set_weapon_set to select a compatible set.',
  }];
}

export function runPoE2CampaignDiagnostics(disabledFixed?: FixedCampaignReward[]): DiagnosticCheck[] {
  if (!disabledFixed?.length) return [];
  const missing = disabledFixed.map(({ label, stat }) => `${label} (${stat})`).join(', ');
  return [{
    category: 'resources',
    severity: 'warning',
    message: `PoB excludes these disabled fixed campaign rewards from calculations: ${missing}.`,
    suggestion: 'Check get_config({ detail: "campaign" }). If you earned all fixed rewards, use set_config({ enableFixedCampaignRewards: true }).',
  }];
}

export function runPoE2DefenseDiagnostics(stats: Stats): DiagnosticCheck[] {
  const out: DiagnosticCheck[] = [];
  for (const label of ['Fire', 'Cold', 'Lightning']) {
    const val = pct(stats[`${label}Resist`] ?? 0);
    const missing = pct(stats[`Missing${label}Resist`] ?? 0);
    if (missing > 0) {
      const max = val + missing;
      out.push({
        category: 'defense',
        severity: 'critical',
        message: `${label} resistance is ${val}% (uncapped: ${missing}% below its maximum of ${max}%)`,
        suggestion: `Cap ${label} resistance at ${max}% before any other upgrades (Path of Building's figure already includes the resistance penalty set in the config).`,
      });
    }
    const over = pct(stats[`${label}ResistOverCap`] ?? 0);
    if (over > 50) {
      out.push({
        category: 'defense',
        severity: 'info',
        message: `${label} resistance overcapped by ${over}%`,
        suggestion: `Trade some excess ${label} res for offense or other defenses.`,
      });
    }
  }
  const chaos = pct(stats.ChaosResist ?? 0);
  if (chaos < 0) {
    out.push({
      category: 'defense',
      severity: 'warning',
      message: `Chaos resistance is ${chaos}%`,
      suggestion: 'Aim for 0%+ chaos resistance to survive endgame chaos damage.',
    });
  }
  const life = toNumber(stats.Life ?? 0);
  const es = toNumber(stats.EnergyShield ?? 0);
  if (life < 4000 && es < 3000) {
    out.push({
      category: 'defense',
      severity: 'critical',
      message: `Low effective HP pool: ${Math.round(life)} life, ${Math.round(es)} ES`,
      suggestion: 'Prioritize life on gear (5000+) or ES (8000+) for endgame survival.',
    });
  }
  if (has(stats, 'EvadeChance') || has(stats, 'DeflectChance') || has(stats, 'EffectiveBlockChance')) {
    const evade = toNumber(stats.EvadeChance ?? 0);
    const deflect = toNumber(stats.DeflectChance ?? 0);
    const block = toNumber(stats.EffectiveBlockChance ?? 0);
    if (evade < 1 && deflect < 1 && block < 1) {
      out.push({
        category: 'defense',
        severity: 'warning',
        message: 'No hit avoidance: 0% chance to evade, deflect or block',
        suggestion: 'Add a layer that avoids hits: evasion rating (evade and, with deflection rating, deflect) or a shield or buckler (block).',
      });
    }
  }
  if (has(stats, 'StunThreshold') && life > 0) {
    const stun = toNumber(stats.StunThreshold);
    if (stun <= life) {
      const ailment = has(stats, 'AilmentThreshold') ? `, ailment threshold ${Math.round(toNumber(stats.AilmentThreshold))}` : '';
      out.push({
        category: 'defense',
        severity: 'info',
        message: `Stun threshold ${Math.round(stun)} is no higher than maximum Life (${Math.round(life)})${ailment}`,
        suggestion: 'Heavy hits stun easily: stun threshold on gear or the passive tree, or more Life, raises it.',
      });
    }
  }
  return out;
}

/**
 * Spirit or Mana reserved past the pool: PoB counts the reservations, the game would not allow them. Category
 * `resources`, reported under every focus (diagnoseBuild): the persistent skills it concerns (auras, buffs,
 * heralds, minions) serve offense and defense alike, and the build as configured is not one the game allows.
 */
export function runPoE2ResourceDiagnostics(stats: Stats): DiagnosticCheck[] {
  const out: DiagnosticCheck[] = [];
  for (const [key, label] of [['SpiritUnreserved', 'Spirit'], ['ManaUnreserved', 'Mana']] as const) {
    if (!has(stats, key)) continue;
    const left = toNumber(stats[key]);
    if (left < 0) {
      out.push({
        category: 'resources',
        severity: 'critical',
        message: `${label} is over-reserved by ${Math.round(-left)}`,
        suggestion: `Free ${label}: disable a persistent skill (buff, aura, minion) or add ${label}; the game would not let all of them be active.`,
      });
    }
  }
  return out;
}

export function runPoE2OffenseDiagnostics(stats: Stats, groups: SkillGroupInfo[], tree: PassiveTreeInfo, mainSkillAttack: boolean, inflicted: HitInflictedDPS): DiagnosticCheck[] {
  const out: DiagnosticCheck[] = [];
  const crit = toNumber(stats.CritChance ?? 0);
  const hasRT = tree.summary.keystones.some((k) => /Resolute Technique/i.test(k.name));
  const matters = hitChecksThatMatter(stats, mainSkillAttack, inflicted);
  if (matters.crit && crit > 5 && crit < 40 && !hasRT) {
    out.push({
      category: 'offense',
      severity: 'warning',
      message: `Low critical hit chance (${crit.toFixed(1)}%)${matters.resolute ? ' without Resolute Technique' : ''}`,
      suggestion: matters.resolute
        ? 'Either invest in critical hits (50%+ effective) or take Resolute Technique.'
        : 'Either invest in critical hits (50%+ effective) or spend on other damage instead.',
    });
  }
  const hit = toNumber(stats.HitChance ?? 100);
  if (matters.accuracy && hit < 95 && !hasRT) {
    out.push({
      category: 'offense',
      severity: 'warning',
      message: `Low hit chance (${hit.toFixed(0)}%)`,
      suggestion: `Add accuracy on gear/tree${matters.resolute ? ' or take Resolute Technique' : ''}.`,
    });
  }
  for (const group of groups) {
    if (!group.isMainGroup) continue;
    for (const gem of group.gems) {
      if (!gem.isSupport && (gem.level ?? 0) < 20) {
        out.push({
          category: 'offense',
          severity: 'info',
          message: `Main skill "${gem.name}" is only level ${gem.level ?? '?'}`,
          suggestion: 'Higher gem levels add significant damage: replace it with a higher level uncut skill gem (or level it further).',
        });
      }
    }
  }
  return out;
}

/** PoE1's movement / guard skill checks do not apply; unreserved Spirit is room for another persistent skill. */
export function runPoE2QoLDiagnostics(stats: Stats): DiagnosticCheck[] {
  const left = toNumber(stats.SpiritUnreserved ?? 0);
  if (!has(stats, 'SpiritUnreserved') || toNumber(stats.Spirit ?? 0) <= 0 || left <= 0) return [];
  return [{
    category: 'qol',
    severity: 'info',
    message: `${Math.round(left)} Spirit unreserved`,
    suggestion: 'Room for another persistent skill (a buff, aura, herald or minion) that reserves Spirit.',
  }];
}
