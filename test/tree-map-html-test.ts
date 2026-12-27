// The passive tree map as a file: the HTML renderer (src/tree-map-html.ts), the
// folder the maps are saved in (src/tree-map-store.ts) and the arguments of
// preview_passive_tree (proposalsOf in src/tree-map.ts). Offline: no Path of
// Building, no LuaJIT.
//
//   1. escapeHtml / safeJsonForScript: markup, comments and line separators.
//   2. Every kind of map (graph only, one proposal, several; both games) is one
//      self-contained document: no HTML sinks, no viewport heights, no URLs, and
//      scripts that parse and run; hostile names stay text.
//   3. The page itself, run on a small stand-in DOM (openPage) and used as a
//      reader would (tabs, views, search, presets): each proposal's own node
//      details, navigation to an ascendancy far off the main tree, what a graph
//      cut to its size limit says about omitted nodes, and Current keeping why an
//      unallocated node cannot be taken.
//   4. saveTreeMapHtml: name, idempotence, pruning, never in a PoB folder.
//   5. proposalsOf: what is refused before the engine is asked.
//
// (test/tree-map-test.ts and test/poe2-tree-map-test.ts import assertSelfContained and openPage.)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml, renderTreeMapHtml, safeJsonForScript } from '../src/tree-map-html.js';
import { mapsDir, MAX_MAP_FILES, saveTreeMapHtml } from '../src/tree-map-store.js';
import type { TreeMapGraphResponse, TreeMapNode, TreeMapPoints, TreeMapProposalPreview, TreeMapRenderPayload } from '../src/tree-map-types.js';
import { proposalsOf, type PreviewPassiveTreeArgs } from '../src/tree-map.js';
import { UserError } from '../src/validation.js';
import './_skip.js'; // temporary config folder

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---------------------------------------------------------------------------
// A map without a browser
// ---------------------------------------------------------------------------

/** The page's scripts: the data block and the code. */
function scriptsOf(html: string): { data: string; code: string[] } {
  const all = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  const data = all.filter((m) => m[1].includes('application/json'));
  assert(data.length === 1, `${data.length} data blocks`);
  return { data: data[0][2], code: all.filter((m) => !m[1].includes('application/json')).map((m) => m[2]) };
}

/** What would let the page load something, inject markup or size itself by the host frame's height. */
function documentProblems(html: string): string[] {
  const problems: string[] = [];
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) if (html.includes(sink)) problems.push(sink);
  for (const url of ['http://', 'https://', '//cdn', '@import', 'url(']) if (html.toLowerCase().includes(url)) problems.push(url);
  // (Attributes of real tags: the scripts and the escaped text of names may hold anything.)
  for (const m of html.replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/g, '$1').matchAll(/<\w+[^<>]*\s(?:src|href)\s*=/gi)) problems.push(m[0]);
  for (const m of html.matchAll(/(?<![\w.#-])[\d.]+(?:[sld]?v(?:h|b|max|min))\b/gi)) problems.push(`viewport height unit ${m[0]}`);
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
  for (const m of style.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/(?:^|[\s,])(?:html|body|:root)\s*(?:,|$)/.test(m[1].trim()) && /(?:^|[;\s])(?:min-|max-)?height\s*:/.test(m[2])) problems.push(`height on ${m[1].trim()}`);
  }
  if (/<(?:html|body)\b[^>]*style\s*=/i.test(html)) problems.push('inline style on html / body');
  return problems;
}

/** The map is one offline document whose scripts parse; returns the data in it. */
export function assertSelfContained(html: string, what: string): { game: string; title: string; graph: TreeMapGraphResponse; proposals: TreeMapProposalPreview[]; background: unknown } {
  assert(html.startsWith('<!DOCTYPE html>') && html.trimEnd().endsWith('</html>'), `${what}: not a whole document`);
  const problems = documentProblems(html);
  assert(problems.length === 0, `${what}: ${problems.join(', ')}`);
  const { data, code } = scriptsOf(html);
  assert(code.length === 1, `${what}: ${code.length} scripts`);
  for (const script of code) new Function(script); // throws on a syntax error
  return JSON.parse(data) as ReturnType<typeof assertSelfContained>;
}

type Handler = (event: Record<string, unknown>) => void;

/** As much of a DOM element as the page's script uses. Text is only ever set through text nodes. */
class FakeElement {
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  checked = false;
  open = false;
  focused = false;
  focus(): void { this.focused = true; }
  offsetWidth = 100;
  offsetHeight = 40;
  namespaceURI = 'svg';
  private handlers = new Map<string, Handler[]>();
  constructor(readonly tag: string, private text = '') {}
  get hidden(): boolean { return this.attributes.has('hidden'); }
  set hidden(on: boolean) { if (on) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get firstChild(): FakeElement | null { return this.children[0] ?? null; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(''); }
  get classList() {
    const names = () => new Set((this.attributes.get('class') ?? '').split(' ').filter(Boolean));
    const set = (all: Set<string>) => { this.attributes.set('class', [...all].join(' ')); };
    return {
      add: (n: string) => set(names().add(n)),
      remove: (n: string) => { const all = names(); all.delete(n); set(all); },
      toggle: (n: string, on: boolean) => { const all = names(); if (on) all.add(n); else all.delete(n); set(all); },
    };
  }
  setAttribute(name: string, value: unknown): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  appendChild(child: FakeElement): FakeElement {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeElement): void {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
  }
  addEventListener(type: string, handler: Handler): void { this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]); }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const h of this.handlers.get(type) ?? []) h({ type, target: this, preventDefault() {}, ...event });
  }
  all(): FakeElement[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  contains(node: FakeElement | null): boolean { return node != null && (node === this || this.all().includes(node)); }
  /** Only the one selector the page uses. */
  querySelectorAll(selector: string): FakeElement[] {
    assert(selector === '.item.on', `querySelectorAll(${selector}) is not in the stand-in DOM`);
    return this.all().filter((e) => ['item', 'on'].every((c) => (e.attributes.get('class') ?? '').split(' ').includes(c)));
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 700, height: 500 }; }
  getContext() { return { font: '', measureText: (t: string) => ({ width: t.length * 6 }) }; }
}

