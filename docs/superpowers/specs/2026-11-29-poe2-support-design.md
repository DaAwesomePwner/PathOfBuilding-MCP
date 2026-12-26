# Path of Exile 2 support

Date: 2026-11-29. Goal slug: `poe2-support`.

**Status: implemented** (phases 1-4) on the `t3/poe2-support-design` integration
branch, merge commits `83222e0d` (T1, TS game dimension), `fd50744a` (T2, Lua
core parity), `fb2417dd` / `1559b9bc` (T3a / T3b, routing test, gate-1
fallout), `0f913963` (T5, game-aware samples, PoE2 CI install), `2c083593`
(T4, passive-tree tools), `c7e31a85` (T5w, sample tools on both games),
`40e39fe1` (T6, items, slots, charms), `1fb47d9e` / `c8f20c0f` (T7 / T7c,
skills and gems, charm-limit refusals for search tools), `71d7cad2` (T8, item
data and trade), `8ac5a8a4` (T9, presets, diagnostics, get_stats, upgrades,
stat weights), then `ed76a108` (T10, `compare_builds` and `community_gap_report` on PoE2)
and `6fa8ad6c` (T11, documentation). Phase 5 (PoB-PoE2 1.0) is open: see
`docs/backlog.md`. Where the code and this text differ, the code and
`CLAUDE.md` describe what was built; the clarifications made while building
are folded in below (marked *Clarified*).

## Why and what

The server drives Path of Building Community (PoE1) headlessly. This goal adds
**Path of Exile 2** through "Path of Building Community (PoE2)"
(github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2), the PoE2 fork of
the same codebase, with the same tools wherever the mechanics overlap. Every
tool is tagged PoE1, PoE2 or both.

PoE2 **1.0** releases on **2026-12-11**: new classes (Duelist, Shadow) and
ascendancies, a passive tree overhaul (a new tree version, likely `1_0`), and
reworked gems and uniques. PoB-PoE2 has shipped support for past major patches
0 to 4 days after launch. This goal ships against PoB-PoE2 **v0.23.1** (latest
release, 2026-07-28; tree versions `0_1`..`0_5`). A follow-up phase runs once
PoB-PoE2 releases 1.0 support. Everything is written so a new PoB-PoE2 release
needs as little code change as possible (see "1.0 readiness").

### Decisions taken with the user (binding)

- **One server, both games, shared tools with a `game` argument.** One engine
  per game, each booted lazily. Shared tools take an optional `game`; without
  it the tool uses the **active game** (below). Every tool description starts
  with a tag: `[PoE1+PoE2]`, `[PoE1 only]` or `[PoE2 only]`. A game-only tool
  refuses the other game with a `UserError` naming the remedy. Rejected: a
  parallel `poe2_*` tool set (doubles the tool count) and one game per server
  process.
- **Workers:** Claude for every role.

## What the research found (PoB-PoE2 v0.22.0 / v0.23.1 against our bridge)

The bridge boots PoB-PoE2 unchanged, and on a blank build `getStats`,
`getValidSlots`, `listEquippedItems` and `getConfigMetadata` work. The
calculator (`CalcsTab:GetMiscCalculator`), socket groups (`socketGroupList` /
`gemList`), config sets (`input` / `placeholder`), `FindSkillGem`, the build
code encoding (url-safe base64 of zlib XML), `TradeQueryGenerator`
(`StartQuery` / `FinishQuery` / `WeightedRatioOutputs`) and the item class
(`Rarity:` text, `BuildRaw`, `Craft`) all exist. PoB-PoE2 uses the old
`new("X", ...)` constructor and no `+=` / `?.` syntax.

What breaks or differs (file:line refer to PoB-PoE2 0.22.0, `P2/`):

