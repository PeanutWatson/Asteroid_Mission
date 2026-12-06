// 入口：渲染器 / 场景 / 相机 / 主循环（对应开发文档 §1、§2.2、§5）。
// 渲染：ACESFilmic 色调映射、曝光 1.0、sRGB 输出；唯一光源是太阳（一盏平行光，PCFSoft 硬阴影）；
//       后处理只有一档极轻微 Bloom（阈值高、强度低），仅作用于喷流与太阳直射高光。
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { CONFIG } from './config.js';
import { clamp, lerp, smoothstep, DEG, mulberry32 } from './util.js';
import { makeGlowSprite } from './textures.js';
import { Asteroid } from './asteroid.js';
import { Probe, makeSunEnv, PROBE_CAMS } from './probe.js';
import { Physics } from './physics.js';
import { Mission, MODE_NAMES } from './mission.js';
import { Autopilot } from './autopilot.js';
import { Hud } from './hud.js';
import { AudioEngine } from './audio.js';
import { Input } from './input.js';
import { Ending } from './ending.js';
import { makeEarth, earthDirFromSun, earthAngularDeg } from './earth.js';

const VIEWS = ['third', 'first', 'nav'];
const VIEW_NAMES = { third: '第三人称', first: '第一人称', nav: '导航相机' };
const QN = { high: '高', mid: '中', low: '低' };
const UP = new THREE.Vector3(0, 1, 0);
const _o = new THREE.Vector3(), _d = new THREE.Vector3(), _p = new THREE.Vector3(), _n = new THREE.Vector3(), _top = new THREE.Vector3(), _v = new THREE.Vector3();
const _off = new THREE.Vector3(), _look = new THREE.Vector3(), _up = new THREE.Vector3(), _vp = new THREE.Vector3(), _vq = new THREE.Quaternion(), _m = new THREE.Matrix4();
const _belly = new THREE.Vector3(), _nose = new THREE.Vector3();
const _qa = new THREE.Quaternion(), _qai = new THREE.Quaternion(), _ndc = new THREE.Vector2();
const _ro = { nx: 0, ny: 0, nz: 0, face: -1 };
const ZERO_CMD = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, main: 0, ion: false, press: false, drill: false, gas: false };
const params = new URLSearchParams(location.search);
const C = CONFIG.camera;
const VIEW_SHIFT = 0.13;                                    // 第三人称下画面整体下移的比例（给顶部中央的引导卡让出位置）
const VIEW_SHIFT_MIN_PX = 120;                              // 字号有 11px 下限，小窗口里引导卡占屏比更高，按比例下移不够时取这个像素下限
function viewShift() {                                      // 上限 22%：窗口过矮时别把探测器挤出画面
  return Math.min(0.22, Math.max(VIEW_SHIFT, VIEW_SHIFT_MIN_PX / window.innerHeight));
}