/** A map opened in a stand-in browser, used through what its reader sees. */
export interface Page {
  text(id: string): string;
  element(id: string): FakeElement;
  /** The rendered disclosure, including its summary, checkboxes and ordered calls. */
  panel(title: string): FakeElement;
  /** Labels of the buttons in a part of the page. */
  buttons(id: string): string[];
  /** Presses the button of `id` whose text starts with `label`. */
  press(id: string, label: string): void;
  /** Finds a node by id, as typing it and Enter do, and returns its details. */
  show(node: number): string;
  /** The details shown now. */
  details(): string;
  /** The centre and width of the view, in tree units. */
  view(): { x: number; y: number; width: number };
  /** Every element the script made. */
  tags(): Set<string>;
}

export function openPage(html: string): Page {
  const { data, code } = scriptsOf(html);
  const byId = new Map<string, FakeElement>();
  for (const m of html.matchAll(/<(\w+)[^>]*\bid="([\w-]+)"[^>]*>/g)) {
    const e = new FakeElement(m[1], m[2] === 'tree-data' ? data : '');
    if (/\shidden(?=[\s>])/.test(m[0])) e.hidden = true;
    byId.set(m[2], e);
  }
  const get = (id: string): FakeElement => {
    const e = byId.get(id);
    assert(e, `the page has no element #${id}`);
    return e;
  };
  // Preserve the search container's static descendants for focus transitions.
  get('search-box').appendChild(get('search'));
  get('search-box').appendChild(get('found'));
  const document = {
    hidden: false,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeElement('#text', text),
    addEventListener() {},
  };
  const window = { matchMedia: () => ({ matches: true }) }; // reduced motion: every move is immediate
  new Function('document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', code[0])(
    document, window, () => ({ fontFamily: 'sans' }), () => 0, () => {}, () => 0, () => {},
  );
  const buttonsOf = (id: string) => get(id).all().filter((e) => e.tag === 'button');
  return {
    text: (id) => get(id).textContent,
    element: get,
    panel(title) {
      const panel = get('panels').children.find((e) => e.tag === 'details' && e.getAttribute('data-title') === title);
      assert(panel, 'missing panel ' + title);
      return panel;
    },
    buttons: (id) => buttonsOf(id).map((b) => b.textContent),
    press(id, label) {
      const b = buttonsOf(id).find((x) => x.textContent.startsWith(label));
      assert(b, `no button "${label}" in #${id}: ${buttonsOf(id).map((x) => x.textContent).join(' / ')}`);
      b.dispatch('click');
    },
    show(node) {
      const search = get('search');
      search.value = `#${node}`;
      search.dispatch('input');
      search.dispatch('keydown', { key: 'Enter' });
      const details = get('detail').textContent;
      assert(details.includes(`#${node}`), `node ${node} is not on the map: ${details}`);
      return details;
    },
    details: () => get('detail').textContent,
    view() {
      const [x, y, w, h] = (get('tree').getAttribute('viewBox') ?? '').split(' ').map(Number);
      assert([x, y, w, h].every(Number.isFinite), `viewBox ${get('tree').getAttribute('viewBox')}`);
      return { x: x + w / 2, y: y + h / 2, width: w };
    },
    tags: () => new Set([...byId.values()].flatMap((e) => e.all().map((c) => c.tag))),
  };
}

// ---------------------------------------------------------------------------
// Sample maps
// ---------------------------------------------------------------------------

const SCRIPT_BREAKERS = ['<script>alert(1)</script>', '</script><script>alert(2)//', '<!-- a -->', '<img src=x onerror=alert(3)>', 'a\u2028b\u2029c', `"'&\\`];

const points = (used: number, extra: Partial<TreeMapPoints> = {}): TreeMapPoints => ({ used, max: 123, remaining: 123 - used, ascendancyUsed: 0, ascendancyMax: 8, ...extra });
const node = (id: number, x: number, y: number, extra: Partial<TreeMapNode> = {}): TreeMapNode => ({ id, name: `Small ${id}`, type: 'Normal', x, y, allocated: false, ...extra });

