// preview_passive_tree on Path of Exile 1 (lua/tree-map.lua, BuildSession.previewPassiveTree,
// src/tree-map.ts): fixtures OccVortex.xml (3_13 Occultist), ConvertTreeMasteries.xml (3_24,
// masteries) and a new Ascendant.
//
// On a session of its own (undo depth, crash journal and committed fingerprint are visible there):
//   1. The graph: defaults, hops, maxNodes (truncated / omittedCount), focus by id and name, order,
//      integer positions, links, clusters, points, includeAscendancy, and the same reply every time.
//   2. A link is no permission: pathCost against the probe's allocation candidates; other ascendancies,
//      class starts, unreachable nodes and masteries say why not.
//   3. Proposals: routes, a removal's dependents, points, steps in order, alternatives each from the
//      current tree, refused steps (`valid: false`).
//   4. Masteries: allocate, switch, unchanged, taken effects, a malformed effect.
//   5. `target`: against plan_respec, removed nodes taken back, an Ascendant's two options.
//   After every preview the export is byte-identical and nothing was pushed to undo or journaled.
// Over MCP:
//   6. Read only, compact replies, `render`, arguments of the other game, schema errors.
//   7. plan_passive_points / plan_respec `applyChanges` as arguments; every `applySteps`, run word for
//      word, gives exactly the previewed tree and points, and undo the tree before.
//
// (test/poe2-tree-map-test.ts imports the helpers.)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { deepStrictEqual } from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession } from '../src/build-session.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { committedFingerprint } from '../src/probe.js';
import type { TreeMapGraphResponse, TreeMapNode, TreeMapProposalPreview } from '../src/tree-map-types.js';
import { previewPassiveTree, type PreviewPassiveTreeArgs } from '../src/tree-map.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';
import { assertSelfContained, openPage } from './tree-map-html-test.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

const short = (value: unknown): string => String(JSON.stringify(value)).slice(0, 600);
const ascending = (ids: number[]): boolean => ids.every((id, i) => i === 0 || ids[i - 1] < id);

// ---------------------------------------------------------------------------
// Checks of any reply
// ---------------------------------------------------------------------------

export interface PreviewReply { game: string; graph: TreeMapGraphResponse; proposals?: TreeMapProposalPreview[] }

/** What holds for every graph: order, positions, links, clusters, and whether unallocated nodes say what they cost. */
export function checkGraph(g: TreeMapGraphResponse, what: string): void {
  const ids = new Set(g.nodes.map((n) => n.id));
  assert(ids.size === g.nodes.length && g.nodes.length > 0, `${what}: ${g.nodes.length} nodes, ${ids.size} ids`);
  for (const n of g.nodes) {
    assert(Number.isInteger(n.x) && Number.isInteger(n.y), `${what}: position of ${n.id}: ${n.x}, ${n.y}`);
    if (n.allocated) assert(n.reachable === undefined && n.pathCost === undefined && n.legalRefusal === undefined, `${what}: allocated ${short(n)}`);
    else assert(typeof n.reachable === 'boolean' && (n.reachable ? Number.isInteger(n.pathCost) : n.pathCost === undefined && !!n.legalRefusal), `${what}: unallocated ${short(n)}`);
  }
  g.edges.forEach(([a, b], i) => {
    assert(a < b && ids.has(a) && ids.has(b), `${what}: link ${a}-${b}`);
    const before = g.edges[i - 1];
    assert(!before || before[0] < a || (before[0] === a && before[1] < b), `${what}: links out of order at ${a}-${b}`);
  });
  const clustered = g.clusters.flatMap((c) => c.nodes);
  assert(new Set(clustered).size === clustered.length, `${what}: a node is in two clusters`);
  assert(g.clusters.reduce((sum, c) => sum + c.points, 0) >= g.points.used, `${what}: clusters hold ${short(g.clusters.map((c) => c.points))}, used ${g.points.used}`);
  for (const c of g.clusters) assert(Number.isInteger(c.x) && Number.isInteger(c.y) && ascending(c.nodes) && c.label !== '', `${what}: cluster ${short(c)}`);
  assert(g.truncated === (g.omittedCount > 0), `${what}: truncated ${g.truncated}, omitted ${g.omittedCount}`);
  assert(!('background' in g), `${what}: the background is only for a map`);
}

export interface Allocation { weaponSet: number; attribute?: string; choice?: string }

/** The tree a preview describes, from the tree before it. */
export function previewedTree(before: Map<number, Allocation>, p: TreeMapProposalPreview): Map<number, Allocation> {
  const after = new Map([...before].map(([id, a]) => [id, { ...a }]));
  for (const n of p.removed) assert(after.delete(n.id), `${p.label}: removed ${n.id} was not allocated`);
  for (const n of p.added) {
    assert(!after.has(n.id), `${p.label}: added ${n.id} was allocated`);
    after.set(n.id, { weaponSet: n.weaponSet ?? 0, attribute: n.attribute, choice: n.choice });
  }
  for (const c of p.weaponSetChanged) {
    assert(after.get(c.id)?.weaponSet === c.from, `${p.label}: ${c.id} was not in weapon set ${c.from}`);
    after.get(c.id)!.weaponSet = c.to;
  }
  for (const c of p.attributeChanged) {
    const node = after.get(c.id);
    assert(node && (node.attribute ?? node.choice) === c.from, `${p.label}: ${c.id} was not set to ${c.from}: ${short(node)}`);
    if (node.attribute !== undefined) node.attribute = c.to;
    else node.choice = c.to;
  }
  return after;
}

