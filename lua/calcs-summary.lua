-- pob-mcp-server: the `calcs` block of get_skill_breakdown and compare_builds:
-- what Path of Building's calculation of the main skill used, as plain numbers.
--
-- `summary()` reads the finished calculation behind the reported stats
-- (`calcsTab.mainEnv` of the global `build`, which is the other build while
-- compareBuild reads one) and changes nothing: no recalculation, no new mod.
-- `calcsEnv` is never read: it follows the Calcs tab's own selections.
--
-- PoB keeps a hit's base damage and result per type but not the factors
-- between them; those are read again from the mod lists with the names and
-- configs PoB's CalcOffence uses, multiplied, and compared with PoB's result.
-- Factors that do not reproduce it (PoB changes some conditions after the hit
-- calculation) are left out, and the entry says so. PoB's breakdown lines are
-- display text and never read. (Reading a mod with a `divVar` tag lets PoB's
-- EvalMod store `tag.div` on it, which PoB sets again before every use, so no
-- number changes.)
--
-- `gameCompat.calcs` holds what differs per game. The functions here are PoB
-- 1's (its CalcOffence); lua/poe2/calcs.lua replaces them for PoB-PoE2:
--   flags(skill), selection(env, skill, row), uncappedLevel(output, sum),
--   rolledHit(hit, type), hitMult(hit), luck(hit, type),
--   mitigation(hit, type, average), dotBase(output, skillData, type),
--   dotInc(skill, names, inc), auraMult(skill, cfg), affinities(env),
--   hitExtra(env, skill, flags, channel).
-- gameCompat.projectileDpsInfo is PoE2's too.
-- `hit` is one damage pass: { env, skill, flags, cfg, output (the pass's, a
-- hand's for attacks), global (the player's output) }.
return function(ctx)
	local gameCompat = ctx.gameCompat
	local M = { }
	local calcs = { }
	gameCompat.calcs = calcs

	local TYPES = { "Physical", "Lightning", "Cold", "Fire", "Chaos" }
	local ELEMENTAL = { Lightning = true, Cold = true, Fire = true }
	local MAX_NAMES = 30
	-- How far the product of the factors may be from PoB's result.
	local TOLERANCE = 0.005
	local CONVERTED = "no single product: damage converted or gained from other types also has the modifiers of every type it came through"
	local UNEXPLAINED = "factors left out: read after the calculation, they do not multiply to Path of Building's result"

	calcs.TYPES, calcs.ELEMENTAL = TYPES, ELEMENTAL
	local band = rawget(_G, "AND64") or bit.band

	-- ------------------------------------------------------------------
	-- Helpers
	-- ------------------------------------------------------------------

	-- A finite number to six significant digits (one decimal from 1000 on), else nil.
	local function num(v)
		if type(v) ~= "number" or v ~= v or v == math.huge or v == -math.huge then return nil end
		if math.abs(v) >= 1000 then return math.floor(v * 10 + 0.5) / 10 end
		return tonumber(string.format("%.6g", v))
	end
	-- A factor, left out when it is 1.
	local function factor(v)
		v = num(v)
		return v ~= 1 and v or nil
	end
	calcs.num, calcs.factor = num, factor
	local function near(a, b) return math.abs(a - b) <= TOLERANCE * math.abs(b) end
	local function positive(v) return type(v) == "number" and v > 0 end
	local function roundInt(v) return math.floor(v + 0.5) end

	-- The names PoB scales damage of the types in `set` with.
	function calcs.damageNames(set)
		local names, elemental = { "Damage" }, false
		for _, damageType in ipairs(TYPES) do
			if set[damageType] then
				names[#names + 1] = damageType .. "Damage"
				elemental = elemental or ELEMENTAL[damageType] == true
			end
		end
		if elemental then names[#names + 1] = "ElementalDamage" end
		return names
	end

	-- PoB's calcResistForType.
	function calcs.enemyResist(env, damageType, cfg)
		local enemyDB, misc = env.enemyDB, data.misc
		local name, elemental = damageType .. "Resist", ELEMENTAL[damageType] and "ElementalResist" or nil
		local resist = enemyDB:Override(cfg, name)
		if not resist then
			if env.modDB:Flag(nil, "Enemy" .. name .. "EqualToYours") then
				resist = env.player.output[name]
			elseif env.partyMembers and env.partyMembers.modDB:Flag(nil, "Enemy" .. name .. "EqualToYours") then
				resist = env.partyMembers.output[name]
			else
				resist = enemyDB:Sum("BASE", cfg, name, elemental) * math.max(calcLib.mod(enemyDB, cfg, name, elemental), 0)
			end
		end
		return math.max(math.min(resist or 0, calcs.enemyMaxResist(env, damageType)), misc.ResistFloor)
	end
	function calcs.enemyMaxResist(env, damageType)
		local misc = data.misc
		if env.enemyDB:Flag(nil, "DoNotChangeMaxResFromConfig") then return misc.EnemyMaxResist end
		return math.min(math.max(env.configInput["enemy" .. damageType .. "Resist"] or misc.EnemyMaxResist, misc.EnemyMaxResist), misc.MaxResistCap)
	end

	-- "Increased damage taken" of a hit: the type's and the delivery's.
	function calcs.hitTaken(hit, damageType)
		local enemyDB, cfg, flags = hit.env.enemyDB, hit.cfg, hit.flags
		local inc = enemyDB:Sum("INC", cfg, "DamageTaken", damageType .. "DamageTaken")
		if ELEMENTAL[damageType] then inc = inc + enemyDB:Sum("INC", cfg, "ElementalDamageTaken") end
		if flags.projectile then inc = inc + enemyDB:Sum("INC", nil, "ProjectileDamageTaken") end
		if flags.projectile and flags.attack then inc = inc + enemyDB:Sum("INC", nil, "ProjectileAttackDamageTaken") end
		if flags.trap or flags.mine then inc = inc + enemyDB:Sum("INC", nil, "TrapMineDamageTaken") end
		return inc, enemyDB:More(cfg, "DamageTaken", damageType .. "DamageTaken")
	end

	-- The chance (0-100) that a hit ignores physical damage reduction, as the
	-- config's mode for it counts it.
	function calcs.ignoreReduction(hit)
		local chance = math.min(hit.skill.skillModList:Sum("BASE", hit.cfg, "ChanceToIgnoreEnemyPhysicalDamageReduction"), 100)
		if chance > 0 and chance < 100 then
			local mode = hit.env.configInput.ChanceToIgnoreEnemyPhysicalDamageReductionMode
			if mode == "MAX" then return 100 elseif mode == "MIN" then return 0 end
		end
		return chance
	end

	-- The type whose resistance the enemy defends `damageType` with, and that
	-- resistance: PoB's "uses the lowest / highest resistance" rules.
	-- `usable(type)`: the hit does not ignore that type's resistance.
	function calcs.resistUsed(hit, damageType, cfg, usable)
		local mods, env = hit.skill.skillModList, hit.env
		local resist, used = calcs.enemyResist(env, damageType, cfg), damageType
		local highest = mods:Flag(hit.cfg, "ChaosDamageUsesHighestResistance")
		if damageType == "Chaos" and (highest or mods:Flag(hit.cfg, "ChaosDamageUsesLowestResistance"))
			or ELEMENTAL[damageType] and mods:Flag(hit.cfg, "ElementalDamageUsesLowestResistance") then
			for _, other in ipairs(TYPES) do
				if ELEMENTAL[other] and other ~= damageType and usable(other) then
					local otherResist = calcs.enemyResist(env, other, cfg)
					if highest and resist < otherResist or not highest and resist > otherResist then resist, used = otherResist, other end
				end
			end
		end
		return resist, used
	end

	function calcs.penetration(hit, usedType)
		return hit.skill.skillModList:Sum("BASE", hit.cfg, usedType .. "Penetration", ELEMENTAL[usedType] and "ElementalPenetration" or nil)
	end

	-- ------------------------------------------------------------------
	-- Path of Exile 1
	-- ------------------------------------------------------------------

	function calcs.flags(skill) return skill.skillFlags or { } end
	-- Fields `calcs.skill` adds (PoE2: stat set and weapon set).
	function calcs.selection(_env, _skill, _row) end
	-- PoE2's Affinities; nil on PoE1.
	function calcs.affinities(_env) return nil end
	-- Fields the hit channel adds (PoE2: DPS multipliers and projectiles).
	function calcs.hitExtra(_env, _skill, _flags, _channel) end
	-- How the main skill's DPS counts its projectiles (get_skill_breakdown,
	-- compare_items, evaluate_changes); nil on PoE1 and where it does not apply.
	function gameCompat.projectileDpsInfo(_env) return nil end

	function calcs.uncappedLevel(_output, sum)
		return sum("GemLevel") + sum("GemItemLevel") + sum("GemGlobalLevel") + sum("GemSupportLevel")
	end

	-- PoB's calcDamage: converted and gained damage keeps the modifiers of each
	-- type on its way, so it is added after the type's own damage was scaled.
	local function scaled(hit, damageType, through, top)
		local mods, cfg, out = hit.skill.skillModList, hit.cfg, hit.output
		local set = { [damageType] = true }
		for name in pairs(through) do set[name] = true end
		local conversion = cfg.conversionTable or hit.skill.conversionTable
		local addMin, addMax, from = 0, 0, { }
		for _, other in ipairs(TYPES) do
			if other == damageType then break end
			local mult = conversion[other][damageType] or 0
			if mult > 0 then
				local min, max = scaled(hit, other, set)
				if min ~= 0 or max ~= 0 then from[#from + 1] = other end
				addMin, addMax = addMin + min * mult, addMax + max * mult
			end
		end
		local baseMin, baseMax = out[damageType .. "MinBase"] or 0, out[damageType .. "MaxBase"] or 0
		local min, max, row = addMin, addMax, { base = (baseMin + baseMax) / 2 }
		if baseMin ~= 0 or baseMax ~= 0 then
			local names = calcs.damageNames(set)
			row.incPct = mods:Sum("INC", cfg, unpack(names))
			row.moreMult = mods:More(cfg, unpack(names))
			local mult = (1 + row.incPct / 100) * row.moreMult
			local function limit(own, add, which)
				local name = which .. damageType .. "Damage"
				return (own * mult * mods:More(cfg, which .. "Damage") + add) * mods:More(cfg, name) * (1 + mods:Sum("INC", cfg, name) / 100)
			end
			min, max = limit(baseMin, addMin, "Min"), limit(baseMax, addMax, "Max")
		end
		if not top then return min, max end
		if #from > 0 then row.convertedFrom, row.note = from, CONVERTED end
		row.conversionMult = conversion[damageType].mult
		return min, max, row
	end

	-- The non-critical damage range of a type before the enemy, not yet rounded
	-- (PoB rounds both ends unless `unscalable`), and the entry's `base`,
	-- `incPct`, `moreMult` and, where they apply, `conversionMult` (the part not
	-- converted away), `convertedFrom` and `note`.
	function calcs.rolledHit(hit, damageType) return scaled(hit, damageType, { }, true) end

	-- PoB's multipliers of every hit: double and triple damage, warcries, ....
	function calcs.hitMult(hit)
		local out, global = hit.output, hit.global
		local warcry = hit.skill.skillModList:Flag(nil, "Condition:WarcryMaxHit") and global.MaxOffensiveWarcryEffect or global.OffensiveWarcryEffect
		return (out.ScaledDamageEffect or 1) * (out.RuthlessBlowHitEffect or 1) * (out.FistOfWarDamageEffect or 1) * (warcry or 1)
	end

	-- The weight of the maximum in the average roll: 0.5 without luck.
	function calcs.luck(hit, damageType)
		local mods, cfg, modDB = hit.skill.skillModList, hit.skill.skillCfg, hit.env.modDB
		local chance
		if mods:Flag(cfg, "LuckyHits") or damageType == "Lightning" and (mods:Flag(cfg, "LightningNoCritLucky") or modDB:Flag(nil, "LightningLuckHits"))
			or damageType ~= "Physical" and modDB:Flag(nil, damageType .. "LuckyHits") or ELEMENTAL[damageType] and mods:Flag(cfg, "ElementalLuckHits") then
			chance = 1
		else
			chance = math.min(mods:Sum("BASE", cfg, "LuckyHitsChance"), 100) / 100
		end
		if mods:Flag(cfg, "UnluckyHits") then chance = chance - 1 end
		local rolls = 3
		if mods:Flag(cfg, "ExtremeLuck") then rolls = 4 end
		if mods:Flag(cfg, "Unexciting") then rolls = 2 end
		local extreme = (chance >= 0 and rolls - 1 or 1) / rolls
		return 0.5 * (1 - math.abs(chance)) + extreme * math.abs(chance)
	end

	-- What the enemy does to a hit of `average` damage: `resist` (physical: its
	-- damage reduction), `penetration`, `effectiveResist` (after penetration,
	-- ignoring and inversion), `takenIncPct`, `takenMoreMult`, `effMult`.
	function calcs.mitigation(hit, damageType, average)
		local mods, env, cfg = hit.skill.skillModList, hit.env, hit.cfg
		local enemyDB, elemental = env.enemyDB, ELEMENTAL[damageType]
		local function useChance(resistType)
			local all = ELEMENTAL[resistType] and "IgnoreElementalResistances" or nil
			if mods:Flag(cfg, "Ignore" .. resistType .. "Resistance", all) or enemyDB:Flag(nil, "SelfIgnore" .. resistType .. "Resistance") then return 0 end
			local ignore = mods:Sum("BASE", cfg, "ChanceToIgnore" .. resistType .. "Resistance", all and "ChanceToIgnoreElementalResistances" or nil)
			return 1 - math.min(math.max(ignore, 0), 100) / 100
		end
		local inc, more = calcs.hitTaken(hit, damageType)
		local row = { takenIncPct = inc, takenMoreMult = more, penetration = 0, resist = 0 }
		local invert, inverted = 0, 0
		if damageType == "Physical" then
			local armour = math.max(calcLib.val(enemyDB, "Armour"), 0)
			local reduction = build.calcsTab.calcs.armourReductionF(armour, average * mods:More(cfg, "CalcArmourAsThoughDealing"))
			local ignore = calcs.ignoreReduction(hit)
			if not mods:Flag(cfg, "IgnoreEnemyPhysicalDamageReduction") and ignore < 100 then
				local resist = math.min(math.max(0, enemyDB:Sum("BASE", nil, "PhysicalDamageReduction") + mods:Sum("BASE", cfg, "EnemyPhysicalDamageReduction") + reduction),
					data.misc.EnemyPhysicalDamageReductionCap)
				row.resist = resist * (1 - (mods:Sum("BASE", nil, "PartialIgnoreEnemyPhysicalDamageReduction") + ignore) / 100)
			end
		else
			-- PoB 1 reads the enemy's resistances without the hit's config here.
			local used
			row.resist, used = calcs.resistUsed(hit, damageType, nil, function(other) return useChance(other) > 0 end)
			row.penetration = calcs.penetration(hit, used)
			invert = elemental and mods:Sum("CHANCE", cfg, "HitsInvertEleResChance", "HitsInvert" .. damageType .. "ResChance")
				or damageType == "Chaos" and mods:Sum("CHANCE", cfg, "HitsInvertChaosResChance") or 0
			invert = math.max(math.min(invert, 1), 0)
			inverted = math.min(-row.resist, calcs.enemyMaxResist(env, used))
		end
		local use = useChance(damageType)
		if elemental and mods:Flag(cfg, "CannotElePenIgnore") then row.penetration, use = 0, 1 end
		local pen = row.penetration
		row.effectiveResist = use > 0 and ((row.resist - pen) * (1 - invert) + (inverted - pen) * invert) * use or 0
		row.effMult = (1 + inc / 100) * more * (1 - row.effectiveResist / 100)
		return row
	end

	function calcs.dotBase(_output, skillData, damageType) return skillData[damageType .. "Dot"] or 0 end
	-- `inc` without what Herald of Ash's burning does not scale with.
	function calcs.dotInc(skill, names, inc)
		if not skill.skillModList:Flag(nil, "dotIsHeraldOfAsh") then return inc end
		return math.max(inc - skill.skillModList:Sum("INC", skill.skillCfg, unpack(names)), 0)
	end
	function calcs.auraMult(skill, cfg)
		local types = skill.skillTypes
		if not types[SkillType.Aura] or types[SkillType.RemoteMined] or types[SkillType.Banner] then return 1 end
		return calcLib.mod(skill.skillModList, cfg, "AuraEffect")
	end

	-- ------------------------------------------------------------------
	-- The channels
	-- ------------------------------------------------------------------

	-- The enemy's side of an entry, as `calcs.enemy` lists it.
	local function enemyRow(row)
		return {
			resist = num(row.resist),
			penetration = row.penetration ~= 0 and num(row.penetration) or nil,
			effectiveResist = row.effectiveResist and row.effectiveResist ~= row.resist and num(row.effectiveResist) or nil,
			takenIncPct = num(row.takenIncPct),
			takenMoreMult = factor(row.takenMoreMult),
			effMult = num(row.effMult),
		}
	end

	-- One type's average non-critical hit, or nil when the pass deals none.
	local function hitEntry(hit, damageType)
		local result = hit.output[damageType .. "HitAverage"]
		if not positive(result) then return nil end
		local entry = { result = num(result), effMult = num(hit.output[damageType .. "EffMult"]) }
		local min, max, row = calcs.rolledHit(hit, damageType)
		local weight = calcs.luck(hit, damageType)
		local exact, hitMult = min * (1 - weight) + max * weight, row.unscalable and 1 or calcs.hitMult(hit)
		local rolled = row.unscalable and exact or roundInt(min) * (1 - weight) + roundInt(max) * weight
		local before = rolled * hitMult * (row.conversionMult or 1)
		local enemy = hit.env.mode_effective and calcs.mitigation(hit, damageType, before) or { effMult = 1 }
		if not near(before * enemy.effMult, result) or entry.effMult and not near(enemy.effMult, entry.effMult) then
			entry.note = UNEXPLAINED
			return entry, entry.effMult and { effMult = entry.effMult } or nil
		end
		entry.effMult = num(enemy.effMult)
		entry.convertedFrom, entry.note = row.convertedFrom, row.note
		if not row.note then
			entry.base = num(row.base)
			entry.incPct, entry.moreMult = num(row.incPct), num(row.moreMult)
			entry.conversionMult, entry.hitMult = factor(row.conversionMult), factor(hitMult)
			-- Lucky rolls and modifiers of only the minimum or maximum; then
			-- PoB's rounding of both to whole numbers.
			entry.rollMult = factor(exact / (row.base * (1 + row.incPct / 100) * row.moreMult))
			if math.abs(rolled / exact - 1) >= 0.0005 then entry.roundingMult = num(rolled / exact) end
		end
		return entry, hit.env.mode_effective and enemyRow(enemy) or nil
	end

	-- Copies of a hit's config for reading: PoB leaves its critical condition
	-- as whichever pass ran last.
	local function nonCritical(cfg)
		local copy = { }
		for k, v in pairs(cfg) do copy[k] = v end
		copy.skillCond = setmetatable({ CriticalStrike = false }, { __index = cfg.skillCond })
		return copy
	end

	-- The entries of one pass by type, and the enemy's rows for them.
	local function hitTypes(hit)
		local types, rows
		for _, damageType in ipairs(TYPES) do
			local entry, row = hitEntry(hit, damageType)
			if entry then
				types, rows = types or { }, rows or { }
				types[damageType], rows[damageType] = entry, row
			end
		end
		return types, rows
	end

	-- Sets `enemy.hit` to the rows of `types`, `enemy.offHandHit` to those of
	-- `offHandTypes`: the enemy's armour counts against each hand's own hit.
	local function hitChannel(env, skill, flags, enemy)
		if flags.fakeHit then return nil end -- counts for its ailments only
		local out = env.player.output
		local function pass(output, cfg)
			if type(output) ~= "table" or not cfg then return nil end
			return hitTypes({ env = env, skill = skill, flags = flags, cfg = nonCritical(cfg), output = output, global = out })
		end
		local channel = { }
		if type(out.MainHand) == "table" or type(out.OffHand) == "table" then
			local main, mainRows = pass(out.MainHand, skill.weapon1Cfg)
			local off, offRows = pass(out.OffHand, skill.weapon2Cfg)
			channel.types, enemy.hit = main or off, main and mainRows or offRows
			if main then channel.offHandTypes, enemy.offHandHit = off, offRows end
		else
			channel.types, enemy.hit = pass(out, skill.skillCfg)
		end
		if not channel.types then return nil end
		for _, key in ipairs({ "hit", "offHandHit" }) do
			if enemy[key] and not next(enemy[key]) then enemy[key] = nil end
		end
		channel.speed = num(out.HitSpeed or out.Speed)
		channel.critChance = num(out.CritChance)
		channel.critMultiplier = positive(out.CritChance) and num(out.CritMultiplier) or nil
		channel.hitChance = (flags.attack or out.HitChance ~= 100) and num(out.HitChance) or nil
		channel.averageDamage = num(out.AverageDamage)
		channel.dps = num(out.TotalDPS)
		calcs.hitExtra(env, skill, flags, channel)
		return channel
	end

	local function dotEntry(env, skill, damageType)
		local out, mods = env.player.output, skill.skillModList
		local result = out[damageType .. "Dot"]
		if not positive(result) then return nil end
		local entry = { result = num(result), effMult = num(out[damageType .. "DotEffMult"]) }
		local cfg = skill["dot" .. damageType .. "Cfg"]
		if not cfg then
			entry.note = UNEXPLAINED
			return entry
		end
		local names = { "Damage", damageType .. "Damage", ELEMENTAL[damageType] and "ElementalDamage" or nil }
		local base = calcs.dotBase(out, skill.skillData, damageType)
		local inc = calcs.dotInc(skill, names, mods:Sum("INC", cfg, unpack(names)))
		local more = mods:More(cfg, unpack(names))
		local multi = mods:Override(cfg, "DotMultiplier") or mods:Sum("BASE", cfg, "DotMultiplier") + mods:Sum("BASE", cfg, damageType .. "DotMultiplier")
		local aura = calcs.auraMult(skill, cfg)
		local enemy
		if env.mode_effective then
			-- PoB: what makes a damage over time count as a spell's does not
			-- apply to the damage the enemy takes.
			local takenCfg = { }
			for k, v in pairs(skill.dotCfg) do takenCfg[k] = v end
			if skill.skillData.dotIsSpell and band(takenCfg.flags, ModFlag.Spell) ~= 0 then takenCfg.flags = takenCfg.flags - ModFlag.Spell end
			local taken = { "DamageTaken", "DamageTakenOverTime", damageType .. "DamageTaken", damageType .. "DamageTakenOverTime", ELEMENTAL[damageType] and "ElementalDamageTaken" or nil }
			enemy = { takenIncPct = env.enemyDB:Sum("INC", takenCfg, unpack(taken)), takenMoreMult = env.enemyDB:More(takenCfg, unpack(taken)), penetration = 0 }
			if damageType == "Physical" then
				enemy.resist = math.max(0, math.min(env.enemyDB:Sum("BASE", nil, "PhysicalDamageReduction"), data.misc.EnemyPhysicalDamageReductionCap))
			else
				enemy.resist = calcs.enemyResist(env, damageType, cfg)
			end
			enemy.effMult = (1 - enemy.resist / 100) * (1 + enemy.takenIncPct / 100) * enemy.takenMoreMult
			if not near(enemy.effMult, out[damageType .. "DotEffMult"] or 1) then enemy = { effMult = out[damageType .. "DotEffMult"] or 1 } end
		end
		local effMult = enemy and enemy.effMult or 1
		if near(base * (1 + inc / 100) * more * (1 + multi / 100) * aura * effMult, result) then
			entry.base, entry.incPct, entry.moreMult = num(base), num(inc), num(more)
			entry.dotMulti, entry.auraMult, entry.effMult = num(1 + multi / 100), factor(aura), num(effMult)
		else
			entry.note = UNEXPLAINED
		end
		return entry, enemy and enemyRow(enemy)
	end

	local function dotChannel(env, skill, enemy)
		local types
		for _, damageType in ipairs(TYPES) do
			local entry, row = dotEntry(env, skill, damageType)
			if entry then
				types = types or { }
				types[damageType], enemy[damageType] = entry, row
			end
		end
		if not types then return nil end
		local out = env.player.output
		-- One instance's damage per second; `dps` is that of all PoB counts.
		return { types = types, instanceDps = num(out.TotalDotInstance), dps = num(out.TotalDotCalcSection or out.TotalDot) }
	end

	local function ailmentChannel(out)
		local channel
		for _, name in ipairs({ "Bleed", "Poison", "Ignite" }) do
			local dps = out["Total" .. name .. "DPS"] or out[name .. "DPS"]
			if positive(dps) then
				channel = channel or { }
				channel[name] = { dps = num(dps), effMult = num(out[name .. "EffMult"]) }
			end
		end
		return channel
	end

	-- ------------------------------------------------------------------
	-- The block
	-- ------------------------------------------------------------------

	local function levelRow(env, skill)
		local effect = skill.activeEffect
		if type(effect.level) ~= "number" then return nil end
		local maxLevel
		for level in pairs(effect.grantedEffect.levels or { }) do
			if type(level) == "number" and level > (maxLevel or 0) then maxLevel = level end
		end
		local row = { effectiveLevel = effect.level, maxLevel = maxLevel, atLevelCap = maxLevel ~= nil and effect.level >= maxLevel }
		local mods = skill.skillModList
		local function sum(name) return mods:Sum("BASE", skill.skillCfg, name) end
		-- PoB adds the level mods to a skill it calculates only.
		if mods and sum("GemLevel") > 0 then
			row.baseLevel = sum("GemLevel")
			row.uncappedLevel = calcs.uncappedLevel(env.player.output, sum)
			if maxLevel and row.uncappedLevel > maxLevel then row.excessLevels = row.uncappedLevel - maxLevel end
		end
		return row
	end

	-- The names in `list` sorted, at most MAX_NAMES; `more` counts the rest.
	local function names(list)
		table.sort(list)
		local out = { }
		for i = 1, math.min(#list, MAX_NAMES) do out[i] = list[i] end
		return { names = out, more = #list > MAX_NAMES and #list - MAX_NAMES or nil }
	end
	local function keys(t)
		local out = { }
		for name in pairs(t or { }) do out[#out + 1] = tostring(name) end
		return out
	end

	function M.summary()
		local env = build.calcsTab and build.calcsTab.mainEnv
		local skill = env and env.player and env.player.mainSkill
		if not (skill and skill.activeEffect) then return { note = "Path of Building calculated no skill" } end
		local effect, flags, notes = skill.activeEffect, calcs.flags(skill), { }
		local result = {
			skill = { id = effect.grantedEffect.id, name = effect.grantedEffect.name, part = skill.skillPartName },
			level = levelRow(env, skill),
		}
		local index = build.mainSocketGroup or 1
		local group = build.skillsTab.socketGroupList[index]
		if group and skill.socketGroup == group then
			result.skill.group = index
			for i, listed in ipairs(gameCompat.calculatedSkills(group) or { }) do
				if listed == skill then result.skill.activeSkill = i end
			end
			result.skill.activeSkill = result.skill.activeSkill or group.mainActiveSkill
		else
			notes[#notes + 1] = "the main socket group has no enabled active skill, so Path of Building calculates its default attack"
		end
		calcs.selection(env, skill, result.skill)

		local enemy = { curses = { } }
		if flags.disable then
			notes[#notes + 1] = "Path of Building does not calculate this skill: " .. tostring(skill.disableReason or "it is disabled")
		else
			local dotEnemy = { }
			local damage = {
				hit = hitChannel(env, skill, flags, enemy),
				dot = dotChannel(env, skill, dotEnemy),
				ailments = ailmentChannel(env.player.output),
			}
			if next(damage) then result.damage = damage end
			if next(dotEnemy) then enemy.dot = dotEnemy end
			if skill.minion or env.minion then
				notes[#notes + 1] = "the skill's minion deals its damage, which `damage` does not cover"
			elseif not result.damage then
				notes[#notes + 1] = "the skill deals no damage of its own in Path of Building"
			end
		end
		-- The curses and marks that apply; one only switched on in the config
		-- is not among PoB's curse slots.
		for i, curse in ipairs(env.curseSlots or { }) do enemy.curses[i] = tostring(curse.name) end
		table.sort(enemy.curses)
		result.enemy = enemy
		result.buffs, result.debuffs = names(keys(env.buffs)), names(keys(env.debuffs))
		result.affinities = calcs.affinities(env)
		if #notes > 0 then result.note = table.concat(notes, "; ") end
		return result
	end

	return M
end
