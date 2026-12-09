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
import { Input, PICK_KEYS } from './input.js';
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
// 地球：距小行星 4300 万公里（采样阶段的设定距离），真实视直径只有 0.017°（1080p、48° 视场下半个像素）。
// 画面上按 CONFIG.earth.minAngularDeg 放大到「看得见、但依然只是远处一颗小蓝点」的圆面，并叠一层极淡的蓝色光晕；
// 方向与结局演出共用（相对太阳相位角 35°，近乎满相），所以采样时看到的那颗蓝点，就是最后飞向的那颗地球。
const earthDir = earthDirFromSun(sunDir);
const EARTH_D = 3300;                                                                                   // 场景里的摆放距离（sky 组跟着相机走）
const earthAng = Math.max(earthAngularDeg(), CONFIG.earth.minAngularDeg);
const earth = makeEarth(EARTH_D * Math.tan(earthAng * DEG / 2), { sunW: sunDir, atmo: 0, halo: 5 });
earth.group.position.copy(earthDir).multiplyScalar(EARTH_D);
sky.add(earth.group);

// ── 小行星与探测器 ──
// 欢迎页（含键位表）是静态 HTML，首帧就能看到；这里只负责把「模型加载到哪一步」写回卡片，
// 并在模块 / 模型全部就绪后才放开开始按钮 —— 加载期间按钮是灰的，不会出现「点了没反应」。
const loadEl = document.getElementById('loadState');
function setLoad(text, mode) {
  if (!loadEl) return;
  if (mode === 'done') { loadEl.classList.add('done'); return; }
  loadEl.classList.toggle('bad', mode === 'bad');
  const t = loadEl.querySelector('span');
  if (t && t.textContent !== text) t.textContent = text;
}
const MB = 1048576;
function onAstProgress(stage, loaded, total) {
  if (stage === 'load') {
    const pct = total > 0 ? Math.floor(loaded / total * 100) : 0;
    setLoad(pct ? '正在加载小行星地形模型 ' + pct + ' %' : '正在加载小行星地形模型 · ' + (loaded / MB).toFixed(1) + ' MB');
  } else setLoad('正在生成小行星表面与材质…');
}
let ast;
try {
  ast = await Asteroid.create({ level: CONFIG.quality.high.level, onProgress: onAstProgress });
} catch (err) {
  setLoad('小行星模型没能加载（' + ((err && err.message) || err) + '）。请改用同目录下的 启动游戏.bat 打开本页。', 'bad');
  throw err;
}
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
let bannerDismissed = false;                                     // 决策横幅：玩家点过 ✕ 后本轮不再显示
function start(quick) {
  ending.reset();
  mission.reset(quick);
  bannerDismissed = false; syncBanner();                        // 新一局：横幅按新状态重新计算
  if (!quick) audio.deploy();
  updateMarker();
  rig.init = false; rig.view = 0; rig.blend = 1;
  input.orbit.yaw = 0; input.orbit.pitch = 0; input.orbit.zoom = 1;
  input.clearPressed();
  for (const n of ['start', 'end', 'pause', 'help', 'pick']) hud.show(n, false);
  hud.root.classList.remove('cine'); hud.fade(0);
  canvas.classList.remove('nav');
  state = 'play';
}
function setPaused(p) {
  if (p && state === 'play') { state = 'paused'; hud.show('pause', true); }
  else if (!p && state === 'paused') {
    state = 'play'; hud.show('pause', false); last = performance.now();
    if (!helpOpen()) hud.show('help', false);
  }
}
// 键位表（H）：任何状态下都能调出。飞行中打开时仿真停住，但不弹「已暂停」卡片 —— 关闭后无缝继续。
const helpOpen = () => !hud.el.help.classList.contains('hidden');
let helpAuto = false;                       // 本次键位表是否由「飞行中按 H」自动暂停打开的
function toggleHelp(force) {
  const on = force === undefined ? !helpOpen() : force;
  if (on === helpOpen()) return;
  hud.show('help', on);
  input.clearPressed();
  if (on) {
    if (state === 'play') { helpAuto = true; state = 'paused'; }
    hud.show('pause', false);                                   // 键位表独占画面，背后不透出暂停卡片
  } else if (helpAuto) {
    helpAuto = false;
    if (state === 'paused') { state = 'play'; hud.show('pause', false); last = performance.now(); }
  } else if (state === 'paused') hud.show('pause', true);        // 原本就是手动暂停：关闭键位表后回到暂停卡片
}

