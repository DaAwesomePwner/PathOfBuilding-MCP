// stat_weights and suggest_upgrades on Path of Building Community (PoE2)
// (POB2_PATH; skipped without it, failed with REQUIRE_POB=1) and the fixture
// test/fixtures/poe2/Core.xml (a Recurve Bow, Tabula Rasa with a jewel in
// Body Armour Jewel Socket 1, an active Grand Life Flask, an active Stone
// Charm, empty Flask 2 / Charm 2 / Charm 3, a belt with two charm slots).
//
//   1. stat_weights: every line of the PoE2 default pack parses on the PoE2
//      engine (none unparsed); each line's numbers equal the same line in
//      PoB-PoE2's Custom modifiers box (the customMods config text, set and
//      undone), existing custom modifiers kept; the PoE1 pack is unchanged.
//   2. suggest_upgrades slot kinds: charm (active; an inactive one listed,
//      not measured; an empty one past the free charm slots unranked; an
//      empty one gets a modsError), jewel (gear jewel sockets), limb (no
//      mods), flasks and charms without the default trade search; the belt
//      measured with the charms past the slots left turned off (parity with
//      unequip_item + set_flask_active, undone); suggested mods for gear
//      from PoB-PoE2's trade query generator; a build over the charm limit
//      refused up front. The build never changes.
//   3. End to end over MCP with game: 'poe2'.
//   4. suggest_upgrades' gains: slots ordered by what a benchmark item adds;
//      its text gives evaluate_changes and compare_items the same numbers (a
//      bow, a unique's slot, a gear jewel socket, empty slots with a chosen
//      base); runes, jewel sockets and charm slots kept; one failing slot, the bounds; on
//      Release.xml (no gear) a staff, which takes full recalculations.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession, type UpgradeSuggestion } from '../src/build-session.js';
import { evaluateChanges, roundStat } from '../src/evaluate-changes.js';
import { EngineCommandError, LuaBridge } from '../src/lua-bridge.js';
import { computeStatWeights, DEFAULT_STAT_WEIGHT_MODS, POE2_DEFAULT_STAT_WEIGHT_MODS } from '../src/stat-weights.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { UserError } from '../src/validation.js';
import { pobSourceHas, setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = readFileSync(env.fixturePath, 'utf8');
/** PoB-PoE2 0.27 counts the Guard a charm grants, so those mods move EHP. */
const GUARD_COUNTS = pobSourceHas(env, 'Modules/ModParser.lua', 'also grants (%d+) guard');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');
const RUBY_CHARM = ['Rarity: MAGIC', 'Ruby Charm'].join('\n');
const SAPPHIRE_CHARM = ['Rarity: MAGIC', 'Sapphire Charm'].join('\n');
/** A belt with three charm slots, as PoB writes one (both the header and the implicit name them). */
const THREE_SLOT_BELT = ['Rarity: RARE', 'Triple Cord', 'Rawhide Belt', 'Charm Slots: 3', 'Implicits: 2', '25% increased Life Recovery from Flasks',
  'Has 3 Charm Slots', '+40 to maximum Life', '+20% to Fire Resistance'].join('\n');

/** Body armour with two rune and two jewel sockets. */
const MIXED_SOCKETS = ['Rarity: RARE', 'Test Shell', 'Garment', 'Sockets: S S', 'Rune: Iron Rune', 'Rune: None', 'Sockets: J J', 'Implicits: 0', '+40 to maximum Life'].join('\n');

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

const close = (a: unknown, b: unknown) => Math.abs(Number(a) - Number(b)) <= 1e-6 * Math.max(1, Math.abs(Number(a)));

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

/** A session on the fixture in PoB's re-read form (its own export loaded back). */
async function primedSession(bridge: LuaBridge): Promise<BuildSession> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  return session;
}

