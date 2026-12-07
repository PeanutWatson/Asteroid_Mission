// 结局演出（开发文档 §8.5）：离开小行星（转场）→ 远离小行星 / 飞向地球（两段镜头）→ 以地球为背景分离返回舱
// → 再入大气（约 12 km/s，超第二宇宙速度，炽白等离子尾迹）→ 任务报告。
// 前三段在主场景里做（小行星、探测器、星空、地球都在），探测器的位姿由这里接管；后两段各建一个独立场景。
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { clamp, lerp, smoothstep, DEG } from './util.js';
import { makeGlowSprite } from './textures.js';
import { makeEarth, earthDirFromSun, earthAngularDeg } from './earth.js';

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _v = new THREE.Vector3(), _q = new THREE.Quaternion(), _m = new THREE.Matrix4();
const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3();
const TAIL = '\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n';

// 等离子尾迹：沿长度方向衰减、中心亮边缘柔的加色锥面
function trailMat(color, gain, len) {
  return new THREE.ShaderMaterial({
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { uColor: { value: new THREE.Color(color[0], color[1], color[2]) }, uGain: { value: gain }, uLen: { value: len } },
    vertexShader: 'uniform float uLen; varying float vT; varying vec3 vN; varying vec3 vV; void main(){ vT = (position.y + uLen * 0.5) / uLen; vN = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position, 1.0); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }',
    // 【陷阱】pow 的底数必须夹到 [0,1]：vT 是插值量，尾迹末端会略微越过 1（1.0 - vT 变成极小的负数），
    // 而 GLSL 里 pow(负数, 非整数) 是未定义行为（多数驱动直接给 NaN）。NaN 写进半浮点渲染目标后，
    // 会被 Bloom 的模糊核扩散成一整块黑色方块 —— 表现就是「返回画面右上角（尾迹远端）一块黑色在闪」。
    fragmentShader: 'uniform vec3 uColor; uniform float uGain; varying float vT; varying vec3 vN; varying vec3 vV; void main(){ float a = pow(clamp(1.0 - vT, 0.0, 1.0), 1.7); float e = pow(clamp(abs(dot(normalize(vN), normalize(vV))), 0.0, 1.0), 1.4); gl_FragColor = vec4(uColor * (a * e * uGain), 1.0);' + TAIL + '}',
  });
}

export class Ending {
  constructor({ scene, camera, probe, hud, stars, sunDir, ast }) {
    this.scene = scene; this.camera = camera; this.probe = probe; this.hud = hud; this.stars = stars; this.sunDir = sunDir; this.ast = ast;
    this.active = false; this.stage = ''; this.t = 0; this.tB = 0; this.sceneS = null; this.sceneB = null;
    this.capB = null; this.cap = null; this.probeC = null; this.detached = false; this.faded = false; this.toast2 = false;
    this.wide = new THREE.Vector3(); this.camFrom = new THREE.Vector3(); this.qFrom = new THREE.Quaternion(); this.fovFrom = 48;
    // 地球方向：与主场景里那颗「暗淡蓝点」完全一致 —— 采样时看到的那颗蓝点，就是最后飞向的那颗地球
    this.toEarth = earthDirFromSun(sunDir);
    // 远离小行星 / 飞向地球（主场景，探测器位姿由这里接管）
    this.shot = 0; this.tShot = 0; this.p0 = new THREE.Vector3(); this.q0 = new THREE.Quaternion();
    this.dirA = new THREE.Vector3(); this.sideA = new THREE.Vector3(); this.upA = new THREE.Vector3();
    this.dirB = new THREE.Vector3(); this.sideB = new THREE.Vector3(); this.upB = new THREE.Vector3();
    // 分离场景（地球为背景）
    this.viewS = new THREE.Vector3(); this.camS = new THREE.Vector3(); this.axisS = new THREE.Vector3();
    this.spinAxis = new THREE.Vector3(); this.capHome = new THREE.Vector3(); this.earthS = null; this.starsS = null; this.flash = null; this.flashT = 9;
    // 再入场景
    this.dirB2 = new THREE.Vector3(); this.sideB2 = new THREE.Vector3(); this.rotAxis = new THREE.Vector3(); this.earthB = null; this.sunB = new THREE.Vector3();
  }

