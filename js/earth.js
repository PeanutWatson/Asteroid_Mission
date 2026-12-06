// 地球：程序化贴图（地表 / 云层 / 夜侧城市灯光）+ 晨昏线 + 海洋镜面高光 + 大气边缘辉光。
// 主场景（4300 万公里外的真实尺度小圆面）、分离场景（远景）、再入场景（近景）共用同一套材质，
// 差别只在半径、细分与 detail（近景才叠高频细节）。
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { DEG } from './util.js';
import { makeEarthTextures, makeGlowSprite } from './textures.js';

const UP = new THREE.Vector3(0, 1, 0);
const TAIL = '\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n';
let TEX = null;
const textures = () => TEX || (TEX = makeEarthTextures());          // 只生成一次，三个场景共用

// 地球方向（世界系）：太阳反方向再偏一个相位角。相位角越小，我们看到的地球越接近满相
//（0° = 地球在太阳正对面，满相；180° = 地球在太阳方向上，朔）。主场景与结局演出共用这一个方向。
export function earthDirFromSun(sunDir, phaseDeg = CONFIG.earth.phaseDeg) {
  const side = new THREE.Vector3().crossVectors(sunDir, UP).normalize();
  return new THREE.Vector3().copy(sunDir).multiplyScalar(-Math.cos(phaseDeg * DEG)).addScaledVector(side, Math.sin(phaseDeg * DEG)).normalize();
}

// 距地球 distKm 处看到的地球视直径（°）：2·atan(R/D)。4300 万公里处约 0.017°，2.3 万公里处约 31°。
export function earthAngularDeg(distKm = CONFIG.earth.distKm) {
  return 2 * Math.atan(CONFIG.earth.radiusKm / distKm) / DEG;
}

// 太阳方向用世界系 uniform（uSunW），在顶点着色器里转到视空间 / 物体系 —— 地球自转时晨昏线不会跟着球一起转，
// 也不需要 JS 每帧把太阳方向反旋回地球本体系。
const VS = 'uniform vec3 uSunW; varying vec3 vP; varying vec3 vNv; varying vec3 vV; varying vec3 vSunO; varying vec3 vSunV; varying vec2 vUv;' +
  ' void main(){ vUv = uv; vP = position; vNv = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position, 1.0);' +
  ' vV = normalize(-mv.xyz); vSunV = normalize(mat3(viewMatrix) * uSunW); vSunO = normalize(uSunW * mat3(modelMatrix)); gl_Position = projectionMatrix * mv; }';

const FS_SURFACE = 'uniform sampler2D uBase; uniform sampler2D uCloud; uniform sampler2D uBaseDetail; uniform sampler2D uDetailTex; uniform float uCloudRot; uniform float uDetail; uniform float uGain;' +
  ' varying vec3 vP; varying vec3 vNv; varying vec3 vV; varying vec3 vSunO; varying vec3 vSunV; varying vec2 vUv;' +
  ' void main(){ vec3 p = normalize(vP); vec3 n = normalize(vNv); vec3 v = normalize(vV);' +
  ' float sun = dot(p, vSunO); float day = smoothstep(-0.12, 0.22, sun); float diff = clamp(sun, 0.0, 1.0);' +
  ' vec4 b; vec4 c; vec2 cuv = vec2(vUv.x + uCloudRot, vUv.y);' +
  // 近景（再入）用不带 mipmap 的贴图：掠射角下 mipmap 会按最大导数选层级，整片地表被平均成一块纯色
  ' if (uDetail > 0.5) { b = texture2D(uBaseDetail, vUv); c = texture2D(uDetailTex, cuv); } else { b = texture2D(uBase, vUv); c = texture2D(uCloud, cuv); }' +
  ' float cloud = c.r;' +
  // 近景：把云图按更高频率再采两层，打散贴图被放大后的糊感。
  // 【陷阱】细节必须是乘法调制：写成「基础云量 + 细节」的话，本来就多云的地方会直接顶到 1，整片糊成一块白板
  ' if (uDetail > 0.0) { float d1 = texture2D(uDetailTex, cuv * 6.0).r; float d2 = texture2D(uDetailTex, cuv * 19.0).r;' +
  // 极区淡出：等距柱状投影在两极经线汇聚成一点，按高频率采样会把细节拉成放射状条纹
  ' float latFade = 1.0 - smoothstep(0.72, 0.94, abs(p.y)); float k = uDetail * latFade;' +
  ' cloud = mix(cloud, clamp(cloud * (0.35 + 0.95 * d1) * (0.7 + 0.6 * d2) + 0.18 * d2, 0.0, 1.0), k); b.rgb *= mix(1.0, 0.65 + 0.7 * d1, k); }' +
  ' vec3 alb = mix(b.rgb, vec3(0.94, 0.96, 1.0), cloud * 0.9);' +
  // 海洋镜面高光：太阳在视空间的高光向量；云挡住的地方没有
  ' vec3 hv = normalize(vSunV + v); float spec = pow(clamp(dot(n, hv), 0.0, 1.0), 48.0) * b.a * (1.0 - cloud) * day;' +
  ' vec3 col = alb * (0.015 + 1.2 * diff * day);' +
  ' col += vec3(1.0, 0.94, 0.82) * spec * 0.5;' +
  ' col += vec3(1.0, 0.70, 0.36) * c.g * (1.0 - day) * (1.0 - cloud) * 0.5;' +          // 夜侧城市灯光
  // 大气：边缘瑞利散射（白天强、夜侧弱）。混合比例压到 0.34：再入镜头几乎贴着地平线看，
  // 比例高了整片地表都会被这层蓝雾盖住，看不到云和陆地。
  ' float ndv = clamp(dot(n, v), 0.0, 1.0); float rim = pow(1.0 - ndv, 2.6);' +
  ' col = mix(col, vec3(0.30, 0.56, 1.0) * (0.08 + 0.85 * day), rim * 0.34);' +
  ' gl_FragColor = vec4(col * uGain, 1.0);' + TAIL + '}';