async function test1StatWeights(bridge: LuaBridge): Promise<void> {
  log('Test 1: stat_weights on PoE2');
  const session = await primedSession(bridge);
  assert(DEFAULT_STAT_WEIGHT_MODS.some((l) => /Suppress Spell Damage/.test(l)), 'the PoE1 pack is unchanged');
  assert(!POE2_DEFAULT_STAT_WEIGHT_MODS.some((l) => /Suppress|Critical Strike|Skill Gems|Damage over Time Multiplier|of Enemy Elemental/.test(l)),
    'no PoE1-only lines in the PoE2 pack');
  const { checks } = await session.probeModLines([...POE2_DEFAULT_STAT_WEIGHT_MODS], ['CombinedDPS']);
  const bad = POE2_DEFAULT_STAT_WEIGHT_MODS.filter((_, i) => !checks[i]?.ok);
  assert(bad.length === 0, `PoE2 default lines PoB-PoE2 does not parse: ${bad.join('; ')}`);

  const result = await unchanged('default pack', session, bridge, () => computeStatWeights(session, {}, 'poe2'));
  assert(result.unparsed.length === 0 && result.weights.length === POE2_DEFAULT_STAT_WEIGHT_MODS.length,
    `default pack: ${result.weights.length} weights, unparsed ${JSON.stringify(result.unparsed)}`);
  const byMod = new Map(result.weights.map((w) => [w.mod, w]));
  assert((byMod.get('+30 to Dexterity')?.delta.CombinedDPS ?? 0) > 0 && (byMod.get('+50 to maximum Life')?.delta.TotalEHP ?? 0) > 0,
    'a bow build gains DPS from dexterity and EHP from life');
  assert(result.weights[0].delta.CombinedDPS! >= result.weights[result.weights.length - 1].delta.CombinedDPS!, 'ranked by CombinedDPS');
  await expectUserError('unparsed line', () => computeStatWeights(session, { mods: ['frobnicate the wombat'], rankBy: 'Nope' }, 'poe2'),
    /rankBy stat "Nope"/);
  const odd = await computeStatWeights(session, { mods: ['frobnicate the wombat'] }, 'poe2');
  assert(odd.unparsed.length === 1 && odd.weights.length === 0, 'an unparsed line is reported, not scored');

  // Parity with the Custom modifiers box (the customMods text option), with a custom modifier already there.
  await session.setConfigWithUndo({ customMods: '+20 to Strength' });
  const lines = ['+50 to maximum Life', '10% increased Attack Speed', '+30 to Dexterity', '+1 to Level of all Projectile Skills', '+100 to Deflection Rating'];
  const weighed = await unchanged('lines', session, bridge, () => computeStatWeights(session, { mods: lines, stats: ['CombinedDPS', 'TotalEHP', 'Life'] }, 'poe2'));
  for (const line of lines) {
    const row = weighed.weights.find((w) => w.mod === line)!;
    const viaConfig = await session.simulateConfig({ customMods: `+20 to Strength\n${line}` });
    for (const key of ['CombinedDPS', 'TotalEHP', 'Life']) {
      const expected = Number(viaConfig.after[key]) - Number(viaConfig.before[key]);
      assert(close(row.delta[key], expected), `${line}: ${key} ${row.delta[key]} vs customMods ${expected}`);
    }
  }
  await session.undoLastChange();
  log('  ok');
}

const row = (rows: UpgradeSuggestion[], slot: string): UpgradeSuggestion => {
  const r = rows.find((s) => s.slot === slot);
  assert(r, `no row for ${slot}`);
  return r;
};

