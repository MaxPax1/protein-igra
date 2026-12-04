// Small QR code maker: byte mode, error correction level L, versions 1 to 5 (up to 106 characters).
const SPEC = [null, [19, 7], [34, 10], [55, 15], [80, 20], [108, 26]];   // per version: data bytes, correction bytes
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
function correction(data, n) {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], EXP[i]); }
    gen = next;
  }
  const rem = new Array(n).fill(0);
  for (const d of data) { const f = d ^ rem.shift(); rem.push(0); for (let j = 0; j < n; j++) rem[j] ^= mul(gen[j + 1], f); }
  return rem;
}
const MASKS = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];

function penalty(m) {
  const n = m.length; let p = 0, dark = 0;
  const line = (get) => {
    for (let a = 0; a < n; a++) {
      let run = 1, hist = 0;
      for (let b = 0; b < n; b++) {
        const v = get(a, b);
        if (b && v === get(a, b - 1)) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1;
        hist = ((hist << 1) | (v ? 1 : 0)) & 0x7ff;
        if (b >= 10 && (hist === 0x5d || hist === 0x5d0)) p += 40;   // looks like a finder pattern
      }
    }
  };
  line((a, b) => m[a][b]); line((a, b) => m[b][a]);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (m[r][c]) dark++;
    if (r < n - 1 && c < n - 1 && m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) p += 3;
  }
  return p + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
}

// Returns the code as rows of true (dark) and false (light)
export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  let ver = 1;
  while (ver <= 5 && bytes.length > SPEC[ver][0] - 2) ver++;
  if (ver > 5) throw new Error('Text too long for this QR maker');
  const [nData, nEc] = SPEC[ver], size = 17 + 4 * ver;
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  put(4, 4); put(bytes.length, 8); bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, nData * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let k = 0; bits.length < nData * 8; k++) put(k % 2 ? 0x11 : 0xec, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const all = [...data, ...correction(data, nEc)], stream = [];
  all.forEach((b) => { for (let i = 7; i >= 0; i--) stream.push((b >> i) & 1); });

  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, v) => { if (r >= 0 && r < size && c >= 0 && c < size) { m[r][c] = v; fixed[r][c] = true; } };
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      set(r0 + r, c0 + c, ring <= 1 || ring === 3);
    }
  }
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  if (ver >= 2) for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(size - 7 + r, size - 7 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
  for (let i = 0; i < 9; i++) { if (!fixed[8][i]) set(8, i, false); if (!fixed[i][8]) set(i, 8, false); }
  for (let i = 0; i < 8; i++) { set(8, size - 1 - i, false); set(size - 1 - i, 8, false); }
  set(size - 8, 8, true);

  let k = 0, up = true;
  for (let c = size - 1; c > 0; c -= 2) {
    if (c === 6) c--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const cc of [c, c - 1]) if (!fixed[r][cc]) m[r][cc] = !!stream[k++];
    }
    up = !up;
  }

  let best = null, bestP = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const t = m.map((row) => row.slice());
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fixed[r][c] && MASKS[mask](r, c)) t[r][c] = !t[r][c];
    const d = (1 << 3) | mask; let rem = d << 10;
    for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
    const fmt = ((d << 10) | rem) ^ 0x5412, bit = (i) => ((fmt >> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) t[i][8] = bit(i);
    t[7][8] = bit(6); t[8][8] = bit(7); t[8][7] = bit(8);
    for (let i = 9; i < 15; i++) t[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) t[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) t[size - 15 + i][8] = bit(i);
    t[size - 8][8] = true;
    const p = penalty(t);
    if (p < bestP) { bestP = p; best = t; }
  }
  return best;
}

// The code as an SVG picture (dark on white, with the quiet border scanners need)
export function qrSvg(text, margin = 3) {
  const m = qrMatrix(text), n = m.length + margin * 2;
  let d = '';
  m.forEach((row, r) => row.forEach((v, c) => { if (v) d += `M${c + margin} ${r + margin}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#0b141b"/></svg>`;
}
