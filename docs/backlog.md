# Backlog

Findings from the 2026-11-12 code review (against PoB Community 2.67.2) that were
not part of the launch-critical fix set. Line numbers refer to commit `8e939be5`.
Each item says whether the reviewer confirmed it by reading source or only found
it plausible.

## Do first

- **Install DLL lock can block PoB's updater (plausible).** `lua/bridge.lua:30,236-241`
  loads `lua-utf8.dll` from the PoB install. PoB's `UpdateApply.lua:30-32` loops
  until a locked file can be opened, so an update that replaces that DLL may hang
  while the MCP server is running. Until fixed, stop the MCP server before
  updating PoB. Options: load native modules from a private temp copy, use the
  pure-Lua UTF-8 fallback, or shut the engine down when idle.

## Found during the launch-critical fixes

Raised by reviewers of the 2026-11-12 fix set (merged as `a4b9218e`) and left
for later.

- **Trade search on PoB 2.68: known gaps.** `generate_trade_search` works on 2.67
  and 2.68 (the bridge lifts 2.68's complexity budget through a scoped line hook,
  turns its query table into the 2.67 JSON shape and drops its empty `and`/`not`
  groups). Left open: (1) PoB 2.68 caps a query by the trade site's complexity
  limit (200; 54 for the weight group, 4 per filter) instead of 36 filters; our
  TS cap is still `MAX_FILTERS = 36`, which can exceed that limit when many
  required mods or options are set. (2) 2.68 dropped influences from the
  generator: the bridge still adds the `pseudo.pseudo_has_*_influence`
  requirements, but the weights are no longer computed on an influenced copy of
  the item. (3) 2.68 offers the eldritch option on Amulet; we still refuse
  `includeEldritch: "keep..."` there. (4) 2.68's blocked mods (`not` group) are
  not exposed.
- **`zlib1.dll` is held open in the install**, in addition to
  `lua-utf8.dll` (see "Do first").
- **Write-guard path forms.** UNC paths, 8.3 short names and junctions into the
  install are not normalised. Network-path installs get no zlib.
- **`__proto__` dropped by the input schema.** `z.record` removes the key
  before `set_config`/`toggle_buffs` validate it, so the call quietly does
  nothing.
- **Preset descriptions mention flasks** but set no flask key; the `flasks`
  alias only sets `conditionUsingFlask`.
- **`reload_engine` result size.** The returned `buildCode` has no size cap.
- **Reload and reconfigure wait** behind long calls such as
  `find_optimal_links`.
- **Manifest read hiccup looks like an install change**, which lets a later
  `reload_engine` reset the crash count.
- **Mapped network drive letters** are accepted by `configure_pob_path`.
- **After `reload_engine`, `reset_build` returns to the reloaded build**, not
  the originally loaded one.
- **Registry and `where luajit` probes run synchronously** after connect.
- **`src/engine-manager.ts` is well past the ~200-line guideline.**

## What-if restore exactness

Tree, item and skills restores are exact for the active build
(`restoreTreeState`, `restoreItemsState`, `restoreSkills` in
`lua/bridge.lua`), and the batch commands (`replaceSocketGroup`,
`allocNodes`, `deallocNodes`) check the whole batch before changing anything.
Two smaller gaps are listed under "Found during the restore and crash-recovery
work" (explosion gems in inactive skill sets, the unchecked
`replaceSocketGroup` rollback). One known difference remains: a tree restore that has to re-import nodes
puts back the same node set in a different `allocNodes` order, so the saved
node list and tree URL can come out reordered.

## Found during the restore and crash-recovery work

Raised by reviewers on 2026-11-13 (merged up to `c9b63635`) and left for later.

- **Replay journal is unbounded.** After a crash the engine replays every
  committed change since the last load, so recovery time grows with them.
  Folding the journal into a new baseline needs an export, which re-parses
  every item in the live build.
