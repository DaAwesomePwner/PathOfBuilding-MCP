-- pob-mcp-server: the build compare_builds compares with, read inside the
-- engine that holds the loaded build.
--
-- PoB's own Compare tab loads the other build as a CompareEntry: a second set
-- of tabs with its own calculations, next to the open build. `read` loads one,
-- hands it to the snapshot code as the global `build`, and drops it again;
-- `run` goes around it and around the checks and XML fixes before it.
--
-- The snapshot must equal a real load of the same XML (Build:Init and the
-- frames loadBuildFromXML in bridge.lua runs). CompareEntry differs from that
-- in ways that do not matter to PoB's tab; `newEntry` and `settle` correct
-- them on the instance, with PoB's own Build methods, never in a PoB file:
--   * the <Build> section is read by Build:Load, and one of another game
--     version is refused as Build:Init refuses it (CompareEntry converts it);
--   * the Party tab is a stub: its imported buffs and the buff export would
--     not count;
--   * the Calcs tab's own skill selection is overwritten with the main skill;
--   * PoB-PoE2 no longer has the bandit and pantheon options CompareEntry sets;
--   * the automatic character level is never estimated;
--   * it calculates once, a load until the results are stable.
--
-- What a load changes outside its own build (calculation caches, jewel radii,
-- PoB's popups and error prompt, passive trees read from disk) is put back,
-- whatever happens, and the loaded build is compared by value with what it was.
return function(ctx)
	local gameCompat, userError, mainObject = ctx.gameCompat, ctx.userError, ctx.mainObject
	local M = { userErrorText = ctx.userErrorText }

	-- Raised to stop a load PoB has reported a problem with through its own
	-- channels (popup, error prompt), which `failure` then reads.
	local STOPPED = { }

	local function shallow(t)
		local out = { }
		for k, v in pairs(t) do out[k] = v end
		return out
	end

	-- Copies of tables a comparison may write to, and a function that makes
	-- each hold exactly the same fields as before.
	local function keep(tables)
		local kept = { }
		for i, t in ipairs(tables) do kept[i] = { t, shallow(t) } end
		return function()
			for _, pair in ipairs(kept) do
				local t, copy = pair[1], pair[2]
				for k in pairs(t) do
					if copy[k] == nil then t[k] = nil end
				end
				for k, v in pairs(copy) do
					if not rawequal(rawget(t, k), v) then rawset(t, k, v) end
				end
			end
		end
	end

	-- Takes aside what a load changes outside its own build; the returned
	-- function puts it back.
	local function shieldSharedState()
		local main = mainObject.main
		-- PoB's error prompt, mode, popups and toasts, and the trees it has
		-- read: one read for the comparison is dropped with it.
		local tables = { mainObject, main }
		for _, name in ipairs({ "popups", "toastMessages", "onFrameFuncs", "tree" }) do
			if type(main[name]) == "table" then tables[#tables + 1] = main[name] end
		end
		-- PoB: all trees share the timeless jewel and tattoo passives, which
		-- each tree read processes again (and a tattoo that was renamed is
		-- added under its old name).
		for _, shared in ipairs({ build.spec.tree.legion or { }, build.spec.tree.tattoo or { } }) do
			tables[#tables + 1] = shared
			for _, list in pairs(shared) do
				if type(list) == "table" then
					tables[#tables + 1] = list
					for _, node in pairs(list) do
						if type(node) == "table" then tables[#tables + 1] = node end
					end
				end
			end
		end
		local putBack = keep(tables)
		-- Global variables PoB's calculations leave behind.
		local globals = shallow(_G)
		local radius, maxRadius = data.jewelRadius, data.maxJewelRadius
		-- The calculation caches and the gem counts are emptied in place by a
		-- load: it gets its own, so the loaded build's keep entries and order.
		local cached, empty = GlobalCache.cachedData, { }
		for mode in pairs(cached) do empty[mode] = { } end
		GlobalCache.cachedData = empty
		if globals.GlobalGemAssignments then rawset(_G, "GlobalGemAssignments", { }) end
		return function()
			putBack()
			for name, value in pairs(globals) do
				if not rawequal(rawget(_G, name), value) then rawset(_G, name, value) end
			end
			data.jewelRadius, data.maxJewelRadius = radius, maxRadius
			GlobalCache.cachedData = cached
		end
	end

	-- The real Party tab with the XML's Party section, and Import's "export
	-- party buffs" box, as Build:Init loads them.
	local function loadPartyTab(entry)
		entry.partyTab = ctx.construct("PartyTab", entry)
		for _, node in ipairs(entry.xmlSectionList) do
			if node.elem == "Party" then
				entry.partyTab:Load(node)
			elseif node.elem == "Import" then
				entry.partyTab.enableExportBuffs = node.attrib.exportParty == "true"
			end
		end
	end

	local function newEntry(xmlText, label, popupsBefore)
		local live = mainObject.main.modes.BUILD
		local made, entry = pcall(ctx.construct, "CompareEntry", nil, label)
		if not made then
			userError("this version of Path of Building has no build comparison to read it with; update Path of Building ("
				.. tostring(entry) .. ")")
		end
		-- What Build:EstimatePlayerProgress writes to in the side bar.
		entry.controls.warnings = { lines = { } }
		entry.controls.pointDisplay = { }
		entry.controls.characterLevel = { SetText = function() end }
		if ctx.GAME == "poe2" then
			-- Set by Build.lua on the one build it has; the same for every build.
			for _, field in ipairs({ "acts", "maxActs", "maxWeaponSets" }) do entry[field] = live[field] end
			entry.beastList = entry.beastList or { }
			entry.bandit, entry.pantheonMajorGod, entry.pantheonMinorGod = nil, nil, nil
		end
		local hasBuildSection = false
		function entry:LoadBuildSection(node)
			hasBuildSection = true
			live.Load(self, node)
			if self.targetVersion ~= liveTargetVersion then
				live.OpenConversionPopup(self)
				error(STOPPED, 0)
			end
		end
		-- Called between the tabs' loading and the first calculation. The Calcs
		-- tab keeps the selection the build was saved with.
		function entry:SyncCalcsSkillSelection()
			if not hasBuildSection then userError("the XML has no <Build> section") end
			if ctx.detectPoBFailure(popupsBefore, false) then error(STOPPED, 0) end
			loadPartyTab(self)
		end
		-- PoB-PoE2 runs Modules/Calcs again for every Calcs tab, into the one
		-- table all of them share (PoB runs it once). It holds functions only;
		-- the entry uses the loaded build's, else LuaJIT's compiled code for
		-- the replaced ones keeps some 20 MB alive per comparison.
		local loadModule, calcs = LoadModule, build.calcsTab.calcs
		rawset(_G, "LoadModule", function(name, ...)
			if name == "Modules/Calcs" then return calcs end
			return loadModule(name, ...)
		end)
		data.setJewelRadiiGlobally(latestTreeVersion)
		if entry:LoadFromXML(xmlText) then
			-- CompareEntry drops the parser's message.
			local _, message = common.xml.ParseXML(xmlText)
			userError("Path of Building error: " .. tostring(message or "the XML is not a build"))
		end
		return entry
	end

	-- The recalculations of a real load: PoB's own on opening the build, one
	-- more, and a third unless it would repeat the second (loadBuildFromXML in
	-- bridge.lua says why). Each ends with PoB's estimate of the level.
	local function settle(entry)
		local estimate = mainObject.main.modes.BUILD.EstimatePlayerProgress
		local function recalculate()
			entry.buildFlag = false
			wipeGlobalCache()
			entry.outputRevision = entry.outputRevision + 1
			-- Build:OnFrame does this in PoB; PoB-PoE2's leaves it out.
			if ctx.GAME == "poe1" and entry.skillsTab.UpdateSocketGroups then entry.skillsTab:UpdateSocketGroups() end
			entry.calcsTab:BuildOutput()
			estimate(entry)
		end
		local function state() return ctx.withBuild(entry, gameCompat.recalcState) end
		estimate(entry)
		local first, before = entry.calcsTab.mainOutput, state()
		recalculate()
		if entry.buildFlag or state() ~= before or not gameCompat.sameOutput(first, entry.calcsTab.mainOutput) then
			recalculate()
			-- PoB asks for another one: the next frame of a real load.
			if entry.buildFlag then recalculate() end
			entry.buildFlag = false
		end
	end

	-- What went wrong while the entry loaded, as loadXML reports it; nil when
	-- nothing did.
	local function failure(popupsBefore, ok, err, entry)
		local reported = ctx.detectPoBFailure(popupsBefore, false)
		if reported then return (reported:gsub("'CompareEntry'", "the build")) end
		if not ok then return "Path of Building failed to load the build: " .. tostring(err) end
		local spec = entry.spec
		if not (spec and spec.tree and spec.nodes and entry.calcsTab and entry.calcsTab.mainOutput) then
			return "Path of Building did not finish loading the build (no passive tree or calculation output)"
		end
	end

	-- A comparison leaves up to 100 MB of garbage, and PoB lets garbage grow to
	-- four times what is in use. A full collection takes about 0.4 s, so it
	-- runs only once a series of comparisons has left this much.
	local GARBAGE_KB = 512 * 1024
	local settledKB
	local function collect()
		if collectgarbage("count") < settledKB + GARBAGE_KB then return end
		collectgarbage()
		settledKB = collectgarbage("count")
	end

	-- PoB makes some functions anew for each calculation (its breakdowns), and
	-- LuaJIT code compiled for one keeps that calculation's whole build in
	-- memory, some 20 MB. So only the first build read compiles code (what it
	-- needs and the loaded one did not); the others run what there is.
	-- Speed and memory only. Returns a function that puts the setting back.
	local compiled = false
	local function holdCompiler()
		local jitLib = rawget(_G, "jit")
		local held = compiled and type(jitLib) == "table" and jitLib.status and jitLib.status() == true
		if held then jitLib.off() end
		return function()
			if held then jitLib.on() end
		end
	end

	-- Runs `fn` (everything a comparison does, from preparing the XML on: a
	-- new_build request reads a passive tree for that) and puts PoB's shared
	-- state back, whether it raises or not. Returns what `fn` returns.
	function M.run(fn)
		settledKB = settledKB or collectgarbage("count")
		local before = ctx.fingerprint()
		local output = build.calcsTab.mainOutput
		local restore = shieldSharedState()
		local releaseCompiler = holdCompiler()
		local ok, result = pcall(fn)
		releaseCompiler()
		restore()
		collect()
		local difference = ctx.fingerprintDiff(before, ctx.fingerprint())
		if ctx.testFault("compareRestoreInexact") then difference = "test fault" end
		if difference or build.calcsTab.mainOutput ~= output then
			error("reading the build to compare with changed the loaded build (" .. tostring(difference or "it was recalculated")
				.. "); call reset_build before relying on it", 0)
		end
		if not ok then error(result, 0) end
		return result
	end

	-- Within `run`: loads `xmlText` (its root element already checked), returns
	-- what `read()` returns with that build as the global `build`. A build PoB
	-- does not load is a user error.
	function M.read(xmlText, label, read)
		local popupsBefore = ctx.currentPopups()
		local entry
		local ok, err = pcall(function()
			entry = newEntry(xmlText, label, popupsBefore)
			settle(entry)
		end)
		local refused = not ok and ctx.userErrorText(err) or failure(popupsBefore, ok, err, entry)
		if refused then userError(refused) end
		compiled = true
		if ctx.testFault("compareExits") then os.exit(3) end
		if ctx.testFault("compareHangs") then ctx.testFaultStall() end
		if ctx.testFault("compareFails") then error("test fault: reading the other build failed", 0) end
		return ctx.withBuild(entry, read)
	end

	return M
end
