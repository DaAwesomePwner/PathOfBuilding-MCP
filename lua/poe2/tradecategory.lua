-- PoB-PoE2's TradeHelpers.getTradeCategory (`orig`) with its category mistakes
-- corrected, for lua/poe2/trade.lua (its header lists them). Depends on nothing
-- else, so test/poe2-trade-test.ts checks it against stubbed PoB answers.
return function(orig)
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
