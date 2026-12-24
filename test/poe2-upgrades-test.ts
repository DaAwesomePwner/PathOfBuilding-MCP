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
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession, type UpgradeSuggestion } from '../src/build-session.js';
import { LuaBridge } from '../src/lua-bridge.js';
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
  assert(charm2.kind === 'charm' && charm2.priority === 100 && /^Empty charm slot: .*equip a charm first/.test(charm2.modsError ?? ''),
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

async function main(): Promise<void> {
  for (const test of [test1StatWeights, test2SuggestUpgrades]) {
    const bridge = new LuaBridge(env.paths, 120_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  }
  await test3Mcp();
  log('All PoE2 stat_weights / suggest_upgrades tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
