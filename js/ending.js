// 结局演出（开发文档 §8.5）：离开小行星（转场）→ 以地球为背景分离返回舱 → 飞向地球 → 再入大气（约 12 km/s，超第二宇宙速度，炽白等离子尾迹）→ 任务报告。
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { clamp, lerp, smoothstep, DEG } from './util.js';
import { makeGlowSprite } from './textures.js';

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _v = new THREE.Vector3(), _q = new THREE.Quaternion(), _qi = new THREE.Quaternion(), _m = new THREE.Matrix4();
const _x = new THREE.Vector3(), _y = new THREE.Vector3(), _z = new THREE.Vector3();
const TAIL = '\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n';
const VS_SPHERE = 'varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){ vN = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position, 1.0); vV = normalize(-mv.xyz); vP = position; gl_Position = projectionMatrix * mv; }';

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

// 地球（云层 + 晨昏线 + 大气边缘辉光）。uSun 必须是「地球本体坐标系」下的太阳方向 —— 地球自转时要把世界系太阳方向转回来，
// 否则昼夜分界线会跟着球一起转。返回 { group, uSun }。
function makeEarth(R, sunWorld) {
  const earth = new THREE.Mesh(new THREE.SphereGeometry(R, 128, 96), new THREE.ShaderMaterial({
    uniforms: { uSun: { value: sunWorld.clone() } },
    vertexShader: VS_SPHERE,
    fragmentShader: 'uniform vec3 uSun; varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){' +
      ' float ndv = clamp(dot(normalize(vN), normalize(vV)), 0.0, 1.0); float rim = pow(1.0 - ndv, 2.2); vec3 p = normalize(vP);' +
      ' float cl = sin(p.x * 17.0 + sin(p.y * 11.0) * 2.0) * sin(p.y * 23.0 + p.z * 9.0) + 0.5 * sin(p.z * 41.0 + p.x * 29.0);' +
      ' float cloud = smoothstep(0.5, 1.1, cl); float day = smoothstep(-0.3, 0.4, dot(p, uSun));' +
      ' vec3 col = mix(vec3(0.012, 0.03, 0.075), vec3(0.09, 0.13, 0.2), cloud);' +
      ' col = mix(col, col * 4.0 + vec3(0.02, 0.05, 0.1), day * 0.6);' +
      ' col += vec3(0.18, 0.42, 0.95) * rim * (0.25 + 0.75 * day);' +
      ' gl_FragColor = vec4(col, 1.0);' + TAIL + '}',
  }));
  const atmo = new THREE.Mesh(new THREE.SphereGeometry(R * 1.012, 128, 96), new THREE.ShaderMaterial({
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    vertexShader: VS_SPHERE,
    fragmentShader: 'varying vec3 vN; varying vec3 vV; void main(){ float ndv = clamp(dot(normalize(vN), normalize(vV)), 0.0, 1.0); gl_FragColor = vec4(vec3(0.25, 0.55, 1.0) * pow(1.0 - ndv, 5.0) * 1.6, 1.0);' + TAIL + '}',
  }));
  const group = new THREE.Group(); group.add(earth, atmo);
  return { group, uSun: earth.material.uniforms.uSun };
}

export class Ending {
  constructor({ scene, camera, probe, hud, stars, sunDir }) {
    this.scene = scene; this.camera = camera; this.probe = probe; this.hud = hud; this.stars = stars; this.sunDir = sunDir;
    this.active = false; this.stage = ''; this.t = 0; this.tB = 0; this.sceneS = null; this.sceneB = null;
    this.capB = null; this.cap = null; this.probeC = null; this.detached = false; this.faded = false; this.toast2 = false;
    this.wide = new THREE.Vector3(); this.camFrom = new THREE.Vector3(); this.qFrom = new THREE.Quaternion(); this.fovFrom = 48;
    // 分离场景（地球为背景）
    this.toEarth = new THREE.Vector3(); this.viewS = new THREE.Vector3(); this.camS = new THREE.Vector3(); this.axisS = new THREE.Vector3();
    this.spinAxis = new THREE.Vector3(); this.capHome = new THREE.Vector3(); this.rotS = new THREE.Vector3(); this.earthS = null; this.starsS = null;
    // 再入场景
    this.dirB = new THREE.Vector3(); this.sideB = new THREE.Vector3(); this.rotAxis = new THREE.Vector3(); this.earthB = null; this.sunB = new THREE.Vector3();
  }

