/**
 * The game dimension of the TypeScript server (PoE1 / PoE2).
 *
 * Part 1 (always runs, no LuaJIT): build root inference and load_build's
 *   routing; the bridge's ready-line game check (node standing in for
 *   LuaJIT); the EngineRegistry with fake bridges and fake installs (only the
 *   game used last pre-warms, PoE1 by default, configure detects the game, config v2 per game, the
 *   not-configured error naming the other game); the registrar (tags, the
 *   injected `game` argument, the active game, game-only refusals, `game` in
 *   replies) over an in-memory MCP transport.
 * Part 2 (needs POB2_PATH and LuaJIT, else SKIPPED; fails under REQUIRE_POB=1):
 *   the BUILT server routes get_stats with game: 'poe2' to a PoE2 engine on
 *   PoB-PoE2, refused until a build is loaded. Before the Lua side reports `game` in its
 *   ready line (task T2) that engine is refused as a failed startup instead,
 *   and the test checks that refusal.
 *
 * Never touches the real user config: POB_MCP_CONFIG_DIR is always a temp dir.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildSession } from '../src/build-session.js';
import { encodeBuildCode, routeLoadBuild } from '../src/build-source.js';
import { compareBuilds } from '../src/compare-builds.js';
import { configFilePath, lastGameFilePath, saveLastGame } from '../src/config-store.js';
import { EngineManager, EngineNotReadyError } from '../src/engine-manager.js';
import { EngineRegistry } from '../src/engine-registry.js';
import { gameOfBuildXML, rootElementName } from '../src/game.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { resolveLuaJIT, resolvePoB } from '../src/paths.js';
import { createToolRegistrar, TOOL_ANNOTATIONS, TOOL_GAMES, WORKS_WITHOUT_BUILD } from '../src/tool-registry.js';
import { UserError } from '../src/validation.js';
import { skipOrFail } from './_skip.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const builtServer = path.join(repoRoot, 'dist', 'server.js');
const tmpDirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
const write = (file: string, content: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeFakePoB(version: string, poe2 = false): string {
  const dir = tmp(poe2 ? 'pob2-route-' : 'pob1-route-');
  write(path.join(dir, 'Launch.lua'), '-- fake');
  write(path.join(dir, 'Modules', 'Build.lua'), '-- fake');
  write(path.join(dir, 'GameVersions.lua'), `liveTargetVersion = "${poe2 ? '0_4' : '3_0'}"\n`);
  if (poe2) write(path.join(dir, 'Path of Building-PoE2.exe'), '');
  const manifest = path.join(dir, 'manifest.xml');
  write(manifest, `<?xml version="1.0"?>\n<PoBVersion>\n\t<Version platform="win32" branch="master" number="${version}"/>\n</PoBVersion>\n`);
  const t = new Date(Date.now() - 60_000);
  utimesSync(manifest, t, t);
  return dir;
}

async function rejectsWith(p: Promise<unknown>, cls: Function, ...needles: RegExp[]): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof cls, `expected ${cls.name}, got ${String(e)}`);
    for (const n of needles) assert.match((e as Error).message, n);
    return (e as Error).message;
  }
  assert.fail('expected rejection');
}

/** In-process stand-in for LuaBridge (no LuaJIT), as in startup-test. */
class FakeBridge {
  static instances: FakeBridge[] = [];
  /** A PoB folder whose engine fails to start, after a short delay (a configure_pob_path that fails). */
  static failStartFor: string | null = null;
  readonly pobPath: string;
  running = false;
  disposed = false;
  crashCount: number;
  xml: string | null = null;
  readonly game: string;
  constructor(paths: unknown, opts: { initialCrashCount: number; game: string }) {
    this.pobPath = (paths as { pobPath: string }).pobPath;
    this.crashCount = opts.initialCrashCount;
    this.game = opts.game;
    FakeBridge.instances.push(this);
  }
  async start() {
    if (this.disposed) throw new UserError('engine replaced — retry');
    if (FakeBridge.failStartFor === this.pobPath) {
      await sleep(80);
      throw new Error('Lua bridge exited during init (code=1)');
    }
    this.running = true;
  }
  isRunning() {
    return this.running;
  }
  getCrashCount() {
    return this.crashCount;
  }
  isCircuitOpen() {
    return this.crashCount >= 3;
  }
  lostError: string | null = null;
  async loadBuildXML(xml: string) {
    this.lostError = null;
    this.xml = xml;
    return { class: 'Ranger', level: 1 };
  }
  async send(cmd: { cmd: string }) {
    if (cmd.cmd === 'exportXML') return { ok: true, xml: this.xml };
    return { ok: true, info: { class: 'Ranger', level: 1 } };
  }
  async dispose() {
    this.running = false;
    this.disposed = true;
  }
  forceKill() {
    this.running = false;
  }
  getSpawnCount() {
    return 1;
  }
  takeRespawnReport() {
    return null;
  }
  setRespawnHeld(_held: boolean) {}
  recordCommitted(_command: object) {}
  committedCount() {
    return 0;
  }
  truncateCommitted(_count: number) {}
  getRecoveryXML() {
    return this.xml;
  }
  getRecoveryState() {
    return { xml: this.xml, committed: 0, lostError: this.lostError };
  }
}

/** `logs` collects what the registry and both managers log (dropped otherwise). */
function fakeRegistry(env: NodeJS.ProcessEnv, luajit: string | null, logs: string[] = []): EngineRegistry {
  const lj = luajit ? [{ label: luajit, resolve: () => luajit }] : [];
  const manager = {
    bridgeFactory: (p: unknown, o: { initialCrashCount: number; game: string }) => new FakeBridge(p, o) as unknown as LuaBridge,
    resolveOptions: { pobCandidates: [], luajitCandidates: lj },
  };
  return new EngineRegistry({ env, log: (line) => logs.push(line), managers: { poe1: manager, poe2: manager } });
}

const POE1_XML = '<?xml version="1.0" encoding="UTF-8"?>\n<PathOfBuilding>\n<Build level="90" className="Witch"/>\n</PathOfBuilding>';
const POE2_XML = '<?xml version="1.0" encoding="UTF-8"?>\n<PathOfBuilding2>\n<Build level="1" className="Ranger"/>\n</PathOfBuilding2>';

// ---------------------------------------------------------------------------
// Part 1
// ---------------------------------------------------------------------------

