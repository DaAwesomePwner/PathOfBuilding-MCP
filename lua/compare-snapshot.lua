-- pob-mcp-server: what compareSnapshot (lua/bridge.lua) reads on top of its
-- usual fields for compare_builds, under the command's `comparison` option:
-- both sides of a comparison are read with it. Saved samples and
-- community_gap_report never ask for it, so their snapshots (and the sample
-- files, see SAMPLE_SNAPSHOT_FORMATS) stay as they are.
--
-- Everything is read from the global `build`, which is the other build while
-- compareBuild reads one; nothing is changed. What only PoE2 has comes from
-- gameCompat.compareItem / compareGroup (lua/poe2/).
return function(ctx)
	local gameCompat, activeEffects, stripColorCodes = ctx.gameCompat, ctx.activeEffects, ctx.stripColorCodes
	local M = { }

	-- An item's mod lines with the values PoB counts (gameCompat.rolledLine),
	-- each as often as PoB counts it, with the usual prefixes; {disabled} first
	-- on a line switched off in PoB, as in its item text.
	function M.modLines(item)
		local out = { }
		local function add(lines, tag)
			for _, ml in ipairs(lines or { }) do
				local count = 0
				if ml.line then
					if item.GetModLineVariantCount then
						count = item:GetModLineVariantCount(ml)
					elseif not item.CheckModLineVariant or item:CheckModLineVariant(ml) then
						count = 1
					end
				end
				if count > 0 then
					local prefix = tag or (ml.crafted and "{crafted}" or (ml.fractured and "{fractured}" or ""))
					local line = (ml.disabled and "{disabled}" or "") .. prefix .. stripColorCodes((gameCompat.rolledLine(ml)))
					for _ = 1, count do out[#out + 1] = line end
				end
			end
		end
		add(item.runeModLines, "{rune}")
		add(item.enchantModLines, "{enchant}")
		add(item.scourgeModLines, "{scourge}")
		add(item.implicitModLines, "{implicit}")
		add(item.explicitModLines, nil)
		return out
	end

	-- `stats`: the node's lines as allocated (tattoos, timeless jewels and
	-- PoE2 choices included). A mastery's is its `effect`.
	function M.node(node, row)
		if node.type == "Mastery" or node.type == "ClassStart" or node.type == "AscendClassStart" then return end
		local stats = { }
		for _, line in ipairs(node.sd or { }) do
			local text = stripColorCodes(line):gsub("%s*\n%s*", " ")
			if text ~= "" then stats[#stats + 1] = text end
		end
		if #stats > 0 then row.stats = stats end
	end

	-- `includeInFullDPS`, and `mainActiveSkill`: the active skill selected in
	-- the group by name (" #2": the second one of that name).
	function M.group(group, row)
		row.includeInFullDPS = group.includeInFullDPS == true
		local effects = activeEffects(group)
		local selected = effects[math.min(#effects, math.max(1, tonumber(group.mainActiveSkill) or 1))]
		if selected then
			local nth = 0
			for _, entry in ipairs(effects) do
				if entry.effect.name == selected.effect.name then nth = nth + 1 end
				if entry == selected then break end
			end
			row.mainActiveSkill = tostring(selected.effect.name) .. (nth > 1 and (" #" .. nth) or "")
		end
		gameCompat.compareGroup(group, row)
	end

	return M
end
