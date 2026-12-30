# Path of Building MCP Server — Getting Started Guide

## What it is

A long-lived process that lets Claude (or any MCP-compatible client) read and mutate Path of Building character builds in real time. Claude can load a build code, inspect every stat PoB calculates, swap items/gems/passives, simulate scenarios, and rank upgrades — all backed by the actual PoB calculation engine, not approximations.

## Architecture

```
┌─────────────────┐   stdio (MCP)    ┌─────────────────┐   stdio (JSON-lines) ┌──────────────────┐
│  Claude Desktop │ ◄──────────────► │  pob-mcp (Node) │ ◄──────────────────► │  bridge.lua      │
│   (or any MCP   │   66 tools       │  TypeScript     │   one LuaJIT process │  (LuaJIT, runs   │
│    client)      │                  │  BuildSession   │   per game           │   the real PoB   │
└─────────────────┘                  └─────────────────┘                      │   engine; PoE2:  │
                                                                               │   + lua/poe2/)   │
                                                                               └──────────────────┘
```

Three layers, three responsibilities:

| Layer | Lives in | Job |
|---|---|---|
| **Lua bridge** | `lua/bridge.lua` | Runs the real PoB engine in headless mode (stubs the graphics host and `dofile`s `<POB_PATH>/Launch.lua` or `<POB_PATH>/src/Launch.lua` depending on layout). Reads JSON commands from stdin, dispatches to `build.itemsTab`, `build.skillsTab`, `build.spec`, `build.configTab`, etc., and writes JSON responses to stdout. Knows nothing about MCP. |
| **BuildSession** | `src/build-session.ts` | TypeScript class that owns the LuaJIT subprocess. Provides snapshot/restore, undo stack, `withTemporaryChange`, async mutex (PoB is a singleton — never two ops at once), build-code/URL/XML loading, and all higher-level workflows like `compareItems`, `findOptimalLinks`, `suggestUpgrades`. |
| **Engine manager / registry** | `src/engine-manager.ts`, `src/engine-registry.ts` | One manager per game (`src/game.ts`: PoE1, PoE2). Each resolves its game's PoB/LuaJIT paths (env → saved config → auto-detect, see `src/paths.ts`), boots its engine (one in the background after connect: PoE2's when PoE2 was used last and its paths resolve, else PoE1's; the other on its first call), records the PoB version from `manifest.xml`, detects when PoB updates on disk, and handles `configure_pob_path` / `reload_engine`. The registry holds the **active game** that a call without `game` runs on. |
| **PoE2 overlay** | `lua/poe2/*.lua`, `src/poe2-*.ts` | Loaded only on the PoE2 engine: weapon-set passives, attribute choices, charms, runes, PoE2 skills, item data and trade searches on Path of Building Community (PoE2), and the PoE2 presets, stat categories and diagnostics. |
| **Probe engine** | `lua/probe.lua`, `src/probe.ts` | Evaluates what-if variants through PoB's own calculator (the one its tooltips use) without changing or recalculating the build; `src/tree-search.ts`, `src/link-search.ts` and `src/evaluate-changes.ts` build the node searches, the link search and `evaluate_changes` on it. |
| **Tree preview and map** | `lua/tree-map.lua`, `src/tree-map*.ts` | `preview_passive_tree`: reads the tree as a graph, runs proposals on a temporary tree that is restored exactly, and draws the offline HTML map. |
| **MCP server** | `src/server.ts`, `src/tool-registry.ts` | Registers 66 tools via `@modelcontextprotocol/sdk` (each with MCP annotations such as `readOnlyHint`, a `[PoE1+PoE2]` / `[PoE2 only]` tag, and engine tools an optional `game` argument), validates inputs with Zod + a custom `UserError` class, formats responses as compact JSON. This is what Claude actually talks to. |

### Key design choices

- **One LuaJIT process per game.** Booting the PoB engine takes ~2 seconds (loads 2820 tree nodes, all gems, all bases). The server connects to the MCP client first, then pre-warms one engine in the background: PoE2's when you used PoE2 last and its Path of Building and LuaJIT are found, else PoE1's; the other game's engine starts on the first call for that game. Tool calls wait for their engine. The exceptions are `add_sample_builds` and the gap report's refresh of stale samples: each reads other builds in a second, short-lived engine of its game started for that call and always killed when it ends (never restarted; its crashes never count against the main engine).
- **Never exits for a missing install.** If PoB or LuaJIT can't be found the server still starts; engine tools return an error asking for the PoB folder (`configure_pob_path`), or ask you directly via MCP elicitation when the client supports it.
- **Version-aware.** If PoB updates itself on disk (new league), tools refuse to run on the stale in-memory engine and point at `reload_engine`.
- **Serial execution.** A mutex guarantees only one operation runs at a time. PoB is fundamentally a single-threaded singleton with shared global state.
- **Read-only probes for "what-if" queries.** `evaluate_changes`, `compare_items`, `find_best_next_nodes`, `find_worst_allocated_nodes`, `evaluate_keystone`, `suggest_upgrades`, `stat_weights`, `simulate_passive_change`, the gem tools (`swap_gem`, `compare_supports`, `evaluate_gem_levels`, `find_optimal_links`) and the scenario tools (`simulate_scenario`, `compare_scenarios`, `toggle_buffs`) evaluate each variant through PoB's own calculator (the one its tooltips use, a few ms per variant) without changing or recalculating the build. Several node changes at once, or a whole other tree, run on a copy of the passive tree. The few variants it cannot reproduce exactly (items in tree jewel sockets, skill-granting nodes or items, a mastery together with other nodes, some paths PoB could choose either way) are applied, recalculated and restored *exactly* (verified bit-exact), and each such restore is checked against a fingerprint of the build taken before it.
- **Read-only tree previews.** `preview_passive_tree` does not calculate stats. It applies each proposal to the tree with the same node batches the committing tools use, so routes and dependent removals are PoB's own, then restores the tree and skills exactly and checks them against a fingerprint. Nothing is pushed to undo or journaled.
- **Compact replies.** Every tool answers with compact JSON. The big read tools (`get_passive_tree`, `list_equipped_items`, `list_skill_groups`) return a trimmed default; pass `detail: "full"` (or `includeItemText: true` for item text) for everything.
- **Three-strike crash circuit breaker.** If the LuaJIT process dies unexpectedly, hangs past its timeout or fails to start 3 times, the server refuses further restarts until you restart the whole MCP server, or update Path of Building and then call `reload_engine`. Prevents silent respawn loops eating your session. Before that, a crashed engine is restarted by the next tool call with your build as of the last committed change; that call tells you so (and that undo history was cleared) instead of running.
- **Heuristic-based error classification.** User-input errors (bad slot name, unknown gem, etc.) are surfaced verbatim. Anything else becomes "Internal error: … try `reset_build`".

## The 66 tools