async function part1RootInference(): Promise<void> {
  log('1a: build root inference by exact element name');
  assert.equal(rootElementName(POE1_XML), 'PathOfBuilding');
  assert.equal(rootElementName(POE2_XML), 'PathOfBuilding2');
  assert.equal(gameOfBuildXML(POE1_XML), 'poe1');
  assert.equal(gameOfBuildXML(POE2_XML), 'poe2');
  assert.equal(gameOfBuildXML('﻿<!-- saved --><?xml version="1.0"?>\n<!DOCTYPE x>\n  <PathOfBuilding2 a="1"/>'), 'poe2');
  assert.equal(gameOfBuildXML('<PathOfBuildingX/>'), null, 'a prefix of another name is not a root match');
  assert.equal(gameOfBuildXML('<Foo><PathOfBuilding2/></Foo>'), null, 'only the document element counts');
  assert.equal(gameOfBuildXML('not xml'), null);

  // routeLoadBuild: decoded before the gate, game from the root, explicit game checked.
  const r2 = await routeLoadBuild({ source: encodeBuildCode(POE2_XML) }, undefined);
  assert.equal(r2.game, 'poe2');
  assert.equal(r2.args.source, POE2_XML, 'the handler gets the decoded XML (no second download)');
  const r1 = await routeLoadBuild({ source: POE1_XML }, 'poe1');
  assert.equal(r1.game, 'poe1');
  await rejectsWith(routeLoadBuild({ source: POE2_XML }, 'poe1'), UserError, /Path of Exile 2 build/, /game: 'poe2'/);
  await rejectsWith(routeLoadBuild({ source: encodeBuildCode(POE1_XML) }, 'poe2'), UserError, /Path of Exile 1 build/, /game: 'poe1'/);
  await rejectsWith(routeLoadBuild({ source: '<?xml version="1.0"?><Foo/>' }, undefined), UserError, /PathOfBuilding2/);

  // compare_builds: both sides must be the engine's game, refused before any engine work.
  const noSession = {} as BuildSession;
  const poe1Engine = new EngineManager({ log: () => undefined });
  await rejectsWith(compareBuilds(poe1Engine, noSession, { source: POE2_XML, against: POE1_XML }), UserError, /^source: this is a Path of Exile 2 build, but the loaded build is Path of Exile 1/);
  await rejectsWith(compareBuilds(poe1Engine, noSession, { source: POE1_XML, against: encodeBuildCode(POE2_XML) }), UserError, /^against: this is a Path of Exile 2 build/);
  const poe2Engine = new EngineManager({ game: 'poe2', log: () => undefined });
  await rejectsWith(compareBuilds(poe2Engine, noSession, { source: POE1_XML, against: POE2_XML }), UserError, /^source: this is a Path of Exile 1 build, but the loaded build is Path of Exile 2/);
  log('PASS 1a');
}

async function part1ReadyLine(): Promise<void> {
  log('1b: the bridge ready line: missing game = poe1; a mismatch is a failed startup (a strike)');
  const dir = tmp('fake-lj-game-');
  const script = (name: string, ready: object) => {
    const file = path.join(dir, `${name}.cjs`);
    writeFileSync(
      file,
      `process.stdout.write(JSON.stringify(${JSON.stringify(ready)}) + "\\n");
process.stdin.on("data", (d) => {
  if (String(d).includes("shutdown")) { process.stdout.write(JSON.stringify({ ok: true }) + "\\n"); setTimeout(() => process.exit(0), 10); }
});
setInterval(() => {}, 1000);
`,
    );
    return { pobPath: dir, luajitPath: process.execPath, bridgeLua: file };
  };
  const old = script('old', { ok: true, ready: true });
  const p1 = script('p1', { ok: true, ready: true, game: 'poe1' });
  const p2 = script('p2', { ok: true, ready: true, game: 'poe2' });

  const ok = async (paths: ReturnType<typeof script>, game: 'poe1' | 'poe2') => {
    const b = new LuaBridge(paths, 15_000, { game });
    await b.start();
    assert.ok(b.isRunning());
    assert.equal(b.getCrashCount(), 0);
    await b.dispose();
  };
  const refused = async (paths: ReturnType<typeof script>, game: 'poe1' | 'poe2', reported: RegExp) => {
    const b = new LuaBridge(paths, 15_000, { game });
    await rejectsWith(b.start(), Error, reported, /disagree/);
    assert.equal(b.getCrashCount(), 1, 'a mismatching ready line is a strike, like every failed startup');
    assert.ok(!b.isRunning(), 'the process is killed');
    await b.dispose();
  };
  await ok(old, 'poe1');
  await ok(p1, 'poe1');
  await ok(p2, 'poe2');
  await refused(old, 'poe2', /reports Path of Exile 1 but this engine is for Path of Exile 2/);
  await refused(p1, 'poe2', /reports Path of Exile 1/);
  await refused(p2, 'poe1', /reports Path of Exile 2 but this engine is for Path of Exile 1/);
  log('PASS 1b');
}