/** A main tree of six nodes within 1000 units of the centre. */
function graph(extra: Partial<TreeMapGraphResponse> = {}): TreeMapGraphResponse {
  return {
    treeVersion: '3_26', className: 'Witch', ascendancy: 'Occultist', secondaryAscendancy: null, points: points(3),
    nodes: [
      node(1, 0, 0, { name: 'WITCH', type: 'ClassStart', allocated: true }),
      node(2, 200, 0, { allocated: true, stats: ['+10 to Intelligence'] }),
      node(3, 400, 0, { name: 'Deep Wisdom', type: 'Notable', allocated: true, stats: ['+20 to Intelligence'] }),
      node(4, 600, 0, { reachable: true, pathCost: 1 }),
      node(5, 1000, 0, { name: 'Pain Attunement', type: 'Keystone', reachable: true, pathCost: 3 }),
      node(6, -1000, 0, { reachable: false }),
    ],
    edges: [[1, 2], [2, 3], [3, 4], [4, 5]],
    clusters: [{ id: 'g1', label: 'Deep Wisdom', group: 1, x: 300, y: 0, points: 2, weaponSet: 0, nodes: [2, 3], notables: ['Deep Wisdom'] }],
    truncated: false, omittedCount: 0, caveats: [],
    ...extra,
  };
}

function proposal(label: string, extra: Partial<TreeMapProposalPreview> = {}): TreeMapProposalPreview {
  return {
    label, valid: true,
    points: { before: points(3), after: points(4), net: 1, spent: 1, refunded: 0, ascendancySpent: 0, ascendancyRefunded: 0 },
    added: [], removed: [], weaponSetChanged: [], attributeChanged: [], masteries: [], joinOrder: [], routes: [], clusters: [], caveats: [], applySteps: [],
    proposalNodes: [], proposalEdges: [],
    ...extra,
  };
}

const BACKGROUND = { nodes: [[1, 0, 0, 'C'], [2, 200, 0, 's'], [3, 400, 0, 'N'], [4, 600, 0, 's'], [900, 0, 900, 's']] as Array<[number, number, number, string]>, edges: [[1, 2]] as Array<[number, number]> };

const addNode4 = (label: string): TreeMapProposalPreview => proposal(label, {
  added: [{ id: 4, name: 'Small 4', type: 'Normal', pointCost: 'passive' }], joinOrder: [4],
  routes: [{ target: { id: 4, name: 'Small 4' }, path: [{ id: 3, name: 'Deep Wisdom', alreadyAllocated: true }, { id: 4, name: 'Small 4' }], pointsAdded: 1 }],
  applySteps: [{ tool: 'allocate_nodes', args: { nodes: [4], game: 'poe1' } }],
  proposalNodes: [node(4, 600, 0, { allocated: true, stats: ['5% increased Damage'] })], proposalEdges: [[3, 4]],
});

const WEAPON_SET_POINTS = { weaponSets: { set1: 1, set2: 0, max: 24 } };

/** PoE2: node 3 in weapon set 1, node 4 an unallocated attribute node. */
function graph2(extra: Partial<TreeMapGraphResponse> = {}): TreeMapGraphResponse {
  const base = graph({ treeVersion: '1_0', className: 'Shadow', ascendancy: 'Assassin', points: points(3, WEAPON_SET_POINTS) });
  base.nodes[2].weaponSet = 1;
  base.nodes[3] = node(4, 600, 0, { name: 'Attribute', reachable: true, pathCost: 1, stats: ['+5 to any Attribute'] });
  return { ...base, ...extra };
}

/** Allocates the attribute node 4 with one attribute, and moves node 3 to weapon set 2. */
function attributeProposal(label: string, attribute: 'str' | 'dex' | 'int', name: string): TreeMapProposalPreview {
  return proposal(label, {
    points: { ...proposal('').points, before: points(3, WEAPON_SET_POINTS), after: points(4, { weaponSets: { set1: 0, set2: 1, max: 24 } }) },
    added: [{ id: 4, name, type: 'Normal', pointCost: 'passive', attribute }], joinOrder: [4],
    weaponSetChanged: [{ id: 3, name: 'Deep Wisdom', from: 1, to: 2 }],
    applySteps: [{ tool: 'allocate_nodes', args: { nodes: [4], attribute, game: 'poe2' } }],
    proposalNodes: [node(4, 600, 0, { name, allocated: true, attribute, stats: [`+5 to ${name}`] }), node(3, 400, 0, { name: 'Deep Wisdom', type: 'Notable', allocated: true, weaponSet: 2 })],
    proposalEdges: [[3, 4]],
  });
}

const map = (game: 'poe1' | 'poe2', g: TreeMapGraphResponse, proposals?: TreeMapProposalPreview[], title = 'Test map'): string =>
  renderTreeMapHtml({ game, title, graph: g, ...(proposals ? { proposals } : {}) } satisfies TreeMapRenderPayload);

function has(text: string, parts: string[], what: string): void {
  for (const p of parts) assert(text.includes(p), `${what}: "${p}" missing from: ${text}`);
}

