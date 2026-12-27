// Path of Exile 2 passive-tree tools on Path of Building Community (PoE2)
// (POB2_PATH; skipped without it, failed with REQUIRE_POB=1) and the fixture
// test/fixtures/poe2/Core.xml (a level 70 Deadeye: weapon set 1 holds 20831
// Catlike Agility + 29843, weapon set 2 holds 37408 Staunching + 60738,
// attribute nodes 6772 Dexterity, 16460 Intelligence, 24825 Strength).
//
//   1. Weapon sets: allocate_nodes `weaponSet` (path in the set, weapon-set
//      points), refusals (keystone in a set, no path in the set, weaponSet 3),
//      deallocation, undo and crash replay exact; a main-tree path through
//      weapon-set nodes moves them to the main tree (weaponSetChanged), as
//      PoB does, with an exact replay.
//   2. Attribute choices: allocate_nodes `attribute` / `attributes` (default
//      Strength), refusals, an attribute node only a later path of a batch
//      holds (allowed; one on no path rolled back), undo and crash replay; set_attribute_nodes
//      (switch, previous, unchanged pushes nothing, refusals, undo, replay);
//      unallocated attribute nodes never keep a stale choice.
//   3. Probe parity, bit exact: probe / simulate_passive_change against
//      apply_changes + recalc for normal, weapon-set, attribute and
//      attribute-path nodes, attribute switches and the promotion,
//      plus the variant kinds evaluate_changes / apply_changes share (gems,
//      config, an unequipped and an equipped item, a flask slot, mainSkill); the build is
//      unchanged after every probe.
//      3b: what runs on the probe's copy of the tree (several nodes, whole
//      other trees, promotions, a weapon set replaced, radius jewels' sockets,
//      seeded random variants) equals the full recalculation over PoB's whole
//      main output; a refusal half-way leaves the next variant exact.
//   4. Free ascendancy nodes (isFreeAllocate) cost no point; new_build /
//      set_ascendancy with PoE2 classes, set_character_level, set_config, undo.
//   5. Tree searches: find_best_next_nodes (weapon set, best of the three
//      attributes), find_worst_allocated_nodes with weapon-set nodes,
//      plan_passive_points (deterministic) in a weapon set reproduced by allocate_nodes,
//      plan_respec; the build is unchanged.
//   6. PoE1-only arguments are refused on PoE2 (masteries, includeMasteries,
//      bloodlines).
//   7. End to end over MCP with game: 'poe2'.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession } from '../src/build-session.js';
import { LuaBridge, type Stats } from '../src/lua-bridge.js';
import {
  STATS, assert, log, assertSameStats, specState, fingerprint, state, assertSameState, weaponSets, overrides, expectUserError, undoAndReplay, assertParity,
} from './_poe2-tree-state.js';
import type { ProbeVariant } from '../src/probe.js';
import { MAX_PLAN_FALLBACKS } from '../src/tree-plan.js';
import { MAX_SEARCH_COPIES, MAX_SEARCH_FALLBACKS } from '../src/tree-search.js';
import { assertComparisonsApart, assertFullRecalcStats, assertNewStatParity, assertWholeOutputParity, randomTreeChange, seededPick, treeCandidates, untouchedState, wholeOutputBridge, withLateFallbacks } from './probe-test.js';
import { setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = readFileSync(env.fixturePath, 'utf8');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

const SET1 = [20831, 29843];
const SET2 = [37408, 60738];
/** Unallocated, next to weapon set 1's notable (path in weapon set 1: itself). */
const NEXT_TO_SET1 = 48585;
/** Unallocated, next to weapon set 2's notable; on the main tree its path runs through weapon set 2. */
const NEXT_TO_SET2 = 31855;
/** Unallocated attribute node two points away (path 13828 > 1140). */
const ATTRIBUTE_NODE = 1140;
/** Unallocated notable whose path (48401 > 10909 > 16489) holds attribute node 10909. */
const THROUGH_ATTRIBUTE = 16489;
const PATH_ATTRIBUTE = 10909;
/** With PATH_ATTRIBUTE allocated first, this notable's path is BATCH_ATTRIBUTE > BATCH_LATER (before: through weapon set 1). */
const BATCH_LATER = 21280;
const BATCH_ATTRIBUTE = 61312;
/** An unallocated notable two points away (22795 > 42781). */
const NOTABLE = 42781;


/** A session on the fixture in PoB's re-read form (its own export loaded back). */
async function primedSession(bridge: LuaBridge): Promise<BuildSession> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  return session;
}

// ---------------------------------------------------------------------------

async function test1WeaponSets(bridge: LuaBridge): Promise<void> {
  log('Test 1: weapon-set passives');
  const session = await primedSession(bridge);
  let base = await state(session, bridge);

  const res = await session.allocateNodes([NEXT_TO_SET1], [], { weaponSet: 1 });
  assert(res.added.length === 1 && res.added[0].id === NEXT_TO_SET1 && res.added[0].weaponSet === 1, `added: ${JSON.stringify(res.added)}`);
  assert(res.summary.weaponSets?.set1Points === 3 && res.summary.weaponSets?.set2Points === 2, `weapon-set points: ${JSON.stringify(res.summary.weaponSets)}`);
  const committed = await state(session, bridge);
  assert(weaponSets(committed.spec)[NEXT_TO_SET1] === 1, 'the node is in weapon set 1');
  const tree = await session.getPassiveTree();
  assert(tree.allocatedNodes.find((n) => n.id === NEXT_TO_SET1)?.weaponSet === 1 && tree.allocatedNodes.find((n) => n.id === SET2[0])?.weaponSet === 2,
    'get_passive_tree reports each node\'s weapon set');
  base = await undoAndReplay(bridge, session, 'weapon set 1 allocation', base, committed, () => session.allocateNodes([NEXT_TO_SET1], [], { weaponSet: 1 }));

  // Refusals change nothing.
  const far = await bridge.send<{ nodes: Array<{ id: number; type: string }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 40 });
  const keystone = far.nodes.find((n) => n.type === 'Keystone');
  assert(keystone, 'a reachable keystone');
  await expectUserError('keystone in a weapon set', () => session.allocateNodes([keystone.id], [], { weaponSet: 2 }), /cannot go in weapon set 2: .*keystones/);
  await expectUserError('weaponSet 3', () => session.allocateNodes([NOTABLE], [], { weaponSet: 3 }), /weaponSet 3 is unavailable/);
  // Weapon set 2 does not path through weapon set 1: 48585 is reached through 20831 only... or from the main tree.
  const ws2 = await bridge.send<{ nodes: Array<{ id: number }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 40, weaponSet: 2 });
  const ws1 = await bridge.send<{ nodes: Array<{ id: number }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 40, weaponSet: 1 });
  assert(!ws2.nodes.some((n) => n.id === keystone.id) && !ws1.nodes.some((n) => n.id === keystone.id), 'keystones are no weapon-set candidates');
  assertSameState('after the refusals', await state(session, bridge), base);

  // Deallocating a weapon-set notable takes its dependents; undo is exact.
  const removed = await session.deallocateNodes([SET2[0]]);
  assert(removed.removed.some((n) => n.id === SET2[0] && n.weaponSet === 2), `removed: ${JSON.stringify(removed.removed)}`);
  await session.undoLastChange();
  assertSameState('undo the weapon-set deallocation', await state(session, bridge), base);

  // A main-tree path through weapon set 2 moves that branch to the main tree, as PoB does.
  const promoted = await session.allocateNodes([NEXT_TO_SET2]);
  const moved = new Map((promoted.weaponSetChanged ?? []).map((c) => [c.id, c]));
  assert(moved.get(SET2[0])?.from === 2 && moved.get(SET2[0])?.to === 0, `weaponSetChanged: ${JSON.stringify(promoted.weaponSetChanged)}`);
  const after = await state(session, bridge);
  assert(weaponSets(after.spec)[SET2[0]] === undefined && weaponSets(after.spec)[SET1[0]] === 1, 'weapon set 2\'s branch is on the main tree now');
  base = await undoAndReplay(bridge, session, 'main-tree path through weapon set 2', base, after, () => session.allocateNodes([NEXT_TO_SET2]));

  // restoreTreeFromList carries weapon sets and attribute choices.
  const snap = await specState(bridge);
  await session.deallocateNodes([SET1[0], 6772]);
  await bridge.send({ cmd: 'restoreTreeFromList', nodeIds: snap.nodeIds, weaponSets: snap.weaponSets, hashOverrides: snap.hashOverrides });
  const listed = await specState(bridge);
  assert(weaponSets(listed)[SET1[0]] === 1 && overrides(listed)[6772] === 'Dexterity', `restoreTreeFromList: ${JSON.stringify(listed)}`);
  // Given weapon sets only, the attribute choices the nodes have stay.
  await bridge.send({ cmd: 'restoreTreeFromList', nodeIds: snap.nodeIds, weaponSets: snap.weaponSets });
  const kept = await specState(bridge);
  assert(overrides(kept)[16460] === 'Intelligence' && overrides(kept)[24825] === 'Strength' && weaponSets(kept)[SET1[0]] === 1,
    `restoreTreeFromList with weaponSets only keeps the choices: ${JSON.stringify(kept.hashOverrides)}`);
  await session.undoLastChange();
  log('  ok');
}

