/**
 * get_stats categories on Path of Exile 2: PoB-PoE2's own output keys
 * (Modules/CalcOffence.lua, CalcDefence.lua, CalcPerform.lua). PoE1-only
 * outputs (spell suppression, dodge, ward, per-type DPS splits, the elemental
 * maximum hit) are left out; PoE2's deflection, evade chances per hit kind,
 * stun / ailment thresholds, per-type maximum hits and missing resistance
 * (max − current, PoB's Missing<Elem>Resist) are added. A key the build does
 * not produce (for example, no rage) is null in PoB's output and left out of
 * the reply, as on PoE1.
 */

/** Resource pools, shared by both games (PoE1 has no Spirit: those keys are absent there and left out). */
export const RESOURCE_STATS = [
  'Spirit', 'SpiritReserved', 'SpiritUnreserved', 'SpiritUnreservedPercent',
  'LifeUnreserved', 'LifeUnreservedPercent', 'ManaUnreserved', 'ManaUnreservedPercent',
  'Rage', 'MaximumRage',
];

export const POE2_STAT_CATEGORIES: Record<string, string[]> = {
  offense: [
    'CombinedDPS', 'TotalDPS', 'CombinedAvg', 'AverageDamage', 'AverageHit', 'Speed', 'HitSpeed',
    'CritChance', 'PreEffectiveCritChance', 'CritMultiplier', 'HitChance', 'AccuracyHitChanceUncapped', 'Accuracy',
    'BleedDPS', 'PoisonDPS', 'IgniteDPS', 'TotalDot', 'TotalDotDPS', 'FullDotDPS', 'ImpaleDPS',
    'WithBleedDPS', 'WithPoisonDPS', 'WithIgniteDPS',
    'CullingDPS', 'ReservationDPS', 'CorruptingBloodDPS',
    'ManaCost', 'FullDPS',
    // A count: DPS is multiplied by the two multipliers, not by it.
    'ProjectileCount', 'DpsMultiplier', 'QuantityMultiplier',
  ],
  defense: [
    'Life', 'EnergyShield', 'Mana', 'Evasion', 'Armour',
    'DeflectionRating', 'DeflectChance', 'EvadeChance', 'MeleeEvadeChance', 'ProjectileEvadeChance', 'SpellEvadeChance',
    'PhysicalDamageReduction',
    'BlockChance', 'SpellBlockChance', 'EffectiveBlockChance', 'EffectiveSpellBlockChance',
    'StunThreshold', 'AilmentThreshold',
    'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist',
    'FireResistOverCap', 'ColdResistOverCap', 'LightningResistOverCap', 'ChaosResistOverCap',
    'MissingFireResist', 'MissingColdResist', 'MissingLightningResist', 'MissingChaosResist',
    'TotalEHP', 'PhysicalMaximumHitTaken', 'FireMaximumHitTaken', 'ColdMaximumHitTaken', 'LightningMaximumHitTaken',
    'ChaosMaximumHitTaken',
  ],
  sustain: [
    // LeechRateTotal combines instant and ongoing leech. LeechGainRate also counts gain on hit.
    'LifeRegen', 'LifeRegenRecovery', 'NetLifeRegen', 'LifeLeechGainRate', 'LifeLeechRateTotal', 'LifeRecoup',
    'EnergyShieldRegen', 'EnergyShieldRegenRecovery', 'NetEnergyShieldRegen', 'EnergyShieldRecharge', 'EnergyShieldRechargeDelay',
    'EnergyShieldLeechRateTotal', 'EnergyShieldRecoup',
    'ManaRegen', 'ManaRegenRecovery', 'NetManaRegen', 'ManaLeechRateTotal', 'ManaRecoup',
    'TotalNetRegen',
  ],
  charges: [
    'EnduranceChargesMax', 'FrenzyChargesMax', 'PowerChargesMax',
    'EnduranceCharges', 'FrenzyCharges', 'PowerCharges',
    'SpiritChargesMax', 'SpiritCharges',
  ],
  attributes: ['Str', 'Dex', 'Int'],
  movement: ['EffectiveMovementSpeedMod', 'MovementSpeedMod'],
  resources: RESOURCE_STATS,
};
