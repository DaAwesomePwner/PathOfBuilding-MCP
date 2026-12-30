import { AsyncLocalStorage } from 'node:async_hooks';
import type { WeaponSet } from './poe2-tree.js';
import { encodeBuildCode, resolveBuildSource } from './build-source.js';
import { appliedButFailed, carriedWithoutChanges, engineRestarted } from './engine-messages.js';
import { BuildInfo, EngineCommandError, FixedCampaignReward, LuaBridge, Stats } from './lua-bridge.js';
import { normalizeCalcs, type SkillCalcs } from './compare-calcs.js';
import type { Game } from './game.js';
import { findOptimalLinks, type OptimalLinksResult } from './link-search.js';
import { familyMates, POE2_MAX_LINK_SLOTS, poe2DefaultLevels, supersedeReport } from './poe2-skills.js';
import {
  HIT_CHECK_STATS, POE2_DIAGNOSTIC_EXTRA_STATS, hitChecksThatMatter, type HitInflictedDPS, runPoE2DefenseDiagnostics, runPoE2OffenseDiagnostics, runPoE2QoLDiagnostics, runPoE2ResourceDiagnostics,
  runPoE2CampaignDiagnostics, runPoE2WeaponDiagnostics,
} from './poe2-diagnostics.js';
import { POE2_BUFF_KEY_MAP, POE2_SCENARIO_PRESETS, stillCount, type ScenarioPreset } from './poe2-presets.js';
import {
  checkVariant,
  committedFingerprint,
  fingerprintDiff,
  joinNotes,
  projectileDpsNote,
  runProbe,
  variantChunks,
  withoutNulls,
  type AttributeChoice,
  type AttributeKey,
  type TreeAllocOptions,
  type ProbeGemChange,
  type ProbeMasteryChoice,
  type ProbeRequest,
  type ProbeResponse,
  type ProbeVariant,
  type ProbeVariantResult,
  type ProjectileDpsInfo,
} from './probe.js';
import { toNumber } from './stat-values.js';
import { DEFAULT_MAX_POINTS, findBestNextNodes, findWorstAllocatedNodes, type RankBy, type TreeSearchResult } from './tree-search.js';
import {
  normalizeTreeGraph,
  normalizeTreeProposal,
  proposalNodeIds,
  type PreviewPassiveTreeOptions,
  type PreviewPassiveTreeResult,
} from './tree-map.js';
import type { TreeMapProposalPreview } from './tree-map-types.js';
import {
  MAX_RESPEC_TARGET,
  planPassivePoints,
  validatePlanOptions,
  type PlanPointsOptions,
  type PlanPointsResult,
  type RespecRaw,
} from './tree-plan.js';
import { topTradeMods, type ModLineCheck, type SuggestedMod } from './stat-weights.js';
import type { ItemDataCommand } from './item-data.js';
import { findBestForSlot, validateSlotSearch, type ProbeClass, type SlotSearchLimits, type SlotSearchOptions, type SlotSearchResult } from './slot-search.js';
import type { TradeModsResult, TradeQueryRaw } from './trade-search.js';
import { DEFAULT_STAT_WEIGHTS, WICKERMAN_SLOTS, type VisceraCandidate, type VisceraRanking } from './trade-search-schema.js';
import { tradeQueryCommand } from './trade-search-command.js';
import {
  foldSameMods, upgradePotential, type PotentialLimits, type PotentialResult, type UpgradeBenchmark, type UpgradeGain,
} from './upgrade-potential.js';
import { UserError, normalizeItemText } from './validation.js';

/**
 * Bridge timeout for a trade query (one calculation per candidate mod).
 * Measured 1-1.5s per slot on the OccVortex fixture; 90s leaves ~60x headroom
 * for heavy builds without running far past common 60s MCP client timeouts,
 * since a bridge timeout kills the engine and counts as a crash-breaker strike.
 */
const TRADE_QUERY_TIMEOUT_MS = 90_000;

/** Different passive node names one evaluate_changes call may use (each unknown one is a bridge lookup). */
export const MAX_NODE_NAMES = 200;
/** Candidates listed in an ambiguous-name error. */
const MAX_LISTED_MATCHES = 12;

interface NodeMatch {
  id: number;
  name: string;
  type: string;
  allocated: boolean;
  /** Unallocated: passive points of its path from the allocated tree. */
  points?: number;
}

/**
 * Resolves passive node names (case-insensitive, as PoB's node names) to ids
 * for simulate_passive_change and evaluate_changes. The index holds every
 * allocated node and every unallocated node a path from the allocated tree
 * reaches (ascendancy nodes, masteries and class starts excepted), read once
 * per call and only when a name is given. A name is resolved among the nodes
 * the change can apply to (unallocated ones to allocate, allocated ones to
 * deallocate): exactly one is used; several are a UserError listing their
 * ids. When none of that kind match, a single match of the other kind is used
 * (so the engine reports e.g. "already allocated") and several are an error;
 * a name the index lacks is looked up with getNodeInfo (one node).
 */
class NodeNameResolver {
  private index?: Map<string, NodeMatch[]>;
  private readonly single = new Map<string, number | null>();

  constructor(private readonly send: <T>(command: object) => Promise<T>) {}

  private async loadIndex(): Promise<Map<string, NodeMatch[]>> {
    if (this.index) return this.index;
    const index = new Map<string, NodeMatch[]>();
    const add = (m: NodeMatch): void => {
      const key = m.name.toLowerCase();
      if (key === '') return;
      const list = index.get(key) ?? [];
      list.push(m);
      index.set(key, list);
    };
    const allocated = await this.send<{ nodes: TreeNodeInfo[] }>({ cmd: 'getAllocatedNodesDetailed' });
    for (const n of allocated.nodes ?? []) add({ id: n.id, name: n.name, type: n.type, allocated: true });
    const reachable = await this.send<{ nodes: Array<{ id: number; name: string; type: string; points: number }> }>({
      cmd: 'probe',
      candidates: 'allocate',
      maxPoints: 10_000,
    });
    for (const n of reachable.nodes ?? []) add({ id: n.id, name: n.name, type: n.type, allocated: false, points: n.points });
    this.index = index;
    return index;
  }

  async resolve(ref: string | number, mode: 'allocate' | 'deallocate'): Promise<number> {
    if (typeof ref === 'number') return ref;
    const matches = (await this.loadIndex()).get(ref.toLowerCase()) ?? [];
    const relevant = matches.filter((m) => m.allocated === (mode === 'deallocate'));
    if (relevant.length === 1) return relevant[0].id;
    if (relevant.length > 1) throw ambiguousName(ref, relevant);
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) throw ambiguousName(ref, matches);
    const key = ref.toLowerCase();
    if (!this.single.has(key)) {
      const res = await this.send<{ node: TreeNodeInfo | null }>({ cmd: 'getNodeInfo', name: ref });
      this.single.set(key, res.node ? res.node.id : null);
    }
    const id = this.single.get(key);
    if (id === null || id === undefined) throw new UserError(`Passive node not found: "${ref}"`);
    return id;
  }

  async resolveAll(refs: Array<string | number>, mode: 'allocate' | 'deallocate'): Promise<number[]> {
    const ids: number[] = [];
    for (const ref of refs) ids.push(await this.resolve(ref, mode));
    return ids;
  }
}

function ambiguousName(ref: string, matches: NodeMatch[]): UserError {
  const sorted = [...matches].sort((a, b) => (a.points ?? 0) - (b.points ?? 0) || a.id - b.id);
  const listed = sorted.slice(0, MAX_LISTED_MATCHES).map((m) =>
    `${m.id} (${m.allocated ? 'allocated' : `unallocated, ${m.points} point${m.points === 1 ? '' : 's'} away`}, ${m.type})`,
  );
  const more = sorted.length > listed.length ? ` and ${sorted.length - listed.length} more` : '';
  return new UserError(
    `Passive node name "${ref}" matches ${matches.length} nodes: ` +
      `${listed.join(', ')}${more}. Pass the node id instead.`,
  );
}

/** A probe variant with its passive node names resolved to ids (probeNamed, classifyProbe). */
async function resolveNamedVariant(resolver: NodeNameResolver, named: NamedProbeVariant): Promise<ProbeVariant> {
  const { allocate, deallocate, ...rest } = named;
  const variant: ProbeVariant = { ...rest };
  const allocIds = allocate && (await resolver.resolveAll(allocate, 'allocate'));
  const deallocIds = deallocate && (await resolver.resolveAll(deallocate, 'deallocate'));
  if (allocIds !== undefined) variant.allocate = allocIds;
  if (deallocIds !== undefined) variant.deallocate = deallocIds;
  return variant;
}

/**
 * The engine was restarted after a crash or timeout since the last tool call.
 * Thrown once, by the first locked call after the restart, which does nothing else.
 */
export class EngineRestartedError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = 'EngineRestartedError';
  }
}

export interface ItemSnapshot {
  slot: string;
  itemText: string | null;
  itemId: number | null;
  /** Its mod lines Path of Building does not count; left out when it counts them all. */
  ignoredMods?: string[];
}

/**
 * Item state of the active item set from the bridge's captureItemsState: the
 * item id in every non-socket equipment slot the engine has (weapon swap,
 * Ring 3, grafts, flasks, abyssal sockets included) and the build's item list
 * in order. Passive-tree jewel sockets are not in it: the tree state owns them.
 */
export interface ItemsState {
  weaponSet?: WeaponSet;
  useSecondWeaponSet?: boolean;
  unsetWeaponSet?: boolean;
  /** [slot name, item id] for every occupied non-socket slot. */
  slots: Array<[string, number]>;
  itemOrder: number[];
  /**
   * Identity token of each item in `itemOrder` (bridge-side, per item object):
   * a restore is refused, before anything changes, when an id no longer
   * names the item it named at capture: a snapshot taken before the engine
   * was restarted or the build was reloaded.
   */
  itemTokens: string[];
}

/** What the bridge's restoreItemsState found. */
export interface ItemsRestoreReport {
  exact: boolean;
  mismatches?: string[];
  /** Items added since the capture (probe items) that were deleted. */
  removedItemIds?: number[];
}

export interface TreeSnapshot {
  allocatedNodeIds: number[];
  /** Tree version the snapshot was taken on; restoring onto another version rebuilds the spec. */
  treeVersion: string;
  /**
   * Full spec state from the bridge's captureSpecState: nodes, mastery
   * selections, tattoos (hash overrides), socketed jewels, class,
   * ascendancies and tree version. Restored exactly by restoreTreeState.
   */
  state: SpecState;
}

/** What the bridge's restoreTreeState / verifyTreeState found after a restore. */
export interface TreeRestoreReport {
  exact: boolean;
  /** Wanted nodes PoB did not allocate. */
  missingNodeIds?: number[];
  /** Wanted cluster-jewel nodes whose subgraph does not exist (jewel missing). */
  pendingNodeIds?: number[];
  /** Allocated nodes the snapshot does not have. */
  extraNodeIds?: number[];
  /** Nodes PoB re-allocated on its own during the restore that were deallocated again. */
  correctedExtraNodeIds?: number[];
  /** Mastery, tattoo, jewel, class, ascendancy or tree-version differences. */
  mismatches?: string[];
}

/**
 * Run a what-if probe, then restore. A probe error (UserError or not) is
 * thrown unchanged when the restore succeeds. When the restore fails too, the
 * build may be left changed, so the result is always an internal (non-user)
 * error, reported with the "Internal error ... reset_build" advice; its text
 * holds both messages and the probe's error is the `cause`. A restore failure
 * after a successful probe is thrown as is.
 */
async function probeThenRestore<T>(probe: () => Promise<T>, restore: () => Promise<void>): Promise<T> {
  let result: T;
  try {
    result = await probe();
  } catch (probeError) {
    try {
      await restore();
    } catch (restoreError) {
      throw withRestoreFailure(probeError, restoreError);
    }
    throw probeError;
  }
  await restore();
  return result;
}

/** Keep transient load state out of the cached build info. */
function cachedBuildInfo(info: BuildInfo): BuildInfo {
  const { engineRestart: _note, campaign: _campaign, ...rest } = info;
  return rest;
}

function withRestoreFailure(probeError: unknown, restoreError: unknown): Error {
  const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const message = `${text(probeError)} (restoring the build afterwards also failed: ${text(restoreError)})`;
  return new Error(message, { cause: probeError });
}

function describeTreeMismatch(report: TreeRestoreReport): string {
  const ids = (list: number[]): string => list.slice(0, 10).join(', ') + (list.length > 10 ? ', ...' : '');
  const parts: string[] = [];
  if (report.missingNodeIds?.length) {
    parts.push(`${report.missingNodeIds.length} node(s) not allocated (${ids(report.missingNodeIds)})`);
  }
  if (report.pendingNodeIds?.length) {
    parts.push(`${report.pendingNodeIds.length} cluster node(s) without their jewel graph (${ids(report.pendingNodeIds)})`);
  }
  if (report.extraNodeIds?.length) {
    parts.push(`${report.extraNodeIds.length} extra node(s) allocated (${ids(report.extraNodeIds)})`);
  }
  if (report.mismatches?.length) {
    parts.push(report.mismatches.slice(0, 10).join('; ') + (report.mismatches.length > 10 ? '; ...' : ''));
  }
  return parts.join('; ') || 'unknown difference';
}

export interface ConfigSnapshot {
  input: Record<string, unknown>;
  /**
   * Set on the snapshot taken around a probe fallback or an apply_changes: the
   * engine remembered the committed config tables under this token, and only
   * this snapshot's restore (the fallback's restore, the rollback or undo of
   * that apply_changes) puts those very tables back.
   */
  token?: string;
  /** PoE2: the charm slots, which PoB may empty when a change lowers the charm limit (opaque; lua/poe2/items.lua). */
  charmSlots?: unknown;
}

export interface FullSnapshot {
  items: ItemsState;
  tree: TreeSnapshot;
  config: ConfigSnapshot;
  skills: SkillsSnapshot;
  stats: Stats;
}

/**
 * Opaque, JSON-safe state of a whole passive spec (tree version, class,
 * ascendancies, allocated nodes, masteries, jewels, tattoos) produced by the
 * bridge's captureSpecState and fed back to restoreSpecState.
 */
export type SpecState = Record<string, unknown>;

export type UndoEntry = (
  | { kind: 'full'; snapshot: FullSnapshot }
  | { kind: 'config'; snapshot: ConfigSnapshot }
  /** Tree-version change: restores the whole spec, version included. */
  | { kind: 'spec'; state: SpecState }
  /** Committed socket group edit (create / delete / main skill): restores every skill set exactly. */
  | { kind: 'skills'; snapshot: SkillsSnapshot }
  /**
   * allocate_nodes / deallocate_nodes / set_ascendancy: the tree exactly and every
   * skill set (a node added or removed may grant a socket group); items are untouched.
   */
  | { kind: 'treeSkills'; tree: TreeSnapshot; skills: SkillsSnapshot }
  /** set_character_level: the level and PoB's auto level mode before the change. */
  | { kind: 'level'; level: number; autoMode: boolean }
  /** set_flask_active: the slot's exact active flags before the change (slot, item set entry; bridge flag codes). */
  | { kind: 'flask'; slot: string; flags: [number, number] }
) & {
  /** Committed commands the bridge had recorded when the entry was taken; undoing it truncates back to that. */
  journal?: number;
};

export interface StatDelta {
  before: number | string | boolean | null | undefined;
  after: number | string | boolean | null | undefined;
  delta: number;
}

export type StatDiff = Record<string, StatDelta>;

/** An operation needs a build and none is loaded at its turn (see BuildSession.requireBuild). */
export class NoBuildLoadedError extends UserError {
  constructor() {
    super('No build loaded — call load_build or new_build first');
    this.name = 'NoBuildLoadedError';
  }
}

export class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const tryAcquire = (): void => {
        if (!this.locked) {
          this.locked = true;
          resolve(() => {
            this.locked = false;
            const next = this.queue.shift();
            if (next) next();
          });
        } else {
          this.queue.push(tryAcquire);
        }
      };
      tryAcquire();
    });
  }
}