async function part1Registry(luajit: string): Promise<void> {
  log('1c: registry: only PoE1 pre-warms; configure detects the game; config v2 per game; unconfigured texts');
  const poe1 = makeFakePoB('2.69.0');
  const poe2 = makeFakePoB('0.23.1', true);
  const missing2 = path.join(os.tmpdir(), 'no-such-pob2-dir');
  const cfg = tmp('cfg-route-');
  FakeBridge.instances = [];
  const reg = fakeRegistry({ POB_PATH: poe1, POB2_PATH: missing2, POB_MCP_CONFIG_DIR: cfg }, luajit);
  reg.init();
  await reg.get('poe1').ensureReady();
  assert.deepEqual(
    FakeBridge.instances.map((b) => b.game),
    ['poe1'],
    'only the PoE1 engine is created after connect',
  );
  assert.equal(reg.resolveGame(), 'poe1');
  assert.equal(reg.activeGame(), null);

  // PoE2 unconfigured (POB2_PATH set but missing: auto-detect skipped): PoE2-specific text.
  const text = await rejectsWith(reg.get('poe2').ensureReady(), EngineNotReadyError, /Path of Exile 2 is not configured/, /POB2_PATH is set, so auto-detection was skipped/, /game: 'poe2'/);
  assert.match(text, /Path of Building for Path of Exile 1 is configured: .* pass game: 'poe1'/, 'names the configured other game');
  let info = await reg.info('poe2');
  assert.equal(info.game, 'poe2');
  assert.equal(info.status, 'unconfigured');
  assert.equal((info.otherEngine as Record<string, unknown>).game, 'poe1');
  assert.equal((info.otherEngine as Record<string, unknown>).status, 'ready');
  assert.equal(info.activeGame, null);

  // configure_pob_path without game: the folder decides (PoE2); with game: 'poe1' it is refused.
  await rejectsWith(reg.configure(poe2, luajit, 'poe1'), UserError, /Path of Exile 2/, /game: 'poe2'/);
  await rejectsWith(reg.configure(poe1, luajit, 'poe2'), UserError, /Path of Exile 1/, /game: 'poe1'/);
  const c = await reg.configure(poe2, luajit);
  assert.equal(c.game, 'poe2');
  assert.equal(c.pobVersion, '0.23.1');
  assert.match(String(c.warning), /POB2_PATH is set/);
  await reg.get('poe2').ensureReady();
  assert.deepEqual(FakeBridge.instances.map((b) => b.game).sort(), ['poe1', 'poe2']);
  const saved = JSON.parse(readFileSync(configFilePath({ POB_MCP_CONFIG_DIR: cfg }), 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.games.poe2.pobPath, path.resolve(poe2));
  assert.equal(saved.games.poe2.luajitPath, luajit);
  assert.equal(saved.games.poe1, undefined, 'PoE1 came from POB_PATH, nothing saved for it');
  // Configuring PoE1 keeps the PoE2 entry.
  await reg.configure(poe1, luajit);
  const saved2 = JSON.parse(readFileSync(configFilePath({ POB_MCP_CONFIG_DIR: cfg }), 'utf8'));
  assert.equal(saved2.games.poe2.pobPath, path.resolve(poe2));
  assert.equal(saved2.games.poe1.pobPath, path.resolve(poe1));
  assert.equal(saved2.pobPath, path.resolve(poe1), 'top-level mirror of poe1');
  info = await reg.info();
  assert.equal(info.game, 'poe1');
  assert.equal((info.otherEngine as Record<string, unknown>).status, 'ready');
  // reload_engine routes by game.
  const rl = await reg.reload('poe2');
  assert.equal(rl.game, 'poe2');
  assert.equal(rl.pobPath, path.resolve(poe2));
  await reg.shutdown();

  // Next start: the saved PoE2 path is found (env unset), and a v1 file is read as PoE1.
  FakeBridge.instances = [];
  const reg2 = fakeRegistry({ POB_MCP_CONFIG_DIR: cfg }, luajit);
  reg2.init();
  await reg2.get('poe2').ensureReady();
  assert.equal((await reg2.info('poe2')).pobPathSource, 'config');
  assert.equal((await reg2.info('poe1')).pobPathSource, 'config');
  await reg2.shutdown();
  const cfgV1 = tmp('cfg-v1-');
  write(path.join(cfgV1, 'config.json'), JSON.stringify({ pobPath: poe1, pobVersion: '2.69.0' }));
  const reg3 = fakeRegistry({ POB_MCP_CONFIG_DIR: cfgV1, POB2_PATH: missing2 }, luajit);
  reg3.init();
  await reg3.get('poe1').ensureReady();
  assert.equal((await reg3.info()).pobPathSource, 'config');
  // PoE1 unconfigured while PoE2 is not configured either: PoE1's text is unchanged (no other-game note).
  const reg4 = fakeRegistry({ POB_PATH: path.join(os.tmpdir(), 'no-such-pob-dir'), POB2_PATH: missing2, POB_MCP_CONFIG_DIR: tmp('cfg-') }, luajit);
  const t4 = await rejectsWith(reg4.get('poe1').ensureReady(), EngineNotReadyError, /^Path of Building is not configured yet, so this tool cannot run\./);
  assert.doesNotMatch(t4, /pass game:/);
  await reg3.shutdown();
  await reg4.shutdown();

  // Resolution asked for while configure_pob_path holds the gate is not marked done:
  // after that configure fails, the env var is still tried.
  const bad = makeFakePoB('2.70.0');
  FakeBridge.failStartFor = path.resolve(bad);
  const reg5 = fakeRegistry({ POB_PATH: poe1, POB2_PATH: missing2, POB_MCP_CONFIG_DIR: tmp('cfg-') }, luajit);
  const m5 = reg5.get('poe1');
  const failing = m5.configure(bad, luajit);
  await sleep(20);
  // While configure holds the gate its own paths are being tried; resolution must not be marked done here.
  m5.isConfigured();
  assert.equal((await m5.info()).status, 'starting');
  await rejectsWith(failing, UserError, /failed to start/, /nothing was saved/);
  FakeBridge.failStartFor = null;
  assert.equal(m5.isConfigured(), true, 'POB_PATH is resolved after the failed configure');
  await m5.ensureReady();
  assert.equal((await m5.info()).pobPath, path.resolve(poe1));
  assert.equal((await m5.info()).pobPathSource, 'env');
  await reg5.shutdown();
  log('PASS 1c');
}

async function part1LastGame(luajit: string): Promise<void> {
  log('1c2: registry: the game used last is saved and pre-warmed; calls without game still default to PoE1');
  const poe1 = makeFakePoB('2.69.0');
  const poe2 = makeFakePoB('0.23.1', true);
  const missing = path.join(os.tmpdir(), 'no-such-pob-dir');
  /** What init() alone brings up. */
  const started = async (env: NodeJS.ProcessEnv) => {
    FakeBridge.instances = [];
    const logs: string[] = [];
    const reg = fakeRegistry(env, luajit, logs);
    reg.init();
    await sleep(20);
    return { reg, logs, warm: FakeBridge.instances.filter((b) => b.running).map((b) => b.game) };
  };
  const cfg = tmp('cfg-last-');
  const env = { POB_PATH: poe1, POB2_PATH: poe2, POB_MCP_CONFIG_DIR: cfg };
  const file = lastGameFilePath(env);
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));

  // Nothing saved: PoE1 only, PoE2 not even resolved, and a PoE1 session writes no file.
  let s = await started(env);
  assert.deepEqual(s.warm, ['poe1']);
  s.reg.setActive('poe1');
  assert.deepEqual(readdirSync(cfg), [], 'a PoE1-only session writes nothing');
  assert.ok(s.logs.length > 0 && !s.logs.some((l) => /Path of Exile 2|PoE2|POB2/.test(l)), s.logs.join('\n'));
  s.reg.setActive('poe2');
  assert.deepEqual(saved(), { lastGame: 'poe2' });
  assert.deepEqual(readdirSync(cfg), [path.basename(file)], 'no config file is made for it');
  await s.reg.shutdown();

  // PoE2 last: only its engine is warmed; the default game, active game and PoE1's first call are as before.
  s = await started(env);
  assert.deepEqual(s.warm, ['poe2']);
  assert.ok(!s.logs.some((l) => l.includes(poe1)), 'PoE1 is not resolved at startup');
  assert.equal(s.reg.activeGame(), null, 'lastGame does not set the active game');
  assert.equal(s.reg.resolveGame(), 'poe1');
  const info = await s.reg.info();
  assert.equal(info.game, 'poe1');
  assert.equal(info.status, 'stopped');
  assert.equal((info.otherEngine as Record<string, unknown>).status, 'ready');
  await s.reg.get('poe1').ensureReady();
  assert.deepEqual(FakeBridge.instances.map((b) => b.game), ['poe2', 'poe1'], 'PoE1 boots on its first call');
  // Configuring a game keeps lastGame; a PoE1 load switches it back.
  await s.reg.configure(poe1, luajit);
  assert.equal(saved().lastGame, 'poe2');
  s.reg.setActive('poe1');
  assert.equal(saved().lastGame, 'poe1');
  assert.equal(JSON.parse(readFileSync(configFilePath(env), 'utf8')).games.poe1.pobPath, path.resolve(poe1));
  await s.reg.shutdown();
  s = await started(env);
  assert.deepEqual(s.warm, ['poe1']);
  assert.ok(!s.logs.some((l) => /Path of Exile 2/.test(l)), s.logs.join('\n'));
  await s.reg.shutdown();

  // PoE2 last but not found: PoE1 is warmed. Nothing found, or no LuaJIT: init() starts nothing and does not throw.
  saveLastGame('poe2', env);
  s = await started({ ...env, POB2_PATH: missing });
  assert.deepEqual(s.warm, ['poe1']);
  await s.reg.shutdown();
  for (const gone of [{ POB_PATH: missing, POB2_PATH: missing }, { LUAJIT_PATH: missing }]) {
    s = await started({ ...env, ...gone });
    assert.deepEqual(s.warm, []);
    await rejectsWith(s.reg.get('poe1').ensureReady(), EngineNotReadyError, /not configured/);
    await rejectsWith(s.reg.get('poe2').ensureReady(), EngineNotReadyError, /not configured/);
    await s.reg.shutdown();
  }
  // PoE2 found but its engine does not start: PoE1 still boots on its first call.
  FakeBridge.failStartFor = path.resolve(poe2);
  s = await started(env);
  await s.reg.get('poe1').ensureReady();
  await rejectsWith(s.reg.get('poe2').ensureReady(), EngineNotReadyError, /failed to start/);
  FakeBridge.failStartFor = null;
  await s.reg.shutdown();

  // An invalid lastGame, or a broken file, is PoE1.
  write(file, JSON.stringify({ lastGame: 'poe3' }));
  s = await started(env);
  assert.deepEqual(s.warm, ['poe1']);
  await s.reg.shutdown();
  write(file, '{not json');
  s = await started(env);
  assert.deepEqual(s.warm, ['poe1']);
  await s.reg.shutdown();
  // A broken config.json is never replaced by the save, which works beside it.
  write(configFilePath(env), '{not json');
  s = await started(env);
  const saveErrors = () => s.logs.filter((l) => /could not save the game used last/.test(l));
  s.reg.setActive('poe2');
  assert.deepEqual(saved(), { lastGame: 'poe2' });
  assert.equal(saveErrors().length, 0, s.logs.join('\n'));
  assert.equal(readFileSync(configFilePath(env), 'utf8'), '{not json');
  await s.reg.shutdown();
  // A config dir that cannot be created: logged once, and nothing else changes.
  const blocked = path.join(tmp('cfg-blocked-'), 'file');
  writeFileSync(blocked, '');
  const blockedEnv = { ...env, POB_MCP_CONFIG_DIR: path.join(blocked, 'cfg') };
  s = await started(blockedEnv);
  assert.deepEqual(s.warm, ['poe1']);
  s.reg.setActive('poe1');
  assert.equal(saveErrors().length, 0, 'PoE1 is the default: nothing to save');
  s.reg.setActive('poe2');
  s.reg.setActive('poe1');
  s.reg.setActive('poe2');
  assert.equal(saveErrors().length, 1, s.logs.join('\n'));
  assert.ok(saveErrors()[0].includes(lastGameFilePath(blockedEnv)));
  assert.equal(s.reg.activeGame(), 'poe2', 'a failed save changes nothing else');
  assert.equal(s.reg.resolveGame(), 'poe2');
  assert.equal(readFileSync(blocked, 'utf8'), '');
  await s.reg.shutdown();
  // A config dir in a Path of Building folder (either game's, through a link too): nothing is written there.
  const link = path.join(tmp('cfg-link-'), 'pob');
  symlinkSync(poe1, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const dir of [path.join(poe1, 'cfg'), path.join(poe2, 'cfg'), path.join(link, 'cfg'), poe1]) {
    const before = [readdirSync(poe1), readdirSync(poe2)];
    s = await started({ ...env, POB_MCP_CONFIG_DIR: dir });
    for (const game of ['poe2', 'poe1', 'poe2'] as const) s.reg.setActive(game);
    assert.equal(s.reg.activeGame(), 'poe2');
    assert.deepEqual([readdirSync(poe1), readdirSync(poe2)], before, dir);
    assert.equal(saveErrors().length, 1, dir);
    assert.match(saveErrors()[0], /Path of Building folder/);
    await s.reg.shutdown();
  }

  // One save attempt per change of game. The file is changed behind the registry's back, so any later access shows.
  const once = { ...env, POB_MCP_CONFIG_DIR: tmp('cfg-once-') };
  const onceFile = lastGameFilePath(once);
  let reg = fakeRegistry(once, luajit);
  reg.setActive('poe2');
  rmSync(onceFile);
  reg.setActive('poe2');
  assert.ok(!existsSync(onceFile), 'the same game again does not touch the saved file');
  reg.setActive('poe1');
  saveLastGame('poe2', once);
  reg.setActive('poe1');
  assert.equal(JSON.parse(readFileSync(onceFile, 'utf8')).lastGame, 'poe2', 'nor for PoE1');
  // After a failed save too: with the folder repaired, only the next change of game saves again.
  const repaired = path.join(tmp('cfg-repaired-'), 'cfg');
  writeFileSync(repaired, '');
  const later = { ...env, POB_MCP_CONFIG_DIR: repaired };
  const failures: string[] = [];
  reg = fakeRegistry(later, luajit, failures);
  reg.setActive('poe2');
  assert.equal(failures.length, 1);
  rmSync(repaired);
  reg.setActive('poe2');
  assert.ok(!existsSync(repaired), 'a failed save is not tried again for the same game');
  reg.setActive('poe1');
  reg.setActive('poe2');
  assert.equal(JSON.parse(readFileSync(lastGameFilePath(later), 'utf8')).lastGame, 'poe2');
  log('PASS 1c2');
}

type ToolResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };
const textOf = (r: unknown) => (r as ToolResult).content?.[0]?.text ?? '';

async function part1Registrar(luajit: string): Promise<void> {
  log('1d: registrar: tags, injected game argument, active game, game-only refusals, game in replies');
  const poe1 = makeFakePoB('2.69.0');
  const poe2 = makeFakePoB('0.23.1', true);
  const regEnv = { POB_PATH: poe1, POB2_PATH: poe2, POB_MCP_CONFIG_DIR: tmp('cfg-') };
  const reg = fakeRegistry(regEnv, luajit);
  const lastGame = () => JSON.parse(readFileSync(lastGameFilePath(regEnv), 'utf8')).lastGame;
  const server = new McpServer({ name: 'route-test', version: '0.0.0' });
  // Test-only tools with fixed tags, so the routing rules are checked whatever the real tools' tags are.
  const tools = createToolRegistrar(server, reg, {
    games: { test_poe1_edit: 'poe1', test_poe2_read: 'poe2' },
    buildChanging: ['test_poe1_edit'],
  });
  const seen: Array<{ tool: string; game: string; args: Record<string, unknown> }> = [];
  const dummy =
    (tool: string, fail = false) =>
    async (args: Record<string, unknown>, _session: unknown, ctx: { game: string }) => {
      seen.push({ tool, game: ctx.game, args });
      if (fail) throw new UserError(`${tool} refused`);
      return { status: 'ok' };
    };
  const { z } = await import('zod');
  tools.engine('get_stats', { description: 'Stats.', inputSchema: {} }, dummy('get_stats'));
  tools.engine('test_poe1_edit', { description: 'Swap.', inputSchema: { slot: z.string().optional() } }, dummy('test_poe1_edit'));
  tools.engine('test_poe2_read', { description: 'Read.', inputSchema: {} }, dummy('test_poe2_read'));
  tools.engine('undo_last_change', { description: 'Undo.', inputSchema: {} }, dummy('undo_last_change', true));
  tools.engine('new_build', { description: 'New.', inputSchema: {} }, dummy('new_build'));
  tools.engine('snapshot_and_compare', { description: 'Snapshot.', inputSchema: {} }, dummy('snapshot_and_compare'));
  tools.engine('export_build', { description: 'Export.', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: '<xml/>' }] }));
  tools.engine<{ source: string }>(
    'load_build',
    { description: 'Load.', inputSchema: { source: z.string() } },
    async (args, _session, ctx) => {
      seen.push({ tool: 'load_build', game: ctx.game, args });
      return { status: 'loaded' };
    },
    { route: routeLoadBuild },
  );
  tools.engine('diagnose_build', { description: 'Diagnose.', inputSchema: {} }, async (_args, session) => ({ xml: await session.exportXML() }));
  tools.plain('list_scenarios', { description: 'Scenarios.', inputSchema: {} }, async () => ({ scenarios: [] }));

  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'route-test-client', version: '0.0.0' });
  await client.connect(clientT);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

  const listed = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  assert.match(listed.get('get_stats')!.description!, /^\[PoE1\+PoE2\] Stats\./);
  assert.match(listed.get('test_poe1_edit')!.description!, /^\[PoE1 only\] Swap\./);
  assert.match(listed.get('test_poe2_read')!.description!, /^\[PoE2 only\] Read\./);
  assert.match(listed.get('list_scenarios')!.description!, /^\[PoE1\+PoE2\] Scenarios\./);
  const gameProp = (listed.get('test_poe1_edit')!.inputSchema.properties as Record<string, { enum?: string[] }>).game;
  assert.deepEqual(gameProp?.enum, ['poe1', 'poe2'], 'engine tools get an optional game argument');
  assert.match(
    (gameProp as { description?: string }).description ?? '',
    /^Default: the active game \(last one loaded, or named in a build-changing call\), else PoE1\.$/,
  );
  assert.ok(!(listed.get('test_poe1_edit')!.inputSchema.required ?? []).includes('game'));
  assert.equal((listed.get('list_scenarios')!.inputSchema.properties as Record<string, unknown> | undefined)?.game, undefined, 'plain tools do not');

  // No build loaded: a tool that reads the build is refused before its handler, naming the last failed load
  // (a source refused before any engine work too) and the other game when that one has a build.
  let r = await call('get_stats', { game: 'poe2' });
  assert.equal((r as ToolResult).isError, true);
  assert.equal(textOf(r), "No build loaded in the PoE2 engine: get_stats has nothing to work on. Load one with load_build, or start a blank one with new_build (game: 'poe2').");
  assert.equal(seen.length, 0, 'the handler did not run');
  r = await call('load_build', { source: POE1_XML, game: 'poe2' });
  assert.equal((r as ToolResult).isError, true);
  r = await call('get_stats', { game: 'poe2' });
  assert.match(textOf(r), /^No build loaded in the PoE2 engine: .* The last load_build failed: This is a Path of Exile 1 build.*Load one with load_build/s);
  await reg.get('poe1').run((session) => session.loadBuild(POE1_XML));
  r = await call('get_stats', { game: 'poe2' });
  assert.match(textOf(r), /A PoE1 build is loaded: pass game: 'poe1' to use it\.$/);
  await reg.get('poe2').run((session) => session.loadBuild(POE2_XML));
  assert.equal(seen.length, 0, 'no handler ran');
  assert.equal(reg.activeGame(), null);

  // A failed load that also lost the build it replaced (the engine could not put it back): no build any more.
  const poe1Bridge = FakeBridge.instances.filter((b) => b.game === 'poe1').at(-1)!;
  const loadXML = poe1Bridge.loadBuildXML;
  poe1Bridge.loadBuildXML = async () => {
    // As LuaBridge.loadBuildXML records it (crash-recovery-test covers the real one).
    poe1Bridge.lostError = 'Path of Building rejected it (the engine now has no build loaded; load a build before continuing)';
    throw new Error(poe1Bridge.lostError);
  };
  await assert.rejects(reg.get('poe1').run((session) => session.loadBuild(POE1_XML)));
  assert.equal(reg.get('poe1').hasBuild(), false, 'the lost build is not reported as loaded');
  assert.match(textOf(await call('get_stats')), /^No build loaded in the PoE1 engine/);
  // Calls sent together: one that waits behind a load sees the build that load leaves, not the one before it.
  poe1Bridge.loadBuildXML = async (xml: string) => {
    await sleep(80);
    return loadXML.call(poe1Bridge, xml);
  };
  let loading = reg.get('poe1').run((session) => session.loadBuild(POE1_XML));
  let reading = call('diagnose_build');
  await loading;
  assert.notEqual((await reading as ToolResult).isError, true, `a read sent with the first load waits for it: ${textOf(await reading)}`);
  poe1Bridge.loadBuildXML = async () => {
    await sleep(80);
    poe1Bridge.lostError = 'Path of Building rejected it (the engine now has no build loaded; load a build before continuing)';
    throw new Error(poe1Bridge.lostError);
  };
  loading = reg.get('poe1').run((session) => session.loadBuild(POE1_XML));
  reading = call('diagnose_build');
  await assert.rejects(loading);
  assert.match(textOf(await reading), /^No build loaded in the PoE1 engine/, 'a read queued behind a load that loses the build');
  // The load starts only once the read is under way: checked again when each of its operations gets its turn.
  poe1Bridge.loadBuildXML = loadXML;
  await reg.get('poe1').run((session) => session.loadBuild(POE1_XML));
  await reg.get('poe1').run(async (session) => {
    const between = session.requireBuild(async () => {
      poe1Bridge.loadBuildXML = async () => {
        poe1Bridge.lostError = 'the engine now has no build loaded';
        throw new Error(poe1Bridge.lostError);
      };
      await assert.rejects(session.loadBuild(POE1_XML));
      return session.exportXML();
    });
    await assert.rejects(between, /^NoBuildLoadedError|No build loaded/);
  });
  // A call keeps its place: a load sent after it does not overtake it, so an edit never lands on the later build.
  poe1Bridge.loadBuildXML = loadXML;
  await reg.get('poe1').run((session) => session.loadBuild(POE1_XML));
  await reg.get('poe1').run(async (session) => {
    const order: string[] = [];
    const note = (what: string) => () => order.push(what);
    await Promise.all([
      session.exportXML().then(note('first')),
      session.requireBuild(() => session.exportXML()).then(note('queued call')),
      session.loadBuild(POE1_XML).then(note('later load')),
    ]);
    assert.deepEqual(order, ['first', 'queued call', 'later load']);
    // One that does other work before its first operation does not hold up the others, and still runs.
    let go = () => {};
    const slow = session.requireBuild(async () => {
      await new Promise<void>((resolve) => { go = resolve; });
      return session.exportXML();
    });
    await session.exportXML();
    go();
    assert.ok(await slow);
    // One that never uses its turn, or fails before it, gives it back.
    assert.equal(await session.requireBuild(async () => 'no operation'), 'no operation');
    await assert.rejects(session.requireBuild(async () => { throw new Error('early'); }), /early/);
    assert.ok(await session.exportXML());
  });
  // A failed load that kept the build changes nothing.
  poe1Bridge.loadBuildXML = loadXML;
  await reg.get('poe1').run((session) => session.loadBuild(POE1_XML));
  poe1Bridge.loadBuildXML = async () => {
    throw new Error('Path of Building rejected it (the previously loaded build is still active)');
  };
  await assert.rejects(reg.get('poe1').run((session) => session.loadBuild(POE1_XML)));
  assert.equal(reg.get('poe1').hasBuild(), true);
  poe1Bridge.loadBuildXML = loadXML;

  // Default: PoE1. `game` is stripped before the handler; read-only replies carry no game.
  r = await call('get_stats');
  assert.ok(!(r as ToolResult).isError, textOf(r));
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'ok' });
  assert.deepEqual(seen.at(-1), { tool: 'get_stats', game: 'poe1', args: {} });
  // Explicit game on a read-only tool: runs there, does not change the active game.
  r = await call('get_stats', { game: 'poe2' });
  assert.ok(!(r as ToolResult).isError, textOf(r));
  assert.deepEqual(seen.at(-1), { tool: 'get_stats', game: 'poe2', args: {} });
  assert.equal(reg.activeGame(), null);
  // A PoE1-only tool refuses game: 'poe2' and the active game is not switched (not accepted).
  r = await call('test_poe1_edit', { game: 'poe2', slot: 'Ring 1' });
  assert.equal((r as ToolResult).isError, true);
  assert.match(textOf(r), /test_poe1_edit is PoE1 only, so it cannot run with game: 'poe2' — pass game: 'poe1'/);
  assert.equal(reg.activeGame(), null);
  // A PoE2-only tool refuses the default game (PoE1) and game: 'poe1', and runs on PoE2.
  r = await call('test_poe2_read');
  assert.match(textOf(r), /test_poe2_read is PoE2 only; the active build is PoE1 — pass game: 'poe2' to use the PoE2 engine's build/);
  r = await call('test_poe2_read', { game: 'poe1' });
  assert.match(textOf(r), /test_poe2_read is PoE2 only, so it cannot run with game: 'poe1' — pass game: 'poe2'/);
  r = await call('test_poe2_read', { game: 'poe2' });
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'ok' });
  assert.deepEqual(seen.at(-1), { tool: 'test_poe2_read', game: 'poe2', args: {} });
  assert.equal(reg.activeGame(), null, 'a read-only tool does not switch the active game');
  // Not build-changing (no readOnlyHint, but the build is untouched): no switch, no game in the reply.
  r = await call('snapshot_and_compare', { game: 'poe1' });
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'ok' });
  assert.equal(reg.activeGame(), null);
  assert.ok(!existsSync(configFilePath(regEnv)), 'nothing saved while the active game was never set');
  // An unknown argument is refused before the call is accepted: nothing runs, no switch.
  const handled = seen.length;
  r = await call('undo_last_change', { game: 'poe2', steps: 2 });
  assert.equal((r as ToolResult).isError, true);
  assert.match(textOf(r), /Unrecognized key: "steps"/);
  assert.equal(seen.length, handled, 'the handler did not run');
  assert.equal(reg.activeGame(), null, 'a refused argument does not switch the active game');
  // Build-changing tool with explicit game: active game switches at call entry, even when the call fails.
  r = await call('undo_last_change', { game: 'poe2' });
  assert.equal((r as ToolResult).isError, true);
  assert.equal(textOf(r), 'undo_last_change refused');
  assert.equal(seen.at(-1)?.game, 'poe2');
  assert.equal(reg.activeGame(), 'poe2');
  assert.equal(lastGame(), 'poe2', 'the active game is saved for the next start');
  // Now the PoE1-only tool refuses the active game, naming the remedy.
  r = await call('test_poe1_edit', { slot: 'Ring 1' });
  assert.match(textOf(r), /test_poe1_edit is PoE1 only; the active build is PoE2 — pass game: 'poe1' to use the PoE1 engine's build/);
  r = await call('test_poe1_edit', { slot: 'Ring 1', game: 'poe1' });
  assert.ok(!(r as ToolResult).isError, textOf(r));
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'ok', game: 'poe1' }, 'build-changing replies carry game');
  assert.deepEqual(seen.at(-1)?.args, { slot: 'Ring 1' });
  assert.equal(reg.activeGame(), 'poe1');
  // export_build: game as an extra content part; the first part is untouched.
  r = await call('export_build', { game: 'poe2' });
  assert.equal((r as ToolResult).content?.[0]?.text, '<xml/>');
  assert.deepEqual(JSON.parse((r as ToolResult).content?.[1]?.text ?? ''), { game: 'poe2' });
  assert.equal(reg.activeGame(), 'poe1', 'export_build is read-only');
  assert.equal(lastGame(), 'poe1');
  // load_build: game from the build root, active on success; a contradicting game is refused (no switch).
  r = await call('load_build', { source: encodeBuildCode(POE2_XML) });
  assert.ok(!(r as ToolResult).isError, textOf(r));
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'loaded', game: 'poe2' });
  assert.deepEqual(seen.at(-1), { tool: 'load_build', game: 'poe2', args: { source: POE2_XML } });
  assert.equal(reg.activeGame(), 'poe2');
  assert.equal(lastGame(), 'poe2');
  r = await call('load_build', { source: POE1_XML, game: 'poe2' });
  assert.equal((r as ToolResult).isError, true);
  assert.match(textOf(r), /This is a Path of Exile 1 build/);
  assert.equal(reg.activeGame(), 'poe2');
  r = await call('load_build', { source: POE1_XML });
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'loaded', game: 'poe1' });
  assert.equal(reg.activeGame(), 'poe1');
  // new_build without game: the active game; with game: that one, which becomes active.
  r = await call('new_build');
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'ok', game: 'poe1' });
  r = await call('new_build', { game: 'poe2' });
  assert.deepEqual(JSON.parse(textOf(r)), { status: 'ok', game: 'poe2' });
  assert.equal(reg.activeGame(), 'poe2');
  r = await call('get_stats');
  assert.equal(seen.at(-1)?.game, 'poe2', 'calls without game follow the active game');

  // The tools allowed without a build are real ones, and none of them is a what-if or build edit.
  for (const t of WORKS_WITHOUT_BUILD) assert.ok(t in TOOL_GAMES, `${t} is a tool`);
  for (const t of ['get_stats', 'swap_item', 'compare_items', 'evaluate_changes', 'suggest_upgrades', 'export_build']) assert.ok(!WORKS_WITHOUT_BUILD.has(t), t);

  // Static checks on the real maps: every annotated tool has a game tag, and the interim tags.
  assert.deepEqual(Object.keys(TOOL_GAMES).sort(), Object.keys(TOOL_ANNOTATIONS).sort());
  for (const t of ['configure_pob_path', 'get_engine_info', 'reload_engine', 'list_scenarios', 'load_build', 'reset_build', 'new_build', 'export_build', 'get_stats', 'undo_last_change']) {
    assert.equal(TOOL_GAMES[t], 'both', t);
  }
  await client.close();
  await reg.shutdown();

  // On a server with neither game configured, a game-only tool refuses the other game before any engine
  // work (no handler call, no engine started), and an engine tool of the right game names configure_pob_path.
  const missing = path.join(os.tmpdir(), 'no-such-pob-dir');
  const bare = fakeRegistry({ POB_PATH: missing, POB2_PATH: missing, POB_MCP_CONFIG_DIR: tmp('cfg-bare-') }, luajit);
  const bareServer = new McpServer({ name: 'route-test-bare', version: '0.0.0' });
  const bareTools = createToolRegistrar(bareServer, bare, { games: { test_poe1_only: 'poe1' } });
  let ran = 0;
  bareTools.engine('test_poe1_only', { description: 'PoE1 only.', inputSchema: {} }, async () => {
    ran += 1;
    return { status: 'ok' };
  });
  const [bareClientT, bareServerT] = InMemoryTransport.createLinkedPair();
  await bareServer.connect(bareServerT);
  const bareClient = new Client({ name: 'route-test-bare-client', version: '0.0.0' });
  await bareClient.connect(bareClientT);
  r = await bareClient.callTool({ name: 'test_poe1_only', arguments: { game: 'poe2' } });
  assert.equal((r as ToolResult).isError, true);
  assert.match(textOf(r), /^test_poe1_only is PoE1 only, so it cannot run with game: 'poe2' — pass game: 'poe1'/);
  r = await bareClient.callTool({ name: 'test_poe1_only', arguments: {} });
  assert.equal((r as ToolResult).isError, true);
  assert.match(textOf(r), /^Path of Building is not configured yet/);
  assert.equal(ran, 0, 'no handler ran');
  assert.equal((await bare.get('poe2').info()).status, 'unconfigured');
  await bareClient.close();
  await bare.shutdown();
  log('PASS 1d');
}

