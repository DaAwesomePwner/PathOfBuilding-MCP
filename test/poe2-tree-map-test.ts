// preview_passive_tree on Path of Exile 2 (lua/tree-map.lua on Path of Building Community (PoE2),
// POB2_PATH): Release.xml (tree 1_0, a Shadow Assassin without passives, given a small trunk
// here) and Core.xml (tree 0_5, a Deadeye with passives in both weapon sets and three attribute nodes).
//
// On a session of its own (undo depth, crash journal and committed fingerprint are visible there), for both:
//   1. The graph: weapon sets and attributes of the allocated nodes, positions, links, clusters per weapon set.
//   2. A link is no permission: pathCost is what PoB's paths cost (main tree: as the probe's candidates;
//      weapon set 1 / 2: as nodes allocated there turn out), never through the other set; keystones, jewel sockets and ascendancy
//      nodes next to the tree are refused there, by the graph and by a preview.
//   3. Previews: routes stay in their weapon set, promotion to the main tree, attribute and choice nodes,
//      refusals, a locked weapon set 3 (an error of the call, not a refused proposal), masteries.
//   After every preview the export is byte-identical and nothing was pushed to undo or journaled.
//   A rejected preview compares the build with the one before too: the refusal is reported as it is on
//   an unchanged build only, an inexact restore is an internal error naming reset_build.
// Over MCP:
//   4. Release: a weapon-set split in several steps with alternative finishers; Core: promotions,
//      attributes, removals. Every `applySteps`, run word for word, gives exactly the previewed tree,
//      weapon sets and points; undo gives the build back.
//      Sockets an item grants (Voices) come and go with the socket it is in, as the calls recalculate.
//   5. The interactive map: proposal tabs, weapon-set budgets, details per proposal and view.
//   6. With Path of Exile 1 active, the calls of a PoE2 preview still run on PoE2.
import { deepStrictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession } from '../src/build-session.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { resolvePaths, type ResolvedPaths } from '../src/paths.js';
import type { TreeMapGraphResponse, TreeMapNode, TreeMapProposalPreview } from '../src/tree-map-types.js';
import { previewPassiveTree, type PreviewPassiveTreeArgs, type TreeMapStep } from '../src/tree-map.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv, skipOrFail } from './_skip.js';
import { openPage } from './tree-map-html-test.js';
import {
  allocated, assert, assertSavedMap, assertStepsGivePreview, checkProposal, checkRefused, exported, log, previewer, startServer,
  type Previewer, type PreviewReply, type Server,
} from './tree-map-test.js';

const env = setupTestEnv('poe2');
const testDir = path.dirname(fileURLToPath(import.meta.url));
const coreXml = readFileSync(env.fixturePath, 'utf8');
const releaseXml = readFileSync(path.join(testDir, 'fixtures', 'poe2', 'Release.xml'), 'utf8');

const short = (value: unknown): string => String(JSON.stringify(value)).slice(0, 600);

// Release.xml: two branches from the class start, to Shadewalk (48198) and to Nimble Hands (49220), each node next to the one before.
const SHADEWALK = 48198;
const NIMBLE = 49220;
const BEFORE_NIMBLE = 44223;
const TRUNK = [52980, 18970, 17366, 29361, SHADEWALK, 10364, 42857, 20024, BEFORE_NIMBLE, NIMBLE];
/** Next to Nimble Hands: one for its weapon set, one that a main-tree finisher takes. */
const SKILL_SPEED = 14725;
const ATTACK_DAMAGE = 36778;
/** Next to Shadewalk: two small passives and an attribute node. */
const NEXT_TO_SHADEWALK = [26931, 65437];
const ATTRIBUTE = 13411;
/** Assassin: a choice between two options that each grant a skill. */
const SHADOWS = 11312;

/** A jewel socket, and the two detached sockets Voices grants while it is in an allocated one. */
const VOICES_SOCKET = 60735;
const BEFORE_VOICES = 33838;
const GRANTED = [26178, 62152];
const VOICES = 'Rarity: UNIQUE\nVoices\nSapphire\nLimited to: 1\nImplicits: 0\nAllocates 2 Sinister Jewel sockets\nCorrupted';

// Core.xml.
const CORE_SET1 = [20831, 29843];
const CORE_SET2 = [37408, 60738];
/** Unallocated, next to the notable of weapon set 1 / 2. */
const NEXT_TO_SET1 = 48585;
const NEXT_TO_SET2 = 31855;
/** The main-tree notable weapon set 1 hangs on. */
const BLUR = 35987;
const DEXTERITY = 6772;
const CORE_ATTRIBUTE = 1140;

/** Weapon-set 2 takes over Nimble Hands and the node before it, weapon set 1 grows from Shadewalk. */
const SPLIT: TreeMapStep[] = [
  { deallocate: [BEFORE_NIMBLE] },
  { allocate: [BEFORE_NIMBLE, NIMBLE, SKILL_SPEED], weaponSet: 2 },
  { allocate: NEXT_TO_SHADEWALK, weaponSet: 1 },
];

const byId = (g: TreeMapGraphResponse, id: number): TreeMapNode => {
  const n = g.nodes.find((x) => x.id === id);
  assert(n, `node ${id} is not in the graph`);
  return n;
};
const neighbours = (g: TreeMapGraphResponse, id: number): TreeMapNode[] => g.edges.filter((e) => e.includes(id)).map(([a, b]) => byId(g, a === id ? b : a));
const sortedIds = (list: Array<{ id: number }>): number[] => list.map((n) => n.id).sort((a, b) => a - b);

interface Side {
  name: 'Release' | 'Core';
  session: BuildSession;
  bridge: LuaBridge;
  p: Previewer;
  /** Nodes per weapon set, an unallocated neighbour of each. */
  sets: Record<1 | 2, { nodes: number[]; next: number }>;
}