async function test2Attributes(bridge: LuaBridge): Promise<void> {
  log('Test 2: attribute node choices');
  const session = await primedSession(bridge);
  let base = await state(session, bridge);

  // Default: Path of Building's Strength; `attribute` for the batch; `attributes` per node.
  for (const [opts, expected] of [
    [{}, 'Strength'],
    [{ attribute: 'dex' as const }, 'Dexterity'],
    [{ attribute: 'dex' as const, attributes: [{ node: ATTRIBUTE_NODE, attribute: 'int' as const }] }, 'Intelligence'],
  ] as const) {
    const res = await session.allocateNodes([ATTRIBUTE_NODE], [], opts);
    const s = await specState(bridge);
    assert(overrides(s)[ATTRIBUTE_NODE] === expected, `${JSON.stringify(opts)}: ${overrides(s)[ATTRIBUTE_NODE]}`);
    assert(res.added.find((n) => n.id === ATTRIBUTE_NODE)?.attribute === { Strength: 'str', Dexterity: 'dex', Intelligence: 'int' }[expected], `added: ${JSON.stringify(res.added)}`);
    await session.undoLastChange();
    assertSameState(`undo ${JSON.stringify(opts)}`, await state(session, bridge), base);
  }
  // A path attribute node gets `attribute` too.
  await session.allocateNodes([THROUGH_ATTRIBUTE], [], { attribute: 'int' });
  const pathed = await state(session, bridge);
  assert(overrides(pathed.spec)[PATH_ATTRIBUTE] === 'Intelligence', 'the path attribute node gets the attribute');
  base = await undoAndReplay(bridge, session, 'path attribute node', base, pathed, () => session.allocateNodes([THROUGH_ATTRIBUTE], [], { attribute: 'int' }));

  await expectUserError('attributes on an allocated node', () => session.allocateNodes([NOTABLE], [], { attributes: [{ node: 6772, attribute: 'str' }] }), /already allocated; switch it with set_attribute_nodes/);
  await expectUserError('attributes on a non-attribute node', () => session.allocateNodes([NOTABLE], [], { attributes: [{ node: NOTABLE, attribute: 'str' }] }), /not an attribute node/);
  // Refused before any change (checked against the batch's paths), not rolled back.
  const sentOff: string[] = [];
  const realSend = bridge.send.bind(bridge);
  (bridge as unknown as { send: typeof bridge.send }).send = ((cmd: { cmd?: string }, t?: number) => {
    sentOff.push(String(cmd?.cmd));
    return realSend(cmd, t);
  }) as typeof bridge.send;
  try {
    await expectUserError('attributes off the path', () => session.allocateNodes([NOTABLE], [], { attributes: [{ node: ATTRIBUTE_NODE, attribute: 'str' }] }), /not allocated by this change/);
  } finally {
    (bridge as unknown as { send: typeof bridge.send }).send = realSend;
  }
  assert(!sentOff.includes('restoreTreeState'), `the refusal needed a rollback: ${sentOff}`);
  await expectUserError('bad attribute', () => session.allocateNodes([NOTABLE], [], { attribute: 'wis' as 'str' }), /attribute must be "str", "dex" or "int"/);
  assertSameState('after the refusals', await state(session, bridge), base);

  // A batch of several nodes: each path is recomputed as earlier nodes join the tree, so a later path can
  // run through an attribute node no pre-batch path holds (PATH_ATTRIBUTE joins first, then BATCH_LATER's
  // path is BATCH_ATTRIBUTE > BATCH_LATER instead of its pre-batch path through weapon set 1). Allowed;
  // an attribute node on no final path is refused after the allocation and rolled back exactly.
  const batchOpts = { attributes: [{ node: BATCH_ATTRIBUTE, attribute: 'dex' as const }] };
  const batched = await session.allocateNodes([PATH_ATTRIBUTE, BATCH_LATER], [], batchOpts);
  assert(batched.added.some((n) => n.id === BATCH_ATTRIBUTE && n.attribute === 'dex'), `batch added: ${JSON.stringify(batched.added)}`);
  assert(overrides(await specState(bridge))[BATCH_ATTRIBUTE] === 'Dexterity', 'the later path\'s attribute node gets its choice');
  // (Undo only: this engine's crash budget goes to the replays around it.)
  await session.undoLastChange();
  assertSameState('undo the batch', await state(session, bridge), base);
  const batchProbe = await session.probe({ stats: STATS, variants: [{ allocate: [PATH_ATTRIBUTE, BATCH_LATER], ...batchOpts }] });
  assert(batchProbe.results[0].error === undefined, `the same batch as a probe variant: ${batchProbe.results[0].error}`);
  await expectUserError('attributes off every batch path', () => session.allocateNodes([PATH_ATTRIBUTE, BATCH_LATER], [], { attributes: [{ node: ATTRIBUTE_NODE, attribute: 'dex' }] }), /not allocated by this change/);
  assertSameState('after the rolled-back batch', await state(session, bridge), base);

  // set_attribute_nodes: switches, previous, undo, unchanged, refusals, crash replay.
  const switched = await session.setAttributeNodes([{ node: 6772, attribute: 'int' }, { node: 24825, attribute: 'dex' }]);
  assert(!switched.unchanged && switched.nodes[0].previous === 'dex' && switched.nodes[1].previous === 'str', `set_attribute_nodes: ${JSON.stringify(switched.nodes)}`);
  // Dexterity to Intelligence and Strength to Dexterity: Strength's life goes, Intelligence's mana comes.
  assert((switched.diff.Life?.delta ?? 0) < 0 && (switched.diff.Mana?.delta ?? 0) > 0, `diff: ${JSON.stringify(switched.diff)}`);
  const afterSwitch = await state(session, bridge);
  assert(overrides(afterSwitch.spec)[6772] === 'Intelligence' && overrides(afterSwitch.spec)[24825] === 'Dexterity', 'switched');
  const same = await session.setAttributeNodes([{ node: 6772, attribute: 'int' }]);
  assert(same.unchanged === true, 'the same attribute again is unchanged');
  // The undo inside reverts the switch itself: the unchanged call pushed nothing.
  base = await undoAndReplay(bridge, session, 'set_attribute_nodes', base, afterSwitch, () =>
    session.setAttributeNodes([{ node: 6772, attribute: 'int' }, { node: 24825, attribute: 'dex' }]));
  await expectUserError('unallocated attribute node', () => session.setAttributeNodes([{ node: ATTRIBUTE_NODE, attribute: 'dex' }]), /is not allocated/);
  await expectUserError('not an attribute node', () => session.setAttributeNodes([{ node: SET1[0], attribute: 'dex' }]), /not an attribute node/);
  await expectUserError('listed twice', () => session.setAttributeNodes([{ node: 6772, attribute: 'dex' }, { node: 6772, attribute: 'int' }]), /listed twice/);

  // A deallocated switched node keeps no stale choice (nor does a restore leave one).
  await session.deallocateNodes([6772]);
  const fp = await fingerprint(bridge);
  assert(fp.includes('staleAttributeNodes|'), `no stale attribute node after deallocating: ${fp.find((l) => l.startsWith('stale'))}`);
  const info = await bridge.send<{ node: { name: string; stats: string[] } }>({ cmd: 'getNodeInfo', nodeId: 6772 });
  assert(info.node.name === 'Attribute' && /any Attribute/.test(info.node.stats.join(' ')), `deallocated attribute node: ${JSON.stringify(info.node)}`);
  await session.undoLastChange();
  assertSameState('undo the attribute deallocation', await state(session, bridge), base);
  log('  ok');
}

