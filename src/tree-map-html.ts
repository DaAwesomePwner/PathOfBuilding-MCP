import type { TreeMapRenderPayload } from './tree-map-types.js';

/**
 * Renders a passive tree map as one self-contained HTML document: no external
 * file, font, image or request. It works as a file opened in a browser and
 * inside a chat host's HTML frame, so the page has no background, outer border
 * or side padding of its own, takes the host's colours when they are defined,
 * and never sizes anything by the viewport's height (the frame follows the
 * content's height).
 *
 * Node names, stats, labels and refusals are untrusted text. They reach the
 * page only as escaped JSON (`safeJsonForScript`) and the page's script puts
 * them in the document only as text nodes and attributes. Keep it that way.
 */

/** Text for HTML markup and quoted attributes. */
export function escapeHtml(s: string): string {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(s).replace(/[&<>"']/g, (c) => entities[c]);
}

/** JSON that is safe inside a script element: no `</script>`, `<!--` or line separator survives in it. */
export function safeJsonForScript(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  return json.replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function renderTreeMapHtml(payload: TreeMapRenderPayload): string {
  const { background: own, ...graph } = payload.graph;
  const data = {
    game: payload.game,
    title: payload.title,
    graph,
    proposals: payload.proposals ?? [],
    background: payload.background ?? own ?? null,
  };
  const title = escapeHtml(payload.title);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
<header><h1>${title}</h1><div class="muted" id="subtitle"></div></header>
${BODY}
</div>
<script type="application/json" id="tree-data">${safeJsonForScript(data)}</script>
<script>
(function () {
'use strict';
${CLIENT_BASE}
${CLIENT_MODEL}
${CLIENT_MAP}
${CLIENT_LABELS}
${CLIENT_DETAILS}
${CLIENT_PANELS}
${CLIENT_INPUT}
${CLIENT_START}
})();
</script>
</body>
</html>
`;
}

// The host's variables win; the --fb-* values are for a page opened on its own.
const STYLE = `
:root {
  color-scheme: light dark;
  --fb-fg: #e5e7eb; --fb-muted: #9ca3af; --fb-card: #12151c; --fb-popover: #1b1f29; --fb-secondary: #1f2430;
  --fb-border: #323846; --fb-primary: #3b82f6; --fb-red: #f87171; --fb-warn: #f59e0b; --fb-green: #34d399;
  --set1: #d97706; --set2: #0ea5e9; --set3: #a855f7; --changed: #e24d8b;
}
@media (prefers-color-scheme: light) {
  :root {
    --fb-fg: #1f2328; --fb-muted: #5f6673; --fb-card: #ffffff; --fb-popover: #ffffff; --fb-secondary: #f1f3f6;
    --fb-border: #d5d9e0; --fb-primary: #1d4ed8; --fb-red: #dc2626; --fb-warn: #b45309; --fb-green: #059669;
    --set1: #b45309; --set2: #0284c7; --set3: #9333ea; --changed: #be185d;
  }
}
.wrap {
  --fg: var(--foreground, var(--fb-fg)); --mut: var(--muted-foreground, var(--fb-muted));
  --mut-ui: color-mix(in srgb, var(--mut) 70%, var(--fg));
  --surface: var(--card, var(--fb-card)); --pop: var(--popover, var(--fb-popover));
  --sec: var(--secondary, var(--fb-secondary)); --line: var(--border, var(--fb-border));
  --pri: var(--primary, var(--fb-primary)); --red: var(--destructive, var(--fb-red));
  --warn: var(--warning, var(--fb-warn)); --green: var(--success, var(--fb-green));
  --rad: var(--radius, 8px);
  --quiet: var(--muted, var(--sec)); --base: var(--background, var(--surface));
  --tint: color-mix(in srgb, var(--pri) 12%, var(--base));
  --accent: color-mix(in srgb, var(--pri) 60%, var(--fg));
  --danger: color-mix(in srgb, var(--red) 65%, var(--fg));
  --trunk: color-mix(in srgb, var(--fg) 62%, var(--surface));
  display: flex; flex-direction: column; gap: 12px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
  color: var(--fg); font-size: 13px; line-height: 1.4;
  font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
}
* { box-sizing: border-box; }
body { margin: 0; }
[hidden] { display: none !important; }
h1 { font-size: 17px; line-height: 1.3; margin: 0 0 3px; text-wrap: balance; font-weight: 650; overflow-wrap: anywhere; }
.muted { color: var(--mut-ui); font-size: 12px; }
.mono { font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace); font-variant-numeric: tabular-nums; }
.row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
button, input { font: inherit; color: inherit; }
button, summary { cursor: pointer; }
.btn {
  border: 1px solid transparent; border-radius: 6px; padding: 4px 8px; background: none;
  font-size: 12px; font-weight: 500; min-height: 30px; max-width: 100%; overflow-wrap: anywhere;
}
.btn:hover, .item:hover, .item.on { background: color-mix(in srgb, var(--fg) 8%, transparent); }
.btn[aria-pressed="true"] { background: var(--tint); color: var(--accent); font-weight: 600; }
.btn.sq { min-width: 30px; padding: 2px 5px; font-size: 16px; }
:focus-visible { outline: 2px solid var(--pri); outline-offset: -2px; }
#proposals { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
#proposals .btn, .single { display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; }
#proposals .btn { border-color: var(--line); padding: 6px 9px; }
#proposals .btn[aria-pressed="true"] { border-color: var(--pri); color: var(--fg); }
#proposals .btn:hover { border-color: var(--mut-ui); }
.single { grid-column: 1 / -1; justify-content: flex-start; }
.badge { background: color-mix(in srgb, var(--fg) 7%, transparent); border-radius: 12px; padding: 2px 8px; font-size: 11px; font-weight: 600; text-align: center; text-wrap: balance; flex-shrink: 0; max-width: 52%; }
[aria-pressed="true"] .badge { color: var(--primary-foreground, white); background: var(--pri); }
#proposals .bad { color: var(--danger); background: color-mix(in srgb, var(--red) 12%, transparent); }
.budgets { display: grid; grid-template-columns: repeat(auto-fit, minmax(114px, 1fr)); gap: 10px 18px; }
.cap { display: flex; justify-content: space-between; align-items: baseline; gap: 4px; flex-wrap: wrap; font-size: 12px; font-weight: 600; }
.cap .muted { font-size: 11px; font-weight: 400; }
.usage { margin-top: 2px; font-size: 12px; }
.meter { margin-top: 4px; height: 4px; border-radius: 3px; background: color-mix(in srgb, var(--fg) 12%, transparent); overflow: hidden; }
.meter i { display: block; height: 4px; border-radius: 3px; }
.over, .loss { color: var(--danger); font-weight: 600; }
.gain { color: color-mix(in srgb, var(--green) 58%, var(--fg)); }
#notes { display: grid; gap: 6px; }
.note { font-size: 12px; color: var(--mut-ui); }
.note.bad { background: color-mix(in srgb, var(--red) 10%, transparent); border-left: 3px solid var(--red); padding: 8px 10px; color: var(--fg); }
.bad strong { color: var(--danger); }
.note ul { margin: 4px 0 0; padding-left: 18px; }
.note li + li { margin-top: 3px; }
.note summary { font-weight: 500; }
.note summary:hover { color: var(--fg); }
.map-box { position: relative; background: var(--surface); border: 1px solid var(--line); border-radius: var(--rad); }
.map-bar { display: grid; grid-template-columns: 1fr auto; gap: 6px 8px; padding: 8px; border-bottom: 1px solid var(--line); align-items: center; }
.controls { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; }
#views { justify-self: start; background: color-mix(in srgb, var(--fg) 6%, transparent); border-radius: 8px; padding: 2px; }
#views [aria-pressed="true"] { background: var(--base); box-shadow: 0 1px 3px #0002; color: var(--fg); }
#views .btn { padding-inline: 13px; }
#zoom { justify-self: end; }
#zoom .sq { border-color: var(--line); }
#zoom .btn:last-child { margin-left: 4px; }
#zoom .btn:last-child[aria-pressed="true"]::before { content: "✓ "; }
.search { position: relative; width: 235px; max-width: 100%; justify-self: end; }
#views[hidden] + .search { grid-column: 1 / -1; width: 100%; }
.search input { width: 100%; height: 32px; padding: 3px 10px; font-size: 12px; background: var(--base); border: 1px solid var(--line); border-radius: 6px; }
.search input::placeholder { color: var(--mut-ui); }
.found { position: absolute; z-index: 4; top: 35px; right: 0; width: 100%; background: var(--pop); border: 1px solid var(--line); border-radius: 6px; box-shadow: 0 4px 16px rgba(0,0,0,.28); max-height: 300px; overflow: auto; }
.map-area { position: relative; overflow: hidden; }
#tree { display: block; width: 100%; height: 500px; touch-action: none; user-select: none; -webkit-user-select: none; cursor: grab; }
#tree.drag { cursor: grabbing; }
#tree text { font-size: 11px; font-weight: 600; fill: var(--fg); }
.legend { padding: 6px 8px; border-top: 1px solid var(--line); gap: 4px 12px; font-size: 12px; }
.legend span { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.legend svg { width: 16px; height: 16px; flex: none; }
.tip {
  position: absolute; z-index: 3; pointer-events: none; max-width: 270px; padding: 7px 9px; font-size: 12px;
  background: var(--pop); border: 1px solid var(--line); border-radius: 6px; box-shadow: 0 4px 16px rgba(0,0,0,.28); overflow-wrap: anywhere;
}
.facts b { font-weight: 650; font-size: 13px; }
.facts ul { margin: 3px 0 0; padding: 0; list-style: none; }
.detail { border-top: 1px solid var(--line); padding: 7px 8px; min-height: 36px; display: flex; gap: 8px; justify-content: space-between; align-items: flex-start; }
.detail .facts { min-width: 0; overflow-wrap: anywhere; }
.acts { flex: none; flex-wrap: nowrap; }
.item {
  display: block; width: 100%; border: 0; border-radius: 5px; background: none; padding: 7px 6px; font-size: 12px; text-align: left; overflow-wrap: anywhere;
}
.top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.top > :last-child { flex: none; }
.top .row { gap: 12px; }
.panels { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 20px; align-items: start; }
.panel { min-width: 0; border-top: 1px solid var(--line); }
.panel[data-title="Clusters"]:first-child, .panel[data-title="Routes"], .panel[data-title="Apply"] { grid-column: 1 / -1; }
.panel summary { padding: 10px 2px; font-weight: 650; font-size: 14px; }
summary::marker { color: var(--mut-ui); font-size: 11px; }
summary .muted { font-weight: 400; margin-left: 7px; }
.scroll { max-height: 380px; overflow: auto; padding-bottom: 8px; }
.scroll h2 { font-size: 12px; margin: 9px 0 3px; font-weight: 600; color: var(--mut-ui); }
.scroll ol { list-style: none; margin: 0; padding: 0; }
.scroll li { display: flex; align-items: center; gap: 4px; }
.scroll li input { width: 15px; height: 15px; margin: 0 4px; accent-color: var(--pri); flex: none; cursor: pointer; }
.scroll li.done .item { color: var(--mut-ui); text-decoration: line-through; }
.scroll li + li, .scroll > * + .item, .apply + .apply { border-top: 1px solid var(--line); border-radius: 0; }
.hint { margin: 0 0 4px; }
.hint button { border: 0; padding: 0; background: none; color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.entry { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; }
.entry b, .top b { font-weight: 600; }
.entry .muted, .item > .muted { display: block; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex: none; }
.set { display: inline-flex; gap: 5px; align-items: center; font-size: 11px; color: var(--mut-ui); white-space: nowrap; }
.move { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-top: 3px; }
.move .set { background: var(--quiet); border-radius: 10px; padding: 2px 7px; color: var(--fg); }
.cost { font-size: 12px; font-weight: 600; white-space: nowrap; text-align: right; }
.index { min-width: 22px; font-size: 11px; line-height: 22px; border-radius: 6px; text-align: center; background: var(--quiet); }
.apply { display: grid; grid-template-columns: auto 155px minmax(0, 1fr); gap: 8px; align-items: baseline; padding: 8px 6px; font-size: 12px; }
.apply code { white-space: pre-wrap; font-size: 12px; color: var(--mut-ui); }
@media (max-width: 640px) {
  .panels, #proposals { grid-template-columns: minmax(0, 1fr); }
  .map-bar { grid-template-columns: auto minmax(0, 1fr); }
  #presets, #zoom { grid-column: 1 / -1; }
  .budgets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .controls { justify-content: center; }
  #views, #zoom { justify-self: stretch; }
  .controls .btn { flex: 1 0 auto; }
  .search { width: 100%; min-width: 0; }
  .found { width: 260px; }
  .apply { grid-template-columns: auto minmax(0, 1fr); row-gap: 2px; }
  .apply code { grid-column: 2; }
}
@media (max-width: 520px) {
  #tree { height: 360px; }
  .scroll { max-height: 340px; }
  #views .btn, .map-bar .btn { padding-inline: 5px; }
  .legend { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 330px) {
  .map-bar { grid-template-columns: minmax(0, 1fr); }
  .found { width: 100%; }
  .legend { display: flex; }
  .top { flex-wrap: wrap; gap: 2px 6px; }
}
`;

const BODY = `<div id="proposals" role="group" aria-label="Proposals" hidden></div>
<div class="budgets" id="budgets"></div>
<div id="notes"></div>
<div class="map-box">
<div class="map-bar">
<div class="controls" id="views" role="group" aria-label="Tree shown" hidden></div>
<div class="search" id="search-box"><input id="search" type="search" placeholder="Node name or ID" aria-label="Find a node by name or id" autocomplete="off"><div class="found" id="found" hidden></div></div>
<div class="controls" id="presets" role="group" aria-label="Zoom to"></div>
<div class="controls" id="zoom" role="group" aria-label="Map controls"></div>
</div>
<div class="map-area" id="area">
<svg id="tree" role="group" tabindex="0" aria-label="Passive tree map. Drag to pan, scroll or press plus and minus to zoom, click a node for details."></svg>
<div class="tip facts" id="tip" hidden></div>
</div>
<div class="legend row" id="legend"></div>
<div class="detail" id="detail" aria-live="polite"></div>
</div>
<div class="panels" id="panels"></div>
<noscript>This map needs JavaScript.</noscript>`;

// The page's script, in plain JavaScript. It runs as written (never compiled),
// so it holds no backtick or template placeholder. All dynamic content is made with
// el() / sv() from text and attributes.

const CLIENT_BASE = String.raw`
var DATA = JSON.parse(document.getElementById('tree-data').textContent);
var G = DATA.graph;
var POE2 = DATA.game === 'poe2';
function $(id) { return document.getElementById(id); }
// An empty Lua table may arrive as {}.
function arr(v) { return Array.isArray(v) ? v : []; }
function num(v) { return typeof v === 'number' && isFinite(v); }
// Path of Building's colour codes are not part of the text.
function clean(s) { return String(s == null ? '' : s).replace(/\^(x[0-9A-Fa-f]{6}|[0-9])/g, ''); }
function el(tag, attrs, kids) {
  var n = document.createElement(tag);
  for (var k in attrs || {}) if (attrs[k] != null) n.setAttribute(k, attrs[k]);
  return put(n, kids);
}
function put(n, kids) {
  (Array.isArray(kids) ? kids : [kids]).forEach(function (c) {
    if (c == null || c === '') return;
    n.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  });
  return n;
}
function empty(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
var svg = $('tree');
function sv(tag, attrs, kids) {
  var n = document.createElementNS(svg.namespaceURI, tag);
  for (var k in attrs || {}) if (attrs[k] != null) n.setAttribute(k, attrs[k]);
  return put(n, kids);
}
function button(label, onClick, attrs) {
  var b = el('button', Object.assign({ type: 'button', 'class': 'btn' }, attrs || {}), label);
  b.addEventListener('click', onClick);
  return b;
}
function pressed(b, on) { b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
function signed(n) { return n > 0 ? '+' + n : n < 0 ? '\u2212' + -n : '0'; }
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many || one + 's'); }
var HAS_SETS = POE2 && !!(G.points && G.points.weaponSets);
function setName(ws) { return ws ? 'Weapon Set ' + ws : HAS_SETS ? 'Shared Trunk' : 'Main tree'; }
function setColor(ws) { return ws ? 'var(--set' + ws + ')' : 'var(--trunk)'; }
var ATTR = { str: 'Strength', dex: 'Dexterity', int: 'Intelligence' };
function attrName(a) { return ATTR[a] || clean(a); }
var KIND_NAMES = { s: 'Small passive', N: 'Notable', K: 'Keystone', J: 'Jewel socket', M: 'Mastery', C: 'Class start', A: 'Ascendancy passive' };
function kindOf(type) {
  var t = String(type || '').toLowerCase();
  if (t === 'classstart') return 'C';
  if (t === 'ascendclassstart') return 'A';
  if (t === 'keystone') return 'K';
  if (t === 'notable') return 'N';
  if (t.indexOf('socket') >= 0) return 'J';
  if (t === 'mastery') return 'M';
  return 's';
}
`;

const CLIENT_MODEL = String.raw`
// Every node with a place on the map, by id. Only what the tree itself decides is in here (position, kind, ascendancy):
// names, stats and choices can differ per proposal, so they come from describe().
var info = new Map();
var BG = DATA.background || {};
arr(BG.nodes).forEach(function (n) {
  if (num(n[1]) && num(n[2])) info.set(n[0], { id: n[0], x: n[1], y: n[2], kind: KIND_NAMES[n[3]] ? n[3] : 's', asc: n[3] === 'A' });
});
function place(n) {
  var at = info.get(n.id);
  if (!at) {
    if (!num(n.x) || !num(n.y)) return;
    info.set(n.id, at = { id: n.id, x: n.x, y: n.y, asc: false });
  }
  at.kind = kindOf(n.type);
  at.asc = at.asc || !!n.ascendancyName || String(n.type) === 'AscendClassStart';
}
function described(n) {
  return {
    name: clean(n.name), kind: kindOf(n.type), ascName: clean(n.ascendancyName), stats: arr(n.stats).map(clean),
    own: [n.name, n.attribute, n.choice, n.effect].join('|'), chosen: !!(n.attribute || n.choice || n.effect != null)
  };
}
var graphNodes = new Map(), graphText = new Map();
arr(DATA.proposals).forEach(function (p) { arr(p.proposalNodes).forEach(place); });
arr(G.nodes).forEach(function (n) { graphNodes.set(n.id, n); graphText.set(n.id, described(n)); place(n); });

var focusIds = new Set();
arr(G.focusResolved).forEach(function (f) { arr(f.ids).forEach(function (id) { focusIds.add(id); }); });

function sideOf(n, on) {
  return { on: on, ws: n && n.weaponSet || 0, attribute: n && n.attribute, choice: n && n.choice, effect: n && n.effect };
}
// Copies what "from" knows: a field it leaves out never clears one already known.
function fill(side, from) {
  for (var k in from) if (from[k] != null) side[k] = from[k];
  return side;
}
// One mark per node that is allocated before or after the proposal, or that the graph lists.
function buildModel(p) {
  var marks = new Map(), text = new Map(), missing = 0;
  function mark(id) {
    var m = marks.get(id);
    if (!m) marks.set(id, m = { id: id, before: sideOf(null, false), after: sideOf(null, false), notes: [] });
    return m;
  }
  graphNodes.forEach(function (n) {
    var m = mark(n.id);
    m.node = n; m.before = sideOf(n, !!n.allocated); m.after = sideOf(n, !!n.allocated);
  });
  // A graph cut to its size limit still lists every allocated node in its clusters.
  function allocatedIn(clusters) {
    arr(clusters).forEach(function (c) {
      arr(c.nodes).forEach(function (id) {
        if (marks.has(id)) return;
        var m = mark(id), side = { weaponSet: c.weaponSet };
        m.before = sideOf(side, true); m.after = sideOf(side, true);
        m.before.vague = m.after.vague = !num(c.weaponSet);
        m.fromCluster = true;
      });
    });
  }
  allocatedIn(G.clusters);
  // A node known from the proposal alone carries its new value on both sides; without a "from" the old one is unknown.
  function setBefore(m, key, from, to) {
    if (from != null || (!graphNodes.has(m.id) && m.before[key] === to)) m.before[key] = from;
  }
  var added = new Map(), removed = new Map();
  arr(p && p.added).forEach(function (n) { added.set(n.id, n); });
  arr(p && p.removed).forEach(function (n) { removed.set(n.id, n); });
  // Nodes the size limited graph left out are known from the proposal; the change lists decide what is new or gone.
  arr(p && p.proposalNodes).forEach(function (n) {
    text.set(n.id, described(n));
    if (graphNodes.has(n.id)) return;
    var m = mark(n.id), on = !!n.allocated && !added.has(n.id);
    m.node = n; m.after = sideOf(n, on);
    // A refunded node's record is what is left of it afterwards: the cluster still knows more about before.
    if (m.fromCluster && !on && removed.has(n.id)) return;
    m.before = sideOf(n, on); m.fromCluster = false;
  });
  removed.forEach(function (c) {
    var m = mark(c.id);
    // The graph's record of the node wins over the refund's, the refund's over a cluster's, which knows the weapon set at most.
    if (m.before.on && m.fromCluster) {
      m.before = fill(m.before, { attribute: c.attribute, choice: c.choice, effect: c.effect, ws: c.weaponSet });
      m.before.vague = false;
    } else m.before = fill(sideOf(c, true), m.before.on ? m.before : null);
    m.after = sideOf(null, false); m.change = c; m.state = 'removed';
  });
  added.forEach(function (c) {
    var m = mark(c.id), was = removed.has(c.id);
    if (!was) m.before = sideOf(null, false);
    m.after = sideOf(c, true); m.change = c; m.state = was ? 'changed' : 'added';
  });
  arr(p && p.weaponSetChanged).forEach(function (c) {
    var m = mark(c.id);
    m.before.on = m.after.on = true; m.before.ws = c.from; m.after.ws = c.to; m.before.vague = m.after.vague = false; m.state = 'moved'; m.change = m.change || c;
  });
  arr(p && p.attributeChanged).forEach(function (c) {
    var m = mark(c.id), key = ATTR[c.to] || ATTR[c.from] ? 'attribute' : 'choice';
    setBefore(m, key, c.from, c.to); if (c.to != null) m.after[key] = c.to;
    m.change = m.change || c;
    if (!m.state) m.state = 'changed';
    m.before.on = m.state !== 'added'; m.after.on = m.state !== 'removed';
  });
  arr(p && p.masteries).forEach(function (c) {
    var m = mark(c.id);
    m.mastery = c; setBefore(m, 'effect', c.previousEffect, c.effect); if (c.effect != null) m.after.effect = c.effect;
    m.change = m.change || c;
    if (!m.state) { m.state = 'changed'; m.before.on = m.after.on = true; }
  });
  // The proposal's own record of a node says what it is set to afterwards.
  arr(p && p.proposalNodes).forEach(function (n) {
    var after = marks.get(n.id).after;
    if (after.on) ['attribute', 'choice', 'effect'].forEach(function (k) { if (n[k] != null) after[k] = n[k]; });
  });
  allocatedIn(p && p.clusters);
  arr(p && p.routes).forEach(function (r) {
    arr(r.path).forEach(function (s) {
      var m = marks.get(s.id);
      if (m && m.state && m.route == null) m.route = clean(r.target && r.target.name);
    });
  });
  marks.forEach(function (m) {
    var at = info.get(m.id), t = text.get(m.id) || graphText.get(m.id);
    m.name = t && t.name || clean(m.change && m.change.name) || 'Node ' + m.id;
    m.kind = t ? t.kind : at ? at.kind : kindOf(m.change && m.change.type);
    m.state = m.state || (m.before.on ? 'kept' : 'open');
    if (at) { m.x = at.x; m.y = at.y; m.asc = at.asc; }
    else { m.unplaced = true; if (m.state !== 'open') missing++; }
  });
  return { p: p || null, marks: marks, text: text, missing: missing, edges: edgesOf(p) };
}
function edgesOf(p) {
  var seen = new Set(), out = [];
  [arr(G.edges), arr(p && p.proposalEdges), arr(BG.edges)].forEach(function (list) {
    list.forEach(function (e) {
      var a = info.get(e[0]), b = info.get(e[1]);
      if (!a || !b) return;
      var key = Math.min(e[0], e[1]) + ':' + Math.max(e[0], e[1]);
      // As in the game, no line joins an ascendancy to the main tree.
      if (seen.has(key) || a.asc !== b.asc) return;
      seen.add(key); out.push([a, b]);
    });
  });
  return out;
}
function together(a, b) { return a.on && b.on && (!a.ws || !b.ws || a.ws === b.ws); }

var models = arr(DATA.proposals).length ? DATA.proposals.map(buildModel) : [buildModel(null)];
var HAS_PROPOSALS = arr(DATA.proposals).length > 0;
var S = { index: 0, view: HAS_PROPOSALS ? 'diff' : 'before', labels: true, preset: null, pin: null, hl: null };
function model() { return models[S.index]; }
// Name, kind and stats of a node in the chosen proposal and view: the proposal's record for Diff and Proposed, the graph's for Current.
function describe(id) {
  var m = model().marks.get(id), mine = model().text.get(id), base = graphText.get(id), t = null;
  if (S.view !== 'before') {
    t = mine || base;
    // Stats the proposal leaves out are the graph's, unless the node is set to something else there.
    if (mine && base && !mine.stats.length && mine.own === base.own) t = Object.assign({}, mine, { stats: base.stats });
  } else {
    // What the proposal knows of a node the graph omits holds for the current tree too, but not a choice it makes itself.
    var chosenHere = m && (m.state === 'added' || m.state === 'changed') &&
      (mine && mine.chosen || m.mastery || m.after.attribute || m.after.choice || m.after.effect != null);
    t = base || (chosenHere ? null : mine);
    if (!t && chosenHere) m = null;
  }
  var at = info.get(id);
  return {
    name: t && t.name || clean(m && m.change && m.change.name) || 'Node ' + id,
    kind: t ? t.kind : at ? at.kind : m ? m.kind : 's', ascName: t && t.ascName, stats: t ? t.stats : []
  };
}
// How a mark looks in the chosen view: null when it is not part of that tree.
function look(m) {
  if (m.unplaced) return null;
  if (S.view === 'diff') {
    if (m.state === 'open') return null;
    return { state: m.state, ws: m.state === 'removed' ? m.before.ws : m.after.ws, from: m.before.ws };
  }
  var side = m[S.view];
  return side.on ? { state: 'kept', ws: side.ws } : null;
}
function isStart(m) { return m.kind === 'C' || (m.kind === 'A' && m.node && m.node.type === 'AscendClassStart'); }
`;

const CLIENT_MAP = String.raw`
var layers = {};
['bgEdges', 'bgNodes', 'edges', 'hl', 'nodes', 'labels'].forEach(function (k) { svg.appendChild(layers[k] = sv('g')); });
layers.bgEdges.setAttribute('stroke', 'var(--fg)'); layers.bgEdges.setAttribute('stroke-opacity', '.13');
layers.bgNodes.setAttribute('stroke', 'var(--fg)'); layers.bgNodes.setAttribute('stroke-opacity', '.24');
layers.bgNodes.setAttribute('stroke-linecap', 'round');
layers.hl.setAttribute('pointer-events', 'none'); layers.labels.setAttribute('pointer-events', 'none');

// The view: the centre, and u = tree units per pixel.
var V = { x: 0, y: 0, u: 20, w: 700, h: 500 };
var shown = []; // [{m, look, g}] of the marks drawn now
var strokes = []; // [{n, px, dash}] lines whose width follows the zoom
var SIZE = { s: 1, A: 1.15, M: 1.6, N: 1.65, J: 1.6, K: 2.15, C: 2.3 };
function basePx() { return Math.max(2.1, Math.min(9, 66 / V.u)); }
function linePx() { return Math.max(1.3, Math.min(5, 34 / V.u)); }
function polygon(r, sides, turn) {
  var pts = [];
  for (var i = 0; i < sides; i++) {
    var a = turn + i * 2 * Math.PI / sides;
    pts.push((r * Math.cos(a)).toFixed(3) + ',' + (r * Math.sin(a)).toFixed(3));
  }
  return pts.join(' ');
}
// One shape per node kind, in units of a small node's radius.
function shape(kind, attrs, grow) {
  var r = SIZE[kind] + (grow || 0);
  if (kind === 'K') return sv('polygon', Object.assign({ points: polygon(r * 1.12, 4, 0) }, attrs));
  if (kind === 'M') return sv('polygon', Object.assign({ points: polygon(r * 1.08, 6, 0) }, attrs));
  if (kind === 'J') return sv('rect', Object.assign({ x: -r * .9, y: -r * .9, width: r * 1.8, height: r * 1.8, rx: .3 }, attrs));
  return sv('circle', Object.assign({ r: r }, attrs));
}
function drawNode(kind, lk, focus) {
  var g = sv('g'), st = lk.state, color = setColor(lk.ws), r = SIZE[kind];
  if (focus) g.appendChild(sv('circle', { r: r + 2.1, fill: 'var(--pri)', 'fill-opacity': '.16', stroke: 'var(--pri)', 'stroke-width': .45 }));
  if (st === 'open') {
    g.appendChild(shape(kind, { fill: 'var(--surface)', stroke: 'var(--mut)', 'stroke-width': .4, 'stroke-opacity': lk.blocked ? '.45' : '1' }));
    return g;
  }
  if (st === 'removed') {
    g.appendChild(shape(kind, { fill: 'var(--surface)', stroke: 'var(--red)', 'stroke-width': .5, 'stroke-dasharray': '.9 .55' }));
    var c = Math.max(.62, r * .5);
    g.appendChild(sv('path', { d: 'M' + -c + ' ' + -c + 'L' + c + ' ' + c + 'M' + -c + ' ' + c + 'L' + c + ' ' + -c, stroke: 'var(--red)', 'stroke-width': .5, 'stroke-linecap': 'round' }));
    return g;
  }
  if (st !== 'kept') {
    var ring = { added: 'var(--green)', moved: 'var(--fg)', changed: 'var(--changed)' }[st];
    g.appendChild(shape(kind, { fill: 'var(--surface)', stroke: ring, 'stroke-width': .6, 'stroke-dasharray': st === 'moved' ? '1.1 .7' : null }, 1));
    if (st === 'added' && !lk.ws) color = 'var(--green)';
  }
  g.appendChild(shape(kind, { fill: color, stroke: 'var(--surface)', 'stroke-width': .3 }));
  // A moved node keeps a dot in the colour of the set it leaves.
  if (st === 'moved') g.appendChild(sv('circle', { r: r * .5, fill: setColor(lk.from), stroke: 'var(--surface)', 'stroke-width': .25 }));
  else if (kind === 'N' || kind === 'J') g.appendChild(sv('circle', { r: .55, fill: 'var(--surface)' }));
  else if (kind === 'C') g.appendChild(sv('circle', { r: 1.35, fill: 'none', stroke: 'var(--surface)', 'stroke-width': .45 }));
  return g;
}
function seg(a, b) { return 'M' + a.x + ' ' + a.y + 'L' + b.x + ' ' + b.y; }
function addLine(layer, d, attrs, px, dash) {
  var n = sv('path', Object.assign({ d: d, fill: 'none' }, attrs));
  layer.appendChild(n); strokes.push({ n: n, px: px, dash: dash });
}
function draw() {
  var mod = model(), bg = [], paths = new Map();
  strokes = []; shown = [];
  hideTip();
  for (var k in layers) empty(layers[k]);
  function lay(key, d) { paths.set(key, (paths.get(key) || '') + d); }
  mod.edges.forEach(function (e) {
    var a = mod.marks.get(e[0].id), b = mod.marks.get(e[1].id);
    var was = a && b && together(a.before, b.before), will = a && b && together(a.after, b.after), side = 'after', st = null;
    if (S.view === 'diff') { st = was && will ? 'kept' : will ? 'added' : was ? 'removed' : null; if (st === 'removed') side = 'before'; }
    else if (S.view === 'before' ? was : will) { st = 'kept'; side = S.view; }
    if (st) lay(st + '|' + Math.max(a[side].ws, b[side].ws), seg(e[0], e[1]));
    else bg.push(seg(e[0], e[1]));
  });
  addLine(layers.bgEdges, bg.join(''), {}, .7);
  Array.from(paths.keys()).sort().reverse().forEach(function (key) {
    var st = key.split('|')[0], ws = Number(key.split('|')[1]), d = paths.get(key), color = setColor(ws);
    if (st === 'added') {
      if (ws) addLine(layers.edges, d, { stroke: 'var(--green)', 'stroke-opacity': '.45', 'stroke-linecap': 'round' }, 3.4);
      else color = 'var(--green)';
    }
    addLine(layers.edges, d, { stroke: st === 'removed' ? 'var(--red)' : color, 'stroke-linecap': st === 'removed' ? 'butt' : 'round' }, st === 'added' ? 1.7 : 1.2, st === 'removed');
  });

  var dots = { small: '', big: '' };
  info.forEach(function (n) {
    var m = mod.marks.get(n.id), lk = m && look(m);
    if (!lk && m && !HAS_PROPOSALS) lk = { state: 'open', ws: 0, blocked: m.node && m.node.reachable === false };
    if (!lk && focusIds.has(n.id)) lk = { state: 'open', ws: 0 };
    if (lk) shown.push({ m: m || { id: n.id, x: n.x, y: n.y, kind: n.kind, state: 'open' }, look: lk });
    else dots[n.kind === 's' || n.kind === 'A' || n.kind === 'M' ? 'small' : 'big'] += 'M' + n.x + ' ' + n.y + 'h0';
  });
  addLine(layers.bgNodes, dots.small, {}, 'dot', false);
  addLine(layers.bgNodes, dots.big, {}, 'bigdot', false);
  // Changed nodes last, so nothing covers them.
  var rank = { open: 0, kept: 1, removed: 2, changed: 3, moved: 3, added: 4 };
  shown.sort(function (a, b) { return rank[a.look.state] - rank[b.look.state] || SIZE[a.m.kind] - SIZE[b.m.kind] || a.m.id - b.m.id; });
  shown.forEach(function (s) { layers.nodes.appendChild(s.g = drawNode(s.m.kind, s.look, focusIds.has(s.m.id))); });
  drawHighlight();
  lastU = 0; paint(); settle();
}
function drawHighlight() {
  empty(layers.hl);
  strokes = strokes.filter(function (s) { return s.n.parentNode; });
  var hl = S.hl || (S.pin != null ? { nodes: [S.pin] } : null);
  if (hl) {
    var d = '', prev = null, dots = '';
    arr(hl.path).forEach(function (id) { var n = info.get(id); if (n && prev && n.asc === prev.asc) d += seg(prev, n); if (n) prev = n; });
    arr(hl.nodes).forEach(function (id) { var n = info.get(id); if (n) dots += 'M' + n.x + ' ' + n.y + 'h0'; });
    var look = { stroke: 'var(--pri)', 'stroke-opacity': '.38', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    if (d) addLine(layers.hl, d, look, 6);
    addLine(layers.hl, dots, look, 'halo');
  }
  lastU = 0;
}
var lastU = 0;
function paint() {
  svg.setAttribute('viewBox', [V.x - V.w * V.u / 2, V.y - V.h * V.u / 2, V.w * V.u, V.h * V.u].join(' '));
  if (V.u === lastU) return;
  lastU = V.u;
  var b = basePx(), l = linePx();
  strokes.forEach(function (s) {
    var px = s.px === 'dot' ? b * .95 : s.px === 'bigdot' ? b * 1.7 : s.px === 'halo' ? b * 7 : s.px * l;
    s.n.setAttribute('stroke-width', px * V.u);
    if (s.dash) s.n.setAttribute('stroke-dasharray', 5 * V.u + ' ' + 3.5 * V.u);
  });
  shown.forEach(function (s) { s.g.setAttribute('transform', 'translate(' + s.m.x + ' ' + s.m.y + ') scale(' + b * V.u + ')'); });
}

function boxOf(list) {
  var b = null;
  list.forEach(function (n) {
    if (!n || !num(n.x) || !num(n.y)) return;
    if (!b) b = { x0: n.x, x1: n.x, y0: n.y, y1: n.y };
    b.x0 = Math.min(b.x0, n.x); b.x1 = Math.max(b.x1, n.x); b.y0 = Math.min(b.y0, n.y); b.y1 = Math.max(b.y1, n.y);
  });
  return b;
}
function onMap(test) {
  var out = [];
  model().marks.forEach(function (m) { if (!m.unplaced && test(m)) out.push(m); });
  return out;
}
// Full Tree frames the main tree. Panning and zooming reach every node, ascendancies far off it included.
var FULL = (function () {
  var all = Array.from(info.values()), main = all.filter(function (n) { return !n.asc; });
  return boxOf(main.length ? main : all) || { x0: -1000, x1: 1000, y0: -1000, y1: 1000 };
})();
var SPAN = Math.max(FULL.x1 - FULL.x0, FULL.y1 - FULL.y0, 1000);
var NAV = boxOf(Array.from(info.values())) || FULL;
var NAV_SPAN = Math.max(NAV.x1 - NAV.x0, NAV.y1 - NAV.y0, SPAN);
function live(m) { return m.state !== 'open'; }
function touched(m) { return m.state !== 'open' && m.state !== 'kept'; }
// The areas worth a button for this proposal, as [key, label, box].
function presets() {
  var main = boxOf(onMap(function (m) { return live(m) && !m.asc; }));
  var asc = onMap(function (m) { return live(m) && m.asc; }), ascBox = boxOf(asc);
  // Ascendancy nodes that sit among the allocated main tree need no button of their own.
  var apart = ascBox && (!main || !onMap(function (m) {
    return live(m) && !m.asc && !isStart(m) && m.x >= ascBox.x0 && m.x <= ascBox.x1 && m.y >= ascBox.y0 && m.y <= ascBox.y1;
  }).length);
  var out = [];
  if (HAS_PROPOSALS) out.push(['changes', 'Changes', boxOf(onMap(touched))]);
  if (focusIds.size) out.push(['focus', 'Focus', boxOf(Array.from(focusIds).map(function (id) { return info.get(id); }))]);
  out.push(['active', 'Active Tree', main || ascBox]);
  if (apart && main) out.push(['asc', 'Ascendancy', ascBox]);
  out.push(['full', 'Full Tree', FULL]);
  return out.filter(function (p) { return p[2]; });
}
function fitOf(b) {
  var pad = 44, least = SPAN / 14;
  var w = Math.max(b.x1 - b.x0, least), h = Math.max(b.y1 - b.y0, least);
  return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2, u: Math.max(w / Math.max(60, V.w - 2 * pad), h / Math.max(60, V.h - 2 * pad)) };
}
function limit(v) {
  v.u = Math.max(SPAN / 14000, Math.min(v.u, NAV_SPAN / Math.min(V.w, V.h) * 1.6));
  v.x = Math.max(NAV.x0 - SPAN / 3, Math.min(v.x, NAV.x1 + SPAN / 3));
  v.y = Math.max(NAV.y0 - SPAN / 3, Math.min(v.y, NAV.y1 + SPAN / 3));
  return v;
}
var frame = 0, still = window.matchMedia('(prefers-reduced-motion: reduce)');
function go(to, smooth) {
  limit(to);
  cancelAnimationFrame(frame);
  hideTip();
  if (!smooth || still.matches || document.hidden) { V.x = to.x; V.y = to.y; V.u = to.u; paint(); settle(); return; }
  var from = { x: V.x, y: V.y, u: V.u }, t0 = null;
  unsettle();
  (function step(now) {
    if (now != null) {
      if (t0 == null) t0 = now;
      var t = Math.min(1, (now - t0) / 260), e = t * (2 - t);
      V.x = from.x + (to.x - from.x) * e; V.y = from.y + (to.y - from.y) * e;
      V.u = from.u * Math.pow(to.u / from.u, e);
      paint();
      if (t === 1) return settle();
    }
    frame = requestAnimationFrame(step);
  })();
}
function zoomBy(f, px, py) {
  // The tree point under (px, py) stays where it is.
  var ox = px == null ? 0 : px - V.w / 2, oy = py == null ? 0 : py - V.h / 2, to = limit({ x: V.x, y: V.y, u: V.u * f });
  to.x = V.x + ox * (V.u - to.u); to.y = V.y + oy * (V.u - to.u);
  setPreset(null);
  if (px == null) return go(to, true);
  cancelAnimationFrame(frame);
  limit(to); V.x = to.x; V.y = to.y; V.u = to.u;
  unsettle(); paint(); later();
}
function setPreset(key) {
  S.preset = key;
  Array.from($('presets').children).forEach(function (b) { pressed(b, b.getAttribute('data-key') === key); });
}
function goPreset(key, smooth) {
  var list = presets(), p = list.filter(function (q) { return q[0] === key; })[0] || list[0];
  if (!p) return;
  setPreset(p[0]); go(fitOf(p[2]), smooth);
}
function goNodes(ids) {
  var b = boxOf(ids.map(function (id) { return info.get(id); }));
  if (!b) return;
  setPreset(null); go(fitOf(b), true);
}
function measure() {
  var r = svg.getBoundingClientRect();
  if (r.width) V.w = r.width;
  if (r.height) V.h = r.height;
}
`;

const CLIENT_LABELS = String.raw`
// Callouts for the nodes that matter, placed again whenever the view comes to rest.
var ink = document.createElement('canvas').getContext('2d'), restTimer = 0;
function unsettle() { clearTimeout(restTimer); layers.labels.setAttribute('visibility', 'hidden'); }
function later() { clearTimeout(restTimer); restTimer = setTimeout(settle, 110); }
function settle() {
  clearTimeout(restTimer);
  empty(layers.labels); layers.labels.setAttribute('visibility', 'visible');
  if (S.labels) placeLabels();
}
function labelRank(s) {
  var m = s.m, k = m.kind, st = s.look.state, changed = st !== 'kept' && st !== 'open';
  if (m.id === S.pin) return 0;
  if (focusIds.has(m.id)) return 1;
  if (k === 'C') return 2;
  // Known from its cluster only: an id explains nothing.
  if (describe(m.id).name === 'Node ' + m.id) return 99;
  if (changed && (k === 'K' || k === 'N')) return 3;
  if (st === 'open') return 99;
  if (k === 'K') return 4;
  if (changed && (k === 'M' || k === 'J')) return 5;
  if (k === 'N' && !changed) return S.view === 'diff' ? 7 : 6;
  return 99;
}
function placeLabels() {
  var max = V.w < 480 ? 8 : 15, taken = [], b = basePx();
  function px(m) { return { x: (m.x - V.x) / V.u + V.w / 2, y: (m.y - V.y) / V.u + V.h / 2 }; }
  var at = shown.filter(function (s) { return s.look.state !== 'open' || focusIds.has(s.m.id); }).map(function (s) { return { s: s, p: px(s.m) }; })
    .filter(function (q) { return q.p.x > 0 && q.p.y > 0 && q.p.x < V.w && q.p.y < V.h; });
  var wanted = at.filter(function (q) { return (q.rank = labelRank(q.s)) < 99; })
    .sort(function (a, c) { return a.rank - c.rank || a.s.m.id - c.s.m.id; }).slice(0, 60);
  ink.font = '600 11px ' + getComputedStyle(svg).fontFamily;
  for (var i = 0; i < wanted.length && taken.length < max; i++) {
    var q = wanted[i], m = q.s.m, st = q.s.look.state;
    var text = m.kind === 'C' && G.className ? clean(G.className) + ' start' : describe(m.id).name;
    if (text.length > 26) text = text.slice(0, 25).trim() + '\u2026';
    text = ({ added: '+ ', removed: '\u2212 ' }[st] || '') + text;
    var w = Math.ceil(ink.measureText(text).width) + 12, h = 18, best = null, r = SIZE[m.kind] * b;
    for (var ring = 0; ring < 5; ring++) for (var a = 0; a < 12; a++) {
      var ang = a * Math.PI / 6, far = r + 8 + ring * 19;
      var cx = q.p.x + Math.cos(ang) * (far + w / 2), cy = q.p.y + Math.sin(ang) * (far + h / 2);
      var box = { x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2 };
      if (box.x0 < 3 || box.y0 < 3 || box.x1 > V.w - 3 || box.y1 > V.h - 3) continue;
      if (taken.some(function (t) { return box.x0 < t.x1 + 3 && box.x1 > t.x0 - 3 && box.y0 < t.y1 + 3 && box.y1 > t.y0 - 3; })) continue;
      var cost = ring * 1.2;
      at.forEach(function (o) {
        var e = SIZE[o.s.m.kind] * b;
        if (o.p.x > box.x0 - e && o.p.x < box.x1 + e && o.p.y > box.y0 - e && o.p.y < box.y1 + e) cost += o.rank < 6 ? 4 : 1.5;
      });
      if (!best || cost < best.cost - 1e-9) best = { cost: cost, box: box, cx: cx, cy: cy };
    }
    // Rather no label than one on top of what it should explain.
    if (!best || (q.rank > 5 && best.cost > 3.7)) continue;
    taken.push(best.box);
    drawLabel(q, text, best, w, h, st);
  }
}
function drawLabel(q, text, best, w, h, st) {
  var color = st === 'added' ? 'var(--green)' : st === 'removed' ? 'var(--red)' : st === 'changed' ? 'var(--changed)' : st === 'open' ? 'var(--pri)' : setColor(q.s.look.ws);
  var ex = Math.max(best.box.x0, Math.min(q.p.x, best.box.x1)) - best.cx, ey = Math.max(best.box.y0, Math.min(q.p.y, best.box.y1)) - best.cy;
  // The leader starts at the node's edge.
  var sx = q.p.x - best.cx, sy = q.p.y - best.cy, gap = Math.min(1, SIZE[q.s.m.kind] * basePx() / (Math.hypot(ex - sx, ey - sy) || 1));
  var x = V.x + (best.cx - V.w / 2) * V.u, y = V.y + (best.cy - V.h / 2) * V.u;
  layers.labels.appendChild(sv('g', { transform: 'translate(' + x + ' ' + y + ') scale(' + V.u + ')' }, [
    sv('line', { x1: sx + (ex - sx) * gap, y1: sy + (ey - sy) * gap, x2: ex, y2: ey, stroke: color, 'stroke-width': 1.3 }),
    sv('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: 5, fill: 'var(--pop)', 'fill-opacity': '.94', stroke: color, 'stroke-width': 1.2 }),
    sv('text', { y: 4, 'text-anchor': 'middle' }, text)
  ]));
}
`;

const CLIENT_DETAILS = String.raw`
// What is known about one node, for the tooltip and the pinned details.
var REASONS = {
  requested: 'Removed as asked', dependent: 'Loses its connection to the tree',
  weaponSetDisconnected: 'Loses its connection in its weapon set', choiceReplaced: 'Belongs to an option that is no longer chosen'
};
var PLANS = { added: 'The proposal allocates it', removed: 'The proposal removes it', moved: 'The proposal moves it to another weapon set', changed: 'The proposal changes it' };
function sideText(s) { return !s.on ? 'not allocated' : HAS_SETS && !s.vague ? 'allocated (' + setName(s.ws) + ')' : 'allocated'; }
function arrow(a, b) { return a + ' \u2192 ' + b; }
function capital(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
// Whether and for how many points an unallocated node can be taken from the current tree.
function reachText(node) {
  if (node.legalRefusal) return 'Cannot be allocated now: ' + clean(node.legalRefusal);
  if (num(node.pathCost)) return 'Reachable for ' + plural(node.pathCost, 'point') + (G.perspectiveWeaponSet ? ' in ' + setName(G.perspectiveWeaponSet) : '');
  return node.reachable === false ? 'Not reachable from the current tree' : '';
}
function facts(id) {
  var n = info.get(id) || {}, t = describe(id), m = model().marks.get(id), node = m && m.node || {}, c = m && m.change || {}, lines = [];
  var kind = t.kind;
  var type = KIND_NAMES[kind] + (n.asc && kind !== 'A' ? ', ascendancy' : '') + (t.ascName ? ' (' + t.ascName + ')' : '');
  if (!m) {
    // A graph cut to its size limit may have left out allocated nodes too.
    lines.push(G.truncated ? 'Allocation omitted (graph truncated)' : 'Not allocated');
  } else if (HAS_PROPOSALS && S.view === 'before') {
    lines.push(capital(sideText(m.before)));
    if (m.before.on && m.before.attribute) lines.push('Attribute: ' + attrName(m.before.attribute));
    if (m.before.on && m.before.choice) lines.push('Choice: ' + clean(m.before.choice));
    if (m.before.on && m.before.effect != null) lines.push('Mastery effect ' + m.before.effect);
    if (!m.before.on) lines.push(reachText(graphNodes.get(id) || {}));
    if (node.isOnlyWeaponSet) lines.push('Can be allocated in a weapon set only');
    if (node.isQuestReward) lines.push('Campaign reward, costs no point');
    if (PLANS[m.state]) lines.push(PLANS[m.state]);
  } else {
    var a = sideText(m.before), b = sideText(m.after);
    lines.push(capital(HAS_PROPOSALS && a !== b ? arrow(a, b) : HAS_PROPOSALS && m.before.on ? b + ', kept' : b));
    if (!m.after.on && !m.before.on) lines.push(reachText(node));
    [['attribute', 'Attribute', attrName], ['choice', 'Choice', clean]].forEach(function (f) {
      var was = m.before.on && m.before[f[0]], will = m.after[f[0]] || (m.after.on ? null : was);
      if (was && will && was !== will) lines.push(f[1] + ': ' + arrow(f[2](was), f[2](will)));
      else if (will || was) lines.push(f[1] + ': ' + f[2](will || was));
    });
    if (m.mastery) {
      if (m.mastery.stats) lines.push('Mastery effect: ' + clean(m.mastery.stats));
      else if (m.mastery.effect != null) lines.push('Mastery effect ' + m.mastery.effect);
      if (m.mastery.previousEffect != null) lines.push('Replaces mastery effect ' + m.mastery.previousEffect);
    } else if (kind === 'M' && (m.after.on ? m.after : m.before).effect != null) lines.push('Mastery effect ' + (m.after.on ? m.after : m.before).effect);
    if (m.state === 'removed' && REASONS[c.reason]) lines.push(REASONS[c.reason]);
    if (m.state !== 'removed' && m.route != null) lines.push(m.route === m.name ? 'Requested node' : 'On the route to ' + m.route);
    else if (c.via != null && c.via !== id) lines.push('Taken for ' + nameOf(c.via));
    if (node.isOnlyWeaponSet) lines.push('Can be allocated in a weapon set only');
    if (node.isQuestReward) lines.push('Campaign reward, costs no point');
    else if (m.state !== 'open' && c.pointCost === 'none') lines.push('Costs no point');
  }
  if (focusIds.has(id)) lines.push('In focus');
  return { name: t.name, type: type, lines: lines.filter(Boolean), stats: t.stats };
}
function nameOf(id) { return describe(id).name; }
function factsInto(box, id) {
  var f = facts(id);
  put(empty(box), [
    el('div', {}, [el('b', {}, f.name), ' ', el('span', { 'class': 'muted' }, f.type + ' \u00b7 #' + id)]),
    el('div', {}, f.lines.join(' \u00b7 ')),
    f.stats.length ? el('ul', { 'class': 'muted' }, f.stats.slice(0, 14).map(function (s) { return el('li', {}, s); })) : null
  ]);
}
var tip = $('tip');
function hideTip() { tip.hidden = true; }
function showTip(id, x, y) {
  if (tip.hidden || tip.getAttribute('data-id') !== String(id)) { factsInto(tip, id); tip.setAttribute('data-id', id); }
  tip.hidden = false;
  tip.style.left = '0px'; tip.style.top = '0px';
  var w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.max(4, x + 14 + w > V.w ? x - w - 12 : x + 14) + 'px';
  tip.style.top = Math.max(4, Math.min(y + 14, V.h - h - 4)) + 'px';
}
function renderDetail() {
  var box = empty($('detail'));
  if (S.pin == null) { box.appendChild(el('span', { 'class': 'muted' }, 'Click a node to keep its details here.')); return; }
  var f = el('div', { 'class': 'facts' });
  factsInto(f, S.pin);
  put(box, [f, el('div', { 'class': 'row acts' }, [
    info.has(S.pin) ? button('Zoom', function () { goNodes([S.pin]); }) : null,
    button('\u00d7', function () { pin(null); }, { 'class': 'btn sq', 'aria-label': 'Close details' })
  ])]);
}
function pin(id, zoom) {
  S.pin = id; S.hl = null;
  markActive(null); renderDetail(); drawHighlight(); paint(); hideTip();
  if (zoom && info.has(id)) goNodes([id]); else settle();
}
`;

const CLIENT_PANELS = String.raw`
function renderHeader() {
  var asc = [G.ascendancy, G.secondaryAscendancy].filter(Boolean).map(clean).join(' + ');
  put(empty($('subtitle')), [
    POE2 ? 'Path of Exile 2' : 'Path of Exile 1', clean(G.className) + (asc ? ' / ' + asc : ''),
    'tree ' + clean(G.treeVersion).replace(/_/g, '.')
  ].filter(Boolean).join(' \u00b7 ') + (G.perspectiveWeaponSet ? ' \u00b7 routes for ' + setName(G.perspectiveWeaponSet) : ''));
}
function renderBudgets() {
  var p = model().p, before = p && p.points && p.points.before || G.points || {}, after = p && p.points && p.points.after || before;
  var rows = [['Passives', before.used, after.used, after.max, 'var(--trunk)', after.remaining]];
  if (after.ascendancyMax || after.ascendancyUsed) rows.push(['Ascendancy', before.ascendancyUsed, after.ascendancyUsed, after.ascendancyMax, 'var(--trunk)']);
  var sets = after.weaponSets, had = before.weaponSets || {};
  if (sets) [1, 2, 3].forEach(function (i) {
    if (num(sets['set' + i])) rows.push([setName(i), had['set' + i] || 0, sets['set' + i], sets.max, setColor(i)]);
  });
  put(empty($('budgets')), rows.map(function (r) {
    var max = r[3] || 0, left = num(r[5]) ? r[5] : max - r[2], over = left < 0;
    var fill = el('i'); fill.style.width = (max ? Math.min(100, 100 * r[2] / max) : r[2] ? 100 : 0) + '%'; fill.style.background = over ? 'var(--red)' : r[4];
    return el('div', { 'class': 'budget' }, [
      el('div', { 'class': 'cap' }, [r[0], el('span', { 'class': over ? 'over' : 'muted' }, over ? -left + ' over' : left + ' left')]),
      el('div', { 'class': 'usage' }, [
        r[1] !== r[2] ? el('span', { 'class': 'muted' }, r[1] + ' \u2192 ') : null,
        el('b', { 'class': over ? 'over' : '' }, String(r[2])), el('span', { 'class': 'muted' }, ' / ' + max)
      ]),
      el('div', { 'class': 'meter' }, fill)
    ]);
  }));
}
function verdict(p) {
  if (p.valid === false) return 'Refused';
  if (p.unchanged) return 'No change';
  var pts = p.points || {}, asc = (pts.ascendancySpent || 0) - (pts.ascendancyRefunded || 0);
  return signed(pts.net || 0) + (Math.abs(pts.net) === 1 ? ' point' : ' points') + (asc ? ' \u00b7 ' + signed(asc) + ' asc.' : '');
}
function renderProposals() {
  var box = $('proposals');
  box.hidden = !HAS_PROPOSALS;
  if (!HAS_PROPOSALS) return;
  DATA.proposals.forEach(function (p, i) {
    var label = clean(p.label) || 'Proposal ' + (i + 1);
    var badge = el('span', { 'class': 'badge' + (p.valid === false ? ' bad' : '') }, verdict(p));
    if (models.length === 1) {
      put(box, el('div', { 'class': 'single' }, [el('strong', {}, label), badge]));
      return;
    }
    var b = button([el('span', {}, label), badge], function () { choose(i); });
    pressed(b, i === S.index); box.appendChild(b);
  });
}
function noteBox(kind, title, lines) {
  if (!lines.length) return null;
  var list = el('ul', {}, lines.map(function (t) { return el('li', {}, t); }));
  if (kind === 'bad') return el('div', { 'class': 'note bad', role: 'alert' }, [el('strong', {}, title), list]);
  var d = el('details', { 'class': 'note ' + kind }, [el('summary', {}, title + ' (' + lines.length + ')'), list]);
  d.open = kind === 'info' || lines.some(function (line) { return line.includes('applySteps'); });
  return d;
}
// Translate the two routine cost notes only. Preserve unfamiliar caveats verbatim.
function costNote(t) {
  if (t === 'pathCost is the cost of each node on its own from the tree as it is; shared ways are counted in each')
    return 'Each node’s cost is measured from the current tree. Shared paths count toward each node that needs them.';
  var net = /^points\.net \((-?\d+)\) is not spent minus refunded: weapon sets share their points, so passives that join, leave or move between them change the total by another amount$/.exec(t);
  return net ? 'Weapon sets share points. Adding, refunding or moving nodes between sets can make the net change (' + signed(Number(net[1])) + ') differ from the sum of the individual costs.' : t;
}
function renderNotes() {
  var p = model().p, warn = [], info2 = [];
  arr(p && p.caveats).concat(arr(G.caveats)).forEach(function (t) { t = costNote(clean(t)); if (warn.indexOf(t) < 0) warn.push(t); });
  arr(G.focusResolved).forEach(function (f) {
    if (f.note) info2.push(clean(f.request) + ': ' + clean(f.note));
    else if (!arr(f.ids).length) info2.push(clean(f.request) + ': no such node');
    else if (f.ambiguous) info2.push(clean(f.request) + ': several nodes have this name');
  });
  if (G.truncated) info2.push((G.omittedCount ? plural(G.omittedCount, 'node') : 'Some nodes') + ' omitted from the detailed graph (size limit), allocated ones possibly among them');
  if (model().missing) info2.push(plural(model().missing, 'node') + ' without a place on the map, listed below only');
  if (p && p.valid !== false && p.unchanged) info2.push('This proposal changes nothing.');
  var bad = p && p.valid === false ? arr(p.refusals).map(clean) : [];
  if (p && p.valid === false && !bad.length) bad.push('Path of Building refuses this proposal.');
  put(empty($('notes')), [
    noteBox('bad', 'Refused' + (p && p.failedStep ? ' at step ' + p.failedStep : ''), bad),
    noteBox('warn', 'Calculation notes', warn), noteBox('info', 'Map details', info2)
  ]);
  $('notes').hidden = !$('notes').firstChild;
}
function renderLegend() {
  var by = {}, sets = {}, open = 0, p = model().p;
  shown.forEach(function (s) {
    if (isStart(s.m)) return;
    if (s.look.state === 'open') { open++; return; }
    by[s.look.state] = (by[s.look.state] || 0) + 1;
    if (s.look.state !== 'removed') sets[s.look.ws] = (sets[s.look.ws] || 0) + 1;
  });
  function item(kind, lk, text, n, focus) {
    var r = SIZE[kind] + (focus ? 2.5 : lk.state === 'kept' || lk.state === 'open' ? .8 : 1.4);
    return el('span', {}, [sv('svg', { viewBox: [-r, -r, 2 * r, 2 * r].join(' '), 'aria-hidden': 'true' }, drawNode(kind, lk, focus)), text, n == null ? null : el('b', { 'class': 'mono' }, String(n))]);
  }
  var out = [item('s', { state: 'kept', ws: 0 }, HAS_SETS ? setName(0) : 'Allocated', sets[0] || 0)];
  if (HAS_SETS) [1, 2, 3].forEach(function (i) {
    if (sets[i] || num(((p && p.points && p.points.after || G.points).weaponSets || {})['set' + i])) out.push(item('s', { state: 'kept', ws: i }, setName(i), sets[i] || 0));
  });
  [['added', 'Added'], ['removed', 'Removed'], ['moved', 'Moved set'], ['changed', 'Changed']].forEach(function (s) {
    if (by[s[0]]) out.push(item('s', { state: s[0], ws: s[0] === 'moved' ? 1 : 0, from: 0 }, s[1], by[s[0]]));
  });
  if (open && !HAS_PROPOSALS) out.push(item('s', { state: 'open', ws: 0 }, 'Not allocated', open));
  if (focusIds.size) out.push(item('s', { state: 'kept', ws: 0 }, 'Focus', null, true));
  var kinds = {};
  shown.forEach(function (s) { kinds[s.m.kind] = true; });
  ['N', 'K', 'J', 'M'].forEach(function (k) { if (kinds[k]) out.push(item(k, { state: 'kept', ws: 0 }, KIND_NAMES[k])); });
  put(empty($('legend')), out);
}

function markActive(b) {
  Array.from($('panels').querySelectorAll('.item.on')).forEach(function (n) { n.classList.remove('on'); });
  if (b) b.classList.add('on');
}
function item(kids, hl) {
  var b = el('button', { type: 'button', 'class': 'item' }, kids);
  b.addEventListener('click', function () {
    S.pin = hl.pin == null ? null : hl.pin; S.hl = hl;
    markActive(b); renderDetail(); drawHighlight(); paint(); goNodes(hl.nodes);
  });
  return b;
}
function dot(color) { var d = el('span', { 'class': 'dot' }); d.style.background = color; return d; }
function top(left, right) { return el('span', { 'class': 'top' }, [el('span', {}, left), right]); }
function panel(title, extra, kids, open) {
  var d = el('details', { 'class': 'panel' }, [el('summary', {}, [title, el('span', { 'class': 'muted' }, extra)]), el('div', { 'class': 'scroll' }, kids)]);
  d.open = open; d.setAttribute('data-title', title);
  return d;
}
function setLabel(ws) {
  return el('span', { 'class': 'set' }, [dot(setColor(ws)), setName(ws)]);
}
function cost(text, tone) {
  return el('span', { 'class': 'cost ' + (tone || '') }, text);
}
function clusterCard(c) {
  var role = c.role === 'weaponSet' ? 'Unchanged' : capital(clean(c.role));
  var notables = arr(c.notables).map(clean).filter(function (n) { return n !== clean(c.label); });
  var meta = [role, HAS_SETS && num(c.weaponSet) ? setName(c.weaponSet) : '', notables.join(', ')].filter(Boolean);
  var total = plural(c.points || 0, 'pt');
  // A whole new cluster already gives its delta in the total. Mixed changes need both.
  if (c.addedPoints && c.role !== 'added') meta.push('+' + c.addedPoints);
  if (c.removedPoints) meta.push(signed(-c.removedPoints));
  return item(el('span', { 'class': 'entry' }, [
    dot(setColor(c.weaponSet || 0)),
    el('span', {}, [el('b', {}, clean(c.label)), el('span', { 'class': 'muted' }, meta.join(' \u00b7 '))]),
    cost(c.role === 'added' && c.addedPoints ? '+' + total : total, c.role === 'added' ? 'gain' : '')
  ]), { nodes: arr(c.nodes) });
}
function changeRow(m, meta, right, move) {
  var li = el('li'), tick = el('input', { type: 'checkbox', 'aria-label': 'Done: ' + m.name + ' #' + m.id });
  tick.addEventListener('change', function () { li.classList.toggle('done', tick.checked); });
  var detail = meta.filter(function (t) { return t && t !== m.name; }).join(' \u00b7 ');
  var label = el('b', {}, m.name);
  return put(li, [tick, item([
    right ? top(label, right) : label,
    detail ? el('span', { 'class': 'muted' }, detail) : null,
    move ? el('span', { 'class': 'move' }, [setLabel(move.from), ' \u2192 ', setLabel(move.to)]) : null
  ], { nodes: [m.id], pin: m.id })]);
}
function nodeCost(c, side, refund) {
  var charge = c.pointCost === 'none' ? 'Free' : (refund ? '\u2212' : '+') + (c.pointCost === 'ascendancy' ? '1 asc.' : '1 pt');
  return el('span', { 'class': 'row' }, [
    HAS_SETS && !c.ascendancyName ? setLabel(side.ws) : null,
    cost(charge, c.pointCost === 'none' ? '' : refund ? 'loss' : 'gain')
  ]);
}
function checklist(p) {
  var marks = model().marks, out = [], count = 0;
  function section(title, list, row) {
    if (!list.length) return;
    count += list.length;
    out.push(el('h2', {}, title + ' (' + list.length + ')'), el('ol', {}, list.map(row)));
  }
  function common(m, side) {
    return [m.kind === 's' ? '' : KIND_NAMES[m.kind],
      side.attribute ? attrName(side.attribute) : '', side.choice ? clean(side.choice) : ''];
  }
  section('Refund', arr(p.removed), function (c) {
    var m = marks.get(c.id);
    return changeRow(m, common(m, m.before).concat(c.reason && c.reason !== 'requested' ? REASONS[c.reason] : ''), nodeCost(c, m.before, true));
  });
  var order = new Map();
  arr(p.joinOrder).forEach(function (id, i) { order.set(id, i); });
  var added = arr(p.added).map(function (c, i) { return { c: c, at: order.has(c.id) ? order.get(c.id) : order.size + i }; }).sort(function (a, b) { return a.at - b.at; });
  section('Added', added, function (a) {
    var m = marks.get(a.c.id);
    return changeRow(m, common(m, m.after).concat(m.mastery && m.mastery.stats ? clean(m.mastery.stats) : ''), nodeCost(a.c, m.after, false));
  });
  section('Weapon set moves', arr(p.weaponSetChanged), function (c) {
    return changeRow(marks.get(c.id), [], null, c);
  });
  var fresh = new Set(arr(p.added).map(function (c) { return c.id; }));
  function old(c) { return !fresh.has(c.id); }
  section('Choice changes', arr(p.attributeChanged).filter(old), function (c) {
    return changeRow(marks.get(c.id), [c.from ? arrow(attrName(c.from), attrName(c.to)) : attrName(c.to)]);
  });
  section('Mastery changes', arr(p.masteries).filter(old), function (c) {
    return changeRow(marks.get(c.id), [c.stats ? clean(c.stats) : c.effect != null ? 'effect ' + c.effect : '']);
  });
  return { count: count, kids: out };
}
function stepIndex(i) { return el('span', { 'class': 'index' }, (i + 1) + '. '); }
function routeCard(r, i) {
  var path = arr(r.path), steps = [], ids = path.map(function (s) { return s.id; });
  path.forEach(function (s, j) {
    if (j) steps.push(' \u203a ');
    steps.push(s.alreadyAllocated ? clean(s.name) : el('b', {}, clean(s.name)));
  });
  return item(el('span', { 'class': 'entry' }, [
    stepIndex(i),
    el('span', {}, [
      el('span', { 'class': 'row' }, [el('b', {}, clean(r.target && r.target.name)), HAS_SETS ? setLabel(r.weaponSet || 0) : null]),
      el('span', { 'class': 'muted' }, steps),
      r.promotedFromWeaponSet ? el('span', { 'class': 'muted' }, 'Moves weapon set nodes to the shared trunk') : null
    ]),
    cost('+' + plural(r.pointsAdded || 0, 'pt'))
  ]), { nodes: ids, path: ids, pin: r.target && r.target.id });
}
function applyRow(s, i) {
  // Let narrow layouts break at commas without changing the JSON a player copies.
  var args = el('code', { 'class': 'mono' });
  JSON.stringify(s.args).split(',').forEach(function (part, j) {
    if (j) put(args, [',', el('wbr')]);
    put(args, part);
  });
  return el('div', { 'class': 'apply' }, [
    stepIndex(i), el('b', { 'class': 'mono' }, s.tool), ' ', args
  ]);
}
function renderPanels() {
  var box = $('panels'), p = model().p, wide = V.w > 480, was = {};
  Array.from(box.children).forEach(function (d) { was[d.getAttribute('data-title')] = d.open; });
  function open(title, first) { return title in was ? was[title] : first; }
  var out = [], clusters = arr(p && p.clusters);
  if (!clusters.length) clusters = arr(G.clusters);
  var calls = p && p.valid !== false ? arr(p.applySteps) : [], apply;
  if (calls.length) apply = panel('Apply', plural(calls.length, 'tool call') + ' in order', calls.map(applyRow), open('Apply', false));
  if (p) {
    var list = checklist(p);
    if (list.count) {
      var hint = el('p', { 'class': 'hint muted' }, 'Net changes by type.');
      if (apply) put(hint, [' See ', button('Apply', function () {
        apply.open = true; apply.firstChild.focus();
      }, { 'class': 'jump' }), ' for the exact call order.']);
      list.kids.unshift(hint);
      out.push(panel('Changes', String(list.count), list.kids, open('Changes', wide)));
    }
  }
  if (clusters.length) out.push(panel('Clusters', String(clusters.length), clusters.map(clusterCard), open('Clusters', wide)));
  if (p && arr(p.routes).length) out.push(panel('Routes', String(p.routes.length), p.routes.map(routeCard), open('Routes', wide && p.routes.length < 5)));
  if (apply) out.push(apply);
  put(empty(box), out);
}
function renderPresets() {
  put(empty($('presets')), presets().map(function (p) {
    var b = button(p[1], function () { goPreset(p[0], true); }, { 'data-key': p[0] });
    pressed(b, S.preset === p[0]);
    return b;
  }));
}
function renderViews() {
  var box = empty($('views'));
  box.hidden = !HAS_PROPOSALS;
  if (HAS_PROPOSALS) [['diff', 'Diff'], ['after', 'Proposed'], ['before', 'Current']].forEach(function (v) {
    var b = button(v[1], function () {
      S.view = v[0];
      Array.from(box.children).forEach(function (view) { pressed(view, view === b); });
      draw(); renderLegend(); renderDetail();
    });
    pressed(b, S.view === v[0]); box.appendChild(b);
  });
}
function choose(i) {
  S.index = i; S.hl = null;
  if (S.pin != null && !info.has(S.pin) && !model().marks.has(S.pin)) S.pin = null;
  var key = S.preset;
  Array.from($('proposals').children).forEach(function (b, j) { pressed(b, j === i); });
  renderBudgets(); renderNotes(); draw(); renderLegend(); renderPanels(); renderDetail(); renderPresets();
  if (key) goPreset(key, true);
}
`;

const CLIENT_INPUT = String.raw`
function where(e) { var r = svg.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
// The nearest node under a point: a drawn one first, then the silhouette once it is large enough to aim at.
function hit(p, slack) {
  var tx = V.x + (p.x - V.w / 2) * V.u, ty = V.y + (p.y - V.h / 2) * V.u, b = basePx(), best = null, least = Infinity;
  function test(n, id, reach) {
    var d = Math.hypot(n.x - tx, n.y - ty) / V.u;
    if (d <= reach && d < least) { least = d; best = id; }
  }
  shown.forEach(function (s) { test(s.m, s.m.id, SIZE[s.m.kind] * b + slack); });
  if (best == null && V.u < 26) info.forEach(function (n) { test(n, n.id, b + slack / 2); });
  return best;
}
var touches = new Map(), drag = null;
svg.addEventListener('pointerdown', function (e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  touches.set(e.pointerId, where(e));
  try { svg.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is gone already */ }
  if (touches.size === 1) drag = { from: where(e), moved: false };
  else if (drag) drag.moved = true;
  hideTip();
});
svg.addEventListener('pointermove', function (e) {
  var p = where(e), last = touches.get(e.pointerId);
  if (!last) {
    if (e.pointerType !== 'mouse') return;
    var id = hit(p, 5);
    svg.style.cursor = id == null ? '' : 'pointer';
    if (id == null) hideTip(); else showTip(id, p.x, p.y);
    return;
  }
  if (touches.size === 2) {
    var other = null;
    touches.forEach(function (q, k) { if (k !== e.pointerId) other = q; });
    var was = Math.hypot(last.x - other.x, last.y - other.y), now = Math.hypot(p.x - other.x, p.y - other.y);
    touches.set(e.pointerId, p);
    if (was > 4 && now > 4) zoomBy(was / now, (p.x + other.x) / 2, (p.y + other.y) / 2);
    return;
  }
  if (touches.size > 2 || !drag) return;
  if (!drag.moved && Math.hypot(p.x - drag.from.x, p.y - drag.from.y) < 5) return;
  if (!drag.moved) { drag.moved = true; cancelAnimationFrame(frame); setPreset(null); svg.classList.add('drag'); }
  touches.set(e.pointerId, p);
  var to = limit({ x: V.x - (p.x - last.x) * V.u, y: V.y - (p.y - last.y) * V.u, u: V.u });
  V.x = to.x; V.y = to.y; paint();
});
function release(e) {
  if (!touches.delete(e.pointerId) || touches.size) return;
  svg.classList.remove('drag');
  var d = drag; drag = null;
  if (!d) return;
  if (d.moved || e.type === 'pointercancel') return settle();
  var id = hit(where(e), e.pointerType === 'mouse' ? 5 : 12);
  if (id !== S.pin || S.hl) pin(id);
}
svg.addEventListener('pointerup', release);
svg.addEventListener('pointercancel', release);
svg.addEventListener('pointerleave', hideTip);
svg.addEventListener('wheel', function (e) {
  e.preventDefault();
  var p = where(e), by = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 200 : 1);
  zoomBy(Math.exp(Math.max(-240, Math.min(240, by)) * .0018), p.x, p.y);
}, { passive: false });
svg.addEventListener('keydown', function (e) {
  var step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (step) { setPreset(null); go({ x: V.x + step[0] * 60 * V.u, y: V.y + step[1] * 60 * V.u, u: V.u }); }
  else if (e.key === '+' || e.key === '=') zoomBy(.7);
  else if (e.key === '-') zoomBy(1 / .7);
  else if (e.key === 'Escape') pin(null);
  else return;
  e.preventDefault();
});

var searchBox = $('search-box'), search = $('search'), found = $('found'), matches = [];
function findNodes(text) {
  var q = text.trim().toLowerCase().replace(/^#/, ''), out = [];
  if (!q) return out;
  function consider(id, name, live) {
    var n = (name || '').toLowerCase(), i = n.indexOf(q);
    var score = String(id) === q ? 0 : n === q ? 1 : i === 0 ? 2 : i > 0 ? 3 : /^\d+$/.test(q) && String(id).indexOf(q) === 0 ? 4 : -1;
    if (score >= 0) out.push({ id: id, name: name, score: score + (live ? 0 : .5) });
  }
  var marks = model().marks;
  info.forEach(function (n) { var m = marks.get(n.id); consider(n.id, nameOf(n.id), m && m.state !== 'open'); });
  marks.forEach(function (m) { if (m.unplaced) consider(m.id, nameOf(m.id), true); });
  return out.sort(function (a, b) { return a.score - b.score || a.id - b.id; }).slice(0, 7);
}
function pick(m) { found.hidden = true; pin(m.id, true); }
search.addEventListener('input', function () {
  matches = findNodes(search.value);
  put(empty(found), matches.length ? matches.map(function (m) {
    var b = el('button', { type: 'button', 'class': 'item' }, top(m.name, el('span', { 'class': 'mono' }, '#' + m.id)));
    // Keep the input focused until click, even where mouse clicks do not focus buttons.
    b.addEventListener('mousedown', function (e) { e.preventDefault(); });
    b.addEventListener('click', function () { pick(m); });
    return b;
  }) : el('div', { 'class': 'item muted' }, 'No node on this map matches.'));
  found.hidden = !search.value.trim();
});
search.addEventListener('keydown', function (e) {
  // The proposal or view may have changed since the text was typed.
  if (e.key === 'Enter') matches = findNodes(search.value);
  if (e.key === 'Enter' && matches.length) { e.preventDefault(); pick(matches[0]); }
  if (e.key === 'Escape') found.hidden = true;
});
searchBox.addEventListener('focusout', function (e) {
  if (!searchBox.contains(e.relatedTarget)) found.hidden = true;
});
document.addEventListener('pointerdown', function (e) { if (!searchBox.contains(e.target)) found.hidden = true; });
`;

const CLIENT_START = String.raw`
measure();
renderHeader(); renderBudgets(); renderProposals(); renderNotes(); renderViews(); renderPanels(); renderDetail();
var labelsButton = button('Labels', function () { S.labels = !S.labels; pressed(labelsButton, S.labels); settle(); });
pressed(labelsButton, true);
put($('zoom'), [
  button('+', function () { zoomBy(.7); }, { 'class': 'btn sq', 'aria-label': 'Zoom in' }),
  button('\u2212', function () { zoomBy(1 / .7); }, { 'class': 'btn sq', 'aria-label': 'Zoom out' }),
  button('Reset', function () { S.hl = null; S.pin = null; markActive(null); renderDetail(); drawHighlight(); goPreset(null, true); }),
  labelsButton
]);
renderPresets();
draw(); renderLegend();
measure();
goPreset(null, false);
if (window.ResizeObserver) new ResizeObserver(function () {
  var w = V.w, h = V.h;
  measure();
  if (V.w === w && V.h === h) return;
  if (S.preset) goPreset(S.preset, false); else { paint(); settle(); }
}).observe(svg);
`;
