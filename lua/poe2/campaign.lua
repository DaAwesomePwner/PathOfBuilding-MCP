-- Path of Exile 2 campaign rewards for lua/bridge.lua (loaded by
-- lua/poe2/overlay.lua). PoB-PoE2 keeps them in one of two places, read from
-- the running PoB:
--   * data.questRewards: "Quest Rewards" config options (keys "quest..."),
--     fixed ones on by default (up to 0.26).
--   * the passive tree: detached nodes with `isQuestReward` that cost no
--     point, off until allocated, the ones with a choice being choice nodes
--     (lua/poe2/tree.lua). PoB then ignores saved "quest..." options and does
--     not turn them into nodes; they are listed (ignoredOptions), never
--     applied silently.

-- PoB's XML reader drops numeric references. Third-party XML writers can
-- use them for apostrophes in quest keys and whitespace in multiline rewards.
-- Translate once, before PoB parses attributes, keeping quotes XML-safe.
local function questInputs(xml)
	if not xml:find("&#", 1, true) then return xml end
	local refs = { [39] = "&apos;", [9] = "\t", [10] = "\n", [13] = "\r" }
	-- Skip literal examples in CDATA (e.g. build notes).
	local start, stop = xml:find("<![CDATA[", 1, true), 0
	return (xml:gsub("()(<Input%s[^<>]*>)", function(pos, tag)
		if pos < stop then return tag end
		while start and start < pos do
			stop = xml:find("]]>", start, true) or #xml + 1
			start = xml:find("<![CDATA[", stop + 3, true)
			if pos < stop then return tag end
		end
		if not tag:find([[%sname=["']quest]]) then return tag end
		return (tag:gsub("&#(%d+);", function(n) return refs[tonumber(n)] end)
			:gsub("&#x(%x+);", function(n) return refs[tonumber(n, 16)] end))
	end))
end

-- `spec`'s campaign reward nodes, by id.
local function rewardNodes(spec)
	local out = { }
	for _, node in pairs(spec and spec.nodes or { }) do
		if node.isQuestReward then out[#out + 1] = node end
	end
	table.sort(out, function(a, b) return a.id < b.id end)
	return out
end

local function hasRewardNodes(tree)
	for _, node in pairs(tree and tree.nodes or { }) do
		if node.isQuestReward then return true end
	end
	return false
end

-- Saved "quest..." options this PoB has no config option for.
local function ignoredOptions(input)
	local known, out = build.configTab.varControls or { }, { }
	for key, value in pairs(input) do
		if type(key) == "string" and key:match("^quest") and not known[key] then out[#out + 1] = { key = key, value = value } end
	end
	table.sort(out, function(a, b) return a.key < b.key end)
	return #out > 0 and out or nil
end

-- Rewards on the passive tree, in campaign()'s shape: `node` instead of `key`.
local function treeCampaign(detail, gameCompat)
	local input, spec = build.configTab.input, build.spec
	local rewards = setmetatable({ }, { __jsontype = detail and "array" or "object" })
	local result = { resistancePenalty = input.resistancePenalty, rewards = rewards, ignoredOptions = ignoredOptions(input) }
	local nodes = rewardNodes(spec)
	for _, node in ipairs(nodes) do
		-- The tree's node: an allocated choice node carries its option's name.
		local treeNode = spec.tree.nodes[node.id] or node
		local options = gameCompat.choiceOptions(spec, node.id)
		local label, chosen = treeNode.dn, gameCompat.choiceOf(node)
		local stat = #options == 0 and table.concat(treeNode.sd or { }, "\n") or nil
		if stat and not node.alloc then
			result.disabledFixed = result.disabledFixed or { }
			table.insert(result.disabledFixed, { node = node.id, label = label, stat = stat })
		end
		if detail then
			local row = { node = node.id, label = label, stat = stat }
			if stat then row.value = node.alloc == true else
				row.value = chosen or "None"
				row.validValues = { "None" }
				row.stats = { }
				for i, option in ipairs(options) do
					row.validValues[i + 1] = option.label
					row.stats[i] = table.concat(option.stats, "\n")
				end
			end
			table.insert(rewards, row)
		elseif stat then
			rewards[label] = node.alloc and stat or "Disabled"
		else
			rewards[label] = chosen or "None"
		end
	end
	if #nodes == 0 then
		result.note = "This Path of Building version keeps campaign rewards on the passive tree, and tree " .. tostring(spec.treeVersion)
			.. " has none, so stats include no campaign rewards. convert_tree_to_latest moves the build to a tree that has them."
	else
		result.note = "Campaign rewards are passive tree nodes that cost no point. Stats include only the allocated ones and the "
			.. "configured resistance penalty. None means no choice selected. "
			.. (detail and "Allocate a reward by its node id (allocate_nodes, evaluate_changes `allocate`), choosing an option with "
				.. "attributes: [{ node, attribute: <a valid value> }]; set_attribute_nodes switches an allocated choice."
				or "Check choices with get_config detail 'campaign'.")
	end
	if result.disabledFixed then
		result.note = result.note .. " Some fixed campaign rewards are disabled. If earned, re-enable them with set_config({ enableFixedCampaignRewards: true })."
	end
	if result.ignoredOptions then
		result.note = result.note .. " The build also has campaign choices saved by an older Path of Building (ignoredOptions), which this "
			.. "version ignores: allocate the matching reward nodes to count them."
	end
	return result
end

local function onTree()
	if type(data) == "table" and data.questRewards then return false end
	return hasRewardNodes(build.spec.tree) or hasRewardNodes(main.tree and main.tree[latestTreeVersion])
end

local function campaign(detail, gameCompat)
	if onTree() then return treeCampaign(detail, gameCompat) end
	local input = build.configTab.input
	local rewards = {}
	local result = { resistancePenalty = input.resistancePenalty, rewards = rewards }
	for _, q in ipairs(data and data.questRewards or {}) do
		-- Passive point rewards are accounted for separately by the tree.
		if q.useConfig ~= false and q.Description and q.Area and q.Info and (q.Stat or q.Options) then
			local key = "quest" .. q.Description .. q.Area .. q.Info
			local value = input[key]
			local label = q.Description .. " - " .. q.Info
			if q.Stat and not value then
				result.disabledFixed = result.disabledFixed or {}
				table.insert(result.disabledFixed, { key = key, label = label, area = q.Area, stat = q.Stat })
			end
			if detail then
				local row = { key = key, label = label, area = q.Area, value = value, stat = q.Stat }
				if q.Options then
					row.validValues = { "None" }
					for _, option in ipairs(q.Options) do table.insert(row.validValues, option) end
				end
				table.insert(rewards, row)
			elseif q.Stat then
				rewards[label] = value and q.Stat or "Disabled"
			else
				rewards[label] = value or "None"
			end
		end
	end
	if not next(rewards) then return nil end
	result.note = "Stats use PoB's configured rewards and resistance penalty. Defaults may differ from the character. "
		.. "None means no choice selected. " .. (detail and "Use key and value with set_config or evaluate_changes."
			or "Check choices with get_config detail 'campaign'.")
	if result.disabledFixed then
		result.note = result.note .. " Some fixed campaign rewards are disabled. If earned, re-enable them with set_config({ enableFixedCampaignRewards: true })."
	end
	return result
end

return function(ctx)
	function ctx.gameCompat.diagnoseCampaign()
		local current = campaign(false, ctx.gameCompat)
		return current and current.disabledFixed
	end

	-- After a tree conversion: the new tree's rewards start unallocated.
	function ctx.gameCompat.convertCampaign(result, oldSpec, newSpec)
		if hasRewardNodes(newSpec.tree) and not hasRewardNodes(oldSpec.tree) then
			result.campaignNote = "Tree " .. tostring(newSpec.treeVersion) .. " holds the campaign rewards as nodes, none allocated yet. "
				.. "If earned, enable the fixed ones with set_config({ enableFixedCampaignRewards: true }); get_config detail 'campaign' lists the choices."
		end
	end

	local load = ctx.DISPATCH.loadXML.handler
	ctx.DISPATCH.loadXML.handler = function(cmd)
		if cmd.xml then cmd.xml = questInputs(cmd.xml) end
		local body = load(cmd)
		body.info.campaign = campaign(false, ctx.gameCompat)
		return body
	end

	ctx.DISPATCH.getCampaign = { handler = function()
		local current = campaign(true, ctx.gameCompat)
		if not current then ctx.userError("This version of Path of Building has no campaign reward data") end
		return { campaign = current }
	end }
end
