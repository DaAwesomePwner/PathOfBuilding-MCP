import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TOOL_GAME_TAGS } from '../src/game.js';
import { BUILD_CHANGING_TOOLS, NOT_BUILD_CHANGING, TOOL_ANNOTATIONS, TOOL_GAMES } from '../src/tool-registry.js';
import { MAX_ITEM_TEXT } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

/** Most characters of JSON all listed tools / one tool may take. */
const MAX_DEFINITIONS = 100_000;
const MAX_DEFINITION = 8_000;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

interface ToolTextContent {
  type: 'text';
  text: string;
}

function extractText(result: unknown): string {
  const r = result as { content?: ToolTextContent[]; isError?: boolean };
  if (r.isError) {
    throw new Error(`Tool returned error: ${r.content?.[0]?.text ?? 'unknown'}`);
  }
  const text = r.content?.[0]?.text;
  if (typeof text !== 'string') throw new Error('Expected text content');
  return text;
}

async function main(): Promise<void> {
  const { paths, fixturePath } = setupTestEnv();
  const xml = readFileSync(fixturePath, 'utf8');

  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: {
      ...process.env,
      POB_PATH: paths.pobPath,
      LUAJIT_PATH: paths.luajitPath,
    } as Record<string, string>,
    stderr: 'inherit',
  });

  const client = new Client({ name: 'pob-mcp-test', version: '0.0.0' });

  try {
    log('Connecting MCP client...');
    await client.connect(transport);
    log('Connected');

    log('Listing tools');
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    log(`Tools: ${names.join(', ')}`);
    assert(names.includes('load_build'), 'load_build missing');
    assert(names.includes('get_stats'), 'get_stats missing');
    assert(names.includes('get_skill_breakdown'), 'get_skill_breakdown missing');
    assert(names.includes('list_equipped_items'), 'list_equipped_items missing');
    assert(names.includes('compare_builds'), 'compare_builds missing');

    log('Test 1: load_build (raw XML)');
    const loadResult = await client.callTool({
      name: 'load_build',
      arguments: { source: xml },
    });
    const loadParsed = JSON.parse(extractText(loadResult)) as Record<string, unknown>;
    assert(loadParsed.status === 'loaded', 'expected status loaded');
    assert(loadParsed.class === 'Witch', `expected Witch, got ${loadParsed.class}`);
    log(`PASS: ${loadParsed.class}/${loadParsed.ascendancy}/${loadParsed.level}`);

    log('Test 2: get_stats (all)');
    const statsResult = await client.callTool({
      name: 'get_stats',
      arguments: {},
    });
    const stats = JSON.parse(extractText(statsResult)) as Record<string, Record<string, unknown>>;
    assert(stats.offense, 'offense missing');
    assert(stats.defense, 'defense missing');
    assert(typeof stats.defense.Life === 'number' && (stats.defense.Life as number) > 0, 'Life should be > 0');
    assert(typeof stats.offense.CombinedDPS === 'number' && (stats.offense.CombinedDPS as number) > 0, 'CombinedDPS > 0');
    log(`PASS: Life=${stats.defense.Life}, CombinedDPS=${stats.offense.CombinedDPS}`);
    // Keys outside the bridge's default stat list come through the category mode too.
    assert(typeof stats.offense.Speed === 'number' && (stats.offense.Speed as number) > 0, 'offense.Speed missing');
    assert(typeof stats.offense.CritChance === 'number' && (stats.offense.CritChance as number) > 0, 'offense.CritChance missing');
    assert(typeof stats.defense.BlockChance === 'number' && (stats.defense.BlockChance as number) > 0, 'defense.BlockChance missing');
    assert(typeof stats.attributes?.Str === 'number' && typeof stats.attributes?.Int === 'number', 'attributes missing');
    assert(typeof stats.charges?.PowerChargesMax === 'number', 'charges.PowerChargesMax missing');
    log('PASS: category stats include keys outside the bridge default list');

    log('Test 3: get_stats (filtered to defense)');
    const defResult = await client.callTool({
      name: 'get_stats',
      arguments: { categories: ['defense'] },
    });
    const defStats = JSON.parse(extractText(defResult)) as Record<string, Record<string, unknown>>;
    assert(Object.keys(defStats).length === 1 && defStats.defense, 'expected only defense');
    log(`PASS: ${Object.keys(defStats.defense).length} defense stats`);

    log('Test 4: get_skill_breakdown (main)');
    const skillResult = await client.callTool({
      name: 'get_skill_breakdown',
      arguments: {},
    });
    const skill = JSON.parse(extractText(skillResult)) as {
      isMainGroup: boolean;
      gems: unknown[];
      activeGem?: { nameSpec?: string };
    };
    assert(skill.isMainGroup === true, 'expected main group');
    assert(Array.isArray(skill.gems) && skill.gems.length > 0, 'expected gems');
    log(`PASS: main skill = ${skill.activeGem?.nameSpec ?? '(unknown)'}, ${skill.gems.length} gems`);

    log('Test 5: list_equipped_items');
    const itemsResult = await client.callTool({
      name: 'list_equipped_items',
      arguments: {},
    });
    const items = JSON.parse(extractText(itemsResult)) as {
      count: number;
      items: Array<{ slot: string; rarity?: string; baseName?: string }>;
    };
    assert(items.count > 0, 'expected at least one equipped item');
    const slots = new Set(items.items.map((i) => i.slot));
    for (const expected of ['Weapon 1', 'Body Armour', 'Helmet', 'Boots', 'Ring 1', 'Ring 2']) {
      assert(slots.has(expected), `missing slot ${expected}`);
    }
    log(`PASS: ${items.count} items across ${slots.size} slots`);

    log('Test 6: load_build with invalid input (error path)');
    const badResult = await client.callTool({
      name: 'load_build',
      arguments: { source: '<not-valid>' },
    });
    const bad = badResult as { isError?: boolean; content?: ToolTextContent[] };
    assert(bad.isError === true, 'expected error response');
    log(`PASS: error reported = ${bad.content?.[0]?.text}`);

    log('Test 7: build code round-trip via load_build');
    const { deflateRawSync } = await import('zlib');
    const code = deflateRawSync(Buffer.from(xml, 'utf8'))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const codeResult = await client.callTool({
      name: 'load_build',
      arguments: { source: code },
    });
    const codeParsed = JSON.parse(extractText(codeResult)) as { class?: string };
    assert(codeParsed.class === 'Witch', 'build code load failed');
    log('PASS: build code load');

    log('Test 8: tool annotations');
    const annotated = new Map(tools.tools.map((t) => [t.name, t.annotations]));
    assert(
      JSON.stringify(names) === JSON.stringify(Object.keys(TOOL_ANNOTATIONS).sort()),
      `registered tools and TOOL_ANNOTATIONS differ: ${names.filter((n) => !(n in TOOL_ANNOTATIONS))} / ${Object.keys(TOOL_ANNOTATIONS).filter((n) => !names.includes(n))}`,
    );
    for (const name of names) {
      const a = annotated.get(name);
      assert(a && typeof a.readOnlyHint === 'boolean' && typeof a.destructiveHint === 'boolean', `${name}: missing annotations`);
    }
    for (const name of ['get_stats', 'evaluate_changes', 'stat_weights', 'suggest_upgrades', 'simulate_passive_change', 'find_best_next_nodes', 'plan_passive_points', 'plan_respec', 'swap_gem', 'compare_items', 'get_passive_tree', 'preview_passive_tree']) {
      assert(annotated.get(name)?.readOnlyHint === true && annotated.get(name)?.destructiveHint === false, `${name} should be read-only`);
    }
    for (const name of ['load_build', 'reset_build', 'configure_pob_path', 'reload_engine']) {
      assert(annotated.get(name)?.readOnlyHint === false && annotated.get(name)?.destructiveHint === true, `${name} should be destructive`);
    }
    assert(annotated.get('reset_build')?.idempotentHint === true, 'reset_build is idempotent');
    assert(annotated.get('load_build')?.openWorldHint === true, 'load_build may fetch a URL');
    assert(annotated.get('compare_builds')?.readOnlyHint === true && annotated.get('compare_builds')?.openWorldHint === true,
      'compare_builds is read-only and may fetch a URL');
    for (const name of ['swap_item', 'unequip_item', 'set_weapon_set', 'set_config', 'convert_tree_to_latest', 'allocate_nodes', 'deallocate_nodes', 'apply_changes', 'create_socket_group', 'delete_socket_group', 'set_main_skill']) {
      assert(annotated.get(name)?.readOnlyHint === false && annotated.get(name)?.destructiveHint === false, `${name} is an undoable change`);
    }
    // undo_last_change discards a change that cannot be redone.
    assert(annotated.get('undo_last_change')?.readOnlyHint === false && annotated.get('undo_last_change')?.destructiveHint === true,
      'undo_last_change should be destructive');
    log(`PASS: ${names.length} tools annotated`);

    log('Test 8b: game tags and the game argument');
    assert(
      JSON.stringify(names) === JSON.stringify(Object.keys(TOOL_GAMES).sort()),
      `registered tools and TOOL_GAMES differ: ${names.filter((n) => !(n in TOOL_GAMES))} / ${Object.keys(TOOL_GAMES).filter((n) => !names.includes(n))}`,
    );
    // Tools without an engine (and without a game argument of their own).
    // list_samples and list_scenarios are plain tools whose own optional `game` filters the list.
    const noGameArg = new Set(['remove_sample_builds']);
    for (const t of tools.tools) {
      const tag = TOOL_GAME_TAGS[TOOL_GAMES[t.name]];
      assert(t.description?.startsWith(`${tag} `), `${t.name}: description does not start with ${tag}`);
      const game = (t.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)?.game;
      if (noGameArg.has(t.name)) assert(game === undefined, `${t.name}: unexpected game argument`);
      else {
        assert(JSON.stringify(game?.enum) === JSON.stringify(['poe1', 'poe2']), `${t.name}: missing the game argument`);
        assert(!(t.inputSchema.required ?? []).includes('game'), `${t.name}: game must be optional`);
      }
    }
    // Every tool runs on both games except set_attribute_nodes (PoE2's attribute nodes).
    const notBoth = names.filter((n) => TOOL_GAMES[n] !== 'both');
    assert(JSON.stringify(notBoth) === JSON.stringify(['set_attribute_nodes']) && TOOL_GAMES.set_attribute_nodes === 'poe2',
      `tools not tagged both: ${notBoth.map((n) => `${n}=${TOOL_GAMES[n]}`).join(', ')}`);
    log(`PASS: ${names.length} tools tagged`);

    log('Test 8c: every tool that may write is classified as build-changing or not');
    for (const name of names) {
      const changes = BUILD_CHANGING_TOOLS.has(name);
      const other = NOT_BUILD_CHANGING.has(name);
      if (annotated.get(name)?.readOnlyHint === true) assert(!changes && !other, `${name} is read-only but classified as writing`);
      else assert(changes !== other, `${name}: list it in exactly one of BUILD_CHANGING_TOOLS / NOT_BUILD_CHANGING`);
    }
    for (const n of [...BUILD_CHANGING_TOOLS, ...NOT_BUILD_CHANGING]) assert(names.includes(n), `${n} is classified but not registered`);
    for (const n of ['add_sample_builds', 'snapshot_and_compare']) assert(!BUILD_CHANGING_TOOLS.has(n), `${n} does not change the build`);
    log(`PASS: ${BUILD_CHANGING_TOOLS.size} build-changing tools`);

    log('Test 8d: size of the tool definitions (every client loads all of them into the model context)');
    const definitionSizes = tools.tools.map((t) => ({ name: t.name, size: JSON.stringify(t).length })).sort((a, b) => b.size - a.size);
    const definitionTotal = definitionSizes.reduce((sum, t) => sum + t.size, 0);
    const largest = definitionSizes.slice(0, 5).map((t) => `${t.name} ${t.size}`).join(', ');
    const shorten = 'Shorten descriptions instead of raising the limit: keep what the tool does, when to use it rather than its neighbour, whether it changes the build, ' +
      'value formats, defaults, one-game arguments and results that are easy to misread; move the rest to the tool catalog in README.md / GETTING_STARTED.md.';
    assert(definitionTotal <= MAX_DEFINITIONS, `the tool definitions take ${definitionTotal} characters (at most ${MAX_DEFINITIONS}; largest: ${largest}). ${shorten}`);
    assert(definitionSizes[0].size <= MAX_DEFINITION, `${definitionSizes[0].name}: its definition takes ${definitionSizes[0].size} characters (at most ${MAX_DEFINITION}). ${shorten}`);
    const committed = 'Changes the build; undo_last_change reverts it.';
    for (const t of tools.tools) {
      const undoable = BUILD_CHANGING_TOOLS.has(t.name) && !['load_build', 'new_build', 'reset_build', 'undo_last_change'].includes(t.name);
      assert(t.description!.includes(committed) === undoable, `${t.name}: its description must ${undoable ? '' : 'not '}say "${committed}"`);
    }
    log(`PASS: ${definitionTotal} characters in all; largest: ${largest}`);

    log('Test 9: compact JSON output');
    const statsText = extractText(await client.callTool({ name: 'get_stats', arguments: {} }));
    assert(!statsText.includes('\n') && statsText === JSON.stringify(JSON.parse(statsText)), 'get_stats output is not compact JSON');
    log('PASS: no pretty-printing');

    log('Test 10: payload sizes (before = the full shape pretty-printed, as the server returned it before)');
    const text = async (name: string, args: Record<string, unknown> = {}): Promise<string> =>
      extractText(await client.callTool({ name, arguments: args }));
    const selected = JSON.parse(await text('set_weapon_set', { weaponSet: 2 }));
    assert(selected.selectedWeaponSet === 2 && selected.effectiveWeaponSet === 2 && selected.unchanged === false &&
      selected.diff && selected.undo, 'set_weapon_set returns selection and diff');
    const off = JSON.parse(await text('list_equipped_items')).items.find((i: { slot: string }) => i.slot === 'Weapon 2');
    assert(off.weaponSet === 1 && off.active === false && off.note.includes('uses weapon set 2'), 'inactive off-hand over MCP');
    const listing = JSON.parse(await text('list_valid_slots'));
    const empty = listing.slots.find((s: { slot: string }) => s.slot === 'Weapon 2 Swap');
    assert(listing.effectiveWeaponSet === 2 && listing.selectedWeaponSet === 2 && empty.active === true &&
      empty.weaponSet === 2 && !empty.occupied, 'empty active off-hand over MCP');
    assert(JSON.parse(await text('set_weapon_set', { weaponSet: 2 })).unchanged === true, 'unchanged over MCP');
    await text('undo_last_change');
    assert(JSON.parse(await text('list_equipped_items')).selectedWeaponSet === 1, 'one selection undo over MCP');
    const pretty = (t: string): number => JSON.stringify(JSON.parse(t), null, 2).length;
    const sizes: Array<{ tool: string; before: number; after: number; min: number }> = [
      { tool: 'get_passive_tree', before: pretty(await text('get_passive_tree', { detail: 'full' })), after: (await text('get_passive_tree')).length, min: 3 },
      { tool: 'list_equipped_items', before: pretty(await text('list_equipped_items', { detail: 'full' })), after: (await text('list_equipped_items')).length, min: 3 },
      { tool: 'list_skill_groups', before: pretty(await text('list_skill_groups', { detail: 'full' })), after: (await text('list_skill_groups')).length, min: 2 },
    ];
    for (const s of sizes) {
      log(`   ${s.tool}: ${s.before} -> ${s.after} bytes (${(s.before / s.after).toFixed(1)}x smaller)`);
      assert(s.before >= s.min * s.after, `${s.tool}: default is only ${(s.before / s.after).toFixed(1)}x smaller (want ${s.min}x)`);
    }
    const fullItems = JSON.parse(await text('list_equipped_items', { detail: 'full' })) as { items: Array<{ slot: string; raw?: string; explicits: Array<{ line: string; crafted: boolean }> }> };
    const compactItems = JSON.parse(await text('list_equipped_items')) as { items: Array<{ slot: string; raw?: string; explicits: Array<{ line: string; crafted?: boolean }> }> };
    const withText = JSON.parse(await text('list_equipped_items', { includeItemText: true })) as { items: Array<{ slot: string; raw?: string }> };
    assert(fullItems.items.every((i) => typeof i.raw === 'string') && compactItems.items.every((i) => i.raw === undefined), 'raw only with detail full');
    assert(withText.items.every((i, n) => i.raw === fullItems.items[n].raw), 'includeItemText adds the same raw text');
    fullItems.items.forEach((item, n) => {
      const lines = compactItems.items[n].explicits;
      assert(JSON.stringify(lines.map((l) => l.line)) === JSON.stringify(item.explicits.map((l) => l.line)), `${item.slot}: explicit lines differ`);
      assert(lines.every((l, k) => (l.crafted === true) === item.explicits[k].crafted), `${item.slot}: crafted flags differ`);
    });
    const groupsCompact = JSON.parse(await text('list_skill_groups')) as { groups: Array<{ supportGems: Array<Record<string, unknown>> }> };
    assert(groupsCompact.groups.every((g) => g.supportGems.every((s) => typeof s.index === 'number' && typeof s.name === 'string' && !('gemId' in s))), 'compact gems');
    log('PASS: compact defaults, full shape on request');

    log('Test 11: get_stats with a stats filter');
    const all = JSON.parse(statsText) as Record<string, Record<string, unknown>>;
    const picked = JSON.parse(await text('get_stats', { stats: ['CombinedDPS', 'Life', 'NotARealStat'] })) as { stats: Record<string, unknown> };
    assert(JSON.stringify(Object.keys(picked.stats)) === '["CombinedDPS","Life","NotARealStat"]', `keys ${Object.keys(picked.stats)}`);
    assert(picked.stats.CombinedDPS === all.offense.CombinedDPS && picked.stats.Life === all.defense.Life, 'filtered values match');
    assert(picked.stats.NotARealStat === null, 'unknown stat is null');
    log('PASS');

    log('Test 12: evaluate_changes through MCP');
    const xmlBefore = await text('export_build', { format: 'xml' });
    const evaluated = JSON.parse(await text('evaluate_changes', {
      variants: [
        { label: 'boss', config: { enemyIsBoss: 'Pinnacle' } },
        { label: 'charges', config: { usePowerCharges: true } },
        { label: 'bad', allocate: ['Not A Real Passive Node'] },
      ],
      stats: ['CombinedDPS', 'Life'],
    })) as { base: Record<string, number>; results: Array<{ label: string; error?: string; delta?: Record<string, number> }> };
    assert(evaluated.results.length === 3 && evaluated.results[2].label === 'bad' && evaluated.results[2].error, 'refused variant listed last');
    assert(evaluated.results[0].delta!.CombinedDPS >= evaluated.results[1].delta!.CombinedDPS, 'ranked by CombinedDPS');
    assert((await text('export_build', { format: 'xml' })) === xmlBefore, 'evaluate_changes changed the build');
    log(`PASS: ${evaluated.results.map((r) => `${r.label}=${r.delta?.CombinedDPS ?? r.error}`).join(', ')}`);

    log('Test 12b: plan_passive_points / plan_respec through MCP');
    const plan = JSON.parse(await text('plan_passive_points', { points: 1 })) as {
      steps: Array<{ node: { id: number } }>;
      applyChanges: { allocate: number[] };
    };
    assert(plan.steps.length === 1 && plan.applyChanges.allocate.includes(plan.steps[0].node.id), `plan_passive_points: ${JSON.stringify(plan)}`);
    const current = (JSON.parse(await text('get_passive_tree')) as { allocatedNodes: Array<{ id: number }> }).allocatedNodes.map((n) => n.id);
    const respec = JSON.parse(await text('plan_respec', { target: [...current, plan.steps[0].node.id] })) as {
      unchanged: boolean;
      addedCount: number;
      points: { net: number };
      applyChanges?: { allocate?: number[] };
    };
    assert(!respec.unchanged && respec.addedCount >= 1 && respec.points.net === respec.addedCount && respec.applyChanges?.allocate?.length === respec.addedCount,
      `plan_respec: ${JSON.stringify(respec)}`);
    assert((await text('export_build', { format: 'xml' })) === xmlBefore, 'plan tools changed the build');
    assert(((await client.callTool({ name: 'plan_passive_points', arguments: { points: 41 } })) as { isError?: boolean }).isError === true, 'plan_passive_points with 41 points should be refused');
    log('PASS');

    log('Test 13: input bounds');
    const refused = async (name: string, args: Record<string, unknown>, what: string): Promise<void> => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: ToolTextContent[] };
      assert(r.isError === true, `${what} should be refused`);
    };
    const ids51 = Array.from({ length: 51 }, (_, i) => i + 1);
    const ring = 'Rarity: RARE\nBound Ring\nCoral Ring\n+30 to maximum Life';
    await refused('evaluate_changes', { variants: [{ allocate: ids51 }] }, 'evaluate_changes with 51 nodes to allocate');
    await refused('evaluate_changes', { variants: [{ deallocate: ids51 }] }, 'evaluate_changes with 51 nodes to deallocate');
    await refused('evaluate_changes', { variants: [{ items: Array.from({ length: 11 }, () => ({ slot: 'Ring 1', itemText: ring })) }] }, '11 items');
    // An item text over the limit refuses its own variant only.
    const overLong = JSON.parse(await text('evaluate_changes', {
      variants: [ring + '\n' + 'filler line\n'.repeat(MAX_ITEM_TEXT / 12), ring].map((itemText) => ({ items: [{ slot: 'Ring 1', itemText }] })),
    })) as { evaluated: number; results: Array<{ index: number; error?: string; userError?: boolean }> };
    assert(overLong.evaluated === 1 && overLong.results[1].index === 0 && overLong.results[1].userError === true && /too long/.test(overLong.results[1].error ?? ''),
      `item text over the limit: ${JSON.stringify(overLong)}`);
    await refused('evaluate_changes', { variants: [{ gems: Array.from({ length: 21 }, () => ({ op: 'remove', group: 1, index: 1 })) }] }, '21 gem changes');
    await refused('evaluate_changes', { variants: [{ label: 'x'.repeat(101) }] }, 'a 101-character label');
    await refused('evaluate_changes', { variants: [{ config: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, true])) }] }, '51 config keys');
    await refused('simulate_passive_change', { allocate: ids51 }, 'simulate_passive_change with 51 nodes');
    const atBounds = JSON.parse(await text('evaluate_changes', {
      variants: [{ label: 'x'.repeat(100), items: [{ slot: 'Ring 1', itemText: ring }], gems: [], config: { usePowerCharges: true } }],
    })) as { results: Array<{ error?: string }> };
    assert(atBounds.results[0].error === undefined, `a variant within the bounds failed: ${atBounds.results[0].error}`);
    assert((await text('export_build', { format: 'xml' })) === xmlBefore, 'bounds checks changed the build');
    log('PASS: oversized inputs refused');

    log('Test 14: compare_builds through MCP (the loaded build against its own export)');
    const ownCode = await text('export_build', { format: 'code' });
    const compared = JSON.parse(await text('compare_builds', { source: ownCode })) as {
      a: string; meta: { differs: string[] }; stats: Record<string, { a: number; b: number; delta: number }>;
      tree: { onlyA: object; onlyB: object }; items: { changed: unknown[]; onlyA: unknown[]; onlyB: unknown[] };
    };
    assert(compared.a === 'loaded build' && compared.meta.differs.length === 0, `meta: ${JSON.stringify(compared.meta)}`);
    assert(compared.stats.CombinedDPS.delta === 0 && compared.stats.Life.delta === 0, `stats: ${JSON.stringify(compared.stats)}`);
    assert(JSON.stringify(compared.tree.onlyA) === '{}' && JSON.stringify(compared.tree.onlyB) === '{}', 'tree differs');
    assert(compared.items.changed.length === 0 && compared.items.onlyA.length === 0 && compared.items.onlyB.length === 0, 'items differ');
    assert((await text('export_build', { format: 'xml' })) === xmlBefore, 'compare_builds changed the build');
    const badCompare = (await client.callTool({ name: 'compare_builds', arguments: { source: 'not a build' } })) as {
      isError?: boolean; content?: ToolTextContent[];
    };
    const badText = badCompare.content?.[0]?.text ?? '';
    assert(badCompare.isError === true && /^source: /.test(badText), `bad source: ${badText}`);
    log('PASS: compare_builds');

    log('Test 14b: item data tools through MCP');
    for (const name of ['search_items', 'get_item_text', 'list_item_mods', 'build_item', 'find_best_for_slot']) {
      assert(annotated.get(name)?.readOnlyHint === true && annotated.get(name)?.destructiveHint === false, `${name} should be read-only`);
    }
    const found = JSON.parse(await text('search_items', { query: 'Vaal Regalia', kind: 'base', limit: 1 })) as { results: Array<{ name: string }> };
    assert(found.results[0]?.name === 'Vaal Regalia', `search_items: ${JSON.stringify(found)}`);
    const listed = JSON.parse(await text('list_item_mods', { base: 'Vaal Regalia', query: 'maximum life', limit: 2 })) as { mods: Array<{ id: string }> };
    assert(listed.mods.length === 2, `list_item_mods: ${JSON.stringify(listed)}`);
    const built = JSON.parse(await text('build_item', { base: 'Vaal Regalia', mods: ['+110 to maximum Life'], crafted: ['+20% to Fire Resistance'] })) as { text: string };
    const uniqueText = (JSON.parse(await text('get_item_text', { unique: "Kaom's Heart" })) as { text: string }).text;
    const viaMcp = JSON.parse(await text('compare_items', { slot: 'Body Armour', items: [built.text, uniqueText] })) as { candidates: Array<{ error: string | null }> };
    assert(viaMcp.candidates.every((c) => c.error === null), `compare_items took the item data texts: ${JSON.stringify(viaMcp.candidates)}`);
    await refused('build_item', { base: 'Vaal Regalia', name: 'Two\nLines' }, 'a two-line item name');
    await refused('build_item', { base: 'Vaal Regalia', mods: ['LocalIncreasedPhysicalDamagePercent1'] }, 'a mod that cannot roll');
    await refused('get_item_text', { unique: "Kaom's Heart", base: 'Vaal Regalia' }, 'unique and base together');
    const anoints = JSON.parse(await text('find_best_for_slot', { slot: 'Amulet', kind: 'anoint', query: 'energy shield', limit: 1 })) as { results: Array<{ name: string; delta: number }> };
    const anointed = JSON.parse(await text('get_item_text', { slot: 'Amulet', anoint: anoints.results[0].name })) as { text: string };
    const anointRow = JSON.parse(await text('evaluate_changes', { variants: [{ items: [{ slot: 'Amulet', itemText: anointed.text }] }] })) as { results: Array<{ delta: { CombinedDPS: number } }> };
    assert(Math.abs(anointRow.results[0].delta.CombinedDPS - anoints.results[0].delta) < 0.011, `find_best_for_slot anoint: ${JSON.stringify([anoints.results[0], anointRow.results[0]])}`);
    await refused('find_best_for_slot', { slot: 'Ring 1', kind: 'anoint' }, 'a ring to anoint');
    await refused('get_item_text', { anoint: 'Tranquility' }, 'an anoint without its slot');
    assert((await text('export_build', { format: 'xml' })) === xmlBefore, 'item data tools changed the build');
    log('PASS: item data tools');

    log('Test 15: masteries and mainSkill through MCP (ConvertTreeMasteries.xml)');
    await text('load_build', { source: readFileSync(path.join(path.dirname(fixturePath), 'ConvertTreeMasteries.xml'), 'utf8') });
    const mBefore = await text('export_build', { format: 'xml' });
    const tree = JSON.parse(await text('get_passive_tree', { masteries: [2841] })) as {
      allocatedNodes: Array<{ id: number; type: string; effect?: number; stats?: string[] }>;
      masteryOptions: Array<{ id: number; allocated: boolean; effect?: number; options: Array<{ effect: number; stats: string; takenBy?: number }> }>;
    };
    const lifeNode = tree.allocatedNodes.find((n) => n.id === 2841);
    assert(lifeNode && lifeNode.effect === 64381 && (lifeNode.stats ?? []).length > 0, `allocated mastery carries its effect: ${JSON.stringify(lifeNode)}`);
    const opt = tree.masteryOptions[0];
    assert(opt.id === 2841 && opt.allocated && opt.effect === 64381 && opt.options.length >= 4, `masteryOptions: ${JSON.stringify(tree.masteryOptions)}`);
    const freeEffect = opt.options.find((o) => o.takenBy === undefined && o.effect !== opt.effect)!;
    const mEval = JSON.parse(await text('evaluate_changes', {
      variants: [
        { label: 'mastery', masteries: [{ node: 2841, effect: freeEffect.effect }] },
        { label: 'skill', mainSkill: { group: 2, activeSkill: 2 } },
        { label: 'taken', masteries: [{ node: 2841, effect: opt.options.find((o) => o.takenBy !== undefined)!.effect }] },
      ],
    })) as { results: Array<{ label: string; error?: string; userError?: boolean; fallback?: boolean }> };
    const byLabel = new Map(mEval.results.map((r) => [r.label, r]));
    assert(!byLabel.get('mastery')!.error && !byLabel.get('skill')!.error && !byLabel.get('mastery')!.fallback, `evaluate: ${JSON.stringify(mEval.results)}`);
    assert(byLabel.get('taken')!.userError === true && /already chosen/.test(byLabel.get('taken')!.error ?? ''), 'a taken effect is refused per variant');
    assert((await text('export_build', { format: 'xml' })) === mBefore, 'evaluate_changes changed the build');
    const allocated = JSON.parse(await text('allocate_nodes', { masteries: [{ node: 2841, effect: freeEffect.stats }] })) as {
      status: string; masteries: Array<{ id: number; effect: number; previousEffect?: number }>;
    };
    assert(allocated.status === 'allocated' && allocated.masteries[0].effect === freeEffect.effect && allocated.masteries[0].previousEffect === 64381, `allocate_nodes: ${JSON.stringify(allocated)}`);
    assert((await text('export_build', { format: 'xml' })).includes(`{2841,${freeEffect.effect}}`), 'the export holds the effect');
    await text('undo_last_change');
    const applied = JSON.parse(await text('apply_changes', { variant: { label: 'both', masteries: [{ node: 2841, effect: freeEffect.effect }], mainSkill: { group: 2, activeSkill: 2 } } })) as {
      status: string; masteries: Array<{ id: number }>; mainSkill: string;
    };
    assert(applied.status === 'applied' && applied.masteries[0].id === 2841 && applied.mainSkill === 'Cold Snap', `apply_changes: ${JSON.stringify(applied)}`);
    await text('undo_last_change');
    assert((await text('export_build', { format: 'xml' })) === mBefore, 'undo_last_change reverts the mastery edits');
    const badEffect = (await client.callTool({ name: 'allocate_nodes', arguments: { masteries: [{ node: 2841, effect: 41322 }] } })) as {
      isError?: boolean; content?: ToolTextContent[];
    };
    assert(badEffect.isError === true && /does not offer/.test(badEffect.content?.[0]?.text ?? '') && !/Internal error/.test(badEffect.content?.[0]?.text ?? ''), 'an effect the mastery lacks is a user error');
    await refused('allocate_nodes', { masteries: Array.from({ length: 21 }, () => ({ node: 2841, effect: 1 })) }, '21 masteries');
    await refused('evaluate_changes', { variants: [{ mainSkill: { group: 0 } }] }, 'mainSkill group 0');
    await refused('get_passive_tree', { masteries: Array.from({ length: 21 }, () => 2841) }, 'get_passive_tree with 21 masteries');
    assert((await text('export_build', { format: 'xml' })) === mBefore, 'refusals changed the build');
    log('PASS: masteries and mainSkill');

    log('Test 16: PoE2-only tree and stat set arguments on a PoE1 build');
    const poe2Only = async (name: string, args: Record<string, unknown>, pattern: RegExp): Promise<void> => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: ToolTextContent[] };
      const msg = r.content?.[0]?.text ?? '';
      assert(r.isError === true && pattern.test(msg) && !/Internal error/.test(msg), `${name} ${JSON.stringify(args)}: ${msg}`);
    };
    await poe2Only('allocate_nodes', { nodes: [2841], weaponSet: 1 }, /PoE2 only/);
    for (const enableFixedCampaignRewards of [true, false]) {
      await poe2Only('set_config', { enableFixedCampaignRewards, options: { usePowerCharges: true } }, /enableFixedCampaignRewards is PoE2 only/);
    }
    const evalRes = JSON.parse(await text('evaluate_changes', { variants: [{ allocate: [], attribute: 'dex' }] })) as { results: Array<{ error?: string }> };
    assert(/PoE2 only/.test(evalRes.results[0].error ?? ''), `evaluate_changes attribute on PoE1: ${JSON.stringify(evalRes.results)}`);
    await poe2Only('find_best_next_nodes', { weaponSet: 2 }, /PoE2 only/);
    await poe2Only('simulate_passive_change', { weaponSet: 1 }, /PoE2 only/);
    await poe2Only('set_attribute_nodes', { nodes: [{ node: 2841, attribute: 'str' }] }, /set_attribute_nodes is PoE2 only/);
    // Stat sets (PoE2 skills).
    await poe2Only('set_main_skill', { group: 1, statSet: 1 }, /statSet is PoE2 only/);
    await poe2Only('create_socket_group', { gems: [{ name: 'Vortex', statSet: 1 }] }, /statSet is PoE2 only/);
    const statSetRes = JSON.parse(await text('evaluate_changes', { variants: [{ mainSkill: { group: 1, statSet: 'x' } }] })) as { results: Array<{ error?: string }> };
    assert(/statSet is PoE2 only/.test(statSetRes.results[0].error ?? ''), `evaluate_changes mainSkill.statSet on PoE1: ${JSON.stringify(statSetRes.results)}`);
    // list_available_supports `activeSkill` on PoE1: PoB's own support check (find_optimal_links' pool).
    type SupportList = { count: number; supports: Array<{ name: string; isSupport: boolean }> };
    const allSupports = JSON.parse(await text('list_available_supports', {})) as SupportList;
    const forVortex = JSON.parse(await text('list_available_supports', { activeSkill: 'Vortex' })) as SupportList;
    const forCleave = JSON.parse(await text('list_available_supports', { activeSkill: 'Cleave' })) as SupportList;
    const supportNames = (l: SupportList) => new Set(l.supports.map((s) => s.name));
    assert(forVortex.count > 0 && forVortex.count < allSupports.count && forVortex.supports.every((s) => s.isSupport && supportNames(allSupports).has(s.name)), `activeSkill Vortex: ${forVortex.count} of ${allSupports.count}`);
    assert(supportNames(forVortex).has('Controlled Destruction') && !supportNames(forVortex).has('Melee Physical Damage'), 'Vortex takes spell supports, not melee ones');
    assert(supportNames(forCleave).has('Melee Physical Damage') && !supportNames(forCleave).has('Spell Echo'), 'Cleave takes melee supports, not Spell Echo');
    const notActive = (await client.callTool({ name: 'list_available_supports', arguments: { activeSkill: 'Spell Echo' } })) as { isError?: boolean; content?: ToolTextContent[] };
    assert(notActive.isError === true && /is not an active skill gem/.test(notActive.content?.[0]?.text ?? ''), `a support as activeSkill: ${notActive.content?.[0]?.text}`);
    assert((await text('export_build', { format: 'xml' })) === mBefore, 'PoE2-only refusals changed the build');
    log('PASS: PoE2-only arguments refused');
  } finally {
    try {
      await client.close();
    } catch {
      /* ignore */
    }
  }
}

main()
  .then(() => {
    log('ALL MCP TESTS PASSED');
    process.exit(0);
  })
  .catch((error: unknown) => {
    log(`FAILED: ${error instanceof Error ? error.stack : error}`);
    process.exit(1);
  });