// ── 渲染器 ──
const canvas = document.getElementById('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = CONFIG.render.exposure;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;                            // 阴影贴图隔帧更新（见 frame()）

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(C.fovThird, 1, 0.1, 12000);
const sunDir = new THREE.Vector3(...CONFIG.render.sunDir).normalize();

// ── 光照：唯一光源是太阳；环境光 ≤ 0.015，只够看见背光面轮廓 ──
const sun = new THREE.DirectionalLight(CONFIG.render.sunColor, CONFIG.render.sunIntensity);
sun.position.copy(sunDir).multiplyScalar(200);
sun.castShadow = true;
sun.shadow.mapSize.set(CONFIG.render.shadowMapSize, CONFIG.render.shadowMapSize);
const sc = sun.shadow.camera;
sc.left = -27; sc.right = 27; sc.top = 27; sc.bottom = -27; sc.near = 110; sc.far = 300;
sun.shadow.bias = -0.0005; sun.shadow.normalBias = 0.03;
scene.add(sun, sun.target);
scene.add(new THREE.AmbientLight(0xffffff, CONFIG.render.ambient));

// ── 星空：极暗、稀疏、无光晕（Points）；太阳方向有一层极淡的日冕辉光；远处一颗「暗淡蓝点」 ──
const sky = new THREE.Group();
scene.add(sky);
function makeStars(n) {
  const rnd = mulberry32(7), pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const z = rnd() * 2 - 1, a = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z);
    pos[i * 3] = r * Math.cos(a) * 4000; pos[i * 3 + 1] = z * 4000; pos[i * 3 + 2] = r * Math.sin(a) * 4000;
    const b = 0.04 + 0.55 * Math.pow(rnd(), 6), t = rnd();              // 绝大多数很暗，少数亮星
    col[i * 3] = b * (0.92 + 0.08 * t); col[i * 3 + 1] = b * 0.92; col[i * 3 + 2] = b * (1.0 - 0.14 * t);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return new THREE.Points(g, new THREE.PointsMaterial({ size: 1.6, sizeAttenuation: false, vertexColors: true, depthWrite: false }));
}
const stars = makeStars(CONFIG.render.starCount);
sky.add(stars);
const glowTex = makeGlowSprite(128);
const sprite = (color, opacity, scale, dist, dir) => {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, opacity, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
  s.scale.setScalar(scale); s.position.copy(dir).multiplyScalar(dist); sky.add(s); return s;
};
sprite(new THREE.Color(14, 13, 11.5), 1, 240, 3500, sunDir);                                             // 日面
sprite(0xfff1dc, 0.085, 2600, 3400, sunDir);                                                           // 日冕辉光（极淡）
// 地球：距小行星 4300 万公里（2026-12-05 采样当天的真实器地距离），真实视直径只有 0.017°（1080p、48° 视场下半个像素）。
// 画面上按 CONFIG.earth.minAngularDeg 放大到「看得见、但依然只是远处一颗小蓝点」的圆面，并叠一层极淡的蓝色光晕；
// 方向与结局演出共用（相对太阳相位角 35°，近乎满相），所以采样时看到的那颗蓝点，就是最后飞向的那颗地球。
const earthDir = earthDirFromSun(sunDir);
const EARTH_D = 3300;                                                                                   // 场景里的摆放距离（sky 组跟着相机走）
const earthAng = Math.max(earthAngularDeg(), CONFIG.earth.minAngularDeg);
const earth = makeEarth(EARTH_D * Math.tan(earthAng * DEG / 2), { sunW: sunDir, atmo: 0, halo: 5 });
earth.group.position.copy(earthDir).multiplyScalar(EARTH_D);
sky.add(earth.group);

// ── 小行星与探测器 ──
const ast = await Asteroid.create({ level: CONFIG.quality.high.level });      // 读取模型资产（assets/asteroid.bin）后构造
scene.add(ast.group);
const probe = new Probe(makeSunEnv(renderer, sunDir));
scene.add(probe.group);
const phys = new Physics(probe, ast);
const hud = new Hud();
const audio = new AudioEngine();
const input = new Input(canvas);
const mission = new Mission({ physics: phys, probe, ast, hud, audio });
const autopilot = new Autopilot({ mission, phys, ast, input, hud });
const ending = new Ending({ scene, camera, probe, hud, stars, sunDir, ast });

// ── 采样点标记：贴地圆环 + 沿法向的引线（挂在小行星本体上，随自转移动） ──
const marker = new THREE.Group();
const ringMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.3, 1.5, 1.9), transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false });
const ring2Mat = ringMat.clone(); ring2Mat.opacity = 0.35;
marker.add(new THREE.Mesh(new THREE.RingGeometry(0.93, 1.0, 72), ringMat));                              // 1 m 着陆精度圈
marker.add(new THREE.Mesh(new THREE.RingGeometry(2.94, 2.98, 96), ring2Mat));                           // 3 m 水平容限圈
marker.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 4.5, 0)]),
  new THREE.LineBasicMaterial({ color: 0x4fe3ff, transparent: true, opacity: 0.85 })));
ast.group.add(marker);
function updateMarker() {
  const S = mission.site;
  marker.position.copy(S.pos).addScaledVector(S.normal, 0.07);
  marker.quaternion.setFromUnitVectors(UP, S.normal);
}

// ── 画质档位与后处理 ──
let quality = 'high', composer = null, renderPass = null, useComposer = false;
function makeComposer() {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rt = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4 });
  composer = new EffectComposer(renderer, rt);
  renderPass = new RenderPass(scene, camera);
  const B = CONFIG.render.bloom;
  composer.addPass(renderPass);
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(size.x, size.y), B.strength, B.radius, B.threshold));
  composer.addPass(new OutputPass());
}
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
  if (composer) { composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(w, h); }
}
function applyQuality(q) {
  quality = q;
  const Q = CONFIG.quality[q];
  sun.shadow.mapSize.set(Q.shadow, Q.shadow);
  if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
  renderer.shadowMap.needsUpdate = true;
  sun.shadow.normalBias = 0.03 * 4096 / Q.shadow;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, Q.pixelRatio, CONFIG.render.pixelRatioMax));
  ast.setLevel(Q.level);
  useComposer = Q.bloom;
  if (useComposer && !composer) makeComposer();
  resize();
  hud.set('btnQuality', '画质：' + QN[q]);
}
window.addEventListener('resize', resize);

