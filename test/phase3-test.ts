import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { LuaBridge } from '../src/lua-bridge.js';
import { MAX_ITEM_TEXT, validateItemText } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

const ALT_RING_RAW = `Rarity: RARE
Test Ring Variant
Coral Ring
Unique ID: efc86ac7b5df717bfdbaea47dd45f77c40526efae46a3900b62c776bb4d6e161
Item Level: 63
LevelReq: 64
Implicits: 1
+30 to maximum Life
+150 to maximum Life
+50 to maximum Mana
+30% to all Elemental Resistances`;

const ALT_RING_2 = `Rarity: RARE
Other Ring Variant
Iron Ring
Unique ID: efc86ac7b5df717bfdbaea47dd45f77c40526efae46a3900b62c776bb4d6e162
Item Level: 50
LevelReq: 50
Implicits: 1
Adds 1 to 4 Physical Damage to Attacks
+30 to Strength
+30 to Dexterity
+30 to Intelligence`;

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
  return r.content?.[0]?.text ?? '';
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  return client.callTool({ name, arguments: args });
}

function approxEq(a: unknown, b: unknown, tol = 1e-4): boolean {
  const an = Number(a);
  const bn = Number(b);
  if (!Number.isFinite(an) || !Number.isFinite(bn)) return a === b;
  return Math.abs(an - bn) <= tol * Math.max(1, Math.abs(an), Math.abs(bn));
}

async function getKeyStats(client: Client): Promise<{ Life: number; CombinedDPS: number; TotalEHP: number }> {
  const stats = JSON.parse(extractText(await call(client, 'get_stats'))) as Record<string, Record<string, number>>;
  return {
    Life: stats.defense?.Life ?? 0,
    CombinedDPS: stats.offense?.CombinedDPS ?? 0,
    TotalEHP: stats.defense?.TotalEHP ?? 0,
  };
}

/** The full text get_item_text gives for every unique Path of Building has passes the item text checks. */
async function checkUniqueTexts(bridge: LuaBridge): Promise<string> {
  const { results } = await bridge.send<{ results: Array<{ name: string; base: string }> }>({ cmd: 'itemSearch', query: '', kind: 'unique', limit: 100_000 });
  const names = new Set(results.map((u) => `${u.name}, ${u.base.replace(/ \(.*\)$/, '')}`));
  let longest = 0;
  for (const unique of names) {
    const { text } = await bridge.send<{ text: string }>({ cmd: 'itemText', unique });
    validateItemText(text);
    longest = Math.max(longest, text.length);
  }
  assert(names.size > 400 && longest > 10_000, `${names.size} uniques, longest ${longest}`);
  return `${names.size} uniques, the longest ${longest} characters`;
}