  // 重新开始任务时清场（分离场景里的探测器 / 返回舱都是克隆体，直接丢弃即可）
  reset() {
    if (this.probeC) { this.probeC.removeFromParent(); this.probeC = null; }
    if (this.cap) { this.cap.removeFromParent(); this.cap = null; }
    if (this.flash) { this.flash.removeFromParent(); this.flash = null; }
    this.active = false; this.stage = '';
  }

  // main.js 用它决定这一帧渲染哪个场景：null = 主场景（小行星）
  currentScene() {
    return this.stage === 'reentry' ? this.sceneB : this.stage === 'sep' ? this.sceneS : null;
  }

  start(mission) {
    this.active = true; this.stage = 'out'; this.t = 0; this.tB = 0; this.detached = false; this.faded = false; this.toast2 = false;
    this.camFrom.copy(this.camera.position); this.qFrom.copy(this.camera.quaternion); this.fovFrom = this.camera.fov;
    // 转场前的一小段：远景机位，从受光一侧看探测器离开小行星
    const side = new THREE.Vector3().crossVectors(this.sunDir, UP).normalize();
    this.wide.copy(this.sunDir).multiplyScalar(0.75).addScaledVector(side, 0.55).addScaledVector(UP, 0.25).normalize();
    if (!this.probe.capsule) this.probe.reattachCapsule();
    this.capB = this.probe.capsule.clone(true);                 // 再入场景用的返回舱副本（结局全程不动机体上的原件）
    this.hud.fade(0);
  }

  // ── 远离小行星 / 飞向地球：两段镜头，都在主场景里 ──
  enterDepart() {
    this.stage = 'depart'; this.t = 0; this.shot = 0; this.tShot = 0; this.faded = false;
    this.p0.copy(this.probe.group.position); this.q0.copy(this.probe.group.quaternion);
    // 镜头一的飞离方向：朝太阳一侧（略偏向地球）。相机在太阳一侧回望，探测器的受光面正对相机、小行星在它身后。
    // 【为什么不是直接朝地球飞】地球在太阳的另一侧（相位角 35°），沿地球方向飞离的话相机回望时正好逆光，
    // 探测器只剩一个黑影；朝太阳一侧飞离，镜头一有受光面、镜头二再转向地球。
    this.dirA.copy(this.sunDir).addScaledVector(this.toEarth, 0.3).normalize();
    this.sideA.crossVectors(this.dirA, UP).normalize();
    this.upA.crossVectors(this.sideA, this.dirA).normalize();
    // 镜头二：机头对准地球，离子推力器在机尾；相机在探测器后方，地球是远处的一颗小蓝点
    this.dirB.copy(this.toEarth);
    this.sideB.crossVectors(this.dirB, UP).normalize();
    this.upB.crossVectors(this.sideB, this.dirB).normalize();
    this.hud.fade(0);
    this.hud.toast('离开小行星', '离子电推进 · 飞离目标小行星');
  }

  // ── 分离场景：以地球为背景，探测器在前景 ──
  enterSeparation() {
    this.stage = 'sep'; this.t = 0; this.faded = false; this.detached = false;
    if (!this.sceneS) this.buildS();
    this.mountProbe();
    this.hud.fade(0);
  }

