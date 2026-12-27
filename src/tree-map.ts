// preview_passive_tree: the passive tree around the build or a focus as a
// graph, and proposed changes previewed on it (routes, points, refusals, the
// tool calls that make them), optionally drawn as an interactive HTML map.
// The bridge's side is lua/tree-map.lua; BuildSession.previewPassiveTree runs
// it, and nothing is committed, pushed to undo or journaled.

import { z } from 'zod';
import type { BuildSession } from './build-session.js';
import { MAX_VARIANT_MASTERIES, MAX_VARIANT_NODES, nodeRef } from './evaluate-changes.js';
import { GAME_INFO, type Game } from './game.js';
import { attributeSchema, MAX_ATTRIBUTE_CHOICES, weaponSetSchema, type WeaponSet } from './poe2-tree.js';
import type { AttributeChoice, AttributeKey, ProbeMasteryChoice } from './probe.js';
import type { ToolRegistrar, ToolResponse } from './tool-registry.js';
import { renderTreeMapHtml } from './tree-map-html.js';
import { saveTreeMapHtml } from './tree-map-store.js';
import type {
  TreeMapChangeNode, TreeMapCluster, TreeMapFocusResolved, TreeMapGraphResponse, TreeMapNode, TreeMapProposalPreview, TreeMapRoute,
} from './tree-map-types.js';
import { MAX_RESPEC_TARGET } from './tree-plan.js';
import { UserError } from './validation.js';

type NodeRef = number | string;

const MAX_FOCUS = 20;
const MAX_HOPS = 6;
const MIN_NODES = 10;
const MAX_NODES = 400;
const MAX_PROPOSALS = 6;
const MAX_STEPS = 10;
/** Most proposal nodes the graph is asked to show (the bridge's limit). */
const MAX_EXTRA_NODES = 400;

/** One step of a proposal: node changes (removals first), or `target`, the whole tree to end up with. */
export interface TreeMapStep {
  allocate?: NodeRef[];
  deallocate?: NodeRef[];
  masteries?: ProbeMasteryChoice[];
  weaponSet?: WeaponSet;
  attribute?: AttributeKey;
  attributes?: AttributeChoice[];
  target?: NodeRef[];
  keepAscendancy?: boolean;
}

export interface TreeMapProposal {
  label: string;
  steps: TreeMapStep[];
}

export interface PreviewPassiveTreeOptions {
  focus?: NodeRef[];
  hops?: number;
  maxNodes?: number;
  includeAscendancy?: boolean;
  /** PoE2: the weapon set `reachable` / `pathCost` of the graph are worked out for. */
  weaponSet?: WeaponSet;
  proposals?: TreeMapProposal[];
  /** Also read the silhouette of the whole tree, for a map. */
  includeBackground?: boolean;
}

export interface PreviewPassiveTreeResult {
  graph: TreeMapGraphResponse;
  proposals?: TreeMapProposalPreview[];
}

// ---------------------------------------------------------------------------
// Bridge replies
// ---------------------------------------------------------------------------

/** A list from the bridge: an empty Lua table arrives as `{}`. */
function list<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function mapNodes(value: unknown): TreeMapNode[] {
  return list<TreeMapNode>(value).map((n) => (n.stats === undefined ? n : { ...n, stats: list<string>(n.stats) }));
}

function mapClusters(value: unknown): TreeMapCluster[] {
  return list<TreeMapCluster>(value).map((c) => ({ ...c, nodes: list<number>(c.nodes), notables: list<string>(c.notables) }));
}