// ── 决策横幅：「采样方式还没选」的常驻提醒 ──
// B 方案：扫描完成时不打断飞行，只在顶部挂一条明显的横幅；玩家点它（或按 F1）才打开选择卡。
// 必须常驻 —— 3.5 s 就消失的 toast 一旦错过就再也回不来，而这是本次任务最关键的决定。
const bannerEl = document.getElementById('banner');
function bannerWant() {
  return !mission.modeChosen && !bannerDismissed && !!mission.site.scanned
    && (mission.phase === 'survey' || mission.phase === 'descent')
    && state !== 'menu' && state !== 'over' && !hud.root.classList.contains('cine');
}
// 引导卡（#center）整体下移到横幅下方。这里用实际量到的高度写 inline top，
// 不用 #hud 上的 class：hud.syncRoot() 每次重建 className 都会把它擦掉。
function layoutBanner() {
  const center = document.getElementById('center');
  if (!bannerEl.classList.contains('on')) { center.style.top = ''; return; }
  center.style.top = (bannerEl.offsetTop + bannerEl.offsetHeight + Math.round(window.innerHeight * 0.014)) + 'px';
}
function syncBanner() {
  const want = bannerWant();
  if (bannerEl.classList.contains('on') === want) return;         // 状态没变就不碰 DOM（避免每帧强制重排）
  bannerEl.classList.toggle('on', want);
  layoutBanner();
}
window.addEventListener('resize', layoutBanner);                  // 字号随窗口变，横幅高度也会变
// 注意：onScanned 必须挂在这里、而不是 mission.reset() 之前只赋一次 —— reset() 会把回调重置成空函数，
// 那样只有第一局能收到「扫描完成」。这里在构造之后再挂上，reset 内部不会覆盖它（见 mission.js 构造函数）。
const bannerTextEl = document.getElementById('bannerText');
mission.onScanned = () => {                                     // 扫描完成：横幅亮起并呼吸一下，提示「有个决定没做」
  if (mission.modeChosen) return;
  bannerDismissed = false;
  bannerTextEl.textContent = '扫描结果已出 · 按 F1 或点这里';
  syncBanner();
  bannerEl.classList.remove('pulse');
  void bannerEl.offsetWidth;                                    // 重新触发动画
  bannerEl.classList.add('pulse');
  hud.log('采样点已扫描：按 F1（或点顶部横幅）选择采样方式', 'warn');
};
function dismissBanner() { bannerDismissed = true; syncBanner(); }

