// Pure zero-dependency QR Code generator (ISO/IEC 18004, Byte mode, ECC Level L, Versions 1–5).
// Supports UTF-8 strings up to 106 bytes (plenty for LAN/phone URLs) and renders compact
// half-block Unicode for dark terminals.

const VERSIONS = [
  null,
  { size: 21, data: 19, ec: 7, align: [] },
  { size: 25, data: 34, ec: 10, align: [6, 18] },
  { size: 29, data: 55, ec: 15, align: [6, 22] },
  { size: 33, data: 80, ec: 20, align: [6, 26] },
  { size: 37, data: 108, ec: 26, align: [6, 30] },
];

// GF(256) with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const b of data) {
    const lead = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (lead) {
      for (let i = 0; i < ecCount; i++) rem[i] ^= gfMul(gen[i + 1], lead);
    }
  }
  return rem;
}

function formatBits(mask) {
  // ECC Level L = 01
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

const MASK_FN = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(grid) {
  const n = grid.length;
  let score = 0;
  // Rule 1: adjacent same-color runs >= 5
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; }
      else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; }
      else run = 1;
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (grid[r][c]) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** Encode text into a 2D boolean matrix (true = dark module, false = light). */
export function encodeQR(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  let ver = 0;
  for (let v = 1; v < VERSIONS.length; v++) {
    // 4-bit mode + 8-bit length + 8*len <= data*8
    if (bytes.length <= VERSIONS[v].data - 2) { ver = v; break; }
  }
  if (!ver) throw new Error(`QR payload too long (${bytes.length} bytes, max 106)`);
  const spec = VERSIONS[ver];
  const n = spec.size;

  // Build data bit stream: mode (0100), count (8 bits), payload bytes, terminator, pad bytes
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const capBits = spec.data * 8;
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = new Uint8Array(spec.data);
  let di = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data[di++] = b;
  }
  const PAD = [0xec, 0x11];
  for (let p = 0; di < spec.data; p++) data[di++] = PAD[p % 2];

  const ec = rsRemainder(data, spec.ec);
  const codewords = new Uint8Array(spec.data + spec.ec);
  codewords.set(data, 0);
  codewords.set(ec, spec.data);

  // Place function patterns on a template grid
  const fn = Array.from({ length: n }, () => new Uint8Array(n)); // 1 = reserved function module
  const base = Array.from({ length: n }, () => new Uint8Array(n));
  const setFn = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    fn[r][c] = 1;
    base[r][c] = dark ? 1 : 0;
  };
  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const border = dr === -1 || dr === 7 || dc === -1 || dc === 7;
        const outer = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(r, c, !border && (outer || inner));
      }
    }
  };
  finder(0, 0);
  finder(0, n - 7);
  finder(n - 7, 0);

  // Alignment patterns
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === n - 7) || (ar === n - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    if (!fn[6][i]) setFn(6, i, i % 2 === 0);
    if (!fn[i][6]) setFn(i, 6, i % 2 === 0);
  }
  // Dark module + reserve format info areas
  setFn(4 * ver + 9, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!fn[8][i]) fn[8][i] = 1;
    if (!fn[i][8]) fn[i][8] = 1;
  }
  for (let i = n - 8; i < n; i++) { fn[8][i] = 1; fn[i][8] = 1; }

  // Place data+EC bits in zigzag order
  const raw = base.map((row) => Uint8Array.from(row));
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (fn[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        raw[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Try all 8 masks and pick the lowest-penalty grid
  let best = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = raw.map((row, r) => row.map((v, c) => (fn[r][c] ? v : v ^ (MASK_FN[m](r, c) ? 1 : 0))));
    const fmt = formatBits(m);
    const bit = (i) => (fmt >>> i) & 1;
    // Around top-left finder
    for (let i = 0; i <= 5; i++) g[8][i] = bit(14 - i);
    g[8][7] = bit(8);
    g[8][8] = bit(7);
    g[7][8] = bit(6);
    for (let i = 0; i <= 5; i++) g[5 - i][8] = bit(5 - i);
    // Top-right & bottom-left
    for (let i = 0; i < 8; i++) g[8][n - 1 - i] = bit(i);
    for (let i = 0; i < 7; i++) g[n - 7 + i][8] = bit(14 - i);

    const sc = penalty(g);
    if (sc < bestScore) { bestScore = sc; best = g; }
  }
  return best.map((row) => Array.from(row, (v) => v === 1));
}

/**
 * Render a QR matrix using compact Unicode half-blocks (2 rows per terminal line).
 * Assumes a dark terminal background by default (light quiet zone = █, dark module = space).
 */
export function renderTerminalQR(text, { border = 2, indent = '  ', invert = false } = {}) {
  const m = encodeQR(text);
  const n = m.length;
  const total = n + border * 2;
  const isDark = (r, c) => {
    const rr = r - border, cc = c - border;
    const mod = rr >= 0 && cc >= 0 && rr < n && cc < n ? m[rr][cc] : false;
    return invert ? !mod : mod;
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = indent;
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : false;
      // On dark terminal: light pixel = foreground (█/▀/▄), dark pixel = background (space)
      if (!top && !bot) line += '█';
      else if (!top && bot) line += '▀';
      else if (top && !bot) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
