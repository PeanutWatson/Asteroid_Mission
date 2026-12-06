// 程序化贴图：全部用噪声与 Canvas 生成，不加载任何外部图片。
import * as THREE from 'three';
import { mulberry32, tileFbm2, fbm3, clamp, lerp, smoothstep, makeCanvas } from './util.js';

// 各向异性可平铺噪声（两个方向周期不同），输出 [-1, 1]
function tileNoise2a(x, y, px, py, seed) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const h = (a, b) => {
    let n = Math.imul(a, 374761393) ^ Math.imul(b, 668265263) ^ Math.imul(seed + 1, 1274126177);
    n = Math.imul(n ^ (n >>> 13), 1274126177); n ^= n >>> 16;
    return (n >>> 0) / 4294967296;
  };
  const x0 = ((xi % px) + px) % px, x1 = (x0 + 1) % px;
  const y0 = ((yi % py) + py) % py, y1 = (y0 + 1) % py;
  return 2 * lerp(lerp(h(x0, y0), h(x1, y0), u), lerp(h(x0, y1), h(x1, y1), u), v) - 1;
}

function dataTex(data, size, srgb, aniso = 8) {
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = aniso;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

// 高度场 → 切线空间法线贴图（可平铺，环绕取样）
function heightToNormal(H, N, k, wrap = true) {
  const out = new Uint8Array(N * N * 4);
  const at = (x, y) => {
    if (wrap) { x = (x + N) % N; y = (y + N) % N; } else { x = clamp(x, 0, N - 1); y = clamp(y, 0, N - 1); }
    return H[y * N + x];
  };
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * 0.5 * k;
      const dy = (at(x, y + 1) - at(x, y - 1)) * 0.5 * k;
      const l = 1 / Math.hypot(dx, dy, 1);
      const i = (y * N + x) * 4;
      out[i] = (-dx * l * 0.5 + 0.5) * 255;
      out[i + 1] = (-dy * l * 0.5 + 0.5) * 255;
      out[i + 2] = (l * 0.5 + 0.5) * 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

// ───────────────────────── 小行星表面（全部程序化，不用任何外部图片） ─────────────────────────
// 参照用户上传的导航相机图像：中性灰、拼块状明暗斑驳、零星亮小点、细颗粒、硬阴影。
// 返回四张可平铺贴图：
//   normalMap 细尺度法线（2.4 m 一个周期：分米级起伏、厘米级麻点、小凹坑、棱角碎石）
//   roughMap  粗糙度 0.92–1.0（几乎完全漫反射）
//   colorMap  r = 细颗粒明暗（均值约 0.9），a = 极小的反光亮点
//   patchMap  r = 拼块状斑驳，g = 中尺度云斑，b = 亮色岩屑（17 m 一个周期）
export function makeAsteroidSurface(N = 1024, seed = 7) {
  const rnd = mulberry32(seed);
  const H = new Float32Array(N * N);
  const fine = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      const a = 0.55 * tileFbm2(u, v, 6, 6, seed);
      const b = 0.32 * tileFbm2(u, v, 48, 4, seed + 100);
      const c = 0.16 * tileFbm2(u, v, 192, 2, seed + 200);
      H[y * N + x] = a + b + c;
      fine[y * N + x] = b + c * 1.5;
    }
  }
  // 麻点状小凹坑
  for (let k = 0; k < 520; k++) {
    const cx = rnd() * N, cy = rnd() * N, r = (0.004 + 0.02 * rnd() ** 2.2) * N, dep = 0.25 + 0.6 * rnd();
    const R = Math.ceil(r * 1.6);
    for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) {
      const d = Math.hypot(i, j) / r;
      if (d > 1.6) continue;
      const x = ((Math.round(cx) + i) % N + N) % N, y = ((Math.round(cy) + j) % N + N) % N;
      const bowl = d < 1 ? (1 - d * d) ** 2 : 0;
      const rim = 0.18 * Math.exp(-(((d - 1) / 0.22) ** 2));
      H[y * N + x] += dep * (rim - bowl);
    }
  }
  // 棱角分明的碎石：若干随机朝向的凸多边形小台面
  for (let k = 0; k < 260; k++) {
    const cx = rnd() * N, cy = rnd() * N, r = (0.005 + 0.028 * rnd() ** 2) * N, hgt = 0.35 + 0.7 * rnd();
    const m = 4 + Math.floor(rnd() * 3), ang = [];
    for (let q = 0; q < m; q++) ang.push((q / m) * Math.PI * 2 + rnd() * 0.9);
    const R = Math.ceil(r * 1.2);
    for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) {
      const px = i, py = j;
      const th = Math.atan2(py, px), rr = Math.hypot(px, py);
      // 多边形半径：相邻两个顶点方向的线性插值
      let q = Math.floor(((th + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * m);
      const a0 = ang[q], a1 = ang[(q + 1) % m];
      const r0 = r * (0.6 + 0.4 * Math.sin(a0 * 3.1 + k)), r1 = r * (0.6 + 0.4 * Math.sin(a1 * 3.1 + k));
      const t = clamp((th - a0) / ((a1 - a0 + Math.PI * 2) % (Math.PI * 2) || 1), 0, 1);
      const edge = lerp(r0, r1, t);
      if (rr > edge) continue;
      const x = ((Math.round(cx) + i) % N + N) % N, y = ((Math.round(cy) + j) % N + N) % N;
      const slope = 0.55 + 0.45 * (rr / edge);          // 顶面略斜，棱边清晰
      H[y * N + x] = Math.max(H[y * N + x], H[y * N + x] * 0.3 + hgt * slope);
    }
  }
  const normal = heightToNormal(H, N, 7.5, true);
  const rough = new Uint8Array(N * N * 4), col = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x, o = i * 4;
      const u = x / N, v = y / N;
      // 粗糙度 0.92–1.0：几乎完全漫反射
      const rv = clamp(0.955 + 0.05 * fine[i] + 0.02 * tileFbm2(u, v, 12, 3, seed + 300), 0.9, 1.0);
      rough[o] = 255; rough[o + 1] = rv * 255; rough[o + 2] = 0; rough[o + 3] = 255;
      // 细颗粒明暗：低对比度；alpha 通道存「新鲜断口亮点」遮罩
      const g = clamp(0.9 + 0.055 * tileFbm2(u, v, 8, 5, seed + 400) + 0.04 * fine[i], 0.76, 1.0);
      col[o] = g * 255; col[o + 1] = g * 255; col[o + 2] = g * 255; col[o + 3] = 0;
    }
  }
  // 零星亮点：新鲜断口处极小的反光颗粒
  for (let k = 0; k < 1500; k++) {
    const cx = Math.floor(rnd() * N), cy = Math.floor(rnd() * N), r = 0.7 + rnd() * 1.6;
    const R = Math.ceil(r);
    for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) {
      const d = Math.hypot(i, j);
      if (d > r) continue;
      const x = ((cx + i) % N + N) % N, y = ((cy + j) % N + N) % N;
      const o = (y * N + x) * 4;
      col[o + 3] = Math.max(col[o + 3], 255 * (1 - d / r) * (0.4 + 0.6 * rnd()));
    }
  }

  // ── 拼块斑驳贴图：八边形距离的 Voronoi 单元，每块一个随机明暗，块间留一道细缝 ──
  const M = 512, CELLS = 9, r2 = mulberry32(seed + 500);
  const fx = new Float32Array(CELLS * CELLS), fy = new Float32Array(CELLS * CELLS), tone = new Float32Array(CELLS * CELLS);
  for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) {
    const k = j * CELLS + i, r = r2();
    fx[k] = (i + 0.15 + 0.7 * r2()) / CELLS; fy[k] = (j + 0.15 + 0.7 * r2()) / CELLS;
    tone[k] = r < 0.2 ? 0.06 + 0.2 * r2() : r > 0.8 ? 0.8 + 0.2 * r2() : 0.34 + 0.32 * r2();     // 两成偏暗、两成偏亮、六成居中
  }
  const patch = new Uint8Array(M * M * 4);
  for (let y = 0; y < M; y++) {
    for (let x = 0; x < M; x++) {
      const u = x / M, v = y / M;
      // 低频扭曲，让拼块边界不是笔直的
      const wu = u + 0.02 * tileFbm2(u, v, 5, 3, seed + 600), wv = v + 0.02 * tileFbm2(u, v, 5, 3, seed + 700);
      const ci = Math.floor(wu * CELLS), cj = Math.floor(wv * CELLS);
      let d1 = 9, d2 = 9, id = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const k = (((cj + dj) % CELLS + CELLS) % CELLS) * CELLS + (((ci + di) % CELLS + CELLS) % CELLS);
        let ax = Math.abs(wu - fx[k]), ay = Math.abs(wv - fy[k]);
        if (ax > 0.5) ax = 1 - ax;
        if (ay > 0.5) ay = 1 - ay;
        const d = Math.max(ax, ay) + 0.4 * (ax + ay);          // 八边形距离 → 棱角分明的拼块
        if (d < d1) { d2 = d1; d1 = d; id = k; } else if (d < d2) d2 = d;
      }
      const seam = smoothstep(0.0, 0.014, d2 - d1);
      const o = (y * M + x) * 4;
      patch[o] = clamp(tone[id] * (0.6 + 0.4 * seam) + 0.1 * tileFbm2(u, v, 24, 3, seed + 800), 0, 1) * 255;
      patch[o + 1] = clamp(0.5 + 0.62 * tileFbm2(u, v, 5, 5, seed + 900), 0, 1) * 255;
      patch[o + 2] = 0; patch[o + 3] = 255;
    }
  }
  // 亮色岩屑：稀疏的棱角小多边形（b 通道）
  const stamp = (cx, cy, r, amp, m) => {
    const sides = 4 + Math.floor(r2() * 3), ang = [];
    for (let q = 0; q < sides; q++) ang.push((q / sides) * Math.PI * 2 + r2() * 0.9);
    const R = Math.ceil(r * 1.2);
    for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) {
      const th = Math.atan2(j, i), rr = Math.hypot(i, j);
      const q = Math.floor(((th + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * sides);
      const a0 = ang[q], a1 = ang[(q + 1) % sides];
      const r0 = r * (0.6 + 0.4 * Math.sin(a0 * 3.1 + m)), r1 = r * (0.6 + 0.4 * Math.sin(a1 * 3.1 + m));
      const t = clamp((th - a0) / ((a1 - a0 + Math.PI * 2) % (Math.PI * 2) || 1), 0, 1);
      const edge = lerp(r0, r1, t);
      if (rr > edge) continue;
      const yy = ((Math.round(cy) + j) % M + M) % M, xx = ((Math.round(cx) + i) % M + M) % M;
      const o = (yy * M + xx) * 4 + 2;
      patch[o] = Math.max(patch[o], amp * 255 * (0.75 + 0.25 * (1 - rr / edge)));
    }
  };
  for (let k = 0; k < 300; k++) stamp(r2() * M, r2() * M, 1.6 + 5.5 * r2() ** 2, 0.55 + 0.45 * r2(), k);
  for (let k = 0; k < 16; k++) stamp(r2() * M, r2() * M, 9 + 14 * r2(), 0.3 + 0.3 * r2(), 100 + k);
  return { normalMap: dataTex(normal, N, false), roughMap: dataTex(rough, N, false), colorMap: dataTex(col, N, false), patchMap: dataTex(patch, M, false) };
}
// ───────────────────────── 多层隔热膜 MLI（以 ref-06 为准） ─────────────────────────
// 两层缺一不可：① 密集、方向杂乱的细碎折面（揉皱的膜） ② 稀疏的直线拼接缝 + 浅色压条（绗缝的毯）
// 只有折面 → 像揉皱的锡纸；只有接缝 → 像贴了金箔的盒子。
export function makeMLI(N = 1024, M, seed = 11) {
  const rnd = mulberry32(seed);
  // 抖动网格 Voronoi：每格一个随机朝向的小平面（折面）
  const mk = (G, tilt) => {
    const n = G * G;
    const L = { G, sx: new Float32Array(n), sy: new Float32Array(n), gx: new Float32Array(n), gy: new Float32Array(n), tone: new Float32Array(n) };
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const k = j * G + i;
      L.sx[k] = (i + 0.12 + 0.76 * rnd()) / G; L.sy[k] = (j + 0.12 + 0.76 * rnd()) / G;
      L.gx[k] = (rnd() - 0.5) * 2 * tilt; L.gy[k] = (rnd() - 0.5) * 2 * tilt; L.tone[k] = rnd() - 0.5;
    }
    return L;
  };
  const fine = mk(46, 0.42), mid = mk(13, 0.16);     // 贴图覆盖 2 m → 细折面约 4 cm，中折面约 15 cm
  const o = { gx: 0, gy: 0, tone: 0 };
  const sample = (L, u, v) => {
    const G = L.G, ci = Math.floor(u * G), cj = Math.floor(v * G);
    let best = 1e9, bk = 0;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const k = ((cj + dj + G) % G) * G + (ci + di + G) % G;
      let dx = u - L.sx[k], dy = v - L.sy[k];
      dx -= Math.round(dx); dy -= Math.round(dy);
      const d = dx * dx + dy * dy;
      if (d < best) { best = d; bk = k; }
    }
    o.gx = L.gx[bk]; o.gy = L.gy[bk]; o.tone = L.tone[bk];
  };
  const wrapD = (a, b) => { const d = Math.abs(a - b); return Math.min(d, 1 - d); };
  const seamsX = [0.035, 0.37, 0.705], seamsY = [0.09, 0.53, 0.84];
  const wSeam = 0.0085, pitch = 0.05, rRivet = 3.2;
  const seamDist = (t, seams) => { let d = 1; for (const s of seams) d = Math.min(d, wrapD(t, s)); return d; };
  const blanketIdx = (t, seams) => { let n = 0; for (const s of seams) if (t >= s) n++; return n % seams.length; };
  // 每块毯：色差（#B8860B～#E0BE5A）、粗糙度、整体朝向微偏 → 反光强度逐块不同
  const nb = seamsX.length * seamsY.length;
  const tint = new Float32Array(nb), roughB = new Float32Array(nb), bx = new Float32Array(nb), by = new Float32Array(nb);
  for (let i = 0; i < nb; i++) {
    tint[i] = rnd(); roughB[i] = lerp(M.roughnessMin, M.roughnessMax, rnd());
    bx[i] = (rnd() - 0.5) * 0.09; by[i] = (rnd() - 0.5) * 0.09;
  }
  const sxA = new Float32Array(N * N), syA = new Float32Array(N * N), tn = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / N, v = y / N, i = y * N + x;
    sample(fine, u, v); sxA[i] = o.gx; syA[i] = o.gy; tn[i] = o.tone;
    sample(mid, u, v); sxA[i] += o.gx; syA[i] += o.gy; tn[i] = tn[i] * 0.7 + o.tone * 0.5;
  }
  // 3×3 模糊：折面之间的脊线只保留 1–2 像素的过渡，仍然锋利
  const blur = (src) => {
    const dst = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      let s = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) s += src[((y + j + N) % N) * N + ((x + i + N) % N)];
      dst[y * N + x] = s / 9;
    }
    return dst;
  };
  const sxB = blur(sxA), syB = blur(syA);
  const col = new Uint8Array(N * N * 4), nor = new Uint8Array(N * N * 4), orm = new Uint8Array(N * N * 4);
  const dark = [0xB8, 0x86, 0x0B], light = [0xE0, 0xBE, 0x5A], tape = [0xEC, 0xDE, 0xAA], rivet = [0x96, 0x84, 0x50];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / N, v = y / N, i = y * N + x, p = i * 4;
    const dxS = seamDist(u, seamsX), dyS = seamDist(v, seamsY), dS = Math.min(dxS, dyS);
    const bi = blanketIdx(u, seamsX) + seamsX.length * blanketIdx(v, seamsY);
    let gx = sxB[i] + bx[bi], gy = syB[i] + by[bi];
    let r = lerp(dark[0], light[0], tint[bi]), g = lerp(dark[1], light[1], tint[bi]), b = lerp(dark[2], light[2], tint[bi]);
    const f = 1 + 0.16 * tn[i];                 // 折面之间的明暗微差
    r *= f; g *= f; b *= f;
    let rough = clamp(roughB[bi] + 0.05 * tn[i], 0.2, 0.6), metal = M.metalness;
    if (dS < wSeam * 0.5) {
      // 浅色压条：把折面压平，材质偏哑光、非金属
      gx = 0; gy = 0; rough = 0.62; metal = 0.35;
      r = lerp(r, tape[0], 0.82); g = lerp(g, tape[1], 0.82); b = lerp(b, tape[2], 0.82);
      // 铆钉阵列
      const onX = dxS < wSeam * 0.5;
      const along = onX ? v : u, across = onX ? dxS : dyS;
      const q = along / pitch - Math.round(along / pitch);
      const dpx = Math.hypot(across * N, q * pitch * N);
      if (dpx < rRivet) {
        const k = dpx / rRivet;
        const sgn = onX ? (v / pitch - Math.round(v / pitch)) : (u / pitch - Math.round(u / pitch));
        if (onX) { gx = 0; gy = sgn * 0.9 * k; } else { gx = sgn * 0.9 * k; gy = 0; }
        r = lerp(r, rivet[0], 0.75); g = lerp(g, rivet[1], 0.75); b = lerp(b, rivet[2], 0.75);
        rough = 0.5; metal = 0.85;
      }
    } else if (dS < wSeam * 0.5 + 0.004) {
      // 压条外缘：膜被压低，法线朝压条一侧倾斜
      const e = 1 - (dS - wSeam * 0.5) / 0.004;
      const sgnX = dxS < dyS ? (u - seamsX.reduce((a, s) => (wrapD(u, s) < wrapD(u, a) ? s : a), seamsX[0])) : 0;
      const sgnY = dyS <= dxS ? (v - seamsY.reduce((a, s) => (wrapD(v, s) < wrapD(v, a) ? s : a), seamsY[0])) : 0;
      gx += -Math.sign(sgnX) * 0.5 * e; gy += -Math.sign(sgnY) * 0.5 * e;
    }
    const l = 1 / Math.hypot(gx, gy, 1);
    nor[p] = (-gx * l * 0.5 + 0.5) * 255; nor[p + 1] = (-gy * l * 0.5 + 0.5) * 255; nor[p + 2] = (l * 0.5 + 0.5) * 255; nor[p + 3] = 255;
    col[p] = clamp(r, 0, 255); col[p + 1] = clamp(g, 0, 255); col[p + 2] = clamp(b, 0, 255); col[p + 3] = 255;
    orm[p] = 255; orm[p + 1] = rough * 255; orm[p + 2] = metal * 255; orm[p + 3] = 255;
  }
  return { map: dataTex(col, N, true), normalMap: dataTex(nor, N, false), ormMap: dataTex(orm, N, false) };
}
// ───────────────────────── 圆形柔性太阳翼（深蓝薄膜 + 放射/同心褶皱 + 电池片细网格） ─────────────────────────
// UV 为圆盘平面映射：u,v ∈ [0,1] 对应直径 4.7 m。
export function makeSolarWing(S = 2048, M, seed = 23) {
  const c = makeCanvas(S, S), g = c.getContext('2d');
  const hex = (h) => '#' + h.toString(16).padStart(6, '0');
  const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grd.addColorStop(0, hex(M.base)); grd.addColorStop(0.72, hex(M.base)); grd.addColorStop(1, hex(M.edge));
  g.fillStyle = grd; g.fillRect(0, 0, S, S);
  const rnd = mulberry32(seed);
  // 电池片：约 2 cm 见方 → 235 片；逐片极轻微的明暗差
  const cells = 235, step = S / cells;
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
    const t = rnd();
    g.fillStyle = t > 0.5 ? 'rgba(120,150,210,' + ((t - 0.5) * 0.08).toFixed(3) + ')' : 'rgba(0,0,0,' + ((0.5 - t) * 0.14).toFixed(3) + ')';
    g.fillRect(i * step, j * step, step, step);
  }
  // 银灰细网格线（对比度很低，只在极近处可见）
  g.strokeStyle = 'rgba(150,160,178,0.15)'; g.lineWidth = Math.max(1, S / 2048);
  g.beginPath();
  for (let i = 0; i <= cells; i++) { g.moveTo(i * step, 0); g.lineTo(i * step, S); g.moveTo(0, i * step); g.lineTo(S, i * step); }
  g.stroke();
  // 薄膜拼接的同心环与径向线（很淡）
  g.strokeStyle = 'rgba(170,185,210,0.10)'; g.lineWidth = Math.max(1.5, S / 1024);
  for (const rr of [0.34, 0.67]) { g.beginPath(); g.arc(S / 2, S / 2, rr * S / 2, 0, Math.PI * 2); g.stroke(); }
  for (let k = 0; k < 12; k++) {
    const a = (k / 12) * Math.PI * 2;
    g.beginPath(); g.moveTo(S / 2 + Math.cos(a) * S * 0.06, S / 2 + Math.sin(a) * S * 0.06);
    g.lineTo(S / 2 + Math.cos(a) * S * 0.49, S / 2 + Math.sin(a) * S * 0.49); g.stroke();
  }
  // 边缘很窄的浅色加强边框
  g.strokeStyle = '#C6CBD2'; g.lineWidth = S * 0.011;
  g.beginPath(); g.arc(S / 2, S / 2, S * 0.4945, 0, Math.PI * 2); g.stroke();
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 8;
  // 褶皱法线：放射状（展开时被拉伸的痕迹）+ 同心状
  const N = 768, H = new Float32Array(N * N);
  const ridges = [], rings = [];
  for (let k = 0; k < 26; k++) ridges.push({ th: rnd() * Math.PI * 2, w: 0.012 + 0.03 * rnd(), a: 0.5 + rnd(), f: 6 + 10 * rnd(), p: rnd() * 6.28 });
  for (let k = 0; k < 9; k++) rings.push({ r: 0.12 + 0.8 * rnd(), w: 0.012 + 0.022 * rnd(), a: 0.3 + 0.5 * rnd(), m: 2 + Math.floor(rnd() * 5), p: rnd() * 6.28 });
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const X = (x / N - 0.5) * 2, Y = (y / N - 0.5) * 2, r = Math.hypot(X, Y);
    if (r > 1.03) continue;
    const th = Math.atan2(Y, X);
    let h = 0;
    for (const R of ridges) {
      let d = th - R.th; d = Math.atan2(Math.sin(d), Math.cos(d));
      const w = R.w * (0.5 + 0.9 * r);
      h += R.a * Math.exp(-(d / w) * (d / w)) * smoothstep(0.06, 0.28, r) * (0.55 + 0.45 * Math.sin(r * R.f + R.p));
    }
    for (const R of rings) {
      const d = (r - R.r) / R.w;
      h += R.a * Math.exp(-d * d) * (0.5 + 0.5 * Math.sin(th * R.m + R.p));
    }
    H[y * N + x] = h + 0.1 * tileFbm2(x / N, y / N, 20, 3, seed);
  }
  const normalMap = dataTex(heightToNormal(H, N, 1.5, false), N, false);
  normalMap.wrapS = normalMap.wrapT = THREE.ClampToEdgeWrapping;
  return { map, normalMap };
}

