// 探测器：全部由程序化几何体拼接（零外部素材）。
// 整体观感以 ref-05 为准；材质细节以 ref-06 为准；采样机构与缓冲腿以 ref-04 为准。
// 本体坐标系：+Y 顶面（高增益天线一侧）；−Y 采样面（采样盘、机械臂、着陆腿伸出方向）；
// ±X 太阳翼展开轴；+Z 正面（返回舱嵌在这一面，见 ref-05）；−Z 尾部（主发动机与离子推力器）。
// 图上看不到的部位（背面喷口布置、传感器小盒、天线仰角）按结构逻辑推断，非实测。
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { clamp, lerp, smoothstep, makeCanvas } from './util.js';
import { makeMLI, makeSolarWing, makeBrushedMetal, makeDishRings, makeHeatShield, makeGlowSprite } from './textures.js';

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _d = new THREE.Vector3();
const BODY_APOTHEM = 1.25;                           // 八边形舱段对边距离的一半（对边 2.5 m）
const BODY_R = BODY_APOTHEM / Math.cos(Math.PI / 8);
const BODY_H = 2.2, DECK = BODY_H / 2;               // 顶面 y = +1.1，底面 y = −1.1
const WING_R = CONFIG.probe.wingRadius;              // 2.35 m（直径 4.7 m）
const WING_X = CONFIG.probe.wingSpan / 2 - WING_R;   // 翼盘中心到机体中轴的距离（翼展 15 m → 5.15 m）
const WING_Y = 0.18;
const DIHEDRAL = 6 * Math.PI / 180;                  // 上反角（ref-05：略有上反）
const HEAD_Y = CONFIG.probe.headY;                   // 采样头底面（激光测距零点）−1.45
export const ARM_REACH = 1.05;                       // 机械臂完全下探时，爪尖在采样头零平面下方的距离（m）

// 把一根「单位长度、沿 +Y」的杆件摆到 a→b 之间
function placeLink(mesh, a, b) {
  _d.subVectors(b, a);
  const len = _d.length() || 1e-6;
  mesh.position.copy(a).addScaledVector(_d, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, _d.multiplyScalar(1 / len));
  mesh.scale.set(1, len, 1);
}
const rod = (r, mat, seg = 12) => new THREE.Mesh(new THREE.CylinderGeometry(r, r, 1, seg), mat);
// 一根 a→b 的杆件几何体（不建 Mesh，供合并用）
function rodGeo(a, b, r, seg = 6) {
  const d = new THREE.Vector3().subVectors(b, a), len = d.length() || 1e-6;
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1, false);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, d.multiplyScalar(1 / len)));
  g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return g;
}
// 把若干几何体合并成一个（一次绘制调用）：一节桁架十几根杆件，不合并就是十几个 Mesh
function mergeGeos(list) {
  let nv = 0, ni = 0;
  for (const g of list) { nv += g.attributes.position.count; ni += g.index.count; }
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), idx = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const g of list) {
    pos.set(g.attributes.position.array, vo * 3);
    nor.set(g.attributes.normal.array, vo * 3);
    uv.set(g.attributes.uv.array, vo * 2);
    const ia = g.index.array;
    for (let k = 0; k < ia.length; k++) idx[io + k] = ia[k] + vo;
    vo += g.attributes.position.count; io += ia.length;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}
// 采样触手的一节桁架（局部坐标：y 从 0 顶到 −segLen 底）：4 根纵梁 + 4 根斜撑（金属）+ 顶框与中框（深色）
// flip 交替斜撑方向，相邻两节构成「之」字形网格（与实拍图里的桁架臂一致）
function bayGeos(segLen, h, flip) {
  const metal = [], dark = [];
  const c = [[h, h], [-h, h], [-h, -h], [h, -h]];
  for (let k = 0; k < 4; k++) {
    const x = c[k][0], z = c[k][1], x2 = c[(k + 1) % 4][0], z2 = c[(k + 1) % 4][1];
    metal.push(rodGeo(new THREE.Vector3(x, 0, z), new THREE.Vector3(x, -segLen, z), 0.015, 6));                                    // 纵梁
    dark.push(rodGeo(new THREE.Vector3(x, 0, z), new THREE.Vector3(x2, 0, z2), 0.012, 6));                                       // 顶框
    dark.push(rodGeo(new THREE.Vector3(x, -segLen * 0.5, z), new THREE.Vector3(x2, -segLen * 0.5, z2), 0.009, 6));                 // 中框
    const a = flip ? new THREE.Vector3(x, 0, z) : new THREE.Vector3(x2, 0, z2);
    const b = flip ? new THREE.Vector3(x2, -segLen, z2) : new THREE.Vector3(x, -segLen, z);
    metal.push(rodGeo(a, b, 0.009, 5));                                                                                           // 斜撑
  }
  return { metal: mergeGeos(metal), dark: mergeGeos(dark) };
}
const shadow = (m) => { m.castShadow = true; m.receiveShadow = true; return m; };

// 只含太阳方向中性辉光的环境贴图：给金属度 0.95 的隔热膜等探测器材质一点可反射的环境。
// 纯黑太空里金属若无任何可反射的环境会全黑；这里只有太阳一侧的白色辉光（无彩色），且只挂在探测器材质上，不照亮小行星。
export function makeSunEnv(renderer, sunDir) {
  const s = new THREE.Scene();
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: { sunDir: { value: sunDir.clone() } },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    // 太阳侧的大范围柔和辉光：中心亮、向外迅速衰减，背阳半球为 0（中性白，无彩色）
    fragmentShader: 'uniform vec3 sunDir; varying vec3 vDir; void main(){ float c = max(dot(normalize(vDir), sunDir), 0.0); float l = 0.9 * pow(c, 3.0) + 0.1 * pow(c, 0.6); gl_FragColor = vec4(vec3(l), 1.0); }',
  });
  s.add(new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), mat));
  const pm = new THREE.PMREMGenerator(renderer);
  const tex = pm.fromScene(s, 0.04).texture;
  pm.dispose();
  mat.dispose();
  return tex;
}

