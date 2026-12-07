// 目标小行星（近地小行星）：形状与结构取自离线生成的三维模型（抽稀三档 + 烘焙符号距离场），
// 表面材质与贴图全部由代码生成（中性灰、拼块状明暗斑驳、零星亮小点、细颗粒、硬阴影）。
// 碰撞、激光测距、采样点评估都用距离场（三线性插值 + 球面步进），不再用解析 CSG。
import * as THREE from 'three';
import { CONFIG, OMEGA } from './config.js';
import { clamp, lerp, fbm3, mulberry32, gauss, DEG } from './util.js';
import { makeAsteroidSurface } from './textures.js';

// ───────────── 资产读取 ─────────────
// assets/asteroid.bin 由离线脚本 build_asteroid.mjs 生成：'TWAS' | u32 头长度 | JSON 头 | 二进制块（块偏移均 4 字节对齐）。
// 用 XMLHttpRequest 而不是 fetch：双击 index.html（file://）配合启动脚本的 --allow-file-access-from-files 时，
// fetch 不支持 file: 协议，XHR 可以。
function loadBinary(url, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url, true);
    x.responseType = 'arraybuffer';
    x.onprogress = (e) => { if (onProgress) onProgress(e.loaded, e.lengthComputable ? e.total : 0); };
    x.onload = () => { if (x.response && (x.status === 200 || x.status === 0)) resolve(x.response); else reject(new Error('HTTP ' + x.status)); };
    x.onerror = () => reject(new Error('无法读取 ' + url));
    x.send();
  });
}
// 让出一帧：14 MB 模型的解析与几何 / 材质生成是同步重活，先让欢迎页把「加载到哪一步」画出来再开工。
const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
function parseAsset(buf) {
  const dv = new DataView(buf);
  if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== 'TWAS') throw new Error('小行星资产文件格式不对');
  const hl = dv.getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
  return { buf, head, base: 8 + hl };
}

// ───────────── 符号距离场 ─────────────
// 体素网格（0.28 m），int16 量化到 0.1 mm，钳制在 ±3.2 m；约定：外部为正、内部为负。
// 网格外（离表面 3.5 m 以上）用包围椭球的一阶距离估计代替：只可能偏小，足够巡航阶段与步进起始使用。
class DistanceField {
  constructor(buf, base, info, bbox) {
    this.nx = info.dims[0]; this.ny = info.dims[1]; this.nz = info.dims[2];
    this.data = new Int16Array(buf, base + info.offset, this.nx * this.ny * this.nz);
    this.ox = info.origin[0]; this.oy = info.origin[1]; this.oz = info.origin[2];
    this.cell = info.cell; this.inv = 1 / info.cell; this.quant = info.quant; this.clamp = info.clamp;
    this.maxX = this.ox + (this.nx - 1) * this.cell; this.maxY = this.oy + (this.ny - 1) * this.cell; this.maxZ = this.oz + (this.nz - 1) * this.cell;
    this.cx = (bbox.min[0] + bbox.max[0]) / 2; this.cy = (bbox.min[1] + bbox.max[1]) / 2; this.cz = (bbox.min[2] + bbox.max[2]) / 2;
    this.rx = (bbox.max[0] - bbox.min[0]) / 2; this.ry = (bbox.max[1] - bbox.min[1]) / 2; this.rz = (bbox.max[2] - bbox.min[2]) / 2;
  }
  phi(x, y, z) {
    const fx = (x - this.ox) * this.inv, fy = (y - this.oy) * this.inv, fz = (z - this.oz) * this.inv;
    if (fx < 0 || fy < 0 || fz < 0) return this.far(x, y, z);
    const i = fx | 0, j = fy | 0, k = fz | 0, nx = this.nx, ny = this.ny;
    if (i >= nx - 1 || j >= ny - 1 || k >= this.nz - 1) return this.far(x, y, z);
    const u = fx - i, v = fy - j, w = fz - k, D = this.data;
    const o = i + nx * (j + ny * k), p = o + nx * ny;
    const a = D[o] + (D[o + 1] - D[o]) * u, b = D[o + nx] + (D[o + nx + 1] - D[o + nx]) * u;
    const c = D[p] + (D[p + 1] - D[p]) * u, d = D[p + nx] + (D[p + nx + 1] - D[p + nx]) * u;
    const ab = a + (b - a) * v, cd = c + (d - c) * v;
    return (ab + (cd - ab) * w) * this.quant;
  }
  far(x, y, z) {
    const ex = (x - this.cx) / this.rx, ey = (y - this.cy) / this.ry, ez = (z - this.cz) / this.rz;
    const l = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (l <= 1.0001) return this.clamp;
    const g = Math.sqrt((ex / this.rx) ** 2 + (ey / this.ry) ** 2 + (ez / this.rz) ** 2) / l;
    return Math.max(this.clamp, (l - 1) / g);
  }
  // 归一化梯度（指向外部），步长 h 的中心差分
  grad(x, y, z, h, out) {
    const gx = this.phi(x + h, y, z) - this.phi(x - h, y, z), gy = this.phi(x, y + h, z) - this.phi(x, y - h, z), gz = this.phi(x, y, z + h) - this.phi(x, y, z - h);
    const l = Math.hypot(gx, gy, gz);
    if (l > 1e-9) { out.nx = gx / l; out.ny = gy / l; out.nz = gz / l; } else { out.nx = 0; out.ny = 1; out.nz = 0; }
  }
  // 拉普拉斯量（凸起为正、凹陷为负）：(六邻域均值 − 中心) ≈ (h²/6)·∇²φ
  lap(x, y, z, h) {
    return (this.phi(x + h, y, z) + this.phi(x - h, y, z) + this.phi(x, y + h, z) + this.phi(x, y - h, z) + this.phi(x, y, z + h) + this.phi(x, y, z - h)) / 6 - this.phi(x, y, z);
  }
}

