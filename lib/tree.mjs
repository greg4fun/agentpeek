// A tree as a picture: nodes in columns, oldest at the top, drawn as SVG, with a panel of details
// for the node that is clicked. No dependencies and no model: the same input always gives the same
// picture. Runs in Node (to write a file) and in a browser (to click on).
//
// Two halves:
//   1. generic   renderTree / mountTree / mountView / treePage draw ANY tree of
//                { id?, label, sub?, kind?, color?, icon?, status?, ms?, badge?, alert?, collapsed?,
//                  children?, detail?: { rows: [[name, value]], blocks: [{ label?, type, lines | text | items }] } }
//   2. sessions  sessionTree(events) turns agentpeek's recorded events into such a tree:
//                session → request → phase (runs of the same kind of work) → action → step.

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const base = (p) => String(p || '').replace(/\/+$/, '').split('/').pop() || String(p || '');
const plural = (n, w) => `${n.toLocaleString('en')} ${w}${n === 1 ? '' : 's'}`;
export const fmtDur = (ms) => (ms == null || !isFinite(ms) ? '' : ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min`);
const clock = (ts) => { const d = new Date(ts); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':'); };

// ── what a kind of node looks like ──────────────────────────────────────────────────────────────
const ICONS = {
  flag: '<path d="M5 21V4M5 4h12l-2.5 4L17 12H5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  brain: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 0V7a3 3 0 0 0-3-3zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 0"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  pen: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13 7 4 4"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
  term: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  git: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="9" r="2.5"/><path d="M6 8.5v7M18 11.5c0 4-6 2-9.5 5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 7 9-7"/>',
  cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5zM3 13l9 5 9-5"/>',
};
/** The kinds a node can be. Pass `kinds` in the options to add your own or recolour these. */
export const KINDS = {
  root: { color: '#dbe6ff', icon: 'flag', name: 'Session' },
  you: { color: '#7da2ff', icon: 'user', name: 'Request' },
  say: { color: '#9fb4e8', icon: 'chat', name: 'Message' },
  think: { color: '#b78bff', icon: 'brain', name: 'Thinking' },
  read: { color: '#38d6ff', icon: 'file', name: 'Read' },
  search: { color: '#ffc14d', icon: 'search', name: 'Search' },
  nav: { color: '#8f8bff', icon: 'folder', name: 'Browse' },
  write: { color: '#4ade80', icon: 'pen', name: 'Change' },
  del: { color: '#ff5d73', icon: 'trash', name: 'Delete' },
  run: { color: '#c9d4f0', icon: 'term', name: 'Run' },
  check: { color: '#2dd4bf', icon: 'check', name: 'Test or build' },
  git: { color: '#ff9248', icon: 'git', name: 'Git' },
  net: { color: '#ff6fd0', icon: 'globe', name: 'Network' },
  tool: { color: '#c9d4f0', icon: 'plug', name: 'Tool' },
  mail: { color: '#ea4335', icon: 'mail', name: 'Gmail' },
  cal: { color: '#4a8cff', icon: 'cal', name: 'Calendar' },
  plan: { color: '#86efac', icon: 'list', name: 'Plan' },
  ask: { color: '#ffd98a', icon: 'chat', name: 'Question' },
  agent: { color: '#d0a5ff', icon: 'user', name: 'Helper agent' },
  group: { color: '#7f8fb5', icon: 'layers', name: 'Group' },
};
/** A connector (MCP server) that has a picture of its own: Gmail is an envelope, a calendar a calendar. */
export function connectorKind(server) { const s = String(server || '').toLowerCase(); return /gmail|\bmail\b|outlook/.test(s) ? 'mail' : /calendar/.test(s) ? 'cal' : null; }

const DEFAULTS = { row: 32, pill: 26, big: 42, gap: 0.5, colGap: 30, pad: 18, maxChars: 48, subDepth: 1, groupDepth: 1, background: null, selected: null, font: '-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Helvetica,Arial,sans-serif' };
const NARROW = new Set("iljtfr.,:;|!'`()[] ".split(''));
// How wide a text will be drawn, near enough to size a box without a browser to measure it.
const textW = (s, px) => { let w = 0; for (const ch of String(s)) { const c = ch.codePointAt(0); w += c > 0x2e7f ? 1 : NARROW.has(ch) ? 0.31 : (c >= 65 && c <= 90) || ch === 'm' || ch === 'w' || ch === '—' || ch === '…' ? 0.7 : 0.57; } return w * px; };

function ensureIds(root) { (function w(n, id) { if (n.id == null) n.id = id; (n.children || []).forEach((c, i) => w(c, `${id}.${i}`)); })(root, 'n'); return root; }
const rightText = (n) => [n.ms ? fmtDur(n.ms) : '', n.badge || ''].filter(Boolean).join(' · ');

/** Where every visible node goes. Children start on their parent's row and run downwards. */
export function layoutTree(root, opts = {}) {
  const o = { ...DEFAULTS, ...opts }; ensureIds(root);
  const items = []; let cursor = 0;
  (function place(node, depth, parent) {
    const big = depth <= o.subDepth && !!node.sub;
    const label = clip(oneLine(node.label), big ? o.maxChars - 4 : o.maxChars); const sub = big ? clip(oneLine(node.sub), o.maxChars + 14) : '';
    const right = rightText(node); const mark = node.status === 'failed' || node.status === 'open' ? 18 : 0; const alert = node.alert ? textW(`✕ ${node.alert}`, 10.5) + 16 : 0;
    const line1 = textW(label, big ? 14.4 : 12.9) + (right ? textW(right, 10.5) + 12 : 0) + mark + alert;
    const kids = node.children || []; const open = kids.length && !node.collapsed;
    const tw = kids.length ? (open ? 18 : Math.max(22, textW(`+${kids.length}`, 10.5) + 12)) : 0;
    const it = { node, depth, parent, row: cursor, big, label, sub, right, mark, alert, w: Math.max(84, 34 + Math.max(line1, textW(sub, 11)) + 12), h: big ? o.big : o.pill, tw, open, kids: [] };
    items.push(it);
    if (!open) { cursor += 1; return it; }
    kids.forEach((k, i) => { it.kids.push(place(k, depth + 1, it)); if (depth + 1 <= o.groupDepth && i < kids.length - 1) cursor += o.gap; });
    return it;
  })(root, 0, null);
  const colW = []; const maxMs = [];
  for (const it of items) { colW[it.depth] = Math.max(colW[it.depth] || 0, it.w + (it.tw ? it.tw + 8 : 0)); maxMs[it.depth] = Math.max(maxMs[it.depth] || 0, it.node.ms || 0); }
  const colX = []; colW.reduce((x, w, d) => { colX[d] = x; return x + w + o.colGap; }, o.pad);
  const top = o.pad + o.big / 2;
  for (const it of items) { it.x = colX[it.depth]; it.cy = top + it.row * o.row; it.y = it.cy - it.h / 2; it.out = it.x + it.w + (it.tw ? it.tw + 8 : 0); it.frac = it.node.ms && maxMs[it.depth] ? Math.max(0.04, it.node.ms / maxMs[it.depth]) : 0; }
  return { items, width: Math.ceil(colX[colW.length - 1] + colW[colW.length - 1] + o.pad), height: Math.ceil(top + (cursor - 1) * o.row + o.big / 2 + o.pad), o };
}

/** The tree as one SVG string. Nodes carry data-id, their open/close buttons data-toggle. */
export function renderTree(root, opts = {}) {
  const { items, width, height, o } = layoutTree(root, opts); const kinds = { ...KINDS, ...(opts.kinds || {}) };
  const look = (n) => { const k = kinds[n.kind] || kinds.run; return { color: n.color || k.color, icon: ICONS[n.icon || k.icon] || n.icon || ICONS.term }; };
  const edges = []; const nodes = [];
  for (const it of items) {
    if (!it.kids.length) continue;
    const tx = it.kids[0].x - 12;
    let d = `M${it.out} ${it.cy}H${it.kids[0].x}`;
    for (const k of it.kids.slice(1)) d += `M${tx} ${it.cy}V${k.cy - 7}Q${tx} ${k.cy} ${tx + 7} ${k.cy}H${k.x}`;
    edges.push(`<path d="${d}"/>`);
  }
  for (const it of items) {
    const n = it.node; const { color, icon } = look(n); const sel = o.selected != null && String(o.selected) === String(n.id);
    const { x, y, w, h, cy } = it; const rx = it.big ? 12 : h / 2; const ty = it.big ? y + 17 : cy + 4.2;
    let rxEnd = x + w - 11; let extra = '';
    if (it.mark) { extra += n.status === 'failed' ? `<circle cx="${rxEnd - 5}" cy="${ty - 4}" r="6.5" fill="#ff5d73"/><path d="M${rxEnd - 7.6} ${ty - 6.6}l5.2 5.2m0-5.2l-5.2 5.2" stroke="#1a0509" stroke-width="1.7" stroke-linecap="round"/>` : `<circle cx="${rxEnd - 5}" cy="${ty - 4}" r="5.2" fill="none" stroke="#ffc14d" stroke-width="1.8" stroke-dasharray="3 2.2"/>`; rxEnd -= 18; }
    if (it.alert) { const aw = it.alert - 6; extra += `<rect x="${rxEnd - aw}" y="${ty - 11.5}" width="${aw}" height="15" rx="7.5" fill="#ff5d73" fill-opacity=".2" stroke="#ff5d73" stroke-opacity=".7"/><text x="${rxEnd - aw / 2}" y="${ty - 0.6}" font-size="10.5" font-weight="700" fill="#ff8a9a" text-anchor="middle">✕ ${esc(n.alert)}</text>`; rxEnd -= it.alert; }
    if (it.right) extra += `<text x="${rxEnd}" y="${ty - 0.3}" font-size="10.5" fill="#8fa0c8" text-anchor="end">${esc(it.right)}</text>`;
    nodes.push(`<g class="tv-n${sel ? ' tv-sel' : ''}" data-id="${esc(n.id)}" tabindex="0" role="treeitem" aria-label="${esc(it.label)}"${it.tw ? ` aria-expanded="${it.open ? 'true' : 'false'}"` : ''}><title>${esc([oneLine(n.label), oneLine(n.sub)].filter(Boolean).join(' — '))}</title>`
      + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#101930"/><rect class="tv-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${color}" fill-opacity="${sel ? 0.26 : 0.1}" stroke="${sel ? '#ffffff' : color}" stroke-opacity="${sel ? 1 : 0.55}" stroke-width="${sel ? 2 : 1.2}"/>`
      + (it.frac ? `<rect x="${x + rx}" y="${y + h - 3.4}" width="${((w - 2 * rx) * it.frac).toFixed(1)}" height="2.2" rx="1.1" fill="${color}" opacity=".9"/>` : '')
      + `<circle cx="${x + 15}" cy="${it.big ? y + 15 : cy}" r="9.5" fill="${color}"/><g transform="translate(${x + 8.3} ${(it.big ? y + 15 : cy) - 6.7}) scale(.56)" fill="none" stroke="#06101c" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${icon}</g>`
      + `<text x="${x + 30}" y="${ty}" font-size="${it.big ? 13 : 12.5}"${it.big ? ' font-weight="650"' : ''} fill="#e8eeff">${esc(it.label)}</text>`
      + (it.sub ? `<text x="${x + 30}" y="${y + 33}" font-size="11" fill="#8fa0c8">${esc(it.sub)}</text>` : '') + extra + '</g>');
    if (it.tw) {
      const bx = x + w + 6; const kidsN = n.children.length;
      nodes.push(`<g class="tv-t" data-toggle="${esc(n.id)}"><title>${it.open ? 'Fold away' : `Show ${plural(kidsN, 'item')}`}</title><rect x="${bx}" y="${cy - 9}" width="${it.tw}" height="18" rx="9" fill="#131c33" stroke="${it.open ? '#2b3b60' : color}" stroke-opacity="${it.open ? 1 : 0.8}"/><text x="${bx + it.tw / 2}" y="${cy + 3.7}" font-size="10.5" font-weight="700" text-anchor="middle" fill="${it.open ? '#8fa0c8' : color}">${it.open ? '−' : `+${kidsN}`}</text></g>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family='${o.font}' role="tree"><style>.tv-n,.tv-t{cursor:pointer;outline:none}.tv-n:hover .tv-box{fill-opacity:.2}.tv-n:focus-visible .tv-box{stroke:#fff;stroke-opacity:1}.tv-t:hover rect{fill:#22304f}</style>${o.background ? `<rect width="${width}" height="${height}" fill="${o.background}"/>` : ''}<g fill="none" stroke="#2b3b60" stroke-width="1.5">${edges.join('')}</g>${nodes.join('')}</svg>`;
}

/** Fold a big tree so the first look fits a screen: as many levels as stay under `budget` nodes, and the way to anything that failed left open. */
export function autoCollapse(root, budget = 60) {
  const levels = []; (function w(n, d) { (levels[d] ||= []).push(n); for (const c of n.children || []) w(c, d + 1); })(root, 0);
  let depth = 0; let seen = 1;
  while (depth + 1 < levels.length && (depth < 1 || seen + levels[depth + 1].length <= budget)) { depth++; seen += levels[depth].length; }
  levels.forEach((l, d) => l.forEach((n) => { if (n.children?.length) n.collapsed = d >= depth; }));
  let left = 6; (function w(n) { let bad = false; for (const c of n.children || []) if (w(c)) bad = true; if (!bad && n.status === 'failed' && left > 0) { left--; bad = true; } if (bad && n.children?.length) n.collapsed = false; return bad; })(root);
  return root;
}

// ── the clickable tree ──────────────────────────────────────────────────────────────────────────
/** Draw `root` into `el` and keep it alive: click or arrow keys select a node (onSelect), the round buttons fold and unfold. */
export function mountTree(el, root, opts = {}) {
  ensureIds(root);
  const byId = new Map(); const parentOf = new Map();
  (function w(n, p) { byId.set(String(n.id), n); parentOf.set(n, p); for (const c of n.children || []) w(c, n); })(root, null);
  const st = { selected: opts.selected != null ? String(opts.selected) : null };
  const draw = ({ focus = false } = {}) => {
    el.innerHTML = renderTree(root, { ...opts, selected: st.selected });
    const g = st.selected != null && el.querySelector(`[data-id="${CSS.escape(st.selected)}"]`);
    if (g && focus) { g.focus({ preventScroll: true }); g.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  };
  const select = (id, how = {}) => { const n = byId.get(String(id)); if (!n) return; for (let p = parentOf.get(n); p; p = parentOf.get(p)) p.collapsed = false; st.selected = String(n.id); draw(how); opts.onSelect?.(n); };
  const visible = () => { const out = []; (function w(n) { out.push(n); if (!n.collapsed) for (const c of n.children || []) w(c); })(root); return out; };
  const onClick = (e) => {
    const t = e.target.closest?.('[data-toggle]'); if (t) { const n = byId.get(t.dataset.toggle); if (n) { n.collapsed = !n.collapsed; draw(); } return; }
    const g = e.target.closest?.('[data-id]'); if (g) select(g.dataset.id, { focus: true });
  };
  const onKey = (e) => {
    const n = byId.get(st.selected); if (!n || !['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(e.key)) return;
    e.preventDefault(); const list = visible(); const i = list.indexOf(n); const kids = n.children || [];
    if (e.key === 'ArrowDown' && list[i + 1]) select(list[i + 1].id, { focus: true });
    else if (e.key === 'ArrowUp' && list[i - 1]) select(list[i - 1].id, { focus: true });
    else if (e.key === 'ArrowRight' && kids.length) { if (n.collapsed) { n.collapsed = false; draw({ focus: true }); } else select(kids[0].id, { focus: true }); }
    else if (e.key === 'ArrowLeft') { if (kids.length && !n.collapsed) { n.collapsed = true; draw({ focus: true }); } else if (parentOf.get(n)) select(parentOf.get(n).id, { focus: true }); }
    else if ((e.key === 'Enter' || e.key === ' ') && kids.length) { n.collapsed = !n.collapsed; draw({ focus: true }); }
  };
  el.addEventListener('click', onClick); el.addEventListener('keydown', onKey);
  draw();
  const all = (collapsed) => { byId.forEach((n) => { if (n.children?.length && n !== root) n.collapsed = collapsed; }); root.collapsed = false; draw(); };
  return { draw, select, node: (id) => byId.get(String(id)), expandAll: () => all(false), collapseAll: () => all(true), svg: (more = {}) => renderTree(root, { ...opts, selected: null, ...more }), destroy() { el.removeEventListener('click', onClick); el.removeEventListener('keydown', onKey); el.innerHTML = ''; } };
}

// ── details, numbers, and the whole view ────────────────────────────────────────────────────────
function blockHtml(b) {
  const head = b.label ? `<h4>${esc(b.label)}</h4>` : '';
  if (b.type === 'text') return `${head}<div class="tv-text">${esc(b.text)}</div>`;
  if (b.type === 'list') return `${head}<ul class="tv-list">${(b.items || []).map((x) => (Array.isArray(x) ? `<li${x[2] ? ` data-go="${esc(x[2])}"` : ''}><b>${esc(x[0])}</b>${x[1] ? ` <span>${esc(x[1])}</span>` : ''}</li>` : `<li>${esc(x)}</li>`)).join('')}</ul>`;
  const sign = { del: '−', add: '+' }[b.type];
  return `${head}<pre class="tv-code tv-${esc(b.type)}">${(b.lines || []).map((l, i) => `<div><u>${sign || (b.type === 'code' ? (b.from || 1) + i : '')}</u><span>${esc(l) || ' '}</span></div>`).join('')}${b.more ? `<div class="tv-more">${esc(b.more)}</div>` : ''}</pre>`;
}
/** The panel for one node. `body` (HTML) replaces the node's own blocks when the caller has a richer drawing. */
export function detailHtml(node, { body = null, kinds = null } = {}) {
  const k = { ...KINDS, ...(kinds || {}) }[node.kind] || KINDS.run; const d = node.detail || {};
  const state = node.status === 'failed' ? '<span class="tv-pill tv-bad">failed</span>' : node.status === 'open' ? '<span class="tv-pill tv-open">no result recorded</span>' : '';
  return `<div class="tv-d" style="--tvc:${esc(node.color || k.color)}"><div class="tv-kind"><i></i>${esc(d.kind || k.name)}${state}</div><h3>${esc(d.title || node.label)}</h3>`
    + ((d.rows || []).length ? `<table class="tv-rows">${d.rows.filter((r) => r && r[1] !== '' && r[1] != null).map(([a, b]) => `<tr><td>${esc(a)}</td><td>${esc(b)}</td></tr>`).join('')}</table>` : '')
    + (body ?? (d.blocks || []).map(blockHtml).join('')) + '</div>';
}
/** The row of big numbers above the tree: [{ label, value, tone?: 'bad' | 'good' }]. */
export function statsHtml(stats) { return (stats || []).map((s) => `<div class="tv-stat${s.tone ? ` tv-${esc(s.tone)}` : ''}"><b>${esc(s.value)}</b><span>${esc(s.label)}</span></div>`).join(''); }

export const TREE_CSS = `
.tv{--tvbg:#070b16;--tvpanel:#0e1526;--tvline:#22304f;--tvtxt:#dbe6ff;--tvdim:#7f8fb5;--tvmono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;display:flex;flex-direction:column;height:100%;min-height:0;color:var(--tvtxt);font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
.tv *{box-sizing:border-box}
.tv-stats{display:flex;gap:8px;padding:10px 14px 2px;flex-wrap:wrap;flex:none}
.tv-stat{background:var(--tvpanel);border:1px solid var(--tvline);border-radius:12px;padding:6px 13px;min-width:84px}
.tv-stat b{display:block;font-size:19px;font-weight:700;letter-spacing:-.01em;white-space:nowrap}.tv-stat span{color:var(--tvdim);font-size:11px;white-space:nowrap}
.tv-stat.tv-bad b{color:#ff8a9a}.tv-stat.tv-bad{border-color:#ff5d7366}.tv-stat.tv-good b{color:#4ade80}
.tv-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 14px;flex:none}
.tv-bar button{background:#131c33;color:var(--tvtxt);border:1px solid var(--tvline);border-radius:8px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer}.tv-bar button:hover{border-color:#38d6ff}
.tv-legend{display:flex;gap:10px;flex-wrap:wrap;color:var(--tvdim);font-size:11.5px;margin-left:auto}.tv-legend i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;background:var(--tvc)}
.tv-body{flex:1;min-height:0;display:flex;border-top:1px solid var(--tvline)}
.tv-tree{flex:1;min-width:0;overflow:auto;background:linear-gradient(180deg,#0c1428,#080d1a);scrollbar-width:thin;scrollbar-color:var(--tvline) transparent}.tv-tree svg{display:block}
.tv-detail{flex:none;width:min(420px,38%);overflow:auto;border-left:1px solid var(--tvline);background:var(--tvpanel);padding:14px 16px 20px;scrollbar-width:thin;scrollbar-color:var(--tvline) transparent}
.tv-hint{color:var(--tvdim)}
.tv-kind{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--tvc);display:flex;align-items:center;gap:7px}.tv-kind i{width:9px;height:9px;border-radius:50%;background:var(--tvc)}
.tv-pill{text-transform:none;letter-spacing:0;border-radius:99px;padding:0 8px;font-weight:600}.tv-pill.tv-bad{background:#ff5d7333;color:#ff8a9a;border:1px solid #ff5d7388}.tv-pill.tv-open{background:#ffc14d22;color:#ffc14d;border:1px solid #ffc14d77}
.tv-d h3{margin:5px 0 9px;font-size:15px;line-height:1.35;overflow-wrap:anywhere}.tv-d h4{margin:13px 0 5px;font-size:11.5px;color:var(--tvdim);font-weight:600}
.tv-rows{border-collapse:collapse;font-size:12.5px}.tv-rows td{padding:2px 12px 2px 0;vertical-align:top;color:var(--tvdim);white-space:nowrap}.tv-rows td+td{color:var(--tvtxt);white-space:normal;overflow-wrap:anywhere}
.tv-code{margin:0;font:11.5px/1.5 var(--tvmono);background:#070c18;border:1px solid var(--tvline);border-radius:10px;padding:7px 0;overflow:auto;max-height:320px}
.tv-code div{display:flex;gap:9px;padding:0 10px;white-space:pre}.tv-code u{text-decoration:none;color:#46557a;min-width:22px;text-align:right;flex:none;user-select:none}
.tv-code.tv-out u,.tv-code.tv-cmd u{display:none}.tv-code.tv-cmd div{white-space:pre-wrap;word-break:break-all;color:#fff}.tv-code.tv-out{color:#b8c7ea}
.tv-code.tv-del{color:#ffb3bd;background:#ff5d7314;border-color:#ff5d7340}.tv-code.tv-add{color:#c9ffd9;background:#4ade8010;border-color:#4ade8040}.tv-code.tv-del+.tv-code.tv-add{margin-top:5px}
.tv-more{color:#46557a;padding-left:41px!important}
.tv-text{white-space:pre-wrap;overflow-wrap:anywhere;background:#131c33;border:1px solid var(--tvline);border-radius:10px;padding:9px 11px;max-height:340px;overflow:auto}
.tv-list{margin:0;padding:0;list-style:none;font-size:12.5px}.tv-list li{padding:3px 8px;border-radius:7px;overflow-wrap:anywhere}.tv-list li b{font-weight:500}.tv-list li span{color:var(--tvdim)}.tv-list li[data-go]{cursor:pointer}.tv-list li[data-go]:hover{background:#131c33}
@media (max-width:760px){.tv-body{flex-direction:column}.tv-detail{width:auto;border-left:0;border-top:1px solid var(--tvline);height:46%}.tv-legend{display:none}}
@media print{.tv{height:auto}.tv-body{display:block}.tv-tree,.tv-detail{overflow:visible;width:auto}.tv-bar button{display:none}}`;

/**
 * The whole view in `el`: the numbers, the tree and the panel of details.
 * model: { root, stats? }.  opts.detail(node) may return HTML to show for a node instead of its own blocks;
 * opts.afterDetail(node, panel) runs once that HTML is in the page.
 */
export function mountView(el, model, opts = {}) {
  const doc = el.ownerDocument;
  if (!doc.getElementById('tv-css')) { const s = doc.createElement('style'); s.id = 'tv-css'; s.textContent = TREE_CSS; doc.head.appendChild(s); }
  const kinds = { ...KINDS, ...(opts.kinds || {}) }; const seen = new Set(); (function w(n) { if (n.kind && kinds[n.kind]) seen.add(n.kind); for (const c of n.children || []) w(c); })(model.root);
  el.innerHTML = `<div class="tv"><div class="tv-stats">${statsHtml(model.stats)}</div><div class="tv-bar"><button data-tv="open">Unfold all</button><button data-tv="fold">Fold all</button><button data-tv="svg" title="The picture as it is shown now">Save picture (.svg)</button><div class="tv-legend">${[...seen].filter((k) => k !== 'root' && k !== 'group').slice(0, 12).map((k) => `<span style="--tvc:${kinds[k].color}"><i></i>${esc(kinds[k].name)}</span>`).join('')}</div></div><div class="tv-body"><div class="tv-tree"></div><aside class="tv-detail"><p class="tv-hint">Click anything in the tree to see what happened there.</p></aside></div></div>`;
  const pane = el.querySelector('.tv-detail');
  const tree = mountTree(el.querySelector('.tv-tree'), model.root, { ...opts, kinds: opts.kinds, onSelect(n) { const own = opts.detail?.(n); pane.innerHTML = own || detailHtml(n, { kinds: opts.kinds }); pane.scrollTop = 0; opts.afterDetail?.(n, pane); opts.onSelect?.(n); } });
  pane.addEventListener('click', (e) => { const li = e.target.closest?.('[data-go]'); if (li) tree.select(li.dataset.go, { focus: true }); });
  el.querySelector('.tv-bar').addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-tv]'); if (!b) return;
    if (b.dataset.tv === 'open') tree.expandAll(); else if (b.dataset.tv === 'fold') tree.collapseAll();
    else { const a = doc.createElement('a'); a.href = URL.createObjectURL(new Blob([tree.svg({ background: '#0b1222' })], { type: 'image/svg+xml' })); a.download = `${opts.fileName || 'tree'}.svg`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }
  });
  tree.select(model.root.id);
  return tree;
}

/**
 * One HTML file that needs nothing else: the view above, and under it every action in order.
 * `source` is this file's own text (the page carries the library with it); the caller reads it.
 */
export function treePage(model, { source, title = model.title || 'Session tree', generated = Date.now() } = {}) {
  if (!source) throw new Error('treePage needs { source }: the text of tree.mjs, which the page carries with it');
  const data = JSON.stringify(model).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, ' ');
  const log = model.log || [];
  const rows = log.map((r) => (r.head ? `<tr class="h"><td>${esc(r.time)}</td><td colspan="3">${esc(r.text)}</td></tr>` : `<tr data-go="${esc(r.id)}"><td>${esc(r.time)}</td><td>${esc(r.text)}${r.command ? `<code>${esc(r.command)}</code>` : ''}</td><td class="${r.state === 'failed' ? 'bad' : r.state === 'no result' ? 'open' : ''}">${esc(r.state)}</td><td>${esc(r.took)}</td></tr>`)).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style id="tv-css">${TREE_CSS}</style>
<style>html,body{margin:0;background:#070b16;color:#dbe6ff;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
header{padding:14px 16px 4px}header h1{margin:0;font-size:18px}header p{margin:3px 0 0;color:#7f8fb5;font-size:12.5px}
#app{height:calc(100vh - 70px);min-height:420px;border-bottom:1px solid #22304f}
#all{padding:16px}#all h2{font-size:15px;margin:0 0 8px}#all table{border-collapse:collapse;width:100%;font-size:12.5px}
#all td{padding:4px 12px 4px 0;vertical-align:top;border-top:1px solid #16203a}#all td:first-child,#all td:nth-child(n+3){white-space:nowrap;color:#7f8fb5}
#all tr[data-go]{cursor:pointer}#all tr[data-go]:hover{background:#0e1526}#all tr.h td{color:#7da2ff;font-weight:600;padding-top:12px}
#all code{display:block;font:11.5px ui-monospace,Menlo,Consolas,monospace;color:#7f8fb5;overflow-wrap:anywhere}#all td.bad{color:#ff8a9a;font-weight:600}#all td.open{color:#ffc14d}
footer{color:#46557a;font-size:11.5px;padding:0 16px 22px}@media print{#app{height:auto}}</style></head>
<body><header><h1>${esc(title)}</h1><p>${esc(model.sub || '')}</p></header>
<div id="app"></div>
${log.length ? `<section id="all"><h2>Everything, in order (${plural(log.filter((r) => !r.head).length, 'action')})</h2><table>${rows}</table></section>` : ''}
<footer>Drawn from the recorded events alone, with no model involved. Generated ${esc(new Date(generated).toISOString())}.</footer>
<script type="application/json" id="data">${data}<\/script>
<script type="module">
${String(source).replace(/<\/(script)/gi, '<\\/$1')}
const view = mountView(document.getElementById('app'), JSON.parse(document.getElementById('data').textContent), { fileName: document.title });
document.getElementById('all')?.addEventListener('click', (e) => { const tr = e.target.closest('[data-go]'); if (tr) { view.select(tr.dataset.go, { focus: true }); document.getElementById('app').scrollIntoView({ behavior: 'smooth' }); } });
<\/script></body></html>
`;
}

// ── agentpeek sessions → a tree ─────────────────────────────────────────────────────────────────
const OP_KIND = { cd: 'nav', list: 'nav', find: 'nav', wait: 'nav', read: 'read', count: 'read', slice: 'read', transform: 'read', search: 'search', filter: 'search', edit: 'write', write: 'write', mkdir: 'write', copy: 'write', move: 'write', perm: 'write', delete: 'del', git: 'git', net: 'net', web: 'net', test: 'check', build: 'check', install: 'check', deploy: 'check', plan: 'plan', ask: 'ask', agent: 'agent', skill: 'agent', tool: 'tool' };
// A shell line does several things; the one that matters most names the action.
const WEIGHT = ['delete', 'edit', 'write', 'move', 'copy', 'mkdir', 'perm', 'git', 'deploy', 'test', 'build', 'install', 'net', 'web', 'agent', 'ask', 'plan', 'skill', 'tool', 'run', 'search', 'read', 'find', 'list', 'count'];
const PHASE = { change: ['Changed files', 'write'], git: ['Git', 'git'], check: ['Tested and built', 'check'], net: ['Went online', 'net'], ask: ['Asked the person', 'ask'], plan: ['Planned', 'plan'], agent: ['Handed work to helpers', 'agent'], tool: ['Used connected tools', 'tool'], mail: ['Gmail', 'mail'], cal: ['Calendar', 'cal'], run: ['Ran commands', 'run'], look: ['Looked around', 'read'] };
const phaseOf = (s) => { const op = s.op; return op === 'tool' ? connectorKind(s.server) || 'tool' : ['delete', 'edit', 'write', 'move', 'copy', 'mkdir', 'perm'].includes(op) ? 'change' : op === 'git' ? 'git' : ['test', 'build', 'install', 'deploy'].includes(op) ? 'check' : op === 'net' || op === 'web' ? 'net' : op === 'ask' ? 'ask' : op === 'plan' ? 'plan' : op === 'agent' || op === 'skill' ? 'agent' : ['read', 'search', 'find', 'list', 'count', 'cd', 'filter', 'slice', 'transform'].includes(op) ? 'look' : 'run'; };
const stepKind = (s) => (s.op === 'tool' && connectorKind(s.server)) || OP_KIND[s.op] || 'run';
const mainStep = (steps) => steps.reduce((best, s) => { const a = WEIGHT.indexOf(s.op); const b = WEIGHT.indexOf(best.op); return (a < 0 ? 99 : a) < (b < 0 ? 99 : b) ? s : best; }, steps[0] || { op: 'run' });
const CHANGES = { edit: 'changed', write: 'written', delete: 'deleted', move: 'moved', copy: 'copied', mkdir: 'created', perm: 'permissions changed' };

/** What one step says about itself, as blocks for the panel. */
function stepBlocks(s, rel) {
  const B = []; const files = s.files || []; const f0 = files[0] || {};
  const names = files.slice(0, 12).map((f) => [rel(f.path || f.given), f.exists === false ? 'not there' : f.dir ? 'folder' : f.lines != null ? plural(f.lines, 'line') : '']);
  if (s.op === 'read') { if (names.length) B.push({ type: 'list', label: 'File', items: names }); if (f0.preview?.length) B.push({ type: 'code', label: f0.total != null ? `Lines ${f0.from}–${Math.min(f0.to, f0.from + f0.preview.length - 1)} of ${f0.total}` : 'What it read', from: f0.from || 1, lines: f0.preview, more: f0.total != null && f0.to - f0.from + 1 > f0.preview.length ? `… ${f0.to - f0.from + 1 - f0.preview.length} more lines read` : '' }); }
  else if (s.op === 'edit') { if (names.length) B.push({ type: 'list', label: 'File', items: names }); if (s.del?.length) B.push({ type: 'del', label: 'Taken out', lines: s.del }); if (s.add?.length) B.push({ type: 'add', label: 'Put in', lines: s.add }); }
  else if (s.op === 'write') { if (names.length) B.push({ type: 'list', label: 'File', items: names }); if (s.preview?.length) B.push({ type: 'add', label: s.lineCount ? `New content (${plural(s.lineCount, 'line')})` : 'New content', lines: s.preview, more: s.lineCount > s.preview.length ? `… ${s.lineCount - s.preview.length} more lines` : '' }); }
  else if (s.op === 'search') { B.push({ type: 'list', label: 'Looked for', items: [[s.pattern || '', [s.include ? `only ${s.include}` : '', s.total != null ? `in ${plural(s.total, 'file')}` : ''].filter(Boolean).join(', ')]] }); if (s.hits) B.push({ type: 'list', label: s.hitFiles ? `${plural(s.hitFiles, 'file')} matched` : 'No match', items: s.hits.slice(0, 30).map((h) => [h.name, `${h.n > 1 ? `${h.n}× ` : ''}${h.sample || ''}`]) }); }
  else if (s.op === 'find' || s.op === 'list') { const found = s.found || (s.dirs || [])[0]?.sample || (f0.entries || []).map((e) => e.name + (e.dir ? '/' : '')); if (s.pattern) B.push({ type: 'list', label: 'Pattern', items: [s.pattern] }); if (names.length) B.push({ type: 'list', label: 'Where', items: names }); if (found.length) B.push({ type: 'list', label: `Found${s.foundCount != null ? ` (${s.foundCount})` : ''}`, items: found.slice(0, 40) }); }
  else if (s.op === 'count') B.push({ type: 'list', label: `Counted ${s.unit || 'lines'}`, items: files.slice(0, 20).map((f, i) => [rel(f.path || f.given), String(s.counts?.[i] ?? f.count ?? '?')]).concat(s.totalCount != null ? [['total', String(s.totalCount)]] : []) });
  else if (s.op === 'git') { B.push({ type: 'list', label: 'Git', items: [[`git ${s.sub || ''}`, s.branch ? `on ${s.branch}` : '']] }); if (s.message) B.push({ type: 'text', label: 'Message', text: s.message }); if (names.length) B.push({ type: 'list', label: 'Files', items: names }); }
  else if (s.op === 'net') B.push({ type: 'list', label: 'Where', items: [[s.url || s.host || '', s.method || '']].concat(s.remote ? [['runs there', s.remote]] : []) });
  else if (s.op === 'web') B.push({ type: 'text', label: 'Searched the web for', text: s.query || '' });
  else if (s.op === 'plan') B.push({ type: 'list', label: 'The plan', items: (s.todos || []).map((t) => [`${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▸' : '○'} ${t.text}`, '']) });
  else if (s.op === 'ask') for (const q of s.questions || []) { B.push({ type: 'text', label: 'Question', text: q.text }); if (q.options?.length) B.push({ type: 'list', label: 'Choices', items: q.options }); }
  else if (s.op === 'agent') B.push({ type: 'text', label: `Handed to ${s.who || 'a helper'}`, text: s.text || '' });
  else if (s.op === 'tool') { if (s.server) B.push({ type: 'list', label: 'Connector', items: [[String(s.server).replace(/_/g, ' '), String(s.action || '').replace(/_/g, ' ')]] }); if (s.args?.length) B.push({ type: 'list', label: 'Arguments', items: s.args.map(([k, v]) => [k, v]) }); }
  else { if (names.length) B.push({ type: 'list', label: s.op === 'delete' ? 'Deleted' : 'Files', items: names }); if (s.to) B.push({ type: 'list', label: 'To', items: [rel(s.to.path || s.to.given)] }); if (s.raw && !['delete', 'move', 'copy', 'mkdir'].includes(s.op)) B.push({ type: 'cmd', label: 'Ran', lines: [clip(s.raw, 1200)] }); }
  if (s.pass !== undefined) B.push({ type: 'list', label: 'Tests', items: [[`${s.pass} passed`, s.fail ? `${s.fail} failed` : '']] });
  for (const w of s.writes || []) B.push({ type: 'list', label: 'Output saved to', items: [rel(w.path || w.given)] });
  if (s.tail?.length) B.push({ type: 'out', label: s.outLines > s.tail.length ? `Output (last ${s.tail.length} of ${s.outLines} lines)` : 'Output', lines: s.tail });
  return B;
}

/**
 * Recorded events (as agentpeek emits them, any order) → { root, stats, log, title, sub }.
 * turn: 'all' (the whole session), 'last' (the latest request only) or a request's number from 0.
 * agentName: how to write the agent's name.  budget: how many nodes the first look may show.
 */
export function sessionTree(events, { turn = 'all', agentName = (a) => (a ? a.charAt(0).toUpperCase() + a.slice(1) : 'Agent'), budget = 60 } = {}) {
  const evs = (events || []).filter((e) => e && e.type).slice().sort((a, b) => a.ts - b.ts);
  const cwd = evs.find((e) => e.cwd)?.cwd || ''; const agent = evs.find((e) => e.agent)?.agent || '';
  const rel = (p) => (cwd && String(p).startsWith(`${cwd}/`) ? String(p).slice(cwd.length + 1) : String(p ?? ''));
  // 1. requests, each with what happened in it, in order
  const tools = new Map(); let turns = []; let cur = null;
  const open = (prompt, at) => { cur = { prompt, at, items: [], end: at }; turns.push(cur); };
  for (const e of evs) {
    if (e.type === 'prompt') { open(e.text, e.ts); continue; }
    if (e.type === 'session') continue;
    if (!cur) open(null, e.ts);
    cur.end = Math.max(cur.end, e.ts);
    if (e.type === 'tool') { if (tools.get(e.id)?.at === e.ts) continue; /* two watchers wrote the same call down */ const a = { type: 'action', id: e.id, at: e.ts, tool: e.tool, title: String(e.title ?? '').replace(/^claude_ai_/, ''), command: e.command, steps: (e.steps || []).map((s) => ({ ...s })), done: false, ok: null, ms: null }; tools.set(e.id, a); cur.items.push(a); }
    else if (e.type === 'result') { const a = tools.get(e.id); if (a) { a.done = true; a.ok = e.ok !== false; a.ms = e.ts - a.at > 0 ? e.ts - a.at : e.ms ?? null; a.interrupted = !!e.interrupted; (e.steps || []).forEach((p, i) => a.steps[i] && Object.assign(a.steps[i], p)); } }
    else if ((e.type === 'say' && e.text) || (e.type === 'think' && (e.text || e.ms >= 3000))) { const w = { type: e.type, at: e.ts, text: e.text || '', ms: e.type === 'think' ? e.ms : undefined }; const prev = cur.items.at(-1); if (!(prev && prev.type === w.type && prev.text === w.text && prev.ms === w.ms)) cur.items.push(w); } // a log read twice says a thing twice: once is what happened
  }
  const whole = turns.length;
  if (turn === 'last') turns = turns.slice(-1); else if (typeof turn === 'number') turns = turns.slice(turn, turn + 1);
  // 2. nodes
  let seq = 0; const id = () => `n${++seq}`; const log = [];
  const tally = { actions: 0, failed: 0, open: 0, toolMs: 0, changed: new Set(), read: new Set(), pass: null, fail: null };
  const stateOf = (a) => (!a.done ? 'open' : a.ok ? 'ok' : 'failed');
  const actionNode = (a) => {
    const main = mainStep(a.steps); const status = stateOf(a); const multi = a.steps.length > 1;
    tally.actions++; if (status === 'failed') tally.failed++; if (status === 'open') tally.open++; tally.toolMs += a.ms || 0;
    for (const s of a.steps) { for (const f of s.files || []) { if (!f.path) continue; if (CHANGES[s.op]) tally.changed.add(f.path); else if (s.op === 'read' || s.op === 'search' || s.op === 'count') tally.read.add(f.path); } if (s.to?.path) tally.changed.add(s.to.path); if (s.pass !== undefined) { tally.pass = s.pass; tally.fail = s.fail || 0; } }
    const rows = [['Started', clock(a.at)], ['Took', a.ms ? fmtDur(a.ms) : ''], ['Result', status === 'ok' ? 'finished' : status === 'failed' ? (a.interrupted ? 'interrupted' : 'failed') : 'no result recorded'], ['Tool', a.tool]];
    const steps = a.steps.map((s) => ({ ...s, done: true }));
    const node = { id: id(), kind: stepKind(main), label: a.title || a.tool || 'action', status: status === 'ok' ? undefined : status, ms: a.ms || undefined, badge: multi ? `${a.steps.length} steps` : undefined, data: { tool: a.tool, agent, at: a.at, command: a.command, steps },
      detail: { rows, blocks: [...(a.command ? [{ type: 'cmd', label: 'The line it ran', lines: [clip(a.command, 4000)] }] : []), ...a.steps.flatMap((s) => [...(multi ? [{ type: 'list', label: '', items: [[`▸ ${s.label || s.op}`, '']] }] : []), ...stepBlocks(s, rel)])] } };
    if (multi) node.children = a.steps.map((s, i) => ({ id: id(), kind: stepKind(s), label: s.label || s.op, status: s.failed ? 'failed' : undefined, data: { tool: a.tool, agent, at: a.at, command: a.command, steps, i }, detail: { kind: `Step ${i + 1} of ${a.steps.length}`, rows: [['Part of', a.title || a.tool], ['Started', clock(a.at)]], blocks: stepBlocks(s, rel) } }));
    log.push({ id: node.id, time: clock(a.at), text: oneLine(a.title || a.tool), command: a.command && oneLine(a.command) !== oneLine(a.title) ? clip(oneLine(a.command), 300) : '', state: status === 'ok' ? 'ok' : status === 'failed' ? 'failed' : 'no result', took: a.ms ? fmtDur(a.ms) : '' });
    return node;
  };
  const wordNode = (it) => (it.type === 'think'
    ? { id: id(), kind: 'think', label: it.text ? clip(oneLine(it.text), 60) : `Thought for ${fmtDur(it.ms)}`, ms: it.ms || undefined, detail: { rows: [['At', clock(it.at)], ['For', it.ms ? fmtDur(it.ms) : '']], blocks: it.text ? [{ type: 'text', text: clip(it.text, 8000) }] : [{ type: 'text', text: 'This agent records how long it thought, not what it thought.' }] } }
    : { id: id(), kind: 'say', label: clip(oneLine(it.text), 60), detail: { kind: it.answer ? 'Answer' : 'Message', rows: [['At', clock(it.at)]], blocks: [{ type: 'text', text: clip(it.text, 8000) }] } });
  const turnNode = (t, n) => {
    const before = { ...tally, changed: new Set(tally.changed) };
    const lastSay = t.items.findLast?.((x) => x.type === 'say') ?? [...t.items].reverse().find((x) => x.type === 'say');
    const tail = lastSay && t.items.indexOf(lastSay) > t.items.findLastIndex((x) => x.type === 'action') ? lastSay : null; if (tail) tail.answer = true;
    // runs of the same kind of work become one phase; words said on the way stay with the work they led to
    const kids = []; let ph = null; let waiting = [];
    const close = () => { if (!ph) return; const acts = ph.children.filter((c) => c.data); const [name, kind] = PHASE[ph.cat]; const files = !['look', 'change'].includes(ph.cat) ? [] : [...new Set(acts.flatMap((c) => c.data.steps.flatMap((s) => (s.files || []).filter((f) => !f.dir && f.path).map((f) => base(f.path)))))]; const bad = acts.filter((c) => c.status === 'failed').length; const ms = acts.reduce((x, c) => x + (c.ms || 0), 0);
      if (ph.children.length === 1) kids.push(ph.children[0]);
      else kids.push({ id: id(), kind, label: files.length ? `${name} · ${files.slice(0, 2).join(', ')}${files.length > 2 ? ` +${files.length - 2}` : ''}` : name, badge: `${acts.length}×`, ms: ms || undefined, alert: bad || undefined, children: ph.children, detail: { kind: 'Phase', title: name, rows: [['From', clock(ph.at)], ['Actions', String(acts.length)], ['Time in tools', ms ? fmtDur(ms) : ''], ['Failed', bad ? String(bad) : '']], blocks: [{ type: 'list', label: 'What it did', items: acts.map((c) => [oneLine(c.label), [c.ms ? fmtDur(c.ms) : '', c.status === 'failed' ? 'failed' : ''].filter(Boolean).join(' · '), c.id]) }, ...(files.length ? [{ type: 'list', label: 'Files', items: files.slice(0, 40) }] : [])] } });
      ph = null; };
    for (const it of t.items) {
      if (it === tail) continue;
      if (it.type !== 'action') { waiting.push(wordNode(it)); continue; }
      const cat = phaseOf(mainStep(it.steps));
      if (!ph || ph.cat !== cat) { close(); ph = { cat, at: it.at, children: [] }; }
      ph.children.push(...waiting, actionNode(it)); waiting = [];
    }
    close(); kids.push(...waiting); if (tail) kids.push(wordNode(tail));
    const acts = tally.actions - before.actions; const bad = tally.failed - before.failed; const changed = [...tally.changed].filter((p) => !before.changed.has(p));
    const wall = t.end - t.at;
    if (t.prompt != null || t.items.length) log.splice(log.length - acts, 0, { head: true, time: clock(t.at), text: t.prompt != null ? `Request ${n + 1}: ${clip(oneLine(t.prompt), 200)}` : 'Before the first recorded request' });
    return { id: id(), kind: 'you', label: t.prompt != null ? oneLine(t.prompt) : 'Before the first recorded request', sub: [clock(t.at), wall > 0 ? fmtDur(wall) : '', plural(acts, 'action'), changed.length ? `${plural(changed.length, 'file')} changed` : ''].filter(Boolean).join(' · '), alert: bad || undefined, children: kids,
      detail: { kind: `Request ${n + 1}`, title: t.prompt != null ? clip(oneLine(t.prompt), 140) : 'Before the first recorded request', rows: [['Asked at', clock(t.at)], ['Took', wall > 0 ? fmtDur(wall) : ''], ['Actions', String(acts)], ['Failed', bad ? String(bad) : '']], blocks: [...(t.prompt ? [{ type: 'text', label: 'What was asked', text: clip(t.prompt, 8000) }] : []), ...(changed.length ? [{ type: 'list', label: 'Files changed', items: changed.slice(0, 60).map(rel) }] : []), ...(tail ? [{ type: 'text', label: 'The answer', text: clip(tail.text, 8000) }] : [])] } };
  };
  const first = turns[0]?.at ?? evs[0]?.ts ?? 0; const last = turns.at(-1)?.end ?? first;
  const offset = turn === 'last' ? whole - turns.length : typeof turn === 'number' ? turn : 0;
  const turnNodes = turns.map((t, i) => turnNode(t, offset + i));
  const who = agentName(agent); const where = base(cwd);
  const title = `${who}${where ? ` · ${where}` : ''}`;
  const sub = [first ? new Date(first).toLocaleString('en', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '', fmtDur(last - first), cwd].filter(Boolean).join(' · ');
  const stats = [
    { label: 'from start to end', value: fmtDur(last - first) || '0 s' }, { label: 'spent inside tools', value: fmtDur(tally.toolMs) || '0 s' },
    { label: turns.length === 1 ? 'request' : 'requests', value: String(turns.filter((t) => t.prompt != null).length) }, { label: 'actions', value: String(tally.actions) },
    { label: 'failed', value: String(tally.failed), tone: tally.failed ? 'bad' : undefined }, ...(tally.open ? [{ label: 'without a result', value: String(tally.open) }] : []),
    { label: 'files changed', value: String(tally.changed.size), tone: tally.changed.size ? 'good' : undefined }, { label: 'files read', value: String(tally.read.size) },
    ...(tally.pass != null ? [{ label: 'tests, last run', value: `${tally.pass} ✓${tally.fail ? `  ${tally.fail} ✕` : ''}`, tone: tally.fail ? 'bad' : 'good' }] : []),
  ];
  const single = turn !== 'all' && turnNodes.length === 1;
  const root = single ? turnNodes[0] : { id: id(), kind: 'root', label: title, sub: [fmtDur(last - first), plural(turns.filter((t) => t.prompt != null).length, 'request'), plural(tally.actions, 'action')].filter(Boolean).join(' · '), alert: tally.failed || undefined, children: turnNodes,
    detail: { kind: 'Session', title, rows: [['Agent', who], ['Folder', cwd], ['From', first ? new Date(first).toLocaleString('en') : ''], ['To', last ? new Date(last).toLocaleString('en') : ''], ['Model', evs.find((e) => e.model)?.model || '']], blocks: [{ type: 'list', label: 'Requests', items: turnNodes.map((t) => [clip(oneLine(t.label), 110), t.sub, t.id]) }, ...(tally.changed.size ? [{ type: 'list', label: 'Files changed', items: [...tally.changed].sort().slice(0, 80).map(rel) }] : [])] } };
  autoCollapse(root, budget);
  return { format: 'agentpeek-tree-1', title, sub, stats, root, log };
}
