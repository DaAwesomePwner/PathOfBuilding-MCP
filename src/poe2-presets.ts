/**
 * Path of Exile 2 scenario presets and buff aliases (simulate_scenario,
 * compare_scenarios, toggle_buffs, list_scenarios), built from PoB-PoE2's
 * own config options (Modules/ConfigOptions.lua). The PoE1 tables stay in
 * build-session.ts, unchanged; every key here is checked against the PoE2
 * engine's config metadata before it is applied (and in poe2-presets-test).
 *
 * PoB-PoE2 facts: no Fortification buff (only an `overrideFortification`
 * stack count), charms have their own "Do you have a Charm active?"
 * condition (`conditionUsingCharm`), `enemyIsBoss` defaults to Pinnacle, and
 * the enemy debuffs PoE2 builds lean on (shock, chill, freeze, electrocute,
 * armour break, exposure, daze, heavy stun, intimidate, crush) are options.
 */

export interface ScenarioPreset {
  description: string;
  options: Record<string, unknown>;
}

/** The same names as PoE1 where the meaning carries over; no delirium (PoE1 content); boss_debuffed is new. */
export const POE2_SCENARIO_PRESETS: Record<string, ScenarioPreset> = {
  mapping: {
    description: 'Standard map-clear: all charges, onslaught, a flask and a charm active.',
    options: {
      enemyIsBoss: 'None',
      usePowerCharges: true,
      useFrenzyCharges: true,
      useEnduranceCharges: true,
      buffOnslaught: true,
      conditionUsingFlask: true,
      conditionUsingCharm: true,
    },
  },
  map_boss: {
    description: 'Map boss tier: charges and onslaught up, a flask and a charm active.',
    options: {
      enemyIsBoss: 'Boss',
      usePowerCharges: true,
      useFrenzyCharges: true,
      useEnduranceCharges: true,
      buffOnslaught: true,
      conditionUsingFlask: true,
      conditionUsingCharm: true,
    },
  },
  pinnacle_boss: {
    description: 'Pinnacle boss: frenzy and onslaught harder to sustain, a flask active, no charm.',
    options: {
      enemyIsBoss: 'Pinnacle',
      usePowerCharges: true,
      useFrenzyCharges: false,
      useEnduranceCharges: true,
      buffOnslaught: false,
      conditionUsingFlask: true,
      conditionUsingCharm: false,
    },
  },
  uber_boss: {
    description: 'Uber pinnacle boss: maximum incoming damage, no flask or charm uptime, no onslaught.',
    options: {
      enemyIsBoss: 'Uber',
      usePowerCharges: true,
      useFrenzyCharges: false,
      useEnduranceCharges: true,
      buffOnslaught: false,
      conditionUsingFlask: false,
      conditionUsingCharm: false,
    },
  },
  no_buffs: {
    description: 'Worst-case buffs: no charges, no onslaught, no flask or charm uptime. The enemy stays as the build has it.',
    options: {
      usePowerCharges: false,
      useFrenzyCharges: false,
      useEnduranceCharges: false,
      buffOnslaught: false,
      conditionUsingFlask: false,
      conditionUsingCharm: false,
    },
  },
  boss_debuffed: {
    description: 'Pinnacle boss as pinnacle_boss, with the enemy Shocked, Chilled, Armour Broken and Exposed to Fire, Cold and Lightning.',
    options: {
      enemyIsBoss: 'Pinnacle',
      usePowerCharges: true,
      useFrenzyCharges: false,
      useEnduranceCharges: true,
      buffOnslaught: false,
      conditionUsingFlask: true,
      conditionUsingCharm: false,
      conditionEnemyShocked: true,
      conditionEnemyChilled: true,
      conditionEnemyArmourBroken: true,
      conditionEnemyFireExposure: true,
      conditionEnemyColdExposure: true,
      conditionEnemyLightningExposure: true,
    },
  },
};

/**
 * Friendly buff names → PoB-PoE2 config keys. As on PoE1, `shocked` /
 * `chilled` are the player's own conditions; the enemy's are `enemyShocked`
 * / `enemyChilled`. No `fortify` (PoE2 has no Fortification buff).
 */
export const POE2_BUFF_KEY_MAP: Record<string, string> = {
  powerCharges: 'usePowerCharges',
  frenzyCharges: 'useFrenzyCharges',
  enduranceCharges: 'useEnduranceCharges',
  onslaught: 'buffOnslaught',
  flasks: 'conditionUsingFlask',
  flasksActive: 'conditionUsingFlask',
  charms: 'conditionUsingCharm',
  charmsActive: 'conditionUsingCharm',
  unholyMight: 'buffUnholyMight',
  shocked: 'conditionShocked',
  chilled: 'conditionChilled',
  bossEnemy: 'enemyIsBoss',
  enemyShocked: 'conditionEnemyShocked',
  enemyChilled: 'conditionEnemyChilled',
  enemyFrozen: 'conditionEnemyFrozen',
  electrocuted: 'conditionEnemyElectrocuted',
  armourBreak: 'conditionEnemyArmourBroken',
  brokenArmour: 'multiplierArmourBreak',
  fireExposure: 'conditionEnemyFireExposure',
  coldExposure: 'conditionEnemyColdExposure',
  lightningExposure: 'conditionEnemyLightningExposure',
  enemyDazed: 'conditionEnemyDazed',
  enemyHeavyStunned: 'conditionEnemyHeavyStunned',
  enemyIntimidated: 'conditionEnemyIntimidated',
  enemyCrushed: 'conditionEnemyCrushed',
  elusive: 'buffElusive',
  tailwind: 'multiplierTailwind',
  rage: 'multiplierRage',
  fullLife: 'conditionFullLife',
  enemyFullLife: 'conditionEnemyFullLife',
};