/** The bridge names its own argument; the caller knows only the proposals. */
function graphCaveat(text: string): string {
  return text.replace(/^extraNodeIds not on the build's tree: /, 'Proposal nodes the current tree does not have, so the graph leaves them out: ');
}

/** `treeGraph`'s reply with every empty list as `[]` and missing ascendancies as null. */
export function normalizeTreeGraph(raw: object): TreeMapGraphResponse {
  const { ok: _ok, ...graph } = raw as TreeMapGraphResponse & { ok?: unknown };
  return {
    ...graph,
    ascendancy: graph.ascendancy ?? null,
    secondaryAscendancy: graph.secondaryAscendancy ?? null,
    ...(graph.focusResolved !== undefined
      ? { focusResolved: list<TreeMapFocusResolved>(graph.focusResolved).map((f) => ({ ...f, ids: list<number>(f.ids) })) }
      : {}),
    nodes: mapNodes(graph.nodes),
    edges: list(graph.edges),
    clusters: mapClusters(graph.clusters),
    caveats: list<string>(graph.caveats).map(graphCaveat),
    ...(graph.background !== undefined ? { background: { nodes: list(graph.background.nodes), edges: list(graph.background.edges) } } : {}),
  };
}

/** `previewTreeProposal`'s reply with every empty list as `[]`. */
export function normalizeTreeProposal(raw: object): TreeMapProposalPreview {
  const { ok: _ok, ...preview } = raw as TreeMapProposalPreview & { ok?: unknown };
  return {
    ...preview,
    ...(preview.refusals !== undefined ? { refusals: list<string>(preview.refusals) } : {}),
    added: list<TreeMapChangeNode>(preview.added),
    removed: list<TreeMapChangeNode>(preview.removed),
    weaponSetChanged: list(preview.weaponSetChanged),
    attributeChanged: list(preview.attributeChanged),
    masteries: list(preview.masteries),
    joinOrder: list(preview.joinOrder),
    routes: list<TreeMapRoute>(preview.routes).map((r) => ({ ...r, path: list(r.path) })),
    clusters: mapClusters(preview.clusters),
    caveats: list(preview.caveats),
    applySteps: list(preview.applySteps),
    proposalNodes: mapNodes(preview.proposalNodes),
    proposalEdges: list(preview.proposalEdges),
  };
}

/** The nodes the proposals change, then those on their routes: what the graph shows first. */
export function proposalNodeIds(previews: TreeMapProposalPreview[]): number[] {
  const ids = new Set<number>();
  for (const p of previews) {
    for (const row of [...p.added, ...p.removed, ...p.weaponSetChanged, ...p.attributeChanged, ...p.masteries]) ids.add(row.id);
  }
  for (const p of previews) {
    for (const route of p.routes) for (const step of route.path) ids.add(step.id);
  }
  return [...ids].slice(0, MAX_EXTRA_NODES);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

// What cannot be combined, or belongs to the other game, is refused when it is
// given at all, an empty list too; only whether a step changes anything counts entries.
const CHANGE_FIELDS = ['allocate', 'deallocate', 'masteries', 'attributes'] as const;
/** The top-level fields of a single proposal; `weaponSet` alone only picks the graph's perspective. */
const SHORTHAND_FIELDS = [...CHANGE_FIELDS, 'attribute', 'target', 'keepAscendancy'] as const;

/** Refuse what the game does not have, and what a step cannot combine; `at` names the step in errors. */
function checkStep(step: TreeMapStep, at: string): TreeMapStep {
  if (step.target === undefined) {
    if (step.keepAscendancy !== undefined) throw new UserError(`${at}keepAscendancy only applies to \`target\``);
    if (!CHANGE_FIELDS.some((key) => (step[key]?.length ?? 0) > 0)) throw new UserError(`${at}nothing to change: give allocate, deallocate, masteries, attributes or target`);
  } else {
    const extra = [...CHANGE_FIELDS, 'weaponSet' as const, 'attribute' as const].filter((key) => step[key] !== undefined);
    if (extra.length > 0) {
      throw new UserError(`${at}\`target\` is the whole tree to end up with and cannot be combined with ${extra.join(', ')}; use a separate step in \`proposals\``);
    }
    if (step.target.length === 0) throw new UserError(`${at}target needs at least one node`);
  }
  // Empty lists change nothing.
  return Object.fromEntries(
    Object.entries(step).filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0)),
  ) as TreeMapStep;
}

