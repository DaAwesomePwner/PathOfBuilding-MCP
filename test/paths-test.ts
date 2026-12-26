import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDir, configFilePath, lastGameFilePath, loadConfig, loadLastGame, saveConfig, saveGameConfig, saveLastGame } from '../src/config-store.js';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { CrashLedger } from '../src/crash-ledger.js';
import { isNetworkOrDevicePath, normalizeUserPath } from '../src/path-utils.js';
import {
  LuaJITNotFoundError,
  luajitProbeCandidates,
  PoBInstallNotFoundError,
  pobProbeCandidates,
  resolveLuaJIT,
  resolveLuaJITPath,
  resolvePaths,
  resolvePoB,
  resolvePoBPath,
  validateLuajitArgument,
  validatePoBPath,
} from '../src/paths.js';
import { detectUpdateState, fingerprintInstall, inspectPoBInstall, installChanged } from '../src/pob-install.js';

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? 'luajit.exe' : 'luajit';
const REAL_POE1 = process.env.APPDATA ? path.join(process.env.APPDATA, 'Path of Building Community') : '';
const REAL_POE2 = process.env.APPDATA ? path.join(process.env.APPDATA, 'Path of Building Community (PoE2)') : '';
const tmpDirs: string[] = [];
const testDir = path.dirname(fileURLToPath(import.meta.url));

function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

