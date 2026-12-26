/**
 * Community build samples: `add_sample_builds`, `list_samples` and
 * `remove_sample_builds` on the sample store (src/sample-store.ts), plus
 * `freshSampleSnapshots` for the gap report. Sample builds are read in one
 * temporary engine per call (readSampleBuilds), so the loaded build, its undo
 * stack and its crash journal are never touched.
 * Builds come only from what the caller supplies; nothing contacts poe.ninja
 * (validateBuildSource refuses its links).
 *
 * A sample holds the builds of ONE game (`SampleFile.game`, PoE1 or PoE2). Its
 * builds are read in a temporary engine of that game (`SampleEngines`), whatever
 * game the loaded build is.
 */
import { z } from 'zod';
import { decodeBuildCode, encodeBuildCode } from './build-source.js';
import {
  type BuildSnapshot,
  checkedSource,
  compareStatKeys,
  normalizeSnapshot,
  type RawSnapshot,
  resolvedSource,
} from './compare-builds.js';
import type { EngineManager, TemporaryEngineOptions } from './engine-manager.js';
import { type Game, GAME_INFO, gameOfBuildXML, GAMES, isGame } from './game.js';
import type { LuaBridge } from './lua-bridge.js';
import {
  buildIdFor,
  MAX_SAMPLE_BUILDS,
  MAX_SAMPLE_FILE_BYTES,
  MAX_SAMPLE_LABEL,
  MAX_SAMPLES,
  type SampleBuild,
  type SampleFile,
  SampleStore,
  sampleSlug,
  sampleSnapshotFormat,
} from './sample-store.js';
import type { ToolRegistrar } from './tool-registry.js';
import { detectBuildSourceKind, parseBuildURL, UserError } from './validation.js';

export const MAX_ADD_BUILDS = 20;
export const MAX_REMOVE_IDS = 50;
/** Stored as a snapshot's version when the install's manifest has none. */
const UNKNOWN_VERSION = 'unknown';
const TOP_N = 3;
/**
 * Bytes a new build is assumed to add to its sample file, per character of its
 * build code (the code plus its snapshot with item text). Measured on the test
 * fixtures at 3.2-3.9 (an 8-11 KB code gives a 33-35 KB entry); 5 leaves room
 * for builds with more items per code byte. Only an early refusal: the store
 * checks the real size before writing.
 */
const ENTRY_BYTES_PER_CODE_CHAR = 5;

// ---------------------------------------------------------------------------
// Engines by game
// ---------------------------------------------------------------------------

/**
 * A game's engine manager, or null when this caller has none for it. Only
 * list_samples uses it (the PoB version a sample's snapshots are compared with);
 * it never starts or enters an engine. add_sample_builds works on the one
 * engine it is routed to (`prepareAddSampleBuilds`).
 */
export type EngineLookup = (game: Game) => EngineManager | null;

/** A lookup, or one manager (which knows its own game only). */
export type SampleEngineSource = EngineManager | EngineLookup;

function engineLookup(source: SampleEngineSource): EngineLookup {
  if (typeof source === 'function') return source;
  return (game) => (game === source.game ? source : null);
}

/** PoB version of a game's engine, null when this call has none, its paths do not resolve or the version is unknown. */
function versionOf(lookup: EngineLookup, game: Game): string | null {
  const engine = lookup(game);
  return engine && engine.isConfigured() ? engine.pobVersion() : null;
}

const sampleGameText = (game: Game): string => `${GAME_INFO[game].short} (${GAME_INFO[game].label})`;

// ---------------------------------------------------------------------------
// Snapshots: reading, staleness, summaries
// ---------------------------------------------------------------------------

/** A stored snapshot read back (null when missing or not a snapshot object). */
function storedSnapshot(b: SampleBuild): BuildSnapshot | null {
  const data = b.snapshot?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  try {
    return normalizeSnapshot(data as RawSnapshot);
  } catch {
    return null;
  }
}

