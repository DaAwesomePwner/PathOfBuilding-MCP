// lookup_gem's granted skills and get_passive_tree's `nodes` on both games
// (PoE2 needs POB2_PATH).
//
//   1. lookup_gem: the order (gem, granted skill with a gem entry, granted
//      skill without one, abbreviation), effect ids, several skills of one
//      name, monster and helper skills, and the same reply whatever order
//      Lua's pairs() goes in (lua/lookups.lua on stand-in data). Every PoE2
//      granted skill with a gem entry is described at a level it has.
//   2. get_passive_tree `nodes`: ids and names, unallocated passives, shared
//      names and their cap, changed nodes (tattoo, timeless jewel, attribute),
//      recipes, passives off the tree, requests that match nothing.
//   3. Commands that change gems refuse a granted skill as before; the export,
//      undo stack and probe fingerprint are the same after the lookups.
import { execFileSync } from 'node:child_process';
import { deepStrictEqual } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuildSession, type LookedUpNode, type NodeLookup } from '../src/build-session.js';
import { LuaBridge } from '../src/lua-bridge.js';
import { assert, expectUserError, log } from './_poe2-tree-state.js';
import { poe2FixtureXml, setupTestEnv, type TestEnv } from './_skip.js';

const STATS_LINE = /\^\d|\^x[0-9A-F]{6}|\n/i;

interface Side { env: TestEnv; bridge: LuaBridge; session: BuildSession }

