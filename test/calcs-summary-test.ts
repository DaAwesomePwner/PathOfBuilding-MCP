// The `calcs` block of get_skill_breakdown (lua/calcs-summary.lua) on Path of
// Building (PoE1), and the difference compare_builds makes of two of them
// (src/compare-calcs.ts). Fixture test/fixtures/OccVortex.xml: group 5 (main)
// is Vortex, a damage over time spell.
//
//   0. diffCalcs / normalizeCalcs (no PoB): only what differs, defaults,
//      one-sided channels and lists, other main skills, the size limit.
//   0b. A small change of rollMult is reported, PoB's rounding never.
//   1. Vortex: skill, level, the cold damage over time entry multiplies to
//      PoB's own ColdDot, enemy, curses (a condition of the config is none),
//      buffs; no Affinities.
//   2. A hit with luck, penetration and double damage: product and PoB's
//      output; converted damage says so instead of showing factors.
//   3. activeGem and calcs.skill: a group of two gems and a disabled one before
//      them, and a gem with two skills.
//   4. Another group: a note, no numbers.
//   5. Levels past the cap.
//   6. Skills without numbers: minions, curses, a disabled group, no active
//      skill.
//   7. The Calcs tab's own selection does not matter.
//   8. Reading changes nothing: export, undo stack, probe fingerprint.
//   9. A skill with one level, and a build without a socket group.
//   10. A level below 1 before the limit.
//   11. Two weapons: the enemy's values of each hand's hit, and a comparison
//      where only the second weapon differs.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { BuildSession, type SkillBreakdown } from '../src/build-session.js';
import { type CalcsDamageEntry, diffCalcs, MAX_CALCS_CHARS, normalizeCalcs, type SkillCalcs } from '../src/compare-calcs.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const MAIN = 5;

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

