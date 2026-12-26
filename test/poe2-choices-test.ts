// Path of Exile 2 choice nodes on Path of Building Community (PoE2)
// (POB2_PATH; skipped without it, failed with REQUIRE_POB=1), latest tree.
//
//   1. Options by name, label or position, the default one, refusals,
//      switching, undo and crash replay; options sharing one name.
//   2. Nodes that exist only with one option (dropped by a switch, refused
//      without it), Weapon Masteries (weapon sets only) and campaign rewards
//      (main tree only): probe parity, reload, undo and crash replay.
import { BuildSession } from '../src/build-session.js';
import { LuaBridge } from '../src/lua-bridge.js';
import {
  assert, log, state, assertSameState, weaponSets, expectUserError, undoAndReplay, assertParity,
} from './_poe2-tree-state.js';
import { pobSourceHas, setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');

/** Assassin: Into the Shadows, two options that each grant a skill. */
const SHADOWS = 11312;
/** Master at Arms: Lessons in War (a choice), a node of each of two options, and a Weapon Mastery (weapon sets only). */
const LESSONS = 635;
const MUTEWIND_NODE = 38214;
const REDBLADE_NODE = 15479;
const WEAPON_MASTERY = 32805;
/** Infiltrator: a choice node whose options all have one name. */
const SAME_NAMES = 15622;
/** A campaign reward node. */
const REWARD = 14354;

/** Choosing, switching and naming options (any PoB with choice nodes). */
async function test1Options(bridge: LuaBridge): Promise<void> {
  log('Test 1: choice node options');
  const session = new BuildSession(bridge);
  await session.newBuild({ className: 'Shadow', ascendancy: 'Assassin', level: 90 });
  await session.loadBuild(await session.exportXML());
  const base = await state(session, bridge);
  // get_passive_tree `nodes`: the options with their stats, and on an allocated node the one chosen.
  const looked = async (ref: string | number) => (await session.getPassiveTree(undefined, [ref])).nodeLookup![0].nodes;
  const [free] = await looked('Into the Shadows');
  const options = free.options as Array<{ name: string; stats: string[] }>;
  assert(free.id === SHADOWS && !free.allocated && free.choice === undefined && free.ascendancyName === 'Assassin', `unallocated: ${JSON.stringify(free)}`);
  assert(options.map((o) => o.name).join() === 'Veil of Night,Elusive Shade' && options.every((o) => o.stats.length > 0 && !free.stats.includes(o.stats[0])), `options: ${JSON.stringify(free)}`);
  assertSameState('after the lookup', await state(session, bridge), base);
  await expectUserError('unknown option', () => session.allocateNodes([SHADOWS], [], { attributes: [{ node: SHADOWS, attribute: 'Whitefang' }] }),
    /has no single option "Whitefang"; its options are "Veil of Night", "Elusive Shade"/);
  assertSameState('after the refusal', await state(session, bridge), base);
  const pick = () => session.allocateNodes([SHADOWS], [], { attributes: [{ node: SHADOWS, attribute: 'Elusive Shade' }] });
  assert((await pick()).added.find((n) => n.id === SHADOWS)?.choice === 'Elusive Shade', 'the option chosen');
  const chosen = await state(session, bridge);
  const [taken] = await looked(SHADOWS);
  assert(taken.allocated && taken.choice === 'Elusive Shade' && taken.stats.includes(options[1].stats[0]) && !taken.stats.includes(options[0].stats[0])
    && JSON.stringify(taken.options) === JSON.stringify(options), `allocated: ${JSON.stringify(taken)}`);
  assert((await looked('Into the Shadows')).some((n) => n.id === SHADOWS), "found by the tree's name with an option chosen");
  const fresh = await undoAndReplay(bridge, session, 'allocated with an option', base, chosen, pick);
  // Without a choice PoB takes the first option; switching is one undoable step.
  assert((await session.allocateNodes([SHADOWS])).added.find((n) => n.id === SHADOWS)?.choice === 'Veil of Night', 'the first option by default');
  const first = await state(session, bridge);
  const switched = await session.setAttributeNodes([{ node: SHADOWS, attribute: 'Elusive Shade' }]);
  assert(!switched.unchanged && switched.removed === undefined, `switched: ${JSON.stringify(switched)}`);
  await session.undoLastChange();
  assertSameState('undo the switch', await state(session, bridge), first);
  await session.undoLastChange();
  assertSameState('undo the allocation', await state(session, bridge), fresh);

  // Options sharing one name are told apart by their stats.
  await session.newBuild({ className: 'Shadow', ascendancy: 'Infiltrator', level: 90 });
  const labels: string[] = [];
  await expectUserError('a name several options share', () => session.allocateNodes([SAME_NAMES], [], { attributes: [{ node: SAME_NAMES, attribute: "Target: Cadigan's Forge" }] }),
    /has no single option/);
  for (const attribute of [1, 2]) {
    const r = await session.allocateNodes([SAME_NAMES], [], { attributes: [{ node: SAME_NAMES, attribute }] });
    labels.push(r.added.find((n) => n.id === SAME_NAMES)?.choice ?? '');
    await session.undoLastChange();
  }
  assert(labels[0] !== labels[1] && labels.every((l) => /^Target: Cadigan's Forge: ./.test(l)), `labels: ${JSON.stringify(labels)}`);
  const byLabel = await session.allocateNodes([SAME_NAMES], [], { attributes: [{ node: SAME_NAMES, attribute: labels[1] }] });
  assert(byLabel.added.find((n) => n.id === SAME_NAMES)?.choice === labels[1], 'chosen by its label');
  log('  ok');
}

/** An option's own nodes, and nodes allocated in a weapon set only (0.27). */
async function test2OptionNodes(bridge: LuaBridge): Promise<void> {
  if (!pobSourceHas(env, 'Classes/PassiveSpec.lua', 'variantRequirement')) {
    log('Test 2: not on this Path of Building (no nodes that belong to one option)');
    return;
  }
  log('Test 2: nodes of one option, Weapon Masteries, campaign rewards');
  const session = new BuildSession(bridge);
  await session.newBuild({ className: 'Duelist', ascendancy: 'Master at Arms', level: 90 });
  await session.loadBuild(await session.exportXML());
  let base = await state(session, bridge);

  // Refusals change nothing.
  await expectUserError('node of an option not chosen', () => session.allocateNodes([MUTEWIND_NODE]), /exists only while "Mutewind" is chosen on node .*Lessons in War.*allocate that node first/);
  await expectUserError('weapon mastery on the main tree', () => session.allocateNodes([WEAPON_MASTERY]), /can only be allocated in a weapon set: pass weaponSet/);
  await expectUserError('campaign reward in a weapon set', () => session.allocateNodes([REWARD], [], { weaponSet: 1 }), /is a campaign reward, which applies to every weapon set/);
  assertSameState('after the refusals', await state(session, bridge), base);

  // A campaign reward hangs on no other node: the tree still counts as connected.
  await session.allocateNodes([REWARD]);
  const connection = await session.isTreeConnected();
  assert(connection.connected, `with a reward allocated: ${JSON.stringify(connection)}`);
  const preview = await session.simulatePassiveChange([LESSONS]);
  assert(preview.valid && preview.validationErrors.length === 0, `errors: ${JSON.stringify(preview.validationErrors)}`);
  await session.undoLastChange();
  assertSameState('undo the reward', await state(session, bridge), base);

  // Allocated with an option (which grants a skill), and a node only that option has.
  const pick = { attributes: [{ node: LESSONS, attribute: 'Mutewind' }] };
  await assertParity(session, bridge, base, 'choice node', { allocate: [LESSONS], ...pick }, true);
  const res = await session.allocateNodes([LESSONS], [], pick);
  assert(res.added.find((n) => n.id === LESSONS)?.choice === 'Mutewind', `added: ${JSON.stringify(res.added)}`);
  await expectUserError('node of another option', () => session.allocateNodes([REDBLADE_NODE]), /exists only while "Redblade" is chosen .*switch it with set_attribute_nodes/);
  await session.allocateNodes([MUTEWIND_NODE]);
  await session.loadBuild(await session.exportXML());
  base = await state(session, bridge);
  const listed = (await session.getPassiveTree()).allocatedNodes;
  assert(listed.find((n) => n.id === LESSONS)?.choice === 'Mutewind' && listed.some((n) => n.id === MUTEWIND_NODE), 'choice and its node survive a reload');

  // Switching drops the old option's node; undo and a crash replay are exact.
  const change = () => session.setAttributeNodes([{ node: LESSONS, attribute: 'Redblade' }]);
  await assertParity(session, bridge, base, 'switched choice', { attributes: [{ node: LESSONS, attribute: 'Redblade' }] }, true);
  const switched = await change();
  assert(switched.removed?.some((n) => n.id === MUTEWIND_NODE), `removed: ${JSON.stringify(switched)}`);
  const committed = await state(session, bridge);
  assert(!committed.spec.nodeIds.includes(MUTEWIND_NODE), 'the old option\'s node is gone');
  base = await undoAndReplay(bridge, session, 'switched choice', base, committed, change);
  assert((await session.setAttributeNodes([{ node: LESSONS, attribute: 'Mutewind' }])).unchanged, 'the same option is no change');

  // A weapon-set-only node.
  await assertParity(session, bridge, base, 'weapon mastery', { allocate: [WEAPON_MASTERY], weaponSet: 1 });
  const mastery = () => session.allocateNodes([WEAPON_MASTERY], [], { weaponSet: 1 });
  await mastery();
  const mastered = await state(session, bridge);
  assert(weaponSets(mastered.spec)[WEAPON_MASTERY] === 1, 'the Weapon Mastery is in weapon set 1');
  await undoAndReplay(bridge, session, 'weapon mastery', base, mastered, mastery);
  log('  ok');
}
async function main(): Promise<void> {
  // A bridge per test: the crash replay checks kill the engine, and three strikes open a bridge's breaker.
  for (const test of [test1Options, test2OptionNodes]) {
    const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  }
  log('All PoE2 choice node tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