async function withEnv(env: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) saved[key] = process.env[key];
  try {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Fake PoE1 install. layout 'installed' = flattened (Windows installer); 'source' = git clone. */
function makeFakePoB(opts: { layout?: 'installed' | 'source'; version?: string; manifestExtra?: string } = {}): string {
  const dir = tmp('pob-fake-');
  const base = opts.layout === 'source' ? path.join(dir, 'src') : dir;
  write(path.join(base, 'Launch.lua'), '-- fake');
  write(path.join(base, 'Modules', 'Build.lua'), '-- fake');
  write(path.join(base, 'GameVersions.lua'), 'liveTargetVersion = "3_0"\n');
  write(
    path.join(dir, 'manifest.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<PoBVersion>\n\t<Version platform="win32" branch="master" number="${opts.version ?? '9.8.7'}"/>\n${opts.manifestExtra ?? ''}</PoBVersion>\n`,
  );
  return dir;
}

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL: ${name} (${e instanceof Error ? e.message : String(e)})`);
  }
}

async function main(): Promise<void> {
  // ---------------------------------------------------------------- PoB validation
  await test('POB_PATH override accepted when valid (installed layout, version read)', async () => {
    const fake = makeFakePoB();
    await withEnv({ POB_PATH: fake }, () => {
      const r = resolvePoB();
      assert.equal(r.info.dir, path.resolve(fake));
      assert.equal(r.source, 'env');
      assert.equal(r.info.layout, 'installed');
      assert.equal(r.info.version, '9.8.7');
      assert.equal(resolvePoBPath(), path.resolve(fake));
    });
  });

  await test('source-clone layout (src/Launch.lua + src/Modules/Build.lua) accepted', () => {
    const fake = makeFakePoB({ layout: 'source', version: '2.0.0' });
    const r = inspectPoBInstall(fake);
    assert.ok(r.ok);
    assert.equal(r.ok && r.info.layout, 'source');
    assert.equal(r.ok && r.info.version, '2.0.0');
  });

  await test('Launch.lua without Modules/Build.lua is rejected', () => {
    const dir = tmp('pob-launch-only-');
    write(path.join(dir, 'Launch.lua'), '-- fake');
    const r = inspectPoBInstall(dir);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.reason === 'not-pob' && r.message.includes('Modules/Build.lua'), JSON.stringify(r));
  });

  await test('invalid POB_PATH throws without falling back to auto-detect', async () => {
    const empty = tmp('pob-empty-');
    await withEnv({ POB_PATH: empty }, () => {
      assert.throws(() => resolvePoBPath(), (e: unknown) => {
        assert.ok(e instanceof PoBInstallNotFoundError);
        assert.match(e.message, /POB_PATH/);
        assert.match(e.message, /auto-detection was skipped/);
        assert.match(e.message, /configure_pob_path/);
        return true;
      });
    });
  });

  await test('PoE2 marker in manifest.xml is rejected with a PoE2-specific message', () => {
    const fake = makeFakePoB({
      manifestExtra: '\t<Source part="default" url="https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/{branch}/"/>\n',
    });
    const r = inspectPoBInstall(fake);
    assert.ok(!r.ok && r.reason === 'poe2' && /Path of Exile 2/.test(r.message), JSON.stringify(r));
  });

  await test('PoE2 GameVersions.lua ("0_x" tree versions) is rejected', () => {
    const fake = makeFakePoB({ layout: 'source' });
    write(path.join(fake, 'src', 'GameVersions.lua'), 'legacyTargetVersion = "0_0"\nliveTargetVersion = "0_1"\n');
    const r = inspectPoBInstall(fake);
    assert.ok(!r.ok && r.reason === 'poe2', JSON.stringify(r));
  });

  await test('real PoE2 install (if present) is rejected for poe1, accepted for poe2; real PoE1 install (if present) accepted', () => {
    if (REAL_POE2 && existsSync(REAL_POE2)) {
      const r = inspectPoBInstall(REAL_POE2);
      assert.ok(!r.ok && r.reason === 'poe2', `PoE2 dir not rejected: ${JSON.stringify(r)}`);
      const r2 = inspectPoBInstall(REAL_POE2, 'poe2');
      assert.ok(r2.ok && r2.info.game === 'poe2', `PoE2 dir not accepted for poe2: ${JSON.stringify(r2)}`);
    } else console.log('  (no PoE2 install here — skipped)');
    if (REAL_POE1 && existsSync(REAL_POE1)) {
      const r = inspectPoBInstall(REAL_POE1);
      assert.ok(r.ok, `PoE1 dir rejected: ${JSON.stringify(r)}`);
      assert.match(r.ok ? r.info.version ?? '' : '', /^\d+\.\d+\.\d+/);
    } else console.log('  (no PoE1 install here — skipped)');
  });

  // ---------------------------------------------------------------- env-value edge cases
  await test('normalizeUserPath: quotes, trailing separators, ~, %VAR% and $VAR', () => {
    const base = path.resolve(tmp('pob-norm-'));
    const env = { ...process.env, POBTESTVAR: base, HOME: base, USERPROFILE: base };
    assert.equal(normalizeUserPath(`"${base}${path.sep}"`, env), base);
    assert.equal(normalizeUserPath(`'${base}${path.sep}${path.sep}'`, env), base);
    assert.equal(normalizeUserPath(`  ${base}  `, env), base);
    assert.equal(normalizeUserPath('%POBTESTVAR%/sub', env), path.join(base, 'sub'));
    assert.equal(normalizeUserPath('$POBTESTVAR/sub', env), path.join(base, 'sub'));
    assert.equal(normalizeUserPath('${POBTESTVAR}/sub', env), path.join(base, 'sub'));
    assert.equal(normalizeUserPath('~/sub', env), path.join(base, 'sub'));
    assert.equal(normalizeUserPath('~', env), base);
    assert.equal(normalizeUserPath('""', env), null);
    const root = path.parse(base).root;
    assert.equal(normalizeUserPath(root, env), root);
  });

  await test('expandEnv:false keeps env references literal (tool arguments)', () => {
    const env = { ...process.env, POBTESTSECRET: 'hidden-value-123' };
    for (const raw of ['%POBTESTSECRET%', '$POBTESTSECRET', '${POBTESTSECRET}']) {
      const out = normalizeUserPath(raw, env, { expandEnv: false })!;
      assert.ok(out.endsWith(raw), `${raw} → ${out}`);
      assert.ok(!out.includes('hidden-value-123'));
    }
    try {
      validatePoBPath('%POBTESTSECRET%', 'pobPath', env, { expandEnv: false });
      assert.fail('did not throw');
    } catch (e) {
      assert.ok(e instanceof PoBInstallNotFoundError);
      assert.ok(e.message.includes('%POBTESTSECRET%') && !e.message.includes('hidden-value-123'), e.message);
    }
  });

  await test('validateLuajitArgument: luajit-named existing file only', () => {
    const dir = tmp('lj-arg-');
    const okNames = IS_WIN
      ? ['luajit.exe', 'LuaJIT.EXE', 'luajit-2.1.0-beta3.exe']
      : ['luajit', 'luajit-2.1.0-beta3', 'luajit2.1'];
    for (const name of okNames) {
      const f = path.join(dir, name);
      writeFileSync(f, '');
      assert.equal(validateLuajitArgument(f), f, name);
      assert.equal(validateLuajitArgument(`"${f}"`), f, `quoted ${name}`);
    }
    const bad = (raw: string, re: RegExp) =>
      assert.throws(() => validateLuajitArgument(raw), (e: unknown) => e instanceof LuaJITNotFoundError && re.test(e.message));
    const badNames = ['calc.exe', 'node.exe', 'sh', 'myluajit.exe', 'luajit.exe.bat', 'luajit.cmd', 'luajit.ps1', 'luajit.sh'];
    if (IS_WIN) badNames.push('luajit', 'luajit2.1');
    for (const name of badNames) {
      const f = path.join(dir, name);
      writeFileSync(f, '');
      bad(f, /must start with "luajit"/);
    }
    bad(dir, /not a file/);
    bad(path.join(dir, 'luajit-nope.exe'), /does not exist/);
    const env = { ...process.env, LJDIR: dir };
    assert.throws(() => validateLuajitArgument('%LJDIR%/luajit.exe', env), LuaJITNotFoundError, 'no env expansion');
  });

  await test('quoted POB_PATH with trailing separator resolves', async () => {
    const fake = makeFakePoB();
    await withEnv({ POB_PATH: `"${fake}${path.sep}"` }, () => {
      assert.equal(resolvePoBPath(), path.resolve(fake));
    });
  });

  // ---------------------------------------------------------------- resolution order / probes
  await test('saved config path used when POB_PATH is unset', () => {
    const fake = makeFakePoB();
    const r = resolvePoB({ env: {}, savedPoBPath: fake, pobCandidates: [] });
    assert.equal(r.source, 'config');
    assert.equal(r.info.dir, path.resolve(fake));
  });

  await test('POB_PATH wins over saved config', () => {
    const a = makeFakePoB({ version: '1.0.0' });
    const b = makeFakePoB({ version: '2.0.0' });
    const r = resolvePoB({ env: { POB_PATH: a }, savedPoBPath: b, pobCandidates: [] });
    assert.equal(r.info.version, '1.0.0');
    assert.equal(r.source, 'env');
  });

  await test('stale saved path falls through to auto-detect probes', () => {
    const fake = makeFakePoB();
    const r = resolvePoB({
      env: {},
      savedPoBPath: path.join(os.tmpdir(), 'definitely-not-here-pob'),
      pobCandidates: [{ label: fake, resolve: () => fake }],
    });
    assert.equal(r.source, 'auto-detect');
  });

  await test('not-found error lists every probe (saved, fixed, registry-style)', () => {
    const missing = path.join(os.tmpdir(), 'nope-pob-probe');
    try {
      resolvePoB({
        env: {},
        savedPoBPath: path.join(os.tmpdir(), 'nope-saved'),
        pobCandidates: [
          { label: missing, resolve: () => missing },
          { label: 'registry HKCU\\Fake InstallLocation', resolve: () => null },
        ],
      });
      assert.fail('did not throw');
    } catch (e) {
      assert.ok(e instanceof PoBInstallNotFoundError, String(e));
      for (const needle of ['nope-saved', missing, 'registry HKCU\\Fake InstallLocation', 'configure_pob_path', 'POB_PATH', 'Path of Building Community']) {
        assert.ok(e.message.includes(needle), `message missing "${needle}":\n${e.message}`);
      }
    }
  });

  await test('probe tables cover the documented locations', () => {
    const lin = pobProbeCandidates('linux', { HOME: '/h' }).map((c) => c.label);
    assert.ok(lin.includes(path.join('/h', '.local', 'share', 'Path of Building Community')), lin.join('|'));
    assert.ok(lin.some((l) => l.includes('community.pathofbuilding.PathOfBuilding')), lin.join('|'));
    assert.ok(lin.includes('/opt/path-of-building'));
    const mac = pobProbeCandidates('darwin', { HOME: '/h' }).map((c) => c.label);
    assert.ok(mac[0].includes(path.join('Library', 'Application Support', 'Path of Building Community')));
    const winEnv = { APPDATA: 'C:\\A', ProgramData: 'C:\\PD', LOCALAPPDATA: 'C:\\L', USERPROFILE: 'C:\\U' };
    const win = pobProbeCandidates('win32', winEnv).map((c) => c.label);
    assert.ok(win[0].endsWith('Path of Building Community'));
    assert.ok(win.some((l) => l.startsWith('registry HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Path of Building Community')));
    assert.ok(win.some((l) => l.startsWith('registry HKLM\\')));
    assert.ok(win.some((l) => l.endsWith('Path of Building') && l.includes('PD')));
    assert.ok(win.some((l) => l.includes(path.join('Programs', 'Path of Building Community'))));
    const lj = luajitProbeCandidates('C:\\pob', 'win32', winEnv).map((c) => c.label);
    assert.ok(lj.some((l) => l.includes(path.join('Programs', 'LuaJIT', 'bin', 'luajit.exe'))), lj.join('|'));
    assert.ok(lj.some((l) => l.includes(path.join('scoop', 'shims', 'luajit.exe'))), lj.join('|'));
    assert.ok(lj.some((l) => l.includes('PATH')));
  });

  await test('Windows registry probe finds the installer location (if installed)', () => {
    if (!IS_WIN) return console.log('  (not Windows — skipped)');
    const reg = pobProbeCandidates('win32', process.env).find((c) => c.label.startsWith('registry HKCU'));
    const found = reg?.resolve() ?? null;
    if (!found) return console.log('  (no HKCU uninstall key — skipped)');
    assert.ok(inspectPoBInstall(found).ok, `registry location not a valid install: ${found}`);
  });

  // ---------------------------------------------------------------- LuaJIT
  await test('LUAJIT_PATH file, folder, folder/bin, quoted forms accepted', async () => {
    const dir = tmp('lj-');
    const exe = path.join(dir, EXE);
    writeFileSync(exe, '');
    const binDir = tmp('lj-bin-');
    write(path.join(binDir, 'bin', EXE), '');
    for (const [value, expected] of [
      [exe, exe],
      [dir, exe],
      [`"${dir}${path.sep}"`, exe],
      [binDir, path.join(binDir, 'bin', EXE)],
    ] as const) {
      const r = resolveLuaJIT('/nowhere', { env: { LUAJIT_PATH: value } });
      assert.equal(r.luajitPath, path.resolve(expected), `LUAJIT_PATH=${value}`);
      assert.equal(r.source, 'env');
    }
  });

  await test('nonexistent LUAJIT_PATH throws LuaJITNotFoundError', async () => {
    await withEnv({ LUAJIT_PATH: '/nonexistent/luajit-xyz' }, () => {
      assert.throws(() => resolveLuaJITPath('/tmp'), LuaJITNotFoundError);
    });
  });

  await test('LuaJIT not-found error lists probes and says the installer has no luajit.exe', () => {
    try {
      resolveLuaJIT('/nowhere', {
        env: {},
        savedLuaJITPath: '/saved/luajit',
        luajitCandidates: [{ label: '/probe/luajit', resolve: () => '/probe/luajit' }],
      });
      assert.fail('did not throw');
    } catch (e) {
      assert.ok(e instanceof LuaJITNotFoundError);
      for (const needle of ['/saved/luajit', '/probe/luajit', 'does NOT include luajit.exe', 'configure_pob_path']) {
        assert.ok(e.message.includes(needle), `missing "${needle}"`);
      }
    }
  });

  await test('saved LuaJIT path used before probes', () => {
    const dir = tmp('lj-saved-');
    writeFileSync(path.join(dir, EXE), '');
    const r = resolveLuaJIT('/nowhere', { env: {}, savedLuaJITPath: dir, luajitCandidates: [] });
    assert.equal(r.source, 'config');
  });

  // ---------------------------------------------------------------- combined
  await test('resolvePaths() bridgeLua resolves to an existing file', async () => {
    const fake = makeFakePoB();
    const dir = tmp('lj-');
    const fakeLua = path.join(dir, 'fake-luajit');
    writeFileSync(fakeLua, '#!/bin/sh\n');
    await withEnv({ POB_PATH: fake, LUAJIT_PATH: fakeLua }, () => {
      const result = resolvePaths();
      assert.equal(result.pobPath, path.resolve(fake));
      assert.equal(result.luajitPath, path.resolve(fakeLua));
      assert.ok(existsSync(result.bridgeLua), `bridgeLua should exist: ${result.bridgeLua}`);
      assert.ok(result.bridgeLua.endsWith(path.join('lua', 'bridge.lua')));
    });
  });

  await test('setupTestEnv returns paths and fixturePath', async () => {
    const fake = makeFakePoB();
    const dir = tmp('lj-');
    const fakeLua = path.join(dir, EXE);
    writeFileSync(fakeLua, '');
    await withEnv({ POB_PATH: fake, LUAJIT_PATH: fakeLua }, async () => {
      const { setupTestEnv } = await import('./_skip.js');
      const env = setupTestEnv();
      assert.equal(env.paths.pobPath, path.resolve(fake));
      assert.ok(env.fixturePath.endsWith(path.join('fixtures', 'OccVortex.xml')));
    });
  });

  await test('REQUIRE_POB: missing PoB skips (exit 0) without it, fails (exit 1) with it', () => {
    const missing = path.join(tmp('no-pob-'), 'nope');
    const run = (requirePoB: string | undefined) => {
      const env: NodeJS.ProcessEnv = { ...process.env, POB_PATH: missing, POB_MCP_CONFIG_DIR: tmp('cfg-') };
      delete env.LUAJIT_PATH;
      if (requirePoB === undefined) delete env.REQUIRE_POB;
      else env.REQUIRE_POB = requirePoB;
      return spawnSync(process.execPath, ['--import', 'tsx', path.join(testDir, 'bridge-test.ts')], {
        env,
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      });
    };
    const skipped = run(undefined);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /^SKIPPED: /m);
    const failed = run('1');
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stderr, /FAILED: REQUIRE_POB=1 is set but a prerequisite is missing: .*POB_PATH/);
    assert.doesNotMatch(failed.stdout, /SKIPPED/);
  });

  // ---------------------------------------------------------------- config store
  await test('config dir: override env, per-platform default, save/load round-trip, corrupt file', () => {
    const d = tmp('cfg-');
    assert.equal(configDir({ POB_MCP_CONFIG_DIR: d }), path.resolve(d));
    if (IS_WIN) assert.equal(configDir({ APPDATA: 'C:\\A' }), path.join('C:\\A', 'pob-mcp-server'));
    else if (process.platform === 'linux') {
      assert.equal(configDir({ XDG_CONFIG_HOME: '/x', HOME: '/h' }), path.join('/x', 'pob-mcp-server'));
      assert.equal(configDir({ HOME: '/h' }), path.join('/h', '.config', 'pob-mcp-server'));
    }
    const env = { POB_MCP_CONFIG_DIR: path.join(d, 'nested') };
    const empty = { version: 2, games: {} };
    assert.deepEqual(loadConfig(env), empty);
    const file = saveConfig({ version: 2, games: { poe1: { pobPath: '/p', luajitPath: '/l', pobVersion: '1.2.3' } } }, env);
    assert.equal(file, configFilePath(env));
    assert.deepEqual(loadConfig(env), { version: 2, games: { poe1: { pobPath: '/p', luajitPath: '/l', pobVersion: '1.2.3' } } });
    writeFileSync(file, '{not json');
    assert.deepEqual(loadConfig(env), empty);
  });

  await test('config v2: v1 file read as poe1; per-game saves keep the other game; top-level mirror of poe1', () => {
    const env = { POB_MCP_CONFIG_DIR: tmp('cfg-v2-') };
    const file = configFilePath(env);
    write(file, JSON.stringify({ pobPath: '/one', luajitPath: '/lj1', pobVersion: '2.69.0', savedAt: 'then' }));
    assert.deepEqual(loadConfig(env), {
      version: 2,
      games: { poe1: { pobPath: '/one', luajitPath: '/lj1', pobVersion: '2.69.0', savedAt: 'then' } },
    });
    // Saving PoE2 keeps the PoE1 entry (read from the v1 file) and rewrites the file as v2.
    saveGameConfig('poe2', { pobPath: '/two', pobVersion: '0.23.1', savedAt: 'now' }, env);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(raw.version, 2);
    assert.deepEqual(raw.games.poe1, { pobPath: '/one', luajitPath: '/lj1', pobVersion: '2.69.0', savedAt: 'then' });
    assert.deepEqual(raw.games.poe2, { pobPath: '/two', pobVersion: '0.23.1', savedAt: 'now' });
    // Top-level fields mirror games.poe1 for an older server.
    assert.equal(raw.pobPath, '/one');
    assert.equal(raw.luajitPath, '/lj1');
    assert.equal(raw.pobVersion, '2.69.0');
    // Saving PoE1 keeps PoE2 (and never touches its luajitPath).
    saveGameConfig('poe2', { pobPath: '/two', luajitPath: '/lj2' }, env);
    saveGameConfig('poe1', { pobPath: '/one-b' }, env);
    const cfg = loadConfig(env);
    assert.deepEqual(cfg.games.poe2, { pobPath: '/two', luajitPath: '/lj2' });
    assert.deepEqual(cfg.games.poe1, { pobPath: '/one-b' });
    const raw2 = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(raw2.pobPath, '/one-b');
    assert.equal(raw2.luajitPath, undefined, 'the mirror follows games.poe1 (no luajitPath there now)');
    // A v2 file with only PoE2 has no top-level mirror.
    const env2 = { POB_MCP_CONFIG_DIR: tmp('cfg-v2b-') };
    saveGameConfig('poe2', { pobPath: '/only2' }, env2);
    const raw3 = JSON.parse(readFileSync(configFilePath(env2), 'utf8'));
    assert.equal(raw3.pobPath, undefined);
    assert.deepEqual(loadConfig(env2).games, { poe2: { pobPath: '/only2' } });
  });

  await test('config: a null pobVersion (install without version metadata) survives a save of the other game', () => {
    const env = { POB_MCP_CONFIG_DIR: tmp('cfg-null-') };
    const one = { pobPath: '/one', pobVersion: null };
    saveGameConfig('poe1', one, env);
    saveGameConfig('poe2', { pobPath: '/two' }, env);
    const raw = JSON.parse(readFileSync(configFilePath(env), 'utf8'));
    assert.deepEqual(raw.games.poe1, one);
    assert.equal(raw.pobVersion, null, 'in the top-level mirror too');
    assert.deepEqual(loadConfig(env).games.poe1, one);
  });

  await test('lastGame: saved in its own file, none / invalid / unreadable = poe1, config.json never touched', () => {
    const env = { POB_MCP_CONFIG_DIR: path.join(tmp('cfg-last-'), 'nested') };
    const file = lastGameFilePath(env);
    const raw = () => JSON.parse(readFileSync(file, 'utf8'));
    // No file: PoE1, and saving PoE1 creates none.
    assert.equal(loadLastGame(env), 'poe1');
    saveLastGame('poe1', env);
    assert.ok(!existsSync(path.dirname(file)), 'saving the default writes nothing');
    saveLastGame('poe2', env);
    assert.deepEqual(raw(), { lastGame: 'poe2' });
    assert.equal(loadLastGame(env), 'poe2');
    assert.ok(!existsSync(configFilePath(env)), 'no config file is invented');
    assert.deepEqual(readdirSync(path.dirname(file)), ['last-game.json'], 'no temp file is left');
    // Configuring either game keeps it, and it leaves the config file (a broken one, or an older version's, too) as it is.
    saveGameConfig('poe1', { pobPath: '/one', luajitPath: '/lj1' }, env);
    saveGameConfig('poe2', { pobPath: '/two' }, env);
    assert.equal(loadLastGame(env), 'poe2');
    for (const text of [readFileSync(configFilePath(env), 'utf8'), '{"pobPath":"/one"}', '{"version":2,"games":{},}', '']) {
      writeFileSync(configFilePath(env), text);
      for (const game of ['poe1', 'poe2'] as const) {
        saveLastGame(game, env);
        assert.equal(loadLastGame(env), game);
      }
      assert.equal(readFileSync(configFilePath(env), 'utf8'), text);
    }
    // The saved value again: the file is not rewritten.
    const spaced = '{ "lastGame":   "poe2" }';
    writeFileSync(file, spaced);
    saveLastGame('poe2', env);
    assert.equal(readFileSync(file, 'utf8'), spaced);
    // An invalid value or a broken file is none saved.
    for (const bad of ['{"lastGame":"poe3"}', '{"lastGame":"POE2"}', '{"lastGame":2}', '{"lastGame":["poe2"]}', '["poe2"]', 'null', '{not json', '']) {
      writeFileSync(file, bad);
      assert.equal(loadLastGame(env), 'poe1', bad);
      saveLastGame('poe1', env);
      assert.equal(readFileSync(file, 'utf8'), bad);
      saveLastGame('poe2', env);
      assert.deepEqual(raw(), { lastGame: 'poe2' });
    }
  });

  await test('lastGame: a configuration another server saves meanwhile survives', () => {
    const env = { POB_MCP_CONFIG_DIR: tmp('cfg-race-') };
    const file = configFilePath(env);
    const entry = { pobPath: '/configured' };
    saveGameConfig('poe1', { pobPath: '/old' }, env);
    const fs = createRequire(import.meta.url)('node:fs');
    const rename = fs.renameSync;
    let raced = 0;
    try {
      fs.renameSync = (from: string, to: string) => {
        // The other server's save lands between this one's read and its rename.
        if (raced++ === 0) writeFileSync(file, JSON.stringify({ version: 2, ...entry, games: { poe1: entry } }));
        rename(from, to);
      };
      syncBuiltinESMExports();
      saveLastGame('poe2', env);
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    assert.equal(raced, 1);
    assert.deepEqual(loadConfig(env).games.poe1, entry);
    assert.equal(loadLastGame(env), 'poe2');
  });

  await test('lastGame: never written in a Path of Building folder, through a link either', () => {
    const poe2Install = makeFakePoB({ version: '0.28.0' });
    write(path.join(poe2Install, 'Path of Building-PoE2.exe'), '');
    assert.equal(inspectPoBInstall(poe2Install, 'poe2').ok, true);
    for (const install of [makeFakePoB(), makeFakePoB({ layout: 'source' }), poe2Install]) {
      const link = path.join(tmp('cfg-link-'), 'link');
      symlinkSync(install, link, process.platform === 'win32' ? 'junction' : 'dir');
      for (const dir of [install, path.join(install, 'cfg'), path.join(install, 'a', 'b'), path.join(link, 'cfg')]) {
        const env = { POB_MCP_CONFIG_DIR: dir };
        const before = readdirSync(install);
        assert.throws(() => saveLastGame('poe2', env), /Path of Building folder/);
        assert.deepEqual(readdirSync(install), before, dir);
        assert.equal(loadLastGame(env), 'poe1');
      }
    }
  });

  await test('lastGame: never written through a link in place of its file or temp file', () => {
    if (process.platform === 'win32') return console.log('  (file links need extra rights on Windows — skipped)');
    const install = makeFakePoB();
    const env = { POB_MCP_CONFIG_DIR: tmp('cfg-filelink-') };
    const file = lastGameFilePath(env);
    for (const link of [`${file}.${process.pid}.tmp`, file]) {
      const kept = path.join(install, 'keep.txt');
      write(kept, 'keep');
      rmSync(file, { force: true });
      symlinkSync(kept, link);
      const before = readdirSync(install);
      saveLastGame('poe2', env);
      assert.equal(readFileSync(kept, 'utf8'), 'keep', link);
      assert.deepEqual(readdirSync(install), before);
      assert.equal(loadLastGame(env), 'poe2');
      assert.deepEqual(readdirSync(env.POB_MCP_CONFIG_DIR), ['last-game.json']);
      assert.ok(!lstatSync(file).isSymbolicLink());
    }
  });

  // ---------------------------------------------------------------- per-game discovery
  await test('PoE2 install: accepted for game poe2 (info.game), refused for poe1, and vice versa', () => {
    const poe2 = makeFakePoB({ version: '0.23.1' });
    write(path.join(poe2, 'Path of Building-PoE2.exe'), '');
    const poe1 = makeFakePoB({ version: '2.69.0' });
    const r2 = inspectPoBInstall(poe2, 'poe2');
    assert.ok(r2.ok && r2.info.game === 'poe2' && r2.info.version === '0.23.1', JSON.stringify(r2));
    const r2as1 = inspectPoBInstall(poe2); // default game: poe1
    assert.ok(!r2as1.ok && r2as1.reason === 'poe2', JSON.stringify(r2as1));
    assert.match(r2as1.ok ? '' : r2as1.message, /Path of Exile 2/);
    assert.match(r2as1.ok ? '' : r2as1.message, /POB2_PATH/);
    assert.match(r2as1.ok ? '' : r2as1.message, /game: 'poe2'/);
    const r1as2 = inspectPoBInstall(poe1, 'poe2');
    assert.ok(!r1as2.ok && r1as2.reason === 'poe1', JSON.stringify(r1as2));
    assert.match(r1as2.ok ? '' : r1as2.message, /Path of Exile 1/);
    assert.match(r1as2.ok ? '' : r1as2.message, /POB_PATH/);
    assert.match(r1as2.ok ? '' : r1as2.message, /game: 'poe1'/);
    const r1 = inspectPoBInstall(poe1, 'poe1');
    assert.ok(r1.ok && r1.info.game === 'poe1');
    const any2 = inspectPoBInstall(poe2, 'any');
    assert.ok(any2.ok && any2.info.game === 'poe2');
    // validatePoBPath (configure_pob_path) refuses the other game's install with the same remedy.
    assert.throws(() => validatePoBPath(poe2, 'pobPath', process.env, { expandEnv: false, game: 'poe1' }), /POB2_PATH/);
    assert.throws(() => validatePoBPath(poe1, 'pobPath', process.env, { expandEnv: false, game: 'poe2' }), /POB_PATH/);
    assert.equal(validatePoBPath(poe2, 'pobPath', process.env, { expandEnv: false, game: 'poe2' }).game, 'poe2');
  });

  await test('resolvePoB per game: POB2_PATH for poe2, POB_PATH for poe1, wrong game named', async () => {
    const poe2 = makeFakePoB({ version: '0.23.1' });
    write(path.join(poe2, 'Path of Building-PoE2.exe'), '');
    const poe1 = makeFakePoB({ version: '2.69.0' });
    await withEnv({ POB_PATH: poe1, POB2_PATH: poe2 }, () => {
      assert.equal(resolvePoB().info.dir, path.resolve(poe1));
      const r = resolvePoB({ game: 'poe2' });
      assert.equal(r.info.dir, path.resolve(poe2));
      assert.equal(r.info.game, 'poe2');
      assert.equal(r.source, 'env');
    });
    // An env var pointing at the other game's install is refused (auto-detect skipped), naming the right variable.
    await withEnv({ POB_PATH: poe2, POB2_PATH: poe1 }, () => {
      assert.throws(() => resolvePoB(), (e: unknown) => {
        assert.ok(e instanceof PoBInstallNotFoundError);
        assert.match(e.message, /Path of Exile 2/);
        assert.match(e.message, /POB2_PATH/);
        assert.match(e.message, /POB_PATH is set, so auto-detection was skipped/);
        return true;
      });
      assert.throws(() => resolvePoB({ game: 'poe2' }), (e: unknown) => {
        assert.ok(e instanceof PoBInstallNotFoundError);
        assert.match(e.message, /POB2_PATH is set, so auto-detection was skipped/);
        assert.match(e.message, /game: 'poe1'/);
        return true;
      });
    });
    // Saved config and probes: the other game's install is skipped, not used.
    await withEnv({ POB_PATH: undefined, POB2_PATH: undefined }, () => {
      const r = resolvePoB({ game: 'poe2', savedPoBPath: poe1, pobCandidates: [{ label: poe2, resolve: () => poe2 }] });
      assert.equal(r.info.dir, poe2);
      assert.equal(r.source, 'auto-detect');
      assert.throws(
        () => resolvePoB({ game: 'poe1', pobCandidates: [{ label: poe2, resolve: () => poe2 }] }),
        /Could not find a Path of Building Community \(Path of Exile 1\) install[\s\S]*Path of Exile 2/,
      );
      assert.throws(
        () => resolvePoB({ game: 'poe2', pobCandidates: [] }),
        /Could not find a Path of Building Community \(PoE2\) \(Path of Exile 2\) install[\s\S]*POB2_PATH/,
      );
    });
  });

  await test('PoE2 probe table: APPDATA folder, uninstall key, LOCALAPPDATA Programs, macOS / Linux analogues', () => {
    const win = pobProbeCandidates('win32', { APPDATA: 'C:\\A', LOCALAPPDATA: 'C:\\L' }, 'poe2').map((c) => c.label);
    assert.equal(win[0], path.join('C:\\A', 'Path of Building Community (PoE2)'));
    assert.ok(win.some((l) => l.includes('Uninstall\\Path of Building Community (PoE2)') && l.startsWith('registry HKCU')), win.join('\n'));
    assert.ok(win.includes(path.join('C:\\L', 'Programs', 'Path of Building Community (PoE2)')), win.join('\n'));
    assert.ok(!win.some((l) => /Community$/.test(l)), 'no PoE1 folders in the PoE2 table');
    const mac = pobProbeCandidates('darwin', { HOME: '/h' }, 'poe2').map((c) => c.label);
    assert.deepEqual(mac, [path.join('/h', 'Library', 'Application Support', 'Path of Building Community (PoE2)')]);
    const linux = pobProbeCandidates('linux', { HOME: '/h' }, 'poe2').map((c) => c.label);
    assert.ok(linux.includes(path.join('/h', '.local', 'share', 'Path of Building Community (PoE2)')), linux.join('\n'));
    // PoE1's table is unchanged.
    const win1 = pobProbeCandidates('win32', { APPDATA: 'C:\\A' }).map((c) => c.label);
    assert.equal(win1[0], path.join('C:\\A', 'Path of Building Community'));
    assert.ok(win1.some((l) => l.endsWith('Uninstall\\Path of Building Community InstallLocation')), win1.join('\n'));
  });

  // ---------------------------------------------------------------- round 2: ledger keys / network paths
  await test('CrashLedger: case and trailing-separator variants share one count', () => {
    const pob = makeFakePoB({ version: '7.0.0' });
    const ljDir = tmp('lj-ledger-');
    const lj = path.join(ljDir, EXE);
    writeFileSync(lj, '');
    const ledger = new CrashLedger();
    ledger.record(pob, lj, 3, fingerprintInstall(pob));
    const variants: Array<[string, string]> = [
      [pob + path.sep, lj],
      [pob + path.sep + path.sep, lj],
      [path.join(pob, '.', 'Modules', '..'), lj],
    ];
    if (IS_WIN) {
      variants.push([pob.toUpperCase(), lj.toLowerCase()], [pob.toLowerCase() + path.sep, lj.toUpperCase()]);
    }
    for (const [p, l] of variants) assert.equal(ledger.initialCount(p, l), 3, `variant ${p} | ${l}`);
    // Unresolvable paths still canonicalise via path.resolve (+ lower-case on Windows).
    const ghost = path.join(os.tmpdir(), 'no-such-ledger-dir');
    ledger.record(ghost, lj, 2, fingerprintInstall(ghost));
    assert.equal(ledger.initialCount(ghost + path.sep, lj), 2);
    if (IS_WIN) assert.equal(ledger.initialCount(ghost.toUpperCase(), lj), 2);
    // Fingerprint recorded at engine start: an install change since then → fresh count.
    write(path.join(pob, 'manifest.xml'), '<PoBVersion><Version number="7.0.1"/></PoBVersion>');
    assert.equal(ledger.initialCount(pob, lj), 0);
  });

  await test('isNetworkOrDevicePath: UNC, //, device prefixes (quoted too); local paths are not', () => {
    const R = String.raw;
    for (const p of [R`\\host\share\pob`, '//host/share/pob', R`\\?\C:\pob`, R`\\.\pipe\x`, R`"\\host\s"`, "  '//h/s'", R`/\host\s`]) {
      assert.equal(isNetworkOrDevicePath(p), true, p);
    }
    for (const p of [R`C:\pob`, '/opt/pob', '~/pob', R`relative\pob`, R`"C:\pob"`, R`\pob`]) {
      assert.equal(isNetworkOrDevicePath(p), false, p);
    }
  });

  await test('network/device tool arguments are rejected before any filesystem access', () => {
    const require = createRequire(import.meta.url);
    const fsMod = require('node:fs') as Record<string, unknown>;
    const names = ['statSync', 'lstatSync', 'existsSync', 'openSync', 'realpathSync', 'accessSync', 'readdirSync', 'readFileSync'];
    const originals = new Map<string, unknown>();
    const touched: string[] = [];
    for (const n of names) {
      const orig = fsMod[n] as (...a: unknown[]) => unknown;
      originals.set(n, orig);
      const spy = function (this: unknown, ...a: unknown[]) {
        if (typeof a[0] === 'string' && /fs-spy-host/i.test(a[0])) touched.push(`${n}(${a[0]})`);
        return orig.apply(this, a);
      };
      if (n === 'realpathSync') Object.assign(spy, { native: (orig as unknown as { native: unknown }).native });
      fsMod[n] = spy;
    }
    syncBuiltinESMExports();
    try {
      // Control: a LOCAL path containing the marker is stat'ed → the spy sees ESM imports.
      const local = path.join(os.tmpdir(), 'fs-spy-host-local', EXE);
      assert.throws(() => validateLuajitArgument(local), LuaJITNotFoundError);
      assert.ok(touched.length > 0, 'spy did not observe the control stat — test would be vacuous');
      touched.length = 0;
      const env = { ...process.env };
      const R = String.raw;
      for (const raw of [
        R`\\fs-spy-host\share\luajit.exe`,
        '//fs-spy-host/share/luajit.exe',
        R`\\?\UNC\fs-spy-host\s\luajit.exe`,
        R`\\.\fs-spy-host\luajit.exe`,
        R`"\\fs-spy-host\s\luajit.exe"`,
      ]) {
        assert.throws(
          () => validateLuajitArgument(raw, env),
          (e: unknown) => e instanceof LuaJITNotFoundError && /network and device paths/.test(e.message) && /LUAJIT_PATH/.test(e.message),
          raw,
        );
        assert.throws(
          () => validatePoBPath(raw.replace('luajit.exe', 'pob'), 'pobPath', env, { expandEnv: false, rejectNetwork: true }),
          (e: unknown) => e instanceof PoBInstallNotFoundError && /network and device paths/.test(e.message) && /POB_PATH/.test(e.message),
          raw,
        );
      }
      assert.deepEqual(touched, [], `filesystem touched for a network path: ${touched.join(', ')}`);
    } finally {
      for (const [n, f] of originals) fsMod[n] = f;
      syncBuiltinESMExports();
    }
  });

  // ---------------------------------------------------------------- update state / fingerprint
  await test('update state: none / staged (opFile.txt) / applying (Update/manifest.xml only)', () => {
    const fake = makeFakePoB();
    assert.equal(detectUpdateState(fake), 'none');
    write(path.join(fake, 'Update', 'manifest.xml'), '<PoBVersion/>');
    write(path.join(fake, 'Update', 'opFile.txt'), 'move "a" "b"');
    assert.equal(detectUpdateState(fake), 'staged');
    rmSync(path.join(fake, 'Update', 'opFile.txt'));
    assert.equal(detectUpdateState(fake), 'applying');
    rmSync(path.join(fake, 'Update', 'manifest.xml'));
    write(path.join(fake, 'Update', 'opFileRuntime.txt'), 'start "x"');
    assert.equal(detectUpdateState(fake), 'applying');
  });

  await test('fingerprint changes when manifest.xml version changes', () => {
    const fake = makeFakePoB({ version: '1.0.0' });
    const a = fingerprintInstall(fake);
    assert.equal(a.version, '1.0.0');
    assert.equal(installChanged(a, fingerprintInstall(fake)), false);
    write(path.join(fake, 'manifest.xml'), '<PoBVersion><Version number="1.0.1"/></PoBVersion>');
    const b = fingerprintInstall(fake);
    assert.equal(b.version, '1.0.1');
    assert.equal(installChanged(a, b), true);
  });
}

main()
  .catch((e) => {
    console.error(e);
    failures++;
  })
  .finally(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
    if (failures > 0) {
      console.log(`${failures} test(s) FAILED`);
      process.exit(1);
    }
    console.log('ALL PATHS TESTS PASSED');
  });
