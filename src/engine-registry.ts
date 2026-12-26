import { configFilePath, loadLastGame, saveLastGame } from './config-store.js';
import { CrashLedger } from './crash-ledger.js';
import { EngineManager, EngineManagerOptions, PathPrompt } from './engine-manager.js';
import { Game, GAME_INFO, GAMES, otherGame } from './game.js';
import { isNetworkOrDevicePath, normalizeUserPath } from './path-utils.js';
import { inspectPoBInstall } from './pob-install.js';

/**
 * One EngineManager per game (each with its own gate, temporary-engine mutex
 * and readiness state) sharing one CrashLedger, plus the active game.
 *
 * Active game: the game of the last successful load_build / new_build /
 * reset_build, or of the last accepted call with an explicit `game` to a
 * tool that can change a build (the registrar sets it). A call without
 * `game` runs on the active game, else PoE1. It is also saved as `lastGame`,
 * which only decides whose engine the next server start warms up (init).
 */
export interface EngineRegistryOptions {
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Per-game manager options (tests inject bridge factories and probe tables). */
  managers?: Partial<Record<Game, Omit<EngineManagerOptions, 'game' | 'ledger'>>>;
}

/** A load_build / new_build / reset_build that failed. */
export interface FailedLoad {
  tool: string;
  message: string;
}

export class EngineRegistry {
  private readonly managers: Record<Game, EngineManager>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (line: string) => void;
  /** A failed lastGame save was logged (once per server). */
  private saveFailureLogged = false;
  private active: Game | null = null;
  private lastFailedLoad: FailedLoad | null = null;

  constructor(opts: EngineRegistryOptions = {}) {
    this.env = opts.env ?? process.env;
    this.log = opts.log ?? ((line) => process.stderr.write(`pob-mcp-server: ${line}\n`));
    const ledger = new CrashLedger();
    const make = (game: Game) =>
      new EngineManager({ env: this.env, log: opts.log, ...opts.managers?.[game], game, ledger });
    this.managers = { poe1: make('poe1'), poe2: make('poe2') };
    for (const game of GAMES) {
      const other = otherGame(game);
      this.managers[game].setUnconfiguredNote(() =>
        this.managers[other].isConfigured()
          ? `Path of Building for ${GAME_INFO[other].label} is configured: if the user means a ${GAME_INFO[other].short} build, ` +
            `pass game: '${other}'.`
          : undefined,
      );
    }
  }

  get(game: Game): EngineManager {
    return this.managers[game];
  }

  /**
   * After connect: resolve and pre-warm one engine, that of the game used last
   * (PoE1 when none is saved, or when PoE2's paths do not resolve). The other
   * game's resolves and boots on its first call.
   */
  init(): void {
    const warmPoE2 = loadLastGame(this.env) === 'poe2' && this.managers.poe2.isConfigured();
    this.managers[warmPoE2 ? 'poe2' : 'poe1'].init();
  }

  /** The game a call runs on: explicit `game` → the active game → PoE1. */
  resolveGame(explicit?: Game): Game {
    return explicit ?? this.active ?? 'poe1';
  }

  activeGame(): Game | null {
    return this.active;
  }

  /**
   * Never throws: a lastGame that cannot be saved only costs the next start its
   * warm engine. The config file is touched only when the game changes, and a
   * failed save is not tried again before that, so a slow or broken config
   * folder does not hold up every call.
   */
  setActive(game: Game): void {
    if (game === this.active) return;
    this.active = game;
    try {
      saveLastGame(game, this.env);
    } catch (e) {
      if (this.saveFailureLogged) return;
      this.saveFailureLogged = true;
      this.log(`could not save the game used last to ${configFilePath(this.env)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The last load_build / new_build / reset_build when it failed (null once one succeeds). */
  failedLoad(): FailedLoad | null {
    return this.lastFailedLoad;
  }

  setFailedLoad(failed: FailedLoad | null): void {
    this.lastFailedLoad = failed;
  }

  /** Each game's elicitation prompt (asked once per game, on that game's first call while unconfigured). */
  setPathPrompts(prompt: (game: Game) => PathPrompt): void {
    for (const game of GAMES) this.managers[game].setPathPrompt(prompt(game));
  }

  /**
   * The game of a user-supplied PoB folder, or null when it is not a PoB
   * folder (the manager's own validation then gives the error). A network or
   * device path is never touched: null, and the manager refuses it.
   */
  detectGame(raw: string): Game | null {
    if (isNetworkOrDevicePath(raw)) return null;
    const abs = normalizeUserPath(raw, this.env, { expandEnv: false });
    if (!abs || isNetworkOrDevicePath(abs)) return null;
    const r = inspectPoBInstall(abs, 'any');
    return r.ok ? r.info.game : null;
  }

  /** configure_pob_path: `game` defaults to the game of the folder (PoE1 when it is not a PoB folder). */
  async configure(pobPath: string, luajitPath?: string, game?: Game) {
    const target = game ?? this.detectGame(pobPath) ?? 'poe1';
    return { game: target, ...(await this.managers[target].configure(pobPath, luajitPath)) };
  }

  /** reload_engine: `game` defaults to the active game. */
  async reload(game?: Game) {
    const target = this.resolveGame(game);
    return { game: target, ...(await this.managers[target].reload()) };
  }

  /** get_engine_info: the requested (else active, else PoE1) game's engine, the other's under `otherEngine`. */
  async info(game?: Game): Promise<Record<string, unknown>> {
    const target = this.resolveGame(game);
    const [main, other] = await Promise.all([this.managers[target].info(), this.managers[otherGame(target)].info()]);
    return { activeGame: this.active, ...main, otherEngine: other };
  }

  async shutdown(): Promise<void> {
    await Promise.all(GAMES.map((g) => this.managers[g].shutdown()));
  }

  killProcess(): void {
    for (const g of GAMES) this.managers[g].killProcess();
  }
}