// ── 相机：第三人称（带阻尼追尾）/ 第一人称 / 导航相机，切换时 0.4 s 平滑过渡 ──
const rig = { view: 0, blend: 1, pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: C.fovThird, fromPos: new THREE.Vector3(), fromQ: new THREE.Quaternion(), fromFov: C.fovThird, recoil: new THREE.Vector3(), init: false, shift: 0 };
input.orbit.pitch = 0;                                         // 玩家拖动的俯仰偏移（叠加在自适应俯角上）
function viewPose(view, outPos, outQ) {
  const b = phys.body, o = input.orbit, alt = mission.m.surfDist;
  _d.copy(b.pos).normalize().negate();                                   // 指向小行星中心
  const wd = Math.max(0, _d.dot(_belly.set(0, -1, 0).applyQuaternion(b.quat)));   // 机腹（采样面）朝向星体的程度 0–1
  const wf = Math.max(0, _d.dot(_nose.set(0, 0, 1).applyQuaternion(b.quat)));     // 机头朝向星体的程度 0–1
  if (view === 'third') {
    // 追尾机位：偏移在机体坐标系里（绕机体 Y 轴 yaw、抬高 pitch）—— 探测器跟转时相机跟着转，不会绕到侧面去；
    // 距离随「相对地表的线速度」自动拉远（不是惯性速度：跟转时惯性速度恒为 ω×r，用它会一直拉远）；
    // 采样面对着星体时抬高俯角并拉远（看得见脚下的地表），机头对着星体时放平（看得见前方的小行星）。
    // 【陷阱】wd 必须是「指向星体 · 机腹方向」本身：写成它的相反数，机腹对星体时恒为 0，自适应机位等于没接。
    const pitch = clamp((C.chasePitchDeg + 27 * smoothstep(8, 45, alt) * wd - 14 * smoothstep(40, 200, alt) * wf) * DEG + o.pitch, -1.35, 1.45);
    const dist = (clamp(C.chaseDist + C.chaseDistSpeedGain * mission.m.relSpeed / 0.1, C.chaseDist, 44) + 0.45 * clamp(alt, 0, 60) * wd) * o.zoom;
    const cp = Math.cos(pitch);
    _off.set(Math.sin(o.yaw) * cp, Math.sin(pitch), -Math.cos(o.yaw) * cp).multiplyScalar(dist).applyQuaternion(b.quat);
    outPos.copy(_off).add(b.pos);
    // 视线目标取「探测器」与「正下方地表」之间 55% 处（上限 60 m）：探测器在上、地表在下，两者同框；
    // 上限的作用是巡航时不让视线被拉到几百米外（那样探测器会掉到画面底部，被 HUD 挡住）
    _look.copy(b.pos).addScaledVector(_d, clamp(0.55 * alt, 0.5, 60));
    _up.set(0, 1, 0).applyQuaternion(b.quat);
    _m.lookAt(outPos, _look, _up); outQ.setFromRotationMatrix(_m);
    return C.fovThird;
  }
  if (view === 'first') {
    // 第一人称：机腹监视相机，朝机头方向俯视。俯角自适应（右键拖动可环视）：
    // 机腹对星体且高度大 → 压到 78°（看脚下的星体）；机头对星体 → 放平（看前方的小行星）；
    // 贴近地表 → 回到 40°（采样头在画面上方、采样点正下方在画面中心）。
    const c = PROBE_CAMS.first;
    outPos.set(c.pos[0], c.pos[1], c.pos[2]).applyQuaternion(b.quat).add(b.pos);
    const phi = clamp((40 * (1 - wf) + 38 * wd * smoothstep(4, 40, alt)) * DEG + o.pitch, -1.2, 1.45), cp = Math.cos(phi);
    _look.set(Math.sin(o.yaw) * cp, -Math.sin(phi), Math.cos(o.yaw) * cp).applyQuaternion(b.quat).add(outPos);
    _up.set(0, 1, 0).applyQuaternion(b.quat);
    _m.lookAt(outPos, _look, _up); outQ.setFromRotationMatrix(_m);
    return C.fovFirst;
  }
  // 导航敏感器：固定沿采样轴（与激光测距同轴），十字准星就是测距点
  const c = PROBE_CAMS.nav;
  outPos.set(c.pos[0], c.pos[1], c.pos[2]).applyQuaternion(b.quat).add(b.pos);
  _look.set(c.look[0], c.look[1], c.look[2]).applyQuaternion(b.quat).add(b.pos);
  _up.set(c.up[0], c.up[1], c.up[2]).applyQuaternion(b.quat);
  _m.lookAt(outPos, _look, _up); outQ.setFromRotationMatrix(_m);
  return C.fovNav;
}
function setView(i) {
  if (i === rig.view) return;
  rig.fromPos.copy(camera.position); rig.fromQ.copy(camera.quaternion); rig.fromFov = camera.fov;
  rig.view = i; rig.blend = 0;
  hud.log('视角 → ' + VIEW_NAMES[VIEWS[i]], 'info');
}
function applyViewClass() {
  const v = VIEWS[rig.view], nav = v === 'nav' && rig.blend > 0.5;
  probe.group.visible = !nav;                                    // 导航敏感器画面里没有探测器本体
  canvas.classList.toggle('nav', nav);
  hud.setView(v, mission.payload > 0);
}
function updateCamera(dt) {
  const b = phys.body, fov = viewPose(VIEWS[rig.view], _vp, _vq);
  if (rig.view === 0) {
    // 阻尼跟随：相机跟不上探测器的快速机动 —— 这就是「重量感」的一部分
    if (!rig.init) { rig.pos.copy(_vp); rig.quat.copy(_vq); rig.init = true; }
    const f = 1 - Math.exp(-C.followRate * dt);
    rig.pos.lerp(_vp, f); rig.quat.slerp(_vq, f);
  } else { rig.pos.copy(_vp); rig.quat.copy(_vq); }
  rig.fov = fov;
  if (rig.blend < 1) {
    rig.blend = Math.min(1, rig.blend + dt / C.blendTime);
    const k = smoothstep(0, 1, rig.blend);
    camera.position.lerpVectors(rig.fromPos, rig.pos, k);
    camera.quaternion.slerpQuaternions(rig.fromQ, rig.quat, k);
    camera.fov = lerp(rig.fromFov, rig.fov, k);
  } else { camera.position.copy(rig.pos); camera.quaternion.copy(rig.quat); camera.fov = rig.fov; }
  if (rig.view === 0) {
    // 推进时极轻微的后坐位移与抖动
    const c = mission.cmd, any = Math.abs(c.tx) + Math.abs(c.ty) + Math.abs(c.tz) + Math.abs(c.rx) + Math.abs(c.ry) + Math.abs(c.rz) > 0.05;
    _off.set(-c.tx * 0.06, -c.ty * 0.06, -c.tz * 0.06 - c.main * 0.55).applyQuaternion(b.quat);
    rig.recoil.lerp(_off, 1 - Math.exp(-5 * dt));
    camera.position.add(rig.recoil);
    const amp = c.main * 0.03 + (any ? 0.006 : 0);
    if (amp > 0) camera.position.add(_off.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(amp * 2));
  }
  // 第三人称：把投影窗口整体下移（只偏移成像窗口，不改相机位姿与取景逻辑）——
  // 顶部中央被引导卡占着，不下移的话 30–60 m 高度时探测器正好落在引导卡后面。
  // 导航相机不能偏（十字准星 = 激光测距点），第一人称也不偏；切换视角时随过渡渐变。
  const want = rig.view === 0 ? viewShift() : 0;
  rig.shift = rig.blend >= 1 ? want : lerp(rig.shift, want, smoothstep(0, 1, rig.blend));
  if (rig.shift > 1e-4) camera.setViewOffset(window.innerWidth, window.innerHeight, 0, -Math.round(window.innerHeight * rig.shift), window.innerWidth, window.innerHeight);
  else if (camera.view) camera.clearViewOffset();
  camera.updateProjectionMatrix();
}
// ── 采样点标签：3D 标记的屏幕投影；被小行星本体挡住时不显示 ──
function updateSiteLabel() {
  const S = mission.site, qa = ast.quatAt(phys.tSim, _qa);
  _p.copy(S.pos).applyQuaternion(qa); _n.copy(S.normal).applyQuaternion(qa);
  _top.copy(_p).addScaledVector(_n, 4.7);
  _v.copy(_top).project(camera);
  let vis = _v.z < 1 && Math.abs(_v.x) < 1 && Math.abs(_v.y) < 1 && camera.position.distanceTo(_top) < 420;
  if (vis) {
    _qai.copy(qa).invert();
    _o.copy(camera.position).applyQuaternion(_qai); _d.copy(_top).sub(camera.position).normalize().applyQuaternion(_qai);
    if (ast.raycast(_o.x, _o.y, _o.z, _d.x, _d.y, _d.z, _ro) < camera.position.distanceTo(_top) - 0.6) vis = false;
  }
  hud.setSiteLabel((_v.x * 0.5 + 0.5) * window.innerWidth, (-_v.y * 0.5 + 0.5) * window.innerHeight, vis, S.name);
}

