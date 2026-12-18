// Reading what is on an agent's terminal: the screen as text, and the menu it shows (a model
// picker, a list of choices), so the window can offer the agent's own options instead of asking
// the person to type a name. Nothing here knows any agent's model list: it is read off the screen.

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{1f300}-\u{1faff}]/u;

/**
 * A small terminal screen: fed the bytes a program writes, it holds what a person would see.
 * Enough of the VT/xterm language for full-screen agent CLIs (cursor moves, erasing, scrolling,
 * the alternate screen); colours are dropped. Used for a terminal agentpeek owns (`run --input`);
 * a tmux pane is read with tmux itself.
 */
export function createScreen(cols = 80, rows = 24) {
  const blank = () => Array.from({ length: rows }, () => []);
  let grid = blank(); let other = null; let x = 0; let y = 0; let saved = [0, 0]; let pending = '';
  const clampY = () => { y = Math.max(0, Math.min(rows - 1, y)); }; const clampX = () => { x = Math.max(0, Math.min(cols - 1, x)); };
  const scroll = (n = 1) => { for (let i = 0; i < n; i++) { grid.shift(); grid.push([]); } };
  const down = () => { if (y >= rows - 1) scroll(); else y++; };
  const put = (ch) => {
    const w = WIDE.test(ch) ? 2 : 1;
    if (x + w > cols) { x = 0; down(); }
    const row = grid[y]; while (row.length < x) row.push(' ');
    row[x] = ch; if (w === 2) row[x + 1] = '';
    x += w;
  };
  const csi = (params, final) => {
    // "?", "<", "=", ">" open private sequences (modes, keyboard protocols, queries): only the screen switch matters here.
    const priv = params.startsWith('?'); if (/^[<=>]|[ -\/]/.test(params) || (priv && final !== 'h' && final !== 'l')) return;
    const p = params.replace(/^\?/, '').split(';').map((v) => (v === '' ? null : Number(v)));
    const n = p[0] || 1; const row = grid[y];
    switch (final) {
      case 'A': y -= n; clampY(); break;
      case 'B': case 'e': y += n; clampY(); break;
      case 'C': case 'a': x += n; clampX(); break;
      case 'D': x -= n; clampX(); break;
      case 'E': y += n; x = 0; clampY(); break;
      case 'F': y -= n; x = 0; clampY(); break;
      case 'G': case '`': x = n - 1; clampX(); break;
      case 'd': y = n - 1; clampY(); break;
      case 'H': case 'f': y = (p[0] || 1) - 1; x = (p[1] || 1) - 1; clampY(); clampX(); break;
      case 'J': {
        const m = p[0] || 0;
        if (m === 0) { row.length = Math.min(row.length, x); for (let i = y + 1; i < rows; i++) grid[i] = []; }
        else if (m === 1) { for (let i = 0; i < y; i++) grid[i] = []; for (let i = 0; i <= x && i < row.length; i++) row[i] = ' '; }
        else if (m === 2) grid = blank();
        break;
      }
      case 'K': {
        const m = p[0] || 0;
        if (m === 0) row.length = Math.min(row.length, x);
        else if (m === 1) { for (let i = 0; i <= x && i < row.length; i++) row[i] = ' '; }
        else grid[y] = [];
        break;
      }
      case 'L': for (let i = 0; i < n; i++) { grid.splice(y, 0, []); grid.length = rows; } break;
      case 'M': for (let i = 0; i < n; i++) { grid.splice(y, 1); grid.push([]); } break;
      case 'P': row.splice(x, n); break;
      case '@': while (row.length < x) row.push(' '); row.splice(x, 0, ...Array(n).fill(' ')); row.length = Math.min(row.length, cols); break;
      case 'X': for (let i = x; i < x + n && i < row.length; i++) row[i] = ' '; break;
      case 'S': scroll(n); break;
      case 'T': for (let i = 0; i < n; i++) { grid.pop(); grid.unshift([]); } break;
      case 's': saved = [x, y]; break;
      case 'u': [x, y] = saved; break;
      case 'h': case 'l':
        if (priv && p.some((v) => v === 1049 || v === 1047 || v === 47)) {
          if (final === 'h' && !other) { other = { grid, x, y }; grid = blank(); x = 0; y = 0; } else if (final === 'l' && other) { ({ grid, x, y } = other); other = null; }
        }
        break;
      default: // colours (m), modes, reports: nothing to draw
    }
  };
  return {
    get cols() { return cols; }, get rows() { return rows; },
    resize(c, r) {
      if (!(c > 0 && r > 0) || (c === cols && r === rows)) return;
      cols = c; rows = r;
      for (const g of [grid, other?.grid]) if (g) { while (g.length > rows) g.shift(); while (g.length < rows) g.push([]); }
      clampX(); clampY();
    },
    write(data) {
      const s = pending + String(data); pending = ''; let i = 0;
      const chars = Array.from(s); const N = chars.length;
      const rest = () => { pending = chars.slice(i).join(''); };
      while (i < N) {
        const ch = chars[i];
        if (ch === '\x1b') {
          const nx = chars[i + 1];
          if (nx === undefined) return rest();
          if (nx === '[') {
            let j = i + 2; while (j < N && !/[@-~]/.test(chars[j])) j++;
            if (j >= N) return rest();
            csi(chars.slice(i + 2, j).join(''), chars[j]); i = j + 1; continue;
          }
          if (nx === ']' || nx === 'P' || nx === '_' || nx === '^') { // a title, a link, a private message: until BEL or ESC \
            let j = i + 2; while (j < N && chars[j] !== '\x07' && !(chars[j] === '\x1b' && chars[j + 1] === '\\')) j++;
            if (j >= N) return rest();
            i = j + (chars[j] === '\x07' ? 1 : 2); continue;
          }
          if ('()*+#%'.includes(nx)) { if (chars[i + 2] === undefined) return rest(); i += 3; continue; }
          if (nx === '7') saved = [x, y]; else if (nx === '8') [x, y] = saved;
          else if (nx === 'M') { if (y === 0) { grid.pop(); grid.unshift([]); } else y--; } else if (nx === 'D') down(); else if (nx === 'E') { x = 0; down(); } else if (nx === 'c') { grid = blank(); x = 0; y = 0; }
          i += 2; continue;
        }
        if (ch === '\r') x = 0;
        else if (ch === '\n' || ch === '\x0b' || ch === '\x0c') down();
        else if (ch === '\b') { if (x > 0) x--; } else if (ch === '\t') { x = Math.min(cols - 1, (Math.floor(x / 8) + 1) * 8); } else if (ch >= ' ' && ch !== '\x7f') put(ch);
        i++;
      }
    },
    text() { return grid.map((r) => Array.from(r, (c) => c ?? ' ').join('').replace(/\s+$/, '')).join('\n'); },
  };
}