/** Stale: no usable snapshot, another snapshot format (of the sample's game), or (when `version` is known) another PoB version. */
function isStale(b: SampleBuild, version: string | null, game: Game): boolean {
  if (!b.snapshot || b.snapshot.format !== sampleSnapshotFormat(game)) return true;
  if (version !== null && b.snapshot.pobVersion !== version) return true;
  return storedSnapshot(b) === null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function summary(s: BuildSnapshot | null): { class: string | null; ascendancy: string | null; mainSkill: string | null; level: number | null } {
  const info = s?.info ?? {};
  return { class: str(info.class), ascendancy: str(info.ascendancy), mainSkill: str(info.mainSkill), level: num(info.level) };
}

const withLabel = (label: string | undefined): { label?: string } => (label !== undefined ? { label } : {});

function cleanLabel(label: unknown): string | undefined {
  if (label === undefined || label === null) return undefined;
  if (typeof label !== 'string') throw new UserError('A build label must be a string.');
  const t = label.trim();
  return t ? t.slice(0, MAX_SAMPLE_LABEL) : undefined;
}

/** How the build was given, and the canonical link for a pobb.in / pastebin source. */
function sourceOf(source: string): Pick<SampleBuild, 'source' | 'url'> {
  const kind = detectBuildSourceKind(source);
  if (kind === 'xml') return { source: 'xml' };
  if (kind === 'code') return { source: 'code' };
  const { site, id } = parseBuildURL(source);
  return { source: site, url: site === 'pobb.in' ? `https://pobb.in/${id}` : `https://pastebin.com/${id}` };
}

/** The temporary engine failed (crash, timeout, startup): the call fails, the live engine is unaffected. */
export class TemporaryEngineError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = 'TemporaryEngineError';
  }
}

function firstLine(message: string): string {
  const line = message.split('\n')[0].trim();
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/**
 * A temporary engine's error line without the live engine's crash wording
 * (strike counts, "the next tool call restarts the engine"): the temporary
 * engine's strikes are its own and it is never restarted.
 */
function temporaryDetail(message: string): string {
  const line = firstLine(message);
  if (/^The Path of Building engine stopped during this call/.test(line)) return 'its process exited';
  return line
    .replace(/\(the engine was stopped; strike \d+ of \d+\)/g, '(its process was killed)')
    .replace(/\s*\(strike \d+ of \d+\)/g, '')
    .replace(/[;,]?\s*strike \d+ of \d+/g, '')
    .replace(/\.?\s*Stderr:\s*$/, '');
}

const UNAFFECTED =
  'It was discarded and is not restarted; this is not a crash of the main engine and does not count towards its crash limit; the loaded build and the main engine are unaffected.';

/**
 * What went wrong in the temporary engine, as an error of this call. A
 * UserError (not a TemporaryEngineError) means Path of Building refused that
 * one build and the temporary engine is still fine.
 */
function temporaryFailure(e: unknown, bridge: LuaBridge, step: string, label: string): UserError {
  const message = e instanceof Error ? e.message : String(e);
  if (!bridge.isRunning()) {
    return new TemporaryEngineError(
      `The temporary Path of Building engine started for the sample builds stopped while ${step} the ${label} build (${temporaryDetail(message)}). ` +
        `${UNAFFECTED} Retry the call, or check that the build opens in Path of Building.`,
    );
  }
  if (step === 'loading') {
    const reason = firstLine(message).replace(/\s*\((the engine now has no build loaded|the previously loaded build is still active)[^)]*\)\s*$/, '');
    return new UserError(`Path of Building could not load the ${label} build: ${reason}`);
  }
  if (e instanceof UserError) return new UserError(`The ${label} build: ${message}`);
  return new TemporaryEngineError(
    `Reading the ${label} build in the temporary Path of Building engine started for the sample builds failed: ${temporaryDetail(message)}. ` +
      'The loaded build and the main engine are unaffected.',
  );
}

type SampleRead = { snapshot: BuildSnapshot } | { error: UserError };

/**
 * Read each build (item text included) in one temporary engine in turn, one
 * entry per build in order; a build PoB refuses (on load or read, the engine
 * still alive) keeps its error. A crash, timeout or failed start is a
 * TemporaryEngineError, never the live engine's crash wording.
 */
