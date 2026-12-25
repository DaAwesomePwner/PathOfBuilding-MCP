// find_best_for_slot (src/slot-search.ts) on test/fixtures/OccVortex.xml:
//   1. Without an engine: caps and time budget, late fallbacks, per-candidate errors, shared anoints, order,
//      unmet attributes, argument checks.
//   2. Uniques: rows equal compare_items / evaluate_changes for the text `use` names (rings, a two-handed weapon
//      that empties the off-hand, a skill-granting unique, flasks on and off, an allocated tree jewel socket),
//      left out by level with names, every default variant a current one.
//   3. Anoints: rows equal compare_items and swap_item, only the anoint line changes, the present anoint's worth,
//      an item with several anoints, allocated notables left out; the stats and name of a notable a timeless jewel changed.
//   4. Refusals before any work.
//   After every search the export, undo depth, crash journal and probe fingerprint are unchanged.
import { readFileSync } from 'node:fs';
import { BuildSession } from '../src/build-session.js';
import { evaluateChanges } from '../src/evaluate-changes.js';
import { getItemText } from '../src/item-data.js';
import { LuaBridge, type Stats } from '../src/lua-bridge.js';
import type { ProbeRequest } from '../src/probe.js';
import { findBestForSlot, validateSlotSearch, type SlotSearchDeps, type SlotSearchLimits, type SlotSearchOptions, type SlotSearchResult } from '../src/slot-search.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const { paths, fixturePath } = setupTestEnv();
const bridge = new LuaBridge(paths, 60_000);
const session = new BuildSession(bridge);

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

/** A stub engine: a candidate's name tells how its variant behaves. */
function stub(candidates: object[], extra: object = {}, stats: (text: string) => Stats = () => ({})): { deps: SlotSearchDeps; ran: string[][] } {
  const ran: string[][] = [];
  const base: Stats = { CombinedDPS: 100, Life: 50, Str: 100, ReqStr: 80 };
  const textOf = (v: unknown): string => (v as { items: Array<{ itemText: string }> }).items[0].itemText;
  return {
    ran,
    deps: {
      send: async <T>() => ({ candidates, leftOut: {}, ...extra }) as T,
      classify: async (variants) => variants.map((v) => (textOf(v).startsWith('bad') ? { fallback: false, error: 'does not parse', userError: true } : { fallback: textOf(v).startsWith('slow') })),
      probe: async (request: ProbeRequest) => {
        const texts = request.variants.map(textOf);
        if (texts.length > 0) ran.push(texts);
        return {
          base,
          results: texts.map((t) => (t.startsWith('crash')
            ? { stats: {}, error: 'attempt to index a nil value' }
            : { stats: { ...base, CombinedDPS: 100 + Number(t.match(/\d+/)?.[0] ?? 0), ...stats(t) }, ...(/^(slow|late)/.test(t) ? { fallback: true } : {}) })),
        } as Awaited<ReturnType<SlotSearchDeps['probe']>>;
      },
    },
  };
}
const items = (...names: string[]): object[] => names.map((name) => ({ name, base: 'B', itemText: name }));
const many = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

