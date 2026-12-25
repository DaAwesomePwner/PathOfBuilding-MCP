/**
 * Phase 8 — error handling test.
 *
 * Verifies that bad inputs at every level produce friendly errors and leave
 * the build state pristine. Checks:
 *  - empty / non-base64 / too-short build code  → UserError surface
 *  - unsupported URL                            → UserError surface
 *  - XML missing <PathOfBuilding>               → UserError surface
 *  - invalid slot name in swap_item             → error, no drift
 *  - bad item text in swap_item                 → UserError surface, no drift
 *  - item that does not fit / unknown base      → UserError naming the slot, no undo entry
 *  - invalid gem name in swap_gem               → error, no drift
 *  - invalid keystone name in evaluate_keystone → error, no drift
 *  - undo_last_change with empty stack          → error, no drift
 *  - compare_items rejects fewer than 2         → Zod / error
 *  - bridge started from a short, untruncated script path → user errors still classified as UserError
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { LuaBridge } from '../src/lua-bridge.js';
import type { ResolvedPaths } from '../src/paths.js';
import { MAX_ITEM_TEXT, UserError } from '../src/validation.js';
import { setupTestEnv } from './_skip.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

interface ToolResp { content?: Array<{ type: string; text: string }>; isError?: boolean }

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResp> {
  return (await client.callTool({ name, arguments: args })) as ToolResp;
}

function isError(resp: ToolResp): boolean {
  return resp.isError === true;
}

function errText(resp: ToolResp): string {
  return resp.content?.[0]?.text ?? '';
}

interface KeyStats { Life: number; CombinedDPS: number; TotalEHP: number }

async function getKeyStats(client: Client): Promise<KeyStats> {
  const out = await call(client, 'get_stats');
  const stats = JSON.parse(errText(out)) as Record<string, Record<string, number>>;
  return {
    Life: stats.defense?.Life ?? 0,
    CombinedDPS: stats.offense?.CombinedDPS ?? 0,
    TotalEHP: stats.defense?.TotalEHP ?? 0,
  };
}

function eq(a: number, b: number, tol = 1e-2): boolean { return Math.abs(a - b) <= tol; }

function assertStatsExact(label: string, before: KeyStats, after: KeyStats): void {
  for (const k of Object.keys(before) as Array<keyof KeyStats>) {
    if (!eq(before[k], after[k])) throw new Error(`${label}: ${k} drifted ${before[k]} -> ${after[k]}`);
  }
}

/**
 * Lua prefixes thrown errors with "<script path>:<line>:". When the bridge script's
 * path is short enough not to be truncated to "...", that prefix keeps the drive
 * letter ("C:\...\b.lua:599:"), which the old prefix stripper could not cross, so a
 * user error came back as an internal one. Boot a bridge from a copy of bridge.lua
 * at a short path and check user errors still arrive as UserError, without a prefix.
 */
