// build_asteroid.mjs —— 离线把用户提供的小行星 GLB 模型处理成游戏运行时用的二进制资产
//   node build_asteroid.mjs <模型.glb> <输出.bin>
// 处理内容：
//   1) 解析 GLB，变换到游戏本体坐标系（X 长轴指向大叶、Y 最短主轴、Z = X×Y；原点 = 体积质心；长轴 35 m）
//   2) 按位置焊接顶点，meshoptimizer 抽稀出三档 LOD（33 万 / 8.2 万 / 2 万三角形）
//   3) 由 LOD0 建 BVH，烘焙符号距离场（体素网格，运行时碰撞 / 测距 / 采样点都用它）
//   4) 逐顶点烘焙环境遮蔽（凹处与碎石堆偏暗）
//   5) 写出「JSON 头 + 二进制块」
// 依赖（仅离线用，不进游戏）：three、three-mesh-bvh、meshoptimizer
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { MeshoptSimplifier } from 'meshoptimizer';

const [glbPath, outPath] = process.argv.slice(2);
if (!glbPath || !outPath) { console.error('用法: node build_asteroid.mjs <模型.glb> <输出.bin>'); process.exit(1); }
const T0 = Date.now();
const log = (...a) => console.log('[' + ((Date.now() - T0) / 1000).toFixed(1) + 's]', ...a);

// ───────────── 1. 解析 GLB ─────────────
const buf = fs.readFileSync(glbPath);
if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('不是 GLB 文件');
const jsonLen = buf.readUInt32LE(12);
const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
const dv = new DataView(buf.buffer, buf.byteOffset + 20 + jsonLen + 8);
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3 };
function readFloats(ai) {
  const a = gltf.accessors[ai], bv = gltf.bufferViews[a.bufferView], n = NC[a.type];
  const off = (bv.byteOffset || 0) + (a.byteOffset || 0), stride = bv.byteStride || n * 4;
  const out = new Float32Array(a.count * n);
  for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) out[k * n + c] = dv.getFloat32(off + k * stride + c * 4, true);
  return out;
}
function readIndices(ai) {
  const a = gltf.accessors[ai], bv = gltf.bufferViews[a.bufferView];
  const off = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = new Uint32Array(a.count);
  if (a.componentType === 5125) for (let k = 0; k < a.count; k++) out[k] = dv.getUint32(off + k * 4, true);
  else if (a.componentType === 5123) for (let k = 0; k < a.count; k++) out[k] = dv.getUint16(off + k * 2, true);
  else throw new Error('不支持的索引类型 ' + a.componentType);
  return out;
}
const meshI = gltf.nodes.find((n) => n.mesh !== undefined).mesh;
const prims = gltf.meshes[meshI].primitives;
let nv = 0, ni = 0;
for (const p of prims) { nv += gltf.accessors[p.attributes.POSITION].count; ni += gltf.accessors[p.indices].count; }
const P0 = new Float32Array(nv * 3), N0 = new Float32Array(nv * 3), I0 = new Uint32Array(ni);
let vo = 0, io = 0;
for (const p of prims) {
  const pos = readFloats(p.attributes.POSITION), nrm = readFloats(p.attributes.NORMAL), idx = readIndices(p.indices);
  P0.set(pos, vo * 3); N0.set(nrm, vo * 3);
  for (let k = 0; k < idx.length; k++) I0[io + k] = idx[k] + vo;
  vo += pos.length / 3; io += idx.length;
}
log('GLB 读入：顶点', nv, '三角形', ni / 3, '图元', prims.length);

