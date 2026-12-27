-- Path of Exile 2 items and slots for lua/bridge.lua (loaded by
-- lua/poe2/overlay.lua; never on PoE1). PoB-PoE2's slots are read from its
-- items tab, never listed here.
--
-- What it replaces:
--   slotChecks.ACTIVE_SLOT_PATTERNS: charm slots ("Charm N") carry the same
--     activate check box as flask slots (PoB-PoE2's ItemSlotControl gives one
--     to every slot whose name holds "Flask" or "Charm"; CalcSetup counts a
--     charm only while its slot is active), so set_flask_active, probe
--     `flasks`, compare_items `activate`, the inactive-slot refusals and the
--     item state's active flags cover them.
--   slotChecks.text / slotChecks.inactiveFlaskText: name flasks and charms
--     (PoE2 has no tinctures).
--   gameCompat.refusalReason: why PoB-PoE2's IsItemValidForSlot refused an
--     item (Life / Mana flask slots, gear jewel sockets: no unique jewels, an
--     empty parent, a parent taking only some jewel bases; Charm Sockets,
--     sinister and Lich sockets on the tree), else the slots that take it.
--   gameCompat.slotRow: listing fields: `kind`, rune sockets and runes, gear
--     jewel sockets, charm slots, spirit, sanctified / twice corrupted /
--     desecrated; a note on a slot PoB hides for this build (Ring 3 and its
--     jewel sockets without an additional ring slot) and on active charms
--     beyond the charm limit.
--   gameCompat.socketLetter / snapshotItem: compareSnapshot rows (compare_builds,
--     community samples): rune sockets as "S" (PoB-PoE2's "Sockets:" text) and
--     the runes socketed in them; gapGearSockets: the gear jewel sockets and
--     the jewel bases their parent takes (community_gap_report).
--   gameCompat.compareItem: a comparison's item rows (compare_builds only):
--     the item's Affinity tags (gameCompat.affinityTags, new here; also read by
--     the `calcs` block, lua/poe2/calcs.lua).
--   gameCompat.commitNote / whatIfRefusal: the charm limit. CalcPerform
--     counts at most CharmLimit active charms (the belt's "Charm Slots", plus
--     other CharmLimit mods; at most PoB's number of charm slots), the first
--     ones by slot, and leaves the others out without a word. So every
--     what-if (calculator or full recalculation) that ends with more active
--     charms than the limit is a user error, whatever it changes, also while
--     the committed build is over the limit: turning a charm off in the same
--     variant lets it run. Tools that search many what-ifs and cannot change
--     the charm state (find_best_next_nodes, plan_passive_points,
--     find_optimal_links, ...) are refused up front while the committed build
--     is over the limit (gameCompat.whatIfBlock). A committed change that
--     leaves too many active gets a note (swap_item, unequip_item,
--     set_flask_active, apply_changes, set_config, allocate_nodes /
--     deallocate_nodes).
--   slotChecks.conditional: slots PoB-PoE2 0.27 shows only while the build
--     has them (Charm 4 to 6 by the charm limit, Prospero's Coins).
--   Charm slots PoB empties by itself: from 0.27, every recalculation of the
--     build (ItemsTab:ReconcileCharmSlots) empties the charm slots beyond a
--     charm limit that dropped, and those above the third beyond the limit.
--     Any change can therefore change items. So:
--       * the slots it empties are recorded and named in commitNote;
--       * every snapshot command also captures the charm slots and the limit
--         PoB compares with, and every restore puts them back, with PoB's
--         emptying held meanwhile (a restore passes through states with
--         another limit);
--       * gameCompat.holdSlots holds it while a variant is applied part by
--         part, so only the final state counts;
--       * a calculator what-if that lowers the limit below an equipped charm's
--         slot runs as a full recalculation instead, and one whose charms PoB
--         would empty because they exceed the limit is refused as above.
return function(ctx)
	local gameCompat = ctx.gameCompat
	local slotChecks = ctx.slotChecks

	-- Only the MAIN pass reconciles skill restrictions. This can change
	-- several groups, even when the edited slot is currently inactive.
	function gameCompat.weaponProbeReason(slot)
		if build.skillsTab.ReconcileSocketGroupWeaponSets and slotChecks.slotWeaponSet(slot) then
			return "Path of Building reconciles skill weapon sets after changing " .. slot.slotName
		end
	end

	table.insert(slotChecks.ACTIVE_SLOT_PATTERNS, "^Charm %d+$")

	local function isCharmSlot(slot)
		return slotChecks.isFlaskSlot(slot) and slot.slotName:match("^Charm %d+$") ~= nil
	end
	slotChecks.isCharmSlot = isCharmSlot

	-- The slots with an activate box, in PoB's slot order, as an English list.
	local function activeSlotList()
		local names = { }
		for _, slot in ipairs(build and build.itemsTab and build.itemsTab.orderedSlots or { }) do
			if slotChecks.isFlaskSlot(slot) and not slotChecks.hiddenGate(slot) then names[#names + 1] = slot.slotName end
		end
		if #names <= 1 then return names[1] or "none" end
		return table.concat(names, ", ", 1, #names - 1) .. " and " .. names[#names]
	end

	local function wordFor(slotName)
		local slot = build.itemsTab.slots[slotName]
		return (slot and isCharmSlot(slot)) and "charm" or "flask"
	end

	-- ------------------------------------------------------------------
	-- Texts
	-- ------------------------------------------------------------------

	local text = slotChecks.text
	function text.notActiveSlot(slotName)
		return tostring(slotName) .. " is not a flask or charm slot: only " .. activeSlotList() .. " can be set active or inactive"
	end
	function text.activateOnly(slotName)
		return "activate only applies to flask and charm slots (" .. activeSlotList() .. "); " .. tostring(slotName) .. " is not one"
	end
	function text.emptySlot(slotName)
		local word = wordFor(slotName)
		return slotName .. " is empty: Path of Building only lets a " .. word .. " slot holding a " .. word
			.. " be turned on or off. Equip one first (swap_item)"
	end
	function text.emptyInVariant(slotName, afterItems)
		local word = wordFor(slotName)
		return slotName .. " is empty" .. (afterItems and " after this variant's items" or "") .. ": only a " .. word
			.. " slot holding a " .. word .. " can be turned on or off (equip one in the same variant's items, or with swap_item)"
	end
	function text.listedTwice(slotName) return "Slot " .. slotName .. " is listed twice in flasks" end
	function text.inactiveNote(slot, _item)
		local word = isCharmSlot(slot) and "charm" or "flask"
		return "The " .. word .. " slot is not active, so Path of Building does not apply this " .. word
			.. ". set_flask_active turns it on"
	end
	function slotChecks.inactiveFlaskText(slotName, remedy)
		local word = wordFor(slotName)
		return string.format("%s is not active, so Path of Building does not apply the %s there (its effects stay off) and "
			.. "the comparison would show next to no difference. %s", slotName, word, remedy)
	end

	-- ------------------------------------------------------------------
	-- Charm limit
	-- ------------------------------------------------------------------

	-- Slots PoB-PoE2 0.27 shows only while the build has them.
	local extraCharms = {
		counted = false,
		reason = function(slot)
			return string.format("the build has %d charm slots, so Path of Building hides %s", build.itemsTab.activeItemSet.charmLimit or 0, slot.slotName)
		end,
		remedy = "add charm slots first (the belt's Charm Slots and other charm slot modifiers)",
	}
	local coins = {
		counted = false,
		reason = function(slot)
			return "Path of Building hides " .. slot.slotName .. " unless the build can equip Prospero's Coins"
		end,
		remedy = "get the \"You can equip up to 2 Prospero's Coins\" modifier first (allocate its passive node)",
	}
	for i = 4, 6 do slotChecks.conditional["Charm " .. i] = extraCharms end
	for i = 1, 2 do slotChecks.conditional["Prospero's Coin " .. i] = coins end

	local function charmSlotCount()
		local n = 0
		for _, slot in ipairs(build.itemsTab.orderedSlots) do
			if isCharmSlot(slot) then n = n + 1 end
		end
		return n
	end

	-- { active, limit } of an env (a calculator pass's or the committed
	-- build's) when more charms are active than CalcPerform counts, else nil.
	-- Feature-checked: an env without `charms` (no charm support) never
	-- overflows.
	-- `dropped`: active charms no longer in the env, counted as well.
	local function charmOverflow(env, dropped)
		if type(env) ~= "table" then return nil end
		local modDB = env.modDB
		if type(env.charms) ~= "table" or type(modDB) ~= "table" or type(modDB.Sum) ~= "function" then return nil end
		local active = 0
		for _ in pairs(env.charms) do active = active + 1 end
		active = active + (dropped or 0)
		if active == 0 then return nil end
		local limit = modDB:Override(nil, "CharmLimit") or modDB:Sum("BASE", nil, "CharmLimit")
		if type(limit) ~= "number" or active <= limit then return nil end
		return { active = active, limit = math.max(0, math.min(limit, charmSlotCount())) }
	end

	local function overflowText(o, lead)
		return string.format("%s%d charms are active but the build has %d charm slot%s (the belt's Charm Slots and other charm "
			.. "slot modifiers): Path of Building counts only the first %d by slot", lead, o.active, o.limit,
			o.limit == 1 and "" or "s", o.limit)
	end

	-- ------------------------------------------------------------------
	-- Charm slots PoB empties by itself (see the header)
	-- ------------------------------------------------------------------

	local itemsClass = build and build.itemsTab and getmetatable(build.itemsTab)
	local reconcile = itemsClass and itemsClass.ReconcileCharmSlots
	if type(reconcile) ~= "function" then reconcile = nil end
	local held, emptied = false, { }

	local function takeEmptied()
		local out = emptied
		emptied = { }
		return out
	end

	-- Every charm slot of the active item set, with its item and active flags,
	-- and the limit PoB compares the next one with.
	local function captureCharms()
		local tab = build.itemsTab
		local slots = { }
		for _, slot in ipairs(tab.orderedSlots) do
			if isCharmSlot(slot) then
				local entry = tab.activeItemSet[slot.slotName]
				slots[#slots + 1] = { slot.slotName, slot.selItemId or 0, slotChecks.flagCode(slot.active), slotChecks.flagCode(entry and entry.active) }
			end
		end
		return { limit = tab.activeItemSet.charmLimit, slots = slots }
	end

	local function restoreCharms(state)
		local tab = build.itemsTab
		local changed = false
		for _, s in ipairs(state.slots or { }) do
			local slot = tab.slots[s[1]]
			local entry = slot and tab.activeItemSet[s[1]]
			-- (An item that is gone is the item state's to report.)
			if slot and (s[2] == 0 or tab.items[s[2]]) then
				if (slot.selItemId or 0) ~= s[2] then
					slot:SetSelItemId(s[2])
					changed = true
				end
				local slotActive, entryActive = slotChecks.flagValue(s[3]), slotChecks.flagValue(s[4])
				if slot.active ~= slotActive or (entry and entry.active ~= entryActive) then
					slotChecks.setFlaskFlags(slot, slotActive, entryActive)
					changed = true
				end
			end
		end
		if changed then
			tab:PopulateSlots()
			build.buildFlag = true
			runCallback("OnFrame")
		end
		tab.activeItemSet.charmLimit = state.limit
	end

	-- Whether a calculator what-if (its env, its items in the slots) lowers the
	-- charm limit below the slot of an equipped charm: PoB would empty that
	-- slot. One that is turned off counts too (it fills a slot: EmptyCharms).
	local function wouldEmptyCharm(env)
		local modDB = env and env.modDB
		if not (reconcile and type(modDB) == "table" and type(modDB.Sum) == "function") then return false end
		local limit = math.min(modDB:Override(nil, "CharmLimit") or modDB:Sum("BASE", nil, "CharmLimit"), charmSlotCount())
		local before = build.itemsTab.activeItemSet.charmLimit
		local keep = (before and limit < before) and limit or math.max(3, limit)
		for _, slot in ipairs(build.itemsTab.orderedSlots) do
			if isCharmSlot(slot) and tonumber(slot.slotName:match("%d+$")) > keep and (slot.selItemId or 0) ~= 0 then return true end
		end
		return false
	end

	if reconcile then
		function itemsClass:ReconcileCharmSlots(limit)
			if not build or self ~= build.itemsTab then return reconcile(self, limit) end
			if held then return false end
			local before = { }
			for _, slot in ipairs(self.orderedSlots) do
				local item = isCharmSlot(slot) and self.items[slot.selItemId or 0]
				if item then before[#before + 1] = { slot = slot.slotName, item = tostring(item.title or item.name), active = slot.active == true } end
			end
			local changed = reconcile(self, limit)
			for _, e in ipairs(before) do
				if (self.slots[e.slot].selItemId or 0) == 0 then emptied[#emptied + 1] = e end
			end
			return changed
		end

		function gameCompat.holdSlots(on) held = on == true end
		local afterCommand = gameCompat.afterCommand
		function gameCompat.afterCommand()
			held = false
			return afterCommand()
		end

		-- Snapshots carry the charm slots; restores put them back.
		local function capture(name, holder)
			local entry = ctx.DISPATCH[name]
			local handler = entry.handler
			entry.handler = function(cmd)
				local body = handler(cmd)
				local target = holder and body[holder] or body
				target.charmSlots = captureCharms()
				return body
			end
		end
		capture("captureItemsState", "state")
		capture("captureSpecState", "state")
		capture("snapshotSkills", "snapshot")
		capture("getFullConfig")
		local function restore(name, holder)
			local entry = ctx.DISPATCH[name]
			local handler = entry.handler
			entry.handler = function(cmd)
				local from = holder and cmd[holder] or cmd
				local state = type(from) == "table" and from.charmSlots
				if type(state) ~= "table" then return handler(cmd) end
				held = true
				local body = handler(cmd)
				restoreCharms(state)
				emptied = { }
				held = false
				return body
			end
		end
		restore("restoreItemsState", "state")
		restore("restoreTreeState", "state")
		restore("restoreSpecState", "state")
		restore("restoreSkills", "snapshot")
		restore("restoreConfig")

		local load = ctx.DISPATCH.loadXML.handler
		ctx.DISPATCH.loadXML.handler = function(cmd)
			local body = load(cmd)
			-- (compareBuild leaves the loaded build, and what it emptied, alone.)
			if not cmd.compare then emptied = { } end
			return body
		end
	end

	-- ------------------------------------------------------------------

	local function committedOverflow()
		local env = build.calcsTab and build.calcsTab.mainEnv
		return env and charmOverflow(env)
	end

	-- The committed build's active charm count and the limit CalcPerform
	-- compares it with (as charmOverflow reads them), or nil without charm
	-- support (lua/poe2/trade.lua: a search that evaluates an inactive charm
	-- slot active).
	function slotChecks.committedCharms()
		local env = build.calcsTab and build.calcsTab.mainEnv
		local modDB = env and env.modDB
		if not (env and type(env.charms) == "table" and type(modDB) == "table" and type(modDB.Sum) == "function") then return nil end
		local active = 0
		for _ in pairs(env.charms) do active = active + 1 end
		local limit = modDB:Override(nil, "CharmLimit") or modDB:Sum("BASE", nil, "CharmLimit")
		if type(limit) ~= "number" then return nil end
		return active, limit
	end

	-- The charm slots an equipped item adds to the CharmLimit CalcPerform
	-- reads. Item:BuildModList folds the item's local CharmLimit mods ("Has N
	-- Charm Slots") into `item.charmLimit` (base.charmLimit + calcLocal, which
	-- removes them from item.modList), and CalcSetup adds `item.charmLimit` to
	-- the modDB; a CharmLimit BASE mod left in item.modList (not local) is
	-- added with the item's other mods, so it counts too when it has no
	-- condition. No line is counted twice.
	function slotChecks.itemCharmSlots(item)
		if type(item) ~= "table" then return 0 end
		local n = type(item.charmLimit) == "number" and item.charmLimit or 0
		for _, mod in ipairs(item.modList or { }) do
			if mod.name == "CharmLimit" and mod.type == "BASE" and type(mod.value) == "number" and mod[1] == nil then
				n = n + mod.value
			end
		end
		return n
	end

	function gameCompat.whatIfBlock()
		local o = committedOverflow()
		if not o then return nil end
		return overflowText(o, "") .. ", so what-ifs on this build would leave active charms out. Turn a charm off with "
			.. "set_flask_active, or equip a belt with more charm slots, then try again"
	end

	function gameCompat.commitNote(note)
		local parts = { note }
		local slots = takeEmptied()
		if #slots > 0 then
			local names = { }
			for i, e in ipairs(slots) do names[i] = e.slot .. " (" .. e.item .. ")" end
			local limit = build.itemsTab.activeItemSet.charmLimit or 0
			parts[#parts + 1] = string.format("Path of Building emptied %s: the build now has %d charm slot%s", table.concat(names, ", "),
				limit, limit == 1 and "" or "s")
		end
		local o = committedOverflow()
		if o then
			parts[#parts + 1] = overflowText(o, "") .. "; turn a charm off (set_flask_active) or equip a belt with more charm slots"
		end
		return #parts > 0 and table.concat(parts, ". ") or nil
	end

	-- `applied`: env is the build's own after a full recalculation, in which
	-- PoB may have emptied charm slots; the active ones among them count too.
	-- Without it, a second result says why the calculator cannot tell.
	function gameCompat.whatIfRefusal(env, _checked, applied)
		local dropped = 0
		if applied then
			for _, e in ipairs(takeEmptied()) do
				if e.active then dropped = dropped + 1 end
			end
		end
		local o = charmOverflow(env, dropped)
		if not o then
			if not applied and wouldEmptyCharm(env) then
				return nil, "Path of Building empties charm slots when the charm limit drops"
			end
			return nil
		end
		return overflowText(o, "After this change ") .. ", so the result would leave active charms out. Turn a charm off in the "
			.. "same variant (flasks: [{ slot, active: false }]) or first with set_flask_active, or equip a belt with more charm slots"
	end

	-- ------------------------------------------------------------------
	-- Refusal reasons
	-- ------------------------------------------------------------------

	-- A list of slot names, gear jewel sockets and tree sockets summarised.
	local function slotsTaking(tab, item)
		local names, tree, gear = { }, false, false
		for _, slot in ipairs(tab.orderedSlots) do
			local ok, valid = pcall(tab.IsItemValidForSlot, tab, item, slot.slotName)
			if ok and valid and not slotChecks.hiddenGate(slot) then
				if slot.nodeId then
					tree = true
				elseif slot.parentSlot then
					gear = true
				else
					names[#names + 1] = slot.slotName
				end
			end
		end
		if tree then names[#names + 1] = "passive tree jewel sockets" end
		if gear then names[#names + 1] = "gear jewel sockets" end
		if #names == 0 then return nil end
		if #names == 1 then return names[1] end
		return table.concat(names, ", ", 1, #names - 1) .. " or " .. names[#names]
	end

	local function baseList(set)
		local out = { }
		for name in pairs(set) do out[#out + 1] = name end
		table.sort(out)
		return table.concat(out, ", ")
	end

	function gameCompat.refusalReason(tab, item, slotName)
		local slot = tab.slots[slotName]
		if not slot then return nil end
		local isUnique = item.rarity == "UNIQUE" or item.rarity == "RELIC"
		local subType = item.base and item.base.subType
		if slot.nodeId then
			local spec = build.spec
			local node = spec and ((spec.tree and spec.tree.nodes[slot.nodeId]) or spec.nodes[slot.nodeId])
			-- PoB's IsItemValidForSlot takes only type "Jewel" items in tree
			-- sockets (charms are type "Charm", so a charm never fits one, a
			-- Charm Socket included); a jewel never goes in a Charm Socket.
			if node and node.charmSocket then
				if item.type == "Jewel" then return "that passive tree socket is a Charm Socket: Path of Building puts no jewel there" end
				return "that passive tree socket is a Charm Socket, but Path of Building's slot check takes only jewels in passive tree sockets"
			end
			if node and item.type == "Jewel" then
				if node.sinister and isUnique then return "that passive tree socket takes only non-unique jewels" end
				if node.containJewelSocket and (isUnique or subType ~= nil) then
					return "that passive tree socket (part of a notable) takes only basic non-unique jewels"
				end
			end
			return nil
		end
		local parent = slot.parentSlot
		if parent and parent.jewelSocketList and item.type == "Jewel" then
			if isUnique then return "Path of Building does not put unique jewels in gear jewel sockets" end
			local entry = tab.activeItemSet[parent.slotName]
			local parentItem = entry and tab.items[entry.selItemId or 0]
			if not parentItem then return "there is no item in " .. parent.slotName end
			if parentItem.canSocketJewelBase and not parentItem.canSocketJewelBase[item.baseName] then
				return string.format("%s in %s takes only %s", tostring(parentItem.title or parentItem.name), parent.slotName,
					baseList(parentItem.canSocketJewelBase))
			end
			return nil
		end
		-- PoB's own reason for an off-hand (bridge.lua's) names the main hand.
		if slotName:match("^Weapon 2") then return nil end
		local where = slotsTaking(tab, item)
		if where then return "a " .. tostring(item.baseName or item.type) .. " goes in " .. where end
		return nil
	end

	-- ------------------------------------------------------------------
	-- Listings
	-- ------------------------------------------------------------------

	-- False when PoB currently hides `slot` for this build (Ring 3 without an
	-- additional ring slot, and its jewel sockets); weapon-swap slots and tree
	-- sockets have their own rules (weapon set, `allocated`).
	local function hiddenForBuild(slot)
		if slot.nodeId or slot.weaponSet or (slot.parentSlot and slot.parentSlot.weaponSet) then return false end
		local target = slot.parentSlot or slot
		if type(target.shown) ~= "function" then return false end
		if slotChecks.conditional[target.slotName] then return false end
		local ok, shown = pcall(target.shown, target)
		return ok and not shown
	end

	local function kindOf(slot)
		if slot.nodeId then
			local node = build.spec and build.spec.tree and build.spec.tree.nodes[slot.nodeId]
			return (node and node.charmSocket) and "treeCharmSocket" or "treeJewel"
		end
		if slot.parentSlot then return "gearJewelSocket" end
		if isCharmSlot(slot) then return "charm" end
		if slotChecks.isFlaskSlot(slot) then return "flask" end
		return "gear"
	end

	local function addNote(row, note)
		row.note = row.note and (row.note .. ". " .. note) or note
	end

	function gameCompat.slotRow(slot, row, item)
		row.kind = kindOf(slot)
		if slotChecks.unavailableWeaponSet(slot) then
			row.hidden = true
			addNote(row, "Weapon set 3 is unavailable on this build. unequip_item removes this item")
		end
		if hiddenForBuild(slot) then
			addNote(row, "Path of Building hides " .. ((slot.parentSlot or slot).slotName) .. " for this build (it needs an "
				.. "additional ring slot), and its calculations ignore an item there")
		end
		if isCharmSlot(slot) and slot.active and item then
			local o = committedOverflow()
			if o then addNote(row, overflowText(o, "")) end
		end
		if not item or row.itemId == nil then return end
		-- list_equipped_items rows (they carry the item id). A jewel PoB keeps in
		-- a gear socket the parent's item no longer has (its Populate only marks
		-- the socket inactive) counts for nothing: CalcSetup skips it.
		local index, count, parent = slotChecks.abyssalSocket(slot)
		if parent and index > count then
			addNote(row, string.format("The item in %s has %d jewel socket%s, so Path of Building ignores this jewel. "
				.. "unequip_item removes it", parent.slotName, count, count == 1 and "" or "s"))
		end
		-- PoE2 item fields.
		if (item.itemSocketCount or 0) > 0 then
			row.runeSockets = item.itemSocketCount
			local runes = { }
			for i = 1, item.itemSocketCount do runes[i] = item.runes and item.runes[i] or "None" end
			row.runes = runes
		end
		if (item.jewelSocketCount or 0) > 0 then row.jewelSockets = item.jewelSocketCount end
		if item.charmLimit then row.charmSlots = item.charmLimit end
		if item.spiritValue then row.spirit = item.spiritValue end
		if item.sanctified then row.sanctified = true end
		if item.doubleCorrupted then row.twiceCorrupted = true end
		if item.desecrated then row.desecrated = true end
		row.shaper, row.elder = nil, nil
	end

	-- ------------------------------------------------------------------
	-- compareSnapshot
	-- ------------------------------------------------------------------

	gameCompat.socketLetter = "S"

	-- `gapContext` (community_gap_report): every gear jewel socket the parent's
	-- item has, of the weapon set in use, with `takes`: the jewel bases the
	-- parent takes when it restricts them (its canSocketJewelBase, as
	-- refusalReason reads it; absent: any non-unique jewel).
	function gameCompat.gapGearSockets(activeSet)
		local out = { }
		local tab = build.itemsTab
		for _, slot in ipairs(tab and tab.orderedSlots or { }) do
			local parent = slot.parentSlot
			if parent and parent.jewelSocketList and not slot.nodeId then
				local index, count = slotChecks.abyssalSocket(slot)
				local inUse = not parent.weaponSet or parent.weaponSet == activeSet and not slotChecks.unavailableWeaponSet(parent)
				if inUse and index > 0 and index <= count then
					local parentItem = tab.items[parent.selItemId or 0]
					local takes
					if parentItem and type(parentItem.canSocketJewelBase) == "table" then
						takes = { }
						for base, ok in pairs(parentItem.canSocketJewelBase) do
							if ok then takes[#takes + 1] = base end
						end
						table.sort(takes)
					end
					out[#out + 1] = { slot = slot.slotName, occupied = (slot.selItemId or 0) ~= 0, takes = takes }
				end
			end
		end
		return out
	end

	-- The rune in each rune socket ("None" for an empty one), as the slot listings give them.
	function gameCompat.snapshotItem(item, row)
		local count = item.itemSocketCount or 0
		if count <= 0 then return end
		local runes = { }
		for i = 1, count do runes[i] = item.runes and item.runes[i] or "None" end
		row.runes = runes
	end

	-- The tags CalcSetup counts the item for ("AffinityItem<tag>"): those of
	-- its implicit and explicit lines of the selected variants, each once;
	-- jewels, flasks and charms count for none.
	function gameCompat.affinityTags(item)
		if item.type == "Jewel" or item.type == "Flask" or item.type == "Charm" then return { } end
		local seen, tags = { }, { }
		for _, modLines in ipairs({ item.implicitModLines or { }, item.explicitModLines or { } }) do
			for _, modLine in ipairs(modLines) do
				if item:CheckModLineVariant(modLine) then
					for _, tag in ipairs(modLine.modTags or { }) do
						if not seen[tag] then
							seen[tag] = true
							tags[#tags + 1] = tag
						end
					end
				end
			end
		end
		table.sort(tags)
		return tags
	end
	function gameCompat.compareItem(item, row)
		local tags = gameCompat.affinityTags(item)
		if #tags > 0 then row.affinityTags = tags end
	end
end