const ROW = /^\s*(?:([❯›>●◉])\s+)?(?:(\d{1,3})[.)]|([▸▾▶▼]))\s+(\S.*?)\s*$/u;
const RULE = /^\s*[─━═╌╍\-_]{5,}\s*$/u;
const KEYNAMES = { enter: 'enter', return: 'enter', esc: 'esc', escape: 'esc', tab: 'tab', space: 'space' };
const unbox = (l) => l.replace(/^(\s*)[│┃║|](?=\s|$)/u, '$1 ').replace(/\s[│┃║|]\s*$/u, '').replace(/\s+$/, '');

/** Pure: one hint ("Enter to save", "esc back", "s to use this session only") → what the window can offer for it. */
function hintOf(part) {
  const t = part.trim(); if (!t || /^[↑↓]\/?[↑↓]?\s/u.test(t)) return null; // moving up and down is done by clicking a row
  const adj = /^(.*?)\s*←\/→\s+(?:to\s+)?(.+)$/u.exec(t);
  if (adj) return { kind: 'adjust', label: adj[1].trim() || adj[2].trim(), hint: adj[2].trim() };
  const m = /^(\S+)\s+to\s+(.+)$/i.exec(t) || /^(enter|return|esc|escape|tab|space|[a-z0-9])\s+(.+)$/i.exec(t);
  if (!m) return null;
  const k = m[1].toLowerCase();
  if (KEYNAMES[k]) return { kind: 'action', label: m[2].trim(), key: m[1], keys: [KEYNAMES[k]] };
  if (/^[a-z0-9]$/.test(k)) return { kind: 'action', label: m[2].trim(), key: m[1], text: m[1] };
  return null;
}

/**
 * Pure: the menu a terminal screen shows, if it shows one: a run of numbered rows with a cursor on
 * one of them (the last such run on the screen), the lines above it as its title, and the key
 * hints below it as the actions the program itself offers.
 * `above` / `below`: "↑ 2 more" / "↓ 3 more" where the terminal is too small to show the whole list.
 * @returns null | { title, sub, above, below, rows: [{ n, label, desc, cursor, current, fold }], cursor, adjust: [{ label, hint }], actions: [{ label, key, keys | text }], notes: [string] }
 */
