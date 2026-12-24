// search_items / get_item_text / list_item_mods / build_item on Path of
// Building Community (PoE2) (POB2_PATH; skipped without it, failed with
// REQUIRE_POB=1) and the fixture test/fixtures/poe2/Core.xml.
//
//   1. search_items: uniques and bases, PoE2 slot filters (Flask 1 life /
//      Flask 2 mana flasks, charms, limbs, off-hands), base fields.
//   2. get_item_text: unique variants, a base with every rune socket.
//   3. list_item_mods: PoB-PoE2's spawn weights (GetModSpawnWeight), charms;
//      bench mods and influences refused.
//   4. build_item: runes and soul cores (combined rune lines, PoB's names,
//      round trip through swap_item), sockets, rarities, header lines; every
//      refusal. The PoE1-only / PoE2-only arguments are refused per game.
//   Nothing changes the build (export and probe fingerprint).
//   5. End to end over MCP with game: 'poe2'.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession } from '../src/build-session.js';
import { buildItem, getItemText, listItemMods, searchItems, type BuildItemArgs } from '../src/item-data.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = readFileSync(env.fixturePath, 'utf8');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');
const HEATPROOFING = "Hayoxi's Soul Core of Heatproofing";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function expectUserError(label: string, fn: () => Promise<unknown> | unknown, pattern: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected a UserError, got ${String(e)}`);
    assert(pattern.test((e as Error).message), `${label}: message ${JSON.stringify((e as Error).message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

interface State { xml: string; fingerprint: string[] }

async function state(session: BuildSession, bridge: LuaBridge): Promise<State> {
  const xml = await session.exportXML();
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return { xml, fingerprint: fp.map((line) => line.replace(/table: 0x[0-9a-f]+/g, 'table')) };
}

function assertSameState(label: string, actual: State, expected: State): void {
  const diff = actual.fingerprint.find((l, i) => l !== expected.fingerprint[i]);
  assert(actual.fingerprint.length === expected.fingerprint.length && diff === undefined, `${label}: probe fingerprint differs: ${diff}`);
  assert(actual.xml === expected.xml, `${label}: the export changed`);
}

type Row = Record<string, any>;

async function testItemData(bridge: LuaBridge): Promise<void> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  const before = await state(session, bridge);
  const search = (args: Parameters<typeof searchItems>[1]) => searchItems(session, args) as Promise<Row>;
  const text = (args: Parameters<typeof getItemText>[1]) => getItemText(session, args) as Promise<Row>;
  const mods = (args: Parameters<typeof listItemMods>[1]) => listItemMods(session, args, 'poe2') as Promise<Row>;
  const build = (args: BuildItemArgs) => buildItem(session, args, 'poe2') as Promise<Row>;

  log('Test 1: search_items');
  const tabula = await search({ query: 'Tabula Rasa', kind: 'unique' });
  assert(tabula.results[0]?.name === 'Tabula Rasa' && tabula.results[0].slot === 'Body Armour', `Tabula Rasa: ${JSON.stringify(tabula.results[0])}`);
  const garment = await text({ unique: tabula.results[0].name });
  assert(tabula.results[0].base === 'Garment' && garment.base === 'Garment' && garment.jewelSockets === 6, 'unique base and jewel sockets');
  const buckler = await search({ query: 'Leather Buckler', kind: 'base', slot: 'Weapon 2' });
  assert(buckler.results[0]?.name === 'Leather Buckler' && buckler.results[0].slot === 'Weapon 2' && buckler.results[0].runeSockets > 0,
    `Leather Buckler: ${JSON.stringify(buckler.results[0])}`);
  const name = buckler.results[0].name;
  const plain = await text({ base: name.toLowerCase() });
  const rollable = await mods({ base: name, query: 'life' });
  assert(rollable.base === name && rollable.total > 0, 'display name finds buckler affixes');
  const crafted = await build({ base: name, mods: [rollable.mods[0].id] });
  assert(plain.base === name && crafted.base === name && crafted.affixes[0].id === rollable.mods[0].id &&
    !JSON.stringify([buckler, plain, rollable, crafted, garment]).includes('Metadata/Items/'), 'display names through lookup, text and crafting');
  const byId = await search({ query: 'Metadata/Items/', kind: 'base' });
  assert(byId.total === 0, 'internal metadata paths are not searchable names');
  // PoB can have two visible bases named Ornate Buckler. Its default
  // must be the same in the search, in the item text and after parsing.
  const ornate = await search({ query: 'Ornate Buckler', kind: 'base' });
  const matches = ornate.results.filter((r: Row) => r.name === 'Ornate Buckler');
  const shield = await text({ base: 'Ornate Buckler' });
  assert(matches.length === 1 && shield.base === matches[0].name && shield.levelReq === matches[0].levelReq &&
    !shield.text.includes('Metadata/Items/'), 'one round-trippable default for a shared base name');
  await expectUserError('similar bases', () => text({ base: 'leather buck' }), /did you mean: Leather Buckler/);
  // PoB-PoE2 0.28 split the type "Shield" into Targe, Crest Shield, Tower Shield and Buckler.
  const shields = await search({ slot: 'Shield', kind: 'base', limit: 1 });
  const offhands = await search({ slot: 'Weapon 2', kind: 'base', query: 'shield', limit: 100 });
  assert(shields.total > 100 && offhands.total > 0 && offhands.results.every((r: Row) => r.slot === 'Weapon 2'), `shields: ${shields.total}, ${offhands.total}`);
  for (const shieldBase of ['Hardwood Targe', 'Blazon Crest Shield', 'Splintered Tower Shield', 'Leather Buckler']) {
    const found = await search({ query: shieldBase, kind: 'base', slot: 'Weapon 2' });
    assert(found.results[0]?.name === shieldBase && found.results[0].slot === 'Weapon 2', `${shieldBase}: ${JSON.stringify(found.results[0])}`);
    const byType = await search({ query: shieldBase, kind: 'base', slot: 'Shield' });
    assert(byType.results[0]?.name === shieldBase, `${shieldBase} by item type`);
  }
  const mana = await search({ slot: 'Flask 2', kind: 'base', limit: 100 });
  assert(mana.total > 0 && mana.results.every((r: Row) => r.type === 'Flask' && r.subType === 'Mana' && r.slot === 'Flask 2'), 'Flask 2: mana flasks');
  const life = await search({ slot: 'Flask 1', kind: 'base', limit: 100 });
  assert(life.total > 0 && life.results.every((r: Row) => r.subType === 'Life' && r.slot === 'Flask 1'), 'Flask 1: life flasks');
  const charms = await search({ slot: 'Charm 1', kind: 'any', limit: 100 });
  assert(charms.total > 0 && charms.results.every((r: Row) => r.type === 'Charm' && r.slot === 'Charm 1'), 'Charm 1: charms');
  const arms = await search({ slot: 'Arm 1', kind: 'base', limit: 100 });
  assert(arms.total > 0 && arms.results.every((r: Row) => r.subType === 'Transcendent Arm' && r.slot === 'Arm 1'), 'Arm 1: arms');
  const focus = await search({ query: 'focus', kind: 'base', slot: 'Weapon 2', limit: 3 });
  assert(focus.total > 0 && focus.results.every((r: Row) => r.slot === 'Weapon 2'), 'foci go in Weapon 2');
  const belt = await search({ query: 'Rawhide Belt', kind: 'base' });
  assert(belt.results[0]?.charmSlots !== undefined, `belt charm slots: ${JSON.stringify(belt.results[0])}`);
  log('  ok');

  log('Test 2: get_item_text');
  // Both variants roll +100 at best, so they are compared at their lowest rolls.
  const amulet = await text({ unique: 'Astramentis', roll: 'min' });
  assert(JSON.stringify(amulet.variants) === JSON.stringify(['Pre 0.2.0', 'Current']) && amulet.variant === 'Current', `Astramentis: ${amulet.variant}`);
  const old = await text({ unique: 'Astramentis', variant: 'Pre 0.2.0', roll: 'min' });
  assert(old.variant === 'Pre 0.2.0' && /Selected Variant: 1/.test(old.text) && old.mods.join() !== amulet.mods.join(), `Pre 0.2.0: ${old.mods.join('; ')}`);
  // PoB's variant groups (0.27) keep PoB's own selection: naming a variant is refused, never ignored.
  if (/Selected Variant Group:/.test((await text({ unique: 'The Adorned' })).text)) {
    await expectUserError('variant groups', () => text({ unique: 'The Adorned', variant: 'Uncultivated' }), /picks its mods by variant groups/);
  }
  const helm = await text({ base: 'Rusted Greathelm' });
  assert(helm.sockets === 3 && JSON.stringify(helm.runes) === JSON.stringify(['None', 'None', 'None']) && /Sockets: S S S/.test(helm.text),
    `Rusted Greathelm: ${helm.sockets} ${JSON.stringify(helm.runes)}`);
  log('  ok');

  log('Test 3: list_item_mods');
  const helmMods = await mods({ base: 'Rusted Greathelm', query: 'life' });
  assert(helmMods.total > 0 && helmMods.prefixLimit === 3 && helmMods.suffixLimit === 3, `helm mods: ${helmMods.total} ${helmMods.prefixLimit}`);
  assert(helmMods.mods.every((m: Row) => m.weight > 0 && /life/i.test(`${m.text} ${m.id} ${m.affix}`)), 'every listed mod can roll');
  assert(helmMods.mods.some((m: Row) => m.id === 'LocalIncreasedArmourAndLife6' && m.tier === 1), 'tier 1 armour and life');
  const charmMods = await mods({ base: 'Stone Charm' });
  assert(charmMods.prefixLimit === 1 && charmMods.suffixLimit === 1 && charmMods.mods.some((m: Row) => m.id === 'CharmGuardWhileActive6'),
    `Stone Charm mods: ${charmMods.prefixLimit} ${charmMods.mods.length}`);
  await expectUserError('includeCrafted', () => mods({ base: 'Rusted Greathelm', includeCrafted: true }), /includeCrafted is PoE1 only/);
  await expectUserError('influences', () => mods({ base: 'Rusted Greathelm', influences: ['Shaper'] }), /influences are PoE1 only/);
  await expectUserError('bridge includeCrafted', () => session.readItemData({ cmd: 'itemMods', base: 'Rusted Greathelm', includeCrafted: true }),
    /includeCrafted is PoE1 only/);
  log('  ok');

  log('Test 4: build_item');
  const bow = await build({ base: 'Recurve Bow', name: 'Rune Test', runes: ['Storm Rune', 'storm rune'] });
  assert(bow.sockets >= 2 && bow.runes[0] === 'Storm Rune' && bow.runes[1] === 'Storm Rune', `bow runes: ${JSON.stringify(bow.runes)}`);
  const lightning = bow.runeMods.filter((l: string) => /Lightning Damage$/.test(l));
  assert(lightning.length === 1 && /^Adds 2 to 40 Lightning Damage$/.test(lightning[0]), `one combined rune line: ${JSON.stringify(bow.runeMods)}`);
  assert(/Rune: Storm Rune\nRune: Storm Rune/.test(bow.text), 'Rune lines in the text');
  // Round trip: the text equips as built.
  await session.swapItemWithDiff('Weapon 1', bow.text);
  const equipped = (await session.listEquippedItems()).find((i) => i.slot === 'Weapon 1') as Row | undefined;
  assert(equipped?.runes?.[0] === 'Storm Rune' && equipped.runes[1] === 'Storm Rune', `equipped runes: ${JSON.stringify(equipped?.runes)}`);
  await session.undoLastChange();
  const two = await build({ base: 'Recurve Bow', sockets: 2, runes: ['Storm Rune'] });
  assert(two.sockets === 2 && JSON.stringify(two.runes) === JSON.stringify(['Storm Rune', 'None']) && /Sockets: S S\n/.test(two.text), 'sockets: 2');
  const none = await build({ base: 'Recurve Bow', sockets: 0 });
  assert(none.sockets === undefined && !/Sockets:/.test(none.text), 'sockets: 0');
  const greathelm = await build({ base: 'Rusted Greathelm', rarity: 'normal', sockets: 1, runes: [HEATPROOFING] });
  assert(greathelm.runes[0] === HEATPROOFING && greathelm.runeMods.length === 1 && /Armour also applies to Cold Damage/.test(greathelm.runeMods[0]),
    `soul core: ${JSON.stringify(greathelm.runeMods)}`);
  const rare = await build({ base: 'Rusted Greathelm', mods: ['LocalIncreasedArmourAndLife6'], runes: ['Iron Rune'] });
  assert(rare.affixes[0]?.id === 'LocalIncreasedArmourAndLife6' && rare.runes[0] === 'Iron Rune' && rare.rarity === 'RARE', 'rare with a rune');
  const charm = await build({ base: 'Stone Charm', mods: ['CharmGuardWhileActive6'] });
  assert(charm.rarity === 'MAGIC' && charm.charmSlots === undefined && charm.sockets === undefined, 'a charm is magic by default');
  const limb = await build({ base: 'Guarding Arm' });
  assert(limb.rarity === 'NORMAL' && limb.slot === 'Arm 1', `a limb is normal: ${limb.rarity} ${limb.slot}`);
  const beltItem = await build({ base: 'Rawhide Belt', mods: [] });
  assert(typeof beltItem.charmSlots === 'number', `belt charmSlots: ${beltItem.charmSlots}`);

  const refusals: [string, BuildItemArgs, RegExp][] = [
    ['a soul core on boots', { base: 'Rough Greaves', runes: [HEATPROOFING] }, /does not fit Rough Greaves/],
    ['more runes than sockets', { base: 'Rusted Greathelm', sockets: 1, runes: ['Iron Rune', 'Iron Rune'] }, /2 runes or soul cores but the item has 1 rune socket/],
    ['runes on a ring', { base: 'Ruby Ring', runes: ['Iron Rune'] }, /has no rune sockets/],
    ['sockets on a ring', { base: 'Ruby Ring', sockets: 1 }, /has no rune sockets/],
    ['too many sockets', { base: 'Rusted Greathelm', sockets: 4 }, /at most 3 rune sockets/],
    ['an unknown rune', { base: 'Rusted Greathelm', runes: ['Mystery Rune'] }, /Unknown rune or soul core "Mystery Rune"/],
    ['crafted', { base: 'Rusted Greathelm', crafted: ['+(16-20)% to Lightning Resistance'] }, /crafted \(crafting bench mods\) is PoE1 only/],
    ['influences', { base: 'Rusted Greathelm', influences: ['Shaper'] }, /influences are PoE1 only/],
    ['a rare charm', { base: 'Stone Charm', rarity: 'rare' }, /cannot be rare/],
    ['a magic limb', { base: 'Guarding Arm', rarity: 'magic' }, /always normal/],
    ['a header implicit', { base: 'Rusted Greathelm', implicits: ['Charm Slots: 3'] }, /item header "Charm Slots"/],
    ['a base id override', { base: 'Rusted Greathelm', implicits: ['Base Type Id: other'] }, /item header "Base Type Id"/],
    ['a flag name', { base: 'Rusted Greathelm', name: 'Sanctified' }, /flag line/],
    ['a flag implicit', { base: 'Rusted Greathelm', implicits: ['Twice Corrupted'] }, /flag line/],
    ['an augment type override', { base: 'Rusted Greathelm', implicits: ['This item gains bonuses from Socketed Items as though it was a Body Armour'] },
      /changes which runes and soul cores fit the item or what they do/],
    ['a soul core type override', { base: 'Rusted Greathelm', implicits: ['This item gains bonuses from Socketed Soul Cores as though it was also a Boots'] },
      /changes which runes and soul cores fit/],
    ['soul cores only', { base: 'Rusted Greathelm', implicits: ['Only Soul Cores can be Socketed in this item'] }, /changes which runes and soul cores fit/],
    ['socketed rune effect', { base: 'Rusted Greathelm', implicits: ['50% increased effect of Socketed Runes'] }, /changes which runes and soul cores fit/],
  ];
  for (const [label, args, pattern] of refusals) await expectUserError(label, () => build(args), pattern);
  // The bridge refuses them too.
  await expectUserError('bridge crafted', () => session.readItemData({ cmd: 'itemBuild', base: 'Rusted Greathelm', crafted: ['x'], mods: [] }),
    /crafted \(crafting bench mods\) is PoE1 only/);
  await expectUserError('bridge influences', () => session.readItemData({ cmd: 'itemBuild', base: 'Rusted Greathelm', influences: ['Shaper'] }),
    /influences are PoE1 only/);
  // PoE2-only arguments on PoE1 (refused before any engine work).
  const noSession = null as unknown as BuildSession;
  await expectUserError('PoE1 runes', () => buildItem(noSession, { base: 'Vaal Regalia', runes: ['Iron Rune'] }, 'poe1'), /runes is PoE2 only/);
  await expectUserError('PoE1 sockets', () => buildItem(noSession, { base: 'Vaal Regalia', sockets: 1 }, 'poe1'), /sockets is PoE2 only/);
  log('  ok');

  assertSameState('item data', await state(session, bridge), before);
}

interface ToolResult { content?: { type: string; text: string }[]; isError?: boolean }

async function testMcp(): Promise<void> {
  log('Test 5: end to end over MCP (game: poe2)');
  for (const t of ['search_items', 'get_item_text', 'list_item_mods', 'build_item']) assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-item-data-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-item-data-test', version: '0.0.0' });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const r = (await client.callTool({ name, arguments: { game: 'poe2', ...args } })) as ToolResult;
    const t = r.content?.[0]?.text ?? '';
    if (r.isError) throw new Error(`${name}: ${t}`);
    return JSON.parse(t) as Record<string, any>;
  };
  try {
    const tools = (await client.listTools()).tools;
    for (const t of ['search_items', 'get_item_text', 'list_item_mods', 'build_item']) {
      assert(tools.find((x) => x.name === t)?.description?.startsWith('[PoE1+PoE2]'), `${t} tag`);
    }
    await call('load_build', { source: fixtureXml });
    const item = await call('build_item', { base: 'Rusted Greathelm', mods: ['LocalIncreasedArmourAndLife6'], sockets: 1, runes: [HEATPROOFING] });
    assert(item.runes?.[0] === HEATPROOFING && item.affixes?.length === 1, `MCP build_item: ${JSON.stringify(item).slice(0, 300)}`);
    const swapped = await call('swap_item', { slot: 'Helmet', itemText: item.text });
    assert(swapped.game === 'poe2', 'the built item equips');
    const found = await call('search_items', { query: 'Tabula Rasa' });
    assert(found.results[0]?.name === 'Tabula Rasa', 'MCP search_items');
    const refused = (await client.callTool({ name: 'build_item', arguments: { game: 'poe2', base: 'Rusted Greathelm', influences: ['Shaper'] } })) as ToolResult;
    assert(refused.isError && /influences are PoE1 only/.test(refused.content?.[0]?.text ?? ''), 'MCP refusal');
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

async function main(): Promise<void> {
  const bridge = new LuaBridge(env.paths, 120_000, { game: 'poe2' });
  await bridge.start();
  try {
    await testItemData(bridge);
  } finally {
    await bridge.shutdown();
  }
  await testMcp();
  log('All PoE2 item data tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
