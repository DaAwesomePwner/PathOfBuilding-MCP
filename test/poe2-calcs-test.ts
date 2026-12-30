// The `calcs` block of get_skill_breakdown (lua/calcs-summary.lua with
// lua/poe2/calcs.lua) on Path of Building Community (PoE2) (POB2_PATH; skipped
// without it, failed with REQUIRE_POB=1) and the fixture
// test/fixtures/poe2/Core.xml: group 1 Mirage Deadeye (granted by Tree:5817),
// group 2 (main) Lightning Arrow on stat set 2 "Beam".
//
//   1. Lightning Arrow: skill with stat set and weapon set, hit entries
//      multiply to PoB's own output (gained damage too), the enemy's
//      multiplier is PoB's.
//   2. Essence Drain on both stat sets: a hit channel, a dot channel.
//   3. activeGem: a group of two skills and a disabled gem before them.
//   4. Levels: past the table's end, levels inherited from the supported skill.
//   5. Affinities: active and below the threshold, with the slots PoB counts.
//   6. Skills without numbers: minions, curses (and their curse slot), a
//      disabled group, no active skill.
//   7. The Calcs tab's own skill and stat set do not matter.
//   8. The weapon set a skill uses.
//   9. Reading changes nothing: export, undo stack, probe fingerprint.
//   10. A sparse level table, and a build without a socket group.
//   11. convertedFrom names what really added damage: gains come from what a
//      type has after conversion. PoB's rounding is its own factor.
//   12. Affinity slots on weapon sets 2 and 3.
//   13. Projectiles: the count is shown and not multiplied into the DPS
//      (Lightning Arrow, Spark, Blazing Vortex per stat set), Barrage's
//      repeats are a DPS multiplier, melee and damage over time have none of
//      it, and diffCalcs compares it.
//   14. Projectiles fired one after another without Barrage's repeats, which
//      PoB counts in the DPS: no skill of PoB-PoE2 0.28 does that, so a
//      temporary mirror of the install has a custom modifier for it.
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { BuildSession, type SkillBreakdown } from '../src/build-session.js';
import { diffCalcs, type CalcsDamageEntry, type SkillCalcs } from '../src/compare-calcs.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const MAIN = 2;
const TYPES = ['Physical', 'Lightning', 'Cold', 'Fire', 'Chaos'];

