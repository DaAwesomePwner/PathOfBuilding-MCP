import type { Game } from './game.js';

/**
 * Shapes shared by the passive tree map: what `lua/tree-map.lua` answers
 * (`treeGraph`, `previewTreeProposal`) and what the HTML renderer
 * (`src/tree-map-html.ts`) draws. Weapon sets and attribute / choice nodes
 * exist on PoE2 only, mastery effects on PoE1 only.
 */

export interface TreeMapWeaponSetPoints {
  set1: number;
  set2: number;
  /** Only when the build has unlocked a third weapon set. */
  set3?: number;
  /** Points each set may use. */
  max: number;
}

export interface TreeMapPoints {
  used: number;
  max: number;
  /** Negative when the tree uses more points than the character has. */
  remaining: number;
  ascendancyUsed: number;
  ascendancyMax: number;
  weaponSets?: TreeMapWeaponSetPoints;
}

export interface TreeMapNode {
  id: number;
  name: string;
  /** PoB's node type: `ClassStart`, `AscendClassStart`, `Normal`, `Notable`, `Keystone`, `Socket`, `Mastery`. */
  type: string;
  x: number;
  y: number;
  group?: number;
  allocated: boolean;
  /** Left out for a node on the main tree (the trunk every weapon set shares). */
  weaponSet?: 1 | 2 | 3;
  ascendancyName?: string;
  attribute?: 'str' | 'dex' | 'int';
  choice?: string;
  /** Chosen mastery effect id. */
  effect?: number;
  isQuestReward?: true;
  isOnlyWeaponSet?: true;
  stats?: string[];
  /** Unallocated nodes: whether PoB can allocate it from the build's tree, and for how many points. */
  reachable?: boolean;
  pathCost?: number | null;
  /** Why PoB would refuse to allocate it. */
  legalRefusal?: string;
}

export interface TreeMapCluster {
  id: string;
  label: string;
  group?: number;
  x: number;
  y: number;
  points: number;
  addedPoints?: number;
  removedPoints?: number;
  /** 0 = main tree. */
  weaponSet?: 0 | 1 | 2 | 3;
  role?: string;
  nodes: number[];
  notables: string[];
}

export interface TreeMapFocusResolved {
  request: number | string;
  ids: number[];
  ambiguous?: boolean;
  note?: string;
}

/** The faint silhouette of the whole tree. */
export interface TreeMapBackground {
  /** `[id, x, y, kindCode]`; kindCode: `s` small, `N` notable, `K` keystone, `J` jewel socket, `M` mastery, `C` class start, `A` ascendancy. */
  nodes: Array<[number, number, number, string]>;
  edges: Array<[number, number]>;
}

export interface TreeMapGraphResponse {
  treeVersion: string;
  className: string;
  ascendancy: string | null;
  secondaryAscendancy: string | null;
  points: TreeMapPoints;
  /** The weapon set `reachable` / `pathCost` were worked out for. */
  perspectiveWeaponSet?: 1 | 2 | 3;
  focusResolved?: TreeMapFocusResolved[];
  nodes: TreeMapNode[];
  edges: Array<[number, number]>;
  clusters: TreeMapCluster[];
  truncated: boolean;
  omittedCount: number;
  caveats: string[];
  background?: TreeMapBackground;
}

export interface TreeMapChangeNode {
  id: number;
  name: string;
  type: string;
  /** Which budget the node is charged to. */
  pointCost: 'passive' | 'ascendancy' | 'none';
  ascendancyName?: string;
  weaponSet?: 1 | 2 | 3;
  attribute?: 'str' | 'dex' | 'int';
  choice?: string;
  via?: number;
  /** Removed nodes: why the node goes. */
  reason?: 'requested' | 'dependent' | 'weaponSetDisconnected' | 'choiceReplaced';
}

/** A node allocated before and after, in another weapon set (0 = main tree). */
export interface TreeMapWeaponSetMove {
  id: number;
  name: string;
  from: 0 | 1 | 2 | 3;
  to: 0 | 1 | 2 | 3;
}

export interface TreeMapRouteStep {
  id: number;
  name: string;
  alreadyAllocated?: boolean;
}

export interface TreeMapRoute {
  target: { id: number; name: string };
  weaponSet?: 1 | 2 | 3;
  /** From the allocated tree to the target, in order. */
  path: TreeMapRouteStep[];
  pointsAdded: number;
  promotedFromWeaponSet?: boolean;
}

/** One tool call that commits (part of) a proposal. */
export interface TreeMapApplyStep {
  tool: 'apply_changes' | 'allocate_nodes' | 'deallocate_nodes' | 'set_attribute_nodes';
  args: Record<string, unknown>;
}

export interface TreeMapProposalPreview {
  label: string;
  /** False when PoB refuses the proposal: `refusals` says why, the change lists are empty. */
  valid: boolean;
  refusals?: string[];
  failedStep?: number;
  unchanged?: boolean;
  points: {
    before: TreeMapPoints;
    after: TreeMapPoints;
    net: number;
    spent: number;
    refunded: number;
    ascendancySpent: number;
    ascendancyRefunded: number;
  };
  added: TreeMapChangeNode[];
  removed: TreeMapChangeNode[];
  weaponSetChanged: TreeMapWeaponSetMove[];
  attributeChanged: Array<{ id: number; name: string; from?: string; to?: string }>;
  masteries: Array<{ id: number; name: string; effect?: number; stats?: string; previousEffect?: number }>;
  /** Ids of the added nodes in the order they join the tree. */
  joinOrder: number[];
  routes: TreeMapRoute[];
  clusters: TreeMapCluster[];
  caveats: string[];
  applySteps: TreeMapApplyStep[];
  /** Every node allocated before or after, or on a route, and the links between them. */
  proposalNodes?: TreeMapNode[];
  proposalEdges?: Array<[number, number]>;
}

export interface TreeMapRenderPayload {
  game: Game;
  title: string;
  graph: TreeMapGraphResponse;
  /** None = the current tree alone; one = a diff; several = switchable alternatives. */
  proposals?: TreeMapProposalPreview[];
  /** Used in place of `graph.background`. */
  background?: TreeMapBackground;
}