// ---------------------------------------------------------------------------
// On a session of its own
// ---------------------------------------------------------------------------

async function test1Graph({ name, session, p, sets }: Side): Promise<void> {
  log(`${name} 1. The graph`);
  const tree = await session.getPassiveTree();
  const { graph } = await p.preview({ hops: 0, maxNodes: 400 }, 'hops 0');
  assert(graph.treeVersion === (name === 'Release' ? '1_0' : '0_5') && graph.className === (name === 'Release' ? 'Shadow' : 'Ranger') && graph.ascendancy === (name === 'Release' ? 'Assassin' : 'Deadeye'),
    `${graph.treeVersion} ${graph.className} ${graph.ascendancy}`);
  // The same nodes, weapon sets and attributes as get_passive_tree's.
  deepStrictEqual(graph.nodes.map((n) => [n.id, n.weaponSet ?? 0, n.attribute ?? null]),
    tree.allocatedNodes.map((n) => [n.id, n.weaponSet ?? 0, n.attribute ?? null] as const).sort((a, b) => a[0] - b[0]).map((x) => [...x]), 'the allocated tree');
  const { summary } = tree;
  deepStrictEqual(graph.points, {
    used: summary.totalPoints, max: summary.maxNormalPoints, remaining: summary.maxNormalPoints - summary.totalPoints,
    ascendancyUsed: summary.ascendancyPoints, ascendancyMax: summary.maxAscendancyPoints,
    weaponSets: { set1: summary.weaponSets!.set1Points, set2: summary.weaponSets!.set2Points, max: summary.weaponSets!.maxPoints },
  }, 'points as get_passive_tree counts them');
  assert(new Set(graph.nodes.map((n) => `${n.x},${n.y}`)).size === graph.nodes.length, 'two nodes at one place');

  // The trunk and each weapon set have clusters of their own.
  for (const set of [0, 1, 2] as const) {
    const inClusters = graph.clusters.filter((c) => c.weaponSet === set).flatMap((c) => c.nodes).sort((a, b) => a - b);
    const mine = graph.nodes.filter((n) => !/ClassStart/.test(n.type) && (n.weaponSet ?? 0) === set).map((n) => n.id);
    deepStrictEqual(inClusters, mine, `clusters of weapon set ${set}`);
    if (set > 0) deepStrictEqual(mine, [...sets[set as 1 | 2].nodes].sort((a, b) => a - b), `nodes of weapon set ${set}`);
  }
  assert(graph.nodes.some((n) => n.weaponSet === undefined && n.type === 'Notable'), 'the shared trunk has no weapon set');
  // A weapon set's first node is linked to the trunk it grows from.
  const { graph: around } = await p.preview({ hops: 1, maxNodes: 400 }, 'hops 1');
  for (const set of [1, 2] as const) {
    assert(sets[set].nodes.some((id) => neighbours(around, id).some((n) => n.allocated && n.weaponSet === undefined)), `weapon set ${set} is linked to the trunk`);
  }
  log(`  ok (${graph.nodes.length} allocated: ${short(graph.points.weaponSets)})`);
}