async function readSampleBuilds(
  engine: EngineManager,
  builds: Array<{ label: string; xml: string }>,
  options: TemporaryEngineOptions,
  tool: string,
): Promise<SampleRead[]> {
  const stats = compareStatKeys(engine.game);
  try {
    return await engine.withTemporaryEngine(async (bridge) => {
      const out: SampleRead[] = [];
      for (const { label, xml } of builds) {
        let step = 'loading';
        try {
          await bridge.send({ cmd: 'loadXML', xml, name: `sample build ${label}` });
          step = 'reading';
          out.push({ snapshot: normalizeSnapshot(await bridge.send<RawSnapshot>({ cmd: 'compareSnapshot', stats, itemText: true })) });
        } catch (e) {
          const failure = temporaryFailure(e, bridge, step, label);
          if (failure instanceof TemporaryEngineError) throw failure;
          out.push({ error: failure });
        }
      }
      return out;
    }, { ...options, tool });
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new TemporaryEngineError(
      `The temporary Path of Building engine for the sample builds could not start (${temporaryDetail((e as Error).message)}). ${UNAFFECTED}`,
    );
  }
}

const snapshotRecord = (snapshot: BuildSnapshot, version: string, game: Game): NonNullable<SampleBuild['snapshot']> => ({
  pobVersion: version,
  format: sampleSnapshotFormat(game),
  data: snapshot,
});

// ---------------------------------------------------------------------------
// freshSampleSnapshots (the gap report's read of a sample)
// ---------------------------------------------------------------------------

export interface FreshSampleBuild {
  id: string;
  label?: string;
  /** compareSnapshot of the build, with item text. */
  snapshot: BuildSnapshot;
}

export interface FreshSamples {
  /** The sample as saved (with the refreshed snapshots). */
  file: SampleFile;
  builds: FreshSampleBuild[];
  /** Builds left out of this read: PoB refused them now. They stay in the file. */
  dropped: Array<{ id: string; label?: string; error: string }>;
}

/**
 * Every build of `sampleName` with a current snapshot. Stale snapshots (another
 * PoB version or snapshot format, or unreadable) are re-read in ONE temporary
 * engine and saved back (only for builds still in the file when it is saved).
 * A build PoB now refuses is listed under `dropped` with its error and kept in
 * the file; a temporary-engine failure throws (TemporaryEngineError). Call it
 * from inside engine.run() (a shared gate slot), as every temporary engine.
 */
export async function freshSampleSnapshots(
  engine: EngineManager,
  store: SampleStore,
  sampleName: string,
  options: TemporaryEngineOptions & { tool?: string } = {},
): Promise<FreshSamples> {
  const { tool = 'community_gap_report', ...temporary } = options;
  const file = await store.get(sampleName);
  // The engine is the loaded build's game; its calculator can only measure builds of that game.
  if (file.game !== engine.game) {
    throw new UserError(
      `Sample "${file.name}" holds ${sampleGameText(file.game)} builds, but the loaded build is ${sampleGameText(engine.game)}: ` +
        `${tool} compares the loaded build with a sample of the same game. Load a ${GAME_INFO[file.game].short} build or use a ${GAME_INFO[engine.game].short} sample (list_samples \`game\`).`,
    );
  }
  const version = engine.pobVersion() ?? UNKNOWN_VERSION;
  const fresh = new Map<string, BuildSnapshot>();
  const dropped: FreshSamples['dropped'] = [];
  const toRead: Array<{ build: SampleBuild; xml: string }> = [];
  for (const b of file.builds.filter((x) => isStale(x, version, file.game))) {
    try {
      toRead.push({ build: b, xml: decodeBuildCode(b.code) });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      dropped.push({ id: b.id, ...withLabel(b.label), error: `its saved build code does not decode: ${e.message}` });
    }
  }
  if (toRead.length) {
    const reads = await readSampleBuilds(engine, toRead.map(({ build, xml }) => ({ label: build.id, xml })), temporary, tool);
    reads.forEach((r, k) => {
      const b = toRead[k].build;
      if ('error' in r) dropped.push({ id: b.id, ...withLabel(b.label), error: r.error.message });
      else fresh.set(b.id, r.snapshot);
    });
  }
  let saved = file;
  if (fresh.size) {
    // update() without `create` refuses a sample removed meanwhile before calling back, so `cur` is set.
    saved = await store.update(sampleName, (cur) => {
      const next: SampleFile = {
        ...cur!,
        builds: cur!.builds.map((b) => (fresh.has(b.id) ? { ...b, snapshot: snapshotRecord(fresh.get(b.id)!, version, file.game) } : b)),
      };
      return { file: next, result: next };
    });
  }
  // Every build of the saved file is in `builds` or `dropped`: one another call
  // added during the refresh is used when its snapshot is current.
  const droppedIds = new Set(dropped.map((d) => d.id));
  const builds: FreshSampleBuild[] = [];
  for (const b of saved.builds) {
    if (droppedIds.has(b.id)) continue;
    const snapshot = fresh.get(b.id) ?? (isStale(b, version, saved.game) ? null : storedSnapshot(b));
    if (snapshot) builds.push({ id: b.id, ...withLabel(b.label), snapshot });
    else dropped.push({ id: b.id, ...withLabel(b.label), error: 'added or changed while the sample was being refreshed; retry' });
  }
  return { file: saved, builds, dropped };
}