async function main(): Promise<void> {
  const { paths, fixturePath } = setupTestEnv();
  const xml = readFileSync(fixturePath, 'utf8');
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB_PATH: paths.pobPath, LUAJIT_PATH: paths.luajitPath } as Record<string, string>,
    stderr: 'inherit',
  });

  const client = new Client({ name: 'phase3-test', version: '0.0.0' });

  try {
    log('Connecting...');
    await client.connect(transport);
    log('Connected');

    log('Listing tools');
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    for (const expected of [
      'load_build', 'get_stats', 'get_skill_breakdown', 'list_equipped_items',
      'list_valid_slots', 'get_item_in_slot', 'swap_item', 'unequip_item',
      'compare_items', 'undo_last_change',
    ]) {
      assert(tools.includes(expected), `missing tool ${expected}`);
    }
    log(`PASS: ${tools.length} tools registered`);

    log('Loading build');
    await call(client, 'load_build', { source: xml });
    const baseline = await getKeyStats(client);
    log(`Baseline: Life=${baseline.Life}, DPS=${baseline.CombinedDPS}`);

    log('Test 1: list_valid_slots');
    const slotsResp = JSON.parse(extractText(await call(client, 'list_valid_slots'))) as {
      count: number;
      slots: Array<{ slot: string; occupied: boolean }>;
    };
    assert(slotsResp.count > 10, `expected many slots, got ${slotsResp.count}`);
    const ring1 = slotsResp.slots.find((s) => s.slot === 'Ring 1');
    assert(ring1 && ring1.occupied, 'Ring 1 should be occupied');
    log(`PASS: ${slotsResp.count} slots, Ring 1 occupied=${ring1?.occupied}`);

    log('Test 2: get_item_in_slot (occupied)');
    const itemResp = JSON.parse(extractText(await call(client, 'get_item_in_slot', { slot: 'Ring 1' }))) as {
      empty: boolean;
      item: { raw: string; baseName?: string } | null;
    };
    assert(!itemResp.empty && itemResp.item?.raw, 'Ring 1 item should have raw text');
    log(`PASS: ${itemResp.item?.baseName}`);

    log('Test 2b: mod lines carry the value PoB uses and the unrolled range');
    const rolled = ['Rarity: RARE', 'Rolled Loop', 'Ruby Ring', 'Catalyst: Fertile', 'CatalystQuality: 20', 'Implicits: 1',
      '{range:0.5}+(20-30)% to Fire Resistance', '{tags:life}{range:0.2}+(30-50) to maximum Life', '{range:0.25}Adds (2-6) to (8-16) Cold Damage to Attacks',
      '{corruptedRange:1.2}{range:0}+(20-30) to Strength', '+11 to Dexterity', '1.50% of Physical Attack Damage Leeched as Life'].join('\n');
    await call(client, 'swap_item', { slot: 'Ring 1', itemText: rolled });
    const shown = JSON.parse(extractText(await call(client, 'get_item_in_slot', { slot: 'Ring 1' }))).item;
    // The life line is scaled by the catalyst (34 x 1.2), the Strength line by its corruption (20 x 1.2).
    const wantMods = [
      { line: '+40 to maximum Life', range: '(30-50)' }, { line: 'Adds 3 to 10 Cold Damage to Attacks', range: '(2-6), (8-16)' },
      { line: '+24 to Strength', range: '(20-30)' }, { line: '+11 to Dexterity' }, { line: '1.50% of Physical Attack Damage Leeched as Life' },
    ];
    assert(JSON.stringify(shown.implicits) === JSON.stringify([{ line: '+25% to Fire Resistance', range: '(20-30)' }]), `implicits: ${JSON.stringify(shown.implicits)}`);
    assert(JSON.stringify(shown.explicits) === JSON.stringify(wantMods), `explicits: ${JSON.stringify(shown.explicits)}`);
    assert(/\{range:0\.2\}\+\(30-50\) to maximum Life/.test(shown.raw), `raw keeps PoB's own text: ${shown.raw}`);
    const listedRing = JSON.parse(extractText(await call(client, 'list_equipped_items'))).items.find((i: { slot: string }) => i.slot === 'Ring 1');
    assert(JSON.stringify([listedRing.implicits, listedRing.explicits]) === JSON.stringify([shown.implicits, shown.explicits]), `listed: ${JSON.stringify(listedRing)}`);
    // They are the values PoB counts: an item with those plain lines gives the same stats.
    const plain = ['Rarity: RARE', 'Plain Loop', 'Ruby Ring', 'Implicits: 1', ...[...shown.implicits, ...shown.explicits].map((m: { line: string }) => m.line)].join('\n');
    const same = JSON.parse(extractText(await call(client, 'compare_items', { slot: 'Ring 1', items: [plain, plain] })));
    assert(same.candidates[0].error === null && Object.keys(same.candidates[0].diff).length === 0, `rolled lines vs PoB: ${JSON.stringify(same.candidates[0].diff)}`);
    await call(client, 'undo_last_change');
    // A line switched off in Path of Building, which it does not count, is marked; the others have no such field.
    await call(client, 'swap_item', { slot: 'Ring 1', itemText: ['Rarity: RARE', 'Muted Loop', 'Ruby Ring', 'Implicits: 0', '{disabled}+11 to Dexterity', '+12 to Strength'].join('\n') });
    const muted = JSON.parse(extractText(await call(client, 'list_equipped_items'))).items.find((i: { slot: string }) => i.slot === 'Ring 1');
    for (const item of [muted, JSON.parse(extractText(await call(client, 'get_item_in_slot', { slot: 'Ring 1' }))).item]) {
      assert(JSON.stringify(item.explicits) === JSON.stringify([{ line: '+11 to Dexterity', disabled: true }, { line: '+12 to Strength' }]), `switched off line: ${JSON.stringify(item.explicits)}`);
    }
    await call(client, 'undo_last_change');
    log('PASS: rolled lines');

    log('Test 2c: a unique lists the lines of its selected variants only');
    // One variant, five selected ones (Has Alt Variant ...) and variant groups; get_item_text names the lines PoB counts.
    for (const [slot, unique, variant] of [['Ring 1', 'Le Heup of All', 'Current'], ['Ring 1', 'Circle of Ambition'], ['Amulet', "Doedre's Tongue"]]) {
      const text = JSON.parse(extractText(await call(client, 'get_item_text', { unique, ...(variant ? { variant } : {}) }))) as { text: string; implicits: string[]; mods: string[] };
      await call(client, 'swap_item', { slot, itemText: text.text });
      const inSlot = JSON.parse(extractText(await call(client, 'get_item_in_slot', { slot }))).item as { implicits: Array<{ line: string }>; explicits: Array<{ line: string }> };
      const listed = JSON.parse(extractText(await call(client, 'list_equipped_items'))).items.find((i: { slot: string }) => i.slot === slot) as typeof inSlot;
      const want = JSON.stringify([text.implicits, text.mods]);
      for (const item of [inSlot, listed]) {
        const got = JSON.stringify([item.implicits.map((m) => m.line), item.explicits.map((m) => m.line)]);
        assert(got === want && (unique !== 'Le Heup of All' || item.explicits.length === 4), `${unique}: ${got} instead of ${want}`);
      }
      await call(client, 'undo_last_change');
    }
    log('PASS: variants');

    log('Test 3: get_item_in_slot (empty Weapon 1 Swap)');
    const emptyResp = JSON.parse(extractText(await call(client, 'get_item_in_slot', { slot: 'Weapon 1 Swap' }))) as {
      empty: boolean;
      item: unknown;
    };
    assert(emptyResp.empty === true && emptyResp.item === null, 'Weapon 1 Swap should be empty');
    log('PASS: empty slot reported correctly');

    log('Test 3b: ignoredMods names the item lines PoB does not count');
    const typoRing = (...mods: string[]) => ['Rarity: RARE', 'Typo Loop', 'Ruby Ring', ...mods].join('\n');
    const compared = JSON.parse(extractText(await call(client, 'compare_items', {
      slot: 'Ring 1',
      // PoB 1 drops an unparsed line before the first one it can parse; after one it keeps it uncounted.
      items: [typoRing('+30 to maximum Lief'), typoRing('+40 to maximum Life', '20% increased Banana Damage'), typoRing('+40 to maximum Life', '+20% to Fire Resistance'), itemResp.item!.raw],
    }))) as { candidates: Array<{ ignoredMods?: string[] }> };
    assert(JSON.stringify(compared.candidates.map((c) => c.ignoredMods ?? null)) ===
      JSON.stringify([['+30 to maximum Lief'], ['20% increased Banana Damage'], null, null]), `ignoredMods: ${JSON.stringify(compared.candidates.map((c) => c.ignoredMods))}`);
    // Markers the parser strips from a line are not part of the mod.
    const marked = JSON.parse(extractText(await call(client, 'compare_items', {
      slot: 'Ring 1',
      items: [typoRing('+40 to maximum Life (crafted)', '+20% to Fire Resistance (fractured)'), typoRing('+40 to maximum Lief (crafted)')],
    }))) as { candidates: Array<{ ignoredMods?: string[] }> };
    assert(JSON.stringify(marked.candidates.map((c) => c.ignoredMods ?? null)) === '[null,["+40 to maximum Lief"]]', `marked lines: ${JSON.stringify(marked.candidates.map((c) => c.ignoredMods))}`);
    const amulet = (anoint: string) => ['Rarity: RARE', 'Oiled Charm', 'Onyx Amulet', `Allocates ${anoint}`, '+20 to maximum Life'].join('\n');
    const anoints = JSON.parse(extractText(await call(client, 'evaluate_changes', {
      variants: [{ label: 'made up', items: [{ slot: 'Amulet', itemText: amulet('Nonexistent Notable') }] }, { label: 'real', items: [{ slot: 'Amulet', itemText: amulet('Heart of Ice') }] }],
    }))) as { results: Array<{ label: string; ignoredMods?: string[] }> };
    const byLabel = (l: string) => anoints.results.find((r) => r.label === l)?.ignoredMods;
    assert(byLabel('made up')?.length === 1 && /^Amulet: Allocates Nonexistent Notable \(/.test(byLabel('made up')![0]) && byLabel('real') === undefined,
      `anoints: ${JSON.stringify(anoints.results.map((r) => r.ignoredMods))}`);
    log('PASS: typos and a made-up anoint named, real mods not');

    log('Test 3c: ignoredMods of the equipped item');
    type Named = { ignoredMods?: string[] };
    const read = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => JSON.parse(extractText(await call(client, name, args))) as T;
    const ring = async (): Promise<Named[]> => [
      (await read<{ item: Named }>('get_item_in_slot', { slot: 'Ring 1' })).item,
      (await read<{ items: Array<Named & { slot: string }> }>('list_equipped_items')).items.find((i) => i.slot === 'Ring 1')!,
    ];
    type Compared = { note?: string; baseline: Named; candidates: Array<Named & { stats: Record<string, unknown> }> };
    const versus = (): Promise<Compared> => read<Compared>('compare_items', { slot: 'Ring 1', items: [ALT_RING_RAW, ALT_RING_2] });
    type Evaluated = { note?: string; baselineIgnoredMods?: string[]; base: Record<string, unknown> };
    const evaluated = (): Promise<Evaluated> => read<Evaluated>('evaluate_changes', { variants: [{ items: [{ slot: 'Ring 1', itemText: ALT_RING_RAW }] }] });
    for (const [mods, lines] of [[['+40 to maximum Life', '20% increased Banana Damage'], ['20% increased Banana Damage']], [['+40 to maximum Life'], undefined]] as const) {
      await call(client, 'swap_item', { slot: 'Ring 1', itemText: typoRing(...mods) });
      const want = JSON.stringify(lines ?? null);
      assert((await ring()).every((i) => JSON.stringify(i.ignoredMods ?? null) === want), `equipped: ${JSON.stringify(await ring())}`);
      const { baseline: equipped, note, candidates } = await versus();
      assert(JSON.stringify(equipped.ignoredMods ?? null) === want && candidates.every((c) => c.ignoredMods === undefined && !('ProjectileCount' in c.stats)) &&
        (lines ? /baseline\.ignoredMods/.test(note ?? '') && !/projectile/i.test(note!) : note === undefined), `compare_items: ${JSON.stringify([equipped, note])}`);
      const row = await evaluated();
      assert(JSON.stringify(row.baselineIgnoredMods ?? null) === JSON.stringify(lines?.map((l) => `Ring 1: ${l}`) ?? null) && row.note === undefined &&
        !('ProjectileCount' in row.base), `evaluate_changes: ${JSON.stringify(row)}`);
      await call(client, 'undo_last_change');
    }
    log('PASS: named on the equipped item, left out on a clean one; no projectile stats on PoE1');

    log('Test 4: swap_item + undo round-trip');
    const swapResp = JSON.parse(extractText(await call(client, 'swap_item', { slot: 'Ring 1', itemText: ALT_RING_RAW }))) as {
      keyDeltas: { Life: number };
    };
    assert(Math.abs(swapResp.keyDeltas.Life) > 0, 'Life should have changed');
    const afterSwap = await getKeyStats(client);
    assert(!approxEq(afterSwap.Life, baseline.Life), 'Life should differ after swap');
    log(`After swap: Life=${afterSwap.Life} (delta=${swapResp.keyDeltas.Life})`);

    const undoResp = JSON.parse(extractText(await call(client, 'undo_last_change'))) as {
      status: string;
    };
    assert(undoResp.status === 'reverted', 'undo should report reverted');
    const afterUndo = await getKeyStats(client);
    assert(approxEq(afterUndo.Life, baseline.Life), `Life should restore to ${baseline.Life}, got ${afterUndo.Life}`);
    log('PASS: swap_item + undo round-trip');

    log('Test 5: unequip_item + undo');
    const unequipResp = JSON.parse(extractText(await call(client, 'unequip_item', { slot: 'Ring 1' }))) as {
      keyDeltas: { Life: number };
    };
    assert(unequipResp.keyDeltas.Life < 0, 'unequipping a life ring should reduce Life');
    const afterUnequip = await getKeyStats(client);
    assert(afterUnequip.Life < baseline.Life, 'Life should drop after unequip');
    await call(client, 'undo_last_change');
    const afterUndo2 = await getKeyStats(client);
    assert(approxEq(afterUndo2.Life, baseline.Life), 'Life should restore after undo');
    log('PASS: unequip_item + undo');

    log('Test 6: compare_items (3 candidates)');
    const xmlBeforeCompare = extractText(await call(client, 'export_build', { format: 'xml' }));
    const compareStart = performance.now();
    const compareResp = JSON.parse(
      extractText(
        await call(client, 'compare_items', {
          slot: 'Ring 1',
          items: [ALT_RING_RAW, ALT_RING_2, itemResp.item!.raw],
        }),
      ),
    ) as {
      candidates: Array<{ index: number; error: string | null; keyDeltas: { Life: number; CombinedDPS: number } | null }>;
      bestForLife: number | null;
    };
    log(`  compare_items (3 candidates): ${(performance.now() - compareStart).toFixed(0)} ms`);
    assert(extractText(await call(client, 'export_build', { format: 'xml' })) === xmlBeforeCompare, 'export changed after compare_items');
    assert(compareResp.candidates.length === 3, 'should have 3 candidates');
    assert(compareResp.candidates.every((c) => c.error === null), 'no candidate should error');
    const lives = compareResp.candidates.map((c) => c.keyDeltas!.Life);
    assert(new Set(lives).size > 1, `candidates should differ; lives=${JSON.stringify(lives)}`);
    log(`PASS: bestForLife=${compareResp.bestForLife}, deltas=${JSON.stringify(lives)}`);

    log('Test 7: state integrity after compare_items');
    const afterCompare = await getKeyStats(client);
    assert(
      approxEq(afterCompare.Life, baseline.Life)
        && approxEq(afterCompare.CombinedDPS, baseline.CombinedDPS, 1e-3),
      `state should match baseline after compare_items: ${JSON.stringify({ baseline, afterCompare })}`,
    );
    log('PASS: build state restored exactly');

    log('Test 8: invalid slot name');
    const badSlotResp = await call(client, 'swap_item', { slot: 'Nonexistent', itemText: ALT_RING_RAW });
    assert(isError(badSlotResp), 'invalid slot should error cleanly');
    log(`PASS: ${(badSlotResp as { content: ToolTextContent[] }).content[0].text}`);

    log('Test 9: state integrity after invalid slot');
    const afterBad = await getKeyStats(client);
    assert(
      approxEq(afterBad.Life, baseline.Life),
      'state should be unaffected by errored swap_item',
    );
    log('PASS: state unaffected');

    log('Test 10: malformed item text');
    const malformedResp = await call(client, 'swap_item', { slot: 'Ring 1', itemText: 'this is not a valid item' });
    assert(isError(malformedResp), 'malformed item should error');
    const afterMalformed = await getKeyStats(client);
    assert(approxEq(afterMalformed.Life, baseline.Life), 'state must remain after malformed swap');
    log('PASS: malformed item rejected, state preserved');

    log('Test 11: compare_items with one bad candidate');
    const mixedResp = JSON.parse(
      extractText(
        await call(client, 'compare_items', {
          slot: 'Ring 1',
          items: [ALT_RING_RAW, 'completely garbage'],
        }),
      ),
    ) as {
      candidates: Array<{ error: string | null }>;
    };
    assert(mixedResp.candidates[0].error === null, 'first candidate should succeed');
    assert(mixedResp.candidates[1].error !== null, 'second candidate should report error');
    // Too long, empty or not parseable: that candidate's error, the others compared.
    const tooLong = `${ALT_RING_RAW}\n${'filler line\n'.repeat(MAX_ITEM_TEXT / 12)}`;
    const noBase = 'Rarity: RARE\nLost Loop\nNo Such Base';
    const perCandidate = JSON.parse(extractText(await call(client, 'compare_items', { slot: 'Ring 1', items: [tooLong, '', noBase, ALT_RING_RAW] }))) as {
      candidates: Array<{ error: string | null; userError?: boolean }>; bestForLife: number;
    };
    const wantErrors = [/^Item text is too long: \d+ characters \(at most 100000\)$/, /^Item text is empty$/, /could not parse/i];
    assert(wantErrors.every((re, i) => re.test(perCandidate.candidates[i].error ?? '')) && perCandidate.candidates[3].error === null && perCandidate.bestForLife === 3,
      `per candidate: ${JSON.stringify(perCandidate.candidates.map((c) => c.error))}`);
    assert(JSON.stringify(perCandidate.candidates.map((c) => c.userError)) === '[true,true,true,null]', `userError as in evaluate_changes: ${JSON.stringify(perCandidate.candidates.map((c) => c.userError))}`);
    const ranked = JSON.parse(extractText(await call(client, 'evaluate_changes', {
      variants: [tooLong, '', noBase, 'no rarity line', ALT_RING_2, ALT_RING_RAW].map((itemText) => ({ items: [{ slot: 'Ring 1', itemText }] })),
      rankBy: 'Life',
    }))) as { evaluated: number; failed: number; results: Array<{ index: number; error?: string; userError?: boolean }> };
    assert(ranked.evaluated === 2 && ranked.failed === 4 && JSON.stringify(ranked.results.map((r) => r.index)) === '[5,4,0,1,2,3]',
      `evaluate_changes order: ${JSON.stringify(ranked.results)}`);
    assert([...wantErrors, /must start with a "Rarity: /].every((re, i) => re.test(ranked.results[i + 2].error ?? '') && ranked.results[i + 2].userError === true),
      `evaluate_changes errors: ${JSON.stringify(ranked.results.slice(2))}`);
    // A malformed call is still refused as a whole.
    assert(isError(await call(client, 'compare_items', { slot: 'Ring 1', items: [ALT_RING_RAW, 5] })), 'compare_items: a wrong type');
    assert(isError(await call(client, 'compare_items', { slot: 'Nonexistent', items: [ALT_RING_RAW, ALT_RING_2] })), 'compare_items: an unknown slot');
    assert(isError(await call(client, 'evaluate_changes', { variants: [{ items: [{ slot: 'Ring 1', itemText: 5 }] }] })), 'evaluate_changes: a wrong type');
    const afterMixed = await getKeyStats(client);
    assert(approxEq(afterMixed.Life, baseline.Life), 'state should be restored after partially-bad compare');
    log('PASS: partially-failed compare restored state');
  } finally {
    try { await client.close(); } catch { /* ignore */ }
  }

  log('Test 12: the text of every unique passes the item text checks');
  const bridge = new LuaBridge(paths, 60_000);
  try {
    log(`PASS: ${await checkUniqueTexts(bridge)}`);
  } finally {
    await bridge.dispose();
  }
}

main()
  .then(() => {
    log('ALL PHASE 3 TESTS PASSED');
    process.exit(0);
  })
  .catch((error: unknown) => {
    log(`FAILED: ${error instanceof Error ? error.stack : error}`);
    process.exit(1);
  });
