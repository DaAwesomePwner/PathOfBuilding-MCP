-- The passive tree as a map (loaded by lua/bridge.lua): `treeGraph` reads the
-- part of the build's tree around the allocated nodes or a focus, with
-- positions, links and what each unallocated node would cost;
-- `previewTreeProposal` applies a proposal's steps and reports the change:
-- routes, nodes added and removed, points, and tool calls that repeat it.
--
-- Links are not permission: a node next to the tree can still be refused, so
-- every unallocated node carries `reachable`, `pathCost` and `legalRefusal`,
-- taken from PoB's own paths and the bridge's allocation checks.
--
-- treeGraph changes nothing. previewTreeProposal changes the tree with the
-- same batches the committing tools use and leaves it changed, without a
-- recalculation (build.buildFlag stays set) and without any undo, journal or
-- edit record: the caller runs it between a tree and skills snapshot and
-- their exact restore (BuildSession.withPlanTreeScopeUnlocked). A step the
-- tree refuses puts the tree back as it was before the first step, without a
-- recalculation too, and is reported (`valid = false`); arguments the game or
-- the command does not take are user errors before anything changes.
--
-- PoB's PassiveSpec:AllocNode and DeallocNode are watched while the steps run
-- (watch), by functions of the same name on the spec itself, always removed:
-- the route PoB takes to a node, and what a removal takes along, are only
-- known at that moment.
--
-- Weapon sets (PoE2) are numbers throughout, 0 being the main tree. A passive
-- can unlock the third one, which PoB only counts at its next recalculation,
-- so the steps count it from the tree as it is (withLiveSetCount). A step for
-- a set that is not unlocked by then is a user error, once the tree is back.
--
-- PoB-PoE2 allocates the sockets an equipped item grants (Voices) when it
-- recalculates, not when the tree changes. The tools recalculate after every
-- call, so the grants are brought up to date after every step (settleGrants).
return function(ctx)
	local gameCompat, nodeBatch, userError = ctx.gameCompat, ctx.nodeBatch, ctx.userError
	local nodeLabel, USER_ERROR_PREFIX = ctx.nodeLabel, ctx.USER_ERROR_PREFIX

	local M = {
		MAX_FOCUS = 20, MAX_PICKED = 3, MAX_LISTED = 12, MAX_HOPS = 6, MIN_NODES = 10, MAX_NODES = 400, MAX_EXTRA = 400, MAX_STEPS = 20,
		-- Nodes per list the committing tools take in one call.
		APPLY_CAP = 50,
		-- Rounds of a respec whose paths take back a removed node (as BuildSession.planRespec).
		RESPEC_ROUNDS = 4,
		MAX_ASCENDANCY = 8,
	}

	local function modeOf(node) return node.allocMode or 0 end
	local function isStart(node) return node.type == "ClassStart" or node.type == "AscendClassStart" end
	local function isInt(v, min, max) return type(v) == "number" and v % 1 == 0 and v >= min and v <= max end
	local function isCoordinate(v) return type(v) == "number" and v == v and v > -math.huge and v < math.huge end
	local function round(v) return math.floor(v + 0.5) end
	local function norm(name) return (name:lower():gsub("^%s+", ""):gsub("%s+$", "")) end

	local function sortedKeys(set)
		local out = { }
		for key in pairs(set) do out[#out + 1] = key end
		table.sort(out)
		return out
	end

	-- A passive with a place on the map: no artwork, no placeholder.
	local function onMap(node)
		return node ~= nil and not node.isProxy and node.type ~= "OnlyImage" and isCoordinate(node.x) and isCoordinate(node.y)
	end

	local function costsPoint(node) return nodeBatch.describe(node).pointCost ~= "none" end

	-- The ascendancies the build has, as nodes name them.
	local function ownAscendancies()
		local spec, own = build.spec, { }
		local ascendancy, secondary = spec.curAscendClass, spec.curSecondaryAscendClass
		if (spec.curAscendClassId or 0) ~= 0 then
			for _, name in pairs({ spec.curAscendClassBaseName, ascendancy and ascendancy.replace, ascendancy and ascendancy.id }) do own[name] = true end
		end
		if secondary and secondary.id then own[secondary.id] = true end
		return own
	end

	-- The id of a node's group: the tree data's, or a cluster jewel's subgraph id.
	local function groupIds()
		local ids = { }
		for key, subGraph in pairs(build.spec.subGraphs or { }) do
			if subGraph.group and type(key) == "number" then ids[subGraph.group] = key end
		end
		return function(node)
			return node.group and ids[node.group] or type(node.g) == "number" and node.g or nil
		end
	end

	-- ------------------------------------------------------------------
	-- Points
	-- ------------------------------------------------------------------

	-- Points the allocated nodes grant themselves. PoB's own total
	-- (output.ExtraPoints) is of its last calculation, which a preview does not run.
	local function grantedPoints(stat)
		local sum = 0
		for _, node in pairs(build.spec.allocNodes) do
			if node.modList and node.modList.Sum then sum = sum + node.modList:Sum("BASE", nil, stat) end
		end
		return sum
	end

	-- What the points of a changed tree are counted from.
	local function pointBase()
		return { extra = grantedPoints("ExtraPoints"), weaponSet = grantedPoints("PassivePointsToWeaponSetPoints") }
	end

	-- As get_passive_tree's summary counts them. `base`: pointBase() of the
	-- tree PoB last calculated (default: the tree as it is).
	local function pointTotals(base)
		local output = build.calcsTab and build.calcsTab.mainOutput or { }
		local used, ascendancyUsed, _, set1, set2, set3 = gameCompat.pointCounts(build.spec)
		local extra, weaponSetExtra = output.ExtraPoints or 0, output.PassivePointsToWeaponSetPoints or 0
		if base then
			local now = pointBase()
			extra, weaponSetExtra = extra + now.extra - base.extra, weaponSetExtra + now.weaponSet - base.weaponSet
		end
		local max, weaponSets = 99 + 23 + extra, nil
		if type(build.maxWeaponSets) == "number" and type(set1) == "number" and type(set2) == "number" then
			max = 99 + build.maxWeaponSets + extra
			weaponSets = {
				set1 = set1, set2 = set2,
				set3 = set3 and (set3 > 0 or ctx.slotChecks.weaponSetCount() >= 3) and set3 or nil,
				max = build.maxWeaponSets + weaponSetExtra,
			}
		end
		return { used = used, max = max, remaining = max - used, ascendancyUsed = ascendancyUsed, ascendancyMax = M.MAX_ASCENDANCY, weaponSets = weaponSets }
	end

	-- ------------------------------------------------------------------
	-- Nodes
	-- ------------------------------------------------------------------

	-- Whether an unallocated node can be allocated under `view.opts`
	-- (gameCompat.treeOptions): `reachable` (PoB has a path to it), `pathCost`
	-- (points that path costs) and `legalRefusal` (why allocating it is refused).
	local function legality(node, view)
		if isStart(node) then
			return false, nil, "Node " .. nodeLabel(node) .. " is a class start and cannot be allocated"
		end
		local spec, opts = view.spec, view.opts
		if not node.path then
			local why = node.ascendancyName and not view.own[node.ascendancyName] and (". It belongs to " .. node.ascendancyName .. ", which this build does not have")
				or gameCompat.noPathReason(node)
			return false, nil, "Node " .. nodeLabel(node) .. " cannot be allocated: no path from the allocated tree reaches it" .. why
		end
		local path = #(node.intuitiveLeapLikesAffecting or { }) > 0 and { node } or gameCompat.allocPath(spec, node, opts)
		local cost = nil
		if path then
			cost = 0
			for _, step in ipairs(path) do
				if not step.alloc and costsPoint(step) then cost = cost + 1 end
			end
		end
		local refusal = gameCompat.allocRefusal(spec, node, opts)
		if not refusal and node.type == "Mastery" then refusal = nodeBatch.masteryInNodes(node) end
		return path ~= nil, cost, refusal
	end

	-- One node of the map. `withStats`: its stats even when it is a small
	-- unallocated passive.
	local function mapNode(node, view, withStats)
		local desc = ctx.describeTreeNode(node, true)
		local row = {
			id = node.id, name = node.dn, type = node.type, x = round(node.x), y = round(node.y), group = view.groupOf(node),
			allocated = desc.alloc, weaponSet = desc.weaponSet, ascendancyName = node.ascendancyName,
			attribute = desc.attribute, choice = desc.choice, effect = desc.effect,
			isQuestReward = node.isQuestReward and true or nil, isOnlyWeaponSet = node.isOnlyWeaponSet and true or nil,
		}
		if withStats or desc.alloc or node.type ~= "Normal" or node.isMultipleChoiceVariant or node.isMultipleChoiceOption or gameCompat.isAttributeNode(node) then
			if #desc.stats > 0 then row.stats = desc.stats end
		end
		if not desc.alloc then row.reachable, row.pathCost, row.legalRefusal = legality(node, view) end
		return row
	end

	-- `spec`: the build's spec to read paths from. PoB searches them in the
	-- weapon set of spec.allocMode, which gameCompat sets around each search:
	-- on this table, never on the build's spec.
	local function makeView(opts)
		return { opts = opts, own = ownAscendancies(), groupOf = groupIds(),
			spec = setmetatable({ allocMode = opts and opts.weaponSet or 0 }, { __index = build.spec }) }
	end

	-- { [key] = { minId, maxId } } of the links between the nodes in `ids` (a set).
	local function addEdges(edges, ids)
		for id in pairs(ids) do
			local node = build.spec.nodes[id]
			for _, other in ipairs(node and node.linked or { }) do
				if ids[other.id] and other.id ~= id then
					local a, b = math.min(id, other.id), math.max(id, other.id)
					edges[a .. ":" .. b] = { a, b }
				end
			end
		end
	end

	local function edgeList(edges)
		local out = { }
		for _, edge in pairs(edges) do out[#out + 1] = edge end
		table.sort(out, function(a, b)
			if a[1] ~= b[1] then return a[1] < b[1] end
			return a[2] < b[2]
		end)
		return out
	end

	-- ------------------------------------------------------------------
	-- Clusters
	-- ------------------------------------------------------------------

	-- What a cluster needs of an allocated node, by id.
	local function clusterRows()
		local groupOf, rows = groupIds(), { }
		for id, node in pairs(build.spec.allocNodes) do
			if not isStart(node) and onMap(node) then
				rows[id] = { id = id, name = node.dn or tostring(id), type = node.type, group = groupOf(node), x = node.x, y = node.y,
					weaponSet = modeOf(node), cost = costsPoint(node) and 1 or 0 }
			end
		end
		return rows
	end

	local function clusterLabel(members, notables)
		if #notables > 0 then
			local shown = { }
			for i = 1, math.min(#notables, M.MAX_PICKED) do shown[i] = notables[i] end
			return table.concat(shown, " + ") .. (#notables > #shown and (" + " .. (#notables - #shown) .. " more") or "")
		end
		local counts, best = { }, nil
		for _, row in ipairs(members) do
			if row.type ~= "Normal" then return row.name end
			counts[row.name] = (counts[row.name] or 0) + 1
		end
		for _, name in ipairs(sortedKeys(counts)) do
			if best == nil or counts[name] > counts[best] then best = name end
		end
		return counts[best] > 1 and (best .. " x" .. counts[best]) or best
	end

	-- The nodes of `rows` (clusterRows) by PoB's node group and weapon set.
	-- `before`: the rows before a change; each cluster then has addedPoints,
	-- removedPoints and a `role`: "added" / "removed" (all of it), "changed"
	-- (part of it, or moved to another weapon set) or "weaponSet" (as before,
	-- in a weapon set). Main-tree clusters without a change are left out.
	local function clusters(rows, before)
		local byKey, out = { }, { }
		local function put(row, state)
			local key = (row.group and ("g" .. row.group) or ("n" .. row.id)) .. (row.weaponSet > 0 and ("-ws" .. row.weaponSet) or "")
			local c = byKey[key]
			if not c then
				c = { id = key, group = row.group, weaponSet = row.weaponSet, members = { }, states = { } }
				byKey[key] = c
				out[#out + 1] = c
			end
			c.members[#c.members + 1] = row
			c.states[state] = (c.states[state] or 0) + row.cost
			c.changed = c.changed or state ~= "kept"
			c.whole = (c.whole == nil or c.whole == state) and state or false
		end
		for _, id in ipairs(sortedKeys(rows)) do
			local was = before and before[id]
			put(rows[id], not before and "kept" or not was and "added" or was.weaponSet ~= rows[id].weaponSet and "moved" or "kept")
		end
		for _, id in ipairs(before and sortedKeys(before) or { }) do
			if not rows[id] then put(before[id], "removed") end
		end
		local listed = { }
		for _, c in ipairs(out) do
			if not before or c.changed or c.weaponSet > 0 then
				table.sort(c.members, function(a, b) return a.id < b.id end)
				local x, y, nodes, notables = 0, 0, { }, { }
				for i, row in ipairs(c.members) do
					x, y, nodes[i] = x + row.x, y + row.y, row.id
					if row.type == "Notable" or row.type == "Keystone" then notables[#notables + 1] = row.name end
				end
				local states = c.states
				local cluster = { id = c.id, label = clusterLabel(c.members, notables), group = c.group, x = round(x / #nodes), y = round(y / #nodes),
					points = (states.kept or 0) + (states.added or 0) + (states.moved or 0), weaponSet = c.weaponSet, nodes = nodes, notables = notables }
				if before then
					cluster.addedPoints, cluster.removedPoints = states.added or 0, states.removed or 0
					cluster.role = not c.changed and "weaponSet" or (c.whole == "added" or c.whole == "removed") and c.whole or "changed"
				end
				listed[#listed + 1] = cluster
			end
		end
		table.sort(listed, function(a, b)
			local ga, gb = a.group or a.nodes[1], b.group or b.nodes[1]
			if ga ~= gb then return ga < gb end
			return a.id < b.id
		end)
		return listed
	end

	-- ------------------------------------------------------------------
	-- treeGraph
	-- ------------------------------------------------------------------

	-- Passive points to an unallocated node; far away when no path reaches it.
	local function distance(node)
		if node.alloc then return 0 end
		return node.path and #node.path or math.huge
	end

	local function byDistance(a, b)
		local da, db = distance(a), distance(b)
		if da ~= db then return da < db end
		return a.id < b.id
	end

	local function describeMatch(node)
		return node.id .. " (" .. (node.alloc and "allocated" or not node.path and "unallocated, no path"
			or "unallocated, " .. #node.path .. " node" .. (#node.path == 1 and "" or "s") .. " away") .. ", " .. tostring(node.type) .. ")"
	end

	local function describeMatches(nodes)
		local shown = { }
		for i = 1, math.min(#nodes, M.MAX_LISTED) do shown[i] = describeMatch(nodes[i]) end
		return table.concat(shown, ", ") .. (#nodes > #shown and (" and " .. (#nodes - #shown) .. " more") or "")
	end

	-- The passives named `name`, nearest first. `treeNames`: also by the name
	-- the tree gives a node a tattoo, timeless jewel or choice renamed.
	local function nodesNamed(name, treeNames)
		local spec, want, found = build.spec, norm(name), { }
		for id, node in pairs(spec.nodes) do
			local treeNode = treeNames and spec.tree.nodes[id]
			if onMap(node) and (type(node.dn) == "string" and norm(node.dn) == want
				or treeNode and type(treeNode.dn) == "string" and norm(treeNode.dn) == want) then found[#found + 1] = node end
		end
		table.sort(found, byDistance)
		return found
	end

	local function resolveFocus(ref)
		local spec = build.spec
		local row = { request = ref, ids = { } }
		local id = type(ref) == "number" and ref or tonumber(ref:match("^%s*(%d+)%s*$"))
		if id then
			if onMap(spec.nodes[id]) then row.ids[1] = id
			else row.note = "Node " .. id .. " is not a passive on the build's tree (" .. tostring(spec.treeVersion) .. ")" end
			return row
		end
		local found = nodesNamed(ref, true)
		if #found == 0 then
			row.note = 'No passive on the build\'s tree (' .. tostring(spec.treeVersion) .. ') is named "' .. ref .. '"; give the exact name or an id'
		end
		for i = 1, math.min(#found, M.MAX_PICKED) do row.ids[i] = found[i].id end
		if #found > 1 then
			row.ambiguous = true
			row.note = '"' .. ref .. '" names ' .. #found .. " nodes: " .. describeMatches(found)
				.. (#found > #row.ids and (". The " .. #row.ids .. " closest to the allocated tree are used") or "") .. ". Pass an id for a single one"
		end
		return row
	end

	local KIND = { Normal = "s", Notable = "N", Keystone = "K", Socket = "J", Mastery = "M", ClassStart = "C", AscendClassStart = "A" }

	-- The whole tree as PoB draws it: no other ascendancies, and no
	-- connectors to class starts, to masteries or between ascendancies.
	local function background(own)
		local shown, nodes, edges = { }, { }, { }
		for id, node in pairs(build.spec.nodes) do
			if onMap(node) and (node.ascendancyName == nil or own[node.ascendancyName] or node.alloc) then shown[id] = true end
		end
		for i, id in ipairs(sortedKeys(shown)) do
			local node = build.spec.nodes[id]
			nodes[i] = { id, round(node.x), round(node.y), KIND[node.type] or "s" }
		end
		addEdges(edges, shown)
		local drawn = { }
		for _, edge in ipairs(edgeList(edges)) do
			local a, b = build.spec.nodes[edge[1]], build.spec.nodes[edge[2]]
			if a.ascendancyName == b.ascendancyName and a.type ~= "ClassStart" and b.type ~= "ClassStart" and a.type ~= "Mastery" and b.type ~= "Mastery" then
				drawn[#drawn + 1] = edge
			end
		end
		return { nodes = nodes, edges = drawn }
	end

	local function optInt(value, name, min, max, default)
		if value == nil then return default end
		if not isInt(value, min, max) then userError(name .. " must be an integer from " .. min .. " to " .. max) end
		return value
	end

	local function optBool(value, name, default)
		if value == nil then return default end
		if type(value) ~= "boolean" then userError(name .. " must be true or false") end
		return value
	end

	local function optList(value, name, max)
		if value == nil then return { } end
		if type(value) ~= "table" or (next(value) ~= nil and #value == 0) then userError(name .. " must be an array") end
		if #value > max then userError(name .. " has " .. #value .. " entries; at most " .. max .. " are allowed") end
		return value
	end

	-- A node id or a name (or an effect id or its text).
	local function isRef(ref) return isInt(ref, 0, math.huge) or type(ref) == "string" and ref:match("%S") ~= nil end

	local function checkRefs(list, name)
		for i, ref in ipairs(list) do
			if not isRef(ref) then
				userError(name .. "[" .. i .. "] must be a node id or a name")
			end
		end
		return list
	end

	function M.treeGraph(cmd)
		local spec = build.spec
		local focus = checkRefs(optList(cmd.focus, "focus", M.MAX_FOCUS), "focus")
		local hops = optInt(cmd.hops, "hops", 0, M.MAX_HOPS, #focus > 0 and 3 or 2)
		local maxNodes = optInt(cmd.maxNodes, "maxNodes", M.MIN_NODES, M.MAX_NODES, 160)
		local extra = optList(cmd.extraNodeIds, "extraNodeIds", M.MAX_EXTRA)
		for i, id in ipairs(extra) do
			if not isInt(id, 0, math.huge) then userError("extraNodeIds[" .. i .. "] must be a node id") end
		end
		local includeAscendancy = optBool(cmd.includeAscendancy, "includeAscendancy", true)
		local includeBackground = optBool(cmd.includeBackground, "includeBackground", false)
		local opts = gameCompat.treeOptions({ weaponSet = cmd.weaponSet })
		local view, caveats = makeView(opts), { }

		-- Every node to show, most wanted first.
		local order, wanted, asked = { }, { }, { }
		local function want(id)
			if not wanted[id] then
				wanted[id] = true
				order[#order + 1] = id
			end
		end
		local focusResolved, start = #focus > 0 and { } or nil, { }
		for i, ref in ipairs(focus) do
			focusResolved[i] = resolveFocus(ref)
			for _, id in ipairs(focusResolved[i].ids) do
				want(id)
				asked[id], start[id] = true, true
			end
		end
		if #focus > 0 and #order == 0 then caveats[#caveats + 1] = "None of the focus nodes was found; the map shows the surroundings of the allocated tree instead" end
		local unknown = { }
		for _, id in ipairs(extra) do
			if onMap(spec.nodes[id]) then
				want(id)
				asked[id] = true
			else
				unknown[#unknown + 1] = tostring(id)
			end
		end
		if #unknown > 0 then caveats[#caveats + 1] = "extraNodeIds not on the build's tree: " .. table.concat(unknown, ", ") end

		-- What the map shows unasked: not the ascendancies the build lacks, nor any with includeAscendancy false.
		local function shown(node)
			return onMap(node) and (not node.ascendancyName or includeAscendancy and (view.own[node.ascendancyName] or node.alloc))
		end
		local allocated = { }
		for id, node in pairs(spec.allocNodes) do
			if shown(node) then allocated[id] = true end
		end
		for _, id in ipairs(sortedKeys(allocated)) do want(id) end

		-- The surroundings by link distance, then id.
		local seen, level = { }, next(start) and start or allocated
		for id in pairs(level) do seen[id] = true end
		for _ = 1, hops do
			local nextLevel = { }
			for id in pairs(level) do
				for _, other in ipairs(spec.nodes[id] and spec.nodes[id].linked or { }) do
					if not seen[other.id] and shown(other) then
						seen[other.id] = true
						nextLevel[other.id] = true
					end
				end
			end
			for _, id in ipairs(sortedKeys(nextLevel)) do want(id) end
			level = nextLevel
		end

		local nodes, included = { }, { }
		for i = 1, math.min(#order, maxNodes) do
			included[order[i]] = true
			nodes[i] = mapNode(spec.nodes[order[i]] or spec.allocNodes[order[i]], view, asked[order[i]])
		end
		local omitted = #order - #nodes
		if omitted > 0 then
			local allocatedOut = 0
			for i = #nodes + 1, #order do
				if allocated[order[i]] then allocatedOut = allocatedOut + 1 end
			end
			caveats[#caveats + 1] = omitted .. " nodes are left out" .. (allocatedOut > 0 and (" (" .. allocatedOut .. " of them allocated)") or "")
				.. ": raise maxNodes (at most " .. M.MAX_NODES .. "), lower hops or use focus"
		end
		if #nodes > #sortedKeys(allocated) then
			caveats[#caveats + 1] = "pathCost is the cost of each node on its own from the tree as it is; shared ways are counted in each"
		end
		local edges = { }
		addEdges(edges, included)
		local function named(name) return name and name ~= "None" and name or nil end
		return {
			treeVersion = spec.treeVersion, className = spec.curClassName, ascendancy = named(spec.curAscendClassName),
			secondaryAscendancy = named(spec.curSecondaryAscendClassName), points = pointTotals(),
			perspectiveWeaponSet = opts and opts.weaponSet or nil, focusResolved = focusResolved,
			nodes = nodes, edges = edgeList(edges), clusters = clusters(clusterRows()),
			truncated = omitted > 0, omittedCount = omitted, caveats = caveats,
			background = includeBackground and background(view.own) or nil,
		}
	end

	-- ------------------------------------------------------------------
	-- Routes
	-- ------------------------------------------------------------------

	local function isGlobal(node) return node.type == "Keystone" or node.type == "Socket" or node.containJewelSocket and true or false end

	-- How many nodes away from the allocated tree weapon set `mode` can use
	-- every node is, as PoB-PoE2's GetAllocationPath searches (nodes that wait
	-- for another node or choice are left out). Only for telling whether
	-- PoB's route was the only shortest one; the route itself is PoB's.
	local function weaponSetDistances(spec, mode)
		local dist, queue, i = { }, { }, 1
		for _, node in pairs(spec.allocNodes) do
			if modeOf(node) == 0 or modeOf(node) == mode then
				dist[node] = 0
				queue[#queue + 1] = node
			end
		end
		while queue[i] do
			local node = queue[i]
			i = i + 1
			for _, other in ipairs(node.type ~= "Mastery" and node.linked or { }) do
				if not dist[other] and not other.alloc and not isGlobal(other) and not isStart(other) and not other.unlockConstraint
					and not other.variantRequirement and (node.ascendancyName == other.ascendancyName or dist[node] == 0 and not other.ascendancyName) then
					dist[other] = dist[node] + 1
					queue[#queue + 1] = other
				end
			end
		end
		return dist
	end

	-- The nodes `step` can be entered from on a shortest way; `dist(node)`: distance.
	local function entrances(step, dist)
		local out = { }
		for _, other in ipairs(step.linked) do
			if other.type ~= "Mastery" and dist(other) == dist(step) - 1
				and (other.ascendancyName == step.ascendancyName or dist(other) == 0 and not step.ascendancyName) then
				out[#out + 1] = other
			end
		end
		table.sort(out, function(a, b) return a.id < b.id end)
		return out
	end

	-- Where `path` (of AllocNode in weapon set `mode`) could as well have gone
	-- another, equally short way: { at = node, from = { nodes } }, or nil. PoB
	-- decides by the order of a Lua table. Which allocated node the route
	-- starts from matters only when it moves weapon-set nodes to the main tree.
	local function otherWay(spec, path, mode)
		local setDistances = mode > 0 and weaponSetDistances(spec, mode) or nil
		local function dist(node) return setDistances and setDistances[node] or not setDistances and node.pathDist or math.huge end
		for i, step in ipairs(path) do
			if not step.alloc and dist(step) < math.huge then
				local from = entrances(step, dist)
				local moves = dist(step) == 1 and mode == 0 and path[i + 1] ~= nil and modeOf(path[i + 1]) > 0
				if #from > 1 and (dist(step) > 1 or moves) then return { at = step, from = from } end
			end
		end
		return nil
	end

	-- The allocated node next to the tree side of `path`, lowest id first.
	local function anchorOf(node, path)
		local root = path.root or node.pathRoot
		if #(node.intuitiveLeapLikesAffecting or { }) > 0 or root == node then return nil end
		local onPath, best = { }, nil
		for _, step in ipairs(path) do onPath[step] = true end
		for _, other in ipairs(path[#path] and path[#path].linked or { }) do
			if other.alloc and not onPath[other] and other.type ~= "Mastery" and (other.pathDist or 0) == 0 and (not root or modeOf(other) == modeOf(root))
				and (best == nil or other.id < best.id) then best = other end
		end
		return best or root
	end

	-- The route AllocNode(node, altPath) is about to allocate, or nil when it
	-- allocates nothing. `route.otherWay`: see otherWay (not part of the reply).
	local function routeOf(spec, node, altPath)
		local mode = spec.allocMode or 0
		local route = { target = { id = node.id, name = node.dn }, weaponSet = mode, path = { }, pointsAdded = 0 }
		local function add(step)
			route.path[#route.path + 1] = { id = step.id, name = step.dn, alreadyAllocated = step.alloc and true or nil }
		end
		if node.alloc then
			add(node)
			return route
		end
		if not node.path then return nil end
		local path = altPath or node.path
		if #(node.intuitiveLeapLikesAffecting or { }) > 0 then
			path = { node }
		elseif type(spec.GetEffectiveAllocationPath) == "function" then
			path = spec:GetEffectiveAllocationPath(node, altPath)
			if not path then return nil end
		end
		local anchor = anchorOf(node, path)
		if anchor then add(anchor) end
		for i = #path, 1, -1 do
			local step = path[i]
			add(step)
			if not step.alloc then
				if costsPoint(step) then route.pointsAdded = route.pointsAdded + 1 end
			elseif mode == 0 and modeOf(step) > 0 then
				route.promotedFromWeaponSet = modeOf(step)
			end
		end
		if #path > 1 or modeOf(anchor or node) > 0 then route.otherWay = otherWay(spec, path, mode) end
		return route
	end

	-- Watch PoB's AllocNode and DeallocNode while `fn` runs. `log.routes` gets
	-- the routes, `log.reasons` why each node was removed, `log.deallocated` the
	-- nodes DeallocNode was called on; log.requested (ids): the nodes the step
	-- names, or nil in a respec, where PoB removes only what the plan picked.
	local function watch(spec, log, fn)
		local alloc, dealloc = spec.AllocNode, spec.DeallocNode
		local savedAlloc, savedDealloc = rawget(spec, "AllocNode"), rawget(spec, "DeallocNode")
		spec.AllocNode = function(self, node, altPath, ...)
			log.routes[#log.routes + 1] = routeOf(self, node, altPath)
			return alloc(self, node, altPath, ...)
		end
		spec.DeallocNode = function(self, node, ...)
			table.insert(log.deallocated, node.id)
			local before, depends = { }, { }
			for id, other in pairs(self.allocNodes) do before[id] = modeOf(other) end
			for _, other in ipairs(node.depends or { }) do depends[other.id] = true end
			local result = dealloc(self, node, ...)
			for id, mode in pairs(before) do
				if not self.allocNodes[id] then
					local requested = log.requested and log.requested[id] or not log.requested and id == node.id
					-- (PoB-PoE2: a weapon set's nodes are not among a node's dependents, but lose their way with it.)
					log.reasons[id] = requested and "requested" or (depends[id] or mode == 0) and "dependent" or "weaponSetDisconnected"
				end
			end
			return result
		end
		local ok, err = pcall(fn)
		spec.AllocNode, spec.DeallocNode = savedAlloc, savedDealloc
		if not ok then error(err, 0) end
	end

	-- ------------------------------------------------------------------
	-- previewTreeProposal: the steps
	-- ------------------------------------------------------------------

	-- Run `fn` with the bridge's weapon set count (slotChecks.weaponSetCount)
	-- replaced by `count`.
	local function withSetCount(count, fn)
		local saved = ctx.slotChecks.weaponSetCount
		ctx.slotChecks.weaponSetCount = count
		local ok, res = pcall(fn)
		ctx.slotChecks.weaponSetCount = saved
		if not ok then error(res, 0) end
		return res
	end

	local THIRD_SET = "AdditionalWeaponSet"
	local function unlocksSet(node) return node.modList ~= nil and node.modList.Flag ~= nil and node.modList:Flag(nil, THIRD_SET) and true or false end

	-- Run `fn` with the weapon sets counted from the tree as it is: PoB's
	-- ItemsTab:GetWeaponSetCount gives a third one while it is selected or its
	-- last calculation has the flag, which passives carry. What gives it
	-- without an allocated passive stays.
	local function withLiveSetCount(fn)
		local fixed = ctx.slotChecks.weaponSetCount()
		if fixed > 2 then
			local tab, env = build.itemsTab, build.calcsTab and build.calcsTab.mainEnv
			local other = tab.activeItemSet and tab.activeItemSet.weaponSet == 3
			for _, entry in ipairs(env and env.modDB and env.modDB:Tabulate("FLAG", nil, THIRD_SET) or { }) do
				local node = build.spec.allocNodes[tonumber(tostring(entry.mod.source):match("^Tree:(%d+)")) or false]
				other = other or not (node and unlocksSet(node))
			end
			if not other then fixed = 2 end
		end
		return withSetCount(function()
			if fixed > 2 then return fixed end
			for _, node in pairs(build.spec.allocNodes) do
				if unlocksSet(node) then return 3 end
			end
			return fixed
		end, fn)
	end

	-- The passives items grant on the tree as it is, by id, as CalcSetup finds
	-- them (PassiveSpec:CollectGrantedPassiveNodesFromItems, which reads two
	-- flags of the allocated passives: whether Ring 3 and Prospero's Coins count).
	local function itemGrants()
		local spec, env = build.spec, build.calcsTab.mainEnv
		local weaponSet = env and env.weaponSet
		local passives = { Flag = function(_, cfg, name)
			for _, node in pairs(spec.allocNodes) do
				if not gameCompat.isGrantedPassive(node) and (modeOf(node) == 0 or modeOf(node) == weaponSet)
					and node.modList and node.modList.Flag and node.modList:Flag(cfg, name) then return true end
			end
			return false
		end }
		return spec:CollectGrantedPassiveNodesFromItems(build.itemsTab, nil, build.configTab.input.ignoreJewelLimits, { }, passives, weaponSet)
	end

	-- The granted passives PoB has allocated, by id.
	local function allocatedGrants()
		local out = { }
		for id, node in pairs(build.spec.allocNodes) do
			if gameCompat.isGrantedPassive(node) then out[id] = node end
		end
		return out
	end

	-- Whether this PoB allocates what items grant (PoB-PoE2 since Voices).
	local function hasGrants()
		return type(build.spec.CollectGrantedPassiveNodesFromItems) == "function" and type(build.spec.SetGrantedPassiveNodes) == "function"
	end

	-- Allocate exactly `grants` as granted passives, as a recalculation does.
	-- PoB leaves its marks on a granted node that lost its allocation another
	-- way (a tree restore), which would make it free to allocate by hand: they
	-- go too.
	local function setGrants(grants)
		if not hasGrants() then return end
		local spec, stale = build.spec, false
		for id, node in pairs(spec.nodes) do
			if not node.alloc and not grants[id] and gameCompat.isGrantedPassive(node) then
				node.isGrantedPassive, node.isFreeAllocate = nil, nil
				stale = true
			end
		end
		if not spec:SetGrantedPassiveNodes(grants) and stale then spec:BuildAllDependsAndPaths() end
	end

	-- What the recalculation after a step's calls does to the granted passives.
	-- `calls`: how many calls the step takes. With several, PoB recalculates in
	-- between, so a grant that others are linked to could give them another way
	-- than the step had: refused. (PoB's own granted sockets have no links.)
	local function settleGrants(calls)
		if not hasGrants() then return end
		local before = allocatedGrants()
		setGrants(itemGrants())
		if calls < 2 then return end
		local now = allocatedGrants()
		local function check(list, other)
			for id, node in pairs(list) do
				if not other[id] and #(node.linked or { }) > 0 then
					userError("Node " .. nodeLabel(node) .. " is granted by an item, and the step changes that along with more than one call takes; make it in steps of their own")
				end
			end
		end
		check(before, now)
		check(now, before)
	end

	-- The nodes a respec must end up with (`ids`): respecCore checked them before
	-- settleGrants, which takes a granted one along with what grants it.
	local function checkStillAllocated(ids)
		local lost = { }
		for _, id in ipairs(ids) do
			if not build.spec.allocNodes[id] then lost[#lost + 1] = nodeLabel(build.spec.nodes[id] or { id = id }) end
		end
		if #lost > 0 then
			userError("target: " .. table.concat(lost, ", ") .. " would not stay allocated: it depends on a passive an equipped item grants, and the target removes the socket that item is in. "
				.. "Add that socket to the target, or leave out what it grants")
		end
	end

	local function isUserErr(err) return type(err) == "string" and err:sub(1, #USER_ERROR_PREFIX) == USER_ERROR_PREFIX end

	-- User errors for a proposal of the wrong shape or for the other game,
	-- before anything changes. What the tree refuses is left to the steps, and
	-- so is a weapon set that is not unlocked by then (checkWeaponSet).
	local function checkSteps(cmd)
		if cmd.label ~= nil and type(cmd.label) ~= "string" then userError("label must be a string") end
		local steps = optList(cmd.steps, "steps", M.MAX_STEPS)
		if #steps == 0 then userError("steps must be a non-empty array") end
		for i, step in ipairs(steps) do
			local label = "steps[" .. i .. "]"
			if type(step) ~= "table" then userError(label .. " must be an object") end
			gameCompat.treeOptions({ weaponSet = step.weaponSet, attribute = step.attribute, attributes = step.attributes ~= nil and { } or nil })
			checkRefs(optList(step.allocate, label .. ".allocate", ctx.MAX_NODE_LIST), label .. ".allocate")
			checkRefs(optList(step.deallocate, label .. ".deallocate", ctx.MAX_NODE_LIST), label .. ".deallocate")
			for j, entry in ipairs(optList(step.attributes, label .. ".attributes", ctx.MAX_NODE_LIST)) do
				if type(entry) ~= "table" or not isRef(entry.attribute) then
					userError(label .. ".attributes[" .. j .. "] must be { node, attribute }")
				end
				checkRefs({ entry.node ~= nil and entry.node or false }, label .. ".attributes[" .. j .. "].node")
			end
			local masteries = optList(step.masteries, label .. ".masteries", nodeBatch.MAX_MASTERIES)
			if #masteries > 0 then gameCompat.refusePoE1Only("Masteries are PoE1 only: the Path of Exile 2 passive tree has no masteries") end
			for j, entry in ipairs(masteries) do
				if type(entry) ~= "table" or not isRef(entry.node) or not isRef(entry.effect) then
					userError(label .. ".masteries[" .. j .. "] must be { node, effect }: a mastery's node id or name, and an effect id or its text")
				end
			end
			local changes = #(step.allocate or { }) + #(step.deallocate or { }) + #(step.attributes or { }) + #masteries
			optBool(step.keepAscendancy, label .. ".keepAscendancy")
			if step.target ~= nil then
				if #checkRefs(optList(step.target, label .. ".target", math.huge), label .. ".target") == 0 then userError(label .. ".target needs at least one node") end
				if changes > 0 or step.weaponSet ~= nil or step.attribute ~= nil then
					userError(label .. ": target (the whole tree to end up with) cannot be combined with other changes; put them in a step of their own")
				end
			elseif step.keepAscendancy ~= nil then
				userError(label .. ": keepAscendancy only applies to target")
			elseif changes == 0 then
				userError(label .. " changes nothing: give allocate, deallocate, masteries, attributes or target")
			end
		end
		return steps
	end

	-- A node reference as apply_changes resolves it: among the nodes `usable`
	-- for the change when the name has any, else among all of that name (whose
	-- check then says what is wrong with it). The tree's own name finds a node
	-- a choice, tattoo or jewel renamed, when nothing has that name now.
	local function resolveRef(ref, usable)
		if type(ref) == "number" then return ref end
		local all, fit = nodesNamed(ref), { }
		if #all == 0 then all = nodesNamed(ref, true) end
		for _, node in ipairs(all) do
			if usable(node) then fit[#fit + 1] = node end
		end
		local found = #fit > 0 and fit or all
		if #found == 0 then userError('Passive node not found: "' .. ref .. '"') end
		if #found > 1 then
			userError('Passive node name "' .. ref .. '" matches ' .. #found .. " nodes: " .. describeMatches(found) .. ". Pass the node id instead.")
		end
		return found[1].id
	end

	local function resolveRefs(list, usable)
		local out = { }
		for i, ref in ipairs(list or { }) do out[i] = resolveRef(ref, usable) end
		return out
	end

	local function isAllocated(node) return node.alloc end
	local function canJoin(node) return not node.alloc and node.path ~= nil end
	local function hasChoice(node) return gameCompat.nodeOptions(node) ~= nil end

	-- Keystones and jewel sockets the tools refuse on the main tree as it is
	-- (they connect to weapon-set nodes), although PoB's route to another node
	-- may run through them: such a route cannot be listed node by node.
	local function refusedOnMainTree()
		local out = { }
		for id, node in pairs(build.spec.nodes) do
			if not node.alloc and isGlobal(node) and gameCompat.allocRefusal(build.spec, node, nil) then out[id] = true end
		end
		return out
	end

	local function keyOf(id)
		local node = build.spec.nodes[id]
		return node and node.alloc and (gameCompat.attributeOf(node) or gameCompat.choiceOf(node)) or nil
	end

	-- The tool call for `change` (deallocate, allocate, masteries, attributes,
	-- weaponSet, attribute; `switches`: an attribute of a node allocated before).
	local function toolCall(change)
		local function filled(list) return list and #list > 0 and list or nil end
		local allocate, deallocate, masteries, attributes = filled(change.allocate), filled(change.deallocate), filled(change.masteries), filled(change.attributes)
		local weaponSet, attribute = nil, nil
		if allocate then weaponSet, attribute = change.weaponSet, change.attribute end
		local allocates = allocate ~= nil or masteries ~= nil
		if not allocates and not deallocate and not attributes then return nil end
		if deallocate and not allocates and not attributes then return { tool = "deallocate_nodes", args = { nodes = deallocate } } end
		if attributes and not allocates and not deallocate then return { tool = "set_attribute_nodes", args = { nodes = attributes } } end
		if allocates and not deallocate and not change.switches then
			return { tool = "allocate_nodes", args = { nodes = allocate, masteries = masteries, weaponSet = weaponSet, attribute = attribute, attributes = attributes } }
		end
		return { tool = "apply_changes", args = { variant = { allocate = allocate, deallocate = deallocate, masteries = masteries,
			weaponSet = weaponSet, attribute = attribute, attributes = attributes } } }
	end

	local function chunks(ids)
		local out = { }
		for i, id in ipairs(ids) do
			if (i - 1) % M.APPLY_CAP == 0 then out[#out + 1] = { } end
			table.insert(out[#out], id)
		end
		return out
	end

	-- Append the calls that repeat a step just applied. `joined`: the nodes it
	-- allocated in the order they joined the tree. They are listed one by one
	-- (each is then next to the tree, so PoB has no choice of route) when the
	-- request alone could take another way or is too long; the request itself
	-- otherwise. A list goes in parts where the weapon set changes on the way.
	local function addCalls(calls, change, joined, listAll, separate)
		local skip, parts, switches = { }, { }, { }
		for _, m in ipairs(change.masteries or { }) do skip[m.node] = true end
		if listAll or #change.allocate > M.APPLY_CAP then
			local ids, mode = { }, nil
			local function flush()
				for _, list in ipairs(chunks(ids)) do parts[#parts + 1] = { allocate = list, weaponSet = mode ~= 0 and mode or nil } end
				ids = { }
			end
			for _, id in ipairs(joined) do
				local node = build.spec.allocNodes[id]
				if node and not skip[id] then
					if mode ~= nil and mode ~= modeOf(node) then flush() end
					mode = modeOf(node)
					ids[#ids + 1] = id
				end
			end
			flush()
		elseif #change.allocate > 0 then
			parts[1] = { allocate = change.allocate, weaponSet = change.weaponSet }
		end
		if #parts == 0 then parts[1] = { } end
		local partOf, last = { }, parts[#parts]
		for _, part in ipairs(parts) do
			part.attribute = change.attribute
			for _, id in ipairs(part.allocate or { }) do partOf[id] = part end
		end
		last.masteries = change.masteries
		for _, entry in ipairs(change.attributes or { }) do
			local part = not entry.switched and partOf[entry.node] or last
			part.attributes = part.attributes or { }
			table.insert(part.attributes, { node = entry.node, attribute = entry.attribute })
			part.switches = part.switches or entry.switched
		end
		if separate or #change.deallocate > M.APPLY_CAP then
			for _, list in ipairs(chunks(change.deallocate)) do calls[#calls + 1] = toolCall({ deallocate = list }) end
		else
			parts[1].deallocate = change.deallocate
		end
		for _, part in ipairs(parts) do calls[#calls + 1] = toolCall(part) end
	end

	-- The step's weapon set must be unlocked in the tree as it is: a user error
	-- of the whole command otherwise (state.lockedSet), not a refused step.
	local function checkWeaponSet(step, state)
		local ok, err = pcall(gameCompat.treeOptions, { weaponSet = step.weaponSet })
		if ok then return end
		state.lockedSet = isUserErr(err)
		error(err, 0)
	end

	-- A step's own changes: deallocations, then allocations, as apply_changes makes them.
	local function changeStep(step, state)
		checkWeaponSet(step, state)
		local spec = build.spec
		local change = {
			allocate = resolveRefs(step.allocate, canJoin), deallocate = resolveRefs(step.deallocate, isAllocated),
			weaponSet = step.weaponSet, attribute = step.attribute, attributes = { },
		}
		local attributes = nil
		for i, entry in ipairs(step.attributes or { }) do
			attributes = attributes or { }
			attributes[i] = { node = resolveRef(entry.node, hasChoice), attribute = entry.attribute }
		end
		local addList, removeList, masteries, treeOpts = ctx.checkNodes({
			allocate = change.allocate, deallocate = change.deallocate, masteries = step.masteries,
			weaponSet = step.weaponSet, attribute = step.attribute, attributes = attributes,
		})
		local refused, wasKey, wasAllocated = refusedOnMainTree(), { }, { }
		for _, entry in ipairs(attributes or { }) do
			wasKey[entry.node], wasAllocated[entry.node] = keyOf(entry.node), spec.allocNodes[entry.node] ~= nil
		end
		local log = { routes = { }, reasons = state.reasons, requested = { }, deallocated = { } }
		-- A granted passive goes only with what grants it: refunding it by
		-- itself does nothing, and stays out of the calls.
		change.deallocate = { }
		for _, node in ipairs(removeList) do
			log.requested[node.id] = true
			if gameCompat.isGrantedPassive(node) then state.grantRefunds[node.id] = true else table.insert(change.deallocate, node.id) end
		end
		local joined = { }
		watch(spec, log, function()
			if #change.deallocate > 0 then
				ctx.deallocNodesBatch(change.deallocate, false, true)
				state.changed = true
				-- Without the nodes an earlier one of the list took along: a call
				-- of its own would refuse them as not allocated.
				change.deallocate = log.deallocated
				-- The deallocations may have locked the weapon set the allocations go in.
				checkWeaponSet(step, state)
			end
			if #addList + #masteries > 0 or attributes then
				local result = ctx.allocNodesBatch(change.allocate, false, masteries, treeOpts, true)
				state.changed = true
				for i, node in ipairs(result.added) do joined[i] = node.id end
				-- An allocation removes only what a choice excludes: another option, or nodes of the option before.
				for _, node in ipairs(result.removed) do state.reasons[node.id] = "choiceReplaced" end
			end
		end)
		-- Entries that change nothing stay out of the calls.
		change.masteries = { }
		for _, m in ipairs(masteries) do
			if not m.noop then table.insert(change.masteries, { node = m.id, effect = m.effect }) end
		end
		for _, entry in ipairs(attributes or { }) do
			if not wasAllocated[entry.node] or wasKey[entry.node] ~= keyOf(entry.node) then
				table.insert(change.attributes, { node = entry.node, attribute = entry.attribute, switched = wasAllocated[entry.node] or nil })
			end
		end
		local listAll = #change.allocate > M.APPLY_CAP
		for _, route in ipairs(log.routes) do listAll = listAll or route.otherWay ~= nil end
		local listed = true
		for _, id in ipairs(listAll and joined or { }) do
			if refused[id] then listed = false end
		end
		addCalls(state.calls, change, joined, listAll and listed, false)
		return log.routes, joined, listed
	end

	local RETRY = { }

	-- What nodeBatch.respecCore finds only once the tree has changed: the
	-- target does not fit what is kept, or its removals cut it off. Plain
	-- errors there (plan_respec reports them so), refusals of the step here.
	local RESPEC_CONFLICTS = { "was to be kept but is no longer allocated", "no longer exists after the removals", "no path reaches target node", "could not be allocated" }
	local function isRespecConflict(err)
		for _, text in ipairs(type(err) == "string" and RESPEC_CONFLICTS or { }) do
			if err:find(text, 1, true) then return true end
		end
		return false
	end

	-- The step's tree becomes `target`, as plan_respec plans it: when a path
	-- takes a removed node back, the step starts over with that node kept.
	local function respecStep(step, state)
		for _, ref in ipairs(step.target) do
			local named = type(ref) == "string" and nodesNamed(ref) or { build.spec.nodes[ref] }
			local node = #named == 1 and named[1] or nil
			-- (On the main tree PoB would leave it unallocated without a word.)
			if node and not node.alloc and node.isOnlyWeaponSet then userError(gameCompat.allocRefusal(build.spec, node, nil)) end
		end
		-- (Granted passives go only with what grants them: settleGrants.)
		local refused, keep = refusedOnMainTree(), sortedKeys(allocatedGrants())
		local log, result
		for attempt = 0, M.RESPEC_ROUNDS do
			local refusal, conflict = nil, nil
			log = { routes = { }, reasons = setmetatable({ }, { __index = state.reasons }), deallocated = { } }
			local ok, err = pcall(ctx.withTreeRollback, function()
				local fine, why = pcall(watch, build.spec, log, function()
					result = nodeBatch.respecCore({ target = step.target, keepAscendancy = step.keepAscendancy, keep = keep }, true)
				end)
				-- A refusal comes before any change: nothing to roll back.
				if not fine and isUserErr(why) then refusal = why return end
				if not fine then
					if isRespecConflict(why) then conflict = why end
					error(why, 0)
				end
				if #result.readded > 0 and attempt < M.RESPEC_ROUNDS then error(RETRY, 0) end
			end, true)
			if refusal then error(refusal, 0) end
			if ok then break end
			-- (A failed rollback raises an error of its own.)
			if conflict and err == conflict then userError("target: " .. conflict) end
			if err ~= RETRY then error(err, 0) end
			for _, id in ipairs(result.readded) do keep[#keep + 1] = id end
		end
		state.changed = true
		for id, reason in pairs(log.reasons) do state.reasons[id] = reason end
		local listed, separate = true, #result.readded > 0
		for _, id in ipairs(result.allocate) do
			if refused[id] then listed, separate = false, true end
		end
		addCalls(state.calls, { deallocate = result.deallocate, allocate = result.allocate }, result.allocate, true, separate or #result.allocate > M.APPLY_CAP)
		local required = { }
		for _, id in ipairs(result.target) do required[id] = true end
		for id, node in pairs(step.keepAscendancy ~= false and build.spec.allocNodes or { }) do
			if node.ascendancyName and not gameCompat.isGrantedPassive(node) then required[id] = true end
		end
		return log.routes, result.allocate, listed, sortedKeys(required)
	end

	-- ------------------------------------------------------------------
	-- previewTreeProposal: the report
	-- ------------------------------------------------------------------

	-- The tree as the report compares it.
	local function capture()
		local spec = build.spec
		local out = { nodes = nodeBatch.captureAllocated(), map = { }, effects = { }, edges = { }, rows = clusterRows() }
		local view, ids = makeView(nil), { }
		for id, node in pairs(spec.allocNodes) do
			if onMap(node) then
				out.map[id] = mapNode(node, view, true)
				ids[id] = true
			end
		end
		addEdges(out.edges, ids)
		for id, effect in pairs(spec.masterySelections or { }) do out.effects[id] = effect end
		return out
	end

	local function emptyReport(label, points)
		return {
			label = label, valid = true, points = points, added = { }, removed = { }, weaponSetChanged = { }, attributeChanged = { }, masteries = { },
			joinOrder = { }, routes = { }, clusters = { }, caveats = { }, applySteps = { }, proposalNodes = { }, proposalEdges = { },
		}
	end

	local function pointChange(before, after)
		return { before = before, after = after, net = after.used - before.used, spent = 0, refunded = 0, ascendancySpent = 0, ascendancyRefunded = 0 }
	end

	local function plural(count, one, many) return count .. " " .. (count == 1 and one or many) end

	local function budgetCaveats(caveats, before, after)
		if after.remaining < 0 then
			caveats[#caveats + 1] = "The proposal needs " .. plural(-after.remaining, "passive point", "passive points") .. " more than the build has ("
				.. after.used .. " of " .. after.max .. ")" .. (before.remaining < 0 and "; the build is already over its limit" or "")
		end
		if after.ascendancyUsed > after.ascendancyMax then
			caveats[#caveats + 1] = "The proposal needs " .. after.ascendancyUsed .. " ascendancy points; the build has " .. after.ascendancyMax
		end
		for set = 1, 3 do
			local used = after.weaponSets and after.weaponSets["set" .. set]
			if used and used > after.weaponSets.max then
				caveats[#caveats + 1] = "Weapon set " .. set .. " uses " .. used .. " points; the build has " .. after.weaponSets.max .. " for each weapon set"
			end
		end
	end

	local function nodeCaveats(caveats, report)
		local rebuilt, free, detached = { }, { }, { }
		local function check(row, added)
			local node = build.spec.nodes[row.id]
			if node and node.expansionJewel then rebuilt[#rebuilt + 1] = nodeLabel(node) end
			if added and node then
				if node.isFreeAllocate then free[#free + 1] = nodeLabel(node)
				elseif #(node.intuitiveLeapLikesAffecting or { }) > 0 and not node.connectedToStart then detached[#detached + 1] = nodeLabel(node) end
			end
		end
		for _, row in ipairs(report.added) do check(row, true) end
		for _, row in ipairs(report.removed) do check(row, false) end
		if #rebuilt > 0 then
			caveats[#caveats + 1] = "Path of Building rebuilds the cluster jewel passives of a changed expansion socket (" .. table.concat(rebuilt, ", ")
				.. "): passives behind it appear or go with the socket and its jewel"
		end
		if #free > 0 then caveats[#caveats + 1] = "Free passives, which cost no point: " .. table.concat(free, ", ") end
		if #detached > 0 then
			caveats[#caveats + 1] = "Allocated without a connection to the class start, only while the jewel or passive that allows it stays: " .. table.concat(detached, ", ")
		end
	end

	-- Everything the proposal changed, from the tree before (`before`) to the tree as it is.
	local function report(state, before, label, points)
		local spec, now = build.spec, nodeBatch.captureAllocated()
		local out = emptyReport(label, points)
		local via = { }
		for _, route in ipairs(state.routes) do
			for _, step in ipairs(route.path) do
				if not step.alreadyAllocated and step.id ~= route.target.id then via[step.id] = route.target.id end
			end
		end
		-- Net additions in the order they joined; anything unexpected follows, by id.
		local position, joined = { }, { }
		for i, id in ipairs(state.joined) do position[id] = i end
		for i, id in ipairs(state.joined) do
			if position[id] == i and now[id] and not before.nodes[id] then joined[#joined + 1] = id end
		end
		for _, id in ipairs(sortedKeys(now)) do
			if not before.nodes[id] and not position[id] then joined[#joined + 1] = id end
		end
		out.joinOrder = joined
		for i, id in ipairs(joined) do
			local row = now[id]
			row.via = via[id]
			out.added[i] = row
			if row.pointCost == "passive" then points.spent = points.spent + 1 end
			if row.pointCost == "ascendancy" then points.ascendancySpent = points.ascendancySpent + 1 end
		end
		for _, id in ipairs(sortedKeys(before.nodes)) do
			local was, is = before.nodes[id], now[id]
			if not is then
				out.removed[#out.removed + 1] = { id = id, name = was.name, type = was.type, pointCost = was.pointCost, ascendancyName = was.ascendancyName,
					weaponSet = was.weaponSet, reason = state.reasons[id] or state.grantRefunds[id] and "requested" or "dependent" }
				if was.pointCost == "passive" then points.refunded = points.refunded + 1 end
				if was.pointCost == "ascendancy" then points.ascendancyRefunded = points.ascendancyRefunded + 1 end
			else
				if was.weaponSet ~= is.weaponSet then
					table.insert(out.weaponSetChanged, { id = id, name = is.name, from = was.weaponSet or 0, to = is.weaponSet or 0 })
				end
				local from, to = was.attribute or was.choice, is.attribute or is.choice
				if from ~= to then table.insert(out.attributeChanged, { id = id, name = spec.tree.nodes[id] and spec.tree.nodes[id].dn or is.name, from = from, to = to }) end
			end
		end
		for _, id in ipairs(sortedKeys(spec.masterySelections or { })) do
			if now[id] and spec.masterySelections[id] ~= before.effects[id] then
				table.insert(out.masteries, nodeBatch.describeMastery(id, before.nodes[id] and before.effects[id] or nil))
			end
		end
		out.clusters = clusters(clusterRows(), before.rows)

		local caveats = out.caveats
		if #out.added + #out.removed + #out.weaponSetChanged + #out.attributeChanged + #out.masteries == 0 then
			caveats[1] = "The proposal changes nothing"
		end
		budgetCaveats(caveats, points.before, points.after)
		if points.net ~= points.spent - points.refunded then
			caveats[#caveats + 1] = "points.net (" .. points.net .. ") is not spent minus refunded: weapon sets share their points, so passives that join, leave or move between them change the total by another amount"
		end
		for _, route in ipairs(state.routes) do
			local other = route.otherWay
			route.otherWay = nil
			if other then
				local from = { }
				for i, node in ipairs(other.from) do from[i] = nodeLabel(node) end
				caveats[#caveats + 1] = "The way to " .. route.target.name .. " (" .. route.target.id .. ") is one of several equally short ones: "
					.. nodeLabel(other.at) .. " can be reached from " .. table.concat(from, " or ")
			end
		end
		for _, i in ipairs(state.unlisted) do
			caveats[#caveats + 1] = "Step " .. i .. " runs through a keystone or jewel socket next to weapon-set nodes, which the tools refuse to allocate by itself: "
				.. "applySteps may take another equally short way or be refused"
		end
		for _, id in ipairs(sortedKeys(state.grantRefunds)) do
			if now[id] then
				caveats[#caveats + 1] = "Node " .. nodeLabel(spec.nodes[id]) .. " stays allocated: an equipped item grants it, so refunding it does nothing and applySteps leaves it out"
			end
		end
		nodeCaveats(caveats, out)
		out.applySteps = state.calls
		for i, route in ipairs(state.routes) do out.routes[i] = route end

		-- The map of everything involved.
		local view, ids, edges = makeView(nil), { }, before.edges
		for id in pairs(before.map) do ids[id] = true end
		for id in pairs(now) do ids[id] = true end
		for _, route in ipairs(state.routes) do
			for _, step in ipairs(route.path) do ids[step.id] = true end
		end
		for _, id in ipairs(sortedKeys(ids)) do
			local node, gone = spec.nodes[id], before.map[id]
			if onMap(node) then
				table.insert(out.proposalNodes, mapNode(node, view, true))
			elseif gone then
				-- A cluster jewel's passive that went with its socket.
				gone.allocated, gone.weaponSet, gone.effect, gone.reachable = false, nil, nil, false
				gone.legalRefusal = "Node " .. id .. " (" .. tostring(gone.name) .. ") is no longer on the tree: it comes from the jewel of a socket the proposal removes"
				table.insert(out.proposalNodes, gone)
			else
				ids[id] = nil
			end
		end
		addEdges(edges, ids)
		out.proposalEdges = edgeList(edges)
		return out
	end

	local function preview(cmd, steps)
		local before, base, pointsBefore = capture(), pointBase(), pointTotals()
		local state = { calls = { }, reasons = { }, routes = { }, joined = { }, unlisted = { }, grantRefunds = { }, changed = false }
		local failed, refusal = nil, nil
		local ok, err = pcall(ctx.withTreeRollback, function()
			for i, step in ipairs(steps) do
				local fine, routes, joined, listed = pcall(function()
					local earlier = #state.calls
					local routes, joined, listed, required = (step.target ~= nil and respecStep or changeStep)(step, state)
					if state.changed then settleGrants(#state.calls - earlier) end
					checkStillAllocated(required or { })
					return routes, joined, listed
				end)
				if not fine then
					if isUserErr(routes) then failed, refusal = i, routes:sub(#USER_ERROR_PREFIX + 1) end
					-- Refused before the first change: the tree is as it was.
					if refusal and not state.changed then return end
					error(routes, 0)
				end
				for _, route in ipairs(routes) do table.insert(state.routes, route) end
				for _, id in ipairs(joined) do table.insert(state.joined, id) end
				if not listed then table.insert(state.unlisted, i) end
			end
		end, true)
		-- (A rollback that failed is an internal error, whatever it rolled back.)
		if not ok and not (refusal and isUserErr(err)) then error(err, 0) end
		if refusal and state.lockedSet then userError(refusal) end
		if refusal then
			local out = emptyReport(cmd.label, pointChange(pointsBefore, pointsBefore))
			out.valid, out.refusals, out.failedStep = false, { refusal }, failed
			return out
		end
		build.buildFlag = true
		return report(state, before, cmd.label, pointChange(pointsBefore, pointTotals(base)))
	end

	function M.previewTreeProposal(cmd)
		local steps = withSetCount(function() return 3 end, function() return checkSteps(cmd) end)
		return withLiveSetCount(function()
			-- The caller's tree restore leaves granted passives to a
			-- recalculation, and skips that when nothing else differs.
			local grants = allocatedGrants()
			setGrants(grants)
			local ok, res = pcall(preview, cmd, steps)
			setGrants(grants)
			if not ok then error(res, 0) end
			return res
		end)
	end

	ctx.DISPATCH.treeGraph = { handler = M.treeGraph }
	ctx.DISPATCH.previewTreeProposal = { handler = M.previewTreeProposal }
	return M
end
