# Troubleshooting

## "Path of Building is not configured yet" (PoB not found)

The server could not find your Path of Building install (this message is the PoE1 engine's; for Path of Exile 2 see the next section). It **keeps running** anyway: `configure_pob_path`, `get_engine_info`, `reload_engine`, `list_scenarios`, `list_samples` and `remove_sample_builds` work without an engine, and every other tool returns this error. The message lists every location that was probed (env var, saved config, `%APPDATA%`, the installer's registry key, …).

**Fix (no restart needed):** tell the assistant where PoB is installed. It calls `configure_pob_path({ pobPath })`, which validates the folder, starts the engine, reports the PoB version and saves the path to the config file:

- Windows: `%APPDATA%\pob-mcp-server\config.json`
- macOS: `~/Library/Application Support/pob-mcp-server/config.json`
- Linux: `$XDG_CONFIG_HOME/pob-mcp-server/config.json` (default `~/.config/pob-mcp-server/`)

If your MCP client supports elicitation, the server asks you for the folder the first time a tool needs it.

**Alternative:** set `POB_PATH` in the server's `env` block of your MCP client config. `POB_PATH` takes precedence over the saved config, so remove a wrong `POB_PATH` before relying on `configure_pob_path`.

A valid folder contains `Launch.lua` and `Modules/Build.lua` at its root (installed layout) or under `src/` (source clone):

```bash
# Windows (installed layout)
dir "%APPDATA%\Path of Building Community\Modules\Build.lua"
# source clone
ls "$POB_PATH/src/Modules/Build.lua"
```

If neither exists, your install is incomplete. Re-run the Path of Building Community installer, or clone <https://github.com/PathOfBuildingCommunity/PathOfBuilding>.