Every tool works on both games (`[PoE1+PoE2]`) except `set_attribute_nodes` (`[PoE2 only]`). The notes below describe Path of Exile 1; see [A Path of Exile 2 session](#a-path-of-exile-2-session) and the README's [Path of Exile 2](./README.md#path-of-exile-2) section for what differs.

### Engine setup (3)
- `configure_pob_path` — `{ pobPath, luajitPath?, game? }`: validates the folder (an install of the other game than `game` is refused; `game` defaults to the folder's game), (re)starts that game's engine, returns the PoB version, and saves the path for next time. A loaded build is carried over. Arguments are taken literally (no `%VAR%` expansion), and `luajitPath` — which the server executes — must be an existing file named like `luajit` (`luajit.exe` on Windows).
- `get_engine_info` — for the requested (else active) game's engine, with the other under `otherEngine` and `activeGame`: status (`unconfigured` / `starting` / `ready` / `stopped` / `failed` / `stale` / `updating`), PoB version, paths and where they came from, layout, whether PoB changed on disk, config file location, loaded-build info.
- `reload_engine` — restart LuaJIT against the PoB currently on disk (after a PoB update; `game` defaults to the active game); reloads the current build, clears undo history, reports old → new version.

### Loading and inspection (6)
- `load_build` — accepts a base64 PoB code, pastebin/pobb.in URL, or raw XML. Must be called first (or `new_build`). The build picks the game (root element `<PathOfBuilding2>` = Path of Exile 2), which becomes the active game.
- `new_build` — `{ className?, ascendancy?, secondaryAscendancy?, level?, treeVersion? }`: start a blank build (PoB's New) instead of loading one. Replaces the loaded build like `load_build` (undo history cleared; `reset_build` returns to the blank build). Level defaults to 1 in manual mode; tree to PoB's latest.
- `get_stats` — returns calculated stats grouped into categories (`offense`, `defense`, `sustain`, `charges`, `attributes`, `movement`, `resources`; each game has its own keys), or with `stats: ["CombinedDPS", "CritChance", ...]` exactly those PoB output keys (null for an unknown key).
- `get_skill_breakdown` — the selected active skill's gem, supports, DPS and `calcs` (how that DPS comes about: level, damage factors per channel and type, enemy, curses, buffs) for the main skill; for any other group by index its gems only.
- `list_equipped_items` — every equipped item with rarity, base, mods (implicit/explicit/enchant lists, each line with its `crafted` / `fractured` flag when set; `disabled` for a line switched off in Path of Building, which does not count it), quality, item level, sockets. `includeItemText: true` adds each item's PoB text; `detail: "full"` returns every field.
- `export_build` — `summary` (human-readable text), `xml` (raw PoB XML), or `code` (round-trippable base64 build code).

### Item manipulation (7)
- `list_valid_slots` — every slot with `occupied: true/false`; flask slots also carry `active` (PoB applies a flask or tincture only while its slot is active).
- `get_item_in_slot` — full item text and metadata for one slot, or `{empty: true}`.
- `swap_item` — equip an item from PoB-format text, **mutates** the build, returns before/after diff.
- `unequip_item` — remove an item from a slot, **mutates**, returns diff.
- `set_weapon_set` — `{ weaponSet }`: choose the weapon set the build uses. **Mutates** (undoable).
- `compare_items` — test 2-5 candidate items in a slot non-destructively (tens of milliseconds). Returns ranked results plus `bestForDPS`/`bestForEHP`/`bestForLife`; a candidate that does not fit or parse gets its own `error`. An inactive flask slot is refused unless `activate: true` (the candidates are then evaluated with the slot turned on).
- `set_flask_active` — `{ slot: "Flask 3", active: false }`: turn a flask slot on or off, as PoB's "Activate this flask" box does; returns the stat diff (`unchanged` when already so). **Mutates** (undoable). Not the `flasks` config alias, which only sets the "while using a flask" condition.

### Item data (5)
- `search_items` — `{ query?, kind?: "unique" | "base" | "any", slot?, modQuery?, limit? }`: PoB's uniques and item bases by name, base or item type (case-insensitive, exact names first), optionally only those for a slot (`"Body Armour"`, `"Ring 1"`, `"Weapon 2"`) or with a mod text (`modQuery: "maximum power charges"`). Each result has its base, type, slot, level requirement, variant names (uniques) and first mod lines.
- `find_best_for_slot` — `{ slot, kind?: "unique" | "anoint", rankBy? | objective?, query?, roll? ("avg"), limit? (10), includeText?, includeHigherLevel?, position? }`: every unique for the slot, or every anoint for the item in it, measured on your build and ranked. `leftOut` counts what was not measured and why. An anoint row whose notable a timeless jewel has changed gives the changed stats, and `becomes` with its new name. Read-only.
- `get_item_text` — `{ unique, variant?, roll? }`, `{ base }` or `{ slot, anoint, position? }` (your item with another anoint): the full PoB item text for a unique (variant by name or index; ranged mods at `roll` `"max"` (default), `"min"` or `"avg"`) or a plain normal base, with the rolled lines. Pass `text` to `swap_item`, `compare_items`, `evaluate_changes` or `apply_changes`.
- `list_item_mods` — `{ base, affix?, query?, itemLevel? (86), influences?, includeCrafted?, limit? }`: the prefixes and suffixes that can roll on the base according to PoB's spawn weights: id, tier (1 = best), level, mod group, weight and text with ranges; `includeCrafted` adds crafting bench mods, named by their text (pass it to `build_item` `crafted`). Essences, eldritch implicits, fossils and veiled mods are not covered.
- `build_item` — `{ base, rarity? ("rare"), name?, itemLevel?, quality?, mods: [ids or texts], crafted?, implicits?, influences?, corrupted?, roll? }`: builds the item with PoB's crafting code after checking each mod can roll on the base at that item level, the prefix / suffix limits (crafted mods count) and one mod per group. A mod can be its id (`"IncreasedLife7"`), its text (`"+(100-114) to maximum Life"`, at `roll`) or a rolled line (`"+110 to maximum Life"`, the tier and roll that give exactly that). For a cluster jewel, give its enchant as implicits (`["Adds 8 Passive Skills", "Added Small Passive Skills grant: 12% increased Fire Damage"]`) and its notables can be added. Read-only.

### Passive tree (14)
- `get_passive_tree` — point counts and class info, keystones and notables with their stats, and every allocated node (id, name, type; masteries with their chosen effect id and text); `detail: "full"` adds every node's stats and flags. `masteries: [ids or names]` lists those masteries' effect options (`effect` id, `stats`, `takenBy` when another mastery has it). `nodes: [ids or names]` (at most 20) tells what any passives of the build's tree do, allocated or not, and leaves the lists of allocated nodes, keystones and notables out unless `detail` is `"full"`.
- `simulate_passive_change` — temporarily allocate/deallocate by node ID or name (allocating takes the node's path with it, deallocating its dependents). Validates connectivity. Always restored. A name several candidate nodes share (e.g. "Strength") is refused with their ids; pass the id.
- `find_best_next_nodes` — evaluates the unallocated nodes whose path from your tree costs at most `maxPoints` points (default 3, up to 10; slow what-ifs are capped and the nodes left out listed in `skipped`), so a notable two travel nodes away is found too, and ranks by gain per point (`rankBy: "perPoint"`, default) or total gain (`"total"`) of your chosen stat (Life, CombinedDPS, TotalEHP, etc.). Each result lists its `pointsCost` and `path`. ~2s on a typical end-game build (~0.4s with `maxPoints: 1`).
- `find_worst_allocated_nodes` — finds your least valuable allocated nodes: normal, notable, keystone and empty jewel sockets, each removed together with the nodes that depend on it (so the tree stays connected), ranked by loss per refunded point (default) or total loss. Skips ascendancy nodes and masteries. Nodes whose removal needs a full recalculation (cluster jewel nodes, skill-granting nodes, nodes whose dependents include a socketed jewel) are capped at the most promising few per call; the rest are listed in `skipped`. ~2-3s.
- `evaluate_keystone` — toggle any keystone (adding it takes its path), return full stat diff.
- `preview_passive_tree` — `{ focus?, hops?, allocate?, deallocate?, target?, proposals?, render?, ... }`: the passive tree around your build or a focus as a graph, and what proposed changes would do to it: routes, points, what a removal takes along, refusals and the tool calls that make the change. No stats. `render: "file"` saves an interactive map for you to open. Read-only; see [Previewing passive tree changes](#previewing-passive-tree-changes).
- `plan_passive_points` — `{ points: 10 }`: plans where to spend several points. From your tree it takes the node (with a path of at most `maxPathCost` points, default 3) that gains the most `optimizeFor` (default CombinedDPS) per point, allocates it on a temporary tree, and searches again from there until the points are spent or nothing improves. `objective` / `constraints` work as in `evaluate_changes` (a step keeps the constraints when it can); `beamWidth: 2-3` keeps several partial plans; `includeMasteries` also tries free mastery effects; `excludeNodes` keeps nodes (and paths through them) out. Returns the ordered `steps` (node, path, points, gain per point, focus stats after the step), the total stat change, and `applyChanges` / `allocateNodes`, ready to commit with `apply_changes` / `allocate_nodes`. Also `pointsRemaining` (unspent points before / after) and `warnings`. Nothing is applied. ~9 s for 10 points on the OccVortex fixture; the call holds the engine while it runs and stops after 40 s with the steps found by then (`truncated`). Unknown `optimizeFor` stats and `excludeNodes` entries are refused.
- `plan_respec` — `{ target: [ids or unique names] }`: how to get from your tree to a target node set. Allocated nodes not in the target are removed (with their dependents) unless they are class starts, ascendancy nodes (`keepAscendancy`, default true) or needed to connect kept nodes; missing target nodes are added with PoB's shortest paths, nearest first. Returns `removed` / `added`, the points (before, after, net, remaining), the stat change and `applyChanges` (`deallocate` then `allocate`, one undoable step) or `deallocateNodes` + `allocateNodes`. Unknown, ambiguous, unreachable targets and unallocated masteries are refused, all listed at once. Nothing is applied.
- `allocate_nodes` — `{ nodes: [ids or names] }`: allocate each node with its shortest path from your tree (as clicking it in PoB does). **Mutates** (undoable with `undo_last_change`; kept by `export_build`). Returns the nodes added (tree side first), points used, the tree's `points` (`used` / `max` / `remaining`, negative when over budget) and the stat diff. `masteries: [{ node, effect }]` allocates a mastery (with its path) with the chosen effect, or switches an allocated mastery's effect (effect by id or text; deallocate a mastery to clear it). Unknown, ambiguous, already-allocated and unreachable nodes, a mastery in `nodes`, and an effect the mastery does not offer or that another mastery already has are refused without changing anything. Typical loop: `find_best_next_nodes` → `allocate_nodes` with the winner's id → repeat.
- `deallocate_nodes` — `{ nodes: [ids or names] }`: remove each node together with every node that depends on it. **Mutates** (undoable). Returns the nodes removed, points refunded and the stat diff.
- `set_ascendancy` — `{ ascendancy?, secondaryAscendancy?, className?, allowTreeReset? }`: switch ascendancy or bloodline (or class) as PoB's dropdowns do; the old ascendancy's passives are removed and listed. A class change keeps the tree only when it connects to the new class's start, otherwise it is refused unless `allowTreeReset: true`. **Mutates** (undoable).
- `set_character_level` — `{ level }`: set the level (manual mode), returns the stat diff. **Mutates** (undoable).
- `set_attribute_nodes` — `[PoE2 only]` `{ nodes: [{ node, attribute: "str" | "dex" | "int" }] }`: switch allocated "+5 to any Attribute" nodes, as PoB's attribute choice does. **Mutates** (one undo step); nodes that already have that attribute are `unchanged`.
- `convert_tree_to_latest` — move a build saved on an old league's tree to PoB's latest tree (a ruthless/alternate sub-type is kept, like PoB's own convert button). **Mutates** (undoable with `undo_last_change`). Reports old → new tree version, allocated node counts, the nodes lost or renamed, mastery selections the new tree no longer offers on that node, and tattoos it lacks (each capped at 50, with an omitted count) and key stat deltas. Already on the latest tree → no change.

### Skill gems and links (10)
- `list_skill_groups` — every socket group with active gems and supports (each with its 1-based `index`, name, level, quality), slot, isMainSkill flag; `detail: "full"` adds gem ids and colors.
- `lookup_gem` — gem metadata by name (tags, isSupport, awakened flag), with PoB's `description` and `stats` lines. Also finds skills that only an item or a passive grants, by exact name or effect id.
- `list_available_supports` — every support gem in the data tables, optionally filtered by active-skill tags.
- `swap_gem` — replace a gem in a group and return the diff, without changing the build (milliseconds).
- `compare_supports` — identifies the weakest support in a group, ranks 1-10 candidate replacements; a candidate PoB refuses gets its own `error`.
- `evaluate_gem_levels` — DPS scaling from current -1 through +4 (capped at 24), or the levels you pass.
- `find_optimal_links` — scores every support PoB's own compatibility check accepts for the skill (each at its natural maximum level up to 20, quality 20) alone, then searches combinations of the best `topN` (exhaustive when they fit the budget, else the best few exhaustively plus pairwise swaps). Honors locked-in supports as constraints; reports `bestDPS`, `dpsDelta` vs the build as it is, and how many combinations were evaluated. ~1-3s for a 6-link.
- `create_socket_group` — `{ gems: [{ name, level?, quality?, enabled? }], slot?, label?, enabled?, setAsMain? }`: add a socket group after the existing ones (`setAsMain: true` makes it the main skill). **Mutates** (undoable). Returns its index, its gems and the stat diff. An unknown gem is refused without changing anything.
- `delete_socket_group` — `{ group }`: delete a group; every later group moves up by one index (re-read `list_skill_groups`). Deleting the main group makes the group taking its place main. A group granted by an item or the passive tree is refused. **Mutates** (undoable).
- `set_main_skill` — `{ group, activeSkill? }`: make a group the main skill group (what the DPS numbers describe) and optionally pick which of its active skills is main. **Mutates** (undoable).

### Configuration & scenarios (6)
- `get_config` — every config var grouped into 8 sections (Combat, Enemy, Map, Skill Options, etc.) with type metadata.
- `set_config` — permanently change config (with config-only undo).
- `list_scenarios` — the built-in presets of both games (or of `game`): PoE1 `mapping`, `map_boss`, `pinnacle_boss`, `uber_boss`, `no_buffs`, `delirium`; PoE2 the same without `delirium`, plus `boss_debuffed`. They set config options only: flasks and charms turned on in the build stay on and can still count (`set_flask_active`, or `flasks` in `evaluate_changes`, turns them off).
- `simulate_scenario` — a preset's stats and diff, without changing the build.
- `compare_scenarios` — DPS/EHP across 2-6 scenarios in one call; a scenario PoB refuses gets its own `error`.
- `toggle_buffs` — friendly-named on/off for buffs (`onslaught`, `fortify`, etc.).

### Optimization advisor (9)
- `evaluate_changes` — try up to 500 what-if variants in one call (each mixing node allocations/deallocations by name or id, mastery effects, item swaps or unequips, flask slots turned on or off (`flasks`), gem ops, config and the main skill) and get one short row per variant ranked by `rankBy` (default CombinedDPS). Read-only; see the example below.
- `apply_changes` — `{ variant }`: commit one `evaluate_changes` variant exactly as written (nodes by name or id, masteries, items, gem ops, config, main skill) as a single undoable step; its stats are the ones `evaluate_changes` reported. The whole variant is checked first (unknown or unreachable node, bad gem name or index, item that does not fit, unknown config key → refused, nothing changes). **Mutates** (undoable; kept by `export_build`; replayed after an engine crash). Returns the nodes added / removed, points and the stat diff.
- `diagnose_build` — read-only sweep: uncapped resists, low EHP, mana sustain, missing crit/accuracy, low-level main gem, etc. Filterable by `defense`/`offense`/`qol`/`balance`. Returns `{ checks }`.
- `stat_weights` — what each mod line is worth to this build: every line (default: a generic pack of 37 single-roll offence/defence/sustain mods) is added on its own as a custom modifier (PoB's Custom modifiers box; existing custom modifiers kept) and each requested stat's change is measured through PoB's calculator. Returns `weights` ranked by `rankBy` (default CombinedDPS) with `delta` and `pct` per stat, and `unparsed` for lines PoB's mod parser cannot use. Lines act as global modifiers. Read-only, ~5 ms a line.
- `suggest_upgrades` — ranks item slots by what a realistic better item would add (read-only). For gear, weapons and jewels it makes a benchmark: a new rare on the present item's base (quality, sockets, runes and anoint kept) with the 3 prefixes and 3 suffixes (jewels 2 and 2) that help this build most there, each at the third-best tier the character's level allows and the middle roll. `gain` is what that item adds over the present one (`score` = DPS % + half of the EHP %, `dps` / `ehp` with percentages); a score of 0 or less means the present item is already as good. `benchmark` lists its mods with their own worth (left out, with a `note`, where the finished item measures differently from the estimate the mods were picked with), or `sameModsAs` an earlier slot, and `warnings` (a resistance falls below its cap, attributes missing); an empty gear slot is ranked on a base chosen for the build (`baseChosen`); with `slot` it also has the `itemText` to try in `compare_items` / `evaluate_changes`. `dpsContribution` / `ehpContribution` are what the present item gives now. Flasks, charms, limbs, grafts, Viscera and empty jewel / abyssal sockets are listed after the ranked slots with a `note`; the first `modSlots` supported slots (default 3, up to 10; or the given `slot`) get `suggestedMods` from PoB's own weighted trade query generator (`{ mod, weight }`, weight = stat-score gain per point, listed by a typical roll's gain; grafts and tinctures from PoB's graft / tincture mods), about 0.5-1 s a slot; Wickerman slots get `suggestedViscera` (the best Viscera parts, `{ name, score }`) instead (an empty one only when asked for with `slot`). Returns `{ benchmark, suggestions, suggestedModsFrom?, modsNote? }`; `benchmark` states the rule, item level included.
- `snapshot_and_compare` — `take` / `list` / `compare` named stat snapshots across a session.
- `compare_builds` — `{ source, against?, includeItemText? }`: the loaded build (a) against another build (b; anything `load_build` takes), or `against` (a) against `source` (b). Path of Building reads the other build next to the loaded one, as its Compare tab does (under a second); the loaded build is untouched. Returns `meta`, `stats` (a, b, delta, pct), `calcs` (why the main skill's damage differs), `tree` (nodes only in a / only in b, with their stats), `items` by slot (mod lines only in a / b, as rolled; with `includeItemText` also the items' texts for `swap_item`), `gems` (supports added / removed, level changes, group settings, main skill) and differing `config`. Read-only.
- `undo_last_change` — pops the undo stack (works for swap_item/unequip_item/set_config/allocate_nodes/deallocate_nodes/apply_changes/create_socket_group/delete_socket_group/set_main_skill/set_character_level/set_ascendancy/set_flask_active/set_attribute_nodes/convert_tree_to_latest; what-if tools push nothing).
- `reset_build` — discard everything, return to the originally loaded state.

### Community samples (4)
Builds come only from what you give the server (a PoB code, XML, pobb.in or pastebin link: anything `load_build` takes). It never contacts poe.ninja, whose API page says its builds and Path of Building endpoints are internal and not for third-party use; copy a build's code with poe.ninja's "Path of Building" button and paste it in. Samples are saved as `<config dir>/samples/<name>.json` (see README for the folder), so they survive restarts. None of these tools changes the loaded build or its undo history.
- `add_sample_builds` — `{ sample, builds: [{ source, label? }] }` (1-20 per call): add builds to a named sample (created if missing). Each new build is read by PoB in a short-lived second engine (a few seconds). Returns `added` (id, class, ascendancy, main skill, level), `duplicates` (already in the sample) and `failed` (a build PoB refuses or that does not download, with the reason; the others are still added). Limits: 50 builds per sample, 100 samples, 8 MB per file.
- `list_samples` — no argument: every sample; `{ sample }`: its builds (`stale` when read with another PoB version); `{ sample, build }`: that build's items by slot; plus `slot`: that item's PoB text, ready for `swap_item` / `compare_items` / `apply_changes`.
- `remove_sample_builds` — `{ sample, ids }` or `{ sample, deleteSample: true }`. An unknown id is refused and nothing is removed.
- `community_gap_report` — `{ sample, categories?, minShare? (0.3), rankBy? | objective?, filter?, maxPerCategory? }`: what at least `minShare` of the sample has that your loaded build lacks (gear, main-skill supports and other skills, keystones / notables / mastery effects, config), each measured on your build with PoB's calculator and ranked by its gain. Read-only; see the example below.

### Trade searches (2)
- `generate_trade_search` — PoB's "weighted search" for a gear or flask slot (`flaskType` picks the kind of flask; an inactive flask slot is evaluated active), a jewel or abyssal socket: every candidate mod is simulated on the build to get a weight, and you get a pathofexile.com trade URL sorted by weighted sum (highest first). Options mirror PoB's dialog (trade type, corrupted/eldritch/scourge/talisman mods, influences, max price/level, sockets/links); `weightAdjustments` replace/add/remove weights (pinned against the 36-filter cap), `requiredMods` are hard minimums, `minWeightedSum` overrides PoB's default. `unique: "Watcher's Eye" | "Pearl of Tsoatha" | "Megalomaniac"` searches those uniques as PoB's "Other trades" rows do (Megalomaniac weighs cluster notables as passive nodes). Grafts (3.27 trees) and tinctures are searched by the base type of the item in the slot (PoB's trade data has no category for them); a Wickerman slot (3.30 trees) returns the Viscera parts that fit it, ranked by `statWeights`, instead of a URL; cluster jewels have no weighted search. Read-only, takes a few seconds.
- `search_trade_mods` — find trade stat ids for a slot by text (`"life"`, `"fire resistance"`), for use in `requiredMods` / `weightAdjustments`; with `unique` it lists Watcher's Eye mods, Megalomaniac notables or Pearl of Tsoatha's support filters.

### More detail on arguments and replies

The tool definitions an assistant always has loaded are kept short. This list completes them and the notes above, by tool.

**What-ifs and searches**
- **`evaluate_changes` / `apply_changes`** apply a variant in this order: config, gems, items, flasks, nodes and masteries, main skill. Numbers are rounded to 2 decimals (4 significant digits below 1). A call may use at most 200 different node names; ids are not limited. A node name is looked up among the nodes the change can apply to (unallocated ones for `allocate`, allocated ones for `deallocate`). `base` is always the build as it is, so a variant with `mainSkill` shows the difference to the current main skill: compare such variants with each other, or add one with only `mainSkill` as the baseline. A mastery removed by the same variant's deallocations is refused, and so is `mainSkill` together with an item or node that may add or remove a granted skill group. PoE2: `levelChanged` `[{ change, from, to }]` lists gems whose kept level the new gem does not have (it gets its natural maximum).
- **`apply_changes`** also refuses gem changes in a group granted by an item or the passive tree. It returns `added` in the order the nodes joined the tree, `removed`, the `masteries` given an effect and the `mainSkill` / `statSet` when set.
- **`simulate_passive_change`** takes at most 50 nodes in each list. One allocation is answered by PoB's calculator; every other request is applied, recalculated and restored exactly.
- **`find_best_next_nodes`** gives per row `pointsCost`, `delta`, `deltaPerPoint`, `path` (tree side first) and `tradeoffs` (losses in damage when you optimise defence, and the other way round). Two kinds of what-if are capped per call, fewest points first: 8 that need a full recalculation (cluster jewel sockets, sockets holding a timeless or cluster jewel or one that grants something, nodes that grant a skill, a stat only a full recalculation gives), and 250 whose path changes nodes you already have (weapon-set nodes on PoE2). A PoE2 attribute node takes three what-ifs, one per attribute, unless you pass `attribute`. The nodes left out are in `skipped` with their points and the reason.
- **`find_worst_allocated_nodes`** gives `lossIfRemoved`, `pointsRefunded`, `lossPerPoint` and `removedNodes` (at most 25 listed; `removedNodeCount` is the total). Slow nodes are limited to 8 per call. They are picked by `minLossEstimate`, the largest loss among the measured nodes that would go with them; it is an estimate, not a bound. Nodes without an estimate are picked by the largest refund.
- **`plan_passive_points`**: each step has `node`, `path`, `points`, `pointsUsed`, `gain`, `gainPerPoint` and the focus stats `after` it; `nodeIds` lists all nodes in the order they join. `stoppedEarly` says why fewer points were used, `skippedSlow` counts nodes over the limit for full recalculations.
- **`plan_respec`**: `removed` and `added` are net, with `removedCount` / `addedCount`; `points` also has `refunded`, `spent`, `max` and `ascendancy`. A target equal to the tree gives `unchanged: true`. PoE2: kept nodes stay in their weapon set; two options of one choice are refused.
- **`preview_passive_tree`** replies `{ game, graph }`, and `proposals` when the call describes changes. It needs a loaded build, gives no stats and never changes the build or the active game.
  - **Graph.** `focus` takes 1-20 node ids or exact names; a name several nodes share uses at most the 3 closest to your tree, and `focusResolved` says so (`ambiguous`, `note`). `hops` (0-6, default 2, with `focus` 3) is how many links outwards from the focus, else from the allocated tree. `maxNodes` (10-400, default 160) caps the nodes: focus first, then the proposals' nodes, the allocated tree and its surroundings; `truncated`, `omittedCount` and `caveats` say what was left out. `includeAscendancy` (default true) shows your ascendancy's nodes. The graph has `nodes` (with positions; a small unallocated passive outside the focus and the proposals comes without `stats`, unless it is an attribute or choice node), `edges`, `clusters`, `points` (with `weaponSets` on PoE2), the class, ascendancy and tree version.
  - **A link is not permission.** An edge only says two nodes are connected on the map. Read each unallocated node's `reachable` (PoB has a path to it), `pathCost` (the points of that path, counted for this node on its own; left out when the node is unreachable) and `legalRefusal` (why allocating it is refused; left out when it is allowed). PoE2: in a graph-only call, or one with `proposals`, `weaponSet` picks the weapon set these are worked out for (`perspectiveWeaponSet`).
  - **One proposal or several.** The top-level `allocate`, `deallocate`, `masteries`, `attributes` or `target` make one proposal (`label: "Proposal"`). `attribute` and `keepAscendancy` only qualify such a change, and on their own are refused. In this shorthand `weaponSet` applies to the change, also one that only deallocates or switches attributes, and the graph is read from the main tree; `weaponSet` without any of those fields is not a proposal. `proposals` (1-6, each `{ label, steps }` with 1-10 steps of those same fields) compares alternatives, each starting from the current tree; pass one form or the other. A step removes first, then allocates. `target` (the whole tree to end up with, as in `plan_respec`) cannot share a step with other changes. `allocate` and `deallocate` hold at most 50 nodes each, `masteries` 20 entries, `attributes` 100 and `target` 300 nodes. `masteries` is PoE1 only; `weaponSet`, `attribute` and `attributes` are PoE2 only.
  - **Planner output.** A nonempty `applyChanges` of `plan_passive_points` / `plan_respec` goes straight in as the arguments of a single proposal. A plan that found no step returns an empty `allocate` list, which is refused as an empty change; a respec that changes nothing has no `applyChanges`. When a respec list has more than 50 nodes, pass the `target` you gave `plan_respec` instead.
  - **Each proposal** has `valid`; `points` (`before`, `after`, `net`, `spent`, `refunded`, `ascendancySpent`, `ascendancyRefunded`); `added` in the order of `joinOrder`; `removed` with a `reason` (`requested`, `dependent`, `weaponSetDisconnected`, `choiceReplaced`); `weaponSetChanged` (`from` / `to`, 0 = the main tree); `attributeChanged`; `masteries`; `routes` (the way PoB takes to each target, `pointsAdded`, `promotedFromWeaponSet`); `clusters` and `caveats`.
  - **Refusals and caveats.** A step PoB refuses gives `valid: false` with `refusals` and `failedStep`, no changes, and the other proposals are still previewed. An argument the game does not have, or weapon set 3 while it is locked, fails the whole call. Needing more points than the build has is not a refusal: it is a caveat, as are several equally short ways to a node, rebuilt cluster jewel passives and free passives.
  - **`applySteps`** are `{ tool, args }` calls (`allocate_nodes`, `deallocate_nodes`, `set_attribute_nodes` or `apply_changes`) to run in order. `args` names the `game` (for `apply_changes` beside `variant`, not in it). Each call is its own undo step. When a caveat says a step runs through a keystone or jewel socket next to weapon-set nodes, its calls may take another way or be refused.
  - **`render`.** `"none"` (default) returns the data only. `"file"` saves the map and returns `map: { path, bytes, title, proposals }`; `"html"` returns `map: { ..., inline: true }` and the HTML as a second text part, which is long. The map is one offline page with point budgets, a tab per proposal, Diff / Proposed / Current views, zoom, node search and details, and lists of changes, clusters, routes and the calls. `title` (up to 120 characters) names it. For a map the server also reads a faint outline of the whole tree (`includeBackground` inside the server); that is not a tool argument and is not in the reply. Files go to `<config dir>/maps/`, the newest 50 are kept, and none is written inside a PoB install.
- **`compare_items`** equips each candidate as `swap_item` would, so an off-hand or abyss jewels it cannot keep are emptied. With `activate: true` the result has `activated: true`, and the baseline is still the build as it is. `baseline.ignoredMods` names mod lines on the equipped item that Path of Building does not count (with a `note` explaining that baseline DPS and diffs leave them out), and each candidate's `ignoredMods` names its own. PoE2: a candidate that leaves more charms active than the build has charm slots gets an `error`; on projectile hit skills where PoB does not multiply DPS by `ProjectileCount`, `diff` includes `ProjectileCount` changes and `note` states the limitation when projectile count changes, exceeds 1, or projectile/arrow mods are ignored (`evaluate_changes` surfaces `baselineIgnoredMods` and the same DPS `note` when ranking by DPS).
- **`stat_weights`**: `delta` is the absolute change, `pct` the change in % of the present value. PoE2 has its own default pack of 43 lines (Spirit, deflection, block, stun threshold, recoup, extra damage, critical hits, skill levels; no suppression).
- **`suggest_upgrades`**: rows have `kind` (`gear`, `flask`, `treeJewel`, `abyssal`, `treeGated`; PoE2 also `charm`, `jewel`, `limb`), `parentSlot`, `active`, `currentItemName`, `empty`. `suggestedMods` weights are for FullDPS 1 + TotalEHP 0.5 and are listed by what a typical roll gains. At most 16 tree jewel sockets are measured per call. PoE2: emptying a belt is measured with the charms past the remaining charm slots turned off (the row says so).

**Gems**
- **`swap_gem`**: the new gem keeps the old one's level, quality and corruption unless given. PoE2: `levelChanged` as above, and `supersedes` / `supersededBy` name supports of the same family that it replaces or that replace it.
- **`compare_supports`**: the weakest support is the enabled one whose removal costs the least CombinedDPS. Candidates go in at level 20 / quality 20 (PoE2: their one level, quality 0).
- **`evaluate_gem_levels`**: a level PoB refuses has an `error` and null `dps`. A PoE2 support has one level and gets `[1]` with a `note`.
- **`find_optimal_links`**: up to 330 combinations of the best `topN` supports are all tried; beyond that the search tries the best ones and improves them by swapping pairs, at most 550 combinations. Awakened gems are left out. Supports go in at their natural maximum level, at most 20 (3 for Empower), quality 20. `search` says how the search ran, `singleSupportDPS` lists each support alone, `topAlternatives` the next best combinations with their `speed`, and `mainGroup` the group that was replaced. PoE2: supports go in at their one level and quality 0. The search never combines two supports of a family, refuses locked ones that do, and also tries the other members of each chosen family (`search.familySwapsEvaluated`). A disabled skill gem is evaluated as enabled, without its corruption (`note`). A meta gem is refused as `activeSkill`. `lineageConflict` lists lineage supports that another group also uses (PoB allows one of each).
- **`get_skill_breakdown`** `calcs` holds the numbers of the calculation behind the reported stats, for the main group only (another group gets a `note`). The Calcs tab's own selection in Path of Building does not matter. A field Path of Building has no value for is left out.
  - `skill`: `id`, `name`, `part`, `group`, `activeSkill`; PoE2 also `statSet` (`index`, `label`) and `weaponSet`.
  - `level`: `baseLevel` (the gem's own, or the one a support-granted skill takes over), `uncappedLevel` (with every bonus), `effectiveLevel` (the level used), `maxLevel` (the highest the skill has), `atLevelCap`, and `excessLevels` when levels are lost past it. A skill with only one level (`maxLevel` 1) uses it whatever its gem levels are.
  - `damage` has up to three channels that never share a factor. `hit`: `speed`, `critChance`, `critMultiplier`, `hitChance`, `averageDamage` (crits and hit chance included), `dps`, and `types` (`offHandTypes` for a second weapon); on PoE2, `hit` also reports `dpsMultiplier` and `quantityMultiplier` when not 1, plus `projectileCount`, `projectilesCountedInDps` and a `note` on projectile hit skills when PoB does not multiply DPS by `projectileCount` (preserving PoB's exact numbers without guessing overlap or copied/secondary projectile effects). `dot`, the skill's own damage over time: `instanceDps`, `dps`, `types`. `ailments`: `dps` and `effMult` of `Bleed`, `Poison` and `Ignite`.
  - Each entry of `types`: `base` × (1 + `incPct` / 100) × `moreMult` × the other factors shown = `result`. For a hit, `result` is the average non-critical hit after the enemy's mitigation; for `dot` it is damage per second. The other factors are `effMult` (the enemy) and, left out when they are 1, `dotMulti` (`dot` always shows it), `auraMult`, `conversionMult` (PoE1: the part not converted away), `hitMult` (double and triple damage, warcries), `rollMult` (lucky hits, more minimum or maximum damage) and `roundingMult` (Path of Building rounds the minimum and maximum hit to whole numbers; shown from 0.05% on). `convertedFrom` names the types whose damage was converted to or gained as this one directly, only those that added some: with all lightning damage converted to cold, chaos damage gained from cold names `Cold`, not `Lightning`. On PoE2 it names the type itself when that type gains extra damage of its own type. On PoE1 converted damage also has the modifiers of the types it came from, so no single product gives it: such an entry has a `note` and no factors.
  - `enemy`: per channel (`hit`, `dot`, and `offHandHit` for the second weapon's `offHandTypes`, as armour counts against each hand's own hit) and type `resist` (for physical damage its damage reduction), `penetration`, `effectiveResist` when it is another number, `takenIncPct`, `takenMoreMult` and `effMult`; `curses` are those that apply, not conditions switched on in the config.
  - `buffs` and `debuffs`: `names`, at most 30, and `more`.
  - `affinities` (PoE2): one row per Affinity bonus on the equipment, with `tag`, `count` (equipped items with a modifier of that tag), `threshold`, `active`, the `slots` that count, the item it is on and Path of Building's name, type and value of the bonus.
  - `note` says why there are no numbers: a minion's damage, a skill without damage, a skill Path of Building does not calculate, or a group without an enabled active skill.
- **`lookup_gem`** on PoE2 adds `gemType`, `family` / `familyIds`, `tier` (Pierce II = 2), `gemTier`, `weaponRequirements`, `isLineage`, `isMeta`, `statSets` and `spiritReservation`. `list_skill_groups` and `get_skill_breakdown` show the same fields where they apply, plus `superseded`, `corrupted` / `corruptLevel` and the chosen `statSet`; `errMsg` is PoB's own complaint about a gem.
- **`lookup_gem`** looks for a gem of that exact name, then for a skill only an item or a passive grants, then for a gem by abbreviation. A granted skill has `grantedSkill: true`, `grantedBy` (`"item"` or `"tree"`), and `triggered` / `uniqueTriggered` when something triggers it. Most PoE1 ones have no gem entry in Path of Building: they come without tags, requirements and `naturalMaxLevel`, and their `stats` are for `statsLevel` (20, or the highest level Path of Building has). A PoE2 one with a gem entry is described at its `naturalMaxLevel`, or at a `statsLevel` chosen the same way when Path of Building does not have it at that level (`spiritReservation` is then for `statsLevel` too). The item decides the real level. When several granted skills share a name, the error lists their effect ids; pass one as `name`. `sameName` lists further effect ids of that name. Monster and minion skills are not found, and no tool that changes gems accepts a granted skill.
- **`create_socket_group`**: the level defaults to 20 on PoE1 and to the gem's natural maximum on PoE2, the quality to 0. PoE2 `warnings`: a lineage support used more than once, or more skill groups than skill slots.

**Items and slots**
- **`list_equipped_items`** / **`get_item_in_slot`** / **`list_valid_slots`**: the Wickerman slots (`Head`, `Body`, `Arm`, `Leg`) show only on 3.30 trees and `Graft 1` / `Graft 2` only on 3.27 trees. An item in a slot PoB hides on this tree is listed with `hidden: true` and a note saying whether PoB still counts it; `unequip_item` removes it. Equipped items with mod lines Path of Building does not count include `ignoredMods` (omitted when empty). A mod's `range` is the unrolled range, before catalysts, corruption and other scaling. PoE2 rows have a `kind` (`gear`, `flask`, `charm`, `gearJewelSocket`, `treeJewel`, `treeCharmSocket`), and items list `runeSockets` / `runes` (one per socket, `"None"` when empty), `jewelSockets`, `charmSlots`, `spirit`, and `sanctified` / `twiceCorrupted` / `desecrated` when set.
- **`set_weapon_set`** returns `selectedWeaponSet` (your choice) and `effectiveWeaponSet` (what PoB counts). They differ when a PoE2 main skill is tied to one weapon set.
- **`swap_item`**: the replaced item stays in the build's item list, unequipped, until you undo, reset or load a build. Viscera text copied from the game starts with `Item Class: Viscera` and needs no `Rarity:` line. PoE2 text may start with an `Item Class:` line and carry `Sockets: S S` with `Rune:` lines, `Sockets: J`, `Charm Slots:` and `Spirit:`.
- **`get_item_text`** uses PoB's default quality (20 for armour and weapons). PoE2 weapon and armour bases come with every rune socket the base can have.
- **`list_item_mods`**: `tier` 1 is the best of `tiers` in its family, whatever the item level. Delve and harvest mods are left out too, and desecrated mods on PoE2. `prefixLimit` / `suffixLimit` are those of a rare item.
- **`build_item`** lists each affix with its tier, and `warnings` for lines PoB does not model.

**Passive tree and character**
- **`get_passive_tree`** `masteries` adds `masteryOptions`: per mastery node its id, name, whether it is `allocated`, the chosen `effect`, the `points` it would cost or `reachable: false`, and its `options`. A name lists at most 12 masteries, allocated ones first, then the cheapest.
- **`get_passive_tree`** `nodes` adds `nodeLookup`, one entry per `request` with the matching `nodes` by id: `id`, `name`, `type`, `allocated`, `stats`, `ascendancyName`, the anoint `recipe`, and on PoE2 `weaponSet`, `attribute` or `choice` with the `options` there are (PoE1 masteries list their effects there). Everything reads as the build has it, so a tattoo, a timeless jewel or a choice shows its own stats, with the tree's name in `treeName`; both names find the node. A name lists every node that has it, sorted by id. At most 20 are listed: when more match, others are left out before allocated ones, and `more` counts what is left out. `onTree: false` marks passives that are not on the tree itself, such as cluster jewel notables. A request that matches nothing has a `reason`, for example an id of another tree version.
- **`allocate_nodes`** takes at most 50 nodes and 20 masteries, masteries after the nodes. A request of only masteries that already have their effect is `unchanged`. PoE2: `weaponSetChanged` lists weapon-set nodes that a main-tree path moved to the main tree, `attributeChanged` attribute nodes that the allocation switched, `removed` nodes of another option of a choice.
- **`convert_tree_to_latest`** returns `lostNodes`, `changedNodes` (renamed), `droppedMasteries` and `droppedTattoos`. PoE2 has `droppedAttributeChoices` (with `droppedAttributeChoiceCount` and `droppedAttributeChoicesOmitted`) instead of tattoos, `campaignNote` when the new tree holds the campaign rewards as nodes, and `classChanged` / `ascendancyChanged` when the new tree lacks the class or ascendancy.
- **`set_character_level`** and **`set_ascendancy`** report `unchanged` when nothing changes. The level turns off PoB's automatic level, so it stays when passives change; the enemy level in the calculations follows it. Bloodlines need a 3.25 or newer tree.

**Comparisons, trade and configuration**
- **`compare_builds`**: `delta` is b - a and `pct` is in % of a. `calcs` has `skill` and `level` of both sides and, as `{ a, b }`, only the `damage` and `enemy` values (as in `get_skill_breakdown`) that differ, rounding (`roundingMult`) aside; a channel or type one side lacks is null there. `curses`, `buffs`, `debuffs` and `affinities` list what one side alone has (`onlyA`, `onlyB`), `affinities` also bonuses with another item count (`changed`). When the main skills differ, `note` says so and each side has its own `damage` instead. The block has at most 6,000 characters: long lists are cut (`more`), then parts are left out (`omitted`). PoE2: `meta` has the `weaponSet` each main skill uses, `tree.points` counts the shared passives plus the largest weapon set, `weaponSetChanges` / `attributeChanges` list nodes both builds have in another weapon set (null: the main tree) or with another choice, `granted` marks passives given by items, rune sockets are `S` in `sockets`, and `runes` `{ a, b }` shows different runes.
  - Items: mod lines have the value Path of Building counts (roll, catalyst, corruption), `{disabled}` marks a line switched off. A row for a passive-tree jewel (`Tree jewel <id>`) has `applySlot` (`Jewel <id>`), the slot `swap_item` and `evaluate_changes` take. `includeItemText: true` adds `itemText` (`{ a, b }` on a changed slot, one text on a slot filled on one side). A reply holds at most 30,000 characters of it; an item that does not fit, or whose row was cut from a long list, is left out whole and its slot is in `itemTextOmitted`. PoE2: `affinityTags` are the tags an item counts for in "Affinity" bonuses.
  - Tree: `normalNodes` groups small nodes with the same name and stats (`count`, `ids`: at most 30), and `statChanges` lists nodes both builds have whose stats differ (`a`, `b`; `nameB` when b calls the node something else), including a mastery whose effect a runegraft replaces.
  - Gems: a changed group can show `includeInFullDPS`, `mainActiveSkill` (the active skill selected in the group) and on PoE2 `set1` / `set2` / `set3` (enabled for that weapon set), each `{ a, b }`.
- **`generate_trade_search`**: `statWeights` default to FullDPS 1 and TotalEHP 0.5. PoB's query holds at most 36 filters; mods you set with `weightAdjustments` always keep their place. An influence is required on the item; PoB 2.68 and newer give it no weight. Scourge mods are weighed by default only in Standard and Hardcore; eldritch implicits exist on body armour, helmets, gloves and boots, talisman implicits on amulets. A weapon slot of the set the build does not use is refused, because every mod there would weigh 0. PoE2: an empty `Flask 1` / `Flask 2` is weighed on a blank flask (`testBase`).
- **`search_trade_mods`**: for single PoE1 resistances and attributes the pseudo total comes first (`preferred: true`) and the others name it in `preferredTradeId`. PoE2 lists rune mods as type `Rune`, and pseudo ids only work in `requiredMods`.
- **`get_config`** `detail: "campaign"` (PoE2) also shows `ignoredOptions`: saved campaign options that this PoB version ignores.
- **`diagnose_build`** on PoE2 also reports switched-off campaign rewards, equipment that does not count, Spirit or Mana reserved past the pool, a missing evade, deflect or block chance, and a stun threshold no higher than maximum Life.
- **`export_build`** returns the summary, XML or code as its first text part and `{ "game": ... }` as the second.
- **`snapshot_and_compare`** keeps stats only (no items or tree), until a build is loaded or reset, or the engine is reloaded.

## Setup

This server requires:

1. **Path of Building** for your game, installed locally: Path of Building Community for Path of Exile 1 (<https://pathofbuilding.community/>; Windows default `%APPDATA%\Path of Building Community\`), and/or Path of Building Community (PoE2) for Path of Exile 2 (<https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2>; Windows default `%APPDATA%\Path of Building Community (PoE2)\`).
2. **Node.js 20+** (includes npm), and **Git** on your `PATH`.
3. **LuaJIT (5.1 ABI)**, installed separately — the Windows PoB installer does **not** include `luajit.exe` (see [`README.md`](./README.md#prerequisites) for install commands).

### Install

The server is not published on the npm registry; npm installs it from GitHub into a folder of its own and builds it there. Run this in PowerShell (Windows) or a terminal (macOS, Linux):

```bash
npm install --prefix "$HOME/pob-mcp-server" --allow-git=root github:DaAwesomePwner/PathOfBuilding-MCP
```

To run the server in your MCP client, add this to `claude_desktop_config.json` (Claude Desktop: **Settings → Developer → Edit Config**). Write the full path to `server.js`; on macOS it is `/Users/you/pob-mcp-server/node_modules/pob-mcp-server/dist/server.js`, on Linux `/home/you/…`:

```json
{
  "mcpServers": {
    "pob": {
      "command": "node",
      "args": ["C:\\Users\\you\\pob-mcp-server\\node_modules\\pob-mcp-server\\dist\\server.js"],
      "env": {
        "POB_PATH": "C:\\Users\\you\\AppData\\Roaming\\Path of Building Community"
      }
    }
  }
}
```

For Claude Code, run:

```bash
claude mcp add --scope user pob -- node "$HOME/pob-mcp-server/node_modules/pob-mcp-server/dist/server.js"
```

(To set env vars, add each as `--env POB_PATH=...` **before** `--scope user`, not directly before the name `pob`.)

**Update:** run the install command again and restart the client. **Remove:** `claude mcp remove --scope user pob` or delete the `"pob"` entry from the Desktop config, then delete the `pob-mcp-server` folder in your home folder. [`README.md`](./README.md#quick-start) covers `cmd.exe`, a `node` that Claude Desktop cannot find, and the other details.

`POB_PATH` (and `POB2_PATH` for Path of Exile 2) is optional. Paths resolve per game as **env var → saved config → auto-detect** (standard install folder, the installer's registry entry, common LuaJIT locations, `PATH`). If nothing is found the server still starts: just tell Claude where PoB is installed and it calls `configure_pob_path`, which saves the path to `%APPDATA%\pob-mcp-server\config.json` (macOS `~/Library/Application Support/pob-mcp-server/`, Linux `~/.config/pob-mcp-server/`).

Quit Claude Desktop completely and start it again. You should see `pob` appear in the MCP tools indicator and 66 tools become callable. Ask *"which Path of Building version are you using?"* — Claude calls `get_engine_info`.

### Environment variables

| Var | Default | What it does |
|---|---|---|
| `POB_PATH` | saved config, then autodetect | Your Path of Building Community install (the directory containing `Launch.lua` and `Modules/Build.lua`, or a source clone with them under `src/`). |
| `POB2_PATH` | saved config, then autodetect | Your Path of Building Community (PoE2) install, with the same layout rules. |
| `LUAJIT_PATH` | saved config, then autodetect | The `luajit` binary, or a folder containing it (used by both games). |
| `POB_MCP_CONFIG_DIR` | per-user config dir | Where `config.json` lives (tests point it at a temp dir). |
| `POB_TIMING` | unset | Set to `1` to log every Lua command's wall time to stderr (useful for performance debugging). |

### Verify (local checkout)

If you've cloned this repo for development:

```bash
npm install
npm run build
npm run typecheck        # tsc --noEmit
npm run test:paths       # unit tests, no PoB needed
npm run test:startup     # starts dist/server.js unconfigured, then configure_pob_path / reload_engine (needs PoB for the last part)
npm run test:bridge      # Lua bridge end-to-end (needs POB_PATH + luajit)
npm run test:poe2-core   # the same for Path of Exile 2 (needs POB2_PATH + luajit)
npm run test:all         # full suite, in parallel, ~2.5 min
```

Tests print `SKIPPED:` and exit 0 when no PoB install is found or luajit is missing.

## A typical session

A user prompt to Claude like *"Here's my build code: `eNrtPGtv28b...` — what's the weakest item and what should I look for?"* triggers something like this under the hood:

1. `load_build({ source: "eNrtPGtv28b..." })` — Claude pastes the code in.
2. `get_stats({})` — sanity check on baseline stats.
3. `diagnose_build({})` — see if anything jumps out (uncapped resist, low EHP, bad mana, etc.).
4. `suggest_upgrades({})` — every slot ranked by what a realistic better item would add, plus PoB's trade-weighted mods for the 3 highest-priority slots (~5 s; ~10 s on a large PoE2 build).
   `stat_weights({})` — what a typical roll of each common mod is worth to this build.
5. `list_equipped_items({})` — pull mod text on the slot it flagged.
6. Claude reasons about *what mods* would help and replies with a prioritized recommendation.

For an interactive iteration loop:

1. Claude proposes an upgrade — say a new chest with `+life`, `+%life`, and high evasion.
2. User pastes the proposed item text.
3. Claude calls `compare_items({ slot: "Body Armour", items: [user_text, current_text] })` — ranked diff with no permanent change.
4. If user wants to commit it, Claude calls `swap_item({ slot, itemText })`. `undo_last_change` rolls back if needed.

To try many ideas at once, use `evaluate_changes`. For example, *"which of these is worth it: Elemental Focus instead of my first support, the notable Coordination, a new ring, dropping my second ring, or power charges?"*:

```
evaluate_changes({
  variants: [
    { label: "Elemental Focus", gems: [{ op: "set", group: 5, index: 1, name: "Elemental Focus" }] },
    { label: "Coordination", allocate: ["Coordination"] },
    { label: "new ring", items: [{ slot: "Ring 1", itemText: "Rarity: RARE\nProbe Ring\nCoral Ring\n..." }] },
    { label: "no ring 2", items: [{ slot: "Ring 2", unequip: true }] },
    { label: "power charges", config: { usePowerCharges: true } }
  ],
  stats: ["CombinedDPS", "TotalEHP", "Life"]
})
```

The reply is one compact table, sorted by the CombinedDPS change (on the OccVortex test build, numbers rounded to 2 decimals):

```json
{"rankBy":"CombinedDPS","order":"desc","base":{"CombinedDPS":975099.75,"TotalEHP":54887.63,"Life":6728},
 "evaluated":5,"failed":0,"fallbacks":0,"results":[
 {"index":0,"label":"Elemental Focus","value":1019330.12,"delta":{"CombinedDPS":44230.37,"TotalEHP":0,"Life":0}},
 {"index":1,"label":"Coordination","value":985679.11,"delta":{"CombinedDPS":10579.37,"TotalEHP":340.83,"Life":0},"pointsAdded":1},
 {"index":2,"label":"new ring","value":975099.75,"delta":{"CombinedDPS":0,"TotalEHP":-1071.53,"Life":303}},
 {"index":3,"label":"no ring 2","value":975099.75,"delta":{"CombinedDPS":0,"TotalEHP":-6039.59,"Life":-345}},
 {"index":4,"label":"power charges","value":975099.75,"delta":{"CombinedDPS":0,"TotalEHP":0,"Life":0}}]}
```

Nothing was changed. To keep a winner, pass that variant to `apply_changes` (one undoable step, the same numbers), or commit single changes with `swap_item` / `unequip_item`, `set_config` or `allocate_nodes` (each undoable). Rank by something else with `rankBy: "TotalEHP"` (`order: "asc"` puts the smallest first). A variant PoB refuses (unknown node or gem, a node name several nodes share, an item that does not fit the slot, a bad config key) comes back last with its `error` instead of failing the call.

To rank by several stats at once and keep only variants that meet your requirements, add an `objective` and `constraints` (instead of `rankBy`):

```
evaluate_changes({
  variants: [ ...same variants... ],
  objective: { weights: { CombinedDPS: 1, TotalEHP: 0.5 } },   // score = Σ weight × (change / |base|)
  constraints: [{ stat: "Life", min: 6728 }, { stat: "FireResist", min: 75 }],
  onlyPassing: false
})
```

Each row gets a `score`; variants that break a constraint carry `violates` (e.g. `"Life 6383 < 6728"`), come after every variant that passes (ranked by score among themselves), and are counted in `violating`. `onlyPassing: true` drops them from `results`. Use `mode: "absolute"` to weight raw deltas instead of relative change, and a negative weight to penalise a stat.

Masteries and the main skill work the same way. *"Which Life Mastery effect is best for me, and what would my tree do for Cold Snap instead of Vortex?"*:

```
get_passive_tree({ masteries: ["Life Mastery"] })
// masteryOptions: [{"id":2841,"name":"Life Mastery","allocated":true,"effect":64381,"options":[
//   {"effect":64381,"stats":"10% more Maximum Life if you have at least 6 Life Masteries allocated"},
//   {"effect":47642,"stats":"+50 to maximum Life","takenBy":12382},
//   {"effect":31822,"stats":"You count as on Low Life while at 55% of maximum Life or below"}, ...]}, ...]
evaluate_changes({
  variants: [
    { label: "low life", masteries: [{ node: 2841, effect: 31822 }] },
    { label: "full life", masteries: [{ node: 2841, effect: "Full Life while at 90%" }] },
    { label: "cold snap", mainSkill: { group: 2, activeSkill: 2 } }
  ],
  rankBy: "Life"
})
```

An effect is given by id or by text (a whole effect, one of its lines, or a part only one effect has); each effect can be chosen on one mastery only, so one another mastery has (`takenBy`) is refused. Keep a choice with `apply_changes` or `allocate_nodes({ masteries: [{ node: 2841, effect: 31822 }] })`; `mainSkill` in `apply_changes` sets the main skill as `set_main_skill` does.

To try an item that does not exist yet, let PoB write it instead of typing item text:

```
list_item_mods({ base: "Vaal Regalia", query: "resistance", affix: "suffix", includeCrafted: true })
build_item({ base: "Vaal Regalia", name: "Test Robe", mods: ["+110 to maximum Life", "FireResist7", "+(42-45)% to Cold Resistance"],
             crafted: ["+20% to Lightning Resistance"] })
// -> { text: "Rarity: RARE\nTest Robe\nVaal Regalia\n...", mods: ["+110 to maximum Life", "+45% to Fire Resistance", ...],
//      affixes: [{ id: "IncreasedLife7", tier: 6, tiers: 13, ... }, ...] }
get_item_text({ unique: "Kaom's Heart" })   // -> { text: "Rarity: UNIQUE\nKaom's Heart\nGlorious Plate\n..." }
compare_items({ slot: "Body Armour", items: [<build_item text>, <get_item_text text>] })
```

A mod that cannot roll on the base (`LocalIncreasedPhysicalDamagePercent1` on body armour), a fourth prefix, two mods of one group or a tier above the item level is refused with the reason.

To see which unique or anoint would help most, let the server try them all:

```
find_best_for_slot({ slot: "Amulet", kind: "anoint", limit: 5 })
// -> { equipped: { name, base, anoint: { name: "Prodigal Perfection", recipe: "...", worth: { delta: 43254.99, pct: 4.44, ... } } },
//      results: [{ name: "Divine Judgement", recipe: "Sepia Oil + Teal Oil + Black Oil", delta: 16863.14, pct: 1.73, ... }, ...], leftOut: [...], use: "..." }
get_item_text({ slot: "Amulet", anoint: "Divine Judgement" })   // -> { text } for swap_item
```

To shop for an upgrade on the trade site:

1. `generate_trade_search({ slot: "Helmet", league: "Standard" })` — returns `url` plus the weighted `filters` (`weight` ≈ stat-score gain per point of the mod) and `minWeightedSum` (half the current helmet's estimated value).
2. PoB scores already-capped stats as 0, so if the current helmet carries 40% fire resistance the search would happily replace it with none. Claude finds the id with `search_trade_mods({ slot: "Helmet", query: "fire resistance" })` and calls again with `weightAdjustments: [{ tradeId: "pseudo.pseudo_total_fire_resistance", weight: 2 }]`, or makes it a hard requirement with `requiredMods: [{ tradeId: "pseudo.pseudo_total_fire_resistance", min: 35 }]`.
3. The user opens the returned URL; results are sorted by weighted sum, best first.

To see what the community does differently, collect a few builds first (copy each one's PoB code, for poe.ninja with its "Path of Building" button), then compare:

```
add_sample_builds({ sample: "RF Chieftain", builds: [
  { source: "eNrtW...", label: "ninja #1" },
  { source: "https://pobb.in/abc123", label: "guide build" },
  { source: "eNqVV...", label: "ninja #3" } ] })
// -> { sample: "RF Chieftain", count: 3, added: [{ id: "3fa91c0b72de", label: "ninja #1", class: "Marauder", ascendancy: "Chieftain",
//      mainSkill: "Righteous Fire", level: 97 }, ...], duplicates: [], failed: [] }
load_build({ source: <your build> })
community_gap_report({ sample: "RF Chieftain", minShare: 0.5 })
// -> { sample: { size: 3, used: 3, mainSkillMatched: 3, ... }, rankBy: "CombinedDPS", base: {...},
//      gear: [{ kind: "item", name: "Doomsower", slot: "Weapon 1", share: 0.67, count: 2, measured: true, delta: 41230, pct: 8.4,
//               best: { delta: 41230, from: { build: "3fa91c0b72de", label: "ninja #1", slot: "Weapon 1" }, replaces: "Corroded Blade", offHand: "Rise of the Phoenix" },
//               median: 38900, note: "The delta includes the source build's off-hand (Rise of the Phoenix) in Weapon 2: copy both with list_samples ..." }, ...],
//      tree: [{ kind: "notable", name: "Heart of Flame", share: 1, measured: true, delta: 5120, points: 2, perPoint: 2560, apply: { allocate: [...] } }, ...],
//      gems: [{ kind: "support", name: "Increased Duration", share: 1, measured: true, delta: 9800, best: { delta: 9800, replaces: "Swift Affliction" },
//               apply: { gems: [{ op: "set", group: 1, index: 3, name: "Increased Duration", level: 20, quality: 20 }] } }, ...],
//      settings: [...], more: {...}, uncommon: {...}, notes: [...] }
apply_changes({ variant: <the tree or gems row's apply> })      // one undoable step
list_samples({ sample: "RF Chieftain", build: "3fa91c0b72de", slot: "Weapon 1" })   // -> item.itemText (best.from.slot)
list_samples({ sample: "RF Chieftain", build: "3fa91c0b72de", slot: "Weapon 2" })   // the off-hand the row's note names
apply_changes({ variant: { items: [{ slot: "Weapon 1", itemText: <Weapon 1 text> }, { slot: "Weapon 2", itemText: <Weapon 2 text> }] } })
```

A Weapon 1 row is measured together with its build's off-hand (`best.offHand`; `"empty"` means Weapon 2 was emptied), so copy both slots as above; the row's `slot` is the slot as your build names it (`Weapon 1 Swap` while weapon set 2 is in use). Rows are ranked by the change of `rankBy` (default `CombinedDPS`; `objective` ranks by a weighted score, with `delta` then the score), tree rows by gain per passive point. A gap is measured as if you took the sample's version: gear is tried as up to 5 copies from the sample in that slot (`median` is over the copies, `best.from` says which build and slot to read the text from), supports replace each support of your main group, tree nodes come with their path. Nothing is applied, so the build stays as loaded until you commit a row. `filter: { ascendancy: "Chieftain", minLevel: 95 }` narrows the sample first; `uncommon` lists what you use that fewer than 10% of the sample does. `list_samples` / `remove_sample_builds` manage the saved samples; the same build added twice (same XML) is reported under `duplicates`.

## Creating a build from scratch

With no build to load, Claude can start from a blank one and build it up with the committed tools (each undoable, and kept by `export_build`):

```
new_build({ className: "Witch", ascendancy: "Elementalist", level: 90 })
plan_passive_points({ points: 20 })            // or find_best_next_nodes; nothing is committed yet
allocate_nodes({ nodes: [<ids from the plan>, "Shaper of Flames"] })   // passives and ascendancy notables
create_socket_group({ gems: [{ name: "Fireball" }, { name: "Spell Echo" }, { name: "Elemental Focus" }], setAsMain: true })
build_item({ base: "Vaal Regalia", mods: ["+110 to maximum Life"], crafted: ["+20% to Fire Resistance"] })
swap_item({ slot: "Body Armour", itemText: <build_item text> })
set_config({ options: { enemyIsBoss: "Pinnacle" } })
get_stats({ stats: ["CombinedDPS", "Life", "EnergyShield"] })
export_build({ format: "code" })               // paste into PoB, or back into load_build
```

`set_character_level` and `set_ascendancy` change the level or the ascendancy later; `reset_build` goes back to the blank build. A class or ascendancy name PoB does not have is refused with the list of choices.

## A Path of Exile 2 session

The same tools work on Path of Exile 2 builds through Path of Building Community (PoE2). If the server does not find it (`%APPDATA%\Path of Building Community (PoE2)` on Windows, or `POB2_PATH`), the first PoE2 call says so and Claude asks for the folder:

```
configure_pob_path({ pobPath: "C:\\Users\\you\\AppData\\Roaming\\Path of Building Community (PoE2)" })
// -> { game: "poe2", ... }   (game comes from the folder; the PoE1 entry in config.json is kept)
```

Load a PoE2 build the usual way. The build's XML says which game it is, so no `game` is needed, and from then on calls without `game` run on the PoE2 engine:

```
load_build({ source: "<a PoE2 build code or pobb.in link>" })
// -> { status: "loaded", class: ..., ascendancy: ..., game: "poe2" }
get_stats({ categories: ["defense", "resources"] })     // deflection, evade chances, Spirit, ...
diagnose_build({})                                      // resistances against PoB's maximum, Spirit, avoidance
```

**Passive tree: weapon sets and attributes.** Weapon-set passives count only while that weapon set is in use and are paid from its own points; "+5 to any Attribute" nodes need a choice.

```
get_passive_tree({})                                    // summary.weaponSets: points per set; nodes carry weaponSet / attribute
find_best_next_nodes({ weaponSet: 1, optimizeFor: "CombinedDPS" })
allocate_nodes({ nodes: [<id>], weaponSet: 1, attribute: "dex" })   // the path's attribute nodes get Dexterity
set_attribute_nodes({ nodes: [{ node: <attribute node id>, attribute: "int" }] })   // PoE2 only; one undo step
evaluate_changes({ variants: [
  { label: "set 2 notable", allocate: [<id>], weaponSet: 2 },
  { label: "str instead", attributes: [{ node: <allocated attribute node id>, attribute: "str" }] } ] })
```

Keystones, jewel sockets and ascendancy nodes go on the main tree only, as in PoB. `masteries` and `includeMasteries` are PoE1 only and are refused here.

**Charms and flasks.** `Flask 1` holds a Life flask and `Flask 2` a Mana flask; `Charm 1`-`Charm 3` are turned on and off like flasks:

```
list_valid_slots({})                                    // charm slots with active; gear jewel sockets "<slot> Jewel Socket N"
set_flask_active({ slot: "Charm 2", active: true })     // undoable
compare_items({ slot: "Charm 2", items: [<charm text>, <charm text>], activate: true })
```

Path of Building counts only as many active charms as the build has charm slots (the belt's Charm Slots), the first ones by slot. So a what-if that ends with more charms active than that is refused (turn one off in the same variant), the search tools are refused while the build itself is over the limit, and a committed change that leaves too many active is kept with a `note`. When a change lowers the number of charm slots, Path of Building 0.27 empties the extra ones; the `note` names them and undo puts them back.

**Skills.** Supports have one level and PoB applies one support per family in a group (the later one; the earlier is marked `superseded`):

```
list_skill_groups({})                                   // families, superseded, statSets / statSet, spiritReservation
compare_supports({ skillGroupIndex: 2, candidates: ["Pierce II", "Chain I"] })   // a same-family candidate replaces its family mate
set_main_skill({ group: 2, statSet: "Beam" })           // an active gem's stat set, by label or index
find_optimal_links({ activeSkill: "Lightning Arrow", availableSlots: 6 })   // at most 6: the skill gem and 5 supports
```

**Items and trade.** `build_item` takes rune sockets and runes or soul cores by Path of Building's names; PoE2 has no influences or crafting bench:

```
build_item({ base: "Recurve Bow", mods: [...], runes: ["Storm Rune", "Storm Rune"] })
generate_trade_search({ slot: "Helmet", league: "Standard" })   // url: https://www.pathofexile.com/trade2/search/poe2/Standard?q=...
generate_trade_search({ slot: "Charm 1", league: "Standard", weightAdjustments: [{ tradeId: <id from search_trade_mods>, weight: 1 }] })
```

Flask and charm mods move few or none of the stats Path of Building weighs, so those searches usually need `weightAdjustments`. A Belt search keeps your belt's charm slots on every tested item and does not weigh Charm Slot mods.

**Both games in one session.** Each game keeps its own loaded build, undo history and engine. Pass `game` to reach the other one; a build-changing call with an explicit `game` also makes it the active game:

```
get_stats({ game: "poe1" })                             // reads the PoE1 build; the active game stays PoE2
allocate_nodes({ game: "poe1", nodes: ["Coordination"] })   // the active game is now PoE1
undo_last_change({})                                    // undoes that PoE1 allocation
```

A tool or argument the call's game does not have is refused with the game to pass, e.g. `set_attribute_nodes is PoE2 only; the active build is PoE1 — pass game: 'poe2' …`. The server is tested against PoB-PoE2 v0.28.0.

## Previewing passive tree changes

`preview_passive_tree` answers "where would those points go, and what would I lose?" before anything changes. The examples are tool calls as an MCP client sends them; they work on a new Shadow (`new_build` with `{ "game": "poe2", "className": "Shadow", "ascendancy": "Assassin", "level": 90, "treeVersion": "1_0" }`).

**Look around some nodes.** No changes, so the reply is only `graph`. On PoE2 `weaponSet` says which set the `pathCost` values are for (leave it out on PoE1):

```json
{
  "name": "preview_passive_tree",
  "arguments": { "focus": ["Shadewalk", "Nimble Hands"], "hops": 2, "weaponSet": 1 }
}
```

**Preview a plan and save its map.** Ask the planner first:

```json
{
  "name": "plan_passive_points",
  "arguments": { "points": 4, "optimizeFor": "Evasion" }
}
```

When the plan found at least one step, its `applyChanges` object is the preview's arguments; add `render` to get a map. The same shorthand works for node names you pick yourself:

```json
{
  "name": "preview_passive_tree",
  "arguments": { "allocate": ["Nimble Hands"], "render": "file" }
}
```

The reply has the route with its point cost in `proposals[0]`, the calls to make it in `applySteps`, and the file in `map.path`. Open that file in a browser.

**Compare weapon-set splits (PoE2).** Each proposal starts from the current tree and runs its steps in order. The last one adds an attribute node and says which attribute it gets:

```json
{
  "name": "preview_passive_tree",
  "arguments": {
    "title": "Weapon-set split",
    "render": "file",
    "proposals": [
      {
        "label": "Nimble Hands in set 2",
        "steps": [
          { "allocate": ["Shadewalk"] },
          { "allocate": ["Nimble Hands"], "weaponSet": 2 }
        ]
      },
      {
        "label": "Nimble Hands shared",
        "steps": [
          { "allocate": ["Shadewalk"] },
          { "allocate": ["Nimble Hands"] }
        ]
      },
      {
        "label": "Set 2, then Intelligence in set 1",
        "steps": [
          { "allocate": ["Shadewalk"] },
          { "allocate": ["Nimble Hands"], "weaponSet": 2 },
          { "allocate": [5702], "weaponSet": 1, "attributes": [{ "node": 5702, "attribute": "int" }] }
        ]
      }
    ]
  }
}
```

To keep an alternative, run its `applySteps` in order; `undo_last_change` undoes them one call at a time.

## Important behavior to know

- **All work is serial**, per game. If you ask Claude to compare 5 items and find optimal links at the same time, the second tool call waits. This is intentional — PoB cannot run concurrent calculations. The PoE1 and PoE2 engines are separate processes.
- **Mutations require explicit undo or reset.** `swap_item`, `unequip_item`, `set_config`, `allocate_nodes`, `deallocate_nodes`, `apply_changes`, the socket group edits, `set_character_level`, `set_ascendancy`, `set_flask_active`, `set_attribute_nodes` (PoE2) and `convert_tree_to_latest` push to the undo stack (each game's build has its own); `simulate_passive_change`, `preview_passive_tree` and the other what-if tools never do. `undo_last_change` reverts one step; `reset_build` reverts everything.
- **Simulation tools never persist.** `simulate_*`, `compare_*`, `evaluate_*`, `find_*` run through PoB's calculator without changing the build; the few variants that need a real recalculation are restored exactly in `finally`, even if the operation throws, and checked against a fingerprint of the build.
- **Build code round-trip is lossless.** `export_build({ format: "code" })` produces a string you can paste back into PoB-the-app or back into `load_build`. Same for `format: "xml"`.
- **First call is slow, subsequent calls are fast.** ~2s engine warm + ~1s first build load. After that most ops are 50-300 ms; node searches (`find_best_next_nodes`, `find_worst_allocated_nodes`) a few seconds.
- **Crash circuit breaker.** After 3 strikes (unexpected exits, command timeouts or failed starts) the server refuses to respawn LuaJIT and tells you to restart the MCP server (or update Path of Building and call `reload_engine`). Prevents respawn loops. Earlier crashes restart the engine with the last committed build; the first call afterwards reports it and clears undo history.
- **PoB updates.** When PoB updates itself (new league), tools stop with *"Path of Building was updated on disk from X to Y"*. `reload_engine` restarts the engine and reloads your build; undo history is cleared.

## Troubleshooting quick reference

| Symptom | Fix |
|---|---|
| `Path of Building is not configured yet` | Tell Claude your PoB folder (it calls `configure_pob_path`), or set `POB_PATH`. |
| `Could not find a luajit executable` | Install LuaJIT separately, then `configure_pob_path` with `luajitPath`, or set `LUAJIT_PATH`. |
| `… is Path of Building for Path of Exile 2 (…), not Path of Exile 1` | That folder is the PoE2 edition: configure it with `game: 'poe2'` (or `POB2_PATH`), and point PoE1 at the folder without "(PoE2)". The reverse message works the same way. |
| `Path of Building for Path of Exile 2 is not configured yet` | Tell Claude your PoB-PoE2 folder (it calls `configure_pob_path` with `game: 'poe2'`), or set `POB2_PATH`. |
| `<tool> is PoE2 only; the active build is PoE1` / `… is PoE1 only …` | Pass `game`, or leave out the argument the other game does not have. |
| `This is a Path of Exile 2 build …, but game: 'poe1' was passed` | Leave `game` out of `load_build`: the build decides. |
| `Path of Building was updated on disk from X to Y` | Call `reload_engine`. |
| `Lua engine has crashed 3 times` | Restart the MCP server (restarting Claude Desktop does this), or update Path of Building and call `reload_engine`. Check stderr (visible in Claude logs) for the cause. |
| `Lua bridge timeout after 60000ms` | A command stuck. The `cmd` name is in the error message; check Lua side for bugs. |
| `Build code is too short to be a real PoB build` | You probably pasted only the URL prefix or a fragment. |
| `Item text must start with a "Rarity: ..." line` | Use the PoB *Copy* button (right-click → Copy item) — gives the exact format. |
| Stats look wrong after lots of mutations | Run `reset_build` to revert to the originally loaded state. |
| MCP server doesn't appear in Claude | Check the JSON config syntax, the absolute paths, and that `dist/server.js` exists (run the [install command](#install) again, or `npm run build` in a clone). Then restart Claude Desktop. |

Full troubleshooting guide: [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md)

## Where to go next

- **Add a new tool**: extend `bridge.lua` with a new dispatch case → expose it in `BuildSession` (preferably routed through `withLock`) → register a Zod-validated entry in `server.ts` with `tools.engine(...)` (the handler receives the live `BuildSession`). Pattern is identical for all engine-backed tools.
- **Add a scenario preset**: append to `SCENARIO_PRESETS` in `build-session.ts` — `simulate_scenario` and `list_scenarios` pick it up automatically.
- **Tune performance**: set `POB_TIMING=1` and inspect the per-command histogram. `bridge.getStats` and `bridge.exportXML` dominate; everything else is sub-100ms typically.
- **New PoB releases**: let Path of Building update itself, then call `reload_engine`. This repository holds no copy of PoB to merge. `bridge.lua` only depends on stable PoB internals (`build.itemsTab`, `build.spec:CountAllocNodes`, etc.), so upstream churn rarely breaks anything.

That's the whole picture: 66 tools, three layers, deterministic state, and a real PoB engine behind every number.
