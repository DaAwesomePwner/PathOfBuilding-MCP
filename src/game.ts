/**
 * The game dimension: Path of Exile 1 (Path of Building Community) and Path
 * of Exile 2 (Path of Building Community (PoE2)). Every engine, saved path
 * and tool is tied to one game; this module holds what differs per game in
 * plain data, so the rest of the server never compares strings by hand.
 */

export type Game = 'poe1' | 'poe2';
/** Which games a tool supports (TOOL_GAMES). */
export type ToolGames = Game | 'both';

export const GAMES: readonly Game[] = ['poe1', 'poe2'];

export interface GameInfo {
  /** "Path of Exile 1" / "Path of Exile 2". */
  label: string;
  /** "PoE1" / "PoE2". */
  short: string;
  /** Path of Building edition name, as its installer names it. */
  edition: string;
  /** Root element of a build XML this game's PoB writes and accepts. */
  root: 'PathOfBuilding' | 'PathOfBuilding2';
  /** Environment variable holding this game's PoB install. */
  envVar: 'POB_PATH' | 'POB2_PATH';
}

export const GAME_INFO: Record<Game, GameInfo> = {
  poe1: {
    label: 'Path of Exile 1',
    short: 'PoE1',
    edition: 'Path of Building Community',
    root: 'PathOfBuilding',
    envVar: 'POB_PATH',
  },
  poe2: {
    label: 'Path of Exile 2',
    short: 'PoE2',
    edition: 'Path of Building Community (PoE2)',
    root: 'PathOfBuilding2',
    envVar: 'POB2_PATH',
  },
};

/** Description prefix of a tool by the games it supports. */
export const TOOL_GAME_TAGS: Record<ToolGames, string> = {
  both: '[PoE1+PoE2]',
  poe1: '[PoE1 only]',
  poe2: '[PoE2 only]',
};

export const otherGame = (game: Game): Game => (game === 'poe1' ? 'poe2' : 'poe1');

export function isGame(value: unknown): value is Game {
  return value === 'poe1' || value === 'poe2';
}

export function toolSupports(games: ToolGames, game: Game): boolean {
  return games === 'both' || games === game;
}

/**
 * Name of the document element of a build XML: skips a BOM, the XML
 * declaration, processing instructions, comments and a doctype. Null when
 * the text does not start with an element.
 */
export function rootElementName(xml: string): string | null {
  let rest = xml.replace(/^﻿/, '');
  for (;;) {
    rest = rest.replace(/^\s+/, '');
    if (rest.startsWith('<?')) {
      const end = rest.indexOf('?>');
      if (end < 0) return null;
      rest = rest.slice(end + 2);
    } else if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->');
      if (end < 0) return null;
      rest = rest.slice(end + 3);
    } else if (rest.startsWith('<!')) {
      const end = rest.indexOf('>');
      if (end < 0) return null;
      rest = rest.slice(end + 1);
    } else break;
  }
  const m = /^<([A-Za-z_][\w.-]*)/.exec(rest);
  return m ? m[1] : null;
}

/** The game whose Path of Building writes this build XML (by its root element), or null for neither. */
export function gameOfBuildXML(xml: string): Game | null {
  const root = rootElementName(xml);
  for (const game of GAMES) if (GAME_INFO[game].root === root) return game;
  return null;
}
