// Unknown tool arguments are refused, over a real MCP client and server.
//
//   1. The JSON schemas listTools gives: every object schema with `properties`
//      (the tool's arguments and every object nested in them) says
//      `additionalProperties: false`, and an object without `properties` is a
//      map with a value schema (config, options, weights, buffs). A new tool
//      or nested object that forgets z.strictObject fails here.
//   2. Every tool, the ones without arguments included, refuses an unknown
//      top-level argument with an error naming it, before it asks for an engine.
//   3. A misspelled key at the top level, in a variant, in an item, gem change
//      or other nested object is refused naming the key, and the refused call
//      changes nothing: the active game, the export and the undo stack stay.
//   4. Keys of the dynamic maps still pass.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { setupTestEnv } from './_skip.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(testDir, '..', 'src', 'server.ts');

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
const isObject = (v: Json | undefined): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What is wrong with the object schemas in `schema`, by path; `count.objects` counts the ones with `properties`. */
function looseObjects(schema: Json | undefined, at: string, count: { objects: number; maps: string[] }): string[] {
  if (Array.isArray(schema)) return schema.flatMap((s, i) => looseObjects(s, `${at}[${i}]`, count));
  if (!isObject(schema)) return [];
  const out: string[] = [];
  if (isObject(schema.properties)) {
    count.objects++;
    if (schema.additionalProperties !== false) out.push(at);
    for (const [key, value] of Object.entries(schema.properties)) out.push(...looseObjects(value, `${at}.${key}`, count));
  } else if (schema.type === 'object') {
    if (isObject(schema.additionalProperties)) count.maps.push(at);
    else out.push(`${at} (an object without properties or a value schema)`);
  }
  // Every other keyword that holds schemas; `properties` is done above.
  for (const [key, value] of Object.entries(schema)) {
    if (key !== 'properties' && typeof value === 'object') out.push(...looseObjects(value, key === 'items' ? `${at}[]` : at, count));
  }
  return out;
}

function checkWalker(): void {
  const walk = (schema: Json) => looseObjects(schema, 't', { objects: 0, maps: [] });
  const strict = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false };
  const loose = { type: 'object', properties: { a: { type: 'string' } } };
  assert(walk(strict).length === 0, 'a strict object passes');
  assert(walk(loose).length === 1, 'a loose object is found');
  assert(walk({ ...strict, properties: { list: { type: 'array', items: { anyOf: [strict, loose] } } } }).join() === 't.list[][1]', 'a loose object nested in a list and a union is found');
  assert(walk({ type: 'object', additionalProperties: loose }).length === 1, 'a loose object as a map value is found');
  assert(walk({ type: 'object' }).length === 1, 'an object that says nothing is found');
}