// ── 地球标记：画面内贴着地球显示「地球 · 距离」；被小行星挡住时变暗；出画时贴到屏幕边缘、用箭头指过去 ──
// 地球只有十来个像素，没有标记的话玩家根本认不出哪颗星点是地球 —— 标记就是「存在感」的来源。
const _ec = new THREE.Vector3(), _ew = new THREE.Vector3();
const EARTH_TXT = '地球 · ' + Math.round(CONFIG.earth.distKm / 1e4) + ' 万公里';
function updateEarthLabel() {
  if (state !== 'play' && state !== 'paused') { hud.setEarth(null); return; }
  const W = window.innerWidth, H = window.innerHeight;
  camera.updateMatrixWorld();                                   // project() 用的是 matrixWorldInverse
  _ew.copy(earthDir).multiplyScalar(EARTH_D).add(camera.position);       // 世界系位置（sky 组跟着相机走）
  _ec.copy(_ew).applyMatrix4(camera.matrixWorldInverse);                 // 相机系：z < 0 才在镜头前方
  _v.copy(_ew).project(camera);
  const x = (_v.x * 0.5 + 0.5) * W, y = (-_v.y * 0.5 + 0.5) * H;
  if (_ec.z < 0 && x > 8 && x < W - 8 && y > 8 && y < H - 8) {
    // 被小行星挡住？（与小行星的距离场求交，和采样点标签同一套判据）
    _qai.copy(ast.quatAt(phys.tSim, _qa)).invert();
    _o.copy(camera.position).applyQuaternion(_qai); _d.copy(_ew).sub(camera.position).normalize().applyQuaternion(_qai);
    const blocked = ast.raycast(_o.x, _o.y, _o.z, _d.x, _d.y, _d.z, _ro) < camera.position.distanceTo(_ew);
    hud.setEarth({ mode: blocked ? 'dim' : 'on', x, y, ang: 0, text: EARTH_TXT });
    return;
  }
  // 出画（含在镜头背后）：沿屏幕方向贴到边缘，箭头指向地球
  let dx = _ec.x, dy = _ec.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) dy = -1;
  const m = 54, k = Math.min((W / 2 - m) / Math.max(1e-6, Math.abs(dx)), (H / 2 - m) / Math.max(1e-6, Math.abs(dy)));
  hud.setEarth({ mode: 'edge', x: W / 2 + dx * k, y: H / 2 - dy * k, ang: Math.atan2(-dy, dx) + Math.PI / 2, text: '地球' });
}