function testDiff(): void {
  log('Test 0: the difference of two blocks');
  const side = (extra: Partial<SkillCalcs> = {}, cold: Partial<CalcsDamageEntry> = {}): SkillCalcs => ({
    skill: { id: 'Vortex', name: 'Vortex', group: 1, activeSkill: 1 },
    level: { baseLevel: 20, effectiveLevel: 25, uncappedLevel: 25, maxLevel: 40, atLevelCap: false },
    damage: { dot: { dps: 100, types: { Cold: { base: 10, incPct: 100, moreMult: 2, dotMulti: 1.5, effMult: 1, result: 60, ...cold } } } },
    enemy: { curses: ['Frostbite'], dot: { Cold: { resist: 30, takenIncPct: 0, effMult: 0.7 } } },
    buffs: { names: ['Clarity'] },
    debuffs: { names: [] },
    ...extra,
  });
  const { skill, level } = side();
  same(diffCalcs(side(), side()), { a: { skill, level }, b: { skill, level } }, 'equal sides');
  same(diffCalcs(side(), side({ enemy: { curses: ['Despair'], dot: { Cold: { resist: 30, takenIncPct: 0, takenMoreMult: 1.2, effMult: 0.84 } } }, buffs: { names: [] } }, { incPct: 150, auraMult: 1.1, result: 82.5 })), {
    a: { skill, level }, b: { skill, level },
    damage: { dot: { types: { Cold: { incPct: { a: 100, b: 150 }, result: { a: 60, b: 82.5 }, auraMult: { a: 1, b: 1.1 } } } } },
    enemy: { dot: { Cold: { effMult: { a: 0.7, b: 0.84 }, takenMoreMult: { a: 1, b: 1.2 } } } },
    curses: { onlyA: ['Frostbite'], onlyB: ['Despair'] },
    buffs: { onlyA: ['Clarity'] },
  }, 'what differs');
  const hit = { averageDamage: 5, dps: 9, types: { Fire: { base: 5, incPct: 0, moreMult: 1, effMult: 1, result: 5 } } };
  same((diffCalcs(side(), side({ damage: { hit } })).damage), { hit: { a: null, b: hit }, dot: { a: side().damage!.dot, b: null } }, 'one-sided channels');
  const other = diffCalcs(side(), side({ skill: { id: 'Arc', name: 'Arc' }, damage: { hit } }));
  assert(/main skills differ/.test(String(other.note)) && !('damage' in other) && !('enemy' in other), `other main skill: ${JSON.stringify(other)}`);
  same([(other.a as SkillCalcs).damage, (other.b as SkillCalcs).damage], [side().damage, { hit }], 'both sides\' damage');
  const affinity = (count: number) => ({ tag: 'life', count, threshold: 2, active: count >= 2, slots: ['Ring 1'], mod: 'Life', modType: 'INC', value: 4, item: 'Loop' });
  same(diffCalcs(side({ affinities: [affinity(1)] }), side({ affinities: [affinity(2), affinity(2)] })).affinities, {
    changed: [{ tag: 'life', count: { a: 1, b: 2 }, threshold: 2, active: { a: false, b: true }, mod: 'Life', modType: 'INC', value: 4 }],
    onlyB: [{ tag: 'life', count: 2, threshold: 2, active: true, mod: 'Life', modType: 'INC', value: 4 }],
  }, 'Affinities');

  // As much as a block can hold, all of it different.
  const TYPES = ['Physical', 'Lightning', 'Cold', 'Fire', 'Chaos'];
  const huge = (n: number): SkillCalcs => {
    const byType = <T>(make: (i: number) => T): Record<string, T> => Object.fromEntries(TYPES.map((t, i) => [t, make(i)]));
    const entry = (i: number) => ({ base: n + i + 0.12345, incPct: n + 100 + i, moreMult: n + 1.23456, conversionMult: n + 0.5, hitMult: n + 2.34567, rollMult: n + 3, roundingMult: 1.00123, effMult: n + 0.87654, result: 123456.7 * n + i });
    const row = (i: number) => ({ resist: n + i, penetration: n + 7, effectiveResist: n + 9, takenIncPct: n + 11, takenMoreMult: n + 1.5, effMult: n + 0.98765 });
    const names = Array.from({ length: 30 }, (_, i) => `${n} ${i} ${'x'.repeat(200)}`).sort();
    return {
      note: `note ${n}`, skill: { id: 'Huge', name: 'y'.repeat(300), part: 'z'.repeat(300), group: n, activeSkill: 1, statSet: { index: 1, label: 'w'.repeat(300) }, weaponSet: 1 }, level: side().level,
      damage: { hit: { speed: n, critChance: n, critMultiplier: n, hitChance: n, averageDamage: n, dps: n, types: byType(entry), offHandTypes: byType(entry) },
        dot: { dps: n, instanceDps: n, types: byType((i) => ({ ...entry(i), dotMulti: n + 1.5, auraMult: n + 1.1 })) }, ailments: { Bleed: { dps: n, effMult: n }, Poison: { dps: n, effMult: n }, Ignite: { dps: n, effMult: n } } },
      enemy: { curses: names, hit: byType(row), offHandHit: byType(row), dot: byType(row) }, buffs: { names, more: 5 }, debuffs: { names, more: 5 },
      affinities: Array.from({ length: 40 }, (_, i) => ({ ...affinity(n), tag: `tag${i}`, value: n })),
    };
  };
  const otherHuge = { ...huge(2), skill: { ...huge(2).skill!, id: 'Other' } };
  const pairs: Array<[string, SkillCalcs, SkillCalcs]> = [['same skill', huge(1), huge(2)], ['other skill', huge(1), otherHuge], ['names only', huge(1), { ...huge(1), buffs: { names: [] } }]];
  for (const [label, a, b] of pairs) {
    const out = diffCalcs(a, b);
    const size = JSON.stringify(out).length;
    log(`  ${label}: ${size} characters, omitted ${JSON.stringify(out.omitted ?? [])}`);
    assert(size <= MAX_CALCS_CHARS && (out.a as SkillCalcs).skill?.name.length === 80 && (out.b as SkillCalcs).level, `${label}: ${size} characters`);
  }
  same(diffCalcs(huge(1), { ...huge(1), buffs: { names: [] } }).buffs, { onlyA: huge(1).buffs!.names.slice(0, 30).map((s) => `${s.slice(0, 79)}…`) }, 'names clipped');

  const raw = { enemy: { curses: {} }, buffs: { names: {} }, debuffs: { names: ['x'], more: 2 }, damage: side().damage } as unknown as SkillCalcs;
  same(normalizeCalcs(raw), { enemy: { curses: [] }, buffs: { names: [] }, debuffs: { names: ['x'], more: 2 }, damage: side().damage }, 'normalizeCalcs');
  log('PASS');
}

