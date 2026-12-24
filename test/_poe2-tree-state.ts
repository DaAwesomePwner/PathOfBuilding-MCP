// Shared by the PoE2 passive-tree suites (poe2-tree, poe2-choices): the tree
// state of a session (export, stats, spec, probe fingerprint) compared
// exactly, undo / redo / crash replay of a committed change, and parity of a
// probe variant with apply_changes.
import { EngineRestartedError, type BuildSession } from '../src/build-session.js';
import type { LuaBridge, Stats } from '../src/lua-bridge.js';
import type { ProbeVariant } from '../src/probe.js';
import { UserError } from '../src/validation.js';

export const STATS = ['Life', 'CombinedDPS', 'TotalEHP', 'Str', 'Dex', 'Int', 'Evasion', 'Mana', 'Spirit', 'Spec:LifeInc', 'Spec:ManaInc', 'Spec:EvasionInc'];

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/** Node lists, attribute lists and config lines sorted, the tree URL dropped: all follow Lua table order. */
export function canonical(xml: string): string {
  const sortList = (list: string) => (list === '' ? '' : list.split(',').map(Number).sort((x, y) => x - y).join(','));
  return xml
    .replace(/ (nodes|strNodes|dexNodes|intNodes)="([\d,]*)"/g, (_m, attr: string, list: string) => ` ${attr}="${sortList(list)}"`)
    .replace(/<URL>[\s\S]*?<\/URL>/g, '<URL/>')
    .replace(/(<(ConfigSet|Overrides)\b[^>]*>)([\s\S]*?)(<\/\2>)/g, (_m, open: string, _tag: string, body: string, close: string) =>
      `${open}\n${body.split('\n').map((l) => l.trim()).filter(Boolean).sort().join('\n')}\n${close}`)
    // Attributes per tag (their order follows Lua table order too, which a crash replay's new process changes).
    .split('\n')
    .map((line) =>
      line.replace(/<(\w+)((?:\s+[\w:]+="[^"]*")+)\s*(\/?)>/g, (_m, tag: string, attrList: string, end: string) =>
        `<${tag} ${[...attrList.matchAll(/[\w:]+="[^"]*"/g)].map((m) => m[0]).sort().join(' ')}${end}>`),
    )
    .join('\n');
}

export function assertSameStats(label: string, actual: Stats, expected: Stats): void {
  for (const k of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
    assert(Object.is(actual[k], expected[k]), `${label}: ${k} ${String(actual[k])} != ${String(expected[k])}`);
  }
}

export interface SpecState {
  nodeIds: number[];
  weaponSets?: Array<[number, number]>;
  hashOverrides: Array<{ nodeId: number; dn: string }>;
}

export interface State {
  xml: string;
  stats: Stats;
  spec: SpecState;
  fingerprint: string[];
}

export async function specState(bridge: LuaBridge): Promise<SpecState> {
  return (await bridge.send<{ state: SpecState }>({ cmd: 'captureSpecState' })).state;
}

/** The by-value probe fingerprint, table addresses masked (a PoE2 gem field holds a table, whose address changes with the process). */
export async function fingerprint(bridge: LuaBridge): Promise<string[]> {
  const fp = (await bridge.send<{ fingerprint: string[] }>({ cmd: 'probe', fingerprint: true })).fingerprint;
  return fp.map((line) => line.replace(/table: 0x[0-9a-f]+/g, 'table'));
}

export async function state(session: BuildSession, bridge: LuaBridge): Promise<State> {
  return { xml: canonical(await session.exportXML()), stats: await session.getStats(), spec: await specState(bridge), fingerprint: await fingerprint(bridge) };
}

/** Fingerprint lines that do not depend on the process (Lua table order): the tree's. */
export const TREE_LINES = /^(nodes|masteries|weaponSets|overrides|allocModeState|staleAttributeNodes|jewels)\|/;

/** `crossProcess`: the states come from different engine processes (a crash replay), so only the fingerprint's tree lines compare. */
export function assertSameState(label: string, actual: State, expected: State, crossProcess = false): void {
  assertSameStats(label, actual.stats, expected.stats);
  assert(JSON.stringify(actual.spec) === JSON.stringify(expected.spec), `${label}: tree state differs:\n  ${JSON.stringify(actual.spec)}\n  ${JSON.stringify(expected.spec)}`);
  const pick = (fp: string[]) => (crossProcess ? fp.filter((l) => TREE_LINES.test(l)) : fp);
  const [a, e] = [pick(actual.fingerprint), pick(expected.fingerprint)];
  assert(JSON.stringify(a) === JSON.stringify(e), `${label}: probe fingerprint differs: ${a.find((l, i) => l !== e[i])}`);
  // Across processes the sections themselves come in table order: their lines are compared as a sorted list.
  const lines = (xml: string) => (crossProcess ? xml.split('\n').map((l) => l.trim()).sort().join('\n') : xml);
  const [ax, ex] = [lines(actual.xml), lines(expected.xml)];
  if (ax !== ex) {
    let i = 0;
    while (i < ax.length && ax[i] === ex[i]) i++;
    throw new Error(`${label}: export differs at ${i}: ${JSON.stringify(ax.slice(Math.max(0, i - 80), i + 200))}\n  vs ${JSON.stringify(ex.slice(Math.max(0, i - 80), i + 200))}`);
  }
}

export function weaponSets(spec: SpecState): Record<number, number> {
  return Object.fromEntries(spec.weaponSets ?? []);
}

export function overrides(spec: SpecState): Record<number, string> {
  return Object.fromEntries(spec.hashOverrides.map((o) => [o.nodeId, o.dn]));
}

export async function expectUserError(label: string, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof UserError, `${label}: expected a UserError, got ${String(e)}`);
    assert(pattern.test((e as Error).message), `${label}: message ${JSON.stringify((e as Error).message)} does not match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected a UserError`);
}