/** probe (the calculator, or a fallback) vs apply_changes + full recalc, bit exact; undo exact. */
async function test3ProbeParity(bridge: LuaBridge): Promise<void> {
  log('Test 3: probe parity (normal, weapon-set and attribute nodes)');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  await assertParity(session, bridge, base, 'notable', { allocate: [NOTABLE] });
  await assertParity(session, bridge, base, 'weapon set 1', { allocate: [NEXT_TO_SET1], weaponSet: 1 });
  await assertParity(session, bridge, base, 'weapon set 2', { allocate: [NEXT_TO_SET2], weaponSet: 2 });
  await assertParity(session, bridge, base, 'weapon set 2, notable', { allocate: [NOTABLE], weaponSet: 2 });
  await assertParity(session, bridge, base, 'attribute (default)', { allocate: [ATTRIBUTE_NODE] });
  await assertParity(session, bridge, base, 'attribute dex', { allocate: [ATTRIBUTE_NODE], attribute: 'dex' });
  await assertParity(session, bridge, base, 'attribute int, weapon set 1', { allocate: [ATTRIBUTE_NODE], weaponSet: 1, attributes: [{ node: ATTRIBUTE_NODE, attribute: 'int' }] });
  await assertParity(session, bridge, base, 'path attribute (default)', { allocate: [THROUGH_ATTRIBUTE] });
  await assertParity(session, bridge, base, 'path attribute int', { allocate: [THROUGH_ATTRIBUTE], attribute: 'int' });
  await assertParity(session, bridge, base, 'switch', { attributes: [{ node: 6772, attribute: 'str' }, { node: 24825, attribute: 'int' }] });
  await assertParity(session, bridge, base, 'switch + allocate', { allocate: [NOTABLE], attributes: [{ node: 16460, attribute: 'dex' }] });
  await assertParity(session, bridge, base, 'deallocate weapon-set notable', { deallocate: [SET1[0]] });
  await assertParity(session, bridge, base, 'main-tree path through weapon set 2', { allocate: [NEXT_TO_SET2] });
  await assertParity(session, bridge, base, 'two nodes, weapon set 1', { allocate: [NEXT_TO_SET1, ATTRIBUTE_NODE], weaponSet: 1, attribute: 'dex' });
  // The other variant kinds evaluate_changes / apply_changes take.
  await assertParity(session, bridge, base, 'config', { config: { enemyIsBoss: 'Pinnacle' } });
  await assertParity(session, bridge, base, 'gem level', { gems: [{ op: 'set', group: 2, index: 1, level: 15 }] });
  await assertParity(session, bridge, base, 'unequip', { items: [{ slot: 'Ring 1', unequip: true }] });
  await assertParity(session, bridge, base, 'flask off', { flasks: [{ slot: 'Flask 1', active: false }] });
  await assertParity(session, bridge, base, 'main skill', { mainSkill: { group: 3 } });

  // Item text equips (test/poe2-items-test.ts covers the slot kinds), alone and with a weapon-set allocation.
  const ring = ['Rarity: RARE', 'Test Loop', 'Iron Ring', '+10 to maximum Life'].join('\n');
  await assertParity(session, bridge, base, 'equip a ring', { items: [{ slot: 'Ring 1', itemText: ring }] });
  await assertParity(session, bridge, base, 'equip a ring, weapon set 1 node', { items: [{ slot: 'Ring 1', itemText: ring }], allocate: [NEXT_TO_SET1], weaponSet: 1 });

  // A switch on a node the same variant deallocates, an attribute choice off the path: refused.
  const refused = await session.probe({
    stats: STATS,
    variants: [{ deallocate: [16460], attributes: [{ node: 16460, attribute: 'dex' }] }, { allocate: [NOTABLE], attributes: [{ node: ATTRIBUTE_NODE, attribute: 'dex' }] }],
  });
  assert(refused.results.every((r) => r.userError === true), `refused variants: ${JSON.stringify(refused.results.map((r) => r.error))}`);

  // simulate_passive_change takes the same options and gives the probe's numbers (weapon set 1 is the one in use).
  const sim = await session.simulatePassiveChange([ATTRIBUTE_NODE], [], { attribute: 'int', weaponSet: 1 });
  const probed = await session.probe({ variants: [{ allocate: [ATTRIBUTE_NODE], attribute: 'int', weaponSet: 1 }] });
  assertSameStats('simulate_passive_change', sim.after, Object.fromEntries(Object.entries(probed.results[0].stats).filter(([, v]) => v !== null)) as Stats);
  assert((sim.statDiff.Mana?.delta ?? 0) > 0, `simulate: Intelligence adds mana: ${JSON.stringify(sim.statDiff)}`);
  // Attribute switches alone (the calculator) and with a deallocation (applied and restored).
  const switchSim = await session.simulatePassiveChange([], [], { attributes: [{ node: 6772, attribute: 'int' }] });
  assert((switchSim.statDiff.Mana?.delta ?? 0) > 0, `simulate a switch: ${JSON.stringify(switchSim.statDiff)}`);
  const switchDealloc = await session.simulatePassiveChange([], [SET2[0]], { attributes: [{ node: 6772, attribute: 'int' }] });
  assert((switchDealloc.statDiff.Mana?.delta ?? 0) > 0, `simulate a switch with a deallocation: ${JSON.stringify(switchDealloc.statDiff)}`);
  await expectUserError('weaponSet without allocate', () => session.simulatePassiveChange([], [], { weaponSet: 1 }), /apply to `allocate`/);
  const multi = await session.simulatePassiveChange([NEXT_TO_SET1, NOTABLE], [], { weaponSet: 1 });
  assert(multi.valid, 'two weapon-set nodes simulated');
  assertSameState('after simulate_passive_change', await state(session, bridge), base);
  log('  ok');
}