async function testUnits(): Promise<void> {
  log('Test 1: caps, budgets, errors and order (no engine)');
  const opts = { slot: 'Ring 1' };

  let s = stub(items('fast1', 'bad1', 'crash1', 'slow9', 'fast3'));
  let r = await findBestForSlot(s.deps, { ...opts, includeText: 1 });
  assert(r.results.map((x) => x.name).join() === 'slow9,fast3,fast1' && r.measured === 3, `ranked: ${JSON.stringify(r.results)}`);
  assert(r.results[0].delta === 9 && r.results[0].pct === 9 && r.results[0].itemText === 'slow9' && r.results[1].itemText === undefined, 'delta, pct and text on the first row only');
  assert(left(r, /^refused: does not parse/)?.names[0] === 'bad1' && left(r, /^failed: attempt to index/)?.names[0] === 'crash1', `errors by reason: ${JSON.stringify(r.leftOut)}`);

  // At most 50 full recalculations, whether known up front or discovered while measuring.
  for (const [prefix, extra] of [['slow', 0], ['late', 20]] as const) {
    s = stub(items(...many(prefix, 70), ...many('slow', extra)));
    r = await findBestForSlot(s.deps, opts);
    assert(s.ran.flat().length === 50 && r.measured === 50, `${prefix}: ${s.ran.flat().length} full recalculations`);
    assert(left(r, /at most 50 full recalculations/)?.count === 20 + extra && left(r, /at most 50/)?.names.length === 15, `${prefix}: ${JSON.stringify(r.leftOut)}`);
  }
  // Calculator what-ifs need none of the cap; chunks grow once they prove fast.
  s = stub(items(...many('fast', 120), 'slow1'));
  r = await findBestForSlot(s.deps, opts, { maxFallbacks: 1 });
  assert(r.measured === 121 || (s.ran.length > 0 && r.measured + (left(r, /full recalculations/)?.count ?? 0) === 121), 'nothing dropped');

  // The time budget ends the search with what was measured.
  let now = 0;
  s = stub(items(...many('slow', 30)));
  r = await findBestForSlot(s.deps, opts, { timeBudgetMs: 10_000, clock: () => (now += 1000) });
  assert(r.measured > 0 && r.measured < 30 && r.measured + left(r, /the 10 s time budget ran out/)!.count === 30, `time budget: ${r.measured} ${JSON.stringify(r.leftOut)}`);
  r = await findBestForSlot(stub(items('fast1')).deps, opts, { timeBudgetMs: 0 });
  assert(r.measured === 0 && r.base.CombinedDPS === 100 && left(r, /time budget/)?.count === 1, 'no time at all still gives the baseline');

  // Past the cap, the equipped item's type and obtainable items come first.
  s = stub([{ name: 'slow1', itemText: 'slow1' }, { name: 'slow2', itemText: 'slow2', alike: true, unobtainable: true }, { name: 'slow3', itemText: 'slow3', alike: true }]);
  await findBestForSlot(s.deps, opts);
  assert(s.ran.flat().join() === 'slow3,slow1,slow2', `order: ${s.ran.flat()}`);

  // Anoints that share a key are measured once; both keep their row.
  s = stub([{ name: '5', same: 'k' }, { name: '7' }, { name: 'other', same: 'k' }], { anoint: { before: 'fast ', after: '', without: 'fast 0', position: 1, max: 1 } });
  r = await findBestForSlot(s.deps, { slot: 'Amulet', kind: 'anoint' });
  assert(s.ran.flat().length === 2 && r.measured === 3 && r.results.filter((x) => x.delta === 5).length === 2, `shared anoint: ${JSON.stringify(r.results)}`);

  // Attributes: only a requirement the item brings about or needs itself.
  s = stub([{ name: 'heavy1', itemText: 'heavy1', req: { Str: 155 } }, { name: 'light2', itemText: 'light2', req: { Str: 10 } }], {}, (t) => (t === 'heavy1' ? { ReqStr: 155 } : {}));
  r = await findBestForSlot(s.deps, opts);
  assert(r.results[0].unmet === undefined && r.results[1].unmet?.join() === 'Str 100 < 155', `unmet: ${JSON.stringify(r.results)}`);

  const objective = { weights: { CombinedDPS: 1, Life: 0.5 } };
  r = await findBestForSlot(stub(items('fast1', 'fast2')).deps, { ...opts, objective });
  assert(r.rankBy === undefined && r.objective?.mode === 'relative' && r.results[0].name === 'fast2' && r.results[0].score! > 0 && r.results[0].deltas.CombinedDPS === 2, `objective: ${JSON.stringify(r.results)}`);

  await expectUserError('rankBy with objective', () => validateSlotSearch({ ...opts, rankBy: 'Life', objective }), /rankBy/);
  await expectUserError('position for uniques', () => validateSlotSearch({ ...opts, position: 1 }), /position is only for kind "anoint"/);
  await expectUserError('roll for anoints', () => validateSlotSearch({ ...opts, kind: 'anoint', roll: 'max' }), /only for kind "unique"/);
  log('PASS');
}

