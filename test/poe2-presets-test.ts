// Scenario presets, buff aliases, diagnose_build and get_stats categories on
// Path of Building Community (PoE2) (POB2_PATH; skipped without it, failed
// with REQUIRE_POB=1) and the fixture test/fixtures/poe2/Core.xml (Fire and
// Cold resistance -50%, Lightning -20%, 100 Spirit with 30 reserved, no
// evasion investment).
//
//   1. Every preset key and alias target of each game exists in that game's
//      engine metadata, with a valid value (PoE1 too when POB_PATH resolves;
//      config-keys-test covers PoE1 on its own as well). The PoE1 presets and
//      aliases are unchanged; PoE2 has no delirium and adds boss_debuffed.
//   2. simulate_scenario / compare_scenarios / toggle_buffs on PoE2: parity
//      with set_config + recalc (then undone), the other game's preset and
//      PoE1's fortify refused, the build unchanged.
//   3. diagnose_build on PoE2: resistances against PoB's maximum, no
//      suppression, the avoidance and stun threshold checks, Spirit
//      over-reservation critical, unreserved Spirit as qol, no movement /
//      guard skill checks.
//   4. get_stats categories on PoE2: every key of every category is either
//      reported for the fixture or an output key PoB-PoE2's calculations
//      write; PoE1-only keys are left out; `resources` on both games.
//   5. End to end over MCP with game: 'poe2'.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { deepStrictEqual, rejects } from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUFF_KEY_MAPS, BuildSession, EngineRestartedError, SCENARIO_NAMES } from '../src/build-session.js';
import { compareStatKeys } from '../src/compare-builds.js';
import type { Game } from '../src/game.js';
import { type FixedCampaignReward, LuaBridge } from '../src/lua-bridge.js';
import { resolvePaths } from '../src/paths.js';
import { POE2_BUFF_KEY_MAP, POE2_SCENARIO_PRESETS } from '../src/poe2-presets.js';
import { POE2_STAT_CATEGORIES, RESOURCE_STATS } from '../src/poe2-stats.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { UserError } from '../src/validation.js';
import { campaignRewardsOnTree, poe2FixtureXml, setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
/** The fixture with campaign rewards (saved custom modifiers where PoB keeps rewards on the tree). */
const fixtureXml = poe2FixtureXml(env);
/** The fixture as is, for tests that set customMods themselves. */
const plainXml = readFileSync(env.fixturePath, 'utf8');
const releaseXml = readFileSync(new URL('./fixtures/poe2/Release.xml', import.meta.url), 'utf8');
const onTree = campaignRewardsOnTree(env);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');
const STAT_KEYS = ['Life', 'CombinedDPS', 'TotalEHP', 'EnergyShield', 'FireResist', 'Spirit'];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function expectUserError(label: string, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected a UserError, got ${String(e)}`);
    assert(pattern.test(e.message), `${label}: ${JSON.stringify(e.message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

function sameStats(a: Record<string, unknown>, b: Record<string, unknown>, label: string): void {
  for (const k of STAT_KEYS) {
    const x = Number(a[k] ?? 0);
    const y = Number(b[k] ?? 0);
    assert(Math.abs(x - y) <= 1e-6 * Math.max(1, Math.abs(x)), `${label}: ${k} ${x} vs ${y}`);
  }
}

/** The export and the probe fingerprint, to check a call left the build as it was. */
async function state(session: BuildSession, bridge: LuaBridge): Promise<string> {
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return JSON.stringify([await session.exportXML(), fp.map((l) => l.replace(/table: 0x[0-9a-f]+/g, 'table'))]);
}

async function unchanged<T>(label: string, session: BuildSession, bridge: LuaBridge, fn: () => Promise<T>): Promise<T> {
  await session.exportXML();
  const before = await state(session, bridge);
  const depth = session.undoStackDepth();
  const out = await fn();
  assert((await state(session, bridge)) === before, `${label}: the build changed`);
  assert(session.undoStackDepth() === depth, `${label}: the undo stack changed`);
  return out;
}

/** Every preset key and alias target of `game` exists in that engine's metadata, and the presets validate. */
async function checkKeys(game: Game, session: BuildSession): Promise<void> {
  const metadata = await session.getConfigMetadata();
  const meta = new Map(metadata.map((m) => [m.var, m]));
  assert(meta.size > 100, `${game}: config metadata (${meta.size})`);
  const presets = BuildSession.listScenarios(game);
  for (const p of presets) {
    for (const [key, value] of Object.entries(p.options)) {
      const m = meta.get(key);
      assert(m, `${game} preset "${p.name}" uses "${key}", which the ${game} engine does not define`);
      if (m.type === 'check') assert(typeof value === 'boolean', `${game} ${p.name}.${key}: a check takes a boolean`);
      if (m.type === 'list') assert(m.list?.some((e) => e.val === value), `${game} ${p.name}.${key}: ${String(value)} is not in its list`);
    }
  }
  for (const [alias, target] of Object.entries(BUFF_KEY_MAPS[game])) {
    assert(meta.has(target), `${game} alias "${alias}" -> "${target}" is not a ${game} config key`);
  }
  log(`  ${game}: ${presets.length} presets and ${Object.keys(BUFF_KEY_MAPS[game]).length} aliases use real keys`);
}

const RUBY_CHARM = ['Rarity: MAGIC', 'Ruby Charm'].join('\n');

async function test1Keys(): Promise<void> {
  log('Test 1: preset and alias keys per game');
  const poe1Names = BuildSession.listScenarios('poe1').map((s) => s.name);
  const poe2Names = BuildSession.listScenarios('poe2').map((s) => s.name);
  assert(JSON.stringify(poe1Names) === JSON.stringify(['mapping', 'map_boss', 'pinnacle_boss', 'uber_boss', 'no_buffs', 'delirium']),
    `PoE1 presets unchanged: ${poe1Names}`);
  assert(BuildSession.listScenarios('poe1').every((s) => s.options.buffFortification !== undefined && s.options.conditionUsingFlask === undefined),
    'PoE1 presets keep Fortification and do not set conditionUsingFlask');
  assert(JSON.stringify(BuildSession.listScenarios()) === JSON.stringify(BuildSession.listScenarios('poe1')), 'the default is PoE1');
  assert(!poe2Names.includes('delirium') && poe2Names.includes('boss_debuffed'), `PoE2 presets: ${poe2Names}`);
  assert(['mapping', 'map_boss', 'pinnacle_boss', 'uber_boss', 'no_buffs'].every((n) => poe2Names.includes(n)), 'shared names');
  assert(Object.values(POE2_SCENARIO_PRESETS).every((p) => p.options.buffFortification === undefined), 'no Fortification on PoE2');
  // The descriptions say what the options do: they set conditions, no flask or charm is turned on or off.
  for (const [game, on] of [['poe1', 'Flasks'], ['poe2', 'Flasks and charms']] as const) {
    for (const { name, description, options } of BuildSession.listScenarios(game)) {
      const own = description.replace(/ ?(Flasks|Charms|Flasks and charms) turned on in the build stay on and can still count.*$/, '');
      assert(!/uptime|(flask|charm)s? active/i.test(own), `${game} ${name} promises flasks: ${description}`);
      assert(options.conditionUsingFlask === undefined ? !/flask|charm/i.test(own) : /"using a flask"/.test(own) && /"using a charm"/.test(own), `${game} ${name}: ${description}`);
      for (const [key, word] of [['usePowerCharges', /power/i], ['useFrenzyCharges', /frenzy/i], ['useEnduranceCharges', /endurance/i], ['buffOnslaught', /onslaught/i], ['buffFortification', /fortif/i]] as const) {
        assert(options[key] === undefined || word.test(own), `${game} ${name} does not say what it does to ${key}: ${description}`);
      }
      // An option left unticked is not a condition that is off: PoB sets it itself for a flask or charm that is on.
      assert(!/\boff\b|condition/i.test(own) && (options.conditionUsingCharm !== false || /can still count, also for "using a (flask|charm)"/.test(description)), `${game} ${name} says a condition is off: ${description}`);
      if (name === 'no_buffs' || name === 'uber_boss') {
        assert(description.includes(`${on} turned on in the build stay on and can still count`) && /set_flask_active/.test(description) && /evaluate_changes `flasks`/.test(description), `${game} ${name}: ${description}`);
      }
    }
  }
  assert(JSON.stringify([...SCENARIO_NAMES].sort()) === JSON.stringify([...new Set([...poe1Names, ...poe2Names])].sort()), 'the enum is the union');
  assert(BUFF_KEY_MAPS.poe1.shocked === 'conditionShocked' && POE2_BUFF_KEY_MAP.shocked === 'conditionShocked', 'shocked stays the player');
  assert(POE2_BUFF_KEY_MAP.enemyShocked === 'conditionEnemyShocked' && POE2_BUFF_KEY_MAP.fortify === undefined, 'PoE2 enemy aliases, no fortify');
  assert(BUFF_KEY_MAPS.poe1.fortify === 'buffFortification' && BUFF_KEY_MAPS.poe1.charms === undefined, 'PoE1 aliases unchanged');

  const bridge = new LuaBridge(env.paths, 120_000, { game: 'poe2' });
  await bridge.start();
  try {
    const session = new BuildSession(bridge);
    await session.loadBuild(fixtureXml);
    await checkKeys('poe2', session);
  } finally {
    await bridge.shutdown();
  }
  let poe1Paths: ReturnType<typeof resolvePaths> | null = null;
  try {
    poe1Paths = resolvePaths();
  } catch {
    log('  PoE1: no PoB install resolved (POB_PATH), PoE1 keys left to config-keys-test');
  }
  if (poe1Paths) {
    const bridge1 = new LuaBridge(poe1Paths, 120_000);
    await bridge1.start();
    try {
      const session = new BuildSession(bridge1);
      await session.loadBuild(readFileSync(path.join(testDir, 'fixtures', 'OccVortex.xml'), 'utf8'));
      await checkKeys('poe1', session);
    } finally {
      await bridge1.shutdown();
    }
  }
  log('  ok');
}

async function test2Scenarios(bridge: LuaBridge): Promise<void> {
  log('Test 2: scenarios and buffs on PoE2');
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  const base = await session.getStats();
  /** The stats after the options are committed with set_config (then undone). */
  const viaSetConfig = async (options: Record<string, unknown>) => {
    const r = await session.setConfigWithUndo(options);
    await session.undoLastChange();
    return r.after;
  };
  for (const name of BuildSession.listScenarios('poe2').map((s) => s.name)) {
    const sim = await unchanged(`simulate ${name}`, session, bridge, () => session.simulateScenario(name));
    sameStats(sim.after, await viaSetConfig(POE2_SCENARIO_PRESETS[name].options), `simulate_scenario ${name}`);
    sameStats(sim.before, base, `${name} before`);
  }
  const debuffed = await session.simulateScenario('boss_debuffed');
  const pinnacle = await session.simulateScenario('pinnacle_boss');
  assert(Number(debuffed.after.CombinedDPS) > Number(pinnacle.after.CombinedDPS), 'the debuffs raise DPS over pinnacle_boss');

  const names = ['mapping', 'pinnacle_boss', 'boss_debuffed'];
  const cmp = await unchanged('compare', session, bridge, () => session.compareScenarios(names));
  for (const [i, name] of names.entries()) {
    assert(cmp.scenarios[i].error === undefined, `${name}: ${cmp.scenarios[i].error}`);
    sameStats(cmp.scenarios[i].after!, (await session.simulateScenario(name)).after, `compare ${name}`);
  }
  await expectUserError('delirium on PoE2', () => session.simulateScenario('delirium'),
    /Unknown scenario: "delirium". Valid: mapping, .*boss_debuffed \("delirium" is a Path of Exile 1 preset; pass game: 'poe1'/);
  await expectUserError('delirium in compare', () => session.compareScenarios(['mapping', 'delirium']), /Unknown scenario: "delirium"/);

  // no_buffs turns buffs off and leaves the enemy as the build has it, so it never raises DPS.
  const { description, options } = POE2_SCENARIO_PRESETS.no_buffs;
  assert(!Object.keys(options).some((k) => /enemy/i.test(k)) && /enemy stays as the build has it/i.test(description), `no_buffs: ${JSON.stringify(options)}`);
  for (const boss of ['None', 'Pinnacle']) {
    await session.setConfigWithUndo({ enemyIsBoss: boss });
    const sim = await session.simulateScenario('no_buffs');
    assert(Number(sim.after.CombinedDPS) > 0 && Number(sim.after.CombinedDPS) <= Number(sim.before.CombinedDPS), `no_buffs against ${boss}: ${sim.before.CombinedDPS} -> ${sim.after.CombinedDPS}`);
    await session.undoLastChange();
  }

  // As their descriptions say, a charm that is on still counts in no_buffs and uber_boss; `flasks` turns it off.
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  const [charmOff] = (await session.probe({ stats: ['FireResist'], variants: [{ config: POE2_SCENARIO_PRESETS.no_buffs.options, flasks: [{ slot: 'Charm 2', active: false }] }] })).results;
  for (const name of ['no_buffs', 'uber_boss']) {
    const sim = await session.simulateScenario(name);
    assert(sim.after.FireResist === sim.before.FireResist && Number(sim.after.FireResist) === Number(charmOff.stats.FireResist) + 25, `${name} with a Ruby Charm on: ${sim.before.FireResist} -> ${sim.after.FireResist}, off ${charmOff.stats.FireResist}`);
  }
  // A charm that is on also meets the "using a charm" condition these presets leave unticked.
  await session.swapItemWithDiff('Ring 1', ['Rarity: RARE', 'Charm Loop', 'Ruby Ring', 'Implicits: 0', '60% increased Damage while you have an active Charm'].join('\n'));
  for (const name of ['no_buffs', 'uber_boss', 'pinnacle_boss', 'boss_debuffed']) {
    const config = POE2_SCENARIO_PRESETS[name].options;
    const [on, off] = (await session.probe({ stats: ['CombinedDPS'], variants: [{ config }, { config, flasks: ['Charm 1', 'Charm 2'].map((slot) => ({ slot, active: false })) }] })).results;
    assert(Number(off.stats.CombinedDPS) > 0 && Number(on.stats.CombinedDPS) > Number(off.stats.CombinedDPS) * 1.05, `${name}: "using a charm" with charms on ${on.stats.CombinedDPS}, off ${off.stats.CombinedDPS}`);
  }
  await session.undoLastChange();
  await session.undoLastChange();
  await session.undoLastChange();

  // Aliases map to their PoE2 keys: the same numbers as the raw keys.
  const aliased = await unchanged('toggle', session, bridge, () => session.toggleBuffs({
    charms: true, enemyShocked: true, armourBreak: true, fireExposure: true, onslaught: true, rage: 10,
  }));
  const raw = await session.simulateConfig({
    conditionUsingCharm: true, conditionEnemyShocked: true, conditionEnemyArmourBroken: true, conditionEnemyFireExposure: true,
    buffOnslaught: true, multiplierRage: 10,
  });
  sameStats(aliased.after, raw.after, 'aliases = raw keys');
  await expectUserError('fortify on PoE2', () => session.toggleBuffs({ fortify: true }), /Unknown config key: "fortify"/);
  log('  ok');
}

async function test3Diagnostics(bridge: LuaBridge): Promise<void> {
  log('Test 3: diagnose_build on PoE2');
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  const checks = await unchanged('diagnose', session, bridge, () => session.diagnoseBuild());
  const text = (re: RegExp) => checks.find((c) => re.test(c.message));
  const fire = text(/^Fire resistance is -50% \(uncapped: 125% below its maximum of 75%\)$/);
  assert(fire?.severity === 'critical' && /Cap Fire resistance at 75%/.test(fire.suggestion), `fire: ${JSON.stringify(checks)}`);
  assert(text(/^Lightning resistance is -20% \(uncapped: 95% below/), 'lightning');
  assert(!checks.some((c) => /suppression/i.test(c.message)), 'no suppression check on PoE2');
  assert(!checks.some((c) => /movement skill|guard skill/i.test(c.message)), 'no PoE1 qol checks');
  assert(text(/^No hit avoidance: 0% chance to evade, deflect or block$/)?.severity === 'warning', 'avoidance');
  assert(text(/^Stun threshold 1008 is no higher than maximum Life \(1008\), ailment threshold 504$/)?.severity === 'info', 'stun');
  const spirit = text(/^70 Spirit unreserved$/);
  assert(spirit?.category === 'qol' && spirit.severity === 'info', `spirit: ${JSON.stringify(spirit)}`);
  assert(checks[0].severity === 'critical', 'most severe first');
  const qol = await session.diagnoseBuild('qol');
  assert(qol.length === 1 && qol[0].message === '70 Spirit unreserved', `qol focus: ${JSON.stringify(qol)}`);

  // Crit, accuracy and Resolute Technique only where the main skill's damage depends on them.
  const offense = async (gem?: string, statSet?: number): Promise<string> => {
    if (gem !== undefined) {
      const groupIndex = (await session.listSkillGroups()).find((g) => g.isMainGroup)!.index;
      await bridge.send({ cmd: 'replaceSocketGroup', groupIndex, gems: [{ name: gem, level: 20, quality: 0 }] });
      if (statSet !== undefined) await session.setMainSkill(groupIndex, 1, statSet);
    }
    return (await session.diagnoseBuild('offense')).map((c) => `${c.message} -> ${c.suggestion}`).join('\n');
  };
  const bow = await offense();
  assert(/^Low hit chance \(87%\)/m.test(bow) && /accuracy/i.test(bow), `attack: ${bow}`);
  await session.loadBuild(poe2FixtureXml(env, ['200% increased Critical Hit Chance']));
  const critBow = await offense();
  assert(/crit/i.test(critBow) && /Resolute Technique/.test(critBow), `attack with some crit: ${critBow}`);
  const spark = await offense('Spark');
  assert(/^Low critical hit chance/m.test(spark) && !/Resolute Technique|accuracy|hit chance \(100/i.test(spark), `hit spell: ${spark}`);
  const drain = await offense('Essence Drain', 2); // its damage over time; set 1 is the projectile's hit
  const { base: drainStats } = await session.probe({ stats: ['CritChance', 'TotalDot', 'TotalDPS'], variants: [] });
  assert(Number(drainStats.CritChance) > 5 && Number(drainStats.TotalDot) > 0, `Essence Drain stats: ${JSON.stringify(drainStats)}`);
  assert(!/crit|hit chance|accuracy|Resolute Technique/i.test(drain), `damage over time skill: ${drain}`);

  // Ailments gain from crits (PoB-PoE2 bases them on the hit, and does not model "only crits inflict") unless a mod says they never do.
  const poisonMods = ['100% chance to Poison on Hit', '2000% increased Magnitude of Poison you inflict', '200% increased Critical Hit Chance', 'All Damage from Hits Contributes to Poison Magnitude'];
  for (const [mod, wanted] of [['', true], ['Non-Critical Hits cannot inflict Ailments', true], ['Ailments never count as being from Critical Hits', false]] as const) {
    await session.loadBuild(poe2FixtureXml(env, [...poisonMods, ...(mod ? [mod] : [])]));
    const text = await offense();
    const { base } = await session.probe({ stats: ['CritChance', 'TotalDPS', 'TotalDotDPS'], variants: [] });
    assert(Number(base.TotalDotDPS) > 4 * Number(base.TotalDPS) && Number(base.CritChance) > 5, `poison stats: ${JSON.stringify(base)}`);
    assert(/^Low critical hit chance/m.test(text) === wanted && /^Low hit chance \(87%\)/m.test(text), `poison, "${mod}": ${text}`);
  }

  // Ground dropped while moving is in TotalDotDPS too, and depends on neither.
  await session.loadBuild(poe2FixtureXml(env, ['200% increased Critical Hit Chance', 'Drops Burning Ground while moving, dealing 2000000 Fire Damage per second for 4 seconds']));
  const burning = await offense();
  const { base: burningStats } = await session.probe({ stats: ['CritChance', 'HitChance', 'TotalDPS', 'BurningGroundDPS', 'TotalDotDPS'], variants: [] });
  assert(Number(burningStats.CritChance) > 5 && Number(burningStats.BurningGroundDPS) > 9 * Number(burningStats.TotalDPS), `burning ground stats: ${JSON.stringify(burningStats)}`);
  assert(!/crit|hit chance|accuracy|Resolute Technique/i.test(burning), `burning ground: ${burning}`);

  // Spirit reserved past the pool: critical, category resources, under every focus.
  await session.loadBuild(poe2FixtureXml(env, ['-80 to Spirit']));
  for (const focus of [undefined, 'defense', 'offense', 'qol', 'balance']) {
    const over = await session.diagnoseBuild(focus);
    const crit = over.find((c) => /^Spirit is over-reserved by 10$/.test(c.message));
    assert(crit?.severity === 'critical' && crit.category === 'resources' && over[0] === crit, `over-reserved (${focus}): ${JSON.stringify(over)}`);
  }
  assert(!(await session.diagnoseBuild('qol')).some((c) => /Spirit unreserved/.test(c.message)), 'no unreserved note then');
  log('  ok');
}

/** Output keys PoB-PoE2's calculations write (output.X / output["X"] in its Modules), for build-dependent keys. */
function sourceOutputKeys(): Set<string> | null {
  const roots = [process.env.POB2_SOURCE_PATH, env.paths.pobPath].filter((r): r is string => !!r);
  for (const root of roots) {
    for (const dir of [path.join(root, 'src', 'Modules'), path.join(root, 'Modules')]) {
      if (!existsSync(dir)) continue;
      const keys = new Set<string>();
      for (const f of readdirSync(dir).filter((n) => /^Calc.*\.lua$/.test(n))) {
        const src = readFileSync(path.join(dir, f), 'utf8');
        for (const m of src.matchAll(/output(?:\.([A-Za-z]+)|\["([A-Za-z]+)"\])\s*=/g)) keys.add(m[1] ?? m[2]);
        // Keys written per element / resource / ailment: output[elem.."Resist"], output["Missing"..elem.."Resist"], output[ailment.."DPS"], ...
        for (const m of src.matchAll(/output\[(?:"([A-Za-z]*)"\s*\.\.\s*)?(\w+)\s*\.\.\s*"([A-Za-z]+)"\]\s*=/g)) {
          for (const part of ['Physical', 'Fire', 'Cold', 'Lightning', 'Chaos', 'Life', 'Mana', 'EnergyShield', 'Spirit', 'Bleed', 'Poison', 'Ignite']) {
            keys.add(`${m[1] ?? ''}${part}${m[3]}`);
          }
        }
      }
      return keys;
    }
  }
  return null;
}

async function test4Categories(bridge: LuaBridge): Promise<void> {
  log('Test 4: get_stats categories on PoE2');
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  const comparison = compareStatKeys('poe2');
  const all = [...new Set([...Object.values(POE2_STAT_CATEGORIES).flat(), ...comparison])];
  const { base } = await session.probe({ stats: all, variants: [] });
  const source = sourceOutputKeys();
  assert(source, 'PoB-PoE2 Modules found (POB2_SOURCE_PATH or POB2_PATH)');
  // Removed from PoB-PoE2 in 0.27; older versions still report it.
  const removed = ['CorruptingBloodDPS'];
  const missing = all.filter((k) => (base[k] === null || base[k] === undefined) && !source.has(k) && !removed.includes(k));
  assert(missing.length === 0, `keys neither reported nor written by PoB-PoE2: ${missing.join(', ')}`);
  for (const k of ['SpellSuppressionChance', 'AttackDodgeChance', 'SpellDodgeChance', 'Ward', 'ElementalMaximumHitTaken', 'PhysicalDPS']) {
    assert(!all.includes(k), `PoE1-only key ${k} is not a PoE2 category key`);
  }
  for (const k of ['Spirit', 'SpiritUnreserved', 'DeflectChance', 'StunThreshold', 'MissingFireResist', 'EvadeChance']) {
    assert(typeof base[k] === 'number', `${k} reported: ${base[k]}`);
  }
  assert(POE2_STAT_CATEGORIES.resources === RESOURCE_STATS && RESOURCE_STATS.includes('Spirit'), 'resources');
  const defaults = await session.getStats();
  for (const key of ['LifeLeechRateTotal', 'ManaLeechRateTotal', 'EnergyShieldLeechRateTotal']) {
    assert(POE2_STAT_CATEGORIES.sustain.includes(key) && comparison.includes(key) && defaults[key] === 0, `${key} in sustain, comparisons and diffs`);
  }
  log(`  ok (${all.length} keys, ${all.filter((k) => typeof base[k] === 'number').length} reported for the fixture)`);
}

interface ToolResult { content?: { type: string; text: string }[]; isError?: boolean }

async function campaignChecks(
  call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>,
  exportXml: () => Promise<ToolResult>,
): Promise<void> {
  const xml = releaseXml;
  const campaign = async () => (await call('get_config', { detail: 'campaign' })).campaign;
  const res = ['FireResist', 'ColdResist', 'LightningResist'];
  const stats = async () => (await call('get_stats', { stats: [...res, 'Spirit', 'Life', 'Mana', 'Str'] })).stats;
  const fresh = await call('new_build', { className: 'Shadow' });
  const fire = "Act 4 - Ngamahu's Test";
  assert(fresh.campaign.rewards[fire] === 'None', 'no choice inferred for a blank build');
  const baseline = await call('load_build', { source: xml });
  const before = await stats();
  deepStrictEqual(res.map((k) => before[k]), [-50, -50, -50]);
  assert(before.Spirit === 100 && baseline.campaign.resistancePenalty === -60, 'PoB defaults and penalty');
  const all = await campaign();
  assert(!('disabledFixed' in all) && !('disabledFixed' in baseline.campaign), 'no disabled list on a default build');
  const full = (await call('get_config')).sections['Quest Rewards'];
  deepStrictEqual(all.rewards.map((r: any) => r.key), full.map((r: any) => r.key));
  for (const row of all.rewards) {
    const entry = full.find((r: any) => r.key === row.key);
    deepStrictEqual(row.value, entry.value);
    if (row.stat) assert(baseline.campaign.rewards[row.label] === row.stat, row.key);
    else deepStrictEqual(row.validValues, entry.validValues.map((v: any) => v.val));
  }

  // Re-serialized XML can encode apostrophes, line breaks and tabs numerically.
  const example = '<Notes><![CDATA[<Input name="questExample&#39;s Test"/>]]></Notes>';
  const source = xml.replace('</Build>', '</Build>' + example).replace('<ConfigSet id="1" title="Default"/>', [
    '<ConfigSet id="1" title="Default">',
    '<Input name="questAct 4Halls Of The DeadNgamahu&#39;s Test" string="+5% to Fire Resistance"/>',
    '<Input name="questAct 4Halls Of The DeadTasalio&#x27;s Test" string="+5% to Cold Resistance"/>',
    '<Input name="questAct 4Halls Of The DeadTawhoa&apos;s Test" string="+5% to Lightning Resistance"/>',
    '<Input name="questAct 2Valley of the TitansMedallion" string="30% increased Charm Charges Gained&#10;&#x9;+1 Charm Slot"/>',
    '<Input name="questAct 1FreythornKing In The Mists" boolean="false"/>',
    '</ConfigSet>',
  ].join('\n'));
  const loaded = await call('load_build', { source });
  assert(loaded.campaign.rewards[fire] === '+5% to Fire Resistance', 'saved Act 4 choice');
  assert(loaded.campaign.rewards['Act 1 - King In The Mists'] === 'Disabled', 'disabled reward');
  assert(loaded.campaign.rewards['Act 2 - Medallion'] === '30% increased Charm Charges Gained\n\t+1 Charm Slot', 'multiline reward');
  const saved = await stats();
  deepStrictEqual(res.map((k) => saved[k]), [-45, -45, -45]);
  assert(saved.Spirit === 70, 'disabled Spirit is excluded');
  assert((await exportXml()).content![0].text.includes('questExample&amp;#39;s Test'), 'preserve literal XML in notes');
  const key = all.rewards.find((r: any) => r.label === fire).key;
  const options = {
    [key]: '+5 to Strength', 'questInterlude 2QimahSeven Pillars': '+5% to all Elemental Resistances',
    'questAct 4Eye of HinekoraSilent Hall': false, 'questInterlude 2Khari CrossingMolten Shrine': false,
  };
  const probe = await call('evaluate_changes', { stats: res, rankBy: 'FireResist', variants: [{ config: options }] });
  deepStrictEqual(res.map((k) => probe.results[0].delta[k]), [0, 5, 5]);
  deepStrictEqual(await stats(), saved);
  await call('set_config', { options });
  const changed = await stats();
  deepStrictEqual(res.map((k) => changed[k]), [-45, -40, -40]);
  assert(changed.Str === saved.Str + 5 && changed.Life < saved.Life && changed.Mana < saved.Mana, 'alternative and fixed rewards');
  assert((await campaign()).rewards.find((r: any) => r.key === key).value === '+5 to Strength', 'live choice');
  await call('undo_last_change');
  deepStrictEqual(await stats(), saved);
  await call('set_config', { options: { resistancePenalty: -30 } });
  assert((await campaign()).resistancePenalty === -30 && (await stats()).FireResist === -15, 'Act 4 penalty and selected bonus');
  deepStrictEqual((await call('reset_build')).campaign, loaded.campaign);
  await call('load_build', { source: (await exportXml()).content![0].text });
  deepStrictEqual(await stats(), saved);

  // Model an import without quest_stats. Keep the chosen rewards and a non-default penalty.
  const fixed: FixedCampaignReward[] = all.rewards.filter((r: any) => r.stat)
    .map(({ key, label, area, stat }: FixedCampaignReward) => ({ key, label, area, stat }));
  const off = Object.fromEntries(fixed.map(({ key }) => [key, false]));
  await call('set_config', { options: { ...off, resistancePenalty: -30 } });
  const imported = await call('load_build', { source: (await exportXml()).content![0].text });
  const disabled = await campaign();
  const help = 'set_config({ enableFixedCampaignRewards: true })';
  for (const view of [imported.campaign, disabled]) {
    deepStrictEqual(view.disabledFixed, fixed);
    assert(view.note.includes(help) && view.note.includes('disabled'), 'explain how to enable fixed rewards');
  }
  const missing = await stats();
  deepStrictEqual(res.map((k) => missing[k]), [-25, -25, -25]);
  // PoB-PoE2 reports 1 Spirit for this fixture without any Spirit rewards.
  assert(missing.Spirit === 1 && missing.Life === 570, 'load honors disabled Spirit and Life');
  const warnings = async (focus: string) => (await call('diagnose_build', { focus })).checks
    .filter((c: any) => /fixed campaign rewards/i.test(c.message));
  for (const focus of ['defense', 'offense', 'qol', 'balance']) {
    const checks = await warnings(focus);
    assert(checks.length === 1 && checks[0].severity === 'warning' && checks[0].suggestion.includes(help), focus);
    for (const { label, stat } of fixed) assert(checks[0].message.includes(label) && checks[0].message.includes(stat), label);
  }
  const enable = { enableFixedCampaignRewards: true };
  const report = fixed.map(({ key, label, stat }) => ({ key, label, stat }));
  const enabled = await call('set_config', enable);
  deepStrictEqual(enabled.enabledCampaignRewards, report);
  deepStrictEqual(res.map((k) => enabled.diff.defense[k].delta), [10, 10, 10]);
  assert(enabled.diff.resources.Spirit.delta === before.Spirit - missing.Spirit && enabled.keyDeltas.Life === before.Life - missing.Life, 'Spirit and Life diff');
  const restored = await campaign();
  assert(!('disabledFixed' in restored) && restored.resistancePenalty === -30, 'all fixed rewards enabled, penalty kept');
  deepStrictEqual(restored.rewards, disabled.rewards.map((r: any) => r.stat ? { ...r, value: true } : r));
  deepStrictEqual(await warnings('balance'), []);
  const restoredStats = await stats();
  assert(restoredStats.Spirit === before.Spirit && restoredStats.Life === before.Life, 'Spirit and Life restored');
  const restoredXml = (await exportXml()).content![0].text;
  const again = await call('set_config', enable);
  assert(again.unchanged && again.keyDeltas.Life === 0, 'already enabled is a no-op');
  deepStrictEqual(again.enabledCampaignRewards, []);
  deepStrictEqual(again.diff, {});
  await call('undo_last_change');
  deepStrictEqual(await campaign(), disabled);
  deepStrictEqual(await stats(), missing);

  const partial = await call('set_config', { ...enable, options: { [fixed[0].key]: false, [fixed[1].key]: true } });
  deepStrictEqual(partial.enabledCampaignRewards, report.slice(1));
  deepStrictEqual((await campaign()).disabledFixed, fixed.slice(0, 1));
  await call('undo_last_change');
  deepStrictEqual(await campaign(), disabled);
  await call('load_build', { source: restoredXml });
  deepStrictEqual(await campaign(), restored);
  deepStrictEqual(await stats(), restoredStats);
}

/** Campaign rewards as passive tree nodes (PoB-PoE2 0.27): listed by node id, off until allocated, free. */
async function treeCampaignChecks(
  call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>,
  exportXml: () => Promise<ToolResult>,
): Promise<void> {
  const xml = releaseXml;
  const campaign = async () => (await call('get_config', { detail: 'campaign' })).campaign;
  const res = ['FireResist', 'ColdResist', 'LightningResist'];
  const stats = async () => (await call('get_stats', { stats: [...res, 'Spirit', 'Life', 'Mana', 'Str', 'CharmLimit'] })).stats;
  const fire = 'Tattoo of Ngamahu';

  // A tree without reward nodes: said so, nothing invented.
  const old = await call('load_build', { source: plainXml });
  deepStrictEqual(old.campaign.rewards, {});
  assert(/tree 0_5 has none.*convert_tree_to_latest/.test(old.campaign.note), `0_5 note: ${old.campaign.note}`);
  const converted = await call('convert_tree_to_latest');
  assert(/enableFixedCampaignRewards/.test(converted.campaignNote ?? ''), `conversion note: ${JSON.stringify(converted).slice(0, 400)}`);
  assert((await call('new_build', { className: 'Shadow' })).campaign.rewards[fire] === 'None', 'no choice inferred for a blank build');

  // Loaded as PoB has it: nothing allocated, every fixed reward listed as disabled.
  const loaded = await call('load_build', { source: xml });
  const missing = await stats();
  deepStrictEqual(res.map((k) => missing[k]), [-60, -60, -60]);
  assert(missing.Spirit === 0 && missing.Life === 570 && loaded.campaign.resistancePenalty === -60, `nothing allocated: ${JSON.stringify(missing)}`);
  const disabled = await campaign();
  const fixed = disabled.rewards.filter((r: any) => r.stat).map(({ node, label, stat }: any) => ({ node, label, stat }));
  const choices = disabled.rewards.filter((r: any) => !r.stat);
  assert(fixed.length > 0 && choices.length > 0 && disabled.rewards.every((r: any) => Number.isInteger(r.node) && r.key === undefined), 'rows by node id');
  const help = 'set_config({ enableFixedCampaignRewards: true })';
  for (const view of [loaded.campaign, disabled]) {
    deepStrictEqual(view.disabledFixed, fixed);
    assert(view.note.includes(help), 'explain how to enable fixed rewards');
  }
  for (const row of choices) {
    assert(row.value === 'None' && row.validValues[0] === 'None' && row.stats.length === row.validValues.length - 1 &&
      new Set(row.validValues).size === row.validValues.length, `distinct options: ${JSON.stringify(row)}`);
  }
  const warnings = async (focus: string) => (await call('diagnose_build', { focus })).checks.filter((c: any) => /fixed campaign rewards/i.test(c.message));
  for (const focus of ['defense', 'offense', 'qol', 'balance']) {
    const checks = await warnings(focus);
    assert(checks.length === 1 && checks[0].severity === 'warning' && checks[0].suggestion.includes(help), focus);
    for (const { label, stat } of fixed) assert(checks[0].message.includes(label) && checks[0].message.includes(stat), label);
  }

  // One step enables them with explicit options; one undo takes both back.
  const points = async () => (await call('get_passive_tree')).summary;
  const pointsBefore = await points();
  const enabled = await call('set_config', { enableFixedCampaignRewards: true, options: { resistancePenalty: -30 } });
  deepStrictEqual(enabled.enabledCampaignRewards, fixed);
  const restoredStats = await stats();
  deepStrictEqual(res.map((k) => restoredStats[k]), [-15, -15, -15]);
  assert(restoredStats.Spirit === 110 && restoredStats.Life === 649 && enabled.keyDeltas.Life === 79, `enabled: ${JSON.stringify(restoredStats)}`);
  const pointsAfter = await points();
  assert(Number.isInteger(pointsBefore.totalPoints) && pointsAfter.totalPoints === pointsBefore.totalPoints, `rewards cost no point: ${JSON.stringify([pointsBefore, pointsAfter])}`);
  const restored = await campaign();
  assert(!('disabledFixed' in restored) && restored.resistancePenalty === -30, 'all fixed rewards enabled');
  deepStrictEqual(restored.rewards, disabled.rewards.map((r: any) => (r.stat ? { ...r, value: true } : r)));
  deepStrictEqual(await warnings('balance'), []);
  const again = await call('set_config', { enableFixedCampaignRewards: true });
  assert(again.unchanged, 'already enabled is a no-op');
  deepStrictEqual(again.enabledCampaignRewards, []);
  const restoredXml = (await exportXml()).content![0].text;
  await call('undo_last_change');
  deepStrictEqual(await campaign(), disabled);
  deepStrictEqual(await stats(), missing);
  await call('load_build', { source: restoredXml });
  deepStrictEqual(await campaign(), restored);
  deepStrictEqual(await stats(), restoredStats);

  // Choices: a what-if, allocated with an option, switched, undone, exported.
  const row = choices.find((r: any) => r.label === fire);
  const [, strength, fireRes] = row.validValues as string[];
  const pick = { allocate: [row.node], attributes: [{ node: row.node, attribute: fireRes }] };
  const probe = await call('evaluate_changes', { stats: [...res, 'Str'], rankBy: 'FireResist', variants: [pick] });
  deepStrictEqual([...res, 'Str'].map((k) => probe.results[0].delta[k] ?? 0), [5, 0, 0, 0]);
  deepStrictEqual(await stats(), restoredStats);
  const allocation = await call('allocate_nodes', { nodes: [row.node], attributes: pick.attributes });
  const compact = await call('get_passive_tree');
  const full = await call('get_passive_tree', { detail: 'full' });
  for (const nodes of [allocation.added, compact.allocatedNodes, full.allocatedNodes]) {
    assert(nodes.find((n: any) => n.id === row.node)?.choice === fireRes, `the option in each reply: ${JSON.stringify(nodes).slice(0, 300)}`);
  }
  assert((await campaign()).rewards.find((r: any) => r.node === row.node).value === fireRes, 'chosen option');
  assert((await stats()).FireResist === restoredStats.FireResist + 5, 'chosen stats');
  await call('set_attribute_nodes', { nodes: [{ node: row.node, attribute: strength }] });
  const switched = await stats();
  assert(switched.FireResist === restoredStats.FireResist && switched.Str === restoredStats.Str + 5, 'switched stats');
  await call('load_build', { source: (await exportXml()).content![0].text });
  assert((await campaign()).rewards.find((r: any) => r.node === row.node).value === strength, 'choice survives an export');
  deepStrictEqual(await stats(), switched);

  // Options an older PoB saved: PoB ignores them, the views say so.
  const saved = xml.replace('<ConfigSet id="1" title="Default"/>', '<ConfigSet id="1" title="Default">' +
    '<Input name="questAct 4Halls Of The DeadNgamahu&#39;s Test" string="+5% to Fire Resistance"/></ConfigSet>');
  assert(saved !== xml, 'Release.xml edit');
  const legacy = await call('load_build', { source: saved });
  deepStrictEqual(legacy.campaign.ignoredOptions, [{ key: "questAct 4Halls Of The DeadNgamahu's Test", value: '+5% to Fire Resistance' }]);
  assert(/older Path of Building/.test(legacy.campaign.note) && legacy.campaign.rewards[fire] === 'None', 'ignored options are named, not applied');
  deepStrictEqual(await stats(), missing);
}

async function campaignReplay(bridge: LuaBridge): Promise<void> {
  log('Campaign rewards: validation, journal and crash replay');
  const session = new BuildSession(bridge);
  await session.loadBuild(onTree ? releaseXml : fixtureXml);
  const { rewards } = (await session.getCampaignConfig()).campaign;
  const fixed = rewards.filter((r) => r.stat);
  // On the tree every reward starts disabled.
  if (!onTree) await session.setConfigWithUndo(Object.fromEntries(fixed.map(({ key }) => [key, false])));
  await session.loadBuild(await session.exportXML());
  for (const options of [{ unknownKey: true }, { [onTree ? 'resistancePenalty' : fixed[0].key!]: 'yes' }]) {
    await unchanged('invalid merged options', session, bridge, () =>
      expectUserError('invalid config', () => session.setConfigWithUndo(options, true), /config key/));
  }
  assert(bridge.committedCount() === 0, 'no rejected commands journaled');
  const result = await session.setConfigWithUndo({ resistancePenalty: -30 }, true);
  assert(result.enabledCampaignRewards?.length === fixed.length, 'all fixed rewards enabled');
  const committed = await session.getCampaignConfig();
  assert(committed.campaign.resistancePenalty === -30, 'explicit penalty applied');
  await unchanged('already enabled', session, bridge, () => session.setConfigWithUndo({}, true));
  assert(session.undoStackDepth() === 1 && bridge.committedCount() === 1, 'one undo and one journal entry');
  const pid = bridge.getPid();
  assert(pid !== undefined && bridge.isRunning(), 'test engine running');
  process.kill(pid, 'SIGKILL');
  const deadline = Date.now() + 10_000;
  while (bridge.isRunning() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  await rejects(session.getStats(), EngineRestartedError);
  deepStrictEqual(await session.getCampaignConfig(), committed);
  sameStats(await session.getStats(), result.after, 'campaign crash replay');
}

async function test5Mcp(): Promise<void> {
  log('Test 5: end to end over MCP (game: poe2)');
  for (const t of ['toggle_buffs', 'simulate_scenario', 'compare_scenarios', 'list_scenarios', 'diagnose_build', 'get_stats']) {
    assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  }
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-presets-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-presets-test', version: '0.0.0' });
  await client.connect(transport);
  const raw = async (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name, arguments: args })) as ToolResult;
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const r = await raw(name, { game: 'poe2', ...args });
    const text = r.content?.[0]?.text ?? '';
    if (r.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as Record<string, any>;
  };
  try {
    const tools = (await client.listTools()).tools;
    const tagOf = (name: string) => tools.find((t) => t.name === name)?.description?.match(/^\[[^\]]+\]/)?.[0];
    for (const t of ['simulate_scenario', 'diagnose_build', 'toggle_buffs']) assert(tagOf(t) === '[PoE1+PoE2]', `${t} tag`);
    // list_scenarios needs no engine: one game, or both games' presets, each with its game.
    const one = JSON.parse((await raw('list_scenarios', { game: 'poe2' })).content![0].text);
    assert(one.game === 'poe2' && one.count === 6 && one.scenarios.some((s: any) => s.name === 'boss_debuffed'), `list poe2: ${JSON.stringify(one).slice(0, 200)}`);
    const both = JSON.parse((await raw('list_scenarios', {})).content![0].text);
    assert(both.count === 12 && both.scenarios.filter((s: any) => s.name === 'mapping').map((s: any) => s.game).join() === 'poe1,poe2',
      `list both: ${both.count}`);

    await call('load_build', { source: fixtureXml });
    assert(tools.find((t) => t.name === 'get_config')?.description?.slice(0, 100).includes('detail: "raw"'), 'raw view advertised');
    const exportXml = () => raw('export_build', { game: 'poe2', format: 'xml' });
    const before = await exportXml();
    assert(!before.isError && before.content?.[0].text.includes('<PathOfBuilding2>'), 'PoE2 export');
    const full = await raw('get_config', { game: 'poe2' });
    const compact = await raw('get_config', { game: 'poe2', detail: 'raw' });
    assert(!full.isError && !compact.isError, 'config views');
    const config = JSON.parse(full.content![0].text);
    assert(Object.keys(config.sections).length > 0, 'config metadata included by default');
    deepStrictEqual(JSON.parse(compact.content![0].text), { raw: config.raw });
    const fullBytes = Buffer.byteLength(full.content![0].text);
    const rawBytes = Buffer.byteLength(compact.content![0].text);
    log(`  config: ${fullBytes} bytes full, ${rawBytes} raw`);
    assert(rawBytes * 5 < fullBytes, 'raw should save at least 80%');
    assert((await raw('get_config', { game: 'poe2', detail: 'names' })).isError, 'invalid config view refused');
    deepStrictEqual(await exportXml(), before);
    const sim = await call('simulate_scenario', { scenario: 'boss_debuffed' });
    assert(sim.scenario === 'boss_debuffed' && sim.appliedOptions.conditionEnemyShocked === true && sim.keyDeltas.CombinedDPS > 0,
      `simulate_scenario: ${JSON.stringify(sim).slice(0, 300)}`);
    const cmp = await call('compare_scenarios', { scenarios: ['mapping', 'uber_boss'] });
    assert(cmp.scenarios.length === 2 && cmp.scenarios.every((s: any) => s.keyStats), 'compare_scenarios');
    const refused = await raw('simulate_scenario', { game: 'poe2', scenario: 'delirium' });
    assert(refused.isError && /Path of Exile 1 preset/.test(refused.content![0].text), 'delirium refused over MCP');
    const buffs = await call('toggle_buffs', { buffs: { charms: true, enemyShocked: true } });
    deepStrictEqual(await call('get_config', { detail: 'raw' }), { raw: (await call('get_config', { detail: 'full' })).raw });
    assert(buffs.keyDeltas && typeof buffs.keyDeltas.CombinedDPS === 'number', 'toggle_buffs');
    const diag = await call('diagnose_build', {});
    assert(diag.checks.some((c: any) => /below its maximum of 75%/.test(c.message)) && !diag.checks.some((c: any) => /suppression/i.test(c.message)),
      'diagnose_build');
    const stats = await call('get_stats', { categories: ['defense', 'resources'] });
    assert(stats.resources.Spirit === 100 && stats.resources.SpiritUnreserved === 70 && stats.defense.StunThreshold > 0, `get_stats: ${JSON.stringify(stats)}`);
    assert(stats.defense.SpellSuppressionChance === undefined && stats.defense.MissingFireResist === 125, 'PoE2 defense keys');
    // Lightning Arrow's projectile deals physical damage. Its beam cannot leech from physical hits.
    await call('load_build', { source: plainXml });
    await call('set_main_skill', { group: 2, statSet: 'Projectile' });
    const changed = await call('set_config', { options: { customMods: [
      'Leech 5% of Physical Attack Damage as Life', 'Leech 2% of Physical Attack Damage as Mana', 'Gain 5 Life per Enemy Hit with Attacks',
    ].join('\n') } });
    const { sustain } = await call('get_stats', { categories: ['sustain'] });
    assert(sustain.LifeLeechRateTotal > 0 && sustain.ManaLeechRateTotal > 0 && sustain.LifeLeechGainRate > sustain.LifeLeechRateTotal,
      `leech and gain on hit are distinct: ${JSON.stringify(sustain)}`);
    for (const key of ['LifeLeechRateTotal', 'ManaLeechRateTotal']) {
      assert(changed.diff.sustain[key]?.delta === sustain[key], `set_config reports the change from zero for ${key}`);
    }
    await (onTree ? treeCampaignChecks : campaignChecks)(call, exportXml);
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

async function main(): Promise<void> {
  await test1Keys();
  for (const test of [test2Scenarios, test3Diagnostics, test4Categories, campaignReplay]) {
    const bridge = new LuaBridge(env.paths, 120_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  }
  await test5Mcp();
  log('All PoE2 preset / diagnostics / get_stats tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