// 射线与距离场网格包围盒求交，结果写入 _clip.t0 / _clip.t1
const _clip = { lo: [0, 0, 0], hi: [0, 0, 0], t0: 0, t1: 0 };
function clipBox(ox, oy, oz, dx, dy, dz) {
  let t0 = 0, t1 = Infinity;
  for (let k = 0; k < 3; k++) {
    const o = k === 0 ? ox : k === 1 ? oy : oz, d = k === 0 ? dx : k === 1 ? dy : dz, lo = _clip.lo[k], hi = _clip.hi[k];
    if (Math.abs(d) < 1e-12) { if (o < lo || o > hi) return false; continue; }
    let a = (lo - o) / d, b = (hi - o) / d;
    if (a > b) { const s = a; a = b; b = s; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }
  _clip.t0 = t0; _clip.t1 = t1;
  return true;
}

// ───────────── 着色器片段（注入到 MeshStandardMaterial） ─────────────
// 三平面投影，不依赖 UV；两级贴图：细尺度（2.4 m 周期：麻点、凹坑、碎石、细颗粒）+ 拼块斑驳（17 m 周期）；
// 再叠加逐顶点的环境遮蔽（凹处与碎石堆偏暗）与承载强度（伪彩色载荷用）。
const FRAG_PARS = `
uniform sampler2D uDetailNormal; uniform sampler2D uDetailRough; uniform sampler2D uDetailColor; uniform sampler2D uPatch;
uniform float uTile; uniform float uPatchTile; uniform float uNormalScale; uniform float uFalseColor; uniform vec3 uDark;
uniform float uThermal; uniform vec3 uSunObj; uniform mat3 uModelRot;
varying float vStrength; varying float vAO; varying vec3 vObjPos; varying vec3 vObjNormal;
vec3 twObjN; vec3 twW;
// 多光谱伪彩色：松散(蓝) → 适宜(青绿/黄) → 硬岩(红)
vec3 twFalseColor(float s) {
  vec3 c0 = vec3(0.10, 0.25, 0.95), c1 = vec3(0.10, 0.85, 0.75), c2 = vec3(0.95, 0.90, 0.15), c3 = vec3(0.95, 0.15, 0.10);
  float t = clamp(s, 0.0, 1.0) * 3.0;
  return t < 1.0 ? mix(c0, c1, t) : (t < 2.0 ? mix(c1, c2, t - 1.0) : mix(c2, c3, t - 2.0));
}
// 热辐射伪彩色（铁红配色）：t = 0 约 150 K（阴影），t = 1 约 340 K（正对太阳）
vec3 twThermal(float t) {
  vec3 a = vec3(0.03, 0.01, 0.22), b = vec3(0.62, 0.06, 0.42), c = vec3(0.96, 0.42, 0.08), d = vec3(1.0, 0.95, 0.45);
  return t < 0.33 ? mix(a, b, t / 0.33) : (t < 0.66 ? mix(b, c, (t - 0.33) / 0.33) : mix(c, d, (t - 0.66) / 0.34));
}
vec4 twTri(sampler2D t, vec3 p) { return texture2D(t, p.zy) * twW.x + texture2D(t, p.xz) * twW.y + texture2D(t, p.xy) * twW.z; }
// 坐标轴循环置换（zxy）后的三平面投影：投影面跟着换，权重也必须跟着换。
// 【陷阱】只换坐标不换权重，某个朝向就会拿「法线方向」当贴图坐标，整张贴图沿表面被拉成无限长的条纹。
vec4 twTriZ(sampler2D t, vec3 p) { return texture2D(t, p.zy) * twW.z + texture2D(t, p.xz) * twW.x + texture2D(t, p.xy) * twW.y; }
`;
const FRAG_MAP = `
{
  // 投影权重用屏幕导数得到的「几何法线」（每个三角形内恒定）：折痕两侧各自用同一套投影，不会出现拉伸条纹
  vec3 faceN = normalize(cross(dFdx(vObjPos), dFdy(vObjPos)));
  if (dot(faceN, vObjNormal) < 0.0) faceN = -faceN;
  vec3 w = pow(abs(faceN), vec3(4.0)); twW = w / (w.x + w.y + w.z);
  // 法线里掺三成几何法线：保留扫描模型的大起伏，同时让分米级的棱面重新变得清晰
  twObjN = normalize(mix(normalize(vObjNormal), faceN, 0.3));
  vec4 dc = twTri(uDetailColor, vObjPos * uTile);
  vec4 pa = twTri(uPatch, vObjPos * uPatchTile);
  vec4 pb = twTriZ(uPatch, vObjPos.zxy * (uPatchTile * 2.3) + vec3(0.37, 0.11, 0.73));    // 第二套尺度与朝向，打散重复感
  float blk = 0.62 * pa.r + 0.38 * pb.r;                // 拼块状斑驳（0.5 为均值）
  float cloud = 0.6 * pa.g + 0.4 * pb.g;                // 中尺度云斑
  // 亮小点：极小的反光颗粒 + 较大的亮色岩屑。岩屑必须按投影权重混合：
  // 【陷阱】若取 max(pa.b, pb.b)，斜面上的岩屑会被权重很小的那个投影拉成长条白斑。
  float spots = max(dc.a, 0.85 * (0.6 * pa.b + 0.4 * pb.b));
  float tone = 0.76 + 0.46 * (blk - 0.5) + 0.26 * (cloud - 0.5) + 1.1 * (dc.r - 0.9);
  tone *= mix(0.50, 1.0, smoothstep(0.30, 0.92, vAO));  // 凹处与碎石堆偏暗
  diffuseColor.rgb = mix(uDark, diffuseColor.rgb, clamp(tone, 0.0, 1.5)) * (1.0 + 2.4 * spots);
  if (uFalseColor > 0.0) diffuseColor.rgb = mix(diffuseColor.rgb, twFalseColor(vStrength), uFalseColor);
}`;
const FRAG_ROUGH = `
float roughnessFactor = roughness;
{
  roughnessFactor = clamp(twTri(uDetailRough, vObjPos * uTile).g, 0.0, 1.0);
}`;
const FRAG_NORMAL = `
{
  vec3 uvw = vObjPos * uTile;
  vec3 tx = texture2D(uDetailNormal, uvw.zy).xyz * 2.0 - 1.0;
  vec3 ty = texture2D(uDetailNormal, uvw.xz).xyz * 2.0 - 1.0;
  vec3 tz = texture2D(uDetailNormal, uvw.xy).xyz * 2.0 - 1.0;
  tx.xy *= uNormalScale; ty.xy *= uNormalScale; tz.xy *= uNormalScale;
  tx = vec3(tx.xy + twObjN.zy, abs(tx.z) * twObjN.x);
  ty = vec3(ty.xy + twObjN.xz, abs(ty.z) * twObjN.y);
  tz = vec3(tz.xy + twObjN.xy, abs(tz.z) * twObjN.z);
  vec3 objN = normalize(tx.zyx * twW.x + ty.xzy * twW.y + tz.xyz * twW.z);
  normal = normalize(mat3(viewMatrix) * (uModelRot * objN));   // objN 是本体坐标系的法线，必须先乘上小行星当前的自转姿态
}`;
const FRAG_EMISSIVE = `
totalEmissiveRadiance += twFalseColor(vStrength) * 0.10 * uFalseColor;
if (uThermal > 0.0) {
  float mu = max(0.0, dot(normalize(vObjNormal), uSunObj));
  float tt = pow(mu, 0.25);
  totalEmissiveRadiance += twThermal(tt) * (0.05 + 0.5 * tt) * (0.8 + 0.2 * vStrength) * uThermal;
  diffuseColor.rgb *= 1.0 - 0.8 * uThermal;
}`;

// 临时结果对象，避免在热循环里分配内存
const _m4 = new THREE.Matrix4();
const _ro = { nx: 0, ny: 1, nz: 0, face: -1 };
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _v4 = new THREE.Vector3();
// 坡度采样用的 8 个切平面方向（1 m 邻域）
const RELIEF = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]];