function testRollChange(): void {
  log('Test 0b: rollMult and roundingMult in a difference');
  const side = (entry: Partial<CalcsDamageEntry>): SkillCalcs => ({
    skill: { id: 'Fireball', name: 'Fireball' },
    damage: { hit: { types: { Fire: { base: 150, incPct: 0, moreMult: 1, effMult: 1, result: 160, ...entry } } } },
  });
  same(diffCalcs(side({ rollMult: 1.06667 }), side({ rollMult: 1.07333, result: 161 })).damage,
    { hit: { types: { Fire: { rollMult: { a: 1.06667, b: 1.07333 }, result: { a: 160, b: 161 } } } } }, 'a small change of rollMult');
  same(diffCalcs(side({ rollMult: 1.06667, roundingMult: 1.002 }), side({ rollMult: 1.06667 })).damage, undefined, 'rounding alone');
  log('PASS');
}

interface Live {
  session: BuildSession;
  read: () => Promise<SkillBreakdown & { calcs: SkillCalcs }>;
}

async function testLevelBelowOne({ session, read }: Live): Promise<void> {
  log('Test 10: a level below 1');
  await session.newBuild({ className: 'Witch' });
  await session.createSocketGroup({ gems: [{ name: 'Fireball', level: 1 }], setAsMain: true });
  await session.setConfigWithUndo({ customMods: '-2 to Level of all Spell Skill Gems' });
  same((await read()).calcs.level, { baseLevel: 1, effectiveLevel: 1, uncappedLevel: -1, maxLevel: 40, atLevelCap: false }, 'level');
  log('PASS');
}

async function testTwoWeapons({ session, read }: Live): Promise<void> {
  log('Test 11: two weapons');
  await session.newBuild({ className: 'Duelist' });
  const sword = (added: string): string => ['Rarity: RARE', 'Edge', 'Rusted Sword', added].join('\n');
  await session.swapItemWithDiff('Weapon 1', sword('+1 to Strength'));
  await session.swapItemWithDiff('Weapon 2', sword('Adds 100 to 150 Physical Damage'));
  await session.createSocketGroup({ gems: [{ name: 'Cyclone' }], setAsMain: true });
  await session.setConfigWithUndo({ enemyArmour: 500 });
  const { calcs } = await read();
  const [hit, enemy] = [calcs.damage!.hit!, calcs.enemy!];
  for (const [label, entry, row] of [['first', hit.types.Physical, enemy.hit?.Physical], ['second', hit.offHandTypes?.Physical, enemy.offHandHit?.Physical]] as const) {
    multiplies(entry, entry?.result, `${label} hand`);
    assert(row?.resist !== undefined && row.effMult === entry!.effMult && Math.abs((1 - row.resist / 100) * (1 + row.takenIncPct! / 100) * (row.takenMoreMult ?? 1) / row.effMult! - 1) < 0.0001,
      `${label} hand: ${JSON.stringify([entry, row])}`);
  }
  assert(enemy.hit!.Physical.resist! > enemy.offHandHit!.Physical.resist!, `armour helps less against the bigger hit: ${JSON.stringify(enemy)}`);
  await session.swapItemWithDiff('Weapon 2', sword('Adds 200 to 250 Physical Damage'));
  const diff = diffCalcs(calcs, (await read()).calcs) as { damage: { hit: { types?: object; offHandTypes?: object } }; enemy?: { hit?: object; offHandHit?: { Physical?: { resist?: { a: number; b: number } } } } };
  const resist = diff.enemy?.offHandHit?.Physical?.resist;
  assert(resist && resist.a > resist.b && diff.enemy!.hit === undefined && diff.damage.hit.offHandTypes && diff.damage.hit.types === undefined, `only the second weapon differs: ${JSON.stringify(diff)}`);
  log('PASS');
}