- **Partial change is not journaled.** If a mutation command itself fails with
  the engine still alive, the undo entry is kept but the change is never
  recorded for replay; a later crash restores the build without it.
- **Explosion gems in inactive skill sets** lose their settings on a skills
  restore without any report; the relink-or-refuse check covers the active set
  only.
- **`replaceSocketGroup` rollback is not checked for exactness** (the tree
  rollback is).
- **Untested failure paths.** The `convert_tree_to_latest` rollback, a LuaJIT
  exit or timeout during a what-if restore, and the "build lost" engine-swap
  carry have no test; each needs a fault from the `POB_MCP_TEST_FAULTS` seam.
- **Node list order after a tree re-import.** See "What-if restore exactness";
  the restore tests compare that list as a set where a re-import happened.
- **Wording.** A failed-restore reply can name `reset_build` twice; the
  swap-carry note says "failed again while being restarted" even when no
  process ever started.

## Robustness and security

- ~~**poe.ninja build links unsupported.**~~ **Decided: not to be implemented.**
  `load_build` accepts only pobb.in and pastebin links (`parseBuildURL` in
  `src/validation.ts`); poe.ninja links are refused with a UserError, and stay
  so. poe.ninja's API page (poe.ninja/docs/api) says its builds, character and
  Path of Building endpoints are internal and not for third-party use, so the
  server never contacts it. Comparing with what the community plays is done
  with user-supplied samples instead (`add_sample_builds`,
  `community_gap_report`): the user copies a build's code with poe.ninja's own
  "Path of Building" button, or uses a pobb.in / pastebin link.
- ~~**Swallowed errors give wrong answers (confirmed).**~~ **Fixed.** Empty
  `catch {}` in `compareSupports`, `suggestUpgrades`, `compareScenarios` turned
  failures into zero deltas. They now run on the probe engine: a variant PoB
  refuses as input carries its own `error` (null numbers, listed last) and any
  other failure fails the call.