A source clone is run read-only (the server switches PoB's dev-mode autosave off). The default branch can use Lua syntax only PoB's patched LuaJIT parses (e.g. `count += 1`); the bridge rewrites it on load (`lua/compound-assign.lua`), but a release tag (`git clone --branch v2.69.0 --depth 1 <repo>`) is the safest choice. To check a clone, run `POB_SOURCE_PATH=<clone> npm run test:source-clone`.

## "Path of Building for Path of Exile 2 is not configured yet, so this tool cannot run on the PoE2 engine"

The call ran on the PoE2 engine (it was given `game: 'poe2'`, or the active game is PoE2) and the server found no Path of Building Community (PoE2) install. Each game is configured on its own; the PoE1 engine is not affected. The message lists what was probed (`POB2_PATH`, the saved config's PoE2 entry, `%APPDATA%\Path of Building Community (PoE2)`, its uninstall registry key, `%LOCALAPPDATA%\Programs\...`, or the macOS / Linux equivalents).

**Fix:** tell the assistant where PoB-PoE2 is installed; it calls `configure_pob_path({ pobPath, game: 'poe2' })` (`game` can be left out: it is taken from the folder), which saves it as the PoE2 entry of `config.json` and keeps the PoE1 entry. Or set `POB2_PATH` in the server's `env` block. A set but invalid `POB2_PATH` skips PoE2 auto-detect, as `POB_PATH` does for PoE1. LuaJIT is shared: the same `LUAJIT_PATH`, or each game's saved `luajitPath`.

If you meant a PoE1 build, the message says so when PoE1 is configured (*"if the user means a PoE1 build, pass game: 'poe1'"*): the call ran on PoE2 because of an earlier PoE2 load or an explicit `game`. Pass `game: 'poe1'`, or load the PoE1 build again.

## "… is Path of Building for Path of Exile 2 (…), not Path of Exile 1" (or the reverse)

The folder is the other game's edition. The PoE2 edition installs to a sibling folder, `Path of Building Community (PoE2)`, and is detected from its contents (its `manifest.xml` updates from the `PathOfBuilding-PoE2` repository, it ships `Path of Building-PoE2.exe`, and `GameVersions.lua` targets `0_x` trees). An install is only ever used for its own game.

**Fix:** set the env var of that folder's game (`POB2_PATH` for the PoE2 edition, `POB_PATH` for Path of Building Community), or call `configure_pob_path` with the matching `game` (or without `game`: it is taken from the folder). While `POB_PATH` points at the PoE2 edition (or `POB2_PATH` at the PoE1 one), that game's auto-detect is skipped and the error repeats on every server start until the variable is fixed or removed.

## "This is a Path of Exile 2 build … but game: 'poe1' was passed" / "… load it with game: 'poe2'" / "compare_builds compares builds of the same game"

A build's game is its XML root element: `<PathOfBuilding>` is Path of Exile 1, `<PathOfBuilding2>` is Path of Exile 2 (build codes and pobb.in / pastebin links are decoded first).

- `load_build` picks the engine from the build; a `game` argument that disagrees is refused. Leave `game` out.
- *"This is a Path of Exile 2 build (root element <PathOfBuilding2>); load it with game: 'poe2'"* comes from the engine itself, for an XML that reached the other game's engine; leave `game` out of `load_build`.
- `compare_builds` compares builds of the loaded build's game only (`source` and `against`). Load a build of the other game first, or pass `game` to compare against that game's loaded build.
- Community samples hold builds of one game: a build of the other game is listed under `failed` by `add_sample_builds`, an explicit `game` that does not match an existing sample is refused (use another sample name), and `community_gap_report` refuses a sample of the other game. `list_samples` shows each sample's `game`.

## "`<tool>` is PoE2 only; the active build is PoE1" / "… is PoE1 only (Path of Exile 2 has none); leave it out" / "… is PoE2 only …"

Every tool description starts with `[PoE1+PoE2]`, `[PoE1 only]` or `[PoE2 only]`, and arguments of one game only say so in theirs. A call runs on one game: its `game` argument, else the active game (the game of the last successful `load_build` / `new_build` / `reset_build`, or of the last build-changing call given an explicit `game`), else PoE1.

- A tool the call's game does not support (`set_attribute_nodes` on PoE1) is refused with the `game` to pass.
- PoE1-only arguments on PoE2: `masteries`, `includeMasteries`, `secondaryAscendancy` (PoE2 has no bloodlines), `includeAwakened: true`, item `influences`, `includeCrafted` / `crafted` (PoB-PoE2 has no crafting bench), and in trade searches `influences`, `links`, `includeScourge: true`, `includeTalisman: true`, `includeEldritch` "keep…", `flaskType` (on PoE2 the slot decides: `Flask 1` holds life flasks, `Flask 2` mana flasks), `jewelType: "abyss"`, realms other than `pc`, PoE1-only currencies and the uniques Watcher's Eye and Pearl of Tsoatha.
- PoE2-only arguments on PoE1: `weaponSet`, `attribute` / `attributes`, `statSet`, `build_item` `sockets` / `runes`, `includeRunes`, `jewelType: "radius"`, PoE2-only currencies and the uniques Heart of the Well and Against the Darkness.

**Fix:** pass `game` for the build you mean, or drop the argument. Each game keeps its own loaded build and undo history, so `game: 'poe1'` on a read reaches the PoE1 build without changing the active game.

## "… charms are active but the build has N charm slot(s) …" (Path of Exile 2)

Path of Building Community (PoE2) counts at most as many active charms as the build has charm slots (the belt's Charm Slots and other charm slot modifiers), the first ones by slot, and leaves the others out without saying so. So the server refuses such results:

- *"After this change N charms are active but the build has M charm slots … so the result would leave active charms out"*: a what-if (`evaluate_changes`, `compare_items`, a charm slot turned on with `flasks` or `activate`, a belt with fewer charm slots) would end over the limit. Turn a charm off in the same variant (`flasks: [{ slot, active: false }]`), or first with `set_flask_active`, or try a belt with more charm slots.
- *"`<tool>` cannot run on this build: N charms are active … so what-ifs on this build would leave active charms out"*: the build itself is over the limit, so tools that run many what-ifs and cannot change charms (`simulate_passive_change`, `find_best_next_nodes`, `find_worst_allocated_nodes`, `plan_passive_points`, `plan_respec`, `evaluate_keystone`, `compare_supports`, `find_optimal_links`, `suggest_upgrades`, trade searches) are refused up front. Turn a charm off with `set_flask_active` or equip a belt with more charm slots.
- Committed changes are not refused: `swap_item`, `unequip_item`, `set_flask_active`, `apply_changes`, `set_config` and the tree edits keep the change and add a `note`.
- *"Path of Building emptied Charm N (…): the build now has M charm slot(s)"*: from 0.27, Path of Building itself empties charm slots when the charm limit drops (e.g. a belt with fewer charm slots). `undo_last_change` puts them back.
- A trade search that would evaluate an inactive charm slot active past the limit is refused the same way.

## Resistances or Spirit dropped after updating Path of Building (Path of Exile 2)

Path of Building Community (PoE2) 0.27 moved campaign rewards from its config options to free passive tree nodes. None is allocated until you do it, also in builds saved by an older version, so such a build loses for example +10% to each elemental resistance and 100 Spirit.

**Fix:** `set_config({ enableFixedCampaignRewards: true })` turns on every fixed reward you earned in one undoable step. `get_config({ detail: "campaign" })` lists the choice rewards by `node`: allocate one with `allocate_nodes({ nodes: [<node>], attributes: [{ node: <node>, attribute: "<option>" }] })`. The `0_5` tree and older have no reward nodes: run `convert_tree_to_latest` first.

## Path of Exile 2 trade searches: "… fail with the default weights" / Belt notes

- Flask and charm searches: their mods move few or none of the stats Path of Building weighs (from 0.27 a charm's Guard counts), so with the default `statWeights` every weight can be 0 and the search fails. Pass `weightAdjustments` with the trade ids you want (from `search_trade_mods`). `suggest_upgrades` gives flask and charm slots a `modsError` for the same reason.
- A charm search needs a charm in the slot: PoB-PoE2's trade data has no charm category, so the search weighs PoB's charm mods and is filtered by the charm's base type (`baseType`).
- Belt searches keep the committed belt's charm slots on every tested item and do not weigh Charm Slot mods (a `note` says so); to require charm slots, add the "Charm Slot" stat to `requiredMods`.
- PoB-PoE2 maps some slots to categories its own mod data does not use (life / mana flasks, flails, bucklers); the server corrects them for the call without changing PoB's files. The buckler category (`armour.buckler`) has not been checked against the live trade site.
- There are no pseudo totals on PoE2: single resistances and attributes are weighed on their own ids. A search has at most 35 filters (PoB-PoE2's own limit; PoE1: 36), which caps how many `weightAdjustments` fit.

## "The Lua bridge reports Path of Exile N but this engine is for Path of Exile M"

The install check before the engine started (the folder's markers) and the bridge's own detection (the root element of PoB's own save) disagree; with a clean install of either edition this does not happen. The engine is killed and it counts as a failed start (one of the three strikes). Check that the folder is a clean install of one edition (re-run its installer), then call `configure_pob_path` again.

## LuaJIT not found

PoB Community embeds `lua51.dll` for its own GUI. The Windows installer does **not** include a standalone `luajit.exe`, so install LuaJIT separately:

- Windows (scoop): `scoop install luajit`
- Windows (winget): `winget install DEVCOM.LuaJIT`
- macOS (brew): `brew install luajit`
- Linux (apt): `sudo apt-get install luajit`

Then pass `luajitPath` to `configure_pob_path`, or set `LUAJIT_PATH`. **The server executes this file.** As a `configure_pob_path` argument it must be the full path of an existing file named like `luajit` (`luajit.exe` on Windows; `.bat`/`.cmd`/`.sh` scripts are refused), and environment variables in it are not expanded. Network/device paths (`\\host\share`, `//host/share`, `\\?\…`, `\\.\…`) are refused for both `pobPath` and `luajitPath` — use `POB_PATH` / `LUAJIT_PATH` in the server's environment for those. A saved `luajitPath` that no longer passes these checks is ignored at startup (with a stderr warning) and LuaJIT is auto-detected instead. `LUAJIT_PATH` may also be a folder containing `luajit[.exe]` or `bin/luajit[.exe]`. Auto-detect also checks `%LOCALAPPDATA%\Programs\LuaJIT\bin`, scoop shims and apps, Homebrew, `/usr/local/bin`, `/usr/bin` and `PATH`.

## "Path of Building was updated on disk from X to Y"

PoB updated itself (typically for a new league) while the server was running. The engine still has the old code and data in memory, so the server refuses to compute with it. Call `reload_engine`: it waits for running tool calls to finish (new calls queue behind it), exports the current build, restarts LuaJIT against the updated install, reloads the build and reports the old → new version. If exporting fails (e.g. the old engine is wedged) the engine is still restarted and the result says plainly that the build was **not** carried over (`buildExportError`). If the new PoB can't load the build, the result carries it as a PoB import code in `buildCode` — pass that to `load_build` or import it in PoB. Undo history and stat snapshots are cleared, and `reset_build` then returns to the reloaded state. `get_engine_info` shows `installChangedSinceStart` and both versions.

## "Path of Building … is in the middle of applying an update"

PoB's updater replaces files in place. While `Update/manifest.xml` (or `Update/opFileRuntime.txt`) exists without `Update/opFile.txt`, files are being swapped and loading the install is unsafe. Wait for the update to finish; if it was interrupted, open Path of Building once so it completes. Then call `reload_engine`. A *downloaded but not yet applied* update (`Update/opFile.txt` present) is harmless: the install stays on the old version until PoB applies it.

## Lua engine fails to start

**Symptoms:** tools return `The Path of Building engine failed to start` with `Lua bridge exited during init` in the error text.

**Causes & fixes:**
- The wrong `luajit` (e.g. a PUC Lua 5.3/5.4 binary). Point `luajitPath` / `LUAJIT_PATH` at a LuaJIT binary.
- Wrong PoB folder: see the sections above, then `configure_pob_path`.
- `'=' expected near '+'` (or near another operator), or `unexpected symbol near '?'`, while loading a PoB module such as `Modules/Main.lua` or `Classes/CompareBuySimilar.lua`: PoB 2.68 uses compound assignment (`count += 1`) and PoB 2.69 safe navigation (`name?.:lower()`), which only PoB's own (newer) LuaJIT parses. Update pob-mcp-server; current versions translate it for stock LuaJIT. If a current server still shows a syntax error in a PoB file, that PoB release uses other syntax the server does not translate yet: report it.
- Corrupted PoB install. Re-run the PoB Community installer, or if you're using a source clone, run `git clean -xdf` inside it.

## "Lua engine has crashed N times — refusing to restart"

**Cause:** The luajit child process failed three times for the same PoB/LuaJIT path pair: it exited unexpectedly, a command timed out (the process is killed), or a startup failed or hung. This circuit breaker stops rapid restart loops. Successful commands in between do not reset the count. The count is kept per path pair across engine swaps: `reload_engine` and `configure_pob_path` with the same paths are refused too, and a failed `configure_pob_path` to other paths does not reset it. `get_engine_info` shows `crashCount` and `circuitOpen`.

**Fix:** Restart the MCP server process, or update Path of Building and then call `reload_engine` (a new `manifest.xml` version/mtime on disk starts a fresh count for that path pair). Calling `configure_pob_path` with the same paths does not clear it; a genuinely different PoB/LuaJIT path pair has its own count. If it recurs immediately, capture stderr (it is forwarded to the parent stderr by default) and inspect the failure. It is usually a malformed build XML or a missing data file in the loaded build.

## `suggest_upgrades`: "gain not estimated", or a gain of 0 or less

**"gain not estimated: ..."** in a row's `note`: the slot has no benchmark item to compare with, so it has no `gain`, its `priority` is null and it is listed after the ranked slots. Flasks, tinctures, charms, Transcendent Limbs, grafts, Viscera and cluster jewels (their worth is the passives they add to the tree) never have one. Otherwise the note names the reason:
- *an empty jewel or abyssal socket*, *"the 20 s time budget ran out"* or *"at most 12 benchmarks that need a full recalculation are measured per call"*: pass `slot` to estimate that slot alone.
- a message of Path of Building: the benchmark could not be made or measured there; the other slots are not affected.

**`gain.score` of 0 or less** (`priority` 0): the present item is as good as the benchmark or better. The benchmark is a realistic item (third-best tiers, middle rolls), not the best possible one; use `find_best_for_slot` for uniques and `generate_trade_search` for better rares.

**The gain looks too good or too bad:** it is measured on the build as it is. Read `benchmark.warnings` (for example a resistance that falls below its cap), and pass `slot` to get the `itemText`, change it, and measure it with `compare_items`.

## "Lua bridge timeout after Nms"

**Cause:** A single Lua command took longer than the default 60 s budget. Most legitimately long-running operations (`find_optimal_links`, `find_best_next_nodes` on huge trees) batch internally and stay under that limit, so a timeout usually means the engine is stuck on a single calc.

**What the server does:** the stuck process is killed and the timeout counts as one of the three strikes (see above); the in-flight tool call returns an error. The next tool call restarts the engine — see the next section.

**Fix:**
- Reduce work: lower `count` on `find_best_next_nodes`, use a narrower `slot` filter or a smaller `modSlots` on `suggest_upgrades`.
- If a specific build always times out, capture stderr (`POB_TIMING=1` helps) and try simplifying the build (remove very large jewel clusters, exotic skill setups) to isolate the offending data.

## "The Path of Building engine stopped unexpectedly and was restarted"

**Cause:** The LuaJIT engine crashed or hung (strike 1 or 2 of 3) and the server restarted it at the start of this tool call.

**What the server did:** the new engine holds the build as it was after the last committed change (`load_build`, `reset_build`, `swap_item`, `unequip_item`, `set_config`, `convert_tree_to_latest` or `undo_last_change`); a change whose call failed when the engine stopped was not kept, and a `load_build` that PoB rejected is never restored. Undo history is cleared (its entries belonged to the old engine process); `undo_last_change` then says so. Labelled stat snapshots are kept. `reset_build` still returns to the originally loaded build. The call that reports this does nothing else. A `load_build` or `reset_build` after a crash does not fail: it loads normally and its result carries an `engineRestart` note with the strike count instead.

**Fix:** retry the call. If the notice says the build could not be restored, call `reset_build` or `load_build`.

An internal error ending in *"the change itself WAS applied and is kept in the build"* means a committed change went through but reading the result failed: the change stays (also across a later restart); call `undo_last_change` to revert it.

A call that was running when the engine stopped fails with *"The Path of Building engine stopped during this call"*: it did not finish, and nothing it was doing is retried on the new engine.

## "Build code is empty" / "Invalid build code"

`load_build` validates input at the boundary:
- `Build source is empty` — input was empty or whitespace
- `Invalid build code — contains characters outside the URL-safe base64 alphabet` — likely you pasted only a URL fragment or HTML
- `Build code is too short to be a real PoB build` — minimum length is 32 chars; real codes are 5,000+ chars
- `Unsupported URL — only pastebin.com and pobb.in URLs are accepted` — pass the full pastebin/pobb URL or extract the raw code yourself
- `Invalid XML — missing <PathOfBuilding> root element` — only paste the full PoB XML, not a fragment

## "Incomplete build code — it looks cut off"

The build code decodes at first and then ends too early, so part of it is missing. This happens when a chat window, a form field or a terminal shortens a long paste. Nothing was loaded: a part of a build is never used.

**Fix:** copy the whole code again (in Path of Building: Import/Export Build → Generate → Copy) and pass all of it. If the paste keeps being shortened, pass a pobb.in or pastebin link instead. *"Invalid build code — it is not compressed Path of Building data"* is a different case: the text is no build code, or characters in it were changed.

## "Unrecognized key: "…"" (Input validation error)

The call had an argument the tool does not have, for example `get_skill_breakdown({ skillGroupIndex: 5 })` (its argument is `skillIndex`), or a misspelled key in a nested object, such as `alocate` in a variant of `evaluate_changes`. The message names the key and, for a nested object, where it is (`at variants[1]`). The whole call is refused before anything runs: the build, the undo history and the active game stay as they were.

**Fix:** use the argument names of the tool's definition; they are not the same in every tool (`skillIndex`, `skillGroupIndex` and `group` all name a socket group). `game` goes beside `variant` or `variants`, not inside. In maps with free keys (config `options` and `config`, `weights`, `buffs`) an unknown key is not refused this way: the tool checks it itself. If a client still sends arguments of an older server version, restart it so that it reads the tool list again.

## "No build loaded in the PoE2 engine: `<tool>` has nothing to work on"

The engine runs but holds no build, because nothing was loaded yet or because the last load failed (the message then repeats that error). Path of Building always has a blank level 1 character open; its numbers are never returned as if they were yours. Fix the load and call `load_build` again, or start with `new_build`. When the other game's engine holds a build, the message says to pass that `game`. Loading tools, `compare_builds`, sample tools and look-ups in Path of Building's own data (`search_items`, `list_item_mods`, `build_item`, `lookup_gem`, `search_trade_mods`, ...) work without a build.

## `ignoredMods` in a reply

`swap_item`, `compare_items`, `evaluate_changes` and `apply_changes` list under `ignoredMods` the item lines Path of Building does not count: misspelled mods, mods it does not support (their effect is missing from the numbers, whatever the item does in game), and an `Allocates <notable>` line naming a passive the build's tree does not have. The item is still evaluated with its other lines. Copy the exact wording from `get_item_text` or `list_item_mods` if you typed the line by hand. No `ignoredMods` means every line was read.

## "Item text must start with a `Rarity:` line"

`swap_item`, `compare_items` and item variants in `evaluate_changes` require PoB item-paste format. Copy the item text from PoB itself (`Right click → Copy`) — the first line is always `Rarity: <Normal|Magic|Rare|Unique>`. The one exception is a Viscera (Wickerman) item copied from the game, whose first line is `Item Class: Viscera` and which has no `Rarity:` line; it is accepted as is.

In `evaluate_changes` and `compare_items` such a text is refused for its own variant or candidate only (its row has the `error`); the others are still evaluated. `swap_item` and `apply_changes` refuse it and change nothing.

## "Item text is too long" / "Item text line N is too long"

An item text may have at most 100,000 characters and 1,000 per line; every unique from `get_item_text` fits. Check that only one item was pasted. In `evaluate_changes` and `compare_items` only that variant or candidate is refused.

## `build_item` / `list_item_mods` refusals

- **"… cannot roll on <base>"** — Path of Building's spawn weights give that mod weight 0 on the base's tags (e.g. a local weapon mod on armour). Influenced mods need `influences` (e.g. `["Shaper"]`). `list_item_mods` lists what can roll.
- **"… needs item level N"** / **"needs a higher item level"** — the tier is above `itemLevel` (default 86): raise it or pick a lower tier.
- **"… is outside every tier that can roll"** — a rolled line's number is not inside any tier's range; the message lists the tiers. Give the mod's range text or id instead.
- **"N prefixes (crafted ones included) but a rare … can have 3"** — magic items take 1 prefix and 1 suffix, rare items 3 and 3 (jewels 2 and 2), crafted mods included.
- **"X and Y are both in mod group …"** — an item has at most one mod of each group (a bench craft too).
- **"Unknown item base" / "Unknown unique"** — use `search_items` (`kind: "base"` for bases); a unique name several items share (e.g. Grand Spectrum) needs its full `"Name, Base"`.
- **"implicit … is an influence line" / "is read as the item header …" / "name … is an item flag line"** — Path of Building reads that line as part of the item's header (influence, corruption, quality, sockets, item level, …), not as a modifier. Use `influences`, `corrupted` or `quality` instead, and plain modifier lines for implicits and names.
- **"implicit … changes the prefix or suffix limits" / "gives the item a crucible passive tree" / "restricts the mods the item can roll"** — PoB keeps such a line as a mod but reads it as a crafting rule that `build_item` does not model; leave it out.
- **"name … is a unique …" / "starts with \"Foulborn \""** — PoB treats a rare with that name as the unique (its own affix pool or extra mod tags); pick another name.
- **A cluster notable "cannot roll"** — give the jewel's enchant as implicits (`"Added Small Passive Skills grant: …"`, plus `"Adds N Passive Skills"`); PoB takes the cluster skill from it, and only that skill's notables roll.
- **"Path of Building reads the item differently from the request"** — PoB's parse of the built text came out different (a line moved between implicits and mods, an influence or flag appeared). Rephrase the named line.
- **"No crafting bench prefix or suffix … matches"** — bench mods are named by their text (`list_item_mods` with `includeCrafted`), not by an id.
- **"Path of Building does not model this line"** (a warning) — the item is built, but PoB's mod parser ignores that line in its calculations.

Not covered: essences, eldritch implicits (pass them as `implicits` lines), fossils, harvest and veiled mods.

## "Cannot build a trade search for Graft 1: the slot is empty" / "… Viscera parts have fixed implicits and no affixes"

**Cause:** Path of Building's trade data has no graft or Viscera category. A graft search weighs the graft mods that can roll on the base of the graft in the slot (the base decides its skill and its mods) and filters the search by that base type, so it needs a graft there; `sockets`, `links` and `influences` do not apply to grafts. Viscera parts (Wickerman slots) have fixed implicits and no mods, so there is nothing to weigh: `generate_trade_search` on `Head`/`Body`/`Arm`/`Leg` ranks the Viscera parts that fit the slot instead (no trade link; options that would shape a trade query are refused), and `search_trade_mods` has no mods to list there.

**Fix:** equip the graft you want to improve (`get_item_text` / `build_item` make one) and search again; for Wickerman slots read the ranked `candidates` (`compare_items` / `swap_item` take their `itemText`) and look the part up on the trade site by name.

## "Cannot equip an item in Head: Path of Building shows the Wickerman slots … only on 3.30 passive trees"

The Wickerman slots (`Head`, `Body`, `Arm`, `Leg`) are shown only on 3.30 passive trees, and `Graft 1`/`Graft 2` only on 3.27 trees, as in PoB's UI. On other trees `list_valid_slots` leaves them out and nothing can be equipped in them.

- **Wickerman:** run `convert_tree_to_latest` to move the build to the 3.30 tree, then equip.
- **Graft:** only a 3.27 tree shows them; no conversion helps (`convert_tree_to_latest` goes to the latest tree, not 3.27).

An item already in a hidden slot is still listed by `list_equipped_items` (with `hidden: true` and a note) and `unequip_item` removes it. PoB still counts a hidden Wickerman item in its calculations; a hidden graft is ignored.

## "Jewel … is an unallocated passive tree jewel socket" / "Cannot build a trade search for …"

**Cause:** Path of Building ignores a jewel in a passive-tree socket (`Jewel <nodeId>`) whose node is not allocated, so a what-if or trade search there would show nothing at all. `compare_items`, `evaluate_changes` (and the other probe tools), `apply_changes`, `generate_trade_search` and `search_trade_mods` refuse such a socket; `list_valid_slots` shows each socket's `allocated` flag. A variant whose own deallocations remove the socket is refused the same way ("Deallocating … also deallocates the jewel socket of …").

**Fix:** allocate the socket first (`allocate_nodes` with the node id from the slot name), or, in `evaluate_changes` / `apply_changes`, add the node to the same variant's `allocate`. Sockets inside a cluster jewel work once the cluster jewel is socketed and the inner socket is allocated; while no cluster jewel in the parent socket adds the socket, `list_valid_slots` shows `requiresClusterIn` and the refusal says to socket one there first. A variant that also changes the cluster jewel in the parent socket is checked after it is applied ("After this variant's changes … is not on the passive tree"). `swap_item` still puts a jewel in an unallocated socket (PoB's UI hides such sockets) and says in its `note` that the jewel does nothing yet.

**Abyssal sockets:** `<slot> Abyssal Socket N` exists only while the item in `<slot>` has at least N abyssal sockets (`list_valid_slots` lists only those, with `parentSlot`); otherwise equipping or searching there is refused with "the item in <slot> has K abyssal socket(s)". Trade searches for jewel sockets take `jewelType` (`base` / `abyss` / `any` (both) on tree sockets; only `abyss` on abyssal sockets; none on other slots) and refuse `sockets`, `links`, `influences` and `includeScourge: true`.

## "Flask … is not active, so Path of Building does not apply the flask or tincture there" / "Flask … is empty" / "… is not a flask slot"

**Cause:** Path of Building applies a flask or tincture only while its slot's "Activate this flask" box is ticked (`list_equipped_items` / `list_valid_slots` show `active` on `Flask 1`-`Flask 5`). An item what-if into an inactive flask slot would show next to no difference, so `compare_items`, `evaluate_changes` (and the other probe tools) and `apply_changes` refuse it. Only a flask slot holding a flask or tincture can be turned on or off (PoB disables the box on an empty slot), and only `Flask 1`-`Flask 5` are flask slots. On Path of Exile 2 the same rules cover `Flask 1` (Life), `Flask 2` (Mana) and the charm slots `Charm 1`-`Charm 3` ("Activate this charm"; the refusals say "flask or charm slot").

**Fix:** turn the slot on with `set_flask_active({ slot, active: true })` (undoable), or evaluate it on without committing: `compare_items` with `activate: true`, or `flasks: [{ slot, active: true }]` in the same `evaluate_changes` / `apply_changes` variant. Equip a flask first (`swap_item`, or the same variant's `items`) before toggling an empty slot. `swap_item` itself still equips into an inactive slot and says so in its `note`. The `flasks` alias of `toggle_buffs` / `set_config` / scenarios is a different thing: it sets the "while using a flask" condition (`conditionUsingFlask`), not a slot's active state.

## "Cannot build a trade search for Flask N: …" (empty slot) / "Cannot build a tincture trade search …" / "flaskType only applies to flask slots"

**Cause:** a weighted trade search tries each mod on the flask in the slot. An empty flask slot has none, so `generate_trade_search` needs `flaskType` (`life`, `mana`, `hybrid` or `utility`) to know which flask to search for (`search_trade_mods` does not: every kind lists the same flask mods). A tincture search (`flaskType: "tincture"`, the default when a tincture is equipped) weighs the tincture in the slot: Path of Building's trade data has no tincture category, so the search is filtered by that tincture's base type and its mods come from PoB's tincture mods that can roll on it; `flaskType: "tincture"` on a slot holding a flask or nothing is refused. `flaskType` on a slot other than `Flask 1`-`Flask 5` is refused.

**Fix:** pass `flaskType`; equip the tincture you want to improve before a tincture search; for a slot holding a tincture, another `flaskType` searches flasks for it instead. Every kind is weighed from PoB's flask mod list and searched in the trade site's `flask` category (PoB's data has no life / mana sub-category), so the results can include other kinds of flask. An inactive flask slot is not refused: the weights are computed with it active and the reply says `evaluatedActive: true` (the build is unchanged).

## "Cannot build a trade search for Weapon 1 Swap: Weapon 1 Swap belongs to weapon set 2, which the build does not use"

**Cause:** Path of Building counts only the weapon set in use (`Weapon 1` / `Weapon 2` normally; the `Swap` slots when the build uses the second set). An item in the other set's slots, or in their abyssal sockets, counts for nothing, so every trade weight there would be 0. `compare_items` into such a slot still runs and says so in its `note`; `suggest_upgrades` leaves those slots out.

**Fix:** search the slot of the weapon set in use. Path of Building's weapon-set switch is not exposed as a tool; load a build that uses the other set to search its slots.

## "Watcher's Eye searches need slot = ..." / "Pearl of Tsoatha searches need slot = ..." / "... does not apply to ... searches" / "Path of Building cannot weigh Megalomaniac on this build's passive tree"

**Cause:** `generate_trade_search` `unique` runs Path of Building's own searches for its special uniques, with the slots and options its trade tab offers for them:
- **Watcher's Eye** needs `slot` = an allocated passive-tree jewel socket (`Jewel <nodeId>`). A socket holding a cluster jewel is refused: PoB weighs every mod against the build without the jewel in that socket, so every weight would carry the loss of the cluster's passives.
- **Pearl of Tsoatha** needs `slot` = a ring slot PoB shows (`Ring 1`, `Ring 2`; `Ring 3` only when the build shows it).
- **Megalomaniac** takes `slot` optionally (by default PoB's own pick, the allocated socket with the lowest node id, skipping sockets that hold a cluster jewel; refused when every allocated socket holds one). PoB weighs each cluster notable on the build's passive tree, and its search fails on a tree that lacks some of them (older trees such as 3.13), so that is refused, naming the missing notables.
- Unique searches always exclude mirrored items and refuse `influences`, `sockets`, `links`, `includeMirrored: true`, `includeTalisman: true`, `includeEldritch` "keep...", `flaskType` and `jewelType` (Watcher's Eye accepts `"any"`, which changes nothing). Pearl of Tsoatha's filter ids (`explicit.stat_4089743927|<skill-group slot>|<support>`) work in `weightAdjustments` / `requiredMods`; `search_trade_mods` with `unique: "Pearl of Tsoatha"` lists them.
- "This Path of Building version's trade query generator has no ... search": the installed PoB predates that search; update Path of Building.

**Fix:** pass a slot as above (allocate a socket with `allocate_nodes`, or choose a socket without a cluster jewel); for Megalomaniac on an old tree, `convert_tree_to_latest` (undoable) and search again; drop the options the search does not take.

## State drift / unexpected stat values after multiple operations

**Cause:** Should not happen. The what-if tools (`evaluate_changes`, `compare_items`, `find_best_next_nodes`, `simulate_scenario`, etc.) run through PoB's calculator (`lua/probe.lua`) without changing or recalculating the build. The variants it cannot reproduce exactly (items in tree jewel sockets, skill-granting nodes or items, a mastery together with other nodes, some paths PoB could choose either way) are applied, recalculated and restored, and the restore is compared with a fingerprint of the build taken before; a mismatch is an internal error naming `reset_build`. If you see drift anyway, a snapshot or fingerprint field is missing.

**Diagnostic steps:**
1. Run `npm run test:integrity` — this exact scenario is the regression suite.
2. Use `reset_build` to return to original loaded state and try again.
3. If the drift is reproducible, file an issue with: build XML + sequence of tool calls + observed vs expected values.

## "Node … is a mastery; pass it in `masteries` as { node, effect }" / mastery effect errors

A mastery is always allocated together with the effect chosen on it, so it cannot go in `allocate` (evaluate_changes / apply_changes) or `nodes` (allocate_nodes). Pass `masteries: [{ node, effect }]` instead; `get_passive_tree({ masteries: [<id or name>] })` lists each mastery's effects with their ids.

- **"does not offer effect N"** / **"no effect of mastery … matches"** — the effect id or text is not one of that mastery's options (each mastery type has its own list). Use an id from `masteryOptions`, or a text that only one of its effects contains.
- **"Effect N … is already chosen on mastery M"** — Path of Exile allows each mastery effect on one mastery only (`takenBy` in `masteryOptions`). Switch mastery M to another effect, or deallocate it, first.
- **"mastery name … matches N nodes"** — masteries share names ("Life Mastery"). A name picks the allocated mastery that has the effect already, else the only allocated one of that name, else the only one a path reaches; otherwise pass the node id from the list in the error (also to allocate a second mastery of a name you already have).
- **"mastery … is removed by this change's deallocation"** — the same variant deallocates a node the mastery depends on. Deallocate the mastery too, or keep that node.
- **"mainSkill cannot be combined with a change that may add or remove skill groups"** — an item or passive in the same variant grants (or replaced one that grants) a skill, so socket group indices may shift. Apply that change first, re-read `list_skill_groups`, then set the main skill.
- **`status: "unchanged"`** — every mastery listed already had that effect; nothing changed and nothing was pushed to undo.
- A mastery has no "allocated without an effect" state: to clear one, deallocate it with `deallocate_nodes`.

## `new_build` / `set_ascendancy` refusals

- *"Unknown class / ascendancy / secondary ascendancy …"* — the error lists every class with its ascendancies (or the bloodlines) of that passive tree; names ignore case. Nothing was changed.
- *"… is a Marauder ascendancy and this build is a Witch"* — `set_ascendancy` changes class only when `className` is given too.
- *"Changing class from X to Y would reset the passive tree"* — no allocated passive connects to the new class's start, so PoB would ask before removing them. Pass `allowTreeReset: true` to do it anyway (undoable), connect the tree to that start first, or start over with `new_build`.
- *"Passive tree 3_20 has no secondary ascendancies"* — bloodlines exist on 3.25+ trees only.

## "Nothing to undo"

The undo stack is empty. Each game's build has its own stack: check that the call ran on the game you changed (`game`, or the active game). Either nothing has been mutated yet, or a previous `reset_build` (or `load_build`, `reload_engine`, an engine restart) cleared the stack. Only the committed edits (`swap_item`, `unequip_item`, `set_config`, `allocate_nodes`, `deallocate_nodes`, `apply_changes`, `create_socket_group`, `delete_socket_group`, `set_main_skill`, `set_character_level`, `set_ascendancy`, `set_flask_active`, `set_attribute_nodes`, `convert_tree_to_latest`) push an entry, and only when the change succeeded (a `new_build` clears the stack, like `load_build`); the what-if tools (`evaluate_changes`, `simulate_*`, `compare_*`, `find_*`, `swap_gem`, ...) never do.

## "The Path of Building engine was restarted … Retry the call"

A tool call was queued or running when the engine was replaced (`reload_engine`, `configure_pob_path`) or the server shut down. Engine swaps normally wait for running calls, so this only appears in edge cases such as shutdown. Retry the call.

## "Lua bridge only supports one in-flight command at a time"

**Cause:** Two MCP tool calls reached the bridge simultaneously without going through `BuildSession`'s lock. This should not happen in normal use; all session methods route through `withLock`.

**Fix:** This is an internal invariant violation. Capture stderr and the call sequence and file an issue.

## `compare_builds`: "Path of Building could not load the source build: …"

Path of Building refused the other build (`source` or `against`); the text after the colon is its reason. The loaded build is untouched. Check that the build opens in Path of Building itself.

`compare_builds` reads the other build in the same engine as the loaded one. If that build crashes the engine or takes longer than its time limit, the call fails and it counts as one of the engine's three strikes. After the first and second strike the next call says that the engine was restarted with your loaded build and its changes (the undo history is cleared); the third stops the engine from restarting (see "Lua engine has crashed N times" above). "this version of Path of Building has no build comparison to read it with" means the install is too old: update Path of Building.

## Community samples (`add_sample_builds`, `list_samples`, `remove_sample_builds`, `community_gap_report`)

The samples are files in `<config dir>/samples/` (`POB_MCP_CONFIG_DIR`, see the README for the default folder), one `<name>.json` per sample. The server never contacts poe.ninja; builds come from what you pass in.

- *"Unsupported build URL host …"* for a poe.ninja link: not supported on purpose (poe.ninja's API page says its builds and Path of Building endpoints are not for third-party use). Open the build on poe.ninja, press its "Path of Building" button and pass the copied code as `source`. pobb.in and pastebin links, codes and XML work.
- *"Sample name may only contain letters, digits, spaces and - _ . ' ( ) +"* / *"Sample name must be 1-60 characters"* / *"… is a reserved file name"*: names become file names, so they are checked. *"A sample named "X" already exists and maps to the same file as "Y""*: names that differ only in case or punctuation are one sample; use the existing name. *"No sample named …"* lists the existing samples (`list_samples`).
- Caps: *"builds: give 1-20 builds per call"*, *"A sample holds at most 50 builds … Nothing was added"*, *"At most 100 samples can be saved"* and *"would grow past its 8 MB file limit"* (each build is stored as its code plus its item text, about 35 KB for an ordinary build). All are raised before any engine starts and nothing is saved: remove builds (`remove_sample_builds`), add fewer or start another sample. `remove_sample_builds` takes 1-50 ids, and one unknown id refuses the whole call.
- `failed` entries from `add_sample_builds` (the reply is still a success; the other builds are added): *"Path of Building could not load the builds[N] build: …"* means PoB itself refuses that build (check that it opens in Path of Building itself); *"builds[N].source: …"* is a download or decoding problem (bad link, private paste, not a build code). A build already in the sample is under `duplicates` instead, matched by its XML.
- *"The temporary Path of Building engine started for the sample builds stopped while …"*: the short-lived engine that reads sample builds (`add_sample_builds`, or the refresh in `community_gap_report`) crashed, timed out or could not start. It is discarded, does not count towards the main engine's three-strike limit and the loaded build is untouched; nothing was added or saved by that call. Retry. *"add_sample_builds is refused: the Path of Building engine has crashed N times …"* (or `community_gap_report is refused …`): the main engine's breaker is open, so no second engine starts either, as for `compare_builds` above.
- *"Sample file … is not a valid sample … it was left untouched. Fix or remove it by hand."*: a file in `samples/` was edited or damaged. `list_samples` shows it with an `error`; `remove_sample_builds` with `deleteSample: true` deletes it, or fix the JSON.
- `stale: true` in `list_samples` means the stored read of that build is from another Path of Building version (or an older snapshot format). Nothing to do: the next `community_gap_report` reads it again in a short-lived second engine (a few seconds more) and saves it. A build PoB refuses after an update is left out of that report with a note (*"Build … left out: …"*) and stays in the sample.
- *"No build of sample … matches the filter …"* (`community_gap_report` `filter`): the error lists the sample's ascendancies, main skills and level range; names ignore case but must match exactly (`"Chieftain"`, not `"Chief"`). *"Sample … has no usable builds"*: the sample is empty, or PoB refused every build when it was read again. *"No build loaded — call load_build first"*: the gaps are measured on the loaded build.
- Empty or short gap lists: a gap needs at least `minShare` of the sample (default 0.3: in a sample of 3 builds one build is enough, in a sample of 10 it takes 3), main-skill supports are compared only between sample builds with your main skill (*"No build of the sample uses … as its main skill: no support rows"*), ascendancy notables only with builds of your ascendancy, and `categories` / `filter` may have narrowed the sample. Lower `minShare` or add builds.
- Rows with `measured: false`: the `note` says why. A jewel needs an empty socket PoB lets it into (the note says which is missing: an abyss jewel an empty abyssal socket or an empty allocated passive-tree socket, a cluster jewel an empty allocated cluster socket of its size or larger, any other jewel an empty allocated passive-tree socket); a skill the sample has outside its main group cannot be what-if'd (add the socket group with `create_socket_group`, compare with `get_stats`, then `undo_last_change`); *"not measured: budget"* means the whole row did not fit what was left of the call's limit of 400 what-ifs (40 full recalculations): none of it ran, later smaller rows still did. Raise `minShare` or narrow `categories`; otherwise the note is PoB's own refusal of that variant (an item that does not fit the slot, an ambiguous node name).

## `stat_weights` lists a line under `unparsed`

Path of Building's mod parser could not use the line (the same check its Custom modifiers box applies: a line with any unrecognised text is skipped there), so it was not evaluated; `reason` says whether nothing or only part of it was recognised. Write it the way the game or PoB shows the mod on an item, one modifier per line, with numbers filled in (`+50 to maximum Life`, not `+# to maximum Life`). A line that grants a skill is not supported. Lines are added as global modifiers, so local item mods (a weapon's added damage, an armour piece's own armour) are counted as global ones.

## Performance reference (OccVortex on a typical desktop)

| Operation | Expected wall time |
|---|---|
| `load_build` | 1–3 s |
| `get_stats` | <50 ms |
| `evaluate_changes` (30 single-change variants) | ~0.15 s (a few ms per variant; each `fallback` variant ~0.3–0.5 s) |
| `compare_items` (2–5 candidates) | <0.2 s |
| `find_best_next_nodes` (default `maxPoints` 3) | ~2 s (~0.4 s with `maxPoints: 1`) |
| `find_worst_allocated_nodes` | 2–3 s |
| `compare_supports`, `swap_gem`, `evaluate_gem_levels` | milliseconds |
| `find_optimal_links` (6-link, default topN) | 1–3 s |
| `suggest_upgrades` (all slots incl. flasks and 3 tree jewels; suggested mods for 3) | ~5 s (`modSlots: 10` ~9 s, `modSlots: 0` ~4 s); a level 96 PoE2 build ~10 s |
| `stat_weights` (default 37 lines) | ~0.1 s |
| `compare_builds` | ~0.3 s per build read (now and then up to 1 s) |
| `add_sample_builds` | a few seconds (a second engine boots; each new build loads in it) |
| `community_gap_report` | grows with the number of gaps: calculator what-ifs ~5 ms each, a jewel in a tree socket ~0.3-0.5 s (at most 40 per call); stale sample builds add a second engine's boot and reads (a few seconds) |
| `simulate_scenario`, `compare_scenarios`, `toggle_buffs` | milliseconds |

Run the server with `POB_TIMING=1` to log every Lua bridge command's wall time to stderr.

## Resetting everything

If anything ever looks wrong, the safe recovery sequence is:
1. `reset_build` — discard mutations, clear undo stack
2. `get_engine_info` — check the PoB version/paths and whether PoB changed on disk; `reload_engine` restarts the engine and keeps the build
3. If still wrong, restart the MCP server (Claude Desktop: toggle the server off and on)
4. If still wrong: re-run `load_build` from the original code/URL
