// Path of Exile 2 item and slot tools on Path of Building Community (PoE2)
// (POB2_PATH; skipped without it, failed with REQUIRE_POB=1) and the fixture
// test/fixtures/poe2/Core.xml (a Deadeye: a rune-socketed bow in Weapon 1,
// Tabula Rasa with six jewel sockets and a jewel in socket 1, a belt with two
// charm slots, an active Stone Charm in Charm 1, an active Life flask).
//
//   1. Slots: list_valid_slots (kinds, charm / flask `active`, gear jewel
//      sockets by the parent item's count, Arm / Leg, weapon swap, Ring 3
//      hidden), list_equipped_items (runes, jewel sockets, charm slots,
//      parentSlot), get_item_in_slot; refusals for items that do not fit
//      (Life / Mana flask slots, limbs, charms, unique or parentless gear
//      jewels, sockets beyond the parent's count) change nothing; swap_item /
//      unequip_item undo exactly; game-copied item text (`Item Class:`).
//   2. Charms: set_flask_active on charm slots (refusals, unchanged, undo,
//      crash replay); compare_items `activate` and the inactive-slot refusal;
//      the charm limit (every what-if over it refused, also in a multi-variant
//      call while the build is over it; the what-if search tools refused up
//      front with the remedy; commits noted, listings noted).
//   3. Parity, bit exact: evaluate_changes (probe) vs apply_changes vs
//      swap_item (+ set_flask_active / allocate_nodes) for gear, a charm, a
//      Mana flask, a jewel in a gear jewel socket and in a passive-tree
//      socket, a rune-socketed weapon, a limb, the weapon swap and a body with
//      fewer jewel sockets; the build is unchanged after every probe.
//   4. Item restores: captureItemsState / restoreItemsState put back gear,
//      weapon swap, gear jewel sockets and charm active flags exactly; the
//      probe fingerprint covers charm flags.
//   5. End to end over MCP with game: 'poe2': tags, swap_item,
//      list_equipped_items, set_flask_active on a charm, evaluate_changes.
//   6. A quiver line PoB does not count (`ignoredMods` of the equipped item)
//      and what the DPS of a projectile skill leaves out: listings,
//      compare_items and evaluate_changes over MCP; the build is unchanged.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession, EngineRestartedError } from '../src/build-session.js';
import { LuaBridge, type Stats } from '../src/lua-bridge.js';
import type { ProbeVariant } from '../src/probe.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { tradeQueryCommand } from '../src/trade-search-command.js';
import { buildTradeSearch } from '../src/trade-search-response.js';
import { MAX_ITEM_TEXT, UserError, validateItemText } from '../src/validation.js';
import { pobSourceHas, setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = readFileSync(env.fixturePath, 'utf8');
/** PoB-PoE2 0.27: up to six charm slots, and a recalculation empties those beyond a charm limit that dropped. */
const EMPTIES_CHARMS = pobSourceHas(env, 'Classes/ItemsTab.lua', 'ReconcileCharmSlots');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

const STATS = ['Life', 'CombinedDPS', 'TotalEHP', 'FireResist', 'ColdResist', 'LightningResist', 'Mana', 'Spirit', 'Evasion', 'Str', 'Dex', 'Int'];
/** A passive-tree jewel socket five points away (path 60505 > 28050 > 63888 > 35901 > 60735). */
const TREE_SOCKET = 60735;

const RING = ['Rarity: RARE', 'Test Loop', 'Ruby Ring', '+40 to maximum Life', '+20% to Fire Resistance'].join('\n');
const RUBY_CHARM = ['Rarity: MAGIC', 'Ruby Charm'].join('\n');
const SAPPHIRE_CHARM = ['Rarity: MAGIC', 'Sapphire Charm'].join('\n');
const MANA_FLASK = ['Rarity: NORMAL', 'Grand Mana Flask'].join('\n');
const LIFE_FLASK = ['Rarity: NORMAL', 'Grand Life Flask'].join('\n');
const JEWEL = ['Rarity: RARE', 'Test Gem', 'Ruby', '+15 to maximum Life', '+10% to Cold Resistance'].join('\n');
const UNIQUE_JEWEL = ['Rarity: UNIQUE', 'From Nothing', 'Diamond'].join('\n');
const RUNE_BOW = ['Rarity: RARE', 'Rune Bow', 'Recurve Bow', 'Sockets: S S', 'Rune: Desert Rune', 'Rune: Glacial Rune', '50% increased Physical Damage'].join('\n');
const ARM = ['Rarity: NORMAL', 'Guarding Arm'].join('\n');
const TWO_SOCKET_BODY = ['Rarity: RARE', 'Test Coat', 'Garment', 'Sockets: J J', '+30 to maximum Life'].join('\n');
const PLAIN_BODY = ['Rarity: RARE', 'Plain Coat', 'Garment', '+30 to maximum Life'].join('\n');
const ONE_CHARM_BELT = ['Rarity: RARE', 'Thin Cord', 'Rawhide Belt', 'Charm Slots: 1', 'Implicits: 2', '25% increased Life Recovery from Flasks', 'Has 1 Charm Slot', '+20 to maximum Life'].join('\n');
const charmBelt = (n: number) => ['Rarity: RARE', `Cord of ${n}`, 'Rawhide Belt', `Charm Slots: ${n}`, 'Implicits: 2', '25% increased Life Recovery from Flasks',
  `Has ${n} Charm Slots`, '+20 to maximum Life'].join('\n');
const FIVE_CHARM_BELT = charmBelt(5);
const TWO_CHARM_BELT = charmBelt(2);
/** Ritualist: Clan Relics and Intricate Sigils, each +1 charm slot. */
const CHARM_SLOT_NODES = [22820, 4891];
const COIN = ['Rarity: NORMAL', "Prospero's Coin"].join('\n');
/** The ascendancy notable that allows Prospero's Coins. */
const COIN_CLASS = ['Shadow', 'Assassin'] as const;
const COIN_NODE = 1053;
/** As the game copies it: an `Item Class:` line, separators, `(implicit)` markers. */
const GAME_COPY_RING = [
  'Item Class: Rings', 'Rarity: Rare', 'Gale Coil', 'Ruby Ring', '--------', 'Requires: Level 30', '--------', 'Item Level: 45', '--------',
  '+25% to Fire Resistance (implicit)', '--------', '+40 to maximum Life', '+15% to Cold Resistance',
].join('\n');

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/** Node lists, config and override lines sorted, the tree URL dropped: all follow Lua table order. */
function canonical(xml: string): string {
  const sortList = (list: string) => (list === '' ? '' : list.split(',').map(Number).sort((x, y) => x - y).join(','));
  return xml
    .replace(/ (nodes|strNodes|dexNodes|intNodes)="([\d,]*)"/g, (_m, attr: string, list: string) => ` ${attr}="${sortList(list)}"`)
    .replace(/<URL>[\s\S]*?<\/URL>/g, '<URL/>')
    .replace(/(<(ConfigSet|Overrides)\b[^>]*>)([\s\S]*?)(<\/\2>)/g, (_m, open: string, _tag: string, body: string, close: string) =>
      `${open}\n${body.split('\n').map((l) => l.trim()).filter(Boolean).sort().join('\n')}\n${close}`)
    .split('\n')
    .map((line) =>
      line.replace(/<(\w+)((?:\s+[\w:]+="[^"]*")+)\s*(\/?)>/g, (_m, tag: string, attrList: string, end: string) =>
        `<${tag} ${[...attrList.matchAll(/[\w:]+="[^"]*"/g)].map((m) => m[0]).sort().join(' ')}${end}>`),
    )
    .join('\n');
}

function assertSameStats(label: string, actual: Stats, expected: Stats, keys?: string[]): void {
  for (const k of keys ?? new Set([...Object.keys(actual), ...Object.keys(expected)])) {
    assert(Object.is(actual[k] ?? null, expected[k] ?? null), `${label}: ${k} ${String(actual[k])} != ${String(expected[k])}`);
  }
}

interface State {
  xml: string;
  stats: Stats;
  fingerprint: string[];
}

/** The by-value probe fingerprint, table addresses masked. */
async function fingerprint(bridge: LuaBridge): Promise<string[]> {
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return fp.map((line) => line.replace(/table: 0x[0-9a-f]+/g, 'table'));
}

async function state(session: BuildSession, bridge: LuaBridge): Promise<State> {
  return { xml: canonical(await session.exportXML()), stats: await session.getStats(), fingerprint: await fingerprint(bridge) };
}

/** Fingerprint lines that do not depend on the process: slots (item ids, active flags) and the tree. */
const STABLE_LINES = /^(slot|nodes|weaponSets|activeWeaponSet|groupWeaponSets|overrides|jewels)\|/;

function assertSameState(label: string, actual: State, expected: State, crossProcess = false): void {
  assertSameStats(label, actual.stats, expected.stats);
  const pick = (fp: string[]) => (crossProcess ? fp.filter((l) => STABLE_LINES.test(l)) : fp);
  const [a, e] = [pick(actual.fingerprint), pick(expected.fingerprint)];
  assert(JSON.stringify(a) === JSON.stringify(e), `${label}: probe fingerprint differs: ${a.find((l, i) => l !== e[i]) ?? `${a.length} vs ${e.length} lines`}`);
  const lines = (xml: string) => (crossProcess ? xml.split('\n').map((l) => l.trim()).sort().join('\n') : xml);
  const [ax, ex] = [lines(actual.xml), lines(expected.xml)];
  if (ax !== ex) {
    let i = 0;
    while (i < ax.length && ax[i] === ex[i]) i++;
    throw new Error(`${label}: export differs at ${i}: ${JSON.stringify(ax.slice(Math.max(0, i - 80), i + 200))}\n  vs ${JSON.stringify(ex.slice(Math.max(0, i - 80), i + 200))}`);
  }
}

async function expectUserError(label: string, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected a UserError, got ${String(e)}`);
    assert(pattern.test((e as Error).message), `${label}: message ${JSON.stringify((e as Error).message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

/** A session on the fixture in PoB's re-read form (its own export loaded back). */
async function primedSession(bridge: LuaBridge): Promise<BuildSession> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  return session;
}

/** Kill the engine as a crash would; the next locked call restarts it, replays the journal and gives the notice. */
async function crashAndRestart(bridge: LuaBridge, session: BuildSession, label: string): Promise<void> {
  const pid = bridge.getPid();
  assert(pid !== undefined && bridge.isRunning(), `${label}: engine should be running`);
  process.kill(pid, 'SIGKILL');
  const end = Date.now() + 10_000;
  while (bridge.isRunning()) {
    if (Date.now() > end) throw new Error(`${label}: engine did not exit`);
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    await session.getStats();
  } catch (e) {
    assert(e instanceof EngineRestartedError && /build was restored/.test((e as Error).message), `${label}: expected the restart notice, got ${String(e)}`);
    return;
  }
  throw new Error(`${label}: no restart notice`);
}

/** The committed build's stats after its full recalculation (a probe's base read). */
async function committedStats(session: BuildSession): Promise<Stats> {
  return (await session.probe({ stats: STATS, variants: [] })).base;
}

// ---------------------------------------------------------------------------

/** The full text get_item_text gives for every unique Path of Building has passes the item text checks. */
async function checkUniqueTexts(bridge: LuaBridge): Promise<string> {
  const { results } = await bridge.send<{ results: Array<{ name: string; base: string }> }>({ cmd: 'itemSearch', query: '', kind: 'unique', limit: 100_000 });
  const names = new Set(results.map((u) => `${u.name}, ${u.base.replace(/ \(.*\)$/, '')}`));
  let longest = 0;
  for (const unique of names) {
    const { text } = await bridge.send<{ text: string }>({ cmd: 'itemText', unique });
    validateItemText(text);
    longest = Math.max(longest, text.length);
  }
  assert(names.size > 400 && longest > 10_000, `${names.size} uniques, longest ${longest}`);
  return `${names.size} uniques, the longest ${longest} characters`;
}

/** Listed mod lines carry the value PoB uses and the unrolled range; one bad item text refuses only its own variant. */
async function testItemTexts(bridge: LuaBridge): Promise<void> {
  log('Item texts: rolled lines, bad texts per variant, every unique accepted');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  await session.swapItemWithDiff('Ring 1', ['Rarity: RARE', 'Rolled Loop', 'Ruby Ring', 'Catalyst: Flesh', 'CatalystQuality: 20', 'Implicits: 1',
    '{range:0.5}+(20-30)% to Fire Resistance', '{tags:life}{range:0.2}+(30-50) to maximum Life', '{range:0.25}Adds (2-6) to (8-16) Cold damage to Attacks',
    '{corruptedRange:1.2}{range:0}+(20-30) to Strength', '+11 to Dexterity'].join('\n'));
  const listed = (await session.listEquippedItems()).find((i) => i.slot === 'Ring 1')!;
  const lines = (mods: Array<{ line: string; range?: string }>) => JSON.stringify(mods.map((m) => (m.range === undefined ? [m.line] : [m.line, m.range])));
  assert(lines(listed.implicits) === '[["+25% to Fire Resistance","(20-30)"]]', `implicits: ${lines(listed.implicits)}`);
  // The life line is scaled by the catalyst (34 x 1.2), the Strength line by its corruption (20 x 1.2).
  assert(lines(listed.explicits) === JSON.stringify([['+40 to maximum Life', '(30-50)'], ['Adds 3 to 10 Cold damage to Attacks', '(2-6), (8-16)'],
    ['+24 to Strength', '(20-30)'], ['+11 to Dexterity']]), `explicits: ${lines(listed.explicits)}`);
  const inSlot = (await session.getItemInSlot('Ring 1'))!;
  assert(lines(inSlot.explicits) === lines(listed.explicits) && lines(inSlot.implicits) === lines(listed.implicits) && /\(30-50\) to maximum Life/.test(inSlot.raw ?? ''), 'get_item_in_slot');
  const plain = ['Rarity: RARE', 'Plain Loop', 'Ruby Ring', 'Implicits: 1', ...[...listed.implicits, ...listed.explicits].map((m) => m.line)].join('\n');
  const same = await session.compareItems('Ring 1', [plain, plain]);
  assert(same.candidates[0].error === null && Object.keys(same.candidates[0].diff).length === 0, `rolled lines vs PoB: ${JSON.stringify(same.candidates[0].diff)}`);
  await session.undoLastChange();

  // Lines switched off in Path of Building, which it does not count, are marked; the others have no such field.
  await session.swapItemWithDiff('Ring 1', ['Rarity: RARE', 'Muted Loop', 'Ruby Ring', 'Implicits: 1', '{disabled}{range:0.5}+(20-30)% to Fire Resistance',
    '{disabled}{range:0.2}+(30-50) to maximum Life', '{disabled}+11 to Dexterity', '+12 to Strength'].join('\n'));
  for (const item of [(await session.getItemInSlot('Ring 1'))!, (await session.listEquippedItems()).find((i) => i.slot === 'Ring 1')!]) {
    const marked = [...item.implicits!, ...item.explicits!].map((m) => ('disabled' in m ? [m.line, m.disabled] : [m.line]));
    assert(JSON.stringify(marked) === '[["+25% to Fire Resistance",true],["+34 to maximum Life",true],["+11 to Dexterity",true],["+12 to Strength"]]', `switched off lines: ${JSON.stringify(marked)}`);
  }
  await session.undoLastChange();

  // A unique lists the lines of its selected variants only (one or more variants, variant groups, base variants); get_item_text names them.
  for (const [slot, unique] of [['Belt', 'Byrnabas'], ['Belt', 'Mageblood'], ['Body Armour', "Atziri's Splendour, Sacrificial Regalia"], ['Body Armour', 'Morior Invictus, Grand Regalia']]) {
    const text = await session.readItemData<{ text: string; implicits?: string[]; mods?: string[] }>({ cmd: 'itemText', unique });
    await session.swapItemWithDiff(slot, text.text);
    const want = JSON.stringify([text.implicits ?? [], text.mods ?? []]);
    for (const item of [(await session.getItemInSlot(slot))!, (await session.listEquippedItems()).find((i) => i.slot === slot)!]) {
      const got = JSON.stringify([item.implicits!.map((m) => m.line), item.explicits!.map((m) => m.line)]);
      assert(got === want, `${unique}: ${got} instead of ${want}`);
    }
    await session.undoLastChange();
  }

  const bad = [`${RING}\n${'filler line\n'.repeat(MAX_ITEM_TEXT / 12)}`, '', 'no rarity line', 'Rarity: RARE\nLost Loop\nNo Such Base'];
  const errors = [/^Item text is too long/, /^Item text is empty$/, /must start with a "Rarity: /, /could not parse/i];
  const { results } = await session.probeNamed({ stats: STATS, variants: [...bad, RING].map((itemText) => ({ items: [{ slot: 'Ring 1', itemText }] })) });
  assert(errors.every((re, i) => re.test(results[i].error ?? '') && results[i].userError === true) && results[4].error === undefined && typeof results[4].stats.Life === 'number',
    `variants: ${JSON.stringify(results.map((r) => r.error))}`);
  const { candidates } = await session.compareItems('Ring 1', [...bad, RING]);
  assert(errors.every((re, i) => re.test(candidates[i].error ?? '')) && candidates[4].error === null, `candidates: ${JSON.stringify(candidates.map((c) => c.error))}`);
  assertSameState('after the item texts', await state(session, bridge), base);
  log(`  ok (${await checkUniqueTexts(bridge)})`);
}

async function test1Slots(bridge: LuaBridge): Promise<void> {
  log('Test 1: PoE2 slots, listings and refusals');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);

  const slots = await session.getValidSlots();
  const byName = new Map(slots.map((s) => [s.slot, s]));
  const kind = (name: string) => byName.get(name)?.kind;
  assert(kind('Weapon 1') === 'gear' && kind('Weapon 1 Swap') === 'gear' && kind('Arm 1') === 'gear' && kind('Leg 2') === 'gear', 'gear kinds, weapon swap and limbs listed');
  assert(kind('Charm 1') === 'charm' && byName.get('Charm 1')?.active === true && byName.get('Charm 2')?.active === false, `charm slots: ${JSON.stringify(byName.get('Charm 1'))}`);
  assert(kind('Flask 1') === 'flask' && byName.get('Flask 1')?.active === true && byName.get('Flask 2')?.active === false, 'flask slots');
  assert(!byName.has('Flask 3') && !byName.has('Graft 1') && !byName.has('Arm') && !byName.has('Head'), 'no PoE1-only slots');
  const bodySockets = slots.filter((s) => s.parentSlot === 'Body Armour');
  assert(bodySockets.length === 6 && bodySockets.every((s) => s.kind === 'gearJewelSocket'), `Tabula Rasa's six jewel sockets: ${bodySockets.length}`);
  assert(!slots.some((s) => s.parentSlot === 'Helmet'), 'no jewel sockets for the empty helmet');
  assert(byName.get('Body Armour Jewel Socket 1')?.occupied === true, 'the fixture jewel');
  assert(/hides Ring 3 for this build/.test(byName.get('Ring 3')?.note ?? ''), `Ring 3 note: ${byName.get('Ring 3')?.note}`);
  assert(slots.some((s) => s.kind === 'treeJewel' && s.allocated === false), 'tree sockets listed with allocated');

  const items = await session.listEquippedItems();
  const item = (slot: string) => items.find((i) => i.slot === slot);
  assert(JSON.stringify(item('Weapon 1')?.runes) === JSON.stringify(['Storm Rune', 'Storm Rune']) && item('Weapon 1')?.runeSockets === 2, `runes: ${JSON.stringify(item('Weapon 1'))}`);
  assert(item('Body Armour')?.jewelSockets === 6 && item('Belt')?.charmSlots === 2, 'jewel sockets and charm slots');
  assert(item('Body Armour Jewel Socket 1')?.parentSlot === 'Body Armour' && item('Body Armour Jewel Socket 1')?.kind === 'gearJewelSocket', 'gear jewel parentSlot');
  assert(item('Charm 1')?.active === true && item('Charm 1')?.kind === 'charm' && item('Charm 1')?.note === undefined, 'active charm, within the limit');
  assert(item('Belt')?.shaper === undefined && item('Belt')?.elder === undefined, 'no influence fields on PoE2');
  const inSlot = await session.getItemInSlot('Weapon 1');
  assert(inSlot?.baseName === 'Recurve Bow' && /Rune: Storm Rune/.test(inSlot.raw ?? ''), 'get_item_in_slot gives the rune lines');
  assert((await session.getItemInSlot('Helmet')) === null, 'an empty slot');

  // Items that do not fit are refused before any change, naming where they go.
  const refusals: Array<[string, string, string, RegExp]> = [
    ['life flask in Flask 2', 'Flask 2', LIFE_FLASK, /goes in Flask 1/],
    ['mana flask in Flask 1', 'Flask 1', MANA_FLASK, /goes in Flask 2/],
    ['flask in an Arm slot', 'Arm 1', LIFE_FLASK, /goes in Flask 1/],
    ['arm in a Leg slot', 'Leg 1', ARM, /goes in Arm 1 or Arm 2/],
    ['charm in a flask slot', 'Flask 1', RUBY_CHARM, /goes in Charm 1, Charm 2 or Charm 3/],
    ['ring in a charm slot', 'Charm 2', RING, /goes in Ring 1, Ring 2 or Ring 3/],
    ['unique jewel in a gear socket', 'Body Armour Jewel Socket 2', UNIQUE_JEWEL, /does not put unique jewels in gear jewel sockets/],
    ['jewel without a parent item', 'Helmet Jewel Socket 1', JEWEL, /there is no item in Helmet/],
    ['charm in a tree socket', `Jewel ${TREE_SOCKET}`, RUBY_CHARM, /only jewels go in passive tree jewel sockets/],
  ];
  for (const [label, slot, text, pattern] of refusals) {
    await expectUserError(label, () => session.swapItemWithDiff(slot, text), pattern);
    const probed = await session.probe({ stats: STATS, variants: [{ items: [{ slot, itemText: text }] }] });
    assert(probed.results[0].userError === true && pattern.test(probed.results[0].error ?? ''), `${label} (probe): ${probed.results[0].error}`);
  }
  await expectUserError('unknown slot', () => session.swapItemWithDiff('Flask 3', LIFE_FLASK), /Unknown slot: Flask 3/);
  assertSameState('after the refusals', await state(session, bridge), base);

  // swap_item / unequip_item, undo exact; game-copied text.
  const swapped = await session.swapItemWithDiff('Ring 1', GAME_COPY_RING);
  assert((swapped.diff.FireResist?.delta ?? 0) === 25 && (swapped.diff.Life?.delta ?? 0) > 0, `game-copied ring: ${JSON.stringify(swapped.diff)}`);
  await session.undoLastChange();
  assertSameState('undo swap_item', await state(session, bridge), base);
  const removed = await session.unequipItemWithDiff('Body Armour Jewel Socket 1');
  assert((removed.diff.CombinedDPS?.delta ?? 0) < 0, `unequipping the gear jewel loses its damage: ${JSON.stringify(removed.diff)}`);
  await session.undoLastChange();
  assertSameState('undo unequip_item', await state(session, bridge), base);

  // A body with two jewel sockets: sockets 3-6 are no longer listed and refuse a jewel.
  await session.swapItemWithDiff('Body Armour', TWO_SOCKET_BODY);
  const two = (await session.getValidSlots()).filter((s) => s.parentSlot === 'Body Armour');
  assert(two.map((s) => s.slot).join() === 'Body Armour Jewel Socket 1,Body Armour Jewel Socket 2', `two sockets: ${two.map((s) => s.slot)}`);
  await expectUserError('socket beyond the count', () => session.swapItemWithDiff('Body Armour Jewel Socket 3', JEWEL), /has 2 jewel socket\(s\)/);
  // A body without jewel sockets: PoB keeps the jewel in socket 1 (inactive) and ignores it.
  await session.swapItemWithDiff('Body Armour', PLAIN_BODY);
  const kept = (await session.listEquippedItems()).find((i) => i.slot === 'Body Armour Jewel Socket 1');
  assert(kept && /has 0 jewel sockets, so Path of Building ignores this jewel/.test(kept.note ?? ''), `kept jewel note: ${kept?.note}`);
  await session.undoLastChange();
  await session.undoLastChange();
  assertSameState('undo the body swaps', await state(session, bridge), base);
  assert(!byName.has('Weapon 1 Set 3'), 'locked third weapon set is not offered');
  const numeric = /<ItemSet [^>]*weaponSet="/.test(base.xml);
  const locked = numeric ? /weapon set 3 is unavailable on this build/ : /Unknown slot: Weapon 1 Set 3/;
  await expectUserError('locked third set', () => session.swapItemWithDiff('Weapon 1 Set 3', RUNE_BOW), locked);
  await expectUserError('locked upgrade', () => session.suggestUpgrades('Weapon 1 Set 3', { modSlots: 0 }), locked);
  if (numeric) {
    await expectUserError('locked trade', () => session.generateTradeQuery(runeQuery('Weapon 1 Set 3')), locked);
    await expectUserError('locked mod list', () => session.searchTradeMods('Weapon 2 Set 3', '', 5), locked);
    await expectUserError('locked bases', () => session.readItemData({ cmd: 'itemSearch', slot: 'Weapon 1 Set 3', kind: 'base' }), locked);
  }
  assertSameState('locked weapon set', await state(session, bridge), base);
  await testWeaponSlots(session, bridge);
  log('  ok');
}

const runeArgs = (slot: string) => ({ slot, league: 'Standard', includeRunes: true, sockets: 2, tradeType: 'securable' as const });
const runeQuery = (slot: string) => tradeQueryCommand(runeArgs(slot), 'poe2');

async function testWeaponSlots(session: BuildSession, bridge: LuaBridge): Promise<void> {
  const { latestTreeVersion } = await session.getBuildInfo();
  const exported = await session.exportXML();
  const numeric = /<ItemSet [^>]*weaponSet="/.test(exported);
  assert(latestTreeVersion, 'latest tree');
  const latest = exported.replace(/treeVersion="[^"]+"/g, `treeVersion="${latestTreeVersion}"`);
  for (const set of numeric ? [2, 3] : [2]) {
    const slot = set === 2 ? 'Weapon 1 Swap' : 'Weapon 1 Set 3';
    const selected = numeric ? latest.replaceAll('weaponSet="1"', `weaponSet="${set}"`)
      : latest.replaceAll('useSecondWeaponSet="false"', 'useSecondWeaponSet="true"');
    // Populate the selected slot on load so PoB keeps Lightning Arrow enabled in that set.
    await session.loadBuild(selected.replace(/<Slot [^>]*\/>/g, (tag) =>
      tag.includes(`name="${slot}"`) ? tag.replace('itemId="0"', 'itemId="1"') : tag));
    // Removing this bow now switches to the original bow. Keep the selected
    // bow stronger so its measured contribution is still positive.
    const selectedBow = RUNE_BOW + '\nAdds 100 to 200 Physical Damage';
    await session.swapItemWithDiff(slot, selectedBow);
    await session.loadBuild(await session.exportXML());
    const base = await state(session, bridge);
    const upgrades = (await session.suggestUpgrades(undefined, { modSlots: 0 })).filter((u) => /^Weapon /.test(u.slot));
    assert(upgrades.length === 2 && upgrades.some((u) => u.slot === slot && Number(u.dpsContribution) > 0)
      && upgrades.some((u) => u.slot === slot.replace('Weapon 1', 'Weapon 2')), `upgrade slots: ${JSON.stringify(upgrades.map((u) => [u.slot, u.dpsContribution]))}`);
    const inactive = await session.compareItems('Weapon 1', [RUNE_BOW]);
    assert(inactive.note?.includes(`uses weapon set ${set}`) && !Object.keys(inactive.candidates[0].diff).length,
      `inactive weapon comparison: ${inactive.note}`);
    const itemText = selectedBow.replace('50%', '110%');
    const active = await session.compareItems(slot, [itemText]);
    assert(!active.note && active.candidates[0].diff.CombinedDPS?.delta > 0, `active ${slot} changes DPS`);
    await assertParity(session, bridge, base, slot, { items: [{ slot, itemText }] }, null, numeric);
    if (set === 3) {
      const raw = await session.generateTradeQuery(runeQuery(slot));
      const search = buildTradeSearch(runeArgs(slot), raw, 'poe2');
      const { query } = JSON.parse(new URL(String(search.url)).searchParams.get('q')!);
      assert(raw.slot === slot && raw.itemCategory === 'Bow' && query.status.option === 'securable' &&
        query.filters.type_filters.filters.category.option === 'weapon.bow' && query.filters.equipment_filters.filters.rune_sockets.min === 2 &&
        query.stats[0].filters.some((f: { id: string }) => f.id.startsWith('rune.')), 'active third-set bow search with rune weights');
      const offhand = await session.readItemData<{ results: { name: string; slot: string }[] }>({
        cmd: 'itemSearch', slot: 'Weapon 2 Set 3', kind: 'base', query: 'Leather Buckler',
      });
      // Runeforged and Runemastered bases also match the substring.
      assert(offhand.results[0]?.name === 'Leather Buckler' && offhand.results.every((b) => b.slot === 'Weapon 2') &&
        offhand.results.filter((b) => b.name === 'Leather Buckler').length === 1, 'third-set off-hand bases');
      assertSameState('third-set searches', await state(session, bridge), base);
      // A main group restricted to set 1 overrides the item tab's selection.
      await session.loadBuild((await session.exportXML()).replace(/(<Skill [^>]*label="Main"[^>]*?)set3="true"/, '$1set3="false"'));
      const restricted = await session.compareItems(slot, [itemText]);
      assert(restricted.note?.includes('uses weapon set 1'), `main skill weapon set: ${restricted.note}`);
      await expectUserError('inactive third set trade', () => session.generateTradeQuery(runeQuery(slot)), /uses weapon set 1/);
    }
  }
}

async function testWeaponResolution(bridge: LuaBridge): Promise<void> {
  log('Weapon sets: empty hands, skill reconciliation, exact restore and replay');
  const session = await primedSession(bridge);
  const initial = await state(session, bridge);
  await expectUserError('locked set', () => session.setWeaponSet(3), /set 3 is unavailable/i);
  const changed = await session.setWeaponSet(2);
  assert(!changed.unchanged && changed.selectedWeaponSet === 2 && changed.effectiveWeaponSet === 1 &&
    changed.note?.includes('main skill uses weapon set 1'), 'empty selected set overridden by Lightning Arrow');
  assert((await session.setWeaponSet(2)).unchanged && session.undoStackDepth() === 1 && bridge.committedCount() === 1,
    'unchanged and refused selections have no history');
  await session.undoLastChange();
  assertSameState('undo weapon set', await state(session, bridge), initial);
  assert(bridge.committedCount() === 0, 'selection undo clears replay');

  await session.setConfigWithUndo({ customMods: 'Gain an additional Weapon Set' });
  const unlocked = await state(session, bridge);
  assert((await session.setWeaponSet(3)).selectedWeaponSet === 3, 'unlocked third set');
  await session.undoLastChange();
  assertSameState('undo third set', await state(session, bridge), unlocked);
  await session.undoLastChange();

  const swap = 'Weapon 1 Swap';
  const socket = 'Weapon 2 Jewel Socket 1';
  const shield = 'Rarity: RARE\nTest Guard\nLeather Buckler\nSockets: J\n+37% to Fire Resistance';
  const inactive = await session.swapItemWithDiff(swap, RUNE_BOW);
  assert(inactive.note?.includes('uses weapon set 1'), 'swap into inactive set');
  const both = await state(session, bridge);
  await assertParity(session, bridge, both, 'empty selected main hand', { items: [{ slot: 'Weapon 1', unequip: true }] },
    async () => {
      const removed = await session.unequipItemWithDiff('Weapon 1');
      assert(removed.note?.includes('main skill uses weapon set 2'), 'unequip reports automatic fallback');
    }, true);
  await session.undoLastChange();
  assertSameState('undo main hand removal', await state(session, bridge), both);
  await session.undoLastChange();

  await session.unequipItemWithDiff('Weapon 1');
  const empty = await state(session, bridge);
  await assertParity(session, bridge, empty, 'shield without main hand', { items: [{ slot: 'Weapon 2', itemText: shield }] },
    () => session.swapItemWithDiff('Weapon 2', shield), true);
  await session.swapItemWithDiff(socket, JEWEL);
  const shieldOnly = await state(session, bridge);
  assert(Number(shieldOnly.stats.FireResist) === Number(empty.stats.FireResist) + 37, 'shield counts with empty main hand');
  const comparison = await session.compareItems(swap, [RUNE_BOW]);
  assert(comparison.note?.includes('can change') && comparison.candidates[0].diff.FireResist?.delta === -37,
    'comparison in an inactive slot can change the effective set');
  assertSameState('after comparing inactive slot', await state(session, bridge), shieldOnly);
  await assertParity(session, bridge, shieldOnly, 'bow excludes shield and jewel', { items: [{ slot: swap, itemText: RUNE_BOW }] },
    () => session.swapItemWithDiff(swap, RUNE_BOW), true);
  const excluded = await state(session, bridge);
  assert(excluded.stats.FireResist === empty.stats.FireResist && excluded.stats.ColdResist === empty.stats.ColdResist,
    'neither shield nor jewel contributes in the excluded set');
  const listing = await session.equippedItemsWithWeaponSets();
  const valid = await session.validSlotsWithWeaponSets();
  assert(listing.selectedWeaponSet === 1 && listing.effectiveWeaponSet === 2 &&
    valid.selectedWeaponSet === 1 && valid.effectiveWeaponSet === 2, 'both listings report the override');
  for (const name of ['Weapon 2', socket]) {
    const row = listing.items.find((i) => i.slot === name);
    const slot = valid.slots.find((i) => i.slot === name);
    assert(row?.weaponSet === 1 && row.active === false && row.note?.includes('main skill uses weapon set 2') &&
      slot?.weaponSet === 1 && slot.active === false, name + ' excluded');
    await assertParity(session, bridge, excluded, 'remove inactive ' + name, { items: [{ slot: name, unequip: true }] }, null, true);
  }
  const warning = (await session.diagnoseBuild('defense')).find((d) => d.message.includes('main skill uses weapon set 2'));
  assert(warning?.severity === 'warning' && warning.message.includes('Weapon 2'), 'diagnose_build names excluded off-hand');
  await assertParity(session, bridge, excluded, 'restore empty set', { items: [{ slot: swap, unequip: true }] }, null, true);
  await session.setWeaponSet(2);
  const switched = await state(session, bridge);
  assert(!(await session.diagnoseBuild()).some((d) => d.message.includes('main skill uses weapon set')), 'no warning on matching set');
  await crashAndRestart(bridge, session, 'weapon selection');
  assertSameState('selection replay', await state(session, bridge), switched, true);
  await session.loadBuild(await session.exportXML());
  assert((await session.validSlotsWithWeaponSets()).selectedWeaponSet === 2, 'export preserves selection');
  const restricted = await session.setWeaponSet(1);
  assert(restricted.effectiveWeaponSet === 2 && restricted.note, 'selection preserves skill restrictions');
}

async function test2Charms(bridge: LuaBridge): Promise<void> {
  log('Test 2: charm slots');
  const session = await primedSession(bridge);
  let base = await state(session, bridge);

  // set_flask_active on a charm: diff, unchanged, refusals, undo.
  const off = await session.setFlaskActive('Charm 1', false);
  assert(!off.unchanged && off.previous === true && off.itemType === 'Charm', `Charm 1 off: ${JSON.stringify(off).slice(0, 300)}`);
  const offState = await state(session, bridge);
  assert(JSON.stringify(offState.fingerprint) !== JSON.stringify(base.fingerprint), 'the charm flag changed (the Stone Charm adds no listed stat)');
  const again = await session.setFlaskActive('Charm 1', false);
  assert(again.unchanged === true, 'the same state again is unchanged');
  await session.undoLastChange();
  assertSameState('undo set_flask_active on a charm', await state(session, bridge), base);
  await expectUserError('empty charm slot', () => session.setFlaskActive('Charm 2', true), /Charm 2 is empty: Path of Building only lets a charm slot holding a charm be turned on or off/);
  await expectUserError('not a flask or charm slot', () => session.setFlaskActive('Helmet', true), /Helmet is not a flask or charm slot: only Charm 1, Charm 2, Charm 3, Flask 1 and Flask 2 can be set active or inactive/);
  assertSameState('after the refusals', await state(session, bridge), base);
  // Crash replay of the committed charm change.
  await session.setFlaskActive('Charm 1', false);
  assertSameState('Charm 1 off again', await state(session, bridge), offState);
  await crashAndRestart(bridge, session, 'set_flask_active on a charm');
  assertSameState('crash replay', await state(session, bridge), offState, true);
  await session.resetBuild();
  await session.loadBuild(await session.exportXML());
  base = await state(session, bridge);

  // A charm equipped in an inactive charm slot: swap_item notes it; what-ifs need it active.
  const equipped = await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  assert(/Charm 2 is not active/.test(equipped.note ?? '') && Object.keys(equipped.diff).length === 0, `inactive charm swap: ${JSON.stringify(equipped)}`);
  await session.undoLastChange();
  await expectUserError('compare_items into an inactive charm slot', () => session.compareItems('Charm 2', [RUBY_CHARM, SAPPHIRE_CHARM]), /Charm 2 is not active, so Path of Building does not apply the charm there.*activate: true/);
  const cmp = await session.compareItems('Charm 2', [RUBY_CHARM, SAPPHIRE_CHARM], true);
  assert(cmp.activated === true && cmp.flaskSlotActive === false && cmp.candidates.every((c) => c.error === null), `compare_items activate: ${JSON.stringify(cmp.candidates.map((c) => c.error))}`);
  assert(cmp.candidates[0].diff.FireResist?.delta === 25 && cmp.candidates[1].diff.ColdResist?.delta === 25, 'each charm\'s resistance');
  const variant = await session.probe({ stats: STATS, variants: [{ items: [{ slot: 'Charm 2', itemText: RUBY_CHARM }] }] });
  assert(variant.results[0].userError === true && /Charm 2 is not active/.test(variant.results[0].error ?? ''), `probe into an inactive charm slot: ${variant.results[0].error}`);
  await expectUserError('activate on a gear slot', () => session.compareItems('Ring 1', [RING, RING], true), /activate only applies to flask and charm slots/);
  // compare_items' numbers are the commit's.
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  assertSameStats('compare_items vs swap_item + set_flask_active', cmp.candidates[0].stats as Stats, await session.getStats());
  const twoActive = await state(session, bridge);

  // The belt has two charm slots: a third active charm is refused in what-ifs, noted on commits and listings.
  await session.swapItemWithDiff('Charm 3', SAPPHIRE_CHARM);
  const cap = /3 charms are active but the build has 2 charm slots/;
  const third = await session.probe({ stats: STATS, variants: [{ flasks: [{ slot: 'Charm 3', active: true }] }, { flasks: [{ slot: 'Charm 3', active: true }, { slot: 'Charm 1', active: false }] }] });
  assert(third.results[0].userError === true && cap.test(third.results[0].error ?? '') && /would leave active charms out/.test(third.results[0].error ?? ''), `third charm what-if: ${third.results[0].error}`);
  assert(third.results[1].error === undefined, `swapping which charm is active: ${third.results[1].error}`);
  // The same refusal on the full-recalculation path (a tree jewel socket), after which the build is restored exactly.
  const beforeFallback = await state(session, bridge);
  const viaFallback = await session.probe({ stats: STATS, variants: [{ allocate: [TREE_SOCKET], items: [{ slot: `Jewel ${TREE_SOCKET}`, itemText: JEWEL }], flasks: [{ slot: 'Charm 3', active: true }] }] });
  assert(viaFallback.results[0].fallback === true && viaFallback.results[0].userError === true && cap.test(viaFallback.results[0].error ?? ''), `fallback over the cap: ${JSON.stringify(viaFallback.results[0])}`);
  assertSameState('after the refused fallback', await state(session, bridge), beforeFallback);
  const cmp3 = await session.compareItems('Charm 3', [RUBY_CHARM, SAPPHIRE_CHARM], true);
  assert(cmp3.candidates.every((c) => c.error !== null && cap.test(c.error)), `compare_items over the cap: ${JSON.stringify(cmp3.candidates.map((c) => c.error))}`);
  const capped = await session.setFlaskActive('Charm 3', true);
  assert(cap.test(capped.note ?? '') && /counts only the first 2 by slot/.test(capped.note ?? ''), `commit note: ${capped.note}`);
  const override = await session.setWeaponSet(2);
  assert(override.note?.includes('main skill uses weapon set 1') && cap.test(override.note), 'weapon and charm notes compose');
  await session.undoLastChange();
  const listed = (await session.listEquippedItems()).filter((i) => i.kind === 'charm');
  assert(listed.length === 3 && listed.every((i) => cap.test(i.note ?? '')), `listing notes: ${JSON.stringify(listed.map((i) => i.note))}`);
  // Tools that search what-ifs and cannot change the charm state are refused up front, with the overflow and
  // its remedy (every what-if they would run is refused); tools with per-row errors keep the charm text there.
  const overCap = new RegExp(`cannot run on this build: ${cap.source}.*what-ifs on this build would leave active charms out. Turn a charm off with set_flask_active, or equip a belt with more charm slots`);
  const beforeRefusals = await state(session, bridge);
  const refused: Array<[string, () => Promise<unknown>]> = [
    ['find_best_next_nodes', () => session.findBestNextNodes()],
    ['find_worst_allocated_nodes', () => session.findWorstAllocatedNodes()],
    ['plan_passive_points', () => session.planPassivePoints({ points: 2 })],
    ['plan_respec', () => session.planRespec([TREE_SOCKET], true, ['Life'])],
    ['find_optimal_links', () => session.findOptimalLinks('Lightning Arrow', 2)],
    ['compare_supports', () => session.compareSupports(2, ['Pierce II'])],
    ['simulate_passive_change', () => session.simulatePassiveChange([TREE_SOCKET])],
    ['evaluate_keystone', () => session.evaluateKeystone('Chaos Inoculation')],
  ];
  for (const [tool, fn] of refused) {
    await expectUserError(`${tool} over the cap`, fn, new RegExp(`^${tool} ${overCap.source}`));
  }
  await expectUserError('swap_gem over the cap', () => session.swapGemWithDiff(2, 2, 'Pierce II'), cap);
  const levelRows = await session.evaluateGemLevelReport(2, 1, [19, 20]);
  assert(levelRows.scaling.every((r) => r.error !== null && cap.test(r.error)), `evaluate_gem_levels rows: ${JSON.stringify(levelRows.scaling)}`);
  // Group 1 (Mirage Deadeye, granted by the passive tree) takes the full-recalculation path: refused the same way.
  await expectUserError('swap_gem on a granted group over the cap', () => session.swapGemWithDiff(1, 1, 'Mirage Deadeye', 1), /what-ifs on this build would leave active charms out/);
  const grantedRows = await session.evaluateGemLevelReport(1, 1, [1]);
  assert(grantedRows.scaling.length === 1 && grantedRows.scaling[0].dps === null && cap.test(grantedRows.scaling[0].error ?? ''), `evaluate_gem_levels on a granted group: ${JSON.stringify(grantedRows.scaling)}`);
  assertSameState('after the refusals', await state(session, bridge), beforeRefusals);
  const slotNotes = (await session.getValidSlots()).filter((s) => s.kind === 'charm');
  assert(slotNotes.every((s) => cap.test(s.note ?? '')), 'list_valid_slots notes too');
  // While the build is over the cap, every what-if that stays over it is refused, whatever it changes: one call
  // reuses a calculator env, and an earlier charm variant changes the charm table a later variant fills. One
  // that turns a charm off runs, with the commit's numbers.
  const mixed = await session.probe({ stats: STATS, variants: [
    { items: [{ slot: 'Charm 3', itemText: RUBY_CHARM }] },
    { items: [{ slot: 'Ring 1', itemText: RING }] },
    { items: [{ slot: 'Ring 1', itemText: RING }], flasks: [{ slot: 'Charm 3', active: false }] },
  ] });
  assert(mixed.results[0].userError === true && cap.test(mixed.results[0].error ?? ''), `charm variant over the cap: ${mixed.results[0].error}`);
  assert(mixed.results[1].userError === true && cap.test(mixed.results[1].error ?? '') && /would leave active charms out/.test(mixed.results[1].error ?? ''), `ring variant over the cap: ${mixed.results[1].error}`);
  assert(mixed.results[2].error === undefined, `ring variant with a charm turned off: ${mixed.results[2].error}`);
  await session.applyChanges({ items: [{ slot: 'Ring 1', itemText: RING }], flasks: [{ slot: 'Charm 3', active: false }] });
  assertSameStats('ring + charm off: probe vs apply_changes', mixed.results[2].stats as Stats, await committedStats(session), STATS);
  await session.undoLastChange();
  const cmpRing = await session.compareItems('Ring 1', [RING, RING]);
  assert(cmpRing.candidates.every((c) => c.error !== null && cap.test(c.error)), `compare_items with a ring over the cap: ${JSON.stringify(cmpRing.candidates.map((c) => c.error))}`);
  // apply_changes notes it too.
  await session.undoLastChange();
  const applied = await session.applyChanges({ flasks: [{ slot: 'Charm 3', active: true }] });
  assert(cap.test(applied.note ?? ''), `apply_changes note: ${applied.note}`);
  await session.undoLastChange();
  await session.undoLastChange();
  assertSameState('undo to two active charms', await state(session, bridge), twoActive);
  // A belt with one charm slot: two active charms are over its limit. The what-if is refused unless it turns a
  // charm off too; the commit is noted.
  const belt = await session.probe({ stats: STATS, variants: [
    { items: [{ slot: 'Belt', itemText: ONE_CHARM_BELT }] },
    { items: [{ slot: 'Belt', itemText: ONE_CHARM_BELT }], flasks: [{ slot: 'Charm 2', active: false }] },
  ] });
  assert(belt.results[0].userError === true && /2 charms are active but the build has 1 charm slot \(/.test(belt.results[0].error ?? ''), `belt what-if: ${belt.results[0].error}`);
  assert(belt.results[1].error === undefined, `belt what-if with a charm turned off: ${belt.results[1].error}`);
  const evaluated = await session.compareItems('Belt', [ONE_CHARM_BELT, ONE_CHARM_BELT]);
  assert(evaluated.candidates.every((c) => c.error !== null && /would leave active charms out/.test(c.error)), `compare_items with the belt: ${JSON.stringify(evaluated.candidates.map((c) => c.error))}`);
  const beltSwap = await session.swapItemWithDiff('Belt', ONE_CHARM_BELT);
  if (EMPTIES_CHARMS) {
    assert(/Path of Building emptied Charm 2 \(Ruby Charm\): the build now has 1 charm slot$/.test(beltSwap.note ?? ''), `belt swap note: ${beltSwap.note}`);
  } else {
    assert(/2 charms are active but the build has 1 charm slot \(/.test(beltSwap.note ?? ''), `belt swap note: ${beltSwap.note}`);
  }
  await session.undoLastChange();
  assertSameState('undo the belt', await state(session, bridge), twoActive);
  await session.undoLastChange();
  await session.undoLastChange();
  assertSameState('undo to the fixture', await state(session, bridge), base);
  // Commits whose command carries no note of its own (set_config, the tree edits) get it too. Last: setting a
  // config key the build has no entry for and undoing it need not keep the config tables' pairs() order.
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.swapItemWithDiff('Charm 3', SAPPHIRE_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.setFlaskActive('Charm 3', true);
  const configured = await session.setConfigWithUndo({ usePowerCharges: true });
  assert(cap.test(configured.note ?? ''), `set_config over the cap is noted: ${configured.note}`);
  log('  ok');
}

/**
 * PoB-PoE2 0.27: Charm 4 to 6 and Prospero's Coin slots exist only while the build has them, and PoB itself
 * empties charm slots when the charm limit drops: refused, noted, undone and replayed exactly.
 */
async function testEmptiedCharms(bridge: LuaBridge): Promise<void> {
  if (!EMPTIES_CHARMS) return;
  log('Test 2b: conditional slots and emptied charm slots');
  const session = await primedSession(bridge);
  const start = await state(session, bridge);
  const slots = async () => (await session.getValidSlots()).map((s) => s.slot);
  const conditional = /^(Charm [4-6]|Prospero's Coin \d)$/;
  assert(!(await slots()).some((s) => conditional.test(s)), 'conditional slots are not listed');
  await expectUserError('Charm 4', () => session.swapItemWithDiff('Charm 4', RUBY_CHARM), /the build has 2 charm slots, so Path of Building hides Charm 4.*add charm slots first/);
  await expectUserError('Charm 4 what-if', () => session.compareItems('Charm 4', [RUBY_CHARM, SAPPHIRE_CHARM], true), /hides Charm 4/);
  await expectUserError('coin', () => session.swapItemWithDiff("Prospero's Coin 1", COIN), /hides Prospero's Coin 1 unless the build can equip Prospero's Coins/);
  assertSameState('after the refusals', await state(session, bridge), start);

  // Five charm slots: Charm 4 and 5 are there, Charm 6 is not.
  await session.swapItemWithDiff('Belt', FIVE_CHARM_BELT);
  assert((await slots()).filter((s) => conditional.test(s)).join() === 'Charm 4,Charm 5', `with five charm slots: ${(await slots()).join()}`);
  await session.swapItemWithDiff('Charm 4', RUBY_CHARM);
  await session.swapItemWithDiff('Charm 5', SAPPHIRE_CHARM);
  await session.setFlaskActive('Charm 4', true);
  await session.loadBuild(await session.exportXML());
  const base = await state(session, bridge);

  // PoB empties both slots when the limit drops to 2. Two charms are active, so nothing is over the limit: the
  // what-if that loses the active one is recalculated in full and gives the commit's numbers. With a third charm
  // active it is refused.
  const drop: ProbeVariant = { items: [{ slot: 'Belt', itemText: TWO_CHARM_BELT }] };
  const probed = await session.probe({ stats: STATS, variants: [drop, { ...drop, flasks: [{ slot: 'Charm 5', active: true }] }] });
  assert(probed.results[0].error === undefined && probed.results[0].fallback === true && /empties charm slots/.test(probed.results[0].fallbackReason ?? ''),
    `limit drop: ${JSON.stringify(probed.results[0])}`);
  assert(probed.results[1].userError === true && /3 charms are active but the build has 2 charm slots.*would leave active charms out/.test(probed.results[1].error ?? ''),
    `limit drop with three active: ${JSON.stringify(probed.results[1])}`);
  assertSameState('after the what-ifs', await state(session, bridge), base);

  const commit = () => session.swapItemWithDiff('Belt', TWO_CHARM_BELT);
  const swapped = await commit();
  assert(/Path of Building emptied Charm 4 \(Ruby Charm\), Charm 5 \(Sapphire Charm\): the build now has 2 charm slots/.test(swapped.note ?? ''), `note: ${swapped.note}`);
  assertSameStats('what-if vs commit', probed.results[0].stats as Stats, await committedStats(session), STATS);
  assert(!(await session.listEquippedItems()).some((i) => /^Charm [45]$/.test(i.slot)), 'both charms are gone');
  const committed = await state(session, bridge);
  await session.undoLastChange();
  assertSameState('undo puts the charms back', await state(session, bridge), base);
  await commit();
  assertSameState('the same commit again', await state(session, bridge), committed);
  await crashAndRestart(bridge, session, 'emptied charm slots');
  assertSameState('crash replay', await state(session, bridge), committed, true);

  // A charm that is turned off fills its slot too (PoB's EmptyCharms): the what-if that loses it matches the commit.
  // One the same variant takes out itself stays on the calculator.
  await session.loadBuild(await session.exportXML());
  await session.swapItemWithDiff('Belt', FIVE_CHARM_BELT);
  await session.swapItemWithDiff('Charm 4', RUBY_CHARM);
  await session.setFlaskActive('Charm 4', false);
  const EMPTY = ['EmptyCharms'];
  const off = (await session.probe({ stats: EMPTY, variants: [drop, { items: [...drop.items!, { slot: 'Charm 4', unequip: true }] }] })).results;
  assert(off[0].fallback === true && off[1].fallback !== true, `inactive charm lost: ${JSON.stringify(off)}`);
  await session.applyChanges(drop);
  const empty = (await session.probe({ stats: EMPTY, variants: [] })).base.EmptyCharms;
  assert(empty === 1 && off.every((r) => r.stats?.EmptyCharms === empty), `EmptyCharms ${empty}: ${JSON.stringify(off)}`);

  // Swapping one passive that gives a charm slot for another: the slot is never lost, so the charm stays.
  await session.newBuild({ className: 'Huntress', ascendancy: 'Ritualist', level: 90 });
  await session.allocateNodes([CHARM_SLOT_NODES[0]]);
  await session.swapItemWithDiff('Charm 1', RUBY_CHARM);
  await session.setFlaskActive('Charm 1', true);
  const ritualist = await state(session, bridge);
  const swap = { deallocate: [CHARM_SLOT_NODES[0]], allocate: [CHARM_SLOT_NODES[1]] };
  const sim = await session.simulatePassiveChange(swap.allocate, swap.deallocate);
  assertSameState('after the simulated swap', await state(session, bridge), ritualist);
  const lost = await session.simulatePassiveChange([], swap.deallocate);
  assertSameState('after the simulated loss', await state(session, bridge), ritualist);
  await session.applyChanges(swap);
  const kept = await session.getStats();
  assertSameStats('simulated swap vs commit', sim.after, kept);
  assert(lost.after.FireResist === (kept.FireResist as number) - 25, `without a slot: ${lost.after.FireResist} vs ${kept.FireResist}`);

  // Prospero's Coins: the node that allows them opens the slots.
  await session.newBuild({ className: COIN_CLASS[0], ascendancy: COIN_CLASS[1], level: 90 });
  await session.allocateNodes([COIN_NODE]);
  assert((await slots()).filter((s) => conditional.test(s)).join() === "Prospero's Coin 1,Prospero's Coin 2", `coin slots: ${(await slots()).join()}`);
  const coin = await session.swapItemWithDiff("Prospero's Coin 1", COIN);
  assert(coin.note === undefined, `coin note: ${coin.note}`);
  assert((await session.listEquippedItems()).some((i) => i.slot === "Prospero's Coin 1"), 'the coin is equipped');
  log('  ok');
}

/**
 * Probe (evaluate_changes' engine) vs apply_changes vs the single-purpose
 * commits, bit exact; undo exact after each commit; the probe leaves the
 * build unchanged.
 */
async function assertParity(
  session: BuildSession,
  bridge: LuaBridge,
  base: State,
  label: string,
  variant: ProbeVariant,
  commit: (() => Promise<unknown>) | null,
  expectFallback = false,
): Promise<void> {
  const probed = await session.probe({ stats: STATS, variants: [variant] });
  const r = probed.results[0];
  assert(r.error === undefined, `${label}: probe error ${r.error}`);
  assert((r.fallback === true) === expectFallback, `${label}: fallback ${r.fallback} (${r.fallbackReason})`);
  assertSameState(`${label}: after the probe`, await state(session, bridge), base);
  await session.applyChanges(variant);
  assertSameStats(`${label}: probe vs apply_changes`, r.stats as Stats, await committedStats(session), STATS);
  const applied = { stats: await session.getStats() };
  await session.undoLastChange();
  assertSameState(`${label}: undo apply_changes`, await state(session, bridge), base);
  if (commit) {
    await commit();
    assertSameStats(`${label}: probe vs the tool commits`, r.stats as Stats, await committedStats(session), STATS);
    assertSameStats(`${label}: apply_changes vs the tool commits (all stats)`, await session.getStats(), applied.stats);
  }
}

async function test3Parity(bridge: LuaBridge): Promise<void> {
  log('Test 3: parity of item variants (probe, apply_changes, swap_item)');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const undoTo = async (n: number) => {
    for (let i = 0; i < n; i++) await session.undoLastChange();
    assertSameState('undo the tool commits', await state(session, bridge), base);
  };
  const swap = (slot: string, text: string) => () => session.swapItemWithDiff(slot, text);

  const cases: Array<[string, ProbeVariant, (() => Promise<unknown>) | null, number, boolean?]> = [
    ['gear (ring)', { items: [{ slot: 'Ring 1', itemText: RING }] }, swap('Ring 1', RING), 1],
    ['game-copied ring', { items: [{ slot: 'Ring 2', itemText: GAME_COPY_RING }] }, swap('Ring 2', GAME_COPY_RING), 1],
    ['charm', { items: [{ slot: 'Charm 2', itemText: RUBY_CHARM }], flasks: [{ slot: 'Charm 2', active: true }] },
      async () => { await session.swapItemWithDiff('Charm 2', RUBY_CHARM); await session.setFlaskActive('Charm 2', true); }, 2],
    ['charm off', { flasks: [{ slot: 'Charm 1', active: false }] }, () => session.setFlaskActive('Charm 1', false), 1],
    ['Mana flask', { items: [{ slot: 'Flask 2', itemText: MANA_FLASK }], flasks: [{ slot: 'Flask 2', active: true }] },
      async () => { await session.swapItemWithDiff('Flask 2', MANA_FLASK); await session.setFlaskActive('Flask 2', true); }, 2],
    ['gear jewel socket', { items: [{ slot: 'Body Armour Jewel Socket 2', itemText: JEWEL }] }, swap('Body Armour Jewel Socket 2', JEWEL), 1],
    ['gear jewel unequipped', { items: [{ slot: 'Body Armour Jewel Socket 1', unequip: true }] }, () => session.unequipItemWithDiff('Body Armour Jewel Socket 1'), 1],
    ['rune-socketed weapon', { items: [{ slot: 'Weapon 1', itemText: RUNE_BOW }] }, swap('Weapon 1', RUNE_BOW), 1, true],
    ['Transcendent limb', { items: [{ slot: 'Arm 1', itemText: ARM }] }, swap('Arm 1', ARM), 1],
    ['weapon swap slot', { items: [{ slot: 'Weapon 1 Swap', itemText: RUNE_BOW }] }, swap('Weapon 1 Swap', RUNE_BOW), 1, true],
    ['body with two jewel sockets', { items: [{ slot: 'Body Armour', itemText: TWO_SOCKET_BODY }] }, swap('Body Armour', TWO_SOCKET_BODY), 1],
    ['body without jewel sockets', { items: [{ slot: 'Body Armour', itemText: PLAIN_BODY }] }, swap('Body Armour', PLAIN_BODY), 1],
    ['body and a jewel in its socket 2', { items: [{ slot: 'Body Armour', itemText: TWO_SOCKET_BODY }, { slot: 'Body Armour Jewel Socket 2', itemText: JEWEL }] },
      async () => { await session.swapItemWithDiff('Body Armour', TWO_SOCKET_BODY); await session.swapItemWithDiff('Body Armour Jewel Socket 2', JEWEL); }, 2],
    ['body unequipped (its jewel goes too)', { items: [{ slot: 'Body Armour', unequip: true }] }, () => session.unequipItemWithDiff('Body Armour'), 1],
    ['tree jewel socket', { allocate: [TREE_SOCKET], items: [{ slot: `Jewel ${TREE_SOCKET}`, itemText: JEWEL }] },
      async () => { await session.allocateNodes([TREE_SOCKET]); await session.swapItemWithDiff(`Jewel ${TREE_SOCKET}`, JEWEL); }, 2, true],
  ];
  for (const [label, variant, commit, steps, fallback] of cases) {
    await assertParity(session, bridge, base, label, variant, commit, fallback === true);
    await undoTo(steps);
  }

  // A jewel for an unallocated tree socket is refused (it would count for nothing).
  const unallocated = await session.probe({ stats: STATS, variants: [{ items: [{ slot: `Jewel ${TREE_SOCKET}`, itemText: JEWEL }] }] });
  assert(unallocated.results[0].userError === true && /unallocated passive tree jewel socket/.test(unallocated.results[0].error ?? ''), `unallocated socket: ${unallocated.results[0].error}`);
  // A crash replays committed item changes (gear, gear jewel, charm) exactly.
  await session.swapItemWithDiff('Body Armour Jewel Socket 2', JEWEL);
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.swapItemWithDiff('Weapon 1', RUNE_BOW);
  const committed = await state(session, bridge);
  await crashAndRestart(bridge, session, 'item commits');
  assertSameState('crash replay of item commits', await state(session, bridge), committed, true);
  log('  ok');
}

async function test4Restores(bridge: LuaBridge): Promise<void> {
  log('Test 4: exact item restores');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const captured = (await bridge.send<{ state: { flasks: Array<[string, number, number]> } }>({ cmd: 'captureItemsState' })).state;
  assert(captured.flasks.some((f) => f[0] === 'Charm 1' && f[1] === 1) && captured.flasks.some((f) => f[0] === 'Charm 3'), `charm flags captured: ${JSON.stringify(captured.flasks)}`);
  // Charm flags are in the fingerprint.
  await session.setFlaskActive('Charm 1', false);
  assert(JSON.stringify(await fingerprint(bridge)) !== JSON.stringify(base.fingerprint), 'the fingerprint sees a charm flag');
  // Gear, weapon swap, gear jewel sockets, charms and their flags all change, then come back by id.
  await session.swapItemWithDiff('Weapon 1 Swap', RUNE_BOW);
  await session.swapItemWithDiff('Body Armour', TWO_SOCKET_BODY);
  await session.swapItemWithDiff('Body Armour Jewel Socket 2', JEWEL);
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.unequipItemWithDiff('Flask 1');
  const res = await bridge.send<{ exact?: boolean; mismatches?: string[] }>({ cmd: 'restoreItemsState', state: captured });
  assert(res.exact !== false && !(res.mismatches?.length), `restore exact: ${JSON.stringify(res)}`);
  assertSameState('restoreItemsState', await state(session, bridge), base);
  log('  ok');
}

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

/** PoB-PoE2 does not parse the "Bow Attacks have" form; without the prefix it does. */
const UNPARSED = 'Bow Attacks have +48% Surpassing chance to fire an additional Projectile';
const quiver = (...mods: string[]): string => ['Rarity: RARE', 'Test Rack', 'Broadhead Quiver', 'Item Level: 80', ...mods].join('\n');
const PROJECTILE_NOTE = /DPS is per projectile, not multiplied by the projectile count .*not assume that extra projectiles/;
const EQUIPPED_NOTE = /equipped item has mod lines Path of Building does not count \(`baseline\.ignoredMods`\)/;

async function test6Projectiles(call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>, state: () => Promise<string>): Promise<void> {
  log('Test 6: uncounted lines of equipped items and projectile DPS');
  const wanted = JSON.stringify([UNPARSED]);
  const FAST = quiver('10% increased Attack Speed');
  const RINGS = [RING, RING.replace('+40', '+50')];
  // No quiver, one arrow, clean items: neither field nor note.
  const clean = await call('compare_items', { slot: 'Ring 1', items: RINGS });
  assert(clean.note === undefined && !('ignoredMods' in clean.baseline) && clean.candidates.every((c: any) => c.stats.ProjectileCount === 1 && c.diff.ProjectileCount === undefined),
    `a clean ring: ${JSON.stringify([clean.baseline, clean.note])}`);
  const cleanRow = await call('evaluate_changes', { variants: [{ items: [{ slot: 'Ring 1', itemText: RING }] }] });
  assert(cleanRow.note === undefined && cleanRow.baselineIgnoredMods === undefined && !('ProjectileCount' in cleanRow.base), `a clean ring evaluated: ${JSON.stringify(cleanRow)}`);
  const first = await call('get_stats', { categories: ['offense'] });
  assert(first.offense.ProjectileCount === 1 && first.offense.DpsMultiplier === 1, `get_stats: ${JSON.stringify(first.offense)}`);

  await call('swap_item', { slot: 'Weapon 2', itemText: quiver('+30 to maximum Life', UNPARSED) });
  const before = await state();
  const equipped = (await call('list_equipped_items')).items as any[];
  for (const [label, item] of [
    ['get_item_in_slot', (await call('get_item_in_slot', { slot: 'Weapon 2' })).item],
    ['list_equipped_items', equipped.find((i) => i.slot === 'Weapon 2')],
    ['list_equipped_items full', (await call('list_equipped_items', { detail: 'full' })).items.find((i: any) => i.slot === 'Weapon 2')],
  ]) assert(JSON.stringify(item.ignoredMods) === wanted, `${label}: ${JSON.stringify(item)}`);
  assert(equipped.every((i) => i.slot === 'Weapon 2' || !('ignoredMods' in i)) && !('ignoredMods' in (await call('get_item_in_slot', { slot: 'Weapon 1' })).item), 'clean items have no ignoredMods');

  // A clean, faster quiver against it; the parsed form of the line; a whole arrow more.
  const SURPASSING = quiver('+30 to maximum Life', UNPARSED.replace('Bow Attacks have ', ''));
  const ARROW = quiver('+30 to maximum Life', 'Bow Attacks fire an additional Arrow');
  const compared = await call('compare_items', { slot: 'Weapon 2', items: [FAST, SURPASSING, ARROW] });
  assert(JSON.stringify(compared.baseline.ignoredMods) === wanted && compared.candidates.every((c: any) => c.error === null && c.ignoredMods === undefined) &&
    EQUIPPED_NOTE.test(compared.note) && PROJECTILE_NOTE.test(compared.note), `compare_items: ${JSON.stringify([compared.baseline, compared.note])}`);
  const [fast, surpassing, arrow] = compared.candidates;
  assert(fast.diff.CombinedDPS?.delta > 0 && fast.diff.ProjectileCount === undefined, `the faster quiver: ${JSON.stringify(fast.diff)}`);
  for (const [c, delta] of [[surpassing, 0.48], [arrow, 1]]) {
    assert(Math.abs(c.diff.ProjectileCount?.delta - delta) < 1e-9 && c.diff.CombinedDPS === undefined && c.diff.TotalDPS === undefined, `+${delta} projectiles: ${JSON.stringify(c.diff)}`);
  }
  // The clean candidate alone: only the baseline has the line.
  const alone = await call('compare_items', { slot: 'Weapon 2', items: [FAST, FAST] });
  assert(JSON.stringify(alone.baseline.ignoredMods) === wanted && EQUIPPED_NOTE.test(alone.note) && PROJECTILE_NOTE.test(alone.note), `clean candidates: ${JSON.stringify(alone.note)}`);

  const variants = [{ label: 'fast', items: [{ slot: 'Weapon 2', itemText: FAST }] }, { label: 'arrow', items: [{ slot: 'Weapon 2', itemText: ARROW }] }];
  const evaluated = await call('evaluate_changes', { variants });
  assert(JSON.stringify(evaluated.baselineIgnoredMods) === JSON.stringify([`Weapon 2: ${UNPARSED}`]) && /`baselineIgnoredMods`/.test(evaluated.note) && PROJECTILE_NOTE.test(evaluated.note) &&
    !('ProjectileCount' in evaluated.base) && evaluated.results[0].label === 'fast' && evaluated.results[0].ignoredMods === undefined, `evaluate_changes: ${JSON.stringify(evaluated)}`);
  const parsedControls = await call('evaluate_changes', {
    variants: [
      { label: 'surpassing', items: [{ slot: 'Weapon 2', itemText: SURPASSING }] },
      { label: 'arrow', items: [{ slot: 'Weapon 2', itemText: ARROW }] },
    ],
    stats: ['ProjectileCount', 'CombinedDPS'],
  });
  assert(JSON.stringify(parsedControls.baselineIgnoredMods) === JSON.stringify([`Weapon 2: ${UNPARSED}`]) &&
    /`baselineIgnoredMods`/.test(parsedControls.note) && PROJECTILE_NOTE.test(parsedControls.note),
    `parsed controls note: ${JSON.stringify(parsedControls)}`);
  for (const [label, delta] of [['surpassing', 0.48], ['arrow', 1]] as const) {
    const row = parsedControls.results.find((r: any) => r.label === label);
    assert(row && row.ignoredMods === undefined && Math.abs(row.delta.ProjectileCount - delta) < 1e-9 && row.delta.CombinedDPS === 0,
      `evaluate_changes ${label}: ${JSON.stringify(row)}`);
  }
  const weighted = await call('evaluate_changes', { variants, objective: { weights: { TotalDPS: 1, Life: 0.5 } } });
  assert(PROJECTILE_NOTE.test(weighted.note), `an objective with DPS: ${JSON.stringify(weighted)}`);
  // Not ranked by DPS: the lines are still named, the projectile note is not given.
  for (const by of [{ rankBy: 'Life' }, { objective: { weights: { Life: 1, CombinedDPS: 0 } } }]) {
    const byLife = await call('evaluate_changes', { variants, ...by });
    assert(byLife.note === undefined && byLife.baselineIgnoredMods?.length === 1, `ranked by Life: ${JSON.stringify(byLife)}`);
  }
  // A slot the variants leave alone is not reported.
  const elsewhere = await call('evaluate_changes', { variants: [{ items: [{ slot: 'Ring 1', itemText: RING }] }, { items: [{ slot: 'Ring 1', unequip: true }] }] });
  assert(elsewhere.baselineIgnoredMods === undefined && elsewhere.note === undefined, `another slot: ${JSON.stringify(elsewhere)}`);
  assert((await state()) === before, 'the what-ifs changed the build');

  // A quiver with one more arrow: the change of the count alone, and more than one arrow, give the note.
  await call('undo_last_change');
  await call('swap_item', { slot: 'Weapon 2', itemText: quiver('+30 to maximum Life') });
  const oneMore = await call('evaluate_changes', { variants: [variants[1]] });
  assert(oneMore.baselineIgnoredMods === undefined && PROJECTILE_NOTE.test(oneMore.note) && !/baselineIgnoredMods/.test(oneMore.note) && oneMore.results[0].delta.CombinedDPS === 0, `one more arrow: ${JSON.stringify(oneMore)}`);
  const swapped = await call('swap_item', { slot: 'Weapon 2', itemText: ARROW });
  assert(swapped.diff.offense?.ProjectileCount?.delta === 1 && swapped.diff.offense.CombinedDPS === undefined, `swap_item: ${JSON.stringify(swapped)}`);
  const two = await call('compare_items', { slot: 'Ring 1', items: RINGS });
  assert(two.baseline.ignoredMods === undefined && PROJECTILE_NOTE.test(two.note) && !EQUIPPED_NOTE.test(two.note), `two arrows: ${JSON.stringify(two.note)}`);

  // No projectiles: only the uncounted line is explained.
  await call('swap_item', { slot: 'Ring 1', itemText: RING.replace('maximum Life', 'maximum Lief') });
  await call('create_socket_group', { gems: [{ name: 'Despair' }], setAsMain: true });
  const curse = await call('compare_items', { slot: 'Ring 1', items: RINGS });
  assert(JSON.stringify(curse.baseline.ignoredMods) === '["+40 to maximum Lief"]' && EQUIPPED_NOTE.test(curse.note) && !/projectile/i.test(curse.note) &&
    curse.candidates.every((c: any) => !('ProjectileCount' in c.stats)), `without projectiles: ${JSON.stringify(curse)}`);
  for (let i = 0; i < 4; i++) await call('undo_last_change');
}

async function test5Mcp(): Promise<void> {
  log('Test 5: end to end over MCP with game: \'poe2\'');
  for (const t of ['list_equipped_items', 'list_valid_slots', 'get_item_in_slot', 'swap_item', 'unequip_item', 'compare_items', 'set_flask_active', 'set_weapon_set']) {
    assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  }
  // suggest_upgrades / stat_weights on PoE2: poe2-upgrades-test.
  for (const t of ['suggest_upgrades', 'stat_weights']) {
    assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  }
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-items-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-items-test', version: '0.0.0' });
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
    assert(tagOf('swap_item') === '[PoE1+PoE2]' && tagOf('set_flask_active') === '[PoE1+PoE2]' && tagOf('suggest_upgrades') === '[PoE1+PoE2]', 'tool tags');

    await call('load_build', { source: fixtureXml });
    const selection = await call('set_weapon_set', { weaponSet: 2 });
    assert(selection.game === 'poe2' && selection.selectedWeaponSet === 2 && selection.effectiveWeaponSet === 1 &&
      selection.note.includes('main skill') && selection.unchanged === false, 'weapon set override over MCP');
    await call('undo_last_change');
    const listed = await call('list_equipped_items');
    const charm = listed.items.find((i: any) => i.slot === 'Charm 1');
    assert(charm?.active === true && charm.kind === 'charm', `list_equipped_items: ${JSON.stringify(charm)}`);
    assert(listed.items.find((i: any) => i.slot === 'Weapon 1')?.runes?.length === 2, 'runes over MCP');
    const sw = await call('swap_item', { slot: 'Charm 2', itemText: RUBY_CHARM });
    assert(sw.game === 'poe2' && /Charm 2 is not active/.test(sw.note ?? ''), `swap_item: ${JSON.stringify(sw).slice(0, 300)}`);
    const ev = await call('evaluate_changes', { variants: [{ flasks: [{ slot: 'Charm 2', active: true }] }], stats: ['FireResist'] });
    assert(ev.results[0].delta?.FireResist === 25, `evaluate_changes: ${JSON.stringify(ev).slice(0, 300)}`);
    // Lines PoB does not count are named by every tool that takes item text; a clean item has no `ignoredMods`.
    const typo = RING.replace('maximum Life', 'maximum Lief');
    const anointed = (name: string) => ['Rarity: RARE', 'Oiled', 'Stellar Amulet', `Allocates ${name}`, '+20 to maximum Life'].join('\n');
    const cmp = await call('compare_items', { slot: 'Ring 1', items: [typo, RING] });
    assert(JSON.stringify(cmp.candidates.map((c: any) => c.ignoredMods ?? null)) === '[["+40 to maximum Lief"],null]', `compare_items ignoredMods: ${JSON.stringify(cmp.candidates.map((c: any) => c.ignoredMods))}`);
    const rows = await call('evaluate_changes', {
      variants: [
        { label: 'typo', items: [{ slot: 'Ring 1', itemText: typo }] },
        { label: 'made up', items: [{ slot: 'Amulet', itemText: anointed('Nonexistent Notable') }] },
        { label: 'real', items: [{ slot: 'Amulet', itemText: anointed('Heavy Buffer') }] },
        // Full recalculation (a tree jewel socket allocated in the variant): the lines are read before it runs.
        { label: 'fallback', allocate: [TREE_SOCKET], items: [{ slot: `Jewel ${TREE_SOCKET}`, itemText: JEWEL.replace('maximum Life', 'maximum Lief') }] },
      ],
    });
    const ignored = Object.fromEntries(rows.results.map((x: any) => [x.label, x.ignoredMods ?? null]));
    assert(JSON.stringify(ignored.typo) === '["Ring 1: +40 to maximum Lief"]' && ignored['made up']?.length === 1 &&
      /^Amulet: Allocates Nonexistent Notable \(/.test(ignored['made up'][0]) && ignored.real === null &&
      JSON.stringify(ignored.fallback) === `["Jewel ${TREE_SOCKET}: +15 to maximum Lief"]` && rows.fallbacks === 1, `evaluate_changes ignoredMods: ${JSON.stringify(ignored)}`);
    const applied = await call('apply_changes', { variant: { items: [{ slot: 'Ring 1', itemText: typo }] } });
    assert(JSON.stringify(applied.ignoredMods) === '["Ring 1: +40 to maximum Lief"]', `apply_changes ignoredMods: ${JSON.stringify(applied).slice(0, 300)}`);
    await call('undo_last_change');
    const typoSwap = await call('swap_item', { slot: 'Ring 1', itemText: typo });
    assert(JSON.stringify(typoSwap.ignoredMods) === '["+40 to maximum Lief"]', `swap_item ignoredMods: ${JSON.stringify(typoSwap).slice(0, 300)}`);
    await call('undo_last_change');
    assert(sw.ignoredMods === undefined, 'a clean item has no ignoredMods');

    await call('swap_item', { slot: 'Ring 1', itemText: RING.replace(/^.*maximum Life$/m, '{disabled}$&') });
    const muted = (await call('list_equipped_items')).items.find((i: any) => i.slot === 'Ring 1');
    const mutedToo = (await call('get_item_in_slot', { slot: 'Ring 1' })).item;
    for (const item of [muted, mutedToo]) {
      const off = [...item.implicits, ...item.explicits].filter((m: any) => 'disabled' in m);
      assert(off.length === 1 && off[0].disabled === true && /maximum Life/.test(off[0].line), `a switched off line over MCP: ${JSON.stringify(item)}`);
    }
    await call('undo_last_change');

    const on = await call('set_flask_active', { slot: 'Charm 2', active: true });
    assert(on.status === 'activated' && on.game === 'poe2' && on.itemType === 'Charm', `set_flask_active: ${JSON.stringify(on).slice(0, 300)}`);
    const after = await call('list_valid_slots');
    assert(after.slots.find((s: any) => s.slot === 'Charm 2')?.active === true, 'Charm 2 active over MCP');
    const undo = await call('undo_last_change');
    assert(undo.game === 'poe2', 'undo over MCP');
    const back = await call('get_item_in_slot', { slot: 'Charm 2' });
    assert(back.empty === false && back.item.baseName === 'Ruby Charm', 'the charm is still equipped after undoing its activation');

    const wholeState = async (): Promise<string> => {
      const r = (await client.callTool({ name: 'export_build', arguments: { game: 'poe2', format: 'xml' } })) as ToolResult;
      return JSON.stringify([canonical(r.content?.[0]?.text ?? ''), await call('get_stats')]);
    };
    const untouched = await wholeState();
    await test6Projectiles(call, wholeState);
    assert((await wholeState()) === untouched, 'test 6 did not put the build back');
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

async function main(): Promise<void> {
  // A bridge per test: the crash replay checks kill the engine, and three strikes open a bridge's breaker.
  for (const test of [testItemTexts, test1Slots, testWeaponResolution, test2Charms, testEmptiedCharms, test3Parity, test4Restores]) {
    const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  }
  await test5Mcp();
  log('All PoE2 item tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
