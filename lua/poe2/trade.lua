-- Path of Exile 2 weighted trade searches for lua/bridge.lua (loaded by
-- lua/poe2/overlay.lua; never on PoE1): PoB-PoE2's own TradeQueryGenerator,
-- run headless exactly as on PoE1 (the bridge's runTradeQuery /
-- searchTradeMods), with what differs on PoE2 replaced in `tradeCompat`.
-- No PoB file is changed and nothing is downloaded or saved.
--
-- PoB-PoE2 facts this follows (Classes/TradeQueryGenerator.lua,
-- Classes/TradeHelpers.lua):
--   - Its TradeHelpers.getTradeCategory returns item categories its mod data
--     does not use for some slots: "Life Flask" / "Mana Flask" (the mod
--     lists' keys are LifeFlask / ManaFlask), "weapon.flail" for flails
--     (Flail), no category for charm slots (Charm, the trade site has no
--     charm category), "armour.shield" for bucklers (up to 0.27: Shield bases
--     with the `buckler` tag; the trade site's category is armour.buckler).
--     0.28 split Shield into Targe, Crest Shield, Tower Shield and Buckler
--     with a category each, and gives Targes "armour.focus"; its mod data has
--     no affixes for any of them, so a shield search there is refused. The
--     bridge swaps a fixed function into that table for the duration of one
--     search and always puts PoB's back (StartQuery and the slot checks read
--     the same table).
--   - A charm search weighs the generator's Charm mods and is filtered by the
--     charm's base type (as the bridge's graft searches on PoE1).
--   - No pseudo merging: FinishQuery weighs single resistances / attributes on
--     their own ids, so the bridge's PoE1 pseudo map is off.
--   - Jewels: "Base" / "Radius" / "Any" (options.jewelType); the trade site
--     category is "jewel" for every kind. Gear jewel sockets take base jewels.
--   - Runes: options.includeRunes weighs the Rune mod list (PoB's popup offers
--     it on Weapon 1/2, Helmet, Body Armour, Gloves and Boots); options.sockets
--     is a minimum of rune sockets (equipment_filters.rune_sockets). No
--     influences, links, scourge, eldritch or talisman options; options.account
--     is never set (FinishQuery would index a missing trade_filters table).
--   - Its callback gets a query table or, on older engines, wrapped JSON.
--   - Special uniques: Megalomaniac (its "Allocates X" notables weighed as
--     passive nodes), Heart of the Well and Against the Darkness (their mod
--     lists), all on a passive-tree jewel socket.
--   - FinishQuery has either a complexity budget or a MAX_FILTERS upvalue.
--   - The charm limit (lua/poe2/items.lua): every weight is a what-if, so a
--     search on a build over the limit is refused, as is one that would
--     evaluate an inactive charm slot active past the limit.
return function(ctx)
	local tradeCompat = ctx.tradeCompat
	local slotChecks = ctx.slotChecks
	local gameCompat = ctx.gameCompat
	local userError = ctx.userError
	local DISPATCH = ctx.DISPATCH
	local dkjson = require("dkjson")

	local function findUpvalue(fn, name)
		if type(fn) ~= "function" then return nil end
		for i = 1, 255 do
			local n, v = debug.getupvalue(fn, i)
			if n == nil then return nil end
			if n == name then return i, v end
		end
	end

	-- ------------------------------------------------------------------
	-- Categories
	-- ------------------------------------------------------------------

	-- PoB's getTradeCategory with its PoE2 category mistakes corrected.
	local function fixedCategory(orig)
		return function(slotName, item)
			if type(slotName) ~= "string" then return orig(slotName, item) end
			local base = item and item.base
			local itemType = item and (item.type or (base and base.type))
			if slotName:find("^Weapon %d") then
				if itemType == "Flail" then return "weapon.flail", "Flail" end
				if itemType == "Shield" and base and base.tags and base.tags.buckler then return "armour.buckler", "Shield" end
				if itemType == "Targe" then return "armour.shield", (select(2, orig(slotName, item))) end
			elseif slotName == "Flask 1" then
				return "flask.life", "LifeFlask"
			elseif slotName == "Flask 2" then
				return "flask.mana", "ManaFlask"
			elseif slotName:match("^Charm %d+$") then
				return nil, "Charm"
			end
			return orig(slotName, item)
		end
	end

	-- `fn(cmd)` with the fixed category function in PoB's TradeHelpers table.
	local function withFixedCategories(fn)
		return function(cmd)
			local helpers = tradeCompat.state().helpers
			local orig = helpers.getTradeCategory
			helpers.getTradeCategory = fixedCategory(orig)
			local ok, result = pcall(fn, cmd)
			helpers.getTradeCategory = orig
			if not ok then error(result, 0) end
			return result
		end
	end

	-- True when the generator's mod data weighs anything in `category`.
	local function hasModData(category)
		local modData = tradeCompat.state().gen.modData or { }
		for _, kind in ipairs({ "Explicit", "Implicit" }) do
			for _, entry in pairs(modData[kind] or { }) do
				if entry[category] ~= nil then return true end
			end
		end
		return false
	end

	-- Slots PoB's popup offers rune weights on (Weapon 1/2, swaps included).
	local function augmentable(slotName)
		return type(slotName) == "string" and (slotName:match("^Weapon [12]") ~= nil or slotName == "Helmet"
			or slotName == "Body Armour" or slotName == "Gloves" or slotName == "Boots")
	end

	-- ------------------------------------------------------------------
	-- Slots
	-- ------------------------------------------------------------------

	local FLASK_KINDS = { ["Flask 1"] = { kind = "life", subType = "Life", standIn = "Ultimate Life Flask" },
		["Flask 2"] = { kind = "mana", subType = "Mana", standIn = "Ultimate Mana Flask" } }
	local JEWEL_TYPES = { base = "Base", radius = "Radius", any = "Any" }

	-- The blank flask an empty flask slot's search tries mods on (PoB would
	-- try them on a Diamond): the named base, else the highest-level one.
	local function standIn(info)
		local bases = ctx.itemData.bases()
		if bases[info.standIn] then return info.standIn end
		local best, bestLevel = nil, -1
		for name, base in pairs(bases) do
			local level = base.req and base.req.level or 0
			if base.type == "Flask" and base.subType == info.subType and not base.hidden
				and (level > bestLevel or (level == bestLevel and name < best)) then
				best, bestLevel = name, level
			end
		end
		if not best then error("Path of Building has no " .. info.kind .. " flask base", 0) end
		return best
	end

	local function charmLimitCheck(what, slot)
		if slot.active then return end
		local active, limit = slotChecks.committedCharms()
		if active and active + 1 > limit then
			userError(string.format("%sthe charm slot is not active, so the search would evaluate it active, but %d charm%s "
				.. "already active and the build has %d charm slot%s (the belt's Charm Slots and other charm slot modifiers): "
				.. "Path of Building would count only the first %d by slot, so the weights would leave "
				.. "active charms out. Turn another charm off with set_flask_active, or equip a belt with more charm slots", what, active,
				active == 1 and " is" or "s are", limit, limit == 1 and "" or "s", limit))
		end
	end

	local function supportedList(helpers)
		local supported = { }
		for _, s in ipairs(build.itemsTab.orderedSlots or { }) do
			local name = s.slotName
			if name and not s.nodeId and not s.parentSlot and not slotChecks.unavailableWeaponSet(s) then
				local _, category = helpers.getTradeCategory(name, nil)
				if category then supported[#supported + 1] = name end
			end
		end
		return supported
	end

	-- As the bridge's tradeSlotOrError: the slot, trade category query string,
	-- PoB's item category, PoB's jewel type and, for flask and charm slots,
	-- { kind, standIn, baseType }.
	function tradeCompat.slot(slotName, helpers, jewelType, flaskType, forMods)
		local slot = type(slotName) == "string" and build.itemsTab.slots[slotName] or nil
		local item = slot and build.itemsTab.items[slot.selItemId or 0]
		local what = "Cannot build a trade search for " .. tostring(slotName) .. ": "
		if flaskType ~= nil then
			userError("flaskType is PoE1 only: on Path of Exile 2 the slot decides the flask (Flask 1 holds life flasks, "
				.. "Flask 2 mana flasks; charm slots charms); leave it out")
		end
		if slot and slotChecks.unavailableWeaponSet(slot) then userError(what .. "weapon set 3 is unavailable on this build") end
		local weaponSet = slot and not forMods and slotChecks.inactiveWeaponSet(slot)
		if weaponSet then
			userError(what .. slotChecks.inactiveWeaponSetText(slotName, weaponSet) .. " and weighs every mod at 0. "
				.. "Search the slot of the weapon set in use instead")
		end
		if slot and slotChecks.isFlaskSlot(slot) then
			if jewelType ~= nil then userError("jewelType only applies to jewel sockets, not " .. slotName) end
			if slotChecks.isCharmSlot(slot) then
				if not item then
					if forMods then return slot, nil, "Charm", nil, nil end
					userError(what .. "the slot is empty. A charm search weighs the mods the charm in the slot can roll (its base "
						.. "decides what triggers it, and the trade search is filtered by that base type, as the trade site has no "
						.. "charm category), so equip the charm you want to improve first")
				end
				if not forMods then charmLimitCheck(what, slot) end
				return slot, nil, "Charm", nil, { kind = "charm", baseType = item.baseName }
			end
			local info = FLASK_KINDS[slotName]
			if not info then userError(what .. "Path of Building's trade data has no category for this slot") end
			return slot, info.kind == "life" and "flask.life" or "flask.mana", info.kind == "life" and "LifeFlask" or "ManaFlask", nil,
				{ kind = info.kind, standIn = (not item) and standIn(info) or nil }
		end
		if slot and slot.nodeId then
			local nodeId = slotChecks.unallocatedSocket(slot)
			if nodeId then
				userError(what .. "the passive tree jewel socket is not allocated, so Path of Building weighs every mod at 0. "
					.. slotChecks.socketRemedy(nodeId))
			end
			local node = build.spec.tree and build.spec.tree.nodes[slot.nodeId]
			if node and node.charmSocket then
				userError(what .. "it is a Charm Socket: Path of Building puts no jewel there, so there is nothing to weigh")
			end
			local kind = jewelType or ((item and item.base and item.base.subType == "Radius") and "radius" or "base")
			local pobType = JEWEL_TYPES[kind]
			if not pobType then
				userError("jewelType must be \"base\", \"radius\" or \"any\" on Path of Exile 2 (\"abyss\" is PoE1 only)")
			end
			return slot, "jewel", pobType .. "Jewel", pobType
		end
		local index, count, parent = nil, 0, nil
		if slot then index, count, parent = slotChecks.abyssalSocket(slot) end
		if parent then
			if index > count then
				userError(what .. "the item in " .. parent.slotName .. " has " .. count .. " jewel socket(s)")
			end
			if jewelType ~= nil and jewelType ~= "base" then
				userError("jewelType \"" .. tostring(jewelType) .. "\" does not apply to " .. slotName
					.. ": gear jewel sockets hold only base jewels (\"base\" is accepted)")
			end
			return slot, "jewel", "BaseJewel", "Base"
		end
		local supported = supportedList(helpers)
		local listed = false
		for _, name in ipairs(supported) do if name == slotName then listed = true end end
		if not slot or not listed then
			userError("Unsupported slot for a trade search: " .. tostring(slotName)
				.. ". Supported slots: " .. table.concat(supported, ", ")
				.. ", gear jewel sockets the item in their slot has and allocated passive tree jewel sockets (see list_valid_slots; "
				.. "Path of Building's trade data has no category for Transcendent Limbs)")
		end
		if jewelType ~= nil then userError("jewelType only applies to jewel sockets, not " .. slotName) end
		local queryStr, category = helpers.getTradeCategory(slotName, item)
		if not category or not hasModData(category) then
			userError(what .. "Path of Building's trade data has no mods for " .. tostring(item and item.base and item.base.type or category)
				.. " (its query generator leaves that item class out), so it cannot weigh a search there")
		end
		return slot, queryStr, category, nil
	end

	-- ------------------------------------------------------------------
	-- Options and the query
	-- ------------------------------------------------------------------

	tradeCompat.pseudoFor = function(_id) return nil end
	tradeCompat.ignoredFor = function(_id) return nil end
	tradeCompat.PSEUDO_MAP = { }

	function tradeCompat.modKinds(slotName)
		local slot = build.itemsTab.slots[slotName]
		if augmentable(slotName) and slot and not slot.parentSlot then return { "Explicit", "Implicit", "Corrupted", "Rune" } end
		return { "Explicit", "Implicit", "Corrupted" }
	end

	function tradeCompat.options(o, c)
		local item, unique, slot = c.item, c.unique, c.slot
		if o.includeRunes == true and (unique ~= nil or not (slot and augmentable(slot.slotName) and not slot.parentSlot)) then
			userError("includeRunes only applies to Weapon 1/2, Helmet, Body Armour, Gloves and Boots (the slots Path of "
				.. "Building's trade popup offers rune weights on), not " .. tostring(unique or (slot and slot.slotName)))
		end
		local options = {
			statWeights = c.statWeights,
			includeCorrupted = o.includeCorrupted,
			includeMirrored = o.includeMirrored ~= false,
			includeRunes = o.includeRunes == true,
			jewelType = c.jewelType,
			maxPrice = tonumber(o.maxPrice),
			maxPriceType = o.maxPriceType,
			maxLevel = tonumber(o.maxLevel),
			sockets = tonumber(o.sockets),
		}
		if options.includeCorrupted == nil then
			options.includeCorrupted = unique ~= nil or not (item and item.corrupted)
		end
		if unique ~= nil then options.special = { itemName = unique } end
		return options, { }
	end

	-- Charms: the generator's Charm mods, filtered by the charm's base type.
	-- Notes for the result of the search running now (set by afterStart).
	local resultNotes = nil

	local CHARM_SLOT_NOTE = "Charm slot mods are not weighed: the search keeps the charm slots of the item in this slot on every "
		.. "tested item (so no what-if counts more active charms than the build has slots, of which Path of Building would count "
		.. "only the first ones by slot). To require charm slots, add the \"Charm Slot\" stat to requiredMods (ids from search_trade_mods)"

	local function isCharmSlotMod(entry)
		local text = type(entry) == "table" and entry.tradeMod and entry.tradeMod.text
		return type(text) == "string" and text:lower():find("charm slot", 1, true) ~= nil
	end

	-- The mod lines of `item` that give charm slots (a CharmLimit mod).
	local function charmLimitLines(item)
		local lines = { }
		for _, key in ipairs({ "implicitModLines", "explicitModLines" }) do
			for _, ml in ipairs(item and item[key] or { }) do
				if item:CheckModLineVariant(ml) then
					for _, mod in ipairs(ml.modList or { }) do
						if mod.name == "CharmLimit" then
							lines[#lines + 1] = { line = ml.line, range = ml.range, valueScalar = ml.valueScalar }
							break
						end
					end
				end
			end
		end
		return lines
	end

	-- Charm slots come from the belt ("Has N Charm Slots", local to the item):
	-- PoB's tester item for the slot (a blank item of the slot's base) has
	-- none, so with charms active every weight would be measured with more
	-- active charms than slots. The tester gets the committed item's charm
	-- slot lines (as implicits, which the generator never replaces), the base
	-- value the weights are measured from is taken again with it (as StartQuery
	-- takes it), and charm slot mods are left out of the weighed mod lists
	-- (a copy, for this call; the bridge puts the generator's lists back).
	-- The tester item keepCharmSlots gave charm slot lines, for beforeFinish.
	local testerCharmLines = nil

	local function keepCharmSlots(gen, slot)
		local context = gen.calcContext
		local committed = build.itemsTab.items[slot.selItemId or 0]
		local lines = committed and charmLimitLines(committed) or { }
		if slot.slotName ~= "Belt" and #lines == 0 then return end
		local tester = context.testItem
		if #lines > 0 and tester then
			tester.implicitModLines = lines
			tester:BuildAndParseRaw()
			testerCharmLines = tester
			local output = context.calcFunc({ repSlotName = slot.slotName, repItem = tester })
			context.baseStatValue = gen.WeightedRatioOutputs(context.baseOutput, output, context.options.statWeights) * 1000
		end
		local filtered = { }
		for kind, list in pairs(gen.modData or { }) do
			local copy = { }
			for id, entry in pairs(list) do
				if not isCharmSlotMod(entry) then copy[id] = entry end
			end
			filtered[kind] = copy
		end
		gen.modData = filtered
		resultNotes = resultNotes or { }
		resultNotes[#resultNotes + 1] = CHARM_SLOT_NOTE
	end

	function tradeCompat.afterStart(gen, info)
		local flask = info.flask
		if flask and flask.kind == "charm" then
			gen.calcContext.itemCategory, gen.calcContext.itemCategoryQueryStr = "Charm", nil
			gen.calcContext.special = {
				queryFilters = { type_filters = { filters = { rarity = { option = "nonunique" } } } },
				queryExtra = { type = flask.baseType },
			}
		end
		if info.slot and not info.slot.nodeId and not info.slot.parentSlot then keepCharmSlots(gen, info.slot) end
	end

	-- FinishQuery copies the committed item's implicit and explicit lines onto
	-- the tester (as explicits) to measure the current item for PoB's default
	-- minimum weighted sum: the charm slot lines keepCharmSlots gave the
	-- tester as implicits would then be on it twice, so they are dropped first
	-- (the base value they were measured into is kept).
	function tradeCompat.beforeFinish(gen)
		local tester = testerCharmLines
		testerCharmLines = nil
		if tester and gen.calcContext and gen.calcContext.testItem == tester then tester.implicitModLines = { } end
	end

	-- Wrap a bare query or retain the older JSON envelope, without empty groups
	-- (and with `filters` an object, also when PoB leaves it empty).
	function tradeCompat.normaliseQuery(value, _influenceIds)
		local decoded
		if type(value) == "table" then decoded = { query = value }
		elseif type(value) == "string" then decoded = dkjson.decode(value) end
		local query = type(decoded) == "table" and decoded.query
		if type(query) ~= "table" then return nil end
		local kept = { }
		for i, group in ipairs(query.stats or { }) do
			if i == 1 or #(group.filters or { }) > 0 then kept[#kept + 1] = group end
		end
		query.stats = kept
		if type(query.filters) ~= "table" or next(query.filters) == nil then
			query.filters = setmetatable({ }, { __jsontype = "object" })
		end
		return dkjson.encode({ query = query, sort = decoded.sort or { ["statgroup.0"] = "desc" }, engine = decoded.engine or "new" })
	end

	function tradeCompat.maxFilters(gen)
		local _, value = findUpvalue(gen.FinishQuery, "MAX_FILTERS")
		-- Keep the PoE2 filter budget after lifting the newer complexity cap.
		return type(value) == "number" and value or 35
	end

	-- ------------------------------------------------------------------
	-- Special uniques
	-- ------------------------------------------------------------------

	tradeCompat.UNIQUES = {
		["Megalomaniac"] = { flag = "calcNodesInsteadOfMods", modData = "AllocatesXEnchant", kinds = { "AllocatesXEnchant" },
			defaultSlot = true },
		["Heart of the Well"] = { flag = "HeartOfTheWell", modData = "HeartOfTheWell", category = "AnyJewel",
			queryStr = "jewel", kinds = { "HeartOfTheWell", "Corrupted" }, pseudo = true, defaultSlot = true },
		["Against the Darkness"] = { flag = "AgainstTheDarkness", modData = "AgainstTheDarkness", category = "AnyJewel",
			queryStr = "jewel", kinds = { "AgainstTheDarkness", "Corrupted" }, pseudo = true, defaultSlot = true },
	}
	tradeCompat.KIND_LABELS = { HeartOfTheWell = "Explicit", AgainstTheDarkness = "Explicit", AllocatesXEnchant = "Enchant" }
	tradeCompat.NO_CATEGORY_KINDS = { AllocatesXEnchant = true }

	local UNIQUE_NAMES = "\"Megalomaniac\", \"Heart of the Well\" or \"Against the Darkness\""

	function tradeCompat.checkUniqueSupported(gen, unique)
		local info = tradeCompat.UNIQUES[unique]
		if not info then
			userError("unique must be " .. UNIQUE_NAMES .. " on Path of Exile 2, not " .. tostring(unique)
				.. " (Watcher's Eye and Pearl of Tsoatha are PoE1 only)")
		end
		local list = type(gen.modData) == "table" and gen.modData[info.modData]
		local supported = type(list) == "table" and next(list) ~= nil
		if unique == "Megalomaniac" and type(gen.GeneratePassiveNodeWeights) ~= "function" then supported = false end
		if not supported then
			userError("This Path of Building version's trade query generator has no " .. unique .. " search; update Path of Building")
		end
		return info
	end

	function tradeCompat.uniqueOptions(gen, unique, jewelType, flaskType)
		tradeCompat.checkUniqueSupported(gen, unique)
		if flaskType ~= nil then userError("flaskType does not apply to " .. unique .. " searches") end
		if jewelType ~= nil and not (unique ~= "Megalomaniac" and jewelType == "any") then
			userError("jewelType does not apply to " .. unique .. " searches"
				.. (unique ~= "Megalomaniac" and " (they search every jewel: \"any\" is accepted and changes nothing)" or ""))
		end
	end

	local function usableSocket(nodeId, socket)
		local node = build.spec.nodes[nodeId]
		local treeNode = build.spec.tree and build.spec.tree.nodes[nodeId]
		return socket ~= nil and build.spec.allocNodes[nodeId] ~= nil and node ~= nil and not node.containJewelSocket
			and not (treeNode and treeNode.charmSocket)
	end

	-- PoB's own pick in its unique rows' socket list: the allocated sockets
	-- labelled "Socket #<n>" in node id order (ItemsTab:UpdateSockets), those
	-- passing its check, sorted by label; the first one.
	local function defaultSocket()
		local active = { }
		for nodeId in pairs(build.itemsTab.sockets) do
			if build.spec.allocNodes[nodeId] then active[#active + 1] = nodeId end
		end
		table.sort(active)
		local listed = { }
		for index, nodeId in ipairs(active) do
			if usableSocket(nodeId, build.itemsTab.sockets[nodeId]) then
				listed[#listed + 1] = { nodeId = nodeId, label = "Socket #" .. index }
			end
		end
		table.sort(listed, function(a, b) return a.label < b.label end)
		return listed[1] and build.itemsTab.sockets[listed[1].nodeId] or nil
	end

	function tradeCompat.uniqueSlot(gen, unique, slotName, jewelType, flaskType)
		tradeCompat.uniqueOptions(gen, unique, jewelType, flaskType)
		local info = tradeCompat.UNIQUES[unique]
		local what = unique .. " searches need slot = an allocated passive-tree jewel socket"
		if slotName == nil then
			local socket = defaultSocket()
			if not socket then
				userError(what .. " (Path of Building's search requires one) and this build has none allocated: allocate a "
					.. "jewel socket (allocate_nodes) first")
			end
			return socket, info.category, info.queryStr
		end
		local slot = build.itemsTab.slots[slotName]
		local nodeId = slot and slot.nodeId
		if not nodeId then
			userError(what .. " (\"Jewel <nodeId>\", see list_valid_slots), not " .. tostring(slotName))
		end
		if slotChecks.unallocatedSocket(slot) then
			userError(what .. ": " .. slotName .. " is not allocated. " .. slotChecks.socketRemedy(nodeId))
		end
		if not usableSocket(nodeId, build.itemsTab.sockets[nodeId] or slot) then
			userError(what .. ": Path of Building's " .. unique .. " search does not use " .. slotName
				.. " (a Charm Socket or a socket that is part of a notable)")
		end
		return slot, info.category, info.queryStr
	end

	-- PoB-PoE2 skips a Megalomaniac notable its tree lacks (it only logs it).
	function tradeCompat.megalomaniacMissing(_gen) return { } end

	-- ------------------------------------------------------------------
	-- Commands
	-- ------------------------------------------------------------------

	local tradeQuery = DISPATCH.tradeQuery.handler
	DISPATCH.tradeQuery.handler = withFixedCategories(function(cmd)
		-- Every weight is a what-if: refused while more charms are
		-- active than the build counts (lua/poe2/items.lua).
		local block = gameCompat.whatIfBlock()
		if block then userError("Cannot build a weighted trade search: " .. block) end
		resultNotes, testerCharmLines = nil, nil
		local ok, result = pcall(tradeQuery, cmd)
		local notes = resultNotes
		resultNotes, testerCharmLines = nil, nil
		if not ok then error(result, 0) end
		result.notes = notes
		return result
	end)
	DISPATCH.searchTradeMods.handler = withFixedCategories(DISPATCH.searchTradeMods.handler)

	-- Viscera parts (Wickerman slots) are PoE1 only.
	for _, name in ipairs({ "visceraCandidates" }) do
		DISPATCH[name].handler = function(_cmd) userError("Viscera parts and Wickerman slots are PoE1 only") end
	end
end