// ───────────── 2. 变换到游戏本体坐标系 ─────────────
// 模型坐标 → 本体坐标：q = p − 体积质心；本体 X = 长轴（指向大叶）、Y = 最短主轴、Z = X×Y；等比放大到长轴 35 m。
// 这三个轴与质心由 pca.mjs 对原模型做主成分分析得到（见交付说明）。
const AX = new THREE.Vector3(0.2641, -0.1771, -0.9481).normalize();
const AY = new THREE.Vector3(0.1814, 0.9746, -0.1315).normalize();
const AZ = new THREE.Vector3().crossVectors(AX, AY).normalize();
const CEN = new THREE.Vector3(0.03123, 0.36581, -0.03698);
const LONG = 35;
let lo = Infinity, hi = -Infinity;
for (let i = 0; i < nv; i++) {
  const d = (P0[i * 3] - CEN.x) * AX.x + (P0[i * 3 + 1] - CEN.y) * AX.y + (P0[i * 3 + 2] - CEN.z) * AX.z;
  if (d < lo) lo = d; if (d > hi) hi = d;
}
const S = LONG / (hi - lo);
const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3);
for (let i = 0; i < nv; i++) {
  const x = P0[i * 3] - CEN.x, y = P0[i * 3 + 1] - CEN.y, z = P0[i * 3 + 2] - CEN.z;
  pos[i * 3] = (x * AX.x + y * AX.y + z * AX.z) * S;
  pos[i * 3 + 1] = (x * AY.x + y * AY.y + z * AY.z) * S;
  pos[i * 3 + 2] = (x * AZ.x + y * AZ.y + z * AZ.z) * S;
  const a = N0[i * 3], b = N0[i * 3 + 1], c = N0[i * 3 + 2];
  const nx = a * AX.x + b * AX.y + c * AX.z, ny = a * AY.x + b * AY.y + c * AY.z, nz = a * AZ.x + b * AZ.y + c * AZ.z;
  const l = Math.hypot(nx, ny, nz) || 1;
  nrm[i * 3] = nx / l; nrm[i * 3 + 1] = ny / l; nrm[i * 3 + 2] = nz / l;
}
log('变换完成：缩放', S.toFixed(4), '长轴范围', lo.toFixed(4), hi.toFixed(4));

// ───────────── 3. 按位置焊接顶点 ─────────────
// 原模型带 UV，接缝处顶点重复；游戏不用 UV，焊接到一起（法线取平均），抽稀时不会出现裂缝。
const wmap = new Map();
const remap = new Uint32Array(nv);
const wpos = new Float32Array(nv * 3), wnrm = new Float32Array(nv * 3);
let wn = 0;
for (let i = 0; i < nv; i++) {
  const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
  const key = Math.round(x * 2e4) + ',' + Math.round(y * 2e4) + ',' + Math.round(z * 2e4);     // 0.05 mm
  let j = wmap.get(key);
  if (j === undefined) { j = wn++; wmap.set(key, j); wpos[j * 3] = x; wpos[j * 3 + 1] = y; wpos[j * 3 + 2] = z; }
  wnrm[j * 3] += nrm[i * 3]; wnrm[j * 3 + 1] += nrm[i * 3 + 1]; wnrm[j * 3 + 2] += nrm[i * 3 + 2];
  remap[i] = j;
}
for (let j = 0; j < wn; j++) {
  const l = Math.hypot(wnrm[j * 3], wnrm[j * 3 + 1], wnrm[j * 3 + 2]) || 1;
  wnrm[j * 3] /= l; wnrm[j * 3 + 1] /= l; wnrm[j * 3 + 2] /= l;
}
const widx = new Uint32Array(ni);
for (let k = 0; k < ni; k++) widx[k] = remap[I0[k]];
log('焊接完成：唯一顶点', wn);

// ───────────── 4. 抽稀三档 LOD ─────────────
// 逐级抽稀（2M → 33 万 → 8.2 万 → 2 万），每一级都从上一次的索引出发，低档位的形状误差更小。
await MeshoptSimplifier.ready;
const TARGETS = [330000, 82000, 20000];
const EXT = MeshoptSimplifier.getScale(wpos, 3);
let cur = widx;
const lods = [];
for (const target of TARGETS) {
  const [out, err] = MeshoptSimplifier.simplify(cur, wpos, 3, target * 3, 0.08, []);
  log('抽稀 →', out.length / 3, '三角形，相对误差', err.toFixed(5), '≈', (err * EXT).toFixed(3), 'm');
  lods.push(out);
  cur = out;
}
// 压缩顶点：只保留被索引引用到的顶点
function compact(idx) {
  const used = new Int32Array(wn).fill(-1);
  let n = 0;
  const out = new Uint32Array(idx.length);
  for (let k = 0; k < idx.length; k++) { const v = idx[k]; let j = used[v]; if (j < 0) j = used[v] = n++; out[k] = j; }
  const P = new Float32Array(n * 3), N = new Float32Array(n * 3);
  for (let v = 0; v < wn; v++) {
    const j = used[v]; if (j < 0) continue;
    P[j * 3] = wpos[v * 3]; P[j * 3 + 1] = wpos[v * 3 + 1]; P[j * 3 + 2] = wpos[v * 3 + 2];
    N[j * 3] = wnrm[v * 3]; N[j * 3 + 1] = wnrm[v * 3 + 1]; N[j * 3 + 2] = wnrm[v * 3 + 2];
  }
  return { pos: P, nrm: N, idx: out, count: n };
}
const L = lods.map(compact);
L.forEach((l, i) => log('LOD' + i + '：顶点', l.count, '三角形', l.idx.length / 3));
// ───────────── 5. BVH（建在 LOD0 上） ─────────────
const geo = new THREE.BufferGeometry();
geo.setAttribute('position', new THREE.BufferAttribute(L[0].pos, 3));
geo.setIndex(new THREE.BufferAttribute(L[0].idx.slice(), 1));     // BVH 会重排索引，给它一份副本
const bvh = new MeshBVH(geo, { maxLeafSize: 8 });
log('BVH 建好');

