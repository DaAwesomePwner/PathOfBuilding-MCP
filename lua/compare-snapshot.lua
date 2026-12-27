-- pob-mcp-server: what compareSnapshot (lua/bridge.lua) reads on top of its
-- usual fields for compare_builds, under the command's `comparison` option:
-- both sides of a comparison are read with it. Saved samples and
-- community_gap_report never ask for it, so their snapshots (and the sample
-- files, see SAMPLE_SNAPSHOT_FORMATS) stay as they are.
--
-- Everything is read from the global `build`, which is the other build while
-- compareBuild reads one; nothing is changed. The `calcs` block both sides also
-- have is lua/calcs-summary.lua's. What only PoE2 has comes from
-- gameCompat.compareItem / compareGroup / calculatedSkills / grantedSkills
-- (lua/poe2/).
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
	-- PoE2 choices included). A mastery's is its `effect`, unless a runegraft
	-- replaces it: then PoB counts the runegraft's lines, not the effect.
	function M.node(node, row)
		if node.type == "ClassStart" or node.type == "AscendClassStart" then return end
		if node.type == "Mastery" then
			local overrides = build.spec.hashOverrides
			if not (overrides and overrides[node.id]) then return end
			row.effect = nil
		end
		local stats = { }
		for _, line in ipairs(node.sd or { }) do
			local text = stripColorCodes(line):gsub("%s*\n%s*", " ")
			if text ~= "" then stats[#stats + 1] = text end
		end
		if #stats > 0 then row.stats = stats end
	end

	-- The { gem, effect } entries of the active skills `mainActiveSkill` counts:
	-- those PoB calculated, else (a group that is off, whose calculated list can
	-- be an old one) those its gems grant.
	local function skillEntries(group, isMain)
		local entries = { }
		if isMain or group.enabled then
			for i, skill in ipairs(gameCompat.calculatedSkills(group) or { }) do
				entries[i] = { gem = skill.activeEffect.srcInstance, effect = skill.activeEffect.grantedEffect }
			end
		end
		return #entries > 0 and entries or gameCompat.grantedSkills(group, activeEffects(group))
	end

	-- The { gem, effect } entry `mainActiveSkill` selects (nil: the group has no
	-- active skill), all entries, and the selected one's index.
	function M.selectedSkill(group, isMain)
		local entries = skillEntries(group, isMain)
		if #entries == 0 then return nil, entries end
		local selected = math.min(#entries, math.max(1, tonumber(group.mainActiveSkill) or 1))
		return entries[selected], entries, selected
	end

	-- `includeInFullDPS`; `activeSkillCount`, the skills to choose from in the
	-- group, and `mainActiveSkill`, the selected one by name (" #2": the second
	-- one of that name).
	function M.group(group, row)
		row.includeInFullDPS = group.includeInFullDPS == true
		local entry, entries, selected = M.selectedSkill(group, row.main == true)
		row.activeSkillCount = #entries
		if entry then
			local name, nth = tostring(entry.effect.name), 0
			for i = 1, selected do
				if tostring(entries[i].effect.name) == name then nth = nth + 1 end
			end
			row.mainActiveSkill = name .. (nth > 1 and (" #" .. nth) or "")
		end
		gameCompat.compareGroup(group, row)
	end

	return M
end