/** What holds for every accepted proposal: order, routes and points fit its lists. */
export function checkProposal(p: TreeMapProposalPreview, what: string): void {
  assert(p.valid && p.refusals === undefined && p.failedStep === undefined, `${what}: refused: ${short(p.refusals)}`);
  deepStrictEqual(p.joinOrder, p.added.map((n) => n.id), `${what}: joinOrder`);
  assert(ascending(p.removed.map((n) => n.id)), `${what}: removed out of order`);
  const count = (list: TreeMapProposalPreview['added'], cost: string) => list.filter((n) => n.pointCost === cost).length;
  const { before, after, ...points } = p.points;
  deepStrictEqual({ ...points }, {
    net: after.used - before.used, spent: count(p.added, 'passive'), refunded: count(p.removed, 'passive'),
    ascendancySpent: count(p.added, 'ascendancy'), ascendancyRefunded: count(p.removed, 'ascendancy'),
  }, `${what}: points`);
  assert(after.remaining === after.max - after.used && before.remaining === before.max - before.used, `${what}: remaining ${short(p.points)}`);
  for (const r of p.routes) {
    assert(r.path.at(-1)?.id === r.target.id && r.pointsAdded <= r.path.filter((s) => !s.alreadyAllocated).length, `${what}: route ${short(r)}`);
  }
  assert(p.applySteps.length > 0 === (p.added.length + p.removed.length + p.weaponSetChanged.length + p.attributeChanged.length + p.masteries.length > 0), `${what}: ${p.applySteps.length} calls`);
}

/** A step PoB refuses: `valid: false`, why, and no change listed. */
export function checkRefused(p: TreeMapProposalPreview, step: number, why: RegExp, what: string): void {
  assert(p.valid === false && p.failedStep === step && p.refusals?.length === 1 && why.test(p.refusals[0]), `${what}: ${short(p)}`);
  for (const key of ['added', 'removed', 'weaponSetChanged', 'attributeChanged', 'masteries', 'joinOrder', 'routes', 'clusters', 'applySteps'] as const) {
    assert(p[key].length === 0, `${what}: ${key} of a refused proposal: ${short(p[key])}`);
  }
  deepStrictEqual(p.points.after, p.points.before, `${what}: points of a refused proposal`);
  assert(p.points.net === 0, `${what}: net ${p.points.net}`);
}

// ---------------------------------------------------------------------------
// A session of its own
// ---------------------------------------------------------------------------

export interface Previewer {
  /** The reply without a map. The build must be exactly as before. */
  preview(args: PreviewPassiveTreeArgs, what: string): Promise<PreviewReply>;
  /** The one proposal of a call. */
  one(args: PreviewPassiveTreeArgs, what: string): Promise<TreeMapProposalPreview>;
  /** The call fails with a UserError; the build must be exactly as before. */
  refused(args: PreviewPassiveTreeArgs, why: RegExp, what: string): Promise<void>;
}

export function previewer(session: BuildSession, bridge: LuaBridge, game: 'poe1' | 'poe2'): Previewer {
  const state = async () => ({
    xml: await session.exportXML(),
    undo: session.undoStackDepth(),
    journal: bridge.committedCount(),
    fingerprint: (await committedFingerprint({ send: <T>(c: object) => bridge.send<T>(c) })).join('\n'),
  });
  const untouched = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    const before = await state();
    const result = await fn();
    const after = await state();
    for (const key of Object.keys(before) as Array<keyof typeof before>) assert(after[key] === before[key], `${what}: ${key} changed`);
    return result;
  };
  const preview: Previewer['preview'] = async (args, what) => {
    const reply = (await untouched(what, () => previewPassiveTree(session, args, game))) as PreviewReply;
    assert(reply.game === game, `${what}: game ${reply.game}`);
    checkGraph(reply.graph, what);
    for (const p of reply.proposals ?? []) if (p.valid) checkProposal(p, `${what}, ${p.label}`);
    return reply;
  };
  return {
    preview,
    async one(args, what) {
      const { proposals } = await preview(args, what);
      assert(proposals?.length === 1, `${what}: ${proposals?.length} proposals`);
      return proposals[0];
    },
    refused: (args, why, what) => untouched(what, async () => {
      let error: unknown;
      try { await previewPassiveTree(session, args, game); } catch (e) { error = e; }
      assert(error instanceof UserError && why.test(error.message), `${what}: ${error === undefined ? 'accepted' : String(error)}`);
    }),
  };
}

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

export interface ToolReply { content: Array<{ type: string; text: string }>; isError?: boolean }

