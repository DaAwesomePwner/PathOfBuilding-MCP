-- Path of Exile 2 skills and gems for lua/bridge.lua (loaded by
-- lua/poe2/overlay.lua; never on PoE1). Everything is read from PoB-PoE2's
-- gem data (Data/Gems.lua, the granted effects); no gem is listed here.
--
-- PoB-PoE2 facts this follows:
--   - Support gems have one level (naturalMaxLevel 1); a support's family is
--     its granted effect's `gemFamily` list (ids) and the gem's `gemFamily`
--     string (its display name). CalcSetup's addBestSupport lets a later
--     support of a family replace an earlier one in the same group (whatever
--     their tiers) and marks the earlier one `superseded` (MAIN pass).
--   - Lineage supports: at most MaxLineageCount (1) of each across the build,
--     a warning only (CalcPerform, from GlobalGemAssignments, which
--     SkillsTab:UpdateGlobalGemCountAssignments rebuilds; PoB calls it only
--     from its UI, so the bridge calls it after it changes the skills).
--   - Stat sets: CalcSetup reads gemInstance.statSet[grantedEffect.id]
--     (default 1) for the MAIN and CALCULATOR passes; the sidebar's stat set
--     list (Build.lua) writes it for the main skill. Spirit costs are the
--     granted effect levels' `spiritReservationFlat`.
--   - Active skills come from every enabled gem's granted effects that are
--     not supports and not hidden from the sidebar (CalcSetup's loop).
--
-- What it replaces:
--   gameCompat.hasStatSets / isActiveEffect: stat sets exist; the active
--     skill loop's rule (set_main_skill's activeSkill, mainSkill variants).
--   gameCompat.gemDataRow: lookup_gem / list_available_supports fields
--     (gemType, family, familyIds, tier, gemTier, weaponRequirements,
--     isLineage, isMeta, maxLevel, statSets, spiritReservation; no
--     isVaal / isAwakened).
--   gameCompat.isGrantedGem: gem entries of skills only items and passives
--     grant (lookup_gem).
--   gameCompat.gemRow: socket group gem fields (family, familyIds,
--     isLineage, corrupted, corruptLevel, superseded, statSets + statSet,
--     spiritReservation).
--   gameCompat.updateSocketGroups / refreshGemAssignments: PoB-PoE2's gem
--     assignment bookkeeping after every skills change the bridge makes.
--   gameCompat.skillWarnings: PoB-PoE2's lineage and skill slot warnings.
--   gameCompat.snapshotGem: compareSnapshot gems (compare_builds, community
--     samples): the stat set an active gem with several uses, by its label.
--   gameCompat.compareGroup: a comparison's socket groups (compare_builds
--     only): whether the group is enabled for each weapon set.
--   gameCompat.calculatedSkills / grantedSkills: the skills a group's selected
--     active skill is counted in (compare_builds only).
--   gameCompat.critsRaiseAilment: whether crits raise ailments (diagnose_build).
--   gameCompat.BREAKDOWN_STATS: Spirit, the projectile count and the DPS
--     multipliers in get_skill_breakdown.
return function(ctx)
	local gameCompat = ctx.gameCompat

	gameCompat.hasStatSets = true
	gameCompat.BREAKDOWN_STATS = { "Spirit", "SpiritReserved", "SpiritUnreserved", "ProjectileCount", "DpsMultiplier", "QuantityMultiplier" }

	-- PoB-PoE2 bases an ailment on the hit that inflicts it, critical damage
	-- bonus included, unless a mod says ailments never count as from crits.
	-- (It parses "Non-Critical Hits cannot inflict Ailments" but does not model it.)
	function gameCompat.critsRaiseAilment()
		local env = build.calcsTab and build.calcsTab.mainEnv
		local skill = env and env.player and env.player.mainSkill
		return skill ~= nil and skill.skillModList ~= nil and not skill.skillModList:Flag(skill.skillCfg, "AilmentsAreNeverFromCrit")
	end

	function gameCompat.isActiveEffect(effect, gem, index)
		return not effect.support and not effect.hideFromSideBar and (not effect.hasGlobalEffect or gem["enableGlobal" .. index])
	end

	-- ------------------------------------------------------------------
	-- Gem data
	-- ------------------------------------------------------------------

	-- What SkillsTab:FindSkillGem leaves out.
	function gameCompat.isGrantedGem(gemData)
		local effect = gemData.grantedEffect
		return (gemData.uniqueTriggered or effect.fromItem or effect.fromTree) and true or false
	end

	local function familyIds(effect)
		local out = { }
		if effect and type(effect.gemFamily) == "table" then
			for _, id in ipairs(effect.gemFamily) do out[#out + 1] = id end
		end
		return out
	end

	local ROMAN = { I = 1, II = 2, III = 3, IV = 4, V = 5 }
	-- A support's tier from its name ("Pierce II" → 2); nil without one.
	local function tierOf(name)
		local roman = type(name) == "string" and name:match(" ([IV]+)$")
		return roman and ROMAN[roman] or nil
	end

	local function isLineage(gemData)
		local effect = gemData and gemData.grantedEffect
		return (effect and effect.isLineage) == true or (gemData and gemData.tags and gemData.tags.lineage) == true
	end

	local function statSetLabels(effect)
		local sets = effect and effect.statSets
		if type(sets) ~= "table" or #sets == 0 then return nil end
		local labels = { }
		for i, set in ipairs(sets) do labels[i] = tostring(set.label) end
		return labels
	end

	local function spiritAt(effect, level)
		local levels = effect and effect.levels
		local lv = type(levels) == "table" and levels[level or 1]
		return type(lv) == "table" and lv.spiritReservationFlat or nil
	end

	function gameCompat.gemDataRow(gemData, row)
		local effect = gemData.grantedEffect
		local support = effect and effect.support
		row.isVaal, row.isAwakened = nil, nil
		row.gemType = gemData.gemType
		row.family = gemData.gemFamily
		local ids = familyIds(effect)
		if #ids > 0 then row.familyIds = ids end
		if support then row.tier = tierOf(gemData.name) end
		row.gemTier = gemData.Tier
		row.weaponRequirements = gemData.weaponRequirements
		row.isLineage = isLineage(gemData)
		row.isMeta = (gemData.tags and gemData.tags.meta) == true
		row.maxLevel = effect and type(effect.levels) == "table" and #effect.levels or nil
		if effect and not support then row.statSets = statSetLabels(effect) end
		row.spiritReservation = spiritAt(effect, gemData.naturalMaxLevel)
	end

	function gameCompat.gemRow(gem, row)
		local gemData = gem.gemData
		local effect = (gemData and gemData.grantedEffect) or gem.grantedEffect
		if gemData then
			row.family = gemData.gemFamily
			local ids = familyIds(effect)
			if #ids > 0 then row.familyIds = ids end
			if isLineage(gemData) then row.isLineage = true end
		end
		if gem.corrupted then row.corrupted = true end
		if (tonumber(gem.corruptLevel) or 0) ~= 0 then row.corruptLevel = gem.corruptLevel end
		if not effect then return end
		if effect.support then
			-- Set by the last full recalculation (CalcSetup's MAIN pass).
			local se = gem.supportEffect
			if gem.enabled ~= false and type(se) == "table" and se.superseded then row.superseded = true end
			return
		end
		local labels = statSetLabels(effect)
		if labels and #labels > 1 then
			row.statSets = labels
			row.statSet = (type(gem.statSet) == "table" and gem.statSet[effect.id]) or 1
		end
		local spirit = spiritAt(effect, gem.level)
		if spirit then row.spiritReservation = spirit end
	end

	function gameCompat.snapshotGem(gem, row)
		local gemData = gem.gemData
		local effect = (gemData and gemData.grantedEffect) or gem.grantedEffect
		if not effect or effect.support then return end
		local labels = statSetLabels(effect)
		if not (labels and #labels > 1) then return end
		local index = (type(gem.statSet) == "table" and gem.statSet[effect.id]) or 1
		row.statSet = labels[index] or tostring(index)
	end

	-- PoB keeps `displaySkillList` current only for groups of the weapon set the
	-- main skill uses; those of another set are in the calculation's skill list.
	function gameCompat.calculatedSkills(group)
		local env = build.calcsTab and build.calcsTab.mainEnv
		if not env or group.usingSkillSet == env.weaponSet then return group.displaySkillList end
		local skills = { }
		for _, skill in ipairs(env.player.activeSkillList or { }) do
			if skill.socketGroup == group then skills[#skills + 1] = skill end
		end
		return skills
	end

	-- A support with an attack and a spell version of its skill grants those
	-- that match the skills it supports, or the first one when it supports
	-- neither kind (CalcSetup, after it made the group's skills).
	function gameCompat.grantedSkills(_group, entries)
		local function contextsOf(gem)
			local contexts = { }
			for _, support in ipairs(gem.gemData and gem.gemData.grantedEffectList or { }) do
				for _, entry in ipairs(support.support and entries or { }) do
					local effect = entry.effect
					local types = effect.skillTypes or { }
					local player = { }
					player.enemy = { player = player }
					if not effect.supportContext and calcLib.canGrantedEffectSupportActiveSkill(support, {
						activeEffect = { grantedEffect = effect, gemData = entry.gem.gemData, srcInstance = entry.gem }, skillTypes = types, actor = player,
					}) then
						contexts.attack = contexts.attack or types[SkillType.Attack]
						contexts.spell = contexts.spell or types[SkillType.Spell]
					end
				end
			end
			return contexts
		end
		local kept, seen = { }, { }
		for _, entry in ipairs(entries) do
			local context, keep = entry.effect.supportContext, true
			if context then
				local contexts = contextsOf(entry.gem)
				if contexts.attack or contexts.spell then keep = contexts[context] else keep = not seen[entry.gem] end
				seen[entry.gem] = true
			end
			if keep then kept[#kept + 1] = entry end
		end
		return kept
	end

	-- `set3` only on a build that has a third weapon set.
	function gameCompat.compareGroup(group, row)
		row.set1, row.set2 = group.set1 ~= false, group.set2 ~= false
		if ctx.slotChecks.weaponSetCount() >= 3 then row.set3 = group.set3 ~= false end
	end

	-- ------------------------------------------------------------------
	-- Gem assignments and warnings
	-- ------------------------------------------------------------------

	function gameCompat.refreshGemAssignments(tab)
		if type(tab.UpdateGlobalGemCountAssignments) == "function" then tab:UpdateGlobalGemCountAssignments() end
	end

	local updateSocketGroups = gameCompat.updateSocketGroups
	function gameCompat.updateSocketGroups(tab)
		updateSocketGroups(tab)
		gameCompat.refreshGemAssignments(tab)
	end

	local function modSum(name, default)
		local env = build.calcsTab and build.calcsTab.mainEnv
		local modDB = type(env) == "table" and env.modDB
		if type(modDB) ~= "table" or type(modDB.Sum) ~= "function" then return default end
		local ok, v = pcall(modDB.Sum, modDB, "BASE", nil, name)
		return (ok and type(v) == "number") and v or default
	end

	-- The warnings CalcPerform adds from the gem assignments (lineage
	-- supports over MaxLineageCount, more gem groups than SkillSlots),
	-- counted from the socket groups as UpdateGlobalGemCountAssignments
	-- counts them; nil when there is none.
	function gameCompat.skillWarnings()
		local tab = build.skillsTab
		local lineage, order, groupCount = { }, { }, 0
		for index, group in ipairs(tab and tab.socketGroupList or { }) do
			if group.enabled then
				local counts = false
				for _, gem in ipairs(group.gemList or { }) do
					local gemData = gem.gemData
					if gem.enabled and not counts then
						local effect = gem.grantedEffect or (gemData and gemData.grantedEffect)
						-- A support on a granted skill (including Default Attack)
						-- does not make the group occupy a skill slot.
						if not (effect and effect.support) then
							counts = not (gem.fromItem or gem.fromTree or (effect and (effect.fromItem or effect.fromTree)))
						end
					end
					if gemData and gem.enabled and gemData.grantedEffect and gemData.grantedEffect.support and isLineage(gemData) then
						local entry = lineage[gemData.name]
						if not entry then
							entry = { count = 0, groups = { } }
							lineage[gemData.name] = entry
							order[#order + 1] = gemData.name
						end
						entry.count = entry.count + 1
						entry.groups[#entry.groups + 1] = tostring(index)
					end
				end
				if counts then groupCount = groupCount + 1 end
			end
		end
		local warnings = { }
		local maxLineage = modSum("MaxLineageCount", 1)
		table.sort(order)
		for _, name in ipairs(order) do
			local entry = lineage[name]
			if entry.count > maxLineage then
				warnings[#warnings + 1] = string.format("%s is a lineage support socketed %d times (groups %s); Path of Building allows %d "
					.. "of each lineage support", name, entry.count, table.concat(entry.groups, ", "), maxLineage)
			end
		end
		local slots = modSum("SkillSlots", nil)
		if slots and groupCount > slots then
			warnings[#warnings + 1] = string.format("%d skill groups use gem slots but the build has %d skill slots", groupCount, slots)
		end
		return #warnings > 0 and warnings or nil
	end
end