// ── 探测器悬浮 HUD：四个关键读数贴在探测器屏幕包围盒四角外侧（位置在这里算，数值由 hud.js 按 12 Hz 取） ──
// 第三人称锚定探测器本体（机体系包围盒 8 个角点投影），第一人称 / 导航相机锚定画面中心；切换视角时按过渡进度插值。
const PH_SIGNS = [-1, 1];
const _ph = { cx: 0, cy: 0, hw: 0, hh: 0, minHw: 0, minHh: 0, pad: 12 };
function updateProbeHud() {
  if (state !== 'play' && state !== 'paused') { hud.setProbeHud(null); return; }
  const W = window.innerWidth, H = window.innerHeight, b = phys.body;
  camera.updateMatrixWorld();                                   // project() 用的是 matrixWorldInverse，相机位姿刚改过
  // 探测器本体的屏幕包围盒（机体系：±X 翼展、±Y 机身高 + 缓冲腿 / 采样触手、±Z 机体进深 + 翼盘）
  const hx = CONFIG.probe.wingSpan / 2, hy0 = -1.1 - 1.6 - Math.max(0, mission.tentExt), hy1 = 2.0, hz = 2.4;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, ok = true;
  for (const sx of PH_SIGNS) for (const sy of PH_SIGNS) for (const sz of PH_SIGNS) {
    _p.set(sx * hx, sy < 0 ? hy0 : hy1, sz * hz).applyQuaternion(b.quat).add(b.pos).project(camera);
    if (!(_p.z > -1 && _p.z < 1)) { ok = false; continue; }      // 有角点在相机背后：包围盒不可用
    const px = (_p.x * 0.5 + 0.5) * W, py = (-_p.y * 0.5 + 0.5) * H;
    if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
  }
  const k = rig.view === 0 ? 1 - smoothstep(0, 1, rig.blend) : smoothstep(0, 1, rig.blend);   // 0 = 锚定探测器，1 = 锚定画面中心
  const cHw = W * 0.17, cHh = H * 0.12;
  const on = ok && x1 > 0 && x0 < W && y1 > 0 && y0 < H;        // 探测器至少有一部分在画面里
  const pCx = on ? (x0 + x1) / 2 : W / 2, pCy = on ? (y0 + y1) / 2 : H / 2, pHw = on ? (x1 - x0) / 2 : cHw, pHh = on ? (y1 - y0) / 2 : cHh;
  _ph.cx = lerp(pCx, W / 2, k); _ph.cy = lerp(pCy, H / 2, k); _ph.hw = lerp(pHw, cHw, k); _ph.hh = lerp(pHh, cHh, k);
  _ph.minHw = W * 0.08; _ph.minHh = H * 0.06; _ph.pad = Math.max(10, Math.round(H * 0.016));
  hud.setProbeHud(k > 0.02 || on ? _ph : null);                 // 探测器出画时隐藏
}