async function test2SuggestUpgrades(bridge: LuaBridge): Promise<void> {
  log('Test 2: suggest_upgrades on PoE2');
  const session = await primedSession(bridge);
  const rows = await unchanged('suggest', session, bridge, () => session.suggestUpgrades(undefined, { modSlots: 2 }));
  // Charms
  const charm1 = row(rows, 'Charm 1');
  assert(charm1.kind === 'charm' && charm1.active === true && charm1.empty === false, `Charm 1: ${JSON.stringify(charm1)}`);
  assert(/Path of Exile 2 charm mods .* pass slot to run the search anyway/.test(charm1.modsError ?? ''), `Charm 1 mods: ${charm1.modsError}`);
  const charm2 = row(rows, 'Charm 2');
  assert(charm2.kind === 'charm' && charm2.priority === null && /gain not estimated/.test(charm2.note ?? '') && /^Empty charm slot: .*equip a charm first/.test(charm2.modsError ?? ''),
    `Charm 2 (one free charm slot): ${JSON.stringify(charm2)}`);
  const charm3 = row(rows, 'Charm 3');
  assert(charm3.priority === null && /^no free charm slot: the build has 2 charm slots/.test(charm3.note ?? ''), `Charm 3: ${JSON.stringify(charm3)}`);
  // Gear jewel sockets, limbs, flasks
  const socket = row(rows, 'Body Armour Jewel Socket 1');
  assert(socket.kind === 'jewel' && socket.parentSlot === 'Body Armour' && socket.priority !== null, `gear socket: ${JSON.stringify(socket)}`);
  const emptySocket = row(rows, 'Body Armour Jewel Socket 2');
  assert(emptySocket.kind === 'jewel' && emptySocket.priority === null && /^empty socket/.test(emptySocket.note ?? '') && !emptySocket.modsQueried,
    `empty gear socket: ${JSON.stringify(emptySocket)}`);
  const arm = row(rows, 'Arm 1');
  assert(arm.kind === 'limb' && arm.priority === null && /Transcendent Limbs are always normal items/.test(arm.modsError ?? ''), `Arm 1: ${JSON.stringify(arm)}`);
  const flask2 = row(rows, 'Flask 2');
  assert(flask2.kind === 'flask' && /Path of Exile 2 flask mods/.test(flask2.modsError ?? '') && !/flaskType/.test(flask2.modsError ?? ''),
    `Flask 2: ${JSON.stringify(flask2)}`);
  // The belt: emptied with Charm 1 turned off (no charm slots left), the same numbers as doing it for real.
  const belt = row(rows, 'Belt');
  assert(belt.error === undefined && /^measured with Charm 1 turned off/.test(belt.note ?? ''), `Belt: ${JSON.stringify(belt)}`);
  const base = await session.getStats();
  await session.setFlaskActive('Charm 1', false);
  await session.unequipItemWithDiff('Belt');
  const without = await session.getStats();
  await session.undoLastChange();
  await session.undoLastChange();
  assert(close(belt.dpsContribution, Number(base.CombinedDPS) - Number(without.CombinedDPS)) &&
    close(belt.ehpContribution, Number(base.TotalEHP) - Number(without.TotalEHP)),
    `belt contribution ${belt.dpsContribution}/${belt.ehpContribution} vs ${Number(base.CombinedDPS) - Number(without.CombinedDPS)}/${Number(base.TotalEHP) - Number(without.TotalEHP)}`);
  // Asked for with slot: the same measurement (the charms to turn off come from every slot, not the one measured).
  const targetedBelt = (await unchanged('Belt target', session, bridge, () => session.suggestUpgrades('Belt')))[0];
  assert(targetedBelt.error === undefined && targetedBelt.note === belt.note && targetedBelt.dpsContribution === belt.dpsContribution &&
    targetedBelt.ehpContribution === belt.ehpContribution && targetedBelt.priority === belt.priority,
    `targeted Belt = untargeted: ${JSON.stringify(targetedBelt)} vs ${JSON.stringify(belt)}`);
  // Suggested mods for the highest-priority gear slots, from PoB-PoE2's generator.
  const queried = rows.filter((s) => s.modsQueried);
  assert(queried.length === 2 && queried.every((s) => s.kind === 'gear' && !s.modsError && (s.suggestedMods?.length ?? 0) > 0),
    `queried: ${JSON.stringify(queried.map((s) => [s.slot, s.modsError]))}`);
  assert(queried.every((s) => s.suggestedMods!.every((m) => Number.isFinite(m.weight) && m.weight > 0 && typeof m.mod === 'string' &&
    m.mod.length > 0 && !m.mod.includes('Metadata/Items/'))), 'mods with names and positive weights');

  // A charm slot asked for runs the search; on this build only its Guard mods weigh anything, on a PoB that counts them.
  const target = await unchanged('Charm 1 target', session, bridge, () => session.suggestUpgrades('Charm 1'));
  assert(target.length === 1 && target[0].modsQueried && (GUARD_COUNTS
    ? !target[0].modsError && target[0].suggestedMods!.length > 0 && target[0].suggestedMods!.every((m) => /Guard/.test(m.mod) && m.weight > 0)
    : /Path of Exile 2 charm mods/.test(target[0].modsError ?? '') && !/pass slot/.test(target[0].modsError ?? '')),
    `Charm 1 asked for: ${JSON.stringify(target[0])}`);
  const helmet = await unchanged('Helmet target', session, bridge, () => session.suggestUpgrades('Helmet'));
  assert((helmet[0].suggestedMods?.length ?? 0) > 0, 'Helmet asked for gets mods');

  // An inactive charm: listed, not measured or ranked.
  await session.setFlaskActive('Charm 1', false);
  const inactive = row(await unchanged('inactive charm', session, bridge, () => session.suggestUpgrades(undefined, { modSlots: 0 })), 'Charm 1');
  assert(inactive.active === false && inactive.priority === null && inactive.dpsContribution === 0 &&
    /^Charm 1 is not active, so Path of Building does not apply the charm there/.test(inactive.note ?? ''), `inactive: ${JSON.stringify(inactive)}`);
  await session.undoLastChange();

  // Charm slots per item: "Charm Slots: N" / "Has N Charm Slots" counted once (PoB folds the local mod into
  // item.charmLimit), equal to the build's charm limit when the belt is the only source.
  const slotsOf = async () => bridge.send<{ slots: { slot: string; charmSlots?: number }[]; charms?: { active: number; limit: number } }>({ cmd: 'upgradeSlots' });
  const fixtureSlots = await slotsOf();
  assert(fixtureSlots.slots.find((r) => r.slot === 'Belt')?.charmSlots === 2 && fixtureSlots.charms?.limit === 2 && fixtureSlots.charms.active === 1,
    `fixture belt: ${JSON.stringify(fixtureSlots.charms)}`);
  assert(fixtureSlots.slots.filter((r) => r.charmSlots !== undefined).length === 1, 'only the belt gives charm slots');
  await session.swapItemWithDiff('Belt', THREE_SLOT_BELT);
  const threeSlots = await slotsOf();
  assert(threeSlots.slots.find((r) => r.slot === 'Belt')?.charmSlots === 3 && threeSlots.charms?.limit === 3, `three-slot belt: ${JSON.stringify(threeSlots.charms)}`);
  await session.undoLastChange();

  // Over the charm limit: refused up front.
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.swapItemWithDiff('Charm 3', SAPPHIRE_CHARM);
  await session.setFlaskActive('Charm 3', true);
  await unchanged('over the limit', session, bridge, () => expectUserError('over the limit', () => session.suggestUpgrades(),
    /^suggest_upgrades cannot run on this build: 3 charms are active but the build has 2 charm slots/));
  log('  ok');
}

