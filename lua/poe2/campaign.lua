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

local function campaign(detail)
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
		local current = campaign(false)
		return current and current.disabledFixed
	end

	local load = ctx.DISPATCH.loadXML.handler
	ctx.DISPATCH.loadXML.handler = function(cmd)
		if cmd.xml then cmd.xml = questInputs(cmd.xml) end
		local body = load(cmd)
		body.info.campaign = campaign(false)
		return body
	end

	ctx.DISPATCH.getCampaign = { handler = function()
		local current = campaign(true)
		if not current then ctx.userError("This version of Path of Building has no campaign reward data") end
		return { campaign = current }
	end }
end