async function testUniques(): Promise<void> {
  log('Test 2: uniques');
  const equipped = (await session.listEquippedItems()).find((i) => i.slot === 'Ring 1')!;
  const rings: SlotSearchOptions = { slot: 'Ring 1', limit: 12, includeText: 12 };
  const ringRows = await search(rings);
  const texts = await rowsMatch('Ring 1', rings, ringRows, 12);
  assert(equipped.name!.startsWith(String(ringRows.equipped?.name)), `baseline named: ${JSON.stringify([ringRows.equipped, equipped.name])}`);
  assert(ringRows.measured + ringRows.leftOut.reduce((n, l) => n + l.count, 0) >= 100, 'every ring unique is measured or counted');
  assert(ringRows.results.every((r, i, all) => i === 0 || all[i - 1].delta! >= r.delta!), 'best first');
  // evaluate_changes gives the same change.
  const evaluated = await evaluateChanges(session, { variants: texts.slice(0, 4).map((itemText) => ({ items: [{ slot: 'Ring 1', itemText }] })) });
  assert(evaluated.results.every((row) => near(row.delta!.CombinedDPS!, ringRows.results[row.index].delta!)), 'evaluate_changes parity');

  // A two-handed weapon empties the off-hand; its loss is part of the numbers.
  const staves: SlotSearchOptions = { slot: 'Weapon 1', query: 'staff', limit: 10, includeText: 10 };
  const staffRows = await search(staves);
  await rowsMatch('Weapon 1 staves', staves, staffRows, 10);
  const shield = (await session.listEquippedItems()).find((i) => i.slot === 'Weapon 2')!;
  assert(staffRows.results.some((r) => r.empties?.some((e) => e.startsWith('Weapon 2 (') && e.includes(shield.name!.split(',')[0]))), `off-hand named: ${JSON.stringify(staffRows.results.map((r) => r.empties))}`);

  // Unique body armours that grant a skill are full recalculations.
  const granting: SlotSearchOptions = { slot: 'Body Armour', query: 'Grants Level', roll: 'max', limit: 5, includeText: 5 };
  await rowsMatch('skill-granting body armours', granting, await search(granting), 3);

  const flasks: SlotSearchOptions = { slot: 'Flask 1', limit: 10, includeText: 10 };
  const wasActive = (await session.listEquippedItems()).find((i) => i.slot === 'Flask 1')!.active;
  if (!wasActive) await session.setFlaskActive('Flask 1', true);
  await rowsMatch('active flask slot', flasks, await search(flasks), 10);
  await session.setFlaskActive('Flask 1', false);
  const off = await search(flasks);
  await rowsMatch('inactive flask slot', flasks, off, 10, true);
  assert(off.notes?.some((n) => /Flask 1 is not active/.test(n)), 'the activation is said');

  // A tree jewel socket: all full recalculations, capped, the rest named.
  const socket = 26725;
  await expectUserError('unallocated socket', () => session.findBestForSlot({ slot: `Jewel ${socket}` }), /unallocated passive tree jewel socket/);
  await session.allocateNodes([socket]);
  const jewels: SlotSearchOptions = { slot: `Jewel ${socket}`, limit: 5, includeText: 5 };
  const jewelRows = await search(jewels, { maxFallbacks: 6 });
  await rowsMatch('tree jewel socket', jewels, jewelRows, 5);
  assert(jewelRows.measured <= 6 && left(jewelRows, /at most 6 full recalculations/)!.count > 20, `capped: ${jewelRows.measured} ${JSON.stringify(jewelRows.leftOut)}`);
  while (session.undoStackDepth() > 0) await session.undoLastChange();

  // Above the character level: counted and named, or measured and marked.
  await session.setCharacterLevel(40);
  const belts = await search({ slot: 'Belt', limit: 50 });
  const tooHigh = left(belts, /needs a higher level than 40/);
  assert(tooHigh && tooHigh.names.length > 0 && belts.results.every((r) => r.levelReq === undefined), 'left out by level');
  const all = await search({ slot: 'Belt', limit: 50, includeHigherLevel: true });
  assert(all.measured === belts.measured + tooHigh.count && all.results.some((r) => r.levelReq! > 40), `includeHigherLevel: ${belts.measured} + ${tooHigh.count} != ${all.measured}`);
  await session.undoLastChange();

  // Default variants are current ones, and several to choose from are marked.
  let withVariants = 0;
  for (const slot of ['Weapon 1', 'Helmet', 'Body Armour', 'Gloves', 'Boots', 'Amulet', 'Ring 1', 'Belt', 'Flask 1']) {
    const listed = await bridge.send<{ candidates: Array<{ name: string; itemText: string; variants?: number; variant?: string }> }>({ cmd: 'slotCandidates', slot, kind: 'unique', roll: 'avg', includeHigherLevel: true });
    for (const c of listed.candidates) {
      if (c.variants !== undefined) {
        withVariants += 1;
        assert(c.variants > 1 && c.variant, `${c.name}: ${c.variants} variants, default ${c.variant}`);
      }
      const names = [...c.itemText.matchAll(/^Variant: (.*)$/gm)].map((m) => m[1]);
      const selected = [...c.itemText.matchAll(/^Selected Variant: (\d+)/gm)].map((m) => names[Number(m[1]) - 1]);
      assert(!selected.some((v) => /^pre /i.test(v)) || names.every((v) => /^pre /i.test(v)), `${c.name}: legacy variant ${selected}`);
    }
  }
  assert(withVariants > 20, `${withVariants} uniques with several current variants`);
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
  log('Test 3: anoints');
  const opts: SlotSearchOptions = { slot: 'Amulet', kind: 'anoint', limit: 15, includeText: 15 };
  const r = await search(opts);
  const texts = await rowsMatch('Amulet anoints', opts, r, 15);
  assert(r.results.every((row) => row.recipe && row.stats && row.recipe.split(' + ').length === 3), 'recipes');
  // Only the anoint line differs between two rows' texts.
  const lines = texts.map((t) => t.split('\n'));
  assert(lines.every((l) => l.length === lines[0].length && l.filter((line, i) => line !== lines[0][i]).every((line) => line.includes('Allocates '))), 'only the anoint changes');
  const present = r.equipped!.anoint as { name: string; recipe: string; worth: { delta: number } };
  assert(present.name === 'Prodigal Perfection' && /Oil/.test(present.recipe), `present anoint: ${JSON.stringify(present)}`);
  const bare = lines[0].filter((l) => !l.includes('Allocates ')).join('\n').replace(/^Implicits: (\d+)$/m, (_, n) => `Implicits: ${Number(n) - 1}`);
  const without = await session.compareItems('Amulet', [bare, bare]);
  assert(near(present.worth.delta, -change(without.baseline.stats.CombinedDPS, without.candidates[0].stats!.CombinedDPS)), `worth: ${present.worth.delta}`);
  assert(left(r, /already allocated/)!.count > 0 && left(r, /the present anoint/)!.names[0] === 'Prodigal Perfection', JSON.stringify(r.leftOut));
  assert(r.measured + r.leftOut.reduce((n, l) => n + l.count, 0) === 395, 'every recipe of the 3_13 tree is measured or counted');
  // swap_item commits the same numbers.
  const swapped = await session.swapItemWithDiff('Amulet', texts[0]);
  assert(near(r.results[0].delta!, change(r.base.CombinedDPS, swapped.after.CombinedDPS)), 'swap_item parity');
  await session.undoLastChange();
  const some = await search({ ...opts, query: 'chaos', limit: 50 });
  assert(some.measured > 3 && some.measured < r.measured, `query: ${some.measured}`);

  // Several anoints: the one at `position` is replaced, the others stay.
  await expectUserError('one anoint only', () => session.findBestForSlot({ ...opts, position: 2 }), /holds 1 anoint, so there is no position 2/);
  const { text } = (await getItemText(session, { unique: 'Stranglegasp' })) as { text: string };
  await session.swapItemWithDiff('Amulet', text);
  for (const [position, name] of [[1, 'Tranquility'], [2, 'Divine Judgement'], [3, 'Prodigal Perfection']] as const) {
    const next = (await getItemText(session, { slot: 'Amulet', anoint: name, position })) as { text: string };
    await session.swapItemWithDiff('Amulet', next.text);
  }
  const second: SlotSearchOptions = { ...opts, position: 2, limit: 10, includeText: 10 };
  const rows = await search(second);
  const several = await rowsMatch('second of several anoints', second, rows, 10);
  assert(several.every((t) => t.includes('Allocates Tranquility') && t.includes('Allocates Prodigal Perfection') && !t.includes('Allocates Divine Judgement')), `the others stay:\n${several[0]}`);
  assert((rows.equipped!.anoint as { name: string }).name === 'Divine Judgement' && rows.use.includes('position: 2') && rows.notes?.some((n) => /holds 4 anoints/.test(n)), JSON.stringify([rows.equipped, rows.use, rows.notes]));
  assert(left(rows, /already granted by an item/)!.names.includes('Tranquility'), 'the item\'s other anoints are left out');
  while (session.undoStackDepth() > 0) await session.undoLastChange();

  // Positions survive the round trip, whether the anoints were tagged or not.
  const tagged = (body: string, ...lines: string[]): string =>
    body.replace(/^Implicits: (\d+)$/m, (_, n) => [`Implicits: ${Number(n) + lines.length}`, ...lines.map((l) => `{crafted}${l}`)].join('\n'));
  const two = ['Tranquility', 'Divine Judgement'];
  const mixes: Array<[string, string]> = [
    ['two untagged', `${text}\nAllocates Tranquility\nAllocates Divine Judgement`],
    ['one tagged, one untagged', `${tagged(text, 'Allocates Tranquility')}\nAllocates Divine Judgement`],
    ['an enchantment, one tagged, one untagged', `${tagged(text, '+10 to maximum Life', 'Allocates Tranquility')}\nAllocates Divine Judgement`],
  ];
  for (const [label, mix] of mixes) {
    await session.swapItemWithDiff('Amulet', mix);
    for (const position of [2, 1]) {
      await replaceTwice(label, two, position, ['Heart of Ice', 'Prodigal Perfection']);
      const again = await sameNumbers(label, position, two[position - 1]);
      assert(again.match(/\{crafted\}Allocates /g)?.length === 2 && again.includes('+10 to maximum Life') === mix.includes('+10 to maximum Life'), `${label}: every anoint tagged, the rest kept:\n${again}`);
    }
    // The next free position, also when a later one is asked for.
    const third = (await getItemText(session, { slot: 'Amulet', position: 4, anoint: 'Heart of Ice' })) as { text: string; replaces?: string };
    assert(third.replaces === undefined && /Allocates Tranquility[^]*Allocates Divine Judgement[^]*Allocates Heart of Ice/.test(third.text), `${label}: a third anoint:\n${third.text}`);
    await session.undoLastChange();
  }
  // An untagged anoint that is switched off keeps that and its other marks; as the present one it is worth nothing.
  await session.swapItemWithDiff('Amulet', mixes[1][1].replace(/^Allocates /m, '{custom}{disabled}Allocates '));
  const offLine = (t: string): string | undefined => t.split('\n').find((l) => l.endsWith(`Allocates ${two[1]}`));
  const beside = (await getItemText(session, { slot: 'Amulet', position: 1, anoint: 'Heart of Ice' })) as { text: string };
  for (const t of [beside.text, await sameNumbers('one switched off', 1, two[0])]) {
    assert(['{disabled}', '{custom}', '{crafted}'].every((mark) => offLine(t)?.includes(mark)), `the untouched anoint keeps its marks:\n${t}`);
  }
  const offOpts: SlotSearchOptions = { slot: 'Amulet', kind: 'anoint', position: 2, query: two[1], limit: 50, includeText: 50 };
  const off = await search(offOpts);
  const switchedOff = off.equipped!.anoint as { name: string; inactive?: boolean; worth: { delta: number; deltas: object } };
  assert(switchedOff.name === two[1] && switchedOff.inactive === true && switchedOff.worth.delta === 0 && Object.keys(switchedOff.worth.deltas).length === 0, `switched off, worth nothing: ${JSON.stringify(switchedOff)}`);
  assert(off.notes?.some((n) => n.includes(`${two[1]} is switched off`)) && off.results.some((r) => r.name === two[1] && !offLine(r.itemText!)?.includes('{disabled}')), `switching it on is a row: ${JSON.stringify([off.notes, off.results.map((r) => r.name)])}`);
  await rowsMatch('switching an anoint on', offOpts, off, 1);
  await session.undoLastChange();
  // So does the anoint of a variant that is not selected.
  assert(!/^(Selected )?Variant: /m.test(mixes[1][1]), 'the fixture has no variants of its own');
  await session.swapItemWithDiff('Amulet', mixes[1][1].replace(/^Implicits: /m, 'Variant: A\nVariant: B\nSelected Variant: 1\n$&').replace(/^Allocates /m, '{variant:2}Allocates '));
  const unselected = (await getItemText(session, { slot: 'Amulet', position: 1, anoint: 'Heart of Ice' })) as { text: string };
  assert(offLine(unselected.text)?.includes('{variant:2}') && !unselected.text.includes('{disabled}'), `the untouched anoint keeps its variant:\n${unselected.text}`);
  const other = await search(offOpts);
  const ofB = other.equipped!.anoint as typeof switchedOff;
  assert(ofB.name === two[1] && ofB.inactive === true && ofB.worth.delta === 0 && Object.keys(ofB.worth.deltas).length === 0, `of another variant, worth nothing: ${JSON.stringify(ofB)}`);
  assert(other.results.some((r) => r.name === two[1] && !offLine(r.itemText!)?.includes('{variant:2}')), 'an anoint that counts is a row');
  await rowsMatch('an anoint in place of one of another variant', offOpts, other, 1);
  await session.undoLastChange();
  const free = await (async () => { await session.swapItemWithDiff('Amulet', mixes[0][1]); return search({ ...opts, position: 4, limit: 1 }); })();
  assert(free.use.includes('position: 3') && free.equipped!.anoint === null, `the position that is filled is named: ${free.use}`);
  await session.undoLastChange();
  // Full, one of the four an ordinary enchantment: that one goes, no anoint.
  await session.swapItemWithDiff('Amulet', tagged(text, '+10 to maximum Life', ...two.map((n) => `Allocates ${n}`), 'Allocates Heart of Ice'));
  const fourth = (await getItemText(session, { slot: 'Amulet', position: 4, anoint: 'Prodigal Perfection' })) as { text: string; replaces?: string };
  assert(fourth.replaces === '+10 to maximum Life' && !fourth.text.includes('+10 to maximum Life') && fourth.text.match(/Allocates /g)?.length === 4, `the enchantment is replaced: ${JSON.stringify(fourth)}`);
  await session.undoLastChange();

  // An anoint written as a plain mod line (item text made by hand or a tool) counts in PoB too: it is replaced, not kept.
  const untagged = (name: string, rarity = 'RARE', title = 'Oiled Charm', base = 'Onyx Amulet'): string =>
    [`Rarity: ${rarity}`, title, base, `Allocates ${name}`, '+20 to maximum Life'].join('\n');
  for (const text of [untagged('Heart of Ice'), untagged('Heart of Ice', 'UNIQUE', 'Astramentis')]) {
    await session.swapItemWithDiff('Amulet', text);
    const plain = await search({ ...opts, limit: 5, includeText: 5 });
    const now = plain.equipped!.anoint as { name: string; recipe: string; worth: { delta: number } } | null;
    assert(now?.name === 'Heart of Ice' && /Oil/.test(now.recipe), `the untagged anoint is the present one: ${JSON.stringify(plain.equipped)}`);
    for (const t of await rowsMatch('anoints replacing an untagged one', opts, plain, 5)) {
      assert(!t.includes('Heart of Ice') && t.match(/Allocates /g)?.length === 1 && t.includes('+20 to maximum Life'), `one anoint:\n${t}`);
    }
    const none = text.replace('Allocates Heart of Ice\n', '');
    const bareItem = await session.compareItems('Amulet', [none, none]);
    assert(near(now.worth.delta, -change(bareItem.baseline.stats.CombinedDPS, bareItem.candidates[0].stats!.CombinedDPS)), `worth: ${now.worth.delta}`);
    await session.undoLastChange();
  }
  // Not an anoint: a mod of a unique PoB does not know, or a passive no anoint gives.
  for (const text of [untagged('Heart of Ice', 'UNIQUE', 'Unheard-of Charm'), untagged('Elemental Overload')]) {
    await session.swapItemWithDiff('Amulet', text);
    const own = await search({ ...opts, limit: 3, includeText: 3 });
    const line = text.split('\n')[3];
    assert(own.equipped!.anoint === null && own.results.every((row) => row.itemText!.includes(line) && !/Heart of Ice/.test(row.name)), `"${line}" stays: ${JSON.stringify(own.equipped)}`);
    await session.undoLastChange();
  }
  log('PASS');
}

