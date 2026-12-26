import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Game, GAMES, isGame } from './game.js';
import { homeDir } from './path-utils.js';
import { insidePoBInstall } from './pob-install.js';

/**
 * Small per-user JSON config holding the PoB / LuaJIT paths chosen via
 * `configure_pob_path`. Location:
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
 * games: { poe1?, poe2? } }`. Each game keeps its own paths; the top-level
 * fields mirror `games.poe1` so an older server (v1 reader) still finds its
 * PoE1 entry. A v1 file (top-level fields only) is read as PoE1 and rewritten
 * as v2 on the next save.
 */
export interface SavedConfig {
  version: 2;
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
    const parsed = JSON.parse(raw) as unknown;
    if (!isObject(parsed)) return emptyConfig();
    const out = emptyConfig();
    if (parsed.version === 2) {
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
  const out = { version: 2, ...(config.games.poe1 ?? {}), games: config.games };
  writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return file;
}

/**
 * Save one game's entry (configure_pob_path), keeping the other game's entry
 * as it is on disk: read, merge, write. It is synchronous from the read to
 * the rename, so no other save in this process can interleave with it (the
 * in-process mutex the design asks for).
 */
export function saveGameConfig(game: Game, entry: SavedGameConfig, env: NodeJS.ProcessEnv = process.env): string {
  const current = loadConfig(env);
  return saveConfig({ version: 2, games: { ...current.games, [game]: entry } }, env);
}

/**
 * `{ lastGame }`: the game used last, in a file of its own. The server saves it
 * by itself, and several servers may run: a save must never put back older
 * paths over ones another server's configure_pob_path has just written.
 */
export function lastGameFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configDir(env), 'last-game.json');
}

/** The game used last, PoE1 when none is saved or the file is unreadable. It only decides which engine a server start warms up. */
export function loadLastGame(env: NodeJS.ProcessEnv = process.env): Game {
  try {
    const parsed = JSON.parse(readFileSync(lastGameFilePath(env), 'utf8')) as unknown;
    return isObject(parsed) && isGame(parsed.lastGame) ? parsed.lastGame : 'poe1';
  } catch {
    return 'poe1';
  }
}

/**
 * Save the game used last (temp file + rename). Writes nothing when that game
 * is already the saved one (none saved = PoE1). Throws when it cannot be
 * saved, and when the config dir lies in a Path of Building folder: nobody
 * asked for this save, and the server never writes there by itself.
 */
export function saveLastGame(game: Game, env: NodeJS.ProcessEnv = process.env): void {
  if (loadLastGame(env) === game) return;
  const file = lastGameFilePath(env);
  if (insidePoBInstall(path.dirname(file))) throw new Error('the folder lies in a Path of Building folder, where nothing is written');
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // A leftover, or a link that could lead into such a folder, goes first; 'wx' never writes through one.
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify({ lastGame: game })}\n`, { encoding: 'utf8', flag: 'wx' });
  renameSync(tmp, file);
}
