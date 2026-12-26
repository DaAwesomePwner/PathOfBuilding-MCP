// Community samples (src/community-samples.ts): add_sample_builds,
// list_samples, remove_sample_builds and freshSampleSnapshots, on the sample
// store in a temporary POB_MCP_CONFIG_DIR.
//
//   0. Refusals before any engine start: 21 builds in one call, a bad source,
//      a 51st build in a sample.
//   1. Add 3 builds (raw XML, build code, build code) and one PoB refuses:
//      3 added with class / ascendancy / main skill / level, 1 `failed` with
//      its reason, one temporary engine; the live build, undo depth and crash
//      journal unchanged.
//   2. Duplicates (same XML as raw XML and as a code) are reported, not added,
//      and start no engine.
//   3. list_samples: all / sample / sample + build / + slot (item text that
//      swap_item accepts, for a gear slot and a tree jewel); bad lookups refused.
//      compareSnapshot without itemText has no item text.
//   4. freshSampleSnapshots: stale snapshots (other pobVersion / format) are
//      re-read in one temporary engine and saved; a build PoB now refuses is
//      dropped from the result but kept in the file. Builds another call adds
//      during the refresh are in `builds` (current snapshot) or `dropped`.
//   5. A temporary engine that crashes or times out fails add_sample_builds
//      with nothing saved; the live engine keeps working with no strike.
//      So does one that fails to start. With the live crash breaker open the
//      call is refused naming the tool; after a PoB update on disk (stale
//      engine) no temporary engine starts either.
//   5b. Two concurrent adds to one sample lose no build; two racing past the
//      50-build cap: one is added, the other is refused ("Nothing was added");
//      a sample file that would pass 8 MB is refused before any engine start.
//      Two temporary engines are never alive at once, and engine tools run
//      to their end while one is up, just started or about to read a build.
//   6. remove_sample_builds: unknown id refused with nothing changed, ids
//      removed, deleteSample removes the file.
//   7. Over MCP: the three tools are reachable and reply compact JSON.
//   8. Samples are per game: a sample's game is the explicit one, else the
//      existing sample's, else its first build's (root element); a build of the
//      other game is `failed` and never saved (no engine started for it); a v1
//      file reads as PoE1 and becomes v2 when saved; list_samples filters by
//      game; remove reports it; the gap report's sample refresh refuses a
//      sample of another game than the loaded build. With POB2_PATH: PoE2
//      builds are read in a PoE2 temporary engine (never a PoE1 one), refreshed
//      in one too, and a crash there saves nothing (skipped without POB2_PATH,
//      failed with REQUIRE_POB=1).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { TrackedBridge } from './_tracked-bridge.js';
import type { BuildSession } from '../src/build-session.js';
import { encodeBuildCode } from '../src/build-source.js';
import {
  addSampleBuilds,
  type AddSampleBuildsArgs,
  freshSampleSnapshots,
  listSamples,
  prepareAddSampleBuilds,
  registerCommunitySamples,
  removeSampleBuilds,
  TemporaryEngineError,
} from '../src/community-samples.js';
import type { ToolRegistrar } from '../src/tool-registry.js';
import type { Game } from '../src/game.js';
import { EngineManager, EngineNotReadyError } from '../src/engine-manager.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { buildIdFor, SAMPLE_SNAPSHOT_FORMAT, SampleStore, sampleSnapshotFormat } from '../src/sample-store.js';
import { UserError } from '../src/validation.js';
import { setupTestEnv, skipOrFail } from './_skip.js';

// Always a fresh directory: these tests write sample files.
process.env.POB_MCP_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-samples-'));

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function expectError<T extends Error>(p: Promise<unknown>, cls: new (...a: never[]) => T, pattern: RegExp, label: string): Promise<T> {
  try {
    await p;
  } catch (e) {
    assert(e instanceof cls, `${label}: expected ${cls.name}, got ${String(e)}`);
    assert(pattern.test(e.message), `${label}: unexpected message: ${e.message}`);
    return e;
  }
  throw new Error(`${label}: expected an error`);
}