// ── 鼠标左键点表面：把采样点设到点击处 ──
const ray = new THREE.Raycaster();
input.onClick = (x, y) => {
  const ph = mission.phase;
  if (state !== 'play' || ph === 'sampling' || ph === 'ascent' || ph === 'return' || ph === 'done' || ph === 'failed') return;
  const r = canvas.getBoundingClientRect();
  _ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(_ndc, camera);
  _qai.copy(ast.quatAt(phys.tSim, _qa)).invert();
  _o.copy(ray.ray.origin).applyQuaternion(_qai); _d.copy(ray.ray.direction).applyQuaternion(_qai);
  const t = ast.raycast(_o.x, _o.y, _o.z, _d.x, _d.y, _d.z, _ro);
  if (t === Infinity) return;
  mission.setSiteAt(_o.addScaledVector(_d, t).clone());
  updateMarker(); audio.beep();
};

// ── 状态：menu（开始界面）→ play ⇄ paused → ending → over ──
let state = 'menu', last = performance.now(), fps = 60, frameNo = 0;
function start(quick) {
  ending.reset();
  mission.reset(quick);
  if (!quick) audio.deploy();
  updateMarker();
  rig.init = false; rig.view = 0; rig.blend = 1;
  input.orbit.yaw = 0; input.orbit.pitch = 0; input.orbit.zoom = 1;
  input.clearPressed();
  for (const n of ['start', 'end', 'pause', 'help']) hud.show(n, false);
  hud.root.classList.remove('cine'); hud.fade(0);
  canvas.classList.remove('nav');
  state = 'play';
}
function setPaused(p) {
  if (p && state === 'play') { state = 'paused'; hud.show('pause', true); }
  else if (!p && state === 'paused') { state = 'play'; hud.show('pause', false); hud.show('help', false); input.clearPressed(); last = performance.now(); }
}
function toggleHelp(force) {
  const on = force === undefined ? hud.el.help.classList.contains('hidden') : force;
  hud.show('help', on);
  if (on && state === 'play') setPaused(true);
  else if (!on && state === 'paused') setPaused(false);
}

function syncScene(dt) {
  const b = phys.body;
  probe.group.position.copy(b.pos); probe.group.quaternion.copy(b.quat);
  ast.setTime(phys.tSim);
  ast.setLOD(b.pos.length() > 140);                               // 远距用低细分网格
  probe.update(dt);
}