function log(message: string): void {
  console.log(message);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function same(got: unknown, want: unknown, label: string): void {
  assert(isDeepStrictEqual(got, want), `${label}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
/** The entry's factors multiply to `result` within 0.5%. */
function multiplies(e: CalcsDamageEntry | undefined, result: unknown, label: string): void {
  assert(e && e.base !== undefined && e.incPct !== undefined && e.moreMult !== undefined && e.effMult !== undefined, `${label}: ${JSON.stringify(e)}`);
  const product = e.base * (1 + e.incPct / 100) * e.moreMult * (e.dotMulti ?? 1) * (e.auraMult ?? 1) * (e.conversionMult ?? 1) * (e.hitMult ?? 1) * (e.rollMult ?? 1) * (e.roundingMult ?? 1) * e.effMult;
  assert(typeof result === 'number' && result > 0 && Math.abs(product / result - 1) <= 0.005 && Math.abs(e.result / result - 1) <= 0.0001,
    `${label}: product ${product}, entry ${e.result}, PoB ${String(result)}: ${JSON.stringify(e)}`);
}

interface Live {
  session: BuildSession;
  read: () => Promise<SkillBreakdown & { calcs: SkillCalcs }>;
}
const fixtureXml = readFileSync(env.fixturePath, 'utf8');

async function testGainSources({ session, read }: Live): Promise<void> {
  log('Test 11: where converted and gained damage comes from');
  await session.loadBuild(fixtureXml);
  await session.createSocketGroup({ gems: [{ name: 'Spark' }], setAsMain: true });
  const sources = async (...mods: string[]): Promise<Record<string, string[] | undefined>> => {
    await session.setConfigWithUndo({ customMods: mods.join('\n') });
    const { types } = (await read()).calcs.damage!.hit!;
    for (const [type, entry] of Object.entries(types)) multiplies(entry, entry.result, `${mods.join(', ')}: ${type}`);
    return Object.fromEntries(Object.entries(types).map(([type, entry]) => [type, entry.convertedFrom]));
  };
  const gains = ['Gain 8% of Cold Damage as Extra Chaos Damage', 'Gain 8% of Lightning Damage as Extra Chaos Damage'];
  same(await sources('100% of Lightning Damage Converted to Cold Damage', ...gains), { Cold: ['Lightning'], Chaos: ['Cold'] }, 'all lightning converted');
  same(await sources('50% of Lightning Damage Converted to Cold Damage', ...gains), { Lightning: undefined, Cold: ['Lightning'], Chaos: ['Lightning', 'Cold'] }, 'half of the lightning converted');
  same(await sources(...gains), { Lightning: undefined, Chaos: ['Lightning'] }, 'no cold damage');
  same(await sources('Gain 5% of Damage as Extra Damage of all Elements'), { Lightning: ['Lightning'], Cold: ['Lightning'], Fire: ['Lightning'] }, 'gain of the same type');
  await session.setConfigWithUndo({ customMods: '' });
  const plain = (await read()).calcs.damage!.hit!.types.Lightning;
  assert(plain.rollMult === undefined && plain.roundingMult !== undefined && Math.abs(plain.roundingMult - 1) < 0.01, `rounding: ${JSON.stringify(plain)}`);
  log('PASS');
}

async function testAffinitySlots({ session, read }: Live): Promise<void> {
  log('Test 12: Affinity slots by weapon set');
  await session.loadBuild(fixtureXml);
  const { latestTreeVersion } = await session.getBuildInfo();
  const exported = await session.exportXML();
  // An older PoB-PoE2 has two weapon sets and saves the one in use as a flag.
  const numeric = /<ItemSet [^>]*weaponSet="/.test(exported);
  const latest = exported.replace(/treeVersion="[^"]+"/g, `treeVersion="${latestTreeVersion}"`);
  const plain = ['Rarity: RARE', 'Kin Loop', 'Ruby Ring', 'Item Level: 70', 'Grants Moderate Vitae Affinity'].join('\n');
  const tagged = ['Rarity: RARE', 'Kin Bow', 'Recurve Bow', 'Item Level: 70', '{tags:life}+40 to maximum Life'].join('\n');
  for (const set of numeric ? [1, 2, 3] : [1, 2]) {
    const slot = ['Weapon 1', 'Weapon 1 Swap', 'Weapon 1 Set 3'][set - 1];
    const selected = numeric ? latest.replaceAll('weaponSet="1"', `weaponSet="${set}"`) : latest.replaceAll('useSecondWeaponSet="false"', `useSecondWeaponSet="${set === 2}"`);
    // The fixture's bow in the slot on load, so that PoB keeps Lightning Arrow in that set.
    await session.loadBuild(selected.replace(/<Slot [^>]*\/>/g, (tag) => (tag.includes(`name="${slot}"`) ? tag.replace('itemId="0"', 'itemId="1"') : tag)));
    await session.swapItemWithDiff(slot, tagged);
    await session.swapItemWithDiff('Ring 1', plain);
    const { calcs } = await read();
    assert(calcs.skill?.weaponSet === set, `weapon set ${set}: ${JSON.stringify(calcs.skill)}`);
    assert(calcs.affinities?.length === 4 && calcs.affinities.every((a) => a.count === 1 && isDeepStrictEqual(a.slots, [slot])), `weapon set ${set}: ${JSON.stringify(calcs.affinities)}`);
  }
  log(`PASS (${numeric ? 3 : 2} weapon sets)`);
}

const DPS = ['AverageDamage', 'TotalDPS', 'CombinedDPS'] as const;
/** The projectile fields of a breakdown: its stats and its hit channel. */
function projectiles(b: SkillBreakdown & { calcs: SkillCalcs }) {
  const { projectileCount: count, projectilesCountedInDps: counted, dpsMultiplier, quantityMultiplier, note } = b.calcs.damage?.hit ?? {};
  return { stat: b.stats?.ProjectileCount, count, counted, dpsMultiplier, quantityMultiplier, note, dps: DPS.map((key) => b.stats?.[key]) };
}
const PER_PROJECTILE = /^DPS is per projectile, not multiplied by the projectile count .*does not assume that extra projectiles, overlaps, or copied or secondary projectile effects hit one target$/;

async function testProjectiles({ session, read }: Live, bridge: LuaBridge): Promise<void> {
  log('Test 13: projectiles and DPS multipliers');
  await session.loadBuild(fixtureXml);
  const mods = (text: string): Promise<unknown> => session.setConfigWithUndo({ customMods: text });
  /** `skill` with one and two more arrows (or projectiles): the count grows, the damage does not. */
  const grows = async (label: string, one: string, two: string): Promise<void> => {
    await mods('');
    const plain = projectiles(await read());
    assert(plain.count! >= 1 && plain.stat === plain.count && plain.counted === false && PER_PROJECTILE.test(plain.note ?? '') && plain.dpsMultiplier === undefined &&
      plain.quantityMultiplier === undefined, `${label}: ${JSON.stringify(plain)}`);
    for (const [text, more] of [[one, 1], [two, 2]] as const) {
      await mods(text);
      same(projectiles(await read()), { ...plain, stat: plain.count! + more, count: plain.count! + more }, `${label} with "${text}"`);
    }
    await mods('');
  };
  const ARROWS = ['Bow Attacks fire an additional Arrow', 'Bow Attacks fire 2 additional Arrows'] as const;
  for (const [set, label] of [[1, 'Projectile'], [2, 'Beam']] as const) {
    await session.setMainSkill(MAIN, 1, set);
    assert((await read()).calcs.note === undefined, `Lightning Arrow ${label}: a top-level note`);
    await grows(`Lightning Arrow ${label}`, ...ARROWS);
  }
  const make = async (name: string): Promise<number> => {
    await session.createSocketGroup({ gems: [{ name }], setAsMain: true });
    return (await session.getSkillBreakdown()).index;
  };
  await make('Spark');
  await grows('Spark', 'Skills fire an additional Projectile', 'Skills fire an additional Projectile\nSpells fire an additional Projectile');

  // Skills whose added projectiles become something else, or that take none.
  await session.setMainSkill(await make('Ice Shot'), 1, 2);
  const shards = projectiles(await read());
  assert(shards.counted === false && /^Modifiers that add projectiles do not apply to this skill or stat set\. DPS is per projectile/.test(shards.note ?? ''), `Ice Shot Shards: ${JSON.stringify(shards)}`);

  await session.setMainSkill(MAIN, 1, 1);
  await mods(`Modifiers to number of Projectiles instead apply to the number of targets Projectiles Split towards\n${ARROWS[1]}`);
  const splits = projectiles(await read());
  assert(splits.count === 1 && splits.counted === false && /^Projectiles added to this skill become splits instead\. DPS is per projectile/.test(splits.note ?? ''), `splits: ${JSON.stringify(splits)}`);
  await mods('');

  // Barrage: its repeats are in the DPS multiplier, the count is not.
  await make('Ice Shot');
  const alone = projectiles(await read());
  const before = (await read()).calcs;
  await session.createSocketGroup({ gems: [{ name: 'Barrage' }] });
  const barrage = projectiles(await read());
  assert(barrage.counted === false && barrage.count === 1 && barrage.dpsMultiplier! > 1 &&
    /^DPS includes the DPS multiplier \(dpsMultiplier, with Barrage's repeats\), but is not multiplied by the projectile count \(projectileCount\)/.test(barrage.note ?? ''), `Barrage: ${JSON.stringify(barrage)}`);
  assert(barrage.dps[0] === alone.dps[0] && Math.abs(Number(barrage.dps[1]) / Number(alone.dps[1]) / barrage.dpsMultiplier! - 1) < 1e-4, `Barrage DPS: ${JSON.stringify([alone, barrage])}`);
  const repeats = (await read()).calcs;
  await mods(ARROWS[1]);
  const arrows = (await read()).calcs;
  same(projectiles(await read()), { ...barrage, stat: 3, count: 3 }, 'Barrage with 2 more arrows');
  await mods('');

  // diffCalcs: { a, b } for equal builds, what differs otherwise.
  same(Object.keys(diffCalcs(repeats, structuredClone(repeats))), ['a', 'b'], 'equal builds');
  same((diffCalcs(repeats, arrows).damage as { hit: unknown }).hit, { projectileCount: { a: 1, b: 3 }, note: barrage.note }, 'another count');
  const buffed = (diffCalcs(before, repeats).damage as { hit: Record<string, unknown> }).hit;
  same([buffed.dpsMultiplier, buffed.note], [{ a: 1, b: barrage.dpsMultiplier }, { a: alone.note, b: barrage.note }], 'a DPS multiplier on one side');
  // The channel's note does not hide what its left out fields stand for.
  const always = structuredClone(before);
  delete always.damage!.hit!.hitChance;
  same((diffCalcs(before, always).damage as { hit: Record<string, unknown> }).hit.hitChance, { a: before.damage!.hit!.hitChance, b: 100 }, 'hitChance left out');

  // Blazing Vortex: the shot hits, its tornado deals damage over time only. (Loaded again: no Barrage.)
  await session.loadBuild(fixtureXml);
  await session.swapItemWithDiff('Weapon 1', ['Rarity: RARE', 'Vortex Bow', 'Recurve Bow', 'Item Level: 70', 'Grants Skill: Level 20 Blazing Vortex'].join('\n'));
  const vortex = (await session.listSkillGroups()).find((g) => JSON.stringify(g).includes('Blazing Vortex'));
  assert(vortex, 'no Blazing Vortex group');
  await session.setMainSkill(vortex.index, 1, 1);
  assert((await read()).calcs.skill?.statSet?.label === 'Impact', 'Blazing Vortex Impact');
  await grows('Blazing Vortex Impact', ...ARROWS);
  await session.setMainSkill(vortex.index, 1, 2);
  const tornado = await read();
  assert(tornado.calcs.skill?.statSet?.label === 'Tornado' && tornado.calcs.damage?.hit === undefined && Number(tornado.calcs.damage?.dot?.dps) > 0 &&
    !JSON.stringify(tornado.calcs).includes('rojectile'), `Blazing Vortex Tornado: ${JSON.stringify(tornado.calcs)}`);

  // No projectile fields without a projectile's hit.
  await session.setMainSkill(await make('Essence Drain'), 1, 2);
  const drain = (await read()).calcs;
  assert(drain.damage?.dot && !JSON.stringify(drain).includes('rojectile'), `Essence Drain, damage over time: ${JSON.stringify(drain)}`);
  await make('Despair');
  assert(!JSON.stringify((await read()).calcs).includes('rojectile'), 'Despair');
  await session.swapItemWithDiff('Weapon 1', ['Rarity: NORMAL', 'Wooden Club'].join('\n'));
  await make('Earthquake');
  const slam = await read();
  assert(slam.calcs.damage?.hit && slam.stats?.ProjectileCount === undefined, `Earthquake: ${JSON.stringify(slam)}`);
  same(projectiles(slam), { stat: undefined, count: undefined, counted: undefined, dpsMultiplier: undefined, quantityMultiplier: undefined, note: undefined, dps: projectiles(slam).dps }, 'Earthquake');

  // Reading it changes nothing.
  for (const name of ['Spark', 'Earthquake']) {
    await make(name);
    const state = async (): Promise<string> => JSON.stringify([await session.exportXML(), session.undoStackDepth(), await bridge.send({ cmd: 'probe', fingerprint: true })]);
    const was = await state();
    const first = await read();
    same(await read(), first, 'a second read');
    assert((await state()) === was, 'reading the projectiles changed the build');
  }
  log('PASS');
}

/** Removes a mirror without following its links; false when one could not be removed. */
function removeMirror(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    const entry = path.join(dir, name);
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink()) {
      try {
        unlinkSync(entry);
      } catch {
        try { rmdirSync(entry); } catch { return false; }
      }
    } else if (stat.isDirectory()) {
      if (!removeMirror(entry)) return false;
    } else {
      unlinkSync(entry);
    }
  }
  rmdirSync(dir);
  return true;
}

async function testSequential(): Promise<void> {
  log('Test 14: projectiles Path of Building counts in the DPS');
  const mirror = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-sequential-'));
  // `Modules` is copied, other folders are linked: nothing is written into the install.
  const build = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const [src, dst] = [path.join(from, entry.name), path.join(to, entry.name)];
      const lower = entry.name.toLowerCase();
      if (entry.isFile()) copyFileSync(src, dst);
      else if (lower === 'modules') cpSync(src, dst, { recursive: true, dereference: true });
      else if (lower === 'src') build(src, dst);
      else symlinkSync(src, dst, 'junction');
    }
  };
  const child = (dir: string, want: string): string | undefined => {
    const hit = readdirSync(dir).find((n) => n.toLowerCase() === want);
    return hit ? path.join(dir, hit) : undefined;
  };
  try {
    build(env.paths.pobPath, mirror);
    const srcDir = child(mirror, 'src');
    const modulesDir = (srcDir && child(srcDir, 'modules')) ?? child(mirror, 'modules');
    assert(modulesDir, `no Modules directory in mirror ${mirror}`);
    const parser = child(modulesDir, 'modparser.lua');
    assert(parser, `no ModParser.lua in ${modulesDir}`);
    const rel = path.relative(realpathSync(mirror), realpathSync(path.dirname(parser)));
    assert(!rel.startsWith('..') && !path.isAbsolute(rel), `parser parent escapes mirror: ${parser}`);
    const anchor = '["bow attacks fire an additional arrow"] = {';
    const source = readFileSync(parser, 'utf8');
    assert(source.includes(anchor), `the installed ModParser no longer has ${anchor}`);
    unlinkSync(parser);
    writeFileSync(parser, source.replace(anchor, `["fire projectiles one after another"] = { flag("SequentialProjectiles") },\n\t${anchor}`), { flag: 'wx' });

    const bridge = new LuaBridge({ ...env.paths, pobPath: mirror }, 60_000, { game: 'poe2' });
    try {
      const session = new BuildSession(bridge);
      const read = async () => projectiles((await session.getSkillBreakdown()) as SkillBreakdown & { calcs: SkillCalcs });
      const SEQUENTIAL = 'Fire Projectiles one after another';
      await session.loadBuild(fixtureXml);
      // PoB's own numbers: the count goes in its DPS multiplier (as a percentage in 0.28) and the attack time.
      await session.setConfigWithUndo({ customMods: `${SEQUENTIAL}\nBow Attacks fire 2 additional Arrows` });
      const counted = await read();
      assert(counted.count === 3 && counted.counted === true && counted.dpsMultiplier! > 1 && counted.note === undefined, `sequential: ${JSON.stringify(counted)}`);
      const ring = (name: string) => ['Rarity: RARE', name, 'Ruby Ring', '+40 to maximum Life'].join('\n');
      const compared = await session.compareItems('Ring 1', [ring('One'), `${ring('Two')}\nBow Attacks fire an additional Arrow`]);
      assert(compared.candidates[1].diff.ProjectileCount?.delta === 1 && compared.candidates[1].diff.TotalDPS !== undefined && compared.note === undefined, `compare_items: ${JSON.stringify([compared.note, compared.candidates[1].diff])}`);
      // Barrage's repeats replace the count.
      await session.createSocketGroup({ gems: [{ name: 'Barrage' }] });
      const barrage = await read();
      assert(barrage.count === 3 && barrage.counted === false && barrage.dpsMultiplier! > 1 && /Barrage's repeats/.test(barrage.note ?? ''), `with Barrage: ${JSON.stringify(barrage)}`);
    } finally {
      await bridge.dispose();
    }
  } finally {
    // A cleanup failure never masks the test's own error.
    try {
      if (!removeMirror(mirror)) console.error(`left ${mirror} in place: a link could not be removed safely`);
    } catch (e) {
      console.error(`left ${mirror} in place: ${(e as Error).message}`);
    }
  }
  log('PASS');
}

async function main(): Promise<void> {
  const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
  const session = new BuildSession(bridge);
  const output = async (...stats: string[]): Promise<Record<string, unknown>> => (await session.probe({ stats, variants: [] })).base as Record<string, unknown>;
  const read = async (): Promise<SkillBreakdown & { calcs: SkillCalcs }> => {
    const breakdown = await session.getSkillBreakdown();
    assert(breakdown.isMainGroup && breakdown.calcs && breakdown.note === undefined, `the main group: ${JSON.stringify(breakdown)}`);
    return breakdown as SkillBreakdown & { calcs: SkillCalcs };
  };
  const make = async (gems: Array<{ name: string; enabled?: boolean }>, enabled = true): Promise<number> => {
    await session.createSocketGroup({ gems, setAsMain: true, enabled });
    return (await session.getSkillBreakdown()).index;
  };
  /** Every hit entry against PoB's output (attacks keep theirs per hand: against the average damage they add up to). */
  const checkHits = async (calcs: SkillCalcs, label: string): Promise<string[]> => {
    const hit = calcs.damage?.hit;
    assert(hit, `${label}: no hit: ${JSON.stringify(calcs)}`);
    const pob = await output('AverageDamage', ...TYPES.map((t) => `${t}HitAverage`));
    if (hit.hitChance === undefined) same(Object.keys(hit.types).sort(), TYPES.filter((t) => Number(pob[`${t}HitAverage`]) > 0).sort(), `${label} types`);
    let sum = 0;
    for (const [type, entry] of Object.entries(hit.types)) {
      sum += entry.result;
      multiplies(entry, hit.hitChance === undefined ? pob[`${type}HitAverage`] : entry.result, `${label} ${type} hit`);
      const enemy = calcs.enemy?.hit?.[type];
      assert(enemy && enemy.effMult === entry.effMult && enemy.takenIncPct !== undefined &&
        Math.abs((1 - (enemy.effectiveResist ?? enemy.resist!) / 100) * (1 + enemy.takenIncPct / 100) * (enemy.takenMoreMult ?? 1) / enemy.effMult! - 1) < 0.005, `${label} ${type} enemy: ${JSON.stringify(enemy)}`);
    }
    const average = sum * (1 + ((hit.critChance ?? 0) / 100) * ((hit.critMultiplier ?? 1) - 1)) * ((hit.hitChance ?? 100) / 100);
    assert(Math.abs(average / Number(pob.AverageDamage) - 1) <= 0.005, `${label}: the types add up to ${average}, PoB's average damage is ${String(pob.AverageDamage)}`);
    return Object.keys(hit.types).sort();
  };

  try {
    // Not poe2FixtureXml: PoB ignores a later customMods option once the build has saved ones.
    await session.loadBuild(readFileSync(env.fixturePath, 'utf8'));

    log('Test 1: a hit skill');
    const { calcs } = await read();
    same(calcs.skill, { id: 'LightningArrowPlayer', name: 'Lightning Arrow', group: MAIN, activeSkill: 1, statSet: { index: 2, label: 'Beam' }, weaponSet: 1 }, 'skill');
    assert((await checkHits(calcs, 'Lightning Arrow')).includes('Lightning'), `types: ${JSON.stringify(calcs.damage)}`);
    assert(calcs.damage!.dot === undefined && calcs.damage!.hit!.hitChance !== undefined && calcs.affinities === undefined && calcs.note === undefined, `channels: ${JSON.stringify(calcs)}`);
    const spark = await make([{ name: 'Spark' }]);
    await session.setConfigWithUndo({ customMods: 'Gain 25% of Lightning Damage as Extra Chaos Damage\n40% increased Chaos Damage\nDamage Penetrates 10% Lightning Resistance\nLightning Damage with Hits is Lucky' });
    const gained = (await read()).calcs;
    same(await checkHits(gained, 'Spark'), ['Chaos', 'Lightning'], 'Spark types');
    const own = await output('ChaosHitAverage', 'LightningHitAverage', 'AverageDamage', 'TotalDPS', 'CritChance', 'Speed');
    multiplies(gained.damage!.hit!.types.Chaos, own.ChaosHitAverage, 'gained chaos damage');
    multiplies(gained.damage!.hit!.types.Lightning, own.LightningHitAverage, 'lightning damage');
    same(gained.damage!.hit!.types.Chaos.convertedFrom, ['Lightning'], 'convertedFrom');
    assert(gained.enemy!.hit!.Lightning.penetration === 10 && gained.damage!.hit!.types.Lightning.rollMult! > 1 && Math.abs(gained.damage!.hit!.dps! / Number(own.TotalDPS) - 1) < 0.0001, `Spark: ${JSON.stringify(gained)}`);
    await session.setConfigWithUndo({ customMods: '' });
    log('PASS');

    log('Test 2: Essence Drain, both stat sets');
    const drain = await make([{ name: 'Essence Drain' }]);
    await session.setConfigWithUndo({ customMods: '50% increased Chaos Damage\n30% increased Damage over Time\n20% more Damage' });
    await session.setMainSkill(drain, 1, 1);
    const projectile = (await read()).calcs;
    const hit = await output('ChaosHitAverage');
    multiplies(projectile.damage?.hit?.types.Chaos, hit.ChaosHitAverage, 'Essence Drain hit');
    assert(projectile.skill!.statSet!.index === 1 && projectile.damage!.dot === undefined, `stat set 1: ${JSON.stringify(projectile)}`);
    await session.setMainSkill(drain, 1, 2);
    const overTime = (await read()).calcs;
    const dot = await output('ChaosDot', 'ChaosDotEffMult', 'TotalDot');
    multiplies(overTime.damage?.dot?.types.Chaos, dot.ChaosDot, 'Essence Drain damage over time');
    assert(overTime.skill!.statSet!.index === 2 && overTime.damage!.hit === undefined && Math.abs(overTime.enemy!.dot!.Chaos.effMult! / Number(dot.ChaosDotEffMult ?? 1) - 1) < 0.005, `stat set 2: ${JSON.stringify(overTime)}`);
    log(`PASS: ${JSON.stringify([projectile.damage!.hit!.types, overTime.damage!.dot])}`);
    await session.setConfigWithUndo({ customMods: '' });

    log('Test 3: the selected active skill');
    const pair = await make([{ name: 'Spark', enabled: false }, { name: 'Arc' }, { name: 'Fireball' }]);
    for (const [k, name] of [[1, 'Arc'], [2, 'Fireball']] as const) {
      await session.setMainSkill(pair, k);
      const b = await read();
      assert(b.activeGem?.nameSpec === name && b.activeGem.skill === name && b.calcs.skill?.name === name && b.calcs.skill.activeSkill === k, `skill ${k}: ${JSON.stringify([b.activeGem, b.calcs.skill])}`);
    }
    const elsewhere = await session.getSkillBreakdown(spark);
    assert(!elsewhere.isMainGroup && elsewhere.calcs === undefined && elsewhere.stats === undefined && /set_main_skill/.test(elsewhere.note ?? '') && elsewhere.activeGem?.skill === 'Spark', `another group: ${JSON.stringify(elsewhere)}`);
    log('PASS');

    log('Test 4: levels');
    const undoTo = session.undoStackDepth();
    await session.swapItemWithDiff('Amulet', ['Rarity: RARE', 'Level Charm', 'Gold Amulet', '+30 to Level of all Spell Skills'].join('\n'));
    await session.setMainSkill(spark);
    same((await read()).calcs.level, { baseLevel: 20, effectiveLevel: 40, uncappedLevel: 50, maxLevel: 40, atLevelCap: true, excessLevels: 10 }, 'past the table\'s end');
    // Skills their supports grant take over Spark's level: the amulet does not count a second time. Mana Flare has one level.
    const granting = await make([{ name: 'Spark' }, { name: 'Mana Flare' }, { name: 'Static Shocks' }]);
    const levels: unknown[] = [];
    for (let k = 1; k <= 3; k++) {
      await session.setMainSkill(granting, k);
      const { skill, level } = (await read()).calcs;
      levels.push([skill!.name, level]);
    }
    same(levels, [
      ['Spark', { baseLevel: 20, effectiveLevel: 40, uncappedLevel: 50, maxLevel: 40, atLevelCap: true, excessLevels: 10 }],
      ['Mana Flare', { baseLevel: 40, effectiveLevel: 1, uncappedLevel: 40, maxLevel: 1, atLevelCap: true, excessLevels: 39 }],
      ['Static Shocks', { baseLevel: 40, effectiveLevel: 40, uncappedLevel: 40, maxLevel: 40, atLevelCap: true }],
    ], 'inherited levels');
    while (session.undoStackDepth() > undoTo) await session.undoLastChange();
    log('PASS');

    log('Test 5: Affinities');
    const ring = (tags: string, line: string): string => ['Rarity: RARE', 'Kin Loop', 'Ruby Ring', 'Item Level: 70', `{tags:${tags}}+40 to maximum Life`, line].join('\n');
    await session.swapItemWithDiff('Ring 1', ring('life', 'Grants Moderate Vitae Affinity'));
    const summary = async (): Promise<Array<[number, boolean, string[] | undefined]>> => ((await read()).calcs.affinities ?? []).map((a) => {
      assert(a.tag === 'life' && a.count >= 1 && a.mod && a.modType && a.item?.startsWith('Kin Loop'), `Affinity: ${JSON.stringify(a)}`);
      return [a.threshold, a.active, a.slots];
    });
    same(await summary(), [[1, true, ['Ring 1']], [2, false, ['Ring 1']], [3, false, ['Ring 1']], [4, false, ['Ring 1']]], 'one item');
    await session.swapItemWithDiff('Ring 2', ring('life', '+10 to Strength'));
    const both = ['Ring 1', 'Ring 2'];
    same(await summary(), [[1, true, both], [2, true, both], [3, false, both], [4, false, both]], 'two items');
    const { multipliers } = await bridge.send<{ multipliers: Array<{ name: string; value: number }> }>({ cmd: 'engineSelfTest', op: 'itemMultipliers', prefix: 'AffinityItem' });
    assert((await read()).calcs.affinities!.every((a) => a.count === multipliers.find((m) => m.name === 'AffinityItemlife')?.value), `PoB's count: ${JSON.stringify(multipliers)}`);
    await session.undoLastChange();
    await session.undoLastChange();
    assert((await read()).calcs.affinities === undefined, 'Affinities without one');
    log('PASS');

    log('Test 6: main skills without numbers');
    await make([{ name: 'Skeletal Sniper' }]);
    const minion = (await read()).calcs;
    assert(minion.damage === undefined && /minion/.test(minion.note ?? '') && minion.level, `minion: ${JSON.stringify(minion)}`);
    await make([{ name: 'Despair' }]);
    const despair = (await read()).calcs;
    assert(/no damage of its own/.test(despair.note ?? '') && isDeepStrictEqual(despair.enemy!.curses, ['Despair']), `curse: ${JSON.stringify(despair)}`);
    await make([{ name: 'Spark' }], false);
    assert((await read()).calcs.skill?.name === 'Spark', 'a disabled group');
    await make([{ name: 'Spark', enabled: false }]);
    const nothing = (await read()).calcs;
    assert(nothing.skill && nothing.skill.group === undefined && /no enabled active skill/.test(nothing.note ?? ''), `no active skill: ${JSON.stringify(nothing)}`);
    log('PASS');

    log('Test 7: the Calcs tab\'s own selection');
    await session.setMainSkill(MAIN, 1, 2);
    const reference = (await read()).calcs;
    const xml = await session.exportXML();
    const otherSkill = xml.replace(/<Input [^>]*name="skill_number"[^>]*\/>/, `<Input name="skill_number" number="${spark}"/>`);
    const otherSet = xml.replace(/<Input [^>]*name="skill_number"[^>]*\/>/, `<Input name="skill_number" number="${MAIN}"/>`)
      .replace(/<StatSetCalcsIndex [^>]*\/>/g, '').replace(/(<Gem [^>]*nameSpec="Lightning Arrow"[^>]*>)/, '$1<StatSetCalcsIndex grantedEffect="LightningArrowPlayer" index="1"/>');
    for (const [label, changed, wants] of [['skill', otherSkill, `number="${spark}"`], ['stat set', otherSet, 'StatSetCalcsIndex']] as const) {
      await session.loadBuild(changed);
      const saved = await session.exportXML();
      const row = label === 'skill' ? saved.match(/<Input [^>]*name="skill_number"[^>]*\/>/)?.[0] : saved.match(/<StatSetCalcsIndex [^>]*grantedEffect="LightningArrowPlayer"[^>]*\/>/)?.[0];
      assert(row?.includes(wants) && (label === 'skill' || row.includes('index="1"')), `${label}: the Calcs tab's selection is not set: ${row}`);
      same((await read()).calcs, reference, `calcs with another Calcs tab ${label}`);
    }
    log('PASS');

    log('Test 8: weapon sets');
    // Spark's group has no slot: with weapon set 1 switched off it uses set 2 (Lightning Arrow's sits in Weapon 1).
    const sparkGroup = xml.match(/<Skill [^>]*>/g)![spark - 1];
    const setOff = `${sparkGroup.replace(/ set[12]="[^"]*"/g, '').replace(/>$/, '')} set1="false" set2="true">`;
    let index = 0;
    await session.loadBuild(xml.replace(/<Skill [^>]*>/g, (group) => (++index === spark ? setOff : group)).replace(/mainSocketGroup="\d+"/, `mainSocketGroup="${spark}"`));
    same([(await read()).calcs.skill!.name, (await read()).calcs.skill!.weaponSet], ['Spark', 2], 'weapon set');
    log('PASS');

    log('Test 9: reading changes nothing');
    const state = async (): Promise<string> => JSON.stringify([await session.exportXML(), session.undoStackDepth(), await bridge.send({ cmd: 'probe', fingerprint: true })]);
    const before = await state();
    const [first, second] = [await session.getSkillBreakdown(), await session.getSkillBreakdown()];
    await session.getSkillBreakdown(1);
    same(second, first, 'a second read');
    assert((await state()) === before, 'get_skill_breakdown changed the build');
    log('PASS');

    log('Test 10: a level table with the single key 8, and no socket group');
    const kill = xml.replace(/<Skill /, '<Skill mainActiveSkill="1" enabled="true"><Gem skillId="MetaCastOnMeleeKillPlayer" nameSpec="Cast on Melee Kill" level="1" quality="0" enabled="true"/></Skill><Skill ')
      .replace(/mainSocketGroup="\d+"/, 'mainSocketGroup="1"');
    await session.loadBuild(kill);
    const one = (await read()).calcs;
    same([one.skill?.id, one.level], ['MetaCastOnMeleeKillPlayer', { baseLevel: 8, effectiveLevel: 8, uncappedLevel: 8, maxLevel: 8, atLevelCap: true }], 'one level');
    await session.newBuild({ className: 'Ranger' });
    const blank = await read();
    assert(blank.gems.length === 0 && /no enabled active skill/.test(blank.calcs.note ?? ''), `no group: ${JSON.stringify(blank)}`);
    log('PASS');

    await testGainSources({ session, read });
    await testAffinitySlots({ session, read });
    await testProjectiles({ session, read }, bridge);
    await testSequential();

    console.log('\nALL POE2 CALCS TESTS PASSED');
  } finally {
    await bridge.dispose();
  }
}

main().then(() => process.exit(0)).catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