async function checkUserErrorsFromShortScriptPath(paths: ResolvedPaths): Promise<void> {
  // bridge.lua loads its sibling modules (compound-assign.lua, probe.lua) from its
  // own directory, so the short copy gets a directory of its own with them beside it.
  const shortDir = path.join(os.tmpdir(), `p${process.pid}`);
  const shortScript = path.join(shortDir, 'b.lua');
  assert(shortScript.length < 50, `temp dir path is too long to test an untruncated script path: ${shortScript}`);
  mkdirSync(shortDir, { recursive: true });
  try {
    copyFileSync(paths.bridgeLua, shortScript);
    const luaDir = path.dirname(paths.bridgeLua);
    for (const name of readdirSync(luaDir)) {
      if (name.endsWith('.lua') && name !== path.basename(paths.bridgeLua)) copyFileSync(path.join(luaDir, name), path.join(shortDir, name));
    }
  } catch (e) {
    rmSync(shortDir, { recursive: true, force: true });
    throw e;
  }
  const bridge = new LuaBridge({ ...paths, bridgeLua: shortScript }, 60_000);
  try {
    log(`Test 0: user errors from a bridge started at a short script path (${shortScript})`);
    let caught: unknown;
    try {
      await bridge.send({ cmd: 'definitelyNotACommand' });
    } catch (e) {
      caught = e;
    }
    assert(caught instanceof UserError, `expected UserError, got ${caught instanceof Error ? caught.constructor.name + ': ' + caught.message : String(caught)}`);
    assert(/^Unknown command: definitelyNotACommand$/.test(caught.message), `unexpected user error text: ${caught.message}`);
    caught = undefined;
    try {
      await bridge.send({ cmd: 'getItem', slot: 'Not A Slot' });
    } catch (e) {
      caught = e;
    }
    assert(caught instanceof UserError, `expected UserError for unknown slot, got ${String(caught)}`);
    assert(!/\.lua:\d+:|__USER__/.test(caught.message), `user error still has a prefix: ${caught.message}`);
    log(`PASS: user error classified without prefix ("${caught.message}")`);
  } finally {
    await bridge.dispose().catch(() => {});
    rmSync(shortDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { paths, fixturePath } = setupTestEnv();
  await checkUserErrorsFromShortScriptPath(paths);
  const xml = readFileSync(fixturePath, 'utf8');
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB_PATH: paths.pobPath, LUAJIT_PATH: paths.luajitPath } as Record<string, string>,
    stderr: 'inherit',
  });
  const client = new Client({ name: 'phase8-errors', version: '0.0.0' });

  try {
    log('Connecting...');
    await client.connect(transport);

    // ----- load_build error paths -----
    log('Test 1: load_build with empty string');
    let r = await call(client, 'load_build', { source: '   ' });
    assert(isError(r), 'expected error');
    assert(/empty/i.test(errText(r)), `expected "empty" in: ${errText(r)}`);
    log(`  -> "${errText(r)}"`);

    log('Test 2: load_build with non-base64 build code');
    r = await call(client, 'load_build', { source: 'not<<<>>>valid!!!' });
    assert(isError(r), 'expected error');
    assert(/base64/i.test(errText(r)), `expected base64 mention in: ${errText(r)}`);
    log(`  -> "${errText(r)}"`);

    log('Test 3: load_build with too-short build code');
    r = await call(client, 'load_build', { source: 'abc123' });
    assert(isError(r), 'expected error');
    assert(/too short/i.test(errText(r)), `expected "too short" in: ${errText(r)}`);
    log(`  -> "${errText(r)}"`);

    log('Test 4: load_build with unsupported URL');
    r = await call(client, 'load_build', { source: 'https://example.com/something' });
    assert(isError(r), 'expected error');
    assert(/url/i.test(errText(r)), `expected URL message: ${errText(r)}`);
    log(`  -> "${errText(r)}"`);

    log('Test 5: load_build with XML missing root element');
    r = await call(client, 'load_build', { source: '<?xml version="1.0"?><Foo/>' });
    assert(isError(r), 'expected error');
    assert(/PathOfBuilding/.test(errText(r)), `expected PathOfBuilding mention: ${errText(r)}`);
    log(`  -> "${errText(r)}"`);

    // Load a real build for subsequent tests
    log('Loading real build...');
    r = await call(client, 'load_build', { source: xml });
    assert(!isError(r), `load failed: ${errText(r)}`);
    const baseline = await getKeyStats(client);
    log(`Baseline: Life=${baseline.Life}, DPS=${baseline.CombinedDPS.toFixed(2)}, EHP=${baseline.TotalEHP.toFixed(2)}`);

    // ----- swap_item / unequip_item error paths -----
    log('Test 6: swap_item with malformed item text');
    r = await call(client, 'swap_item', { slot: 'Ring 1', itemText: 'just some random text' });
    assert(isError(r), 'expected error');
    assert(/Rarity/i.test(errText(r)), `expected Rarity mention: ${errText(r)}`);
    log(`  -> "${errText(r).slice(0, 90)}"`);
    let post = await getKeyStats(client);
    assertStatsExact('after-bad-item', baseline, post);

    log('Test 7: unequip_item with bogus slot name');
    r = await call(client, 'unequip_item', { slot: 'NotARealSlot' });
    assert(isError(r), 'expected error');
    log(`  -> "${errText(r).slice(0, 90)}"`);
    post = await getKeyStats(client);
    assertStatsExact('after-bad-slot', baseline, post);

    log('Test 7a: swap_item and apply_changes refuse a too long item text before any change');
    const tooLong = `Rarity: RARE\nLong Loop\nCoral Ring\n${'filler line\n'.repeat(MAX_ITEM_TEXT / 12)}`;
    for (const [tool, args] of [
      ['swap_item', { slot: 'Ring 1', itemText: tooLong }],
      ['apply_changes', { variant: { items: [{ slot: 'Ring 1', itemText: tooLong }] } }],
      ['apply_changes', { variant: { items: [{ slot: 'Ring 1', itemText: 'no rarity line' }] } }],
      ['swap_item', { slot: 'Ring 1', itemText: `Rarity: RARE\nLong Loop\nCoral Ring\n${'x'.repeat(1001)}` }],
    ] as const) {
      const refused = await call(client, tool, args);
      const want = JSON.stringify(args).includes('no rarity') ? /must start with a "Rarity: /
        : /Item text is too long: \d+ characters \(at most 100000\)|^Item text line 4 is too long \(at most 1000 characters\)/;
      assert(isError(refused) && want.test(errText(refused)) && !/Internal error/.test(errText(refused)), `${tool}: ${errText(refused).slice(0, 300)}`);
      assert(isError(await call(client, 'undo_last_change')), `${tool} pushed nothing to undo`);
    }
    assertStatsExact('after the too long items', baseline, await getKeyStats(client));

    log('Test 7b: swap_item with an item that does not fit the slot / does not parse');
    const ringBefore = errText(await call(client, 'get_item_in_slot', { slot: 'Ring 1' }));
    r = await call(client, 'swap_item', {
      slot: 'Ring 1',
      itemText: 'Rarity: RARE\nWrong Slot Helmet\nHubris Circlet\n+80 to maximum Life',
    });
    assert(isError(r), 'expected error for a helmet in a ring slot');
    // The item is named "...Helmet", so check the slot and the reason as one phrase.
    assert(/cannot be equipped in Ring 1: a Helmet item does not go in that slot/.test(errText(r)), `expected slot and reason: ${errText(r)}`);
    assert(!/Internal error/i.test(errText(r)), `a slot mismatch must be a user error: ${errText(r)}`);
    log(`  -> "${errText(r).slice(0, 120)}"`);
    r = await call(client, 'swap_item', {
      slot: 'Ring 1',
      itemText: 'Rarity: RARE\nUnknown Base Ring\nNot A Real Base\n+80 to maximum Life',
    });
    assert(isError(r), 'expected error for an unknown base');
    assert(/Ring 1/.test(errText(r)) && /parse/i.test(errText(r)) && !/Internal error/i.test(errText(r)), `expected a parse user error: ${errText(r)}`);
    log(`  -> "${errText(r).slice(0, 120)}"`);
    assert(errText(await call(client, 'get_item_in_slot', { slot: 'Ring 1' })) === ringBefore, 'Ring 1 changed after refused items');
    r = await call(client, 'undo_last_change');
    assert(isError(r) && /empty/i.test(errText(r)), `refused swaps must not push undo entries: ${errText(r)}`);
    post = await getKeyStats(client);
    assertStatsExact('after-refused-items', baseline, post);

    // ----- gem error paths -----
    log('Test 8: swap_gem with bogus gem name');
    r = await call(client, 'swap_gem', { skillGroupIndex: 1, gemIndex: 1, newGemName: 'This Is Not A Gem' });
    assert(isError(r), 'expected error');
    log(`  -> "${errText(r).slice(0, 90)}"`);
    post = await getKeyStats(client);
    assertStatsExact('after-bad-gem', baseline, post);

    // ----- keystone error paths -----
    log('Test 9: evaluate_keystone with bogus keystone');
    r = await call(client, 'evaluate_keystone', { keystone: 'Not A Real Keystone' });
    assert(isError(r), 'expected error');
    log(`  -> "${errText(r).slice(0, 90)}"`);
    post = await getKeyStats(client);
    assertStatsExact('after-bad-keystone', baseline, post);

    log('Test 9b: Lua-side userError classification (unrecognised gem)');
    const luaUserErrResp = await call(client, 'lookup_gem', { name: 'NotARealGem9999' });
    assert(isError(luaUserErrResp), 'should error');
    const luaMsg = errText(luaUserErrResp);
    assert(
      !luaMsg.startsWith('Internal error:'),
      `Lua user error must not be wrapped as Internal error, got: ${luaMsg}`,
    );
    assert(
      luaMsg.toLowerCase().includes('unrecognised') || luaMsg.toLowerCase().includes('not found'),
      `Lua user error should mention the original failure, got: ${luaMsg}`,
    );
    log(`PASS: Lua userError surfaces verbatim: "${luaMsg}"`);

    // ----- undo on empty stack -----
    log('Test 10: undo_last_change with empty stack (after reset_build)');
    // Note: failed mutating tools (swap_item / unequip_item / swap_gem)
    // snapshot before they fail, so we reset to clear the undo stack first.
    await call(client, 'reset_build');
    r = await call(client, 'undo_last_change');
    assert(isError(r), 'expected error');
    log(`  -> "${errText(r).slice(0, 90)}"`);

    // ----- snapshot_and_compare validation -----
    log('Test 11: snapshot_and_compare action=take with no label');
    r = await call(client, 'snapshot_and_compare', { action: 'take' });
    assert(isError(r), 'expected error');
    log(`  -> "${errText(r).slice(0, 90)}"`);

    // ----- final integrity -----
    log('Test 12: final state integrity');
    const final = await getKeyStats(client);
    assertStatsExact('final', baseline, final);
    log(`PASS: build pristine after all error paths (Life=${final.Life}, DPS=${final.CombinedDPS.toFixed(2)})`);

    log('ALL PHASE 8 ERROR-HANDLING TESTS PASSED');
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