interface ToolResult { content?: { type: string; text: string }[]; isError?: boolean }

async function test3Mcp(): Promise<void> {
  log('Test 3: end to end over MCP (game: poe2)');
  for (const t of ['suggest_upgrades', 'stat_weights']) assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-upgrades-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-upgrades-test', version: '0.0.0' });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const r = (await client.callTool({ name, arguments: { game: 'poe2', ...args } })) as ToolResult;
    const text = r.content?.[0]?.text ?? '';
    if (r.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as Record<string, any>;
  };
  try {
    const tools = (await client.listTools()).tools;
    const tagOf = (name: string) => tools.find((t) => t.name === name)?.description?.match(/^\[[^\]]+\]/)?.[0];
    assert(tagOf('suggest_upgrades') === '[PoE1+PoE2]' && tagOf('stat_weights') === '[PoE1+PoE2]', 'tool tags');
    await call('load_build', { source: fixtureXml });
    const up = await call('suggest_upgrades', { modSlots: 1 });
    const kinds = new Set(up.suggestions.map((s: any) => s.kind));
    assert(['gear', 'charm', 'flask', 'jewel', 'limb'].every((k) => kinds.has(k)), `kinds: ${[...kinds]}`);
    assert(up.suggestions.filter((s: any) => s.suggestedMods).length === 1 && !up.suggestions.some((s: any) => 'modsQueried' in s), 'one slot with mods');
    assert(typeof up.modsNote === 'string', 'modsNote');
    const sw = await call('stat_weights', {});
    assert(sw.unparsed.length === 0 && sw.weights.length === POE2_DEFAULT_STAT_WEIGHT_MODS.length, `stat_weights: ${sw.weights.length}`);
    const one = await call('stat_weights', { mods: ['+1% to Critical Hit Chance'], rankBy: 'CombinedDPS' });
    assert(one.weights[0].delta.CombinedDPS > 0, 'crit chance adds DPS');
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

const GAIN_STATS = ['CombinedDPS', 'TotalEHP', 'MissingFireResist', 'MissingColdResist', 'MissingLightningResist', ...['Str', 'Dex', 'Int'].flatMap((a) => [a, `Req${a}`])];

/** The rules every ranking follows: by gain, priority from it, slots without room or without an estimate behind the others. */
function checkRanking(label: string, rows: UpgradeSuggestion[]): void {
  const ranked = rows.filter((r) => r.priority !== null);
  assert(ranked.length > 0 && rows.slice(0, ranked.length).every((r) => r.priority !== null), `${label}: ranked slots first`);
  ranked.forEach((r, i) => {
    const score = r.gain!.score;
    assert(i === 0 || ranked[i - 1].gain!.score >= score, `${label}: ${r.slot} not in the order of the gains`);
    assert(r.priority === (score > 0 ? Math.min(100, Math.max(1, Math.round(score))) : 0), `${label}: ${r.slot} priority ${r.priority} for ${score}`);
    assert(r.dpsContribution !== null && r.ehpContribution !== null, `${label}: ${r.slot} keeps its contributions`);
    const { mods, sameModsAs, itemText } = r.benchmark!;
    assert(itemText === undefined, `${label}: ${r.slot} has a text only when asked for`);
    const jewel = r.kind !== 'gear';
    const count = (type: string): number => (mods ?? []).filter((m) => m.type === type).length;
    assert(sameModsAs !== undefined ? mods === undefined && ranked.findIndex((o) => o.slot === sameModsAs) < i
      : count('Prefix') + count('Suffix') > 0 && Math.max(count('Prefix'), count('Suffix')) <= (jewel ? 2 : 3), `${label}: ${r.slot} mods ${JSON.stringify(r.benchmark)}`);
    for (const m of mods ?? []) {
      const [tier, of] = m.tier.split('/').map(Number);
      assert(tier >= Math.min(3, of), `${label}: ${r.slot} ${m.mod}: tier ${m.tier} is better than the rule allows`);
    }
  });
  for (const r of rows.filter((s) => s.priority === null)) {
    assert(r.gain === undefined && r.benchmark === undefined && /gain not estimated/.test(r.note ?? ''), `${label}: ${r.slot} without a number says so: ${r.note}`);
  }
}

/**
 * One slot asked for: the gain the whole call gave (there plain jewels and weapons go through the calculator, here the
 * ordinary way), and a text that evaluate_changes, compare_items and the warnings' stats confirm.
 */
async function checkBenchmark(session: BuildSession, slot: string, listed?: UpgradeSuggestion): Promise<UpgradeSuggestion> {
  const [row] = await session.suggestUpgrades(slot, { modSlots: 0 });
  const { gain, benchmark } = row;
  assert(gain && benchmark?.itemText && benchmark.mods, `${slot}: no benchmark: ${row.note}`);
  if (listed) {
    const numbers = (r: UpgradeSuggestion): string => JSON.stringify([r.gain, r.dpsContribution, r.ehpContribution].map((v) => v ?? null));
    assert(JSON.stringify(listed.gain) === JSON.stringify(gain) && close(listed.dpsContribution, row.dpsContribution) && close(listed.ehpContribution, row.ehpContribution),
      `${slot}: alone ${numbers(row)}, in the whole call ${numbers(listed)}`);
  }
  const variants = [{ items: [{ slot, itemText: benchmark.itemText }] }];
  const { base, results } = await evaluateChanges(session, { variants, stats: GAIN_STATS });
  const { delta } = results[0];
  assert(delta && delta.CombinedDPS === gain.dps && delta.TotalEHP === gain.ehp, `${slot}: evaluate_changes ${JSON.stringify(results[0])}, gain ${JSON.stringify(gain)}`);
  const [candidate] = (await session.compareItems(slot, [benchmark.itemText])).candidates;
  assert(candidate.error === null && roundStat(candidate.diff?.CombinedDPS?.delta ?? 0) === gain.dps && roundStat(candidate.diff?.TotalEHP?.delta ?? 0) === gain.ehp,
    `${slot}: compare_items ${candidate.error} ${JSON.stringify([candidate.diff?.CombinedDPS, candidate.diff?.TotalEHP])}, gain ${JSON.stringify(gain)}`);
  for (const [moved, percent] of [[candidate.diff.CombinedDPS, gain.dpsPct], [candidate.diff.TotalEHP, gain.ehpPct]] as const) {
    if (moved) assert(Math.abs((percent ?? 0) - (100 * Number(moved.delta)) / Number(moved.before)) < 0.006, `${slot}: ${JSON.stringify(moved)} is not ${percent}%`);
  }
  // The warnings name exactly what the build has now and loses.
  const stat = (key: string, after: boolean): number => Number(base[key] ?? 0) + (after ? Number(delta[key] ?? 0) : 0);
  const warnings = (benchmark.warnings ?? []).join('; ');
  for (const element of ['Fire', 'Cold', 'Lightning']) {
    const lost = stat(`Missing${element}Resist`, false) === 0 && stat(`Missing${element}Resist`, true) > 0;
    assert(lost === warnings.includes(`${element} resistance would fall`), `${slot}: ${element} cap lost: ${lost}; ${warnings}`);
  }
  for (const attr of ['Str', 'Dex', 'Int']) {
    const short = (after: boolean): number => stat(`Req${attr}`, after) - stat(attr, after);
    if (short(true) > 0 && short(false) <= 0) assert(new RegExp(`attribute requirement not met: ${attr}`).test(warnings), `${slot}: ${attr} short by ${short(true)}; ${warnings}`);
  }
  // A mod's own worth: the same item as plain text without the mod's line.
  const plain = benchmark.itemText.split('\n').filter((l) => !/^(Crafted: |Prefix: |Suffix: )/.test(l));
  const lineOf = (mod: string): number => plain.findIndex((l) => /\{(prefix|suffix)\}/.test(l) && l.replace(/\{[^}]*\}/g, '') === mod);
  const own = benchmark.mods.find((m) => lineOf(m.mod) >= 0 && ((m.dpsPct ?? 0) > 0.5 || (m.ehpPct ?? 0) > 0.5));
  if (own) {
    const less = await session.probe({ stats: GAIN_STATS, variants: [plain, plain.filter((_, i) => i !== lineOf(own.mod))].map((l) => ({ items: [{ slot, itemText: l.join('\n') }] })) });
    for (const [key, worth] of [['CombinedDPS', own.dpsPct ?? 0], ['TotalEHP', own.ehpPct ?? 0]] as const) {
      const lost = (100 * (Number(less.results[0].stats[key]) - Number(less.results[1].stats[key]))) / Number(less.base[key]);
      assert(Math.abs(lost - worth) < 0.02, `${slot}: ${own.mod} is worth ${worth}% ${key}, without its line ${lost}%`);
    }
  }
  return row;
}

