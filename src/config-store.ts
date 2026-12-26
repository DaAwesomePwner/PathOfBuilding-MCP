import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Game, GAMES, isGame } from './game.js';
import { homeDir } from './path-utils.js';

/**
 * Small per-user JSON config holding the PoB / LuaJIT paths chosen via
 * `configure_pob_path` and the game used last. Location:
 *   POB_MCP_CONFIG_DIR (override, used by tests)
 *   Windows: %APPDATA%\pob-mcp-server\config.json
 *   macOS:   ~/Library/Application Support/pob-mcp-server/config.json
 *   Linux:   $XDG_CONFIG_HOME/pob-mcp-server/config.json (default ~/.config/...)
 */

/** One game's saved paths. */
export interface SavedGameConfig {
  pobPath?: string;
  luajitPath?: string;
  /** PoB version detected when the path was saved (informational only). */
  pobVersion?: string | null;
  savedAt?: string;
}

/**
 * config.json v2: `{ version: 2, pobPath?, luajitPath?, pobVersion?, savedAt?,
 * lastGame?, games: { poe1?, poe2? } }`. Each game keeps its own paths; the
 * top-level fields mirror `games.poe1` so an older server (v1 reader) still
 * finds its PoE1 entry. A v1 file (top-level fields only) is read as PoE1 and rewritten
 * as v2 on the next save. `lastGame` is the game used last (absent = PoE1); it
 * only decides which engine the next server start warms up.
 */
export interface SavedConfig {
  version: 2;
  lastGame?: Game;
  games: Partial<Record<Game, SavedGameConfig>>;
}

export const emptyConfig = (): SavedConfig => ({ version: 2, games: {} });

const APP_DIR = 'pob-mcp-server';

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.POB_MCP_CONFIG_DIR) return path.resolve(env.POB_MCP_CONFIG_DIR);
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir(env), 'AppData', 'Roaming');
    return path.join(appData, APP_DIR);
  }
  if (process.platform === 'darwin') {
    return path.join(homeDir(env), 'Library', 'Application Support', APP_DIR);
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config');
  return path.join(xdg, APP_DIR);
}

export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configDir(env), 'config.json');
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function readGameEntry(obj: Record<string, unknown>): SavedGameConfig | undefined {
  const out: SavedGameConfig = {};
  if (typeof obj.pobPath === 'string') out.pobPath = obj.pobPath;
  if (typeof obj.luajitPath === 'string') out.luajitPath = obj.luajitPath;
  if (typeof obj.pobVersion === 'string' || obj.pobVersion === null) out.pobVersion = obj.pobVersion;
  if (typeof obj.savedAt === 'string') out.savedAt = obj.savedAt;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The file's text as v2 (a v1 file is read as PoE1); null when it is not a JSON object. Throws on invalid JSON. */
function parseConfig(raw: string): SavedConfig | null {
  const parsed = JSON.parse(raw) as unknown;
  if (!isObject(parsed)) return null;
  const out = emptyConfig();
  if (parsed.version === 2) {
    if (isGame(parsed.lastGame)) out.lastGame = parsed.lastGame;
    const games = isObject(parsed.games) ? parsed.games : {};
    for (const game of GAMES) {
      const value = games[game];
      const entry = isObject(value) ? readGameEntry(value) : undefined;
      if (entry) out.games[game] = entry;
    }
  } else {
    const entry = readGameEntry(parsed); // v1: one PoE1 install at the top level
    if (entry) out.games.poe1 = entry;
  }
  return out;
}

/**
 * Load the saved config, always in the v2 shape (a v1 file is read as PoE1).
 * Missing file → empty config. Corrupt file → empty config plus a stderr warning.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): SavedConfig {
  const file = configFilePath(env);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return emptyConfig();
  }
  try {
    return parseConfig(raw) ?? emptyConfig();
  } catch (e) {
    process.stderr.write(`pob-mcp-server: ignoring unreadable config ${file}: ${String(e)}\n`);
    return emptyConfig();
  }
}

/**
 * Atomically write the config as v2 (temp file + rename), with the top-level
 * mirror of the PoE1 entry. Returns the file path.
 */
export function saveConfig(config: SavedConfig, env: NodeJS.ProcessEnv = process.env): string {
  const file = configFilePath(env);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const out = {
    version: 2,
    ...(config.games.poe1 ?? {}),
    ...(config.lastGame ? { lastGame: config.lastGame } : {}),
    games: config.games,
  };
  writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return file;
}

/**
 * Save one game's entry (configure_pob_path), keeping the other game's entry
 * and lastGame as they are on disk: read, merge, write. It is synchronous from
 * the read to the rename, so no other save in this process can interleave with
 * it (the in-process mutex the design asks for).
 */
export function saveGameConfig(game: Game, entry: SavedGameConfig, env: NodeJS.ProcessEnv = process.env): string {
  const current = loadConfig(env);
  return saveConfig({ ...current, games: { ...current.games, [game]: entry } }, env);
}

/**
 * The saved config, throwing when the file exists but cannot be read or
 * parsed (loadConfig calls that an empty config).
 */
function readConfigStrict(env: NodeJS.ProcessEnv): SavedConfig {
  const file = configFilePath(env);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyConfig();
    throw e;
  }
  const config = parseConfig(raw);
  if (!config) throw new Error(`${file} does not hold a JSON object`);
  return config;
}

/** The game used last, PoE1 when none is saved or the file is unreadable (no warning: loadConfig gives it). */
export function loadLastGame(env: NodeJS.ProcessEnv = process.env): Game {
  try {
    return readConfigStrict(env).lastGame ?? 'poe1';
  } catch {
    return 'poe1';
  }
}

/**
 * Save the game used last, keeping both games' entries: read, merge, write, as
 * saveGameConfig. Writes nothing when that game is already the saved one (none
 * saved = PoE1). Throws when the file is unreadable: nobody asked for this
 * save, so it must not replace paths a user can still repair by hand.
 */
export function saveLastGame(game: Game, env: NodeJS.ProcessEnv = process.env): void {
  if (loadLastGame(env) === game) return;
  saveConfig({ ...readConfigStrict(env), lastGame: game }, env);
}