async function test2Perspective({ name, session, bridge, p, sets }: Side): Promise<void> {
  log(`${name} 2. A link is no permission`);
  // The main tree: as the probe's own list of what can be allocated.
  const { nodes: reach } = await bridge.send<{ nodes: Array<{ id: number; type: string; nodes: number[]; points: number }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 40 });
  const costs = new Map(reach.map((n) => [n.id, n.points]));
  const { graph: main } = await p.preview({ hops: 3, maxNodes: 400 }, 'the main tree');
  let compared = 0;
  for (const n of main.nodes.filter((x) => !x.allocated && costs.has(x.id))) {
    assert(n.reachable && n.legalRefusal === undefined && n.pathCost === costs.get(n.id), `main tree: ${n.id} costs ${n.pathCost}, the probe says ${costs.get(n.id)}`);
    compared++;
  }
  assert(main.perspectiveWeaponSet === undefined && compared > 30, `only ${compared} costs compared`);

  // A weapon set: as allocating a sample of its nodes there turns out. (The probe's list for a set takes seconds.)
  let allocations = 0;
  for (const weaponSet of [1, 2] as const) {
    const what = `weapon set ${weaponSet}`;
    const { graph } = await p.preview({ weaponSet, hops: 3, maxNodes: 400 }, what);
    assert(graph.perspectiveWeaponSet === weaponSet, `${what}: ${graph.perspectiveWeaponSet}`);
    const open = graph.nodes.filter((n) => !n.allocated);
    const ascendancy = open.filter((n) => n.ascendancyName);
    assert(ascendancy.length > 0 && ascendancy.every((n) => /cannot go in weapon set/.test(n.legalRefusal ?? '')), `${what}: ascendancy nodes ${short(ascendancy.map((n) => n.legalRefusal))}`);
    const free = open.filter((n) => !n.legalRefusal);
    const sample = free.filter((_, i) => i % Math.ceil(free.length / 11) === 0);
    for (const nodes of [sample.slice(0, 6), [...sample.slice(6), ascendancy[0]]]) {
      const { proposals } = await p.preview({ proposals: nodes.map((n) => ({ label: `${n.id}`, steps: [{ allocate: [n.id], weaponSet }] })) }, `${what}, allocated`);
      for (const [i, n] of nodes.entries()) {
        if (n.legalRefusal) checkRefused(proposals![i], 1, /cannot go in weapon set/, `${what}: ${n.id}`);
        else assert(proposals![i].valid && proposals![i].points.spent === n.pathCost, `${what}: ${n.id} should cost ${n.pathCost}: ${short(proposals![i].points)} ${short(proposals![i].refusals)}`);
        allocations++;
      }
    }
  }

  // Next to one weapon set's node: one point for that set, a way round for the other, which never uses it.
  for (const [mine, other] of [[1, 2], [2, 1]] as const) {
    const { nodes, next } = sets[mine];
    const inMine = (await p.preview({ weaponSet: mine, focus: [next], hops: 1 }, 'own set')).graph;
    const inOther = (await p.preview({ weaponSet: other, focus: [next], hops: 1 }, 'other set')).graph;
    assert(neighbours(inOther, next).some((n) => n.allocated && n.weaponSet === mine), `${next} is linked to weapon set ${mine}`);
    assert(byId(inMine, next).pathCost === 1, `${next} from weapon set ${mine}: ${short(byId(inMine, next))}`);
    const cost = byId(inOther, next).pathCost!;
    assert(cost > 1, `${next}, linked to weapon set ${mine} only, costs weapon set ${other} ${cost}`);
    const route = await p.one({ allocate: [next], weaponSet: other }, `${next} in weapon set ${other}`);
    assert(route.points.spent === cost && route.added.every((n) => n.weaponSet === other) && route.weaponSetChanged.length === 0, `the way round: ${short(route.added)}`);
    assert(route.routes.every((r) => r.weaponSet === other && r.path.every((s) => !nodes.includes(s.id))), `weapon set ${other} goes through weapon set ${mine}: ${short(route.routes)}`);
  }

  // A keystone and a jewel socket next to the tree: one point on the main tree, refused in a weapon set.
  for (const type of ['Keystone', 'Socket']) {
    const target = reach.filter((n) => n.type === type).sort((a, b) => a.points - b.points || a.id - b.id)[0];
    assert(target?.nodes.length > 1, `a ${type} away from the tree: ${short(target)}`);
    await session.allocateNodes(target.nodes.filter((id) => id !== target.id));
    const trunk = byId((await p.preview({ focus: [target.id], hops: 1 }, type)).graph, target.id);
    assert(trunk.reachable && trunk.pathCost === 1 && trunk.legalRefusal === undefined, `${type} on the main tree: ${short(trunk)}`);
    for (const weaponSet of [1, 2] as const) {
      const { graph } = await p.preview({ focus: [target.id], hops: 1, weaponSet }, `${type}, weapon set ${weaponSet}`);
      const why = new RegExp(`cannot go in weapon set ${weaponSet}: .*keystones, jewel sockets and ascendancy nodes on the main tree only`);
      assert(neighbours(graph, target.id).some((n) => n.allocated && n.weaponSet === undefined), `${type} is linked to the trunk`);
      assert(why.test(byId(graph, target.id).legalRefusal ?? ''), `${type} in weapon set ${weaponSet}: ${short(byId(graph, target.id))}`);
      checkRefused(await p.one({ allocate: [target.id], weaponSet }, `${type} in weapon set ${weaponSet}`), 1, why, `${type} in weapon set ${weaponSet}`);
    }
    assert((await p.one({ allocate: [target.id] }, `${type} on the main tree`)).points.net === 1, `${type}: one point`);
    await session.undoLastChange();
  }
  log(`  ok (${compared} costs as the probe's, ${allocations} as allocated)`);
}

async function test3Previews({ name, p, sets }: Side): Promise<void> {
  log(`${name} 3. Previews and refusals`);
  // A main-tree node behind weapon set 2: PoB moves that branch to the main tree.
  const promoted = await p.one({ allocate: [sets[2].next] }, 'promotion');
  const moved = promoted.weaponSetChanged;
  assert(moved.length >= 2 && moved.every((c) => c.from === 2 && c.to === 0 && sets[2].nodes.includes(c.id)), `promotion: ${short(moved)}`);
  assert(promoted.routes[0].promotedFromWeaponSet && promoted.added.length === 1 && promoted.added[0].weaponSet === undefined, `promotion: ${short(promoted.routes)}`);
  const { before, after } = promoted.points;
  assert(after.weaponSets!.set2 === before.weaponSets!.set2 - moved.length && after.weaponSets!.set1 === before.weaponSets!.set1, `weapon-set points: ${short([before.weaponSets, after.weaponSets])}`);
  assert(promoted.points.spent === 1 && promoted.points.net > 1 && promoted.caveats.some((c) => c.includes('is not spent minus refunded')), `what a promotion costs: ${short(promoted.points)}`);

  if (name === 'Core') {
    const attribute = await p.one({ allocate: [CORE_ATTRIBUTE], attribute: 'dex', attributes: [{ node: DEXTERITY, attribute: 'int' }] }, 'attributes');
    assert(attribute.added.find((n) => n.id === CORE_ATTRIBUTE)?.attribute === 'dex', `attribute: ${short(attribute.added)}`);
    deepStrictEqual(attribute.attributeChanged, [{ from: 'dex', id: DEXTERITY, name: 'Attribute', to: 'int' }], 'a switched attribute');
    const own = await p.one({ allocate: [CORE_ATTRIBUTE], attribute: 'dex', attributes: [{ node: CORE_ATTRIBUTE, attribute: 'int' }] }, '`attributes` before `attribute`');
    assert(own.added.find((n) => n.id === CORE_ATTRIBUTE)?.attribute === 'int', `attribute: ${short(own.added)}`);
    const cut = await p.one({ deallocate: [BLUR] }, 'the trunk under a weapon set');
    deepStrictEqual(cut.removed.map((n) => [n.id, n.reason, n.weaponSet ?? 0]).sort(),
      [[BLUR, 'requested', 0], ...CORE_SET1.map((id) => [id, 'weaponSetDisconnected', 1])].sort(), 'what hangs on the trunk');
    // An apply_changes variant would refuse it: no such allocated node, or none to switch.
    checkRefused(await p.one({ attributes: [{ node: CORE_ATTRIBUTE, attribute: 'dex' }] }, 'an unallocated attribute node'), 1, /1140/, 'an unallocated attribute node');
  } else {
    const names = ['Veil of Night', 'Elusive Shade'];
    for (const option of names) {
      const choice = await p.one({ allocate: [SHADOWS], attributes: [{ node: SHADOWS, attribute: option }] }, `choice ${option}`);
      assert(choice.added.find((n) => n.id === SHADOWS)?.choice === option && choice.points.ascendancySpent === 2 && choice.points.net === 0, `choice: ${short(choice.added)}`);
    }
    checkRefused(await p.one({ allocate: [SHADOWS], attributes: [{ node: SHADOWS, attribute: 'Whitefang' }] }, 'no such option'), 1, /has no single option "Whitefang"/, 'no such option');
  }

  // Weapon set 3 is locked: the call fails, whatever else it asks for. Masteries are the other game's.
  const locked = /weaponSet 3 is unavailable on this build/;
  await p.refused({ weaponSet: 3 }, locked, 'the graph from weapon set 3');
  await p.refused({ allocate: [sets[1].next], weaponSet: 3 }, locked, 'weapon set 3');
  await p.refused({ proposals: [{ label: 'Fine', steps: [{ allocate: [sets[1].next], weaponSet: 1 }] }, { label: 'Third', steps: [{ deallocate: [sets[1].nodes[0]] }, { allocate: [sets[1].next], weaponSet: 3 }] }] },
    /^Proposal "Third": weaponSet 3 is unavailable/, 'weapon set 3 in a later step');
  await p.refused({ masteries: [] }, /masteries are PoE1 only/, 'masteries');
  await p.refused({ proposals: [{ label: 'M', steps: [{ masteries: [{ node: 1, effect: 2 }] }] }] }, /^Proposal "M", step 1: masteries are PoE1 only/, 'masteries in a step');
  log('  ok');
}