  // 重新开始任务时清场（分离场景里的探测器 / 返回舱都是克隆体，直接丢弃即可）
  reset() {
    if (this.probeC) { this.probeC.removeFromParent(); this.probeC = null; }
    if (this.cap) { this.cap.removeFromParent(); this.cap = null; }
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
    // 地球摆在太阳的另一侧（相位角约 35°）：从探测器看过去是一轮近乎满相的蓝色地球，而不是一弯月牙
    const side = new THREE.Vector3().crossVectors(S, UP).normalize();
    this.toEarth.copy(S).multiplyScalar(-1).addScaledVector(side, 0.7).normalize();
    const R = 1000;
    this.earthS = makeEarth(R, S);
    this.earthS.group.position.copy(this.toEarth).multiplyScalar(1500);          // 视半径约 42°：地球占掉大半个画面
    s.add(this.earthS.group);
    this.rotS.set(0.25, 1, 0.1).normalize();                                     // 地球缓慢自转（云层横向滑过）
    // 视线：从太阳一侧看向地球 —— 太阳在相机后上方约 55°，探测器的受光面正好朝向相机
    const sp = S.clone().addScaledVector(this.toEarth, -S.dot(this.toEarth)).normalize();
    this.viewS.copy(this.toEarth).multiplyScalar(Math.cos(20 * DEG)).addScaledVector(sp, Math.sin(20 * DEG)).normalize();
    // 返回舱所在的 +Z 面：朝向画面右侧并略微转向相机，分离过程看得见
    const right = new THREE.Vector3().crossVectors(this.viewS, UP).normalize();
    this.axisS.copy(right).multiplyScalar(0.9).addScaledVector(this.viewS, -0.44).normalize();
    this.camS.copy(this.viewS).multiplyScalar(-12.5).addScaledVector(UP, 1.0);
    const sunL = new THREE.DirectionalLight(CONFIG.render.sunColor, CONFIG.render.sunIntensity);
    sunL.position.copy(S).multiplyScalar(100); s.add(sunL);
    s.add(new THREE.AmbientLight(0xffffff, CONFIG.render.ambient));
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
  }

  detach() {
    this.detached = true;
    this.capHome.copy(this.cap.position);
    this.spinAxis.set(0.4, 0.3, 0.1).normalize();
    this.hud.toast('返回舱分离', '样品容器已封装 · 飞向地球');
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
      if (t >= 1.5) this.enterSeparation();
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
      // 相机：缓慢前推，视线从探测器跟到返回舱
      const k = smoothstep(0, 7.4, t), k2 = smoothstep(2.2, 6.0, t);
      _a.copy(this.camS).addScaledVector(this.viewS, 2.4 * k);
      _v.copy(pp);
      if (this.detached) _v.lerp(this.cap.position, k2 * 0.75);
      _m.lookAt(_a, _v, UP); _q.setFromRotationMatrix(_m);
      cam.position.copy(_a); cam.quaternion.copy(_q);
      cam.fov = 40; cam.updateProjectionMatrix();
      this.starsS.position.copy(cam.position);
      this.earthS.group.rotateOnWorldAxis(this.rotS, dt * 0.012);
      this.earthS.uSun.value.copy(this.sunDir).applyQuaternion(_qi.copy(this.earthS.group.quaternion).invert());
      if (t > 6.6 && !this.faded) { this.faded = true; hud.fade(1); }
      if (t >= 7.6) this.enterReentry();
      return false;
    }
    // ── 再入场景 ──
    this.tB += dt;
    const t = this.tB, k = clamp(t / 7.6, 0, 1), h = this.capHolder;
    this.earthB.group.rotateOnWorldAxis(this.rotAxis, dt * 0.02);      // 地表在脚下掠过
    this.earthB.uSun.value.copy(this.sunB).applyQuaternion(_qi.copy(this.earthB.group.quaternion).invert());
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
    cam.position.copy(this.dirB).multiplyScalar(5 - 1.5 * k).addScaledVector(this.sideB, 6 + 1.2 * k).addScaledVector(UP, 1.2 + 0.5 * k);
    cam.up.copy(UP);
    cam.lookAt(_v.copy(this.dirB).multiplyScalar(-2.5).addScaledVector(UP, -0.9));
    cam.fov = 42; cam.updateProjectionMatrix();
    this.starsB.position.copy(cam.position);
    if (t > 3.8 && !this.toast2) { this.toast2 = true; hud.toast('返回舱', '预计 2027 年底着陆'); }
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
    this.earthB = makeEarth(R, this.sunB);
    this.earthB.group.position.set(0, -(R + 16), 0); s.add(this.earthB.group);

    // 飞行方向：略向下俯冲；返回舱的大底（局部 −Y）迎着气流
    this.dirB.set(-0.9, -0.25, -0.35).normalize();
    this.sideB.crossVectors(UP, this.dirB).normalize();
    this.rotAxis.crossVectors(this.dirB, UP).normalize();
    const h = this.capHolder = new THREE.Group();
    this.capB.position.set(0, 0, 0); this.capB.quaternion.identity(); this.capB.scale.setScalar(1);
    h.add(this.capB);
    h.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), this.dirB);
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