export interface Server {
  configDir: string;
  raw(name: string, args?: object): Promise<ToolReply>;
  /** The JSON reply; throws on a tool error. */
  call(name: string, args?: object): Promise<any>;
  /** The tool answers with an error. */
  fails(name: string, args: object, why: RegExp, what: string): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(env: Record<string, string>): Promise<Server> {
  const configDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-tree-map-')));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', serverPath],
    env: { ...process.env, ...env, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-tree-map-test', version: '0.0.0' });
  const close = async (): Promise<void> => {
    await client.close();
    rmSync(configDir, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    await client.connect(transport);
  } catch (e) {
    await close();
    throw e;
  }
  const raw: Server['raw'] = async (name, args = {}) => (await client.callTool({ name, arguments: { ...args } }, undefined, { timeout: 120_000 })) as unknown as ToolReply;
  return {
    configDir,
    raw,
    async call(name, args) {
      const r = await raw(name, args);
      assert(!r.isError, `${name}: ${r.content?.[0]?.text}`);
      return JSON.parse(r.content[0].text);
    },
    async fails(name, args, why, what) {
      const r = await raw(name, args);
      assert(r.isError && why.test(r.content[0].text), `${what}: ${r.content[0].text.slice(0, 400)}`);
    },
    close,
  };
}

export async function exported(server: Server, game: 'poe1' | 'poe2'): Promise<string> {
  const r = await server.raw('export_build', { format: 'xml', game });
  assert(!r.isError && r.content[0].text.includes('<Tree'), `export_build: ${r.content[0].text.slice(0, 200)}`);
  return r.content[0].text;
}

/** The allocated tree as get_passive_tree lists it. */
export async function allocated(server: Server, game: 'poe1' | 'poe2'): Promise<Map<number, Allocation>> {
  const tree = await server.call('get_passive_tree', { game });
  return new Map(tree.allocatedNodes.map((n: any) => [n.id, { weaponSet: n.weaponSet ?? 0, attribute: n.attribute, choice: n.choice }]));
}

const sorted = (tree: Map<number, Allocation>) => [...tree].sort(([a], [b]) => a - b).map(([id, a]) => [id, a.weaponSet, a.attribute ?? null, a.choice ?? null]);

/**
 * Runs the calls of a preview word for word: the tree is then the previewed
 * one, with its points and mastery effects; each call is one undo step, and
 * undoing them gives the build back byte for byte.
 */
export async function assertStepsGivePreview(server: Server, game: 'poe1' | 'poe2', p: TreeMapProposalPreview, what: string): Promise<void> {
  checkProposal(p, what);
  const [xml, before] = [await exported(server, game), await allocated(server, game)];
  const expected = previewedTree(before, p);
  for (const step of p.applySteps) {
    assert(step.args.game === game, `${what}: ${step.tool} names game ${String(step.args.game)}`);
    await server.call(step.tool, step.args);
  }
  deepStrictEqual(sorted(await allocated(server, game)), sorted(expected), `${what}: the calls give another tree`);
  const { graph } = await server.call('preview_passive_tree', { game, hops: 0, maxNodes: 400 }) as PreviewReply;
  deepStrictEqual(graph.points, p.points.after, `${what}: the calls give other points`);
  const now = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const m of p.masteries) assert(now.get(m.id)?.effect === m.effect, `${what}: mastery ${m.id} has effect ${now.get(m.id)?.effect}, not ${m.effect}`);
  for (let i = 0; i < p.applySteps.length; i++) await server.call('undo_last_change', { game });
  assert(await exported(server, game) === xml, `${what}: undoing the ${p.applySteps.length} calls does not give the build back`);
}

/** `render: "file"`: the saved map holds the reply's data and works offline. Returns the opened page's data. */
export async function assertSavedMap(server: Server, args: object, what: string): Promise<{ html: string; reply: any }> {
  const reply = await server.call('preview_passive_tree', { ...args, render: 'file' });
  const { map } = reply;
  assert(path.dirname(map.path) === path.join(server.configDir, 'maps') && /^passive-tree-[0-9a-f]{12}\.html$/.test(path.basename(map.path)), `${what}: saved at ${map.path}`);
  assert(existsSync(map.path) && statSync(map.path).size === map.bytes && map.proposals === (reply.proposals?.length ?? 0), `${what}: ${short(map)}`);
  assert(reply.graph.background === undefined && (reply.proposals ?? []).every((p: any) => p.proposalNodes === undefined && p.proposalEdges === undefined), `${what}: what only the map needs is in the reply`);
  const html = readFileSync(map.path, 'utf8');
  const data = assertSelfContained(html, what);
  assert(data.game === reply.game && data.title === map.title && (data.background as any)?.nodes.length > 1000, `${what}: map data ${short(data)}`);
  deepStrictEqual(data.proposals.map((p) => [p.label, p.points, p.applySteps]), (reply.proposals ?? []).map((p: any) => [p.label, p.points, p.applySteps]), `${what}: the map shows other proposals`);
  return { html, reply };
}

// ---------------------------------------------------------------------------
// PoE1
// ---------------------------------------------------------------------------

/** OccVortex: an allocated node with a branch hanging on it, and a keystone 12 points away. */
const BRANCH = 33479;
const VAAL_PACT = 10808;
/** OccVortex: a chain off the tree, one point each: the first touches it, the last is a notable. */
const NEAR = [55866, 47312];
const BEHIND = 45317;
/** Juggernaut's Unflinching: another class's ascendancy. */
const UNFLINCHING = 1734;
/** ConvertTreeMasteries: an unallocated Life Mastery next to an allocated notable, an allocated one, and their effects. */
const FREE_MASTERY = 25281;
const TAKEN_MASTERY = 12382;
const LOW_LIFE = 31822;
const MAX_LIFE = 47642;
/** Ascendant options of one choice. */
const DEADEYE = 34567;
const PATHFINDER = 9327;

const byId = (g: TreeMapGraphResponse, id: number): TreeMapNode => {
  const n = g.nodes.find((x) => x.id === id);
  assert(n, `node ${id} is not in the graph`);
  return n;
};

async function test1Graph(session: BuildSession, p: Previewer): Promise<void> {
  log('1. The graph');
  const tree = await session.getPassiveTree();
  const mine = tree.allocatedNodes.map((n) => n.id).sort((a, b) => a - b);

  const { graph: plain, ...rest } = await p.preview({}, 'defaults');
  assert(!('proposals' in rest) && !('map' in rest), `a graph alone: ${Object.keys(rest)}`);
  assert(plain.nodes.length === 160 && plain.truncated && plain.caveats.some((c) => c.startsWith(`${plain.omittedCount} nodes are left out`)), `defaults: ${plain.nodes.length} nodes, ${short(plain.caveats)}`);
  assert(plain.treeVersion === '3_13' && plain.className === 'Witch' && plain.ascendancy === 'Occultist' && plain.secondaryAscendancy === null, `defaults: ${plain.className} ${plain.ascendancy}`);
  deepStrictEqual([plain.points.used, plain.points.max, plain.points.ascendancyUsed], [tree.summary.totalPoints, tree.summary.maxNormalPoints, tree.summary.ascendancyPoints], 'points as get_passive_tree counts them');
  assert(plain.points.weaponSets === undefined && plain.perspectiveWeaponSet === undefined && plain.nodes.every((n) => n.weaponSet === undefined && n.attribute === undefined), 'PoE1 has no weapon sets or attribute nodes');
  deepStrictEqual((await p.preview({}, 'defaults again')).graph, plain, 'the same call gives another graph');

  // hops 0: exactly the allocated nodes, by id; every one but the starts is in one cluster, whose points add up.
  const { graph: own } = await p.preview({ hops: 0, maxNodes: 400 }, 'hops 0');
  deepStrictEqual(own.nodes.map((n) => n.id), mine, 'hops 0 is the allocated tree in order');
  assert(own.nodes.every((n) => n.allocated) && !own.truncated, 'hops 0');
  const starts = own.nodes.filter((n) => /ClassStart/.test(n.type)).map((n) => n.id);
  deepStrictEqual(own.clusters.flatMap((c) => c.nodes).sort((a, b) => a - b), mine.filter((id) => !starts.includes(id)), 'clusters hold the allocated tree');
  assert(own.clusters.reduce((s, c) => s + c.points, 0) === own.points.used + own.points.ascendancyUsed, 'the clusters\' points add up');

  // Each hop adds the linked nodes, by id; a limit cuts from the end and says how many went.
  const { graph: one } = await p.preview({ hops: 1, maxNodes: 400 }, 'hops 1');
  const around = one.nodes.slice(mine.length);
  deepStrictEqual(one.nodes.slice(0, mine.length).map((n) => n.id), mine, 'the allocated tree comes first');
  assert(around.length > 0 && ascending(around.map((n) => n.id)) && around.every((n) => !n.allocated && one.edges.some((e) => e.includes(n.id))), 'hop 1: linked nodes by id');
  for (const maxNodes of [10, mine.length + 5]) {
    const { graph: cut } = await p.preview({ hops: 1, maxNodes }, `maxNodes ${maxNodes}`);
    deepStrictEqual(cut.nodes, one.nodes.slice(0, maxNodes), `maxNodes ${maxNodes} keeps the first nodes`);
    assert(cut.truncated && cut.omittedCount === one.nodes.length - maxNodes, `maxNodes ${maxNodes}: omitted ${cut.omittedCount} of ${one.nodes.length}`);
    deepStrictEqual(cut.clusters, one.clusters, 'clusters are never cut');
  }
  const { graph: bare } = await p.preview({ hops: 1, maxNodes: 400, includeAscendancy: false }, 'no ascendancy');
  assert(one.nodes.some((n) => n.ascendancyName === 'Occultist') && bare.nodes.every((n) => n.ascendancyName === undefined), 'includeAscendancy false');

  // Focus: what was asked for first, then the rest; names several nodes share, unknown ones.
  const { graph: focused } = await p.preview({ focus: ['Vaal Pact', 'Life Mastery', 999_999, 'No Such Passive'], hops: 1, maxNodes: 12 }, 'focus');
  const [pact, shared, unknown, nameless] = focused.focusResolved!;
  assert(pact.ids.length === 1 && pact.ids[0] === VAAL_PACT && !pact.ambiguous, `focus by name: ${short(pact)}`);
  assert(shared.ambiguous && shared.ids.length === 3 && /names \d+ nodes/.test(shared.note ?? ''), `shared name: ${short(shared)}`);
  assert(unknown.ids.length === 0 && /999999 is not a passive/.test(unknown.note ?? '') && nameless.ids.length === 0 && /"No Such Passive"/.test(nameless.note ?? ''), `unknown: ${short([unknown, nameless])}`);
  deepStrictEqual(focused.nodes.slice(0, 4).map((n) => n.id), [VAAL_PACT, ...shared.ids], 'focus nodes come first');
  assert(focused.nodes.length === 12 && focused.truncated, 'focus with a limit');
  const { graph: byNumber } = await p.preview({ focus: [VAAL_PACT], hops: 0 }, 'focus by id');
  assert(byId(byNumber, VAAL_PACT).stats?.length, 'a focus node has its stats');
  log(`  ok (${mine.length} allocated, ${around.length} around)`);
}

async function test2Legality(bridge: LuaBridge, p: Previewer): Promise<void> {
  log('2. A link is no permission');
  // Costs: the same as the bridge's own list of what can be allocated.
  const { nodes: candidates } = await bridge.send<{ nodes: Array<{ id: number; points: number }> }>({ cmd: 'probe', candidates: 'allocate', maxPoints: 40 });
  const costs = new Map(candidates.map((c) => [c.id, c.points]));
  const { graph } = await p.preview({ hops: 2, maxNodes: 400 }, 'costs');
  let compared = 0;
  for (const n of graph.nodes.filter((x) => !x.allocated && costs.has(x.id))) {
    assert(n.reachable && n.legalRefusal === undefined && n.pathCost === costs.get(n.id), `${n.id}: pathCost ${n.pathCost}, the probe says ${costs.get(n.id)}`);
    compared++;
  }
  assert(compared > 100, `only ${compared} costs compared`);

  const starts = ['MARAUDER', 'RANGER'];
  const { graph: g } = await p.preview({ focus: [UNFLINCHING, 'Life Mastery', ...starts], hops: 0 }, 'refusals');
  const other = byId(g, UNFLINCHING);
  assert(other.reachable === false && other.pathCost === undefined && /no path .* belongs to Juggernaut, which this build does not have/.test(other.legalRefusal ?? ''), `another ascendancy: ${short(other)}`);
  for (const f of g.focusResolved!.slice(2)) {
    const start = byId(g, f.ids[0]);
    assert(start.type === 'ClassStart' && start.reachable === false && /is a class start and cannot be allocated/.test(start.legalRefusal ?? ''), `class start: ${short(start)}`);
  }
  const far = byId(g, g.focusResolved![1].ids[0]);
  assert(far.type === 'Mastery' && far.reachable === false && /no path/.test(far.legalRefusal ?? ''), `an unreachable mastery: ${short(far)}`);
  log(`  ok (${compared} costs as the probe's)`);
}

async function test3Proposals(session: BuildSession, p: Previewer): Promise<void> {
  log('3. Proposals');
  const pact = await p.one({ allocate: ['Vaal Pact'] }, 'allocate by name');
  const [route] = pact.routes;
  assert(pact.routes.length === 1 && route.target.id === VAAL_PACT && route.path[0].alreadyAllocated && route.path.slice(1).every((s) => !s.alreadyAllocated), `route: ${short(route)}`);
  deepStrictEqual(route.path.slice(1).map((s) => s.id), pact.joinOrder, 'the route in the order its nodes join');
  assert(route.pointsAdded === 12 && pact.points.net === 12 && pact.added.length === 12, `12 points: ${short(pact.points)}`);
  assert(pact.added.every((n) => (n.id === VAAL_PACT ? n.via === undefined && n.type === 'Keystone' : n.via === VAAL_PACT)), `via: ${short(pact.added)}`);
  assert(pact.points.after.remaining === -11 && pact.caveats.some((c) => c.includes('needs 11 passive points more than the build has')), `over the budget: ${short(pact.caveats)}`);
  assert(pact.clusters.length > 0 && pact.clusters.every((c) => c.role === 'added' || c.role === 'changed') && pact.clusters.reduce((s, c) => s + (c.addedPoints ?? 0), 0) === 12, `clusters: ${short(pact.clusters)}`);

  // A removal takes along what hangs on it: the same nodes a deallocation removes.
  const cut = await p.one({ deallocate: [BRANCH] }, 'deallocate');
  const reasons = new Map(cut.removed.map((n) => [n.id, n.reason]));
  assert(reasons.get(BRANCH) === 'requested' && reasons.size > 5 && [...reasons].every(([id, r]) => id === BRANCH || r === 'dependent'), `reasons: ${short([...reasons])}`);
  assert(cut.points.refunded === reasons.size && cut.points.net === -reasons.size && cut.added.length === 0 && cut.routes.length === 0, `refund: ${short(cut.points)}`);
  const real = await session.deallocateNodes([BRANCH]);
  await session.undoLastChange();
  deepStrictEqual(real.removed.map((n) => n.id).sort((a, b) => a - b), [...reasons.keys()], 'a deallocation removes other nodes');
  // Both ends of the branch asked for: both are "requested".
  const both = await p.one({ deallocate: [BRANCH, cut.removed.find((n) => n.reason === 'dependent')!.id] }, 'deallocate two');
  assert(both.removed.filter((n) => n.reason === 'requested').length === 2 && both.removed.length === cut.removed.length, `two requested: ${short(both.removed)}`);

  // Steps build on each other; alternatives do not.
  const { proposals } = await p.preview({
    proposals: [
      { label: 'Cut, then reach', steps: [{ deallocate: [BRANCH] }, { allocate: [VAAL_PACT] }] },
      { label: 'Reach', steps: [{ allocate: [VAAL_PACT] }] },
      { label: 'Impossible', steps: [{ allocate: [NEAR[0]] }, { allocate: [UNFLINCHING] }] },
      { label: 'Neighbours', steps: [{ allocate: [NEAR[0]] }, { allocate: [BEHIND] }] },
    ],
  }, 'alternatives');
  const [chained, alone, impossible, neighbours] = proposals!;
  assert(chained.removed.some((n) => n.id === BRANCH) && !chained.routes[0].path.some((s) => reasons.has(s.id)), 'the second step starts from the tree without the branch');
  deepStrictEqual(chained.applySteps.map((s) => s.tool), ['deallocate_nodes', 'allocate_nodes'], 'one call per step');
  deepStrictEqual({ ...alone, label: '' }, { ...pact, label: '' }, 'an alternative starts from the current tree');
  checkRefused(impossible, 2, /1734 \(Unflinching\) cannot be allocated: no path/, 'an alternative refused at its second step');
  deepStrictEqual(neighbours.joinOrder, [...NEAR, BEHIND], 'an alternative after a refused one starts from the current tree too');

  for (const [what, args, why] of [
    ['allocated already', { allocate: [BRANCH] }, /already allocated/],
    ['not allocated', { deallocate: [VAAL_PACT] }, /not allocated/],
    ['an unknown name', { allocate: ['No Such Passive'] }, /not found: "No Such Passive"/],
    ['a shared name', { allocate: ['Strength'] }, /matches \d+ nodes.*Pass the node id/],
  ] as Array<[string, PreviewPassiveTreeArgs, RegExp]>) checkRefused(await p.one(args, what), 1, why, what);
  log(`  ok (${pact.points.net} points to Vaal Pact, ${reasons.size} removed with ${BRANCH})`);
}

async function test4Masteries(session: BuildSession, p: Previewer): Promise<void> {
  log('4. Masteries (ConvertTreeMasteries.xml)');
  // Next to the tree, one point away, and still not to be allocated by itself: a mastery needs an effect.
  await session.loadBuild(readFileSync(path.join(testDir, 'fixtures', 'ConvertTreeMasteries.xml'), 'utf8'));
  const { graph: m } = await p.preview({ focus: [FREE_MASTERY], hops: 1 }, 'mastery');
  const mastery = byId(m, FREE_MASTERY);
  const neighbours = m.edges.filter((e) => e.includes(FREE_MASTERY)).map(([a, b]) => byId(m, a === FREE_MASTERY ? b : a));
  assert(neighbours.some((n) => n.allocated) && mastery.reachable && mastery.pathCost === 1, `mastery next to the tree: ${short(mastery)}`);
  assert(/is a mastery; pass it in `masteries` as \{ node, effect \}/.test(mastery.legalRefusal ?? ''), `mastery: ${mastery.legalRefusal}`);
  checkRefused(await p.one({ allocate: [FREE_MASTERY] }, 'a bare mastery'), 1, /is a mastery; pass it in `masteries`/, 'a bare mastery');

  const added = await p.one({ masteries: [{ node: FREE_MASTERY, effect: LOW_LIFE }] }, 'allocate a mastery');
  assert(added.added.length === 1 && added.added[0].id === FREE_MASTERY && added.added[0].type === 'Mastery' && added.points.net === 1, `mastery: ${short(added.added)}`);
  assert(added.masteries.length === 1 && added.masteries[0].effect === LOW_LIFE && added.masteries[0].previousEffect === undefined && /Low Life/.test(added.masteries[0].stats ?? ''), `effect: ${short(added.masteries)}`);
  const switched = await p.one({ masteries: [{ node: TAKEN_MASTERY, effect: 'You count as on Low Life while at 55% of maximum Life or below' }] }, 'switch an effect by its text');
  assert(switched.added.length === 0 && switched.points.net === 0 && switched.masteries[0].effect === LOW_LIFE && switched.masteries[0].previousEffect === MAX_LIFE, `switched: ${short(switched.masteries)}`);
  const same = await p.one({ masteries: [{ node: TAKEN_MASTERY, effect: MAX_LIFE }] }, 'the effect it has');
  assert(same.masteries.length === 0 && same.applySteps.length === 0 && same.caveats.includes('The proposal changes nothing'), `unchanged: ${short(same)}`);
  checkRefused(await p.one({ masteries: [{ node: FREE_MASTERY, effect: MAX_LIFE }] }, 'a taken effect'), 1, /already chosen on mastery 12382/, 'a taken effect');
  // In one step the effect still counts as taken, as apply_changes says of the same variant; after a step of its own it is free.
  const variant = { deallocate: [TAKEN_MASTERY], masteries: [{ node: FREE_MASTERY, effect: MAX_LIFE }] };
  const { results } = await session.probe({ stats: ['Life'], variants: [variant] });
  const atOnce = await p.one(variant, 'an effect moved in one step');
  checkRefused(atOnce, 1, /already chosen on mastery 12382/, 'an effect moved in one step');
  assert(results[0].userError && results[0].error === atOnce.refusals![0], `evaluate_changes says ${results[0].error}`);
  const moved = (await p.preview({ proposals: [{ label: 'Move', steps: [{ deallocate: [TAKEN_MASTERY] }, { masteries: [{ node: FREE_MASTERY, effect: MAX_LIFE }] }] }] }, 'move an effect')).proposals![0];
  assert(moved.points.net === 0 && moved.removed[0].id === TAKEN_MASTERY && moved.added[0].id === FREE_MASTERY, `moved: ${short(moved)}`);
  await p.refused({ masteries: [{ node: TAKEN_MASTERY, effect: true as unknown as number }] }, /must be \{ node, effect \}/, 'a malformed effect');
  log('  ok');
}

async function test5Target(session: BuildSession, p: Previewer, fixtureXml: string): Promise<void> {
  log('5. The whole tree as `target`');
  await session.loadBuild(fixtureXml);
  const ids = (await session.getPassiveTree()).allocatedNodes.map((n) => n.id);
  const same = await p.one({ target: ids }, 'the tree as it is');
  assert(same.applySteps.length === 0 && same.points.net === 0, `the tree as it is: ${short(same)}`);

  const branch = (await p.one({ deallocate: [BRANCH] }, 'branch')).removed.map((n) => n.id);
  const target = [...ids.filter((id) => !branch.includes(id)), VAAL_PACT];
  const preview = await p.one({ target }, 'respec');
  const plan = await session.planRespec(target, true, ['Life']);
  deepStrictEqual([preview.joinOrder, preview.removed.map((n) => n.id)], [plan.added.map((n) => n.id), plan.removed.map((n) => n.id).sort((a, b) => a - b)], 'the respec plan_respec plans');
  assert(preview.points.after.used === plan.pointsAfter.totalPoints && preview.points.before.used === plan.pointsBefore.totalPoints, 'its points');

  // The way to a target runs through nodes the respec would remove: they are kept instead.
  await session.allocateNodes(NEAR);
  const back = await p.one({ target: [...ids, BEHIND] }, 'removed nodes taken back');
  assert(back.joinOrder.length === 1 && back.joinOrder[0] === BEHIND && back.removed.length === 0, `the way is kept: ${short([back.added, back.removed])}`);
  await session.undoLastChange();

  checkRefused(await p.one({ target: [...ids, UNFLINCHING, 999_999] }, 'bad targets'), 1, /unknown nodes: 999999.*no path from the class start reaches: 1734/, 'bad targets');

  // Ascendancy: kept unless told otherwise.
  const main = ids.filter((id) => id !== 37127);
  assert((await p.one({ target: main }, 'keep')).removed.length === 0, 'the ascendancy is kept by default');
  const dropped = await p.one({ target: main, keepAscendancy: false }, 'keepAscendancy false');
  assert(dropped.removed.length === 1 && dropped.removed[0].pointCost === 'ascendancy' && dropped.points.ascendancyRefunded === 1 && dropped.points.net === 0, `ascendancy refund: ${short(dropped.removed)}`);

  // An Ascendant's options exclude each other: a conflict with what is kept is a refusal, not a failure.
  await session.newBuild({ className: 'Scion', ascendancy: 'Ascendant', level: 90 });
  await session.allocateNodes([DEADEYE]);
  checkRefused(await p.one({ target: [PATHFINDER] }, 'the other option, this one kept'), 1, /34567 was to be kept but is no longer allocated/, 'the other option, this one kept');
  checkRefused(await p.one({ target: [DEADEYE, PATHFINDER], keepAscendancy: false }, 'both options'), 1, /are options of the same choice; only one can be allocated/, 'both options');
  const late = (await p.preview({ proposals: [{ label: 'Late', steps: [{ allocate: ['Templar Ascendancy'] }, { target: [PATHFINDER] }] }] }, 'conflict after a change')).proposals![0];
  checkRefused(late, 2, /34567 was to be kept/, 'a conflict after a step that changed the tree');
  const swap = await p.one({ target: [PATHFINDER], keepAscendancy: false }, 'the other option instead');
  assert(swap.added[0]?.id === PATHFINDER && swap.removed.some((n) => n.id === DEADEYE) && swap.points.ascendancySpent === 0, `swap: ${short(swap)}`);
  const replaced = await p.one({ allocate: [PATHFINDER] }, 'allocating the other option');
  assert(replaced.removed.length === 1 && replaced.removed[0].id === DEADEYE && replaced.removed[0].reason === 'choiceReplaced', `replaced: ${short(replaced.removed)}`);
  log('  ok');
}

async function test6Mcp(server: Server, fixtureXml: string): Promise<void> {
  log('6. Over MCP: read only, rendering, arguments');
  await server.fails('preview_passive_tree', {}, /No build|load_build/, 'without a build');
  await server.call('load_build', { source: fixtureXml });
  const xml = await exported(server, 'poe1');

  const text = (await server.raw('preview_passive_tree', {})).content;
  assert(text.length === 1 && !text[0].text.includes('\n') && !text[0].text.includes('"background"'), 'one compact reply without the background');
  const { graph } = JSON.parse(text[0].text) as PreviewReply;
  checkGraph(graph, 'graph over MCP');
  assert(!existsSync(path.join(server.configDir, 'maps')), 'nothing is saved unasked');

  const { html, reply } = await assertSavedMap(server, { allocate: [VAAL_PACT], title: 'Reach <Vaal Pact>' }, 'render file');
  assert(reply.map.title === 'Reach <Vaal Pact>' && html.includes('<title>Reach &lt;Vaal Pact&gt;</title>'), `title: ${reply.map.title}`);
  const page = openPage(html);
  const details = page.show(VAAL_PACT);
  assert(details.includes('Vaal Pact') && details.includes('Not allocated \u2192 allocated') && page.text('legend').includes('Added12'), `the map shows the proposal: ${details}`);
  page.press('views', 'Current');
  assert(page.details().includes('Reachable for 12 points'), `Current on the map: ${page.details()}`);
  const again = await assertSavedMap(server, { allocate: [VAAL_PACT], title: 'Reach <Vaal Pact>' }, 'render file again');
  assert(again.reply.map.path === reply.map.path && readdirSync(path.dirname(reply.map.path)).length === 1, 'the same map is one file');

  const parts = (await server.raw('preview_passive_tree', { focus: ['Vaal Pact'], render: 'html' })).content;
  assert(parts.length === 2 && parts.every((c) => c.type === 'text'), `render html: ${parts.length} parts`);
  const inline = JSON.parse(parts[0].text);
  assert(inline.map.inline === true && inline.map.path === undefined && inline.map.bytes === Buffer.byteLength(parts[1].text) && inline.map.title === 'Witch (Occultist) \u2014 Passive Tree', `render html: ${short(inline.map)}`);
  assert(!parts[0].text.includes('"background"') && assertSelfContained(parts[1].text, 'render html').proposals.length === 0, 'render html: a graph');
  assert(readdirSync(path.dirname(reply.map.path)).length === 1, 'render html saves nothing');

  for (const [arg, value] of [['weaponSet', 1], ['attribute', 'dex'], ['attributes', []]] as const) {
    await server.fails('preview_passive_tree', { allocate: [NEAR[0]], [arg]: value }, new RegExp(`${arg}: PoE2 only`), `${arg} on PoE1`);
    await server.fails('preview_passive_tree', { proposals: [{ label: 'P', steps: [{ allocate: [NEAR[0]], [arg]: value }] }] }, new RegExp(`Proposal "P", step 1: ${arg}: PoE2 only`), `${arg} in a step on PoE1`);
  }
  await server.fails('preview_passive_tree', { masteries: [{ node: FREE_MASTERY, effect: true }] }, /Input validation error|Invalid/, 'effect: true');
  await server.fails('preview_passive_tree', { nodes: [1] }, /nodes/, 'an argument it does not have');
  await server.fails('preview_passive_tree', { proposals: [{ label: 'P', steps: [{ allocate: [1], hops: 2 }] }] }, /hops/, 'a step field it does not have');

  assert(await exported(server, 'poe1') === xml, 'the previews changed the build');
  await server.fails('undo_last_change', {}, /Nothing to undo/, 'the previews pushed to undo');
  log('  ok');
}

async function test7Parity(server: Server): Promise<void> {
  log('7. Over MCP: planner output in, exact calls out');
  const preview = async (args: object): Promise<TreeMapProposalPreview> => {
    const { proposals } = await server.call('preview_passive_tree', args) as PreviewReply;
    assert(proposals?.length === 1, `one proposal: ${proposals?.length}`);
    return proposals[0];
  };

  const plan = await server.call('plan_passive_points', { points: 6 });
  const planned = await preview(plan.applyChanges);
  deepStrictEqual(planned.joinOrder, plan.applyChanges.allocate, 'the planned nodes');
  assert(plan.pointsUsed > 1 && planned.points.net === plan.pointsUsed && planned.points.after.remaining === plan.pointsRemaining.after && planned.points.before.remaining === plan.pointsRemaining.before,
    `plan_passive_points: ${short(plan.pointsRemaining)} vs ${short(planned.points)}`);
  await assertStepsGivePreview(server, 'poe1', planned, 'plan_passive_points');

  const ids = [...(await allocated(server, 'poe1')).keys()];
  const branch = new Set((await preview({ deallocate: [BRANCH] })).removed.map((n) => n.id));
  const target = [...ids.filter((id) => !branch.has(id)), VAAL_PACT];
  const respec = await server.call('plan_respec', { target });
  assert(respec.applyChanges.allocate?.length > 0 && respec.applyChanges.deallocate?.length > 0, `plan_respec: ${short(respec.applyChanges)}`);
  for (const [what, p] of [['plan_respec applyChanges', await preview(respec.applyChanges)], ['the same target', await preview({ target })]] as const) {
    deepStrictEqual([p.points.before.used, p.points.after.used, p.points.net, p.points.spent, p.points.refunded, p.points.after.remaining],
      [respec.points.before, respec.points.after, respec.points.net, respec.points.spent, respec.points.refunded, respec.points.remaining], `${what}: points`);
    assert(p.removed.length === respec.removedCount && p.added.length === respec.addedCount, `${what}: ${p.removed.length} / ${p.added.length} nodes`);
    await assertStepsGivePreview(server, 'poe1', p, what);
  }

  // Everything else that gives calls: names, a removal, steps, more nodes than one call takes, masteries, options.
  await assertStepsGivePreview(server, 'poe1', await preview({ allocate: ['Vaal Pact'] }), 'by name');
  await assertStepsGivePreview(server, 'poe1', await preview({ deallocate: [BRANCH] }), 'a removal');
  await assertStepsGivePreview(server, 'poe1', await preview({ proposals: [{ label: 'Steps', steps: [{ deallocate: [BRANCH] }, { allocate: [VAAL_PACT] }, { deallocate: [VAAL_PACT] }] }] }), 'three steps');
  const reset = await preview({ target: [ids.find((id) => id !== VAAL_PACT && !branch.has(id))!], keepAscendancy: true });
  assert(reset.removed.length > 50 && reset.applySteps.length >= 1, `most of the tree goes: ${reset.removed.length}`);
  await assertStepsGivePreview(server, 'poe1', reset, 'most of the tree');

  await server.call('load_build', { source: readFileSync(path.join(testDir, 'fixtures', 'ConvertTreeMasteries.xml'), 'utf8') });
  await assertStepsGivePreview(server, 'poe1', await preview({ allocate: ['Blood Magic'], masteries: [{ node: FREE_MASTERY, effect: LOW_LIFE }] }), 'a mastery beside a node');
  await assertStepsGivePreview(server, 'poe1', await preview({ masteries: [{ node: TAKEN_MASTERY, effect: LOW_LIFE }] }), 'a switched effect');
  await assertStepsGivePreview(server, 'poe1', await preview({ proposals: [{ label: 'Move', steps: [{ deallocate: [TAKEN_MASTERY] }, { masteries: [{ node: FREE_MASTERY, effect: MAX_LIFE }] }] }] }), 'an effect moved');

  await server.call('new_build', { className: 'Scion', ascendancy: 'Ascendant', level: 90 });
  await server.call('allocate_nodes', { nodes: [DEADEYE] });
  await assertStepsGivePreview(server, 'poe1', await preview({ allocate: [PATHFINDER] }), 'an option replaced');
  await assertStepsGivePreview(server, 'poe1', await preview({ target: [PATHFINDER], keepAscendancy: false }), 'an option replaced by a respec');
  log(`  ok (plan of ${plan.pointsUsed} points, respec of -${respec.removedCount} +${respec.addedCount})`);
}

async function main(): Promise<void> {
  const { paths, fixturePath } = setupTestEnv();
  const fixtureXml = readFileSync(fixturePath, 'utf8');
  const onSession = async (): Promise<void> => {
    const bridge = new LuaBridge(paths, 60_000);
    try {
      const session = new BuildSession(bridge);
      await session.loadBuild(fixtureXml);
      // A build with an undo step of its own, so an entry taken away would show as well.
      await session.setConfigWithUndo({ enemyIsBoss: 'Pinnacle' });
      const p = previewer(session, bridge, 'poe1');
      await test1Graph(session, p);
      await test2Legality(bridge, p);
      await test3Proposals(session, p);
      await test4Masteries(session, p);
      await test5Target(session, p, fixtureXml);
    } finally {
      await bridge.shutdown();
    }
  };
  const overMcp = async (): Promise<void> => {
    const server = await startServer({ POB_PATH: paths.pobPath, LUAJIT_PATH: paths.luajitPath });
    try {
      await test6Mcp(server, fixtureXml);
      await test7Parity(server);
    } finally {
      await server.close();
    }
  };
  await onSession();
  await overMcp();
  log('ALL TESTS PASSED');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => {
  console.error('FAIL:', e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
