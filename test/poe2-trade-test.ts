// generate_trade_search / search_trade_mods on Path of Building Community
// (PoE2) (POB2_PATH; skipped without it, failed with REQUIRE_POB=1) and the
// fixture test/fixtures/poe2/Core.xml (a Recurve Bow with two Storm Runes in
// Weapon 1, Tabula Rasa with a jewel in Body Armour Jewel Socket 1, an active
// Grand Life Flask, an active Stone Charm, empty Flask 2 / Charm 2, a belt
// with two charm slots).
//
//   0. Categories: the corrections of PoB's getTradeCategory (Targe, buckler,
//      flail, flasks) on stubbed answers.
//   1. Gear: a trade2 link (/trade2/search/poe2/<league>, realm poe2), PoB's
//      categories, the generator's filter limit (35), rune weights only with
//      includeRunes, sockets as rune_sockets, no pseudo totals, no empty
//      "and" group, PoE2 currencies.
//   2. Flasks and charms: PoB-PoE2's Life / Mana Flask category mistake fixed
//      (LifeFlask / ManaFlask mod lists), an empty flask slot tried on a
//      blank flask, an inactive slot evaluated active, charms weighed from
//      the Charm mod list and filtered by base type, an empty charm slot
//      refused, the charm limit (a search past it refused).
//   3. Jewels: gear jewel sockets (base only), passive-tree sockets (base /
//      radius / any), unallocated sockets refused.
//   4. Special uniques: Heart of the Well, Against the Darkness, Megalomaniac
//      (default socket, "Allocates" notables), the PoE1 ones refused;
//      search_trade_mods pools.
//   5. Refusals of PoE1-only options on PoE2 and PoE2-only options on PoE1.
//   Every search leaves the build unchanged (export and probe fingerprint).
//   6. End to end over MCP with game: 'poe2'.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession } from '../src/build-session.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { tradeQueryCommand } from '../src/trade-search-command.js';
import { buildTradeSearch } from '../src/trade-search-response.js';
import type { TradeQueryRaw, TradeSearchArgs } from '../src/trade-search-schema.js';
import { UserError } from '../src/validation.js';
import { pobSourceHas, setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = readFileSync(env.fixturePath, 'utf8');
/** PoB-PoE2 0.27 counts the Guard a charm grants, so those mods move EHP. */
const GUARD_COUNTS = pobSourceHas(env, 'Modules/ModParser.lua', 'also grants (%d+) guard');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

/** A passive-tree jewel socket five points away (path 60505 > 28050 > 63888 > 35901 > 60735). */
const TREE_SOCKET = 60735;
const RUBY_CHARM = ['Rarity: MAGIC', 'Ruby Charm'].join('\n');
const SAPPHIRE_CHARM = ['Rarity: MAGIC', 'Sapphire Charm'].join('\n');
const FIRE_RES = 'explicit.stat_3372524247';
const TRADE2 = 'https://www.pathofexile.com/trade2/search/poe2/Standard?q=';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

interface State { xml: string; fingerprint: string[] }

async function state(session: BuildSession, bridge: LuaBridge): Promise<State> {
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return { xml: await session.exportXML(), fingerprint: fp.map((line) => line.replace(/table: 0x[0-9a-f]+/g, 'table')) };
}

function assertSameState(label: string, actual: State, expected: State): void {
  const diff = actual.fingerprint.find((l, i) => l !== expected.fingerprint[i]);
  assert(actual.fingerprint.length === expected.fingerprint.length && diff === undefined, `${label}: probe fingerprint differs: ${diff}`);
  assert(actual.xml === expected.xml, `${label}: the export changed`);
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

type Query = {
  engine: string;
  sort: Record<string, string>;
  query: {
    status: { option: string };
    filters: Record<string, any>;
    stats: { type: string; filters: { id: string; value?: { weight?: number; min?: number } }[] }[];
    type?: string;
    name?: string;
  };
};

/** The query of a trade2 link. */
function decodeUrl(url: string): Query {
  assert(url.startsWith(TRADE2), `a trade2 link: ${url.slice(0, 100)}`);
  return JSON.parse(decodeURIComponent(url.slice(TRADE2.length))) as Query;
}

function harness(session: BuildSession, bridge: LuaBridge) {
  const raw = async (args: TradeSearchArgs): Promise<TradeQueryRaw> => session.generateTradeQuery(tradeQueryCommand(args, 'poe2'));
  const search = async (args: TradeSearchArgs): Promise<Record<string, any>> => buildTradeSearch(args, await raw(args), 'poe2');
  /**
   * Runs `fn` and checks the build is unchanged by it (an export first: PoB's save re-parses items equipped since
   * the last one, which changes their stored text).
   */
  const unchanged = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    await session.exportXML();
    const before = await state(session, bridge);
    try {
      return await fn();
    } finally {
      assertSameState(label, await state(session, bridge), before);
    }
  };
  return { raw, search, unchanged };
}

/** A session on the fixture in PoB's re-read form (its own export loaded back: the first export re-parses every item). */
async function primedSession(bridge: LuaBridge): Promise<BuildSession> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  return session;
}

