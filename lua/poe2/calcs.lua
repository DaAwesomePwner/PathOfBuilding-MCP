-- Path of Exile 2 part of the `calcs` block (lua/calcs-summary.lua; loaded by
-- lua/poe2/overlay.lua, never on PoE1). It only reads PoB-PoE2's finished
-- calculation, with the names and configs its CalcOffence uses.
--
-- PoB-PoE2 facts this follows:
--   - Conversion and gain change the base damage of each type before any
--     modifier (`<Type>SummedMinBase` / `MaxBase`), so the modifiers of the
--     final type alone scale it and a plain product exists for every type.
--   - `output.GemLevel` is the sum before the level limit; a skill that a
--     support grants inherits its level (`skillData.inheritsGemLevel`).
--   - The skill flags belong to the selected stat set.
--   - `output.<Type>EffMult` holds the enemy's multiplier of a hit.
--   - An Affinity's bonuses are mods with a MultiplierThreshold tag on
--     `AffinityItem<tag>`, the number of equipped items with a modifier of
--     that tag (CalcSetup counts them; gameCompat.affinityTags reads the same).
--
-- What it replaces: gameCompat.calcs.flags, selection, uncappedLevel,
-- rolledHit, hitMult, luck, mitigation, dotBase, dotInc, auraMult, affinities.
return function(ctx)
	local gameCompat = ctx.gameCompat
	local calcs = gameCompat.calcs
	local ELEMENTAL = calcs.ELEMENTAL

	function calcs.flags(skill)
		local statSet = skill.activeEffect.statSet
		return statSet and statSet.skillFlags or skill.skillFlags or { }
	end

	function calcs.selection(env, skill, row)
		local statSet = skill.activeEffect.statSet
		if statSet then
			local set = statSet.statSet
			row.statSet = { index = statSet.index, label = set and set.label }
		end
		row.weaponSet = env.weaponSet
	end

	function calcs.uncappedLevel(output, sum) return output.GemLevel or sum("GemLevel") end

	local function typeBase(out, damageType) return (out[damageType .. "MinBase"] or 0) + (out[damageType .. "MaxBase"] or 0) end
	-- What damage is gained from (PoB's calcGainedDamage): what conversion left
	-- of the type and what was converted into it.
	local function convertedBase(skill, out, damageType)
		local base = typeBase(out, damageType) * skill.conversionTable[damageType].mult
		for _, other in ipairs(calcs.TYPES) do
			base = base + typeBase(out, other) * (skill.conversionTable[other][damageType] or 0)
		end
		return base
	end

	function calcs.rolledHit(hit, damageType)
		local mods, cfg, out, skill = hit.skill.skillModList, hit.cfg, hit.output, hit.skill
		if skill.skillData.unscalableDamage then
			local min, max = skill.skillData[damageType .. "Min"] or 0, skill.skillData[damageType .. "Max"] or 0
			return min, max, { base = (min + max) / 2, incPct = 0, moreMult = 1, unscalable = true }
		end
		local baseMin, baseMax = out[damageType .. "SummedMinBase"] or 0, out[damageType .. "SummedMaxBase"] or 0
		local names = calcs.damageNames({ [damageType] = true })
		local row = { base = (baseMin + baseMax) / 2, incPct = mods:Sum("INC", cfg, unpack(names)), moreMult = mods:More(cfg, unpack(names)) }
		local from = { }
		for _, other in ipairs(calcs.TYPES) do
			-- PoB's gains include those of a type from itself.
			if other ~= damageType and (skill.conversionTable[other][damageType] or 0) > 0 and typeBase(out, other) > 0
				or (skill.gainTable[other][damageType] or 0) > 0 and convertedBase(skill, out, other) > 0 then
				from[#from + 1] = other
			end
		end
		if #from > 0 then row.convertedFrom = from end
		local mult = (1 + row.incPct / 100) * row.moreMult
		local min = baseMin * mult * mods:More(cfg, "Min" .. damageType .. "Damage")
		local max = baseMax * mult * mods:More(cfg, "Max" .. damageType .. "Damage")
		return min, max, row
	end

	function calcs.hitMult(hit)
		local out, global = hit.output, hit.global
		local warcry = hit.skill.skillModList:Flag(nil, "Condition:WarcryMaxHit") and global.MaxOffensiveWarcryEffect or global.OffensiveWarcryEffect
		return (out.ScaledDamageEffect or 1) * (out.FistOfWarDamageEffect or 1) * (out.AncestralCallDamageEffect or 1)
			* (out.AncestralEmpowermentDamageEffect or 1) * (out.AncestralEmpowermentCombinedDamageEffect or 1) * (warcry or 1)
	end

	function calcs.luck(hit, damageType)
		local mods, cfg = hit.skill.skillModList, hit.skill.skillCfg
		local chance
		if mods:Flag(cfg, "LuckyHits") or damageType == "Lightning" and mods:Flag(cfg, "LightningNoCritLucky")
			or ELEMENTAL[damageType] and mods:Flag(cfg, "ElementalLuckHits") then
			chance = 1
		else
			chance = math.min(mods:Sum("BASE", cfg, damageType .. "LuckyHitsChance", "LuckyHitsChance"), 100) / 100
		end
		return 0.5 * (1 - chance) + 2 / 3 * chance
	end

	function calcs.mitigation(hit, damageType, average)
		local mods, env, cfg = hit.skill.skillModList, hit.env, hit.cfg
		local enemyDB, elemental = env.enemyDB, ELEMENTAL[damageType]
		local function usable(resistType)
			return not mods:Flag(cfg, "Ignore" .. resistType .. "Resistance", ELEMENTAL[resistType] and "IgnoreElementalResistances" or nil)
				and not enemyDB:Flag(nil, "SelfIgnore" .. resistType .. "Resistance")
		end
		local inc, more = calcs.hitTaken(hit, damageType)
		local row = { takenIncPct = inc, takenMoreMult = more, penetration = 0, resist = 0 }
		local minPen = 0
		if damageType == "Physical" then
			local lowest = env.modDB:GetCondition("CanArmourBreakBelowZero", cfg, nil) and -enemyDB:Sum("BASE", { source = "Config" }, "Armour") or 0
			local armour = enemyDB:Override(nil, "Armour") or math.max(calcLib.val(enemyDB, "Armour"), lowest)
			local ignored = mods:Flag(cfg, "IgnoreEnemyArmour") and armour or calcLib.val(enemyDB, "IgnoreArmour")
			if ignored and armour > 0 then armour = math.max(armour - ignored, 0) end
			local reduction = build.calcsTab.calcs.armourReductionF(armour, average * mods:More(cfg, "CalcArmourAsThoughDealing"))
			reduction = reduction * (1 - math.min(mods:Sum("BASE", cfg, "ChanceToIgnoreEnemyArmour") / 100, 1))
			local ignore = calcs.ignoreReduction(hit)
			if not mods:Flag(cfg, "IgnoreEnemyPhysicalDamageReduction") and ignore < 100 then
				local resist = math.min(math.max(-data.misc.NegArmourDmgBonusCap, enemyDB:Sum("BASE", nil, "PhysicalDamageReduction")
					+ mods:Sum("BASE", cfg, "EnemyPhysicalDamageReduction") + reduction), data.misc.EnemyPhysicalDamageReductionCap)
				if resist > 0 then resist = resist * (1 - (mods:Sum("BASE", nil, "PartialIgnoreEnemyPhysicalDamageReduction") + ignore) / 100) end
				row.resist = resist
			end
		else
			local used
			row.resist, used = calcs.resistUsed(hit, damageType, cfg, usable)
			row.penetration = calcs.penetration(hit, used)
			if ELEMENTAL[used] then minPen = mods:Sum("BASE", cfg, used .. "PenetrationMinimum", "ElementalPenetrationMinimum") end
		end
		local cannotIgnore = elemental and mods:Flag(cfg, "CannotElePenIgnore")
		local ignoresPositive = elemental and env.modDB:Flag(cfg, "IgnoreNonNegativeEleRes")
		local pen = row.penetration
		local function afterPenetration(resist)
			if cannotIgnore then return resist end
			if ignoresPositive and resist >= 0 then return 0 end
			return resist > minPen and math.max(resist - pen, minPen) or resist
		end
		if cannotIgnore then row.penetration = 0 end
		row.effectiveResist = 0
		if cannotIgnore or usable(damageType) then
			local invert = elemental and math.max(math.min(mods:Sum("CHANCE", cfg, "HitsInvertEleResChance"), 1), 0) or 0
			row.effectiveResist = afterPenetration(row.resist)
			if invert > 0 then row.effectiveResist = row.effectiveResist * (1 - invert) + afterPenetration(-row.resist) * invert end
		end
		row.effMult = (1 + inc / 100) * more * (1 - row.effectiveResist / 100)
		return row
	end

	-- Extra damage while the enemy has Decay counts for the part of the time it has.
	function calcs.dotBase(output, skillData, damageType)
		return (skillData[damageType .. "Dot"] or 0) + (skillData[damageType .. "DotIfDecay"] or 0) * (output.DecayBonusUptime or 0)
	end
	function calcs.dotInc(skill, names, inc)
		if not skill.skillModList:Flag(nil, "dotIsHeraldOfAsh") then return inc end
		return inc - skill.skillModList:Sum("INC", skill.skillCfg, unpack(names))
	end
	function calcs.auraMult(skill, cfg)
		local types = skill.skillTypes
		if not types[SkillType.Aura] or types[SkillType.RemoteMined] then return 1 end
		return calcLib.mod(skill.skillModList, cfg, "AuraEffect") * calcLib.mod(skill.skillModList, skill.skillCfg, "Magnitude")
	end

	-- ------------------------------------------------------------------
	-- Affinities
	-- ------------------------------------------------------------------

	-- The slot an item PoB lists is in: PoB lists the weapons it uses under the
	-- names of the first weapon set's slots.
	local function equippedSlotName(env, slotName)
		if rawget(_G, "weaponSetSlotName") then return weaponSetSlotName(slotName, env.weaponSet or 1) end
		return (slotName:gsub("^Weapon %d", env.weaponSet == 2 and "%0 Swap" or "%0"))
	end
	-- The slots of the equipped items PoB counts for `tag`; nil when they are
	-- not as many as it counted.
	local function affinitySlots(env, tag, count)
		local slots = { }
		for slotName, item in pairs(env.player.itemList or { }) do
			for _, itemTag in ipairs(gameCompat.affinityTags(item)) do
				if itemTag == tag then slots[#slots + 1] = equippedSlotName(env, slotName) end
			end
		end
		table.sort(slots)
		return #slots == count and slots or nil
	end

	-- One row per Affinity mod on the equipment: PoB's name, type and value of
	-- the bonus, the item it is on, and how many items it needs and has.
	function calcs.affinities(env)
		local rows, slotsOf = { }, { }
		for name, list in pairs(env.itemModDB and env.itemModDB.mods or { }) do
			for _, mod in ipairs(list) do
				for _, condition in ipairs(mod) do
					local tag = condition.type == "MultiplierThreshold" and type(condition.var) == "string" and condition.var:match("^AffinityItem(.+)$")
					if tag then
						local count = env.modDB:GetMultiplier(condition.var)
						if slotsOf[tag] == nil then slotsOf[tag] = affinitySlots(env, tag, count) or false end
						local plain = type(mod.value) == "number" or type(mod.value) == "boolean"
						rows[#rows + 1] = {
							tag = tag,
							count = count,
							threshold = condition.threshold,
							active = count >= condition.threshold,
							slots = slotsOf[tag] or nil,
							mod = name,
							modType = mod.type,
							value = plain and mod.value or nil,
							item = type(mod.source) == "string" and mod.source:match("^Item:%-?%d+:(.+)$") or nil,
						}
					end
				end
			end
		end
		if #rows == 0 then return nil end
		local function key(row)
			return string.format("%s\0%s\0%04d\0%s\0%s\0%s", row.tag, row.item or "", row.threshold, row.mod, row.modType, tostring(row.value))
		end
		table.sort(rows, function(a, b) return key(a) < key(b) end)
		return rows
	end
end