| Area | Difference | Effect today |
|---|---|---|
| Build XML | Root element `PathOfBuilding2` (`P2/Modules/Build.lua:2386`); PoB-PoE2 refuses `PathOfBuilding` and vice versa | `loadXML` requires `</PathOfBuilding>` and refuses every PoE2 build; `new_build` writes the PoE1 root |
| New build | `Spec` needs `classInternalId` / `ascendancyInternalId`, else `legacyClassIdMap` remaps the class on trees 0_1-0_3 (`P2/Classes/PassiveSpec.lua:19-23,161-168`) | wrong class on old trees |
| Tree | Weapon-set passives: per-node `allocMode` 0/1/2, `spec.allocMode`, `<WeaponSet1/2 nodes>` (`PassiveSpec.lua:42-63,137-146,228-279`); `ImportFromNodeList` takes a `weaponSets` argument and indexes it without a nil check (`:357`) | **every tree restore crashes** (rollback, undo, probe fallbacks, convert) |
| Tree | Attribute nodes: 293 `isAttribute` "+5 to any Attribute" nodes, choice in `spec.hashOverrides` via `SwitchAttributeNode` (`:2663-2673`), saved as `<Overrides><AttributeOverride>`; `AllocNode` gives new ones `spec.attributeIndex or 1` (Str) | restores and fingerprints ignore the choice; the calculator values an unallocated attribute node at 0 while allocating gives +5 Str |
| Tree | No masteries in 0_5 (`tree.masteryEffects = {}`), no bloodlines, no tattoos; free ascendancy nodes (`PassiveSpec.lua:995`); item-granted passives (`isGrantedPassive`) skipped by PoB's save; a jewel socket inside a notable (Lich 17788); point budget 99 + 24 quest points + extra, weapon sets 24 each (`Build.lua:80-98,1007-1029`) | our points summary uses the PoE1 formula (122); granted passives would be restored as normal nodes |
| Tree | Startup prints 14 "missing node" lines (placeholder class starts) | harmless; filter |
| Skills | `SkillsTab:UpdateSocketGroups` does not exist; gems carry table fields `statSet`, `statSetCalcs`, `skillMinionSkillStatSetIndexLookup(Calcs)` that the calcs read (`P2/Classes/SkillsTab.lua:354-389,489-540`, `CalcSetup.lua:1886`); supports have `naturalMaxLevel = 1`, tiers (I/II/III), families (one per family) | `createSocketGroup` and probe gem variants crash; skills restore drops stat sets (numbers and export change); new gems default to level 20, clamped to 1 silently |
| Stats | `Spirit`, `SpiritUnreserved`, `DeflectChance`, ... exist | not in our stat keys |
| Items | Slots: Weapon 1/2 (+ Swap), Helmet, Body Armour, Gloves, Boots, Amulet, Ring 1-3, Belt, **Charm 1-3**, **Flask 1-2** (Life / Mana only), Arm 1/2, Leg 1/2 (Transcendent limbs); gear jewel sockets `"<slot> Jewel Socket N"` (`jewelSocketList`, `item.jewelSocketCount`) instead of abyssal sockets; rune sockets (`Sockets: S S`, `Rune:` lines); charms counted only while active, capped by the belt's `CharmLimit` | gear jewel sockets are all listed (abyssal code finds no `abyssalSocketList`); charm slots have no active-state support |
| Item data | No influences, bench crafts (`masterMods`), crucible, Foulborn, `CanHaveMod` (crafting uses `item:GetModSpawnWeight(mod, tags) > 0`); `data.itemMods` keys `Item`, `Flask`, `Charm`, `IncursionLimb`, `Jewel`, `Corruption`, `Runes`, `Exclusive`, `Desecrated` | `build_item` / `list_item_mods` assume PoE1 data |
| Trade | `trade2/search/poe2/<league>`; `ProcessMod(mod, mask, override)`; options `includeCorrupted`, `includeMirrored`, `includeRunes`, `jewelType` Base/Radius, `sockets` (rune sockets), `maxLevel`, `maxPrice`, `requiredMods`; no influences / links / scourge / eldritch / talisman / pseudo map; categories add Focus, Talisman, Quarterstaff, Crossbow, Spear, Flail, RadiusJewel, Charm; specials Megalomaniac (`AllocatesXEnchant`), Heart of the Well, Against the Darkness; upstream bugs: Flask 1/2 map to "Life Flask"/"Mana Flask" (mod data keyed `LifeFlask`/`ManaFlask`), Charm slots have no category, Flail / Buckler categories wrong (`P2/Classes/TradeHelpers.lua:256-301`) | PoE1 trade code paths would build wrong queries |
| PoB bugs | Save drops weapon set 2 nodes when set 1 is empty (`#weaponSets > 0`, `PassiveSpec.lua:272`); `EncodeURL` drops weapon sets and attribute choices | export round trip and crash-recovery XML must be checked against it |
| Install | `%APPDATA%\Path of Building Community (PoE2)`, `Path of Building-PoE2.exe`, manifest URLs on `PathOfBuilding-PoE2`; user folder `Path of Building (PoE2)` | `inspectPoBInstall` refuses it today (`detectPoE2Marker`) |