/**
 * Several nodes, whole other trees and changes that move or drop other nodes
 * run on the probe's copy of the tree (lua/tree-copy.lua): over the whole main
 * output they equal the variant applied for real + full recalc.
 */
async function test3bTreeCopy(bridge: LuaBridge): Promise<void> {
  log('Test 3b: variants on the copy of the tree, over the whole main output');
  try {
    const session = await primedSession(bridge);
    // A minion skill in place of a group's gems: the output gets a Minion table.
    const pair = [NOTABLE, ATTRIBUTE_NODE];
    await assertNewStatParity(session, 'a minion appears',
      { allocate: pair, gems: [{ op: 'clear', group: 2 }, { op: 'add', group: 2, name: 'Raging Spirits' }], mainSkill: { group: 2 } }, 'Minion:Life');
    const left = await assertFullRecalcStats(session, { allocate: pair }, () => session.allocateNodes(pair));
    log(`  a stat only the variant has is compared; ${left} stats only a full recalculation gives take one`);
    // Two Time-Lost jewels (radius jewels) in tree sockets.
    const jewel = ['Rarity: RARE', 'Test Lost', 'Time-Lost Ruby', 'Radius: Large', 'Implicits: 0', '40% increased Effect of Small Passive Skills in Radius',
      'Notable Passive Skills in Radius also grant 7% increased Evasion Rating', 'Small Passive Skills in Radius also grant 3% increased maximum Life'].join('\n');
    const sockets: number[] = [];
    for (let i = 0; i < 2; i++) {
      const free = (await treeCandidates(bridge, 'allocate', 20)).filter((n) => n.type === 'Socket' && n.fallback === undefined).sort((a, b) => a.points - b.points || a.id - b.id);
      await session.allocateNodes([free[0].id]);
      await session.swapItemWithDiff(`Jewel ${free[0].id}`, jewel);
      sockets.push(free[0].id);
    }
    await session.loadBuild(await session.exportXML());

    const usable = (await treeCandidates(bridge, 'allocate', 12)).filter((n) => n.fallback === undefined && n.type !== 'Socket' && n.type !== 'Keystone');
    const near = usable.filter((n) => n.points <= 3).map((n) => n.id);
    const far = usable.map((n) => n.id);
    const own = (await bridge.send<{ nodes: Array<{ id: number; type: string }> }>({ cmd: 'getAllocatedNodesDetailed' })).nodes.filter((n) => !/ClassStart/.test(n.type)).map((n) => n.id);
    const pick = seededPick(2027);
    const options: ProbeVariant[] = [{}, { weaponSet: 1 }, { attribute: 'int' }, { weaponSet: 2, attribute: 'dex' }];
    const parts: ProbeVariant[] = [
      { items: [{ slot: 'Ring 1', unequip: true }] },
      { config: { enemyIsBoss: 'Pinnacle' } },
      { gems: [{ op: 'set', group: 2, index: 1, level: 12 }] },
      { flasks: [{ slot: 'Flask 1', active: false }, { slot: 'Charm 1', active: false }] },
      { mainSkill: { group: 3 } },
    ];
    const kinds = ['two', 'swap', 'remove', 'whole'] as const;
    const random = Array.from({ length: 18 }, (_, i): ProbeVariant => {
      const kind = kinds[i % kinds.length];
      const change = randomTreeChange(kind, pick, near, far, own);
      return { ...change, ...(change.allocate ? options[(i >> 2) % options.length] : {}), ...(i < 8 ? {} : parts[i % parts.length]) };
    });

    // The kinds one by one, with what they do to nodes allocated before.
    const named: Array<[string, ProbeVariant, RegExp?]> = [
      ['a main-tree path through weapon set 2', { allocate: [NEXT_TO_SET2] }],
      ['the same with another node', { allocate: [NEXT_TO_SET2, NOTABLE] }],
      ['a weapon set replaced', { deallocate: SET1, allocate: [NEXT_TO_SET2], weaponSet: 1 }],
      ['a node weapon-set nodes hang on', { deallocate: [16460] }],
      ['a radius jewel\'s socket removed', { deallocate: [sockets[0]] }],
      ['both radius jewels\' sockets removed', { deallocate: sockets }],
      ['two nodes and an attribute switch', { allocate: [NOTABLE, ATTRIBUTE_NODE], attributes: [{ node: 24825, attribute: 'int' }, { node: ATTRIBUTE_NODE, attribute: 'dex' }] }],
      ['an item in a tree socket', { allocate: [NOTABLE, ATTRIBUTE_NODE], items: [{ slot: `Jewel ${sockets[0]}`, unequip: true }] }, /passive tree jewel socket|jewel socket/],
    ];
    await session.probe({ variants: named.slice(0, 7).map(([, v]) => v) });
    const clean = await untouchedState(session, bridge);
    await session.probe({ variants: named.slice(0, 7).map(([, v]) => v) });
    assert((await untouchedState(session, bridge)) === clean, 'variants on the copy changed the export, fingerprint, undo stack or journal');
    for (const [label, variant, slow] of named) {
      const r = await assertWholeOutputParity(session, label, variant);
      assert(r.error === undefined, `${label}: ${r.error}`);
      assert(slow ? r.fallback && slow.test(r.fallbackReason ?? '') : !r.fallback, `${label}: fallback ${r.fallback} (${r.fallbackReason})`);
    }

    // A refusal half-way (its attribute node is not allocated by the change) leaves the next variant exact.
    const two: ProbeVariant = { allocate: [NOTABLE, ATTRIBUTE_NODE] };
    const off: ProbeVariant = { ...two, attributes: [{ node: PATH_ATTRIBUTE, attribute: 'dex' }] };
    const alone = (await session.probe({ stats: ['@all'], variants: [two] })).results[0];
    const mixed = (await session.probe({ stats: ['@all'], variants: [off, two] })).results;
    assert(mixed[0].userError === true && /is not allocated by this change/.test(mixed[0].error ?? ''), `refused half-way: ${JSON.stringify(mixed[0]).slice(0, 300)}`);
    assert(!mixed[1].fallback, `after the refusal: ${mixed[1].fallbackReason}`);
    assertSameStats('after a variant refused half-way', mixed[1].stats, alone.stats);

    let onCopy = 0;
    for (const [i, v] of random.entries()) {
      if (!(await assertWholeOutputParity(session, `random ${i}`, v)).fallback) onCopy++;
    }
    assert(onCopy >= 10, `only ${onCopy} of ${random.length} random variants ran on the copy`);
    log(`  ${random.length} random variants equal the full recalculation (${onCopy} on the copy)`);

    // A comparison with a build on another tree version between them (compare_builds uses this engine).
    const release = readFileSync(path.join(testDir, 'fixtures', 'poe2', 'Release.xml'), 'utf8');
    await assertComparisonsApart(session, bridge, release, [named[1][1], named[2][1], named[5][1]]);
    log('  comparisons between variants on the copy change neither');
  } finally {
    await bridge.shutdown();
  }
  log('  ok');
}

