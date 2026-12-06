// 通用数学 / 噪声 / 几何工具。无任何外部依赖。

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const DEG = Math.PI / 180;
export const toDeg = (r) => r / DEG;
export const toRad = (d) => d * DEG;

// 可复现的伪随机数（mulberry32）
export function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ───────────── 3D 值噪声（整数格点哈希 + 五次插值），输出 [-1, 1] ─────────────
function hash3i(x, y, z, seed) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683) ^ Math.imul(seed + 1, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function noise3(x, y, z, seed = 0) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
  const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
  const w = zf * zf * zf * (zf * (zf * 6 - 15) + 10);
  const a = lerp(hash3i(xi, yi, zi, seed), hash3i(xi + 1, yi, zi, seed), u);
  const b = lerp(hash3i(xi, yi + 1, zi, seed), hash3i(xi + 1, yi + 1, zi, seed), u);
  const c = lerp(hash3i(xi, yi, zi + 1, seed), hash3i(xi + 1, yi, zi + 1, seed), u);
  const d = lerp(hash3i(xi, yi + 1, zi + 1, seed), hash3i(xi + 1, yi + 1, zi + 1, seed), u);
  return 2 * lerp(lerp(a, b, v), lerp(c, d, v), w) - 1;
}

export function fbm3(x, y, z, octaves = 5, seed = 0, lacunarity = 2.03, gain = 0.5) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * noise3(x * freq, y * freq, z * freq, seed + i * 17);
    norm += amp; amp *= gain; freq *= lacunarity;
  }
  return sum / norm;
}

// ───────────── 可平铺的 2D 值噪声（用于程序化贴图），输出 [-1, 1] ─────────────
function hash2i(x, y, seed) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed + 1, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function tileNoise2(x, y, period, seed = 0) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const x0 = ((xi % period) + period) % period, x1 = (x0 + 1) % period;
  const y0 = ((yi % period) + period) % period, y1 = (y0 + 1) % period;
  const a = lerp(hash2i(x0, y0, seed), hash2i(x1, y0, seed), u);
  const b = lerp(hash2i(x0, y1, seed), hash2i(x1, y1, seed), u);
  return 2 * lerp(a, b, v) - 1;
}

// u, v ∈ [0,1)，basePeriod 为最低频的格点数（整数），各倍频程周期同步加倍 → 严格可平铺
export function tileFbm2(u, v, basePeriod, octaves, seed = 0, gain = 0.5) {
  let amp = 1, sum = 0, norm = 0, p = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += amp * tileNoise2(u * p, v * p, p, seed + i * 31);
    norm += amp; amp *= gain; p *= 2;
  }
  return sum / norm;
}

// ───────────── 细分二十面体：返回单位球上的方向采样与三角形索引 ─────────────
export function icosphere(level) {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts = [-1, t, 0, 1, t, 0, -1, -t, 0, 1, -t, 0, 0, -1, t, 0, 1, t, 0, -1, -t, 0, 1, -t, t, 0, -1, t, 0, 1, -t, 0, -1, -t, 0, 1];
  let faces = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  const normalize = (i) => {
    const l = Math.hypot(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]);
    verts[i * 3] /= l; verts[i * 3 + 1] /= l; verts[i * 3 + 2] /= l;
  };
  for (let i = 0; i < 12; i++) normalize(i);
  for (let lv = 0; lv < level; lv++) {
    const cache = new Map();
    const nf = [];
    const mid = (a, b) => {
      const key = a < b ? a * 4194304 + b : b * 4194304 + a;
      let m = cache.get(key);
      if (m === undefined) {
        m = verts.length / 3;
        verts.push((verts[a * 3] + verts[b * 3]) / 2, (verts[a * 3 + 1] + verts[b * 3 + 1]) / 2, (verts[a * 3 + 2] + verts[b * 3 + 2]) / 2);
        normalize(m);
        cache.set(key, m);
      }
      return m;
    };
    for (let f = 0; f < faces.length; f += 3) {
      const a = faces[f], b = faces[f + 1], c = faces[f + 2];
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      nf.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    faces = nf;
  }
  return { dirs: new Float32Array(verts), indices: new Uint32Array(faces) };
}

// ───────────── 画布与数值格式化 ─────────────
export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

export function fmt(x, digits = 2) {
  return (Math.abs(x) < 0.5 * 10 ** -digits ? 0 : x).toFixed(digits);
}

export function fmtSigned(x, digits = 3) {
  const v = Math.abs(x) < 0.5 * 10 ** -digits ? 0 : x;
  return (v > 0 ? '+' : v < 0 ? '-' : ' ') + Math.abs(v).toFixed(digits);
}

export function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
}

// 高斯型权重（用于地表属性图里的「设计区域」）
export const gauss = (d, sigma) => Math.exp(-(d * d) / (sigma * sigma));