// ── 采样方式选择卡（F1 / 顶栏模式标签 / 第一次进入下降阶段时自动弹出）──
// 采样方式是全局决策：三种方式的样品量与失败风险差别极大，不能靠盲按 T 循环去猜。
// 卡片独占画面、仿真暂停；选中即写入 mission.mode（下降中换方式会重置下降检查单）。
const MODE_ORDER = ['touch', 'hover', 'anchor'];
// 三种方式的取舍：一句话说清「图什么 / 付出什么」，而不是只堆数据。
const PICK_META = {
  touch: { tag: '新手推荐', desc: '悬停在 4 m，采样触手自己伸下去触地，然后自动复飞 —— 全程不落地。样品偏少，但几乎不会失败。', risk: 1 },
  hover: { tag: '折中', desc: '靠 RCS 把位置钉在 0.5 m 以内并保持 20 s，机械臂下探采集。样品够用，但全程要用手抵消漂移。', risk: 2 },
  anchor: { tag: '收益最高', desc: '展开缓冲腿落到地表，锚固钻扎进表层，四点采样后再放样。唯一能拿满目标样品量，但六步流程错一步就前功尽弃。', risk: 3 },
};
const pickOpen = () => !hud.el.pick.classList.contains('hidden');
function pickCond(m) {
  const S = CONFIG.sampling, A = S.anchor;
  if (m === 'touch') return { ok: true, text: '任何采样点都可以：不落地，只要求悬停稳定' };
  if (m === 'hover') return { ok: true, text: '任何采样点都可以：要求悬停位置误差 ≤ ' + S.hover.posTol + ' m' };
  return mission.site.attachable
    ? { ok: true, text: '当前采样点在两极可附着区（距自转轴 ≤ ' + CONFIG.asteroid.attachRho + ' m）' }
    : { ok: false, text: '需要两极可附着区（距自转轴 ≤ ' + CONFIG.asteroid.attachRho + ' m）：当前点靠赤道，离心力会把探测器甩开 —— 先按 B 换点' };
}
const pips = (n) => '<span class="pips ' + ['low', 'mid', 'high'][n - 1] + '">' + [1, 2, 3].map((i) => '<i class="' + (i <= n ? 'on' : '') + '"></i>').join('') + '</span>';
function pickHtml() {
  const S = CONFIG.sampling, A = S.anchor;
  const rows = {
    touch: ['' + S.touch.massMin + '–' + S.touch.massMax + ' g', '触地速度 > ' + S.touch.contactSpeedMax + ' m/s'],
    hover: ['' + S.hover.massMin + '–' + S.hover.massMax + ' g', '位置误差 > ' + S.hover.posTol + ' m'],
    anchor: ['' + (A.points * A.massPerPoint) + ' g', '预压超 ' + A.pressMax + ' s 会吹散'],
  };
  return MODE_ORDER.map((m) => {
    const meta = PICK_META[m], c = pickCond(m), r = rows[m], on = mission.mode === m;
    const isRec = m === 'touch' && !mission.modeChosen;
    const idx = MODE_ORDER.indexOf(m) + 1;
    return '<button class="pickCard' + (on ? ' on' : '') + (isRec ? ' rec' : '') + '" data-mode="' + m + '"' + (c.ok ? '' : ' disabled') + '>' +
      '<h3>' + MODE_NAMES[m].replace('采样', '') + '采样<kbd>' + idx + '</kbd><span class="pcTag">' + meta.tag + '</span></h3>' +
      '<p class="pcDesc">' + meta.desc + '</p>' +
      '<dl>' +
        '<dt>样品量</dt><dd>' + r[0] + (m === 'anchor' ? '（唯一能拿满 ' + S.goalMass + ' g）' : '') + '</dd>' +
        '<dt>操作难度</dt><dd>' + pips(meta.risk) + '</dd>' +
        '<dt>主要风险</dt><dd>' + r[1] + '</dd>' +
      '</dl>' +
      '<p class="pcNeed ' + (c.ok ? 'ok' : 'bad') + '">' + (c.ok ? '✓ ' : '✕ ') + c.text + '</p>' +
      '</button>';
  }).join('');
}
function renderPick() {
  hud.el.pickGrid.innerHTML = pickHtml();
  for (const b of hud.el.pickGrid.querySelectorAll('.pickCard')) {
    b.addEventListener('click', () => {
      if (b.disabled) return;
      if (mission.applyMode(b.dataset.mode)) { audio.beep(); renderPick(); }
    });
  }
  const go = document.getElementById('btnPickGo');
  const inDescent = mission.phase === 'descent';
  go.textContent = inDescent ? '继续下降（Enter）' : '开始下降（Enter）';
  document.getElementById('btnPickBack').textContent = inDescent ? '关闭（Esc）' : '返回（Esc）';
  const hint = document.getElementById('pickHint');
  hint.textContent = inDescent
    ? '下降途中换方式会重置下降检查单，需要重新核对目标悬停高度（' + mission.hoverAltFor() + ' m）。'
    : '选好后按「开始下降」进入下降阶段；下降途中随时可以按 F1 回到本页更换。';
  hint.style.color = inDescent ? 'var(--warn)' : '';
  syncModeChip();
  syncBanner();                                                 // 选完方式后横幅立即消失
}
// 顶栏采样方式标签：未选定方式时显示「· 待选」并高亮，让玩家知道这里有个决定没做
function syncModeChip() {
  const e = hud.el.modeChip;
  hud.set('modeChip', mission.modeChosen ? MODE_NAMES[mission.mode] : MODE_NAMES[mission.mode] + ' · 待选');
  const pre = mission.phase === 'cruise' || mission.phase === 'survey' || mission.phase === 'descent';
  e.classList.toggle('on', !mission.modeChosen && pre);
}
function openPick() {
  if (pickOpen()) return;
  renderPick();
  hud.show('pick', true);
  hud.show('pause', false); hud.show('help', false);
  if (state === 'play') { pickAuto = true; state = 'paused'; }
}
let pickAuto = false;
function closePick() {
  if (!pickOpen()) return;
  hud.show('pick', false);
  if (pickAuto) { pickAuto = false; if (state === 'paused') { state = 'play'; last = performance.now(); } }
  else if (state === 'paused') hud.show('pause', true);
}
function togglePick() { if (pickOpen()) closePick(); else openPick(); }