async function onSession(name: Side['name']): Promise<void> {
  const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
  try {
    const session = new BuildSession(bridge);
    await session.loadBuild(name === 'Core' ? coreXml : releaseXml);
    if (name === 'Release') {
      // The trunk with both weapon sets, as SPLIT leaves them.
      await session.allocateNodes(TRUNK);
      await session.deallocateNodes([BEFORE_NIMBLE]);
      await session.allocateNodes([BEFORE_NIMBLE, NIMBLE, SKILL_SPEED], [], { weaponSet: 2 });
      await session.allocateNodes(NEXT_TO_SHADEWALK, [], { weaponSet: 1 });
    } else await session.setConfigWithUndo({ enemyIsBoss: 'Pinnacle' }); // an undo entry the previews must leave alone
    const side: Side = {
      name, session, bridge, p: previewer(session, bridge, 'poe2'),
      sets: name === 'Core'
        ? { 1: { nodes: CORE_SET1, next: NEXT_TO_SET1 }, 2: { nodes: CORE_SET2, next: NEXT_TO_SET2 } }
        : { 1: { nodes: NEXT_TO_SHADEWALK, next: 0 }, 2: { nodes: [BEFORE_NIMBLE, NIMBLE, SKILL_SPEED], next: ATTACK_DAMAGE } },
    };
    if (name === 'Release') {
      // An unallocated node only weapon set 1's nodes are next to.
      const { graph } = await side.p.preview({ hops: 1, maxNodes: 400 }, 'next to weapon set 1');
      const next = graph.nodes.find((n) => !n.allocated && neighbours(graph, n.id).filter((m) => m.allocated).length > 0
        && neighbours(graph, n.id).every((m) => !m.allocated || m.weaponSet === 1));
      assert(next, 'an unallocated node next to weapon set 1 only');
      side.sets[1].next = next.id;
    }
    await test1Graph(side);
    await test2Perspective(side);
    await test3Previews(side);
  } finally {
    await bridge.shutdown();
  }
}