/** Kill the engine as a crash would; the next locked call restarts it, replays the journal and gives the notice. */
export async function crashAndRestart(bridge: LuaBridge, session: BuildSession, label: string): Promise<void> {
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

/**
 * A change was just committed (the build is `committed`, `base` before it):
 * its undo gives `base` back exactly; `redo` commits it again (the same
 * state); a crash then restarts the engine, whose replay gives `committed`
 * back; reset_build gives `base` back. Returns the new process's `base`
 * (undo history is cleared by the restart).
 */
export async function undoAndReplay(
  bridge: LuaBridge,
  session: BuildSession,
  label: string,
  base: State,
  committed: State,
  redo: () => Promise<unknown>,
): Promise<State> {
  await session.undoLastChange();
  assertSameState(`${label}: undo`, await state(session, bridge), base);
  await redo();
  assertSameState(`${label}: again`, await state(session, bridge), committed);
  await crashAndRestart(bridge, session, label);
  assertSameState(`${label}: crash replay`, await state(session, bridge), committed, true);
  await session.resetBuild();
  const fresh = await state(session, bridge);
  assertSameState(`${label}: reset_build`, fresh, base, true);
  return fresh;
}

export async function assertParity(session: BuildSession, bridge: LuaBridge, base: State, label: string, variant: ProbeVariant, expectFallback = false): Promise<void> {
  const probed = await session.probe({ stats: STATS, variants: [variant] });
  const r = probed.results[0];
  assert(r.error === undefined, `${label}: probe error ${r.error}`);
  assert((r.fallback === true) === expectFallback, `${label}: fallback ${r.fallback} (${r.fallbackReason})`);
  assertSameState(`${label}: after the probe`, await state(session, bridge), base);
  await session.applyChanges(variant);
  // The committed build's stats after its full recalculation (the probe's base read).
  const committed = (await session.probe({ stats: STATS, variants: [] })).base;
  for (const k of STATS) {
    assert(Object.is(r.stats[k] ?? null, committed[k] ?? null), `${label}: ${k} probe ${String(r.stats[k])} != commit ${String(committed[k])}`);
  }
  await session.undoLastChange();
  assertSameState(`${label}: undo apply_changes`, await state(session, bridge), base);
}