async function untouched(side: Side, what: string, fn: () => Promise<void>): Promise<void> {
  const read = async () => ({
    xml: await side.session.exportXML(),
    undo: side.session.undoStackDepth(),
    journal: side.bridge.committedCount(),
    fingerprint: (await side.bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint,
  });
  const before = await read();
  await fn();
  deepStrictEqual(await read(), before, `${what}: the build changed`);
}

async function lookup(side: Side, ...nodes: Array<string | number>): Promise<NodeLookup[]> {
  const { nodeLookup } = await side.session.getPassiveTree(undefined, nodes);
  assert(nodeLookup && nodeLookup.length === nodes.length, 'one entry per request');
  nodeLookup.forEach((entry, i) => {
    assert(entry.request === nodes[i], `request ${i}: ${JSON.stringify(entry.request)}`);
    assert((entry.nodes.length === 0) === (entry.reason !== undefined), `a reason only without matches: ${JSON.stringify(entry)}`);
    const ids = entry.nodes.map((n) => n.id);
    assert(ids.every((id, j) => j === 0 || ids[j - 1] < id), `sorted by id: ${ids}`);
  });
  return nodeLookup;
}

async function one(side: Side, request: string | number): Promise<LookedUpNode> {
  const [entry] = await lookup(side, request);
  assert(entry.nodes.length === 1 && entry.more === undefined, `${request}: ${JSON.stringify(entry).slice(0, 600)}`);
  return entry.nodes[0];
}

/** The lookup of a name used by more than 20 nodes. */
async function capped(side: Side, name: string): Promise<void> {
  const [many] = await lookup(side, name);
  assert(many.nodes.length === 20 && many.more! > 0, `${name}: ${many.nodes.length} listed, ${many.more} more`);
  const named = (await side.session.getPassiveTree()).allocatedNodes.filter((n) => n.name === name || (name === 'Attribute' && n.attribute)).length;
  assert(many.nodes.filter((n) => n.allocated).length === Math.min(named, 20), `${name}: allocated ones first`);
}

async function grantedSkill(side: Side, name: string, expected: object, text: RegExp): Promise<void> {
  const skill = await side.session.lookupGem(name);
  assert(skill.grantedSkill === true && skill.isSupport === false, `${name}: ${JSON.stringify(skill)}`);
  for (const [key, value] of Object.entries(expected)) assert(skill[key as keyof typeof skill] === value, `${name}.${key}: ${JSON.stringify(skill)}`);
  assert(skill.statsError === undefined && skill.description && text.test([skill.description, ...skill.stats!].join('\n')), `${name} text: ${JSON.stringify(skill)}`);
  assert([skill.description, ...skill.stats!].every((l) => !STATS_LINE.test(l)), `${name}: colour codes`);
}

async function gemCommandsRefuse(side: Side, name: string): Promise<void> {
  const group = (await side.session.listSkillGroups()).find((g) => g.isMainGroup)!.index;
  const refused = /Unrecognised gem name|gem lookup failed/i;
  await expectUserError(`getGemByName ${name}`, () => side.session.getGemByName(name), /Unrecognised gem name/);
  await expectUserError(`swap_gem ${name}`, () => side.session.swapGemWithDiff(group, 1, name), refused);
  await expectUserError(`apply_changes set ${name}`, () => side.session.applyChanges({ gems: [{ op: 'set', group, index: 1, name }] }), refused);
  await expectUserError(`apply_changes add ${name}`, () => side.session.applyChanges({ gems: [{ op: 'add', group, name }] }), refused);
  await expectUserError(`create_socket_group ${name}`, () => side.session.createSocketGroup({ gems: [{ name }] }), refused);
}

async function gemsPoE1(side: Side): Promise<void> {
  log('Test 1: lookup_gem on PoE1');
  const { session } = side;
  await untouched(side, 'lookup_gem', async () => {
    // Gems, by name and abbreviation, read exactly as before.
    for (const name of ['Vortex', 'vortex', 'Mlts', 'Divine Blessing', 'Intimidating Cry']) {
      const gem = await session.lookupGem(name);
      assert(gem.grantedSkill === undefined, `${name} is a gem`);
      deepStrictEqual(gem, await session.getGemByName(name, true), name);
    }
    assert((await session.lookupGem('Mlts')).name === 'Multistrike', 'abbreviation');
    // Granted skills without a gem entry: nothing a gem entry would say.
    await grantedSkill(side, 'aspect of the CAT', { name: 'Aspect of the Cat', grantedBy: 'item', triggered: undefined, statsLevel: 20, maxLevel: 35 }, /Cat's Stealth[\s\S]*Reservation: 25% Mana/);
    await grantedSkill(side, "Abberath's Fury", { grantedBy: 'item', triggered: true, grantedEffectId: 'RepeatingShockwave' }, /Fire Damage/);
    await grantedSkill(side, 'Affliction', { grantedBy: 'tree', triggered: undefined }, /Afflicted Minions/);
    // Uniques grant it, though PoB does not flag it as an item's skill: by name and by effect id.
    for (const name of ['Call of Steel', 'CallOfSteel']) {
      await grantedSkill(side, name, { name: 'Call of Steel', grantedEffectId: 'CallOfSteel', grantedBy: 'item', triggered: undefined, statsLevel: 1 }, /^Calls impale debuffs from enemies/);
    }
    const aspect = await session.lookupGem('Aspect of the Cat');
    for (const key of ['naturalMaxLevel', 'reqStr', 'reqDex', 'reqInt', 'gemId', 'tags', 'tagString']) assert(!(key in aspect), `no made-up ${key}: ${JSON.stringify(aspect)}`);
    // Two skills of one name; a skill that shares a gem's name: by effect id.
    await expectUserError('two skills of one name', () => session.lookupGem('Commandment of Inferno'),
      /^2 different granted skills are named "Commandment of Inferno": EnchantmentOfInfernoOnKill4 \(from an item, triggered\), UniqueEnchantmentOfInfernoOnCrit \(from an item, triggered\)\. Look one up by its effect id\.$/);
    await grantedSkill(side, 'UniqueEnchantmentOfInfernoOnCrit', { name: 'Commandment of Inferno', statsLevel: 1 }, /when you Crit/);
    await grantedSkill(side, 'CatsStealthTriggeredIntimidatingCry', { name: 'Intimidating Cry', grantedBy: 'item' }, /lose Cat's Stealth/);
    // Monster, minion and helper effects are not found, by name or id; unknown names fail as before.
    for (const name of ['Beam Nuke', 'GSAzmeriShepherdBeamNuke', 'On Kill Monster Explosion', 'EnemyExplode', 'No Such Skill']) {
      await expectUserError(name, () => session.lookupGem(name), new RegExp(`^Unrecognised gem name '${name}'$`));
    }
  });
  // Nothing in PoB's data says what grants Focus: the gem search alone answers, as before.
  const outcome = (reply: Promise<unknown>) => reply.catch((e: Error) => e.message);
  deepStrictEqual(await outcome(session.lookupGem('Focus')), await outcome(session.getGemByName('Focus', true)));
  await untouched(side, 'gem changes with a granted skill', () => gemCommandsRefuse(side, 'Aspect of the Cat'));
  log('  ok');
}

/** Every granted skill PoB-PoE2 has a gem entry for, with the levels its data files list (as `level:Spirit`). */
function grantedGemEntries(env: TestEnv): Array<{ id: string; levels: Map<number, number | undefined> }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-lookups-'));
  try {
    const script = path.join(dir, 'granted.lua');
    writeFileSync(script, `
local function names() return setmetatable({ }, { __index = function(_, key) return key end }) end
SkillType, ModFlag, KeywordFlag = names(), setmetatable({ }, { __index = function() return 0 end }), setmetatable({ }, { __index = function() return 0 end })
local function stub() return { } end
local skills = { }
for _, file in ipairs({ "act_str", "act_dex", "act_int", "other", "minion", "spectre", "sup_str", "sup_dex", "sup_int" }) do
	dofile(arg[1] .. "/Data/Skills/" .. file .. ".lua")(skills, stub, stub, stub)
end
for _, gem in pairs(dofile(arg[1] .. "/Data/Gems.lua")) do
	local effect = skills[gem.grantedEffectId]
	if effect and (effect.fromItem or effect.fromTree) then
		local row = { gem.grantedEffectId }
		for level, values in pairs(effect.levels) do
			if type(level) == "number" then row[#row + 1] = level .. ":" .. (values.spiritReservationFlat or "") end
		end
		print(table.concat(row, " "))
	end
end
`);
    const { pobPath, luajitPath } = env.paths;
    const root = existsSync(path.join(pobPath, 'Launch.lua')) ? pobPath : path.join(pobPath, 'src');
    return execFileSync(luajitPath, [script, root], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).sort().map((line) => {
      const [id, ...levels] = line.split(' ');
      return { id, levels: new Map(levels.map((l) => l.split(':')).map(([level, spirit]) => [Number(level), spirit ? Number(spirit) : undefined])) };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Each is described at a level it has: `naturalMaxLevel` or, where the skill lacks that one, `statsLevel`. */
async function everyGrantedGemEntry(side: Side): Promise<void> {
  const entries = grantedGemEntries(side.env);
  assert(entries.length > 50 && entries.some((e) => e.id === 'MetaCastOnMeleeKillPlayer'), `granted skills with a gem entry: ${entries.length}`);
  for (const { id, levels } of entries) {
    const skill = await side.session.lookupGem(id);
    const text = `${id}: ${JSON.stringify(skill)}`;
    assert(skill.grantedSkill === true && skill.grantedEffectId === id, text);
    assert((skill.naturalMaxLevel === undefined) !== (skill.statsLevel === undefined), `one level: ${text}`);
    const level = (skill.naturalMaxLevel ?? skill.statsLevel)!;
    assert(levels.has(level) && skill.maxLevel === Math.max(...levels.keys()), `levels ${[...levels.keys()]}: ${text}`);
    assert(skill.spiritReservation === levels.get(level), `Spirit ${levels.get(level)}: ${text}`);
  }
  log(`  ${entries.length} granted skills with a gem entry`);
}

async function gemsPoE2(side: Side): Promise<void> {
  log('Test 2: lookup_gem on PoE2');
  const { session } = side;
  await untouched(side, 'lookup_gem', async () => {
    for (const name of ['Spark', 'Ice Shot', 'Pierce II', 'Ice-Tipped Arrows']) {
      const gem = await session.lookupGem(name);
      assert(gem.name === name && gem.grantedSkill === undefined, `${name} is a gem`);
      deepStrictEqual(gem, await session.getGemByName(name, true), name);
    }
    // With a gem entry the gem's fields are there too.
    await grantedSkill(side, 'Sigil of Power', { name: 'Sigil of Power', grantedBy: 'item', naturalMaxLevel: 20, statsLevel: undefined }, /Spell Damage Buff[\s\S]*Maximum 4 Stages/);
    await grantedSkill(side, 'ParryPlayer', { name: 'Parry', grantedBy: 'tree' }, /Attack Damage/);
    await expectUserError('four skills of one name', () => session.lookupGem('Parry'),
      /^4 different granted skills are named "Parry": ParryDaggerPlayer \(from an item\), ParryPlayer \(from the passive tree\), ParrySwordPlayer \(from an item\), ParrySwordTwoHandPlayer \(from an item\)\./);
    // A gem entry comes first; effects without one that share its name are named.
    await grantedSkill(side, 'Ice Fragments', { grantedEffectId: 'IceFragmentsPlayer', uniqueTriggered: true, triggered: true }, /Projectiles which explode/);
    deepStrictEqual((await session.lookupGem('Ice Fragments')).sameName, ['AscendancyFragmentsOfThePastFragmentPlayer', 'TriggeredIceFragmentsOnHitPlayer']);
    await grantedSkill(side, 'TriggeredIceFragmentsOnHitPlayer', { name: 'Ice Fragments', triggered: true, statsLevel: 20, naturalMaxLevel: undefined }, /Hit a Frozen Enemy/);
    // The gem entry's natural maximum level (1) is no level of the skill: described at one it has.
    await grantedSkill(side, 'MetaCastOnMeleeKillPlayer', { name: 'Cast on Melee Kill', maxLevel: 8, statsLevel: 8, spiritReservation: 60 }, /./);
    await grantedSkill(side, 'MetaCastOnMeleeStunPlayer', { maxLevel: 8, statsLevel: 8 }, /./);
    await grantedSkill(side, 'PinnacleOfPowerPlayer', { name: 'Pinnacle of Power', maxLevel: 20, statsLevel: 20 }, /Cost: 93 Mana[\s\S]*Cooldown Time: 4\.00 sec/);
    for (const name of ['MetaCastOnMeleeKillPlayer', 'MetaCastOnMeleeStunPlayer', 'PinnacleOfPowerPlayer']) {
      assert(!('naturalMaxLevel' in await session.lookupGem(name)), `${name}: no naturalMaxLevel`);
    }
    await everyGrantedGemEntry(side);
    for (const name of ['Beam Nuke', 'ArcSkeletonMageMinion', 'ThornsPlayer']) {
      await expectUserError(name, () => session.lookupGem(name), /^Unrecognised gem name/);
    }
  });
  await untouched(side, 'gem changes with a granted skill', () => gemCommandsRefuse(side, 'Sigil of Power'));
  log('  ok');
}

/** lua/lookups.lua on stand-in data, with pairs() going up and then down the keys. */
function pairsOrder(env: TestEnv): void {
  log('Test 3: the same replies whatever order pairs() goes in');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-lookups-'));
  try {
    const script = path.join(dir, 'order.lua');
    writeFileSync(script, `
local down = arg[2] == "down"
function pairs(t)
	local keys = { }
	for k in next, t do keys[#keys + 1] = k end
	table.sort(keys, function(a, b) if down then a, b = b, a end return tostring(a) < tostring(b) end)
	local i = 0
	return function() i = i + 1 if keys[i] ~= nil then return keys[i], t[keys[i]] end end
end
SkillType = { InbuiltTrigger = 1, Attack = 2 }
local function effect(id, name, extra)
	local e = { id = id, name = name, levels = { [20] = { } }, skillTypes = { }, description = id }
	for k, v in next, extra do e[k] = v end
	return e
end
data = { gems = { }, skills = { } }
for i = 1, 6 do data.skills["Skill" .. i] = effect("Skill" .. i, "Twin", { fromItem = true }) end
for i = 1, 3 do
	local e = effect("Gem" .. i, "Granted", { fromTree = true })
	data.skills[e.id] = e
	data.gems["g" .. i] = { name = "Granted", grantedEffect = e, grantedEffectList = { e } }
end
local one = effect("One", "Shared", { fromItem = true })
data.skills.One = one
data.gems.one = { name = "Shared", grantedEffect = one, grantedEffectList = { one } }
for i = 1, 4 do data.skills["Other" .. i] = effect("Other" .. i, "Shared", { fromTree = true }) end
local treeNodes = { }
for i = 1, 45 do treeNodes[i] = { id = i, dn = "Life", type = "Normal", sd = { }, alloc = i % 6 == 0 } end
build = { spec = { treeVersion = "t", nodes = treeNodes, tree = { nodes = treeNodes } } }
local D = { }
dofile(arg[1])({
	DISPATCH = D, userError = function(m) error(m, 0) end, findGemByName = function() return nil, "none" end,
	describeGemData = function(g) return { name = g.name, id = g.grantedEffect.id } end,
	describeTreeNode = function(n) return { alloc = n.alloc, stats = n.sd } end, nodeBatch = { },
	gameCompat = { isGrantedGem = function() return true end, describeGemText = function() end, nodeOptions = function() end },
})
for _, name in ipairs({ "Twin", "Granted" }) do print(select(2, pcall(D.lookupGem.handler, { name = name }))) end
print(table.concat(D.lookupGem.handler({ name = "Shared" }).gem.sameName, ","))
local found = D.lookupNodes.handler({ nodes = { "life" } }).lookup[1]
local ids = { }
for i, n in ipairs(found.nodes) do ids[i] = n.id end
print(table.concat(ids, ","), found.more)
`);
    const run = (order: string) => execFileSync(env.paths.luajitPath, [script, path.join(path.dirname(env.paths.bridgeLua), 'lookups.lua'), order], { encoding: 'utf8' }).split(/\r?\n/);
    const up = run('up');
    deepStrictEqual(run('down'), up);
    assert(up[0].startsWith('6 different granted skills are named "Twin": Skill1 (from an item), Skill2 '), up[0]);
    assert(up[1].startsWith('3 different granted skills are named "Granted": Gem1 (from the passive tree), Gem2 '), up[1]);
    assert(up[2] === 'Other1,Other2,Other3,Other4', up[2]);
    // The 7 allocated ones (6, 12, ... 42) and the first 13 others, by id.
    assert(up[3] === '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,18,24,30,36,42\t25', up[3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  log('  ok');
}

const GLORIOUS_VANITY = ['Rarity: UNIQUE', 'Glorious Vanity', 'Timeless Jewel', 'Radius: Large', 'Implicits: 0',
  'Bathed in the blood of 1000 sacrificed in the name of Doryani', 'Passives in radius are Conquered by the Vaal', 'Historic'].join('\n');

async function nodesPoE1(side: Side): Promise<void> {
  log('Test 4: get_passive_tree `nodes` on PoE1');
  const { session, env } = side;
  await untouched(side, 'nodes', async () => {
    const acuity = await one(side, 'acuity');
    deepStrictEqual(acuity, await one(side, 49621));
    assert(acuity.name === 'Acuity' && acuity.type === 'Notable' && acuity.allocated === false && acuity.recipe === 'Clear Oil + Violet Oil + Black Oil'
      && acuity.stats.length > 0 && !('onTree' in acuity) && !('options' in acuity), `Acuity: ${JSON.stringify(acuity)}`);
    const keystone = await one(side, 'Pain Attunement');
    assert(keystone.type === 'Keystone' && /Low Life/.test(keystone.stats.join()) && keystone.recipe === undefined, `keystone: ${JSON.stringify(keystone)}`);
    const ascendancy = await one(side, 'Bane of Legends');
    assert(ascendancy.ascendancyName === 'Slayer' && ascendancy.stats.length > 1, `ascendancy node: ${JSON.stringify(ascendancy)}`);
    // Several nodes of one name, all listed; one of them is only on cluster jewels.
    const [shared] = await lookup(side, 'Intensity');
    assert(shared.nodes.length === 2 && shared.nodes[0].recipe && shared.nodes[0].onTree === undefined && shared.nodes[1].onTree === false && !shared.nodes[1].recipe,
      `Intensity: ${JSON.stringify(shared)}`);
    await capped(side, 'Life');
    // What matches nothing does not fail the rest: another tree's id, a placeholder, an unknown name.
    const [other, proxy, unknown, fine] = await lookup(side, 999999, 10643, 'No Such Passive', 'Acuity');
    assert(/^Node 999999 is not on the build's passive tree \(3_13\)$/.test(other.reason!), other.reason!);
    assert(/not a passive/.test(proxy.reason!), proxy.reason!);
    assert(/^No passive on the build's passive tree \(3_13\) is named "No Such Passive"/.test(unknown.reason!), unknown.reason!);
    assert(fine.nodes.length === 1, 'the last request');
  });
  // A timeless jewel's change shows, and the tree's own name still finds the node.
  const NAME = 'Shamanistic Fury';
  const own = await one(side, NAME);
  await session.swapItemWithDiff('Jewel 36634', GLORIOUS_VANITY);
  const conquered = await one(side, NAME);
  assert(conquered.id === own.id && conquered.name !== NAME && conquered.treeName === NAME && /Energy Shield/.test(conquered.stats.join()) && conquered.recipe === own.recipe,
    `conquered: ${JSON.stringify(conquered)}`);
  assert((await lookup(side, conquered.name))[0].nodes.some((n) => n.id === own.id), 'found by its new name');
  await session.undoLastChange();
  deepStrictEqual(await one(side, NAME), own);

  // Masteries and a tattoo (3_24 tree), ids of the tree before.
  await session.loadBuild(readFileSync(path.join(path.dirname(env.fixturePath), 'ConvertTreeMasteries.xml'), 'utf8'));
  await untouched(side, 'nodes with masteries', async () => {
    const tattoo = await one(side, 1031);
    assert(tattoo.name === 'Tattoo of the Arohongui Makanga' && tattoo.treeName && tattoo.allocated && tattoo.stats.length > 0, `tattoo: ${JSON.stringify(tattoo)}`);
    const [masteries] = await lookup(side, 'Life Mastery');
    const free = masteries.nodes.find((n) => !n.allocated)!;
    const options = free.options as Array<{ effect: number; stats: string }>;
    assert(free.stats.length === 0 && options.length > 3 && options.every((o) => o.effect > 0 && o.stats), `free mastery: ${JSON.stringify(free)}`);
    const chosen = await one(side, 2841);
    assert(chosen.allocated && chosen.effect === 64381 && chosen.stats.length > 0 && chosen.options, `chosen mastery: ${JSON.stringify(chosen)}`);
  });
  log('  ok');
}

async function nodesPoE2(side: Side): Promise<void> {
  log('Test 5: get_passive_tree `nodes` on PoE2');
  await untouched(side, 'nodes', async () => {
    const notable = await one(side, 'Spaghettification');
    deepStrictEqual(notable, await one(side, 34473));
    assert(notable.id === 34473 && notable.recipe === 'Isolation + Despair + Fear' && /Chaos Damage/.test(notable.stats.join()) && !notable.allocated, JSON.stringify(notable));
    assert((await one(side, 'Blackflame Covenant')).type === 'Keystone', 'keystone');
    assert((await one(side, 'Altered Flesh')).ascendancyName, 'ascendancy node');
    await capped(side, 'Attribute');
    const [free] = (await lookup(side, 'Attribute'))[0].nodes.filter((n) => !n.allocated);
    deepStrictEqual([free.options, free.attribute, free.stats], [['str', 'dex', 'int'], undefined, ['+5 to any Attribute']]);
    const chosen = (await side.session.getPassiveTree()).allocatedNodes.find((n) => n.attribute === 'dex')!;
    const node = await one(side, chosen.id);
    assert(node.attribute === 'dex' && node.name === 'Dexterity' && node.treeName === 'Attribute' && /to Dexterity/.test(node.stats.join()) && node.options?.length === 3,
      `chosen attribute: ${JSON.stringify(node)}`);
    const inSet = (await side.session.getPassiveTree()).allocatedNodes.find((n) => n.weaponSet === 2)!;
    assert((await one(side, inSet.id)).weaponSet === 2 && node.weaponSet === undefined, 'weapon set');
    // Artwork shares names with nothing a build can take.
    const [art, artName, later] = await lookup(side, 2461, 'Attack Mastery', 11312);
    assert(/not a passive/.test(art.reason!) && /is named "Attack Mastery"/.test(artName.reason!) && /not on the build's passive tree \(0_5\)/.test(later.reason!),
      JSON.stringify([art, artName, later]));
  });
  log('  ok');
}

async function open(game: 'poe1' | 'poe2'): Promise<Side> {
  const env = setupTestEnv(game);
  const bridge = new LuaBridge(env.paths, 60_000, { game });
  await bridge.start();
  const session = new BuildSession(bridge);
  await session.loadBuild(game === 'poe2' ? poe2FixtureXml(env) : readFileSync(env.fixturePath, 'utf8'));
  return { env, bridge, session };
}

async function main(): Promise<void> {
  for (const [game, tests] of [['poe1', [gemsPoE1, nodesPoE1]], ['poe2', [gemsPoE2, nodesPoE2]]] as const) {
    const side = await open(game);
    try {
      if (game === 'poe1') pairsOrder(side.env);
      for (const test of tests) await test(side);
    } finally {
      await side.bridge.shutdown();
    }
  }
  log('All lookup tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