// ───────────── 6. 符号距离场 ─────────────
// 约定：外部为正、内部为负；量化到 0.1 mm；钳制在 ±3.2 m。距离取 BVH 最近点，符号取射线奇偶（网格封闭且流形）。
const CELL = 0.28, CLAMP = 3.2, QUANT = 1e-4;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const bb = new THREE.Box3().setFromBufferAttribute(geo.attributes.position);
const org = bb.min.clone().addScalar(-(CLAMP + CELL));
const dims = [0, 1, 2].map((k) => Math.ceil((bb.max.getComponent(k) - bb.min.getComponent(k) + 2 * (CLAMP + CELL)) / CELL) + 1);
const sdf = new Int16Array(dims[0] * dims[1] * dims[2]);
const ray = new THREE.Ray(), pt = new THREE.Vector3(), tgt = {};
const RD = new THREE.Vector3(0.9311, 0.2643, 0.2501).normalize();      // 斜向，避免射线正好穿过轴对齐的棱
let nInside = 0;
for (let k = 0; k < dims[2]; k++) {
  for (let j = 0; j < dims[1]; j++) {
    for (let i = 0; i < dims[0]; i++) {
      pt.set(org.x + i * CELL, org.y + j * CELL, org.z + k * CELL);
      bvh.closestPointToPoint(pt, tgt, 0, CLAMP + 0.05);
      let d = tgt.distance;
      if (!(d <= CLAMP)) d = CLAMP;
      ray.origin.copy(pt); ray.direction.copy(RD);
      const inside = (bvh.raycast(ray, THREE.DoubleSide).length & 1) === 1;
      if (inside) nInside++;
      sdf[i + dims[0] * (j + dims[1] * k)] = Math.round((inside ? -d : d) / QUANT);
    }
  }
  if (k % 25 === 0) log('SDF 切片', k, '/', dims[2]);
}
log('SDF 完成：', dims.join(' × '), '=', sdf.length, '体素，内部体素', nInside, '体积 ≈', (nInside * CELL ** 3).toFixed(0), 'm³');

// 三线性取样（校验用，与运行时的实现一致）
function phi(x, y, z) {
  const fx = (x - org.x) / CELL, fy = (y - org.y) / CELL, fz = (z - org.z) / CELL;
  const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz), nx = dims[0], ny = dims[1];
  if (i < 0 || j < 0 || k < 0 || i >= nx - 1 || j >= ny - 1 || k >= dims[2] - 1) return CLAMP;
  const u = fx - i, v = fy - j, w = fz - k, o = i + nx * (j + ny * k), o2 = o + nx * ny;
  const a = sdf[o] + (sdf[o + 1] - sdf[o]) * u, b = sdf[o + nx] + (sdf[o + nx + 1] - sdf[o + nx]) * u;
  const c = sdf[o2] + (sdf[o2 + 1] - sdf[o2]) * u, d = sdf[o2 + nx] + (sdf[o2 + nx + 1] - sdf[o2 + nx]) * u;
  const ab = a + (b - a) * v, cd = c + (d - c) * v;
  return (ab + (cd - ab) * w) * QUANT;
}
function trace(o, d) {
  let t = 0;
  for (let s = 0; s < 500; s++) {
    const p = phi(o.x + d.x * t, o.y + d.y * t, o.z + d.z * t);
    if (p < 0.004) return t;
    t += Math.max(p * 0.9, 0.01);
    if (t > 140) return Infinity;
  }
  return t;
}
// 校验：随机射线对比 BVH 精确命中与距离场步进命中
{
  let seed = 12345; const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let n = 0, sum = 0, mx = 0, miss = 0; const errs = [];
  for (let q = 0; q < 4000; q++) {
    const z = rnd() * 2 - 1, a = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z);
    const o = new THREE.Vector3(r * Math.cos(a) * 60, z * 60, r * Math.sin(a) * 60);
    const tg = new THREE.Vector3((rnd() - 0.5) * 20, (rnd() - 0.5) * 16, (rnd() - 0.5) * 16);
    const d = tg.sub(o).normalize();
    ray.origin.copy(o); ray.direction.copy(d);
    const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
    if (!hit) continue;
    const t = trace(o, d);
    if (t === Infinity) { miss++; continue; }
    const e = Math.abs(t - hit.distance); n++; sum += e; errs.push(e); if (e > mx) mx = e;
  }
  errs.sort((a, b) => a - b);
  log('SDF 校验：射线', n, '平均误差', (sum / n).toFixed(4), 'm，中位', errs[n >> 1].toFixed(4), 'm，95%', errs[Math.floor(n * 0.95)].toFixed(4), 'm，99%', errs[Math.floor(n * 0.99)].toFixed(4), 'm，最大', mx.toFixed(4), 'm，步进落空', miss);
}