// 材质：参数照抄 config.js 里的材质规格表（开发文档 §2.1）
function buildMaterials(envMap) {
  const M = CONFIG.materials;
  const mli = makeMLI(1024, M.mli, 11), solar = makeSolarWing(2048, M.solar, 23), br = makeBrushedMetal(512, 31);
  const hs = makeHeatShield(256, M.capsule, 41);
  const env = { envMap, envMapIntensity: CONFIG.render.envFill };
  const envDim = { envMap, envMapIntensity: CONFIG.render.envFill * 0.35 };   // 非金属件只吃一点环境漫反射，保持背光面够黑
  const std = (o, e = env) => new THREE.MeshStandardMaterial({ ...e, ...o });
  return {
    // 多层隔热膜：金属度 0.95、粗糙度 0.30–0.45 逐块变化，全部来自贴图（ormMap 的 G / B 通道）
    mli: std({ map: mli.map, normalMap: mli.normalMap, normalScale: new THREE.Vector2(0.9, 0.9), roughnessMap: mli.ormMap, metalnessMap: mli.ormMap, roughness: 1, metalness: 1 }),
    solar: std({ map: solar.map, normalMap: solar.normalMap, metalness: M.solar.metalness, roughness: (M.solar.roughnessMin + M.solar.roughnessMax) / 2 }),
    solarBack: std({ color: M.solar.back, normalMap: solar.normalMap, metalness: 0.0, roughness: 0.72 }, envDim),
    metal: std({ color: M.metal.base, normalMap: br.normalMap, roughnessMap: br.roughMap, metalness: M.metal.metalness, roughness: 0.40 }),
    dark: std({ color: 0x2A2D32, metalness: 0.9, roughness: 0.46 }),                 // 阳极氧化深色件：关节环、喷口、馈源
    dish: std({ color: M.dish.base, roughnessMap: makeDishRings(256).roughMap, metalness: M.dish.metalness, roughness: 1.0, side: THREE.DoubleSide }, envDim),
    capsule: std({ color: M.capsule.side, metalness: M.capsule.sideMetalness, roughness: M.capsule.sideRoughness }, envDim),
    heat: std({ map: hs.map, roughnessMap: hs.roughMap, metalness: M.capsule.baseMetalness, roughness: 1.0 }, envDim),
    radiator: std({ color: M.radiator.base, metalness: M.radiator.metalness, roughness: M.radiator.roughness }, envDim),
    plate: std({ color: 0xC9CED4, normalMap: br.normalMap, roughnessMap: br.roughMap, metalness: 1.0, roughness: 0.36 }),   // 底面大直径银色采样盘
  };
}