// ───────────────────────── 拉丝金属（机械臂 / 着陆腿 / 桁架） ─────────────────────────
export function makeBrushedMetal(N = 512, seed = 31) {
  const H = new Float32Array(N * N), rough = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / N, v = y / N, i = y * N + x;
    H[i] = 0.6 * tileNoise2a(u * 256, v * 6, 256, 6, seed) + 0.4 * tileNoise2a(u * 128, v * 3, 128, 3, seed + 5);
    const rv = clamp(0.9 + 0.14 * H[i], 0.6, 1.0);
    rough[i * 4] = 255; rough[i * 4 + 1] = rv * 255; rough[i * 4 + 2] = 255; rough[i * 4 + 3] = 255;
  }
  return { normalMap: dataTex(heightToNormal(H, N, 1.4, true), N, false), roughMap: dataTex(rough, N, false) };
}
// ───────────────────────── 高增益天线碟面：极淡的同心加工纹 ─────────────────────────
export function makeDishRings(N = 256) {
  const rough = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const v = y / N, o = (y * N + x) * 4;
    const rv = clamp(0.55 + 0.035 * Math.sin(v * Math.PI * 2 * 46) + 0.02 * tileFbm2(x / N, v, 16, 3, 5), 0.4, 0.7);
    rough[o] = 255; rough[o + 1] = rv * 255; rough[o + 2] = 0; rough[o + 3] = 255;
  }
  return { roughMap: dataTex(rough, N, false, 4) };
}