## Design

### Game dimension (TypeScript)

- `type Game = 'poe1' | 'poe2'` in a new `src/game.ts`, with the display
  names, tags and the root element per game (`PathOfBuilding` /
  `PathOfBuilding2`).
- **Discovery per game.** `inspectPoBInstall(dir)` reports `game` (from
  `detectPoE2Marker`). `resolvePoB(game)`: env var (`POB_PATH` for PoE1,
  `POB2_PATH` for PoE2) → saved config for that game → probe table for that
  game. PoE2 probes: `%APPDATA%\Path of Building Community (PoE2)`, the
  installer's uninstall key for the PoE2 edition (`InstallLocation`), the
  portable / `%LOCALAPPDATA%\Programs` equivalents, and the macOS / Linux
  equivalents of the PoE1 list. A path whose install is the other game is
  refused with a message naming the right env var / `game`. `LUAJIT_PATH` and
  the LuaJIT probes are shared. As `POB_PATH` does today, a set but invalid
  `POB2_PATH` skips PoE2 auto-detect (tests that need "PoE2 unconfigured" set
  it to a missing folder). The uninstall key name of the PoE2 edition is taken
  from PoB-PoE2's installer sources when they name it, else
  `Path of Building Community (PoE2)`.
- **Saved config v2:** `{ version: 2, pobPath?, luajitPath?, pobVersion?,
  savedAt?, games: { poe1?: { pobPath, luajitPath?, pobVersion, savedAt },
  poe2?: {...} } }`. Each game keeps its own `luajitPath` (configuring one
  game never changes the other's); the top-level fields mirror `games.poe1` so
  an older server still reads its PoE1 entry. A v1 file (top-level fields only)
  is read as `poe1` and rewritten as v2 only on the next save. Every save is a
  read-merge-write of the file under one in-process mutex (configuring PoE2
  keeps the PoE1 entry, and vice versa). Each saved `luajitPath` is re-checked
  at startup as today.
- **One `EngineManager` per game** in an `EngineRegistry` (`Map<Game,
  EngineManager>`), each with its own gate, temporary-engine mutex and
  readiness state; the `CrashLedger` stays one instance (its keys already
  differ per install). Only one manager pre-warms in the background after
  connect: PoE2's when PoE2 was used last and its paths resolve, else PoE1's
  (since 2026-12-26; before that always PoE1's); the other game's engine boots on the first call that
  resolves to it, so PoE1 behaviour, LuaJIT process counts and the unconfigured flow
  are unchanged for users and tests who never use PoE2. Elicitation of a
  missing path happens once per game, on the first call for that game. The
  invariant becomes "one persistent engine per game"; temporary engines are
  one at a time per game (up to two persistent plus two temporary LuaJIT
  processes); `CLAUDE.md` and the decision log are reworded in phase 4.
- **Bridge handshake:** the ready line is `{"ok":true,"ready":true,"game":
  "poe1"|"poe2"}` (detected from PoB itself, below); a ready line without
  `game` (an older bridge) means `poe1`. Before spawning, the manager already
  checks the install's game (`inspectPoBInstall`), so a mismatch on the ready
  line means the TypeScript and Lua detection disagree: `LuaBridge` treats it
  as a failed startup (the process is killed and it is a strike, as every
  failed startup is), so it can never loop without tripping the breaker.
- **Tool tags.** `TOOL_GAMES: Record<string, 'poe1' | 'poe2' | 'both'>` next
  to `TOOL_ANNOTATIONS` in `src/tool-registry.ts`; `test:server` checks every
  tool has one. The registrar prefixes the description with the tag and, for
  engine tools, adds an optional `game: 'poe1' | 'poe2'` argument to the
  schema (described once: "Which game's engine; default: the active game").
  The registrar strips `game` from the arguments before calling the handler.
- **Active game.** Explicit `game` → the active game → `poe1`. The game of a
  call is resolved **once, at call entry**, before the call waits for any gate
  or lock, and never changes during the call. The active game is set by a
  successful `load_build` / `new_build` / `reset_build`, and, **at call entry**
  (as soon as the call is accepted, whatever its outcome: success,
  `unchanged`, a user error, or a failure after the change was applied and
  journaled), by any call to a tool that can change a build (every tool
  without `readOnlyHint`, e.g. `allocate_nodes`, `apply_changes`,
  `undo_last_change`) that was given an explicit `game`; an explicit `game` on
  a read-only call does not change it. *Clarified:* "accepted" means the call
  passed its schema, its routing (`load_build`'s download and root check,
  `add_sample_builds`' game decision) and the game-only tag check
  (`gameRefusal`); the tools it applies to are an explicit list,
  `BUILD_CHANGING_TOOLS` in `src/tool-registry.ts` (every tool without
  `readOnlyHint` is in it or in `NOT_BUILD_CHANGING`; `test:server` checks).
  `load_build`, `new_build` and `reset_build` are in that list, so an explicit
  `game` on them follows the same at-entry rule: it becomes the active game
  even when the load then fails, besides their own set-on-success rule. So after
  `allocate_nodes({game:'poe1'})`, a bare `undo_last_change()` undoes the
  PoE1 change. Replies of `load_build`, `new_build`, `reset_build`,
  `undo_last_change`, `export_build` and every build-changing tool carry
  `game`. When the resolved game's engine is unconfigured and the other
  game's is configured, the not-configured error also names the other game
  (e.g. "pass game: 'poe2'"). A game-only tool whose resolved
  game it does not support returns a `UserError` ("`<tool>` is PoE1 only; the
  active build is PoE2 — pass game: 'poe1' to use the PoE1 engine's build").
  Plain tools: `configure_pob_path` (`game` optional, default: detected from
  the folder), `get_engine_info` (both engines plus `activeGame`),
  `reload_engine` (`game`, default the active game), `list_scenarios`
  (per game).
- **`load_build` infers the game** from the decoded XML's root element, matched
  by exact element name (`<PathOfBuilding2` must not count as
  `<PathOfBuilding`; today's checks are prefix matches) (after
  `resolveBuildSource`, before the lock), refuses a `game` argument that
  disagrees, loads into that game's engine and returns `game`. Build-source
  validation accepts either root (`src/validation.ts`, `src/build-source.ts`).
  Accepted link hosts stay pastebin.com and pobb.in (pobb.in serves both
  games); poe.ninja stays refused (decision log). maxroll / poe2db are not
  added in this goal.
- **Cross-game refusals:** `compare_builds` (side B, and the `against` build,
  must be the loaded build's game), samples (below).
- **Samples:** sample file v2 adds `game`; a v1 file is `poe1`. A sample's game
  is its first build's game (or an explicit `game` on `add_sample_builds`);
  builds of another game are listed under `failed`. `community_gap_report`
  refuses a sample whose game is not the loaded build's. `list_samples` shows
  `game`.
- **Game-specific presets:** `toggle_buffs` buff keys, `SCENARIO_PRESETS` and
  `diagnose_build` checks get a PoE2 table built from PoE2 config keys and
  outputs (e.g. resistance penalty, Spirit unreserved, deflection); keys that
  PoB-PoE2's config lacks are refused, as today.

### Game detection and PoE2 code (Lua)

- `bridge.lua` detects the game once at boot from PoB itself: the root element
  of PoB's own save of the build it has open after boot (`PathOfBuilding2` on
  PoB-PoE2, from `Modules/Build.lua`'s save), never the folder name or the
  version number (PoE2's `GameVersions` will change at 1.0), and exposes `GAME` (`"poe1"` / `"poe2"`) to
  `probe.lua`. It is reported in the ready line.
- **PoE1 behaviour stays byte-identical.** PoE2-only code lives in new files
  under `lua/poe2/` where practical (loaded only when `GAME == "poe2"`,
  receiving a context table of the bridge's helpers and able to replace
  dispatch entries or helper fields for PoE2). Shared code branches on `GAME`
  or, better, on a feature check of PoB (`type(tab.UpdateSocketGroups) ==
  "function"`, `ImportFromNodeList` arity, `spec.hashOverrides`), never on a
  PoB version number.
- **Roots:** `loadXML` accepts the running game's root (exact element name)
  and refuses the other game's with a `UserError` ("this is a Path of Exile 2
  build; load it with game: 'poe2'"). **Contract between TS and Lua:** the
  internal new-build request stays exactly what `newBuildRequestXML` writes
  today (`<PathOfBuilding><MCPNewBuild …/></PathOfBuilding>`) on both games;
  the bridge recognises it before the root check on either game, and the blank
  build it then writes and loads uses the running game's root, with
  `classInternalId` / `ascendancyInternalId` on PoE2.
- **Weapon set 2 on export:** PoB-PoE2's save writes `<WeaponSetN>` only while
  `#weaponSets > 0` (`PassiveSpec.lua:271`), so a tree with weapon-set-2 nodes
  but none in set 1 loses them on save, and they come back as main-tree nodes.
  The bridge's `exportXML` (used by `export_build`, engine-swap carry and the
  compare / sample snapshots) adds the missing `WeaponSetN` elements to each
  spec from the spec state, taking the node ids from `allocNodes` and each
  node's `allocMode` exactly as PoB's own `Save` does; PoB files are never
  patched. A round-trip test
  covers it.
- **Tree state** carries per-node `allocMode` (weapon set), `hashOverrides`
  (attribute choices) and excludes item-granted passives; capture, restore,
  `treeStateDifferences`, the probe fingerprint, undo and crash replay are
  exact for them (the same rules as today: an inexact restore is an internal
  error naming `reset_build`).
- **Skills state** deep-copies the PoE2 gem table fields (`statSet`,
  `statSetCalcs`, `skillMinionSkillStatSetIndexLookup(Calcs)`); new gems get
  PoE2 defaults (level `naturalMaxLevel` unless given, `corrupted = false`,
  `corruptLevel = 0`, stat sets index 1); `UpdateSocketGroups` is called only
  where it exists.

### PoE2 features

- **Weapon-set passives:** `allocate_nodes`, `evaluate_changes` /
  `apply_changes` variants and the tree searches take `weaponSet: 1 | 2`
  (`[PoE2 only]`; omitted = the main tree), set as PoB's `spec.allocMode`
  around `AllocNode` and journaled. `get_passive_tree` reports the weapon-set
  budgets and each allocated node's set.
- **Attribute choices:** allocating an attribute node takes `attribute:
  'str' | 'dex' | 'int'` (default: PoB's, Strength); new PoE2-only tool
  `set_attribute_nodes` switches allocated ones ({node, attribute}[]), one
  undo entry, journaled. Probe variants value an unallocated attribute node
  with the chosen stat (a copy of the node, as mastery effects are done on
  PoE1), so what-ifs match commits.
- **PoE1-only arguments on PoE2** (`masteries`, `includeMasteries`,
  `secondaryAscendancy`, influences, `links`, scourge / eldritch / talisman
  options, `flaskType` hybrid / utility, Viscera, grafts, tinctures, Watcher's
  Eye / Pearl specials, bench crafts) are a `UserError` saying they are PoE1
  only; each such argument's description says `[PoE1 only]`, and PoE2-only
  arguments say `[PoE2 only]`.
- **Charms:** `Charm 1-3` carry the same active state as flasks;
  `set_flask_active` and probe `flasks` variants accept charm slots on PoE2
  (`CharmLimit` cap reported). Flask slots are Life (`Flask 1`) and Mana
  (`Flask 2`).
- **Gear jewel sockets** (`"<slot> Jewel Socket N"`) are listed while the
  parent's item has N sockets, as abyssal sockets are on PoE1; rune / soul core
  sockets show in item text and listings.
- **Skills:** supports list tier, family and PoB's support check; a support
  whose family is already in the group is marked; `find_optimal_links` /
  `compare_supports` respect the group's support capacity where PoB models it;
  `set_main_skill` takes `statSet` (`[PoE2 only]`).
- **Items and trade:** item-data tools use PoB-PoE2's bases, uniques,
  `GetModSpawnWeight` and rune data; trade searches use `trade2/search/poe2`,
  PoE2's options and categories, work around or refuse the upstream category
  bugs (never patch PoB files), and PoE2's specials replace PoE1's.

### Target tool tags (end of goal)

*Final (63 tools, `TOOL_GAMES`):* `set_attribute_nodes` is `[PoE2 only]`;
every other tool is `[PoE1+PoE2]` (`compare_builds` and
`community_gap_report` promoted by T10); no tool is `[PoE1 only]`.

- `[PoE2 only]`: `set_attribute_nodes`.
- `[PoE1 only]`: none at tool level today; PoE1-only behaviour is argument
  level. A tool stays `poe1` until its PoE2 path is implemented and tested.
- `[PoE1+PoE2]`: every other tool, once its phase lands. Interim: the tags are
  promoted per phase; a tool whose PoE2 path is not done yet stays `poe1`.
  End of phase 1: the plain tools (`configure_pob_path`, `get_engine_info`,
  `reload_engine`, `list_scenarios`) and `load_build`, `reset_build`,
  `new_build`, `export_build`, `get_stats`, `undo_last_change` are `both`.
  Before T2 merges, T1 tests PoE2 routing with `get_stats` on PoB-PoE2's blank
  boot build; full PoE2 loads are tested once both have merged.

### 1.0 readiness

- Nothing hard-codes PoE2 class, ascendancy, slot, gem or tree-version lists:
  they are read from PoB's data at run time (tool descriptions do not
  enumerate classes).
- PoB API differences are feature-detected; a missing API is a `UserError`
  naming the PoB-PoE2 version, never a crash.
- Follow-up phase after PoB-PoE2 releases 1.0 support: bump the CI pin, add a
  `1_0`-tree fixture and a Duelist / Shadow `new_build` check, fix fallout.

### Non-negotiables carried over

All invariants in `CLAUDE.md` apply per game: never write to either PoB
install, never auto-restart on a PoB update, serial execution per engine, the
three-strike breaker per install, exact restores, crash replay, undo, and
poe.ninja is never contacted. PoE1 behaviour, outputs and tests are unchanged.

### Tests and CI

- `POB2_PATH` (flattened install) and `POB2_SOURCE_PATH` (git clone);
  `setupTestEnv('poe2')` skips without them (fails with `REQUIRE_POB=1`).
  Local: `POB2_PATH=C:\Users\dap\.cache\pob-mcp\poe2-v0.23.1`,
  `POB2_SOURCE_PATH=C:\Users\dap\Documents\GitHub\PathOfBuilding-PoE2`
  (v0.23.1). PoE2 fixtures under `test/fixtures/poe2/`, made with PoB-PoE2.
- New `test:poe2-*` scripts (`tsx test/poe2-<area>-test.ts`), picked up by
  `test:all`.
- CI: `POB2_TAG: v0.23.1`, a clone of PathOfBuilding-PoE2 flattened like the
  PoE1 one, both env vars set in the existing job.

## Phases

1. **Foundation** (parallel): T1 TypeScript game seam (discovery, config v2,
   engine registry, tags, `game` argument, active game, load_build inference,
   validation roots); T2 Lua core parity (game detection, `lua/poe2/` overlay
   seam, roots, new_build, tree state with weapon sets / attribute choices /
   granted passives, skills state and gem defaults, `UpdateSocketGroups`, stat
   keys, points summary, gear jewel socket listing, startup log filter, PoE2
   fixture and core test).
2. **PoE2 mechanics:** tree features (weapon sets, attribute choices, probe
   parity, PoE1-only argument refusals); items / charms / slots; skills /
   gems. Tools promoted to `both` as they pass.
3. **PoE2 data tools:** item data, trade search, `suggest_upgrades` /
   `stat_weights`, presets / diagnostics, compare_builds and samples / gap
   report per game.
4. **CI and docs:** CI job, README / CLAUDE.md / GETTING_STARTED /
   TROUBLESHOOTING, final tag table, decision log.
5. **After PoB-PoE2 1.0** (follow-up): pin bump, 1.0 tree and classes.