// ───────────── 7. 逐顶点环境遮蔽 ─────────────
// 余弦加权半球 20 条射线、5 m 射程：凹坑、缝隙与碎石堆偏暗，平滑面接近 1。
function bakeAO(P, N) {
  const n = P.length / 3, ao = new Uint8Array(n), RAYS = 20, MAXD = 5;
  const dirs = [];
  for (let q = 0; q < RAYS; q++) {
    const u = (q + 0.5) / RAYS, a = q * 2.399963, r = Math.sqrt(u);
    dirs.push([r * Math.cos(a), r * Math.sin(a), Math.sqrt(1 - u)]);
  }
  const o = new THREE.Vector3(), d = new THREE.Vector3(), nn = new THREE.Vector3(), t1 = new THREE.Vector3(), t2 = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    nn.set(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]);
    t1.set(1, 0, 0); if (Math.abs(nn.x) > 0.8) t1.set(0, 1, 0);
    t1.cross(nn).normalize(); t2.crossVectors(nn, t1);
    const rot = ((i * 0.6180339887) % 1) * Math.PI * 2, c = Math.cos(rot), s = Math.sin(rot);
    let occ = 0;
    for (const dl of dirs) {
      const x = dl[0] * c - dl[1] * s, y = dl[0] * s + dl[1] * c, z = dl[2];
      d.set(t1.x * x + t2.x * y + nn.x * z, t1.y * x + t2.y * y + nn.y * z, t1.z * x + t2.z * y + nn.z * z);
      ray.origin.set(P[i * 3] + nn.x * 0.06, P[i * 3 + 1] + nn.y * 0.06, P[i * 3 + 2] + nn.z * 0.06);
      ray.direction.copy(d);
      const hit = bvh.raycastFirst(ray, THREE.DoubleSide, 0, MAXD);
      if (hit) occ += 1 - hit.distance / MAXD;
    }
    ao[i] = Math.round(255 * clamp(1 - occ / RAYS, 0, 1));
  }
  return ao;
}
const AO = L.map((l, i) => { const ao = bakeAO(l.pos, l.nrm); let s = 0; for (let k = 0; k < ao.length; k++) s += ao[k]; log('LOD' + i + ' 遮蔽平均', (s / ao.length / 255).toFixed(3)); return ao; });