/** Failures and bounds of the gain estimates: they cost slots their gain, not the call its answer. */
async function checkFailures(session: BuildSession, bridge: LuaBridge, slot: string): Promise<void> {
  const realSend = bridge.send.bind(bridge);
  const failing = async (message: string): Promise<UpgradeSuggestion[]> => {
    (bridge as unknown as { send: typeof bridge.send }).send = (<T>(command: object, timeout?: number): Promise<T> => {
      const c = command as { cmd?: string; slot?: string };
      return c.cmd === 'benchmarkText' && c.slot === slot ? Promise.reject(new EngineCommandError(message)) : realSend<T>(command, timeout);
    }) as typeof bridge.send;
    try {
      return await session.suggestUpgrades(undefined, { modSlots: 0 });
    } finally {
      (bridge as unknown as { send: typeof bridge.send }).send = realSend;
    }
  };
  const rows = await failing('simulated benchmark failure');
  checkRanking('one failing slot', rows);
  const failed = rows.filter((r) => /simulated benchmark failure/.test(r.note ?? ''));
  assert(failed.length === 1 && failed[0].slot === slot && failed[0].priority === null && failed[0].dpsContribution !== null, `only ${slot} loses its gain: ${JSON.stringify(failed)}`);
  let error: unknown;
  await failing('simulated; call reset_build').catch((e: unknown) => { error = e; });
  assert(error instanceof EngineCommandError, `a failure naming reset_build fails the call: ${String(error)}`);
  // Out of time after a few looks at the clock: every slot is still listed, the ones left out say why.
  let looks = 0;
  const late = await session.suggestUpgrades(undefined, { modSlots: 0, limits: { timeBudgetMs: 3, clock: () => looks++ } });
  assert(late.length === rows.length && late.some((r) => /gain not estimated: the 0\.003 s time budget ran out; pass slot/.test(r.note ?? '')), 'time budget noted');
  assert(late.every((r) => (r.priority === null) === (r.gain === undefined)), 'no number for the slots left out');
}