- **Undo edge cases (confirmed).** `undoLastChange` pops the entry before
  restoring, so a failed restore loses it. `set_config` pushes an undo entry
  even when the bridge refuses the change with a user error (`swap_item` does
  not). (Fixed 2026-11-13: entries are pushed only after the call succeeds, and
  a failing what-if restore no longer hides the probe's error.)
- **Protocol framing.** No request ids between TS and Lua, so one stray stdout
  line desynchronises responses. No `'error'` listener on the child's stdin
  (EPIPE, plausible).
- **`arg[1]` leaks into PoB (confirmed).** `Modules/Main.lua` treats it as a
  `pob://` link; clear `arg` before loading `Launch.lua`.
- **`allocNode` silently no-ops** when a node has no path; check `node.alloc`.
- **Missing graphics stubs.** `GetDrawColor`, `GetDrawLayer`, `SetBlendMode`,
  `SetForeground`, `NewArtHandle`, `IsLoading`; consider a catch-all or loading
  upstream's `_SimpleGraphic.def.lua` when present.
- **Boot-time API check.** Verify every PoB method the bridge calls exists with
  the expected arity and fail with "PoB vX unsupported: `<symbol>` changed".
- **Hardcoded stat lists and limits.** `lua/bridge.lua:328-334,651-656` and
  `src/server.ts:33-65` (use `build.displayStats`); max points `99+23` / `8`
  (`lua/bridge.lua:851-852`); `optimizeFor` accepts unknown stats and returns
  zero deltas.
- **Gem lookup quirks.** "X Support" names fail. Fall back to
  `data.gemForBaseName` and gem tags. (The archetype detection by name regexes
  is gone: `suggest_upgrades` takes its mods from PoB's trade query generator.)

## MCP layer

- **Internal errors leak stderr, local paths and Lua tracebacks** to the client
  (`src/server.ts:114-136`). Log in full, return a sanitised message.
- ~~**No tool annotations**~~ **Fixed** for annotations: every tool has
  `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`
  (`TOOL_ANNOTATIONS` in `src/tool-registry.ts`, checked by `test:server`).
  Still open: no `outputSchema` or `structuredContent`.
- **Unbounded inputs.** No `.max()` on `itemText`, `source`, config records; no
  upper bound on gem/skill indices.
- **Shutdown.** No `unhandledRejection` handler, no kill timeout on
  `bridge.shutdown()`, `server.close()` not called.
- ~~**Duplicate payloads.**~~ **Fixed.** `diagnose_build` and `suggest_upgrades`
  return one compact JSON part (`suggest_upgrades` without the full item), and no
  tool pretty-prints JSON. `get_passive_tree`, `list_equipped_items` and
  `list_skill_groups` return a trimmed default (`detail: "full"` for the old
  shape).
- **Large read responses.** Both games now offer `get_config` with
  `detail: "raw"` for current inputs and `list_available_supports` with
  `detail: "names"` for ordered names. Both retain full metadata by default.
  A `sections` / `keys` filter could still narrow config metadata.
- **Unbounded growth** of `stderrLines` and labelled snapshots.

## Probe engine follow-ups

- **Trade cap-lift.** If PoB moves the `WeightedRatioOutputs` call after the
  complexity budget loop, `capLifted` would read true for a capped query; guard
  by counting the lift only while `complexityBudget` still holds its start
  value.
- **`find_optimal_links`.** Locked-support skill types are applied until nothing
  changes; PoB checks supports once in group order, so a rare locked-support
  order can differ. Legacy Item Quantity support is not filtered (adds no DPS).
- ~~**Node names shared by several nodes**~~ **Fixed.** `simulate_passive_change`
  and `evaluate_changes` resolve a name among the nodes the change can apply to
  (unallocated ones to allocate, allocated ones to deallocate) and refuse a name
  several of them share with their ids. Left: the name index covers allocated
  nodes and unallocated nodes a path reaches; a name only found outside it
  (an unallocated ascendancy node, say) still goes to `getNodeInfo`, which
  returns one node.

## Tests and CI

- **Fixture is pinned to tree `3_13`** (`test/fixtures/OccVortex.xml`) with
  hardcoded gem names in `test/phase5-test.ts`; assert on structure, add a
  current-league fixture.
- **No test** checks that all tools are registered.
  `test/` is not type-checked.
- **Nightly run against PoB's `dev` branch** to catch internal API changes early.

## Found during the build-comparison and theorycrafting work

Raised by reviewers on 2026-11-22 (merged up to `d4f168ca`) and left for later.
None gives wrong numbers today.

- **Probe fingerprint ignores character level** and its auto-level mode
  (`lua/probe.lua`). Nothing changes the level inside a probe; an auto-level
  build could drift during a full recalc.
- **`set_config` undo can reorder the config tables** (about 1 in 6; values
  exact; visible only in PoB 2.67's export, 2.68 sorts keys). `apply_changes`
  avoids it with token-bound table copies; `set_config` could do the same.
- **`simulate_passive_change` snapshots only the tree** (pre-existing): a
  skill-granting node change can come back with the granted group re-added at
  the end of the list. `plan_passive_points` / `plan_respec` / `set_ascendancy`
  snapshot skills too.
- **Masteries.** A mastery cut off only by two deallocations in one variant is
  not refused (both paths re-allocate it, so they agree); moving a mastery by
  name gives "listed twice" instead of the ambiguity list; `mainSkill` is
  refused with any tree-jewel item change, even one adding no skill; masteries
  in a timeless jewel's radius (always fallback) are untested.
- **Tree planning speed.** `plan_passive_points` restores skills on every
  state switch and classifies each candidate chunk twice; the 40 s budget can
  overrun by one 100-candidate chunk.
- **`compare_builds`.** An item inactive on both sides is not marked; the
  "PoB applying an update" check before the sample tools' temporary engine
  starts is untested; an engine-swap carry that fails can return a `buildCode` wrapping
  `<MCPNewBuild/>` (only this server can load it).
- **`build_item`.** Essences, fossils, veiled and eldritch-specific crafting
  are not modelled (eldritch implicits can be passed as lines); more than one
  bench craft is a warning, not a refusal; uniques with variant-group mod
  selection only take PoB's default; crucible unique names are refused in any
  letter case although PoB matches exact case.
- **`suggest_upgrades`** has no test for error rows sorting last.

## Found during the Path of Exile 2 work

Left for later by the PoE2 support goal (`docs/superpowers/specs/2026-11-29-poe2-support-design.md`,
merged up to `8ac5a8a4` plus T10). None gives wrong numbers today unless it says so.

- **PoE2 1.0 support shipped.** CI pins PoB-PoE2 v0.28.0. The suite covers
  the native `1_0` fixture (`Release.xml`), Duelist and Shadow ascendancies,
  and the optional third weapon set. PoE2 sample snapshots use format 5.
  The loader handles guarded `continue` and short functions on older LuaJIT.
  Base lookups use PoB's default for duplicate display names.
- **`set_config` undo of a newly added key can reorder the exported config**
  (pre-existing, PoE1 too; see the `set_config` item above): undoing a
  `set_config` that added a key the config tables did not hold yet takes it
  out again, but the tables' `pairs()` order, and so the order of the options
  in the export, can differ from before. Values are exact.
- **No shield trade searches on PoB-PoE2 0.28.** Its `Data/QueryMods.lua` has
  no affixes for Targes, Crest Shields, Tower Shields or Bucklers (0.27 had
  them under `Shield`), so `generate_trade_search` refuses them and
  `suggest_upgrades` gives a shield slot a `modsError`. They could be weighed
  from `data.itemMods.Item` as PoE1 grafts are, if PoB does not fix its data.
- **trade2 categories unverified against the live site.** The buckler
  category the bridge substitutes (`armour.buckler`, for PoB-PoE2's
  `armour.shield`), `armour.shield` for 0.28's Targe type (PoB-PoE2
  gives `armour.focus`), PoB-PoE2's own `armour.crestshield` and
  `armour.towershield`, and the charm searches' base-type filter (PoB-PoE2's trade
  data has no charm category) were built from PoB-PoE2's code, not checked on
  pathofexile.com/trade2. Offline generation accepts the callback's (0.25.0 and later)
  bare query table and older wrapped JSON, with a 35-filter fallback when
  the generator has no `MAX_FILTERS`.
- **`set_config` `customMods` is ignored on a build with saved custom
  modifier groups** (PoB-PoE2 0.25 and 0.27): PoB loads saved custom modifiers
  into groups and reads the `customMods` option only while no group has text,
  so the call changes nothing and does not say so. Write to the groups
  (`configSet.customModsList`) instead, with undo and probe support.
- **A what-if that makes PoB empty an inactive or in-limit charm slot** (0.27)
  gives the commit's numbers but does not name the emptied slot; the commit's
  `note` does.
- **Desecrated mods are not listed** by `list_item_mods` / accepted by
  `build_item` on PoE2 (they are not in the item's affix lists PoB-PoE2's
  crafting reads); `data.itemMods.Desecrated` holds them.
- **`find_optimal_links` drops a corrupted gem's corruption when it rebuilds
  the group** (PoE2: a main group with more gems than one evaluation can
  remove, or a disabled active gem): the active gem keeps its level, quality
  and stat set but not its corruption level, so the numbers can differ from
  the group as it is. The reply's `note` says so; carry `corruptLevel` into the
  rebuilt gem instead.
- **`suggest_upgrades` gives cluster jewels no gain** (PoE1). Their worth is the
  passives they add to the tree, so a benchmark needs its own design (which
  notables, sockets and small passives a realistic one has); the row is listed
  unranked with a note.
- **PoE2 Charm Socket tree nodes are untested.** The `0_5` tree has none, so
  the `treeCharmSocket` slot kind and its refusal reasons have no fixture.
