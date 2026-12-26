-- The probe's copy of the passive tree (loaded by lua/probe.lua).
--
-- PoB recomputes paths and dependencies after every node change, so a variant
-- with several node changes (or one that moves or drops nodes allocated
-- before) cannot be handed to PoB's calculator as a set of added or removed
-- nodes. Its calculator also takes a whole tree, though: `override.spec`.
-- Such a variant is applied to a copy of build.spec with PoB's own AllocNode /
-- DeallocNode, in probeCommit's order and with its checks and messages, and
-- the calculator reads the copy. The build's own tree is never changed.
--
-- The copy is a PassiveSpec with its own nodes, linked to each other as the
-- build's are, made field by field: PoB's constructor would set the global
-- jewel radii and rebuild every path several times. What PoB replaces but
-- never writes into (stat lines, mods, the tree's data) is shared. Its `build`
-- is a view of the real one with its own tree tab, whose search cache PoB
-- resets on every change.
--   * Before each variant every node is put back to what the build's node is
--     now (sync), so a changed tree, jewel, class or build is always followed;
--     nodes made anew since (a build load, cluster jewel graphs) or an error
--     half-way drop the copy, and the next variant makes another one.
--   * Paths and dependencies are not copied: the first change of a variant
--     takes the build's own, and PoB rebuilds the copy's after every change.
--     Among equally short paths PoB's choice depends on the order of a Lua
--     table with the whole session's history: a later node with several takes
--     the slow path.
--   * PoB-PoE2's CalcSetup writes a node's weapon set into its mods in place,
--     so a node in another weapon set than the build's gets its own mods.
--
-- What only a full recalculation does stays with the slow path. Known before
-- (slowReason) or only once the variant was applied or calculated (apply,
-- check): changes to skill-granting nodes, cluster jewel sockets, sockets whose
-- jewel is a timeless or cluster jewel or grants a skill or a passive, masteries
-- chosen in the same variant, jewels over their limit, item-granted passives,
-- skills or explosions that come or go, a lost weapon keystone (PoB empties
-- weapon slots), an automatic character level.
return function(ctx)
	local gameCompat, userError = ctx.gameCompat, ctx.userError
	local grantsSkill, nodeLabel = ctx.grantsSkill, ctx.nodeLabel

	local T = { }
	gameCompat.allocNeedsCopy = gameCompat.allocNeedsCopy or function(_set) return false end

	-- Raised inside a variant for a reason only a full recalculation covers.
	local function slow(reason) error({ needsRecalc = reason }, 0) end

	-- ------------------------------------------------------------------
	-- The copy
	-- ------------------------------------------------------------------

	-- Node fields the copy keeps for itself: links to other nodes, and tables
	-- PoB empties or fills in place.
	local OWN_NODE = { linked = true, power = true, depends = true, path = true, pathRoot = true, intuitiveLeapLikesAffecting = true,
		grantedSkills = true, finalModList = true, visited = true, reminderText = true }
	-- Fields a node change can alter; one that differs means the whole node is put back.
	local NODE_STATE = { "alloc", "allocMode", "sd", "dn", "modList", "conqueredBy", "isFreeAllocate", "isGrantedPassive", "allMasteryOptions" }
	-- Spec fields the copy keeps for itself or does without (undo states, class proxies).
	local OWN_SPEC = { nodes = true, allocNodes = true, build = true, subGraphs = true, Object = true, UndoHandler = true, _parentInit = true,
		undo = true, redo = true, BuildClusterJewelGraphs = true, CollectGrantedPassiveNodesFromItems = true }
	-- Tables of PoB's tree data: shared, never copied.
	local SHARED_SPEC = { tree = true, curClass = true, curAscendClass = true, curSecondaryAscendClass = true, jewel_data = true }

	local function shallow(t)
		local out = { }
		for k, v in pairs(t) do out[k] = v end
		return out
	end

	local function putBackNode(mine, live)
		for k in pairs(mine) do
			if not OWN_NODE[k] and rawget(live, k) == nil then mine[k] = nil end
		end
		for k, v in pairs(live) do
			if not OWN_NODE[k] then mine[k] = v end
		end
		local reminder = rawget(live, "reminderText")
		mine.reminderText = type(reminder) == "table" and shallow(reminder) or reminder
	end

	local function make(live)
		local copy = { spec = setmetatable({ }, getmetatable(live)), live = live, build = build, map = { }, liveList = { }, mineList = { } }
		local spec, map = copy.spec, copy.map
		local treeTab = setmetatable({ viewer = { } }, { __index = build.treeTab })
		spec.build = setmetatable({ treeTab = treeTab }, { __index = build })
		spec.nodes, spec.subGraphs = { }, { }
		local count = 0
		for id, node in pairs(live.nodes) do
			local mine = setmetatable({ power = { }, depends = { }, intuitiveLeapLikesAffecting = { }, grantedSkills = { } }, getmetatable(node))
			putBackNode(mine, node)
			spec.nodes[id], map[node] = mine, mine
			count = count + 1
			copy.liveList[count], copy.mineList[count] = node, mine
		end
		for node, mine in pairs(map) do
			local linked = { }
			for i, other in ipairs(node.linked) do
				linked[i] = map[other] or error("a node links to one that is not on the tree", 0)
			end
			mine.linked = linked
		end
		-- (The caller refuses changes to cluster jewel sockets; this makes sure.)
		spec.BuildClusterJewelGraphs = function() slow("the change rebuilds the cluster jewel graphs") end
		if type(live.CollectGrantedPassiveNodesFromItems) == "function" then
			-- PoB-PoE2: the passives the items grant, as the calculation finds
			-- them; a full recalculation then allocates them (see check).
			spec.CollectGrantedPassiveNodesFromItems = function(self, ...)
				local granted = getmetatable(live).CollectGrantedPassiveNodesFromItems(self, ...)
				copy.granted = copy.granted or granted
				return granted
			end
		end
		return copy
	end

	-- Whether the copy still pairs up with the build's nodes.
	local function current(copy)
		if copy.live ~= build.spec or copy.build ~= build then return false end
		local count, map, nodes = 0, copy.map, copy.spec.nodes
		for id, node in pairs(copy.live.nodes) do
			local mine = map[node]
			if mine == nil or nodes[id] ~= mine then return false end
			count = count + 1
		end
		return count == #copy.liveList
	end

	-- Put the copy back to the build's tree.
	local function sync(copy)
		local live, spec = copy.live, copy.spec
		for k in pairs(spec) do
			if not OWN_SPEC[k] and rawget(live, k) == nil then spec[k] = nil end
		end
		for k, v in pairs(live) do
			if not OWN_SPEC[k] then spec[k] = type(v) == "table" and not SHARED_SPEC[k] and shallow(v) or v end
		end
		local mineList = copy.mineList
		for i, node in ipairs(copy.liveList) do
			local mine = mineList[i]
			for j = 1, #NODE_STATE do
				local field = NODE_STATE[j]
				if mine[field] ~= node[field] then
					putBackNode(mine, node)
					break
				end
			end
			-- (PoB's path finding reads an unallocated node's weapon set too.)
			if not node.alloc and mine.allocMode ~= nil and mine.allocMode ~= 0 then mine.allocMode = 0 end
		end
		local allocNodes = { }
		for id in pairs(live.allocNodes) do allocNodes[id] = spec.nodes[id] end
		spec.allocNodes = allocNodes
		copy.granted = nil
	end

	-- The one copy; weak, so it never keeps a replaced build in memory. `held`
	-- keeps it for the length of a command.
	local kept, held = setmetatable({ }, { __mode = "v" }), nil
	function T.release() held = nil end
	local function drop() kept.copy, held = nil, nil end

	local function acquire()
		local copy = kept.copy
		if copy and not current(copy) then copy = nil end
		copy = copy or make(build.spec)
		kept.copy, held = copy, copy
		sync(copy)
		return copy
	end

	-- `mine` gets the build's own path and dependencies (see the header).
	local function takePaths(copy, mine, node)
		local map = copy.map
		local function mapped(list)
			local out = { }
			for i, other in ipairs(list) do out[i] = map[other] end
			return out
		end
		mine.path = node.path and mapped(node.path) or nil
		mine.pathRoot = node.pathRoot and map[node.pathRoot] or nil
		mine.depends = mapped(node.depends or { })
		mine.intuitiveLeapLikesAffecting = mapped(node.intuitiveLeapLikesAffecting or { })
	end

	-- ------------------------------------------------------------------
	-- What stays with the slow path
	-- ------------------------------------------------------------------

	local function jewelIn(spec, node)
		return node.type == "Socket" and build.itemsTab.items[spec.jewels[node.id] or 0] or nil
	end

	-- Why the jewel in a changed socket needs a full recalculation, or nil.
	local function slowJewel(item)
		if item == nil then return nil end
		local data = item.jewelData or { }
		if data.conqueredBy then return "a timeless jewel" end
		if item.clusterJewel or data.clusterJewelValid or data.blightcoreNotables and #data.blightcoreNotables > 0 then return "a cluster jewel" end
		if type(item.grantedSkills) == "table" and #item.grantedSkills > 0 then return "a jewel that grants a skill" end
		for _, mod in ipairs(item.modList or { }) do
			if mod.name == "GrantedPassive" then return "a jewel that grants a passive" end
			if mod.name == "ExtraSkill" or mod.name == "CanExplode" then return "a jewel that grants a skill" end
		end
		return nil
	end

	local WEAPON_FLAGS = { GiantsBlood = "giantsBlood", InstrumentsOfPower = "instrumentsOfPower", LordOfTheWilds = "lordOfTheWilds",
		ArcaneArchery = "arcaneArchery" }
	-- PoB-PoE2 empties weapon slots when a passive that allowed the weapons goes.
	local function losesWeapons(node)
		local flags = build.itemsTab.lastWeaponFlagState
		if not flags then return false end
		for _, mod in ipairs(node.modList or { }) do
			if WEAPON_FLAGS[mod.name] and flags[WEAPON_FLAGS[mod.name]] then return true end
		end
		return false
	end

	-- Whether removing `set` can empty a weapon slot.
	function T.losesWeapons(set)
		for node in pairs(set) do if losesWeapons(node) then return true end end
		return false
	end

	local function slowNode(spec, node, removed)
		if node.expansionJewel ~= nil then return "node " .. nodeLabel(node) .. " is a cluster jewel expansion socket" end
		local jewel = slowJewel(jewelIn(spec, node))
		if jewel then return "node " .. nodeLabel(node) .. " is a jewel socket holding " .. jewel end
		if grantsSkill(node) then return "node " .. nodeLabel(node) .. " grants a skill" end
		if removed and losesWeapons(node) then return "removing node " .. nodeLabel(node) .. " can empty a weapon slot" end
		return nil
	end

	-- Why a change of the node set `set` of the build's tree cannot go through
	-- the copy (or, for one change, the calculator) exactly, or nil.
	function T.slowSet(set, removed)
		for node in pairs(set) do
			local why = slowNode(build.spec, node, removed)
			if why then return why end
		end
		return nil
	end

	-- Why this build's tree cannot be copied exactly, or nil.
	function T.slowBuild()
		local spec, tab = build.spec, build.itemsTab
		if build.characterLevelAutoMode then return "Path of Building sets this build's character level from its passive points" end
		for id, node in pairs(spec.allocNodes) do
			if spec.nodes[id] ~= node then return "node " .. nodeLabel(node) .. " is allocated but not on the tree" end
		end
		for nodeId, slot in pairs(tab.sockets or { }) do
			if (slot.selItemId or 0) ~= (spec.jewels[nodeId] or 0) then return slot.slotName .. " and the tree disagree about its jewel" end
		end
		for nodeId, itemId in pairs(spec.jewels) do
			local data = spec.allocNodes[nodeId] and tab.items[itemId] and tab.items[itemId].jewelData
			local conqueror = data and data.conqueredBy and data.conqueredBy.conqueror
			-- (It changes the passives on the way from its socket to the class start.)
			if conqueror and conqueror.type == "abyss_special" then return "a jewel's effect depends on the path to its socket" end
		end
		return nil
	end

	-- ------------------------------------------------------------------
	-- One variant
	-- ------------------------------------------------------------------

	local function idSet(nodes)
		local out = { }
		for id in pairs(nodes) do out[id] = true end
		return out
	end

	-- The weapon set CalcSetup writes into a node's mods must not reach mods
	-- the build's own tree uses.
	local function ownMods(copy)
		for i, node in ipairs(copy.liveList) do
			local mine = copy.mineList[i]
			if (mine.allocMode or 0) ~= (node.allocMode or 0) then
				local list = ctx.construct("ModList")
				for _, mod in ipairs(mine.modList or { }) do list:AddMod(copyTable(mod)) end
				mine.modList = list
			end
		end
	end

	-- PoB's path search visits the allocated nodes in the order of a Lua table
	-- with the whole session's history, which the copy cannot share, then the
	-- others level by level in the order of the nodes' links. These follow the
	-- shortest ways back from a node (`pathDist` is PoB's own distance) and
	-- tell what the links alone decide; nil: the table's order matters.
	local firstParent
	local function parents(node)
		local out, special = { }, node.unlockConstraint ~= nil or node.variantRequirement ~= nil
		for _, other in ipairs(node.linked) do
			if other.pathDist and other.pathDist + 1 == node.pathDist and other.type ~= "Mastery"
				and (other.ascendancyName == node.ascendancyName or other.pathDist == 0 and not node.ascendancyName) then
				out[#out + 1] = other
				special = special or other.unlockConstraint ~= nil or other.variantRequirement ~= nil or other.alloc ~= (other.pathDist == 0)
					or other.alloc and (#(other.intuitiveLeapLikesAffecting or { }) > 0 or (other.allocMode or 0) ~= 0)
			end
		end
		return out, special
	end
	local function linkIndex(node, other)
		for i, linked in ipairs(node.linked) do if linked == other then return i end end
		return 0
	end
	-- Whether `a` is visited before `b`, both unallocated and equally far.
	local function before(a, b)
		if a.pathDist > 1 then
			local pa, pb = firstParent(a), firstParent(b)
			if not (pa and pb) then return nil end
			if pa ~= pb then return before(pa, pb) end
			return linkIndex(pa, a) < linkIndex(pa, b)
		end
		-- Next to the allocated tree: only when the same nodes lead to both, in the same order.
		local ra, rb = parents(a), parents(b)
		if #ra ~= #rb then return nil end
		local answer = nil
		for _, root in ipairs(ra) do
			local ia, ib = linkIndex(root, a), linkIndex(root, b)
			if ib == 0 or answer ~= nil and answer ~= (ia < ib) then return nil end
			answer = ia < ib
		end
		return answer
	end
	function firstParent(node)
		local list, special = parents(node)
		if #list > 1 and special then return nil end
		local first = list[1]
		for i = 2, #list do
			local answer = before(first, list[i])
			if answer == nil then return nil end
			if not answer then first = list[i] end
		end
		return first
	end

	-- How far every node is from the allocated ones weapon set `mode` can use
	-- (PoB-PoE2's GetAllocationPath, which searches them in table order too).
	local function modeDistances(spec, mode)
		local dist, queue = { }, { }
		for _, node in pairs(spec.allocNodes) do
			if (node.allocMode or 0) == 0 or node.allocMode == mode then
				dist[node] = 0
				queue[#queue + 1] = node
			end
		end
		local i = 1
		while queue[i] do
			local node = queue[i]
			i = i + 1
			for _, other in ipairs(node.type ~= "Mastery" and node.linked or { }) do
				local global = other.type == "Keystone" or other.type == "Socket" or other.containJewelSocket
				if not dist[other] and not other.alloc and not global and other.type ~= "ClassStart" and other.type ~= "AscendClassStart"
					and (node.ascendancyName == other.ascendancyName or dist[node] == 0 and not other.ascendancyName) then
					dist[other] = dist[node] + 1
					queue[#queue + 1] = other
				end
			end
		end
		return dist
	end

	-- Whether `path`, found for weapon set `mode`, is not the only shortest one.
	local function modeTied(spec, path, mode)
		local dist = modeDistances(spec, mode)
		for i, step in ipairs(path) do
			local far = dist[step]
			if far ~= #path + 1 - i or step.unlockConstraint or step.variantRequirement then return true end
			for _, other in ipairs(step.linked) do
				if far > 1 and dist[other] == far - 1 and other ~= path[i + 1] and other.type ~= "Mastery" then return true end
			end
		end
		return false
	end

	-- Whether PoB's choice of `path` (allocPath of `node`) could be another one on the build's tree.
	local function tied(spec, node, path, mode)
		if #(node.intuitiveLeapLikesAffecting or { }) > 0 then return false end
		if path ~= node.path then
			-- PoB-PoE2's own search for a weapon set (or its way back through one).
			return mode == 0 or modeTied(spec, path, mode)
		end
		if mode == 0 and node.pathRoot and (node.pathRoot.allocMode or 0) ~= 0 then return true end
		for i, step in ipairs(path) do
			if step.alloc then return true end
			if i < #path then
				if firstParent(step) ~= path[i + 1] then return true end
			else
				-- Which allocated node it starts from matters only between weapon sets.
				local list, special = parents(step)
				if #list == 0 or #list > 1 and special then return true end
			end
		end
		return false
	end

	-- deallocNodesBatch, then allocNodesBatch (lua/bridge.lua), on the copy.
	-- `touched`: every node either changed on the way.
	local function change(copy, checked, touched)
		local spec, live = copy.spec, copy.live
		local first = true
		local function touch(before, after)
			for id in pairs(before) do if not after[id] then touched[id] = true end end
			for id in pairs(after) do if not before[id] then touched[id] = true end end
		end
		for _, node in ipairs(checked.removeList) do
			local mine = spec.nodes[node.id]
			if spec.allocNodes[node.id] then
				if first then takePaths(copy, mine, node) end
				first = false
				spec:DeallocNode(mine)
			end
		end
		touch(live.allocNodes, spec.allocNodes)
		local opts = checked.treeOpts
		if #checked.addList == 0 and not (opts and #opts.listed > 0) then return end
		local nodes, choiceParent = { }, { }
		for i, node in ipairs(checked.addList) do
			nodes[i] = spec.nodes[node.id]
			if first then takePaths(copy, nodes[i], node) end
		end
		for _, mine in ipairs(nodes) do
			if not mine.alloc and not mine.path then
				userError("Node " .. nodeLabel(mine) .. " cannot be allocated: no path from the allocated tree reaches it" .. gameCompat.noPathReason(mine, spec))
			end
			if mine.isMultipleChoiceOption and mine.linked[1] then
				local parent = mine.linked[1]
				local other = choiceParent[parent]
				if other then
					userError("Nodes " .. nodeLabel(other) .. " and " .. nodeLabel(mine) .. " are options of the same choice; only one can be allocated")
				end
				choiceParent[parent] = mine
			end
		end
		gameCompat.checkAllocations(spec, nodes, opts, true)
		local before = idSet(spec.allocNodes)
		for i, mine in ipairs(nodes) do
			local path = nil
			if first then
				-- A weapon set's own path, found on the build's tree (see the header).
				local livePath = gameCompat.allocPath(live, checked.addList[i], opts)
				if livePath and livePath ~= checked.addList[i].path then
					path = { }
					for j, other in ipairs(livePath) do path[j] = copy.map[other] end
				end
			elseif not mine.alloc then
				local own = gameCompat.allocPath(spec, mine, opts)
				if own and tied(spec, mine, own, opts and opts.weaponSet or 0) then
					slow("node " .. nodeLabel(mine) .. " has several equally short paths")
				end
			end
			first = false
			gameCompat.allocNode(spec, mine, opts, path)
		end
		gameCompat.finishAllocations(spec, opts, before)
		for _, mine in ipairs(nodes) do
			if not spec.allocNodes[mine.id] then userError("Node " .. nodeLabel(mine) .. " could not be allocated") end
		end
		touch(before, spec.allocNodes)
	end

	-- `limitDisabled`, which every calculation sets on the build's own jewels
	-- (over their limit) and path finding reads: { data, value } each.
	local function jewelLimits()
		local out = { }
		for _, itemId in pairs(build.spec.jewels) do
			local item = build.itemsTab.items[itemId]
			if item and item.jewelData then out[#out + 1] = { data = item.jewelData, value = item.jewelData.limitDisabled } end
		end
		return out
	end

	-- Apply `checked`'s node changes to the copy. Returns the change:
	-- `spec` for the calculator's override, `added` / `removed` node sets,
	-- check(env) (why the finished calculation needs a full recalculation, or
	-- nil) and undo(), to be called after the calculation whatever came of it.
	-- Raises { needsRecalc = reason } or a user error.
	function T.apply(checked)
		local limits = jewelLimits()
		local ok, res = pcall(function()
			local copy = acquire()
			local touched = { }
			change(copy, checked, touched)
			local spec, live = copy.spec, copy.live
			for id in pairs(touched) do
				local node, mine = live.nodes[id], spec.nodes[id]
				local removed = live.allocNodes[id] ~= nil
				-- (An unallocated node's mods are not the ones it had or gets: every effect of a mastery, no option of a choice.)
				local why = removed and slowNode(live, node, true) or not (removed and not mine.alloc) and slowNode(spec, mine, false)
				if why then slow(why) end
				if node.type == "Socket" and (live.jewels[id] or 0) ~= 0 then
					for _, l in ipairs(limits) do
						if l.value then slow("a jewel is over its limit") end
					end
				end
			end
			ownMods(copy)
			return copy
		end)
		if not ok then
			drop()
			error(res, 0)
		end
		local copy = res
		local spec, live = copy.spec, copy.live
		local out = { spec = spec, added = { }, removed = { } }
		for id, mine in pairs(spec.allocNodes) do if not live.allocNodes[id] then out.added[mine] = true end end
		for id in pairs(live.allocNodes) do if not spec.allocNodes[id] then out.removed[spec.nodes[id]] = true end end

		function out.check(env)
			for _, l in ipairs(limits) do
				if l.data.limitDisabled ~= l.value then return "the change puts a jewel over its limit or back under it" end
			end
			if copy.granted then
				for id in pairs(copy.granted) do
					if not spec.allocNodes[id] then return "the change alters the passives items grant" end
				end
				for id, mine in pairs(spec.allocNodes) do
					if gameCompat.isGrantedPassive(mine) and not copy.granted[id] then return "the change alters the passives items grant" end
				end
			end
			return T.newSkills(env)
		end
		function out.undo()
			for _, l in ipairs(limits) do l.data.limitDisabled = l.value end
			copy.granted = nil
		end
		return out
	end

	-- A variant failed while the copy was in use: it is not used again.
	T.drop = drop

	-- ------------------------------------------------------------------
	-- Skills only a full recalculation creates or removes
	-- ------------------------------------------------------------------

	local THORNS_STATS = { "PhysicalMin", "PhysicalMax", "FireMin", "FireMax", "ColdMin", "ColdMax", "LightningMin", "LightningMax", "ChaosMin", "ChaosMax" }
	local function hasThorns(modDB)
		local flag = ModFlag and ModFlag.Thorns
		if not flag then return false end -- PoB has none
		while modDB do
			for _, stat in ipairs(THORNS_STATS) do
				for _, mod in ipairs(modDB.mods[stat] or { }) do
					if mod.type == "BASE" and bit.band(mod.flags or 0, flag) ~= 0 then return true end
				end
			end
			modDB = modDB.parent
		end
		return false
	end

	local function skillList(env)
		local out = { }
		for _, list in ipairs({ env.grantedSkillsNodes or { }, env.grantedSkillsItems or { } }) do
			for _, skill in ipairs(list) do
				out[#out + 1] = tostring(skill.skillId) .. "|" .. tostring(skill.source) .. "|" .. tostring(skill.slotName)
			end
		end
		for _, source in ipairs(env.explodeSources or { }) do out[#out + 1] = "explode|" .. tostring(source.modSource or source.id) end
		if hasThorns(env.modDB) then out[#out + 1] = "thorns" end
		table.sort(out)
		return table.concat(out, "\n")
	end

	-- Why `env` (the calculation of a variant) holds other granted skills than
	-- the build's last recalculation, whose socket groups the calculator read; or nil.
	function T.newSkills(env)
		if skillList(env) ~= skillList(build.calcsTab.mainEnv) then return "the change alters the skills the build is granted" end
		return nil
	end

	-- ------------------------------------------------------------------
	-- Connection to the class start
	-- ------------------------------------------------------------------

	-- The allocated nodes PoB drops as well once `removed` (a node and those
	-- that depend on it) is gone: PoB-PoE2's weapon-set nodes do not count as
	-- its dependents, but lose their connection too. A node set, or nil.
	function T.alsoLost(spec, removed)
		local modes, starts = { }, { }
		for _, node in pairs(spec.allocNodes) do
			if (node.allocMode or 0) ~= 0 then modes[node.allocMode] = true end
			if node.type == "ClassStart" or node.type == "AscendClassStart" or node.isFreeAllocate then starts[#starts + 1] = node end
		end
		if next(modes) == nil then return nil end
		local lost = nil
		modes[0] = true
		for mode in pairs(modes) do
			local visited, stack = { }, { }
			local function visit(node)
				if not visited[node] and not removed[node] and spec.allocNodes[node.id] == node
					and ((node.allocMode or 0) == 0 or node.allocMode == mode) then
					visited[node] = true
					stack[#stack + 1] = node
				end
			end
			for _, node in ipairs(starts) do visit(node) end
			while #stack > 0 do
				local node = table.remove(stack)
				if node.type ~= "Mastery" then for _, other in ipairs(node.linked) do visit(other) end end
			end
			for _, node in pairs(spec.allocNodes) do
				if (node.allocMode or 0) == mode and not visited[node] and not removed[node] and #(node.intuitiveLeapLikesAffecting or { }) == 0
					and not gameCompat.isGrantedPassive(node) then
					lost = lost or { }
					lost[node] = true
				end
			end
		end
		return lost
	end

	-- isTreeConnected (lua/bridge.lua) on `spec`, with `added` nodes and
	-- without `removed` ones (node sets, optional): how many allocated nodes
	-- reach no class start through allocated ones.
	function T.orphans(spec, added, removed)
		added, removed = added or { }, removed or { }
		local allocated = { }
		for _, node in pairs(spec.allocNodes) do if not removed[node] then allocated[node.id] = spec.nodes[node.id] or node end end
		for node in pairs(added) do allocated[node.id] = spec.nodes[node.id] or node end
		local visited, stack = { }, { }
		for id, node in pairs(allocated) do
			if node.type == "ClassStart" or node.type == "AscendClassStart" or node.isFreeAllocate then
				visited[id] = true
				stack[#stack + 1] = node
			end
		end
		while #stack > 0 do
			local node = table.remove(stack)
			for _, other in ipairs(node.linked or { }) do
				if allocated[other.id] and not visited[other.id] then
					visited[other.id] = true
					stack[#stack + 1] = other
				end
			end
		end
		local count = 0
		for id, node in pairs(allocated) do
			if not visited[id] and #(node.intuitiveLeapLikesAffecting or { }) == 0 then count = count + 1 end
		end
		return count
	end

	return T
end