function checkGame(step: TreeMapStep, game: Game, at: string): void {
  if (game === 'poe2') {
    if (step.masteries !== undefined) throw new UserError(`${at}masteries are PoE1 only: the Path of Exile 2 passive tree has no masteries`);
    return;
  }
  const given = (['weaponSet', 'attribute', 'attributes'] as const).filter((key) => step[key] !== undefined);
  if (given.length > 0) {
    throw new UserError(`${at}${given.join(', ')}: PoE2 only, as the Path of Exile 1 passive tree has no weapon-set passives or attribute nodes; leave ${given.length > 1 ? 'them' : 'it'} out`);
  }
}

/** The proposals a call describes: `proposals`, the single one of the top-level change fields, or none. */
export function proposalsOf(args: PreviewPassiveTreeArgs, game: Game): TreeMapProposal[] {
  const { allocate, deallocate, masteries, weaponSet, attribute, attributes, target, keepAscendancy } = args;
  const single: TreeMapStep = { allocate, deallocate, masteries, weaponSet, attribute, attributes, target, keepAscendancy };
  checkGame(single, game, '');
  const given = SHORTHAND_FIELDS.filter((key) => single[key] !== undefined);
  if (args.proposals !== undefined) {
    if (given.length > 0) throw new UserError(`Pass either \`proposals\` or ${given.join(', ')} at the top level, not both: put those changes in a step of a proposal`);
    return args.proposals.map(({ label, steps }) => ({
      label,
      steps: steps.map((step, i) => {
        const at = `Proposal "${label}", step ${i + 1}: `;
        checkGame(step, game, at);
        return checkStep(step, at);
      }),
    }));
  }
  if (given.length === 0) return [];
  return [{ label: 'Proposal', steps: [checkStep(single, '')] }];
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

export interface PreviewPassiveTreeArgs extends TreeMapStep {
  focus?: NodeRef[];
  hops?: number;
  maxNodes?: number;
  includeAscendancy?: boolean;
  proposals?: TreeMapProposal[];
  render?: 'none' | 'file' | 'html';
  title?: string;
}

function defaultTitle(graph: TreeMapGraphResponse, game: Game, preview: boolean): string {
  const who = graph.className ? `${graph.className}${graph.ascendancy ? ` (${graph.ascendancy})` : ''}` : GAME_INFO[game].label;
  return `${who} — Passive Tree${preview ? ' Preview' : ''}`;
}

/** A failed write says nothing about the build, so it is not reported as an internal error. */
function saveMap(html: string): string {
  try {
    return saveTreeMapHtml(html);
  } catch (error) {
    throw new UserError(`The map could not be saved: ${error instanceof Error ? error.message : String(error)}. The build is unchanged; \`render: "html"\` returns the map without a file.`);
  }
}

export async function previewPassiveTree(session: BuildSession, args: PreviewPassiveTreeArgs, game: Game): Promise<object> {
  const render = args.render ?? 'none';
  const requested = proposalsOf(args, game);
  const single = args.proposals === undefined && requested.length > 0;
  const { graph, proposals: previews } = await session.previewPassiveTree({
    focus: args.focus,
    hops: args.hops,
    maxNodes: args.maxNodes,
    includeAscendancy: args.includeAscendancy,
    // A single proposal's weapon set may be one that only the proposal unlocks.
    weaponSet: single ? undefined : args.weaponSet,
    proposals: requested,
    includeBackground: render !== 'none',
  });

  // A preview does not make its game the active one, so every call names it (beside `variant`, not in it).
  const proposals = previews?.map((p) => ({ ...p, applySteps: p.applySteps.map((step) => ({ ...step, args: { ...step.args, game } })) }));

  // What only the drawing needs stays out of the model's context.
  const { background: _background, ...graphReply } = graph;
  const reply = {
    game,
    graph: graphReply,
    ...(proposals ? { proposals: proposals.map(({ proposalNodes: _nodes, proposalEdges: _edges, ...rest }) => rest) } : {}),
  };
  if (render === 'none') return reply;

  const title = args.title ?? defaultTitle(graph, game, proposals !== undefined);
  const html = renderTreeMapHtml({ game, title, graph, ...(proposals ? { proposals } : {}) });
  const map = { bytes: Buffer.byteLength(html, 'utf8'), title, proposals: proposals?.length ?? 0 };
  if (render === 'file') return { ...reply, map: { path: saveMap(html), ...map } };
  const parts: ToolResponse = {
    content: [
      { type: 'text', text: JSON.stringify({ ...reply, map: { ...map, inline: true } }) },
      { type: 'text', text: html },
    ],
  };
  return parts;
}

// Each of these is twice in the definition (top level and steps); only the top level describes them.
const nodeList = z.array(nodeRef).max(MAX_VARIANT_NODES);
const targetList = z.array(nodeRef).max(MAX_RESPEC_TARGET);
const effectOrOption = z.union([z.number().int(), z.string().min(1).max(300)]);
const masteryList = z.array(z.strictObject({ node: nodeRef, effect: effectOrOption })).max(MAX_VARIANT_MASTERIES);
const attributeList = z.array(z.strictObject({ node: z.number().int(), attribute: effectOrOption })).max(MAX_ATTRIBUTE_CHOICES);

const treeStepSchema = z.strictObject({
  allocate: nodeList.optional(),
  deallocate: nodeList.optional(),
  masteries: masteryList.optional(),
  weaponSet: weaponSetSchema.optional(),
  attribute: attributeSchema.optional(),
  attributes: attributeList.optional(),
  target: targetList.optional(),
  keepAscendancy: z.boolean().optional(),
});

export function registerTreeMap(tools: ToolRegistrar): void {
  tools.engine<PreviewPassiveTreeArgs>(
    'preview_passive_tree',
    {
      description:
        'Preview passive tree changes: routes, points, what a removal takes along, refusals (`valid: false`) and the calls to make them (`applySteps`). The build is not changed. ' +
        'Takes `applyChanges` of plan_passive_points or plan_respec as its arguments. Gives no stats: use evaluate_changes. ' +
        'Without changes: only `graph`, the tree around the build or `focus`. A link in `edges` is no permission to allocate: read `reachable`, `pathCost`, `legalRefusal`.',
      inputSchema: {
        focus: z.array(nodeRef).min(1).max(MAX_FOCUS).optional().describe('Show the surroundings of these ids or exact names (default: of the allocated tree).'),
        hops: z.number().int().min(0).max(MAX_HOPS).optional().describe('Links outwards (default 2, with `focus` 3).'),
        maxNodes: z.number().int().min(MIN_NODES).max(MAX_NODES).optional().describe('Default 160.'),
        includeAscendancy: z.boolean().optional().describe('Default true.'),
        allocate: nodeList.optional().describe('This and the next five are as in evaluate_changes.'),
        deallocate: nodeList.optional(),
        masteries: masteryList.optional().describe('[PoE1 only]'),
        weaponSet: weaponSetSchema.optional().describe('[PoE2 only] Without `allocate`: the set `pathCost` is for.'),
        attribute: attributeSchema.optional().describe('[PoE2 only]'),
        attributes: attributeList.optional().describe('[PoE2 only]'),
        target: targetList.optional().describe('Instead of those: the whole tree to end up with, as in plan_respec.'),
        keepAscendancy: z.boolean().optional().describe('With `target` (default true).'),
        proposals: z
          .array(z.strictObject({ label: z.string().min(1).max(80), steps: z.array(treeStepSchema).min(1).max(MAX_STEPS) }))
          .min(1)
          .max(MAX_PROPOSALS)
          .optional()
          .describe('Instead of the change fields above: alternatives, each from the current tree, its steps in order.'),
        render: z.enum(['none', 'file', 'html']).optional().describe('Interactive map for the user: "file" saves it (`map.path`), "html" returns the long HTML. Default "none".'),
        title: z.string().min(1).max(120).optional().describe('Of the map.'),
      },
    },
    (args, session, { game }) => previewPassiveTree(session, args, game),
  );
}