function frame(now) {
  requestAnimationFrame(frame);
  const dt = clamp((now - last) / 1000, 0, CONFIG.time.maxFrameDt); last = now;
  if (dt > 0) fps += (1 / dt - fps) * 0.06;
  if (state === 'play') {
    if (input.manual) autopilot.disengage('检测到手动飞行输入');        // 按住任意飞行键即接管
    autopilot.update(dt);                                             // 必须在 input.update() 之前：它写的是虚拟按键
  }
  applySpeed();
  refreshAutoUi();
  refreshHoldUi();
  input.update();
  if (state === 'play' || state === 'paused') {
    if (input.take('view')) setView((rig.view + 1) % 3);
    if (input.take('pause')) setPaused(state === 'play');
  } else if (state === 'menu' || state === 'over') {
    if (input.take('enter')) { start(false); return; }
    input.take('pause'); input.take('view');
  }
  if (input.take('camReset')) { input.orbit.yaw = 0; input.orbit.pitch = 0; input.orbit.zoom = 1; }
  if (input.take('autopilot')) toggleAuto();
  if (input.take('speedUp')) setSpeed(speedIdx + 1);
  if (input.take('speedDown')) setSpeed(speedIdx - 1);
  if (input.take('help')) toggleHelp();
  if (input.take('detail')) hud.toggleFull();                             // Tab：简洁 / 完整视图

  if (state === 'play' || state === 'ending' || (state === 'over' && mission.phase === 'failed')) {
    mission.holdSuspended = autopilot.engaged;                    // 自动驾驶接通时速度保持让位（不抢它的虚拟按键）
    mission.step(dt, input);
    if (state === 'ending') probe.setThrust({ ion: true });
    syncScene(dt);
    if (state === 'play') {
      if (mission.phase === 'failed') { state = 'over'; hud.showEnd(mission); }
      else if (mission.phase === 'return') {
        state = 'ending'; ending.start(mission);
        hud.root.classList.add('cine'); hud.setSiteLabel(0, 0, false, ''); hud.setView('third', false);
        canvas.classList.remove('nav'); probe.group.visible = true; audio.gas(false); audio.drill(false);
      }
    }
  } else if (state === 'menu') {
    input.orbit.yaw += dt * 0.06;                                 // 开始界面：相机绕探测器缓慢环绕
    phys.advance(dt, ZERO_CMD); mission.measure(); syncScene(dt);
  }
  const cine = state === 'ending' || (state === 'over' && mission.phase === 'done');
  if (cine) {
    if (camera.view) camera.clearViewOffset();                             // 结局演出自己运镜，不带第三人称的下移
    if (state === 'ending' && ending.update(dt)) { state = 'over'; mission.finish(); hud.showEnd(mission); }
  } else { autoCamera(dt); updateCamera(dt); applyViewClass(); updateSiteLabel(); updateProbeHud(); updateEarthLabel(); }
  sky.position.copy(camera.position);
  const c = mission.cmd;
  audio.update(dt, { main: c.main, ion: c.ion || state === 'ending', rcs: [c.tx, c.ty, c.tz, c.rx, c.ry, c.rz], press: c.press, gas: c.gas, drill: c.drill });
  hud.update(mission, dt, { fps, fov: camera.fov, viewH: window.innerHeight, auto: autopilot.engaged, autoInfo: autopilot.info });
  // 阴影贴图隔帧更新：小行星自转很慢（60 fps 下每帧约 0.0005 rad），阴影滞后一帧的位移不到 2 cm，肉眼不可见，
  // 但阴影通道（33 万三角形写入 4096² 贴图）的开销省掉一半，帧率更稳。
  if ((frameNo++ & 1) === 0) renderer.shadowMap.needsUpdate = true;
  // 结局演出：out（主场景，小行星）→ depart（主场景，远离小行星 / 飞向地球）→ sep（地球为背景的分离场景）→ reentry（再入大气）
  const s = (cine && ending.currentScene()) || scene;
  if (useComposer) { renderPass.scene = s; composer.render(); } else renderer.render(s, camera);
}

// ── 界面按钮 ──
const on = (id, fn) => document.getElementById(id).addEventListener('click', (e) => { e.currentTarget.blur(); audio.unlock(); fn(); });
on('btnStart', () => start(false)); on('btnQuick', () => start(true)); on('btnQuick2', () => start(true)); on('btnQuick3', () => start(true));
on('btnRestart', () => start(false)); on('btnRestart2', () => start(false));
on('btnResume', () => setPaused(false)); on('btnPause', () => setPaused(state === 'play'));
on('btnHelpClose', () => toggleHelp(false));
on('btnSilence', () => { audio.setTrueSilence(!audio.trueSilence); hud.set('btnSilence', '静音：' + (audio.trueSilence ? '开' : '关')); });
on('btnQuality', () => applyQuality({ high: 'mid', mid: 'low', low: 'high' }[quality]));
on('apChip', () => toggleAuto());
on('speedChip', () => setSpeed(speedIdx + 1));
on('btnDemo', () => startDemo()); on('btnDemo2', () => startDemo()); on('btnDemo3', () => startDemo());
// 顶栏 / 采样点面板里的文字也能点：等价于按 T / B
const pressKey = (a) => { if (state === 'play') input.pressed.add(a); };
on('modeChip', () => pressKey('mode')); on('sName', () => pressKey('site')); on('siteId', () => pressKey('site'));
on('holdChip', () => pressKey('hold'));
input.onGesture = () => audio.unlock();