/** One section ("Explicit", ...) of the trade mod data the PoB under test ships. */
function queryModsSection(name: string): string {
  const src = env.paths.pobPath;
  const file = [path.join(src, 'Data', 'QueryMods.lua'), path.join(src, 'src', 'Data', 'QueryMods.lua')].find((f) => existsSync(f));
  assert(file, 'PoB ships Data/QueryMods.lua');
  const text = readFileSync(file, 'utf8');
  const start = text.indexOf(`\t["${name}"] = {`);
  assert(start >= 0, `QueryMods.lua has a ${name} section`);
  const end = text.indexOf('\n\t},', start);
  return text.slice(start, end < 0 ? undefined : end);
}

// ---------------------------------------------------------------------------

async function test1Gear(bridge: LuaBridge): Promise<void> {
  log('Test 1: gear searches (trade2 link, categories, runes, sockets, no pseudo totals)');
  const session = await primedSession(bridge);
  const { raw, search, unchanged } = harness(session, bridge);
  const bow = await unchanged('bow', () => search({ slot: 'Weapon 1', league: 'Standard' }));
  assert(bow.realm === 'poe2' && bow.itemCategory === 'Bow', `bow: ${bow.realm} ${bow.itemCategory}`);
  const q = decodeUrl(bow.url);
  assert(q.engine === 'new' && q.sort['statgroup.0'] === 'desc' && q.query.status.option === 'available', 'weighted trade query envelope and status');
  assert(Array.isArray(q.query.stats) && Array.isArray(q.query.stats[0].filters) && q.query.stats[0].filters.length === bow.filters.length &&
    q.query.stats[0].filters.every((f, i) => f.id === bow.filters[i].tradeId && f.value?.weight === bow.filters[i].weight),
    'the link contains the reported weighted filters');
  assert(q.query.filters.type_filters.filters.category.option === 'weapon.bow', 'weapon.bow category');
  assert(q.query.stats.length === 1 && q.query.stats[0].type === 'weight', `no empty "and" group: ${JSON.stringify(q.query.stats.map((g) => g.type))}`);
  assert(bow.filterBudget === 33, `budget 35 - 2: ${bow.filterBudget}`);
  assert(bow.filters.length > 5 && bow.filters.length <= 33, `bow filters: ${bow.filters.length}`);
  assert(!bow.filters.some((f: any) => /^(rune|pseudo)\./.test(f.tradeId)), 'no rune or pseudo filters without includeRunes');
  const bowRaw = await raw({ slot: 'Weapon 1', league: 'Standard' });
  assert(bowRaw.maxFilters === 35 && bowRaw.capLifted === true && bowRaw.pseudoMap.length === 0, `raw: ${bowRaw.maxFilters} ${bowRaw.capLifted}`);

  const runes = await unchanged('runes', () => search({ slot: 'Weapon 1', league: 'Standard', includeRunes: true, sockets: 2 }));
  assert(runes.filters.some((f: any) => f.tradeId.startsWith('rune.')), 'rune filters with includeRunes');
  assert(runes.filterBudget === 32, `budget with sockets: ${runes.filterBudget}`);
  const rq = decodeUrl(runes.url);
  assert(rq.query.filters.equipment_filters.filters.rune_sockets.min === 2, `rune_sockets: ${JSON.stringify(rq.query.filters.equipment_filters)}`);

  // A single resistance is weighed on its own id (PoE1 would point it at a pseudo total).
  const ring = await unchanged('ring', () => search({
    slot: 'Ring 1', league: 'Standard', requiredMods: [{ tradeId: FIRE_RES, min: 10 }], weightAdjustments: [{ tradeId: FIRE_RES, weight: 3 }],
    maxPrice: { amount: 5, currency: 'divine' },
  }));
  const rgq = decodeUrl(ring.url);
  assert(rgq.query.filters.type_filters.filters.category.option === 'accessory.ring', 'ring category');
  assert(ring.filters.some((f: any) => f.tradeId === FIRE_RES && f.weight === 3 && f.mappedFrom === undefined), 'fire res adjusted on its own id');
  assert(rgq.query.stats.length === 2 && rgq.query.stats[1]?.type === 'and' && rgq.query.stats[1].filters[0].id === FIRE_RES &&
    rgq.query.stats[1].filters[0].value?.min === 10, 'required fire res minimum, no empty groups');
  assert(rgq.query.filters.trade_filters.filters.price.option === 'divine', 'price in divine');
  assert(!ring.filters.some((f: any) => f.tradeId.startsWith('pseudo.')), 'no pseudo filters');
  const exalt = await search({ slot: 'Ring 1', league: 'Standard', maxPrice: { amount: 5 } });
  assert(decodeUrl(exalt.url).query.filters.trade_filters.filters.price.option === undefined, 'exalted-equivalent: no currency option');

  const mods = await session.searchTradeMods('Weapon 1', '', 1000);
  assert(mods.itemCategory === 'Bow' && mods.mods.some((m) => m.type === 'Rune'), 'Rune mods listed for a bow');
  assert(!mods.mods.some((m) => m.preferred || m.preferredTradeId), 'no pseudo preference on PoE2');
  const ringMods = await session.searchTradeMods('Ring 1', 'resistance', 100);
  assert(ringMods.mods.some((m) => m.type === 'Pseudo') && !ringMods.mods.some((m) => m.type === 'Rune'), 'rings: pseudo listed, no runes');

  // Shields: PoB-PoE2 0.28 split them into four types and ships no affixes for any of them, so a search there
  // is refused with that reason; with affixes (0.27, or a later release) it is filtered by the shield's category.
  await session.unequipItem('Weapon 1');
  const shieldAffixes = /\["(Shield|Targe|TowerShield|CrestShield|Buckler)"\]/.test(queryModsSection('Explicit'));
  for (const [shieldBase, category] of [
    ['Hardwood Targe', /^armour\.shield$/], ['Leather Buckler', /^armour\.buckler$/],
    ['Blazon Crest Shield', /^armour\.(crest)?shield$/], ['Splintered Tower Shield', /^armour\.(tower)?shield$/],
  ] as const) {
    await session.swapItemWithDiff('Weapon 2', `Rarity: RARE\nTest Guard\n${shieldBase}`);
    const args = { slot: 'Weapon 2', league: 'Standard' };
    if (!shieldAffixes) {
      await expectUserError(shieldBase, () => search(args), /trade data has no mods for (Targe|Buckler|Crest Shield|Tower Shield)/);
      continue;
    }
    const shield = await search(args);
    assert(shield.filters.length > 3 && category.test(decodeUrl(shield.url).query.filters.type_filters.filters.category.option),
      `${shieldBase}: ${JSON.stringify(decodeUrl(shield.url).query.filters.type_filters)}`);
  }
  log('  ok');
}