// 大气壳：比地球略大的球，只画背面 —— 地球本体把壳的正面挡住了，剩下的正好是「地球边缘往外那一圈」。
// t = 0 是壳自己的轮廓，t = uEdge 是地球的边缘：亮度从地球边缘向外衰减到 0。
const FS_AIR = 'uniform float uEdge; uniform float uGain; varying vec3 vP; varying vec3 vNv; varying vec3 vV; varying vec3 vSunO;' +
  ' void main(){ float t = clamp(-dot(normalize(vNv), normalize(vV)), 0.0, 1.0); float day = smoothstep(-0.25, 0.35, dot(normalize(vP), vSunO));' +
  ' float k = pow(clamp(t / uEdge, 0.0, 1.0), 2.2);' +
  ' gl_FragColor = vec4(vec3(0.28, 0.56, 1.0) * k * (0.08 + 1.1 * day) * uGain, 1.0);' + TAIL + '}';

// R：地球半径（场景单位）。opts.sunW：世界系太阳方向；opts.atmo：大气壳相对半径（0 = 不建，镜头会钻进壳里时必须关掉）；
// opts.detail：0–1，近景才叠高频细节；opts.halo：光晕相对地球直径的倍数（0 = 不加，给几像素的小圆面补一点存在感）。
export function makeEarth(R, { sunW, atmo = 1.03, detail = 0, halo = 0, seg = 0 } = {}) {
  const T = textures();
  const uSunW = { value: (sunW || new THREE.Vector3(0, 1, 0)).clone().normalize() };
  const uCloudRot = { value: 0 }, uDetail = { value: detail }, uGain = { value: 1 };
  const n = seg || (R > 100 ? 128 : 48);
  const surface = new THREE.Mesh(new THREE.SphereGeometry(R, n, Math.round(n * 0.75)), new THREE.ShaderMaterial({
    uniforms: { uSunW, uBase: { value: T.base }, uCloud: { value: T.cloud }, uBaseDetail: { value: T.baseDetail }, uDetailTex: { value: T.detail }, uCloudRot, uDetail, uGain },
    vertexShader: VS, fragmentShader: FS_SURFACE,
  }));
  const group = new THREE.Group();
  group.add(surface);
  let air = null;
  if (atmo > 1) {
    // 视线与地球相切时，在壳上对应的 |n·v| = sqrt(1 − (1/atmo)²)：亮度从那里开始向外衰减
    const uEdge = { value: Math.sqrt(1 - 1 / (atmo * atmo)) };
    air = new THREE.Mesh(new THREE.SphereGeometry(R * atmo, n, Math.round(n * 0.75)), new THREE.ShaderMaterial({
      uniforms: { uSunW, uEdge, uGain }, vertexShader: VS, fragmentShader: FS_AIR,
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.BackSide,
    }));
    group.add(air);
  }
  if (halo > 0) {
    const h = new THREE.Sprite(new THREE.SpriteMaterial({ map: makeGlowSprite(128), color: new THREE.Color(0.30, 0.55, 1.15), opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
    h.scale.setScalar(R * 2 * halo);
    group.add(h);
  }
  // 云层相对地表的漂移（经度偏移）：不建第二层球壳（几像素的小圆面上会 z-fighting），改成在着色器里偏移 UV
  const api = { group, surface, air, uSunW, uCloudRot, uDetail, uGain };
  // 自转：地表绕 axis 转 ground（rad/s），云层再相对地表漂移 cloud（经度 / 秒）
  api.spin = (dt, ground = 0.012, cloud = 0.02, axis = UP) => { group.rotateOnWorldAxis(axis, dt * ground); uCloudRot.value = (uCloudRot.value + dt * cloud) % 1; };
  return api;
}