// ── 时间加速档位（[ / ] 或顶栏）：改的是整体时间压缩 CONFIG.time.compression ──
const SPEEDS = CONFIG.time.speeds;
let speedIdx = Math.max(0, SPEEDS.indexOf(CONFIG.time.compression)), speedShown = '';
function setSpeed(i) {
  speedIdx = ((i % SPEEDS.length) + SPEEDS.length) % SPEEDS.length;
  applySpeed(true);
  hud.log('时间加速 → ×' + SPEEDS[speedIdx], 'info');
}
// 自动驾驶贴近地表时会主动限速（姿态匹配回路与接触判定需要足够的采样率），手动飞行不干预
function applySpeed(force) {
  const want = SPEEDS[speedIdx], eff = Math.min(want, autopilot.engaged ? autopilot.speedCap : 99);
  if (CONFIG.time.compression !== eff) CONFIG.time.compression = eff;
  const txt = '时间 ×' + eff + (eff < want ? '（近地限速）' : '');
  if (force || txt !== speedShown) { speedShown = txt; hud.set('speedChip', txt); }
}
function refreshAutoUi() {
  const on = autopilot.engaged, txt = '自动驾驶：' + (on ? '开 · ' + (autopilot.info || '待命') : '关');
  hud.set('apChip', txt);
  hud.el.apChip.classList.toggle('on', on);
}
function refreshHoldUi() {
  const on = mission.hold, sus = on && mission.holdSuspended;
  hud.html('holdChip', '<kbd>Y</kbd>速度保持：' + (on ? (sus ? '开 · 让位' : '开') : '关'));
  hud.el.holdChip.classList.toggle('on', on);
}
function toggleAuto() {
  if (state !== 'play' && state !== 'paused') return;
  if (state === 'paused') setPaused(false);
  autopilot.toggle();
  refreshAutoUi();
}
// 自动演示：快速开始 + 全程自动驾驶；采样模式按 附着 → 悬停 → 触碰 轮换
let demoCount = 0;
function startDemo() {
  start(true);
  let mode = ['anchor', 'hover', 'touch'][demoCount % 3]; demoCount++;
  if (mode === 'anchor' && !mission.site.attachable) mode = 'hover';
  mission.mode = mode;
  mission.setChecklist(mission.descentList());
  mission.note('自动演示：' + MODE_NAMES[mode] + ' —— 全程自动，按任意飞行键可随时接管', 'info');
  autopilot.engage();
  refreshAutoUi();
}
// 自动驾驶时的视角跟随：贴近地表拉近、采样时缓慢环绕；玩家 4 秒内动过视角就不干预
function autoCamera(dt) {
  if (!autopilot.engaged) return;
  const o = input.orbit;
  if (performance.now() - o.touch < 4000) return;
  const m = mission.m, alt = m.hit ? m.alt : m.surfDist;
  const zoomT = alt < 12 ? 0.62 : alt < 45 ? 0.85 : 1.25;
  o.zoom += (zoomT - o.zoom) * (1 - Math.exp(-1.2 * dt));
  if (mission.phase === 'sampling') o.yaw += dt * 0.06;
}

// ── 调试 / 自动化测试接口（控制台里用 __tw 访问） ──
window.__tw = {
  THREE, CONFIG, mission, phys, ast, probe, input, hud, audio, rig, renderer, scene, camera, ending, start, setView, applyQuality,
  autopilot, setSpeed, toggleAuto, startDemo,
  get state() { return state; },
  get speedIdx() { return speedIdx; },
  // 不渲染直接推进仿真：seconds 秒真实时间，期间按住 keys 里的键（KeyW / ShiftLeft …）
  sim(seconds, keys = []) {
    for (const k of keys) input.keys.add(k);
    for (let t = 0; t < seconds - 1e-9; t += 1 / 30) { if (autopilot.engaged) autopilot.update(1 / 30); applySpeed(); input.update(); mission.step(1 / 30, input); }
    for (const k of keys) input.keys.delete(k);
    input.update(); syncScene(0);
  },
  tap(action) { input.pressed.add(action); },
  pause(p) { setPaused(p); },
  info() { return { tris: renderer.info.render.triangles, calls: renderer.info.render.calls, fps }; },
};

// ── 启动 ──
mission.reset(true);                                              // 开始界面的背景：探测器悬停在 A 点上空 60 m
updateMarker();
applyQuality(params.get('q') || 'high');
hud.booted();
if (params.get('autostart')) start(false); else if (params.get('quick')) start(true);
requestAnimationFrame(frame);