async function main(): Promise<void> {
  checkWalker();
  const { paths, fixturePath } = setupTestEnv();
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', serverPath],
    env: { ...process.env, POB_PATH: paths.pobPath, LUAJIT_PATH: paths.luajitPath } as Record<string, string>,
    stderr: 'inherit',
  });
  const client = new Client({ name: 'pob-mcp-strict-test', version: '0.0.0' });
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
    return { isError: r.isError === true, text: r.content?.[0]?.text ?? '' };
  };
  const ok = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const r = await call(name, args);
    assert(!r.isError, `${name} ${JSON.stringify(args)}: ${r.text}`);
    return r.text;
  };
  /** Refused by the schema, naming `key` (and `where`, the path of the object it is in). */
  const refused = async (name: string, args: Record<string, unknown>, key: string, where?: string): Promise<void> => {
    const r = await call(name, args);
    assert(r.isError && r.text.includes(`Unrecognized key: "${key}"`), `${name} with ${key}: ${r.text.slice(0, 300)}`);
    assert(where === undefined || r.text.includes(where), `${name} with ${key} does not say where (${where}): ${r.text.slice(0, 300)}`);
    assert(!/Internal error/.test(r.text), `${name} with ${key}: ${r.text.slice(0, 300)}`);
  };

  try {
    await client.connect(transport);

    log('1. Every object schema of every tool is strict');
    const { tools } = await client.listTools();
    const count = { objects: 0, maps: [] as string[] };
    const loose = tools.flatMap((t) => looseObjects(t.inputSchema as Json, t.name, count));
    assert(loose.length === 0, `use z.strictObject for: ${loose.join(', ')}`);
    assert(count.objects > tools.length + 20, `only ${count.objects} object schemas found in ${tools.length} tools`);
    for (const map of ['set_config.options', 'toggle_buffs.buffs', 'evaluate_changes.variants[].config', 'evaluate_changes.objective.weights', 'apply_changes.variant.config']) {
      assert(count.maps.includes(map), `${map} takes any key; maps: ${count.maps.join(', ')}`);
    }
    log(`PASS: ${count.objects} object schemas, ${count.maps.length} maps`);

    log('2. Every tool refuses an unknown top-level argument');
    for (const t of tools) await refused(t.name, { notAnArgument: 1 }, 'notAnArgument');
    log(`PASS: ${tools.length} tools`);

    log('3. Refused calls change nothing');
    const exported = () => ok('export_build', { format: 'xml' });
    const activeGame = async () => (JSON.parse(await ok('get_engine_info')) as { activeGame: string | null }).activeGame;
    await ok('load_build', { source: readFileSync(fixturePath, 'utf8') });
    const loaded = await exported();
    await ok('set_config', { options: { usePowerCharges: true } });
    const before = await exported();
    assert(before !== loaded, 'the config change shows in the export');
    assert((await activeGame()) === 'poe1', 'PoE1 is active');

    const ring = 'Rarity: RARE\nStrict Ring\nCoral Ring\nImplicits: 0\n+50 to maximum Life';
    await refused('get_skill_breakdown', { skillGroupIndex: 5 }, 'skillGroupIndex');
    await refused('undo_last_change', { steps: 2 }, 'steps');
    await refused('evaluate_changes', { variants: [{ config: { usePowerCharges: true } }, { alocate: [1] }] }, 'alocate', 'variants[1]');
    await refused('evaluate_changes', { variants: [{ items: [{ slot: 'Ring 1', text: ring }] }] }, 'text', 'variants[0].items[0]');
    await refused('evaluate_changes', { variants: [{ mainSkill: { group: 1, skill: 1 } }] }, 'skill', 'variants[0].mainSkill');
    await refused('evaluate_changes', { variants: [{ allocate: [1] }], constraints: [{ stat: 'Life', minimum: 1 }] }, 'minimum', 'constraints[0]');
    await refused('evaluate_changes', { variants: [{ allocate: [1] }], objective: { weights: { Life: 1 }, kind: 'absolute' } }, 'kind', 'objective');
    await refused('apply_changes', { variant: { gems: [{ op: 'set', group: 5, index: 6, gemLevel: 1 }] } }, 'gemLevel', 'variant.gems[0]');
    await refused('apply_changes', { variant: { items: [{ slot: 'Ring 1', itemText: ring }], game: 'poe1' } }, 'game', 'variant');
    await refused('swap_item', { slot: 'Ring 1', itemText: ring, activate: true }, 'activate');
    await refused('create_socket_group', { gems: [{ name: 'Vortex', lvl: 20 }] }, 'lvl', 'gems[0]');
    await refused('add_sample_builds', { sample: 'strict', builds: [{ source: loaded, name: 'x' }] }, 'name', 'builds[0]');
    await refused('generate_trade_search', { slot: 'Ring 1', league: 'Standard', maxPrice: { amount: 1, unit: 'divine' } }, 'unit', 'maxPrice');
    // An explicit game on an accepted build-changing call would make it the active game.
    await refused('set_config', { options: { usePowerCharges: false }, game: 'poe2', option: 1 }, 'option');
    await refused('apply_changes', { variant: { config: { usePowerCharges: false }, conf: {} }, game: 'poe2' }, 'conf', 'variant');
    await refused('new_build', { class: 'Witch', game: 'poe2' }, 'class');

    assert((await activeGame()) === 'poe1', 'a refused call does not switch the active game');
    assert((await exported()) === before, 'refused calls leave the export identical');
    assert(!(await ok('list_samples')).includes('strict'), 'a refused call saves no sample');
    await ok('undo_last_change');
    assert((await exported()) === loaded, 'undo reverts the one accepted change');
    const empty = await call('undo_last_change');
    assert(empty.isError && /Nothing to undo/i.test(empty.text), `refused calls pushed nothing to undo: ${empty.text}`);
    log('PASS');

    log('4. Dynamic maps keep taking any key');
    const rows = JSON.parse(await ok('evaluate_changes', {
      variants: [{ config: { usePowerCharges: true, enemyIsBoss: 'Pinnacle' } }],
      objective: { weights: { CombinedDPS: 1, NotAStat: 1 } },
    })) as { results: Array<{ score?: number; error?: string }> };
    assert(rows.results[0].error === undefined && typeof rows.results[0].score === 'number', `config and weights: ${JSON.stringify(rows.results)}`);
    await ok('toggle_buffs', { buffs: { powerCharges: true, useFrenzyCharges: true } });
    await ok('apply_changes', { variant: { config: { useFrenzyCharges: true }, gems: [{ op: 'set', group: 5, index: 6, level: 19 }] } });
    await ok('undo_last_change');
    // An unknown config key reaches the engine's own check: that variant's error, not a refused call.
    const unknownKey = JSON.parse(await ok('evaluate_changes', { variants: [{ config: { notAConfigKey: true } }] })) as { results: Array<{ error?: string }> };
    assert(/notAConfigKey/.test(unknownKey.results[0].error ?? ''), `unknown config key: ${JSON.stringify(unknownKey.results)}`);
    assert((await exported()) === loaded, 'the build is as loaded');
    log('PASS');

    console.log('\nAll strict schema tests passed.');
  } finally {
    await client.close().catch(() => {});
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error('FAILED:', error);
    process.exit(1);
  });