// ───────────────────────── 返回舱大底：烧蚀防热材料，粗糙、哑光、轻微不均匀的焦褐色斑驳 ─────────────────────────
export function makeHeatShield(N = 256, M, seed = 41) {
  const col = new Uint8Array(N * N * 4), rough = new Uint8Array(N * N * 4);
  const br = (M.base >> 16) & 255, bg = (M.base >> 8) & 255, bb = M.base & 255;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / N, v = y / N, o = (y * N + x) * 4;
    const n = tileFbm2(u, v, 6, 5, seed), n2 = tileFbm2(u, v, 40, 3, seed + 9);
    const k = 0.75 + 0.45 * n + 0.15 * n2, brn = smoothstep(0.1, 0.5, n);
    col[o] = clamp(br * k * (1 + 0.3 * brn), 0, 255);
    col[o + 1] = clamp(bg * k, 0, 255);
    col[o + 2] = clamp(bb * k * (1 - 0.2 * brn), 0, 255);
    col[o + 3] = 255;
    rough[o] = 255; rough[o + 1] = clamp(M.baseRoughness + 0.08 * n2, 0.6, 1.0) * 255; rough[o + 2] = 0; rough[o + 3] = 255;
  }
  return { map: dataTex(col, N, true, 4), roughMap: dataTex(rough, N, false, 4) };
}