// Main-tree paths through weapon-set nodes take them over, on the copy of the
// tree. With a tree surrounded by them nearly every candidate does: the search
// runs MAX_SEARCH_COPIES of those what-ifs, fewest points first, and names the rest.
async function test3cSearchCap(bridge: LuaBridge): Promise<void> {
  log('Test 3c: find_best_next_nodes caps the what-ifs on the copy of the tree');
  const session = await primedSession(bridge);
  const pick = seededPick(77);
  const around = (await bridge.send<{ nodes: Array<{ id: number; type: string; points: number }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 4, weaponSet: 1 }))
    .nodes.filter((n) => n.points >= 2 && n.type !== 'Socket').map((n) => n.id);
  for (let i = 0; i < 14; i++) {
    const id = pick(around);
    if (weaponSets(await specState(bridge))[id] === undefined) await session.allocateNodes([id], [], { weaponSet: 1 });
  }
  const before = await state(session, bridge);
  type Listed = { id: number; type: string; points: number; treeSteps?: number; isAttribute?: boolean };
  const listed = (await bridge.send<{ nodes: Listed[] }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 10 })).nodes.filter((n) => n.type !== 'Socket');
  const tries = (nodes: Listed[]): number => nodes.reduce((n, c) => n + (c.isAttribute ? 3 : 1), 0);
  const copies = listed.filter((n) => n.treeSteps !== undefined);
  assert(tries(copies) > 2 * MAX_SEARCH_COPIES, `only ${tries(copies)} what-ifs on the copy: the cap is not exercised`);

  const started = Date.now();
  const res = await session.findBestNextNodes(5000, 'CombinedDPS', false, 10);
  const ms = Date.now() - started;
  const skipped = new Set(res.skipped.map((n) => n.nodeId));
  const kept = copies.filter((n) => !skipped.has(n.id));
  assert(res.evaluated + res.skipped.length === listed.length, `evaluated ${res.evaluated} + skipped ${res.skipped.length} of ${listed.length}`);
  assert(res.rankings.length === res.evaluated && res.rankings.every((r) => !skipped.has(r.nodeId)), 'every evaluated node is ranked');
  assert(res.skipped.every((s) => copies.some((n) => n.id === s.nodeId) && s.reason.includes(`at most ${MAX_SEARCH_COPIES} such what-ifs`)),
    `only capped nodes are skipped, with the reason: ${JSON.stringify(res.skipped[0])}`);
  assert(tries(kept) <= MAX_SEARCH_COPIES && tries(kept) > MAX_SEARCH_COPIES - 3, `${tries(kept)} what-ifs on the copy were run`);
  assert(Math.max(...kept.map((n) => n.points)) <= Math.min(...res.skipped.map((s) => s.points)), 'the nodes with the fewest points come first');
  assertSameState('after the capped search', await state(session, bridge), before);
  log(`  ${listed.length} candidates, ${copies.length} on the copy: ${res.evaluated} evaluated, ${res.skipped.length} skipped, ${ms} ms`);

  // A stat the calculator does not give: the same candidates need a full
  // recalculation each, which the search and the plan budget as such.
  const stat = 'WeaponSetPassivePoints';
  const own = listed.length - copies.length;
  let slow!: typeof res;
  const ran = await withLateFallbacks(bridge, () => false, async () => { slow = await session.findBestNextNodes(5000, stat, false, 10); });
  assert(ran > 0 && ran <= MAX_SEARCH_FALLBACKS, `find_best ${stat}: ${ran} full recalculations, at most ${MAX_SEARCH_FALLBACKS}`);
  assert(slow.evaluated === slow.rankings.length && slow.evaluated + slow.skipped.length === listed.length && slow.evaluated <= own + MAX_SEARCH_FALLBACKS,
    `find_best ${stat}: evaluated ${slow.evaluated}, ranked ${slow.rankings.length}, skipped ${slow.skipped.length} of ${listed.length}`);
  assert(slow.skipped.every((s) => s.reason.includes(`does not give ${stat} as a full recalculation does`)), `find_best ${stat}: reason ${slow.skipped[0]?.reason}`);
  // (The constraint always holds; it makes the plan read the stat at every step.)
  let plan!: Awaited<ReturnType<BuildSession['planPassivePoints']>>;
  const planned = await withLateFallbacks(bridge, () => false, async () => {
    plan = await session.planPassivePoints({ points: 6, maxPathCost: 2, constraints: [{ stat, min: 0 }] });
  });
  assert(planned === MAX_PLAN_FALLBACKS, `plan with ${stat}: ${planned} full recalculations, at most ${MAX_PLAN_FALLBACKS}`);
  assert((plan.skippedSlow ?? 0) > 0 && plan.truncated?.some((t) => t.includes(`does not give ${stat}`)), `plan with ${stat}: skipped ${plan.skippedSlow}, ${plan.truncated}`);
  assertSameState('after the searches with a stat of a full recalculation', await state(session, bridge), before);
  log(`  ${stat}: find_best ${ran} full recalculations, ${slow.skipped.length} skipped; plan ${planned}`);
  log('  ok');
}

async function test4ClassesAndCosts(bridge: LuaBridge): Promise<void> {
  log('Test 4: free ascendancy nodes, PoE2 classes, level and config');
  const session = new BuildSession(bridge);
  await session.newBuild({ className: 'Witch', ascendancy: 'Blood Mage', level: 60 });
  const far = await bridge.send<{ node: { id: number; alloc: boolean } | null }>({ cmd: 'getNodeInfo', name: 'Sanguimancy' });
  assert(far.node, 'Sanguimancy exists');
  const res = await session.allocateNodes([far.node.id]);
  const sanguimancy = res.added.find((n) => n.id === far.node!.id);
  assert(sanguimancy?.pointCost === 'none' && res.summary.ascendancyPoints === res.added.filter((n) => n.pointCost === 'ascendancy').length,
    `free ascendancy node: ${JSON.stringify(res.added)} ${JSON.stringify(res.summary)}`);
  await session.undoLastChange();

  const monk = await session.newBuild({ className: 'Monk', ascendancy: 'Invoker', level: 80 });
  assert(monk.class === 'Monk' && monk.ascendancy === 'Invoker', `new_build Monk: ${JSON.stringify(monk)}`);
  const base = await state(session, bridge);
  const changed = await session.setAscendancy({ ascendancy: 'Acolyte of Chayula' });
  assert(!changed.unchanged && (await session.getBuildInfo()).ascendancy === 'Acolyte of Chayula', 'set_ascendancy on PoE2');
  await expectUserError('another class\'s ascendancy', () => session.setAscendancy({ ascendancy: 'Deadeye' }), /className/);
  await expectUserError('bloodline', () => session.setAscendancy({ secondaryAscendancy: 'Aul Bloodline' }), /PoE1 only/);
  await session.undoLastChange();
  assertSameState('undo set_ascendancy', await state(session, bridge), base);
  const level = await session.setCharacterLevel(50);
  assert(!level.unchanged && (await session.getBuildInfo()).level === 50, 'set_character_level on PoE2');
  await session.undoLastChange();
  const config = await session.setConfigWithUndo({ enemyIsBoss: 'Pinnacle' });
  assert(config !== undefined, 'set_config on PoE2');
  const organized = await session.getConfigOrganized();
  assert(JSON.stringify(organized).includes('Pinnacle'), 'get_config shows the option');
  await session.undoLastChange();
  assertSameState('undo level + config', await state(session, bridge), base);
  log('  ok');
}

