import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { configDir } from './config-store.js';
import { insidePoBInstall } from './pob-install.js';

/**
 * Passive tree maps saved for the user to open in a browser:
 * `<configDir>/maps/passive-tree-<first 12 hex of the HTML's sha256>.html`.
 * The same map is always the same file; only the newest `MAX_MAP_FILES` stay.
 */

export const MAX_MAP_FILES = 50;

/** The files this store owns; nothing else in the folder is ever deleted. */
const MAP_FILE_RE = /^passive-tree-[0-9a-f]{12}\.html$/;

export function mapsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configDir(env), 'maps');
}

let tmpCounter = 0;

/**
 * Save a rendered map and return its path. Throws when the folder lies in a
 * Path of Building install, where nothing is ever written.
 */
export function saveTreeMapHtml(html: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = mapsDir(env);
  if (insidePoBInstall(dir)) {
    throw new Error(`the map folder ${dir} lies in a Path of Building folder, where nothing is written; set POB_MCP_CONFIG_DIR to another folder`);
  }
  mkdirSync(dir, { recursive: true });
  const name = `passive-tree-${createHash('sha256').update(html, 'utf8').digest('hex').slice(0, 12)}.html`;
  const file = path.join(dir, name);
  if (!refreshExisting(file, html)) writeAtomically(file, html);
  pruneMaps(dir, name);
  return file;
}

/** True when the file already holds this map; its time is renewed, so pruning counts it as just saved. */
function refreshExisting(file: string, html: string): boolean {
  try {
    if (!lstatSync(file).isFile() || readFileSync(file, 'utf8') !== html) return false;
  } catch {
    return false;
  }
  try {
    const now = new Date();
    utimesSync(file, now, now);
  } catch {
    // Its age only decides when it is pruned.
  }
  return true;
}

/** Temp file in the same folder, then rename; 'wx' never writes through a link. */
function writeAtomically(file: string, html: string): void {
  const tmp = `${file}.${process.pid}-${++tmpCounter}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, html, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Deletes the oldest maps past the limit, never the one just saved. Best effort: a failure only leaves files behind. */
function pruneMaps(dir: string, keep: string): void {
  try {
    const others: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of readdirSync(dir)) {
      if (name === keep || !MAP_FILE_RE.test(name)) continue;
      try {
        const st = lstatSync(path.join(dir, name));
        if (st.isFile()) others.push({ name, mtimeMs: st.mtimeMs });
      } catch {
        // Deleted by another server meanwhile.
      }
    }
    others.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1));
    for (const { name } of others.slice(MAX_MAP_FILES - 1)) {
      try {
        unlinkSync(path.join(dir, name));
      } catch {
        // Open in another program, or already gone.
      }
    }
  } catch {
    // The map itself is saved.
  }
}
