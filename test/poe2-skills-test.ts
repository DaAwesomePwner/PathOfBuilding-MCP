// Path of Exile 2 skill and gem tools on Path of Building Community (PoE2)
// (POB2_PATH; skipped without it, failed with REQUIRE_POB=1) and the fixture
// test/fixtures/poe2/Core.xml: group 1 Mirage Deadeye (granted by Tree:5817),
// group 2 the main group, Lightning Arrow on stat set 2 "Beam" with Pierce I
// and Lightning Attunement, group 3 Herald of Thunder (Spirit).
//
//   0. find_optimal_links' family pass on a mocked engine (no PoB): a lower
//      tier that only wins in combination is found by the family swaps.
//   1. Gem data: list_skill_groups / get_skill_breakdown fields (families,
//      stat sets, Spirit), lookup_gem (tiers, lineage, meta, levels, stat
//      sets, no vaal / awakened flags), list_available_supports (activeSkill
//      filter; includeAwakened refused).
//   2. swap_gem: levelChanged and same-family supersede reports; numbers equal
//      setGem + a recalculation, bit exact; the build is unchanged.
//   3. compare_supports: no level-20 refusals; a same-family candidate is
//      tested in the place of the last support of its family (`replaces`,
//      earlier ones in `supersedes`), with setGem's numbers.
//   4. evaluate_gem_levels: the range follows the gem's levels; a support gets
//      [1] and a note; a level the gem lacks is an error.
//   5. find_optimal_links: the evaluated group keeps the active skill's stat
//      set (the group as it is evaluates to the baseline), no combination
//      holds two of one family, family alternates are tried, the active gem
//      is kept as it is (a corrupted gem's corruption level counts), locked
//      supports of one family / a meta gem / 7 slots are refused,
//      lineageConflict.
//   6. create_socket_group / delete_socket_group: natural-maximum defaults,
//      statSet by label, the lineage warning, undo exact, crash replay.
//   7. set_main_skill statSet: index and label, refusals, unchanged, undo
//      byte-identical (also with a gem of the same stat set content in another
//      group, after a what-if put a table back), export round trip, crash
//      replay; probe mainSkill.statSet and apply_changes give
//      set_main_skill's numbers.
//   8. Gem variants: levelChanged rows (probe, apply_changes), `add` with a
//      statSet, parity with the commit; undo exact.
//   9. End to end over MCP with game: 'poe2' (tags, list_skill_groups,
//      set_main_skill, find_optimal_links' slot cap, undo).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { deepStrictEqual } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildSession, EngineRestartedError, type SkillEditResult, type SkillGroupInfo } from '../src/build-session.js';
import { findOptimalLinks } from '../src/link-search.js';
import { slowWarning } from '../src/link-tradeoffs.js';
import type { ProbeRequest, ProbeResponse } from '../src/probe.js';
import { LuaBridge, type Stats } from '../src/lua-bridge.js';
import { TOOL_GAMES } from '../src/tool-registry.js';
import { UserError } from '../src/validation.js';
import { poe2FixtureXml, setupTestEnv } from './_skip.js';

const env = setupTestEnv('poe2');
const fixtureXml = poe2FixtureXml(env);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

const STATS = ['Life', 'CombinedDPS', 'TotalDPS', 'AverageDamage', 'Speed', 'TotalEHP', 'Mana', 'Spirit', 'SpiritUnreserved'];
const MAIN = 2;
const HERALD = 3;
const SKILL_TOOLS = [
  'list_skill_groups', 'get_skill_breakdown', 'lookup_gem', 'list_available_supports', 'swap_gem', 'compare_supports',
  'evaluate_gem_levels', 'find_optimal_links', 'create_socket_group', 'delete_socket_group', 'set_main_skill',
];

type ToolResult = { content?: Array<{ text?: string }>; isError?: boolean };

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/** The export's <Skills> section, byte for byte. */
function skillsXml(xml: string): string {
  const m = /<Skills\b[\s\S]*?<\/Skills>/.exec(xml);
  assert(m, 'export has no Skills section');
  return m[0];
}

/** Node lists and config lines sorted, the tree URL dropped: they follow Lua table order. */
function canonical(xml: string): string {
  const sortList = (list: string) => (list === '' ? '' : list.split(',').map(Number).sort((x, y) => x - y).join(','));
  return xml
    .replace(/ (nodes|strNodes|dexNodes|intNodes)="([\d,]*)"/g, (_m, attr: string, list: string) => ` ${attr}="${sortList(list)}"`)
    .replace(/<URL>[\s\S]*?<\/URL>/g, '<URL/>')
    .replace(/(<ConfigSet\b[^>]*>)([\s\S]*?)(<\/ConfigSet>)/g, (_m, open: string, body: string, close: string) =>
      open + body.split('\n').map((l) => l.trim()).filter(Boolean).sort().join('\n') + close);
}

/** `keys` (default: the STATS keys `actual` has) equal, bit exact. */
function assertSameStats(label: string, actual: Stats, expected: Stats, keys: string[] = STATS.filter((k) => k in actual)): void {
  assert(keys.length > 0, `${label}: no stats to compare`);
  for (const k of keys) {
    assert(Object.is(actual[k] ?? null, expected[k] ?? null), `${label}: ${k} ${String(actual[k])} != ${String(expected[k])}`);
  }
}

interface State {
  xml: string;
  stats: Stats;
  fingerprint: string[];
}

async function fingerprint(bridge: LuaBridge): Promise<string[]> {
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return fp.map((line) => line.replace(/table: 0x[0-9a-f]+/g, 'table'));
}

async function state(session: BuildSession, bridge: LuaBridge): Promise<State> {
  return { xml: await session.exportXML(), stats: await session.getStats(), fingerprint: await fingerprint(bridge) };
}