// ───────────── 7b. 逐顶点「承载强度」基线 ─────────────
// 凸起（碎石、露头）偏硬，凹陷（洼地、缝隙）偏松散：用距离场在两个尺度上的拉普拉斯量度量，再叠加低频噪声。
// 运行时 strengthAt() 用同一套公式（系数写进文件头），再叠加三个命名采样点的设计值。
function hash3i(x, y, z, seed) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683) ^ Math.imul(seed + 1, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function noise3(x, y, z, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10), v = yf * yf * yf * (yf * (yf * 6 - 15) + 10), w = zf * zf * zf * (zf * (zf * 6 - 15) + 10);
  const a = hash3i(xi, yi, zi, seed) + (hash3i(xi + 1, yi, zi, seed) - hash3i(xi, yi, zi, seed)) * u;
  const b = hash3i(xi, yi + 1, zi, seed) + (hash3i(xi + 1, yi + 1, zi, seed) - hash3i(xi, yi + 1, zi, seed)) * u;
  const c = hash3i(xi, yi, zi + 1, seed) + (hash3i(xi + 1, yi, zi + 1, seed) - hash3i(xi, yi, zi + 1, seed)) * u;
  const d = hash3i(xi, yi + 1, zi + 1, seed) + (hash3i(xi + 1, yi + 1, zi + 1, seed) - hash3i(xi, yi + 1, zi + 1, seed)) * u;
  const ab = a + (b - a) * v, cd = c + (d - c) * v;
  return 2 * (ab + (cd - ab) * w) - 1;
}
function fbm3(x, y, z, octaves, seed) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) { sum += amp * noise3(x * freq, y * freq, z * freq, seed + i * 17); norm += amp; amp *= 0.5; freq *= 2.03; }
  return sum / norm;
}
function lap(x, y, z, h) {
  return (phi(x + h, y, z) + phi(x - h, y, z) + phi(x, y + h, z) + phi(x, y - h, z) + phi(x, y, z + h) + phi(x, y, z - h)) / 6 - phi(x, y, z);
}
const H1 = 0.42, H2 = 1.5;
const c1 = new Float32Array(L[0].count), c2 = new Float32Array(L[0].count);
for (let i = 0; i < L[0].count; i++) { const x = L[0].pos[i * 3], y = L[0].pos[i * 3 + 1], z = L[0].pos[i * 3 + 2]; c1[i] = lap(x, y, z, H1); c2[i] = lap(x, y, z, H2); }
const pct = (a, q) => { const s = Float32Array.from(a).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const ST = { h1: H1, h2: H2, med1: pct(c1, 0.5), span1: pct(c1, 0.95) - pct(c1, 0.05), med2: pct(c2, 0.5), span2: pct(c2, 0.95) - pct(c2, 0.05), bias: 0.55, k1: 0.27, k2: 0.17, kf: 0.08, freq: 0.2, seed: 91 };
const baseOf = (x, y, z) => {
  const n1 = clamp((lap(x, y, z, ST.h1) - ST.med1) / ST.span1 * 2, -1, 1), n2 = clamp((lap(x, y, z, ST.h2) - ST.med2) / ST.span2 * 2, -1, 1);
  return clamp(ST.bias + ST.k1 * n1 + ST.k2 * n2 + ST.kf * fbm3(x * ST.freq, y * ST.freq, z * ST.freq, 4, ST.seed), 0, 1);
};
log('凸度统计：细尺度 5%/50%/95% =', pct(c1, 0.05).toFixed(4), pct(c1, 0.5).toFixed(4), pct(c1, 0.95).toFixed(4), ' 粗尺度', pct(c2, 0.05).toFixed(4), pct(c2, 0.5).toFixed(4), pct(c2, 0.95).toFixed(4));
const BASE = L.map((l) => {
  const b = new Uint8Array(l.count);
  for (let i = 0; i < l.count; i++) b[i] = Math.round(255 * baseOf(l.pos[i * 3], l.pos[i * 3 + 1], l.pos[i * 3 + 2]));
  return b;
});
{ let lo2 = 0, hi2 = 0; for (let k = 0; k < BASE[0].length; k++) { if (BASE[0][k] < 77) lo2++; if (BASE[0][k] > 204) hi2++; } log('承载强度基线：松散占比', (lo2 / BASE[0].length).toFixed(3), '硬岩占比', (hi2 / BASE[0].length).toFixed(3)); }

// ───────────── 8. 写出「JSON 头 + 二进制块」 ─────────────

// 文件布局：'TWAS' | u32 头长度 | JSON 头（补齐到 4 字节）| 二进制区（块偏移相对二进制区起点，均 4 字节对齐）
const chunks = [];
let off = 0;
const push = (ta) => {
  const o = off;
  chunks.push(Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength)); off += ta.byteLength;
  const pad = (4 - (off % 4)) % 4;
  if (pad) { chunks.push(Buffer.alloc(pad)); off += pad; }
  return o;
};
const head = { version: 1, longAxis: LONG, scale: S, bbox: { min: bb.min.toArray(), max: bb.max.toArray() }, strength: ST, lods: [], sdf: null };
L.forEach((l, i) => {
  const n16 = new Int16Array(l.count * 4);
  for (let v = 0; v < l.count; v++) {
    for (let c = 0; c < 3; c++) n16[v * 4 + c] = Math.round(clamp(l.nrm[v * 3 + c], -1, 1) * 32767);
  }
  const idx = l.count > 65535 ? l.idx : Uint16Array.from(l.idx);
  head.lods.push({ vertexCount: l.count, indexCount: l.idx.length, index32: l.count > 65535, pos: push(l.pos), nrm: push(n16), ao: push(AO[i]), base: push(BASE[i]), idx: push(idx) });
});
head.sdf = { origin: org.toArray(), cell: CELL, dims, quant: QUANT, clamp: CLAMP, offset: push(sdf) };
let hj = Buffer.from(JSON.stringify(head), 'utf8');
const hpad = (4 - (hj.length % 4)) % 4;
if (hpad) hj = Buffer.concat([hj, Buffer.alloc(hpad, 0x20)]);
const pre = Buffer.alloc(8);
pre.write('TWAS', 0, 'ascii'); pre.writeUInt32LE(hj.length, 4);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, Buffer.concat([pre, hj, ...chunks]));
log('已写出', outPath, (fs.statSync(outPath).size / 1048576).toFixed(2), 'MB');

