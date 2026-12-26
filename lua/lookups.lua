-- Read-only lookups for lua/bridge.lua: lookup_gem's `lookupGem` (gems, and
-- skills granted by items and passives) and get_passive_tree's `lookupNodes`
-- (any passive of the build's tree by id or name). They read PoB's data and the
-- build's tree and change neither; nothing is recalculated.
--
-- lookupGem never feeds a command that changes or tries gems: those resolve
-- names with the bridge's findGemByName (PoB's own gem search) alone, so a
-- granted skill cannot become a gem there.
--
-- Where PoB keeps granted skills: PoB-PoE2 has a gem entry for most of them,
-- flagged so that its gem search leaves them out (gameCompat.isGrantedGem);
-- the rest, and all of PoB 1's, are only granted effects in data.skills, next
-- to monster skills, minion skills and the helper effects of gems. Of those an
-- effect counts only when PoB flags it `fromItem` or `fromTree` (or
-- UNFLAGGED_ITEM_SKILLS lists it), it is no support, no gem has it, and it is
-- not both hidden and without a description (PoB-PoE2's Thorns: a helper for
-- its calculation).
return function(ctx)
	local gameCompat, DISPATCH, userError = ctx.gameCompat, ctx.DISPATCH, ctx.userError

	-- ------------------------------------------------------------------
	-- Gems and granted skills
	-- ------------------------------------------------------------------

	-- The level a granted skill is described at when it has no gem entry, or
	-- lacks its entry's natural maximum level: 20 where PoB has it, else its
	-- highest one (PoB lists only the levels items grant).
	local DESCRIBED_LEVEL = 20

	-- Effect ids of skills items grant although PoB does not flag them
	-- `fromItem`. PoB 1's CallOfSteel: the uniques Entropic Devastation and
	-- Steelworm say "Grants Call of Steel".
	local UNFLAGGED_ITEM_SKILLS = { CallOfSteel = true }

	local function norm(name) return (name:lower():gsub("^%s+", ""):gsub("%s+$", "")) end

	-- The granted skills only data.skills has, by effect id.
	local grantedEffects
	local function effectsWithoutGem()
		if grantedEffects then return grantedEffects end
		local ofGem = { }
		for _, gemData in pairs(data.gems) do
			for _, effect in ipairs(gemData.grantedEffectList or { }) do ofGem[effect] = true end
		end
		grantedEffects = { }
		for id, effect in pairs(data.skills) do
			if (effect.fromItem or effect.fromTree or UNFLAGGED_ITEM_SKILLS[id]) and not effect.support and not ofGem[effect]
				and (effect.description or not effect.hidden) then
				grantedEffects[id] = effect
			end
		end
		return grantedEffects
	end

	-- What the data says about where a granted skill comes from.
	local function sourceOf(effect, gemData)
		local uniqueTriggered = gemData and gemData.uniqueTriggered and true or nil
		return {
			grantedBy = (effect.fromItem or UNFLAGGED_ITEM_SKILLS[effect.id]) and "item" or effect.fromTree and "tree" or nil,
			uniqueTriggered = uniqueTriggered,
			triggered = uniqueTriggered or (effect.skillTypes and effect.skillTypes[SkillType.InbuiltTrigger]) and true or nil,
		}
	end

	local function sourceText(source)
		local text = source.grantedBy == "tree" and "from the passive tree" or "from an item"
		if source.uniqueTriggered then return text .. ", triggered by a unique" end
		return source.triggered and (text .. ", triggered") or text
	end

	local function describeGem(gemData)
		local row = ctx.describeGemData(gemData)
		gameCompat.describeGemText(gemData, row)
		return row
	end

	-- `skill` = { effect, gemData (nil: only in data.skills) }.
	local function describeGranted(skill)
		local effect, gemData, row = skill.effect, skill.gemData, nil
		local levels, highest = effect.levels or { }, nil
		for l in pairs(levels) do
			if type(l) == "number" and l > (highest or 0) then highest = l end
		end
		local level = levels[DESCRIBED_LEVEL] and DESCRIBED_LEVEL or highest
		if gemData then
			if not level or levels[gemData.naturalMaxLevel] then
				row = describeGem(gemData)
			else
				-- PoB's entry with a level the skill has; PoB's own stays as it is.
				row = describeGem(setmetatable({ naturalMaxLevel = level }, { __index = gemData }))
				row.naturalMaxLevel, row.statsLevel = nil, level
			end
			row.maxLevel = highest
		else
			row = { name = effect.name, grantedEffectId = effect.id, isSupport = false, statsLevel = level, maxLevel = highest }
			-- A stand-in gem for PoB's tooltip, never part of the reply. It
			-- reads the attack tag to choose between attack and cast time lines.
			gameCompat.describeGemText({
				name = effect.name, grantedEffect = effect, grantedEffectId = effect.id, naturalMaxLevel = level,
				grantedEffectList = { effect }, additionalGrantedEffects = { }, gemType = "", tagString = "",
				tags = { attack = effect.skillTypes and effect.skillTypes[SkillType.Attack] or nil },
				reqStr = 0, reqDex = 0, reqInt = 0,
			}, row)
			if not row.stats then row.statsLevel = nil end
		end
		row.grantedSkill = true
		for key, value in pairs(sourceOf(effect, gemData)) do row[key] = value end
		return row
	end

	local function byId(a, b) return a.effect.id < b.effect.id end

	local function ambiguous(name, skills, ordinary)
		table.sort(skills, byId)
		local list = { }
		for i, skill in ipairs(skills) do
			list[i] = skill.effect.id .. (ordinary and "" or " (" .. sourceText(sourceOf(skill.effect, skill.gemData)) .. ")")
		end
		userError(string.format('%d different %s are named "%s": %s.%s', #skills, ordinary and "gems" or "granted skills", name, table.concat(list, ", "),
			ordinary and "" or " Look one up by its effect id."))
	end

	local function lookupGem(name)
		if type(name) == "string" and data and data.gems and data.skills then
			local want = norm(name)
			local gems, granted, others = { }, { }, { }
			for _, gemData in pairs(data.gems) do
				if gemData.name and norm(gemData.name) == want then
					local list = gameCompat.isGrantedGem(gemData) and granted or gems
					list[#list + 1] = { effect = gemData.grantedEffect, gemData = gemData }
				end
			end
			if #gems == 1 then return describeGem(gems[1].gemData) end
			if #gems > 1 then ambiguous(name, gems, true) end
			for _, effect in pairs(effectsWithoutGem()) do
				if norm(effect.name) == want then others[#others + 1] = { effect = effect } end
			end
			local first = #granted > 0 and granted or others
			if #first > 1 then
				if first ~= others then
					for _, skill in ipairs(others) do first[#first + 1] = skill end
				end
				ambiguous(name, first)
			end
			if #first == 1 then
				local row = describeGranted(first[1])
				-- A gem entry comes before effects of the same name: name those.
				if first ~= others and #others > 0 then
					table.sort(others, byId)
					row.sameName = { }
					for i, skill in ipairs(others) do row.sameName[i] = skill.effect.id end
				end
				return row
			end
			for _, gemData in pairs(data.gems) do
				if norm(gemData.grantedEffect.id) == want and gameCompat.isGrantedGem(gemData) then
					return describeGranted({ effect = gemData.grantedEffect, gemData = gemData })
				end
			end
			for id, effect in pairs(effectsWithoutGem()) do
				if norm(id) == want then return describeGranted({ effect = effect }) end
			end
		end
		local gemData, errMsg = ctx.findGemByName(name)
		if not gemData then userError(errMsg or ("Gem not found: " .. tostring(name))) end
		return describeGem(gemData)
	end

	DISPATCH.lookupGem = { handler = function(cmd) return { gem = lookupGem(cmd.name) } end }

	-- ------------------------------------------------------------------
	-- Passives
	-- ------------------------------------------------------------------

	-- Nodes listed for one name; many small passives share one.
	local MAX_MATCHES = 20

	-- Placeholders of cluster jewel sockets, and artwork (PoB-PoE2), are no passives.
	local function isPassive(node)
		return not (node.isProxy or (node.group and node.group.isProxy) or node.type == "OnlyImage")
	end

	-- The node as the build has it (tattoos, timeless jewels, choices), else
	-- the tree's own: PoB's spec leaves out passives that are not drawn on the
	-- tree (cluster jewel notables, anoint-only ones).
	local function nodeById(id)
		local spec = build.spec
		return spec.nodes[id] or spec.tree.nodes[id]
	end

	-- What can be chosen on the node: a PoE1 mastery's effects, or PoE2's
	-- options (gameCompat.nodeOptions). PoB lists every effect among an
	-- unallocated mastery's stats, so its own stats come back empty.
	local function nodeOptions(node)
		if node.type == "Mastery" and node.masteryEffects and not (build.spec.hashOverrides or { })[node.id] then
			return ctx.nodeBatch.masteryEffectList(node), not node.alloc and { } or nil
		end
		return gameCompat.nodeOptions(node)
	end

	local function describeNode(node)
		local treeNode = build.spec.tree.nodes[node.id]
		local desc = ctx.describeTreeNode(node, true)
		local options, ownStats = nodeOptions(node)
		local onTree
		if not build.spec.nodes[node.id] then onTree = false end
		return {
			id = node.id,
			name = node.dn,
			-- The tree's name where a tattoo, timeless jewel or choice changed it.
			treeName = treeNode and treeNode.dn ~= node.dn and treeNode.dn or nil,
			type = node.type,
			allocated = desc.alloc,
			onTree = onTree,
			ascendancyName = node.ascendancyName,
			stats = ownStats or desc.stats,
			effect = desc.effect,
			weaponSet = desc.weaponSet,
			attribute = desc.attribute,
			choice = desc.choice,
			options = options,
			recipe = treeNode and type(treeNode.recipe) == "table" and #treeNode.recipe > 0
				and gameCompat.itemData.recipeText(treeNode) or nil,
		}
	end

	local function nodesNamed(name)
		local spec, want, found = build.spec, norm(name), { }
		local function named(node) return type(node.dn) == "string" and norm(node.dn) == want end
		for id, node in pairs(spec.nodes) do
			local treeNode = spec.tree.nodes[id]
			if isPassive(node) and (named(node) or (treeNode and named(treeNode))) then found[#found + 1] = node end
		end
		for id, node in pairs(spec.tree.nodes) do
			if not spec.nodes[id] and isPassive(node) and named(node) then found[#found + 1] = node end
		end
		return found
	end

	local function lookupNode(ref)
		local spec = build.spec
		local id = type(ref) == "number" and ref or (type(ref) == "string" and tonumber(ref:match("^%s*(%d+)%s*$"))) or nil
		local found, reason
		if id then
			local node = nodeById(id)
			if node and isPassive(node) then
				found = { node }
			else
				found, reason = { }, node and ("Node " .. id .. " is artwork or a placeholder, not a passive")
					or ("Node " .. id .. " is not on the build's passive tree (" .. tostring(spec.treeVersion) .. ")")
			end
		else
			found = nodesNamed(ref)
			if #found == 0 then
				reason = 'No passive on the build\'s passive tree (' .. tostring(spec.treeVersion) .. ') is named "' .. ref .. '"; give the exact name or an id'
			end
		end
		-- Allocated ones first, then those on the tree, while choosing which to list.
		local function rank(node) return node.alloc and 0 or spec.nodes[node.id] and 1 or 2 end
		table.sort(found, function(a, b)
			local ra, rb = rank(a), rank(b)
			if ra ~= rb then return ra < rb end
			return a.id < b.id
		end)
		local listed = { }
		for i = 1, math.min(#found, MAX_MATCHES) do listed[i] = found[i] end
		table.sort(listed, function(a, b) return a.id < b.id end)
		for i, node in ipairs(listed) do listed[i] = describeNode(node) end
		return { request = ref, nodes = listed, more = #found > #listed and #found - #listed or nil, reason = reason }
	end

	DISPATCH.lookupNodes = {
		handler = function(cmd)
			if type(cmd.nodes) ~= "table" then userError("nodes must be an array of node ids or names") end
			local out = { }
			for i, ref in ipairs(cmd.nodes) do
				if type(ref) ~= "number" and type(ref) ~= "string" then userError("nodes[" .. i .. "] must be a node id or a name") end
				out[i] = lookupNode(ref)
			end
			return { lookup = out }
		end,
	}
end