// ───────────────────────── 柔光圆斑（太阳、喷流粒子、离子辉光共用） ─────────────────────────
export function makeGlowSprite(N = 128) {
  const c = makeCanvas(N, N), g = c.getContext('2d');
  const grd = g.createRadialGradient(N / 2, N / 2, 0, N / 2, N / 2, N / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.12, 'rgba(255,255,255,0.75)');
  grd.addColorStop(0.35, 'rgba(255,255,255,0.22)');
  grd.addColorStop(0.7, 'rgba(255,255,255,0.05)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, N, N);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// ───────────────────────── 地球（等距柱状投影，全程序化） ─────────────────────────
// 返回同一 UV 空间下的两张贴图：
//   base  rgb = 地表反照率（陆 / 海 / 冰，sRGB），a = 海洋掩码（着色器用它做镜面高光）
//   cloud r = 云量，g = 夜侧城市灯光，b = 云层厚度
// 【陷阱】不能用 CanvasTexture：Canvas 2D 的 backing store 是预乘 alpha 的，海洋掩码为 0 的像素（陆地）
// 颜色会被乘成 0，贴图一采样就变成一片黑。改用 DataTexture，alpha 通道原样上传。
// 云与灯光只需要低频信息，用一半分辨率生成，省掉一半噪声计算。
export function makeEarthTextures(W = 1024, Hh = 512, seed = 77) {
  const db = new Uint8Array(W * Hh * 4);
  for (let y = 0; y < Hh; y++) {
    const lat = (0.5 - (y + 0.5) / Hh) * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
    for (let x = 0; x < W; x++) {
      const lon = ((x + 0.5) / W) * Math.PI * 2;
      const px = cl * Math.cos(lon), py = sl, pz = cl * Math.sin(lon);
      const e = fbm3(px * 1.7, py * 1.7, pz * 1.7, 5, seed);                    // 大陆 / 海洋
      const m = fbm3(px * 4.3 + 3.3, py * 4.3, pz * 4.3, 3, seed + 11);         // 干 / 湿（植被）
      let r, gg, b, ocean;
      if (e > 0.05) {
        const v = smoothstep(-0.22, 0.28, m), t = smoothstep(0.05, 0.42, e);    // 植被 / 海拔
        r = lerp(lerp(176, 44, v), 122, t); gg = lerp(lerp(150, 84, v), 106, t); b = lerp(lerp(106, 48, v), 90, t);
        ocean = 0;
      } else {
        const t = smoothstep(-0.42, 0.05, e);                                    // 浅海
        r = lerp(4, 20, t); gg = lerp(22, 68, t); b = lerp(62, 120, t);
        ocean = 255;
      }
      const ice = smoothstep(0.80, 0.92, Math.abs(sl) + 0.08 * e);              // 极冠
      const o = (y * W + x) * 4;
      db[o] = lerp(r, 236, ice); db[o + 1] = lerp(gg, 240, ice); db[o + 2] = lerp(b, 246, ice); db[o + 3] = ocean * (1 - ice);
    }
  }
  const base = new THREE.DataTexture(db, W, Hh, THREE.RGBAFormat);
  base.colorSpace = THREE.SRGBColorSpace; base.wrapS = THREE.RepeatWrapping;
  base.magFilter = THREE.LinearFilter; base.minFilter = THREE.LinearMipmapLinearFilter; base.generateMipmaps = true;
  base.anisotropy = 16; base.needsUpdate = true;

  const W2 = W >> 1, H2 = Hh >> 1, dc = new Uint8Array(W2 * H2 * 4);
  for (let y = 0; y < H2; y++) {
    const lat = (0.5 - (y + 0.5) / H2) * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
    for (let x = 0; x < W2; x++) {
      const lon = ((x + 0.5) / W2) * Math.PI * 2;
      const px = cl * Math.cos(lon), py = sl, pz = cl * Math.sin(lon);
      // 域扭曲：让云带带一点旋涡，而不是各向同性的斑点
      const wx = fbm3(px * 2.1 + 5.1, py * 2.1, pz * 2.1, 2, seed + 5), wy = fbm3(px * 2.1, py * 2.1 + 7.7, pz * 2.1, 2, seed + 6);
      const c1 = fbm3(px * 3.1 + wx * 1.1, py * 3.9 + wy * 0.6, pz * 3.1 + wx * 1.1, 5, seed + 3);
      const band = 0.16 * Math.cos(lat * 3.0) - 0.05;                           // 赤道辐合带多云、副热带少云
      const cloud = smoothstep(0.02, 0.42, c1 + band);
      // 城市灯光：只在陆地上、且是稀疏的亮点
      const e = fbm3(px * 1.7, py * 1.7, pz * 1.7, 3, seed);
      const land = smoothstep(0.05, 0.12, e) * (1 - smoothstep(0.70, 0.82, Math.abs(sl)));
      const city = land * smoothstep(0.32, 0.68, fbm3(px * 26, py * 26, pz * 26, 2, seed + 21));
      const o = (y * W2 + x) * 4;
      dc[o] = Math.round(cloud * 255); dc[o + 1] = Math.round(clamp(city, 0, 1) * 255); dc[o + 2] = Math.round(cloud * cloud * 255); dc[o + 3] = 255;
    }
  }
  const cloud = new THREE.DataTexture(dc, W2, H2, THREE.RGBAFormat);
  cloud.wrapS = THREE.RepeatWrapping;
  cloud.magFilter = THREE.LinearFilter; cloud.minFilter = THREE.LinearMipmapLinearFilter; cloud.generateMipmaps = true;
  cloud.anisotropy = 16; cloud.needsUpdate = true;
  // 同一份数据再上传两张不带 mipmap 的版本，专供近景（再入）采样。
  // 【陷阱 1】掠射角下 mipmap 会按最大导数选层级，细节层直接被平均成一个常数 —— 再入镜头贴着地平线看，
  //           负的 mip 偏置也救不回来，只能干脆不要 mipmap（近景本来就不需要它，远处也用不到这两张图）。
  // 【陷阱 2】按高频率采样时 V 方向也必须 Repeat：DataTexture 的 wrapT 默认是 ClampToEdge，
  //           乘 6 之后的 v 全部被夹到极区那一行（云量为 0）—— 表现就是细节层一片黑。
  const baseDetail = new THREE.DataTexture(db, W, Hh, THREE.RGBAFormat);
  baseDetail.colorSpace = THREE.SRGBColorSpace; baseDetail.wrapS = baseDetail.wrapT = THREE.RepeatWrapping;
  baseDetail.magFilter = THREE.LinearFilter; baseDetail.minFilter = THREE.LinearFilter; baseDetail.generateMipmaps = false;
  baseDetail.needsUpdate = true;
  const detail = new THREE.DataTexture(dc, W2, H2, THREE.RGBAFormat);
  detail.wrapS = detail.wrapT = THREE.RepeatWrapping;
  detail.magFilter = THREE.LinearFilter; detail.minFilter = THREE.LinearFilter; detail.generateMipmaps = false;
  detail.needsUpdate = true;
  return { base, cloud, baseDetail, detail };
}