/** The skills section with each element's attributes sorted: another process writes them in another order. */
function crossProcessSkills(xml: string): string {
  return skillsXml(xml).replace(/<(\w+)((?:\s+[\w:]+="[^"]*")+)\s*(\/?)>/g, (_m, tag: string, attrs: string, end: string) =>
    `<${tag} ${[...attrs.matchAll(/[\w:]+="[^"]*"/g)].map((m) => m[0]).sort().join(' ')}${end}>`);
}

/** Where two texts first differ, for messages. */
function diffAt(a: string, b: string): string {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at ${i}: ${JSON.stringify(a.slice(Math.max(0, i - 120), i + 200))}
  vs ${JSON.stringify(b.slice(Math.max(0, i - 120), i + 200))}`;
}

/** Same stats, probe fingerprint, skills section byte for byte and the rest canonically. */
function assertSameState(label: string, actual: State, expected: State): void {
  assertSameStats(label, actual.stats, expected.stats, [...new Set([...Object.keys(actual.stats), ...Object.keys(expected.stats)])]);
  const [a, e] = [actual.fingerprint, expected.fingerprint];
  assert(JSON.stringify(a) === JSON.stringify(e), `${label}: probe fingerprint differs: ${a.find((l, i) => l !== e[i]) ?? `${a.length} vs ${e.length} lines`}`);
  assert(skillsXml(actual.xml) === skillsXml(expected.xml), `${label}: skills export differs ${diffAt(skillsXml(actual.xml), skillsXml(expected.xml))}`);
  assert(canonical(actual.xml) === canonical(expected.xml), `${label}: export differs`);
}

async function expectUserError(label: string, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected a UserError, got ${String(e)}`);
    assert(pattern.test((e as Error).message), `${label}: message ${JSON.stringify((e as Error).message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

/** A session on the fixture in PoB's re-read form (its own export loaded back). */
async function primedSession(bridge: LuaBridge): Promise<BuildSession> {
  const session = new BuildSession(bridge);
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  return session;
}

/** Kill the engine as a crash would; the next locked call restarts it, replays the journal and gives the notice. */
async function crashAndRestart(bridge: LuaBridge, session: BuildSession, label: string): Promise<void> {
  const pid = bridge.getPid();
  assert(pid !== undefined && bridge.isRunning(), `${label}: engine should be running`);
  process.kill(pid, 'SIGKILL');
  const end = Date.now() + 10_000;
  while (bridge.isRunning()) {
    if (Date.now() > end) throw new Error(`${label}: engine did not exit`);
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    await session.getStats();
  } catch (e) {
    assert(e instanceof EngineRestartedError && /build was restored/.test((e as Error).message), `${label}: expected the restart notice, got ${String(e)}`);
    return;
  }
  throw new Error(`${label}: no restart notice`);
}

/** Committed stats (all of STATS) through the probe's base read. */
async function committedStats(session: BuildSession): Promise<Stats> {
  return (await session.probe({ stats: STATS, variants: [] })).base;
}

async function group(session: BuildSession, index: number): Promise<SkillGroupInfo> {
  const g = (await session.listSkillGroups())[index - 1];
  assert(g, `group ${index} exists`);
  return g;
}

// PoB can add granted groups (e.g. Default Attack) after the fixture's three groups.
function createdIndex({ details }: SkillEditResult): number {
  const { index, group } = details;
  assert(typeof index === 'number' && index === (group as { index: number })?.index, `created group index: ${JSON.stringify(details)}`);
  return index;
}

/** Numbers of `changes` applied for real with setGem (then the skills put back exactly). */
async function setGemStats(session: BuildSession, bridge: LuaBridge, changes: Array<{ groupIndex: number; gemIndex: number; gemName: string; level?: number; quality?: number }>): Promise<Stats> {
  const snap = await session.snapshotSkills();
  try {
    for (const ch of changes) await bridge.send({ cmd: 'setGem', ...ch });
    return await committedStats(session);
  } finally {
    await session.restoreSkills(snap);
  }
}

// ---------------------------------------------------------------------------

async function test0FamilyPass(): Promise<void> {
  log("Test 0: find_optimal_links' family pass (mocked engine)");
  // Singles: A I +30, A II +20 (family A), B +10, C +5; A II with B gains 50 more. The pool keeps A I (the
  // better single of family A), so only the family pass finds [A II, B].
  const supports = [
    { name: 'A I', familyIds: ['A'] }, { name: 'A II', familyIds: ['A'] }, { name: 'B', familyIds: ['B'] }, { name: 'C', familyIds: ['C'] },
  ].map((x) => ({ ...x, naturalMaxLevel: 1, isAwakened: false }));
  const bonus: Record<string, number> = { 'A I': 30, 'A II': 20, B: 10, C: 5 };
  const seenGems: string[][] = [];
  const deps = {
    send: async <T>(command: object): Promise<T> => {
      const c = command as { cmd: string; name?: string };
      if (c.cmd === 'getGemByName') return { gem: { name: c.name, isSupport: c.name !== 'Act', tags: [] } } as T;
      if (c.cmd === 'getSocketGroups') {
        return { groups: [{ index: 1, label: '', slotName: '', enabled: true, isMainGroup: true, gems: [
          { index: 1, name: 'Act', isSupport: false, enabled: true, level: 20, quality: 0, statSet: 2, corruptLevel: 1 },
          { index: 2, name: 'B', isSupport: true, enabled: true, level: 1, quality: 0 },
        ] }] } as T;
      }
      if (c.cmd === 'getGroupActiveSkills') return { gems: [1] } as T;
      if (c.cmd === 'probe') return { supports, errors: [] } as T;
      throw new Error(`unexpected ${c.cmd}`);
    },
    probe: async (request: ProbeRequest): Promise<ProbeResponse> => ({
      base: { CombinedDPS: 100 },
      results: request.variants.map((v) => {
        const gems = v.gems ?? [];
        assert(gems[0]?.op === 'remove' && !gems.some((g) => g.op === 'clear'), `the active gem is kept: ${JSON.stringify(gems)}`);
        const names = gems.flatMap((g) => (g.op === 'add' ? [g.name] : []));
        seenGems.push(names);
        let dps = 100 + names.reduce((sum, n) => sum + (bonus[n] ?? 0), 0);
        if (names.includes('A II') && names.includes('B')) dps += 50;
        return { stats: { CombinedDPS: dps } };
      }),
    }),
  };
  const res = await findOptimalLinks(deps, { activeSkill: 'Act', supportSlots: 2, constraints: [], game: 'poe2' });
  assert(JSON.stringify([...res.bestCombination].sort()) === '["A II","B"]' && res.bestDPS === 180, `family pass: ${JSON.stringify(res.bestCombination)} ${res.bestDPS}`);
  assert((res.search.familySwapsEvaluated ?? 0) > 0 && res.search.method === 'exhaustive', `search: ${JSON.stringify(res.search)}`);
  assert(!res.singleSupportDPS.some((x) => x.name === 'A II'), 'the pool keeps one of family A');
  assert(!seenGems.some((names) => names.includes('A I') && names.includes('A II')), 'no combination holds two of one family');
  assert(res.bestGroup[0].corruptLevel === 1 && res.bestGroup[0].statSet === 2, `the kept active gem: ${JSON.stringify(res.bestGroup[0])}`);
  // PoE1 (no game): no family pass, the group is rebuilt (clear + add) as before.
  const poe1Deps = { ...deps, probe: async (request: ProbeRequest): Promise<ProbeResponse> => {
    assert(request.variants.every((v) => v.gems?.[0]?.op === 'clear'), 'PoE1 rebuilds the group');
    return { base: { CombinedDPS: 100 }, results: request.variants.map(() => ({ stats: { CombinedDPS: 100 } })) };
  } };
  const poe1 = await findOptimalLinks(poe1Deps, { activeSkill: 'Act', supportSlots: 2, constraints: [] });
  assert(poe1.search.familySwapsEvaluated === undefined, 'no family pass on PoE1');
  // A main group too big to keep the active gem within one variant's gem changes (19 removals + 2 adds > 20):
  // rebuilt with the active gem's level, quality and stat set, and a note.
  const big = Array.from({ length: 19 }, (_, i) => ({ index: i + 2, name: `X${i}`, isSupport: true, enabled: true, level: 1, quality: 0 }));
  const rebuiltDeps = {
    send: async <T>(command: object): Promise<T> => {
      if ((command as { cmd: string }).cmd !== 'getSocketGroups') return deps.send<T>(command);
      return { groups: [{ index: 1, label: '', slotName: '', enabled: true, isMainGroup: true, gems: [
        { index: 1, name: 'Act', isSupport: false, enabled: true, level: 18, quality: 7, statSet: 2, corruptLevel: 1 }, ...big,
      ] }] } as T;
    },
    probe: async (request: ProbeRequest): Promise<ProbeResponse> => {
      for (const v of request.variants) {
        const gems = v.gems ?? [];
        const act = gems[1];
        assert(gems[0]?.op === 'clear' && act?.op === 'add' && act.name === 'Act' && act.level === 18 && act.quality === 7 && act.statSet === 2, `rebuilt group: ${JSON.stringify(gems)}`);
      }
      return { base: { CombinedDPS: 100 }, results: request.variants.map(() => ({ stats: { CombinedDPS: 100 } })) };
    },
  };
  const rebuilt = await findOptimalLinks(rebuiltDeps, { activeSkill: 'Act', supportSlots: 2, constraints: [], game: 'poe2' });
  assert(/rebuilt: Act keeps its level, quality and stat set but not its corruption level \(\+1\)/.test(rebuilt.note ?? ''), `rebuilt note: ${rebuilt.note}`);
  assert(rebuilt.bestGroup[0].level === 18 && rebuilt.bestGroup[0].statSet === 2 && rebuilt.bestGroup[0].corruptLevel === undefined, `rebuilt bestGroup: ${JSON.stringify(rebuilt.bestGroup[0])}`);
  // 18 other gems + 2 adds = 20 changes: still kept (the locked supports count once).
  const fits = await findOptimalLinks({ ...rebuiltDeps, send: async <T>(command: object): Promise<T> => {
    if ((command as { cmd: string }).cmd !== 'getSocketGroups') return deps.send<T>(command);
    return { groups: [{ index: 1, label: '', slotName: '', enabled: true, isMainGroup: true, gems: [
      { index: 1, name: 'Act', isSupport: false, enabled: true, level: 18, quality: 7, statSet: 2 }, ...big.slice(0, 17), { index: 19, name: 'B', isSupport: true, enabled: true, level: 1, quality: 0 },
    ] }] } as T;
  }, probe: async (request: ProbeRequest): Promise<ProbeResponse> => {
    assert(request.variants.every((v) => v.gems?.[0]?.op === 'remove' && v.gems.length <= 20), 'kept within 20 changes');
    return { base: { CombinedDPS: 100 }, results: request.variants.map(() => ({ stats: { CombinedDPS: 100 } })) };
  } }, { activeSkill: 'Act', supportSlots: 2, constraints: ['B'], game: 'poe2' });
  assert(fits.note === undefined, `no note when kept: ${fits.note}`);
  // A disabled active gem: added again, enabled, at its level, quality and stat set, with a note.
  const disabled = await findOptimalLinks({ ...rebuiltDeps, send: async <T>(command: object): Promise<T> => {
    if ((command as { cmd: string }).cmd !== 'getSocketGroups') return deps.send<T>(command);
    return { groups: [{ index: 1, label: '', slotName: '', enabled: true, isMainGroup: true, gems: [
      { index: 1, name: 'Act', isSupport: false, enabled: false, level: 18, quality: 7, statSet: 2 },
    ] }] } as T;
  } }, { activeSkill: 'Act', supportSlots: 2, constraints: [], game: 'poe2' });
  // The ranking is by DPS alone: a winner that slows the skill down is flagged with its cause (B: speed 2 -> 0.1)
  // and the best combination that keeps the speed; the stats it changes are listed.
  const slowDeps = { ...deps, probe: async (request: ProbeRequest): Promise<ProbeResponse> => ({
    base: { CombinedDPS: 100, Speed: 2, ManaCost: 10 },
    results: request.variants.map((v) => {
      const names = (v.gems ?? []).flatMap((g) => (g.op === 'add' ? [g.name] : []));
      const slow = names.includes('B');
      return { stats: { CombinedDPS: 100 + names.reduce((sum, n) => sum + (bonus[n] ?? 0), 0) + (slow ? 500 : 0), Speed: slow ? 0.1 : 2, ManaCost: 10 + names.length, ...(slow ? { Cooldown: 10 } : {}) } };
    }),
  }) };
  const slow = await findOptimalLinks(slowDeps, { activeSkill: 'Act', supportSlots: 2, constraints: [], game: 'poe2' });
  assert(JSON.stringify(slow.bestCombination) === '["B","A I"]' && slow.warnings?.length === 1 && /^Act is used 0\.1 times per second .* 2 with the current group, because of B \(2 without it\)/.test(slow.warnings[0]), `slow winner: ${JSON.stringify(slow.warnings)}`);
  deepStrictEqual(slow.statChanges, { Speed: { before: 2, after: 0.1 }, Cooldown: { before: null, after: 10 }, ManaCost: { before: 10, after: 12 } });
  deepStrictEqual(slow.fasterAlternative, { combo: ['A I', 'C'], dps: 135, speed: 2 });
  assert(slow.topAlternatives[0].speed === 0.1, 'alternatives carry the speed');
  assert(res.warnings === undefined && res.fasterAlternative === undefined, 'no warning without a drop');
  // Two supports that slow the skill down together: removing either one alone already avoids the drop, so both are named.
  const together = slowWarning('Act', 'the current group', { Speed: 2 }, { Speed: 0.9 }, [
    { name: 'A', stats: { Speed: 1.2 } }, { name: 'B', stats: { Speed: 1.5 } }, { name: 'C', stats: { Speed: 0.9 } },
  ]);
  assert(/, because of A \(1\.2 without it\) and B \(1\.5 without it\)\./.test(together), `combined slowdown: ${together}`);
  assert(/Act is disabled in the main group, so it was evaluated enabled/.test(disabled.note ?? '') && disabled.bestGroup[0].level === 18 && disabled.bestGroup[0].quality === 7, `disabled active gem: ${disabled.note} ${JSON.stringify(disabled.bestGroup[0])}`);
  log('  ok');
}

async function test1GemData(bridge: LuaBridge): Promise<void> {
  log('Test 1: gem data, listings and the support list');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const { groups, warnings } = await session.listSkillGroupsReport();
  assert(warnings === undefined, `no skill warnings on the fixture: ${JSON.stringify(warnings)}`);
  const [la, pierce, attunement] = groups[MAIN - 1].gems;
  assert(la.name === 'Lightning Arrow' && la.statSet === 2 && JSON.stringify(la.statSets) === '["Projectile","Beam"]', `Lightning Arrow's stat sets: ${JSON.stringify(la)}`);
  assert(pierce.family === 'Pierce' && JSON.stringify(pierce.familyIds) === '["Pierce"]' && !pierce.superseded && pierce.statSets === undefined, `Pierce I: ${JSON.stringify(pierce)}`);
  assert(attunement.family === 'Lightning Attunement', `Lightning Attunement: ${JSON.stringify(attunement)}`);
  const herald = groups[HERALD - 1].gems[0];
  assert(herald.spiritReservation === 30 && herald.statSet === 1, `Herald of Thunder: ${JSON.stringify(herald)}`);

  const breakdown = await session.getSkillBreakdown(MAIN);
  assert(breakdown.isMainGroup && typeof breakdown.stats?.Spirit === 'number' && breakdown.stats?.SpiritReserved === 30, `breakdown stats: ${JSON.stringify(breakdown.stats)}`);
  assert((breakdown.activeGem as { statSet?: number } | null)?.statSet === 2, 'breakdown active gem stat set');

  const pierce2 = await session.getGemByName('Pierce II');
  assert(pierce2.isSupport && pierce2.tier === 2 && pierce2.family === 'Pierce' && pierce2.maxLevel === 1 && pierce2.isVaal === undefined && pierce2.isAwakened === undefined, `Pierce II: ${JSON.stringify(pierce2)}`);
  const lineage = await session.getGemByName("Garukhan's Resolve");
  assert(lineage.isLineage === true && lineage.isSupport, `lineage support: ${JSON.stringify(lineage)}`);
  const meta = await session.getGemByName('Cast on Critical');
  assert(meta.isMeta === true && !meta.isSupport && typeof meta.spiritReservation === 'number', `meta gem: ${JSON.stringify(meta)}`);
  const ball = await session.getGemByName('Ball Lightning');
  assert(ball.statSets?.length === 3 && ball.maxLevel === 40 && ball.naturalMaxLevel === 20, `Ball Lightning: ${JSON.stringify(ball)}`);
  const arrow = await session.getGemByName('Lightning Arrow');
  assert(arrow.weaponRequirements === 'Bow' && arrow.gemType === 'Attack', `Lightning Arrow data: ${JSON.stringify(arrow)}`);

  // lookup_gem's text: what PoB's gem tooltip says, without colour codes; a support's drawback is there.
  for (const [name, wanted] of [
    ['Hourglass', [/Cooldown Time: 10\.00 sec/, /Supported Skills have a Cooldown of 10 seconds/]],
    ['Lightning Arrow', [/^Projectile:$|^Beam:$/m, /Attack Damage/]],
    ['Essence Drain', [/Chaos Damage/]],
  ] as Array<[string, RegExp[]]>) {
    const gem = await session.getGemByName(name, true);
    const text = (gem.stats ?? []).join('\n');
    assert(gem.statsError === undefined && (gem.description?.length ?? 0) > 20 && wanted.every((re) => re.test(text)), `${name} text: ${JSON.stringify(gem)}`);
    assert([gem.description!, ...gem.stats!].every((l) => l.length <= 303 && !/\^\d|\^x[0-9A-F]{6}|\n/i.test(l)) && gem.stats!.length <= 40, `${name} lines: ${text}`);
  }
  assert(pierce2.description === undefined && pierce2.stats === undefined, 'gem text only when asked for');

  const all = await session.getAvailableSupports();
  assert(all.every((s) => s.description === undefined && s.stats === undefined), 'the support list stays short');
  const forArrow = await session.getAvailableSupports(undefined, false, 'Lightning Arrow');
  assert(forArrow.length > 0 && forArrow.length < all.length, `activeSkill filter: ${forArrow.length} of ${all.length}`);
  assert(forArrow.some((s) => s.name === 'Pierce II') && forArrow.every((s) => s.isSupport), 'Pierce II supports Lightning Arrow');
  assert(all.some((s) => s.family !== undefined && s.isLineage === true), 'supports carry families and the lineage flag');
  await expectUserError('includeAwakened', () => session.getAvailableSupports(undefined, true), /includeAwakened is PoE1 only/);
  assertSameState('after the reads', await state(session, bridge), base);
  log('  ok');
}

async function test2SwapGem(bridge: LuaBridge): Promise<void> {
  log('Test 2: swap_gem');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  // Lightning Arrow (level 20) replaced by Pierce II (one level): evaluated at level 1, reported.
  const toSupport = await session.swapGemWithDiff(MAIN, 1, 'Pierce II');
  assert(toSupport.levelChanged?.from === 20 && toSupport.levelChanged.to === 1 && /no level 20/.test(toSupport.note ?? ''), `levelChanged: ${JSON.stringify(toSupport.levelChanged)} ${toSupport.note}`);
  // Lightning Attunement (gem 3) -> Pierce II supersedes Pierce I (gem 2).
  const later = await session.swapGemWithDiff(MAIN, 3, 'Pierce II');
  assert(later.supersedes?.[0]?.index === 2 && later.supersedes[0].name === 'Pierce I' && later.supersededBy === undefined && /supersedes Pierce I/.test(later.note ?? ''), `supersedes: ${JSON.stringify(later.supersedes)} ${later.note}`);
  assert(later.levelChanged === undefined, 'level 1 is kept: no levelChanged');
  assertSameStats('swap_gem vs setGem (supersedes)', later.after, await setGemStats(session, bridge, [{ groupIndex: MAIN, gemIndex: 3, gemName: 'Pierce II' }]));
  // Pierce I (gem 2) -> Lightning Attunement: the later Lightning Attunement (gem 3) supersedes it.
  const earlier = await session.swapGemWithDiff(MAIN, 2, 'Lightning Attunement');
  assert(earlier.supersededBy?.[0]?.index === 3 && /does nothing there/.test(earlier.note ?? ''), `supersededBy: ${JSON.stringify(earlier.supersededBy)} ${earlier.note}`);
  assertSameStats('swap_gem vs setGem (superseded)', earlier.after, await setGemStats(session, bridge, [{ groupIndex: MAIN, gemIndex: 2, gemName: 'Lightning Attunement' }]));
  // Superseded is what PoB reports after a full recalculation.
  const snap = await session.snapshotSkills();
  await bridge.send({ cmd: 'setGem', groupIndex: MAIN, gemIndex: 3, gemName: 'Pierce II' });
  const g = await group(session, MAIN);
  assert(g.gems[1].superseded === true && !g.gems[2].superseded, `superseded flags: ${JSON.stringify(g.gems.map((x) => [x.name, x.superseded]))}`);
  await session.restoreSkills(snap);
  await expectUserError('a level the gem lacks', () => session.swapGemWithDiff(MAIN, 2, 'Pierce II', 5), /has no level 5/);
  assertSameState('after swap_gem', await state(session, bridge), base);
  log('  ok');
}

async function test3CompareSupports(bridge: LuaBridge): Promise<void> {
  log('Test 3: compare_supports');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const res = await session.compareSupports(MAIN, ['Pierce II', 'Chain I', 'Fork', 'Not A Real Gem']);
  const by = new Map(res.candidates.map((c) => [c.name, c]));
  for (const name of ['Pierce II', 'Chain I', 'Fork']) {
    const c = by.get(name);
    assert(c && c.error === null && typeof c.dps === 'number', `${name} evaluated (no level-20 refusal): ${JSON.stringify(c)}`);
  }
  assert(by.get('Not A Real Gem')?.error !== null, 'an unknown gem has its error');
  const p2 = by.get('Pierce II')!;
  assert(p2.replaces?.name === 'Pierce I' && p2.replaces.gemIndex === 2, `Pierce II replaces Pierce I: ${JSON.stringify(p2)}`);
  assert(by.get('Chain I')!.replaces === undefined, 'Chain I goes in the weakest support\'s place');
  assertSameStats('Pierce II in Pierce I\'s place vs setGem', { CombinedDPS: p2.dps }, await setGemStats(session, bridge, [{ groupIndex: MAIN, gemIndex: 2, gemName: 'Pierce II', quality: 0 }]), ['CombinedDPS']);
  const chain = by.get('Chain I')!;
  assertSameStats('Chain I in the weakest place vs setGem', { CombinedDPS: chain.dps }, await setGemStats(session, bridge, [{ groupIndex: MAIN, gemIndex: res.slotTested, gemName: 'Chain I', quality: 0 }]), ['CombinedDPS']);
  assertSameState('after compare_supports', await state(session, bridge), base);
  // Two Pierce supports in one group: the candidate goes in the place of the later one (the one PoB applies)
  // and supersedes the earlier one.
  const created = await session.createSocketGroup({ setAsMain: true, gems: [{ name: 'Lightning Arrow' }, { name: 'Pierce I' }, { name: 'Lightning Attunement' }, { name: 'Pierce III' }] });
  const groupIndex = createdIndex(created);
  const added = await group(session, groupIndex);
  assert(added.isMainGroup && added.gems[3]?.name === 'Pierce III', 'the returned index selects the new main group');
  const two = await session.compareSupports(groupIndex, ['Pierce II']);
  const p2b = two.candidates[0];
  assert(p2b.replaces?.name === 'Pierce III' && p2b.replaces.gemIndex === 4, `replaces the later Pierce: ${JSON.stringify(p2b)}`);
  assert(p2b.supersedes?.length === 1 && p2b.supersedes[0].name === 'Pierce I' && p2b.supersedes[0].gemIndex === 2, `supersedes the earlier one: ${JSON.stringify(p2b.supersedes)}`);
  assertSameStats('Pierce II in Pierce III\'s place vs setGem', { CombinedDPS: p2b.dps }, await setGemStats(session, bridge, [{ groupIndex, gemIndex: 4, gemName: 'Pierce II', quality: 0 }]), ['CombinedDPS']);
  await session.undoLastChange();
  assertSameState('after the two-Pierce group', await state(session, bridge), base);
  log('  ok');
}

async function test4GemLevels(bridge: LuaBridge): Promise<void> {
  log('Test 4: evaluate_gem_levels');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const arrow = await session.evaluateGemLevelReport(MAIN, 1);
  assert(JSON.stringify(arrow.scaling.map((s) => s.level)) === '[19,20,21,22,23,24]' && arrow.note === undefined, `levels: ${JSON.stringify(arrow.scaling.map((s) => s.level))}`);
  assert(arrow.scaling.every((s) => s.error === null && typeof s.dps === 'number'), `every level evaluated: ${JSON.stringify(arrow.scaling)}`);
  assert(arrow.scaling.find((s) => s.level === 20)?.dpsDelta === 0, 'the current level has no delta');
  const support = await session.evaluateGemLevelReport(MAIN, 2);
  assert(JSON.stringify(support.scaling.map((s) => s.level)) === '[1]' && /one level/.test(support.note ?? ''), `support: ${JSON.stringify(support)}`);
  const explicit = await session.evaluateGemLevelReport(MAIN, 1, [40, 41]);
  assert(explicit.scaling[0].error === null && /has no level 41/.test(explicit.scaling[1].error ?? ''), `explicit levels: ${JSON.stringify(explicit.scaling)}`);
  assertSameState('after evaluate_gem_levels', await state(session, bridge), base);
  log('  ok');
}

async function test5OptimalLinks(bridge: LuaBridge): Promise<void> {
  log('Test 5: find_optimal_links');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  // The group as it is (the active skill on its stat set) evaluates to the baseline.
  const same = await session.findOptimalLinks('Lightning Arrow', 2, ['Pierce I', 'Lightning Attunement']);
  assert(same.bestDPS === same.baselineDPS, `the group as it is: best ${same.bestDPS} vs baseline ${same.baselineDPS}`);
  assert(same.bestGroup[0].statSet === 2 && same.bestGroup[0].level === 20 && same.bestGroup[1].quality === 0, `bestGroup: ${JSON.stringify(same.bestGroup)}`);
  const res = await session.findOptimalLinks('Lightning Arrow', 3, ['Pierce I'], { topN: 12 });
  assert(res.bestCombination.length === 2 && !res.bestCombination.some((n) => /^Pierce /.test(n)), `no second Pierce: ${JSON.stringify(res.bestCombination)}`);
  const families = new Map<string, string[]>();
  for (const s of await session.getAvailableSupports()) families.set(s.name, s.familyIds ?? []);
  const clash = (names: string[]) => {
    const ids = names.flatMap((n) => families.get(n) ?? []);
    return new Set(ids).size !== ids.length;
  };
  for (const alt of res.topAlternatives) assert(!clash(['Pierce I', ...alt.combo]), `two of a family: ${JSON.stringify(alt.combo)}`);
  // Each member of the best combination is also tried as the other members of its family.
  const eligible = new Set((await session.getAvailableSupports(undefined, false, 'Lightning Arrow')).map((s) => s.name));
  const mates = (name: string) => [...eligible].filter((n) => n !== name && (families.get(n) ?? []).some((id) => (families.get(name) ?? []).includes(id)));
  const withAlternates = res.bestCombination.filter((n) => mates(n).length > 0);
  assert(withAlternates.length === 0 || (res.search.familySwapsEvaluated ?? 0) > 0, `family alternates tried: ${JSON.stringify(res.search)} for ${JSON.stringify(withAlternates)}`);
  assert(res.search.familySwapsEvaluated !== undefined, 'PoE2 reports familySwapsEvaluated');
  log(`  best ${JSON.stringify(res.bestCombination)}, ${res.search.combinationsEvaluated} combinations, ${res.search.familySwapsEvaluated} family swaps`);
  assert(!clash(res.singleSupportDPS.map((s) => s.name)), 'the pool keeps one of each family');
  assert(res.bestDPS >= res.singleSupportDPS[0].dps || res.bestCombination.length < 2, 'the best combination is at least the best single');
  await expectUserError('locked supports of one family', () => session.findOptimalLinks('Lightning Arrow', 3, ['Pierce I', 'Pierce II']), /same support family/);
  await expectUserError('a meta gem', () => session.findOptimalLinks('Cast on Critical', 2), /is a meta gem/);
  await expectUserError('7 slots', () => session.findOptimalLinks('Lightning Arrow', 6), /at most 6/);
  // A skill of another group is searched there and compared with its own DPS, as set_main_skill makes it.
  const other = createdIndex(await session.createSocketGroup({ gems: [{ name: 'Ball Lightning', level: 15 }, { name: 'Chain II' }] }));
  const withOther = await state(session, bridge);
  const own = await session.findOptimalLinks('Ball Lightning', 1, ['Hourglass'], { topN: 5 });
  const free = await session.findOptimalLinks('Ball Lightning', 2, [], { topN: 5 });
  // Not in the build: in place of the main group, with a note whose DPS the baseline is.
  const absent = await session.findOptimalLinks('Spark', 1, [], { topN: 5 });
  assertSameState('after find_optimal_links on another group', await state(session, bridge), withOther);
  const mainDPS = (await session.getStats()).CombinedDPS as number;
  await session.setMainSkill(other);
  const ownStats = await session.getStats();
  assert(own.mainGroup.index === other && own.bestGroup[0].level === 15 && own.baselineDPS === ownStats.CombinedDPS && own.baselineDPS !== mainDPS, `own baseline: ${JSON.stringify({ group: own.mainGroup, base: own.baselineDPS, own: ownStats.CombinedDPS, main: mainDPS })}`);
  assert(/^Ball Lightning is not the build's main skill/.test(own.note ?? ''), `own note: ${own.note}`);
  assert(own.warnings?.length === 1 && /because of Hourglass \(/.test(own.warnings[0]) && own.statChanges.Cooldown?.before === null && (own.statChanges.Speed?.after ?? 1) < (own.statChanges.Speed?.before ?? 0) / 2, `Hourglass: ${JSON.stringify([own.warnings, own.statChanges])}`);
  // The winner, committed in that group, has the reported DPS.
  const chain = (await group(session, other)).gems.find((g) => g.isSupport)!;
  await session.applyChanges({ gems: [{ op: 'remove', group: other, index: chain.index }, ...free.bestCombination.map((name) => ({ op: 'add' as const, group: other, name, level: 1, quality: 0 }))] });
  assert((await session.getStats()).CombinedDPS === free.bestDPS, `committed winner ${(await session.getStats()).CombinedDPS} vs ${free.bestDPS}`);
  for (let i = 0; i < 3; i++) await session.undoLastChange();
  assert(absent.mainGroup.index === MAIN && absent.baselineDPS === mainDPS && /^Spark is not an enabled skill/.test(absent.note ?? '') && absent.statChangesFrom === 'Spark with no supports', `absent skill: ${JSON.stringify([absent.note, absent.statChangesFrom])}`);
  // A lineage support another group already uses is flagged.
  const ice = await session.createSocketGroup({ gems: [{ name: 'Herald of Ice' }, { name: "Garukhan's Resolve" }] });
  const lineage = await session.findOptimalLinks('Lightning Arrow', 2, ["Garukhan's Resolve"]);
  assert(lineage.lineageConflict?.[0]?.name === "Garukhan's Resolve" && lineage.lineageConflict[0].groups[0] === createdIndex(ice), `lineageConflict: ${JSON.stringify(lineage.lineageConflict)}`);
  await session.undoLastChange();
  assertSameState('after find_optimal_links', await state(session, bridge), base);
  // A corrupted main gem (+1 level): the group as it is still evaluates to the baseline.
  const corrupted = fixtureXml.replace(
    /(<Gem nameSpec="Lightning Arrow"[^>]*?)corruptLevel="0"([^>]*?)corrupted="false"/,
    '$1corruptLevel="1"$2corrupted="true"',
  );
  assert(corrupted !== fixtureXml, 'the corrupted fixture differs');
  await session.loadBuild(corrupted);
  const corruptRow = (await group(session, MAIN)).gems[0];
  assert(corruptRow.corruptLevel === 1 && corruptRow.corrupted === true, `corrupted row: ${JSON.stringify(corruptRow)}`);
  const kept = await session.findOptimalLinks('Lightning Arrow', 2, ['Pierce I', 'Lightning Attunement']);
  assert(kept.bestDPS === kept.baselineDPS && kept.bestGroup[0].corruptLevel === 1 && kept.bestGroup[0].statSet === 2, `corrupted gem kept: ${JSON.stringify({ best: kept.bestDPS, base: kept.baselineDPS, group: kept.bestGroup[0] })}`);
  log('  ok');
}

async function test6SocketGroups(bridge: LuaBridge): Promise<void> {
  log('Test 6: create_socket_group / delete_socket_group');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const created = await session.createSocketGroup({ gems: [{ name: 'Ball Lightning', statSet: 'fire-infused' }, { name: 'Chain II' }], label: 'Balls' });
  const gems = (created.details.group as { gems: Array<{ name: string; level: number; statSet?: number }> }).gems;
  assert(gems[0].level === 20 && gems[0].statSet === 2 && gems[1].level === 1, `natural maximum defaults and the stat set: ${JSON.stringify(gems)}`);
  const listed = await group(session, createdIndex(created));
  assert(listed.gems[0].statSet === 2 && listed.gems[0].statSets?.[1] === 'Fire-Infused', `listed: ${JSON.stringify(listed.gems[0])}`);
  await expectUserError('a stat set the gem lacks', () => session.createSocketGroup({ gems: [{ name: 'Ball Lightning', statSet: 4 }] }), /statSet 4 is out of range: Ball Lightning has 3 stat set\(s\)/);
  await expectUserError('a stat set on a support', () => session.createSocketGroup({ gems: [{ name: 'Ball Lightning' }, { name: 'Chain II', statSet: 1 }] }), /active skill gems only/);
  await expectUserError('a level the gem lacks', () => session.createSocketGroup({ gems: [{ name: 'Chain II', level: 20 }] }), /has no level 20/);
  const afterCreate = await state(session, bridge);
  // Crash replay keeps the group and its stat set.
  await crashAndRestart(bridge, session, 'create_socket_group');
  const replayed = await state(session, bridge);
  assert(crossProcessSkills(replayed.xml) === crossProcessSkills(afterCreate.xml), `the replayed skills export ${diffAt(crossProcessSkills(replayed.xml), crossProcessSkills(afterCreate.xml))}`);
  assertSameStats('replayed stats', replayed.stats, afterCreate.stats);
  // A second Garukhan's Resolve: the lineage warning, gone once the group is deleted.
  const first = await session.createSocketGroup({ gems: [{ name: 'Herald of Ice' }, { name: "Garukhan's Resolve" }] });
  const second = await session.createSocketGroup({ gems: [{ name: 'Lightning Arrow' }, { name: "Garukhan's Resolve" }] });
  const warned = second.details.warnings as string[] | undefined;
  const conflict = `Garukhan's Resolve is a lineage support socketed 2 times (groups ${createdIndex(first)}, ${createdIndex(second)})`;
  assert(warned?.some((w) => w.includes(conflict)), `lineage warning: ${JSON.stringify(warned)}`);
  assert((await session.listSkillGroupsReport()).warnings?.length === 1, 'list_skill_groups warns too');
  const deleted = await session.deleteSocketGroup(createdIndex(second));
  assert(deleted.details.warnings === undefined, `no warning after the delete: ${JSON.stringify(deleted.details.warnings)}`);
  await session.undoLastChange();
  await session.undoLastChange();
  await session.undoLastChange();
  assertSameState('undo to the replayed group', await state(session, bridge), replayed);
  // Undo after the respawn has nothing for the create (the restart cleared undo): reload to the fixture.
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  // Another process: the fingerprint's config order and attribute orders may differ, the numbers may not.
  const reloaded = await state(session, bridge);
  assertSameStats('reloaded', reloaded.stats, base.stats, Object.keys(base.stats));
  assert(crossProcessSkills(reloaded.xml) === crossProcessSkills(base.xml), 'reloaded skills');
  // Undo of a create in the same process is exact.
  await session.createSocketGroup({ gems: [{ name: 'Ball Lightning', statSet: 3 }] });
  await session.undoLastChange();
  assertSameState('undo create_socket_group', await state(session, bridge), reloaded);
  // The two ordinary groups use slots. Supporting the granted Bow Shot does not.
  const attack = (await session.listSkillGroups()).find((g) => g.source === 'Default Attack');
  assert(attack?.gems[0].name === 'Bow Shot', 'PoB grants the bow default attack');
  await bridge.send({ cmd: 'addGem', groupIndex: attack.index, gemName: 'Pierce I' });
  for (let i = 0; i < 7; i++) await session.createSocketGroup({ gems: [{ name: 'Spark' }] });
  assert((await group(session, attack.index)).gems[1]?.name === 'Pierce I', 'the granted attack is supported');
  assert((await session.listSkillGroupsReport()).warnings === undefined, 'nine active skill gems fit');
  const over = await session.createSocketGroup({ gems: [{ name: 'Spark' }] });
  assert((over.details.warnings as string[])?.includes('10 skill groups use gem slots but the build has 9 skill slots'),
    `only active gems use slots: ${JSON.stringify(over.details.warnings)}`);
  log('  ok');
}

async function test7MainSkillStatSet(bridge: LuaBridge): Promise<void> {
  log('Test 7: set_main_skill statSet');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  // The probe first (calculator path), then the commit: same numbers.
  const probed = await session.probe({ stats: STATS, variants: [
    { mainSkill: { group: MAIN, statSet: 1 } },
    { mainSkill: { group: MAIN, statSet: 'PROJECTILE' } },
    { mainSkill: { group: MAIN, statSet: 3 } },
    { mainSkill: { group: HERALD, statSet: 'Bolt' } },
  ] });
  assert(!probed.results[0].error && !probed.results[1].error && !probed.results[3].error, `probe: ${JSON.stringify(probed.results.map((r) => r.error))}`);
  assert(probed.results[2].userError === true && /out of range: Lightning Arrow has 2 stat set\(s\): 1 "Projectile", 2 "Beam"/.test(probed.results[2].error ?? ''), `out of range: ${probed.results[2].error}`);
  assertSameState('after the probe', await state(session, bridge), base);
  const set = await session.setMainSkill(MAIN, undefined, 1);
  const chosen = set.details.statSet as { index: number; label: string; options: string[] };
  assert(chosen.index === 1 && chosen.label === 'Projectile' && chosen.options.length === 2 && set.unchanged === undefined, `set: ${JSON.stringify(set.details)}`);
  assertSameStats('probe vs set_main_skill', probed.results[0].stats, await committedStats(session));
  assertSameStats('label vs index', probed.results[1].stats, probed.results[0].stats);
  assert((await group(session, MAIN)).gems[0].statSet === 1, 'listed stat set');
  const again = await session.setMainSkill(MAIN, undefined, 'projectile');
  assert(again.unchanged === true && Object.keys(again.diff).length === 0, `unchanged: ${JSON.stringify(again.details)}`);
  await expectUserError('unknown label', () => session.setMainSkill(MAIN, undefined, 'Nope'), /"Nope" is not a stat set of Lightning Arrow: 1 "Projectile", 2 "Beam"/);
  await expectUserError('out of range', () => session.setMainSkill(MAIN, undefined, 3), /statSet 3 is out of range/);
  const afterSet = await state(session, bridge);
  // Export round trip keeps it.
  const exported = afterSet.xml;
  const other = new BuildSession(bridge);
  await other.loadBuild(exported);
  assert((await group(other, MAIN)).gems[0].statSet === 1, 'the export round trip keeps the stat set');
  assertSameStats('reloaded stats', await other.getStats(), afterSet.stats);
  // Back on the first session's build.
  await session.loadBuild(fixtureXml);
  await session.loadBuild(await session.exportXML());
  assertSameState('reloaded fixture', await state(session, bridge), base);
  await session.setMainSkill(MAIN, undefined, 'Projectile');
  // Undo gives the skills export back byte for byte.
  await session.undoLastChange();
  assertSameState('undo set_main_skill', await state(session, bridge), base);
  // A second Lightning Arrow on stat set 2 (the same table content as group 2's), a what-if that takes group 2's
  // table off and puts it back, then a commit and its undo: each gem gets its own table back, byte exact.
  const otherArrow = createdIndex(await session.createSocketGroup({ gems: [{ name: 'Lightning Arrow', statSet: 2 }] }));
  const twoTables = await state(session, bridge);
  const both = await session.probe({ stats: STATS, variants: [{ mainSkill: { group: MAIN, statSet: 1 } }, { mainSkill: { group: otherArrow, statSet: 1 } }] });
  assert(both.results.every((r) => !r.error), 'both Lightning Arrow stat set changes were evaluated');
  assertSameState('after the what-ifs on two same-content tables', await state(session, bridge), twoTables);
  await session.setMainSkill(MAIN, undefined, 1);
  await session.setMainSkill(otherArrow, undefined, 1);
  await session.undoLastChange();
  await session.undoLastChange();
  assertSameState('undo both stat set changes', await state(session, bridge), twoTables);
  await session.setMainSkill(otherArrow, undefined, 1);
  assert((await group(session, MAIN)).gems[0].statSet === 2, 'the original Lightning Arrow keeps its stat set when the other changes');
  await session.undoLastChange();
  await session.undoLastChange();
  assertSameState('undo the second Lightning Arrow', await state(session, bridge), base);
  // Another group with its stat set, then a crash replay.
  const herald = await session.setMainSkill(HERALD, 1, 'bolt');
  assert((herald.details.statSet as { index: number }).index === 2 && herald.details.mainSocketGroup === HERALD, `herald: ${JSON.stringify(herald.details)}`);
  assertSameStats('probe vs set_main_skill (another group)', probed.results[3].stats, await committedStats(session));
  const committed = await state(session, bridge);
  await crashAndRestart(bridge, session, 'set_main_skill statSet');
  const replayed = await state(session, bridge);
  assert(crossProcessSkills(replayed.xml) === crossProcessSkills(committed.xml), `the replayed skills export ${diffAt(crossProcessSkills(replayed.xml), crossProcessSkills(committed.xml))}`);
  assertSameStats('replayed stats', replayed.stats, committed.stats);
  // apply_changes with mainSkill.statSet: the probe's numbers, then undo exact.
  const before = await state(session, bridge);
  const variant = { mainSkill: { group: MAIN, statSet: 'Projectile' } };
  const [p] = (await session.probe({ stats: STATS, variants: [variant] })).results;
  const applied = await session.applyChanges(variant);
  assert(applied.statSet === 1, `apply_changes statSet: ${JSON.stringify(applied.statSet)}`);
  assertSameStats('probe vs apply_changes', p.stats, await committedStats(session));
  await session.undoLastChange();
  assertSameState('undo apply_changes', await state(session, bridge), before);
  log('  ok');
}

async function test8GemVariants(bridge: LuaBridge): Promise<void> {
  log('Test 8: gem variants (levelChanged, add with a stat set)');
  const session = await primedSession(bridge);
  const base = await state(session, bridge);
  const variants = [
    { gems: [{ op: 'set' as const, group: MAIN, index: 1, name: 'Pierce II' }] },
    { gems: [{ op: 'add' as const, group: HERALD, name: 'Ball Lightning', statSet: 'Ignited Ground' }], mainSkill: { group: HERALD, activeSkill: 2 } },
    { gems: [{ op: 'add' as const, group: HERALD, name: 'Chain I', statSet: 1 }] },
  ];
  const probed = await session.probe({ stats: STATS, variants });
  assert(probed.results[0].levelChanged?.[0]?.from === 20 && probed.results[0].levelChanged[0].to === 1, `levelChanged: ${JSON.stringify(probed.results[0])}`);
  assert(!probed.results[1].error, `add with a stat set: ${probed.results[1].error}`);
  assert(probed.results[2].userError === true && /active skill gems only/.test(probed.results[2].error ?? ''), `stat set on a support: ${probed.results[2].error}`);
  assertSameState('after the probe', await state(session, bridge), base);
  for (const i of [0, 1]) {
    const applied = await session.applyChanges(variants[i]);
    if (i === 0) assert(applied.levelChanged?.[0]?.to === 1, `apply_changes levelChanged: ${JSON.stringify(applied.levelChanged)}`);
    assertSameStats(`variant ${i}: probe vs apply_changes`, probed.results[i].stats, await committedStats(session));
    if (i === 1) {
      const g = await group(session, HERALD);
      assert(g.gems[1].name === 'Ball Lightning' && g.gems[1].statSet === 3, `committed stat set: ${JSON.stringify(g.gems[1])}`);
    }
    await session.undoLastChange();
    assertSameState(`undo variant ${i}`, await state(session, bridge), base);
  }
  log('  ok');
}

async function test9Mcp(): Promise<void> {
  log("Test 9: end to end over MCP with game: 'poe2'");
  for (const t of SKILL_TOOLS) assert(TOOL_GAMES[t] === 'both', `${t} is tagged both`);
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-poe2-skills-'));
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB2_PATH: env.paths.pobPath, LUAJIT_PATH: env.paths.luajitPath, POB_MCP_CONFIG_DIR: configDir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'pob-mcp-poe2-skills-test', version: '0.0.0' });
  await client.connect(transport);
  const raw = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
    const r = (await client.callTool({ name, arguments: { game: 'poe2', ...args } })) as ToolResult;
    return { text: r.content?.[0]?.text ?? '', isError: r.isError === true };
  };
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const r = await raw(name, args);
    if (r.isError) throw new Error(`${name}: ${r.text}`);
    return JSON.parse(r.text) as Record<string, any>;
  };
  try {
    const tools = (await client.listTools()).tools;
    for (const t of SKILL_TOOLS) {
      assert(tools.find((x) => x.name === t)?.description?.startsWith('[PoE1+PoE2]'), `${t} tag over MCP`);
    }
    const supports = 'list_available_supports';
    assert(tools.find((t) => t.name === supports)?.description?.slice(0, 100).includes('detail: "names"'), 'names view advertised');
    await call('load_build', { source: readFileSync(new URL('./fixtures/poe2/Release.xml', import.meta.url), 'utf8') });
    const before = await raw('export_build', { format: 'xml' });
    assert(!before.isError && before.text.includes('<PathOfBuilding2>'), 'native build export');
    const spark = { activeSkill: 'Spark' };
    const full = await raw(supports, spark);
    const compact = await raw(supports, { ...spark, detail: 'names' });
    assert(!full.isError && !compact.isError, 'Spark support views');
    const { count, supports: rows } = JSON.parse(full.text);
    assert(count === rows.length && count > 0 && rows.every((s: any) => s.isSupport), 'default returns full support records');
    deepStrictEqual(JSON.parse(compact.text), { count, supports: rows.map((s: any) => s.name) });
    const bytes = Buffer.byteLength(compact.text);
    log(`  Spark (${count} supports): ${Buffer.byteLength(full.text)} bytes full, ${bytes} names`);
    assert(bytes * 5 < Buffer.byteLength(full.text), 'names should save at least 80%');
    for (const detail of ['full', 'names']) {
      deepStrictEqual(await call(supports, { ...spark, detail, activeSkillTags: ['missing-tag'] }), { count: 0, supports: [] });
      const awakened = await raw(supports, { detail, includeAwakened: true });
      assert(awakened.isError && /includeAwakened is PoE1 only/.test(awakened.text), 'PoE2 refuses awakened supports');
      const invalid = await raw(supports, { detail, activeSkill: 'Pierce III', activeSkillTags: ['missing-tag'] });
      assert(invalid.isError && /not an active skill gem/.test(invalid.text), 'empty tag match still validates active skill');
    }
    deepStrictEqual(await raw('export_build', { format: 'xml' }), before);
    await call('load_build', { source: fixtureXml });
    const listed = await call('list_skill_groups');
    const attack = listed.groups.find((g: { source?: string }) => g.source === 'Default Attack');
    assert(attack?.activeGems[0].name === 'Bow Shot', 'list_skill_groups identifies the granted attack');
    const la = listed.groups[MAIN - 1].activeGems[0];
    assert(la.statSet === 2 && la.statSets?.[1] === 'Beam', `list_skill_groups: ${JSON.stringify(la)}`);
    assert(listed.groups[MAIN - 1].supportGems[0].family === 'Pierce', 'support family over MCP');
    const gem = await call('lookup_gem', { name: 'Pierce III' });
    assert(gem.tier === 3 && gem.game === undefined, `lookup_gem: ${JSON.stringify(gem)}`);
    // A skill only items grant is described, but is still no gem.
    const sigil = await call('lookup_gem', { name: 'sigil of power' });
    assert(sigil.name === 'Sigil of Power' && sigil.grantedSkill === true && sigil.grantedBy === 'item' && sigil.stats.length > 3, `lookup_gem: ${JSON.stringify(sigil)}`);
    const asGem = await raw('swap_gem', { skillGroupIndex: MAIN, gemIndex: 1, newGemName: 'Sigil of Power' });
    assert(asGem.isError && /Unrecognised gem name 'Sigil of Power'/.test(asGem.text), `swap_gem: ${asGem.text}`);
    const set = await call('set_main_skill', { group: MAIN, statSet: 'Projectile' });
    assert(set.status === 'set' && set.game === 'poe2' && set.statSet?.label === 'Projectile', `set_main_skill: ${JSON.stringify(set).slice(0, 300)}`);
    const same = await call('set_main_skill', { group: MAIN, statSet: 1 });
    assert(same.status === 'unchanged', `unchanged: ${JSON.stringify(same).slice(0, 300)}`);
    const undo = await call('undo_last_change');
    assert(undo.game === 'poe2', 'undo over MCP');
    assert((await call('list_skill_groups')).groups[MAIN - 1].activeGems[0].statSet === 2, 'undo restored the stat set');
    const links = await raw('find_optimal_links', { activeSkill: 'Lightning Arrow', availableSlots: 7 });
    assert(links.isError && /at most 6/.test(links.text), `find_optimal_links 7 slots: ${links.text}`);
    const levels = await call('evaluate_gem_levels', { skillGroupIndex: MAIN, gemIndex: 2 });
    assert(levels.count === 1 && /one level/.test(levels.note ?? ''), `evaluate_gem_levels: ${JSON.stringify(levels)}`);
    const swap = await call('swap_gem', { skillGroupIndex: MAIN, gemIndex: 1, newGemName: 'Pierce II' });
    assert(swap.levelChanged?.to === 1, `swap_gem: ${JSON.stringify(swap).slice(0, 300)}`);
    // PoE2 stat diffs use the PoE2 categories, `resources` (Spirit) included: deleting the
    // Herald of Thunder group frees its reserved Spirit.
    const del = await call('delete_socket_group', { group: HERALD });
    const spirit = del.diff?.resources?.SpiritUnreserved;
    assert(spirit && spirit.delta > 0, `delete_socket_group diff has resources.SpiritUnreserved: ${JSON.stringify(del.diff).slice(0, 400)}`);
    await call('undo_last_change');
  } finally {
    await client.close();
    rmSync(configDir, { recursive: true, force: true });
  }
  log('  ok');
}

async function main(): Promise<void> {
  // A bridge per test: the crash replay checks kill the engine, and three strikes open a bridge's breaker.
  await test0FamilyPass();
  for (const test of [test1GemData, test2SwapGem, test3CompareSupports, test4GemLevels, test5OptimalLinks, test6SocketGroups, test7MainSkillStatSet, test8GemVariants]) {
    const bridge = new LuaBridge(env.paths, 60_000, { game: 'poe2' });
    await bridge.start();
    try {
      await test(bridge);
    } finally {
      await bridge.shutdown();
    }
  }
  await test9Mcp();
  log('All PoE2 skill tests passed');
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