/** A call rejected once its first step changed the tree: the build is restored, and compared, before the refusal is reported. */
async function rejectedPreviews(): Promise<void> {
  log('Release: a rejected preview checks the restored build');
  const args: PreviewPassiveTreeArgs = { proposals: [{ label: 'P', steps: [{ deallocate: [NIMBLE] }, { allocate: [SKILL_SPEED], weaponSet: 3 }] }] };
  const locked = /^weaponSet 3 is unavailable on this build/;
  const open = async (testFaults?: string): Promise<{ bridge: LuaBridge; session: BuildSession; p: Previewer }> => {
    const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2', testFaults });
    const session = new BuildSession(bridge);
    await session.loadBuild(releaseXml);
    await session.allocateNodes(TRUNK);
    return { bridge, session, p: previewer(session, bridge, 'poe2') };
  };
  type Send = (command: object) => Promise<unknown>;
  const failure = async (session: BuildSession): Promise<Error> => {
    try { await previewPassiveTree(session, args, 'poe2'); } catch (e) { return e as Error; }
    throw new Error('a locked weapon set was accepted');
  };

  const { bridge, session, p } = await open();
  try {
    const send = bridge.send.bind(bridge) as Send;
    /** Runs `fn` with every command going through `hook`. */
    const hooked = async <T>(hook: (command: { cmd: string }) => Promise<unknown>, fn: () => Promise<T>): Promise<T> => {
      (bridge as unknown as { send: Send }).send = (c) => hook(c as { cmd: string });
      try { return await fn(); } finally { delete (bridge as unknown as { send?: Send }).send; }
    };
    /** `spoil` runs once the bridge has refused the proposal and put its tree back. */
    const spoiled = (spoil: () => Promise<unknown>) => async (c: { cmd: string }): Promise<unknown> => {
      try { return await send(c); } catch (e) {
        if (c.cmd === 'previewTreeProposal') await spoil();
        throw e;
      }
    };

    // Unchanged: the refusal itself, after a last look at the build.
    const commands: string[] = [];
    await p.refused(args, locked, 'weapon set 3 after a change');
    const plain = await hooked((c) => { commands.push('fingerprint' in c ? 'fingerprint' : c.cmd); return send(c); }, () => failure(session));
    assert(plain instanceof UserError && locked.test(plain.message), `the refusal: ${plain}`);
    assert(commands.at(-1) === 'fingerprint' && commands.lastIndexOf('restoreSkills') > commands.indexOf('previewTreeProposal'), `restored, then compared: ${commands}`);

    // Changed in a way the tree and skills restore does not cover: the refusal must not hide it.
    const inexact = await hooked(spoiled(() => send({ cmd: 'setConfig', options: { enemyIsBoss: 'None' } })), () => failure(session));
    assert(!(inexact instanceof UserError) && /weaponSet 3 is unavailable.*was not exact \(.*call reset_build/s.test(inexact.message), `an inexact restore: ${inexact}`);
    assert(inexact.cause instanceof UserError && locked.test(inexact.cause.message), `its cause: ${String(inexact.cause)}`);
    await session.resetBuild();
    await session.allocateNodes(TRUNK);
    await p.refused(args, locked, 'weapon set 3 after reset_build');
  } finally {
    await bridge.shutdown();
  }

  // The bridge's own rollback leaves a node out: no refusal either, and the session's restore puts it back.
  const faulty = await open('treeRollbackInexact');
  try {
    const xml = await faulty.session.exportXML();
    const rollback = await failure(faulty.session);
    assert(!(rollback instanceof UserError) && /weaponSet 3 is unavailable.*rolling the passive tree back also failed: the tree is not as before/s.test(rollback.message), `an inexact rollback: ${rollback}`);
    assert(await faulty.session.exportXML() === xml, 'the build after an inexact rollback');
  } finally {
    await faulty.bridge.shutdown();
  }
  log('  ok');
}

// ---------------------------------------------------------------------------
// Over MCP
// ---------------------------------------------------------------------------

async function previewed(server: Server, args: object): Promise<TreeMapProposalPreview[]> {
  const { proposals, game } = await server.call('preview_passive_tree', { game: 'poe2', ...args }) as PreviewReply;
  assert(proposals && game === 'poe2', `proposals on PoE2: ${game}`);
  return proposals;
}

async function test4Parity(server: Server): Promise<void> {
  log('4. Over MCP: exact calls');
  await server.call('load_build', { source: releaseXml });
  await server.call('allocate_nodes', { nodes: TRUNK });
  await server.call('undo_last_change'); // the trunk's own undo entry works, and is then the only one
  await server.call('allocate_nodes', { nodes: TRUNK });
  const xml = await exported(server, 'poe2');

  const proposals = await previewed(server, {
    proposals: [
      { label: 'Intelligence', steps: [...SPLIT, { allocate: [ATTRIBUTE], attribute: 'int' }] },
      { label: 'Attack Damage', steps: [...SPLIT, { allocate: [ATTACK_DAMAGE] }] },
      { label: 'Split only', steps: SPLIT },
      { label: 'Keystone in a set', steps: [...SPLIT, { allocate: [52], weaponSet: 1 }] },
    ],
  });
  const [int, attack, split, refused] = proposals;
  for (const p of [int, attack, split]) checkProposal(p, p.label);

  // The split: two trunk nodes move to weapon set 2, which grows by one; weapon set 1 gets two.
  deepStrictEqual(split.weaponSetChanged.map((c) => [c.id, c.from, c.to]), [[BEFORE_NIMBLE, 0, 2], [NIMBLE, 0, 2]], 'moved to weapon set 2');
  deepStrictEqual(split.added.map((n) => [n.id, n.weaponSet]), [[SKILL_SPEED, 2], ...NEXT_TO_SHADEWALK.map((id) => [id, 1])], 'added per weapon set');
  assert(split.removed.length === 0, `nothing goes for good: ${short(split.removed)}`);
  deepStrictEqual([split.points.before.weaponSets, split.points.after.weaponSets], [{ set1: 0, set2: 0, max: 24 }, { set1: 2, set2: 3, max: 24 }], 'weapon-set points');
  // The pool pays for the trunk and the larger weapon set: 10 before, 8 + 3 after.
  deepStrictEqual([split.points.before.used, split.points.after.used, split.points.net, split.points.spent], [10, 11, 1, 3], 'points');
  assert(split.caveats.some((c) => c.includes('is not spent minus refunded')), `caveats: ${short(split.caveats)}`);
  deepStrictEqual(split.routes.map((r) => [r.target.id, r.weaponSet]), [[BEFORE_NIMBLE, 2], [NIMBLE, 2], [SKILL_SPEED, 2], ...NEXT_TO_SHADEWALK.map((id) => [id, 1])], 'routes in order');
  const roles = Object.fromEntries(split.clusters.map((c) => [`${c.weaponSet}:${c.nodes.join()}`, c.role]));
  deepStrictEqual(roles, {
    [`2:${BEFORE_NIMBLE},${NIMBLE}`]: 'changed', [`2:${SKILL_SPEED}`]: 'added', ...Object.fromEntries(NEXT_TO_SHADEWALK.map((id) => [`1:${id}`, 'added'])),
  }, 'clusters');
  deepStrictEqual(split.applySteps, [
    { tool: 'deallocate_nodes', args: { nodes: [BEFORE_NIMBLE], game: 'poe2' } },
    { tool: 'allocate_nodes', args: { nodes: [BEFORE_NIMBLE, NIMBLE, SKILL_SPEED], weaponSet: 2, game: 'poe2' } },
    { tool: 'allocate_nodes', args: { nodes: NEXT_TO_SHADEWALK, weaponSet: 1, game: 'poe2' } },
  ], 'calls');

  // The finishers: an attribute node on the trunk; a trunk node behind weapon set 2, which takes that branch back.
  assert(int.added.at(-1)?.id === ATTRIBUTE && int.added.at(-1)?.attribute === 'int' && int.added.at(-1)?.weaponSet === undefined && int.points.net === 2, `Intelligence: ${short(int.added)}`);
  assert(attack.weaponSetChanged.length === 0 && attack.routes.at(-1)?.promotedFromWeaponSet, `the promotion undoes the move: ${short(attack.weaponSetChanged)}`);
  deepStrictEqual(attack.points.after.weaponSets, { set1: 2, set2: 1, max: 24 }, 'only the skill speed node stays in weapon set 2');
  checkRefused(refused, 4, /cannot go in weapon set 1/, 'a finisher that is refused');
  assert(await exported(server, 'poe2') === xml, 'four alternatives changed the build');

  for (const p of [int, attack, split]) await assertStepsGivePreview(server, 'poe2', p, `Release: ${p.label}`);
  // A plan in a weapon set goes in as it comes out. (On Core.xml, which has weapon-set nodes, planning one takes 20 s.)
  const plan = await server.call('plan_passive_points', { points: 3, optimizeFor: 'Evasion', weaponSet: 1 });
  const [planned] = await previewed(server, plan.applyChanges);
  assert(plan.pointsUsed > 1 && planned.added.every((n) => n.weaponSet === 1) && planned.points.after.weaponSets!.set1 === plan.pointsUsed, `plan in weapon set 1: ${short(planned.points.after)}`);
  deepStrictEqual(planned.joinOrder, plan.applyChanges.allocate, 'the planned nodes');
  await assertStepsGivePreview(server, 'poe2', planned, 'Release: a plan in weapon set 1');

  // From the split tree: promoted for good, and taken apart again.
  for (const s of split.applySteps) await server.call(s.tool, s.args);
  const [promotion] = await previewed(server, { allocate: [ATTACK_DAMAGE] });
  deepStrictEqual(promotion.weaponSetChanged.map((c) => [c.id, c.from, c.to]), [[BEFORE_NIMBLE, 2, 0], [NIMBLE, 2, 0]], 'promoted to the main tree');
  await assertStepsGivePreview(server, 'poe2', promotion, 'Release: promotion');
  const [choice] = await previewed(server, { allocate: [SHADOWS], attributes: [{ node: SHADOWS, attribute: 'Elusive Shade' }] });
  await assertStepsGivePreview(server, 'poe2', choice, 'Release: a choice');
  const [respec] = await previewed(server, { target: [SHADEWALK] });
  assert(respec.removed.length > 5 && respec.removed.some((n) => n.weaponSet === 1) && respec.removed.some((n) => n.weaponSet === 2), `respec: ${short(sortedIds(respec.removed))}`);
  await assertStepsGivePreview(server, 'poe2', respec, 'Release: respec');
  // The previews pushed nothing: the calls above are all there is to undo.
  for (let i = 0; i < split.applySteps.length; i++) await server.call('undo_last_change');
  assert(await exported(server, 'poe2') === xml, 'undoing the split');
  await server.call('undo_last_change');
  await server.fails('undo_last_change', {}, /Nothing to undo/, 'the previews pushed to undo');

  await server.call('load_build', { source: coreXml });
  const core: Array<[string, object]> = [
    ['promotion', { allocate: [NEXT_TO_SET2] }],
    ['weapon set 1', { allocate: [NEXT_TO_SET1], weaponSet: 1 }],
    ['weapon set 2, round weapon set 1', { allocate: [NEXT_TO_SET1], weaponSet: 2, attribute: 'dex' }],
    ['allocate and switch attributes', { allocate: [CORE_ATTRIBUTE], attribute: 'dex', attributes: [{ node: DEXTERITY, attribute: 'int' }] }],
    ['switch attributes', { attributes: [{ node: DEXTERITY, attribute: 'str' }] }],
    ['the trunk under weapon set 1', { deallocate: [BLUR] }],
    ['weapon set 2 to the main tree', { proposals: [{ label: 'P', steps: [{ deallocate: [CORE_SET2[0]] }, { allocate: [CORE_SET2[0]] }] }] }],
    ['weapon set 1 to weapon set 2', { proposals: [{ label: 'P', steps: [{ deallocate: CORE_SET1 }, { allocate: [CORE_SET1[1], CORE_SET1[0]], weaponSet: 2 }] }] }],
  ];
  for (const [what, args] of core) {
    const [p] = await previewed(server, args);
    await assertStepsGivePreview(server, 'poe2', p, `Core: ${what}`);
    if (what === 'weapon set 1 to weapon set 2') deepStrictEqual(p.weaponSetChanged.map((c) => [c.id, c.from, c.to]), CORE_SET1.map((id) => [id, 1, 2]), 'moved to the other weapon set');
  }
  await server.fails('preview_passive_tree', { allocate: [NEXT_TO_SET1], weaponSet: 3 }, /^weaponSet 3 is unavailable/, 'weapon set 3 over MCP');
  await server.fails('preview_passive_tree', { allocate: [NEXT_TO_SET1], masteries: [] }, /masteries are PoE1 only/, 'masteries over MCP');
  log(`  ok (${3 + 1 + 3 + core.length} previews carried out)`);
}

/** What PoB allocates for an item follows the socket the item is in; the calls recalculate, the preview must say the same. */
async function test4Grants(server: Server): Promise<void> {
  log('4. Over MCP: sockets an item grants');
  await server.call('load_build', { source: releaseXml });
  await server.call('allocate_nodes', { nodes: [VOICES_SOCKET] });
  await server.call('swap_item', { slot: `Jewel ${VOICES_SOCKET}`, itemText: VOICES });
  const tree = await allocated(server, 'poe2');
  assert(GRANTED.every((id) => tree.has(id)), `Voices grants ${GRANTED}: ${short([...tree.keys()])}`);
  const xml = await exported(server, 'poe2');
  const check = async (what: string, args: object): Promise<TreeMapProposalPreview> => {
    const [p] = await previewed(server, args);
    assert(await exported(server, 'poe2') === xml, `${what}: the preview changed the build`);
    deepStrictEqual(await allocated(server, 'poe2'), tree, `${what}: the preview changed the tree`);
    await assertStepsGivePreview(server, 'poe2', p, `Voices: ${what}`);
    return p;
  };
  const reasons = (p: TreeMapProposalPreview): Array<[number, string]> => p.removed.map((n) => [n.id, n.reason]);
  const refund = [{ tool: 'deallocate_nodes', args: { nodes: [VOICES_SOCKET], game: 'poe2' } }];

  // Its socket goes, and with it both granted ones, which cost nothing.
  const socket = await check('its socket', { deallocate: [VOICES_SOCKET] });
  deepStrictEqual(reasons(socket), [[GRANTED[0], 'dependent'], [VOICES_SOCKET, 'requested'], [GRANTED[1], 'dependent']], 'the granted sockets go too');
  deepStrictEqual([socket.points.net, socket.points.refunded, socket.applySteps], [-1, 1, refund], 'one point back');
  deepStrictEqual(reasons(await check('the passive before its socket', { deallocate: [BEFORE_VOICES] })).map(([id]) => id), [GRANTED[0], BEFORE_VOICES, VOICES_SOCKET, GRANTED[1]], 'everything behind it goes');
  deepStrictEqual(reasons(await check('a respec', { target: [BEFORE_VOICES] })), reasons(socket), 'a respec without its socket');

  // A respec that asks for a granted socket, but not for the one Voices is in, cannot be had.
  const [without, second, kept] = await previewed(server, { proposals: [
    { label: 'Without', steps: [{ target: [BEFORE_VOICES, GRANTED[0]] }] },
    { label: 'Second step', steps: [{ allocate: [NIMBLE] }, { target: [BEFORE_VOICES, ...GRANTED], keepAscendancy: false }] },
    { label: 'Kept', steps: [{ target: [VOICES_SOCKET, GRANTED[0]] }] },
  ] });
  checkRefused(without, 1, /^target: 26178 \(Sinister Jewel Socket\) would not stay allocated/, 'a target its own removals take away');
  checkRefused(second, 2, /^target: 26178 \(Sinister Jewel Socket\), 62152 \(Sinister Jewel Socket\) would not stay allocated/, 'both, in a later step');
  assert(kept.valid && kept.removed.length === 0 && kept.applySteps.length === 0, `a target with its socket: ${short(kept)}`);
  assert(await exported(server, 'poe2') === xml, 'the refused respecs changed the build');
  deepStrictEqual(await allocated(server, 'poe2'), tree, 'the refused respecs changed the tree');

  // A granted socket alone cannot be refunded: PoB grants it again at once.
  for (const id of GRANTED) {
    const alone = await check(`granted socket ${id}`, { deallocate: [id] });
    assert(alone.removed.length === 0 && alone.applySteps.length === 0 && alone.points.net === 0, `${id} stays: ${short(alone)}`);
    assert(alone.caveats.some((c) => c.startsWith(`Node ${id} `) && c.includes('an equipped item grants it')), `${id}: ${short(alone.caveats)}`);
  }
  const both = await check('its socket and a granted one', { deallocate: [GRANTED[0], VOICES_SOCKET] });
  deepStrictEqual([reasons(both), both.applySteps], [[[GRANTED[0], 'requested'], [VOICES_SOCKET, 'requested'], [GRANTED[1], 'dependent']], refund], 'both asked for');

  // Later steps start from the tree the calls before them give; alternatives from the build's.
  const [late, alone] = await previewed(server, { proposals: [
    { label: 'Late', steps: [{ deallocate: [VOICES_SOCKET] }, { deallocate: [GRANTED[0]] }] },
    { label: 'Socket', steps: [{ deallocate: [VOICES_SOCKET] }] },
  ] });
  checkRefused(late, 2, /26178 \(Sinister Jewel Socket\) is not allocated/, 'a granted socket that is gone by then');
  deepStrictEqual(reasons(alone), reasons(socket), 'an alternative after a refused one');
  assert(await exported(server, 'poe2') === xml, 'the alternatives changed the build');

  // The other way round: the socket is taken back with Voices still in it.
  await server.call('deallocate_nodes', { nodes: [VOICES_SOCKET] });
  const { proposals, graph } = await server.call('preview_passive_tree', { allocate: [VOICES_SOCKET], focus: GRANTED, hops: 0, game: 'poe2' }) as PreviewReply;
  const [back] = proposals!;
  deepStrictEqual(back.added.map((n) => [n.id, n.pointCost]), [[VOICES_SOCKET, 'passive'], ...GRANTED.map((id) => [id, 'none'])], 'Voices grants its sockets again');
  assert(back.points.net === 1 && back.points.spent === 1, `one point: ${short(back.points)}`);
  assert(GRANTED.every((id) => byId(graph, id).reachable === false), 'the preview left the granted sockets free to allocate');
  await assertStepsGivePreview(server, 'poe2', back, 'Voices: allocating its socket');
  await server.call('undo_last_change');
  assert(await exported(server, 'poe2') === xml, 'the previews pushed to undo');
  log('  ok (7 previews carried out)');
}

async function test5Map(server: Server): Promise<void> {
  log('5. Over MCP: the interactive map');
  await server.call('load_build', { source: releaseXml });
  await server.call('allocate_nodes', { nodes: TRUNK });
  const labels = ['Dexterity finish', 'Intelligence finish', 'Attack finish'];
  const { html, reply } = await assertSavedMap(server, {
    game: 'poe2', title: 'Weapon-set split',
    proposals: [
      { label: labels[0], steps: [...SPLIT, { allocate: [ATTRIBUTE], attribute: 'dex' }] },
      { label: labels[1], steps: [...SPLIT, { allocate: [ATTRIBUTE], attribute: 'int' }] },
      { label: labels[2], steps: [...SPLIT, { allocate: [ATTACK_DAMAGE] }] },
    ],
  }, 'PoE2 map');
  assert(reply.game === 'poe2' && reply.map.title === 'Weapon-set split', `map: ${short(reply.map)}`);
  const page = openPage(html);
  const tabs = page.buttons('proposals');
  assert(tabs.length === 3 && tabs.every((t, i) => t.startsWith(labels[i])), `tabs: ${tabs}`);
  assert(['Weapon Set 1', '0 \u2192 2 / 24', 'Weapon Set 2', '0 \u2192 3 / 24'].every((t) => page.text('budgets').includes(t)), `budgets: ${page.text('budgets')}`);
  assert(['Shared Trunk', 'Weapon Set 1', 'Weapon Set 2', 'Moved set2'].every((t) => page.text('legend').includes(t)), `legend: ${page.text('legend')}`);
  assert(page.show(NIMBLE).includes('Allocated (Shared Trunk) \u2192 allocated (Weapon Set 2)'), `a moved node: ${page.details()}`);
  const changes = page.panel('Changes').textContent;
  assert(changes.includes('Weapon set moves (2)') && page.panel('Apply').textContent.includes('"game":"poe2"'), 'the checklist and the calls');
  assert(changes.includes('Shared Trunk → Weapon Set 2') && changes.includes('Added (4)') && !changes.includes('Allocate in this order'), changes);
  assert(page.text('notes').includes('Weapon sets share points') && page.text('notes').includes('net change (+2)'), 'the shared budget is explained');
  const clusters = page.panel('Clusters').textContent;
  assert(clusters.includes('Added · Weapon Set 2+1 pt') && !clusters.includes('+1 · 1 pt'), clusters);
  const calls = page.panel('Apply').all().filter((e) => e.getAttribute('class') === 'apply').map((e) => e.textContent);
  assert(calls.length === 4 && calls[0].includes('deallocate_nodes'), 'the first call refunds a node before the adds and moves');
  deepStrictEqual(calls, reply.proposals[0].applySteps.map((s: { tool: string; args: object }, i: number) =>
    (i + 1) + '. ' + s.tool + ' ' + JSON.stringify(s.args)), 'complete calls in execution order');
  // One attribute node, another attribute in each alternative, none now.
  page.show(ATTRIBUTE);
  for (const [i, mine, other] of [[0, 'Dexterity', 'Intelligence'], [1, 'Intelligence', 'Dexterity']] as const) {
    page.press('proposals', labels[i]);
    assert(page.details().includes(`Attribute: ${mine}`) && !page.details().includes(other), `${labels[i]}: ${page.details()}`);
  }
  page.press('proposals', labels[2]);
  assert(page.details().includes('Not allocated'), `not in the third alternative: ${page.details()}`);
  page.press('views', 'Current');
  assert(page.show(ATTRIBUTE).includes('Reachable for 1 point') && page.show(NIMBLE).includes('Allocated (Shared Trunk)'), `Current: ${page.details()}`);
  log(`  ok (${reply.map.bytes} bytes)`);
}

async function test6OtherGameActive(poe1: ResolvedPaths): Promise<void> {
  log('6. Over MCP: PoE1 active, PoE2 previewed');
  const server = await startServer({ POB_PATH: poe1.pobPath, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath });
  try {
    await server.call('load_build', { source: coreXml });
    await server.call('load_build', { source: readFileSync(path.join(testDir, 'fixtures', 'OccVortex.xml'), 'utf8') });
    const active = async (): Promise<string> => (await server.call('get_engine_info')).activeGame;
    assert(await active() === 'poe1', 'PoE1 is active');
    const poe1Xml = await exported(server, 'poe1');
    const [p] = await previewed(server, { proposals: [{ label: 'P', steps: [{ allocate: [NEXT_TO_SET1], weaponSet: 1 }, { deallocate: [CORE_SET2[0]], attributes: [{ node: DEXTERITY, attribute: 'int' }] }, { attributes: [{ node: DEXTERITY, attribute: 'str' }] }] }] });
    assert(await active() === 'poe1', 'a preview does not change the active game');
    assert(p.applySteps.length === 3 && p.applySteps.every((s) => s.args.game === 'poe2'), `the calls name their game: ${short(p.applySteps)}`);
    const variant = p.applySteps.find((s) => s.tool === 'apply_changes')?.args.variant as object | undefined;
    assert(variant && !('game' in variant), `game goes beside the variant: ${short(variant)}`);
    await assertStepsGivePreview(server, 'poe2', p, 'PoE2 calls with PoE1 active');
    // PoE1's build saw none of it.
    assert(await exported(server, 'poe1') === poe1Xml && (await allocated(server, 'poe1')).size === 132, 'PoE1\'s build changed');
    await server.fails('undo_last_change', { game: 'poe1' }, /Nothing to undo/, 'PoE1\'s undo stack');
  } finally {
    await server.close();
  }
  log('  ok');
}

async function overMcp(): Promise<void> {
  const server = await startServer({ POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath });
  try {
    await test4Parity(server);
    await test4Grants(server);
    await test5Map(server);
  } finally {
    await server.close();
  }
}

async function main(): Promise<void> {
  await onSession('Release');
  await onSession('Core');
  await rejectedPreviews();
  await overMcp();
  let poe1: ResolvedPaths | null = null;
  try {
    poe1 = resolvePaths();
  } catch (e) {
    skipOrFail(' test 6 (needs Path of Building for PoE1 too)', (e as Error).message.split('\n')[0]);
  }
  if (poe1) await test6OtherGameActive(poe1);
  log('ALL TESTS PASSED');
}

main().catch((e) => {
  console.error('FAIL:', e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