// 卡片打开时，数字键 / Enter / Esc 直接在 keydown 里处理，不进「下一帧才消费」的按键队列 ——
// 否则同一帧里连按（比如 3 选附着、紧接着 Enter 开始下降）会丢掉后一个键。
const PICK_BIND = { Digit1: 'p1', Digit2: 'p2', Digit3: 'p3', Numpad1: 'p1', Numpad2: 'p2', Numpad3: 'p3', Enter: 'enter', NumpadEnter: 'enter', Escape: 'close', KeyP: 'close' };
window.addEventListener('keydown', (e) => {
  if (!pickOpen() || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target && e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  const a = PICK_BIND[e.code];
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();                                          // 抓住阶段拦下：不再进 input 的队列
  if (a === 'close') closePick();
  else if (a === 'enter') pickGo(true);
  else if (mission.applyMode(MODE_ORDER[+a[1] - 1])) { audio.beep(); renderPick(); }
}, true);// 「开始下降」：
//   · 卡片里点：先按当前选中的方式落地，再关闭卡片继续飞
//   · Enter / 「开始下降」按钮：没选过方式就先弹卡让玩家选，选过就直接进下降
function pickGo(inCard) {
  if (mission.phase !== 'descent') {
    if (!mission.modeChosen) { openPick(); return; }           // 第一次：先让玩家明确选一种
    mission.beginDescent();
  }
  if (inCard) closePick();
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
  syncBanner();
  syncModeChip();
  input.update();
  if (state === 'play' || state === 'paused') {
    if (input.take('view')) setView((rig.view + 1) % 3);
    if (input.take('pause')) {
      if (helpOpen()) toggleHelp(false);
      else if (pickOpen()) closePick();                          // Esc 先关采样方式卡，再退出暂停
      else setPaused(state === 'play');
    }
  } else if (state === 'menu' || state === 'over') {
    if (input.take('enter')) { start(false); return; }
    input.take('pause'); input.take('view');
  }
  if (pickOpen()) {                                              // 卡片独占时只响应卡片自己的键，飞行键一律吞掉
    if (input.take('pick')) closePick();
    for (let i = 1; i <= 3; i++) if (input.take('p' + i)) { if (mission.applyMode(MODE_ORDER[i - 1])) { audio.beep(); renderPick(); } }
    if (input.take('enter')) pickGo(true);
    input.drop(PICK_KEYS);                                       // 其余卡片键不再漏给任务状态机
  } else {
    if (input.take('pick')) openPick();
    if (input.take('enter') && (mission.phase === 'cruise' || mission.phase === 'survey')) pickGo(false);   // 第一次进入下降：先弹卡
  }

  if (input.take('camReset')) { input.orbit.yaw = 0; input.orbit.pitch = 0; input.orbit.zoom = 1; }
  if (input.take('autopilot')) toggleAuto();
  if (input.take('speedUp')) setSpeed(speedIdx + 1);
  if (input.take('speedDown')) setSpeed(speedIdx - 1);
  if (input.take('volUp')) setVol('bgm', audio.bgmVolume + 0.05);
  if (input.take('volDown')) setVol('bgm', audio.bgmVolume - 0.05);
  if (input.take('sfxUp')) setVol('sfx', audio.sfxVolume + 0.05);
  if (input.take('sfxDown')) setVol('sfx', audio.sfxVolume - 0.05);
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
on('btnSilence', () => { audio.setTrueSilence(!audio.trueSilence); hud.set('btnSilence', '静音：' + (audio.trueSilence ? '开' : '关')); syncVol(); });
on('btnQuality', () => applyQuality({ high: 'mid', mid: 'low', low: 'high' }[quality]));
on('apChip', () => toggleAuto());
on('speedChip', () => setSpeed(speedIdx + 1));
on('btnDemo', () => startDemo()); on('btnDemo2', () => startDemo()); on('btnDemo3', () => startDemo());
// 顶栏 / 采样点面板里的文字也能点：等价于按 T / B
const pressKey = (a) => { if (state === 'play') input.pressed.add(a); };
on('modeChip', () => openPick());                                // 顶栏模式标签 = 采样方式入口（按 F1 同效）
bannerEl.addEventListener('click', (e) => {
  if (e.target.closest('#bannerClose')) { dismissBanner(); return; }   // ✕：稍后再说
  openPick();
});
on('btnPickGo', () => pickGo(true));
on('btnPickBack', () => closePick());
on('sName', () => pressKey('site')); on('siteId', () => pressKey('site'));
on('holdChip', () => pressKey('hold'));
on('helpChip', () => toggleHelp());                              // 底栏「H 键位」：鼠标也能叫出键位表
input.onGesture = () => audio.unlock();

// ── 音量（顶栏「音乐 / 音效」两条滑块 + - / = 与 , / . 快捷键）：录屏配解说时把人声的位置留出来 ──
// 调过的值进 localStorage，下次打开还是这个音量，不用每次录屏前重新拉。
const volCtl = [
  { key: 'bgm', el: document.getElementById('bgmVol'), out: document.getElementById('bgmVolVal'),
    wrap: document.getElementById('volWrap'), get: () => audio.bgmVolume, set: (v) => audio.setBgmVolume(v, true) },
  { key: 'sfx', el: document.getElementById('sfxVol'), out: document.getElementById('sfxVolVal'),
    wrap: document.getElementById('sfxWrap'), get: () => audio.sfxVolume, set: (v) => audio.setSfxVolume(v, true) },
];
function syncVol() {
  for (const c of volCtl) {
    const pct = Math.round(c.get() * 100);
    if (c.el.value !== String(pct)) c.el.value = String(pct);
    c.el.style.setProperty('--p', pct + '%');                            // 轨道左侧白色填充的长度
    c.out.textContent = pct + '%';
    c.wrap.classList.toggle('off', pct === 0 || audio.trueSilence);      // 0% 或静音时整条控件变暗
  }
}
function setVol(key, v) { volCtl.find((c) => c.key === key).set(v); syncVol(); }
for (const c of volCtl) {
  c.el.addEventListener('input', () => { audio.unlock(); c.set(c.el.value / 100); syncVol(); });
  c.el.addEventListener('change', () => c.el.blur());                    // 松手就交还键盘：快捷键与飞行键继续生效
}
syncVol();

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
  // 速度保持默认开；只要当前不是自动驾驶（含挂起）就显示「开」。自动驾驶接通时挂起，并由它接手平移控制
  const on = mission.hold, sus = autopilot.engaged;
  hud.html('holdChip', '<kbd>Y</kbd>速度保持：' + (on ? (sus ? '开 · 让位' : '开') : '关'));
  hud.el.holdChip.classList.toggle('on', on && !sus);
}
function toggleAuto() {
  if (state !== 'play' && state !== 'paused') return;
  if (helpOpen()) return;                                        // 键位表打开时不改飞行状态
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
  mission.applyMode(mode);                                        // 走正规入口：同步检查单 / 采样方式状态，避免演示中弹「还没选方式」横幅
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
setLoad('', 'done');
for (const id of ['btnStart', 'btnQuick', 'btnDemo']) {           // 场景全部就绪后才放开开始按钮
  const b = document.getElementById(id);
  if (b) { b.disabled = false; b.title = ''; }
}
if (params.get('autostart')) start(false); else if (params.get('quick')) start(true);
requestAnimationFrame(frame);