async function test5Searches(bridge: LuaBridge): Promise<void> {
  log('Test 5: tree searches on PoE2');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);

  const best = await session.findBestNextNodes(50, 'Mana', false, 3, 'total');
  const attr = best.rankings.find((r) => r.nodeId === ATTRIBUTE_NODE);
  assert(attr && attr.attribute === 'int' && attr.delta > 0, `an attribute node is ranked with its best attribute (Intelligence for Mana): ${JSON.stringify(attr)}`);
  const forced = await session.findBestNextNodes(50, 'Mana', false, 3, 'total', { attribute: 'str' });
  const strRank = forced.rankings.find((r) => r.nodeId === ATTRIBUTE_NODE);
  assert(strRank?.attribute === 'str' && strRank.delta < attr.delta, `\`attribute\` sets it: ${JSON.stringify(strRank)}`);
  const ws = await session.findBestNextNodes(50, 'Evasion', false, 3, 'total', { weaponSet: 1 });
  const wsNode = ws.rankings.find((r) => r.nodeId === NEXT_TO_SET1);
  assert(wsNode && wsNode.pointsCost === 1, `weapon set 1 ranking: ${JSON.stringify(wsNode)}`);
  const one = await session.probe({ stats: ['Evasion'], variants: [{ allocate: [NEXT_TO_SET1], weaponSet: 1 }] });
  assert(Object.is(Number(one.results[0].stats.Evasion) - Number(one.base.Evasion), wsNode.delta), 'the weapon-set ranking is the probe\'s number');

  // evaluate_keystone: a keystone some points away, with its main-tree path.
  const far = await bridge.send<{ nodes: Array<{ id: number; name: string; type: string }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 40 });
  const keystone = far.nodes.find((n) => n.type === 'Keystone');
  assert(keystone, 'a reachable keystone');
  const ks = await session.evaluateKeystone(keystone.name);
  assert(ks.currentlyAllocated === false && ks.nodeId === keystone.id, `evaluate_keystone: ${JSON.stringify(ks).slice(0, 200)}`);

  const worst = await session.findWorstAllocatedNodes(50, 'Evasion', 'total');
  assert(worst.rankings.some((r) => r.nodeId === SET1[0]), 'weapon-set nodes are removal candidates');
  assertSameState('after the searches', await state(session, bridge), base);

  const plan = await session.planPassivePoints({ points: 3, optimizeFor: 'Evasion', weaponSet: 1 });
  assert(plan.steps.length > 0 && plan.allocateNodes.weaponSet === 1, `plan: ${JSON.stringify(plan.allocateNodes)}`);
  assertSameState('after plan_passive_points', await state(session, bridge), base);
  // A main-tree plan, whose candidates also run on the copy of the tree (paths through weapon-set nodes), twice.
  const main = await session.planPassivePoints({ points: 3, optimizeFor: 'Evasion' });
  const again = await session.planPassivePoints({ points: 3, optimizeFor: 'Evasion' });
  assert(main.steps.length > 0 && JSON.stringify(main.allocateNodes) === JSON.stringify(again.allocateNodes) && main.gain === again.gain,
    `the plan is not deterministic: ${JSON.stringify(main.allocateNodes)} vs ${JSON.stringify(again.allocateNodes)}`);
  const { nodes, weaponSet, attribute, attributes } = plan.allocateNodes as { nodes: number[]; weaponSet?: 1 | 2 | 3; attribute?: 'str'; attributes?: Array<{ node: number; attribute: 'str' }> };
  const applied = await session.allocateNodes(nodes, [], { weaponSet, attribute, attributes });
  assert(applied.added.every((n) => n.weaponSet === 1), `the plan's nodes are in weapon set 1: ${JSON.stringify(applied.added)}`);
  const after = await session.getStats();
  assert(Object.is(after.Evasion, plan.after.Evasion) || Math.abs(Number(after.Evasion) - Number(plan.after.Evasion)) < 0.01, `plan after ${plan.after.Evasion} vs applied ${after.Evasion}`);
  await session.undoLastChange();
  assertSameState('undo the plan', await state(session, bridge), base);

  const attrPlan = await session.planPassivePoints({ points: 2, optimizeFor: 'Int', maxPathCost: 2 });
  const chosen = (attrPlan.allocateNodes.attributes ?? []) as Array<{ node: number; attribute: string }>;
  assert(chosen.length > 0 && chosen.every((c) => c.attribute === 'int'), `an Int plan picks Intelligence on its attribute nodes: ${JSON.stringify(attrPlan.allocateNodes)}`);

  const respec = await session.planRespec(base.spec.nodeIds.filter((id) => id !== SET1[0]), true, ['Evasion']);
  assert(respec.removed.some((n) => n.id === SET1[0]), `plan_respec removes it: ${JSON.stringify(respec.removed)}`);
  assertSameState('after plan_respec', await state(session, bridge), base);
  log('  ok');
}

async function test6PoE1Only(bridge: LuaBridge): Promise<void> {
  log('Test 6: PoE1-only arguments are refused on PoE2');
  const session = await primedSession(bridge);
  await expectUserError('masteries', () => session.allocateNodes([], [{ node: 'Life Mastery', effect: 1 }]), /PoE1 only/);
  await expectUserError('get_passive_tree masteries', () => session.getPassiveTree(['Life Mastery']), /PoE1 only/);
  await expectUserError('includeMasteries', () => session.planPassivePoints({ points: 1, includeMasteries: true }), /PoE1 only/);
  await expectUserError('bloodline on new_build', () => session.newBuild({ className: 'Ranger', secondaryAscendancy: 'Aul' }), /PoE1 only/);
  const res = await session.probe({ variants: [{ masteries: [{ node: 1, effect: 1 }] }] });
  assert(res.results[0].userError === true && /PoE1 only/.test(res.results[0].error ?? ''), `probe masteries: ${res.results[0].error}`);
  log('  ok');
}

/**
 * PoB empties a weapon slot when the passive that allowed the weapons goes, in
 * a full recalculation only: removing Giant's Blood beside an off-hand it
 * allowed, alone, under a node it depends on or with others, is one; it gives
 * what the commit gives and puts the item back.
 */
