// find_best_for_slot on Path of Building Community (PoE2) (POB2_PATH; skipped without it, failed with
// REQUIRE_POB=1) and the fixture test/fixtures/poe2/Core.xml. The parts without an engine are in
// slot-search-test.ts.
//   1. Uniques: rows equal compare_items for the text `use` names (rings, belts that lower the charm limit, a
//      two-handed weapon that empties the off-hand, skill-granting amulets, charms and flasks on and off); gear
//      jewel sockets take none; refused past the charm limit.
//   2. Anoints: rows equal compare_items and swap_item; rolls and corruption enchantments stay; the present
//      anoint's worth; the stats of a notable a timeless jewel conquered are the ones PoB applies.
//   3. End to end over MCP with game: 'poe2': refused without a build, tags, compact reply.
//   After every search the export, undo depth, crash journal and probe fingerprint are unchanged.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession } from '../src/build-session.js';
import { getItemText } from '../src/item-data.js';
import { LuaBridge } from '../src/lua-bridge.js';
import type { SlotSearchLimits, SlotSearchOptions, SlotSearchResult } from '../src/slot-search.js';
import { UserError } from '../src/validation.js';
import { crashAndRestart } from './_poe2-tree-state.js';
import { setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const bridge = new LuaBridge(env.paths, 60_000, { game: env.game });
const session = new BuildSession(bridge);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');
const TREE_SOCKET = 60735;
const RUBY_CHARM = ['Rarity: MAGIC', 'Ruby Charm'].join('\n');
const SAPPHIRE_CHARM = ['Rarity: MAGIC', 'Sapphire Charm'].join('\n');
const WAND = ['Rarity: RARE', 'Test Wand', 'Withered Wand', '50% increased Spell Damage'].join('\n');
const FOCUS = ['Rarity: RARE', 'Test Focus', 'Twig Focus', '+30 to maximum Energy Shield'].join('\n');
const AMULET = ['Rarity: RARE', 'Test Choker', 'Crimson Amulet', 'Implicits: 2', '{enchant}+10% to Cold Resistance', '{range:0.5}(2-4) Life Regeneration per second',
  '{range:0.25}+(30-50) to maximum Life', '+20% to Fire Resistance', 'Corrupted'].join('\n');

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
    assert(pattern.test(e.message), `${label}: message ${JSON.stringify(e.message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 0.011 * Math.max(1, Math.abs(b) * 1e-6);
const change = (a: unknown, b: unknown): number => Number(b ?? 0) - Number(a ?? 0);
const left = (r: SlotSearchResult, reason: RegExp): { count: number; names: string[] } | undefined => r.leftOut.find((l) => reason.test(l.reason));

async function state(): Promise<string[]> {
  const xml = await session.exportXML(); // first: PoB's save re-parses every item
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return [...xml.split('\n'), `undo ${session.undoStackDepth()}`, JSON.stringify(bridge.getRecoveryState()), ...fp.map((l) => l.replace(/table: 0x[0-9a-f]+/g, 'table'))];
}

function assertSameState(label: string, after: string[], before: string[]): void {
  const at = after.findIndex((line, i) => line !== before[i]);
  assert(at < 0 && after.length === before.length, `${label} changed the build, the undo depth or the journal:\n${before[at]}\n${after[at]}`);
}

/** Search; the committed build must be exactly as before. */
async function search(opts: SlotSearchOptions, limits?: SlotSearchLimits): Promise<SlotSearchResult> {
  const before = await state();
  const r = await session.findBestForSlot(opts, limits);
  assertSameState(JSON.stringify(opts), await state(), before);
  return r;
}

/** Every row's text is the one `use` names, and its numbers are compare_items'. Returns the texts. */
async function rowsMatch(label: string, opts: SlotSearchOptions, r: SlotSearchResult, atLeast: number, activate?: boolean): Promise<string[]> {
  assert(r.results.length >= atLeast, `${label}: ${r.results.length} rows, expected at least ${atLeast}`);
  const texts: string[] = [];
  for (const row of r.results) {
    const args = opts.kind === 'anoint'
      ? { slot: opts.slot, anoint: row.name, position: opts.position }
      : { unique: row.name, roll: opts.roll ?? ('avg' as const) };
    const { text } = (await getItemText(session, args)) as { text: string };
    assert(row.itemText === text, `${label}: ${row.name}: get_item_text gives another text:\n${text}\n---\n${row.itemText}`);
    texts.push(text);
  }
  const compared = await session.compareItems(opts.slot, texts.length > 1 ? texts : [texts[0], texts[0]], activate);
  const base = compared.baseline.stats;
  r.results.forEach((row, i) => {
    const stats = compared.candidates[i].stats;
    assert(stats, `${label}: compare_items refused ${row.name}: ${compared.candidates[i].error}`);
    if (r.rankBy) assert(near(row.delta!, change(base[r.rankBy], stats[r.rankBy])), `${label}: ${row.name}: ${r.rankBy} ${row.delta} != ${change(base[r.rankBy], stats[r.rankBy])}`);
    for (const key of ['CombinedDPS', 'TotalEHP', 'Life', 'EnergyShield', 'FireResist', 'ColdResist', 'LightningResist', 'ChaosResist']) {
      if (key === r.rankBy) continue;
      const d = change(base[key], stats[key]);
      assert(near(row.deltas[key] ?? 0, Math.abs(d) < 0.005 ? row.deltas[key] ?? 0 : d), `${label}: ${row.name}: ${key} ${row.deltas[key]} != ${d}`);
    }
  });
  log(`  ${label}: ${r.results.length} of ${r.measured} rows equal compare_items`);
  return texts;
}

async function testUniques(): Promise<void> {
  log('Test 1: uniques');
  const rings: SlotSearchOptions = { slot: 'Ring 1', limit: 12, includeText: 12 };
  await rowsMatch('Ring 1', rings, await search(rings), 12);
  // Belts with fewer charm slots than the committed one need full recalculations, found while measuring.
  const belts: SlotSearchOptions = { slot: 'Belt', limit: 8, includeText: 8, roll: 'min' };
  await rowsMatch('Belt', belts, await search(belts), 8);
  const amulets: SlotSearchOptions = { slot: 'Amulet', query: 'Grants Skill', limit: 4, includeText: 4 };
  await rowsMatch('skill-granting amulets', amulets, await search(amulets, { maxFallbacks: 4 }), 4);

  // With a wand and a focus: a staff empties the off-hand.
  await session.swapItemWithDiff('Weapon 1', WAND);
  await session.swapItemWithDiff('Weapon 2', FOCUS);
  const staves: SlotSearchOptions = { slot: 'Weapon 1', query: 'staff', limit: 3, includeText: 3 };
  const staffRows = await search(staves, { maxFallbacks: 3 });
  await rowsMatch('Weapon 1 staves', staves, staffRows, 3);
  assert(staffRows.results.every((r) => r.empties?.some((e) => e.startsWith('Weapon 2 (Test Focus'))), `off-hand named: ${JSON.stringify(staffRows.results.map((r) => r.empties))}`);
  assert(left(staffRows, /at most 3 full recalculations/)!.count > 0, 'the rest is counted');
  await session.undoLastChange();
  await session.undoLastChange();

  // PoB 0.28 remembers a gone granted skill's settings and saves them: a what-if and an undo leave no trace, and
  // one the build already has stays.
  const staff = ((await getItemText(session, { unique: "Atziri's Rule" })) as { text: string }).text;
  const remembers = ['Classes', 'src/Classes'].some((dir) => {
    const file = path.join(env.paths.pobPath, dir, 'SkillsTab.lua');
    return existsSync(file) && readFileSync(file, 'utf8').includes('removedSocketGroupList');
  });
  /** The remembered groups in the build's state: none before 0.28. */
  const remembered = (lines: string[]): string[] => lines.filter((l) => l.startsWith('removedGroups'));
  for (const [i, label] of ['none remembered', 'one remembered'].entries()) {
    const before = await state();
    assert(remembered(before).length === (remembers ? i : 0), `${label}: ${JSON.stringify(remembered(before))}`);
    await session.compareItems('Weapon 1', [staff, staff]);
    assertSameState(`compare_items with a skill-granting staff (${label})`, await state(), before);
    await session.swapItemWithDiff('Weapon 1', staff);
    await session.undoLastChange();
    assertSameState(`swap_item and undo (${label})`, await state(), before);
    await session.swapItemWithDiff('Weapon 1', staff);
    await session.swapItemWithDiff('Weapon 1', WAND);
  }
  // The crash replay remembers it as well.
  const removedIn = (xml: string): string[] => xml.split('\n').filter((l) => /<Skill [^>]*removed="true"/.test(l));
  const saved = await session.exportXML();
  assert(removedIn(saved).length === (remembers ? 1 : 0), `remembered groups in the export: ${JSON.stringify(removedIn(saved))}`);
  await crashAndRestart(bridge, session, 'a remembered group');
  assert(JSON.stringify(removedIn(await session.exportXML())) === JSON.stringify(removedIn(saved)), 'the crash replay remembers the same group');
  await session.resetBuild();
  while (session.undoStackDepth() > 0) await session.undoLastChange();

  const charms: SlotSearchOptions = { slot: 'Charm 1', limit: 10, includeText: 10 };
  await rowsMatch('active charm slot', charms, await search(charms), 10);
  const inactive: SlotSearchOptions = { slot: 'Charm 2', limit: 10, includeText: 10 };
  const charmRows = await search(inactive);
  await rowsMatch('inactive charm slot', inactive, charmRows, 10, true);
  assert(charmRows.equipped === null && charmRows.notes?.some((n) => /Charm 2 is not active/.test(n)), JSON.stringify(charmRows.notes));
  const flasks: SlotSearchOptions = { slot: 'Flask 2', includeText: 10 };
  await rowsMatch('mana flask slot', flasks, await search(flasks), 3, true);

  const socket = await search({ slot: 'Body Armour Jewel Socket 1' });
  assert(socket.measured === 0 && socket.results.length === 0 && left(socket, /does not fit/), `gear jewel socket: ${JSON.stringify(socket.leftOut)}`);
  await expectUserError('no unique limbs', () => session.findBestForSlot({ slot: 'Arm 1' }), /no unique items for Arm 1/);
  await expectUserError('inactive weapon set', () => session.findBestForSlot({ slot: 'Weapon 1 Swap' }), /weapon set 2, which the build does not use/);

  // Past the charm limit nothing is measured.
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.swapItemWithDiff('Charm 3', SAPPHIRE_CHARM);
  await session.setFlaskActive('Charm 3', true);
  for (const kind of ['unique', 'anoint'] as const) {
    await expectUserError(`over the charm limit (${kind})`, () => session.findBestForSlot({ slot: 'Amulet', kind }), /^find_best_for_slot cannot run on this build: 3 charms are active/);
  }
  while (session.undoStackDepth() > 0) await session.undoLastChange();
  log('PASS');
}

/** Replace the anoint at `position` of the equipped amulet twice: each time the one there, the others keep their places. */
async function replaceTwice(label: string, anoints: string[], position: number, names: [string, string]): Promise<void> {
  const depth = session.undoStackDepth();
  const order = [...anoints];
  for (const name of names) {
    const next = (await getItemText(session, { slot: 'Amulet', position, anoint: name })) as { text: string; replaces?: string };
    assert(next.replaces === order[position - 1], `${label}: position ${position} replaces ${next.replaces}, not ${order[position - 1]}`);
    order[position - 1] = name;
    const found = [...next.text.matchAll(/Allocates (.+)/g)].map((m) => m[1]);
    assert(JSON.stringify(found) === JSON.stringify(order), `${label}: ${JSON.stringify(found)} != ${JSON.stringify(order)}`);
    await session.swapItemWithDiff('Amulet', next.text);
  }
  while (session.undoStackDepth() > depth) await session.undoLastChange();
}

/** The equipped amulet with its anoint at `position` given again: only the anoint lines' tags may change, no number. */
async function sameNumbers(label: string, position: number, anoint: string): Promise<string> {
  const { text } = (await getItemText(session, { slot: 'Amulet', position, anoint })) as { text: string };
  const { baseline, candidates } = await session.compareItems('Amulet', [text, text]);
  assert(JSON.stringify(candidates[0].stats) === JSON.stringify(baseline.stats), `${label}: the numbers change with the text:\n${text}`);
  return text;
}

async function testAnoints(): Promise<void> {
  log('Test 2: anoints');
  await expectUserError('empty slot', () => session.findBestForSlot({ slot: 'Amulet', kind: 'anoint' }), /Amulet is empty/);
  await expectUserError('not anointable', () => session.findBestForSlot({ slot: 'Belt', kind: 'anoint' }), /Belt cannot be anointed/);
  await session.swapItemWithDiff('Amulet', AMULET);
  const opts: SlotSearchOptions = { slot: 'Amulet', kind: 'anoint', limit: 15, includeText: 15 };
  const first = await search(opts);
  const texts = await rowsMatch('anoints on an amulet without one', opts, first, 15);
  assert(first.equipped!.anoint === null && first.notes?.some((n) => /corrupted/.test(n)), JSON.stringify([first.equipped, first.notes]));
  assert(first.results.every((r) => r.recipe!.split(' + ').length === 3 && r.stats), 'emotions named');
  assert(first.measured + first.leftOut.reduce((n, l) => n + l.count, 0) >= 874, 'every recipe of the 0_5 tree is measured or counted');
  for (const text of texts) {
    assert(/\{enchant\}.*\+10% to Cold Resistance/.test(text) && /^\{range:0\.25\}.*\+\(30-50\) to maximum Life/m.test(text) && /^Corrupted/m.test(text), `the item's own lines stay:\n${text}`);
    assert(text.match(/Allocates /g)?.length === 1, 'one anoint');
  }
  const best = first.results[0];
  const swapped = await session.swapItemWithDiff('Amulet', texts[0]);
  assert(near(best.delta!, change(first.base.CombinedDPS, swapped.after.CombinedDPS)), 'swap_item parity');

  // Now it is the present anoint: its worth is what it added, and it is not a candidate.
  const again = await search({ ...opts, limit: 5, includeText: 5, query: 'damage' });
  const present = again.equipped!.anoint as { name: string; worth: { delta: number } };
  assert(present.name === best.name && near(present.worth.delta, best.delta!), `worth: ${JSON.stringify(present)} vs ${best.delta}`);
  await rowsMatch('anoints replacing one', opts, again, 5);

  // The same anoint as a plain mod line (item text made by hand or a tool) counts in PoB too: it is replaced, not kept.
  const plainText = (rarity: string, title: string): string =>
    [`Rarity: ${rarity}`, title, 'Crimson Amulet', `Allocates ${best.name}`, '+20 to maximum Life'].join('\n');
  await session.swapItemWithDiff('Amulet', plainText('RARE', 'Oiled Choker'));
  const untagged = await search({ ...opts, limit: 5, includeText: 5 });
  const now = untagged.equipped!.anoint as { name: string; recipe: string; worth: { delta: number } } | null;
  assert(now?.name === best.name && now.recipe === best.recipe && near(now.worth.delta, best.delta!), `the untagged anoint is the present one: ${JSON.stringify(untagged.equipped)}`);
  assert(untagged.equipped!.anointable === undefined && untagged.notes === undefined, `a plain rare can be anointed: ${JSON.stringify([untagged.equipped, untagged.notes])}`);
  for (const text of await rowsMatch('anoints replacing an untagged one', opts, untagged, 5)) {
    assert(!text.includes(`Allocates ${best.name}`) && text.match(/Allocates /g)?.length === 1 && text.includes('+20 to maximum Life'), `one anoint:\n${text}`);
  }
  // A unique PoB does not know: the line is taken as its own mod.
  await session.swapItemWithDiff('Amulet', plainText('UNIQUE', 'Unheard-of Choker'));
  const own = await search({ ...opts, limit: 3, includeText: 3 });
  assert(own.equipped!.anoint === null && own.results.every((r) => r.itemText!.includes(`Allocates ${best.name}`)), `a unique's own line stays: ${JSON.stringify(own.equipped)}`);

  // Positions count anoints only (a corruption enchantment is none) and survive the round trip, tagged or not.
  const [one, two] = first.results.slice(1).map((r) => r.name);
  const names = first.results.slice(3, 5).map((r) => r.name) as [string, string];
  const body = ['Can have 1 additional Instilled Modifier', '+20 to maximum Life'];
  const amulet = (implicits: string[], lines: string[]): string =>
    ['Rarity: RARE', 'Oiled Choker', 'Crimson Amulet', `Implicits: ${implicits.length}`, ...implicits, ...lines, ...body, 'Corrupted'].join('\n');
  const corruption = '{enchant}+10% to Cold Resistance';
  const mixes: Array<[string, string]> = [
    ['two untagged', amulet([corruption], [`Allocates ${one}`, `Allocates ${two}`])],
    ['corruption first, one tagged', amulet([corruption, `{enchant}Allocates ${one}`], [`Allocates ${two}`])],
    ['corruption last, one tagged', amulet([`{enchant}Allocates ${one}`, corruption], [`Allocates ${two}`])],
  ];
  for (const [label, mix] of mixes) {
    await session.swapItemWithDiff('Amulet', mix);
    for (const position of [2, 1]) {
      await replaceTwice(label, [one, two], position, names);
      const again = await sameNumbers(label, position, [one, two][position - 1]);
      assert(again.match(/\{enchant\}Allocates /g)?.length === 2 && again.includes(corruption), `${label}: every anoint tagged, the corruption kept:\n${again}`);
    }
    await session.undoLastChange();
  }
  // An untagged anoint that is switched off keeps that and its other marks; as the present one it is worth nothing.
  await session.swapItemWithDiff('Amulet', mixes[1][1].replace(/^Allocates /m, '{custom}{disabled}Allocates '));
  const offLine = (t: string): string | undefined => t.split('\n').find((l) => l.endsWith(`Allocates ${two}`));
  const beside = (await getItemText(session, { slot: 'Amulet', position: 1, anoint: names[0] })) as { text: string };
  for (const t of [beside.text, await sameNumbers('one switched off', 1, one)]) {
    assert(['{disabled}', '{custom}', '{enchant}'].every((mark) => offLine(t)?.includes(mark)), `the untouched anoint keeps its marks:\n${t}`);
  }
  const offOpts: SlotSearchOptions = { slot: 'Amulet', kind: 'anoint', position: 2, query: two, limit: 50, includeText: 50 };
  const off = await search(offOpts);
  const switchedOff = off.equipped!.anoint as { name: string; inactive?: boolean; worth: { delta: number; deltas: object } };
  assert(switchedOff.name === two && switchedOff.inactive === true && switchedOff.worth.delta === 0 && Object.keys(switchedOff.worth.deltas).length === 0, `switched off, worth nothing: ${JSON.stringify(switchedOff)}`);
  assert(off.notes?.some((n) => n.includes(`${two} is switched off`)) && off.results.some((r) => r.name === two && !offLine(r.itemText!)?.includes('{disabled}')), `switching it on is a row: ${JSON.stringify([off.notes, off.results.map((r) => r.name)])}`);
  await rowsMatch('switching an anoint on', offOpts, off, 1);
  await session.undoLastChange();

  // Corrupted, mirrored and sanctified items take no new anoint in the game: ranked all the same, but said first.
  for (const [line, word] of [['Sanctified', 'sanctified'], ['Mirrored', 'mirrored'], ['Corrupted', 'corrupted'], ['Twice Corrupted', 'twice corrupted']]) {
    await session.swapItemWithDiff('Amulet', AMULET.replace(/Corrupted$/, line));
    const locked = await search({ ...opts, limit: 3 });
    assert(locked.results.length === 3 && locked.equipped!.anointable === false, `${line}: ${JSON.stringify(locked.equipped)}`);
    assert(locked.notes?.[0].startsWith(`The equipped amulet is ${word}: `) && /cannot be given a new or different anoint/.test(locked.notes[0]), `${line}: ${JSON.stringify(locked.notes)}`);
    await session.undoLastChange();
  }
  // Conquered notables read as PoB has them on the tree with the jewel in (this PoB changes none of their stats yet).
  type Listed = { name: string; stats: string; same?: string; becomes?: string };
  const listed = async (): Promise<Listed[]> => (await bridge.send<{ candidates: Listed[] }>({ cmd: 'slotCandidates', slot: 'Amulet', kind: 'anoint' })).candidates;
  await session.allocateNodes([TREE_SOCKET]);
  const plain = await listed();
  await session.swapItemWithDiff(`Jewel ${TREE_SOCKET}`, ['Rarity: UNIQUE', 'Undying Hate', 'Timeless Jewel', 'Radius: Very Large', 'Implicits: 0',
    'Glorifying the defilement of 1000 souls in tribute to Amanamu', 'Passives in radius are Conquered by the Abyssals', 'Historic'].join('\n'));
  const conquered = await listed();
  const alone = conquered.filter((c, i) => c.same === undefined && plain[i].same !== undefined);
  assert(conquered.length === plain.length && alone.length > 0, `the jewel reaches ${alone.length} notables`);
  assert(conquered.every((c, i) => c.name === plain[i].name && c.stats === plain[i].stats && c.becomes === undefined), 'names and stats');
  while (session.undoStackDepth() > 0) await session.undoLastChange();
  log('PASS');
}