  buildS() {
    const s = this.sceneS = new THREE.Scene();
    this.starsS = this.stars.clone(); s.add(this.starsS);
    const S = this.sunDir;
    // 地球：按真实距离算视直径。CONFIG.ending.sepEarthDistKm = 2.3 万公里 → 视直径约 31°，
    // 在 40° 视场里是一颗占画面三分之一强的大圆盘 —— 近地小天体采样返回的舱器分离画面就是这样，地球就在身后。
    // 近景（detail: 1）才叠高频细节，否则 31° 的圆面只有 88 个纹素宽，糊成一片。
    const D = 1500, ang = earthAngularDeg(CONFIG.ending.sepEarthDistKm);
    this.earthS = makeEarth(D * Math.tan(ang * DEG / 2), { sunW: S, atmo: 1.03, detail: 1, seg: 128 });
    this.earthS.group.position.copy(this.toEarth).multiplyScalar(D);
    s.add(this.earthS.group);
    // 视线：把地球放在画面左上（圆盘半径 15.5°，中心偏左 12°、偏上 5° → 左上大半个地球，右侧留给探测器和返回舱）；
    // 太阳在相机后方（地球相位角 35°，近乎满相），探测器的受光面朝向相机。
    // 做法：把视线从「正对地球」往屏幕右下偏（地球方向上的屏幕右 er / 屏幕上 eu）。
    const er = new THREE.Vector3().crossVectors(this.toEarth, UP).normalize();
    const eu = new THREE.Vector3().crossVectors(er, this.toEarth).normalize();
    this.viewS.copy(this.toEarth).addScaledVector(er, Math.tan(12 * DEG)).addScaledVector(eu, -Math.tan(5 * DEG)).normalize();
    // 返回舱所在的 +Z 面：朝向画面右侧并略微转向相机，分离过程看得见
    const right = new THREE.Vector3().crossVectors(this.viewS, UP).normalize();
    this.axisS.copy(right).multiplyScalar(0.9).addScaledVector(this.viewS, -0.44).normalize();
    this.camS.copy(this.viewS).multiplyScalar(-19).addScaledVector(UP, 1.5);
    const sunL = new THREE.DirectionalLight(CONFIG.render.sunColor, CONFIG.render.sunIntensity);
    sunL.position.copy(S).multiplyScalar(100); s.add(sunL);
    s.add(new THREE.AmbientLight(0xffffff, CONFIG.render.ambient));
    // 分离瞬间的闪光（加色精灵，0.6 s 内熄灭）
    this.flash = new THREE.Sprite(new THREE.SpriteMaterial({ map: makeGlowSprite(128), color: new THREE.Color(2.0, 2.2, 2.6), opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
    s.add(this.flash);
  }

  // 把探测器克隆进分离场景（返回舱单独摘出来交给动画）
  mountProbe() {
    const s = this.sceneS, P = this.probe;
    if (this.probeC) this.probeC.removeFromParent();          // 上一轮留下的克隆体
    if (this.cap) this.cap.removeFromParent();
    for (const sp of P.ion) sp.visible = true;                     // 结局里离子推力器一直亮着
    const g = this.probeC = P.group.clone(true);
    g.position.set(0, 0, 0); g.scale.setScalar(1);
    // 机体姿态：+Z（返回舱面）朝 axisS，+Y 尽量朝上
    _z.copy(this.axisS); _x.crossVectors(UP, _z).normalize(); _y.crossVectors(_z, _x);
    _m.makeBasis(_x, _y, _z); g.quaternion.setFromRotationMatrix(_m);
    s.add(g);
    const cap = g.getObjectByName('capsule');
    cap.position.applyQuaternion(g.quaternion); cap.quaternion.premultiply(g.quaternion);
    g.remove(cap); s.add(cap);
    this.cap = cap;
    this.flashT = 9;
  }

  detach() {
    this.detached = true;
    this.capHome.copy(this.cap.position);
    this.spinAxis.set(0.4, 0.3, 0.1).normalize();
    this.flashT = 0;
    this.hud.toast('返回舱分离', '距地球 ' + (CONFIG.ending.sepEarthDistKm / 1e4).toFixed(1) + ' 万公里 · 样品容器已封装');
  }

  update(dt) {
    if (!this.active) return false;
    const cam = this.camera, hud = this.hud;
    if (this.stage === 'out') {
      // 转场：小行星场景里拉一个远景，1.5 s 内淡出到黑
      this.t += dt;
      const t = this.t, pp = this.probe.group.position;
      const k = smoothstep(0, 1.2, t);
      _a.copy(pp).addScaledVector(this.wide, 20 + 6 * k);
      _m.lookAt(_a, pp, UP); _q.setFromRotationMatrix(_m);
      cam.position.lerpVectors(this.camFrom, _a, k);
      cam.quaternion.slerpQuaternions(this.qFrom, _q, k);
      cam.fov = lerp(this.fovFrom, 38, k); cam.updateProjectionMatrix();
      if (t > 0.4 && !this.faded) { this.faded = true; hud.fade(1); }
      if (t >= 1.5) this.enterDepart();
      return false;
    }
    if (this.stage === 'depart') {
      this.t += dt; this.tShot += dt;
      const P = this.probe.group, half = CONFIG.ending.departDur / 2, t = this.tShot;
      if (this.shot === 0) {
        // ── 镜头一 · 远离小行星 ──
        // 距离按指数增长（延时摄影式的加速）：小行星在 4 秒里从 40 m 外缩到几百米外。
        const s = 40 * (Math.exp(0.72 * t) - 1);
        P.position.copy(this.p0).addScaledVector(this.dirA, s);
        // 姿态：机头（+Z）转向飞离方向，1.4 s 内从当前姿态转过去
        _z.copy(this.dirA); _x.crossVectors(UP, _z).normalize(); _y.crossVectors(_z, _x);
        _q.setFromRotationMatrix(_m.makeBasis(_x, _y, _z));
        P.quaternion.slerpQuaternions(this.q0, _q, smoothstep(0, 1.4, t));
        // 相机：在探测器前方（太阳一侧）回望并缓慢靠近 —— 受光面朝相机，小行星在它身后
        const k = smoothstep(0, half, t);
        _a.copy(P.position).addScaledVector(this.dirA, 30 - 8 * k).addScaledVector(this.sideA, 10 - 3 * k).addScaledVector(this.upA, 6 - 2 * k);
        _v.copy(P.position).addScaledVector(this.dirA, -6);
        _m.lookAt(_a, _v, UP); _q.setFromRotationMatrix(_m);
        cam.position.copy(_a); cam.quaternion.copy(_q); cam.fov = 40; cam.updateProjectionMatrix();
        this.ast.setLOD(P.position.length() > 140);
        if (t > half - 0.7 && !this.faded) { this.faded = true; hud.fade(1); }
        if (t >= half) { this.shot = 1; this.tShot = 0; this.faded = false; hud.fade(0); hud.toast('飞向地球', '距地球约 ' + Math.round(CONFIG.ending.departDistKm / 1e4) + ' 万公里'); }
      } else {
        // ── 镜头二 · 飞向地球 ──
        // 探测器已经离开小行星（它在相机背后），机头对准地球；相机在机尾后方：离子推力器的蓝光在前景，地球是远处的一颗小蓝点。
        P.position.copy(this.dirB).multiplyScalar(600 + 13 * t * t);
        _z.copy(this.dirB); _x.crossVectors(UP, _z).normalize(); _y.crossVectors(_z, _x);
        P.quaternion.setFromRotationMatrix(_m.makeBasis(_x, _y, _z));
        const k = smoothstep(0, half, t);
        _a.copy(P.position).addScaledVector(this.dirB, -(32 - 6 * k)).addScaledVector(this.sideB, 9 - 2 * k).addScaledVector(this.upB, 5 - 1.5 * k);
        _v.copy(P.position).addScaledVector(this.dirB, 120);
        _m.lookAt(_a, _v, UP); _q.setFromRotationMatrix(_m);
        cam.position.copy(_a); cam.quaternion.copy(_q); cam.fov = 40; cam.updateProjectionMatrix();
        this.ast.setLOD(true);
        if (t > half - 0.7 && !this.faded) { this.faded = true; hud.fade(1); }
        if (t >= half) this.enterSeparation();
      }
      return false;
    }
    if (this.stage === 'sep') {
      // 地球背景前：探测器 → 返回舱沿 +Z 面推出，再加速飞向地球
      this.t += dt;
      const t = this.t, pp = this.probeC.position;
      if (!this.detached && t >= 2.0) this.detach();
      if (this.detached) {
        const tau = t - 2.0;
        this.cap.position.copy(this.capHome).addScaledVector(this.axisS, 0.5 * tau).addScaledVector(this.toEarth, 0.45 * tau * tau);
        this.cap.rotateOnWorldAxis(this.spinAxis, 0.3 * dt);
        pp.addScaledVector(this.axisS, -0.1 * dt);                 // 探测器反向缓慢退开（离子推进）
      }
      // 分离闪光：跟着返回舱，0.6 s 内熄灭
      if (this.flashT < 0.6) {
        this.flashT += dt;
        const k = clamp(this.flashT / 0.6, 0, 1);
        this.flash.position.copy(this.cap.position);
        this.flash.material.opacity = (1 - k) * (1 - k);
        this.flash.scale.setScalar(0.7 + 3.0 * k);
      } else if (this.flash.material.opacity !== 0) this.flash.material.opacity = 0;
      // 相机：缓慢前推，视线从探测器跟到返回舱
      const k = smoothstep(0, 7.4, t), k2 = smoothstep(2.2, 6.0, t);
      _a.copy(this.camS).addScaledVector(this.viewS, 2.4 * k);
      _v.copy(pp);
      if (this.detached) _v.lerp(this.cap.position, k2 * 0.75);
      _m.lookAt(_a, _v, UP); _q.setFromRotationMatrix(_m);
      cam.position.copy(_a); cam.quaternion.copy(_q);
      cam.fov = 40; cam.updateProjectionMatrix();
      this.starsS.position.copy(cam.position);
      this.earthS.spin(dt, 0.02, 0.035);
      if (t > 6.6 && !this.faded) { this.faded = true; hud.fade(1); }
      if (t >= 7.6) this.enterReentry();
      return false;
    }
    // ── 再入场景 ──
    this.tB += dt;
    const t = this.tB, k = clamp(t / 7.6, 0, 1), h = this.capHolder;
    this.earthB.spin(dt, 0.02, 0.03, this.rotAxis);                 // 地表在脚下掠过，云层相对地表再漂一点
    h.position.set((Math.random() - 0.5) * 0.03, (Math.random() - 0.5) * 0.03, (Math.random() - 0.5) * 0.03);
    const P = this.sparks, n = P.n;
    for (let i = 0; i < n; i++) {
      P.life[i] -= dt;
      if (P.life[i] <= 0) {
        P.pos[i * 3] = (Math.random() - 0.5) * 0.7; P.pos[i * 3 + 1] = 0.1 + Math.random() * 0.5; P.pos[i * 3 + 2] = (Math.random() - 0.5) * 0.7;
        P.vel[i * 3] = (Math.random() - 0.5) * 7; P.vel[i * 3 + 1] = 26 + Math.random() * 34; P.vel[i * 3 + 2] = (Math.random() - 0.5) * 7;
        P.life[i] = 0.35 + Math.random() * 0.6;
      } else {
        P.pos[i * 3] += P.vel[i * 3] * dt; P.pos[i * 3 + 1] += P.vel[i * 3 + 1] * dt; P.pos[i * 3 + 2] += P.vel[i * 3 + 2] * dt;
        if (P.pos[i * 3 + 1] > 70) P.life[i] = 0;
      }
    }
    P.pts.geometry.attributes.position.needsUpdate = true;
    const fl = 0.9 + 0.1 * Math.sin(t * 47) + 0.06 * Math.sin(t * 31.7);
    this.core.material.uniforms.uGain.value = 1.0 * fl; this.sheath.material.uniforms.uGain.value = 0.8 * fl;
    this.glow.scale.setScalar(4.6 * fl);
    // 相机：侧前方回望返回舱，尾迹伸向远处；缓慢横移
    cam.position.copy(this.dirB2).multiplyScalar(5 - 1.5 * k).addScaledVector(this.sideB2, 6 + 1.2 * k).addScaledVector(UP, 1.2 + 0.5 * k);
    cam.up.copy(UP);
    cam.lookAt(_v.copy(this.dirB2).multiplyScalar(-2.5).addScaledVector(UP, -2.2));
    cam.fov = 42; cam.updateProjectionMatrix();
    this.starsB.position.copy(cam.position);
    if (t > 3.8 && !this.toast2) { this.toast2 = true; hud.toast('返回舱', '再入地球大气 · 下一个返回窗口着陆'); }
    if (t > 6.7 && !this.faded) { this.faded = true; hud.fade(1); }
    return t >= 7.6;
  }

  enterReentry() {
    this.stage = 'reentry'; this.tB = 0; this.faded = false;
    if (!this.sceneB) this.buildB();
    this.hud.fade(0);
    this.hud.toast('再入地球大气', '约 12 km/s · 超第二宇宙速度');
  }

  // 再入场景：地球边缘 + 返回舱（防热大底迎风）+ 炽白等离子尾迹
  buildB() {
    const s = this.sceneB = new THREE.Scene();
    this.starsB = this.stars.clone(); s.add(this.starsB);
    const R = 1000;
    this.sunB.set(0.55, 0.3, 0.78).normalize();
    // 高度 60、镜头再往下压一点：贴着地平线看（原来的 16）时，画面里只有地平线附近 1–2° 弧长的一条地表，
    // 贴图被放大到整屏只有一个纹素 —— 地球看着就是一块纯色。抬高并压低视线后，下方四成画面是地表，云和陆地才看得见。
    // 大气壳只到 1.012R：相机在 1.06R 处，壳再大一点镜头就钻进去了（会整屏发蓝）。
    this.earthB = makeEarth(R, { sunW: this.sunB, atmo: 1.012, detail: 1 });
    this.earthB.group.position.set(0, -(R + 60), 0);
    // 绕 X 轴转 90°：相机在小行星场景里是从地球「头顶」往下看的，而那个头顶正好是等距柱状贴图的极点 ——
    // 经线在那里汇聚成一点，高频细节会拉成放射状条纹。转过来之后镜头看到的是赤道一带，纹理最密、也没有极点收缩。
    this.earthB.group.rotation.x = Math.PI / 2;
    s.add(this.earthB.group);

    // 飞行方向：略向下俯冲；返回舱的大底（局部 −Y）迎着气流
    this.dirB2.set(-0.9, -0.25, -0.35).normalize();
    this.sideB2.crossVectors(UP, this.dirB2).normalize();
    this.rotAxis.crossVectors(this.dirB2, UP).normalize();
    const h = this.capHolder = new THREE.Group();
    this.capB.position.set(0, 0, 0); this.capB.quaternion.identity(); this.capB.scale.setScalar(1);
    h.add(this.capB);
    h.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), this.dirB2);
    s.add(h);
    const sunL = new THREE.DirectionalLight(0xfff3e2, 4); sunL.position.copy(this.sunB).multiplyScalar(100); s.add(sunL);
    const pl = new THREE.PointLight(0xffd2b0, 60, 14, 2); pl.position.set(0, -0.7, 0); h.add(pl);

    // 尾迹：白热内核 + 橙粉外鞘 + 激波层 + 火花
    const mk = (r0, r1, len, color, gain) => {
      const g = new THREE.CylinderGeometry(r1, r0, len, 40, 1, true), m = new THREE.Mesh(g, trailMat(color, gain, len));
      m.position.y = len / 2 + 0.02; m.frustumCulled = false; h.add(m); return m;
    };
    this.core = mk(0.3, 0.85, 42, [8, 7.4, 6.8], 1.0);
    this.sheath = mk(0.4, 2.8, 64, [2.4, 0.8, 0.42], 0.8);
    const shock = new THREE.Mesh(new THREE.SphereGeometry(0.62, 32, 12, 0, Math.PI * 2, Math.PI * 0.56, Math.PI * 0.44),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(1.8, 0.7, 0.3), transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
    shock.position.y = 0.12; h.add(shock);
    const tex = makeGlowSprite(128);
    this.glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color: new THREE.Color(3.2, 2.3, 1.7), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
    this.glow.position.y = -0.05; h.add(this.glow);
    const n = 500, pos = new Float32Array(n * 3).fill(1e4), pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(pg, new THREE.PointsMaterial({ map: tex, color: new THREE.Color(3.2, 2.2, 1.3), size: 0.22, sizeAttenuation: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    pts.frustumCulled = false; h.add(pts);
    this.sparks = { pts, pos, n, life: new Float32Array(n), vel: new Float32Array(n * 3) };
  }
}