/** Allocate the first passive-tree jewel socket with a path. */
async function allocateSocket(session: BuildSession): Promise<string> {
  for (const { slot } of (await session.getValidSlots()).filter((s) => s.kind === 'treeJewel')) {
    try {
      await session.allocateNodes([Number(slot.slice('Jewel '.length))]);
      return slot;
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
    }
  }
  throw new Error('no jewel socket can be allocated');
}

// Each grants a skill and is an explosion source.
const EXPLOSION = ['Implicits: 0', 'Grants Skill: Level 5 Contagion', 'Enemies you kill have a 10% chance to explode, dealing a tenth of their maximum Life as Chaos Damage'];
const EXPLOSION_ITEMS: Array<[string, string]> = [
  ['Body Armour', ['Rarity: RARE', 'Test Blast', 'Garment', ...EXPLOSION].join('\n')],
  ['Charm 2', ['Rarity: MAGIC', 'Ruby Charm', ...EXPLOSION].join('\n')],
];

async function checkExplosion(session: BuildSession, bridge: LuaBridge): Promise<void> {
  for (const [slot, text] of EXPLOSION_ITEMS) {
    await session.swapItemWithDiff(slot, text);
    const groups = (await session.listSkillGroups()).map((g) => g.source ?? '');
    assert(groups.includes('Explode') && groups.some((g) => g.startsWith('Item:')), `${slot}: the item's groups: ${groups.join(', ')}`);
    // The build's Intelligence holds the skill at a lower level; a what-if with more must not raise the build's own.
    await unchanged(`granted skill level, ${slot}`, session, bridge, () => session.probe({ stats: ['Life'], variants: [{ config: { customMods: '+100 to Intelligence' } }] }));
    await unchanged(`explosion source in ${slot}`, session, bridge, () => session.suggestUpgrades(undefined, { modSlots: 0 }));
    // PoB empties the charm slots here (no item changes): the undo brings the source back before the skills.
    await unchanged(`charm limit undone, ${slot}`, session, bridge, async () => {
      await session.applyChanges({ config: { customMods: 'Cannot use Charms' } });
      await session.undoLastChange();
    });
    await session.undoLastChange();
  }
}