// ---------------------------------------------------------------------------
// add_sample_builds
// ---------------------------------------------------------------------------

/** One build argument after its source was decoded or downloaded. */
interface ResolvedBuild {
  index: number;
  arg: string;
  source: string;
  label?: string;
  /** The build XML, or why it could not be had (a download or decode error). */
  xml?: string;
  error?: string;
}

export interface AddSampleBuildsArgs {
  sample: string;
  builds: Array<{ source: string; label?: string }>;
  /** The sample's game when the caller named one explicitly; a new sample otherwise takes its first build's. */
  game?: Game;
  /** Internal: the sources `prepareAddSampleBuilds` already decoded / downloaded, so the routed call does not fetch twice. */
  resolved?: ResolvedBuild[];
}

/** The sample's file when it exists; null when it does not and one more may be created. */
async function existingSample(store: SampleStore, name: string): Promise<SampleFile | null> {
  const file = await store.find(name);
  if (!file && (await store.sampleCount()) >= MAX_SAMPLES) {
    throw new UserError(`At most ${MAX_SAMPLES} samples can be saved; remove one first (remove_sample_builds deleteSample).`);
  }
  return file;
}

/** The arguments checked (UserError), each build's source validated and its label cleaned. */
function checkedAddArgs(args: AddSampleBuildsArgs): { name: string; inputs: Array<Omit<ResolvedBuild, 'xml' | 'error'>> } {
  sampleSlug(args.sample);
  if (args.game !== undefined && !isGame(args.game)) throw new UserError(`game: use one of ${GAMES.map((g) => `'${g}'`).join(', ')}.`);
  if (!Array.isArray(args.builds) || args.builds.length < 1 || args.builds.length > MAX_ADD_BUILDS) {
    throw new UserError(`builds: give 1-${MAX_ADD_BUILDS} builds per call (got ${Array.isArray(args.builds) ? args.builds.length : 'none'}).`);
  }
  const inputs = args.builds.map((b, index) => ({
    index,
    arg: `builds[${index}].source`,
    source: checkedSource(b?.source, `builds[${index}].source`),
    label: cleanLabel(b?.label),
  }));
  return { name: args.sample.trim(), inputs };
}

/** Downloads and decoding: a source that cannot be had keeps its error. No engine is involved. */
async function resolveInputs(inputs: Array<Omit<ResolvedBuild, 'xml' | 'error'>>): Promise<ResolvedBuild[]> {
  return Promise.all(
    inputs.map(async (b) => {
      try {
        return { ...b, xml: await resolvedSource(b.source, b.arg) };
      } catch (e) {
        if (e instanceof UserError) return { ...b, error: e.message };
        throw e;
      }
    }),
  );
}

/**
 * The sample's game: the explicit one, else the existing sample's, else the
 * first build whose root element names a game, else PoE1. An explicit game
 * that contradicts the existing sample is a UserError.
 */
function decideSampleGame(name: string, explicit: Game | undefined, existing: SampleFile | null, resolved: ResolvedBuild[]): Game {
  if (existing && explicit !== undefined && explicit !== existing.game) {
    throw new UserError(
      `Sample "${name}" holds ${sampleGameText(existing.game)} builds, so game: '${explicit}' does not fit it. ` +
        `A sample holds builds of one game; use another sample name for ${GAME_INFO[explicit].short} builds.`,
    );
  }
  return (
    explicit ??
    existing?.game ??
    resolved.map((r) => (r.xml !== undefined ? gameOfBuildXML(r.xml) : null)).find((g): g is Game => g !== null) ??
    'poe1'
  );
}

/**
 * Routing for add_sample_builds (the registrar's `route`, which runs before
 * any engine gate): works out the sample's game without an engine (explicit
 * game, else the existing sample's, else the first build's root element;
 * downloads happen here) and returns it with the arguments carrying the
 * resolved sources. The call then runs on that game's engine only, so it
 * never holds, enters or boots another game's engine.
 */
