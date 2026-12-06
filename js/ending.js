// 结局演出（开发文档 §8.5）：返回舱分离 → 飞向地球 → 再入大气（约 12 km/s，超第二宇宙速度，炽白等离子尾迹）→ 任务报告。
import * as THREE from 'three';
import { clamp, lerp, smoothstep } from './util.js';
import { makeGlowSprite } from './textures.js';

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _v = new THREE.Vector3(), _q = new THREE.Quaternion(), _m = new THREE.Matrix4();
const TAIL = '\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n';
const VS_SPHERE = 'varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){ vN = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position, 1.0); vV = normalize(-mv.xyz); vP = position; gl_Position = projectionMatrix * mv; }';

// 等离子尾迹：沿长度方向衰减、中心亮边缘柔的加色锥面
function trailMat(color, gain, len) {
  return new THREE.ShaderMaterial({
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { uColor: { value: new THREE.Color(color[0], color[1], color[2]) }, uGain: { value: gain }, uLen: { value: len } },
    vertexShader: 'uniform float uLen; varying float vT; varying vec3 vN; varying vec3 vV; void main(){ vT = (position.y + uLen * 0.5) / uLen; vN = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position, 1.0); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }',
    fragmentShader: 'uniform vec3 uColor; uniform float uGain; varying float vT; varying vec3 vN; varying vec3 vV; void main(){ float a = pow(1.0 - vT, 1.7); float e = pow(abs(dot(normalize(vN), normalize(vV))), 1.4); gl_FragColor = vec4(uColor * (a * e * uGain), 1.0);' + TAIL + '}',
  });
}

export class Ending {
  constructor({ scene, camera, probe, hud, stars, sunDir }) {
    this.scene = scene; this.camera = camera; this.probe = probe; this.hud = hud; this.stars = stars; this.sunDir = sunDir;
    this.active = false; this.stage = ''; this.t = 0; this.tB = 0; this.sceneB = null;
    this.cap = null; this.body = null; this.detached = false; this.faded = false; this.toast2 = false;
    this.axis = new THREE.Vector3(); this.spinAxis = new THREE.Vector3(); this.wide = new THREE.Vector3();
    this.camFrom = new THREE.Vector3(); this.qFrom = new THREE.Quaternion(); this.fovFrom = 48;
    this.dirB = new THREE.Vector3(); this.sideB = new THREE.Vector3(); this.rotAxis = new THREE.Vector3();
  }

  // 重新开始任务时把返回舱收回场景
  reset() {
    if (this.cap) { this.scene.remove(this.cap); this.cap = null; }
    this.active = false; this.stage = '';
  }

  start(mission) {
    this.active = true; this.stage = 'sep'; this.t = 0; this.tB = 0; this.detached = false; this.faded = false; this.toast2 = false;
    this.body = mission.body;
    this.camFrom.copy(this.camera.position); this.qFrom.copy(this.camera.quaternion); this.fovFrom = this.camera.fov;
    // 远景机位：从受光一侧看探测器
    const side = new THREE.Vector3().crossVectors(this.sunDir, UP).normalize();
    this.wide.copy(this.sunDir).multiplyScalar(0.75).addScaledVector(side, 0.55).addScaledVector(UP, 0.25).normalize();
    this.capB = this.probe.capsule.clone(true);                 // 再入场景用的返回舱副本（须在分离前克隆）
    this.hud.fade(0);
  }

  // 返回舱从机体 +Z 面推出，探测器反向缓慢退开
  detach() {
    this.detached = true;
    const b = this.body;
    this.cap = this.probe.detachCapsule();
    this.scene.add(this.cap);
    this.axis.set(0, 0, 1).applyQuaternion(b.quat);
    this.spinAxis.set(0.5, 0.25, 0.1).applyQuaternion(b.quat).normalize();
    b.vel.addScaledVector(this.axis, -0.05);                    // 探测器反向缓慢退开（离子推进）
    this.hud.toast('返回舱分离', '样品容器已封装 · 飞向地球');
  }

  update(dt) {
    if (!this.active) return false;
    const cam = this.camera, hud = this.hud;
    if (this.stage === 'sep') {
      this.t += dt;
      const t = this.t, pp = this.probe.group.position;
      if (!this.detached && t >= 1.5) this.detach();
      if (this.detached) {
        this.cap.position.addScaledVector(this.axis, 0.35 * dt);
        this.cap.rotateOnWorldAxis(this.spinAxis, 0.25 * dt);
      }
      // 远景机位：先看探测器，再跟到返回舱
      const k = smoothstep(0, 1.8, t), k2 = smoothstep(1.8, 4.2, t);
      _a.copy(pp).addScaledVector(this.wide, 20 + 8 * k2);
      _v.copy(pp);
      if (this.detached) _v.lerp(this.cap.position, k2);
      _m.lookAt(_a, _v, UP); _q.setFromRotationMatrix(_m);
      cam.position.lerpVectors(this.camFrom, _a, k);
      cam.quaternion.slerpQuaternions(this.qFrom, _q, k);
      cam.fov = lerp(this.fovFrom, 38, k); cam.updateProjectionMatrix();
      if (t > 5.3 && !this.faded) { this.faded = true; hud.fade(1); }
      if (t >= 6.6) this.enterReentry();
      return false;
    }
    // ── 再入场景 ──
    this.tB += dt;
    const t = this.tB, k = clamp(t / 7.6, 0, 1), h = this.capHolder;
    this.earthG.rotateOnWorldAxis(this.rotAxis, dt * 0.02);      // 地表在脚下掠过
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
    const R = 1000, sunB = new THREE.Vector3(0.55, 0.3, 0.78).normalize();
    const earth = new THREE.Mesh(new THREE.SphereGeometry(R, 128, 96), new THREE.ShaderMaterial({
      uniforms: { uSun: { value: sunB } },
      vertexShader: VS_SPHERE,
      fragmentShader: 'uniform vec3 uSun; varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){' +
        ' float ndv = max(dot(normalize(vN), normalize(vV)), 0.0); float rim = pow(1.0 - ndv, 2.2); vec3 p = normalize(vP);' +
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
      fragmentShader: 'varying vec3 vN; varying vec3 vV; void main(){ float ndv = max(dot(normalize(vN), normalize(vV)), 0.0); gl_FragColor = vec4(vec3(0.25, 0.55, 1.0) * pow(1.0 - ndv, 5.0) * 1.6, 1.0);' + TAIL + '}',
    }));
    this.earthG = new THREE.Group(); this.earthG.add(earth, atmo); this.earthG.position.set(0, -(R + 16), 0); s.add(this.earthG);

    // 飞行方向：略向下俯冲；返回舱的大底（局部 −Y）迎着气流
    this.dirB.set(-0.9, -0.25, -0.35).normalize();
    this.sideB.crossVectors(UP, this.dirB).normalize();
    this.rotAxis.crossVectors(this.dirB, UP).normalize();
    const h = this.capHolder = new THREE.Group();
    this.capB.position.set(0, 0, 0); this.capB.quaternion.identity(); this.capB.scale.setScalar(1);
    h.add(this.capB);
    h.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), this.dirB);
    s.add(h);
    const sunL = new THREE.DirectionalLight(0xfff3e2, 4); sunL.position.copy(sunB).multiplyScalar(100); s.add(sunL);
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