async function test4Gains(bridge: LuaBridge): Promise<void> {
  log('Test 4: suggest_upgrades ranks by the gain of a benchmark item');
  const session = await primedSession(bridge);
  const journal = bridge.committedCount();
  const { suggestions: rows, benchmark } = await unchanged('gains', session, bridge, () => session.suggestUpgradesReport(undefined, { modSlots: 0 }));
  assert(/third-best tier that item level \d+/.test(benchmark), `the rule: ${benchmark}`);
  checkRanking('Core', rows);
  assert(rows.filter((r) => r.kind === 'gear').every((r) => r.gain), 'every gear slot has a gain');
  const slots = ['Weapon 1', 'Weapon 2', 'Body Armour', 'Body Armour Jewel Socket 1', 'Belt', 'Amulet', 'Gloves'];
  const alone = await unchanged('one slot', session, bridge, async () => {
    const out = new Map<string, UpgradeSuggestion>();
    for (const slot of slots) out.set(slot, await checkBenchmark(session, slot, row(rows, slot)));
    return out;
  });
  const bow = alone.get('Weapon 1')!.benchmark!;
  assert(bow.base === 'Recurve Bow' && !bow.baseChosen && bow.mods!.some((m) => /increased Physical Damage/.test(m.mod) && (m.dpsPct ?? 0) > 0),
    `local mods weighed on the bow: ${JSON.stringify(bow.mods)}`);
  assert((bow.itemText!.match(/^Rune: Storm Rune$/gm) ?? []).length === 2 && /^Quality: 10$/m.test(bow.itemText!), 'runes and quality kept');
  assert(alone.get('Body Armour')!.benchmark!.itemText!.includes('Sockets: J J J J J J'), 'jewel sockets kept');
  assert(/Has 2 Charm Slots/.test(alone.get('Belt')!.benchmark!.itemText!), 'charm slots kept');
  assert(alone.get('Amulet')!.benchmark!.baseChosen === true && row(rows, 'Ring 2').benchmark!.sameModsAs === 'Ring 1', 'empty slots: a chosen base; two rings listed once');
  // An empty socket asked for: a gain, still not ranked.
  const empty = await unchanged('empty socket', session, bridge, () => checkBenchmark(session, 'Body Armour Jewel Socket 2'));
  assert(empty.empty && empty.priority === null && empty.benchmark!.baseChosen === true, `empty socket: ${JSON.stringify(empty)}`);
  await unchanged('failures', session, bridge, () => checkFailures(session, bridge, 'Belt'));
  assert(bridge.committedCount() === journal, 'nothing journaled');
  await checkExplosion(session, bridge);
  // Rune and jewel sockets on one item.
  await session.swapItemWithDiff('Body Armour', MIXED_SOCKETS);
  const mixed = (await checkBenchmark(session, 'Body Armour')).benchmark!.itemText!;
  assert(/^Sockets: S S$/m.test(mixed) && /^Sockets: J J$/m.test(mixed) && /^Rune: Iron Rune$/m.test(mixed), `rune and jewel sockets kept: ${mixed}`);
  await session.undoLastChange();
  // A jewel on the passive tree: the calculator's numbers over all slots are those of the full recalculations alone.
  const treeSocket = await allocateSocket(session);
  await session.swapItemWithDiff(treeSocket, ['Rarity: RARE', 'Test Spark', 'Emerald', '10% increased Attack Speed', '10% increased Projectile Damage'].join('\n'));
  const withJewel = row(await session.suggestUpgrades(undefined, { modSlots: 0 }), treeSocket);
  assert(withJewel.kind === 'treeJewel' && (withJewel.dpsContribution ?? 0) > 0, `tree jewel: ${JSON.stringify(withJewel)}`);
  await unchanged('tree jewel', session, bridge, () => checkBenchmark(session, treeSocket, withJewel));

  // No gear at all: the first full recalculation on a build loaded without jewels restores exactly too.
  await session.loadBuild(readFileSync(path.join(testDir, 'fixtures', 'poe2', 'Release.xml'), 'utf8'));
  const bare = await session.suggestUpgrades(undefined, { modSlots: 0 });
  checkRanking('Release', bare);
  const weapon = row(bare, 'Weapon 1');
  assert(/(Staff|Wand)$/.test(weapon.benchmark?.base ?? '') && weapon.gain!.dpsPct! > 0, `a caster's empty weapon slot: ${JSON.stringify(weapon)}`);
  await unchanged('staff', session, bridge, () => checkBenchmark(session, 'Weapon 1', weapon));
  const capped = await unchanged('no full recalculations', session, bridge, () => session.suggestUpgrades(undefined, { modSlots: 0, limits: { maxFallbacks: 0 } }));
  checkRanking('no full recalculations', capped);
  assert(/gain not estimated: at most 0 benchmarks that need a full recalculation/.test(row(capped, 'Weapon 1').note ?? ''), `Weapon 1: ${JSON.stringify(row(capped, 'Weapon 1'))}`);
  const wands = await session.readItemData<{ results: Array<{ type?: string }> }>({ cmd: 'itemSearch', slot: 'Weapon 1', query: 'wand', kind: 'base' });
  assert(wands.results.some((r) => r.type === 'Wand'), 'wands are bases for Weapon 1');
  log('  ok');
}

async function main(): Promise<void> {
  const run = async (test: (bridge: LuaBridge) => Promise<void>): Promise<void> => {
    const bridge = new LuaBridge(env.paths, 120_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  };
  // Each test has its own engine; the gains, the longest, run beside the others.
  const gains = run(test4Gains);
  gains.catch(() => {});
  await run(test1StatWeights);
  await run(test2SuggestUpgrades);
  await test3Mcp();
  await gains;
  log('All PoE2 stat_weights / suggest_upgrades tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