export async function prepareAddSampleBuilds(
  store: SampleStore,
  args: AddSampleBuildsArgs,
  explicit?: Game,
): Promise<{ game: Game; args: AddSampleBuildsArgs }> {
  const asked: AddSampleBuildsArgs = { ...args, game: explicit ?? args.game };
  const { name, inputs } = checkedAddArgs(asked);
  const existing = await existingSample(store, name);
  const resolved = asked.resolved ?? (await resolveInputs(inputs));
  return { game: decideSampleGame(name, asked.game, existing, resolved), args: { ...asked, resolved } };
}

const fileBytes = (file: SampleFile): number => Buffer.byteLength(`${JSON.stringify(file)}\n`, 'utf8');

/**
 * Decode, deduplicate and read new builds (one temporary engine), then save
 * them. Nothing is saved when the temporary engine fails; a build PoB refuses
 * is reported under `failed` and the others are still added.
 */
export async function addSampleBuilds(
  engine: EngineManager,
  store: SampleStore,
  args: AddSampleBuildsArgs,
  options: TemporaryEngineOptions = {},
): Promise<Record<string, unknown>> {
  const { name, inputs } = checkedAddArgs(args);
  const existing = await existingSample(store, name);
  // Downloads and decoding happen before any engine work (already done when the call was routed).
  const resolved = args.resolved ?? (await resolveInputs(inputs));
  const sampleGame = decideSampleGame(name, args.game, existing, resolved);
  const why = args.game !== undefined ? ` (game: '${args.game}')` : existing ? '' : ' (the first build added decides)';
  const failed: Array<{ index: number; label?: string; error: string }> = [];
  const duplicates: Array<{ id: string; label?: string }> = [];
  const fresh: Array<ResolvedBuild & { xml: string; id: string; code: string }> = [];
  const known = new Set(existing?.builds.map((b) => b.id) ?? []);
  for (const r of resolved) {
    if (r.xml === undefined) {
      failed.push({ index: r.index, ...withLabel(r.label), error: r.error ?? 'the build could not be read' });
      continue;
    }
    // A build of the other game (by its root element) is never saved here; a root of neither game is left to Path of Building to refuse.
    const buildGame = gameOfBuildXML(r.xml);
    if (buildGame && buildGame !== sampleGame) {
      failed.push({
        index: r.index,
        ...withLabel(r.label),
        error:
          `this is a ${GAME_INFO[buildGame].label} build, but sample "${name}" holds ${sampleGameText(sampleGame)} builds${why}; ` +
          'a sample holds builds of one game: add it to another sample.',
      });
      continue;
    }
    const id = buildIdFor(r.xml);
    if (known.has(id)) {
      duplicates.push({ id, ...withLabel(r.label) });
      continue;
    }
    known.add(id);
    fresh.push({ ...r, xml: r.xml, id, code: encodeBuildCode(r.xml) });
  }
  const count = existing?.builds.length ?? 0;
  if (count + fresh.length > MAX_SAMPLE_BUILDS) {
    throw new UserError(
      `A sample holds at most ${MAX_SAMPLE_BUILDS} builds: "${name}" has ${count} and this call adds ${fresh.length} new ones. ` +
        'Remove builds first (remove_sample_builds) or add fewer. Nothing was added.',
    );
  }
  if (fresh.length) {
    const estimate =
      (existing ? fileBytes(existing) : 1024) + fresh.reduce((n, b) => n + b.code.length * ENTRY_BYTES_PER_CODE_CHAR, 0);
    if (estimate > MAX_SAMPLE_FILE_BYTES) {
      throw new UserError(
        `Sample "${name}" would grow past its ${MAX_SAMPLE_FILE_BYTES / (1024 * 1024)} MB file limit with these builds (about ${Math.ceil(estimate / 1024)} KB). ` +
          'Remove builds first (remove_sample_builds), add fewer, or start another sample. Nothing was added.',
      );
    }
  }
  const reply = (finalCount: number, added: SampleBuild[]): Record<string, unknown> => ({
    sample: name,
    game: sampleGame,
    count: finalCount,
    added: added.map((b) => ({ id: b.id, ...withLabel(b.label), ...summary(storedSnapshot(b)) })),
    duplicates,
    failed: failed.sort((x, y) => x.index - y.index),
  });
  if (!fresh.length) return reply(count, []);

  // One temporary engine of the sample's game: the call was routed to that game's engine, the only one it uses.
  if (engine.game !== sampleGame) {
    throw new UserError(
      `Sample "${name}" holds ${sampleGameText(sampleGame)} builds but this call runs on the ${sampleGameText(engine.game)} engine ` +
        '(the sample changed meanwhile); retry add_sample_builds. Nothing was added.',
    );
  }
  const reads = await readSampleBuilds(engine, fresh.map((b) => ({ label: `builds[${b.index}]`, xml: b.xml })), options, 'add_sample_builds');
  const version = engine.pobVersion() ?? UNKNOWN_VERSION;
  const now = new Date().toISOString();
  const readOk: SampleBuild[] = [];
  reads.forEach((r, k) => {
    const b = fresh[k];
    if ('error' in r) {
      failed.push({ index: b.index, ...withLabel(b.label), error: r.error.message });
      return;
    }
    readOk.push({ id: b.id, ...withLabel(b.label), ...sourceOf(b.source), code: b.code, addedAt: now, snapshot: snapshotRecord(r.snapshot, version, sampleGame) });
  });
  if (!readOk.length) return reply(count, []);

  // Another call may have added builds since the checks above: the cap is checked again on the file as it is now.
  const lateDuplicates: typeof duplicates = [];
  let saved: { count: number; added: SampleBuild[] };
  try {
    saved = await store.update(
      name,
      (cur) => {
        if (cur && cur.game !== sampleGame) {
          throw new UserError(
            `Nothing was added: sample "${name}" now holds ${sampleGameText(cur.game)} builds (another call created it meanwhile), not ${sampleGameText(sampleGame)}.`,
          );
        }
        const base: SampleFile = cur ?? { version: 2, game: sampleGame, name, createdAt: now, updatedAt: now, builds: [] };
        const ids = new Set(base.builds.map((b) => b.id));
        const added: SampleBuild[] = [];
        for (const b of readOk) {
          // Added by another call in the meantime.
          if (ids.has(b.id)) lateDuplicates.push({ id: b.id, ...withLabel(b.label) });
          else {
            ids.add(b.id);
            added.push(b);
          }
        }
        if (base.builds.length + added.length > MAX_SAMPLE_BUILDS) {
          throw new UserError(
            `Nothing was added: sample "${name}" would exceed ${MAX_SAMPLE_BUILDS} builds (now ${base.builds.length}, this call adds ${added.length}; ` +
              'another call added builds meanwhile). Remove builds first (remove_sample_builds) or add fewer.',
          );
        }
        const builds = [...base.builds, ...added];
        return { file: { ...base, builds }, result: { count: builds.length, added } };
      },
      { create: true },
    );
  } catch (e) {
    // The store's own refusals (file size, sample count), raised before anything is written.
    if (e instanceof UserError && !e.message.startsWith('Nothing was added')) throw new UserError(`Nothing was added: ${e.message}`);
    throw e;
  }
  duplicates.push(...lateDuplicates);
  return reply(saved.count, saved.added);
}