async function test6bWeaponKeystone(bridge: LuaBridge): Promise<void> {
  log("Test 6b: removing Giant's Blood empties the off-hand it allowed");
  const GIANTS_BLOOD = 32349;
  const session = new BuildSession(bridge);
  await session.newBuild({ className: 'Warrior', level: 90, treeVersion: '1_0' });
  await session.allocateNodes([GIANTS_BLOOD]);
  await session.swapItemWithDiff('Weapon 1', 'Rarity: RARE\nTest Hammer\nFelled Greatclub');
  await session.swapItemWithDiff('Weapon 2', 'Rarity: RARE\nTest Guard\nHardwood Targe\n+37% to Fire Resistance');
  const keys = ['FireResist', 'Armour', 'CombinedDPS', 'TotalEHP', 'Life'];
  const before = [await session.exportXML(), await fingerprint(bridge)];
  const parent = (await bridge.send<{ nodes: Array<{ id: number; nodes: number[] }> }>({ cmd: 'probe', candidates: 'deallocate' })).nodes
    .find((n) => n.id !== GIANTS_BLOOD && n.nodes.includes(GIANTS_BLOOD));
  assert(parent, "no node Giant's Blood depends on");
  const fire = (await session.getStats()).FireResist as number;
  for (const deallocate of [[GIANTS_BLOOD], [parent.id], [parent.id, GIANTS_BLOOD]]) {
    const sim = await session.simulatePassiveChange([], deallocate);
    const probed = (await session.probe({ stats: keys, variants: [{ deallocate }] })).results[0];
    assert(JSON.stringify([await session.exportXML(), await fingerprint(bridge)]) === JSON.stringify(before), `what-if ${deallocate} changed the build`);
    await session.applyChanges({ deallocate });
    const real = await session.getStats();
    assert(real.FireResist === fire - 37, `the commit keeps the off-hand: ${fire} -> ${real.FireResist}`);
    for (const key of keys) {
      assert(sim.after[key] === real[key], `simulate ${deallocate}: ${key} ${sim.after[key]}, committed ${real[key]}`);
      assert(probed.stats[key] === real[key], `probe ${deallocate}: ${key} ${probed.stats[key]}, committed ${real[key]}`);
    }
    assert(probed.fallback === true, `${deallocate}: not a full recalculation`);
    await session.undoLastChange();
    assert(await session.exportXML() === before[0], `undo of ${deallocate} differs`);
  }
  log(`PASS: FireResist ${fire} -> ${fire - 37} in the what-ifs too, build unchanged`);
}