export class Probe {
  constructor(envMap) {
    this.group = new THREE.Group();
    this.group.name = 'probe';
    this.mats = buildMaterials(envMap);
    this.glow = makeGlowSprite(128);
    this.thrust = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, main: 0, ion: false, press: false, gas: false };
    this.wingT = 0; this.legsT = 0; this.armT = 0; this.brushOn = false; this.wingBroken = 0;
    this.mainLevel = 0; this.time = 0;
    this._buildBody();
    this._buildTopDeck();
    this._buildCapsule();
    this._buildWings();
    this._buildBottom();
    this._buildThrusters();
    this._buildLights();
    this._buildContacts();
    this.deployWings(1); this.setLegs(0); this.setArmReach(0); this.setTentacle(0); this.setLid(1);
  }

  // ── 八边形舱段：整舱包覆金色多层隔热膜（ref-05：全身最抢眼的金色块面） ──
  _buildBody() {
    const m = this.mats, g = this.group;
    const side = new THREE.CylinderGeometry(BODY_R, BODY_R, BODY_H, 8, 1, true);
    side.rotateY(Math.PI / 8);                       // 让八个平面正对 ±X / ±Z 与四条斜边
    const uv = side.attributes.uv, per = 8 * 2 * BODY_R * Math.sin(Math.PI / 8);
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * per / 2, uv.getY(i) * BODY_H / 2);   // 贴图 2 m 一个周期
    const sideGeo = side.toNonIndexed();
    sideGeo.computeVertexNormals();                  // 非索引 → 八个面各自平直
    g.add(shadow(new THREE.Mesh(sideGeo, m.mli)));
    for (const s of [1, -1]) {
      const cap = new THREE.CircleGeometry(BODY_R, 8);
      cap.rotateZ(Math.PI / 8);
      cap.rotateX(-s * Math.PI / 2);
      const u = cap.attributes.uv;
      for (let i = 0; i < u.count; i++) u.setXY(i, u.getX(i) * BODY_R, u.getY(i) * BODY_R);
      g.add(shadow(new THREE.Mesh(cap, m.mli)));
    }
    // 散热板：四个斜向侧面各一块纯白板 —— 金色旁边的一块「视觉留白」
    for (let k = 0; k < 4; k++) {
      const th = Math.PI / 4 + k * Math.PI / 2;
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.86, 1.5, 0.035), m.radiator);
      p.position.set(Math.sin(th) * (BODY_APOTHEM + 0.02), 0.05, Math.cos(th) * (BODY_APOTHEM + 0.02));
      p.rotation.y = th;
      g.add(shadow(p));
    }
  }

  // ── 顶面：高增益天线（直径 1.5 m，中轴偏后）+ 样品容器（ref-06：带翻开盖子的银色圆柱） ──
  _buildTopDeck() {
    const m = this.mats, g = this.group;
    const dish = new THREE.Group();
    const pts = [];
    for (let i = 0; i <= 18; i++) { const r = 0.75 * i / 18; pts.push(new THREE.Vector2(r, r * r / 2.2)); }
    dish.add(shadow(new THREE.Mesh(new THREE.LatheGeometry(pts, 56), m.dish)));
    const feed = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, 0.14, 14), m.dark);
    feed.position.y = 0.55;
    dish.add(shadow(feed));
    for (let k = 0; k < 3; k++) {
      const a = k * Math.PI * 2 / 3 + 0.5, s = rod(0.012, m.dark, 8);
      placeLink(s, new THREE.Vector3(Math.cos(a) * 0.7, 0.223, Math.sin(a) * 0.7), new THREE.Vector3(Math.cos(a) * 0.04, 0.52, Math.sin(a) * 0.04));
      dish.add(shadow(s));
    }
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.11, 0.36, 16), m.metal);
    mast.position.y = -0.2;
    dish.add(shadow(mast));
    dish.position.set(0, DECK + 0.42, -0.52);
    dish.rotation.x = -0.32;                         // 碟面朝上略向后仰（推断，非实测）
    g.add(dish);
    const can = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.24, 24), m.plate);
    can.position.set(0, DECK + 0.12, 0.28);
    g.add(shadow(can));
    const lid = new THREE.Group();
    const lidM = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.02, 24), m.plate);
    lidM.position.set(0, 0.01, 0.14);
    lid.add(shadow(lidM));
    lid.position.set(0, DECK + 0.24, 0.14);
    g.add(lid);
    this.lid = lid;
  }

  // ── 返回舱：直径 0.75 m 的白色球锥体，嵌在机体正面（+Z），轴向竖直、大底深色朝下（ref-05） ──
  _buildCapsule() {
    const m = this.mats, g = this.group;
    const cap = new THREE.Group();
    const hs = [], wall = [];
    for (let i = 0; i <= 10; i++) { const t = i / 10; hs.push(new THREE.Vector2(0.375 * t, 0.085 * t * t)); }
    cap.add(shadow(new THREE.Mesh(new THREE.LatheGeometry(hs, 40), m.heat)));
    wall.push(new THREE.Vector2(0.375, 0.085), new THREE.Vector2(0.36, 0.13), new THREE.Vector2(0.13, 0.55), new THREE.Vector2(0.12, 0.57), new THREE.Vector2(0.0, 0.575));
    cap.add(shadow(new THREE.Mesh(new THREE.LatheGeometry(wall, 40), m.capsule)));
    cap.position.set(0, -0.12, BODY_APOTHEM + 0.02);
    cap.name = 'capsule';                             // 结局演出里按名字从探测器克隆体上摘下返回舱
    g.add(cap);
    this.capsule = cap;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.41, 0.035, 10, 40), m.dark);   // 嵌入口安装环（推断，非实测）
    ring.position.set(0, 0.17, BODY_APOTHEM + 0.015);
    g.add(shadow(ring));
  }

  // ── 两片直径 4.7 m 的圆形柔性太阳翼：水平伸杆接在机体两侧，略有上反（ref-05） ──
  _buildWings() {
    const m = this.mats, g = this.group;
    this.wings = [];
    for (const s of [1, -1]) {
      const root = new THREE.Group();
      root.position.set(s * BODY_APOTHEM, WING_Y, 0);
      const L = WING_X - BODY_APOTHEM;
      const main = rod(0.045, m.metal);
      placeLink(main, new THREE.Vector3(0, 0, 0), new THREE.Vector3(s * L, 0, 0));
      root.add(shadow(main));
      for (const yy of [0.62, -0.62]) {             // 两根斜撑，与主杆构成三角桁架
        const br = rod(0.02, m.metal, 8);
        placeLink(br, new THREE.Vector3(0, yy, 0), new THREE.Vector3(s * L * 0.92, 0, 0));
        root.add(shadow(br));
      }
      const hub = new THREE.Group();
      hub.position.set(s * L, 0, 0);
      const disc = new THREE.Group();
      const front = new THREE.CircleGeometry(WING_R, 72);
      front.rotateX(-Math.PI / 2);
      disc.add(shadow(new THREE.Mesh(front, m.solar)));
      const back = new THREE.CircleGeometry(WING_R, 72);
      back.rotateX(Math.PI / 2);
      back.translate(0, -0.012, 0);                  // 背面是浅灰白色基板
      disc.add(shadow(new THREE.Mesh(back, m.solarBack)));
      const rim = new THREE.Mesh(new THREE.TorusGeometry(WING_R, 0.016, 8, 72), m.metal);
      rim.rotation.x = Math.PI / 2;
      disc.add(shadow(rim));
      for (let k = 0; k < 8; k++) {                 // 背面的放射状支撑肋
        const a = k * Math.PI / 4, r = rod(0.012, m.metal, 6);
        placeLink(r, new THREE.Vector3(0, -0.03, 0), new THREE.Vector3(Math.cos(a) * WING_R * 0.98, -0.03, Math.sin(a) * WING_R * 0.98));
        disc.add(shadow(r));
      }
      const hubM = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.2, 0.12, 20), m.metal);
      hubM.position.y = -0.05;
      disc.add(shadow(hubM));
      hub.add(disc);
      root.add(hub);
      g.add(root);
      this.wings.push({ s, root, hub, disc, L });
    }
  }
  // 展开动画：t 从 0 到 1，带过冲与轻微弹性颤动
  deployWings(t) {
    this.wingT = t;
    const e = t >= 1 ? 1 : 1 - Math.exp(-5.5 * t) * Math.cos(11 * t);
    const wob = t >= 1 ? 0 : Math.exp(-3.5 * t) * Math.sin(17 * t) * 0.05;
    for (const w of this.wings) {
      const broken = this.wingBroken === w.s;
      w.hub.position.x = w.s * w.L * (broken ? 0.72 : lerp(0.12, 1, e));
      const k = lerp(0.1, 1, e);
      w.disc.scale.set(k, 1, k);
      w.disc.rotation.z = w.s * (broken ? -1.25 : DIHEDRAL + wob);   // 折断：翼盘耷拉下来
    }
  }

  // ── 底面：采样盘、触碰采样头、悬停机械臂、着陆缓冲腿、下压喷口 ──
  _buildBottom() {
    const m = this.mats, g = this.group;
    const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.78, 0.74, 0.05, 56), m.plate);   // 大直径圆形激励采样盘（ref-04）
    plate.position.y = -DECK - 0.025;
    g.add(shadow(plate));
    // 触碰采样头（ref-05：触碰时底部中央直杆）：中央直杆 + 盘状采样头，内含一对反向旋转毛刷
    const head = new THREE.Group();
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.3, 16), m.metal);
    stem.position.y = 0.19;
    head.add(shadow(stem));
    const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.24, 0.08, 36), m.plate);
    cup.position.y = 0.04;
    head.add(shadow(cup));
    const ringD = new THREE.Mesh(new THREE.TorusGeometry(0.265, 0.016, 8, 36), m.dark);
    ringD.rotation.x = Math.PI / 2;
    head.add(shadow(ringD));
    this.brushes = [];
    for (const s of [1, -1]) {
      const b = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.085, 0.03, 18), m.dark);
      b.position.set(s * 0.095, -0.012, 0);
      for (let k = 0; k < 6; k++) { const t = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.012, 0.012), m.metal); t.rotation.y = k * Math.PI / 6; b.add(t); }
      head.add(b);
      this.brushes.push({ mesh: b, dir: s });
    }
    for (let k = 0; k < 4; k++) {                   // 高压气瓶喷口
      const a = k * Math.PI / 2 + Math.PI / 4, nz = new THREE.Mesh(new THREE.ConeGeometry(0.02, 0.05, 10), m.dark);
      nz.position.set(Math.cos(a) * 0.2, -0.01, Math.sin(a) * 0.2);
      head.add(nz);
    }
    // 高速气体喷流（采样窗口内可见）：从四个喷口贴着地表向外喷，把表层颗粒吹起来
    this.gasJets = [];
    const gasGeo = new THREE.ConeGeometry(0.07, 0.55, 10, 1, true);
    gasGeo.translate(0, -0.275, 0);
    const gasMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.8, 1.95, 2.3), transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI / 2 + Math.PI / 4, j = new THREE.Mesh(gasGeo, gasMat);
      j.position.set(Math.cos(a) * 0.2, 0.0, Math.sin(a) * 0.2);
      j.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), new THREE.Vector3(Math.cos(a), -0.22, Math.sin(a)).normalize());
      j.visible = false;
      head.add(j);
      this.gasJets.push(j);
    }
    head.position.y = HEAD_Y;
    g.add(head);
    this.head = head;
    // 采样触手（触碰采样）：桁架式机械臂，从机腹沿 −Y 伸出，末端就是上面的采样头。
    // 每一节是一段刚性桁架，伸出时一节一节从机腹里滑出来（像伸缩桅杆），末端采样头跟着走。
    const segLen = 0.6, half = 0.14, nBay = 10;
    const bayA = bayGeos(segLen, half, false), bayB = bayGeos(segLen, half, true);
    this.tent = { segLen, n: nBay, bays: [], ext: 0 };
    for (let j = 0; j < nBay; j++) {
      const src = j & 1 ? bayB : bayA;
      const metal = shadow(new THREE.Mesh(src.metal, m.metal)), dark = shadow(new THREE.Mesh(src.dark, m.dark));
      metal.visible = dark.visible = false;
      g.add(metal, dark);
      this.tent.bays.push({ metal, dark });
    }
    // 悬停采样机械臂（ref-05：悬停时折线下探）：肩 → 肘 → 腕 → 爪刺末端
    this.arm = { S: new THREE.Vector3(-0.62, -DECK - 0.02, 0.28), L1: 0.82, L2: 0.82, E: new THREE.Vector3(), W: new THREE.Vector3(), T: new THREE.Vector3() };
    this.armLinks = [rod(0.035, m.metal), rod(0.03, m.metal)];
    this.armJoints = [];
    for (const l of this.armLinks) g.add(shadow(l));
    for (let k = 0; k < 3; k++) { const j = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.09, 14), m.dark); g.add(shadow(j)); this.armJoints.push(j); }
    const claw = new THREE.Group();
    const cb = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.065, 0.14, 14), m.metal);
    cb.position.y = 0.07;
    claw.add(shadow(cb));
    for (let k = 0; k < 3; k++) {
      const a = k * Math.PI * 2 / 3, prong = new THREE.Mesh(new THREE.ConeGeometry(0.012, 0.11, 8), m.dark);
      prong.position.set(Math.cos(a) * 0.045, -0.03, Math.sin(a) * 0.045);
      prong.rotation.x = Math.PI;
      claw.add(shadow(prong));
    }
    g.add(claw);
    this.armClaw = claw;
    // 着陆缓冲腿（ref-04：从四个斜角伸出）：细杆 + 缓冲筒 + 足垫
    this.legs = [];
    for (let k = 0; k < 4; k++) {
      const sx = k & 1 ? 1 : -1, sz = k & 2 ? 1 : -1;
      const leg = {
        sx, sz, hip: new THREE.Vector3(sx * 0.86, -DECK + 0.06, sz * 0.86), foot: new THREE.Vector3(),
        strut: rod(0.022, m.metal, 8), damper: rod(0.042, m.metal, 10),
        pad: new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.035, 18), m.metal),
      };
      g.add(shadow(leg.strut), shadow(leg.damper), shadow(leg.pad));
      this.legs.push(leg);
    }
    const navcam = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.1, 0.12), m.dark);   // 导航敏感器（推断，非实测）
    navcam.position.set(0, -DECK - 0.05, 0.95);
    g.add(shadow(navcam));
    this.pressNozzles = [];
    for (let k = 0; k < 4; k++) {                   // 喷气下压喷口（附着采样第 3 步，总推力 20 N）
      const a = k * Math.PI / 2, nz = new THREE.Mesh(new THREE.ConeGeometry(0.035, 0.09, 12), m.dark);
      nz.position.set(Math.cos(a) * 0.62, -DECK - 0.06, Math.sin(a) * 0.62);
      nz.rotation.x = Math.PI;
      g.add(shadow(nz));
      this.pressNozzles.push(nz.position.clone());
    }
  }

  // ── 推进器可视化：RCS 小气团、主发动机橙白喷流、离子推进幽蓝微光、下压喷流 ──
  _buildThrusters() {
    const m = this.mats, g = this.group;
    const jetGeo = new THREE.ConeGeometry(0.11, 0.75, 10, 1, true);
    jetGeo.translate(0, -0.375, 0);                  // 锥尖在原点，向 −Y 张开
    const jetMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 2.6, 3.0), transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    const puffMat = new THREE.SpriteMaterial({ map: this.glow, color: new THREE.Color(1.6, 1.8, 2.2), transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false });
    this.rcs = [];
    for (const sy of [1, -1]) for (const sx of [1, -1]) for (const sz of [1, -1]) {
      const base = new THREE.Vector3(sx * 1.02, sy * 0.92, sz * 1.02);
      for (const d of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
        const e = new THREE.Vector3(d[0] * sx, d[1] * sy, d[2] * sz);          // 喷流方向（向外）
        const nz = new THREE.Mesh(new THREE.ConeGeometry(0.03, 0.07, 10), m.dark);
        nz.position.copy(base).addScaledVector(e, 0.03);
        nz.quaternion.setFromUnitVectors(UP, e.clone().negate());
        g.add(nz);
        const jet = new THREE.Group();
        jet.position.copy(nz.position);
        const cone = new THREE.Mesh(jetGeo, jetMat);
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), e);
        jet.add(cone);
        const puff = new THREE.Sprite(puffMat);
        puff.scale.setScalar(0.42);
        puff.position.copy(e).multiplyScalar(0.22);
        jet.add(puff);
        jet.visible = false;
        g.add(jet);
        this.rcs.push({ e, p: nz.position.clone(), jet, lv: 0, want: 0 });
      }
    }
    // 指令 → 喷口：平移时喷流背向推力方向；转动时喷口力矩方向（e × p）与转轴同向
    this.rcsMap = {};
    const axes = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
    for (const k of ['x', 'y', 'z']) for (const s of [1, -1]) {
      const ax = new THREE.Vector3(...axes[k]).multiplyScalar(s);
      this.rcsMap['t' + k + s] = this.rcs.filter((n) => n.e.dot(ax) < -0.8);
      this.rcsMap['r' + k + s] = this.rcs.filter((n) => _a.crossVectors(n.e, n.p).normalize().dot(ax) > 0.6);
    }
    // 主发动机：尾部喷管 + 锥形橙白喷流（尾焰长度随油门变化）
    const bell = [];
    for (let i = 0; i <= 10; i++) { const t = i / 10; bell.push(new THREE.Vector2(lerp(0.07, 0.27, Math.pow(t, 0.7)), t * 0.5)); }
    const nozzle = new THREE.Mesh(new THREE.LatheGeometry(bell, 28), new THREE.MeshStandardMaterial({ color: 0x2A2D32, metalness: 0.9, roughness: 0.46, side: THREE.DoubleSide, envMap: m.metal.envMap, envMapIntensity: CONFIG.render.envFill }));
    nozzle.rotation.x = -Math.PI / 2;               // 喷口朝 −Z
    nozzle.position.set(0, -0.15, -BODY_APOTHEM + 0.03);
    g.add(shadow(nozzle));
    const pg = new THREE.CylinderGeometry(0.2, 0.55, 1, 20, 1, true);
    pg.translate(0, -0.5, 0);
    pg.rotateX(Math.PI / 2);                        // 顶端在原点，沿 −Z 张开
    const pm = new THREE.MeshBasicMaterial({ map: plumeTexture(), color: new THREE.Color(5.0, 3.0, 1.6), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    const core = new THREE.Mesh(pg, pm);
    const halo = new THREE.Mesh(pg, pm.clone());
    halo.material.color.setRGB(2.2, 0.9, 0.3);
    const plume = new THREE.Group();
    plume.position.set(0, -0.15, -BODY_APOTHEM - 0.47);
    plume.add(core, halo);
    const gl = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glow, color: new THREE.Color(4.0, 2.4, 1.2), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    plume.add(gl);
    plume.visible = false;
    g.add(plume);
    this.plume = { g: plume, core, halo, glow: gl };
    // 离子电推进：两个喷口，幽蓝色持续微光
    this.ion = [];
    for (const s of [1, -1]) {
      const nz = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.075, 0.1, 14), m.dark);
      nz.rotation.x = Math.PI / 2;
      nz.position.set(s * 0.34, 0.42, -BODY_APOTHEM - 0.03);
      g.add(nz);
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glow, color: new THREE.Color(0.5, 1.3, 3.2), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      sp.position.set(s * 0.34, 0.42, -BODY_APOTHEM - 0.14);
      sp.visible = false;
      g.add(sp);
      this.ion.push(sp);
    }
    this.pressJets = this.pressNozzles.map((p) => {   // 下压喷流（四个，白色）
      const j = new THREE.Mesh(jetGeo, jetMat);
      j.position.copy(p);
      j.scale.set(1.5, 1.6, 1.5);
      j.visible = false;
      g.add(j);
      return j;
    });
    this.pMain = mkParticles(g, 140, new THREE.Color(4.5, 2.4, 1.0), 0.5, this.glow, true);   // 尾焰粒子
    this.pMain.pts.position.copy(plume.position);
    this.pDust = mkParticles(g, 360, new THREE.Color(1.00, 0.95, 0.86), 0.75, this.glow, true);    // 采样扬尘（多发射点共用一池；叠加混合 + 暖白，才压得住受光地表的亮度）
    this.pDust.pts.position.set(0, 0, 0);                   // 发射点直接烘进粒子初始位置，见 _dustPoints()
    this.pDust.g = 0.28;                                     // 微重力下的沉降（m/s²，仅视觉，不参与物理）
    this.pDust.pts.material.opacity = 0.40;
    this.pHaze = mkParticles(g, 120, new THREE.Color(0.52, 0.48, 0.42), HAZE.size, this.glow, true);     // 雾团层：给尘云体积感
    this.pHaze.pts.position.set(0, 0, 0);
    this.pHaze.g = HAZE.g;
    this.pHaze.pts.material.opacity = HAZE.opacity;
    this._dustKind = null; this._dustK = 0; this._dustBursts = [];
  }

  // ── 采样扬尘 ──
  // 每帧由任务流程指定「从哪儿喷、多大量」：kind 选发射点与形态，k 是 0–1 的强度。
  // 一帧内多次调用以最后一次为准（采样子步骤是互斥的），一次性爆量用 dustBurst()。
  dust(kind, k = 1) { this._dustKind = kind; this._dustK = k; }
  dustBurst(kind, n = 60, k = 1) { this._dustBursts.push([kind, n, k]); }
  // 发射点（机体坐标系）：触手末端 / 机械臂爪尖 / 机腹四个下压喷口 / 四条缓冲腿脚垫
  _dustPoints(kind) {
    if (kind === 'arm') return [[this.arm.T.x, this.arm.T.y, this.arm.T.z]];
    if (kind === 'legs') return this.legs.map((l) => [l.foot.x, l.foot.y - 0.02, l.foot.z]);
    if (kind === 'deck' || kind === 'drill') return this.pressNozzles.map((p) => [p.x, p.y - 0.02, p.z]);
    return [[0, this.head.position.y + 0.02, 0]];
  }
  _updateDust(dt) {
    const R = Math.random;
    if (this._dustKind) {
      const kind = this._dustKind, s = DUST[kind] || DUST.arm, pts = this._dustPoints(kind), k = clamp(this._dustK, 0, 1.5);
      const radial = kind === 'deck' || kind === 'legs';
      this._spawn(this.pDust, pts, s, dt, s.rate * k, 1, 1, radial);
      this._spawn(this.pHaze, pts, s, dt, s.rate * k * HAZE.rateMul, HAZE.velMul, HAZE.lifeMul, radial);
      this._dustKind = null; this._dustK = 0;
    }
    for (const [kind, n, k] of this._dustBursts) {            // 一次性爆量：把 n 颗粒子压进这一帧
      const s = DUST[kind] || DUST.legs, pts = this._dustPoints(kind), per = Math.max(1, Math.round(n * k / pts.length));
      const radial = kind === 'legs';
      this._spawn(this.pDust, pts, s, dt, per * pts.length / Math.max(dt, 1e-4), 1, 1, radial);
      this._spawn(this.pHaze, pts, s, dt, per * pts.length * HAZE.rateMul / Math.max(dt, 1e-4), HAZE.velMul, HAZE.lifeMul, radial);
    }
    this._dustBursts.length = 0;
    this._tick(this.pDust, dt);                               // 每帧只推进一次
    this._tick(this.pHaze, dt);
  }
  // 把一种形态铺到池子的每个发射点上（发射率按点均分，总发射率不变）。
  // radial = true 时沿「离开机体轴」的方向向外喷 —— 气流吹扬、缓冲腿触地都是这种环形扩散；
  // 否则在锥内随机（钻头、爪尖、触手）。
  _spawn(P, pts, s, dt, rate, velMul, lifeMul, radial) {
    const R = Math.random, r = rate / pts.length;
    for (const p of pts) {
      const life = () => (s.life[0] + (s.life[1] - s.life[0]) * R()) * lifeMul;
      const up = (s.up[0] + (s.up[1] - s.up[0]) * R()) * velMul;
      if (radial) {
        const a = Math.atan2(p[2], p[0]) + (R() - 0.5) * 0.6, sp = s.spread * (0.55 + 0.65 * R()) * velMul;
        this._emit(P, dt, r, () => Math.cos(a) * sp, () => up, () => Math.sin(a) * sp, life, p[0], p[1], p[2]);
      } else {
        this._emit(P, dt, r,
          () => (R() - 0.5) * 2 * s.spread * velMul, () => up, () => (R() - 0.5) * 2 * s.spread * velMul,
          life, p[0], p[1], p[2]);
      }
    }
  }

  // 两盏小型工作灯：采样时照亮下方，是背光面唯一的补光来源
  _buildLights() {
    this.lights = [];
    for (const s of [1, -1]) {
      const lamp = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.065, 0.07, 14), this.mats.dark);
      lamp.position.set(s * 0.42, -DECK - 0.05, 0.62);
      this.group.add(lamp);
      const L = new THREE.SpotLight(0xfff6e6, CONFIG.render.workLight, 90, 0.62, 0.55, 2);
      L.position.copy(lamp.position);
      L.target.position.set(s * 0.25, -DECK - 6, 0.2);
      this.group.add(L, L.target);
      this.lights.push(L);
    }
  }

  // 接触点：供 physics.js 做碰撞检测（半径 r 的小球）
  _buildContacts() {
    const cp = this.contactPoints = [];
    const add = (name, kind, x, y, z, r) => { const c = { name, kind, p: new THREE.Vector3(x, y, z), r }; cp.push(c); return c; };
    this.cHead = add('采样头', 'head', 0, HEAD_Y + 0.2, 0, 0.2);     // 机腹采样头位置：球底 = 采样头零平面（与激光测距零点重合）
    // 采样触手末端：kind 'arm' → 物理层不参与碰撞（与悬停机械臂同理，它是采样工具而不是结构件）。
    // 【为什么不能让末端参与碰撞】触手伸出时末端接触点跟着往下走，一旦球底略微穿入地表，物理层就会把探测器往上顶；
    // 末端在机腹下方 4 m，力臂很长，顶推还会带出姿态扰动 —— 实测探测器被顶得从 4.00 m 漂到 4.11 m。
    // 触地改由任务流程用「激光测距读数 − 已伸出长度」判定（见 mission.updTouch）。
    this.cTip = add('采样触手末端', 'arm', 0, HEAD_Y + 0.2, 0, 0.2);
    this.cLegs = this.legs.map((l, i) => add('着陆腿' + (i + 1), 'leg', 0, 0, 0, 0.12));
    this.cArm = add('机械臂末端', 'arm', 0, 0, 0, 0.05);
    for (const sx of [1, -1]) for (const sz of [1, -1]) { add('机体底角', 'body', sx * 0.9, -DECK, sz * 0.9, 0.1); add('机体顶角', 'body', sx * 0.9, DECK, sz * 0.9, 0.1); }
    add('返回舱', 'body', 0, 0.1, BODY_APOTHEM + 0.3, 0.3);
    add('主发动机', 'body', 0, -0.15, -BODY_APOTHEM - 0.45, 0.26);
    add('高增益天线', 'body', 0, DECK + 0.75, -0.52, 0.6);
    for (const s of [1, -1]) for (const [a, b] of [[1, 0], [0.7, 0.7], [0.7, -0.7], [0, 1], [0, -1]]) add('太阳翼', 'wing', s * (WING_X + a * WING_R), WING_Y + a * WING_R * Math.sin(DIHEDRAL) + 0.03, b * WING_R, 0.08);
  }
  _refresh() {
    this.cTip.p.y = this.head.position.y + 0.2;
    this.legs.forEach((l, i) => this.cLegs[i].p.set(l.foot.x, l.foot.y - 0.02, l.foot.z));
    this.cArm.p.copy(this.arm.T);
  }

  // ── 机构状态（由任务流程驱动） ──
  setLegs(t) {
    this.legsT = t;
    for (const l of this.legs) {
      _a.set(l.sx * 0.22, 0.97, l.sz * 0.22).normalize();          // 收起：贴着机体斜向上
      _b.set(l.sx * 0.62, -0.56, l.sz * 0.62).normalize();         // 展开：斜向下撑开
      _d.copy(_a).lerp(_b, t).normalize();
      l.foot.copy(l.hip).addScaledVector(_d, 1.02);
      placeLink(l.strut, l.hip, l.foot);
      _b.copy(l.hip).lerp(l.foot, 0.46);
      placeLink(l.damper, l.hip, _b);
      l.pad.position.copy(l.foot);
    }
    this._refresh();
  }
  // 机械臂下探：t = 1 时爪尖在采样头零平面下方 ARM_REACH（悬停在 1 m 高度时插入表层 5 cm）
  setArmReach(t) {
    this.armT = t;
    const A = this.arm, k = smoothstep(0, 1, t);
    A.T.set(lerp(-0.66, 0, k), lerp(-DECK - 0.2, HEAD_Y - ARM_REACH, k), lerp(0.3, 0, k));
    A.W.set(A.T.x, A.T.y + 0.25, A.T.z);
    _d.subVectors(A.W, A.S);
    let dist = _d.length();
    const maxD = A.L1 + A.L2 - 1e-3;
    if (dist > maxD) { A.W.copy(A.S).addScaledVector(_d, maxD / dist); dist = maxD; }
    _d.normalize();
    const a = (A.L1 * A.L1 - A.L2 * A.L2 + dist * dist) / (2 * dist), h = Math.sqrt(Math.max(0, A.L1 * A.L1 - a * a));
    _a.set(-1, 0.15, 0.35);                                        // 肘部朝 −X 外侧折出（ref-05 的折线姿态）
    _a.addScaledVector(_d, -_a.dot(_d)).normalize();
    A.E.copy(A.S).addScaledVector(_d, a).addScaledVector(_a, h);
    placeLink(this.armLinks[0], A.S, A.E);
    placeLink(this.armLinks[1], A.E, A.W);
    this.armJoints[0].position.copy(A.S); this.armJoints[1].position.copy(A.E); this.armJoints[2].position.copy(A.W);
    this.armClaw.position.copy(A.W);
    this._refresh();
  }
  // 采样触手伸出 ext 米（从采样头零平面往下量）：桁架一节一节从机腹里滑出来，末端采样头跟着往下走
  setTentacle(ext) {
    const T = this.tent;
    T.ext = ext;
    const tipY = HEAD_Y - ext;
    this.head.position.y = tipY;
    for (let j = 0; j < T.n; j++) {
      const yBot = tipY + j * T.segLen, b = T.bays[j];
      const vis = yBot < -DECK - 0.01;                        // 这一节底端还在机腹以下才画（否则整节都缩在舱里）
      b.metal.visible = b.dark.visible = vis;
      if (vis) { b.metal.position.y = yBot + T.segLen; b.dark.position.y = yBot + T.segLen; }
    }
    this._refresh();
  }
  setLid(open) { this.lid.rotation.x = -1.9 * open; }
  breakWing(s) { this.wingBroken = s; this.deployWings(this.wingT); }
  // 返回舱分离：把它从机体上摘下来，返回世界坐标系下的 Group（由 main.js 接管动画）
  detachCapsule() {
    const cap = this.capsule;
    if (!cap) return null;
    this._capHome = cap; this._capHomePos = cap.position.clone(); this._capHomeQ = cap.quaternion.clone();
    cap.updateWorldMatrix(true, false);
    const wp = new THREE.Vector3(), wq = new THREE.Quaternion(), ws = new THREE.Vector3();
    cap.matrixWorld.decompose(wp, wq, ws);
    this.group.remove(cap);
    cap.position.copy(wp); cap.quaternion.copy(wq); cap.scale.copy(ws);
    this.capsule = null;
    return cap;
  }
  // 重新装回返回舱（重新开始任务时用）
  reattachCapsule() {
    const cap = this._capHome;
    if (!cap) return;
    this.group.add(cap);
    cap.position.copy(this._capHomePos); cap.quaternion.copy(this._capHomeQ); cap.scale.set(1, 1, 1);
    this.capsule = cap;
  }
  setThrust(t) { Object.assign(this.thrust, t); }
  setLights(on) { for (const L of this.lights) L.visible = on; }

  // 每帧更新推进器可视化（dt 为真实秒）
  update(dt) {
    this.time += dt;
    const T = this.thrust, tm = this.time;
    // 指令 → 喷口：推力器是开关量，指令幅值用「占空比」体现（微调 0.1 只喷 10% 的时间），低于 0.02 视为关闭。
    // 【陷阱】原来用 Math.sign(T[k]) 非零即全亮：姿态匹配的微调指令会让一整圈喷口一直喷成一片白。
    for (const k in this.rcsMap) for (const n of this.rcsMap[k]) n.want = 0;
    for (const k of ['tx', 'ty', 'tz', 'rx', 'ry', 'rz']) {
      const a = Math.abs(T[k]); if (a < 0.02) continue;
      const s = Math.sign(T[k]), duty = Math.min(1, a);
      for (const n of this.rcsMap[k + s]) if (duty > n.want) n.want = duty;
    }
    this._duty = ((this._duty || 0) + dt * 12) % 1;                // 12 Hz 脉冲序列
    for (const n of this.rcs) {
      const on = n.want >= 0.98 || (n.want > 0 && this._duty < n.want) ? 1 : 0;
      n.lv += (on - n.lv) * Math.min(1, dt * (on ? 40 : 14));
      n.jet.visible = n.lv > 0.03;
      if (n.jet.visible) n.jet.scale.setScalar(n.lv * (0.8 + 0.4 * Math.random()));
    }
    this.mainLevel += (T.main - this.mainLevel) * Math.min(1, dt * 10);
    const L = this.mainLevel, pl = this.plume;
    pl.g.visible = L > 0.01;
    if (pl.g.visible) {
      const fl = 1 + 0.07 * Math.sin(tm * 61) + 0.05 * Math.sin(tm * 37.7);
      const len = (0.8 + 6.5 * L) * fl, wid = 0.6 + 0.8 * L;
      pl.core.scale.set(wid, wid, len);
      pl.halo.scale.set(wid * 1.9, wid * 1.9, len * 1.15);
      pl.glow.scale.setScalar((0.7 + 1.7 * L) * fl);
    }
    for (const sp of this.ion) { sp.visible = !!T.ion; if (sp.visible) sp.scale.setScalar(0.46 + 0.06 * Math.sin(tm * 9)); }
    for (const j of this.pressJets) j.visible = !!T.press;
    if (this.brushOn) for (const b of this.brushes) b.mesh.rotation.y += b.dir * dt * 40;
    for (const j of this.gasJets) { j.visible = !!T.gas; if (j.visible) j.scale.set(1, 0.75 + 0.5 * Math.random(), 1); }
    const R = Math.random;
    this._emit(this.pMain, dt, L > 0.01 ? 60 + 240 * L : 0, () => (R() - 0.5) * 1.6, () => (R() - 0.5) * 1.6, () => -(14 + 10 * R()), () => 0.16 + 0.22 * R());
    this._tick(this.pMain, dt);
    // 触碰采样的高压气体激励：粒子从触手末端贴着地表向外、向上扬起（机体 +Y 就是离开地表）
    if (T.gas) this.dust('head', 1);
    this._updateDust(dt);
  }
  _emit(P, dt, rate, vx, vy, vz, life, ox = 0, oy = 0, oz = 0) {   // 只产生粒子；推进统一在 _tick 里做
    P.acc = (P.acc || 0) + rate * dt;                               // acc 让发射率与帧率无关
    while (P.acc >= 1) {
      P.acc -= 1;
      const i = P.next; P.next = (P.next + 1) % P.n;
      P.pos[i * 3] = ox + (Math.random() - 0.5) * 0.1; P.pos[i * 3 + 1] = oy + (Math.random() - 0.5) * 0.1; P.pos[i * 3 + 2] = oz + (Math.random() - 0.5) * 0.1;
      P.vel[i * 3] = vx(); P.vel[i * 3 + 1] = vy(); P.vel[i * 3 + 2] = vz();
      P.life[i] = life();
    }
  }
  // 每帧推进一次。必须与发射分开：一个池可能有多个发射点（机腹四喷口 / 四条腿），
  // 若把推进写在 _emit 里，寿命会按发射点数量成倍递减（四喷口时只剩 1/4 寿命）。
  _tick(P, dt) {
    for (let i = 0; i < P.n; i++) {
      if (P.life[i] <= 0) continue;
      P.life[i] -= dt;
      if (P.life[i] <= 0) { P.pos[i * 3 + 1] = 1e4; continue; }
      if (P.g) P.vel[i * 3 + 1] -= P.g * dt;
      P.pos[i * 3] += P.vel[i * 3] * dt; P.pos[i * 3 + 1] += P.vel[i * 3 + 1] * dt; P.pos[i * 3 + 2] += P.vel[i * 3 + 2] * dt;
    }
    P.pts.geometry.attributes.position.needsUpdate = true;
  }
}