async function main(): Promise<void> {
  testDiff();
  testRollChange();
  const { paths, fixturePath } = setupTestEnv();
  const bridge = new LuaBridge(paths, 60_000);
  const session = new BuildSession(bridge);
  const fixtureXml = readFileSync(fixturePath, 'utf8');
  const output = async (...stats: string[]): Promise<Record<string, unknown>> => (await session.probe({ stats, variants: [] })).base as Record<string, unknown>;
  const read = async (): Promise<SkillBreakdown & { calcs: SkillCalcs }> => {
    const breakdown = await session.getSkillBreakdown();
    assert(breakdown.isMainGroup && breakdown.calcs && breakdown.note === undefined, `the main group: ${JSON.stringify(breakdown)}`);
    return breakdown as SkillBreakdown & { calcs: SkillCalcs };
  };
  const make = async (gems: Array<{ name: string; enabled?: boolean; level?: number }>, activeSkill?: number, enabled = true): Promise<number> => {
    const made = await session.createSocketGroup({ gems, setAsMain: true, enabled });
    const { index } = await session.getSkillBreakdown();
    assert(made.mainSkill !== undefined, 'created');
    if (activeSkill !== undefined) await session.setMainSkill(index, activeSkill);
    return index;
  };

  try {
    await session.loadBuild(fixtureXml);

    log('Test 1: a damage over time spell');
    const vortex = await read();
    const { calcs } = vortex;
    same(calcs.skill, { id: 'Vortex', name: 'Vortex', group: MAIN, activeSkill: 1 }, 'skill');
    const dot = await output('ColdDot', 'ColdDotEffMult', 'TotalDot', 'ColdHitAverage', 'TotalDPS');
    multiplies(calcs.damage?.dot?.types.Cold, dot.ColdDot, 'Vortex cold damage over time');
    assert(calcs.damage!.dot!.types.Cold.dotMulti! > 1 && Object.keys(calcs.damage!.dot!.types).join() === 'Cold', `dot: ${JSON.stringify(calcs.damage!.dot)}`);
    multiplies(calcs.damage?.hit?.types.Cold, dot.ColdHitAverage, 'Vortex cold hit');
    const enemy = calcs.enemy?.dot?.Cold;
    assert(enemy?.resist !== undefined && enemy.takenIncPct !== undefined &&
      Math.abs((1 - enemy.resist / 100) * (1 + enemy.takenIncPct / 100) * (enemy.takenMoreMult ?? 1) / Number(dot.ColdDotEffMult) - 1) < 0.005, `enemy: ${JSON.stringify(calcs.enemy)}, PoB ${String(dot.ColdDotEffMult)}`);
    assert(calcs.level && calcs.level.maxLevel === 40 && calcs.level.effectiveLevel === calcs.level.uncappedLevel && !calcs.level.atLevelCap && !('excessLevels' in calcs.level), `level: ${JSON.stringify(calcs.level)}`);
    assert(calcs.enemy!.curses.length === 2 && calcs.buffs!.names.includes('Clarity') && calcs.affinities === undefined && calcs.note === undefined, `names: ${JSON.stringify([calcs.enemy!.curses, calcs.buffs, calcs.note])}`);
    await session.setConfigWithUndo({ conditionEnemyCursed: true, conditionEnemyOnConsecratedGround: true });
    same((await read()).calcs.enemy!.curses, calcs.enemy!.curses, 'curses with a condition switched on');
    await session.undoLastChange();
    log(`PASS: ${JSON.stringify(calcs.damage!.dot)}`);

    log('Test 2: hits');
    await make([{ name: 'Fireball' }]);
    await session.setConfigWithUndo({ customMods: 'Your Damage with Hits is Lucky\nDamage Penetrates 15% Elemental Resistances\n40% chance to deal Double Damage\n30% more Damage' });
    const lucky = await read();
    const pob = await output('FireHitAverage', 'Speed', 'CritChance', 'CritMultiplier', 'AverageDamage', 'TotalDPS');
    const fire = lucky.calcs.damage?.hit?.types.Fire;
    multiplies(fire, pob.FireHitAverage, 'lucky Fireball');
    assert(fire!.rollMult! > 1 && Math.abs(fire!.hitMult! - 1.4) < 0.001 && lucky.calcs.enemy!.hit!.Fire.penetration === 15, `lucky: ${JSON.stringify(lucky.calcs)}`);
    const hit = lucky.calcs.damage!.hit!;
    for (const [got, want] of [[hit.speed, pob.Speed], [hit.critChance, pob.CritChance], [hit.critMultiplier, pob.CritMultiplier], [hit.averageDamage, pob.AverageDamage], [hit.dps, pob.TotalDPS]] as const) {
      assert(typeof got === 'number' && Math.abs(got / Number(want) - 1) < 0.0001, `hit fields: ${JSON.stringify(hit)}, PoB ${JSON.stringify(pob)}`);
    }
    assert(lucky.calcs.damage!.dot === undefined && lucky.calcs.damage!.ailments!.Ignite.dps > 0 && !('hitChance' in hit), `channels: ${JSON.stringify(lucky.calcs.damage)}`);
    await session.setConfigWithUndo({ customMods: '50% of Fire Damage Converted to Chaos Damage' });
    const converted = (await read()).calcs.damage!.hit!.types;
    assert(converted.Chaos.base === undefined && converted.Chaos.moreMult === undefined && converted.Chaos.result > 0 && isDeepStrictEqual(converted.Chaos.convertedFrom, ['Fire']) && /no single product/.test(converted.Chaos.note ?? ''),
      `converted: ${JSON.stringify(converted)}`);
    const half = await output('FireHitAverage');
    multiplies(converted.Fire, half.FireHitAverage, 'the part that stayed fire');
    assert(converted.Fire.conversionMult === 0.5, `half fire: ${JSON.stringify(converted.Fire)}`);
    await session.setConfigWithUndo({ customMods: '' });
    log('PASS');

    log('Test 3: the selected active skill');
    const pair = [{ name: 'Arc', enabled: false }, { name: 'Fireball' }, { name: 'Vaal Arc' }];
    const group = await make(pair, 1);
    const chosen: string[] = [];
    for (let k = 1; k <= 3; k++) {
      await session.setMainSkill(group, k);
      const b = await read();
      assert(b.activeGem?.enabled && b.calcs.skill && b.activeGem.skill === b.calcs.skill.name && b.calcs.skill.group === group && b.calcs.skill.activeSkill === k, `skill ${k}: ${JSON.stringify([b.activeGem, b.calcs.skill])}`);
      chosen.push(`${b.activeGem.nameSpec}: ${b.activeGem.skill}`);
    }
    same(chosen, ['Fireball: Fireball', 'Vaal Arc: Vaal Arc', 'Vaal Arc: Arc'], 'selected skills');

    log('Test 4: another group');
    const elsewhere = await session.getSkillBreakdown(MAIN);
    assert(!elsewhere.isMainGroup && elsewhere.calcs === undefined && elsewhere.stats === undefined && /set_main_skill/.test(elsewhere.note ?? '') && /evaluate_changes/.test(elsewhere.note ?? '') && elsewhere.activeGem?.skill === 'Vortex',
      `another group: ${JSON.stringify(elsewhere)}`);
    log('PASS');

    log('Test 5: levels');
    await make([{ name: 'Fireball' }]);
    await session.setConfigWithUndo({ customMods: '+30 to Level of all Spell Skill Gems' });
    same((await read()).calcs.level, { baseLevel: 20, effectiveLevel: 40, uncappedLevel: 50, maxLevel: 40, atLevelCap: true, excessLevels: 10 }, 'past the cap');
    await session.setConfigWithUndo({ customMods: '' });
    log('PASS');

    log('Test 6: main skills without numbers');
    await make([{ name: 'Raise Zombie' }]);
    const zombie = (await read()).calcs;
    assert(zombie.damage === undefined && /minion/.test(zombie.note ?? '') && zombie.skill?.name === 'Raise Zombie', `minion: ${JSON.stringify(zombie)}`);
    await make([{ name: 'Despair' }]);
    assert(/no damage of its own/.test((await read()).calcs.note ?? ''), 'a curse');
    await make([{ name: 'Fireball' }], undefined, false);
    assert((await read()).calcs.skill?.name === 'Fireball', 'a disabled group');
    await make([{ name: 'Fireball', enabled: false }]);
    const nothing = await read();
    assert(nothing.calcs.skill && nothing.calcs.skill.group === undefined && /no enabled active skill/.test(nothing.calcs.note ?? ''), `no active skill: ${JSON.stringify(nothing)}`);
    log('PASS');

    log('Test 7: the Calcs tab\'s own selection');
    // Its skill is group 2 (Storm Brand), its buffs off; the main skill stays Vortex.
    const calcsTab = fixtureXml.replace(/<Input name="skill_number"[^>]*\/>/g, '').replace(/<Input name="misc_buffMode"[^>]*\/>/g, '')
      .replace(/<Calcs>/, '<Calcs><Input name="skill_number" number="2"/><Input name="misc_buffMode" string="UNBUFFED"/>');
    await session.loadBuild(calcsTab);
    assert(/<Input [^>]*name="skill_number"[^>]*number="2"|<Input [^>]*number="2"[^>]*name="skill_number"/.test(await session.exportXML()), 'the Calcs tab\'s skill is not set');
    same((await read()).calcs, calcs, 'calcs with another Calcs tab selection');
    log('PASS');

    log('Test 8: reading changes nothing');
    const state = async (): Promise<string> => JSON.stringify([await session.exportXML(), session.undoStackDepth(), await bridge.send({ cmd: 'probe', fingerprint: true })]);
    const before = await state();
    const [first, second] = [await session.getSkillBreakdown(), await session.getSkillBreakdown()];
    await session.getSkillBreakdown(2);
    same(second, first, 'a second read');
    assert((await state()) === before, 'get_skill_breakdown changed the build');
    log('PASS');

    log('Test 9: a skill with one level, and no socket group');
    const steel = fixtureXml.replace(/<Skill /, '<Skill mainActiveSkill="1" enabled="true"><Gem skillId="CallOfSteel" nameSpec="Call of Steel" level="1" quality="0" enabled="true"/></Skill><Skill ')
      .replace(/mainSocketGroup="\d+"/, 'mainSocketGroup="1"');
    await session.loadBuild(steel);
    const one = (await read()).calcs;
    same([one.skill?.name, one.level], ['Call of Steel', { baseLevel: 1, effectiveLevel: 1, uncappedLevel: 1, maxLevel: 1, atLevelCap: true }], 'one level');
    await session.newBuild({ className: 'Witch' });
    const blank = await read();
    assert(blank.gems.length === 0 && /no enabled active skill/.test(blank.calcs.note ?? ''), `no group: ${JSON.stringify(blank)}`);
    await session.getSkillBreakdown(1).then(() => assert(false, 'group 1 of none'), (e: unknown) => assert(e instanceof UserError && /No socket group at index 1/.test(e.message), String(e)));
    log('PASS');

    await testLevelBelowOne({ session, read });
    await testTwoWeapons({ session, read });

    console.log('\nALL CALCS SUMMARY TESTS PASSED');
  } finally {
    await bridge.dispose();
  }
}

main().then(() => process.exit(0)).catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
