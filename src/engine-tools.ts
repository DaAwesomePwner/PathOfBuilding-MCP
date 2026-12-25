import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PathPrompt } from './engine-manager.js';
import type { EngineRegistry } from './engine-registry.js';
import { Game, GAME_INFO } from './game.js';
import type { ToolRegistrar } from './tool-registry.js';

/**
 * Engine lifecycle tools — usable while an engine is unconfigured, stale, or
 * stopped: configure_pob_path, get_engine_info, reload_engine.
 */
export function registerEngineTools(tools: ToolRegistrar, engines: EngineRegistry): void {
  tools.plain<{ pobPath: string; luajitPath?: string; game?: Game }>(
    'configure_pob_path',
    {
      description:
        'Tell the server where Path of Building Community is installed, for Path of Exile 1 or for Path of Exile 2 ("Path of Building Community (PoE2)"), and start that game\'s engine. The path is remembered. ' +
        'Use it when a tool says Path of Building is not configured; ask the user for the folder first. A loaded build is carried over; undo history is cleared.',
      inputSchema: {
        pobPath: z
          .string()
          .min(1)
          .describe('Folder that contains Launch.lua (or a source clone), e.g. C:\\Users\\me\\AppData\\Roaming\\Path of Building Community. Environment variables (%VAR%, $VAR) are not expanded.'),
        luajitPath: z
          .string()
          .optional()
          .describe('Full path to the luajit program (file name starting with "luajit"), only needed when a tool says it was not found. THE SERVER RUNS THIS FILE: only pass a path the user gave you.'),
        game: z
          .enum(['poe1', 'poe2'])
          .optional()
          .describe('Default: detected from the folder.'),
      },
    },
    async ({ pobPath, luajitPath, game }) => engines.configure(pobPath, luajitPath, game),
  );

  tools.plain<{ game?: Game }>(
    'get_engine_info',
    {
      description:
        'Engine status (ready, unconfigured, stale, failed and so on), Path of Building version, paths, config file and loaded build. ' +
        'The top level is for `game`, `otherEngine` for the other game. Works without a configured engine and starts nothing.',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('Default: the active game.'),
      },
    },
    async ({ game }) => engines.info(game),
  );

  tools.plain<{ game?: Game }>(
    'reload_engine',
    {
      description:
        'Restart the engine on the Path of Building now on disk: after it updated itself, or when a tool says the install changed. ' +
        'The loaded build is kept, but undo history and stat snapshots are cleared, and reset_build then returns to the build as it is now.',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('Default: the active game.'),
      },
    },
    async ({ game }) => {
      const r = await engines.reload(game);
      return {
        status: 'reloaded',
        ...r,
        versionChange: `${r.oldVersion ?? 'unknown'} → ${r.newVersion ?? 'unknown'}`,
        undoHistoryCleared: true,
      };
    },
  );
}

/**
 * Elicitation-based prompt for one game's PoB folder, used the first time an
 * engine-backed tool runs for that game while it is unconfigured. Only used
 * when the client advertises form elicitation; otherwise (or if the user
 * declines) the tool returns the "ask the user, then call configure_pob_path"
 * error instead.
 */
export function createPathPrompt(server: McpServer, engines: EngineRegistry, game: Game): PathPrompt {
  const edition = GAME_INFO[game].edition;
  return async () => {
    if (!server.server.getClientCapabilities()?.elicitation?.form) return { configured: false };
    const result = await server.server.elicitInput(
      {
        mode: 'form',
        message:
          `The Path of Building MCP server could not find your ${edition} (${GAME_INFO[game].label}) install. ` +
          'Enter the full folder path that contains Launch.lua, for example ' +
          `C:\\Users\\<your name>\\AppData\\Roaming\\${edition} (type the real path: environment ` +
          'variables like %APPDATA% are not expanded, and network paths are not accepted).',
        requestedSchema: {
          type: 'object',
          properties: {
            pobPath: { type: 'string', title: 'Path of Building folder', minLength: 1 },
            luajitPath: {
              type: 'string',
              title: 'LuaJIT binary (optional)',
              description: 'Full path to luajit.exe / luajit — only needed if it is not on PATH. This program will be run.',
            },
          },
          required: ['pobPath'],
        },
      },
      { timeout: 10 * 60_000 },
    );
    if (result.action !== 'accept' || !result.content) {
      return { configured: false, message: `The user ${result.action === 'decline' ? 'declined' : 'cancelled'} the path prompt.` };
    }
    const pobPath = String(result.content.pobPath ?? '');
    const lj = result.content.luajitPath;
    try {
      await engines.get(game).configure(pobPath, typeof lj === 'string' && lj.trim() ? lj : undefined);
      return { configured: true };
    } catch (e) {
      return { configured: false, message: `The path the user entered was rejected: ${(e as Error).message}` };
    }
  };
}