// 喷流渐变贴图：v = 1（喷口处）橙白亮，v = 0（远端）透明
function plumeTexture() {
  const c = makeCanvas(8, 128), x = c.getContext('2d'), grd = x.createLinearGradient(0, 0, 0, 128);
  grd.addColorStop(0, 'rgba(255,244,220,1)'); grd.addColorStop(0.25, 'rgba(255,190,110,0.7)');
  grd.addColorStop(0.7, 'rgba(255,110,40,0.2)'); grd.addColorStop(1, 'rgba(255,80,20,0)');
  x.fillStyle = grd; x.fillRect(0, 0, 8, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
// 采样扬尘形态表：rate = 每秒粒子数，spread = 水平初速幅值，up = 竖直初速区间，life = 寿命区间（秒）。
// 「竖直」指机体 +Y —— 采样时它就是离开地表的方向。四种来源的观感区别靠这三组数拉开：
// 吹气最散最快、钻头最集中最急、着陆腿最宽、机械臂最轻。
const DUST = {
  head: { rate: 200, spread: 1.70, up: [0.22, 0.85], life: [0.50, 1.00] },   // 触碰采样：高压气体贴地吹扬
  arm: { rate: 110, spread: 0.95, up: [0.18, 0.70], life: [0.50, 1.05] },     // 悬停采样：机械臂爪尖刮削表层
  deck: { rate: 280, spread: 2.45, up: [0.30, 1.00], life: [0.60, 1.20] },   // 喷气下压：机腹四个喷口向外扩散
  drill: { rate: 150, spread: 0.95, up: [0.25, 0.95], life: [0.45, 0.95] },  // 锚固钻压：钻孔口向上喷出
  legs: { rate: 240, spread: 1.85, up: [0.25, 0.90], life: [0.55, 1.10] },   // 缓冲腿触地 / 复飞离地
};
// 雾团层：同样的发射点，但粒子更大、更淡、更慢、活得更久 —— 单靠小颗粒只会像「撒了一把点」，
// 叠一层大而淡的才是尘云。用量只取细颗粒的 18%。
const HAZE = { rateMul: 0.22, size: 1.75, opacity: 0.20, velMul: 0.45, lifeMul: 1.7, g: 0.22 };
// 粒子池：固定数量循环复用（不产生垃圾、不乱飞）
function mkParticles(parent, n, color, size, map, additive) {
  const pos = new Float32Array(n * 3).fill(1e4);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ map, color, size, sizeAttenuation: true, transparent: true, opacity: additive ? 1 : 0.55, blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending, depthWrite: false });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  parent.add(pts);
  return { pts, pos, n, life: new Float32Array(n), vel: new Float32Array(n * 3), next: 0, acc: 0 };
}

// 视角机位（本体坐标）
export const PROBE_CAMS = {
  // 第一人称：机腹监视相机，朝机头（+Z）方向俯视 40° —— 采样头与机械臂在画面上方，采样点正下方在画面中心。
  // 屏幕右 = 机体 −X，与第三人称追尾机位一致，键位不会左右颠倒。
  first: { pos: [0, -1.15, -1.5], look: [0, -3.08, 0.8], up: [0, 1, 0] },
  // 导航敏感器：沿采样轴（激光测距同轴）正下方，屏幕上方 = 机头方向
  nav: { pos: [0, HEAD_Y, 0], look: [0, HEAD_Y - 12, 0], up: [0, 0, 1] },
};