const timeless = (name: string, line: string, by: string): string =>
  ['Rarity: UNIQUE', name, 'Timeless Jewel', 'Radius: Large', 'Implicits: 0', line, `Passives in radius are Conquered by the ${by}`, 'Historic'].join('\n');
const GLORIOUS_VANITY = timeless('Glorious Vanity', 'Bathed in the blood of 1000 sacrificed in the name of Doryani', 'Vaal');
const LETHAL_PRIDE = timeless('Lethal Pride', 'Commanded leadership over 12000 warriors under Kaom', 'Karui');

async function testConquered(): Promise<void> {
  log('Test 3b: anoints a timeless jewel changed');
  const NAME = 'Shamanistic Fury';
  type Listed = { name: string; stats: string; same?: string; becomes?: string };
  const listed = async (): Promise<Listed[]> => (await bridge.send<{ candidates: Listed[] }>({ cmd: 'slotCandidates', slot: 'Amulet', kind: 'anoint' })).candidates;
  const opts: SlotSearchOptions = { slot: 'Amulet', kind: 'anoint', query: NAME, includeText: 1 };
  const own = (await search(opts)).results[0];
  assert(own.name === NAME && /Totem/.test(own.stats!) && !('becomes' in own), `without the jewel: ${JSON.stringify(own)}`);
  const before = await listed();
  await session.swapItemWithDiff('Jewel 36634', GLORIOUS_VANITY);
  const found = await search(opts);
  const row = found.results[0];
  // Named as the anoint gives it, with what it has become; the stats are the measured ones.
  assert(row.name === NAME && row.becomes && row.becomes !== NAME && !/Totem/.test(row.stats!) && row.deltas.EnergyShield > 0 && /Energy Shield/.test(row.stats!), `conquered: ${JSON.stringify(row)}`);
  assert(row.itemText!.includes(`Allocates ${NAME}`), `the anoint's own name in the text:\n${row.itemText}`);
  await rowsMatch('conquered anoint', opts, found, 1);
  // The query reads what the passive does now, not what it did.
  const byStats = async (query: string): Promise<boolean> => (await search({ ...opts, query, limit: 50 })).results.some((r) => r.name === NAME);
  assert((await byStats(row.stats!.split(' / ')[0])) && (await byStats(row.becomes)) && !(await byStats(own.stats!.split(' / ')[0])), 'query searches the conquered stats');
  // Every other notable reads as before.
  const after = new Map((await listed()).map((c) => [c.name, c]));
  const changed = before.filter((c) => after.has(c.name) && (after.get(c.name)!.stats !== c.stats || after.get(c.name)!.becomes !== undefined));
  assert(changed.length > 0 && changed.length < 40 && changed.every((c) => after.get(c.name)!.same === undefined), `only conquered notables change: ${changed.length}`);
  await session.undoLastChange();
  // A jewel that adds a stat to the notable: the name stays, the added stat follows the notable's own.
  await session.swapItemWithDiff('Jewel 36634', LETHAL_PRIDE);
  const added = (await search(opts)).results[0];
  assert(added.name === NAME && !('becomes' in added) && added.stats!.startsWith(`${own.stats} / `) && !/\/\s*\//.test(added.stats!), `added to: ${JSON.stringify(added)}`);
  await session.undoLastChange();
  assert(JSON.stringify(await listed()) === JSON.stringify(before), 'as before without the jewel');
  log('PASS');
}

async function testRefusals(): Promise<void> {
  log('Test 4: refusals');
  const before = await state();
  const refusals: Array<[string, SlotSearchOptions, RegExp]> = [
    ['unknown slot', { slot: 'Tail' }, /Unknown slot/],
    ['inactive weapon set', { slot: 'Weapon 1 Swap' }, /weapon set 2, which the build does not use/],
    ['inactive weapon set, anoint', { slot: 'Weapon 1 Swap', kind: 'anoint' }, /weapon set 2, which the build does not use/],
    ['a ring takes no anoint', { slot: 'Ring 1', kind: 'anoint' }, /Ring 1 cannot be anointed/],
    ['hidden slot', { slot: 'Head' }, /only on 3\.30 passive trees/],
    ['unknown stat with an objective', { slot: 'Belt', rankBy: 'Life', objective: { weights: { Life: 1 } } }, /rankBy/],
  ];
  for (const [label, opts, pattern] of refusals) await expectUserError(label, () => session.findBestForSlot(opts), pattern);
  const texts: Array<[string, Parameters<typeof getItemText>[1], RegExp]> = [
    ['anoint without slot', { anoint: 'Tranquility' }, /anoint needs `slot`/],
    ['anoint with unique', { anoint: 'Tranquility', slot: 'Amulet', unique: 'Stranglegasp' }, /leave out unique/],
    ['slot alone', { slot: 'Amulet', unique: 'Stranglegasp' }, /only for `anoint`/],
    ['unknown anoint', { anoint: 'Tranquillity Max', slot: 'Amulet' }, /Tranquillity Max/],
  ];
  for (const [label, args, pattern] of texts) await expectUserError(label, () => getItemText(session, args), pattern);
  await session.unequipItemWithDiff('Amulet');
  await expectUserError('empty slot', () => session.findBestForSlot({ slot: 'Amulet', kind: 'anoint' }), /Amulet is empty/);
  await session.undoLastChange();
  assertSameState('the refusals', await state(), before);
  log('PASS');
}

async function main(): Promise<void> {
  await testUnits();
  try {
    await session.loadBuild(readFileSync(fixturePath, 'utf8'));
    await testUniques();
    await testAnoints();
    await testConquered();
    await testRefusals();
  } finally {
    await bridge.shutdown();
  }
  log('All slot-search tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e);
  process.exit(1);
});