function lacks(text: string, parts: string[], what: string): void {
  for (const p of parts) assert(!text.includes(p), `${what}: "${p}" must not be in: ${text}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function test1Escaping(): void {
  log('1. escapeHtml / safeJsonForScript');
  assert(escapeHtml(`<a href="x" id='y'>&`) === '&lt;a href=&quot;x&quot; id=&#39;y&#39;&gt;&amp;', `escapeHtml: ${escapeHtml(`<a href="x" id='y'>&`)}`);
  for (const text of SCRIPT_BREAKERS) {
    assert(!/[<>"']/.test(escapeHtml(text)), `escapeHtml(${JSON.stringify(text)}): ${escapeHtml(text)}`);
    const json = safeJsonForScript({ [text]: [text] });
    assert(!/[<>&\u2028\u2029]/.test(json), `safeJsonForScript(${JSON.stringify(text)}): ${json}`);
    assert(JSON.stringify(JSON.parse(json)) === JSON.stringify({ [text]: [text] }), `safeJsonForScript changes ${JSON.stringify(text)}`);
  }
  for (const [text, token] of [['</script>', '\\u003c/script\\u003e'], ['<!--', '\\u003c!--'], ['-->', '--\\u003e'], ['\u2028', '\\u2028'], ['\u2029', '\\u2029']]) {
    assert(safeJsonForScript(text) === `"${token}"`, `safeJsonForScript(${JSON.stringify(text)}) = ${safeJsonForScript(text)}`);
  }
  assert(safeJsonForScript(undefined) === 'null', 'nothing is null, not an empty script');
  log('  ok');
}

function test2Documents(): void {
  log('2. Self-contained documents');
  // The checks themselves notice what they look for.
  for (const bad of ['x.innerHTML = y', '<style>.a { height: 100vh; }</style>', '<style>.a { height: calc(50dvh - 2px); }</style>', '<style>.a { width: 10vmax; }</style>',
    '<style>html, body { height: 100%; }</style>', '<style>body { margin: 0; min-height: 100%; }</style>', '<a href="https://example.com">', '<link href=//cdn.example.com/x.css>', '.a { background: url(x.png) }']) {
    assert(documentProblems(bad).length > 0, `the document check misses ${bad}`);
  }
  assert(documentProblems('<style>#tree { height: 500px; } .wrap { width: 100%; }</style>').length === 0, 'the document check refuses plain sizes');

  const maps: Array<[string, string, number]> = [
    ['PoE1 graph', map('poe1', graph()), 0],
    ['PoE1 graph with a background', map('poe1', graph({ background: BACKGROUND })), 0],
    ['PoE1 proposal', map('poe1', graph(), [addNode4('One')]), 1],
    ['PoE1 proposals', map('poe1', graph(), [addNode4('One'), proposal('Two', { valid: false, refusals: ['No path'], failedStep: 2 })]), 2],
    ['PoE2 graph', map('poe2', graph2({ perspectiveWeaponSet: 2 })), 0],
    ['PoE2 proposal', map('poe2', graph2(), [attributeProposal('Str', 'str', 'Strength')]), 1],
    ['PoE2 proposals', map('poe2', graph2({ background: BACKGROUND }), [attributeProposal('Str', 'str', 'Strength'), attributeProposal('Int', 'int', 'Intelligence')]), 2],
  ];
  for (const [what, html, proposals] of maps) {
    const data = assertSelfContained(html, what);
    assert(data.proposals.length === proposals && data.graph.nodes.length === 6 && data.title === 'Test map' && what.startsWith(data.game === 'poe2' ? 'PoE2' : 'PoE1'), `${what}: data ${JSON.stringify(data).slice(0, 200)}`);
    const page = openPage(html);
    has(page.text('subtitle'), [data.game === 'poe2' ? 'Path of Exile 2' : 'Path of Exile 1', data.graph.className], `${what}: header`);
    assert(page.buttons('views').length === (proposals > 0 ? 3 : 0), `${what}: views ${page.buttons('views')}`);
    assert(page.buttons('proposals').length === (proposals > 1 ? proposals : 0), `${what}: tabs ${page.buttons('proposals')}`);
  }

  // One proposal is a diff against the tree; a refused alternative says why.
  const diff = openPage(maps[2][1]);
  has(diff.text('proposals'), ['One', '+1 point'], 'single proposal');
  has(diff.text('legend'), ['Added1'], 'legend of the diff');
  has(diff.text('panels'), ['Added (1)', 'Small 4', 'allocate_nodes {"nodes":[4],"game":"poe1"}'], 'panels');
  has(diff.panel('Changes').textContent, ['Net changes by type. See Apply for the exact call order.', '+1 pt'], 'net checklist');
  has(diff.panel('Routes').textContent, ['Deep Wisdom › Small 4', '+1 pt'], 'route path and cost');
  const check = diff.panel('Changes').all().find((e) => e.getAttribute('type') === 'checkbox');
  assert(check?.getAttribute('aria-label') === 'Done: Small 4 #4', 'the check identifies its node');
  check.checked = true;
  check.dispatch('change');
  assert(check.parentNode?.getAttribute('class') === 'done', 'checking a change marks its row');
  assert(!diff.panel('Apply').open, 'calls start collapsed');
  diff.press('panels', 'Apply');
  assert(diff.panel('Apply').open && diff.panel('Apply').firstChild?.focused, 'the shortcut opens Apply and focuses its summary');
  diff.press('panels', 'Small 4');
  has(diff.details(), ['Small 4', '#4'], 'clicking a checklist row pins the node');
  const box = diff.element('search-box'), input = diff.element('search'), found = diff.element('found');
  input.value = 'Deep Wisdom';
  input.dispatch('input');
  assert(!found.hidden && found.firstChild, 'typing opens the search results');
  box.dispatch('focusout', { target: input, relatedTarget: found.firstChild });
  assert(!found.hidden, 'tabbing from the input to a result keeps the list open');
  box.dispatch('focusout', { target: found.firstChild, relatedTarget: diff.element('zoom').firstChild });
  assert(found.hidden, 'tabbing from the results to zoom dismisses the list');
  input.dispatch('input');
  diff.press('found', 'Deep Wisdom');
  assert(found.hidden && diff.details().includes('#3'), 'clicking a result dismisses the list and pins the node');
  has(diff.show(4), ['Not allocated \u2192 allocated', 'Requested node', '5% increased Damage'], 'added node');
  const alternatives = openPage(maps[3][1]);
  alternatives.press('proposals', 'Two');
  has(alternatives.text('notes'), ['Refused at step 2', 'No path'], 'refused alternative');
  lacks(alternatives.text('panels'), ['Apply', 'allocate_nodes'], 'no calls for a refused proposal');
  const sets = openPage(maps[6][1]);
  has(sets.text('budgets'), ['Weapon Set 1', 'Weapon Set 2', '0 \u2192 1 / 24', '23 left'], 'weapon-set budgets');
  has(sets.panel('Changes').textContent, ['Weapon Set 1 → Weapon Set 2'], 'set transition');
  has(sets.show(3), ['Allocated (Weapon Set 1) \u2192 allocated (Weapon Set 2)'], 'moved node');

  // Hostile text: shown as text, never markup, in the title, names, stats, labels, refusals and jewel names.
  for (const evil of SCRIPT_BREAKERS) {
    const g = graph({ className: evil, caveats: [evil] });
    g.nodes[2] = { ...g.nodes[2], name: evil, stats: [evil] };
    g.clusters[0] = { ...g.clusters[0], label: evil, notables: [evil] };
    g.nodes[3] = { ...g.nodes[3], legalRefusal: evil };
    const hostile = addNode4(evil);
    hostile.applySteps[0].args.nodes = [4, evil + ', 5'];
    const html = map('poe1', g, [hostile, proposal(evil, { valid: false, refusals: [evil] })], evil);
    assertSelfContained(html, `hostile ${JSON.stringify(evil)}`);
    assert((html.match(/<script\b/g) ?? []).length === 2 && !/<img\b/i.test(html) && !html.includes('<!--'), `hostile ${JSON.stringify(evil)}: markup in the document`);
    const page = openPage(html);
    has(page.show(3), [evil], 'hostile name');
    has(page.text('notes') + page.text('proposals') + page.text('panels'), [evil], 'hostile labels');
    has(page.text('notes'), [evil], 'unfamiliar caveats stay intact');
    has(page.panel('Apply').textContent, [JSON.stringify(hostile.applySteps[0].args)], 'line breaks preserve JSON and hostile arguments');
    page.press('views', 'Current');
    has(page.show(4), [`Cannot be allocated now: ${evil}`], 'hostile refusal');
    lacks([...page.tags()].join(' '), ['img', 'script'], 'elements made');
  }
  log(`  ok (${maps.length} maps, ${SCRIPT_BREAKERS.length} hostile texts)`);
}

function test3Page(): void {
  log('3a. Each proposal keeps its own details of a node');
  const page = openPage(map('poe2', graph2(), [attributeProposal('Str', 'str', 'Strength'), attributeProposal('Int', 'int', 'Intelligence')]));
  // The pinned details follow the tab; going back and forth never mixes them.
  page.show(4);
  for (const [tab, mine, other] of [['Str', 'Strength', 'Intelligence'], ['Int', 'Intelligence', 'Strength'], ['Str', 'Strength', 'Intelligence']]) {
    page.press('proposals', tab);
    for (const view of ['Diff', 'Proposed']) {
      page.press('views', view);
      has(page.details(), [mine, `Attribute: ${mine}`, `+5 to ${mine}`], `${tab}, ${view}`);
      lacks(page.details(), [other, 'any Attribute'], `${tab}, ${view}`);
    }
    page.press('views', 'Current');
    has(page.details(), ['Not allocated', '+5 to any Attribute'], `${tab}, Current`);
    lacks(page.details(), ['Strength', 'Intelligence'], `${tab}, Current`);
    page.press('views', 'Diff');
  }
  // The same for a node the graph does not list: a proposal's choice is not the current tree's.
  const omitted = graph2({ truncated: true, omittedCount: 1 });
  omitted.nodes = omitted.nodes.filter((n) => n.id !== 4);
  const cut = openPage(map('poe2', omitted, [attributeProposal('Str', 'str', 'Strength'), attributeProposal('Int', 'int', 'Intelligence')]));
  has(cut.show(4), ['+5 to Strength'], 'omitted node, first proposal');
  cut.press('views', 'Current');
  lacks(cut.details(), ['+5 to Strength', 'Attribute: '], 'omitted node, Current');
  cut.press('proposals', 'Int');
  cut.press('views', 'Diff');
  has(cut.details(), ['+5 to Intelligence'], 'omitted node, second proposal');
  lacks(cut.details(), ['Strength'], 'omitted node, second proposal');
  log('  ok');

  log('3b. Navigation reaches an ascendancy far off the main tree');
  const FAR = { x: 40_000, y: -30_000 };
  const far = graph();
  far.nodes.push(node(50, FAR.x, FAR.y, { name: 'Occultist', type: 'AscendClassStart', ascendancyName: 'Occultist', allocated: true }),
    node(51, FAR.x + 200, FAR.y, { name: 'Void Beacon', type: 'Notable', ascendancyName: 'Occultist', allocated: true }));
  for (const [what, html] of [['graph', map('poe1', far)], ['proposal', map('poe1', far, [addNode4('One')])]] as const) {
    const p = openPage(html);
    p.press('presets', 'Full Tree');
    const full = p.view();
    assert(Math.abs(full.x) <= 1000 && Math.abs(full.y) <= 1000 && full.width < 10_000, `${what}: Full Tree frames the main tree: ${JSON.stringify(full)}`);
    p.show(51);
    const at = p.view();
    assert(Math.abs(at.x - (FAR.x + 200)) < 1 && Math.abs(at.y - FAR.y) < 1, `${what}: the view stops at ${JSON.stringify(at)}, not on the ascendancy node`);
    p.press('presets', 'Ascendancy');
    const asc = p.view();
    assert(Math.abs(asc.x - (FAR.x + 100)) < 1 && Math.abs(asc.y - FAR.y) < 1, `${what}: Ascendancy frames ${JSON.stringify(asc)}`);
  }
  log('  ok');

  log('3c. A graph cut to its size limit');
  // 700 is known to be allocated from its cluster only, 900 not at all.
  const background = { ...BACKGROUND, nodes: [...BACKGROUND.nodes, [700, 800, 400, 'N'] as [number, number, number, string]] };
  const clusters = [...graph2().clusters, { id: 'g7-ws2', label: 'Far Notable', group: 7, x: 800, y: 400, points: 1, weaponSet: 2 as const, nodes: [700], notables: ['Far Notable'] }];
  const truncated = { background, clusters, truncated: true, omittedCount: 2 };
  const cutPage = openPage(map('poe2', graph2(truncated)));
  has(cutPage.show(700), ['Allocated (Weapon Set 2)'], 'allocated by cluster evidence');
  has(cutPage.show(900), ['Allocation omitted (graph truncated)'], 'unknown node');
  lacks(cutPage.details(), ['Not allocated'], 'unknown node');
  has(cutPage.text('notes'), ['2 nodes omitted'], 'note of the omission');
  has(openPage(map('poe2', graph2({ background }))).show(900), ['Not allocated'], 'a whole graph does know');
  // The other proposal knows nothing about 700 either; its cluster still does, in every view.
  const beside = openPage(map('poe2', graph2(truncated), [attributeProposal('Str', 'str', 'Strength')]));
  for (const view of ['Diff', 'Proposed', 'Current']) {
    beside.press('views', view);
    has(beside.show(700).toLowerCase(), ['allocated (weapon set 2)'], `cluster evidence, ${view}`);
    lacks(beside.details().toLowerCase(), ['not allocated'], `cluster evidence, ${view}`);
    has(beside.show(900), ['Allocation omitted (graph truncated)'], `unknown node, ${view}`);
  }
  // A refund whose old choice is known: the cluster gives the weapon set, the refund the choice, and what is left of the node afterwards clears neither.
  const refund = openPage(map('poe2', graph2(truncated), [proposal('Refund', {
    removed: [{ id: 700, name: 'Dexterity', type: 'Normal', pointCost: 'passive', attribute: 'dex', reason: 'dependent' }],
    proposalNodes: [node(700, 800, 400, { name: 'Attribute', stats: ['+5 to any Attribute'] })],
  })]));
  has(refund.show(700), ['Allocated (Weapon Set 2) \u2192 not allocated', 'Attribute: Dexterity', 'Loses its connection to the tree'], 'refund, Diff');
  has(refund.text('panels'), ['Refund (1)', 'Weapon Set 2', 'Dexterity'], 'refund, checklist');
  refund.press('views', 'Current');
  has(refund.details(), ['Allocated (Weapon Set 2)', 'Attribute: Dexterity', 'The proposal removes it'], 'refund, Current');
  log('  ok');

  log('3d. Current keeps why a node is not taken');
  const frontier = graph();
  frontier.nodes[4] = { ...frontier.nodes[4], legalRefusal: 'keystones go on the main tree only' };
  const now = openPage(map('poe1', frontier, [addNode4('One')]));
  now.press('views', 'Current');
  has(now.show(4), ['Not allocated', 'Reachable for 1 point', 'The proposal allocates it'], 'Current: a node the proposal takes');
  has(now.show(5), ['Not allocated', 'Cannot be allocated now: keystones go on the main tree only'], 'Current: refused');
  has(now.show(6), ['Not allocated', 'Not reachable from the current tree'], 'Current: unreachable');
  // The proposal's own record of a node (after its change) never replaces the current tree's answer.
  const stale = addNode4('One');
  stale.proposalNodes!.push(node(5, 1000, 0, { name: 'Pain Attunement', type: 'Keystone', reachable: true, pathCost: 2 }));
  const kept = openPage(map('poe1', graph(), [stale]));
  kept.press('views', 'Current');
  has(kept.show(5), ['Reachable for 3 points'], 'Current: the cost from the current tree');
  // For a node the graph left out nothing is known about now: the cost after the proposal is not passed off as today's.
  const without = graph({ truncated: true, omittedCount: 1 });
  without.nodes = without.nodes.filter((n) => n.id !== 5);
  const unknown = openPage(map('poe1', without, [stale]));
  unknown.press('views', 'Current');
  has(unknown.show(5), ['Pain Attunement'], 'Current: omitted from the graph');
  lacks(unknown.details(), ['Reachable'], 'Current: omitted from the graph');
  const inSet = openPage(map('poe2', graph2({ perspectiveWeaponSet: 2 }), [attributeProposal('Str', 'str', 'Strength')]));
  inSet.press('views', 'Current');
  has(inSet.show(4), ['Reachable for 1 point in Weapon Set 2'], 'Current: the perspective');
  log('  ok');
}

function test4Store(): void {
  log('4. The map folder');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pob-mcp-tree-maps-')));
  try {
    const config = path.join(root, 'config');
    const env = { POB_MCP_CONFIG_DIR: config };
    const dir = path.join(config, 'maps');
    assert(mapsDir(env) === dir, `mapsDir: ${mapsDir(env)}`);
    const html = map('poe1', graph());
    const file = saveTreeMapHtml(html, env);
    const expected = `passive-tree-${createHash('sha256').update(html, 'utf8').digest('hex').slice(0, 12)}.html`;
    assert(file === path.join(dir, expected) && readFileSync(file, 'utf8') === html, `saved as ${file}, expected ${expected}`);
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(file, old, old);
    assert(saveTreeMapHtml(html, env) === file && readdirSync(dir).length === 1, `the same map again: ${readdirSync(dir)}`);
    assert(statSync(file).mtimeMs > Date.now() - 60_000, 'saving a map again makes it the newest');
    writeFileSync(file, 'cut short');
    assert(saveTreeMapHtml(html, env) === file && readFileSync(file, 'utf8') === html, 'a damaged file is written again');
    const second = saveTreeMapHtml(map('poe1', graph(), [addNode4('One')]), env);
    assert(second !== file && readdirSync(dir).length === 2, 'another map is another file');

    // Pruning: MAX_MAP_FILES maps stay, the oldest go, nothing else is touched.
    const foreign = ['notes.txt', 'passive-tree-mine.html', 'passive-tree-0123456789ab.html.bak', 'passive-tree-0123456789AB.html', 'my-passive-tree-0123456789ab.html'];
    for (const name of foreign) writeFileSync(path.join(dir, name), name);
    mkdirSync(path.join(dir, 'passive-tree-ffffffffffff.html'));
    const seeded = Array.from({ length: MAX_MAP_FILES + 3 }, (_, i) => `passive-tree-${i.toString(16).padStart(12, '0')}.html`);
    for (const [i, name] of [...foreign, ...seeded].entries()) {
      if (!foreign.includes(name)) writeFileSync(path.join(dir, name), name);
      const at = new Date(Date.UTC(2020, 0, 1) + i * 60_000); // the later in the list, the newer
      utimesSync(path.join(dir, name), at, at);
    }
    const third = saveTreeMapHtml(map('poe2', graph2()), env);
    const maps = readdirSync(dir).filter((n) => /^passive-tree-[0-9a-f]{12}\.html$/.test(n) && statSync(path.join(dir, n)).isFile());
    assert(maps.length === MAX_MAP_FILES, `${maps.length} maps left, not ${MAX_MAP_FILES}`);
    for (const f of [file, second, third]) assert(existsSync(f), `${path.basename(f)}, one of the newest, was pruned`);
    const left = seeded.filter((n) => maps.includes(n));
    assert(JSON.stringify(left) === JSON.stringify(seeded.slice(-(MAX_MAP_FILES - 3))), `not the oldest were pruned: ${left[0]} is the oldest left`);
    for (const name of foreign) assert(readFileSync(path.join(dir, name), 'utf8') === name, `${name} was touched`);
    assert(statSync(path.join(dir, 'passive-tree-ffffffffffff.html')).isDirectory(), 'a folder was touched');
    assert(!readdirSync(dir).some((n) => n.endsWith('.tmp')), 'a temporary file is left');

    // A config folder inside a PoB install of either game: refused, nothing written.
    for (const [name, base, repo] of [['PoE1', '.', 'PathOfBuilding'], ['PoE1-clone', 'src', 'PathOfBuilding'], ['PoE2', '.', 'PathOfBuilding-PoE2'], ['PoE2-clone', 'src', 'PathOfBuilding-PoE2']]) {
      const install = path.join(root, name);
      mkdirSync(path.join(install, base, 'Modules'), { recursive: true });
      for (const lua of ['Launch.lua', 'Modules/Build.lua']) writeFileSync(path.join(install, base, lua), '-- fake');
      writeFileSync(path.join(install, 'manifest.xml'), `<PoBVersion><Source part="program" url="PathOfBuildingCommunity/${repo}/"/></PoBVersion>`);
      const before = readdirSync(install);
      for (const inside of [install, path.join(install, 'a', 'b')]) {
        let error: unknown;
        try { saveTreeMapHtml(html, { POB_MCP_CONFIG_DIR: inside }); } catch (e) { error = e; }
        assert(error instanceof Error && /lies in a Path of Building folder/.test(error.message), `${inside}: ${String(error)}`);
      }
      assert(JSON.stringify(readdirSync(install)) === JSON.stringify(before), `${name}: something was written into the install: ${readdirSync(install)}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  log(`  ok (${MAX_MAP_FILES} maps kept)`);
}

function test5Arguments(): void {
  log('5. proposalsOf');
  const refused = (game: 'poe1' | 'poe2', args: PreviewPassiveTreeArgs, pattern: RegExp): void => {
    let error: unknown;
    try { proposalsOf(args, game); } catch (e) { error = e; }
    const what = `${game} ${JSON.stringify(args)}`;
    assert(error instanceof UserError, `${what}: ${error === undefined ? 'accepted' : String(error)}`);
    assert(pattern.test(error.message), `${what}: ${error.message}`);
  };
  const step = (s: object): PreviewPassiveTreeArgs => ({ proposals: [{ label: 'Plan', steps: [{ allocate: [1] }, s] }] });

  // The other game's fields, an empty list too, at the top level and in a step.
  refused('poe2', { masteries: [] }, /masteries are PoE1 only/);
  refused('poe2', { allocate: [1], masteries: [{ node: 2, effect: 3 }] }, /masteries are PoE1 only/);
  refused('poe2', step({ allocate: [1], masteries: [] }), /^Proposal "Plan", step 2: masteries are PoE1 only/);
  refused('poe1', { attributes: [] }, /attributes: PoE2 only/);
  refused('poe1', { weaponSet: 1 }, /weaponSet: PoE2 only/);
  refused('poe1', { allocate: [1], weaponSet: 1, attribute: 'dex' }, /weaponSet, attribute: PoE2 only/);
  refused('poe1', step({ allocate: [1], attributes: [] }), /^Proposal "Plan", step 2: attributes: PoE2 only/);

  // `target` is the whole tree: nothing beside it, not even an empty list.
  refused('poe1', { target: [1], allocate: [] }, /`target` is the whole tree.*cannot be combined with allocate;/);
  refused('poe1', { target: [1], deallocate: [2], masteries: [] }, /cannot be combined with deallocate, masteries;/);
  refused('poe2', { target: [1], weaponSet: 1 }, /cannot be combined with weaponSet;/);
  refused('poe2', step({ target: [1], attribute: 'str' }), /^Proposal "Plan", step 2: `target`.*attribute;/);
  refused('poe1', { target: [] }, /target needs at least one node/);
  refused('poe1', step({ target: [] }), /^Proposal "Plan", step 2: target needs at least one node/);
  refused('poe1', { keepAscendancy: true }, /keepAscendancy only applies to `target`/);
  refused('poe1', { allocate: [1], keepAscendancy: false }, /keepAscendancy only applies to `target`/);

  // `proposals` or the top-level fields, not both; `weaponSet` alone is the graph's perspective.
  for (const extra of [{ allocate: [] }, { target: [1] }, { keepAscendancy: false }, { deallocate: [4], masteries: [] }] as PreviewPassiveTreeArgs[]) {
    refused('poe1', { ...step({ allocate: [2] }), ...extra }, new RegExp(`^Pass either \`proposals\` or ${Object.keys(extra).join(', ')} at the top level`));
  }

  // Steps that change nothing.
  refused('poe1', step({}), /^Proposal "Plan", step 2: nothing to change/);
  refused('poe1', step({ allocate: [], deallocate: [] }), /^Proposal "Plan", step 2: nothing to change/);
  refused('poe1', { allocate: [] }, /^nothing to change/);
  refused('poe2', { attribute: 'dex' }, /^nothing to change/);

  const same = (actual: unknown, expected: unknown, what: string): void =>
    assert(JSON.stringify(actual) === JSON.stringify(expected), `${what}: ${JSON.stringify(actual)}`);
  same(proposalsOf({}, 'poe1'), [], 'no changes');
  same(proposalsOf({ focus: [1], hops: 2, render: 'file' }, 'poe1'), [], 'a graph only');
  same(proposalsOf({ weaponSet: 2 }, 'poe2'), [], 'a perspective only');
  same(proposalsOf({ allocate: [1], deallocate: [] }, 'poe1'), [{ label: 'Proposal', steps: [{ allocate: [1] }] }], 'empty lists beside a change are left out');
  same(proposalsOf({ target: ['A'], keepAscendancy: false }, 'poe1'), [{ label: 'Proposal', steps: [{ target: ['A'], keepAscendancy: false }] }], 'target');
  same(proposalsOf({ ...step({ allocate: [2], weaponSet: 1, attributes: [] }), weaponSet: 2 }, 'poe2'),
    [{ label: 'Plan', steps: [{ allocate: [1] }, { allocate: [2], weaponSet: 1 }] }], 'proposals with a perspective');
  log('  ok');
}

// (The other tree map suites import the helpers.)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  test1Escaping();
  test2Documents();
  test3Page();
  test4Store();
  test5Arguments();
  log('ALL TESTS PASSED');
}