/** JSON with object keys sorted (Lua's pairs() order is not stable across processes). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

const RING = `Rarity: RARE
Sample Ring
Coral Ring
Item Level: 63
Implicits: 1
+30 to maximum Life
+150 to maximum Life
+30% to all Elemental Resistances`;
const TREE_SOCKET = 36634; // holds the fixture's Cataclysm Stone
const BAD_XML = '<PathOfBuilding><Build level="1"';
const SAMPLE = 'Test Sample';

interface BuildRow { id: string; label?: string; class: string | null; ascendancy: string | null; mainSkill: string | null; level: number | null; stale?: boolean }
interface AddResult { sample: string; game: Game; count: number; added: BuildRow[]; duplicates: Array<{ id: string; label?: string }>; failed: Array<{ index: number; label?: string; error: string }> }

async function main(): Promise<void> {
  const { paths, fixturePath } = setupTestEnv();
  const fixtureXml = readFileSync(fixturePath, 'utf8').trim();
  const masteriesXml = readFileSync(path.join(path.dirname(fixturePath), 'ConvertTreeMasteries.xml'), 'utf8').trim();
  const itemSetsXml = readFileSync(path.join(path.dirname(fixturePath), 'OccVortexItemSets.xml'), 'utf8').trim();

  const temp: TrackedBridge[] = [];
  // Created inside the temporary-engine mutex, so created and not yet disposed = alive.
  const count = { alive: 0, max: 0 };
  // Runs once, right after the next temporary engine started (a write by "another call" mid-refresh).
  let onTemporaryStart: (() => Promise<void>) | null = null;
  const engine = new EngineManager({
    temporaryBridgeFactory: (p, o) => {
      const bridge = new TrackedBridge(p, o.timeoutMs, { testFaults: o.testFaults });
      temp.push(bridge);
      count.alive++;
      count.max = Math.max(count.max, count.alive);
      const dispose = bridge.dispose.bind(bridge);
      bridge.dispose = async () => {
        await dispose();
        count.alive--;
      };
      const start = bridge.start.bind(bridge);
      bridge.start = async () => {
        await start();
        const hook = onTemporaryStart;
        onTemporaryStart = null;
        if (hook) await hook();
      };
      return bridge;
    },
  });
  const store = new SampleStore();
  const sampleFile = path.join(store.dir, 'test-sample.json');
  const run = <T>(fn: (s: BuildSession) => Promise<T>): Promise<T> => engine.run(fn);
  const add = (args: { sample: string; game?: Game; builds: Array<{ source: string; label?: string }> }, opts = {}): Promise<AddResult> =>
    run(() => addSampleBuilds(engine, store, args, opts)) as unknown as Promise<AddResult>;
  const list = (args: { game?: Game; sample?: string; build?: string; slot?: string } = {}): Promise<Record<string, unknown>> => listSamples(engine, store, args);
  const liveBridge = (s: BuildSession): LuaBridge => (s as unknown as { bridge: LuaBridge }).bridge;
  const liveState = (): Promise<string> =>
    run(async (s) => JSON.stringify([await s.exportXML(), s.undoStackDepth(), liveBridge(s).getRecoveryState(), liveBridge(s).getSpawnCount()]));
  const allTempDead = async (label: string): Promise<void> => {
    assert(engine.temporaryEngineCount() === 0, `${label}: a temporary engine is still registered`);
    for (const bridge of temp) await bridge.assertStopped(label);
  };

  async function crossGameTests(): Promise<void> {
    const poe2Xml = readFileSync(path.join(path.dirname(fixturePath), 'poe2', 'Core.xml'), 'utf8').trim();
    assert(poe2Xml.includes('<PathOfBuilding2>'), 'the PoE2 fixture is a PathOfBuilding2 build');
    const stateBefore = await liveState();
    const codeB = encodeBuildCode(itemSetsXml);

    // ---- 8a: no PoE2 engine involved
    const P1 = 'PoE1 Sample';
    const p1File = path.join(store.dir, 'poe1-sample.json');
    const started = temp.length;
    // The first build decides a new sample's game; a build of the other game fails and is never saved.
    const mixed = await add({ sample: P1, builds: [{ source: fixtureXml, label: 'poe1' }, { source: poe2Xml, label: 'poe2' }] });
    assert(mixed.game === 'poe1' && mixed.count === 1 && mixed.added.length === 1 && mixed.failed.length === 1, `mixed add: ${JSON.stringify(mixed)}`);
    assert(mixed.failed[0].index === 1 && mixed.failed[0].label === 'poe2' &&
      /^this is a Path of Exile 2 build, but sample "PoE1 Sample" holds PoE1 \(Path of Exile 1\) builds \(the first build added decides\); a sample holds builds of one game/.test(mixed.failed[0].error),
      `mixed failed: ${JSON.stringify(mixed.failed)}`);
    assert(temp.length === started + 1, 'one temporary engine (PoE1) for the PoE1 build');
    const p1 = JSON.parse(readFileSync(p1File, 'utf8')) as { version: number; game: string; builds: Array<{ id: string }> };
    assert(p1.version === 2 && p1.game === 'poe1' && p1.builds.length === 1 && p1.builds[0].id === buildIdFor(fixtureXml), 'PoE1 sample file');
    // Only builds of the other game: nothing is read, nothing is created.
    const only2 = await add({ sample: 'Only PoE2', game: 'poe1', builds: [{ source: poe2Xml }] });
    assert(only2.count === 0 && only2.added.length === 0 && only2.failed.length === 1 && /\(game: 'poe1'\)/.test(only2.failed[0].error), `only poe2 builds: ${JSON.stringify(only2)}`);
    assert(!existsSync(path.join(store.dir, 'only-poe2.json')), 'a call with nothing to save created the sample');
    assert(temp.length === started + 1, 'builds of the other game started a temporary engine');
    // An explicit game that does not fit the existing sample is refused.
    await expectError(add({ sample: P1, game: 'poe2', builds: [{ source: codeB }] }), UserError, /holds PoE1 \(Path of Exile 1\) builds, so game: 'poe2' does not fit it/, 'game vs existing sample');
    await expectError(add({ sample: P1, game: 'poe3' as Game, builds: [{ source: codeB }] }), UserError, /game: use one of 'poe1', 'poe2'/, 'unknown game');
    // The existing sample's game decides (here: a PoE2 build into a PoE1 sample) without an explicit game.
    const into1 = await add({ sample: P1, builds: [{ source: poe2Xml }] });
    assert(into1.game === 'poe1' && into1.failed.length === 1 && /holds PoE1 \(Path of Exile 1\) builds; a sample/.test(into1.failed[0].error), `into PoE1: ${JSON.stringify(into1.failed)}`);

    // list_samples: game per sample, filter, named sample of the other game refused.
    const synthetic = (name: string, game: Game) =>
      store.update(name, () => ({
        file: {
          version: 2 as const, game, name, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
          builds: [{ id: '123456789abc', source: 'code' as const, code: 'x', addedAt: '2026-01-01T00:00:00.000Z' }],
        },
        result: null,
      }), { create: true });
    await synthetic('Synthetic PoE2', 'poe2');
    const games = ((await list()) as { samples: Array<{ name: string; game?: Game }> }).samples;
    assert(games.find((x) => x.name === P1)?.game === 'poe1' && games.find((x) => x.name === 'Synthetic PoE2')?.game === 'poe2', `listed games: ${JSON.stringify(games)}`);
    const only2List = ((await list({ game: 'poe2' })) as { samples: Array<{ name: string }> }).samples.map((x) => x.name);
    assert(only2List.join() === 'Synthetic PoE2', `game filter poe2: ${only2List}`);
    const only1List = ((await list({ game: 'poe1' })) as { samples: Array<{ name: string }> }).samples.map((x) => x.name);
    assert(only1List.includes(P1) && !only1List.includes('Synthetic PoE2'), `game filter poe1: ${only1List}`);
    await expectError(list({ game: 'poe2', sample: P1 }), UserError, /Sample "PoE1 Sample" holds PoE1 \(Path of Exile 1\) builds, not PoE2 \(Path of Exile 2\)/, 'list game vs sample');
    assert(((await list({ sample: P1, game: 'poe1' })) as { game: string }).game === 'poe1', 'list sample reports its game');
    // A build of the other game cannot join a PoE2 sample either.
    const into2 = await add({ sample: 'Synthetic PoE2', builds: [{ source: codeB }] });
    assert(into2.game === 'poe2' && into2.added.length === 0 && into2.failed.length === 1 && /Path of Exile 1 build, but sample "Synthetic PoE2" holds PoE2/.test(into2.failed[0].error), `into PoE2: ${JSON.stringify(into2)}`);
    assert(temp.length === started + 1, 'a refused cross-game add started a temporary engine');

    // A v1 file reads as PoE1; saving it writes v2.
    const v1 = JSON.parse(readFileSync(p1File, 'utf8')) as Record<string, unknown>;
    delete v1.game;
    v1.version = 1;
    writeFileSync(p1File, JSON.stringify(v1));
    assert(((await list({ sample: P1 })) as { game: string; count: number }).game === 'poe1', 'a v1 file reads as PoE1');
    assert(JSON.parse(readFileSync(p1File, 'utf8')).version === 1, 'listing rewrote a v1 file');
    const grown = await add({ sample: P1, builds: [{ source: codeB, label: 'saved as v2' }] });
    assert(grown.game === 'poe1' && grown.count === 2 && grown.added.length === 1, `add to a v1 sample: ${JSON.stringify(grown)}`);
    const v2 = JSON.parse(readFileSync(p1File, 'utf8')) as { version: number; game: string };
    assert(v2.version === 2 && v2.game === 'poe1', `a saved v1 file: ${JSON.stringify(v2)}`);

    // The gap report's sample refresh refuses a sample of another game than the loaded build's.
    const syntheticFile = path.join(store.dir, 'synthetic-poe2.json');
    const syntheticBytes = readFileSync(syntheticFile, 'utf8');
    const beforeRefusal = temp.length;
    await expectError(run(() => freshSampleSnapshots(engine, store, 'Synthetic PoE2')), UserError,
      /Sample "Synthetic PoE2" holds PoE2 \(Path of Exile 2\) builds, but the loaded build is PoE1 \(Path of Exile 1\): community_gap_report compares the loaded build with a sample of the same game/, 'gap refresh across games');
    assert(temp.length === beforeRefusal && readFileSync(syntheticFile, 'utf8') === syntheticBytes, 'the refusal started an engine or changed the file');

    // remove_sample_builds reports the game.
    const rm = await removeSampleBuilds(store, { sample: 'Synthetic PoE2', ids: ['123456789abc'] });
    assert(rm.game === 'poe2' && rm.count === 0, `remove: ${JSON.stringify(rm)}`);
    const del = await removeSampleBuilds(store, { sample: 'Synthetic PoE2', deleteSample: true });
    assert(del.game === 'poe2' && del.deleted === true, `delete: ${JSON.stringify(del)}`);
    assert((await liveState()) === stateBefore, 'cross-game checks changed the live build');

    // ---- 8b: a PoE2 engine
    if (!process.env.POB2_PATH?.trim()) {
      skipOrFail(' (PoE2 community samples)', 'POB2_PATH is not set');
      await removeSampleBuilds(store, { sample: P1, deleteSample: true });
      return;
    }
    const env2 = setupTestEnv('poe2');
    const temp2: TrackedBridge[] = [];
    const engine2 = new EngineManager({
      game: 'poe2',
      env: { ...process.env, POB2_PATH: env2.paths.pobPath, LUAJIT_PATH: env2.paths.luajitPath },
      temporaryBridgeFactory: (p, o) => {
        const bridge = new TrackedBridge(p, o.timeoutMs, { testFaults: o.testFaults, game: o.game });
        temp2.push(bridge);
        return bridge;
      },
    });
    const lookup = (g: Game): EngineManager => (g === 'poe1' ? engine : engine2);
    // As the registrar runs the tool: routed to the sample's game first, then that game's engine only.
    const add2 = async (args: { sample: string; game?: Game; builds: Array<{ source: string; label?: string }> }, opts = {}): Promise<AddResult> => {
      const routed = await prepareAddSampleBuilds(store, args);
      const eng = lookup(routed.game);
      return eng.run(() => addSampleBuilds(eng, store, routed.args, opts)) as unknown as Promise<AddResult>;
    };
    const allDead = async (label: string): Promise<void> => {
      for (const bridge of temp2) await bridge.assertStopped(label);
      assert(engine2.temporaryEngineCount() === 0, `${label}: a PoE2 temporary engine is still registered`);
    };
    try {
      const P2 = 'PoE2 Sample';
      const p2File = path.join(store.dir, 'poe2-sample.json');
      const poe1Engines = temp.length;
      // The first build decides the game; the second copy (as a code) is a duplicate within the call.
      const t0 = Date.now();
      const first = await add2({ sample: P2, builds: [{ source: poe2Xml, label: 'Core' }, { source: encodeBuildCode(poe2Xml), label: 'again' }] });
      log(`  PoE2 add_sample_builds: ${Date.now() - t0} ms`);
      assert(first.game === 'poe2' && first.count === 1 && first.added.length === 1 && first.duplicates.length === 1 && first.failed.length === 0, `PoE2 add: ${JSON.stringify(first)}`);
      assert(first.added[0].ascendancy === 'Deadeye' && first.added[0].class === 'Ranger' && first.added[0].level === 70 && typeof first.added[0].mainSkill === 'string',
        `PoE2 summary: ${JSON.stringify(first.added[0])}`);
      assert(temp2.length === 1 && temp.length === poe1Engines, `temporary engines: PoE2 ${temp2.length}, PoE1 ${temp.length - poe1Engines}`);
      await allDead('after PoE2 add');
      const saved2 = JSON.parse(readFileSync(p2File, 'utf8')) as { version: number; game: string; builds: Array<{ snapshot: { pobVersion: string; format: number; data: { items: Array<{ slot: string; text?: string }> } } }> };
      assert(saved2.version === 2 && saved2.game === 'poe2' && saved2.builds.length === 1, `PoE2 file: ${JSON.stringify({ v: saved2.version, g: saved2.game })}`);
      assert(saved2.builds[0].snapshot.pobVersion === (engine2.pobVersion() ?? 'unknown') && saved2.builds[0].snapshot.format === sampleSnapshotFormat('poe2'), 'PoE2 snapshot version / format');
      assert(saved2.builds[0].snapshot.data.items.length > 0 && saved2.builds[0].snapshot.data.items.every((i) => typeof i.text === 'string'), 'PoE2 snapshot items carry their text');
      // Duplicate and cross-game adds start no engine.
      const dup = await add2({ sample: P2, builds: [{ source: poe2Xml }, { source: fixtureXml }] });
      assert(dup.count === 1 && dup.duplicates.length === 1 && dup.failed.length === 1 && dup.failed[0].index === 1 &&
        /Path of Exile 1 build, but sample "PoE2 Sample" holds PoE2 \(Path of Exile 2\) builds; a sample/.test(dup.failed[0].error), `PoE2 dup / mixed: ${JSON.stringify(dup)}`);
      const explicit = await add2({ sample: 'Explicit', game: 'poe2', builds: [{ source: fixtureXml }] });
      assert(explicit.count === 0 && explicit.failed.length === 1 && /\(game: 'poe2'\)/.test(explicit.failed[0].error) && !existsSync(path.join(store.dir, 'explicit.json')), `explicit game: ${JSON.stringify(explicit)}`);
      assert(temp2.length === 1 && temp.length === poe1Engines, 'duplicates / refused builds started an engine');
      // A PoE1 build first, then a PoE2 one, in one new sample: PoE1 decides, a PoE1 engine reads it.
      const mixedNew = await add2({ sample: 'Mixed', builds: [{ source: fixtureXml }, { source: poe2Xml }] });
      assert(mixedNew.game === 'poe1' && mixedNew.added.length === 1 && mixedNew.failed.length === 1 && temp.length === poe1Engines + 1 && temp2.length === 1, `mixed new: ${JSON.stringify(mixedNew)}`);
      await removeSampleBuilds(store, { sample: 'Mixed', deleteSample: true });
      // A second, different PoE2 build.
      const poe2Lvl = poe2Xml.replace('level="70"', 'level="69"');
      assert(poe2Lvl !== poe2Xml, 'level edit of the PoE2 fixture');
      const second = await add2({ sample: P2, builds: [{ source: poe2Lvl, label: 'level 69' }] });
      assert(second.count === 2 && second.added.length === 1 && second.added[0].level === 69 && temp2.length === 2, `second PoE2 build: ${JSON.stringify(second)}`);
      await allDead('after second PoE2 add');

      // list_samples: its game, not stale against the PoE2 engine's version, item text.
      const listed = (await listSamples(lookup, store, { sample: P2 })) as { game: string; count: number; builds: Array<{ id: string; stale?: boolean; ascendancy: string | null }> };
      assert(listed.game === 'poe2' && listed.count === 2 && listed.builds.every((b) => !b.stale && b.ascendancy === 'Deadeye'), `PoE2 list: ${JSON.stringify(listed)}`);
      const detail = (await listSamples(lookup, store, { sample: P2, build: listed.builds[0].id })) as { game: string; items: Array<{ slot: string }> };
      assert(detail.game === 'poe2' && detail.items.length > 0, 'PoE2 build detail');
      const textRow = (await listSamples(lookup, store, { sample: P2, build: listed.builds[0].id, slot: detail.items[0].slot })) as { item: { itemText: string } };
      assert(textRow.item.itemText.startsWith('Rarity:'), `PoE2 item text: ${textRow.item.itemText.slice(0, 60)}`);
      const poe2Only = ((await listSamples(lookup, store, { game: 'poe2' })) as { samples: Array<{ name: string; game: string }> }).samples;
      assert(poe2Only.map((x) => x.name).join() === P2 && poe2Only[0].game === 'poe2', `PoE2 filter: ${JSON.stringify(poe2Only)}`);

      // The sample refresh reads stale PoE2 builds in a PoE2 temporary engine only.
      const doc = JSON.parse(readFileSync(p2File, 'utf8')) as { builds: Array<{ snapshot: { pobVersion: string } }> };
      doc.builds[0].snapshot.pobVersion = '0.0.1-old';
      writeFileSync(p2File, JSON.stringify(doc));
      const staleRows = (await listSamples(lookup, store, { sample: P2 })) as { builds: Array<{ stale?: boolean }> };
      assert(staleRows.builds.map((b) => b.stale === true).join() === 'true,false', `PoE2 stale flags: ${JSON.stringify(staleRows.builds)}`);
      const before2 = temp2.length;
      const before1 = temp.length;
      const refreshed = await engine2.run(() => freshSampleSnapshots(engine2, store, P2));
      assert(refreshed.builds.length === 2 && refreshed.dropped.length === 0 && temp2.length === before2 + 1 && temp.length === before1, `PoE2 refresh: ${JSON.stringify(refreshed.dropped)}`);
      const after2 = JSON.parse(readFileSync(p2File, 'utf8')) as typeof doc;
      assert(after2.builds[0].snapshot.pobVersion === (engine2.pobVersion() ?? 'unknown'), 'PoE2 refresh saved the new version');
      await allDead('after PoE2 refresh');

      // The gap report's refresh refuses across games, both ways, without starting anything.
      const across1 = temp.length;
      const across2 = temp2.length;
      const bytes = readFileSync(p2File, 'utf8');
      await expectError(run(() => freshSampleSnapshots(engine, store, P2)), UserError,
        /Sample "PoE2 Sample" holds PoE2 \(Path of Exile 2\) builds, but the loaded build is PoE1 \(Path of Exile 1\)/, 'PoE1 build, PoE2 sample');
      await expectError(engine2.run(() => freshSampleSnapshots(engine2, store, P1)), UserError,
        /Sample "PoE1 Sample" holds PoE1 \(Path of Exile 1\) builds, but the loaded build is PoE2 \(Path of Exile 2\)/, 'PoE2 build, PoE1 sample');
      assert(temp.length === across1 && temp2.length === across2 && readFileSync(p2File, 'utf8') === bytes, 'a cross-game refusal started an engine or changed a file');

      // A PoE2 temporary engine that crashes fails the add and saves nothing; the PoE1 live engine is unaffected.
      const crashBytes = readFileSync(p2File, 'utf8');
      const poe2Lvl68 = poe2Xml.replace('level="70"', 'level="68"');
      await expectError(add2({ sample: P2, builds: [{ source: poe2Lvl68 }] }, { testFaults: 'exitOn_compareSnapshot' }), TemporaryEngineError,
        /temporary Path of Building engine started for the sample builds stopped while reading the builds\[0\] build/, 'PoE2 temporary crash');
      await allDead('after PoE2 crash');
      assert(readFileSync(p2File, 'utf8') === crashBytes, 'a failed PoE2 add changed the sample file');
      assert((await liveState()) === stateBefore, 'PoE2 sample calls changed the PoE1 live build');

      // As the registrar calls it (route, then the handler on the routed game's engine): a PoE2 add never runs,
      // looks up or boots the PoE1 engine, and a PoE1 add never touches the PoE2 one.
      type Handler = (args: AddSampleBuildsArgs, session: unknown, ctx: { game: Game; engine: EngineManager }) => Promise<Record<string, unknown>>;
      type Route = (args: AddSampleBuildsArgs, explicit: Game | undefined) => Promise<{ game?: Game; args: AddSampleBuildsArgs }>;
      const captured = new Map<string, { handler: Handler; route?: Route }>();
      const fakeTools = {
        engine: (name: string, _schema: unknown, handler: Handler, options?: { route?: Route }) => void captured.set(name, { handler, route: options?.route }),
        plain: () => undefined,
      } as unknown as ToolRegistrar;
      const lookedUp: Game[] = [];
      registerCommunitySamples(fakeTools, (g) => { lookedUp.push(g); return lookup(g); }, store);
      const tool = captured.get('add_sample_builds');
      assert(tool?.route, 'add_sample_builds is registered with a route');
      const runs: Record<Game, number> = { poe1: 0, poe2: 0 };
      const originals = { poe1: engine.run.bind(engine), poe2: engine2.run.bind(engine2) };
      for (const g of ['poe1', 'poe2'] as const) {
        lookup(g).run = ((fn: never) => { runs[g]++; return originals[g](fn); }) as never;
      }
      try {
        const tempBefore = temp.length;
        const routed2 = await tool.route!({ sample: P2, builds: [{ source: poe2Xml.replace('level="70"', 'level="66"') }] }, undefined);
        assert(routed2.game === 'poe2', `routed to ${routed2.game}`);
        const res2 = await engine2.run((s) => tool.handler(routed2.args, s, { game: 'poe2', engine: engine2 })) as unknown as AddResult;
        assert(res2.game === 'poe2' && res2.added.length === 1 && res2.added[0].level === 66, `routed PoE2 add: ${JSON.stringify(res2)}`);
        assert(runs.poe1 === 0 && lookedUp.length === 0 && temp.length === tempBefore, `a PoE2 add used the PoE1 engine (runs ${runs.poe1}, lookups ${lookedUp}, temp ${temp.length - tempBefore})`);
        const runs2 = runs.poe2;
        const routed1 = await tool.route!({ sample: P1, builds: [{ source: masteriesXml }] }, undefined);
        assert(routed1.game === 'poe1', `routed to ${routed1.game}`);
        const res1 = await engine.run((s) => tool.handler(routed1.args, s, { game: 'poe1', engine })) as unknown as AddResult;
        assert(res1.game === 'poe1' && res1.added.length === 1, `routed PoE1 add: ${JSON.stringify(res1)}`);
        assert(runs.poe2 === runs2 && lookedUp.length === 0, 'a PoE1 add used the PoE2 engine');
        // An explicit game decides a new sample's game before anything runs; the arguments carry the sources already read.
        const routedX = await tool.route!({ sample: 'Explicit Two', builds: [{ source: fixtureXml }] }, 'poe2');
        assert(routedX.game === 'poe2' && routedX.args.resolved?.length === 1 && routedX.args.game === 'poe2', 'explicit game routes the call');
        const resX = await engine2.run((s) => tool.handler(routedX.args, s, { game: 'poe2', engine: engine2 })) as unknown as AddResult;
        assert(resX.count === 0 && resX.failed.length === 1 && !existsSync(path.join(store.dir, 'explicit-two.json')), `explicit game add: ${JSON.stringify(resX)}`);
        // The handler refuses an engine of the wrong game (a sample that changed after routing) before any read.
        const routedW = await tool.route!({ sample: P2, builds: [{ source: poe2Xml.replace('level="70"', 'level="65"') }] }, undefined);
        await expectError(engine.run((s) => tool.handler(routedW.args, s, { game: 'poe1', engine })), UserError, /holds PoE2 .* but this call runs on the PoE1 .* engine/, 'wrong engine');
      } finally {
        engine.run = originals.poe1 as never;
        engine2.run = originals.poe2 as never;
      }

      // remove reports the game.
      const rm2 = await removeSampleBuilds(store, { sample: P2, ids: [listed.builds[1].id] });
      assert(rm2.game === 'poe2' && rm2.count === 2, `PoE2 remove: ${JSON.stringify(rm2)}`);
      assert((await removeSampleBuilds(store, { sample: P2, deleteSample: true })).game === 'poe2', 'PoE2 delete game');
    } finally {
      await engine2.shutdown();
      engine2.killProcess();
    }
    await removeSampleBuilds(store, { sample: P1, deleteSample: true });
  }

  try {
    await run(async (s) => {
      await s.loadBuild(fixtureXml);
      await s.loadBuild(await s.exportXML());
    });
    // B: the fixture with a ring swapped and a config option set.
    const codeB = await run(async (s) => {
      await s.swapItemWithDiff('Ring 1', RING);
      await s.setConfigWithUndo({ usePowerCharges: true });
      const code = await s.exportBuild('code');
      await s.undoLastChange();
      await s.undoLastChange();
      return code;
    });
    const stateBefore = await liveState();
    const codeC = encodeBuildCode(masteriesXml);

    log('Test 0: refusals before any engine start');
    const many = Array.from({ length: 21 }, () => ({ source: codeB }));
    await expectError(add({ sample: SAMPLE, builds: many }), UserError, /1-20 builds/, '21 builds');
    await expectError(add({ sample: SAMPLE, builds: [{ source: 'https://poe.ninja/builds/x' }] }), UserError, /^builds\[0\]\.source: Unsupported build URL host/, 'poe.ninja link');
    await expectError(add({ sample: 'bad/name', builds: [{ source: codeB }] }), UserError, /may only contain/, 'bad sample name');
    await store.update('Full Sample', () => ({
      file: {
        version: 2 as const, game: 'poe1' as const, name: 'Full Sample', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        builds: Array.from({ length: 50 }, (_, i) => ({ id: i.toString(16).padStart(12, '0'), source: 'code' as const, code: 'x', addedAt: '2026-01-01T00:00:00.000Z' })),
      },
      result: null,
    }), { create: true });
    await expectError(add({ sample: 'Full Sample', builds: [{ source: codeB }] }), UserError, /at most 50 builds: "Full Sample" has 50/, '51st build');
    assert(temp.length === 0, `a refused call started ${temp.length} temporary engine(s)`);
    assert(!existsSync(sampleFile), 'a refused call created the sample');
    log('PASS');

    log('Test 1: add 3 builds and one Path of Building refuses');
    let t0 = Date.now();
    const added = await add({
      sample: SAMPLE,
      builds: [
        { source: fixtureXml, label: 'Occ Vortex XML' },
        { source: codeB, label: 'with ring' },
        { source: codeC },
        { source: BAD_XML, label: 'broken' },
      ],
    });
    log(`  add_sample_builds: ${Date.now() - t0} ms`);
    assert(added.game === 'poe1', `a PoE1 sample's game: ${added.game}`);
    assert(added.sample === SAMPLE && added.count === 3 && added.added.length === 3 && added.duplicates.length === 0, `add: ${JSON.stringify(added)}`);
    assert(added.failed.length === 1 && added.failed[0].index === 3 && added.failed[0].label === 'broken' &&
      /could not load the builds\[3\] build: Invalid Path of Building XML/.test(added.failed[0].error), `failed: ${JSON.stringify(added.failed)}`);
    const [rowA, rowB, rowC] = added.added;
    assert(rowA.id === buildIdFor(fixtureXml) && rowA.label === 'Occ Vortex XML', `row A: ${JSON.stringify(rowA)}`);
    for (const r of added.added) {
      assert(r.class === 'Witch' && r.ascendancy === 'Occultist' && typeof r.mainSkill === 'string' && r.mainSkill.length > 0 && typeof r.level === 'number' && r.level > 0,
        `summary: ${JSON.stringify(r)}`);
    }
    assert(rowB.label === 'with ring' && rowC.label === undefined && new Set([rowA.id, rowB.id, rowC.id]).size === 3, 'ids / labels');
    assert(temp.length === 1, `temporary engines: ${temp.length}`);
    await allTempDead('after add');
    assert((await liveState()) === stateBefore, 'add_sample_builds changed the live build, undo depth or journal');
    assert((JSON.parse(readFileSync(sampleFile, 'utf8')) as { version: number; game: string }).version === 2 &&
      (JSON.parse(readFileSync(sampleFile, 'utf8')) as { game: string }).game === 'poe1', 'new files are v2 with game poe1');
    const saved = JSON.parse(readFileSync(sampleFile, 'utf8')) as { builds: Array<{ id: string; source: string; code: string; snapshot: { pobVersion: string; format: number; data: { items: Array<{ slot: string; text?: string }> } } }> };
    assert(saved.builds.map((b) => b.source).join() === 'xml,code,code', `sources: ${saved.builds.map((b) => b.source)}`);
    assert(saved.builds.every((b) => b.snapshot.format === SAMPLE_SNAPSHOT_FORMAT && b.snapshot.pobVersion === (engine.pobVersion() ?? 'unknown')), 'snapshot version / format');
    assert(saved.builds[0].snapshot.data.items.length > 5 && saved.builds[0].snapshot.data.items.every((i) => typeof i.text === 'string' && i.text.startsWith('Rarity:')),
      'snapshot items carry their text');
    log('PASS');

    log('Test 2: duplicates are reported, not added');
    const dup = await add({ sample: SAMPLE, builds: [{ source: fixtureXml, label: 'again' }, { source: encodeBuildCode(fixtureXml) }] });
    assert(dup.count === 3 && dup.added.length === 0 && dup.failed.length === 0, `dup: ${JSON.stringify(dup)}`);
    assert(dup.duplicates.length === 2 && dup.duplicates.every((d) => d.id === rowA.id) && dup.duplicates[0].label === 'again', `duplicates: ${JSON.stringify(dup.duplicates)}`);
    assert(temp.length === 1, 'duplicates started a temporary engine');
    log('PASS');

    log('Test 3: list_samples');
    const all = (await list()) as { samples: Array<{ name: string; game: Game; count: number; updatedAt: string; ascendancies: Array<{ name: string; count: number }>; mainSkills: unknown[]; error?: string }> };
    const mine = all.samples.find((x) => x.name === SAMPLE);
    assert(all.samples.length === 2 && mine && mine.count === 3 && mine.updatedAt, `all samples: ${JSON.stringify(all)}`);
    assert(all.samples.every((x) => x.game === 'poe1'), `samples' games: ${JSON.stringify(all.samples.map((x) => x.game))}`);
    assert(JSON.stringify(mine.ascendancies) === '[{"name":"Occultist","count":3}]' && mine.mainSkills.length >= 1, `top: ${JSON.stringify(mine)}`);
    const one = (await list({ sample: SAMPLE })) as { count: number; builds: Array<BuildRow & { addedAt: string }> };
    assert(one.count === 3 && one.builds.length === 3 && one.builds.every((b) => b.addedAt && !b.stale && b.class === 'Witch'), `sample: ${JSON.stringify(one)}`);
    const full = (await list({ sample: 'Full Sample' })) as { builds: BuildRow[] };
    assert(full.builds.length === 50 && full.builds.every((b) => b.stale === true && b.class === null), 'builds without a snapshot are stale');
    const detail = (await list({ sample: SAMPLE, build: rowB.id })) as { build: BuildRow & { source: string }; items: Array<{ slot: string; name: string | null; base: string | null; rarity: string | null }> };
    assert(detail.build.id === rowB.id && detail.build.source === 'code', `build: ${JSON.stringify(detail.build)}`);
    const ringRow = detail.items.find((i) => i.slot === 'Ring 1');
    assert(ringRow && ringRow.name === 'Sample Ring' && ringRow.base === 'Coral Ring' && ringRow.rarity === 'RARE', `ring row: ${JSON.stringify(ringRow)}`);
    assert(!JSON.stringify(detail).includes('Rarity:'), 'items without `slot` carry no item text');
    const ring = (await list({ sample: SAMPLE, build: rowB.id.toUpperCase(), slot: 'ring 1' })) as { item: { slot: string; itemText: string } };
    assert(ring.item.slot === 'Ring 1' && ring.item.itemText.startsWith('Rarity: RARE') && ring.item.itemText.includes('+150 to maximum Life'), `ring text: ${JSON.stringify(ring.item)}`);
    const jewel = (await list({ sample: SAMPLE, build: rowA.id, slot: `Jewel ${TREE_SOCKET}` })) as { item: { slot: string; itemText: string; note?: string } };
    assert(jewel.item.slot === `Tree jewel ${TREE_SOCKET}` && jewel.item.itemText.includes('Cataclysm Stone') && /swap_item takes this slot as "Jewel 36634"/.test(jewel.item.note ?? ''),
      `jewel text: ${JSON.stringify(jewel.item)}`);
    await run(async (s) => {
      const r = (await s.swapItemWithDiff('Ring 1', ring.item.itemText)) as unknown as { diff?: Record<string, { delta?: number }> };
      assert(r, 'swap_item result');
      const equipped = await s.getItemInSlot('Ring 1');
      assert(equipped && String(equipped.name).startsWith('Sample Ring') && String(equipped.raw).includes('+150 to maximum Life'), `swap_item equipped: ${JSON.stringify(equipped)}`);
      await s.undoLastChange();
      await s.swapItemWithDiff(`Jewel ${TREE_SOCKET}`, jewel.item.itemText);
      await s.undoLastChange();
    });
    assert((await liveState()) === stateBefore, 'the swap_item checks were not undone');
    await expectError(list({ sample: SAMPLE, build: 'ffffffffffff' }), UserError, /has no build "ffffffffffff"\. Its builds: /, 'unknown build');
    await expectError(list({ sample: SAMPLE, build: rowB.id, slot: 'Ring 9' }), UserError, /no item in slot "Ring 9"/, 'unknown slot');
    await expectError(list({ build: rowB.id }), UserError, /`build` needs `sample`/, 'build without sample');
    await expectError(list({ sample: 'Nope' }), UserError, /No sample named "Nope"/, 'unknown sample');
    const liveSnap = await run((s) => s.compareSnapshot<{ items: Array<Record<string, unknown>> }>(['Life']));
    assert(liveSnap.items.length > 5 && liveSnap.items.every((i) => !('text' in i)), 'compareSnapshot without itemText carries item text');
    log('PASS');

    log('Test 4: freshSampleSnapshots refreshes stale snapshots and saves them');
    const before = JSON.parse(readFileSync(sampleFile, 'utf8')) as { builds: Array<Record<string, unknown> & { id: string; snapshot?: { pobVersion: string; format: number; data: unknown } }> };
    const originalData = before.builds.map((b) => canonical(b.snapshot?.data));
    before.builds[0].snapshot!.pobVersion = '0.0.1-old';
    before.builds[1].snapshot!.format = 0;
    const badId = 'abcabcabcabc';
    before.builds.push({ id: badId, label: 'now refused', source: 'code', code: encodeBuildCode(BAD_XML), addedAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(sampleFile, JSON.stringify(before));
    const staleList = (await list({ sample: SAMPLE })) as { builds: BuildRow[] };
    assert(staleList.builds.map((b) => b.stale === true).join() === 'true,true,false,true', `stale flags: ${JSON.stringify(staleList.builds)}`);
    const created = temp.length;
    t0 = Date.now();
    const freshed = await run(() => freshSampleSnapshots(engine, store, SAMPLE));
    log(`  freshSampleSnapshots: ${Date.now() - t0} ms`);
    assert(temp.length === created + 1, `one temporary engine for the refresh (${temp.length - created})`);
    assert(freshed.builds.map((b) => b.id).join() === [rowA.id, rowB.id, rowC.id].join(), `builds: ${freshed.builds.map((b) => b.id)}`);
    assert(freshed.dropped.length === 1 && freshed.dropped[0].id === badId && freshed.dropped[0].label === 'now refused' &&
      /Invalid Path of Building XML/.test(freshed.dropped[0].error), `dropped: ${JSON.stringify(freshed.dropped)}`);
    assert(freshed.builds.every((b) => b.snapshot.items.length > 5 && b.snapshot.items.every((i) => typeof i.text === 'string')), 'fresh snapshots carry item text');
    // Nothing of what only compare_builds reads (`comparison`): the saved format stays as it is, mod lines unrolled.
    const freshRows = freshed.builds.flatMap((b) => [...b.snapshot.tree.nodes, ...b.snapshot.items, ...b.snapshot.groups] as object[]);
    assert(!freshRows.some((row) => ['stats', 'affinityTags', 'includeInFullDPS', 'mainActiveSkill', 'set1', 'set2', 'set3'].some((k) => k in row)), 'a sample snapshot has comparison fields');
    const after = JSON.parse(readFileSync(sampleFile, 'utf8')) as typeof before;
    assert(after.builds.length === 4 && after.builds[3].id === badId && after.builds[3].snapshot === undefined, 'the refused build stays in the file');
    const version = engine.pobVersion() ?? 'unknown';
    for (let i = 0; i < 3; i++) {
      assert(after.builds[i].snapshot!.pobVersion === version && after.builds[i].snapshot!.format === SAMPLE_SNAPSHOT_FORMAT, `build ${i} not refreshed`);
      assert(canonical(after.builds[i].snapshot!.data) === originalData[i], `build ${i}: the re-read snapshot differs from the first read`);
    }
    assert(JSON.stringify(freshed.file.builds.map((b) => b.id)) === JSON.stringify(after.builds.map((b) => b.id)), 'returned file');
    await allTempDead('after refresh');
    assert((await liveState()) === stateBefore, 'freshSampleSnapshots changed the live build');
    // Nothing stale but the refused build: it is tried again, the others kept.
    const again = await run(() => freshSampleSnapshots(engine, store, SAMPLE));
    assert(again.builds.length === 3 && again.dropped.length === 1 && temp.length === created + 2, 'second refresh');
    // Drop the refused build again for the next tests.
    await removeSampleBuilds(store, { sample: SAMPLE, ids: [badId] });
    const quiet = await run(() => freshSampleSnapshots(engine, store, SAMPLE));
    assert(quiet.builds.length === 3 && quiet.dropped.length === 0 && temp.length === created + 2, 'nothing stale: no temporary engine');
    // Builds another call adds while the refresh runs: one with a current
    // snapshot is used, one without is dropped with a reason; none is silent.
    const cur = JSON.parse(readFileSync(sampleFile, 'utf8')) as typeof before;
    cur.builds[0].snapshot!.pobVersion = '0.0.1-old';
    writeFileSync(sampleFile, JSON.stringify(cur));
    const currentId = 'cccccccccccc';
    const lateId = 'dddddddddddd';
    onTemporaryStart = async () => {
      await store.update(SAMPLE, (f) => ({
        file: {
          ...f!,
          builds: [
            ...f!.builds,
            { ...f!.builds[1], id: currentId, label: 'added meanwhile' },
            { id: lateId, source: 'code' as const, code: f!.builds[1].code, addedAt: f!.builds[1].addedAt },
          ],
        },
        result: null,
      }));
    };
    const raced = await run(() => freshSampleSnapshots(engine, store, SAMPLE));
    assert(raced.builds.map((b) => b.id).join() === [rowA.id, rowB.id, rowC.id, currentId].join(), `raced builds: ${raced.builds.map((b) => b.id)}`);
    assert(raced.dropped.length === 1 && raced.dropped[0].id === lateId && /added or changed while the sample was being refreshed; retry/.test(raced.dropped[0].error),
      `raced dropped: ${JSON.stringify(raced.dropped)}`);
    assert(raced.file.builds.length === 5, `raced file: ${raced.file.builds.length} builds`);
    const racedDisk = JSON.parse(readFileSync(sampleFile, 'utf8')) as typeof before;
    assert(racedDisk.builds.length === 5 && racedDisk.builds[0].snapshot!.pobVersion === version && racedDisk.builds[4].snapshot === undefined,
      'raced refresh saved the stale build and kept the added ones');
    await removeSampleBuilds(store, { sample: SAMPLE, ids: [currentId, lateId] });
    log('PASS');

    log('Test 5: the temporary engine crashes or hangs; breaker open');
    const strikes = (): Promise<string> =>
      run(async () => JSON.stringify([(await engine.info()).crashCount,
        (engine as unknown as { ledger: { initialCount(p: string, l: string): number } }).ledger.initialCount(paths.pobPath, paths.luajitPath)]));
    const strikesBefore = await strikes();
    assert(strikesBefore === '[0,0]', `strikes before: ${strikesBefore}`);
    const fileBefore = readFileSync(sampleFile, 'utf8');
    const liveStats = (): Promise<string> => run(async (s) => JSON.stringify(await s.getStats()));
    const statsBefore = await liveStats();
    const liveUnchanged = async (label: string): Promise<void> => {
      await allTempDead(label);
      assert((await strikes()) === strikesBefore, `${label}: live strikes changed: ${await strikes()}`);
      assert((await liveState()) === stateBefore, `${label}: the live build changed`);
      assert((await liveStats()) === statsBefore, `${label}: the live engine's stats changed`);
    };
    const temporaryOnly = (e: Error, label: string): void => {
      assert(!/strike|next tool call|restarts the engine|comparison/i.test(e.message), `${label}: wrong wording: ${e.message}`);
      assert(/not a crash of the main engine/.test(e.message), `${label}: does not say the main engine is unaffected: ${e.message}`);
    };
    temporaryOnly(await expectError(add({ sample: SAMPLE, builds: [{ source: itemSetsXml }] }, { testFaults: 'exitOn_compareSnapshot' }), TemporaryEngineError,
      /temporary Path of Building engine started for the sample builds stopped while reading the builds\[0\] build/, 'crash'), 'crash');
    await expectError(add({ sample: 'Crash Sample', builds: [{ source: itemSetsXml }] }, { testFaults: 'exitOn_loadXML' }), TemporaryEngineError,
      /stopped while loading the builds\[0\] build/, 'crash on load, new sample');
    await liveUnchanged('after crash');
    t0 = Date.now();
    temporaryOnly(await expectError(add({ sample: SAMPLE, builds: [{ source: itemSetsXml }] }, { testFaults: 'hangOn_compareSnapshot', timeoutMs: 8_000 }), TemporaryEngineError,
      /Lua bridge timeout after 8000ms on cmd "compareSnapshot" \(its process was killed\)/, 'timeout'), 'timeout');
    assert(Date.now() - t0 < 30_000, 'timeout took too long');
    await liveUnchanged('after timeout');
    temporaryOnly(await expectError(add({ sample: SAMPLE, builds: [{ source: itemSetsXml }] }, { testFaults: 'failOnStart' }), TemporaryEngineError,
      /could not start/, 'startup failure'), 'startup failure');
    await liveUnchanged('after startup failure');
    assert(readFileSync(sampleFile, 'utf8') === fileBefore, 'a failed add changed the sample file');
    assert(!existsSync(path.join(store.dir, 'crash-sample.json')), 'a failed add created a sample');
    const createdBefore = temp.length;
    await run(async (s) => {
      const b = liveBridge(s);
      const real = b.getCrashCount.bind(b);
      b.getCrashCount = () => 3;
      try {
        await expectError(addSampleBuilds(engine, store, { sample: SAMPLE, builds: [{ source: itemSetsXml }] }), UserError, /^add_sample_builds is refused: .*crash breaker is open/, 'breaker open');
      } finally {
        b.getCrashCount = real;
      }
    });
    const fpHolder = engine as unknown as { startFingerprint: { version: string | null } | null };
    const realFp = fpHolder.startFingerprint;
    assert(realFp, 'engine start fingerprint');
    fpHolder.startFingerprint = { ...realFp, version: '0.0.1-before-update' };
    try {
      await expectError(engine.withTemporaryEngine(async () => 1), EngineNotReadyError, /reload_engine/, 'stale install');
    } finally {
      fpHolder.startFingerprint = realFp;
    }
    assert(temp.length === createdBefore, 'a refused call started a temporary engine');
    log('PASS');

    log('Test 5b: concurrent adds, a race past the build cap, the file size estimate');
    const fakeBuilds = (n: number, code = 'x') =>
      Array.from({ length: n }, (_, i) => ({ id: (0xf00000000000 + i).toString(16), source: 'code' as const, code, addedAt: '2026-01-01T00:00:00.000Z' }));
    const seed = (name: string, builds: ReturnType<typeof fakeBuilds>) =>
      store.update(name, () => ({
        file: { version: 2 as const, game: 'poe1' as const, name, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', builds },
        result: null,
      }), { create: true });
    // Reads of the live engine, issued and finished while the first add's temporary engine is alive: it waits for them.
    const readsDone: string[] = [];
    const readsNow = async (when: string): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      const blocked = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${when}: engine tools wait for the temporary engine`)), 20_000);
      });
      const reads = Promise.all([
        run((s) => s.getStats()),
        run((s) => s.probe({ stats: ['Life'], variants: [{ config: { usePowerCharges: true } }] })),
      ]);
      try {
        await Promise.race([reads, blocked]);
      } finally {
        clearTimeout(timer);
      }
      assert(count.alive === 1 && temp.at(-1)!.isRunning(), `${when}: the temporary engine is gone`);
      readsDone.push(when);
    };
    onTemporaryStart = async () => {
      const bridge = temp.at(-1)!;
      const send = bridge.send.bind(bridge);
      let first = true;
      bridge.send = (async (cmd: { cmd?: string }, timeoutMs?: number) => {
        if (first && cmd.cmd === 'compareSnapshot') {
          first = false;
          await readsNow('about to read');
        }
        return send(cmd, timeoutMs);
      }) as typeof bridge.send;
      await readsNow('just started');
    };
    const racing = await Promise.all([add({ sample: 'Race', builds: [{ source: fixtureXml }] }), add({ sample: 'Race', builds: [{ source: codeB }] })]);
    assert(readsDone.join() === 'just started,about to read', `reads while a temporary engine is alive: ${readsDone.join()}`);
    assert(racing.every((r) => r.added.length === 1 && r.failed.length === 0) && racing.map((r) => r.count).sort().join() === '1,2', `racing adds: ${JSON.stringify(racing)}`);
    const raceIds = ((await list({ sample: 'Race' })) as { builds: BuildRow[] }).builds.map((b) => b.id).sort();
    assert(raceIds.join() === [rowA.id, rowB.id].sort().join(), `racing adds lost a build: ${raceIds}`);
    await seed('Cap Race', fakeBuilds(49));
    const capRace = await Promise.allSettled([add({ sample: 'Cap Race', builds: [{ source: fixtureXml }] }), add({ sample: 'Cap Race', builds: [{ source: codeB }] })]);
    const ok = capRace.filter((r) => r.status === 'fulfilled') as Array<PromiseFulfilledResult<AddResult>>;
    const bad = capRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert(ok.length === 1 && ok[0].value.count === 50 && bad.length === 1, `cap race: ${JSON.stringify(capRace.map((r) => r.status))}`);
    const capError = bad[0].reason as Error;
    assert(capError instanceof UserError && /^Nothing was added: sample "Cap Race" would exceed 50 builds \(now 50, this call adds 1;/.test(capError.message),
      `cap race message: ${capError.message}`);
    assert(((await list({ sample: 'Cap Race' })) as { count: number }).count === 50, 'cap race file');
    const beforeBig = temp.length;
    // One stored build of ~8 MB: the file is under the limit, a new build's estimate is not.
    await seed('Big', fakeBuilds(1, 'x'.repeat(8_360_000)));
    await expectError(add({ sample: 'Big', builds: [{ source: codeB }] }), UserError, /would grow past its 8 MB file limit.*Nothing was added/, 'file size estimate');
    assert(temp.length === beforeBig, 'the size estimate refusal started a temporary engine');
    for (const name of ['Race', 'Cap Race', 'Big']) await removeSampleBuilds(store, { sample: name, deleteSample: true });
    await allTempDead('after concurrent adds');
    assert(count.max === 1 && count.alive === 0, `${count.max} temporary engines were alive at once (${count.alive} now)`);
    assert((await liveState()) === stateBefore, 'concurrent adds changed the live build');
    log('PASS');

    log('Test 6: remove_sample_builds');
    const fileNow = readFileSync(sampleFile, 'utf8');
    await expectError(removeSampleBuilds(store, { sample: SAMPLE, ids: [rowA.id, 'ffffffffffff'] }), UserError, /no build "ffffffffffff"; nothing was removed/, 'unknown id');
    await expectError(removeSampleBuilds(store, { sample: SAMPLE, ids: [rowA.id], deleteSample: true }), UserError, /either `ids`/, 'ids and deleteSample');
    await expectError(removeSampleBuilds(store, { sample: SAMPLE }), UserError, /either `ids`/, 'neither');
    assert(readFileSync(sampleFile, 'utf8') === fileNow, 'a refused removal changed the file');
    const removed = await removeSampleBuilds(store, { sample: SAMPLE, ids: [rowC.id.toUpperCase()] });
    assert(JSON.stringify(removed) === JSON.stringify({ sample: SAMPLE, game: 'poe1', removed: [rowC.id], count: 2 }), `removed: ${JSON.stringify(removed)}`);
    assert(((await list({ sample: SAMPLE })) as { builds: BuildRow[] }).builds.map((b) => b.id).join() === `${rowA.id},${rowB.id}`, 'remaining builds');
    const deleted = await removeSampleBuilds(store, { sample: SAMPLE, deleteSample: true });
    assert(deleted.deleted === true && deleted.game === 'poe1' && !existsSync(sampleFile), 'deleteSample');
    assert(((await list()) as { samples: Array<{ name: string }> }).samples.map((x) => x.name).join() === 'Full Sample', 'deleted sample still listed');
    await expectError(removeSampleBuilds(store, { sample: SAMPLE, deleteSample: true }), UserError, /No sample named/, 'delete twice');
    assert((await liveState()) === stateBefore, 'sample tools changed the live build');
    log('PASS');

    log('Test 8: samples are per game');
    await crossGameTests();
    log('PASS');
  } finally {
    await engine.shutdown();
    engine.killProcess();
  }

  log('Test 7: the tools over MCP');
  const mcpDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-samples-mcp-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB_PATH: paths.pobPath, LUAJIT_PATH: paths.luajitPath, POB_MCP_CONFIG_DIR: mcpDir } as Record<string, string>,
    stderr: 'inherit',
  });
  const client = new Client({ name: 'pob-mcp-samples-test', version: '0.0.0' });
  const call = async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
    const r = (await client.callTool({ name, arguments: args })) as { content?: Array<{ text?: string }>; isError?: boolean };
    return { text: r.content?.[0]?.text ?? '', isError: r.isError === true };
  };
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['add_sample_builds', 'list_samples', 'remove_sample_builds']) assert(byName.has(name), `${name} not registered`);
    assert(byName.get('list_samples')?.annotations?.readOnlyHint === true, 'list_samples read-only');
    assert(byName.get('remove_sample_builds')?.annotations?.destructiveHint === true, 'remove_sample_builds destructive');
    const a = byName.get('add_sample_builds')?.annotations;
    assert(a?.readOnlyHint === false && a.destructiveHint === false && a.idempotentHint === true && a.openWorldHint === true, `add annotations: ${JSON.stringify(a)}`);
    const tooMany = await call('add_sample_builds', { sample: 'MCP', builds: Array.from({ length: 21 }, () => ({ source: fixtureXml })) });
    assert(tooMany.isError, '21 builds over MCP accepted');
    const r1 = await call('add_sample_builds', { sample: 'MCP', builds: [{ source: fixtureXml, label: 'one' }] });
    assert(!r1.isError && !r1.text.includes('\n'), `add over MCP: ${r1.text.slice(0, 300)}`);
    const parsed = JSON.parse(r1.text) as AddResult;
    assert(parsed.count === 1 && parsed.game === 'poe1' && parsed.added[0].ascendancy === 'Occultist', `add over MCP: ${r1.text.slice(0, 300)}`);
    const r2 = await call('list_samples', { sample: 'MCP', build: parsed.added[0].id, slot: 'Body Armour' });
    assert(!r2.isError && (JSON.parse(r2.text) as { item: { itemText: string } }).item.itemText.startsWith('Rarity:'), `list over MCP: ${r2.text.slice(0, 300)}`);
    const r3 = await call('remove_sample_builds', { sample: 'MCP', deleteSample: true });
    assert(!r3.isError && JSON.parse(r3.text).deleted === true, `remove over MCP: ${r3.text}`);
    assert(!existsSync(path.join(mcpDir, 'samples', 'mcp.json')), 'MCP sample not deleted');
    log('PASS');
  } finally {
    await client.close();
  }

  console.log('\nALL COMMUNITY SAMPLES TESTS PASSED');
}

main().then(() => process.exit(0)).catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