export function parseMenu(screen) {
  const lines = String(screen ?? '').split('\n').map(unbox);
  const blocks = []; let cur = null;
  const MORE = /^\s*([↑↓])\s*(\d+\s+more\b.*)$/u;
  lines.forEach((l, i) => {
    const m = ROW.exec(l);
    if (!m) {
      // Inside a list: a long description carried onto the next line, or "↓ 3 more" where the list is cut.
      if (cur && MORE.test(l)) { cur.below = l.trim(); cur.to = i; cur = null; } else if (cur && /^\s{8,}\S/.test(l)) { const r = cur.rows.at(-1); r.desc = `${r.desc} ${l.trim()}`.trim(); cur.to = i; } else cur = null;
      return;
    }
    if (!cur) { cur = { from: i, to: i, rows: [], above: '', below: '' }; blocks.push(cur); if (i > 0 && /^\s*↑/u.test(lines[i - 1]) && MORE.test(lines[i - 1])) { cur.above = lines[i - 1].trim(); cur.from = i - 1; } }
    cur.to = i;
    const [label, ...more] = m[4].split(/\s{2,}/);
    cur.rows.push({ n: m[2] ? Number(m[2]) : null, label: label.replace(/\s*[✔✓]\s*$/u, '').trim(), desc: more.join(' ').trim(), cursor: !!m[1], current: /[✔✓]|\(current\)/iu.test(label), fold: m[3] || null });
  });
  const b = blocks.filter((x) => x.rows.length >= 2 && x.rows.some((r) => r.n != null) && x.rows.filter((r) => r.cursor).length === 1).pop();
  if (!b) return null;
  const head = [];
  for (let i = b.from - 1, gap = 0; i >= 0 && head.length < 6; i--) {
    const l = lines[i].trim();
    if (!l) { if (head.length || ++gap > 2) break; continue; }
    if (RULE.test(l) || /^[❯›>]\s/u.test(l)) break;
    head.unshift(l);
  }
  const adjust = []; const actions = []; const notes = [];
  for (let i = b.to + 1, gap = 0, seen = 0; i < lines.length && seen < 5; i++) {
    const l = lines[i].trim();
    if (!l) { if (++gap > 1 && seen) break; if (gap > 2) break; continue; }
    if (RULE.test(l)) break;
    gap = 0; seen++;
    let any = false;
    for (const part of l.split(/\s+·\s+/u)) { const h = hintOf(part); if (h) { any = true; (h.kind === 'adjust' ? adjust : actions).push(h); } else if (/^[↑↓]/u.test(part.trim())) any = true; }
    if (!any) notes.push(l);
  }
  return { title: head[0] || '', sub: head.slice(1).join(' '), above: b.above, below: b.below, rows: b.rows, cursor: b.rows.findIndex((r) => r.cursor), adjust: adjust.map(({ label, hint }) => ({ label, hint })), actions: actions.map(({ kind, ...a }) => a), notes };
}

/** Pure: the arrow keys that move the menu's cursor to row `index`. */
export function menuMoves(menu, index) {
  const d = index - (menu?.cursor ?? 0);
  return Array(Math.min(60, Math.abs(d))).fill(d < 0 ? 'up' : 'down');
}

/**
 * Pure: a screen that is not a list but still waits for a key: a usage report, a settings page,
 * a viewer. Known by the key hints on one of its last lines, one of them the key that leaves it
 * ("Esc to close"). A line that only says how to interrupt work ("esc to interrupt") is not one.
 * @returns null | { adjust: [{ label, hint }], actions: [{ label, key, keys | text }], hint: string }
 */
export function parsePanel(screen) {
  const lines = String(screen ?? '').split('\n').map(unbox).map((l) => l.trim()).filter(Boolean).slice(-4).reverse();
  for (const l of lines) {
    const hints = l.split(/\s+·\s+/u).map(hintOf).filter(Boolean);
    const leave = hints.find((h) => h.kind === 'action' && h.keys?.[0] === 'esc' && /\b(close|cancel|back|dismiss|exit|quit|leave|return|done)\b/i.test(h.label));
    if (!leave) continue;
    return { adjust: hints.filter((h) => h.kind === 'adjust').map(({ label, hint }) => ({ label, hint })), actions: hints.filter((h) => h.kind === 'action').map(({ kind, ...a }) => a), hint: l };
  }
  return null;
}