// ---------------------------------------------------------------------------
// list_samples
// ---------------------------------------------------------------------------

export interface ListSamplesArgs {
  /** Only the samples of this game (a named `sample` of another game is refused). */
  game?: Game;
  sample?: string;
  build?: string;
  slot?: string;
}

function top(values: Array<string | null>): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const v of values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_N)
    .map(([name, count]) => ({ name, count }));
}

function findBuild(file: SampleFile, id: string): SampleBuild {
  const want = id.trim().toLowerCase();
  const b = file.builds.find((x) => x.id === want);
  if (!b) {
    throw new UserError(
      `Sample "${file.name}" has no build "${id}".` +
        (file.builds.length ? ` Its builds: ${file.builds.map((x) => x.id).join(', ')}.` : ' It has no builds.'),
    );
  }
  return b;
}

function buildRow(b: SampleBuild, version: string | null, game: Game): Record<string, unknown> {
  return {
    id: b.id,
    ...withLabel(b.label),
    ...summary(storedSnapshot(b)),
    addedAt: b.addedAt,
    ...(isStale(b, version, game) ? { stale: true } : {}),
  };
}

/** Every sample, one sample's builds, or one build's items (and one item's text). Read-only. */
export async function listSamples(engineSource: SampleEngineSource, store: SampleStore, args: ListSamplesArgs = {}): Promise<Record<string, unknown>> {
  const lookup = engineLookup(engineSource);
  if (args.build !== undefined && args.sample === undefined) throw new UserError('`build` needs `sample`.');
  if (args.slot !== undefined && args.build === undefined) throw new UserError('`slot` needs `sample` and `build`.');
  if (args.game !== undefined && !isGame(args.game)) throw new UserError(`game: use one of ${GAMES.map((g) => `'${g}'`).join(', ')}.`);
  if (args.sample === undefined) {
    // Each file is read once, and only its summary is kept.
    const rows = await store.listWith((file) => {
      const sums = file.builds.map((b) => summary(storedSnapshot(b)));
      return { ascendancies: top(sums.map((s) => s.ascendancy ?? s.class)), mainSkills: top(sums.map((s) => s.mainSkill)) };
    });
    // A file that could not be read has no known game: it is always listed, with its error.
    const samples = rows
      .filter((r) => args.game === undefined || r.error !== undefined || r.game === args.game)
      .map((r) =>
        r.error !== undefined ? { name: r.name, error: r.error } : { name: r.name, game: r.game, count: r.count, updatedAt: r.updatedAt, ...r.summary },
      );
    return { samples };
  }

  const file = await store.get(args.sample);
  if (args.game !== undefined && args.game !== file.game) {
    throw new UserError(`Sample "${file.name}" holds ${sampleGameText(file.game)} builds, not ${sampleGameText(args.game)}.`);
  }
  const version = versionOf(lookup, file.game);
  if (args.build === undefined) {
    return { sample: file.name, game: file.game, count: file.builds.length, updatedAt: file.updatedAt, builds: file.builds.map((b) => buildRow(b, version, file.game)) };
  }

  const b = findBuild(file, args.build);
  const snap = storedSnapshot(b);
  const items = snap?.items ?? [];
  const out: Record<string, unknown> = {
    sample: file.name,
    game: file.game,
    build: { ...buildRow(b, version, file.game), source: b.source, ...(b.url ? { url: b.url } : {}) },
    items: items.map((i) => ({
      slot: i.slot,
      name: i.name ?? null,
      base: i.base ?? null,
      rarity: i.rarity ?? null,
      ...(i.swap ? { swap: true } : {}),
      ...(i.inactive ? { inactive: true } : {}),
      ...(i.flaskActive === false ? { flaskActive: false } : {}),
    })),
    ...(snap ? {} : { note: 'This build has no readable snapshot yet; the next community_gap_report reads it again.' }),
  };
  if (args.slot !== undefined) {
    const want = args.slot.trim();
    // swap_item names passive-tree sockets "Jewel <id>"; the snapshot lists them as "Tree jewel <id>".
    const alias = /^Jewel (\d+)$/i.exec(want);
    const item =
      items.find((i) => i.slot.toLowerCase() === want.toLowerCase()) ??
      (alias ? items.find((i) => i.slot === `Tree jewel ${alias[1]}`) : undefined);
    if (!item) {
      throw new UserError(
        `Build ${b.id} has no item in slot "${want}".` + (items.length ? ` Its slots: ${items.map((i) => i.slot).join(', ')}.` : ''),
      );
    }
    if (typeof item.text !== 'string') {
      throw new UserError(`Path of Building gave no item text for "${item.slot}" of build ${b.id}, so it cannot be copied from the sample.`);
    }
    const tree = /^Tree jewel (\d+)$/.exec(item.slot);
    out.item = {
      slot: item.slot,
      itemText: item.text,
      ...(tree ? { note: `Passive-tree socket ${tree[1]}: swap_item takes this slot as "Jewel ${tree[1]}".` } : {}),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// remove_sample_builds
// ---------------------------------------------------------------------------

export interface RemoveSampleBuildsArgs {
  sample: string;
  ids?: string[];
  deleteSample?: boolean;
}

/** Remove builds by id (all ids checked first) or delete the whole sample. */
export async function removeSampleBuilds(store: SampleStore, args: RemoveSampleBuildsArgs): Promise<Record<string, unknown>> {
  const hasIds = args.ids !== undefined;
  if (hasIds === (args.deleteSample === true)) {
    throw new UserError('Pass either `ids` (builds to remove) or `deleteSample: true` (removes the whole sample), not both.');
  }
  if (args.deleteSample) {
    const game = await store.delete(args.sample);
    return { sample: args.sample.trim(), ...(game ? { game } : {}), deleted: true };
  }
  const ids = [...new Set((args.ids ?? []).map((id) => String(id).trim().toLowerCase()))];
  if (ids.length < 1 || ids.length > MAX_REMOVE_IDS) throw new UserError(`ids: give 1-${MAX_REMOVE_IDS} build ids.`);
  return store.update(args.sample, (cur) => {
    const file = cur!;
    const have = new Set(file.builds.map((b) => b.id));
    const unknown = ids.filter((id) => !have.has(id));
    if (unknown.length) {
      throw new UserError(
        `Sample "${file.name}" has no build ${unknown.map((id) => `"${id}"`).join(', ')}; nothing was removed.` +
          (file.builds.length ? ` Its builds: ${file.builds.map((b) => b.id).join(', ')}.` : ''),
      );
    }
    const builds = file.builds.filter((b) => !ids.includes(b.id));
    return { file: { ...file, builds }, result: { sample: file.name, game: file.game, removed: ids, count: builds.length } };
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const sampleName = z.string().min(1).max(80).describe("1-60 letters, digits, spaces and - _ . ' ( ) +.");

/**
 * `engines`: the lookup of the server's per-game engines (`(g) => engines.get(g)`),
 * used by list_samples (a plain tool) only, to compare snapshots with each
 * game's PoB version. A single manager still works, for its own game only.
 * add_sample_builds is routed to the sample's game before its engine gate
 * (`prepareAddSampleBuilds`), so it needs no lookup.
 */
export function registerCommunitySamples(tools: ToolRegistrar, engines: SampleEngineSource, store: SampleStore = new SampleStore()): void {
  tools.engine<AddSampleBuildsArgs>(
    'add_sample_builds',
    {
      description:
        'Save community builds in a named sample on disk (created if missing), for community_gap_report. The loaded build is not changed. ' +
        'poe.ninja links are refused: copy the build code with its "Path of Building" button. A sample holds builds of one game: `game`, else the sample\'s, else that of the first build. ' +
        `Builds that cannot be read are listed in \`failed\`, ones already there in \`duplicates\`; the others are added. At most ${MAX_SAMPLE_BUILDS} builds per sample.`,
      inputSchema: {
        sample: sampleName,
        builds: z
          .array(
            z.object({
              source: z.string().min(1).describe('As load_build takes it: build code, pobb.in or pastebin URL, or XML.'),
              label: z.string().max(MAX_SAMPLE_LABEL).optional().describe('Short note, e.g. "RF Chieftain #3".'),
            }),
          )
          .min(1)
          .max(MAX_ADD_BUILDS),
      },
    },
    // The handler's engine is the sample's game's (routed below): the call never touches the other game's engine.
    async (args, _session, { engine }) => addSampleBuilds(engine, store, args),
    { route: (args, explicit) => prepareAddSampleBuilds(store, args, explicit) },
  );

  tools.plain<ListSamplesArgs>(
    'list_samples',
    {
      description:
        'List the saved community samples. With `sample`: its builds (`stale`: read with another Path of Building version). With `build` too: the items of that build by slot. With `slot` too: the text of that item, for compare_items, swap_item or apply_changes.',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('Only samples of this game.'),
        sample: sampleName.optional(),
        build: z.string().min(1).max(40).optional().describe('Build id, from the list of builds.'),
        slot: z.string().min(1).max(80).optional().describe('E.g. "Ring 1", "Tree jewel 26725".'),
      },
    },
    async (args) => listSamples(engines, store, args),
  );

  tools.plain<RemoveSampleBuildsArgs>(
    'remove_sample_builds',
    {
      description:
        'Remove builds from a saved community sample by id, or the whole sample with `deleteSample: true`. It cannot be undone. The loaded build is not changed.',
      inputSchema: {
        sample: sampleName,
        ids: z.array(z.string().min(1).max(40)).min(1).max(MAX_REMOVE_IDS).optional().describe('From list_samples.'),
        deleteSample: z.boolean().optional(),
      },
    },
    async (args) => removeSampleBuilds(store, args),
  );
}
