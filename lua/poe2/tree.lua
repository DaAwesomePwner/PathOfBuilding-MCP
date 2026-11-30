-- Path of Exile 2 passive-tree mechanics, loaded by lua/poe2/overlay.lua
-- (PoE2 only): weapon-set passives and attribute node choices for every
-- allocation the bridge and the probe make, the setAttributeNodes command,
-- and canonical unallocated nodes. It replaces the gameCompat allocation
-- hooks defined in lua/bridge.lua (no-ops on PoE1).
--
-- Weapon sets: PoB-PoE2 gives every spec node an allocMode (0 the main tree,
-- 1 / 2 weapon set 1 / 2). PassiveSpec:AllocNode gives the nodes it allocates
-- spec.allocMode, except keystones, jewel sockets, nodes holding a jewel
-- socket and every node of an ascendancy node's path (always 0), along
-- PassiveSpec:GetEffectiveAllocationPath: a weapon set paths from the main
-- tree and its own set only, and a main-tree allocation through weapon-set
-- nodes moves that branch to the main tree. PoB's tree view refuses keystones
-- and jewel sockets in a weapon set, and on the main tree when they connect to
-- weapon-set nodes (PassiveTreeView:IsConnectedToWeaponSetNodes); the bridge
-- refuses the same, and ascendancy nodes in a weapon set, before any change.
--
-- Attribute nodes (isAttribute, "+5 to any Attribute"): AllocNode switches
-- every attribute node of the path to spec.attributeIndex or 1 (Strength)
-- with SwitchAttributeNode, a hash override; the options are matched here by
-- name (Strength / Dexterity / Intelligence). PoB's ModParser reads the
-- unswitched line as no mods, so the probe's calculator gets a copy of each
-- attribute node it allocates with the chosen option applied (as mastery
-- effects are evaluated on PoE1). DeallocNode drops the override but leaves
-- the switched stats on the spec node, and no restore resets them:
-- afterCommand puts every unallocated attribute node without an override
-- back to the tree's node after each command, and the probe fingerprint lists
-- any that is not (fingerprintLines).
return function(ctx)
	local gameCompat, buildEdit, DISPATCH = ctx.gameCompat, ctx.buildEdit, ctx.DISPATCH
	local userError, nodeLabel = ctx.userError, ctx.nodeLabel

	local ATTRIBUTE_NAMES = { str = "Strength", dex = "Dexterity", int = "Intelligence" }
	local ATTRIBUTE_KEYS = { Strength = "str", Dexterity = "dex", Intelligence = "int" }
	-- PoB-PoE2's option order (TreeTab:ModifyAttributePopup), only a first
	-- guess for spec.attributeIndex: choices are checked and set by name.
	local ATTRIBUTE_GUESS = { str = 1, dex = 2, int = 3 }
	local MAX_ATTRIBUTES = 100
	local ATTRIBUTE_SHAPE = '{ node: <attribute node id>, attribute: "str" | "dex" | "int" }'

	local function isAttributeNode(node) return node ~= nil and node.isAttribute == true end

	-- Keystones, jewel sockets and nodes holding one: PoB keeps them on the main tree.
	local function isGlobal(node)
		return node.type == "Keystone" or node.type == "Socket" or node.containJewelSocket and true or false
	end

	local function modeOf(node) return node.allocMode or 0 end

	-- PassiveTreeView:IsConnectedToWeaponSetNodes: an allocated weapon-set node
	-- on the node's path (past the node itself) or next to it.
	local function connectedToWeaponSet(node)
		local path = node.path
		if path and #path > 1 then
			for i = 2, #path do
				if path[i].alloc and modeOf(path[i]) > 0 then return true end
			end
		end
		for _, other in ipairs(node.linked or { }) do
			if other.alloc and modeOf(other) > 0 then return true end
		end
		return false
	end

	-- `fn` with spec.allocMode (and spec.attributeIndex when given) set, both put back.
	local function withMode(spec, mode, attributeIndex, fn)
		local savedMode, savedIndex = spec.allocMode, spec.attributeIndex
		spec.allocMode = mode
		if attributeIndex ~= nil then spec.attributeIndex = attributeIndex end
		local ok, res = pcall(fn)
		spec.allocMode, spec.attributeIndex = savedMode, savedIndex
		if not ok then error(res, 0) end
		return res
	end

	-- The path AllocNode allocates for `node` in weapon set `mode` (0: the
	-- main tree), or nil when there is none.
	local function effectivePath(spec, node, mode)
		if not node.path then return nil end
		if type(spec.GetEffectiveAllocationPath) ~= "function" then return node.path end
		return withMode(spec, mode, nil, function() return spec:GetEffectiveAllocationPath(node) end)
	end

	-- The attribute ("str" / "dex" / "int") an allocated attribute node is
	-- switched to (its hash override), nil when it is not switched.
	function gameCompat.attributeOf(node)
		if not (isAttributeNode(node) and node.alloc) then return nil end
		local override = build.spec and build.spec.hashOverrides and build.spec.hashOverrides[node.id]
		return override and ATTRIBUTE_KEYS[override.dn] or nil
	end

	-- The option index of attribute `key` on node `nodeId`, by name.
	local function optionIndex(spec, nodeId, key)
		local treeNode = spec.tree and spec.tree.nodes and spec.tree.nodes[nodeId]
		local want = ATTRIBUTE_NAMES[key]
		for i, option in ipairs(treeNode and treeNode.options or { }) do
			if option.dn == want or option.name == want then return i end
		end
		return nil
	end

	-- The attribute PoB gives a newly allocated attribute node without a
	-- choice: its option at spec.attributeIndex or 1.
	local function defaultAttribute(spec, nodeId)
		local treeNode = spec.tree and spec.tree.nodes and spec.tree.nodes[nodeId]
		local option = treeNode and treeNode.options and treeNode.options[spec.attributeIndex or 1]
		return option and ATTRIBUTE_KEYS[option.dn or option.name] or nil
	end

	-- Switch allocated attribute node `id` to `key` (SwitchAttributeNode; the
	-- spec node takes it at the next BuildAllDependsAndPaths).
	local function switchAttribute(spec, id, key)
		local index = optionIndex(spec, id, key)
		if not index then error("attribute node " .. tostring(id) .. " has no " .. tostring(ATTRIBUTE_NAMES[key]) .. " option", 0) end
		spec:SwitchAttributeNode(id, index)
	end

	-- ------------------------------------------------------------------
	-- Options of an allocation
	-- ------------------------------------------------------------------

	local function decodeExact(exact)
		if type(exact) ~= "table" then error("exactTree must be an object", 0) end
		local out = { weaponSets = { }, attributes = { } }
		for _, pair in ipairs(type(exact.weaponSets) == "table" and exact.weaponSets or { }) do
			local id, mode = tonumber(pair[1]), tonumber(pair[2])
			if not (id and (mode == 1 or mode == 2)) then error("exactTree: malformed weaponSets entry", 0) end
			out.weaponSets[id] = mode
		end
		for _, pair in ipairs(type(exact.attributes) == "table" and exact.attributes or { }) do
			local id, key = tonumber(pair[1]), pair[2]
			if not (id and ATTRIBUTE_NAMES[key]) then error("exactTree: malformed attributes entry", 0) end
			out.attributes[id] = key
		end
		return out
	end

	-- { weaponSet, attribute?, attributes = { [id] = key }, listed = { ids },
	-- exact? } from a command or variant's weaponSet / attribute / attributes
	-- (and a crash replay's exactTree); nil when none is given.
	function gameCompat.treeOptions(src)
		if type(src) ~= "table" then return nil end
		local weaponSet, attribute, list, exact = src.weaponSet, src.attribute, src.attributes, src.exactTree
		if weaponSet == nil and attribute == nil and list == nil and exact == nil then return nil end
		local opts = { weaponSet = 0, attributes = { }, listed = { } }
		if weaponSet ~= nil then
			if weaponSet ~= 1 and weaponSet ~= 2 then userError("weaponSet must be 1 or 2 (leave it out for the main tree)") end
			opts.weaponSet = weaponSet
		end
		if attribute ~= nil then
			if not ATTRIBUTE_NAMES[attribute] then userError('attribute must be "str", "dex" or "int"') end
			opts.attribute = attribute
		end
		if list ~= nil then
			if type(list) ~= "table" then userError("attributes must be an array of " .. ATTRIBUTE_SHAPE) end
			if #list > MAX_ATTRIBUTES then userError("attributes has " .. #list .. " entries; at most " .. MAX_ATTRIBUTES .. " are allowed") end
			for i, entry in ipairs(list) do
				local label = "attributes[" .. i .. "]"
				if type(entry) ~= "table" or type(entry.node) ~= "number" or not ATTRIBUTE_NAMES[entry.attribute] then
					userError(label .. " must be " .. ATTRIBUTE_SHAPE)
				end
				if opts.attributes[entry.node] then userError(label .. ": node " .. entry.node .. " is listed twice") end
				opts.attributes[entry.node] = entry.attribute
				opts.listed[#opts.listed + 1] = entry.node
			end
		end
		if exact ~= nil then opts.exact = decodeExact(exact) end
		return opts
	end

	gameCompat.isAttributeNode = isAttributeNode

	-- Equipping item text in probe / apply_changes variants is not supported on
	-- PoE2 yet (charm slots, rune sockets and PoE2's slot rules are not
	-- modelled); unequip entries are.
	function gameCompat.checkVariantItems(variant)
		for _, entry in ipairs(type(variant.items) == "table" and variant.items or { }) do
			if type(entry) == "table" and entry.itemText ~= nil then
				userError("Equipping items in evaluate_changes / apply_changes is not supported on Path of Exile 2 yet; "
					.. "unequip ({ slot, unequip: true }), passive tree, gem, config, flask and mainSkill variants are")
			end
		end
	end

	-- Why unallocated `node` cannot be allocated under `opts`, or nil (see the header).
	function gameCompat.allocRefusal(spec, node, opts)
		local mode = opts and opts.weaponSet or 0
		if mode > 0 and (isGlobal(node) or node.ascendancyName) then
			return "Node " .. nodeLabel(node) .. " cannot go in weapon set " .. mode .. ": Path of Building allocates keystones, "
				.. "jewel sockets and ascendancy nodes on the main tree only (leave weaponSet out)"
		end
		if mode == 0 and isGlobal(node) and connectedToWeaponSet(node) then
			return "Node " .. nodeLabel(node) .. " connects to the tree through weapon-set nodes; Path of Building allocates "
				.. "keystones and jewel sockets only from the main tree (allocate the way there on the main tree first, or "
				.. "deallocate those weapon-set nodes)"
		end
		if mode > 0 and node.path and not effectivePath(spec, node, mode) then
			return "Node " .. nodeLabel(node) .. " cannot be allocated in weapon set " .. mode .. ": no path reaches it from "
				.. "the main tree or weapon set " .. mode .. " (the weapon sets do not path through each other)"
		end
		return nil
	end

	-- User errors before any change (see the header). A crash replay
	-- (`exact`) was checked when it was committed.
	function gameCompat.checkAllocations(spec, nodes, opts, allowSwitch)
		if opts and opts.exact then return end
		-- The nodes the batch's paths hold on the tree as it is now (each
		-- allocation's path can only get shorter as earlier ones join the tree;
		-- finishAllocations checks the result again).
		local onPaths = { }
		for _, node in ipairs(nodes) do
			if not node.alloc then
				local why = gameCompat.allocRefusal(spec, node, opts)
				if why then userError(why) end
				local path = #(node.intuitiveLeapLikesAffecting or { }) > 0 and { node } or effectivePath(spec, node, opts and opts.weaponSet or 0)
				for _, pathNode in ipairs(path or { }) do onPaths[pathNode.id] = true end
			end
		end
		for _, id in ipairs(opts and opts.listed or { }) do
			local node = spec.nodes[id]
			if not node then userError("attributes: unknown node id " .. tostring(id)) end
			if not isAttributeNode(node) then
				userError("attributes: node " .. nodeLabel(node) .. ' is not an attribute node ("+5 to any Attribute")')
			end
			if not optionIndex(spec, id, opts.attributes[id]) then
				userError("attributes: node " .. nodeLabel(node) .. " has no " .. ATTRIBUTE_NAMES[opts.attributes[id]] .. " option on this tree")
			end
			if node.alloc and not allowSwitch then
				userError("attributes: node " .. nodeLabel(node) .. " is already allocated; switch it with set_attribute_nodes")
			end
			if not node.alloc and not onPaths[id] then
				userError("attributes: node " .. nodeLabel(node) .. " is not allocated by this change (list only attribute nodes on the allocated paths)")
			end
		end
	end

	function gameCompat.allocPath(spec, node, opts)
		return effectivePath(spec, node, opts and opts.weaponSet or 0)
	end

	function gameCompat.allocNode(spec, node, opts)
		local index = opts and opts.attribute and ATTRIBUTE_GUESS[opts.attribute] or nil
		withMode(spec, opts and opts.weaponSet or 0, index, function() spec:AllocNode(node) end)
	end

	-- Attribute choices (`attribute` for the batch's new attribute nodes,
	-- `attributes` per node, switches of allocated ones), then a replay's
	-- exact weapon sets and choices; one rebuild when anything changed.
	function gameCompat.finishAllocations(spec, opts, before)
		if not opts then return end
		local changed = false
		local function want(id, key)
			if gameCompat.attributeOf(spec.nodes[id]) ~= key then
				switchAttribute(spec, id, key)
				changed = true
			end
		end
		for id, node in pairs(spec.allocNodes) do
			if isAttributeNode(node) and before and not before[id] and opts.attributes[id] == nil and opts.attribute then
				want(id, opts.attribute)
			end
		end
		for _, id in ipairs(opts.listed) do
			local node = spec.nodes[id]
			if not (node and node.alloc) then
				userError("attributes: node " .. (node and nodeLabel(node) or tostring(id)) .. " is not allocated by this change "
					.. "(list only attribute nodes on the allocated paths)")
			end
			want(id, opts.attributes[id])
		end
		if opts.exact then
			for id, node in pairs(spec.allocNodes) do
				local mode = opts.exact.weaponSets[id] or 0
				if modeOf(node) ~= mode then
					node.allocMode = mode
					changed = true
				end
				local key = opts.exact.attributes[id]
				if key and isAttributeNode(node) then want(id, key) end
			end
		end
		if changed then spec:BuildAllDependsAndPaths() end
		for _, id in ipairs(opts.listed) do
			if gameCompat.attributeOf(spec.nodes[id]) ~= opts.attributes[id] then
				error("attribute node " .. id .. " could not be switched to " .. ATTRIBUTE_NAMES[opts.attributes[id]], 0)
			end
		end
	end

	-- `weaponSetChanged` / `attributeChanged`: nodes allocated before whose
	-- weapon set (a main-tree path through a weapon-set branch moves it to the
	-- main tree) or choice (AllocNode switches every attribute node of the
	-- path it allocates) changed; `exactTree`: every allocated node's weapon
	-- set and every attribute choice, which a crash replay sets exactly.
	function gameCompat.allocReport(result, before)
		local spec = build.spec
		local weaponSetChanged, attributeChanged = { }, { }
		local ids = { }
		for id in pairs(before or { }) do ids[#ids + 1] = id end
		table.sort(ids)
		for _, id in ipairs(ids) do
			local node = spec.allocNodes[id]
			local was = before[id]
			if node then
				if (was.weaponSet or 0) ~= modeOf(node) then
					weaponSetChanged[#weaponSetChanged + 1] = { id = id, name = node.dn, from = was.weaponSet or 0, to = modeOf(node) }
				end
				local now = gameCompat.attributeOf(node)
				if was.attribute ~= now then attributeChanged[#attributeChanged + 1] = { id = id, from = was.attribute, to = now } end
			end
		end
		if #weaponSetChanged > 0 then result.weaponSetChanged = weaponSetChanged end
		if #attributeChanged > 0 then result.attributeChanged = attributeChanged end
		local sets, choices = { }, { }
		local all = { }
		for id in pairs(spec.allocNodes) do all[#all + 1] = id end
		table.sort(all)
		for _, id in ipairs(all) do
			local node = spec.allocNodes[id]
			if modeOf(node) ~= 0 then sets[#sets + 1] = { id, modeOf(node) } end
			local key = gameCompat.attributeOf(node)
			if key then choices[#choices + 1] = { id, key } end
		end
		result.exactTree = { weaponSets = sets, attributes = choices }
	end

	-- ------------------------------------------------------------------
	-- The probe's calculator
	-- ------------------------------------------------------------------

	-- A copy of spec node `node` as allocating it would leave it: in weapon set
	-- `mode`, switched to attribute `key` when given. The calculator reads it
	-- in place of the node (same id), so the committed node never changes.
	-- CalcSetup rewrites the WeaponSet conditions of a node's mods in place,
	-- so the copy gets its own mods.
	local function calcCopy(spec, node, mode, key)
		local copy = setmetatable({ }, getmetatable(node))
		for k, v in pairs(node) do copy[k] = v end
		copy.allocMode = mode
		if key then
			local override = gameCompat.overrideFromName(spec, node.id, ATTRIBUTE_NAMES[key])
			if not override then error("attribute node " .. tostring(node.id) .. " has no " .. ATTRIBUTE_NAMES[key] .. " option", 0) end
			spec:ReplaceNode(copy, override)
		end
		local list = new("ModList")
		for _, mod in ipairs(copy.modList or { }) do list:AddMod(copyTable(mod)) end
		copy.modList = list
		return copy
	end

	function gameCompat.calcNodes(set, opts, target)
		local spec = build.spec
		local mode = opts and opts.weaponSet or 0
		local out, copied = { }, false
		for node in pairs(set) do
			local nodeMode = (target and target.ascendancyName or isGlobal(node)) and 0 or mode
			local key = nil
			if isAttributeNode(node) and not node.alloc then
				key = opts and (opts.attributes[node.id] or opts.attribute) or defaultAttribute(spec, node.id)
			end
			if key or nodeMode ~= modeOf(node) then
				out[calcCopy(spec, node, nodeMode, key)] = true
				copied = true
			else
				out[node] = true
			end
		end
		return copied and out or set
	end

	function gameCompat.allocFallbackReason(set)
		for node in pairs(set) do
			if node.alloc then return "a main-tree path through weapon-set nodes moves them to the main tree" end
		end
		return nil
	end

	-- Switches of allocated attribute nodes `opts` asks for (no-ops left
	-- out), as { node, copy, id } each.
	function gameCompat.attributeSwitches(spec, opts)
		local out = { }
		for _, id in ipairs(opts and opts.listed or { }) do
			local node = spec.nodes[id]
			if node and node.alloc and gameCompat.attributeOf(node) ~= opts.attributes[id] then
				out[#out + 1] = { id = id, node = node, copy = calcCopy(spec, node, modeOf(node), opts.attributes[id]) }
			end
		end
		return out
	end

	-- ------------------------------------------------------------------
	-- Canonical unallocated nodes, and what the fingerprint adds
	-- ------------------------------------------------------------------

	-- Unallocated attribute nodes without an override whose stats are not the
	-- tree's (a choice DeallocNode or a restore left behind), by id.
	local function staleAttributeNodes(spec)
		local out = { }
		local overrides = spec.hashOverrides or { }
		for id, node in pairs(spec.nodes or { }) do
			if not node.alloc and isAttributeNode(node) and not overrides[id] then
				local treeNode = spec.tree.nodes[id]
				if treeNode and node.dn ~= treeNode.dn and not node.conqueredBy then out[#out + 1] = id end
			end
		end
		table.sort(out)
		return out
	end

	function gameCompat.afterCommand()
		local spec = build.spec
		if type(spec) ~= "table" or type(spec.nodes) ~= "table" or not spec.tree then return end
		for _, id in ipairs(staleAttributeNodes(spec)) do spec:ReplaceNode(spec.nodes[id], spec.tree.nodes[id]) end
		gameCompat.clearStaleAllocModes(spec)
	end

	-- PoB-PoE2's Calcs.lua sums Spec:LifeInc with no config (every source),
	-- the other Spec:<X>Inc outputs over the tree's mods.
	function gameCompat.treeIncCfg(key)
		if key == "Spec:LifeInc" then return nil end
		return { source = "Tree" }
	end

	function gameCompat.fingerprintLines(spec)
		return {
			"allocModeState|" .. tostring(spec.allocMode) .. "|" .. tostring(spec.attributeIndex),
			"staleAttributeNodes|" .. table.concat(staleAttributeNodes(spec), ","),
		}
	end

	-- ------------------------------------------------------------------
	-- set_attribute_nodes
	-- ------------------------------------------------------------------

	-- { nodes = [{ node, attribute }], replay? }: switch allocated attribute
	-- nodes, as PoB's tree does (SwitchAttributeNode, then a rebuild). All
	-- checked first; only nodes that already have their attribute is
	-- `unchanged` (nothing changes). Records its progress in buildEdit (see
	-- bridge.lua) like the other build edits.
	DISPATCH.setAttributeNodes = {
		handler = function(cmd)
			local spec = build.spec
			local list = cmd.nodes
			if type(list) ~= "table" or #list == 0 then userError("nodes must be a non-empty array of " .. ATTRIBUTE_SHAPE) end
			if #list > MAX_ATTRIBUTES then userError("nodes has " .. #list .. " entries; at most " .. MAX_ATTRIBUTES .. " are allowed") end
			local entries, seen = { }, { }
			for i, entry in ipairs(list) do
				local label = "nodes[" .. i .. "]"
				if type(entry) ~= "table" or type(entry.node) ~= "number" or not ATTRIBUTE_NAMES[entry.attribute] then
					userError(label .. " must be " .. ATTRIBUTE_SHAPE)
				end
				local node = spec.nodes[entry.node]
				if not node then userError(label .. ": unknown node id " .. tostring(entry.node)) end
				if not isAttributeNode(node) then userError(label .. ": node " .. nodeLabel(node) .. ' is not an attribute node ("+5 to any Attribute")') end
				if not node.alloc then
					userError(label .. ": node " .. nodeLabel(node) .. " is not allocated; allocate it with allocate_nodes (`attribute` or `attributes`)")
				end
				if seen[entry.node] then userError(label .. ": node " .. entry.node .. " is listed twice") end
				seen[entry.node] = true
				if not optionIndex(spec, entry.node, entry.attribute) then
					userError(label .. ": node " .. nodeLabel(node) .. " has no " .. ATTRIBUTE_NAMES[entry.attribute] .. " option on this tree")
				end
				entries[#entries + 1] = { id = entry.node, attribute = entry.attribute, previous = gameCompat.attributeOf(node) }
			end
			local report, changes = { }, 0
			for i, e in ipairs(entries) do
				report[i] = { id = e.id, attribute = e.attribute, previous = e.previous }
				if e.previous ~= e.attribute then changes = changes + 1 end
			end
			if changes == 0 then return { nodes = report, unchanged = true } end
			buildEdit.started()
			for _, e in ipairs(entries) do
				if e.previous ~= e.attribute then switchAttribute(spec, e.id, e.attribute) end
			end
			spec:BuildAllDependsAndPaths()
			for _, e in ipairs(entries) do
				if gameCompat.attributeOf(spec.nodes[e.id]) ~= e.attribute then
					error("attribute node " .. e.id .. " could not be switched to " .. ATTRIBUTE_NAMES[e.attribute], 0)
				end
			end
			local result = { nodes = report }
			build.buildFlag = true
			buildEdit.applied(result, cmd.replay == true)
			runCallback("OnFrame")
			return result
		end,
	}
	buildEdit.COMMANDS.setAttributeNodes = true
end