async function testMcp(): Promise<void> {
  log('Test 3: end to end over MCP (game: poe2)');
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-slot-search-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-slot-search-test', version: '0.0.0' });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> => {
    const r = (await client.callTool({ name, arguments: { game: 'poe2', ...args } })) as { isError?: boolean; content?: Array<{ text?: string }> };
    return { isError: r.isError === true, text: r.content?.[0]?.text ?? '' };
  };
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === 'find_best_for_slot');
    assert(tool, 'find_best_for_slot is listed');
    assert(tool.description?.startsWith('[PoE1+PoE2]'), 'the tool is tagged');
    assert(tool.annotations?.readOnlyHint === true, 'read-only');
    assert(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }).length < 2000, `definition: ${JSON.stringify(tool).length} characters`);
    for (const [name, args] of [['find_best_for_slot', { slot: 'Ring 1' }], ['get_item_text', { slot: 'Amulet', anoint: 'Tranquility' }]] as const) {
      const r = await call(name, args);
      assert(r.isError && r.text.startsWith('No build loaded in the PoE2 engine'), `${name} without a build: ${r.text}`);
    }
    const loaded = await call('load_build', { source: readFileSync(env.fixturePath, 'utf8') });
    assert(!loaded.isError, loaded.text);
    const r = await call('find_best_for_slot', { slot: 'Ring 1', limit: 2 });
    assert(!r.isError && !r.text.includes('\n') && r.text.length < 4000, `reply: ${r.text.slice(0, 300)}`);
    const reply = JSON.parse(r.text) as SlotSearchResult;
    assert(reply.results.length === 2 && reply.more! > 10 && reply.use.includes('get_item_text') && reply.results[0].itemText === undefined, r.text.slice(0, 400));
    const bad = await call('find_best_for_slot', { slot: 'Ring 9' });
    assert(bad.isError && /Unknown slot/.test(bad.text), bad.text);
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('PASS');
}

async function main(): Promise<void> {
  try {
    await session.loadBuild(readFileSync(env.fixturePath, 'utf8'));
    await testUniques();
    await testAnoints();
  } finally {
    await bridge.shutdown();
  }
  await testMcp();
  log('All PoE2 slot-search tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e);
  process.exit(1);
});