/** The installed engine exports the numeric selection on both Items and ItemSet. */
async function testThirdSet(bridge: LuaBridge): Promise<void> {
  const session = new BuildSession(bridge);
  const { latestTreeVersion } = await session.loadBuild(fixtureXml);
  const exported = await session.exportXML();
  if (!/<ItemSet [^>]*weaponSet="/.test(exported)) return; // older two-set engine
  log('Third weapon set on the latest tree');
  assert(latestTreeVersion, 'latest PoE2 tree');
  const selected = exported.replace(/treeVersion="[^"]+"/g, `treeVersion="${latestTreeVersion}"`)
    .replaceAll('weaponSet="1"', 'weaponSet="3"')
    .replace(/<Slot [^>]*\/>/g, (tag) => tag.includes('name="Weapon 1 Set 3"') ? tag.replace('itemId="0"', 'itemId="1"') : tag);
  await session.loadBuild(selected);
  await session.loadBuild(await session.exportXML());
  const base = await state(session, bridge);
  const before = (await session.getPassiveTree()).summary;
  assert(before.weaponSets?.set3Points === 0, 'selected third set is available');
  const plan = await session.planPassivePoints({ points: 1, maxPathCost: 1, optimizeFor: 'Evasion', weaponSet: 3 });
  assert(plan.pointsRemaining.before === before.weaponSets.maxPoints && plan.allocateNodes.weaponSet === 3 && plan.steps.length === 1,
    `set 3 budget and plan: ${JSON.stringify(plan.allocateNodes)}`);
  assertSameState('after set 3 plan', await state(session, bridge), base);
  await assertParity(session, bridge, base, 'set 3 calculator', { allocate: [13828], weaponSet: 3 });
  const allocate = () => session.applyChanges({ allocate: [NOTABLE, 13828], weaponSet: 3 });
  const result = await allocate();
  const committed = await state(session, bridge);
  const summary = (await session.getPassiveTree()).summary;
  assert(result.added?.length === 3 && result.added.every((n) => n.weaponSet === 3), 'whole path in set 3');
  assert(summary.weaponSets?.set3Points === 3 && summary.weaponSets.set1Points === 2 && summary.weaponSets.set2Points === 2 &&
    summary.totalPoints === before.totalPoints + 1, `only largest set charged: ${JSON.stringify(summary)}`);
  const saved = await session.exportXML();
  await undoAndReplay(bridge, session, 'set 3', base, committed, allocate);
  assert(/<WeaponSet3 nodes=/.test(committed.xml), 'export has WeaponSet3');
  await session.loadBuild(saved);
  assert(JSON.stringify(await specState(bridge)) === JSON.stringify(committed.spec), 'all sets survive export and reload');
  // A build that lost its unlock keeps the third set, but cannot add to it.
  await session.loadBuild(saved.replaceAll('weaponSet="3"', 'weaponSet="2"'));
  assert((await session.getPassiveTree()).summary.weaponSets?.set3Points === 3, 'locked set still counts');
  const locked = await state(session, bridge);
  const probed = await session.probe({ variants: [{ allocate: [18548], weaponSet: 3 }] });
  assert(probed.results[0].userError && /unavailable/.test(probed.results[0].error ?? ''), 'locked set refused in probe');
  await expectUserError('locked set search', () => session.findBestNextNodes(5, 'Evasion', false, 1, 'total', { weaponSet: 3 }), /unavailable/);
  assertSameState('locked set refusal', await state(session, bridge), locked);
}

interface ToolResult {
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function test7Mcp(): Promise<void> {
  log('Test 7: end to end over MCP with game: \'poe2\'');
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-tree-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: {
      ...process.env,
      POB2_PATH: env.paths.pobPath,
      LUAJIT_PATH: env.paths.luajitPath,
      POB_MCP_CONFIG_DIR: configDir,
    } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-tree-test', version: '0.0.0' });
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
    assert(tagOf('set_attribute_nodes') === '[PoE2 only]' && tagOf('allocate_nodes') === '[PoE1+PoE2]' && tagOf('swap_item') === '[PoE1+PoE2]', 'tool tags');

    await call('load_build', { source: fixtureXml });
    const tree = await call('get_passive_tree');
    assert(tree.summary.weaponSets?.maxPoints > 0 && tree.allocatedNodes.some((n: any) => n.id === SET1[0] && n.weaponSet === 1)
      && tree.allocatedNodes.some((n: any) => n.id === 6772 && n.attribute === 'dex'), `get_passive_tree: ${JSON.stringify(tree).slice(0, 400)}`);
    const alloc = await call('allocate_nodes', { nodes: [NEXT_TO_SET1], weaponSet: 1 });
    assert(alloc.status === 'allocated' && alloc.game === 'poe2' && alloc.added[0].weaponSet === 1 && alloc.points.weaponSets.set1Points === 3,
      `allocate_nodes: ${JSON.stringify(alloc).slice(0, 400)}`);
    const sw = await call('set_attribute_nodes', { nodes: [{ node: 6772, attribute: 'str' }] });
    assert(sw.status === 'changed' && sw.game === 'poe2' && sw.nodes[0].previous === 'dex', `set_attribute_nodes: ${JSON.stringify(sw).slice(0, 300)}`);
    const ev = await call('evaluate_changes', {
      variants: [{ allocate: [ATTRIBUTE_NODE], attribute: 'int' }, { allocate: [NEXT_TO_SET2], weaponSet: 2 }, { attributes: [{ node: 24825, attribute: 'dex' }] }],
      stats: ['Int', 'Dex', 'Life'],
    });
    assert(ev.results.length === 3 && ev.results.every((r: any) => r.error === undefined), `evaluate_changes: ${JSON.stringify(ev).slice(0, 400)}`);
    assert(ev.results.find((r: any) => r.index === 0)?.delta.Int === 5, 'evaluate_changes: Int +5');
    const best = await call('find_best_next_nodes', { optimizeFor: 'Evasion', weaponSet: 2, count: 5 });
    assert(best.weaponSet === 2 && best.rankings.length > 0, `find_best_next_nodes: ${JSON.stringify(best).slice(0, 300)}`);
    const sim = await call('simulate_passive_change', { allocate: [ATTRIBUTE_NODE], attribute: 'int' });
    assert((sim.statDiff.Mana?.delta ?? 0) > 0, `simulate_passive_change: ${JSON.stringify(sim.statDiff)}`);
    const applied = await call('apply_changes', { variant: { allocate: [ATTRIBUTE_NODE], attribute: 'dex' } });
    assert(applied.added?.some((n: any) => n.id === ATTRIBUTE_NODE && n.attribute === 'dex'), `apply_changes: ${JSON.stringify(applied).slice(0, 300)}`);
    await call('set_config', { options: { enemyIsBoss: 'Pinnacle' } });
    const config = await call('get_config');
    assert(JSON.stringify(config).includes('Pinnacle'), 'get_config on PoE2');
    await call('set_character_level', { level: 60 });
    await call('snapshot_and_compare', { action: 'take', label: 'poe2' });
    const cmp = await call('snapshot_and_compare', { action: 'compare', labelA: 'poe2', labelB: 'current' });
    assert(cmp && typeof cmp === 'object', 'snapshot_and_compare on PoE2');
    for (let i = 0; i < 5; i++) await call('undo_last_change');
    const back = await call('get_passive_tree');
    assert(!back.allocatedNodes.some((n: any) => n.id === NEXT_TO_SET1) && back.allocatedNodes.some((n: any) => n.id === 6772 && n.attribute === 'dex'), 'undone over MCP');
    const refused = await raw('allocate_nodes', { game: 'poe2', masteries: [{ node: 'Life Mastery', effect: 1 }] });
    assert(refused.isError && /PoE1 only/.test(refused.content?.[0]?.text ?? ''), 'masteries refused over MCP');
    const ws3 = await raw('allocate_nodes', { game: 'poe2', nodes: [NOTABLE], weaponSet: 3 });
    assert(ws3.isError && /weaponSet 3 is unavailable/.test(ws3.content?.[0]?.text ?? ''), 'locked weapon set 3 refused by the engine');
    const ws4 = await raw('allocate_nodes', { game: 'poe2', nodes: [NOTABLE], weaponSet: 4 });
    assert(ws4.isError && /invalid|schema/i.test(ws4.content?.[0]?.text ?? ''), 'weaponSet 4 refused by the schema');
    const xml = await raw('export_build', { game: 'poe2', format: 'xml' });
    assert(!xml.isError && xml.content?.[0]?.text, 'PoB export over MCP');
    if (/<ItemSet [^>]*weaponSet="/.test(xml.content[0].text)) {
      await call('set_config', { options: { customMods: 'Gain an additional Weapon Set' } });
      assert((await call('get_passive_tree')).summary.weaponSets.set3Points === 0, 'additional set modifier unlocks set 3');
      const third = await call('allocate_nodes', { nodes: [NOTABLE], weaponSet: 3 });
      assert(third.points.weaponSets.set3Points === 2 && third.added.every((n: any) => n.weaponSet === 3), 'set 3 allocation over MCP');
      await call('undo_last_change');
      const variant = { allocate: [NOTABLE], weaponSet: 3 };
      const probe = await call('evaluate_changes', { variants: [variant], stats: ['Life'] });
      assert(!probe.results[0].error, 'set 3 evaluated over MCP');
      const applied = await call('apply_changes', { variant });
      assert(applied.added.some((n: any) => n.id === NOTABLE && n.weaponSet === 3), 'set 3 applied over MCP');
    }
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

// Guard the copy boundary without exhausting memory if it regresses. In PoB 0.25
// traversing a ModList proxy during a deep copy writes back to the source node.
function testAttributeCopy(): void {
  execFileSync(env.paths.luajitPath, ['-'], { cwd: path.dirname(env.paths.bridgeLua), input: `
    local overlay = dofile("poe2/overlay.lua")
    dofile = function() return function() end end -- isolate the overlay from other adapters
    local compat = {}
    overlay({gameCompat = compat, dir = "", basics = {}, statKeys = {}})
    local node = {isAttribute = true, options = {{dn = "Dexterity"}}, modList = {}}
    function copyTableSafe(src, shallow, preserveMeta)
      assert(src == node and shallow and preserveMeta, "attribute overrides must not traverse ModList")
      return {modList = src.modList}
    end
    local tree = {nodes = {[1] = node}, ProcessStats = function(_, n) n.modList = {} end}
    local spec = {tree = tree, ReplaceNode = function(_, n, option) n.dn = option.dn end}
    local copy = compat.overrideFromName(spec, 1, "Dexterity")
    assert(copy.dn == "Dexterity" and node.dn == nil and copy.modList ~= node.modList)
  ` });
}

/** Runs a test on an engine of its own: the crash replay checks kill the engine, and three strikes open a bridge's breaker. */
function onOwnBridge(test: (bridge: LuaBridge) => Promise<void>): () => Promise<void> {
  return async () => {
    const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  };
}

async function main(): Promise<void> {
  testAttributeCopy();
  // wholeOutputBridge sets LUA_INIT in this process while its engine starts,
  // so that engine is up before any other one starts.
  const wholeOutput = await wholeOutputBridge(env.paths, 'poe2');
  // Every test has its own engine, so they run in three lanes of similar length
  // (SLOTS in scripts/run-tests.mjs); log lines of different lanes interleave.
  const lanes: Array<Array<() => Promise<void>>> = [
    [() => test3bTreeCopy(wholeOutput), ...[test2Attributes, test6bWeaponKeystone].map(onOwnBridge)],
    [test5Searches, test1WeaponSets, test6PoE1Only].map(onOwnBridge),
    [...[test3cSearchCap, test3ProbeParity, testThirdSet, test4ClassesAndCosts].map(onOwnBridge), test7Mcp],
  ];
  const outcomes = await Promise.allSettled(lanes.map(async (lane) => {
    for (const test of lane) await test();
  }));
  const failures = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
  for (const f of failures.slice(1)) console.error('FAILED (another lane):', f.reason instanceof Error ? f.reason.stack ?? f.reason.message : f.reason);
  if (failures.length > 0) throw failures[0].reason;
  log('All PoE2 tree tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