/** The category corrections alone (lua/poe2/tradecategory.lua), on stubbed PoB answers: they hold whatever this PoB-PoE2 returns. */
function test0Categories(): void {
  log('Test 0: trade category corrections');
  const module = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lua', 'poe2', 'tradecategory.lua');
  const cases = [
    // slot, item, PoB's category and label, expected
    ['Weapon 2', '{ type = "Targe", base = { type = "Targe" } }', 'armour.focus', 'Targe', 'armour.shield Targe'],
    ['Weapon 2', '{ base = { type = "Targe" } }', 'armour.focus', 'Targe', 'armour.shield Targe'],
    ['Weapon 2', '{ type = "Shield", base = { tags = { buckler = true } } }', 'armour.shield', 'Shield', 'armour.buckler Shield'],
    ['Weapon 2', '{ type = "Focus", base = { type = "Focus" } }', 'armour.focus', 'Focus', 'armour.focus Focus'],
    ['Weapon 1', '{ type = "Flail" }', 'weapon.mace', 'Mace', 'weapon.flail Flail'],
    ['Flask 1', 'nil', 'flask', 'Life Flask', 'flask.life LifeFlask'],
    ['Helmet', 'nil', 'armour.helmet', 'Helmet', 'armour.helmet Helmet'],
  ];
  const script = [
    'local fixed = dofile(arg[1])',
    ...cases.map(([slot, item, category, label]) => `print(table.concat({ fixed(function() return "${category}", "${label}" end)("${slot}", ${item}) }, " "))`),
  ].join('\n');
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-trade-category-')), 'case.lua');
  try {
    writeFileSync(file, script);
    const out = execFileSync(env.paths.luajitPath, [file, module], { encoding: 'utf8' }).trim().split(/\r?\n/);
    cases.forEach(([slot, item, , , expected], i) => assert(out[i] === expected, `${slot} ${item}: ${out[i]}, expected ${expected}`));
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
  log('  ok');
}

async function test2FlasksCharms(bridge: LuaBridge): Promise<void> {
  log('Test 2: flasks and charms');
  const session = await primedSession(bridge);
  const { raw, search, unchanged } = harness(session, bridge);
  const life = await unchanged('Flask 1', () => raw({ slot: 'Flask 1', league: 'Standard' }));
  assert(life.itemCategory === 'LifeFlask' && (life as any).categoryQuery === 'flask.life' && life.flaskType === 'life' && life.testBase === undefined,
    `Flask 1: ${JSON.stringify(life).slice(0, 300)}`);
  // PoB-PoE2's TradeHelpers names the category "Life Flask", which no mod list uses: the bridge's fix finds them.
  const lifeMods = await session.searchTradeMods('Flask 1', '', 100);
  assert(lifeMods.itemCategory === 'LifeFlask' && lifeMods.total > 0, `Flask 1 mods: ${lifeMods.itemCategory} ${lifeMods.total}`);
  assert(lifeMods.mods.some((m) => /Life Recovered/.test(m.text)), 'a life flask mod');
  const manaMods = await session.searchTradeMods('Flask 2', '', 100);
  assert(manaMods.itemCategory === 'ManaFlask' && manaMods.total > 0, 'Flask 2 mods');
  // Flask mods (and charm mods, before PoB counted a charm's Guard) raise none of the weighable stats: the refusal
  // says so and points at weightAdjustments.
  await expectUserError('Flask 1 search', () => search({ slot: 'Flask 1', league: 'Standard' }),
    /flask mods .* move none of the stats Path of Building weighs.*weightAdjustments.*search_trade_mods \(slot "Flask 1"\)/);
  if (GUARD_COUNTS) {
    const guard = await search({ slot: 'Charm 1', league: 'Standard' });
    assert(guard.filters.length > 0 && guard.filters.every((f: any) => /Guard/.test(f.text) && f.weight > 0), `Charm 1 weighs its Guard mods: ${JSON.stringify(guard.filters)}`);
  } else {
    await expectUserError('Charm 1 search', () => search({ slot: 'Charm 1', league: 'Standard' }), /charm mods .* move none of the stats/);
  }
  // Callers who already weigh mods (weight 0 removes a filter) or chose statWeights are not told to do what they did.
  await expectUserError('Flask 1 search, weightAdjustments all 0', () => search({ slot: 'Flask 1', league: 'Standard',
    weightAdjustments: [{ tradeId: FIRE_RES, weight: 0 }] }), /the weightAdjustments given leave no filter with a non-zero weight for Flask 1/);
  await expectUserError('Flask 1 search, statWeights', () => search({ slot: 'Flask 1', league: 'Standard',
    statWeights: [{ stat: 'TotalEHP', weight: 1 }] }), /move none of the statWeights given \(TotalEHP\), so no weighted search/);
  const mana = await unchanged('Flask 2', () => raw({ slot: 'Flask 2', league: 'Standard' }));
  assert(mana.itemCategory === 'ManaFlask' && mana.testBase === 'Ultimate Mana Flask' && mana.evaluatedActive === true && mana.currentItem === null,
    `Flask 2: ${JSON.stringify(mana).slice(0, 300)}`);

  // An inactive flask slot is evaluated active for the call; the build is unchanged.
  await session.setFlaskActive('Flask 1', false);
  const inactive = await unchanged('inactive Flask 1', () => raw({ slot: 'Flask 1', league: 'Standard' }));
  assert(inactive.evaluatedActive === true && inactive.testBase === undefined, 'inactive Flask 1 evaluated active');
  await session.undoLastChange();
  await session.setFlaskActive('Charm 1', false);
  const inactiveCharm = await unchanged('inactive Charm 1', () => raw({ slot: 'Charm 1', league: 'Standard' }));
  assert(inactiveCharm.evaluatedActive === true && inactiveCharm.baseType === 'Stone Charm', 'inactive Charm 1 evaluated active');
  await session.undoLastChange();

  const charm = await unchanged('Charm 1', () => raw({ slot: 'Charm 1', league: 'Standard' }));
  assert(charm.itemCategory === 'Charm' && charm.baseType === 'Stone Charm' && charm.flaskType === 'charm', `Charm 1: ${JSON.stringify(charm).slice(0, 300)}`);
  const cq = JSON.parse(charm.queryJson) as Query;
  assert(cq.query.stats.length === 1 && cq.query.stats[0].type === 'weight' && Array.isArray(cq.query.stats[0].filters), 'one weight group with an array of filters');
  assert((cq.query.stats[0].filters.length > 0) === GUARD_COUNTS, `charm filters: ${JSON.stringify(cq.query.stats[0].filters)}`);
  const mq = JSON.parse(mana.queryJson) as Query;
  assert(Array.isArray(mq.query.stats[0].filters) && mq.query.stats[0].filters.length === 0, 'an empty weight group keeps its array of filters');
  assert(cq.query.type === 'Stone Charm' && cq.query.filters.type_filters.filters.category === undefined, 'filtered by base type, no category');
  const charmMods = await session.searchTradeMods('Charm 1', 'guard', 100);
  assert(charmMods.itemCategory === 'Charm' && charmMods.total > 0, 'charm mods');
  assert((await session.searchTradeMods('Charm 2', '', 5)).itemCategory === 'Charm', 'an empty charm slot lists charm mods');
  await expectUserError('empty charm slot', () => raw({ slot: 'Charm 2', league: 'Standard' }), /Charm 2: the slot is empty.*equip the charm/);

  // The charm limit: two charms active on a belt with two charm slots.
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.swapItemWithDiff('Charm 3', SAPPHIRE_CHARM);
  await unchanged('Charm 2 (active, at the limit)', () => raw({ slot: 'Charm 2', league: 'Standard' }));
  await unchanged('Charm 3 refused', () => expectUserError('a charm search past the limit', () => raw({ slot: 'Charm 3', league: 'Standard' }),
    /Charm 3: the charm slot is not active.*2 charms are already active and the build has 2 charm slots/));
  await session.setFlaskActive('Charm 3', true);
  await unchanged('over the limit', () => expectUserError('a search on a build over the charm limit', () => raw({ slot: 'Ring 1', league: 'Standard' }),
    /Cannot build a weighted trade search: 3 charms are active but the build has 2 charm slots/));
  // search_trade_mods runs no what-if.
  assert((await session.searchTradeMods('Ring 1', 'life', 5)).total > 0, 'search_trade_mods over the limit');
  log('  ok');
}

/** A unique charm whose effect moves EHP on a build with armour. */
const FOR_UTOPIA = ['Rarity: UNIQUE', 'For Utopia', 'Stone Charm', 'Implicits: 1', 'Used when you become Stunned',
  'Defend with 200% of Armour during effect'].join('\n');

/** A belt with three charm slots, as PoB writes one. */
const THREE_SLOT_BELT = ['Rarity: RARE', 'Triple Cord', 'Rawhide Belt', 'Charm Slots: 3', 'Implicits: 2', '25% increased Life Recovery from Flasks',
  'Has 3 Charm Slots', '+40 to maximum Life', '+20% to Fire Resistance'].join('\n');

async function test2bBelt(bridge: LuaBridge): Promise<void> {
  log('Test 2b: a belt search keeps the charm slots (three charms active on a three-slot belt)');
  const session = await primedSession(bridge);
  const { raw, search, unchanged } = harness(session, bridge);
  await session.swapItemWithDiff('Belt', THREE_SLOT_BELT);
  await session.swapItemWithDiff('Charm 2', RUBY_CHARM);
  await session.swapItemWithDiff('Charm 3', SAPPHIRE_CHARM);
  await session.setFlaskActive('Charm 2', true);
  await session.setFlaskActive('Charm 3', true);
  const charmed = (await session.getValidSlots()).filter((s) => /^Charm \d$/.test(s.slot) && s.active === true);
  assert(charmed.length === 3, `three active charms: ${charmed.length}`);
  const weights = (r: TradeQueryRaw) => {
    const q = JSON.parse(r.queryJson) as { query: { stats: { filters: { id: string; value: { weight: number } }[]; value?: { min: number } }[] } };
    const list = q.query.stats[0].filters.map((f) => `${f.id}=${f.value.weight}`).sort();
    return { list, min: q.query.stats[0].value?.min };
  };
  const first = await unchanged('belt 1', () => raw({ slot: 'Belt', league: 'Standard' }));
  const second = await unchanged('belt 2', () => raw({ slot: 'Belt', league: 'Standard' }));
  const [a, b] = [weights(first), weights(second)];
  assert(a.list.length > 0 && JSON.stringify(a) === JSON.stringify(b), `the same weights twice: ${a.list.length} vs ${b.list.length}`);
  assert(!first.texts.some((t) => /charm slot/i.test(t.text) && a.list.some((w) => w.startsWith(`${t.id}=`))), 'no charm slot mod weighed');
  assert(Array.isArray(first.notes) && first.notes.some((n) => /Charm slot mods are not weighed.*requiredMods/.test(n)), `belt note: ${JSON.stringify(first.notes)}`);
  const shown = await unchanged('belt response', () => search({ slot: 'Belt', league: 'Standard' }));
  assert(Array.isArray(shown.notes) && /Charm slot mods are not weighed/.test(shown.notes[0]), 'the note in the response');
  assert(!shown.filters.some((f: any) => /charm slot/i.test(f.text)), 'no charm slot filter');
  // Other gear slots carry no note.
  assert((await raw({ slot: 'Ring 1', league: 'Standard' })).notes === undefined, 'no note on a ring search');

  // The base value is retaken with the tester's charm slots: a charm whose effect moves EHP (For Utopia defends
  // with 200% of armour) counts in it, so PoB's default minimum (half the current belt's weighted value over that
  // base) measures the belt's own mods whether the charm is active or not. Without the retake the tester has no
  // charm slots, so the base lacks the charm and the minimum rises with it (about 26% here).
  await session.setConfigWithUndo({ customMods: '+2000 to Armour' });
  await session.swapItemWithDiff('Charm 3', FOR_UTOPIA);
  await session.setFlaskActive('Charm 3', false);
  const ehpWeights = [{ stat: 'CombinedDPS', weight: 1 }, { stat: 'TotalEHP', weight: 0.5 }];
  const offEhp = Number((await session.getStats()).TotalEHP);
  const off = weights(await unchanged('belt, charm off', () => raw({ slot: 'Belt', league: 'Standard', statWeights: ehpWeights }))).min;
  await session.setFlaskActive('Charm 3', true);
  const onEhp = Number((await session.getStats()).TotalEHP);
  const on = weights(await unchanged('belt, charm on', () => raw({ slot: 'Belt', league: 'Standard', statWeights: ehpWeights }))).min;
  assert(onEhp > offEhp * 1.01, `the charm moves EHP: ${offEhp} -> ${onEhp}`);
  assert(typeof off === 'number' && typeof on === 'number' && off > 0 && Math.abs(on / off - 1) < 0.05,
    `the default minimum is measured over a base with the charm slots: ${off} (charm off) vs ${on} (charm on)`);
  log('  ok');
}

async function test3Jewels(bridge: LuaBridge): Promise<void> {
  log('Test 3: jewel sockets');
  const session = await primedSession(bridge);
  const { raw, search, unchanged } = harness(session, bridge);
  const gear = await unchanged('gear socket', () => search({ slot: 'Body Armour Jewel Socket 1', league: 'Standard' }));
  assert(gear.itemCategory === 'BaseJewel' && gear.currentItem === 'Gloom Spark' && gear.filters.length > 0, `gear jewel: ${gear.itemCategory}`);
  assert(decodeUrl(gear.url).query.filters.type_filters.filters.category.option === 'jewel', 'jewel category');
  await expectUserError('radius in a gear socket', () => raw({ slot: 'Body Armour Jewel Socket 1', league: 'Standard', jewelType: 'radius' }),
    /gear jewel sockets hold only base jewels/);
  await expectUserError('sockets on a gear jewel socket', () => raw({ slot: 'Body Armour Jewel Socket 1', league: 'Standard', sockets: 1 }), /sockets is not available/);
  const slots = await session.getValidSlots();
  const unallocated = slots.find((s) => /^Jewel \d+$/.test(s.slot) && s.allocated === false && s.kind === 'treeJewel');
  assert(unallocated, 'an unallocated tree socket');
  await expectUserError('unallocated tree socket', () => raw({ slot: unallocated.slot, league: 'Standard' }), /not allocated/);
  await session.allocateNodes([TREE_SOCKET]);
  const slot = `Jewel ${TREE_SOCKET}`;
  const base = await unchanged('tree base', () => raw({ slot, league: 'Standard' }));
  assert(base.itemCategory === 'BaseJewel', `tree default: ${base.itemCategory}`);
  const radius = await unchanged('tree radius', () => raw({ slot, league: 'Standard', jewelType: 'radius' }));
  assert(radius.itemCategory === 'RadiusJewel', `tree radius: ${radius.itemCategory}`);
  const any = await unchanged('tree any', () => raw({ slot, league: 'Standard', jewelType: 'any' }));
  assert(any.itemCategory === 'AnyJewel', `tree any: ${any.itemCategory}`);
  await expectUserError('abyss on PoE2', () => raw({ slot, league: 'Standard', jewelType: 'abyss' }), /jewelType "abyss" is PoE1 only/);
  log('  ok');
}

async function test4Uniques(bridge: LuaBridge): Promise<void> {
  log('Test 4: special uniques');
  const session = await primedSession(bridge);
  const { raw, search, unchanged } = harness(session, bridge);
  await expectUserError('no allocated socket', () => raw({ unique: 'Megalomaniac', league: 'Standard' }), /none allocated/);
  await session.allocateNodes([TREE_SOCKET]);
  const slot = `Jewel ${TREE_SOCKET}`;
  const heart = await unchanged('Heart of the Well', () => search({ unique: 'Heart of the Well', league: 'Standard' }));
  const hq = decodeUrl(heart.url);
  assert(heart.slot === slot && heart.itemCategory === 'AnyJewel' && hq.query.name === 'Heart of the Well' && heart.filters.length > 0,
    `Heart of the Well: ${heart.slot} ${heart.itemCategory} ${hq.query.name}`);
  assert(hq.query.filters && !Array.isArray(hq.query.filters), 'filters is an object');
  const darkness = await unchanged('Against the Darkness', () => search({ unique: 'Against the Darkness', league: 'Standard', slot }));
  assert(decodeUrl(darkness.url).query.name === 'Against the Darkness', 'Against the Darkness by name');
  const mega = await unchanged('Megalomaniac', () => search({ unique: 'Megalomaniac', league: 'Standard' }));
  assert(mega.slot === slot && mega.itemCategory === null && mega.filters.length > 0, `Megalomaniac: ${mega.slot} ${mega.filters.length}`);
  assert(mega.filters.every((f: any) => typeof f.notable === 'string' && f.text === `Allocates ${f.notable}`), 'Allocates notables');
  assert(/notable it can allocate/.test(mega.note), 'PoE2 Megalomaniac note');
  for (const unique of ["Watcher's Eye", 'Pearl of Tsoatha'] as const) {
    await expectUserError(unique, () => raw({ unique, league: 'Standard', slot }), /is PoE1 only/);
  }
  await expectUserError('sockets on a unique', () => raw({ unique: 'Heart of the Well', league: 'Standard', sockets: 1 }), /sockets does not apply/);
  await expectUserError('a unique in a gear slot', () => raw({ unique: 'Heart of the Well', league: 'Standard', slot: 'Ring 1' }),
    /allocated passive-tree jewel socket/);
  const megaMods = await session.searchTradeMods(undefined, 'allocates', 5, undefined, undefined, 'Megalomaniac');
  assert(megaMods.total > 100 && megaMods.mods.every((m) => m.type === 'Enchant' && /\|\d+$/.test(m.tradeId)), 'Megalomaniac pool');
  const heartMods = await session.searchTradeMods(undefined, '', 1000, undefined, undefined, 'Heart of the Well');
  assert(heartMods.itemCategory === 'AnyJewel' && heartMods.mods.some((m) => m.type === 'Explicit') && heartMods.mods.some((m) => m.type === 'Pseudo'),
    'Heart of the Well pool');
  log('  ok');
}

async function test5Refusals(bridge: LuaBridge): Promise<void> {
  log('Test 5: option refusals per game');
  const session = await primedSession(bridge);
  const { raw, unchanged } = harness(session, bridge);
  const base: TradeSearchArgs = { slot: 'Helmet', league: 'Standard' };
  const poe2Refusals: [string, Partial<TradeSearchArgs>, RegExp][] = [
    ['influences', { influences: ['shaper'] }, /influences is PoE1 only/],
    ['links', { links: 4 }, /links is PoE1 only/],
    ['includeScourge', { includeScourge: true }, /includeScourge true is PoE1 only/],
    ['includeTalisman', { slot: 'Amulet', includeTalisman: true }, /includeTalisman true is PoE1 only/],
    ['includeEldritch', { includeEldritch: 'keepRegular' }, /includeEldritch "keepRegular" is PoE1 only/],
    ['flaskType', { slot: 'Flask 1', flaskType: 'life' }, /flaskType is PoE1 only/],
    ['realm', { realm: 'xbox' }, /realm "xbox" is PoE1 only/],
    ['currency', { maxPrice: { amount: 1, currency: 'chaos-equivalent' } }, /PoE1 currency/],
    ['includeRunes off rune slots', { slot: 'Ring 1', includeRunes: true }, /includeRunes only applies/],
    ['sockets on a ring', { slot: 'Ring 1', sockets: 1 }, /sockets is not available for Ring 1/],
    ['sockets on a charm', { slot: 'Charm 1', sockets: 1 }, /sockets is not available for Charm 1/],
  ];
  for (const [label, extra, pattern] of poe2Refusals) {
    await expectUserError(label, () => raw({ ...base, ...extra }), pattern);
  }
  // Accepted values that change nothing.
  await unchanged('no-op PoE1 values', () => raw({ ...base, includeScourge: false, includeTalisman: false, includeEldritch: 'copyCurrent', realm: 'pc' }));
  // The bridge's own checks.
  await expectUserError('limbs', () => raw({ slot: 'Arm 1', league: 'Standard' }), /Unsupported slot.*Transcendent Limbs/);
  await expectUserError('bridge includeRunes', () => session.generateTradeQuery({
    ...tradeQueryCommand({ slot: 'Weapon 1', league: 'Standard' }, 'poe2'), slot: 'Belt',
    options: { tradeType: 'available', includeRunes: true },
  }), /includeRunes only applies/);
  await expectUserError('bridge flaskType', () => session.searchTradeMods('Flask 1', 'life', 5, undefined, 'life'), /flaskType is PoE1 only/);
  // PoE2-only values on PoE1 (no engine needed: the server refuses them first).
  const poe1Refusals: [string, Partial<TradeSearchArgs>, RegExp][] = [
    ['includeRunes', { includeRunes: true }, /includeRunes is PoE2 only/],
    ['radius', { slot: 'Jewel 1', jewelType: 'radius' }, /jewelType "radius" is PoE2 only/],
    ['Heart of the Well', { unique: 'Heart of the Well', slot: 'Jewel 1' }, /unique "Heart of the Well" is PoE2 only/],
    ['exalted-equivalent', { maxPrice: { amount: 1, currency: 'exalted-equivalent' } }, /PoE2 currency/],
  ];
  for (const [label, extra, pattern] of poe1Refusals) {
    await expectUserError(`PoE1 ${label}`, () => tradeQueryCommand({ ...base, ...extra }, 'poe1'), pattern);
  }
  log('  ok');
}

interface ToolResult { content?: { type: string; text: string }[]; isError?: boolean }

async function test6Mcp(): Promise<void> {
  log('Test 6: end to end over MCP (game: poe2)');
  for (const t of ['generate_trade_search', 'search_trade_mods']) assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-trade-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-trade-test', version: '0.0.0' });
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
    assert(tagOf('generate_trade_search') === '[PoE1+PoE2]' && tagOf('search_trade_mods') === '[PoE1+PoE2]', 'tool tags');
    await call('load_build', { source: fixtureXml });
    const r = await call('generate_trade_search', { slot: 'Weapon 1', league: 'Standard', includeRunes: true });
    assert(r.url.startsWith(TRADE2) && r.realm === 'poe2' && r.filters.some((f: any) => f.tradeId.startsWith('rune.')), `MCP search: ${JSON.stringify(r).slice(0, 300)}`);
    const mods = await call('search_trade_mods', { slot: 'Charm 1', query: 'guard' });
    assert(mods.itemCategory === 'Charm' && mods.returned > 0, `MCP search_trade_mods: ${JSON.stringify(mods).slice(0, 200)}`);
    const refused = (await client.callTool({ name: 'generate_trade_search', arguments: { game: 'poe2', slot: 'Helmet', league: 'Standard', links: 4 } })) as ToolResult;
    assert(refused.isError && /links is PoE1 only/.test(refused.content?.[0]?.text ?? ''), 'MCP refusal');
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

async function main(): Promise<void> {
  for (const test of [test1Gear, test2FlasksCharms, test2bBelt, test3Jewels, test4Uniques, test5Refusals]) {
    const bridge = new LuaBridge(env.paths, 120_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  }
  test0Categories();
  await test6Mcp();
  log('All PoE2 trade tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
