-- Path of Exile 2 overlay for lua/bridge.lua: loaded only when the bridge
-- runs Path of Building Community (PoE2) (GAME == "poe2"), after every
-- dispatch entry exists. It receives a context of the bridge's helpers and
-- replaces what differs on PoE2; PoE1 never loads it. PoB-PoE2 APIs are
-- feature-checked, never matched by version number.
--
-- What it replaces:
--   gameCompat.overrideLabel / overrideId / overrideFromName: hash overrides
--     on PoE2 are attribute choices ("+5 to any Attribute" nodes switched to
--     Strength, Dexterity or Intelligence) and the options of choice nodes,
--     rebuilt as PassiveSpec:SwitchAttributeNode / SwitchVariantNode build them.
--   gameCompat.refusePoE1Only: PoE1-only features (masteries) are user errors.
--   gameCompat.classInternalIds / prepareSpecUndo / convertReport: tree
--     conversion keeps the class and ascendancy by internal id, reports one the
--     new tree lacks, and names dropped attribute choices as such.
--   gameCompat.specClassAttrs: a blank build's <Spec> names its class and
--     ascendancy by PoB-PoE2's internal ids, so PassiveSpec:Load never applies
--     its legacy class id map (trees 0_1 to 0_3).
--   basics.findSecondary: PoE2 has no secondary ascendancies (bloodlines).
--   gameCompat.finishNewGem / checkGemLevel: new gems start at the gem's
--     natural maximum level (PoB-PoE2's default gem level setting), not
--     corrupted; a level the gem does not have is refused instead of being
--     clamped by calcLib.validateGemLevel; a gem replaced by another that
--     lacks its level (setGem / probe `set` without a level) gets the new
--     gem's natural maximum, reported as `levelChanged` by setGem.
--   gameCompat.saveDB: PoB-PoE2's PassiveSpec:Save writes <WeaponSetN> only
--     while `#weaponSets > 0`, so a tree with weapon set 2 nodes and none in
--     set 1 loses their set on save. The missing elements are added, from
--     spec.allocNodes and each node's allocMode exactly as that Save collects
--     them, for the duration of one save (no PoB file is changed).
--   statKeys: PoE2 outputs (Spirit, deflection, projectile count).
--   lua/poe2/campaign.lua: quest inputs on load and the live reward list.
--   lua/poe2/tree.lua: weapon-set passives, attribute node choices, the
--     setAttributeNodes command (gameCompat.treeOptions and the allocation
--     hooks, afterCommand, fingerprintLines).
--   lua/poe2/items.lua: charm slots' active state, the charm limit, PoE2 slot
--     refusal reasons and listing fields (slotChecks, gameCompat.refusalReason,
--     slotRow, commitNote, whatIfRefusal, whatIfBlock).
--   lua/poe2/skills.lua: gem and socket group fields (families, lineage,
--     stat sets, spirit), stat sets, the active skill rule, gem assignments
--     and skill warnings (gemRow, gemDataRow, hasStatSets, isActiveEffect,
--     updateSocketGroups, refreshGemAssignments, skillWarnings).
--   lua/poe2/calcs.lua: the `calcs` block of get_skill_breakdown and
--     compare_builds (gameCompat.calcs: levels, hits, damage over time, the
--     enemy, stat set and weapon set, Affinities).
--   lua/poe2/trade.lua: weighted trade searches (tradeCompat: slots and
--     categories, options, the query shape, special uniques).
--   lua/poe2/itemdata.lua: search_items / get_item_text / list_item_mods /
--     build_item (itemData: spawn weights, new items, runes and soul cores,
--     header lines, slots).
return function(ctx)
	local gameCompat = ctx.gameCompat
	local userError = ctx.userError
	local basics = ctx.basics

	dofile(ctx.dir .. "/campaign.lua")(ctx)
	dofile(ctx.dir .. "/tree.lua")(ctx)
	dofile(ctx.dir .. "/items.lua")(ctx)
	dofile(ctx.dir .. "/skills.lua")(ctx)
	dofile(ctx.dir .. "/calcs.lua")(ctx)
	dofile(ctx.dir .. "/trade.lua")(ctx)
	dofile(ctx.dir .. "/itemdata.lua")(ctx)

	-- ------------------------------------------------------------------
	-- Passive tree
	-- ------------------------------------------------------------------

	gameCompat.overrideLabel = "attribute choice"

	function gameCompat.refusePoE1Only(message)
		userError(message)
	end

	-- The override PassiveSpec:SwitchAttributeNode would store for attribute
	-- node `nodeId` set to the option named `dn`, built without touching the
	-- spec's own tables; nil when the node is no attribute node on this tree
	-- or has no such option.
	-- A choice node's option (lua/poe2/tree.lua) is named "<name>#<effect id>":
	-- several options of one node can share a name.
	function gameCompat.overrideId(node)
		return node.variantEffectId and (tostring(node.dn) .. "#" .. node.variantEffectId) or node.dn
	end
	function gameCompat.overrideName(id) return (id:gsub("#%d+$", "")) end

	function gameCompat.overrideFromName(spec, nodeId, dn)
		local optionName, effectId = tostring(dn):match("^(.*)#(%d+)$")
		if effectId then return gameCompat.choiceOverride(spec, nodeId, tonumber(effectId), optionName) end
		local treeNode = spec.tree and spec.tree.nodes and spec.tree.nodes[nodeId]
		if not (treeNode and treeNode.isAttribute and type(treeNode.options) == "table") then return nil end
		if type(copyTableSafe) ~= "function" or type(spec.ReplaceNode) ~= "function" then return nil end
		for _, option in ipairs(treeNode.options) do
			if option.dn == dn then
				-- Match SwitchAttributeNode. Deep copying ModList proxies grows the
				-- shared tree on every probe. ProcessStats builds fresh mods below.
				local newNode = copyTableSafe(treeNode, true, true)
				spec:ReplaceNode(newNode, option)
				spec.tree:ProcessStats(newNode)
				return newNode
			end
		end
		return nil
	end

	-- Tree conversion. Ascendancy numbers move between PoB-PoE2 tree versions
	-- (Monk 0_4 [Invoker, Acolyte] vs 0_5 [Martial Artist, Invoker, Acolyte]),
	-- so a state captured on another version is handed to RestoreUndoState
	-- with its own version and its internal ids, which makes PoB-PoE2 remap the
	-- class and ascendancy (PassiveSpec:RestoreUndoState), as its own
	-- TreeTab:ConvertToVersion does.
	function gameCompat.classInternalIds(spec)
		local class = spec.tree and spec.tree.classes and spec.tree.classes[spec.curClassId]
		if not (class and class.integerId ~= nil) then return nil end
		local ascendancy = spec.curAscendClassId and class.classes and class.classes[spec.curAscendClassId]
		return { class = class.integerId, ascendancy = ascendancy and ascendancy.internalId or "" }
	end

	function gameCompat.prepareSpecUndo(undo, state, version)
		local ids = state.classInternalIds
		if ids and state.treeVersion and state.treeVersion ~= version then
			undo.treeVersion = state.treeVersion
			undo.classInternalId = ids.class
			undo.ascendancyInternalId = ids.ascendancy
		end
	end

	-- PoE2 names: hash overrides are attribute choices, not tattoos; a class
	-- or ascendancy the new tree does not have (PoB-PoE2 falls back to the
	-- class's no-ascendancy) is reported instead of switching silently.
	function gameCompat.convertReport(result, oldSpec, newSpec)
		result.droppedAttributeChoiceCount = result.droppedTattooCount
		result.droppedAttributeChoices = result.droppedTattoos
		result.droppedAttributeChoicesOmitted = result.droppedTattoosOmitted
		result.droppedTattooCount, result.droppedTattoos, result.droppedTattoosOmitted = nil, nil, nil
		local before = gameCompat.classInternalIds(oldSpec) or { }
		local after = gameCompat.classInternalIds(newSpec) or { }
		if before.class ~= after.class then
			result.classChanged = { from = oldSpec.curClassName, to = newSpec.curClassName }
		end
		if before.ascendancy ~= after.ascendancy then
			result.ascendancyChanged = {
				from = oldSpec.curAscendClassName,
				to = newSpec.curAscendClassName,
				reason = "tree " .. tostring(newSpec.treeVersion) .. " has no ascendancy with Path of Building's id "
					.. tostring(before.ascendancy) .. " (" .. tostring(oldSpec.curAscendClassName) .. ")",
			}
		end
		gameCompat.convertCampaign(result, oldSpec, newSpec)
	end

	-- ------------------------------------------------------------------
	-- New builds
	-- ------------------------------------------------------------------

	function gameCompat.specClassAttrs(class, ascendancy)
		local attrs = ""
		if class.integerId ~= nil then
			attrs = attrs .. string.format(' classInternalId="%s"', basics.xmlAttr(class.integerId))
		end
		-- "None" has no internal id (PassiveSpec:Save writes "").
		attrs = attrs .. string.format(' ascendancyInternalId="%s"', basics.xmlAttr(ascendancy.internalId or ""))
		return attrs
	end

	local findSecondary = basics.findSecondary
	function basics.findSecondary(tree, name, version)
		if basics.isNone(name) then return 0 end
		if not tree.alternate_ascendancies then
			userError("secondaryAscendancy (bloodlines) is PoE1 only: Path of Exile 2 has no secondary ascendancies; leave it out")
		end
		return findSecondary(tree, name, version)
	end

	-- ------------------------------------------------------------------
	-- Gems
	-- ------------------------------------------------------------------

	function gameCompat.checkGemLevel(gemData, level, label)
		if level == nil then return end
		local effect = gemData and gemData.grantedEffect
		local levels = effect and effect.levels
		if type(levels) ~= "table" or levels[level] ~= nil then return end
		local max = #levels
		userError(string.format("%s: %s has no level %s in Path of Building%s", tostring(label),
			tostring(gemData.name or "this gem"), tostring(level),
			max > 0 and (" (levels 1 to " .. max .. "; its natural maximum is " .. tostring(gemData.naturalMaxLevel or max) .. ")") or ""))
	end

	function gameCompat.keptGemLevel(gem, gemData)
		local levels = gemData and gemData.grantedEffect and gemData.grantedEffect.levels
		if type(levels) ~= "table" or gem.level == nil or levels[gem.level] ~= nil then return nil end
		local to = gemData.naturalMaxLevel
		if levels[to] == nil then to = #levels end
		if levels[to] == nil then return nil end
		local from = gem.level
		gem.level = to
		return { from = from, to = to }
	end

	function gameCompat.finishNewGem(gem, gemData, level, label)
		if level == nil then
			if type(gemData.naturalMaxLevel) == "number" then gem.level = gemData.naturalMaxLevel end
		else
			gameCompat.checkGemLevel(gemData, level, label)
		end
		gem.corrupted = false
		gem.corruptLevel = 0
	end

	-- ------------------------------------------------------------------
	-- Saving (weapon set 2 without weapon set 1)
	-- ------------------------------------------------------------------

	-- The <WeaponSetN> elements PassiveSpec:Save leaves out of `xml`, added
	-- right after its <URL> element, where Save inserts them.
	local function addMissingWeaponSets(spec, xml)
		local weaponSets = { }
		for nodeId in pairs(spec.allocNodes or { }) do
			local node = spec.nodes and spec.nodes[nodeId]
			if node and node.allocMode and node.allocMode ~= 0 then
				local weaponSet = node.allocMode
				if not weaponSets[weaponSet] then weaponSets[weaponSet] = { } end
				table.insert(weaponSets[weaponSet], nodeId)
			end
		end
		local present, urlAt = { }, nil
		for i, child in ipairs(xml) do
			if type(child) == "table" then
				if child.elem == "URL" and not urlAt then urlAt = i end
				if type(child.elem) == "string" then present[child.elem] = true end
			end
		end
		local at = (urlAt or 0) + 1
		for weaponSet, nodes in pairs(weaponSets) do
			local elem = "WeaponSet" .. weaponSet
			if present[elem] then
				at = at + 1
			else
				table.insert(xml, at, { elem = elem, attrib = { nodes = table.concat(nodes, ",") } })
				at = at + 1
			end
		end
	end

	function gameCompat.saveDB(name)
		local patched = { }
		local treeTab = build.treeTab
		for _, spec in ipairs(treeTab and treeTab.specList or { }) do
			if type(spec) == "table" and rawget(spec, "Save") == nil and type(spec.Save) == "function" then
				local classSave = spec.Save
				spec.Save = function(self, xml)
					classSave(self, xml)
					addMissingWeaponSets(self, xml)
				end
				patched[#patched + 1] = spec
			end
		end
		local ok, xml = pcall(build.SaveDB, build, name)
		for _, spec in ipairs(patched) do spec.Save = nil end
		if not ok then error(xml, 0) end
		return xml
	end

	-- ------------------------------------------------------------------
	-- Stats
	-- ------------------------------------------------------------------

	local have = { }
	for _, key in ipairs(ctx.statKeys) do have[key] = true end
	for _, key in ipairs({
		"Spirit", "SpiritUnreserved", "DeflectionRating", "DeflectChance",
		"LifeLeechRateTotal", "EnergyShieldLeechRateTotal", "ManaLeechRateTotal",
		"ProjectileCount",
	}) do
		if not have[key] then table.insert(ctx.statKeys, key) end
	end
end