export class Asteroid {
  // 异步工厂：先读取模型资产，再构造
  static async create(opts = {}) {
    const url = new URL(CONFIG.asteroid.asset, document.baseURI).href, cb = opts.onProgress;
    const buf = await loadBinary(url, (l, t) => cb && cb('load', l, t));
    await nextPaint();                                             // 先画「正在生成…」再进同步重活
    if (cb) cb('build');
    await nextPaint();
    return new Asteroid(parseAsset(buf), opts);
  }
  // 画质档位的细分级别 → LOD 档位（7 → 33 万三角形，6 → 8.2 万，5 → 2 万）
  static levelToLod(level) { return level >= 7 ? 0 : level >= 6 ? 1 : 2; }

  constructor(asset, opts = {}) {
    const A = CONFIG.asteroid, H = asset.head;
    this.head = H;
    this.level = opts.level ?? A.meshLevel;
    this.mu = A.mu;
    this.omega = OMEGA;
    // 自转模型：世界系里绕 +Y 匀速自转；本体短轴相对自转轴倾斜 spinTiltDeg，
    // 于是长轴在自转中像陀螺一样微微进动 —— 这就是「带一点非主轴翻滚」。
    this.spinAxis = new THREE.Vector3(0, 1, 0);
    this.tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), A.spinTiltDeg * DEG);
    this.phase0 = A.spinPhaseDeg * DEG;
    this.omegaBody = new THREE.Vector3(0, 1, 0).applyQuaternion(this.tilt.clone().invert()).multiplyScalar(OMEGA);
    this.spinAxisBody = this.omegaBody.clone().normalize();
    this.attachRho = A.attachRho;
    this.field = new DistanceField(asset.buf, asset.base, H.sdf, H.bbox);
    this.st = H.strength;
    this.bbox = new THREE.Box3(new THREE.Vector3(...H.bbox.min), new THREE.Vector3(...H.bbox.max));
    _clip.lo = [this.field.ox, this.field.oy, this.field.oz];
    _clip.hi = [this.field.maxX, this.field.maxY, this.field.maxZ];
    this.group = new THREE.Group();
    this.group.name = 'asteroid';
    this.sunDirWorld = new THREE.Vector3(...CONFIG.render.sunDir).normalize();
    this._q = new THREE.Quaternion();
    this._initSites();
    this.material = this.makeMaterial();
    this.lodGeos = H.lods.map((info) => this.buildGeometry(asset, info));
    this.lodIndex = Asteroid.levelToLod(this.level);
    this.mesh = new THREE.Mesh(this.lodGeos[this.lodIndex], this.material);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.group.add(this.mesh);
    this.rocks = this.buildRocks();
    for (const m of this.rocks) this.group.add(m);
    this.buildAttachRings();
    this._far = false;
  }

  // 由资产里的顶点 / 索引建 BufferGeometry；承载强度 = 烘焙基线 + 三个命名采样点的设计值
  buildGeometry(asset, info) {
    const { buf, base } = asset, n = info.vertexCount;
    const pos = new Float32Array(buf, base + info.pos, n * 3), nrm = new Int16Array(buf, base + info.nrm, n * 4);
    const ao = new Uint8Array(buf, base + info.ao, n), bs = new Uint8Array(buf, base + info.base, n);
    const n3 = new Float32Array(n * 3), st = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      n3[i * 3] = nrm[i * 4] / 32767; n3[i * 3 + 1] = nrm[i * 4 + 1] / 32767; n3[i * 3 + 2] = nrm[i * 4 + 2] / 32767;
      st[i] = this._withAnchors(bs[i] / 255, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(n3, 3));
    g.setAttribute('aAO', new THREE.BufferAttribute(ao, 1, true));
    g.setAttribute('aStrength', new THREE.BufferAttribute(st, 1));
    const idx = info.index32 ? new Uint32Array(buf, base + info.idx, info.indexCount) : new Uint16Array(buf, base + info.idx, info.indexCount);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere(); g.computeBoundingBox();
    return g;
  }

  // ── 运动学：本体坐标 ↔ 世界坐标 ──
  quatAt(tSim, out = this._q) {
    out.setFromAxisAngle(this.spinAxis, this.phase0 + this.omega * tSim);
    return out.multiply(this.tilt);
  }
  setTime(tSim) {
    this.quatAt(tSim, this.group.quaternion);
    // 太阳方向在本体坐标系里的分量（热谱伪彩色用）
    this.uniforms.uSunObj.value.copy(this.sunDirWorld).applyQuaternion(this._q.copy(this.group.quaternion).invert());
    // 细节法线在本体坐标系里，变换到世界系必须乘上小行星当前的自转姿态。
    // 【陷阱】漏掉这一步，细节明暗既不随自转变化，初始还差一个自转相位（等于把太阳方向钉死在星体上）。
    this.uniforms.uModelRot.value.setFromMatrix4(_m4.makeRotationFromQuaternion(this.group.quaternion));
  }
  toWorld(vBody, tSim, out) { return out.copy(vBody).applyQuaternion(this.quatAt(tSim, this._q)); }
  toBody(vWorld, tSim, out) { return out.copy(vWorld).applyQuaternion(this.quatAt(tSim, this._q).invert()); }
  // 表面点速度（世界系）= ω × r
  surfaceVelWorld(pWorld, out) { return out.crossVectors(this.spinAxis, pWorld).multiplyScalar(this.omega); }
  // 距自转轴的距离（决定离心加速度 ω²ρ 与「可附着区」）
  rhoOf(pBody) {
    const k = pBody.dot(this.spinAxisBody);
    return Math.sqrt(Math.max(0, pBody.lengthSq() - k * k));
  }

  // ── 碰撞与测距：距离场 ──
  // 符号距离（米）：实体内部为正（穿透深度），外部为负（到表面的距离）。out.n* 为指向实体外部的法向。
  // 供接触求解使用：半径 r 的球在 sd > -r 时发生接触。
  sd(px, py, pz, out) {
    const f = this.field;
    const d = f.phi(px, py, pz);
    f.grad(px, py, pz, f.cell * 0.5, out);
    out.face = -1;
    return -d;
  }
  insideSolid(x, y, z) { return this.field.phi(x, y, z) < 0; }
  // 射线求交（激光测距 / 采样机构 / 鼠标点选）。o、d 为本体坐标，d 归一化。返回命中距离，未命中返回 Infinity。
  // 球面步进：每一步走「当前点到表面的距离」，不会穿过实体；插值误差导致步进过头时，用二分找回真正的表面。
  // 【陷阱】起点可能已经压在表层里（采样头压入风化层）：此时表面就在脚下，直接返回 0；
  // 否则激光测距会漏掉眼前的表面、改为命中十几米外的背面，读数瞬间从 0 跳到 15 m。
  raycast(ox, oy, oz, dx, dy, dz, out) {
    const f = this.field;
    if (!clipBox(ox, oy, oz, dx, dy, dz)) return Infinity;
    let t = _clip.t0, p = f.phi(ox + dx * t, oy + dy * t, oz + dz * t);
    if (p < 0) { if (out) f.grad(ox, oy, oz, f.cell * 0.5, out); return 0; }
    let prev = t;
    for (let s = 0; s < 400 && p >= 0.004; s++) {
      prev = t;
      t += Math.max(p * 0.85, 0.012);
      if (t > _clip.t1) return Infinity;
      p = f.phi(ox + dx * t, oy + dy * t, oz + dz * t);
    }
    if (p >= 0.004) return Infinity;                        // 贴着表面掠过的射线：步数用完仍未命中
    let a = prev, b = t;
    for (let k = 0; k < 14; k++) {
      const m = (a + b) * 0.5;
      if (f.phi(ox + dx * m, oy + dy * m, oz + dz * m) > 0) a = m; else b = m;
    }
    const th = (a + b) * 0.5;
    if (out) f.grad(ox + dx * th, oy + dy * th, oz + dz * th, f.cell * 0.5, out);
    return th;
  }

  // ── 表层「承载强度」：0 = 极松散，1 = 硬岩 ──
  // 基线由地形起伏决定：凸起（碎石、露头）偏硬，凹陷（洼地、缝隙）偏松散；再叠加低频噪声与三个命名采样点的设计值。
  // 勘察阶段用多光谱 / 雷达 / 热谱读它；附着采样时决定锚固机构扎不扎得进、拔不拔得出。
  strengthAt(x, y, z) { return this._withAnchors(this._baseStrength(x, y, z), x, y, z); }
  // 基线（不含采样点设计值）：与离线烘焙的逐顶点属性用同一套公式
  _baseStrength(x, y, z) {
    const f = this.field, S = this.st;
    const n1 = clamp((f.lap(x, y, z, S.h1) - S.med1) / S.span1 * 2, -1, 1), n2 = clamp((f.lap(x, y, z, S.h2) - S.med2) / S.span2 * 2, -1, 1);
    return clamp(S.bias + S.k1 * n1 + S.k2 * n2 + S.kf * fbm3(x * S.freq, y * S.freq, z * S.freq, 4, S.seed), 0, 1);
  }
  _withAnchors(s, x, y, z) {
    const A = this.siteAnchors;
    s = lerp(s, 0.60, gauss(Math.hypot(x - A[0].x, y - A[0].y, z - A[0].z), 2.3));     // A：适宜
    s = lerp(s, 0.14, gauss(Math.hypot(x - A[1].x, y - A[1].y, z - A[1].z), 2.2));     // B：太松散，附着力不够
    s = lerp(s, 0.95, gauss(Math.hypot(x - A[2].x, y - A[2].y, z - A[2].z), 2.2));     // C：硬岩露头，钻不进去
    return clamp(s, 0, 1);
  }

  // 把任意点拉到表面上（沿梯度迭代）
  _project(p) {
    const f = this.field;
    for (let k = 0; k < 10; k++) {
      const d = f.phi(p.x, p.y, p.z);
      if (Math.abs(d) < 0.004) break;
      f.grad(p.x, p.y, p.z, f.cell * 0.5, _ro);
      p.addScaledVector(_v4.set(_ro.nx, _ro.ny, _ro.nz), -d);
    }
    return p;
  }
  // 平滑后的表面法向（步长 h 的中心差分：h 越大越平滑）
  _smoothNormal(p, h = 1.0) {
    this.field.grad(p.x, p.y, p.z, h, _ro);
    return new THREE.Vector3(_ro.nx, _ro.ny, _ro.nz);
  }
  // 1 m 邻域内相对切平面的最大起伏（米）
  _relief(pos, n) {
    const t1 = _v1.set(1, 0, 0).cross(n);
    if (t1.lengthSq() < 1e-4) t1.set(0, 0, 1).cross(n);
    t1.normalize();
    const t2 = _v2.crossVectors(n, t1);
    let maxH = 0;
    for (let k = 0; k < 8; k++) {
      const q = this._project(_v3.copy(pos).addScaledVector(t1, RELIEF[k][0]).addScaledVector(t2, RELIEF[k][1]));
      maxH = Math.max(maxH, Math.abs(_v4.subVectors(q, pos).dot(n)));
    }
    return maxH;
  }
  // 在候选点里挑一个：'flat' 最平坦，'loose' 最凹陷，'hard' 最凸起
  _pick(list, mode) {
    let best = null, bv = mode === 'hard' ? -Infinity : Infinity;
    for (const p of list) {
      if (!p) continue;
      const v = mode === 'flat' ? this._relief(p, this._smoothNormal(p)) : this.field.lap(p.x, p.y, p.z, this.st.h2);
      if (mode === 'hard' ? v > bv : v < bv) { bv = v; best = p; }
    }
    return best;
  }

  // 预选采样点：北极帽上按 120° 间隔布置 A / B / C（距自转轴约 2.9 m，都在可附着区内），
  // 另在正面、背面与南极各选一个。A 适宜锚固，B 太松散，C 是硬岩露头 —— 附着采样在 B、C 会按设计失败。
  _initSites() {
    const sb = this.spinAxisBody;
    const e1 = new THREE.Vector3(1, 0, 0).cross(sb).normalize(), e2 = new THREE.Vector3().crossVectors(sb, e1);
    const down = (sgn, u, v) => {                           // 从极区上空沿自转轴向下打到表面
      const o = new THREE.Vector3().copy(sb).multiplyScalar(sgn * 60).addScaledVector(e1, u).addScaledVector(e2, v);
      const t = this.raycast(o.x, o.y, o.z, -sb.x * sgn, -sb.y * sgn, -sb.z * sgn, null);
      return t === Infinity ? null : o.addScaledVector(sb, -sgn * t);
    };
    this.poleN = down(1, 0, 0); this.poleS = down(-1, 0, 0);
    const cap = (sgn, ang, mode) => {
      const list = [];
      for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) {
        const u = 2.9 * Math.cos(ang) + a * 0.5, v = 2.9 * Math.sin(ang) + b * 0.5;
        if (Math.hypot(u, v) > 3.5) continue;
        list.push(down(sgn, u, v));
      }
      return this._pick(list, mode);
    };
    const face = (sgn, mode) => {                           // 正面（+Z，大片平滑面）与背面（−Z，碎石面）
      const list = [];
      for (let x = -10; x <= 10; x += 2) for (let y = -8; y <= 8; y += 2) {
        const t = this.raycast(x, y, sgn * 60, 0, 0, -sgn, null);
        list.push(t === Infinity ? null : new THREE.Vector3(x, y, sgn * (60 - t)));
      }
      return this._pick(list, mode);
    };
    const A = cap(1, 0, 'flat'), B = cap(1, 2.0944, 'loose'), C = cap(1, 4.1888, 'hard');
    this.siteAnchors = [A, B, C];
    const D = face(1, 'flat'), E = face(-1, 'hard'), F = cap(-1, 1.0, 'flat');
    this.namedSites = [
      { id: 'A', name: 'A · 北极主采样区', pos: A },
      { id: 'B', name: 'B · 北极松散区', pos: B },
      { id: 'C', name: 'C · 北极硬岩露头', pos: C },
      { id: 'D', name: 'D · 正面平坦区', pos: D },
      { id: 'E', name: 'E · 背面碎石区', pos: E },
      { id: 'F', name: 'F · 南极暗面', pos: F },
    ];
  }

  // 评估任意表面点的采样条件
  siteAt(pBody, sunDirBody = null) {
    const pos = this._project(pBody.clone());
    const n = this._smoothNormal(pos, 1.0);
    const maxH = this._relief(pos, n);
    const s = this.strengthAt(pos.x, pos.y, pos.z);
    const cls = s < 0.3 ? 'loose' : s > 0.8 ? 'hard' : 'good';
    const kPa = cls === 'loose' ? 5 + 60 * s : cls === 'good' ? 30 + 240 * (s - 0.3) : 400 + 2000 * (s - 0.8);
    const rho = this.rhoOf(pos);
    const site = {
      pos, normal: n, strength: s, strengthKPa: kPa, cls,
      slopeDeg: Math.atan(maxH) / DEG, rho, attachable: rho <= this.attachRho, inCave: false,
    };
    if (sunDirBody) site.lit = n.dot(sunDirBody) > 0.05;
    return site;
  }
  // ── 表岩屑：InstancedMesh（文档要求颗粒 / 尘埃必须用 InstancedMesh） ──
  // 碎石只撒在凸起、粗糙的区域（基线承载强度高的地方），命名采样点附近只放小碎石。
  buildRocks() {
    const A = CONFIG.asteroid, rnd = mulberry32(2026);
    // 三种低面数棱角碎石（非索引几何 → 面法线，棱角分明）
    const geos = [0, 1, 2].map((k) => {
      const g = new THREE.IcosahedronGeometry(1, 0), p = g.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
        const h = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + k * 4.1) * 43758.5453;
        const f = 0.62 + 0.55 * (h - Math.floor(h));
        p.setXYZ(i, x * f, y * f * 0.72, z * f);
      }
      g.computeVertexNormals();
      return g;
    });
    const mat = new THREE.MeshStandardMaterial({ color: CONFIG.materials.asteroid.base, roughness: 0.97, metalness: 0 });
    const per = Math.ceil(A.rockCount / geos.length);
    const meshes = geos.map((g) => new THREE.InstancedMesh(g, mat, per));
    const cnt = [0, 0, 0];
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), q2 = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0), n = new THREE.Vector3(), c = new THREE.Color();
    let placed = 0, guard = 0;
    while (placed < A.rockCount && guard++ < A.rockCount * 40) {
      const z = rnd() * 2 - 1, a = rnd() * Math.PI * 2, rr = Math.sqrt(1 - z * z);
      const dx = rr * Math.cos(a), dy = z, dz = rr * Math.sin(a);
      const t = this.raycast(dx * 60, dy * 60, dz * 60, -dx, -dy, -dz, _ro);
      if (t === Infinity) continue;
      p.set(dx * (60 - t), dy * (60 - t), dz * (60 - t));
      const rough = clamp((this._baseStrength(p.x, p.y, p.z) - 0.35) * 2.0, 0, 1);
      if (rnd() > 0.1 + 0.9 * rough) continue;                // 平滑面上碎石稀少
      const u = rnd();
      let size = 0.035 + 0.15 * u * u + (rnd() < 0.03 ? 0.25 + 0.55 * rnd() : 0);
      if (size > 0.18) for (const st of this.namedSites) if (st.pos.distanceTo(p) < 3.2) size = 0.05 + 0.08 * rnd();
      n.set(_ro.nx, _ro.ny, _ro.nz);
      q.setFromUnitVectors(up, n);
      q2.setFromAxisAngle(up, rnd() * Math.PI * 2);
      q.multiply(q2);
      s.set(size * (0.8 + 0.5 * rnd()), size * (0.6 + 0.4 * rnd()), size * (0.8 + 0.5 * rnd()));
      p.addScaledVector(n, -size * 0.18);
      m4.compose(p, q, s);
      const k = placed % geos.length;
      meshes[k].setMatrixAt(cnt[k], m4);
      c.setScalar(0.78 + 0.42 * rnd());
      meshes[k].setColorAt(cnt[k], c);
      cnt[k]++; placed++;
    }
    for (const m of meshes) {
      m.count = cnt[meshes.indexOf(m)];
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
      m.castShadow = m.receiveShadow = true;
      m.computeBoundingSphere();
    }
    return meshes;
  }

  // 「可附着区」色带：自转轴两侧 ρ = attachRho 的地表范围（沿自转轴向下打到表面）+ 自转轴线
  buildAttachRings() {
    const sb = this.spinAxisBody;
    const e1 = new THREE.Vector3(1, 0, 0).cross(sb).normalize(), e2 = new THREE.Vector3().crossVectors(sb, e1);
    const mat = new THREE.LineBasicMaterial({ color: 0x38ffb0, transparent: true, opacity: 0.5, depthWrite: false });
    const rings = new THREE.Group();
    for (const sgn of [1, -1]) {
      const pts = [];
      for (let i = 0; i < 240; i++) {
        const a = (i / 240) * Math.PI * 2;
        const o = new THREE.Vector3().copy(sb).multiplyScalar(sgn * 60).addScaledVector(e1, Math.cos(a) * this.attachRho).addScaledVector(e2, Math.sin(a) * this.attachRho);
        const t = this.raycast(o.x, o.y, o.z, -sb.x * sgn, -sb.y * sgn, -sb.z * sgn, _ro);
        if (t === Infinity) continue;
        pts.push(new THREE.Vector3(o.x - sb.x * sgn * t + _ro.nx * 0.3, o.y - sb.y * sgn * t + _ro.ny * 0.3, o.z - sb.z * sgn * t + _ro.nz * 0.3));
      }
      rings.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), mat));
    }
    const ax = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([this.poleN.clone().addScaledVector(sb, 5), this.poleS.clone().addScaledVector(sb, -5)]),
      new THREE.LineDashedMaterial({ color: 0x38ffb0, transparent: true, opacity: 0.28, dashSize: 0.5, gapSize: 0.4, depthWrite: false }));
    ax.computeLineDistances();
    rings.add(ax);
    this.attachRings = rings;
    this.group.add(rings);
  }

  setFalseColor(v) { this.uniforms.uFalseColor.value = v; }
  setThermal(v) { this.uniforms.uThermal.value = v; }
  // 切换近距网格细分级别（画质档位用）：7 → 33 万三角形，6 → 8.2 万，5 → 2 万
  setLevel(level) {
    this.level = level;
    this.lodIndex = Asteroid.levelToLod(level);
    if (!this._far) this.mesh.geometry = this.lodGeos[this.lodIndex];
  }
  setRingsVisible(v) { this.attachRings.visible = v; }
  // 远距用最低档网格（近距细节不糊、远距不吃性能）
  setLOD(far) {
    if (far === this._far) return;
    this._far = far;
    this.mesh.geometry = this.lodGeos[far ? 2 : this.lodIndex];
  }

  // ── 小行星材质：三平面投影的程序化贴图（法线 + 粗糙度 + 斑驳颜色 + 拼块），不用 UV、不用模型自带贴图 ──
  // 反照率很低（中性略暖的灰），粗糙度 0.92–1.0，无金属度、无环境反射：
  // 背光面只靠 ≤0.015 的环境光，所以明暗交界是刀切一样的硬边。
  makeMaterial() {
    const M = CONFIG.materials.asteroid;
    const tex = makeAsteroidSurface(1024, 7);
    const mat = new THREE.MeshStandardMaterial({ color: M.base, roughness: 1.0, metalness: M.metalness });
    const u = {
      uDetailNormal: { value: tex.normalMap }, uDetailRough: { value: tex.roughMap }, uDetailColor: { value: tex.colorMap }, uPatch: { value: tex.patchMap },
      uTile: { value: 1 / 2.4 }, uPatchTile: { value: 1 / 17 }, uNormalScale: { value: 1.0 }, uFalseColor: { value: 0 }, uDark: { value: new THREE.Color(M.dark) },
      uThermal: { value: 0 }, uSunObj: { value: new THREE.Vector3(0, 1, 0) }, uModelRot: { value: new THREE.Matrix3() },
    };
    this.uniforms = u;
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, u);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aStrength;\nattribute float aAO;\nvarying float vStrength;\nvarying float vAO;\nvarying vec3 vObjPos;\nvarying vec3 vObjNormal;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvStrength = aStrength;\nvAO = aAO;\nvObjPos = position;\nvObjNormal = normal;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
        .replace('#include <map_fragment>', FRAG_MAP)
        .replace('#include <roughnessmap_fragment>', FRAG_ROUGH)
        .replace('#include <normal_fragment_maps>', FRAG_NORMAL)
        .replace('#include <emissivemap_fragment>', FRAG_EMISSIVE);
    };
    mat.customProgramCacheKey = () => 'tw-asteroid';
    return mat;
  }

}