// ---------------------------------------------------------------------------
// Part 2: the built server against a real PoB-PoE2
// ---------------------------------------------------------------------------

async function part2(): Promise<void> {
  let poe2: { dir: string; version: string | null };
  let luajit: string;
  try {
    if (!process.env.POB2_PATH) throw new Error('POB2_PATH is not set');
    const r = resolvePoB({ game: 'poe2' });
    poe2 = { dir: r.info.dir, version: r.info.version };
    luajit = resolveLuaJIT(r.info.dir).luajitPath;
  } catch (e) {
    skipOrFail(' part 2 (no PoB-PoE2 / LuaJIT)', (e as Error).message.split('\n')[0]);
    return;
  }
  log(`2: built server, get_stats with game: 'poe2' on PoB-PoE2 ${poe2.version} at ${poe2.dir}`);
  execFileSync(process.execPath, [path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')], { cwd: repoRoot, stdio: 'inherit' });
  assert.ok(existsSync(builtServer));
  const bridgeSrc = readFileSync(path.join(repoRoot, 'lua', 'bridge.lua'), 'utf8');
  // Before task T2 the bridge's ready line has no `game` (= PoE1), so the PoE2 engine is refused.
  const bridgeReportsGame = !/respond\(\{\s*ok\s*=\s*true,\s*ready\s*=\s*true\s*\}\)/.test(bridgeSrc);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !['POB_PATH', 'POB2_PATH', 'LUAJIT_PATH', 'POB_MCP_CONFIG_DIR'].includes(k)) env[k] = v;
  }
  Object.assign(env, {
    POB_PATH: path.join(os.tmpdir(), 'no-such-pob-dir'),
    POB2_PATH: poe2.dir,
    LUAJIT_PATH: luajit,
    POB_MCP_CONFIG_DIR: tmp('cfg-route-e2e-'),
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [builtServer], env, stderr: 'pipe' });
  const stderr: string[] = [];
  transport.stderr?.on('data', (d: Buffer) => stderr.push(d.toString()));
  const client = new Client({ name: 'poe2-routing-test', version: '0.0.0' });
  try {
    await client.connect(transport);
    // PoE1 is unconfigured here; a call without game goes to PoE1 and says so.
    let r = await client.callTool({ name: 'get_stats', arguments: {} });
    assert.equal((r as ToolResult).isError, true);
    assert.match(textOf(r), /^Path of Building is not configured yet/);
    assert.match(textOf(r), /Path of Building for Path of Exile 2 is configured: .*pass game: 'poe2'/);
    // (A game-only tool refusing the other game before any engine work, on an unconfigured server: part 1d, with a fake tool.)

    if (bridgeReportsGame) {
      // A booted engine without a build gives no blank character's stats; a refused load is named.
      r = await client.callTool({ name: 'load_build', arguments: { source: '<PathOfBuilding2><Build', game: 'poe2' } });
      assert.equal((r as ToolResult).isError, true);
      r = await client.callTool({ name: 'get_stats', arguments: { game: 'poe2' } });
      assert.equal((r as ToolResult).isError, true);
      assert.match(textOf(r), /^No build loaded in the PoE2 engine: get_stats has nothing to work on\. The last load_build failed: /);
      // compare_builds needs the loaded build too, unless `against` names the other side.
      r = await client.callTool({ name: 'compare_builds', arguments: { game: 'poe2', source: POE2_XML } });
      assert.match(textOf(r), /^No build loaded in the PoE2 engine: compare_builds has nothing to work on\. The last load_build failed: .*pass `against`/s);
      r = await client.callTool({ name: 'compare_builds', arguments: { game: 'poe2', source: 'x', against: 'x' } });
      assert.doesNotMatch(textOf(r), /No build loaded/);
      r = await client.callTool({ name: 'new_build', arguments: { className: 'Ranger', game: 'poe2' } });
      assert.ok(!(r as ToolResult).isError, textOf(r));
    }
    r = await client.callTool({ name: 'get_stats', arguments: { game: 'poe2', categories: ['defense', 'attributes'] } });
    if (bridgeReportsGame) {
      assert.ok(!(r as ToolResult).isError, textOf(r));
      const stats = JSON.parse(textOf(r)) as Record<string, Record<string, number>>;
      assert.ok(stats.defense && typeof stats.defense.Life === 'number' && stats.defense.Life > 0, textOf(r));
      log(`  PoE2 blank build: Life=${stats.defense.Life}`);
    } else {
      assert.equal((r as ToolResult).isError, true);
      assert.match(textOf(r), /The Path of Building engine for Path of Exile 2 failed to start/);
      assert.match(textOf(r), /reports Path of Exile 1 but this engine is for Path of Exile 2/);
      log('  bridge predates T2 (no game in its ready line): the PoE2 engine was refused as a failed startup, as specified');
    }
    const info = JSON.parse(textOf(await client.callTool({ name: 'get_engine_info', arguments: { game: 'poe2' } })));
    assert.equal(info.game, 'poe2');
    assert.equal(info.pobPath, poe2.dir);
    assert.equal(info.activeGame, bridgeReportsGame ? 'poe2' : null, 'new_build made PoE2 the active game');
    assert.equal(info.otherEngine.game, 'poe1');
    assert.equal(info.otherEngine.status, 'unconfigured');
    if (bridgeReportsGame) assert.equal(info.status, 'ready');
    else assert.equal(info.crashCount, 1, 'the refused startup counted as a strike');
    await sleep(10);
  } catch (e) {
    console.log(`--- server stderr ---\n${stderr.join('')}`);
    throw e;
  } finally {
    await client.close().catch(() => undefined);
  }
  log('PASS 2');
}

async function main(): Promise<void> {
  const luajitDir = tmp('lj-route-');
  const luajit = path.join(luajitDir, process.platform === 'win32' ? 'luajit.exe' : 'luajit');
  writeFileSync(luajit, '');
  await part1RootInference();
  await part1ReadyLine();
  await part1Registry(luajit);
  await part1LastGame(luajit);
  await part1Registrar(luajit);
  await part2();
}

main()
  .then(() => log('ALL POE2 ROUTING TESTS PASSED'))
  .catch((e: unknown) => {
    log(`FAILED: ${e instanceof Error ? e.stack : String(e)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });
