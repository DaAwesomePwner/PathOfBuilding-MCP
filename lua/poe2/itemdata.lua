-- Path of Exile 2 item data for lua/bridge.lua's item commands (search_items,
-- get_item_text, list_item_mods, build_item; loaded by lua/poe2/overlay.lua,
-- never on PoE1). Everything comes from PoB-PoE2's own item data and Item
-- class; items are never added to the build.
--
-- PoB-PoE2 facts this follows:
--   - Affixes: its crafting dropdowns (ItemsTab:UpdateAffixControl) list a
--     prefix or suffix when Item:GetModSpawnWeight(mod, extraTags) > 0; there
--     is no Item:CanHaveMod, no delve mods, no influences and no crafting
--     bench (data.masterMods).
--   - New items (ItemsTab:CraftItem's makeItem): rune mod lines and runes,
--     quality 0 only on bases with quality, every rune socket of the base's
--     socketLimit on martial weapons, armour, wands, staves and sceptres;
--     flasks and charms at most magic, Transcendent Limbs always normal.
--   - Runes and soul cores: ItemsTab:GetValidRunesForItem lists those that fit
--     the item (by its augment types and the base's SocketedRunesOnly /
--     SocketedSoulCoresOnly flags); Item:UpdateRunes builds their mod lines
--     (one combined line per stat); BuildRaw writes "Sockets: S S" and one
--     "Rune: <name>" line per socket, and the rune lines as implicits.
--   - Item text headers / flags its ParseRaw reads: Charm Slots, Spirit, Rune,
--     Critical Hit Chance / Range, Reload Time, Requires, Cold / Fire /
--     Lightning Damage; Sanctified, Twice Corrupted, Desecrated Prefix /
--     Suffix.
--   - Slots: Flask 1 holds life flasks, Flask 2 mana flasks; Charm 1-3 charms;
--     Arm / Leg the Transcendent Limbs; Weapon 2 also foci.
return function(ctx)
	local itemData = ctx.itemData
	local userError = ctx.userError
	local jsonNull = ctx.jsonNull
	local construct = ctx.construct

	local function given(v) return v ~= nil and v ~= jsonNull end

	-- Newer PoB keys itemBases by metadata ID. Its name index is sorted
	-- visible first, then by level and ID: list[1] is getItemBase's default.
	-- Keep one searchable, craftable result per name, without editing PoB.
	if data.itemBasesByName then
		local byName = { }
		for name, list in pairs(data.itemBasesByName) do byName[name] = list[1] end
		function itemData.bases() return byName end
	end

	-- A base PoB gives rune sockets (makeItem's check).
	local function runeSocketed(base)
		local tags = base.tags or { }
		return base.socketLimit ~= nil and (base.weapon ~= nil or base.armour ~= nil or tags.wand or tags.staff or tags.sceptre) and true or false
	end

	-- ------------------------------------------------------------------
	-- Affixes, rarity, influences, bench mods
	-- ------------------------------------------------------------------

	function itemData.influenceInfo() return { } end

	-- Anoints (ItemsTab:anointItem marks the line `enchant`; its enchant lines
	-- also hold corruption enchantments, which an anoint leaves alone).
	itemData.ANOINT_FLAG = "enchant"
	itemData.ENCHANTS_ARE_ANOINTS = false

	-- As PoB's CopyAnointsAndAugments (its modifiableItem).
	function itemData.anointLock(item)
		return item.doubleCorrupted and "twice corrupted" or item.corrupted and "corrupted"
			or item.sanctified and "sanctified" or item.mirrored and "mirrored" or nil
	end

	function itemData.influenceKeys(list)
		if list and #list > 0 then
			userError("influences are PoE1 only: Path of Exile 2 items have no influences; leave them out")
		end
		return { }
	end

	function itemData.maxRarity(base)
		if base.type == "Transcendent Limb" then return "NORMAL" end
		if base.flask or base.type == "Charm" or (base.type == "Jewel" and base.subType == "Charm") then return "MAGIC" end
		return nil
	end

	function itemData.canRoll(item, mod, tags)
		if not (mod.type == "Prefix" or mod.type == "Suffix") or type(mod.weightKey) ~= "table" then return false end
		local copy = { }
		for k, v in pairs(tags or { }) do copy[k] = v end
		return item:GetModSpawnWeight(mod, copy) > 0
	end

	function itemData.benchMods(_item) return { } end

	function itemData.resolveCraft(_item, _baseName, _specText, _roll, _warnings)
		userError("crafted (crafting bench mods) is PoE1 only: Path of Building has no crafting bench for Path of Exile 2; "
			.. "give the mods in mods")
	end

	local modsCommand = itemData.modsCommand
	function itemData.modsCommand(cmd)
		if cmd.includeCrafted == true then
			userError("includeCrafted is PoE1 only: Path of Building has no crafting bench for Path of Exile 2; leave it out")
		end
		return modsCommand(cmd)
	end

	-- ------------------------------------------------------------------
	-- New items
	-- ------------------------------------------------------------------

	function itemData.newItem(baseName, base, rarity, title)
		local item = construct("Item")
		item.name = baseName
		item.base = base
		item.baseName = baseName
		item.buffModLines, item.enchantModLines, item.runeModLines, item.classRequirementModLines = { }, { }, { }, { }
		item.implicitModLines, item.explicitModLines = { }, { }
		item.sockets, item.runes = { }, { }
		item.quality = base.quality and 0 or nil
		if runeSocketed(base) then
			for i = 1, base.socketLimit do item.sockets[i] = { group = 0 } end
			item.itemSocketCount = #item.sockets
		end
		item.rarity = rarity
		if rarity == "MAGIC" or rarity == "RARE" then item.crafted = true end
		if rarity == "RARE" then item.title = title or "New Item" end
		if base.implicit then
			local index = 1
			for line in base.implicit:gmatch("[^\n]+") do
				local modList, extra = modLib.parseMod(line)
				item.implicitModLines[#item.implicitModLines + 1] = {
					line = line, extra = extra, modList = modList or { },
					modTags = base.implicitModTypes and base.implicitModTypes[index] or { },
				}
				index = index + 1
			end
		end
		if base.variantList then
			item.variantList = copyTable(base.variantList, true)
			item.variant = 1
			item.baseLines = { }
		end
		if base.type == "Jewel" and base.subType == "Radius" then item.jewelRadiusLabel = "Small" end
		item:NormaliseQuality()
		return item
	end

	-- ------------------------------------------------------------------
	-- Runes and soul cores (build_item `sockets`, `runes`)
	-- ------------------------------------------------------------------

	local function validRunes(item)
		local tab = build and build.itemsTab
		if not (tab and type(tab.GetValidRunesForItem) == "function" and type(item.UpdateRunes) == "function") then
			userError("This Path of Building version has no rune list (ItemsTab:GetValidRunesForItem); update Path of Building")
		end
		return tab:GetValidRunesForItem(item)
	end

	local function runeName(item, baseName, raw)
		local wanted = itemData.trim(raw)
		if wanted:lower() == "none" then return "None" end
		local names = { }
		for _, rune in ipairs(validRunes(item)) do
			if rune.name ~= "None" then
				if rune.name:lower() == wanted:lower() then return rune.name end
				names[#names + 1] = rune.name
			end
		end
		for name in pairs(data.itemMods.Runes or { }) do
			if name:lower() == wanted:lower() then
				table.sort(names)
				local shown = { }
				for i = 1, math.min(8, #names) do shown[i] = names[i] end
				userError(name .. " does not fit " .. baseName .. " in Path of Building (runes and soul cores fit by item "
					.. "type); some that fit: " .. table.concat(shown, "; ") .. (#names > 8 and "; ..." or ""))
			end
		end
		userError("Unknown rune or soul core \"" .. wanted .. "\" (Path of Building's names, e.g. \"Storm Rune\"; \"None\" leaves "
			.. "a socket empty)")
	end

	function itemData.beforeCraft(item, cmd, expect)
		local base, baseName = item.base, item.baseName
		local limit = base.socketLimit or 0
		if given(cmd.sockets) then
			local sockets = tonumber(cmd.sockets)
			if not runeSocketed(base) then
				userError(baseName .. " (" .. tostring(base.type) .. ") has no rune sockets in Path of Building")
			end
			if sockets > limit then
				userError(baseName .. " can have at most " .. limit .. " rune socket" .. (limit == 1 and "" or "s")
					.. " (the base's socket limit), not " .. sockets)
			end
			item.sockets = { }
			for i = 1, sockets do item.sockets[i] = { group = 0 } end
			item.itemSocketCount = sockets
			item.runes = { }
		end
		local count = item.itemSocketCount or 0
		if given(cmd.runes) and #cmd.runes > 0 then
			if count == 0 then
				userError(baseName .. " (" .. tostring(base.type) .. ") has no rune sockets, so it takes no runes or soul cores")
			end
			if #cmd.runes > count then
				userError(#cmd.runes .. " runes or soul cores but the item has " .. count .. " rune socket" .. (count == 1 and "" or "s")
					.. (given(cmd.sockets) and "" or (" (sockets sets the count, up to " .. limit .. ")")))
			end
			local runes = { }
			for i = 1, count do runes[i] = cmd.runes[i] ~= nil and runeName(item, baseName, cmd.runes[i]) or "None" end
			item.runes = runes
		end
		if count > 0 then
			for i = 1, count do item.runes[i] = item.runes[i] or "None" end
			item:UpdateRunes()
		end
		expect.sockets = count
		expect.runes = { }
		for i = 1, count do expect.runes[i] = item.runes[i] end
		expect.runeLines = #(item.runeModLines or { })
	end

	-- The benchmark item also keeps the runes, the jewel sockets (`sockets`
	-- holds rune sockets only) and the number of charm slots
	-- (fewer would switch charms off, which is not the item's own worth).
	local benchmarkKeep = itemData.benchmarkKeep
	function itemData.benchmarkKeep(item, equipped)
		benchmarkKeep(item, equipped)
		if equipped.charmLimit then
			for _, ml in ipairs(item.implicitModLines) do
				if ml.line:lower():find("charm slot", 1, true) then
					ml.line = "Has " .. equipped.charmLimit .. " Charm Slot" .. (equipped.charmLimit == 1 and "" or "s")
					ml.range = nil
				end
			end
		end
		item.jewelSocketCount = equipped.jewelSocketCount
		item.itemSocketCount = equipped.itemSocketCount
		if (item.itemSocketCount or 0) > 0 then
			item.runes = copyTable(equipped.runes or { })
			for i = 1, item.itemSocketCount do item.runes[i] = item.runes[i] or "None" end
			item:UpdateRunes()
		end
	end

	-- ------------------------------------------------------------------
	-- Item text checks
	-- ------------------------------------------------------------------

	for _, name in ipairs({ "Base Type Id", "Base Variant", "Selected Base Variant", "Charm Slots", "Spirit", "Rune",
		"Critical Hit Chance", "Critical Hit Range", "Reload Time", "Requires",
		"Cold Damage", "Fire Damage", "Lightning Damage" }) do
		itemData.HEADER_SPECS[name] = true
	end
	for _, line in ipairs({ "Sanctified", "Twice Corrupted", "Desecrated Prefix", "Desecrated Suffix" }) do
		itemData.FLAG_LINES[line] = true
	end

	-- Implicit lines that change which runes and soul cores fit the item or
	-- what they do (Item:ParseRaw's augment type overrides, ModParser's
	-- SocketedRunesOnly / SocketedSoulCoresOnly flags and socketed effect
	-- modifiers): build_item checks runes against the base, not against them.
	local RUNE_RULES = {
		"^this item gains bonuses from socketed items as though it was",
		"^this item gains bonuses from socketed soul cores as though it was",
		"^only soul cores can be socketed in this item",
		"^only runes can be socketed in this item",
		"effect of socketed soul cores", "effect of socketed runes", "effect of socketed augment items",
	}
	local ruleReason = itemData.ruleReason
	function itemData.ruleReason(line)
		local low = line:lower()
		for _, pattern in ipairs(RUNE_RULES) do
			if low:find(pattern) then return "changes which runes and soul cores fit the item or what they do" end
		end
		return ruleReason(line)
	end

	local verifyParsed = itemData.verifyParsed
	function itemData.verifyParsed(item, expect)
		verifyParsed(item, expect)
		local function refuse(what)
			userError("Path of Building reads the item differently from the request (" .. what ..
				"): a name or implicit line is probably read as an item header or flag; use plain modifier lines")
		end
		if item.doubleCorrupted then refuse("twice corrupted") end
		if item.sanctified then refuse("sanctified") end
		if expect.sockets ~= nil then
			if (item.itemSocketCount or 0) ~= expect.sockets then refuse((item.itemSocketCount or 0) .. " rune sockets") end
			for i = 1, expect.sockets do
				if (item.runes and item.runes[i] or "None") ~= expect.runes[i] then refuse("rune " .. i .. " " .. tostring(item.runes[i])) end
			end
			if #(item.runeModLines or { }) ~= expect.runeLines then refuse(#(item.runeModLines or { }) .. " rune lines") end
		end
	end

	local textResult = itemData.textResult
	function itemData.textResult(item, expect)
		local result = textResult(item, expect)
		-- PoB writes an internal ID for bases sharing a name. Omit that
		-- header only when the display text re-creates the exact same item.
		local plain, removed = result.text:gsub("\nBase Type Id: Metadata/[^\n]+", "")
		local ok, check = pcall(construct, "Item", plain)
		if removed > 0 then
			if ok and check and check.base and check:BuildRaw() == result.text then
				result.text = plain
			else
				ok, check = pcall(construct, "Item", result.text)
			end
		end
		if not (ok and check and check.base) then return result end
		if (check.itemSocketCount or 0) > 0 then
			result.sockets = check.itemSocketCount
			local runes = { }
			for i = 1, check.itemSocketCount do runes[i] = check.runes and check.runes[i] or "None" end
			result.runes = runes
			result.runeMods = itemData.rolledLines(check, check.runeModLines)
		end
		if (check.jewelSocketCount or 0) > 0 then result.jewelSockets = check.jewelSocketCount end
		if check.charmLimit then result.charmSlots = check.charmLimit end
		if check.spiritValue then result.spirit = check.spiritValue end
		return result
	end

	-- ------------------------------------------------------------------
	-- Slots
	-- ------------------------------------------------------------------

	-- Every kind of shield: PoB-PoE2 0.28 split the type "Shield" into Targe,
	-- Crest Shield, Tower Shield and Buckler; the base tag is on all of them.
	local function isShield(base)
		return base.type == "Shield" or (base.tags ~= nil and base.tags.shield == true)
	end

	function itemData.primarySlot(base)
		local t = base.type
		if base.weapon or t == "Wand" or t == "Sceptre" or t == "Staff" then return "Weapon 1" end
		if t == "Quiver" or t == "Focus" or isShield(base) then return "Weapon 2" end
		if t == "Ring" then return "Ring 1" end
		if t == "Flask" then return base.subType == "Mana" and "Flask 2" or "Flask 1" end
		if t == "Charm" then return "Charm 1" end
		if base.subType == "Transcendent Arm" then return "Arm 1" end
		if base.subType == "Transcendent Leg" then return "Leg 1" end
		return t
	end

	local slotFilter = itemData.slotFilter
	function itemData.slotFilter(slot)
		if not given(slot) then return nil end
		local s = itemData.lower(slot)
		local third = s:match("^weapon ([12]) set 3$")
		if third then
			ctx.slotChecks.usableSlot("Weapon " .. third .. " Set 3", true)
			s = "weapon " .. third
		else
			s = s:gsub(" swap$", "")
		end
		if s == "flask 1" then return function(b) return b.type == "Flask" and b.subType == "Life" end end
		if s == "flask 2" then return function(b) return b.type == "Flask" and b.subType == "Mana" end end
		if s:match("^charm %d+$") then return function(b) return b.type == "Charm" end end
		if s:match("^arm %d+$") or s == "arm" then return function(b) return b.subType == "Transcendent Arm" end end
		if s:match("^leg %d+$") or s == "leg" then return function(b) return b.subType == "Transcendent Leg" end end
		if s == "shield" then return isShield end
		-- Wands, staves and sceptres have no weapon stats here.
		if s == "weapon 1" or s == "weapon" then return function(b) return itemData.primarySlot(b) == "Weapon 1" end end
		if s == "weapon 2" then
			return function(b)
				local info = data.weaponTypeInfo and data.weaponTypeInfo[b.type]
				return isShield(b) or b.type == "Quiver" or b.type == "Focus" or (b.weapon ~= nil and info ~= nil and info.oneHand == true)
			end
		end
		return slotFilter(third and s or slot)
	end

	local describeBase = itemData.describeBase
	function itemData.describeBase(name, base)
		local row = describeBase(name, base)
		if runeSocketed(base) then row.runeSockets = base.socketLimit end
		if base.charmLimit then row.charmSlots = base.charmLimit end
		if base.spirit then row.spirit = base.spirit end
		return row
	end
end