export function computeDiff(before: Stats, after: Stats): StatDiff {
  const diff: StatDiff = {};
  const keys = new Set<string>([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const bRaw = before[key];
    const aRaw = after[key];
    const bNum = toNumber(bRaw);
    const aNum = toNumber(aRaw);
    if (bRaw !== aRaw || bNum !== aNum) {
      diff[key] = { before: bRaw, after: aRaw, delta: aNum - bNum };
    }
  }
  return diff;
}

export class BuildSession {
  private readonly bridge: LuaBridge;
  private readonly mutex = new AsyncMutex();
  /**
   * Set inside `requireBuild`: each operation is refused when no build is
   * loaded at its turn. `turn` releases the mutex the call already holds,
   * until its first operation takes it over (or it is given back).
   */
  private readonly buildRequired = new AsyncLocalStorage<{ turn: (() => void) | null }>();
  private readonly snapshots = new Map<string, { stats: Stats; timestamp: number }>();
  private readonly undoStack: UndoEntry[] = [];
  private readonly maxUndo: number;
  private configMetaCache: Map<string, ConfigVarMetadata> | null = null;
  private originalXML: string | null = null;
  private buildInfo: BuildInfo | null = null;
  /** Undo history was dropped by an engine restart (named when undo finds the stack empty). */
  private undoClearedByRestart = false;

  constructor(
    bridge: LuaBridge,
    options: { maxUndo?: number } = {},
  ) {
    this.bridge = bridge;
    this.maxUndo = options.maxUndo ?? 20;
  }

  // ------------------------------------------------------------------
  // Locking
  // ------------------------------------------------------------------

  /**
   * Serialise an engine operation. A dead engine is restarted only here,
   * before the operation starts (the restart reloads the last committed
   * build; the first call after it reports it and stops). While the operation
   * runs the bridge refuses to respawn, so a crash or timeout part-way
   * through fails the call instead of letting it continue, or roll back,
   * against a fresh engine.
   */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.takeTurn();
    try {
      await this.bridge.start();
      this.handleRespawnUnlocked();
      if (this.buildRequired.getStore() && !this.buildInfo) throw new NoBuildLoadedError();
      this.bridge.setRespawnHeld(true);
      try {
        return await fn();
      } finally {
        this.bridge.setRespawnHeld(false);
      }
    } finally {
      release();
    }
  }

  /**
   * Run `fn`, which works on the loaded build. It waits for operations already
   * queued (a load sent together with it) before looking for the build. Its
   * turn passes to its first operation, so a load queued behind the call
   * cannot get in between (an edit would land on the later build); when `fn`
   * does other work first, the turn is given back, so it never holds up other
   * calls. Each operation looks for the build again, since a load that ran in
   * between may have lost it. Without one: NoBuildLoadedError.
   */
  async requireBuild<T>(fn: () => Promise<T>): Promise<T> {
    const held: { turn: (() => void) | null } = { turn: await this.mutex.acquire() };
    const giveBack = (): void => {
      const release = held.turn;
      held.turn = null;
      release?.();
    };
    try {
      if (!this.buildInfo) throw new NoBuildLoadedError();
      const result = this.buildRequired.run(held, fn);
      setImmediate(giveBack);
      return await result;
    } finally {
      giveBack();
    }
  }

  /** The turn `requireBuild` already holds for this call, else the next one in the queue. */
  private async takeTurn(): Promise<() => void> {
    const held = this.buildRequired.getStore();
    const release = held?.turn;
    if (!held || !release) return this.mutex.acquire();
    held.turn = null;
    return release;
  }

  /** load_build / reset_build replace the whole build, so they skip the restart notice. */
  private async withLoadLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.takeTurn();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * After a respawn: undo entries refer to the old process (item identity
   * tokens, ids) and are dropped; labelled snapshots hold only stats and are
   * kept. Throws the one-time notice.
   */
  private handleRespawnUnlocked(): void {
    const report = this.bridge.takeRespawnReport();
    if (!report) return;
    const undoEntriesCleared = this.undoStack.length;
    this.undoStack.length = 0;
    this.undoClearedByRestart = true;
    this.configMetaCache = null;
    this.buildInfo = report.restored === 'build' ? (report.info ?? this.buildInfo) : null;
    throw new EngineRestartedError(
      engineRestarted({
        crashCount: report.crashCount,
        restored: report.restored,
        error: report.error,
        undoEntriesCleared,
        snapshotsKept: this.snapshots.size,
      }),
    );
  }

  /**
   * The build to carry over an engine swap (which already holds the gate
   * exclusively). Live engine: its export. Engine gone after a crash: the
   * accepted build XML if nothing was committed since; otherwise the engine
   * is restarted here (replaying the committed changes) just to export it.
   * When that is impossible (breaker open) or the build was already lost at
   * an earlier restart, the last accepted build is carried with a note
   * saying what is missing.
   */
  async exportForEngineSwap(): Promise<{ xml: string | null; note?: string }> {
    return this.withLoadLock(async () => {
      let rec = this.bridge.getRecoveryState();
      if (!this.bridge.isRunning() && !rec.lostError && rec.xml) {
        if (rec.committed === 0) return { xml: rec.xml };
        if (!this.bridge.isCircuitOpen()) {
          try {
            await this.bridge.start();
          } catch (e) {
            // The restart (or its replay) failed: carry what is known, say what is missing.
            console.error('[pob-mcp] restarting the engine to export the build for an engine swap failed:', (e as Error).message);
            return { xml: rec.xml, note: carriedWithoutChanges(rec.committed, 'restartFailed') };
          }
          this.bridge.takeRespawnReport(); // the swap result reports the restart itself
          rec = this.bridge.getRecoveryState();
        }
      }
      if (rec.lostError && rec.xml) {
        console.error('[pob-mcp] the build was lost at an earlier restart:', rec.lostError);
        return { xml: rec.xml, note: carriedWithoutChanges(-1, 'buildLost') };
      }
      if (!this.bridge.isRunning()) {
        if (!rec.xml) return { xml: null };
        return { xml: rec.xml, note: carriedWithoutChanges(rec.committed, 'breakerOpen') };
      }
      if (!this.buildInfo && !rec.xml) return { xml: null };
      const result = await this.bridge.send<{ ok: true; xml: string }>({ cmd: 'exportXML' });
      return { xml: result.xml };
    });
  }

  /**
   * Run the rest of a change the engine already applied (stats, build info,
   * the report), then commit it: push its undo entry and record its command
   * for replay after a crash. When the rest fails with the engine gone,
   * nothing is committed (the restarted engine will not have the change).
   * With the engine alive the change is in the live build, so it is
   * committed all the same (undo reverts it, a later crash restores it) and
   * the internal error says so.
   */
  private async commitAfterUnlocked<T>(entry: UndoEntry, journal: number, command: object, rest: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await rest();
    } catch (err) {
      if (!this.bridge.isRunning()) throw err;
      this.pushUndoEntryUnlocked(entry, journal);
      this.bridge.recordCommitted(command);
      throw new Error(appliedButFailed((err as Error).message), { cause: err });
    }
    this.pushUndoEntryUnlocked(entry, journal);
    this.bridge.recordCommitted(command);
    return result;
  }

  // ------------------------------------------------------------------
  // Build loading
  // ------------------------------------------------------------------

  async loadBuild(source: string): Promise<BuildInfo> {
    // Download and decode outside the lock: a slow pobb.in/pastebin fetch must
    // not block other engine calls. Only the engine load and state swap are serialised.
    // Recorded choice: concurrent loadBuild calls therefore finish in completion
    // order, not call order (a slow URL load started first can land after, and
    // replace, a build code loaded later).
    const xml = await resolveBuildSource(source);
    return this.withLoadLock(async () => (await this.replaceBuildUnlocked(xml)).info);
  }

  /**
   * Load a build XML as the session's build (load_build, new_build): the
   * bridge records it for crash recovery only once it is accepted; it becomes
   * reset_build's target, and undo history and stat snapshots are cleared.
   */
  private async replaceBuildUnlocked(xml: string): Promise<{ info: BuildInfo; newBuild?: NewBuildExpected }> {
    // `newBuild`: a new_build request's expected result (the bridge adds it to the load's info).
    const loaded = await this.bridge.loadBuildXML(xml).catch((error: unknown) => {
      if (error instanceof Error && this.bridge.getRecoveryState().lostError === error.message) {
        // This refusal lost the open build (see LuaBridge.loadBuildXML). Nothing is loaded any more: the undo entries belong to the lost build. reset_build still has its XML.
        this.buildInfo = null;
        this.undoStack.length = 0;
      }
      throw error;
    });
    const { newBuild, ...info } = loaded as BuildInfo & { newBuild?: NewBuildExpected };
    this.originalXML = xml;
    this.buildInfo = cachedBuildInfo(info);
    this.configMetaCache = null;
    this.undoStack.length = 0;
    this.undoClearedByRestart = false;
    this.snapshots.clear();
    return { info, newBuild };
  }

  /**
   * Start a blank build (new_build). The request goes to the bridge as the
   * build's XML (newBuildRequestXML), loaded exactly as load_build loads
   * XML: the bridge's loadXML checks the class, ascendancy, secondary
   * ascendancy, level and tree version against PoB's tree data and loads
   * the blank build it writes; a refusal changes nothing. So the recovery
   * baseline, the undo reset, the reset_build target (the request, which
   * gives the same blank build again) and the engineRestart note are
   * load_build's, and a respawn for it never replays the old build.
   */
  async newBuild(spec: NewBuildSpec): Promise<BuildInfo> {
    const xml = newBuildRequestXML(spec);
    return this.withLoadLock(async () => {
      const { info, newBuild: want } = await this.replaceBuildUnlocked(xml);
      const ext = info as BuildInfo & { secondaryAscendancy?: string };
      const got = { class: info.class, ascendancy: info.ascendancy, secondaryAscendancy: ext.secondaryAscendancy, level: info.level, treeVersion: info.treeVersion };
      const wrong = want ? (Object.keys(want) as Array<keyof NewBuildExpected>).filter((k) => (want[k] ?? null) !== (got[k] ?? null)) : ['build'];
      if (wrong.length > 0) {
        throw new Error(
          `new_build replaced the loaded build (undo history cleared), but Path of Building loaded it with a different ${wrong.join(', ')} ` +
            `(${JSON.stringify(got)}, expected ${JSON.stringify(want ?? null)})`,
        );
      }
      return info;
    });
  }

  async resetBuild(): Promise<BuildInfo> {
    if (!this.originalXML) throw new UserError('No build loaded — call load_build first');
    const xml = this.originalXML;
    // Same XML, so originalXML is unchanged (a new_build request gives the same blank build).
    return this.withLoadLock(async () => (await this.replaceBuildUnlocked(xml)).info);
  }

  /** True once a build has been loaded into this session. */
  hasBuild(): boolean {
    return this.buildInfo !== null;
  }

  async getBuildInfo(): Promise<BuildInfo> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    return this.buildInfo;
  }

  // ------------------------------------------------------------------
  // Stats
  // ------------------------------------------------------------------

  async getStats(): Promise<Stats> {
    return this.withLock(() => this.bridge.getStats());
  }

  /**
   * compare_builds' read of the loaded build (the bridge's read-only
   * `compareSnapshot`): build info, the given stat keys, allocated nodes,
   * items by slot, socket groups and the config input. `comparison` adds what
   * only compare_builds reads (rolled mod lines, node stats, ...), `itemText`
   * each item's text.
   */
  async compareSnapshot<T>(stats: string[], options: { gapContext?: boolean; comparison?: boolean; itemText?: boolean } = {}): Promise<T> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first, or pass `against` to compare two other builds');
    // `gapContext` (community_gap_report): also the weapon set in use and the allocated passive-tree sockets' kinds.
    return this.withLock(() => this.bridge.send<T>({ cmd: 'compareSnapshot', stats, ...options }));
  }

  /**
   * The bridge's `compareBuild`: another build (XML), read next to the loaded
   * one in this engine (compare_builds). Needs no loaded build.
   */
  async readCompareBuild<T>(command: { cmd: 'compareBuild'; xml: string; label: string; stats: string[]; comparison?: boolean; itemText?: boolean }): Promise<T> {
    return this.withLock(() => this.bridge.send<T>(command));
  }

  // ------------------------------------------------------------------
  // Item snapshot/restore
  // ------------------------------------------------------------------

  async snapshotSlot(slot: string): Promise<ItemSnapshot> {
    return this.withLock(() => this.snapshotSlotUnlocked(slot));
  }

  private async snapshotSlotUnlocked(slot: string): Promise<ItemSnapshot> {
    const result = await this.bridge.send<{
      ok: true;
      item: { slot: string; itemId: number; raw?: string | null; ignoredMods?: string[] };
    }>({ cmd: 'getItemInSlot', slot });
    const item = result.item;
    if (!item || !item.itemId || item.itemId === 0 || !item.raw) {
      return { slot, itemText: null, itemId: null };
    }
    return { slot, itemText: item.raw, itemId: item.itemId, ...(item.ignoredMods ? { ignoredMods: item.ignoredMods } : {}) };
  }

  async restoreSlot(snapshot: ItemSnapshot): Promise<void> {
    return this.withLock(() => this.restoreSlotUnlocked(snapshot));
  }

  /**
   * Put one slot back: re-select the snapshot's item id when the build still
   * holds that item, else (id gone or reused) equip the item text. Items added
   * since are not removed here; probes use the full item state instead.
   */
  private async restoreSlotUnlocked(snapshot: ItemSnapshot): Promise<void> {
    if (snapshot.itemId !== null) {
      const res = await this.bridge.send<{ ok: true; selected: boolean }>({
        cmd: 'selectItem',
        slot: snapshot.slot,
        itemId: snapshot.itemId,
        itemText: snapshot.itemText ?? undefined,
      });
      if (res.selected) return;
    }
    if (snapshot.itemText) {
      await this.bridge.send({
        cmd: 'equipItem',
        slot: snapshot.slot,
        itemText: snapshot.itemText,
      });
    } else {
      await this.bridge.send({ cmd: 'unequipItem', slot: snapshot.slot });
    }
  }

  private async captureItemsStateUnlocked(): Promise<ItemsState> {
    const result = await this.bridge.send<{ ok: true; state: ItemsState }>({ cmd: 'captureItemsState' });
    const state = result.state;
    if (!state || !Array.isArray(state.slots) || !Array.isArray(state.itemOrder) || !Array.isArray(state.itemTokens)) {
      throw new Error('captureItemsState returned a malformed item state');
    }
    return state;
  }

  /** Restore without judging the result (callers check `exact`). */
  private async restoreItemsStateUnlocked(state: ItemsState): Promise<ItemsRestoreReport> {
    return this.bridge.send<{ ok: true } & ItemsRestoreReport>({ cmd: 'restoreItemsState', state });
  }

  private assertItemsExact(report: ItemsRestoreReport): void {
    if (report.exact !== true) {
      const detail = (report.mismatches ?? []).slice(0, 10).join('; ') || 'unknown difference';
      throw new Error(`Item restore was not exact (${detail}); call reset_build to return to the loaded build`);
    }
  }

  /**
   * Restore the tree (which owns passive-tree jewel sockets), run `between`
   * (config), restore the item state (which deletes items added since, so the
   * tree must no longer reference them), re-check the tree once items are
   * back (restoring it again if an item change moved it), run `after`
   * (skills), and only then throw if the tree or the items are not exact.
   */
  private async restoreTreeAndItemsUnlocked(
    tree: TreeSnapshot,
    items: ItemsState,
    between?: () => Promise<void>,
    after?: () => Promise<void>,
  ): Promise<void> {
    // A snapshot whose item ids no longer name its items (taken before the
    // engine was restarted or the build was reloaded) is refused before the
    // tree, which holds jewel item ids, or anything else is touched.
    await this.bridge.send({ cmd: 'checkItemsState', state: items });
    // A tree the probe did not touch is left alone: re-importing it would
    // only reshuffle PoB's allocNodes table (and so the order of the exported
    // node list) and cost a recalculation.
    let treeReport = await this.verifyTreeUnlocked(tree);
    if (!treeReport.exact) treeReport = await this.restoreTreeStateUnlocked(tree);
    if (between) await between();
    const itemsReport = await this.restoreItemsStateUnlocked(items);
    if (treeReport.exact) treeReport = await this.verifyTreeUnlocked(tree);
    if (!treeReport.exact) treeReport = await this.restoreTreeStateUnlocked(tree);
    if (after) await after();
    this.assertTreeExact(treeReport);
    this.assertItemsExact(itemsReport);
  }

  async equipItem(slot: string, itemText: string): Promise<Stats> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; stats: Stats }>({
        cmd: 'equipItem',
        slot,
        itemText,
      });
      return result.stats;
    });
  }

  async unequipItem(slot: string): Promise<Stats> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; stats: Stats }>({
        cmd: 'unequipItem',
        slot,
      });
      return result.stats;
    });
  }

  // ------------------------------------------------------------------
  // Tree snapshot/restore
  // ------------------------------------------------------------------

  async snapshotTree(): Promise<TreeSnapshot> {
    return this.withLock(() => this.snapshotTreeUnlocked());
  }

  private async snapshotTreeUnlocked(): Promise<TreeSnapshot> {
    const result = await this.bridge.send<{
      ok: true;
      state: SpecState & { nodeIds?: unknown; treeVersion?: unknown };
    }>({ cmd: 'captureSpecState' });
    const { nodeIds, treeVersion } = result.state ?? {};
    if (!Array.isArray(nodeIds) || typeof treeVersion !== 'string') {
      throw new Error('captureSpecState returned a malformed tree state');
    }
    return { allocatedNodeIds: [...(nodeIds as number[])], treeVersion, state: result.state };
  }

  /** Restore a tree snapshot exactly; throws when the engine cannot reproduce it. */
  async restoreTree(snapshot: TreeSnapshot): Promise<void> {
    return this.withLock(() => this.restoreTreeUnlocked(snapshot));
  }

  private async restoreTreeUnlocked(snapshot: TreeSnapshot): Promise<void> {
    // An unchanged tree is left alone (see restoreTreeAndItemsUnlocked).
    if ((await this.verifyTreeUnlocked(snapshot)).exact) return;
    this.assertTreeExact(await this.restoreTreeStateUnlocked(snapshot));
  }

  /** Restore without judging the result (restoreAll checks again once items are back). */
  private async restoreTreeStateUnlocked(snapshot: TreeSnapshot): Promise<TreeRestoreReport> {
    const result = await this.bridge.send<{ ok: true } & TreeRestoreReport>({
      cmd: 'restoreTreeState',
      state: snapshot.state,
    });
    return result;
  }

  private async verifyTreeUnlocked(snapshot: TreeSnapshot): Promise<TreeRestoreReport> {
    return this.bridge.send<{ ok: true } & TreeRestoreReport>({
      cmd: 'verifyTreeState',
      state: snapshot.state,
    });
  }

  private assertTreeExact(report: TreeRestoreReport): void {
    if (report.exact !== true) {
      throw new Error(
        `Passive tree restore was not exact (${describeTreeMismatch(report)}); call reset_build to return to the loaded build`,
      );
    }
  }

  async allocNode(nodeId: number): Promise<Stats> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; stats: Stats }>({
        cmd: 'allocNode',
        nodeId,
      });
      return result.stats;
    });
  }

  async deallocNode(nodeId: number): Promise<Stats> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; stats: Stats }>({
        cmd: 'deallocNode',
        nodeId,
      });
      return result.stats;
    });
  }

  // ------------------------------------------------------------------
  // Config snapshot/restore
  // ------------------------------------------------------------------

  async snapshotConfig(): Promise<ConfigSnapshot> {
    return this.withLock(() => this.snapshotConfigUnlocked());
  }

  private async snapshotConfigUnlocked(): Promise<ConfigSnapshot> {
    const result = await this.bridge.send<{ ok: true; input: Record<string, unknown>; charmSlots?: unknown }>({
      cmd: 'getFullConfig',
    });
    // Bridge response is freshly JSON-parsed each send, so it cannot alias
    // PoB's live tables — no extra clone needed.
    return { input: result.input ?? {}, ...(result.charmSlots !== undefined ? { charmSlots: result.charmSlots } : {}) };
  }

  async restoreConfig(snapshot: ConfigSnapshot): Promise<void> {
    return this.withLock(() => this.restoreConfigUnlocked(snapshot));
  }

  private async restoreConfigUnlocked(snapshot: ConfigSnapshot): Promise<void> {
    await this.bridge.send({
      cmd: 'restoreConfig',
      input: snapshot.input,
      ...(snapshot.charmSlots !== undefined ? { charmSlots: snapshot.charmSlots } : {}),
      ...(snapshot.token !== undefined ? { token: snapshot.token } : {}),
    });
  }

  async setConfig(options: Record<string, unknown>): Promise<Stats> {
    return this.withLock(async () => {
      await this.validateConfigOptionsUnlocked(options);
      return this.bridge.setConfig(options);
    });
  }

  // ------------------------------------------------------------------
  // Full snapshot/restore
  // ------------------------------------------------------------------

  async snapshotAll(): Promise<FullSnapshot> {
    return this.withLock(() => this.snapshotAllUnlocked());
  }

  private async snapshotAllUnlocked(): Promise<FullSnapshot> {
    // One bridge round-trip for every equipment slot the engine has.
    const items = await this.captureItemsStateUnlocked();
    const tree = await this.snapshotTreeUnlocked();
    const config = await this.snapshotConfigUnlocked();
    const skills = await this.snapshotSkillsUnlocked();
    const stats = await this.bridge.getStats();
    return { items, tree, config, skills, stats };
  }

  async restoreAll(snapshot: FullSnapshot): Promise<void> {
    return this.withLock(() => this.restoreAllUnlocked(snapshot));
  }

  private async restoreAllUnlocked(snapshot: FullSnapshot): Promise<void> {
    // Order matters: restore tree first (cheap, atomic; it also puts socketed
    // jewels back, which PoB keeps on the spec and which the tree state alone
    // owns), then config, then items: every slot re-selects its snapshot item
    // id and items added since are deleted. Once items are back the tree is
    // checked again and, if an item change moved it (or the first pass could
    // not finish without them), restored a second time; a tree or item state
    // that still differs is an error, never a silent difference. Skills are
    // restored last because item changes may add or drop granted-skill
    // groups; the skills snapshot fully replaces the gem list.
    await this.restoreTreeAndItemsUnlocked(
      snapshot.tree,
      snapshot.items,
      () => this.restoreConfigUnlocked(snapshot.config),
      () => this.restoreSkillsUnlocked(snapshot.skills),
    );
  }

  // ------------------------------------------------------------------
  // Safe comparison
  // ------------------------------------------------------------------

  async withTemporaryChange<T>(
    changeFn: (bridge: LuaBridge) => Promise<T>,
  ): Promise<T> {
    return this.withLock(async () => {
      const snapshot = await this.snapshotAllUnlocked();
      return probeThenRestore(
        () => changeFn(this.bridge),
        () => this.restoreAllUnlocked(snapshot),
      );
    });
  }

  /**
   * Evaluate what-if variants (nodes, items, gems, config) through PoB's own
   * calculator without changing the build (see src/probe.ts). Records nothing
   * in the undo stack or the crash-recovery journal.
   */
  async probe(request: ProbeRequest): Promise<ProbeResponse> {
    return this.withLock(() => this.probeUnlocked(request));
  }

  /**
   * stat_weights (src/stat-weights.ts), under one lock: which lines PoB's mod
   * parser can use (`probe` with `parseModLines`), then one calculator variant
   * per usable line (`modLines`: the line's mods appended to a copy of the
   * config mod list, lua/probe.lua). `probe.results` has one entry per usable
   * line, in order. Changes nothing and records nothing.
   */
  async probeModLines(lines: string[], stats: string[]): Promise<{ checks: ModLineCheck[]; probe: ProbeResponse }> {
    return this.withLock(async () => {
      const parsed = await this.bridge.send<{ ok: true; lines: ModLineCheck[] }>({ cmd: 'probe', parseModLines: lines });
      const checks = lines.map((_, i) => parsed.lines?.[i] ?? { ok: false, reason: 'not checked' });
      const variants: Array<ProbeVariant & { modLines: string[] }> = lines
        .filter((_, i) => checks[i].ok)
        .map((line) => ({ modLines: [line] }));
      return { checks, probe: await this.probeUnlocked({ stats, variants }) };
    });
  }

  /** `itemMode` "plain" (lua/probe.lua): plain tree jewels and same-base weapons go through the calculator; suggest_upgrades only. */
  private probeUnlocked(request: ProbeRequest, itemMode?: 'plain'): Promise<ProbeResponse> {
    // A full-snapshot fallback runs snapshot -> probeCommit -> restore: the
    // probeCommit carries the snapshot's config token (see ConfigSnapshot).
    let fallbackToken: string | undefined;
    return runProbe(
      {
        send: (command) => {
          const { cmd, variants } = command as { cmd?: string; variants?: unknown };
          if (cmd === 'probe' && variants !== undefined && itemMode !== undefined) return this.bridge.send({ ...command, itemMode });
          return this.bridge.send(cmd === 'probeCommit' && fallbackToken !== undefined ? { ...command, configToken: fallbackToken } : command);
        },
        validateConfig: (options) => this.validateConfigOptionsUnlocked(options),
        snapshot: async () => {
          const snapshot = await this.snapshotAllUnlocked();
          fallbackToken = this.nextConfigToken();
          snapshot.config.token = fallbackToken;
          return snapshot;
        },
        restore: (snapshot) => this.restoreAllUnlocked(snapshot as FullSnapshot),
        snapshotTree: () => {
          fallbackToken = undefined;
          return this.snapshotTreeUnlocked();
        },
        restoreTree: (snapshot) => this.restoreTreeUnlocked(snapshot as TreeSnapshot),
        probeThenRestore,
      },
      request,
    );
  }

  /**
   * probe() whose variants may name passive nodes instead of giving ids, all
   * under one lock. Names resolve as in simulate_passive_change
   * (NodeNameResolver): a name several nodes share is refused with their ids.
   * A variant naming a node that does not exist, or an ambiguous name, gets a
   * user error and is not run; the others still are.
   */
  async probeNamed(request: Omit<ProbeRequest, 'variants'> & { variants: NamedProbeVariant[] }): Promise<ProbeResponse> {
    const names = new Set<string>();
    for (const v of request.variants) {
      for (const ref of [...(v.allocate ?? []), ...(v.deallocate ?? [])]) {
        if (typeof ref === 'string') names.add(ref.toLowerCase());
      }
    }
    if (names.size > MAX_NODE_NAMES) {
      throw new UserError(`${names.size} different node names in one call; at most ${MAX_NODE_NAMES} are allowed (pass node ids instead)`);
    }
    return this.withLock(async () => {
      const resolver = new NodeNameResolver((command) => this.bridge.send(command));
      const results: Array<ProbeVariantResult | undefined> = new Array(request.variants.length);
      const toRun: number[] = [];
      const resolved: ProbeVariant[] = [];
      for (let i = 0; i < request.variants.length; i++) {
        try {
          resolved.push(await resolveNamedVariant(resolver, request.variants[i]));
          toRun.push(i);
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          results[i] = { stats: {}, error: error.message, userError: true };
        }
      }
      const { variants: _variants, ...options } = request;
      const probed = await this.probeUnlocked({ ...options, variants: resolved });
      toRun.forEach((index, j) => {
        results[index] = probed.results[j];
      });
      return { ...probed, results: results.map((r) => r ?? { stats: {}, error: 'variant was not run' }) };
    });
  }

  /**
   * How probe() would run each variant, without running any (the bridge's
   * `probe` classifyOnly pass: validation only, nothing computed or changed):
   * `fallback` (a full recalculation) or refused (`error`, `userError`).
   * `stats`: those the variants will be asked for (one the calculator does
   * not give exactly rules the copy of the tree out).
   * Names resolve as in probeNamed. community_gap_report budgets its full
   * recalculations with it.
   */
  async classifyProbe(variants: NamedProbeVariant[], stats: string[] = []): Promise<ProbeClass[]> {
    return this.withLock(() => this.classifyProbeUnlocked(variants, undefined, stats));
  }

  private async classifyProbeUnlocked(variants: NamedProbeVariant[], itemMode?: 'plain', stats: string[] = []): Promise<ProbeClass[]> {
    const resolver = new NodeNameResolver((command) => this.bridge.send(command));
    const out: ProbeClass[] = new Array(variants.length);
    const toEngine: number[] = [];
    const checked: ProbeVariant[] = new Array(variants.length);
    for (let i = 0; i < variants.length; i++) {
      try {
        const v = await resolveNamedVariant(resolver, variants[i]);
        checked[i] = await checkVariant({ validateConfig: (o) => this.validateConfigOptionsUnlocked(o) }, v);
        toEngine.push(i);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        out[i] = { fallback: false, error: error.message, userError: true };
      }
    }
    for (const chunk of variantChunks(toEngine, checked)) {
      const res = await this.bridge.send<{ ok: true; results: Array<{ fallback?: boolean; error?: string; userError?: boolean }> }>({
        cmd: 'probe',
        ...(itemMode !== undefined ? { itemMode } : {}),
        classifyOnly: true,
        stats,
        variants: chunk.map((i) => checked[i]),
      });
      chunk.forEach((i, j) => {
        const raw = res.results?.[j] ?? {};
        out[i] = raw.error !== undefined ? { fallback: false, error: raw.error, userError: raw.userError === true } : { fallback: raw.fallback === true };
      });
    }
    return out;
  }

  /**
   * find_best_for_slot (src/slot-search.ts): the bridge lists the candidate
   * item texts, the probe engine measures them, all under one lock so every
   * row has the same baseline. Changes nothing and records nothing.
   */
  async findBestForSlot(opts: SlotSearchOptions, limits?: SlotSearchLimits): Promise<SlotSearchResult> {
    validateSlotSearch(opts);
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('find_best_for_slot');
      return findBestForSlot({ ...this.treeSearchDeps(), classify: (variants) => this.classifyProbeUnlocked(variants) }, opts, limits);
    });
  }

  /** The one result of a single-variant probe; any error but a user error is thrown. */
  private async probeOneUnlocked(tool: string, request: ProbeRequest): Promise<ProbeVariantResult> {
    const r = (await this.probeUnlocked(request)).results[0];
    if (r.error !== undefined && !r.userError) throw new Error(`${tool}: ${r.error}`);
    return r;
  }

  // ------------------------------------------------------------------
  // Probe helpers (partial-snapshot what-if queries)
  // ------------------------------------------------------------------

  /**
   * Probe helpers for what-if queries that mutate one subsystem and restore.
   * Each MUST be called inside a withLock block already (they call the
   * *Unlocked variants directly). Use them when only one snapshot domain
   * is needed — withTemporaryChange snapshots everything and is overkill
   * for a tree-only or skills-only probe.
   */
  private async withTreeProbeUnlocked<T>(fn: () => Promise<T>): Promise<T> {
    const snap = await this.snapshotTreeUnlocked();
    return probeThenRestore(fn, () => this.restoreTreeUnlocked(snap));
  }

  private async withSkillsProbeUnlocked<T>(fn: () => Promise<T>): Promise<T> {
    const snap = await this.snapshotSkillsUnlocked();
    return probeThenRestore(fn, () => this.restoreSkillsUnlocked(snap));
  }

  // ------------------------------------------------------------------
  // Labeled snapshots
  // ------------------------------------------------------------------

  async takeSnapshot(label: string): Promise<Stats> {
    return this.withLock(async () => {
      const stats = await this.bridge.getStats();
      this.snapshots.set(label, { stats, timestamp: Date.now() });
      return stats;
    });
  }

  getSnapshot(label: string): Stats | null {
    return this.snapshots.get(label)?.stats ?? null;
  }

  diffSnapshots(labelA: string, labelB: string): StatDiff {
    const a = this.snapshots.get(labelA)?.stats;
    const b = this.snapshots.get(labelB)?.stats;
    if (!a) throw new UserError(`Snapshot not found: ${labelA}`);
    if (!b) throw new UserError(`Snapshot not found: ${labelB}`);
    return computeDiff(a, b);
  }

  // ------------------------------------------------------------------
  // Undo stack
  // ------------------------------------------------------------------

  async pushUndo(): Promise<void> {
    return this.withLock(async () => {
      const snapshot = await this.snapshotAllUnlocked();
      this.pushUndoEntryUnlocked({ kind: 'full', snapshot });
    });
  }

  async undoLastChange(): Promise<Stats> {
    return this.withLock(async () => {
      const entry = this.undoStack.pop();
      if (!entry) {
        throw new UserError(
          'Nothing to undo — the undo stack is empty' +
            (this.undoClearedByRestart
              ? ' (earlier undo history was cleared when the engine was restarted after a crash; ' +
                'reset_build still returns to the originally loaded build)'
              : ''),
        );
      }
      if (entry.kind === 'full') {
        await this.restoreAllUnlocked(entry.snapshot);
        // apply_changes can change the main skill (a gem change), so the cached build info may differ.
        await this.refreshBuildInfoUnlocked();
      } else if (entry.kind === 'spec') {
        await this.bridge.send({ cmd: 'restoreSpecState', state: entry.state });
        await this.refreshBuildInfoUnlocked();
      } else if (entry.kind === 'skills') {
        await this.restoreSkillsUnlocked(entry.snapshot);
        await this.refreshBuildInfoUnlocked();
      } else if (entry.kind === 'treeSkills') {
        await this.restoreTreeAndSkillsUnlocked(entry.tree, entry.skills);
        // The class / ascendancy and the main skill may change back.
        await this.refreshBuildInfoUnlocked();
      } else if (entry.kind === 'level') {
        await this.bridge.send({ cmd: 'setCharacterLevel', level: entry.level, autoMode: entry.autoMode });
        await this.refreshBuildInfoUnlocked();
      } else if (entry.kind === 'flask') {
        await this.bridge.send({ cmd: 'setFlaskActive', slot: entry.slot, restore: entry.flags });
      } else {
        await this.restoreConfigUnlocked(entry.snapshot);
      }
      // The commands this entry's change and any later ones recorded are reverted.
      if (entry.journal !== undefined) this.bridge.truncateCommitted(entry.journal);
      return this.bridge.getStats();
    });
  }

  private configTokenSeq = 0;

  /** A new token for ConfigSnapshot.token. */
  private nextConfigToken(): string {
    this.configTokenSeq += 1;
    return `config-${this.configTokenSeq}`;
  }

  undoStackDepth(): number {
    return this.undoStack.length;
  }

  private pushUndoEntryUnlocked(entry: UndoEntry, journal = this.bridge.committedCount()): void {
    this.undoStack.push({ ...entry, journal });
    while (this.undoStack.length > this.maxUndo) this.undoStack.shift();
  }

  /** Re-read class / tree version after a change that can alter them. */
  private async refreshBuildInfoUnlocked(): Promise<void> {
    const result = await this.bridge.send<{ ok: true; info: BuildInfo }>({ cmd: 'getBuildInfo' });
    this.buildInfo = result.info;
  }

  // ------------------------------------------------------------------
  // Misc
  // ------------------------------------------------------------------

  async exportXML(): Promise<string> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; xml: string }>({ cmd: 'exportXML' });
      return result.xml;
    });
  }

  async getSkillBreakdown(skillIndex?: number): Promise<SkillBreakdown> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; breakdown: SkillBreakdown }>({
        cmd: 'getSkillBreakdown',
        index: skillIndex,
      });
      const { calcs, ...breakdown } = result.breakdown;
      return { ...breakdown, ...(calcs ? { calcs: normalizeCalcs(calcs) } : {}) };
    });
  }

  async equippedItemsWithWeaponSets(): Promise<WeaponSetStatus & { items: EquippedItem[] }> {
    return this.withLock(async () => {
      const { items, selectedWeaponSet, effectiveWeaponSet } = await this.bridge.send<WeaponSetStatus & { items: EquippedItem[] }>({
        cmd: 'listEquippedItems',
      });
      return { items, selectedWeaponSet, effectiveWeaponSet };
    });
  }

  async listEquippedItems(): Promise<EquippedItem[]> {
    return this.legacySlotActivity((await this.equippedItemsWithWeaponSets()).items);
  }

  // The original PoE1 array APIs reserve active for flask checkboxes.
  // MCP uses the complete listings above/below, with weapon activity too.
  private legacySlotActivity<T extends SlotInfo | EquippedItem>(rows: T[]): T[] {
    if (this.game === 'poe1') {
      for (const row of rows) if (row.weaponSet !== undefined) delete row.active;
    }
    return rows;
  }

  // ------------------------------------------------------------------
  // Trade searches (read-only: PoB's TradeQueryGenerator on the live build)
  // ------------------------------------------------------------------

  /**
   * Runs PoB's weighted trade query generator for one slot. It simulates every
   * candidate mod on the build (about 1-1.5s on the OccVortex fixture, far
   * longer on heavy builds), hence the long bridge timeout. Changes nothing.
   */
  async generateTradeQuery(command: Record<string, unknown>): Promise<TradeQueryRaw> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true } & TradeQueryRaw>(
        { ...command, cmd: 'tradeQuery' },
        TRADE_QUERY_TIMEOUT_MS,
      );
      return result;
    });
  }

  /**
   * Viscera parts for a Wickerman slot (generate_trade_search there): the
   * bridge's list of PoB's Viscera parts that fit the slot, each probed in the
   * slot as compare_items does (read-only; a skill-granting part takes the
   * probe's fallback), scored by PoB's own WeightedRatioOutputs with
   * `statWeights` (the bridge's tradeScores) and ranked. Changes nothing.
   */
  async rankViscera(slot: string, statWeights: { stat: string; weight: number }[], limit: number): Promise<VisceraRanking> {
    return this.withLock(() => this.rankVisceraUnlocked(slot, statWeights, limit));
  }

  private async rankVisceraUnlocked(slot: string, statWeights: { stat: string; weight: number }[], limit: number): Promise<VisceraRanking> {
    const list = await this.bridge.send<{
      ok: true; statKeys: string[]; currentItem: string | null; statWeights: VisceraRanking['statWeights'];
      candidates: { name: string; baseName: string; itemText: string }[];
    }>({ cmd: 'visceraCandidates', slot, statWeights });
    const probed = list.candidates.length > 0
      ? await this.probeUnlocked({ stats: list.statKeys, variants: list.candidates.map((c) => ({ items: [{ slot, itemText: c.itemText }] })) })
      : { base: {}, results: [] };
    const evaluated: number[] = [];
    const errors: VisceraRanking['errors'] = [];
    probed.results.forEach((r, i) => {
      if (r.error === undefined) evaluated.push(i);
      else if (r.userError) errors.push({ name: list.candidates[i].name, error: r.error });
      // An engine-reported failure of one part: the probe has already checked the committed build by value
      // (a difference would have thrown, naming reset_build), so it is an EngineCommandError, which
      // suggest_upgrades records as the slot's modsError.
      else throw new EngineCommandError(`Viscera ranking: ${list.candidates[i].name}: ${r.error}`);
    });
    const { scores } = await this.bridge.send<{ ok: true; scores: number[] }>({
      cmd: 'tradeScores', statWeights, base: probed.base, results: evaluated.map((i) => probed.results[i].stats),
    });
    const shown = ['CombinedDPS', 'TotalEHP', 'Life'];
    const ranked: VisceraCandidate[] = evaluated.map((i, k) => {
      const stats: Record<string, number> = {};
      const change: Record<string, number> = {};
      for (const key of shown) {
        const v = probed.results[i].stats[key];
        if (typeof v !== 'number') continue;
        stats[key] = v;
        change[key] = Number((v - toNumber(probed.base[key])).toPrecision(6));
      }
      const c = list.candidates[i];
      return { name: c.name, baseName: c.baseName, score: Number(scores[k].toPrecision(6)), stats, change, itemText: c.itemText };
    });
    ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return {
      slot, currentItem: list.currentItem, statWeights: list.statWeights,
      total: list.candidates.length, candidates: ranked.slice(0, limit), errors,
    };
  }

  async searchTradeMods(
    slot: string | undefined, query: string, limit: number, jewelType?: string, flaskType?: string, unique?: string,
  ): Promise<TradeModsResult> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true } & TradeModsResult>({
        cmd: 'searchTradeMods', query, limit,
        ...(slot !== undefined ? { slot } : {}),
        ...(jewelType !== undefined ? { jewelType } : {}),
        ...(flaskType !== undefined ? { flaskType } : {}),
        ...(unique !== undefined ? { unique } : {}),
      });
      return { itemCategory: result.itemCategory, total: result.total, mods: result.mods };
    });
  }

  // ------------------------------------------------------------------
  // Item data (read-only: PoB's unique list, item bases, affixes, bench crafts)
  // ------------------------------------------------------------------

  /**
   * One of the bridge's item-data reads (search_items, get_item_text,
   * list_item_mods, build_item). They build items with PoB's Item class and
   * never add them to the build: nothing is undo-pushed or journaled.
   */
  async readItemData<T = Record<string, unknown>>(command: ItemDataCommand): Promise<T> {
    return this.withLock(async () => {
      const { ok: _ok, ...result } = await this.bridge.send<{ ok: true } & Record<string, unknown>>(command);
      return result as T;
    });
  }

  // ------------------------------------------------------------------
  // Phase 3: item swap / compare
  // ------------------------------------------------------------------

  async validSlotsWithWeaponSets(): Promise<WeaponSetStatus & { slots: SlotInfo[] }> {
    return this.withLock(async () => {
      const { slots, selectedWeaponSet, effectiveWeaponSet } = await this.bridge.send<WeaponSetStatus & { slots: SlotInfo[] }>({
        cmd: 'getValidSlots',
      });
      return { slots, selectedWeaponSet, effectiveWeaponSet };
    });
  }

  async getValidSlots(): Promise<SlotInfo[]> {
    return this.legacySlotActivity((await this.validSlotsWithWeaponSets()).slots);
  }

  async getItemInSlot(slot: string): Promise<SlotItem | null> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; item: SlotItem & { itemId: number } }>({
        cmd: 'getItemInSlot',
        slot,
      });
      const item = result.item;
      if (!item || !item.itemId || item.itemId === 0 || !item.raw) return null;
      return item;
    });
  }

  async swapItemWithDiff(slot: string, itemText: string): Promise<StatDiffResult> {
    itemText = normalizeItemText(itemText);
    return this.withLock(() => this.itemMutationWithUndoUnlocked({ cmd: 'equipItem', slot, itemText }));
  }

  async unequipItemWithDiff(slot: string): Promise<StatDiffResult> {
    return this.withLock(() => this.itemMutationWithUndoUnlocked({ cmd: 'unequipItem', slot }));
  }

  async setWeaponSet(weaponSet: number): Promise<WeaponSetResult> {
    return this.withLock(() => this.itemMutationWithUndoUnlocked({ cmd: 'setWeaponSet', weaponSet }));
  }

  /**
   * A committed item change with a full undo entry. The replaced item stays in
   * the build, so undo re-selects it by id (and deletes the added one). The
   * snapshot is taken before the change; it is not pushed when the bridge
   * refuses the change with a UserError, which it does before touching the
   * build (unknown slot, item that does not fit, unparseable text).
   */
  private async itemMutationWithUndoUnlocked(command: { cmd: 'setWeaponSet'; weaponSet: number }): Promise<WeaponSetResult>;
  private async itemMutationWithUndoUnlocked(command: { cmd: 'equipItem' | 'unequipItem'; slot: string; itemText?: string }): Promise<StatDiffResult>;
  private async itemMutationWithUndoUnlocked(command: Record<string, unknown>): Promise<StatDiffResult> {
    const undoSnap = await this.snapshotAllUnlocked();
    const before = undoSnap.stats;
    const entry: UndoEntry = { kind: 'full', snapshot: undoSnap };
    const journal = this.bridge.committedCount();
    let reply: { ok: true; stats: Stats; note?: string } & ({ unchanged?: never } | (WeaponSetStatus & { unchanged: boolean }));
    try {
      reply = await this.bridge.send<typeof reply>(command);
    } catch (err) {
      // A refusal changed nothing; any other failure may have (undo reverts it) unless the engine is gone.
      if (!(err instanceof UserError) && this.bridge.isRunning()) this.pushUndoEntryUnlocked(entry, journal);
      throw err;
    }
    const { ok: _ok, stats: _stats, ...details } = reply;
    if (details.unchanged) return { before, after: before, diff: {}, ...details };
    return this.commitAfterUnlocked(entry, journal, command, async () => {
      const after = await this.bridge.getStats();
      return { before, after, diff: computeDiff(before, after), ...details };
    });
  }

  async compareItems(slot: string, candidates: string[], activate?: boolean): Promise<ComparisonResult> {
    return this.withLock(async () => {
      // An unknown slot, or one PoB hides on this tree, is refused for the
      // whole call rather than once per candidate.
      // So is an unallocated passive-tree jewel socket (a jewel there counts for nothing),
      // and an inactive flask slot unless `activate` (the candidates are then
      // evaluated with the slot turned on); `activate` is for flask slots only.
      const check = await this.bridge.send<{ ok: true; flaskActive?: boolean; note?: string; projectileDps?: ProjectileDpsInfo }>({
        cmd: 'checkSlotUsable',
        slot,
        whatIf: true,
        ...(activate !== undefined ? { activate } : {}),
      });
      const activated = activate === true && check.flaskActive === false;
      // Snapshot the slot's current item — still needed for the result's baseline.item field.
      const baselineItem = await this.snapshotSlotUnlocked(slot);
      const baselineStats = await this.bridge.getStats();

      // One probe variant per candidate, equipped as swap_item would and undone
      // (a passive-tree jewel socket or a skill-granting item takes the probe's
      // full-recalculation fallback). A candidate refused as input (does not
      // fit, cannot be parsed) gets its error; any other failure fails the call.
      const texts = candidates.map(normalizeItemText);
      const probed = await this.probeUnlocked({
        variants: texts.map((itemText) => ({
          items: [{ slot, itemText }],
          ...(activated ? { flasks: [{ slot, active: true }] } : {}),
        })),
      });
      const results: ComparisonCandidate[] = texts.map((itemText, i) => {
        const r = probed.results[i];
        if (r.error !== undefined && !r.userError) throw new Error(`compare_items: candidate ${i}: ${r.error}`);
        const stats = r.error === undefined ? withoutNulls(r.stats) : null;
        return { index: i, itemText, stats, diff: stats ? computeDiff(baselineStats, stats) : {}, error: r.error ?? null, ...(r.userError ? { userError: true } : {}), ...(r.ignoredMods ? { ignoredMods: r.ignoredMods.map((line) => line.slice(slot.length + 2)) } : {}) };
      });

      const bestForKey = (key: string): number | null => {
        let bestIdx: number | null = null;
        let bestVal = -Infinity;
        for (const r of results) {
          if (!r.stats) continue;
          const v = Number(r.stats[key] ?? 0);
          if (Number.isFinite(v) && v > bestVal) {
            bestVal = v;
            bestIdx = r.index;
          }
        }
        return bestIdx;
      };

      const { ignoredMods } = baselineItem;
      const note = joinNotes([
        check.note,
        ignoredMods && 'The equipped item has mod lines Path of Building does not count (`baseline.ignoredMods`): the baseline DPS and every diff leave them out',
        projectileDpsNote(check.projectileDps, results.some((r) => r.diff.ProjectileCount !== undefined), [
          ...(ignoredMods ?? []), ...results.flatMap((r) => r.ignoredMods ?? []),
        ]),
      ]);
      return {
        baseline: { item: baselineItem, stats: baselineStats, ...(ignoredMods ? { ignoredMods } : {}) },
        ...(check.flaskActive !== undefined ? { flaskSlotActive: check.flaskActive, activated } : {}),
        ...(note !== undefined ? { note } : {}),
        candidates: results,
        bestForDPS: bestForKey('CombinedDPS'),
        bestForEHP: bestForKey('TotalEHP'),
        bestForLife: bestForKey('Life'),
      };
    });
  }

  // ------------------------------------------------------------------
  // Phase 4: passive tree analysis
  // ------------------------------------------------------------------

  /**
   * Move the active passive tree to PoB's latest tree version (keeping a
   * ruthless/alternate sub-type, like PoB's own convert button). Pushes a
   * spec-level undo entry carrying the old version; a no-op (already latest)
   * pushes nothing.
   */
  async convertTreeToLatest(): Promise<TreeConversionResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    return this.withLock(async () => {
      const before = await this.bridge.getStats();
      // Undo state is taken before anything changes, so a conversion can never
      // land without one.
      const captured = await this.bridge.send<{ ok: true; state: SpecState & { treeVersion?: unknown } }>({
        cmd: 'captureSpecState',
      });
      const treeVersion = captured.state?.treeVersion;
      if (typeof treeVersion !== 'string') {
        throw new Error('captureSpecState returned no tree version');
      }
      const undoState = { ...captured.state, treeVersion };
      const spawn = this.bridge.getSpawnCount();
      let res: { ok: true; result: RawTreeConversion; stats: Stats };
      try {
        res = await this.bridge.send({ cmd: 'convertTreeToLatest' });
      } catch (err) {
        await this.rollBackTreeUnlocked(undoState, spawn);
        throw err;
      }
      const raw = res.result;
      if (!raw.converted) {
        return { converted: false, fromVersion: raw.fromVersion, toVersion: raw.toVersion };
      }
      const command = { cmd: 'convertTreeToLatest' };
      return this.commitAfterUnlocked({ kind: 'spec', state: undoState }, this.bridge.committedCount(), command, async () => {
        await this.refreshBuildInfoUnlocked();
        const after = res.stats;
        const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);
        return {
          converted: true,
          fromVersion: raw.fromVersion,
          toVersion: raw.toVersion,
          allocatedBefore: raw.allocatedBefore ?? 0,
          allocatedAfter: raw.allocatedAfter ?? 0,
          pointsBefore: raw.pointsBefore,
          pointsAfter: raw.pointsAfter,
          lostNodeCount: raw.lostNodeCount ?? 0,
          lostNodes: list(raw.lostNodes),
          lostNodesOmitted: raw.lostNodesOmitted ?? 0,
          changedNodeCount: raw.changedNodeCount ?? 0,
          changedNodes: list(raw.changedNodes),
          changedNodesOmitted: raw.changedNodesOmitted ?? 0,
          droppedMasteryCount: raw.droppedMasteryCount ?? 0,
          droppedMasteries: list(raw.droppedMasteries),
          droppedMasteriesOmitted: raw.droppedMasteriesOmitted ?? 0,
          // PoE2: hash overrides are attribute choices; a class or ascendancy
          // the new tree lacks is reported (PoE1 output is unchanged).
          ...(raw.droppedAttributeChoiceCount !== undefined
            ? {
                droppedAttributeChoiceCount: raw.droppedAttributeChoiceCount,
                droppedAttributeChoices: list(raw.droppedAttributeChoices),
                droppedAttributeChoicesOmitted: raw.droppedAttributeChoicesOmitted ?? 0,
              }
            : {
                droppedTattooCount: raw.droppedTattooCount ?? 0,
                droppedTattoos: list(raw.droppedTattoos),
                droppedTattoosOmitted: raw.droppedTattoosOmitted ?? 0,
              }),
          ...(raw.classChanged ? { classChanged: raw.classChanged } : {}),
          ...(raw.ascendancyChanged ? { ascendancyChanged: raw.ascendancyChanged } : {}),
          ...(raw.campaignNote ? { campaignNote: raw.campaignNote } : {}),
          before,
          after,
          diff: computeDiff(before, after),
          ...(await this.commitNoteUnlocked()),
        };
      });
    });
  }

  /**
   * After a failed convert: the bridge already swaps the old spec back when
   * activating the new one fails, but a failure after a successful swap (e.g.
   * while building the report) would leave the tree converted with no undo
   * entry. Put the captured spec back whenever the tree version moved.
   * Skipped when the engine process stopped (crash, or killed after a
   * timeout) or was replaced: the captured spec belongs to the old process,
   * and the restarted engine reloads the last committed build anyway.
   */
  private async rollBackTreeUnlocked(state: SpecState & { treeVersion: string }, spawn: number): Promise<void> {
    if (!this.bridge.isRunning() || this.bridge.getSpawnCount() !== spawn) {
      console.error('[pob-mcp] tree conversion failed and the engine stopped; no rollback on a restarted engine');
      return;
    }
    try {
      const info = await this.bridge.send<{ ok: true; info: BuildInfo }>({ cmd: 'getBuildInfo' });
      if (info.info.treeVersion !== state.treeVersion) {
        await this.bridge.send({ cmd: 'restoreSpecState', state });
      }
      await this.refreshBuildInfoUnlocked();
    } catch (rollbackError) {
      console.error('[pob-mcp] could not roll back a failed tree conversion:', rollbackError);
    }
  }

  /**
   * Set the character level (set_character_level), as PoB's level box does:
   * the level goes to manual mode. Pushes a level undo entry (the level and
   * auto mode before) and records the command for crash replay. The same
   * level already in manual mode is `unchanged`: nothing pushed or recorded.
   */
  async setCharacterLevel(level: number): Promise<LevelChangeResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build or new_build first');
    return this.withLock(async () => {
      const current = await this.bridge.send<{ ok: true; level: number; autoMode: boolean }>({ cmd: 'getCharacterLevel' });
      const previous = { level: current.level, autoMode: current.autoMode === true };
      if (previous.level === level && !previous.autoMode) {
        const stats = await this.bridge.getStats();
        return { unchanged: true, previous, level, before: stats, after: stats, diff: {} };
      }
      const entry: UndoEntry = { kind: 'level', ...previous };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      const command = { cmd: 'setCharacterLevel', level };
      try {
        await this.bridge.send(command);
      } catch (err) {
        // The level may be set (PoB's recalculation failed): undo can revert it, but it is never replayed, as for set_config.
        if (!(err instanceof UserError) && this.bridge.isRunning()) this.pushUndoEntryUnlocked(entry, journal);
        throw err;
      }
      return this.commitAfterUnlocked(entry, journal, command, async () => {
        const after = await this.bridge.getStats();
        await this.refreshBuildInfoUnlocked();
        return { previous, level, before, after, diff: computeDiff(before, after) };
      });
    });
  }

  /**
   * Turn a flask slot on or off (set_flask_active), as PoB's "Activate this
   * flask" check box does: Path of Building applies a flask or tincture only
   * while its slot is active. Pushes a flask undo entry (the slot's exact
   * flags before) and records the command for crash replay. A slot already in
   * that state is `unchanged`: nothing pushed or recorded. A slot that is not
   * a flask slot, or holds nothing, is refused before any change.
   */
  async setFlaskActive(slot: string, active: boolean): Promise<FlaskActiveResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build or new_build first');
    return this.withLock(async () => {
      const state = await this.bridge.send<{ ok: true; active: boolean; occupied: boolean; flags: [number, number] }>({
        cmd: 'getFlaskState',
        slot,
      });
      const entry: UndoEntry = { kind: 'flask', slot, flags: state.flags };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      const command = { cmd: 'setFlaskActive', slot, active, replay: true };
      let res: RawFlaskChange;
      try {
        res = await this.bridge.send<RawFlaskChange>({ cmd: 'setFlaskActive', slot, active });
      } catch (err) {
        // A refusal changed nothing; with the engine gone nothing is committed.
        if (err instanceof UserError || !this.bridge.isRunning()) throw err;
        // Otherwise the flags may be set (e.g. PoB's recalculation failed). Applied:
        // commit it (undo entry + replay record) with the applied-but-failed error.
        // Not applied: nothing to commit. Unknown: undo can revert it, never replayed.
        let applied: boolean | null = null;
        try {
          const now = await this.bridge.send<{ ok: true; flags: [number, number] }>({ cmd: 'getFlaskState', slot });
          applied = now.flags[0] !== state.flags[0] || now.flags[1] !== state.flags[1];
        } catch (readError) {
          console.error('[pob-mcp] could not read the flask slot after a failed set_flask_active:', (readError as Error).message);
        }
        if (applied === false) throw err;
        if (applied === null || !this.bridge.isRunning()) {
          if (this.bridge.isRunning()) this.pushUndoEntryUnlocked(entry, journal);
          throw err;
        }
        return this.commitAfterUnlocked(entry, journal, command, async () => {
          throw await this.recalcAfterAppliedFailureUnlocked(err);
        });
      }
      const base = { slot, active, previous: res.previous === true, item: res.item ?? null, itemType: res.itemType ?? null };
      if (res.unchanged === true) return { ...base, unchanged: true, before, after: before, diff: {} };
      return this.commitAfterUnlocked(entry, journal, command, async () => {
        const after = await this.bridge.getStats();
        // PoE2: more charms active than the build's charm slots.
        return { ...base, before, after, diff: computeDiff(before, after), ...(typeof res.note === 'string' ? { note: res.note } : {}) };
      });
    });
  }

  /**
   * Change the class / ascendancy / secondary ascendancy (set_ascendancy) as
   * PoB's dropdowns do: passives that no longer connect are removed. The
   * bridge checks the names first (and refuses a class change that would
   * reset the tree unless `allowTreeReset`), so a refusal changes nothing.
   * Pushes one undo entry with the tree (class and ascendancies are part of
   * it) and the skills, and records the chosen ids for crash replay.
   */
  async setAscendancy(spec: AscendancySpec): Promise<AscendancyChangeResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build or new_build first');
    return this.withLock(async () => {
      // Skills too: a removed node may have granted a socket group (Radiant
      // Crusade), which a tree restore alone brings back with default fields.
      const tree = await this.snapshotTreeUnlocked();
      const skills = await this.snapshotSkillsUnlocked();
      const entry: UndoEntry = { kind: 'treeSkills', tree, skills };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      const { res, failure } = await this.sendBuildEditUnlocked<RawAscendancyChange>({ cmd: 'setAscendancy', ...spec }, entry, journal, () =>
        this.restoreTreeAndSkillsUnlocked(tree, skills),
      );
      const summaryOf = async () =>
        (await this.bridge.send<{ ok: true; summary: PassiveTreeSummary }>({ cmd: 'getPassiveTreeSummary' })).summary;
      if (res.unchanged === true && failure === undefined) {
        return { unchanged: true, from: res.from, to: res.to, removed: [], summary: await summaryOf(), before, after: before, diff: {} };
      }
      const to = res.to;
      const command = {
        cmd: 'setAscendancy',
        replay: true,
        classId: to.classId,
        ascendClassId: to.ascendClassId,
        secondaryAscendClassId: to.secondaryAscendClassId,
      };
      return this.commitAfterUnlocked(entry, journal, command, async () => {
        if (failure !== undefined) throw await this.editFailureAfterApplyUnlocked(failure);
        const after = await this.bridge.getStats();
        await this.refreshBuildInfoUnlocked();
        return {
          from: res.from,
          to,
          removed: treeEditNodes(res.removed),
          summary: await summaryOf(),
          before,
          after,
          diff: computeDiff(before, after),
          ...(await this.commitNoteUnlocked()),
        };
      });
    });
  }

  /**
   * Commit an allocation (allocate_nodes): each node with its shortest path
   * from the allocated tree, as PoB's click and simulate_passive_change do.
   * Names resolve as in simulate_passive_change. The bridge checks the whole
   * batch first (unknown, unreachable, already allocated, mastery, repeated,
   * two options of one choice node), so a refusal changes nothing and pushes
   * nothing. Pushes one tree + skills undo entry and records, for crash replay, the
   * added node ids in the order they joined the tree (so the replay does not
   * depend on which of several equally short paths PoB picks). PoE2:
   * `treeOpts` (weapon set, attribute choices; the bridge refuses them on
   * PoE1), recorded with the exact weapon sets and attribute choices the
   * change left, which the replay sets.
   */
  async allocateNodes(
    refs: Array<string | number>,
    masteries: ProbeMasteryChoice[] = [],
    treeOpts: TreeAllocOptions = {},
  ): Promise<TreeEditResult> {
    return this.treeEdit(refs, 'allocate', masteries, treeOpts);
  }

  /**
   * Commit a deallocation (deallocate_nodes): each node together with every
   * node that depends on it. Checked first like allocateNodes; one tree +
   * skills undo entry; the requested ids are recorded for replay (what depends on a node
   * is a property of the tree, not of table order).
   */
  async deallocateNodes(refs: Array<string | number>): Promise<TreeEditResult> {
    return this.treeEdit(refs, 'deallocate');
  }

  private async treeEdit(
    refs: Array<string | number>,
    mode: 'allocate' | 'deallocate',
    masteries: ProbeMasteryChoice[] = [],
    treeOpts: TreeAllocOptions = {},
  ): Promise<TreeEditResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    if (refs.length === 0 && masteries.length === 0) {
      throw new UserError(mode === 'allocate' ? 'Pass at least one node or mastery' : 'Pass at least one node');
    }
    return this.withLock(async () => {
      const resolver = new NodeNameResolver((command) => this.bridge.send(command));
      const ids = await resolver.resolveAll(refs, mode);
      // Skills too, as for set_ascendancy: a node that grants a skill (Radiant
      // Crusade, or one depending on it) adds or drops a socket group when PoB
      // recalculates, and a tree restore alone brings the group back with
      // default fields and loses a main socket group pointing at it.
      const entry: UndoEntry = {
        kind: 'treeSkills',
        tree: await this.snapshotTreeUnlocked(),
        skills: await this.snapshotSkillsUnlocked(),
      };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      let res: TreeEditApplied;
      let failure: unknown;
      try {
        res = await this.bridge.send({
          cmd: mode === 'allocate' ? 'allocNodes' : 'deallocNodes',
          nodeIds: ids,
          strict: true,
          ...(masteries.length > 0 ? { masteries } : {}),
          ...treeOpts,
        });
      } catch (err) {
        // The batch records what it changed once the tree has changed; a failure
        // after that (PoB's recalculation, the stats, an error popup) leaves the
        // change applied, so it is committed below and the error says so.
        if (!this.bridge.isRunning()) throw err;
        const record = await this.treeEditRecordUnlocked();
        if (!record?.applied) {
          // A batch that never started (the command failed before its handler)
          // or was refused changed nothing (the bridge checks first and rolls a
          // failed batch back exactly). Any other failure, or one whose record
          // cannot be read, may have left part of a change (a rollback that
          // failed): undo can revert it, but it is never replayed, as for set_config.
          if (!(err instanceof UserError) && record?.started !== false) this.pushUndoEntryUnlocked(entry, journal);
          throw err;
        }
        res = record.applied;
        failure = err;
      }
      const added = treeEditNodes(res.added);
      const removed = treeEditNodes(res.removed);
      const chosen = masteryChoices(res.masteries);
      if (res.unchanged === true && failure === undefined) {
        // Only masteries that already had their effect: no undo entry, no journal record.
        const summary = await this.bridge.send<{ ok: true; summary: PassiveTreeSummary }>({ cmd: 'getPassiveTreeSummary' });
        return { added, removed, masteries: chosen, unchanged: true, summary: summary.summary, before, after: before, diff: {} };
      }
      // The replay: added ids in join order (masteries among them) and the
      // masteries by node id and effect id.
      // PoE2: the weapon set and the exact weapon sets / attribute choices the change left.
      const command =
        mode === 'allocate'
          ? {
              cmd: 'allocNodes',
              nodeIds: added.map((n) => n.id),
              ...(chosen.length > 0 ? { masteries: chosen.map((m) => ({ node: m.id, effect: m.effect })) } : {}),
              ...treeReplayFields(treeOpts.weaponSet, res.exactTree),
            }
          : { cmd: 'deallocNodes', nodeIds: ids };
      return this.commitAfterUnlocked(entry, journal, command, async () => {
        // A granted skill group added or removed can move the main group: the cached main skill is re-read.
        if (failure !== undefined) throw await this.editFailureAfterApplyUnlocked(failure);
        const after = await this.bridge.getStats();
        await this.refreshBuildInfoUnlocked();
        const summary = await this.bridge.send<{ ok: true; summary: PassiveTreeSummary }>({ cmd: 'getPassiveTreeSummary' });
        return {
          added,
          removed,
          ...(chosen.length > 0 ? { masteries: chosen } : {}),
          ...treeChanges(res),
          summary: summary.summary,
          before,
          after,
          diff: computeDiff(before, after),
          ...(await this.commitNoteUnlocked()),
        };
      });
    });
  }

  /**
   * The note of a commit whose command carries none (set_config, the tree
   * edits): PoE2 notes more active charms than the charm limit (a config or
   * passive can change the limit). Nothing on PoE1.
   */
  private async commitNoteUnlocked(): Promise<{ note?: string }> {
    if (this.game !== 'poe2') return {};
    const res = await this.bridge.send<{ ok: true; note?: unknown }>({ cmd: 'commitNote' });
    return typeof res.note === 'string' ? { note: res.note } : {};
  }

  /**
   * PoE2 set_attribute_nodes: switch allocated attribute nodes to Strength,
   * Dexterity or Intelligence (the bridge's setAttributeNodes, in
   * lua/poe2/tree.lua; checked first, so a refusal changes nothing). One tree
   * + skills undo entry and one journal record; nodes that already have
   * their attribute only are `unchanged` (nothing pushed or journaled). A
   * failure part-way is rolled back and checked by fingerprint, as for the
   * other build edits.
   */
  async setAttributeNodes(nodes: AttributeChoice[]): Promise<AttributeNodesResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    if (nodes.length === 0) throw new UserError('Pass at least one node');
    return this.withLock(async () => {
      const tree = await this.snapshotTreeUnlocked();
      const skills = await this.snapshotSkillsUnlocked();
      const entry: UndoEntry = { kind: 'treeSkills', tree, skills };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      const { res, failure } = await this.sendBuildEditUnlocked<{ nodes?: AttributeNodesResult['nodes']; removed?: unknown; unchanged?: boolean }>(
        { cmd: 'setAttributeNodes', nodes },
        entry,
        journal,
        () => this.restoreTreeAndSkillsUnlocked(tree, skills),
      );
      const listed = Array.isArray(res.nodes) ? res.nodes : [];
      if (res.unchanged === true && failure === undefined) return { nodes: listed, unchanged: true, before, after: before, diff: {} };
      const replay = { cmd: 'setAttributeNodes', nodes: listed.map((n) => ({ node: n.id, attribute: n.attribute })), replay: true };
      return this.commitAfterUnlocked(entry, journal, replay, async () => {
        if (failure !== undefined) throw await this.editFailureAfterApplyUnlocked(failure);
        const after = await this.bridge.getStats();
        const removed = treeEditNodes(res.removed);
        return { nodes: listed, ...(removed.length > 0 ? { removed } : {}), before, after, diff: computeDiff(before, after) };
      });
    });
  }

  /**
   * After a tree edit that was applied but whose command then failed: run
   * PoB's recalculation (reading the stats does), so the build's outputs, and
   * the PlayerStat lines export_build writes, match the changed tree. Returns
   * the error to report; when the recalculation fails too it says so.
   */
  private async recalcAfterAppliedFailureUnlocked(failure: unknown): Promise<unknown> {
    try {
      await this.bridge.getStats();
      return failure;
    } catch (e) {
      // With the engine gone the change is not committed (the restarted
      // engine will not have it), so there are no stale values to warn about.
      const stale = this.bridge.isRunning()
        ? '; stats and export_build may show values from before the change until a later call recalculates'
        : '';
      const message = `${(failure as Error).message} (PoB's recalculation also failed: ${(e as Error).message}${stale})`;
      return new Error(message, { cause: failure });
    }
  }

  /**
   * Read right after a failed strict node batch: whether the batch started
   * and, when it changed the tree, what it changed. Null when it cannot be read.
   */
  private async treeEditRecordUnlocked(): Promise<{ started: boolean; applied: TreeEditApplied | null } | null> {
    try {
      const res = await this.bridge.send<{ ok: true; started: boolean; applied: TreeEditApplied | null }>({ cmd: 'treeEditApplied' });
      const applied = res.applied && typeof res.applied === 'object' ? res.applied : null;
      return { started: res.started === true, applied };
    } catch (e) {
      console.error('[pob-mcp] could not read what a failed tree edit changed:', (e as Error).message);
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Committed build edits: apply_changes and socket group edits
  // ------------------------------------------------------------------

  /**
   * Commit one evaluate_changes variant (apply_changes) as one undo step.
   * Node names resolve as in evaluate_changes; the variant is checked as the
   * probe checks it, and the bridge checks it against the build (gem changes
   * by applying them to copies and undoing them) before anything changes, so
   * a refusal changes nothing and pushes nothing. Then config, gems, items,
   * deallocations and allocations are applied in that order, as the probe
   * applies them. A change that fails part-way is rolled back to the full
   * snapshot taken first (the undo entry). Records, for crash replay, the
   * variant with gem names as PoB names them and the allocated node ids in
   * the order they joined the tree.
   */
  async applyChanges(variant: NamedProbeVariant): Promise<ApplyChangesResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    const hasConfig = variant.config !== undefined && Object.keys(variant.config).length > 0;
    const lists = [variant.allocate, variant.deallocate, variant.items, variant.gems, variant.masteries, variant.flasks, variant.attributes];
    if (!hasConfig && variant.mainSkill === undefined && lists.every((list) => list === undefined || list.length === 0)) {
      throw new UserError('The variant changes nothing: give at least one of allocate, deallocate, masteries, attributes, items, flasks, gems, config or mainSkill');
    }
    return this.withLock(() => this.applyChangesUnlocked(variant));
  }

  private async applyChangesUnlocked(variant: NamedProbeVariant): Promise<ApplyChangesResult> {
    const resolver = new NodeNameResolver((command) => this.bridge.send(command));
    const { allocate, deallocate, ...rest } = variant;
    const resolved: ProbeVariant = { ...rest };
    if (variant.config !== undefined && Object.keys(variant.config).length === 0) delete resolved.config;
    if (allocate?.length) resolved.allocate = await resolver.resolveAll(allocate, 'allocate');
    if (deallocate?.length) resolved.deallocate = await resolver.resolveAll(deallocate, 'deallocate');
    const toEngine = await checkVariant({ validateConfig: (options) => this.validateConfigOptionsUnlocked(options) }, resolved);
    const undoSnap = await this.snapshotAllUnlocked();
    undoSnap.config.token = this.nextConfigToken();
    const entry: UndoEntry = { kind: 'full', snapshot: undoSnap };
    const before = undoSnap.stats;
    const journal = this.bridge.committedCount();
    const { res, failure } = await this.sendBuildEditUnlocked<RawApplyChanges>(
      { cmd: 'applyChanges', variant: toEngine, configToken: undoSnap.config.token },
      entry,
      journal,
      () => this.restoreAllUnlocked(undoSnap),
    );
    const added = treeEditNodes(res.added);
    const removed = treeEditNodes(res.removed);
    if (res.unchanged === true && failure === undefined) {
      // Only masteries that already had their effect (and flask slots already in that state): no undo entry, no journal record.
      return {
        added,
        removed,
        masteries: masteryChoices(res.masteries),
        unchanged: true,
        ...(res.flasks === true ? { flasksUnchanged: true } : {}),
        ...(res.attributes === true ? { attributesUnchanged: true } : {}),
        before,
        after: before,
        diff: {},
      };
    }
    // The replay: gem names as PoB names them, allocations in join order.
    const gemNames = Array.isArray(res.gemNames) ? res.gemNames : [];
    const replay: ProbeVariant = { ...toEngine };
    if (toEngine.gems) {
      replay.gems = toEngine.gems.map((ch, i) => {
        const name = gemNames[i];
        return typeof name === 'string' && 'name' in ch && ch.name !== undefined ? { ...ch, name } : ch;
      });
    }
    delete replay.allocate;
    if (Array.isArray(res.allocOrder) && res.allocOrder.length > 0) replay.allocate = res.allocOrder;
    // Masteries by node id and effect id (a name or effect text may resolve differently later).
    const masteries = masteryChoices(res.masteries);
    delete replay.masteries;
    if (masteries.length > 0) replay.masteries = masteries.map((m) => ({ node: m.id, effect: m.effect }));
    // PoE2: the exact weapon sets and attribute choices the change left stand for its attribute options.
    delete replay.attribute;
    delete replay.attributes;
    // PoE2: the main skill's stat set by the index it resolved to.
    if (toEngine.mainSkill?.statSet !== undefined && typeof res.mainSkill?.statSet === 'number') {
      replay.mainSkill = { ...toEngine.mainSkill, statSet: res.mainSkill.statSet };
    }
    const replayCommand = { cmd: 'applyChanges', replay: true, variant: { ...replay, ...treeReplayFields(undefined, res.exactTree) } };
    return this.commitAfterUnlocked(entry, journal, replayCommand, async () => {
      if (failure !== undefined) throw await this.editFailureAfterApplyUnlocked(failure);
      const after = await this.bridge.getStats();
      let summary: PassiveTreeSummary | undefined;
      if (added.length + removed.length + masteries.length > 0 || (toEngine.attributes?.length ?? 0) > 0) {
        summary = (await this.bridge.send<{ ok: true; summary: PassiveTreeSummary }>({ cmd: 'getPassiveTreeSummary' })).summary;
      }
      await this.refreshBuildInfoUnlocked();
      return {
        added,
        removed,
        ...(masteries.length > 0 ? { masteries } : {}),
        ...treeChanges(res),
        ...(toEngine.mainSkill ? { mainSkill: this.buildInfo?.mainSkill ?? null } : {}),
        ...(typeof res.mainSkill?.statSet === 'number' ? { statSet: res.mainSkill.statSet } : {}),
        ...(Array.isArray(res.levelChanged) && res.levelChanged.length > 0 ? { levelChanged: res.levelChanged } : {}),
        ...(summary ? { summary } : {}),
        before,
        after,
        diff: computeDiff(before, after),
        ...(Array.isArray(res.ignoredMods) ? { ignoredMods: res.ignoredMods } : {}),
        ...(typeof res.note === 'string' ? { note: res.note } : {}),
      };
    });
  }

  /**
   * Add a socket group (create_socket_group) at the end of the active skill
   * set, optionally as the main skill group. One skills undo entry; the
   * command is recorded for replay with gem names as PoB names them.
   */
  async createSocketGroup(spec: CreateSocketGroupSpec): Promise<SkillEditResult> {
    return this.skillsEdit({ cmd: 'createSocketGroup', ...spec }, (res) => {
      const made = (res.group as { gems?: Array<{ name?: string; statSet?: number }> } | undefined)?.gems ?? [];
      // Gem names as PoB names them; a stat set (PoE2) by the index it resolved to.
      const gems = spec.gems.map((g, i) => ({
        ...g,
        name: made[i]?.name || g.name,
        ...(g.statSet !== undefined && typeof made[i]?.statSet === 'number' ? { statSet: made[i].statSet } : {}),
      }));
      return { cmd: 'createSocketGroup', ...spec, gems, replay: true };
    });
  }

  /** Delete a socket group (delete_socket_group); later groups move up by one. */
  async deleteSocketGroup(group: number): Promise<SkillEditResult> {
    return this.skillsEdit({ cmd: 'deleteSocketGroup', group });
  }

  /**
   * Make a group the main skill group, optionally picking its active skill
   * and (PoE2) that skill's stat set, an index or a label (set_main_skill).
   * With statSet, a request that changes nothing is `unchanged`; the replay
   * names the stat set by index and the granted effect it was chosen for.
   */
  async setMainSkill(group: number, activeSkill?: number, statSet?: number | string): Promise<SkillEditResult> {
    const command = {
      cmd: 'setMainSkill',
      group,
      ...(activeSkill !== undefined ? { activeSkill } : {}),
      ...(statSet !== undefined ? { statSet } : {}),
    };
    return this.skillsEdit(command, (res) => {
      const chosen = res.statSet as { index?: number; grantedEffectId?: string } | undefined;
      if (statSet === undefined || typeof chosen?.index !== 'number') return { ...command, replay: true };
      return { ...command, activeSkill: res.activeSkill, statSet: chosen.index, statSetEffect: chosen.grantedEffectId, replay: true };
    });
  }

  /**
   * A socket group edit: one skills undo entry and one journal record
   * (`replayOf` the bridge's report; marked `replay`, which the bridge's
   * test faults skip).
   */
  private async skillsEdit(
    command: Record<string, unknown>,
    replayOf: (res: Record<string, unknown>) => object = () => ({ ...command, replay: true }),
  ): Promise<SkillEditResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    return this.withLock(async () => {
      const snapshot = await this.snapshotSkillsUnlocked();
      const entry: UndoEntry = { kind: 'skills', snapshot };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      const { res, failure } = await this.sendBuildEditUnlocked<Record<string, unknown>>(command, entry, journal, () =>
        this.restoreSkillsUnlocked(snapshot),
      );
      if (res.unchanged === true && failure === undefined) {
        const { ok: _ok, unchanged: _unchanged, ...details } = res;
        return { details, mainSkill: this.buildInfo?.mainSkill ?? null, unchanged: true, before, after: before, diff: {} };
      }
      return this.commitAfterUnlocked(entry, journal, replayOf(res), async () => {
        if (failure !== undefined) throw await this.editFailureAfterApplyUnlocked(failure);
        const after = await this.bridge.getStats();
        await this.refreshBuildInfoUnlocked();
        const { ok: _ok, ...details } = res;
        return { details, mainSkill: this.buildInfo?.mainSkill ?? null, before, after, diff: computeDiff(before, after) };
      });
    });
  }

  /**
   * Send a build edit (applyChanges or a socket group edit). When it fails
   * with the engine alive, the bridge's record (buildEditApplied) says how
   * far it got: not started (a refusal, or a failure before any change) is
   * rethrown; applied in full is returned with the failure, to be committed
   * (commitAfterUnlocked); started but not finished (or unknown) is rolled
   * back with `rollback` and rethrown. The rollback must give back the
   * committed state the command started from, compared by value as probe
   * fallbacks compare it (`probe` with `fingerprint`). A rollback that fails
   * or leaves the state different pushes the undo entry (undo can try again;
   * nothing is journaled) and throws an internal error naming reset_build.
   */
  private async sendBuildEditUnlocked<R extends object>(
    command: object,
    entry: UndoEntry,
    journal: number,
    rollback: () => Promise<void>,
  ): Promise<{ res: R & { ok?: true }; failure?: unknown }> {
    const deps = { send: <T>(c: object) => this.bridge.send<T>(c) };
    const before = await committedFingerprint(deps);
    try {
      return { res: await this.bridge.send<R & { ok: true }>(command) };
    } catch (err) {
      if (!this.bridge.isRunning()) throw err;
      const record = await this.buildEditRecordUnlocked<R>();
      if (record?.applied) return { res: record.applied, failure: err };
      if (record && !record.started) throw err;
      try {
        await rollback();
        // `rollbackCheck` marks the read for the bridge's buildEditRollbackInexact test fault.
        const check = { send: <T>(c: object) => this.bridge.send<T>({ ...c, rollbackCheck: true }) };
        const diff = fingerprintDiff(before, await committedFingerprint(check));
        if (diff !== null) {
          throw new Error(`rolling the build back after a failed build edit was not exact (${diff}); call reset_build`);
        }
      } catch (rollbackError) {
        this.pushUndoEntryUnlocked(entry, journal);
        throw withRestoreFailure(err, rollbackError);
      }
      throw err;
    }
  }

  /**
   * The error to report for a build edit that was applied but failed: the
   * recalculation runs (recalcAfterAppliedFailureUnlocked) and the cached
   * build info (main skill) is re-read when the engine allows it.
   */
  private async editFailureAfterApplyUnlocked(failure: unknown): Promise<unknown> {
    const error = await this.recalcAfterAppliedFailureUnlocked(failure);
    await this.refreshBuildInfoUnlocked().catch(() => undefined);
    return error;
  }

  /** Read right after a failed build edit: whether it started and what it applied. Null when it cannot be read. */
  private async buildEditRecordUnlocked<R>(): Promise<{ started: boolean; applied: R | null } | null> {
    try {
      const res = await this.bridge.send<{ ok: true; started: boolean; applied: R | null }>({ cmd: 'buildEditApplied' });
      const applied = res.applied && typeof res.applied === 'object' ? res.applied : null;
      return { started: res.started === true, applied };
    } catch (e) {
      console.error('[pob-mcp] could not read what a failed build edit changed:', (e as Error).message);
      return null;
    }
  }

  /**
   * The passive tree; with `masteries` (node ids or mastery names; a name
   * lists every mastery of that name, allocated ones first) also each
   * mastery's effect options (`masteryOptions`); with `nodes` (ids or exact
   * names of any passives of the build's tree) what those do (`nodeLookup`).
   */
  async getPassiveTree(masteries?: Array<string | number>, nodes?: Array<string | number>): Promise<PassiveTreeInfo> {
    return this.withLock(async () => {
      const allocatedRes = await this.bridge.send<{ ok: true; nodes: TreeNodeInfo[] }>({
        cmd: 'getAllocatedNodesDetailed',
      });
      const summaryRes = await this.bridge.send<{ ok: true; summary: PassiveTreeSummary }>({
        cmd: 'getPassiveTreeSummary',
      });
      let masteryOptions: MasteryOptions[] | undefined;
      if (masteries && masteries.length > 0) {
        const res = await this.bridge.send<{ ok: true; masteries: MasteryOptions[] }>({ cmd: 'masteryOptions', nodes: masteries });
        masteryOptions = (res.masteries ?? []).map((m) => ({ ...m, options: Array.isArray(m.options) ? m.options : undefined }));
      }
      let nodeLookup: NodeLookup[] | undefined;
      if (nodes && nodes.length > 0) {
        const res = await this.bridge.send<{ ok: true; lookup: NodeLookup[] }>({ cmd: 'lookupNodes', nodes });
        nodeLookup = res.lookup.map((entry) => ({ ...entry, nodes: Array.isArray(entry.nodes) ? entry.nodes : [] }));
      }
      const allocated = allocatedRes.nodes ?? [];
      return {
        allocatedNodes: allocated,
        keystones: allocated.filter((n) => n.isKeystone),
        notables: allocated.filter((n) => n.isNotable),
        summary: summaryRes.summary,
        ...(masteryOptions ? { masteryOptions } : {}),
        ...(nodeLookup ? { nodeLookup } : {}),
      };
    });
  }

  async getReachableNodes(): Promise<TreeNodeInfo[]> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; nodes: TreeNodeInfo[] }>({
        cmd: 'getReachableNodes',
      });
      return result.nodes ?? [];
    });
  }

  async getNodeInfo(ref: { nodeId?: number; name?: string }): Promise<TreeNodeInfo | null> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; node: TreeNodeInfo | null }>({
        cmd: 'getNodeInfo',
        nodeId: ref.nodeId,
        name: ref.name,
      });
      return result.node;
    });
  }

  async isTreeConnected(): Promise<{ connected: boolean; orphanedNodes: number[] }> {
    return this.withLock(() => this.treeConnectedUnlocked());
  }

  private async treeConnectedUnlocked(): Promise<{ connected: boolean; orphanedNodes: number[] }> {
    const result = await this.bridge.send<{
      ok: true;
      result: { connected: boolean; orphanedNodes: number[] };
    }>({ cmd: 'isTreeConnected' });
    return result.result;
  }

  async simulatePassiveChange(
    allocate: Array<string | number> = [],
    deallocate: Array<string | number> = [],
    treeOpts: TreeAllocOptions = {},
  ): Promise<{ statDiff: StatDiff; valid: boolean; validationErrors: string[]; before: Stats; after: Stats }> {
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('simulate_passive_change');
      const resolver = new NodeNameResolver((command) => this.bridge.send(command));
      const allocIds = await resolver.resolveAll(allocate, 'allocate');
      const deallocIds = await resolver.resolveAll(deallocate, 'deallocate');
      const switches = (treeOpts.attributes?.length ?? 0) > 0;
      if (allocIds.length === 0 && Object.keys(treeOpts).length > 0) {
        // As the bridge refuses them on PoE1 (gameCompat.treeOptions).
        if (this.bridge.getGame() !== 'poe2') {
          throw new UserError(
            'weaponSet, attribute and attributes are PoE2 only: the Path of Exile 1 passive tree has no weapon-set passives or attribute nodes; leave them out',
          );
        }
        // PoE2: `attributes` alone switches allocated attribute nodes; weaponSet / attribute need nodes to allocate.
        if (treeOpts.weaponSet !== undefined || treeOpts.attribute !== undefined) {
          throw new UserError('weaponSet and attribute apply to `allocate`; give nodes to allocate');
        }
      }
      const before = await this.bridge.getStats();

      // The probe makes the change as the commands below do (deallocations,
      // then allocations, then switches; same result, test/probe-test.ts) and
      // counts the nodes left without a connection to a class start as
      // isTreeConnected does. A request it refuses (a node already allocated,
      // unreachable, listed twice, ...) goes through the mutate path below,
      // which gives its result or error.
      if (allocIds.length + deallocIds.length > 0 || switches) {
        const r = await this.probeOneUnlocked('simulate_passive_change', {
          connectivity: true,
          variants: [{ allocate: allocIds, deallocate: deallocIds, ...treeOpts }],
        });
        if (r.error === undefined) {
          const probed = withoutNulls(r.stats);
          const orphans = r.orphans ?? 0;
          return {
            before,
            after: probed,
            statDiff: computeDiff(before, probed),
            valid: orphans === 0,
            validationErrors: orphans === 0 ? [] : [`Tree disconnected — ${orphans} orphaned node(s)`],
          };
        }
      }

      let after: Stats = before;
      let connectionResult: { connected: boolean; orphanedNodes: number[] } = {
        connected: true,
        orphanedNodes: [],
      };

      await this.withTreeProbeUnlocked(async () => {
        if (deallocIds.length > 0) {
          // PoE2: `holdSlots` when the allocations follow, so PoB empties charm slots for the final tree only.
          await this.bridge.send({ cmd: 'deallocNodes', nodeIds: deallocIds, holdSlots: allocIds.length > 0 || switches });
        }
        if (allocIds.length > 0 || switches) {
          await this.bridge.send({ cmd: 'allocNodes', nodeIds: allocIds, ...treeOpts });
        }
        after = await this.bridge.getStats();
        const conn = await this.bridge.send<{
          ok: true;
          result: { connected: boolean; orphanedNodes: number[] };
        }>({ cmd: 'isTreeConnected' });
        connectionResult = conn.result;
      });

      return {
        before,
        after,
        statDiff: computeDiff(before, after),
        valid: connectionResult.connected,
        validationErrors: connectionResult.connected
          ? []
          : [`Tree disconnected — ${connectionResult.orphanedNodes.length} orphaned node(s)`],
      };
    });
  }

  /**
   * Unallocated nodes whose PoB path costs at most `maxPoints` points, ranked
   * by gain per point (or total gain), evaluated through the probe engine
   * (src/tree-search.ts). Changes nothing; pushes nothing to undo.
   */
  async findBestNextNodes(
    count = 10,
    optimizeFor = 'CombinedDPS',
    includeJewelSockets = false,
    maxPoints = DEFAULT_MAX_POINTS,
    rankBy: RankBy = 'perPoint',
    treeOpts: { weaponSet?: WeaponSet; attribute?: AttributeKey } = {},
  ): Promise<TreeSearchResult> {
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('find_best_next_nodes');
      return findBestNextNodes(this.treeSearchDeps(), { count, optimizeFor, includeJewelSockets, maxPoints, rankBy, ...treeOpts });
    });
  }

  /**
   * Allocated nodes ranked by the loss of removing each together with the
   * nodes that depend on it, per refunded point (or in total), evaluated
   * through the probe engine (src/tree-search.ts). Changes nothing.
   */
  async findWorstAllocatedNodes(
    count = 10,
    optimizeFor = 'CombinedDPS',
    rankBy: RankBy = 'perPoint',
  ): Promise<TreeSearchResult> {
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('find_worst_allocated_nodes');
      return findWorstAllocatedNodes(this.treeSearchDeps(), { count, optimizeFor, rankBy });
    });
  }

  /**
   * PoE2: tools that search many what-ifs and cannot change the charm state
   * are refused up front while the committed build has more active charms
   * than the charm limit (every what-if would be refused: lua/poe2/items.lua),
   * with the overflow and its remedy. Nothing on PoE1.
   */
  private async refuseUnreproducibleWhatIfsUnlocked(tool: string): Promise<void> {
    const block = await this.whatIfBlockUnlocked();
    if (block !== undefined) throw new UserError(`${tool} cannot run on this build: ${block}`);
  }

  /** refuseUnreproducibleWhatIfsUnlocked under the session lock (community_gap_report checks it before it reads anything). */
  async refuseUnreproducibleWhatIfs(tool: string): Promise<void> {
    return this.withLock(() => this.refuseUnreproducibleWhatIfsUnlocked(tool));
  }

  /** PoE2: why what-ifs on the committed build are refused (the charm limit), else undefined. */
  private async whatIfBlockUnlocked(): Promise<string | undefined> {
    if (this.game !== 'poe2') return undefined;
    const res = await this.bridge.send<{ ok: true; refusal?: unknown }>({ cmd: 'whatIfBlock' });
    return typeof res.refusal === 'string' ? res.refusal : undefined;
  }

  private treeSearchDeps(): { send<T>(command: object): Promise<T>; probe(request: ProbeRequest): Promise<ProbeResponse> } {
    return { send: (command) => this.bridge.send(command), probe: (request) => this.probeUnlocked(request) };
  }

  /**
   * plan_passive_points (src/tree-plan.ts): the plan's steps are allocated
   * for real inside one passive-tree scope (withPlanTreeScopeUnlocked), so
   * nothing is committed, pushed to undo or journaled.
   */
  async planPassivePoints(opts: PlanPointsOptions): Promise<PlanPointsResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    validatePlanOptions(opts);
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('plan_passive_points');
      return this.withPlanTreeScopeUnlocked('plan_passive_points', (resetTree) =>
        planPassivePoints({ ...this.treeSearchDeps(), resetTree }, opts),
      );
    });
  }

  /**
   * plan_respec: the bridge's `respecTree` changes the tree to the target
   * (removals, then additions with PoB's paths; see nodeBatch.respec in
   * lua/bridge.lua) inside one passive-tree scope, and the stats are read from
   * the recalculated tree. When a path re-adds a node a removal took (the
   * variant would list it in both lists), the tree is put back and the
   * command runs again with those nodes kept (a few rounds at most).
   */
  async planRespec(target: Array<number | string>, keepAscendancy: boolean, keys: string[]): Promise<RespecRaw> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    if (target.length === 0) throw new UserError('target needs at least one node');
    if (target.length > MAX_RESPEC_TARGET) throw new UserError(`target has ${target.length} nodes; at most ${MAX_RESPEC_TARGET}`);
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('plan_respec');
      return this.withPlanTreeScopeUnlocked('plan_respec', async (resetTree) => {
        const readBase = async (): Promise<Stats> => (await this.probeUnlocked({ stats: keys, variants: [] })).base;
        const points = async (): Promise<PassiveTreeSummary> =>
          (await this.bridge.send<{ ok: true; summary: PassiveTreeSummary }>({ cmd: 'getPassiveTreeSummary' })).summary;
        const before = await readBase();
        const pointsBefore = await points();
        type Raw = Omit<RespecRaw, 'before' | 'after' | 'pointsBefore' | 'pointsAfter'>;
        let keep: number[] = [];
        let res: Raw;
        for (let round = 0; ; round++) {
          const r = await this.bridge.send<Record<string, unknown>>({ cmd: 'respecTree', target, keepAscendancy, keep });
          const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
          res = {
            target: list(r.target),
            removed: list(r.removed),
            added: list(r.added),
            deallocate: list(r.deallocate),
            allocate: list(r.allocate),
            readded: list(r.readded),
          };
          if (res.readded.length === 0 || round >= 4) break;
          await resetTree();
          keep = [...keep, ...res.readded];
        }
        return { ...res, before, after: await readBase(), pointsBefore, pointsAfter: await points() };
      });
    });
  }

  /**
   * preview_passive_tree: the bridge's `treeGraph` (reads only), after each
   * proposal ran through `previewTreeProposal` from the tree as it is, inside
   * one passive-tree scope: that command leaves the tree changed and not
   * recalculated. The graph is read from the restored build and shows the
   * proposals' nodes first.
   */
  async previewPassiveTree(opts: PreviewPassiveTreeOptions): Promise<PreviewPassiveTreeResult> {
    if (!this.buildInfo) throw new UserError('No build loaded — call load_build first');
    const requested = opts.proposals ?? [];
    return this.withLock(async () => {
      let proposals: TreeMapProposalPreview[] | undefined;
      if (requested.length > 0) {
        proposals = await this.withPlanTreeScopeUnlocked('preview_passive_tree', async (resetTree) => {
          const previews: TreeMapProposalPreview[] = [];
          for (const { label, steps } of requested) {
            if (previews.length > 0) await resetTree();
            try {
              previews.push(normalizeTreeProposal(await this.bridge.send<object>({ cmd: 'previewTreeProposal', label, steps })));
            } catch (error) {
              // Only what refuses the whole call throws (a set that is not unlocked); a refused step is `valid: false`.
              if (error instanceof UserError && requested.length > 1) throw new UserError(`Proposal "${label}": ${error.message}`);
              throw error;
            }
          }
          return previews;
        });
      }
      const graph = await this.bridge.send<object>({
        cmd: 'treeGraph',
        focus: opts.focus,
        hops: opts.hops,
        maxNodes: opts.maxNodes,
        includeAscendancy: opts.includeAscendancy,
        weaponSet: opts.weaponSet,
        includeBackground: opts.includeBackground === true,
        ...(proposals ? { extraNodeIds: proposalNodeIds(proposals) } : {}),
      });
      return { graph: normalizeTreeGraph(graph), ...(proposals ? { proposals } : {}) };
    });
  }

  /**
   * Run `fn` on a temporary passive tree: the tree and the skills are
   * snapshotted once and restored exactly once at the end (`resetTree`
   * restores them mid-way), and the committed state is compared by value
   * (`probe` with `fingerprint`) before and after, also when `fn` fails; a
   * difference is an internal error naming reset_build. The skills are part
   * of the scope because a node that grants a skill (Radiant Crusade) adds or
   * drops a socket group when it changes: a tree restore alone brings the
   * group back with default fields and loses a main socket group pointing at
   * it.
   */
  /** Skills last: the tree restore re-adds a granted group, the skills restore gives it its fields back. */
  private async restoreTreeAndSkillsUnlocked(tree: TreeSnapshot, skills: SkillsSnapshot): Promise<void> {
    await this.restoreTreeUnlocked(tree);
    await this.restoreSkillsUnlocked(skills);
  }

  private async withPlanTreeScopeUnlocked<T>(tool: string, fn: (resetTree: () => Promise<void>) => Promise<T>): Promise<T> {
    const deps = { send: <R>(c: object) => this.bridge.send<R>(c) };
    const before = await committedFingerprint(deps);
    const tree = await this.snapshotTreeUnlocked();
    const skills = await this.snapshotSkillsUnlocked();
    // Skills last: the tree restore re-adds a granted group, the skills restore gives it its fields back.
    const restore = (): Promise<void> => this.restoreTreeAndSkillsUnlocked(tree, skills);
    // Checked whether `fn` succeeded or not: its own error is only reported as is on an unchanged build.
    return probeThenRestore(() => fn(restore), async () => {
      await restore();
      const diff = fingerprintDiff(before, await committedFingerprint(deps));
      if (diff !== null) throw new Error(`${tool}: restoring the build afterwards was not exact (${diff}); call reset_build`);
    });
  }

  /**
   * Remove an allocated keystone (with the nodes depending on it) or allocate
   * an unallocated one (with its path), as deallocNode / allocNode would, in
   * one probe variant. A keystone no path reaches is a UserError.
   */
  async evaluateKeystone(keystoneName: string): Promise<KeystoneEvaluation> {
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('evaluate_keystone');
      const lookup = await this.bridge.send<{ ok: true; node: TreeNodeInfo | null }>({
        cmd: 'getNodeInfo',
        name: keystoneName,
      });
      const node = lookup.node;
      if (!node) throw new UserError(`Keystone not found: "${keystoneName}"`);
      if (!node.isKeystone) throw new UserError(`"${keystoneName}" is not a keystone`);

      const isAllocated = node.alloc;
      const baselineStats = await this.bridge.getStats();
      const r = await this.probeOneUnlocked('evaluate_keystone', {
        variants: [isAllocated ? { deallocate: [node.id] } : { allocate: [node.id] }],
      });
      if (r.error !== undefined) throw new UserError(r.error);
      const after = withoutNulls(r.stats);

      return {
        keystone: node.name,
        nodeId: node.id,
        currentlyAllocated: isAllocated,
        action: isAllocated ? 'removed' : 'added',
        before: baselineStats,
        after,
        statDiff: computeDiff(baselineStats, after),
        nodeStats: node.stats ?? [],
      };
    });
  }

  // ------------------------------------------------------------------
  // Phase 5: skill gem inspection / mutation
  // ------------------------------------------------------------------

  async snapshotSkills(): Promise<SkillsSnapshot> {
    return this.withLock(() => this.snapshotSkillsUnlocked());
  }

  private async snapshotSkillsUnlocked(): Promise<SkillsSnapshot> {
    const result = await this.bridge.send<{ ok: true; snapshot: SkillsSnapshot }>({
      cmd: 'snapshotSkills',
    });
    // Bridge response is freshly JSON-parsed each send, so the snapshot object
    // is already independent from any in-Lua state.
    return result.snapshot;
  }

  async restoreSkills(snapshot: SkillsSnapshot): Promise<void> {
    return this.withLock(() => this.restoreSkillsUnlocked(snapshot));
  }

  private async restoreSkillsUnlocked(snapshot: SkillsSnapshot): Promise<void> {
    await this.bridge.send({ cmd: 'restoreSkills', snapshot });
  }

  async listSkillGroups(): Promise<SkillGroupInfo[]> {
    return (await this.listSkillGroupsReport()).groups;
  }

  /** The socket groups and, on PoE2, Path of Building's skill warnings (lineage supports, skill slots). */
  async listSkillGroupsReport(): Promise<{ groups: SkillGroupInfo[]; warnings?: string[] }> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; groups: SkillGroupInfo[]; warnings?: unknown }>({
        cmd: 'getSocketGroups',
      });
      const groups = Array.isArray(result.groups) ? result.groups : [];
      return { groups, ...(Array.isArray(result.warnings) ? { warnings: result.warnings as string[] } : {}) };
    });
  }

  /**
   * lookup_gem: a gem as `getGemByName` finds it, or a skill only an item or a
   * passive grants (`grantedSkill`), by name or effect id. For showing only:
   * commands that change gems never resolve a granted skill.
   */
  async lookupGem(name: string): Promise<GemLookup> {
    return this.withLock(async () => (await this.bridge.send<{ ok: true; gem: GemLookup }>({ cmd: 'lookupGem', name })).gem);
  }

  /** `describe` adds the gem's `description` and `stats` as PoB's gem tooltip shows them. */
  async getGemByName(name: string, describe = false): Promise<GemDataInfo> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; gem: GemDataInfo }>({
        cmd: 'getGemByName',
        name,
        ...(describe ? { describe } : {}),
      });
      return result.gem;
    });
  }

  /**
   * Every support gem, optionally those sharing a tag with `activeSkillTags`
   * and, with `activeSkill`, only those PoB's own compatibility check lets
   * support that skill (`probe` `supportsFor`, as find_optimal_links uses).
   */
  async getAvailableSupports(activeSkillTags?: string[], includeAwakened?: boolean, activeSkill?: string): Promise<GemDataInfo[]>;
  async getAvailableSupports(
    activeSkillTags: string[] | undefined,
    includeAwakened: boolean,
    activeSkill: string | undefined,
    detail: 'names' | 'full',
  ): Promise<string[] | GemDataInfo[]>;
  async getAvailableSupports(
    activeSkillTags?: string[],
    includeAwakened = false,
    activeSkill?: string,
    detail: 'names' | 'full' = 'full',
  ): Promise<string[] | GemDataInfo[]> {
    return this.withLock(async () => {
      const result = await this.bridge.send<{ ok: true; supports: string[] | GemDataInfo[] }>({
        cmd: 'getAvailableSupports',
        activeSkillTags,
        includeAwakened,
        activeSkill,
        namesOnly: detail === 'names',
      });
      // The engine's JSON encoder writes an empty list as {}.
      return Array.isArray(result.supports) ? result.supports : [];
    });
  }

  /** The game of this session's engine. */
  get game(): Game {
    return this.bridge.getGame();
  }

  /**
   * Evaluate gem-change variants on one socket group (each list of changes is
   * one variant), returning each variant's stats or its user error; any other
   * failure fails the call. A normal group goes through the probe engine
   * (PoB's calculator, nothing changes); a group granted by an item or the
   * passive tree (the probe refuses those) keeps the old path: change the
   * gems through the bridge, full recalc, exact skills restore.
   */
  private async gemVariantsUnlocked(
    tool: string,
    groupIndex: number,
    variants: ProbeGemChange[][],
  ): Promise<GemVariantResult[]> {
    const groups = (await this.bridge.send<{ ok: true; groups: SkillGroupInfo[] }>({ cmd: 'getSocketGroups' })).groups ?? [];
    if (!groups[groupIndex - 1]?.source) {
      const probed = await this.probeUnlocked({ variants: variants.map((gems) => ({ gems })) });
      return probed.results.map((r) => {
        if (r.error === undefined) {
          const levelChanged = r.levelChanged?.[0];
          return { stats: withoutNulls(r.stats), error: null, ...(levelChanged ? { levelChanged: { from: levelChanged.from, to: levelChanged.to } } : {}) };
        }
        if (!r.userError) throw new Error(`${tool}: ${r.error}`);
        return { stats: null, error: r.error.replace(/^gems\[\d+\]: /, '') };
      });
    }
    // PoE2: the full-recalc path has no what-if check of its own, so while what-ifs on this build cannot be
    // reproduced (more active charms than the charm limit) every variant is refused, as the probe refuses them.
    const block = await this.whatIfBlockUnlocked();
    if (block !== undefined) return variants.map(() => ({ stats: null, error: block }));
    const out: GemVariantResult[] = [];
    for (const changes of variants) {
      try {
        let levelChanged: { from: number; to: number } | undefined;
        const stats = await this.withSkillsProbeUnlocked(async () => {
          for (const ch of changes) levelChanged = (await this.sendGemChangeUnlocked(tool, ch)) ?? levelChanged;
          return this.bridge.getStats();
        });
        out.push({ stats, error: null, ...(levelChanged ? { levelChanged } : {}) });
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        out.push({ stats: null, error: error.message });
      }
    }
    return out;
  }

  /** One gem change through the bridge's mutating gem commands (granted groups only, inside a skills probe); setGem's levelChanged (PoE2). */
  private async sendGemChangeUnlocked(tool: string, ch: ProbeGemChange): Promise<{ from: number; to: number } | undefined> {
    if (ch.op === 'remove') {
      await this.bridge.send({ cmd: 'removeGem', groupIndex: ch.group, gemIndex: ch.index });
    } else if (ch.op === 'set' && ch.name !== undefined) {
      const res = await this.bridge.send<{ levelChanged?: { from: number; to: number } }>({ cmd: 'setGem', groupIndex: ch.group, gemIndex: ch.index, gemName: ch.name, level: ch.level, quality: ch.quality });
      return res.levelChanged ?? undefined;
    } else if (ch.op === 'set' && ch.enabled === undefined) {
      await this.bridge.send({ cmd: 'setGemLevel', groupIndex: ch.group, gemIndex: ch.index, level: ch.level, quality: ch.quality });
    } else {
      throw new Error(`${tool}: gem change ${ch.op} is not supported on a granted skill group`);
    }
  }

  /**
   * Swap one gem (as setGem does) and return the stat diff, without changing
   * the build (gemVariantsUnlocked). A refused change is a UserError. PoE2:
   * `levelChanged` when the kept level is one the new gem lacks (it gets its
   * natural maximum), and the same-family supports it supersedes or that
   * supersede it.
   */
  async swapGemWithDiff(
    skillGroupIndex: number,
    gemIndex: number,
    newGemName: string,
    level?: number,
    quality?: number,
  ): Promise<GemSwapResult> {
    return this.withLock(async () => {
      const before = await this.bridge.getStats();
      const [r] = await this.gemVariantsUnlocked('swap_gem', skillGroupIndex, [
        [{ op: 'set', group: skillGroupIndex, index: gemIndex, name: newGemName, level, quality }],
      ]);
      if (!r.stats) throw new UserError(r.error ?? 'swap_gem: the change was refused');
      const result: GemSwapResult = { before, after: r.stats, diff: computeDiff(before, r.stats) };
      if (this.game !== 'poe2') return result;
      const notes: string[] = [];
      if (r.levelChanged) {
        result.levelChanged = r.levelChanged;
        notes.push(`${newGemName} has no level ${r.levelChanged.from}, so it was evaluated at level ${r.levelChanged.to} (its natural maximum)`);
      }
      const group = (await this.socketGroupsUnlocked())[skillGroupIndex - 1];
      const gem = (await this.bridge.send<{ ok: true; gem: GemDataInfo }>({ cmd: 'getGemByName', name: newGemName })).gem;
      if (group && gem) {
        const report = supersedeReport(group, gemIndex, gem);
        if (report.supersedes) result.supersedes = report.supersedes;
        if (report.supersededBy) result.supersededBy = report.supersededBy;
        if (report.note) notes.push(report.note);
      }
      if (notes.length > 0) result.note = notes.join('. ');
      return result;
    });
  }

  private async socketGroupsUnlocked(): Promise<SkillGroupInfo[]> {
    return (await this.bridge.send<{ ok: true; groups: SkillGroupInfo[] }>({ cmd: 'getSocketGroups' })).groups ?? [];
  }

  /**
   * The weakest enabled support of a group (the smallest CombinedDPS loss when
   * removed), then each candidate in its place, at level 20 / quality 20 on
   * PoE1. PoE2: at the gem's natural maximum level and quality 0, and a
   * candidate of the same support family as supports in the group is tested
   * in the place of the last of them (`replaces`; earlier ones it supersedes
   * are listed in `supersedes`), since Path of Building applies only the last
   * of a family. A candidate the engine refuses (unknown gem, ...)
   * carries its error and null numbers; any other failure fails the call.
   */
  async compareSupports(
    skillGroupIndex: number,
    candidates: string[],
  ): Promise<SupportComparison> {
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('compare_supports');
      const group = (await this.socketGroupsUnlocked())[skillGroupIndex - 1];
      if (!group) throw new UserError(`Skill group ${skillGroupIndex} not found`);
      const supports = group.gems.filter((g) => g.isSupport && g.enabled);
      if (supports.length === 0) {
        throw new UserError(`Skill group ${skillGroupIndex} has no enabled support gems to swap`);
      }
      const poe2 = this.game === 'poe2';

      const baselineStats = await this.bridge.getStats();
      const baselineDPS = toNumber(baselineStats.CombinedDPS);

      // Phase 1: the weakest support, by removing each in turn.
      const removals = await this.gemVariantsUnlocked(
        'compare_supports',
        skillGroupIndex,
        supports.map((s) => [{ op: 'remove', group: skillGroupIndex, index: s.index }]),
      );
      let weakest: { name: string; index: number; loss: number } | null = null;
      for (const [i, support] of supports.entries()) {
        const r = removals[i];
        if (!r.stats) continue; // refused: cannot be ranked
        const loss = baselineDPS - toNumber(r.stats.CombinedDPS);
        if (weakest === null || loss < weakest.loss) weakest = { name: support.name, index: support.index, loss };
      }
      if (weakest === null) {
        throw new UserError(`No support of skill group ${skillGroupIndex} could be removed: ${removals[0]?.error ?? 'refused'}`);
      }
      const w = weakest;

      // PoE2: a candidate of a family the group already has goes in the place of the last support of that
      // family (the one Path of Building applies: a later one supersedes the earlier), so it supersedes
      // the earlier ones as that support did.
      const places = new Map<string, { name: string; gemIndex: number }>();
      const supersededBy = new Map<string, Array<{ name: string; gemIndex: number }>>();
      if (poe2) {
        for (const name of candidates) {
          const gem = await this.bridge
            .send<{ ok: true; gem: GemDataInfo }>({ cmd: 'getGemByName', name })
            .then((res) => res.gem)
            .catch((e: unknown) => {
              if (e instanceof UserError) return undefined; // refused below, with the engine's error
              throw e;
            });
          const mates = gem ? familyMates(group, gem).sort((a, b) => a.index - b.index) : [];
          const last = mates[mates.length - 1];
          if (last) places.set(name, { name: last.name, gemIndex: last.index });
          if (mates.length > 1) supersededBy.set(name, mates.slice(0, -1).map((m) => ({ name: m.name, gemIndex: m.index })));
        }
      }

      // Phase 2: each candidate in the weakest support's place (or its family's).
      const swaps = await this.gemVariantsUnlocked(
        'compare_supports',
        skillGroupIndex,
        candidates.map((name): ProbeGemChange[] => {
          const index = places.get(name)?.gemIndex ?? w.index;
          return [poe2 ? { op: 'set', group: skillGroupIndex, index, name, quality: 0 } : { op: 'set', group: skillGroupIndex, index, name, level: 20, quality: 20 }];
        }),
      );
      const results: SupportCandidate[] = candidates.map((name, i) => {
        const r = swaps[i];
        const dps = r.stats ? toNumber(r.stats.CombinedDPS) : null;
        const replaces = places.get(name);
        const supersedes = supersededBy.get(name);
        return {
          name,
          dps,
          dpsDelta: dps === null ? null : dps - baselineDPS,
          error: r.error,
          ...(replaces ? { replaces } : {}),
          ...(supersedes ? { supersedes } : {}),
        };
      });
      results.sort((a, b) => (b.dps ?? -Infinity) - (a.dps ?? -Infinity));

      return {
        weakestCurrentSupport: { name: w.name, gemIndex: w.index, dpsContribution: w.loss },
        slotTested: w.index,
        baselineDPS,
        candidates: results,
      };
    });
  }

  /** CombinedDPS at each gem level (as setGemLevel would set it), without changing the build. */
  async evaluateGemLevels(
    skillGroupIndex: number,
    gemIndex: number,
    levels?: number[],
  ): Promise<GemLevelScaling[]> {
    return (await this.evaluateGemLevelReport(skillGroupIndex, gemIndex, levels)).scaling;
  }

  /**
   * evaluate_gem_levels: by default the current level -1 to +4, capped at 24
   * on PoE1 and at the gem's last level on PoE2 (a PoE2 support has one
   * level: [1] and a note).
   */
  async evaluateGemLevelReport(
    skillGroupIndex: number,
    gemIndex: number,
    levels?: number[],
  ): Promise<GemLevelReport> {
    return this.withLock(async () => {
      const group = (await this.socketGroupsUnlocked())[skillGroupIndex - 1];
      if (!group) throw new UserError(`Skill group ${skillGroupIndex} not found`);
      const gem = group.gems[gemIndex - 1];
      if (!gem) throw new UserError(`Gem ${gemIndex} not found in group ${skillGroupIndex}`);

      const currentLevel = gem.level ?? 20;
      const baselineStats = await this.bridge.getStats();
      const baselineDPS = toNumber(baselineStats.CombinedDPS);

      let note: string | undefined;
      let testLevels: number[];
      if (levels && levels.length > 0) {
        testLevels = Array.from(new Set(levels)).sort((a, b) => a - b);
      } else if (this.game === 'poe2') {
        const data = (await this.bridge.send<{ ok: true; gem: GemDataInfo }>({ cmd: 'getGemByName', name: gem.name })).gem;
        ({ levels: testLevels, note } = poe2DefaultLevels(currentLevel, data));
      } else {
        testLevels = [];
        for (let lv = Math.max(1, currentLevel - 1); lv <= Math.min(currentLevel + 4, 24); lv++) testLevels.push(lv);
      }

      const probed = await this.gemVariantsUnlocked(
        'evaluate_gem_levels',
        skillGroupIndex,
        testLevels.map((level) => [{ op: 'set', group: skillGroupIndex, index: gemIndex, level }]),
      );
      const scaling = testLevels.map((level, i) => {
        const r = probed[i];
        const dps = r.stats ? toNumber(r.stats.CombinedDPS) : null;
        return { level, dps, dpsDelta: dps === null ? null : dps - baselineDPS, error: r.error };
      });
      return { scaling, ...(note ? { note } : {}) };
    });
  }

  /**
   * The best support combination for an active skill in the main socket
   * group, searched on the probe engine (src/link-search.ts). Changes nothing.
   * PoE2: at most POE2_MAX_LINK_SLOTS slots, and the family rules.
   */
  async findOptimalLinks(
    activeSkill: string,
    availableSlots: number,
    constraints: string[] = [],
    options: { topN?: number; topAlternatives?: number } = {},
  ): Promise<OptimalLinksResult> {
    if (availableSlots < 1) throw new UserError('availableSlots must be >= 1');
    const game = this.game;
    if (game === 'poe2' && availableSlots + 1 > POE2_MAX_LINK_SLOTS) {
      throw new UserError(
        `availableSlots ${availableSlots + 1} is more than a Path of Exile 2 skill gem takes: at most ${POE2_MAX_LINK_SLOTS} (the skill gem and 5 support gems)`,
      );
    }
    return this.withLock(async () => {
      await this.refuseUnreproducibleWhatIfsUnlocked('find_optimal_links');
      return findOptimalLinks(
        { send: (command) => this.bridge.send(command), probe: (request) => this.probeUnlocked(request) },
        { activeSkill, supportSlots: availableSlots, constraints, topN: options.topN, topAlternatives: options.topAlternatives, game },
      );
    });
  }

  // ------------------------------------------------------------------
  // Phase 6: Config and scenario tools
  // ------------------------------------------------------------------

  async getConfigMetadata(): Promise<ConfigVarMetadata[]> {
    return this.withLock(async () => [...(await this.getConfigMetaMapUnlocked()).values()]);
  }

  /**
   * Config metadata keyed by option var, fetched from the running engine and
   * cached until the next build load/reset (the engine's ConfigOptions can
   * differ between PoB installs, never within one loaded build).
   */
  private async getConfigMetaMapUnlocked(): Promise<Map<string, ConfigVarMetadata>> {
    if (this.configMetaCache) return this.configMetaCache;
    const result = await this.bridge.send<{ ok: true; metadata: ConfigVarMetadata[] }>({
      cmd: 'getConfigMetadata',
    });
    const map = new Map<string, ConfigVarMetadata>();
    for (const entry of result.metadata ?? []) map.set(entry.var, entry);
    if (map.size === 0) {
      // Don't cache a failed load: that would reject every key until the next build load.
      throw new Error('could not load PoB config metadata (engine returned no options); retry, or reset_build if it persists');
    }
    this.configMetaCache = map;
    return map;
  }

  /**
   * Reject config options PoB does not know (they would silently no-op) or
   * whose value type is clearly wrong. Pure check — mutates nothing.
   */
  private async validateConfigOptionsUnlocked(
    options: Record<string, unknown>,
    context?: string,
  ): Promise<void> {
    const meta = await this.getConfigMetaMapUnlocked();
    const where = context ? ` (${context})` : '';
    const unknown = Object.keys(options).filter(
      (k) => !meta.has(k) && !Object.hasOwn(EXTRA_CONFIG_KEYS, k),
    );
    if (unknown.length > 0) {
      const lines = unknown.map((k) => {
        const near = closestConfigKeys(k, [...meta.keys()]);
        return near.length > 0 ? `"${k}" (closest: ${near.join(', ')})` : `"${k}"`;
      });
      throw new UserError(
        `Unknown config key${unknown.length > 1 ? 's' : ''}${where}: ${lines.join('; ')}. ` +
          `Use get_config to list valid keys.`,
      );
    }
    for (const [key, value] of Object.entries(options)) {
      if (value === null || value === undefined) continue;
      const problem = describeConfigValueProblem(
        meta.get(key) ?? (Object.hasOwn(EXTRA_CONFIG_KEYS, key) ? EXTRA_CONFIG_KEYS[key] : undefined),
        value,
      );
      if (problem) throw new UserError(`Invalid value for config key "${key}"${where}: ${problem}`);
    }
  }

  async getRawConfig(): Promise<Record<string, unknown>> {
    return this.withLock(() => this.bridge.getConfig());
  }

  async getCampaignConfig() {
    if (this.game !== 'poe2') throw new UserError('Campaign rewards require Path of Exile 2.');
    return this.withLock(async () => ({ campaign: await this.bridge.getCampaign() }));
  }

  async getConfigOrganized(): Promise<OrganizedConfig> {
    return this.withLock(async () => {
      const input = (await this.bridge.getConfig()) ?? {};
      const metaRes = await this.bridge.send<{ ok: true; metadata: ConfigVarMetadata[] }>({ cmd: 'getConfigMetadata' });
      const metadata = metaRes.metadata ?? [];
      const sections: Record<string, ConfigEntry[]> = {};
      const seen = new Set<string>();
      for (const entry of metadata) {
        const sec = entry.section || 'Other';
        if (!sections[sec]) sections[sec] = [];
        const value = Object.prototype.hasOwnProperty.call(input, entry.var)
          ? input[entry.var]
          : null;
        sections[sec].push({
          key: entry.var,
          label: entry.label,
          type: entry.type,
          value: value as ConfigEntry['value'],
          validValues: entry.list,
        });
        seen.add(entry.var);
      }
      // Include any active config keys that are not in the metadata
      // (e.g. older fields PoB may still emit).
      const orphans: ConfigEntry[] = [];
      for (const [key, value] of Object.entries(input)) {
        if (!seen.has(key)) {
          orphans.push({
            key,
            label: key,
            type: 'unknown',
            value: value as ConfigEntry['value'],
          });
        }
      }
      if (orphans.length > 0) sections.Active = orphans;
      return { sections, raw: input };
    });
  }

  /**
   * Permanently apply config changes. Pushes an undo snapshot first so
   * the change can be reverted via undoLastChange.
   */
  async setConfigWithUndo(
    explicit: Record<string, unknown> = {},
    enableFixedCampaignRewards?: boolean,
  ): Promise<ConfigChangeResult> {
    if (enableFixedCampaignRewards !== undefined && this.game !== 'poe2') {
      throw new UserError('enableFixedCampaignRewards is PoE2 only.');
    }
    if (!enableFixedCampaignRewards && !Object.keys(explicit).length) {
      throw new UserError('set_config requires non-empty options or enableFixedCampaignRewards: true (PoE2 only).');
    }
    return this.withLock(async () => {
      // Resolve disabled rewards once under the lock. Replay gets only concrete config keys.
      const options = { ...explicit };
      const result: Pick<ConfigChangeResult, 'enabledCampaignRewards'> = {};
      if (enableFixedCampaignRewards) {
        const { disabledFixed = [] } = await this.bridge.getCampaign();
        result.enabledCampaignRewards = [];
        const nodes = disabledFixed.filter((reward) => reward.node !== undefined);
        if (nodes.length > 0) {
          // Rewards on the passive tree: allocated with the options in one apply_changes step.
          const { before, after, diff, note } = await this.applyChangesUnlocked({
            allocate: nodes.map(({ node }) => node as number),
            ...(Object.keys(options).length > 0 ? { config: options } : {}),
          });
          const enabled = nodes.map(({ node, label, stat }) => ({ node, label, stat }));
          return { before, after, diff, enabledCampaignRewards: enabled, ...(note !== undefined ? { note } : {}) };
        }
        for (const { key, label, stat } of disabledFixed) {
          if (key === undefined) continue;
          if (!Object.hasOwn(options, key)) options[key] = true;
          if (options[key] === true) result.enabledCampaignRewards.push({ key, label, stat });
        }
        if (!Object.keys(options).length) {
          const before = await this.bridge.getStats();
          return { before, after: before, diff: {}, unchanged: true, ...result };
        }
      }
      // Validate before the undo push so a rejected call changes nothing.
      await this.validateConfigOptionsUnlocked(options);
      const entry: UndoEntry = { kind: 'config', snapshot: await this.snapshotConfigUnlocked() };
      const journal = this.bridge.committedCount();
      const before = await this.bridge.getStats();
      try {
        await this.bridge.setConfig(options);
      } catch (err) {
        // The change may be partly applied: undo can revert it, but it is never replayed.
        if (this.bridge.isRunning()) this.pushUndoEntryUnlocked(entry, journal);
        throw err;
      }
      return this.commitAfterUnlocked(entry, journal, { cmd: 'setConfig', options }, async () => {
        const after = await this.bridge.getStats();
        return { before, after, diff: computeDiff(before, after), ...result, ...(await this.commitNoteUnlocked()) };
      });
    });
  }

  /**
   * Evaluate config variants (each validated like set_config, which the
   * caller has done) on the probe engine: each variant's stats, or its user
   * error; any other failure fails the call. The build never changes.
   */
  private async configVariantsUnlocked(
    tool: string,
    variants: Array<Record<string, unknown>>,
  ): Promise<Array<{ stats: Stats | null; error: string | null }>> {
    const probed = await this.probeUnlocked({ variants: variants.map((config) => ({ config })) });
    return probed.results.map((r) => {
      if (r.error === undefined) return { stats: withoutNulls(r.stats), error: null };
      if (!r.userError) throw new Error(`${tool}: ${r.error}`);
      return { stats: null, error: r.error };
    });
  }

  /**
   * Stats with config changes applied (as set_config applies them), evaluated
   * on the probe engine; the build never changes. An unknown key or a bad
   * value is a UserError.
   */
  async simulateConfig(
    options: Record<string, unknown>,
  ): Promise<StatDiffResult> {
    return this.withLock(async () => {
      await this.validateConfigOptionsUnlocked(options);
      const before = await this.bridge.getStats();
      const [r] = await this.configVariantsUnlocked('simulate config', [options]);
      if (!r.stats) throw new UserError(r.error ?? 'the config change was refused');
      return { before, after: r.stats, diff: computeDiff(before, r.stats) };
    });
  }

  /** This engine's preset, or a UserError listing this game's presets (and naming the other game's). */
  private scenarioPreset(scenario: string): ScenarioPreset {
    const game = this.bridge.getGame();
    const presets = SCENARIO_PRESETS[game];
    if (Object.hasOwn(presets, scenario)) return presets[scenario];
    const other: Game = game === 'poe1' ? 'poe2' : 'poe1';
    const elsewhere = Object.hasOwn(SCENARIO_PRESETS[other], scenario)
      ? ` ("${scenario}" is a ${other === 'poe2' ? 'Path of Exile 2' : 'Path of Exile 1'} preset; pass game: '${other}' to run it there)`
      : '';
    throw new UserError(`Unknown scenario: "${scenario}". Valid: ${Object.keys(presets).join(', ')}${elsewhere}`);
  }

  async simulateScenario(scenario: string): Promise<ScenarioResult> {
    const preset = this.scenarioPreset(scenario);
    const result = await this.simulateConfig(preset.options);
    return {
      scenario,
      description: preset.description,
      options: preset.options,
      ...result,
    };
  }

  /**
   * Every scenario as one probe variant. A preset key PoB does not have fails
   * the whole call before anything runs; a scenario the engine refuses
   * carries its error (null `after` / `diff`); any other failure fails the call.
   */
  async compareScenarios(scenarios: string[]): Promise<ScenarioComparison> {
    if (scenarios.length === 0) throw new UserError('compareScenarios requires at least one scenario');
    const presets = scenarios.map((s) => this.scenarioPreset(s));
    return this.withLock(async () => {
      // Fail loudly (before any probe) if a preset uses a key PoB doesn't have.
      for (const [i, scenario] of scenarios.entries()) {
        await this.validateConfigOptionsUnlocked(presets[i].options, `scenario "${scenario}"`);
      }
      const baseline = await this.bridge.getStats();
      const probed = await this.configVariantsUnlocked(
        'compare_scenarios',
        presets.map((p) => p.options),
      );
      const results: ScenarioComparisonEntry[] = scenarios.map((scenario, i) => {
        const preset = presets[i];
        const after = probed[i].stats;
        return {
          scenario,
          description: preset.description,
          options: preset.options,
          before: baseline,
          after,
          diff: after ? computeDiff(baseline, after) : null,
          ...(probed[i].error !== null ? { error: probed[i].error as string } : {}),
        };
      });
      return { baseline, scenarios: results };
    });
  }

  /** Buffs / charges toggled as config options (this game's BUFF_KEY_MAPS aliases), through simulateConfig. */
  async toggleBuffs(buffs: Record<string, boolean | number | string>): Promise<StatDiffResult> {
    const aliases = BUFF_KEY_MAPS[this.bridge.getGame()];
    // Null-prototype so a "__proto__" key stays an own property (and gets rejected by validation).
    const options: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(buffs)) {
      const mapped = Object.hasOwn(aliases, key) ? aliases[key] : key;
      options[mapped] = value;
    }
    return this.simulateConfig(options);
  }

  /** One game's presets (default PoE1). */
  static listScenarios(game: Game = 'poe1'): Array<{ name: string; description: string; options: Record<string, unknown> }> {
    return Object.entries(SCENARIO_PRESETS[game]).map(([name, preset]) => ({
      name,
      description: preset.description,
      options: preset.options,
    }));
  }

  // ------------------------------------------------------------------
  // Phase 7: optimization advisor
  // ------------------------------------------------------------------

  listSnapshotLabels(): string[] {
    return Array.from(this.snapshots.keys());
  }

  async diagnoseBuild(focus?: string): Promise<DiagnosticCheck[]> {
    return this.withLock(async () => {
      const snap = await this.bridge.send<WeaponSetStatus & {
        ok: true;
        disabledFixed?: FixedCampaignReward[];
        stats: Stats;
        mainSkillAttack: boolean;
        hitInflicted: HitInflictedDPS;
        items: EquippedItem[];
        groups: SkillGroupInfo[];
        allocatedNodes: TreeNodeInfo[];
        passiveTreeSummary: PassiveTreeSummary;
      }>({ cmd: 'diagnoseSnapshot' });

      // The snapshot's stats cover only the bridge's default key list; the crit, hit and
      // suppression checks need keys outside it, read as the probe's base (no recalc).
      const poe2 = this.bridge.getGame() === 'poe2';
      const extraKeys: readonly string[] = poe2 ? POE2_DIAGNOSTIC_EXTRA_STATS : DIAGNOSTIC_EXTRA_STATS;
      const extra = (await this.probeUnlocked({ stats: [...extraKeys], variants: [] })).base;
      const diagStats: Stats = { ...snap.stats };
      for (const key of extraKeys) {
        const value = extra[key];
        if (value !== undefined && value !== null) diagStats[key] = value;
      }

      const tree: PassiveTreeInfo = {
        allocatedNodes: snap.allocatedNodes,
        keystones: snap.allocatedNodes.filter((n) => n.isKeystone),
        notables: snap.allocatedNodes.filter((n) => n.isNotable),
        summary: snap.passiveTreeSummary,
      };

      const checks: DiagnosticCheck[] = [];
      const want = (cat: 'defense' | 'offense' | 'qol'): boolean => {
        if (!focus || focus === 'balance') return true;
        return focus === cat;
      };

      if (poe2) {
        checks.push(...runPoE2WeaponDiagnostics(snap));
        checks.push(...runPoE2CampaignDiagnostics(snap.disabledFixed));
        // Over-reservation (category resources) concerns every focus: the build is not one the game allows.
        checks.push(...runPoE2ResourceDiagnostics(diagStats));
        if (want('defense')) checks.push(...runPoE2DefenseDiagnostics(diagStats));
        if (want('offense')) checks.push(...runPoE2OffenseDiagnostics(diagStats, snap.groups, tree, snap.mainSkillAttack, snap.hitInflicted));
        if (want('qol')) checks.push(...runPoE2QoLDiagnostics(diagStats));
      } else {
        if (want('defense')) checks.push(...runDefenseDiagnostics(diagStats));
        if (want('offense')) checks.push(...runOffenseDiagnostics(diagStats, snap.groups, tree, snap.mainSkillAttack, snap.hitInflicted));
        if (want('qol')) checks.push(...runQoLDiagnostics(snap.groups, snap.items));
      }

      const order: Record<DiagnosticCheck['severity'], number> = { critical: 0, warning: 1, info: 2 };
      checks.sort((a, b) => order[a.severity] - order[b.severity]);
      return checks;
    });
  }

  /**
   * suggest_upgrades. Every item slot PoB's calculations use is listed (the
   * bridge's `upgradeSlots`: gear of the weapon set in use, `Ring 3` while
   * PoB shows it, flask slots, allocated passive-tree jewel sockets, abyssal
   * sockets the parent's item has, tree-gated slots while shown); each
   * occupied one's DPS / EHP contribution is measured by emptying it as
   * unequip_item would (one probe variant per slot; an inactive flask slot is
   * not measured, nor are passive-tree jewel sockets past
   * MAX_SUGGEST_TREE_JEWELS). Gear, weapons and jewels are ranked by the gain
   * of a benchmark item over the present one (rankByPotentialUnlocked,
   * src/upgrade-potential.ts); every other slot, and one whose gain could not
   * be estimated, has priority null and a note. The first `modSlots` slots
   * the trade generator supports (the target slot when one is given) get
   * `suggestedMods`: the mods Path of Building's own weighted trade query
   * generator weighs highest for that slot (topTradeMods; ~0.4-1 s a slot on
   * the OccVortex fixture, so not every slot by default; grafts and tinctures
   * from the bridge's own mod lists), and Wickerman slots get
   * `suggestedViscera` instead (the best Viscera parts by rankViscera,
   * FullDPS 1 + TotalEHP 0.5; ~2 s); slots it cannot weigh (empty flask and
   * graft slots) get a `modsError` instead. Order: ranked slots by gain,
   * unranked occupied ones, empty ones without a rank, then slots that could
   * not be measured (error). An engine error saying the build may differ
   * ("call reset_build") fails the call. Changes nothing.
   */
  async suggestUpgrades(targetSlot?: string, options: SuggestUpgradesOptions = {}): Promise<UpgradeSuggestion[]> {
    return (await this.suggestUpgradesReport(targetSlot, options)).suggestions;
  }

  /** suggestUpgrades with the rule its gains follow (`benchmark`, for the tool's reply). */
  async suggestUpgradesReport(
    targetSlot?: string,
    options: SuggestUpgradesOptions = {},
  ): Promise<{ suggestions: UpgradeSuggestion[]; benchmark: string }> {
    return this.withLock(async () => {
      // PoE2: every measurement is a what-if, none reproducible while more charms are active than the build counts.
      await this.refuseUnreproducibleWhatIfsUnlocked('suggest_upgrades');
      const poe2 = this.game === 'poe2';
      const baseline = await this.bridge.getStats();
      const slotsRes = await this.bridge.send<{ ok: true; slots: UpgradeSlot[]; charms?: { active: number; limit: number } }>({ cmd: 'upgradeSlots' });
      const itemsRes = await this.bridge.send<{ ok: true; items: EquippedItem[] }>({
        cmd: 'listEquippedItems',
      });
      const itemsBySlot = new Map<string, EquippedItem>();
      for (const item of itemsRes.items) itemsBySlot.set(item.slot, item);
      // A locked weapon slot must not be promoted to a priority-100 empty gear slot.
      if (poe2 && targetSlot?.startsWith('Weapon ') && !slotsRes.slots.some((r) => r.slot === targetSlot)) {
        await this.bridge.send({ cmd: 'checkSlotUsable', slot: targetSlot });
      }
      // A target slot not listed (unknown, hidden, unused weapon set) is measured
      // as before: the probe or the trade generator says what is wrong with it.
      const rows: UpgradeSlot[] = targetSlot
        ? [slotsRes.slots.find((r) => r.slot === targetSlot) ?? { slot: targetSlot, kind: 'gear', occupied: itemsBySlot.has(targetSlot) }]
        : slotsRes.slots;

      // Occupied slots that are not measured: an inactive flask slot (PoB
      // ignores it) and tree jewel sockets past MAX_SUGGEST_TREE_JEWELS
      // (fallback variants) unless the slot was asked for.
      let treeJewels = 0;
      const skipped = new Map<string, string>();
      for (const r of rows) {
        if (!itemsBySlot.has(r.slot)) continue;
        if ((r.kind === 'flask' || r.kind === 'charm') && r.active === false) {
          skipped.set(r.slot, `${r.slot} is not active, so Path of Building does not apply the ${activeSlotWord(r)} ` +
            'there (it contributes nothing and is not ranked); set_flask_active turns it on');
        } else if (r.kind === 'treeJewel' && !targetSlot && ++treeJewels > MAX_SUGGEST_TREE_JEWELS) {
          skipped.set(r.slot, `not measured: only the first ${MAX_SUGGEST_TREE_JEWELS} passive-tree jewel sockets are measured ` +
            'per call; pass slot to measure this one');
        }
      }

      // One probe variant per measured slot: the slot emptied as unequip_item
      // would, then undone (a jewel socket or a skill-granting item takes the
      // probe's full-recalculation fallback). A slot refused as input gets its
      // error in the result; any other failure fails the call.
      const equipped = rows.filter((r) => itemsBySlot.has(r.slot) && !skipped.has(r.slot)).map((r) => r.slot);
      // PoE2: emptying an item that gives charm slots (the belt) leaves fewer slots than active charms, a what-if
      // the probe refuses (PoB would count only the first ones by slot, or empty the slots): the charms past the slots left are
      // turned off in the same variant (the last active charm slots first), and the row says so.
      const charmsOff = poe2 ? charmsTurnedOff(rows, slotsRes.slots, slotsRes.charms) : new Map<string, string[]>();
      // Over all slots, plain tree jewels are measured by the calculator (exact, and a hundred times faster); one
      // slot asked for goes the ordinary way, which gives the same numbers.
      const itemMode = targetSlot ? undefined : 'plain' as const;
      const probed = equipped.length > 0
        ? await this.probeUnlocked({
          variants: equipped.map((slot) => {
            const off = charmsOff.get(slot) ?? [];
            return {
              items: [{ slot, unequip: true as const }],
              ...(off.length > 0 ? { flasks: off.map((charm) => ({ slot: charm, active: false })) } : {}),
            };
          }),
        }, itemMode)
        : { base: {}, results: [] };
      // PoE2: empty charm slots past the free charm slots (limit - active) cannot hold a charm that counts.
      let freeCharmSlots = slotsRes.charms ? Math.max(0, slotsRes.charms.limit - slotsRes.charms.active) : 0;
      const out: UpgradeSuggestion[] = [];
      for (const row of rows) {
        const { slot } = row;
        const item = itemsBySlot.get(slot) ?? null;
        const extra = {
          kind: row.kind,
          ...(row.parentSlot !== undefined ? { parentSlot: row.parentSlot } : {}),
          ...(row.active !== undefined ? { active: row.active } : {}),
        };
        if (!item) {
          // An empty jewel or abyssal socket or Wickerman slot is listed
          // unranked, after the measured slots, and gets a gain, suggestedMods
          // or suggestedViscera only when asked for with `slot`.
          const wickerman = WICKERMAN_SLOTS.has(slot) && row.kind === 'treeGated';
          const socket = row.kind === 'treeJewel' || row.kind === 'abyssal' || row.kind === 'jewel' || wickerman;
          const noFreeCharm = row.kind === 'charm' && freeCharmSlots-- <= 0;
          let note: string | undefined;
          if (wickerman) note = 'empty Wickerman slot: listed after the measured slots, not ranked; pass slot for its suggestedViscera';
          else if (socket) note = 'empty socket: listed after the measured slots, not ranked; pass slot for its suggestedMods';
          else if (row.kind === 'limb') {
            note = 'empty Transcendent Limb slot: listed after the measured slots, not ranked (most builds use none)';
          } else if (noFreeCharm) {
            const limit = slotsRes.charms?.limit ?? 0;
            note = `no free charm slot: the build has ${limit} charm slot${limit === 1 ? '' : 's'} (the belt's Charm Slots and other ` +
              'charm slot modifiers), all used by active charms, so a charm here would count only with more charm slots; not ranked';
          }
          out.push({
            slot,
            ...extra,
            currentItem: null,
            currentItemName: null,
            empty: true,
            dpsContribution: 0,
            ehpContribution: 0,
            priority: null,
            ...(note !== undefined ? { note } : {}),
          });
          continue;
        }
        const skip = skipped.get(slot);
        if (skip !== undefined) {
          // An inactive flask truly contributes nothing; an unmeasured jewel is unknown.
          const inactive = row.kind === 'flask' || row.kind === 'charm';
          out.push({
            slot,
            ...extra,
            currentItem: item,
            currentItemName: item.name ?? item.baseName ?? null,
            empty: false,
            dpsContribution: inactive ? 0 : null,
            ehpContribution: inactive ? 0 : null,
            priority: null,
            note: skip,
          });
          continue;
        }
        const r = probed.results[equipped.indexOf(slot)];
        if (r.error !== undefined && !r.userError) throw new Error(`suggest_upgrades: ${slot}: ${r.error}`);
        const without = r.error === undefined ? withoutNulls(r.stats) : null;
        const dpsLoss = without ? toNumber(baseline.CombinedDPS) - toNumber(without.CombinedDPS) : 0;
        const ehpLoss = without ? toNumber(baseline.TotalEHP) - toNumber(without.TotalEHP) : 0;
        // A flask adding nothing to DPS or EHP (recovery, movement speed, ...
        // are part of neither) is listed but not ranked as a top upgrade.
        const flaskWithoutEffect = without !== null && (row.kind === 'flask' || row.kind === 'charm') &&
          Math.abs(dpsLoss) < 1e-6 && Math.abs(ehpLoss) < 1e-6;
        const off = charmsOff.get(slot) ?? [];
        const charmNote = off.length > 0 && r.error === undefined
          ? `measured with ${off.join(', ')} turned off: without this item the build has fewer charm slots than active charms ` +
            `(Path of Building would leave the others out), so the contribution includes ${off.length === 1 ? 'that charm' : 'those charms'}`
          : undefined;
        out.push({
          slot,
          ...extra,
          currentItem: item,
          currentItemName: item.name ?? item.baseName ?? null,
          empty: false,
          dpsContribution: dpsLoss,
          ehpContribution: ehpLoss,
          priority: without ? null : 0,
          ...(flaskWithoutEffect ? {
            note: `the ${activeSlotWord(row)} adds nothing to DPS or EHP in Path of Building's calculations ` +
              '(recovery and movement speed are part of neither), so it is not ranked',
          } : charmNote !== undefined ? { note: charmNote } : {}),
          ...(r.error !== undefined ? { error: r.error } : {}),
        });
      }

      const potential = await this.rankByPotentialUnlocked(out, targetSlot, itemMode, options.limits);

      // Ranked slots first (by gain), then the unranked occupied ones
      // (priority null), then empty ones without a gain, then the ones that
      // failed (error).
      const group = (s: UpgradeSuggestion): number =>
        (s.error !== undefined ? 3 : s.priority !== null ? 0 : s.empty ? 2 : 1);
      out.sort((a, b) => group(a) - group(b) || (b.gain?.score ?? 0) - (a.gain?.score ?? 0));
      foldSameMods(out);

      // Slots PoB's trade query generator cannot weigh get that as modsError
      // and use none of the modSlots budget; unmeasured and empty jewel /
      // abyssal sockets get no query either unless asked for with `slot`.
      const byRow = new Map(rows.map((r) => [r.slot, r]));
      const eligible: UpgradeSuggestion[] = [];
      for (const s of out) {
        if (s.error !== undefined) continue;
        const why = modsUnsupported(byRow.get(s.slot)!, s.empty, poe2, s.slot === targetSlot);
        if (why !== undefined) s.modsError = why;
        else if (targetSlot || !unrankedSlotOnly(s)) eligible.push(s);
      }
      // Suggested mods: PoB's weighted trade query for the highest-priority slots it supports.
      const modSlots = targetSlot ? 1 : Math.max(0, Math.min(options.modSlots ?? DEFAULT_MOD_SLOTS, eligible.length));
      const modsPerSlot = options.modsPerSlot ?? DEFAULT_MODS_PER_SLOT;
      // A failure the engine reported for its query (a UserError or an
      // EngineCommandError: the engine answered in step) is recorded on its
      // slot and the measurements are kept, unless it says the build may now
      // differ from the committed one ("call reset_build": a flask slot's
      // activation was not undone exactly), which fails the call. Anything else fails the call and
      // no further slot is queried: a query that ended the engine (a bridge
      // timeout kills it and counts as a crash strike), as a crash part-way
      // through any operation does, and a transport or protocol failure (a
      // stdin write error, a reply that is not JSON), after which the next
      // reply may not belong to the next query.
      for (const s of eligible.slice(0, modSlots)) {
        s.modsQueried = true;
        try {
          if (WICKERMAN_SLOTS.has(s.slot)) {
            const ranking = await this.rankVisceraUnlocked(s.slot, DEFAULT_STAT_WEIGHTS, modsPerSlot);
            s.suggestedViscera = ranking.candidates.map((c) => ({ name: c.name, score: c.score }));
            continue;
          }
          const command = poe2
            ? tradeQueryCommand({ slot: s.slot, league: 'Standard', includeCorrupted: false }, 'poe2')
            : tradeQueryCommand({ slot: s.slot, league: 'Standard', includeScourge: false, includeCorrupted: false });
          const raw = await this.bridge.send<{ ok: true } & TradeQueryRaw>(command, TRADE_QUERY_TIMEOUT_MS);
          s.suggestedMods = topTradeMods(raw, modsPerSlot);
          const kind = byRow.get(s.slot)?.kind;
          if (poe2 && s.suggestedMods.length === 0 && (kind === 'flask' || kind === 'charm')) {
            delete s.suggestedMods;
            s.modsError = poe2FlaskModsText(kind);
          }
        } catch (e) {
          // The same rule for a Viscera ranking: a failure the engine reported (one part's probe, its
          // candidate list, its scores) becomes the slot's modsError; one saying the build may differ
          // ("call reset_build", e.g. an inexact fallback restore) or any other failure fails the call.
          if (!this.bridge.isRunning()) throw e;
          if (e instanceof UserError) s.modsError = e.message;
          else if (e instanceof EngineCommandError && !e.message.includes('call reset_build')) {
            s.modsError = WICKERMAN_SLOTS.has(s.slot) ? `Viscera ranking failed: ${e.message}`
              : `Path of Building's trade query generator failed: ${e.message}`;
          } else throw e;
        }
      }
      return { suggestions: out, benchmark: potential.rule };
    });
  }

  /**
   * suggest_upgrades' ranking (src/upgrade-potential.ts): each row gets the
   * gain of a benchmark item over its present one, and the priority that
   * follows from it, or a note saying why there is none. Gear first, then
   * jewels, so the bounds never cost a gear slot its gain for a jewel's.
   */
  private async rankByPotentialUnlocked(
    rows: UpgradeSuggestion[], targetSlot: string | undefined, itemMode: 'plain' | undefined, limits: PotentialLimits | undefined,
  ): Promise<PotentialResult> {
    const slots: string[] = [];
    const addNote = (s: UpgradeSuggestion, note: string): void => {
      s.note = s.note === undefined ? note : `${s.note}; ${note}`;
    };
    for (const s of rows) {
      if (s.error !== undefined) continue;
      const why = noBenchmark(s, targetSlot !== undefined);
      if (why === undefined) slots.push(s.slot);
      else addNote(s, `gain not estimated${why && `: ${why}`}`);
    }
    const kind = new Map(rows.map((s) => [s.slot, s.kind]));
    slots.sort((a, b) => Number(kind.get(a) !== 'gear') - Number(kind.get(b) !== 'gear'));
    const potential = await upgradePotential({
      send: (command) => this.bridge.send(command),
      probe: (request) => this.probeUnlocked(request, itemMode),
      classify: (variants) => this.classifyProbeUnlocked(variants, itemMode),
      running: () => this.bridge.isRunning(),
    }, slots, { itemText: targetSlot !== undefined }, limits);
    for (const s of rows) {
      const p = potential.slots.get(s.slot);
      if (!p) continue;
      if ('note' in p) {
        addNote(s, p.note);
        continue;
      }
      Object.assign(s, p);
      // An empty socket stays unranked (its note says so), asked for or not.
      if (!s.empty || s.kind === 'gear') s.priority = gainPriority(p.gain.score);
    }
    return potential;
  }

  async exportBuild(format: 'summary' | 'xml' | 'code' = 'summary'): Promise<string> {
    return this.withLock(async () => {
      switch (format) {
        case 'xml': {
          const result = await this.bridge.send<{ ok: true; xml: string }>({ cmd: 'exportXML' });
          return result.xml;
        }
        case 'code': {
          const result = await this.bridge.send<{ ok: true; xml: string }>({ cmd: 'exportXML' });
          return encodeBuildCode(result.xml);
        }
        case 'summary': {
          const info = this.buildInfo;
          if (!info) throw new UserError('No build loaded — call load_build first');
          const stats = await this.bridge.getStats();
          return formatBuildSummary(info, stats);
        }
        default:
          throw new UserError(`Unknown format: "${format}". Valid: "xml", "code", "summary"`);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Phase 6: Scenario presets and buff-name aliases
// ---------------------------------------------------------------------------

const POE1_SCENARIO_PRESETS: Record<string, ScenarioPreset> = {
  mapping: {
    description: 'Map clear: no boss; ticks power, frenzy and endurance charges, Onslaught and Fortification.',
    options: {
      enemyIsBoss: 'None',
      usePowerCharges: true,
      useFrenzyCharges: true,
      useEnduranceCharges: true,
      buffOnslaught: true,
      buffFortification: true,
    },
  },
  map_boss: {
    description: 'Map boss: a standard boss; ticks power, frenzy and endurance charges, Onslaught and Fortification.',
    options: {
      enemyIsBoss: 'Boss',
      usePowerCharges: true,
      useFrenzyCharges: true,
      useEnduranceCharges: true,
      buffOnslaught: true,
      buffFortification: true,
    },
  },
  pinnacle_boss: {
    description: 'Guardian or pinnacle boss: ticks power and endurance charges and Fortification; unticks frenzy charges and Onslaught.',
    options: {
      enemyIsBoss: 'Pinnacle',
      usePowerCharges: true,
      useFrenzyCharges: false,
      useEnduranceCharges: true,
      buffOnslaught: false,
      buffFortification: true,
    },
  },
  uber_boss: {
    description: `Uber pinnacle boss: ticks power and endurance charges and Fortification; unticks frenzy charges and Onslaught. ${stillCount('Flasks', '"using a flask"')}`,
    options: {
      enemyIsBoss: 'Uber',
      usePowerCharges: true,
      useFrenzyCharges: false,
      useEnduranceCharges: true,
      buffOnslaught: false,
      buffFortification: true,
    },
  },
  no_buffs: {
    description: `Unticks power, frenzy and endurance charges, Onslaught and Fortification. The enemy stays as the build has it. ${stillCount('Flasks', '"using a flask"')}`,
    options: {
      usePowerCharges: false,
      useFrenzyCharges: false,
      useEnduranceCharges: false,
      buffOnslaught: false,
      buffFortification: false,
    },
  },
  delirium: {
    description: 'The same options as mapping (nothing of Delirium itself): no boss; ticks power, frenzy and endurance charges, Onslaught and Fortification.',
    options: {
      enemyIsBoss: 'None',
      usePowerCharges: true,
      useFrenzyCharges: true,
      useEnduranceCharges: true,
      buffOnslaught: true,
      buffFortification: true,
    },
  },
};

/** Each game's presets (PoE2's in poe2-presets.ts). */
const SCENARIO_PRESETS: Record<Game, Record<string, ScenarioPreset>> = { poe1: POE1_SCENARIO_PRESETS, poe2: POE2_SCENARIO_PRESETS };

/** Every preset name of either game (the tools' enum; each call checks the name against its game's presets). */
export const SCENARIO_NAMES = [
  ...new Set([...Object.keys(POE1_SCENARIO_PRESETS), ...Object.keys(POE2_SCENARIO_PRESETS)]),
] as unknown as readonly [string, ...string[]];
export type ScenarioName = (typeof SCENARIO_NAMES)[number];

/**
 * Friendly buff names → PoB config keys. Unknown keys pass through
 * unchanged so callers can still pass raw config keys; every resulting key
 * is validated against the engine's config metadata before it is applied.
 * (No alias for "pinned": PoB has no player-pinned config option.)
 */
export const BUFF_KEY_MAP: Record<string, string> = {
  powerCharges: 'usePowerCharges',
  frenzyCharges: 'useFrenzyCharges',
  enduranceCharges: 'useEnduranceCharges',
  onslaught: 'buffOnslaught',
  fortify: 'buffFortification',
  flasks: 'conditionUsingFlask',
  flasksActive: 'conditionUsingFlask',
  unholyMight: 'buffUnholyMight',
  shocked: 'conditionShocked',
  chilled: 'conditionChilled',
  bossEnemy: 'enemyIsBoss',
};

/** Each game's buff aliases (BUFF_KEY_MAP is PoE1's; PoE2's in poe2-presets.ts). */
export const BUFF_KEY_MAPS: Record<Game, Record<string, string>> = { poe1: BUFF_KEY_MAP, poe2: POE2_BUFF_KEY_MAP };

/**
 * Keys PoB's config tab honours that are absent from ConfigOptions.lua.
 * `customMods` is the legacy free-text mod box (ConfigTab:BuildModList reads
 * input.customMods as a headless fallback).
 */
const EXTRA_CONFIG_KEYS: Record<string, ConfigVarMetadata> = {
  customMods: { var: 'customMods', type: 'text', label: 'Custom modifiers', section: 'Custom' },
};

/** A few valid keys resembling `key` (case-insensitive prefix/substring match). */
function closestConfigKeys(key: string, valid: string[], max = 5): string[] {
  const k = key.toLowerCase();
  const strip = (v: string): string => v.toLowerCase().replace(/^(condition|buff|use|override|multiplier)/, '');
  const core = strip(key);
  const scored: Array<{ v: string; score: number }> = [];
  for (const v of valid) {
    const lv = v.toLowerCase();
    let score = 0;
    if (lv === k) score = 100;
    else if (core.length >= 3 && strip(v) === core) score = 90;
    else if (lv.startsWith(k) || k.startsWith(lv)) score = 70;
    else if (lv.includes(k) || k.includes(lv)) score = 50;
    else if (core.length >= 4 && (lv.includes(core) || (strip(v).length >= 4 && core.includes(strip(v))))) score = 30;
    else {
      const sv = strip(v);
      let n = 0;
      while (n < core.length && n < sv.length && core[n] === sv[n]) n++;
      if (n >= 5) score = 10 + n;
    }
    if (score > 0) scored.push({ v, score });
  }
  scored.sort((a, b) => b.score - a.score || a.v.length - b.v.length);
  return scored.slice(0, max).map((x) => x.v);
}

/** Returns a description of a clearly wrong value type for the option, or null. */
function describeConfigValueProblem(meta: ConfigVarMetadata | undefined, value: unknown): string | null {
  if (!meta) return null;
  switch (meta.type) {
    case 'check':
      return typeof value === 'boolean' ? null : `expected true/false, got ${JSON.stringify(value)}`;
    case 'count':
    case 'countAllowZero':
    case 'integer':
    case 'float':
      return typeof value === 'number' && Number.isFinite(value)
        ? null
        : `expected a number, got ${JSON.stringify(value)}`;
    case 'text':
      return typeof value === 'string' ? null : `expected a string, got ${JSON.stringify(value)}`;
    case 'list': {
      if (!meta.list || meta.list.length === 0) return null;
      if (meta.list.some((c) => c.val === value)) return null;
      return `expected one of ${meta.list.map((c) => JSON.stringify(c.val)).join(', ')}, got ${JSON.stringify(value)}`;
    }
    default:
      return null;
  }
}

export interface GemDescription {
  nameSpec?: string;
  gemId?: string;
  skillId?: string;
  level?: number;
  quality?: number;
  enabled?: boolean;
  count?: number;
  isActive?: boolean;
  /** `activeGem` only: the selected active skill's name (one gem can grant several). */
  skill?: string;
}

export interface SkillBreakdown {
  index: number;
  label?: string;
  slot?: string;
  enabled: boolean;
  source?: string;
  mainActiveSkill?: number;
  isMainGroup: boolean;
  activeGem: GemDescription | null;
  gems: GemDescription[];
  stats?: Record<string, number | string | boolean | null | undefined> | null;
  /** The main group only: what Path of Building's calculation of the main skill used. */
  calcs?: SkillCalcs;
  /** Another group: why it has no stats and calcs. */
  note?: string;
}

export interface ItemModLine {
  /** The line with the value Path of Building uses (its roll and value scaling applied). */
  line: string;
  /** The unrolled range(s) of a rolled line, before value scaling: "(30-50)". */
  range?: string;
  crafted: boolean;
  fractured: boolean;
  enchant: boolean;
  implicit: boolean;
  /** Switched off in Path of Building, which does not count the line. */
  disabled?: true;
}

export interface WeaponSetStatus {
  selectedWeaponSet: WeaponSet;
  effectiveWeaponSet: WeaponSet;
}

export interface WeaponSetResult extends WeaponSetStatus, StatDiffResult {
  unchanged: boolean;
}

export interface EquippedItem {
  weaponSet?: WeaponSet;
  slot: string;
  itemId: number;
  /** The slot is hidden by PoB on this passive tree (Wickerman off 3.30, grafts off 3.27). */
  hidden?: boolean;
  /** For a hidden slot: why, and whether PoB still counts the item; for an unallocated jewel socket: that PoB ignores the jewel. */
  note?: string;
  /** Abyssal sockets: the slot of the item that has the socket. */
  parentSlot?: string;
  /** false for a jewel in an unallocated passive-tree socket (left out otherwise). */
  allocated?: false;
  /** Flask/charm checkbox, or whether the weapon slot belongs to the effective set. */
  active?: boolean;
  /** PoE2: gear / flask / charm / gearJewelSocket / treeJewel / treeCharmSocket. */
  kind?: string;
  /** PoE2: rune sockets and the rune or soul core in each ("None" when empty). */
  runeSockets?: number;
  runes?: string[];
  /** PoE2: the item's jewel sockets ("Sockets: J"), its charm slots (belts) and spirit. */
  jewelSockets?: number;
  charmSlots?: number;
  spirit?: number;
  sanctified?: boolean;
  twiceCorrupted?: boolean;
  desecrated?: boolean;
  rarity?: string;
  name?: string;
  title?: string;
  baseName?: string;
  quality?: number;
  itemLevel?: number;
  requirements?: { level?: number };
  sockets?: number;
  corrupted?: boolean;
  shaper?: boolean;
  elder?: boolean;
  implicits: ItemModLine[];
  explicits: ItemModLine[];
  enchants: ItemModLine[];
  /** Mod lines Path of Building does not count; left out when it counts them all. */
  ignoredMods?: string[];
  raw?: string;
}

export interface SlotInfo {
  weaponSet?: WeaponSet;
  slot: string;
  occupied: boolean;
  itemName?: string | null;
  baseName?: string | null;
  /** Abyssal sockets (listed only where the parent's item has them): the slot of that item. */
  parentSlot?: string;
  /** Passive-tree jewel sockets: whether the socket node is allocated (a jewel in an unallocated one counts for nothing). */
  allocated?: boolean;
  /** Flask/charm checkbox or effective weapon set membership, including empty slots. */
  active?: boolean;
  /** PoE2: gear / flask / charm / gearJewelSocket / treeJewel / treeCharmSocket. */
  kind?: string;
  /** PoE2: a slot Path of Building hides for this build (Ring 3 without an additional ring slot), or active charms beyond the charm limit. */
  note?: string;
}

export interface SlotItem {
  slot: string;
  itemId: number;
  raw?: string | null;
  rarity?: string;
  name?: string;
  baseName?: string;
  /** The rolled mod lines, as list_equipped_items gives them. */
  implicits?: ItemModLine[];
  explicits?: ItemModLine[];
  enchants?: ItemModLine[];
  /** Mod lines Path of Building does not count; left out when it counts them all. */
  ignoredMods?: string[];
}

export interface StatDiffResult {
  before: Stats;
  after: Stats;
  diff: StatDiff;
  /** Calculation caveats, including inactive slots and main-skill weapon set overrides. */
  note?: string;
  /** Mod lines of an equipped item Path of Building does not count (apply_changes: "<slot>: <line>"). */
  ignoredMods?: string[];
}

export interface ConfigChangeResult extends StatDiffResult {
  enabledCampaignRewards?: Omit<FixedCampaignReward, 'area'>[];
  unchanged?: boolean;
}

export interface ComparisonCandidate {
  index: number;
  itemText: string;
  stats: Stats | null;
  diff: StatDiff;
  error: string | null;
  /** Present with an `error` the item text caused (every candidate error is one; anything else fails the call). */
  userError?: boolean;
  /** Mod lines of the item Path of Building does not count. */
  ignoredMods?: string[];
}

export interface ComparisonResult {
  /** `ignoredMods`: mod lines of the equipped item Path of Building does not count (every diff leaves them out). */
  baseline: { item: ItemSnapshot; stats: Stats; ignoredMods?: string[] };
  /** Flask slots: whether the slot is active in the build. */
  flaskSlotActive?: boolean;
  /** Flask slots: the candidates were evaluated with the (inactive) slot turned on (compare_items `activate`). */
  activated?: boolean;
  /**
   * What the numbers leave out: a weapon slot (or abyssal socket on one) of the weapon set the build does not use (PoB
   * ignores an item there), `baseline.ignoredMods`, and on PoE2 the projectiles the DPS does not count (projectileDpsNote).
   */
  note?: string;
  candidates: ComparisonCandidate[];
  bestForDPS: number | null;
  bestForEHP: number | null;
  bestForLife: number | null;
}

/** A probe variant whose passive nodes may be given by name (see BuildSession.probeNamed). */
export type NamedProbeVariant = Omit<ProbeVariant, 'allocate' | 'deallocate'> & {
  allocate?: Array<string | number>;
  deallocate?: Array<string | number>;
};

export interface TreeNodeInfo {
  id: number;
  name: string;
  type: string;
  isKeystone: boolean;
  isNotable: boolean;
  isJewelSocket: boolean;
  isMastery: boolean;
  isAscendancy: boolean;
  ascendancyName?: string | null;
  alloc: boolean;
  /** An allocated mastery's chosen effect id. */
  effect?: number;
  stats?: string[];
  linked?: number[];
  /** PoE2: an allocated node's weapon set (1 / 2 / 3); absent on the main tree. */
  weaponSet?: number;
  /** PoE2: an allocated attribute node's choice. */
  attribute?: AttributeKey;
  /** PoE2: the option chosen on an allocated choice node. */
  choice?: string;
}

/** A node allocate_nodes / deallocate_nodes added or removed. */
export interface TreeEditNode {
  id: number;
  name: string;
  type: string;
  ascendancyName?: string;
  /** What the node costs, as PoB counts points (class starts, ascendancy choice options and PoE2's free nodes cost none). */
  pointCost: 'passive' | 'ascendancy' | 'none';
  /** PoE2: the weapon set (1 / 2 / 3) the node is in; absent on the main tree. */
  weaponSet?: number;
  /** PoE2: an attribute node's choice. */
  attribute?: AttributeKey;
  /** PoE2: the option chosen on a choice node. */
  choice?: string;
}

/** PoE2: an allocated node whose weapon set (from / to; 0 = the main tree) or attribute choice a change also changed. */
export interface TreeNodeChange {
  id: number;
  name?: string;
  from?: number | string;
  to?: number | string;
}

/**
 * PoE2 (lua/poe2/tree.lua's allocReport): every allocated node's weapon set
 * and every attribute choice after an allocation, which its crash replay sets
 * exactly (a main-tree path through weapon-set nodes moves them, and which
 * ones can depend on table order).
 */
interface ExactTree {
  weaponSets: Array<[number, number]>;
  attributes: Array<[number, string]>;
}

/** The bridge's report of a strict node batch (allocNodes / deallocNodes / treeEditApplied). */
interface TreeEditApplied {
  added?: unknown;
  removed?: unknown;
  masteries?: unknown;
  /** Nothing changed (only masteries that already had their effect). */
  unchanged?: boolean;
  exactTree?: ExactTree;
  weaponSetChanged?: TreeNodeChange[];
  attributeChanged?: TreeNodeChange[];
}

/** The replay fields of a PoE2 allocation: its weapon set and the exact tree state it left. */
function treeReplayFields(weaponSet: number | undefined, exactTree: ExactTree | undefined): Record<string, unknown> {
  return {
    ...(weaponSet !== undefined ? { weaponSet } : {}),
    ...(exactTree && typeof exactTree === 'object' ? { exactTree } : {}),
  };
}

/** A PoE2 report's weaponSetChanged / attributeChanged, when present. */
function treeChanges(res: { weaponSetChanged?: unknown; attributeChanged?: unknown }): {
  weaponSetChanged?: TreeNodeChange[];
  attributeChanged?: TreeNodeChange[];
} {
  return {
    ...(Array.isArray(res.weaponSetChanged) && res.weaponSetChanged.length > 0 ? { weaponSetChanged: res.weaponSetChanged as TreeNodeChange[] } : {}),
    ...(Array.isArray(res.attributeChanged) && res.attributeChanged.length > 0 ? { attributeChanged: res.attributeChanged as TreeNodeChange[] } : {}),
  };
}

export interface TreeEditResult extends StatDiffResult {
  /** Allocated by the change, in the order they joined the tree. */
  added: TreeEditNode[];
  /** Deallocated by the change (dependents; another option of a choice node), by id. */
  removed: TreeEditNode[];
  /** Masteries given an effect (allocate_nodes `masteries`). */
  masteries?: MasteryChoice[];
  /** True when nothing changed (every mastery already had its effect); nothing was pushed or journaled. */
  unchanged?: boolean;
  /** The tree after the change (point counts). */
  summary: PassiveTreeSummary;
  /** PoE2: allocated nodes the change moved to another weapon set or switched to another attribute. */
  weaponSetChanged?: TreeNodeChange[];
  attributeChanged?: TreeNodeChange[];
}

/** set_attribute_nodes: each listed node with its attribute and the one it had. */
export interface AttributeNodesResult extends StatDiffResult {
  nodes: Array<{ id: number; attribute: string; previous?: string }>;
  /** Nodes that existed only with an option switched away from. */
  removed?: TreeEditNode[];
  /** True when every node already had its attribute: nothing was pushed or journaled. */
  unchanged?: boolean;
}

function xmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * new_build's request, sent as the build XML (see BuildSession.newBuild and
 * basics.newBuildRequest in lua/bridge.lua): <PathOfBuilding> with one
 * <MCPNewBuild/> carrying the arguments given. The same on both games: the
 * bridge recognises it before its root check and writes the blank build with
 * the running game's root.
 */
export function newBuildRequestXML(spec: NewBuildSpec): string {
  const attrs = (['className', 'ascendancy', 'secondaryAscendancy', 'level', 'treeVersion'] as const)
    .filter((k) => spec[k] !== undefined)
    .map((k) => ` ${k}="${xmlAttr(String(spec[k]))}"`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding>
	<MCPNewBuild${attrs}/>
</PathOfBuilding>
`;
}

function treeEditNodes(value: unknown): TreeEditNode[] {
  if (!Array.isArray(value)) return [];
  return value.map((n: TreeEditNode) => ({
    id: n.id,
    name: n.name,
    type: n.type,
    ...(n.ascendancyName ? { ascendancyName: n.ascendancyName } : {}),
    pointCost: n.pointCost === 'ascendancy' || n.pointCost === 'none' ? n.pointCost : 'passive',
    ...(typeof n.weaponSet === 'number' ? { weaponSet: n.weaponSet } : {}),
    ...(typeof n.attribute === 'string' ? { attribute: n.attribute } : {}),
    ...(typeof n.choice === 'string' ? { choice: n.choice } : {}),
  }));
}

/** The bridge's report of an applyChanges command (lua/probe.lua). */
interface RawApplyChanges {
  added?: unknown;
  removed?: unknown;
  /** Ids the allocation added, in the order they joined the tree. */
  allocOrder?: number[];
  /** Each gem change's gem as PoB names it, or null. */
  gemNames?: Array<string | null>;
  /** The masteries given an effect, by id. */
  masteries?: unknown;
  /** Nothing changed (only masteries that already had their effect, flask slots already in that state). */
  unchanged?: boolean;
  /** With `unchanged`: the variant listed flask slots. */
  flasks?: boolean;
  /** With `unchanged`: the variant listed attribute nodes (PoE2), all already set so. */
  attributes?: boolean;
  /** The main skill set; PoE2 with a stat set: the index chosen and the granted effect it was chosen for. */
  mainSkill?: { group: number; activeSkill?: number; statSet?: number; statSetEffect?: string } | null;
  /** PoE2: gem `set` changes whose kept level the new gem lacks. */
  levelChanged?: Array<{ change: number; from: number; to: number }>;
  /** PoE2 (see TreeEditApplied). */
  exactTree?: ExactTree;
  weaponSetChanged?: TreeNodeChange[];
  attributeChanged?: TreeNodeChange[];
  ignoredMods?: string[];
  /** PoE2: more charms active than the build's charm slots after the change. */
  note?: string;
}

/** A mastery a committed change gave an effect (allocate_nodes, apply_changes). */
export interface MasteryChoice {
  id: number;
  name?: string;
  /** The chosen effect's id and text. */
  effect: number;
  stats?: string;
  /** The effect it had before, when it was allocated already. */
  previousEffect?: number;
}

function masteryChoices(value: unknown): MasteryChoice[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((m): m is MasteryChoice => typeof m === 'object' && m !== null && typeof m.id === 'number' && typeof m.effect === 'number')
    .map((m) => ({
      id: m.id,
      ...(typeof m.name === 'string' ? { name: m.name } : {}),
      effect: m.effect,
      ...(typeof m.stats === 'string' ? { stats: m.stats } : {}),
      ...(typeof m.previousEffect === 'number' ? { previousEffect: m.previousEffect } : {}),
    }));
}

/** A mastery node's effect options (get_passive_tree `masteries`). */
export interface MasteryOptions {
  id?: number;
  name?: string;
  allocated?: boolean;
  /** The chosen effect, when allocated. */
  effect?: number;
  /** Passive points of its path, when unallocated and reachable. */
  points?: number;
  /** False when no path from the allocated tree reaches it. */
  reachable?: boolean;
  options?: Array<{ effect: number; stats: string; takenBy?: number }>;
  /** For a name with more masteries than listed: how many were left out. */
  more?: number;
}

export interface ApplyChangesResult extends StatDiffResult {
  /** Allocated by the change (the allocation's nodes, in the order they joined the tree, first). */
  added: TreeEditNode[];
  /** Deallocated by the change, by id. */
  removed: TreeEditNode[];
  /** Masteries given an effect. */
  masteries?: MasteryChoice[];
  /** True when nothing changed (every mastery already had its effect); nothing was pushed or journaled. */
  unchanged?: boolean;
  /** With `unchanged`: the variant also listed flask slots, all already in that state. */
  flasksUnchanged?: boolean;
  /** With `unchanged`: the variant listed attribute nodes (PoE2), all already set so. */
  attributesUnchanged?: boolean;
  /** The build's main skill after the change, when the variant set one. */
  mainSkill?: string | null;
  /** PoE2: the main skill's stat set index, when the variant chose one. */
  statSet?: number;
  /** PoE2: gem `set` changes (by position in `gems`) whose kept level the new gem lacks, set to its natural maximum. */
  levelChanged?: Array<{ change: number; from: number; to: number }>;
  /** The tree after the change (point counts), when nodes changed. */
  summary?: PassiveTreeSummary;
  /** PoE2: allocated nodes the change moved to another weapon set or switched to another attribute. */
  weaponSetChanged?: TreeNodeChange[];
  attributeChanged?: TreeNodeChange[];
}

export interface CreateSocketGroupSpec {
  /** statSet (PoE2): the active gem's stat set, a 1-based index or a label. */
  gems: Array<{ name: string; level?: number; quality?: number; enabled?: boolean; statSet?: number | string }>;
  slot?: string;
  label?: string;
  enabled?: boolean;
  setAsMain?: boolean;
}

export interface SkillEditResult extends StatDiffResult {
  /** What the bridge reported (the new group, the deleted group, the main group). */
  details: Record<string, unknown>;
  /** The build's main skill after the change. */
  mainSkill: string | null;
  /** Nothing changed (set_main_skill with a statSet already as asked): nothing pushed or journaled. */
  unchanged?: true;
}

export interface NewBuildSpec {
  className?: string;
  ascendancy?: string;
  secondaryAscendancy?: string;
  level?: number;
  treeVersion?: string;
}

/** What the bridge's blank build should load as (checked against the loaded build info). */
interface NewBuildExpected {
  class: string;
  ascendancy: string;
  secondaryAscendancy?: string;
  level: number;
  treeVersion: string;
}

/** The bridge's setFlaskActive reply. */
interface RawFlaskChange {
  ok: true;
  previous?: boolean;
  item?: string;
  itemType?: string;
  unchanged?: boolean;
  /** PoE2: more charms active than the build's charm slots (PoB counts only the first ones by slot). */
  note?: string;
}

export interface FlaskActiveResult extends StatDiffResult {
  slot: string;
  active: boolean;
  /** Whether the slot was active before. */
  previous: boolean;
  /** The flask or tincture in the slot. */
  item: string | null;
  itemType: string | null;
  /** True when the slot was already in that state: nothing was pushed or journaled. */
  unchanged?: true;
}

export interface LevelChangeResult extends StatDiffResult {
  /** The level and PoB's auto level mode before the change. */
  previous: { level: number; autoMode: boolean };
  level: number;
  /** True when the level was already this, in manual mode: nothing was pushed or journaled. */
  unchanged?: true;
}

export interface AscendancySpec {
  className?: string;
  ascendancy?: string;
  secondaryAscendancy?: string;
  allowTreeReset?: boolean;
}

/** Class, ascendancy and secondary ascendancy (names and PoB ids; "None" / 0 when there is none). */
export interface ClassChoice {
  className: string;
  ascendancy: string;
  secondaryAscendancy: string;
  classId: number;
  ascendClassId: number;
  secondaryAscendClassId: number;
}

interface RawAscendancyChange {
  unchanged?: boolean;
  from: ClassChoice;
  to: ClassChoice;
  removed?: unknown;
}

export interface AscendancyChangeResult extends StatDiffResult {
  from: ClassChoice;
  to: ClassChoice;
  /** Passives removed because they no longer connect (class / ascendancy start nodes left out). */
  removed: TreeEditNode[];
  summary: PassiveTreeSummary;
  /** True when nothing changed: nothing was pushed or journaled. */
  unchanged?: true;
}

export interface PassiveTreeSummary {
  totalPoints: number;
  ascendancyPoints: number;
  secondaryAscendancyPoints: number;
  maxNormalPoints: number;
  maxAscendancyPoints: number;
  extraPoints: number;
  counts: Record<string, number>;
  keystones: Array<{ id: number; name: string; ascendancy?: string | null }>;
  className?: string | null;
  ascendClassName?: string | null;
  /**
   * PoE2 only: points spent in each weapon set and each set's budget. On
   * PoE2 `totalPoints` counts the points shared across sets once and
   * `maxNormalPoints` is PoB-PoE2's budget (99 + quest points + extra).
   */
  weaponSets?: { set1Points: number; set2Points: number; set3Points?: number; maxPoints: number };
}

export interface ConvertedNode {
  id: number;
  name?: string;
  type?: string;
}

export interface RenamedNode {
  id: number;
  oldName?: string;
  newName?: string;
}

export interface DroppedMastery {
  nodeId: number;
  name?: string;
  effectId: number;
  effect?: string;
}

interface RawTreeConversion {
  converted: boolean;
  fromVersion: string;
  toVersion: string;
  allocatedBefore?: number;
  allocatedAfter?: number;
  pointsBefore?: number;
  pointsAfter?: number;
  lostNodeCount?: number;
  lostNodes?: ConvertedNode[];
  lostNodesOmitted?: number;
  changedNodeCount?: number;
  changedNodes?: RenamedNode[];
  changedNodesOmitted?: number;
  droppedMasteryCount?: number;
  droppedMasteries?: DroppedMastery[];
  droppedMasteriesOmitted?: number;
  droppedTattooCount?: number;
  droppedTattoos?: Array<{ nodeId: number; name: string }>;
  droppedTattoosOmitted?: number;
  droppedAttributeChoiceCount?: number;
  droppedAttributeChoices?: Array<{ nodeId: number; name: string }>;
  droppedAttributeChoicesOmitted?: number;
  classChanged?: { from?: string; to?: string };
  ascendancyChanged?: { from?: string; to?: string; reason?: string };
  campaignNote?: string;
}

export type TreeConversionResult =
  | { converted: false; fromVersion: string; toVersion: string }
  | {
      converted: true;
      fromVersion: string;
      toVersion: string;
      allocatedBefore: number;
      allocatedAfter: number;
      pointsBefore?: number;
      pointsAfter?: number;
      lostNodeCount: number;
      lostNodes: ConvertedNode[];
      lostNodesOmitted: number;
      changedNodeCount: number;
      changedNodes: RenamedNode[];
      changedNodesOmitted: number;
      droppedMasteryCount: number;
      droppedMasteries: DroppedMastery[];
      droppedMasteriesOmitted: number;
      /** PoE1 (tattoos). */
      droppedTattooCount?: number;
      droppedTattoos?: Array<{ nodeId: number; name: string }>;
      droppedTattoosOmitted?: number;
      /** PoE2 (attribute node choices the new tree cannot keep). */
      droppedAttributeChoiceCount?: number;
      droppedAttributeChoices?: Array<{ nodeId: number; name: string }>;
      droppedAttributeChoicesOmitted?: number;
      /** PoE2: the new tree lacks the class / ascendancy (PoB fell back to another). */
      classChanged?: { from?: string; to?: string };
      ascendancyChanged?: { from?: string; to?: string; reason?: string };
      /** PoE2: campaign rewards the new tree holds as nodes. */
      campaignNote?: string;
      /** PoE2: a change to the charm slots. */
      note?: string;
      before: Stats;
      after: Stats;
      diff: StatDiff;
    };

export interface PassiveTreeInfo {
  allocatedNodes: TreeNodeInfo[];
  keystones: TreeNodeInfo[];
  notables: TreeNodeInfo[];
  summary: PassiveTreeSummary;
  /** With get_passive_tree `masteries`: each mastery's effect options. */
  masteryOptions?: MasteryOptions[];
  /** With get_passive_tree `nodes`: one entry per request, in their order. */
  nodeLookup?: NodeLookup[];
}

/** A passive of the build's tree as the build has it (lua/lookups.lua). */
export interface LookedUpNode {
  id: number;
  name: string;
  /** The tree's own name, when a tattoo, a timeless jewel or a choice changed it. */
  treeName?: string;
  type: string;
  allocated: boolean;
  /** false: a passive not on the tree itself (cluster jewel notables, anoint-only ones). */
  onTree?: false;
  ascendancyName?: string;
  stats: string[];
  /** PoE1: the effect id chosen on an allocated mastery. */
  effect?: number;
  /** PoE2, allocated nodes: the weapon set, the attribute or the option chosen. */
  weaponSet?: number;
  attribute?: string;
  choice?: string;
  /** PoE2: what `attributes` can choose on an attribute node, or a choice node's options; PoE1: a mastery's effects. */
  options?: string[] | Array<{ name: string; stats: string[] }> | Array<{ effect: number; stats: string }>;
  /** What anoints it. */
  recipe?: string;
}

export interface NodeLookup {
  request: string | number;
  /** The matches, sorted by id. At most 20: when more match, others are left out before allocated ones (`more`: how many). */
  nodes: LookedUpNode[];
  more?: number;
  /** Why nothing matched. */
  reason?: string;
}

export type { NodeRanking, RankBy, TreeSearchResult } from './tree-search.js';

export interface KeystoneEvaluation {
  keystone: string;
  nodeId: number;
  currentlyAllocated: boolean;
  action: 'added' | 'removed';
  before: Stats;
  after: Stats;
  statDiff: StatDiff;
  nodeStats: string[];
}

export interface SkillGemInstance {
  index: number;
  name: string;
  nameSpec?: string;
  gemId?: string;
  skillId?: string;
  level?: number;
  quality?: number;
  enabled: boolean;
  count?: number;
  isSupport: boolean;
  color?: number;
  errMsg?: string | null;
  /** PoE2 (lua/poe2/skills.lua): the support family (display name) and PoB's family ids. */
  family?: string;
  familyIds?: string[];
  /** PoE2: a lineage support (one of each per build). */
  isLineage?: boolean;
  corrupted?: boolean;
  corruptLevel?: number;
  /** PoE2: a later support of the same family in the group replaces it (last full recalculation). */
  superseded?: boolean;
  /** PoE2: an active gem's stat set labels (when it has more than one) and the 1-based one it uses. */
  statSets?: string[];
  statSet?: number;
  /** PoE2: Spirit the skill reserves at its level. */
  spiritReservation?: number;
}

export interface SkillGroupInfo {
  index: number;
  label: string;
  slotName: string;
  enabled: boolean;
  isMainGroup: boolean;
  source?: string | null;
  mainActiveSkill?: number;
  gems: SkillGemInstance[];
}

export interface GemDataInfo {
  gemId?: string;
  name: string;
  baseTypeName?: string;
  variantId?: string;
  grantedEffectId?: string;
  isSupport: boolean;
  /** PoE1 only. */
  isVaal?: boolean;
  isAwakened?: boolean;
  naturalMaxLevel?: number;
  reqStr?: number;
  reqDex?: number;
  reqInt?: number;
  tags: string[];
  tagString?: string;
  color?: number;
  /** PoE2 (lua/poe2/skills.lua). */
  gemType?: string;
  family?: string;
  familyIds?: string[];
  /** A support's tier from its name (Pierce II → 2). */
  tier?: number;
  /** PoB's gem tier (the uncut gem tier). */
  gemTier?: number;
  weaponRequirements?: string;
  isLineage?: boolean;
  isMeta?: boolean;
  /** Levels Path of Building has for the gem. */
  maxLevel?: number;
  statSets?: string[];
  spiritReservation?: number;
  /** lookup_gem only: PoB's tooltip text, and its other lines at naturalMaxLevel (`statsMore`: lines left out). */
  description?: string;
  stats?: string[];
  statsMore?: number;
  statsError?: string;
}

/** lookup_gem's reply: a gem, or a granted skill, which has no gem fields when PoB has no gem entry for it. */
export interface GemLookup extends Omit<GemDataInfo, 'tags'> {
  tags?: string[];
  grantedSkill?: true;
  grantedBy?: 'item' | 'tree';
  /** Something triggers it; `uniqueTriggered`: PoB marks it as a unique item's own triggered skill. */
  triggered?: true;
  uniqueTriggered?: true;
  /** The level `stats` and `spiritReservation` are given for, when there is no naturalMaxLevel. */
  statsLevel?: number;
  /** Effect ids of other granted skills of the same name. */
  sameName?: string[];
}

/**
 * Opaque, JSON-safe skills state produced by the bridge's snapshotSkills and
 * fed back to restoreSkills: every skill set (groups and gem instances with
 * all their plain fields as sorted [key, value] pairs), the set order, the
 * active set, the skills tab settings and the main socket group. Equal
 * states encode to equal JSON.
 */
export interface SkillsSnapshot {
  version: number;
  activeSkillSetId: number;
  mainSocketGroup?: number;
  [key: string]: unknown;
}

export interface SupportCandidate {
  name: string;
  /** null when the candidate was refused (see error). */
  dps: number | null;
  dpsDelta: number | null;
  error: string | null;
  /** PoE2: the support of the same family the candidate was tested in place of (not the weakest support): the last one of that family in the group, the one Path of Building applies. */
  replaces?: { name: string; gemIndex: number };
  /** PoE2: earlier supports of that family in the group, which the candidate supersedes (they stay, doing nothing). */
  supersedes?: Array<{ name: string; gemIndex: number }>;
}

export interface SupportComparison {
  weakestCurrentSupport: { name: string; gemIndex: number; dpsContribution: number };
  slotTested: number;
  baselineDPS: number;
  candidates: SupportCandidate[];
}

/** evaluate_gem_levels: the levels and, on PoE2 for a one-level support, a note. */
/** One gem-change variant's numbers (gemVariantsUnlocked). */
export interface GemVariantResult {
  stats: Stats | null;
  error: string | null;
  /** PoE2: the first `set` whose kept level the new gem lacks. */
  levelChanged?: { from: number; to: number };
}

export interface GemLevelReport {
  scaling: GemLevelScaling[];
  note?: string;
}

/** swap_gem: the stat diff plus what PoE2 changed or superseded. */
export interface GemSwapResult extends StatDiffResult {
  /** PoE2: the kept level the new gem lacks, and the level it got. */
  levelChanged?: { from: number; to: number };
  supersedes?: Array<{ index: number; name: string }>;
  supersededBy?: Array<{ index: number; name: string }>;
}

export interface GemLevelScaling {
  level: number;
  /** null when the level was refused (see error). */
  dps: number | null;
  dpsDelta: number | null;
  error: string | null;
}

export type { OptimalLinksResult } from './link-search.js';

// ---------------------------------------------------------------------------
// Phase 6: Config / scenario types
// ---------------------------------------------------------------------------

export interface ConfigVarMetadata {
  var: string;
  type: string; // 'check' | 'count' | 'list' | 'text' | 'integer' | ...
  label: string;
  section: string;
  list?: Array<{ val: unknown; label: string }>;
  defaultIndex?: number;
  defaultState?: boolean | number | string;
  ifMult?: string;
  ifFlag?: string;
  ifCond?: string;
  ifEnemyCond?: string;
  ifSkill?: string;
  ifSkillFlag?: string;
  ifSkillData?: string;
  ifSkillList?: string[];
  ifNode?: number;
  ifOption?: string;
  ifVer?: string;
}

export interface ConfigEntry {
  key: string;
  label: string;
  type: string;
  value: boolean | number | string | null;
  validValues?: Array<{ val: unknown; label: string }>;
}

export interface OrganizedConfig {
  sections: Record<string, ConfigEntry[]>;
  raw: Record<string, unknown>;
}

export interface ScenarioResult {
  scenario: string;
  description: string;
  options: Record<string, unknown>;
  before: Stats;
  after: Stats;
  diff: StatDiff;
}

/** A compare_scenarios entry: `after` and `diff` are null when the engine refused the scenario (see error). */
export interface ScenarioComparisonEntry extends Omit<ScenarioResult, 'after' | 'diff'> {
  after: Stats | null;
  diff: StatDiff | null;
  error?: string;
}

export interface ScenarioComparison {
  baseline: Stats;
  scenarios: ScenarioComparisonEntry[];
}

// ---------------------------------------------------------------------------
// Phase 7: optimization advisor helpers
// ---------------------------------------------------------------------------

export interface DiagnosticCheck {
  category: string;
  severity: 'critical' | 'warning' | 'info';
  message: string;
  suggestion: string;
}

/** One row of the bridge's `upgradeSlots`: an item slot PoB's calculations use. */
export interface UpgradeSlot {
  slot: string;
  /** PoE2 also: charm (charm slots), jewel (gear jewel sockets), limb (Transcendent Limb slots). */
  kind: 'gear' | 'flask' | 'treeJewel' | 'abyssal' | 'treeGated' | 'charm' | 'jewel' | 'limb';
  /** PoE2: the charm slots the item in the slot gives. */
  charmSlots?: number;
  occupied: boolean;
  /** Abyssal sockets: the slot of the item that has the socket. */
  parentSlot?: string;
  /** Flask slots: whether the slot is active. */
  active?: boolean;
  /** Flask slots holding a tincture. */
  tincture?: true;
}

export interface UpgradeSuggestion {
  slot: string;
  kind: UpgradeSlot['kind'];
  parentSlot?: string;
  /** Flask slots: whether the slot is active (an inactive one is not measured or ranked). */
  active?: boolean;
  currentItem: EquippedItem | null;
  currentItemName: string | null;
  empty: boolean;
  /** null: not measured (see note). */
  dpsContribution: number | null;
  ehpContribution: number | null;
  /** The gain's score rounded (0-100, 0 = the present item is as good), higher = upgrade first; null for a slot that is not ranked (see note). */
  priority: number | null;
  /** What the benchmark item would add over the present one. */
  gain?: UpgradeGain;
  /** The benchmark item: its base and mods with their own worth. */
  benchmark?: UpgradeBenchmark;
  /** Why the slot has no gain or is not ranked (no benchmark item for its kind, an inactive flask slot, an unmeasured or empty socket), and what the measurement left out. */
  note?: string;
  /** Only on the slots mods were computed for (see suggestUpgrades): PoB's highest-weighted trade mods. */
  suggestedMods?: SuggestedMod[];
  /** Wickerman slots, instead of suggestedMods: the best Viscera parts (generate_trade_search's ranking; score as there). */
  suggestedViscera?: { name: string; score: number }[];
  /** PoB's trade query generator could not weigh mods for the slot (a slot or item it does not support, a refusal, or a failure of the generator). */
  modsError?: string;
  /** Internal (left out of the tool reply): the trade query generator was run for the slot. */
  modsQueried?: true;
  /** The slot could not be measured (refused as input); its contributions are 0. */
  error?: string;
}

export interface SuggestUpgradesOptions {
  modSlots?: number;
  modsPerSlot?: number;
  /** Tests: bounds of the gain estimates. */
  limits?: PotentialLimits;
}

/** Slots that get suggested mods by default (PoB's trade query takes ~0.4-1 s a slot). */
export const DEFAULT_MOD_SLOTS = 3;
export const DEFAULT_MODS_PER_SLOT = 6;
/** Passive-tree jewel sockets suggest_upgrades measures per call (radius and cluster jewels are probe fallbacks, ~0.3-0.5 s each). */
export const MAX_SUGGEST_TREE_JEWELS = 16;

/**
 * A suggest_upgrades row the default modSlots budget skips (suggestedMods / suggestedViscera only with `slot`):
 * an empty or unmeasured jewel / abyssal socket, or an empty Wickerman slot.
 */
export function unrankedSlotOnly(s: Pick<UpgradeSuggestion, 'dpsContribution' | 'kind' | 'empty'>): boolean {
  return (s.empty || s.dpsContribution === null) && (s.kind === 'treeJewel' || s.kind === 'abyssal' || s.kind === 'jewel' || (s.kind === 'treeGated' && s.empty));
}

/** Why suggest_upgrades makes no benchmark item for a row, or undefined when it does. */
function noBenchmark(s: UpgradeSuggestion, targeted: boolean): string | undefined {
  switch (s.kind) {
    case 'flask': return 'flasks and tinctures have no benchmark item';
    case 'charm': return 'charms have no benchmark item';
    case 'limb': return 'Transcendent Limbs have no mods';
    case 'treeGated': return WICKERMAN_SLOTS.has(s.slot) ? 'Viscera parts have no mods' : 'grafts have no benchmark item';
    default:
      // The row's note says why already.
      if ((s.empty && s.kind !== 'gear' && !targeted) || s.dpsContribution === null) return '';
      return undefined;
  }
}

/** PoE2: why a flask or charm slot gets no suggested mods (its mods move few or none of the stats PoB weighs). */
function poe2FlaskModsText(kind: 'flask' | 'charm'): string {
  return `Path of Exile 2 ${kind} mods (recovery, charges, duration, guard, ...) move few or none of the stats Path of Building weighs ` +
    '(DPS, EHP), so a weighted search ranks few or none of them; search_trade_mods lists them and generate_trade_search ' +
    'weightAdjustments weighs the ones you want';
}

/** "flask", "tincture" or "charm": what the slot holds, for notes. */
function activeSlotWord(row: UpgradeSlot): string {
  return row.kind === 'charm' ? 'charm' : row.tincture ? 'tincture' : 'flask';
}

/**
 * PoE2: for each measured row whose item gives charm slots, the active charm slots its unequip variant turns off so
 * no more charms are active than the slots left (the last active charm slots first); none when none need to be.
 * The active charms come from every slot (`allSlots`), not only the measured rows (a `slot` call measures one).
 */
function charmsTurnedOff(
  rows: UpgradeSlot[],
  allSlots: UpgradeSlot[],
  charms: { active: number; limit: number } | undefined,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!charms) return out;
  const activeCharms = allSlots.filter((r) => r.kind === 'charm' && r.active === true && r.occupied).map((r) => r.slot);
  for (const r of rows) {
    if (!r.occupied || !r.charmSlots) continue;
    const excess = charms.active - Math.max(0, charms.limit - r.charmSlots);
    if (excess > 0) out.set(r.slot, activeCharms.slice(-excess));
  }
  return out;
}

/** Why PoB's trade query generator gives a suggest_upgrades slot no suggested mods, or undefined when it can. */
function modsUnsupported(row: UpgradeSlot, empty: boolean, poe2 = false, targeted = false): string | undefined {
  if (poe2) {
    if (row.kind === 'limb') {
      return "Transcendent Limbs are always normal items with fixed implicits, and Path of Building's trade data has no category for them: there are no mods to weigh";
    }
    if (row.kind === 'charm' && empty) {
      return 'Empty charm slot: a charm search weighs the mods of the charm in the slot (its base decides them, and the search is filtered by its base type), so equip a charm first';
    }
    // Flask and charm mods (recovery, charges, duration, guard, ...) seldom move DPS or EHP: searched only when asked for.
    if ((row.kind === 'flask' || row.kind === 'charm') && !targeted) return `${poe2FlaskModsText(row.kind)}; pass slot to run the search anyway`;
    return undefined;
  }
  if (row.kind === 'treeGated' && empty && !WICKERMAN_SLOTS.has(row.slot)) {
    return 'Empty graft slot: a graft search weighs the mods the graft in the slot can roll (its base decides them), so equip a graft first';
  }
  if (row.kind === 'flask' && empty) {
    return 'Empty flask slot: generate_trade_search with flaskType weighs mods for the kind of flask you want';
  }
  return undefined;
}

/** 0-100: the gain's score rounded, at least 1 for any gain. */
function gainPriority(score: number): number {
  return score > 0 ? Math.min(100, Math.max(1, Math.round(score))) : 0;
}

/** PoB output keys the diagnostics read that the bridge's default stat list does not return. */
const DIAGNOSTIC_EXTRA_STATS = ['SpellSuppressionChance', ...HIT_CHECK_STATS] as const;

function pct(n: Stats[string]): number {
  return Math.round(toNumber(n));
}

function runDefenseDiagnostics(stats: Stats): DiagnosticCheck[] {
  const out: DiagnosticCheck[] = [];
  const elements: Array<['FireResist' | 'ColdResist' | 'LightningResist', string]> = [
    ['FireResist', 'Fire'],
    ['ColdResist', 'Cold'],
    ['LightningResist', 'Lightning'],
  ];
  for (const [key, label] of elements) {
    const val = pct(stats[key] ?? 0);
    if (val < 75) {
      out.push({
        category: 'defense',
        severity: 'critical',
        message: `${label} resistance is ${val}% (uncapped)`,
        suggestion: `Cap ${label} resistance at 75% before any other upgrades.`,
      });
    }
    const overKey = `${key}OverCap` as keyof Stats;
    const over = pct(stats[overKey] ?? 0);
    if (over > 50) {
      out.push({
        category: 'defense',
        severity: 'info',
        message: `${label} resistance overcapped by ${over}%`,
        suggestion: `Trade some excess ${label} res for offense or other defenses.`,
      });
    }
  }
  const chaos = pct(stats.ChaosResist ?? 0);
  if (chaos < 0) {
    out.push({
      category: 'defense',
      severity: 'warning',
      message: `Chaos resistance is ${chaos}%`,
      suggestion: 'Aim for 0%+ chaos resistance to survive endgame chaos damage.',
    });
  }
  const life = toNumber(stats.Life ?? 0);
  const es = toNumber(stats.EnergyShield ?? 0);
  if (life < 4000 && es < 3000) {
    out.push({
      category: 'defense',
      severity: 'critical',
      message: `Low effective HP pool: ${Math.round(life)} life, ${Math.round(es)} ES`,
      suggestion: 'Prioritize life on gear (5000+) or ES (8000+) for endgame survival.',
    });
  }
  const supp = pct(stats.SpellSuppressionChance ?? 0);
  if (supp > 0 && supp < 100) {
    out.push({
      category: 'defense',
      severity: 'warning',
      message: `Spell suppression at ${supp}% (not capped)`,
      suggestion: 'Spell suppression rounds down on each hit; cap at 100% or respec out.',
    });
  }
  return out;
}

function runOffenseDiagnostics(
  stats: Stats,
  groups: SkillGroupInfo[],
  tree: PassiveTreeInfo,
  mainSkillAttack: boolean,
  inflicted: HitInflictedDPS,
): DiagnosticCheck[] {
  const out: DiagnosticCheck[] = [];
  const crit = toNumber(stats.CritChance ?? 0);
  const hasRT = tree.summary.keystones.some((k) => /Resolute Technique/i.test(k.name));
  const matters = hitChecksThatMatter(stats, mainSkillAttack, inflicted);
  if (matters.crit && crit > 5 && crit < 40 && !hasRT) {
    out.push({
      category: 'offense',
      severity: 'warning',
      message: `Low crit chance (${crit.toFixed(1)}%)${matters.resolute ? ' without Resolute Technique' : ''}`,
      suggestion: matters.resolute
        ? 'Either invest in crit (50%+ effective) or take Resolute Technique.'
        : 'Either invest in crit (50%+ effective) or spend on other damage instead.',
    });
  }
  const hit = toNumber(stats.HitChance ?? 100);
  if (matters.accuracy && hit < 95 && !hasRT) {
    out.push({
      category: 'offense',
      severity: 'warning',
      message: `Low hit chance (${hit.toFixed(0)}%)`,
      suggestion: `Add accuracy on gear/tree${matters.resolute ? ' or take Resolute Technique' : ''}.`,
    });
  }
  for (const group of groups) {
    if (!group.isMainGroup) continue;
    for (const gem of group.gems) {
      if (!gem.isSupport && (gem.level ?? 0) < 20) {
        out.push({
          category: 'offense',
          severity: 'info',
          message: `Main skill "${gem.name}" is only level ${gem.level ?? '?'}`,
          suggestion: 'Level 20 gems provide significant damage; level the gem in inventory if necessary.',
        });
      }
    }
  }
  return out;
}

function runQoLDiagnostics(groups: SkillGroupInfo[], _items: EquippedItem[]): DiagnosticCheck[] {
  const out: DiagnosticCheck[] = [];
  const allGemNames = groups.flatMap((g) => g.gems.map((gem) => gem.name));
  const movementSkills = ['Flame Dash', 'Shield Charge', 'Whirling Blades', 'Leap Slam', 'Dash', 'Frostblink', 'Lightning Warp'];
  if (!movementSkills.some((m) => allGemNames.includes(m))) {
    out.push({
      category: 'qol',
      severity: 'warning',
      message: 'No movement skill found',
      suggestion: 'Add a movement skill (Flame Dash is universally useful).',
    });
  }
  const guardSkills = ['Steelskin', 'Molten Shell', 'Immortal Call', 'Bone Armour', 'Arcane Cloak'];
  if (!guardSkills.some((g) => allGemNames.includes(g))) {
    out.push({
      category: 'qol',
      severity: 'info',
      message: 'No guard skill found',
      suggestion: 'Consider adding a guard skill (Molten Shell for armour builds, Steelskin otherwise).',
    });
  }
  return out;
}

function formatBuildSummary(info: BuildInfo, stats: Stats): string {
  const lines: string[] = [];
  lines.push(`${info.class ?? 'Unknown'} / ${info.ascendancy ?? 'Unknown'} (Level ${info.level ?? '?'})`);
  if (info.mainSkill) lines.push(`Main Skill: ${info.mainSkill}`);
  lines.push('');
  lines.push(`Combined DPS: ${Math.round(toNumber(stats.CombinedDPS ?? 0)).toLocaleString()}`);
  lines.push(`Life: ${Math.round(toNumber(stats.Life ?? 0)).toLocaleString()}`);
  lines.push(`Energy Shield: ${Math.round(toNumber(stats.EnergyShield ?? 0)).toLocaleString()}`);
  lines.push(`Total EHP: ${Math.round(toNumber(stats.TotalEHP ?? 0)).toLocaleString()}`);
  lines.push('');
  lines.push(`Fire Res: ${pct(stats.FireResist ?? 0)}%`);
  lines.push(`Cold Res: ${pct(stats.ColdResist ?? 0)}%`);
  lines.push(`Lightning Res: ${pct(stats.LightningResist ?? 0)}%`);
  lines.push(`Chaos Res: ${pct(stats.ChaosResist ?? 0)}%`);
  return lines.join('\n');
}
