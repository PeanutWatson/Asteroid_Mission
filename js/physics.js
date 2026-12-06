// 6 自由度刚体动力学 + 与小行星的接触求解（固定步长积分，单位：仿真秒）。
//
// 【时间压缩的陷阱，务必保留本段注释】
// 如果只把「视觉自转」加速 8 倍而物理仍按真实角速度积分，探测器为了跟上看见的地面就得以 8ω 跟转，
// 离心加速度按 (8ω)² = 64 倍放大，探测器会瞬间被甩飞。这里采用「整体时间压缩」：
// 位置、速度、角速度、小行星自转、推进剂消耗全部在同一个仿真时钟下积分，物理常数（ω、μ）保持真实值，
// 只是仿真时钟相对真实时钟拨快 CONFIG.time.compression 倍 —— 离心 / 引力之比与真实一致。
import * as THREE from 'three';
import { CONFIG, G0 } from './config.js';
import { clamp } from './util.js';

const _f = new THREE.Vector3(), _t = new THREE.Vector3(), _w = new THREE.Vector3(), _a = new THREE.Vector3();
const _q = new THREE.Quaternion(), _qa = new THREE.Quaternion(), _qai = new THREE.Quaternion(), _qi = new THREE.Quaternion(), _qe = new THREE.Quaternion();
const _r = new THREE.Vector3(), _p = new THREE.Vector3(), _pb = new THREE.Vector3(), _n = new THREE.Vector3();
const _vs = new THREE.Vector3(), _vp = new THREE.Vector3(), _vr = new THREE.Vector3(), _ow = new THREE.Vector3(), _wb = new THREE.Vector3();
const _t1 = new THREE.Vector3(), _t2 = new THREE.Vector3(), _t3 = new THREE.Vector3(), _t4 = new THREE.Vector3();
const _e = new THREE.Vector3(), _we = new THREE.Vector3();
const _so = { nx: 0, ny: 0, nz: 0, face: -1 };
const _cs = [];                                   // 本物理步的接触点缓存（复用数组，避免每步分配）

export class RigidBody {
  constructor() {
    this.pos = new THREE.Vector3();          // 世界系位置（原点 = 小行星中心）
    this.vel = new THREE.Vector3();          // 世界系速度，m/s
    this.quat = new THREE.Quaternion();      // 本体 → 世界
    this.omega = new THREE.Vector3();        // 本体坐标系下的角速度，rad/s
    this.mass = CONFIG.probe.mass;
    this.inertia = new THREE.Vector3(...CONFIG.probe.inertia);
    this.fuel = { chem: CONFIG.propulsion.propellant.chemical, ion: CONFIG.propulsion.propellant.ion };
    this.used = { chem: 0, ion: 0 };
  }
  omegaWorld(out) { return out.copy(this.omega).applyQuaternion(this.quat); }
}

// 推力指令 → 本体坐标系下的力与力矩，并按比冲扣推进剂。
// 化学推进剂耗尽后 RCS / 主发动机 / 下压喷口全部失效（真实的失败条件）；氙工质单独计量。
export function thrustForce(body, cmd, dt, force, torque) {
  const P = CONFIG.propulsion;
  force.set(0, 0, 0); torque.set(0, 0, 0);
  let mdot = 0;
  const tx = clamp(cmd.tx, -1, 1), ty = clamp(cmd.ty, -1, 1), tz = clamp(cmd.tz, -1, 1);
  force.x += tx * P.rcsForce; force.y += ty * P.rcsForce; force.z += tz * P.rcsForce;      // RCS 平移：单轴 8 N
  mdot += (Math.abs(tx) + Math.abs(ty) + Math.abs(tz)) * P.rcsForce / (P.rcsIsp * G0);
  const rx = clamp(cmd.rx, -1, 1), ry = clamp(cmd.ry, -1, 1), rz = clamp(cmd.rz, -1, 1);
  torque.x += rx * P.rcsTorque; torque.y += ry * P.rcsTorque; torque.z += rz * P.rcsTorque;   // RCS 姿态：单轴 20 N·m
  mdot += (Math.abs(rx) + Math.abs(ry) + Math.abs(rz)) * P.rcsTorque / 1.3 / (P.rcsIsp * G0);
  const thr = clamp(cmd.main || 0, 0, 1);
  force.z += thr * P.mainThrust;                                                            // 主发动机：沿本体 +Z（喷口朝 −Z）
  mdot += thr * P.mainThrust / (P.mainIsp * G0);
  if (cmd.press) { force.y -= P.pressThrust; mdot += P.pressThrust / (P.rcsIsp * G0); }      // 喷气下压：沿本体 −Y，总推力 20 N
  const need = mdot * dt;
  if (need > body.fuel.chem) {
    const k = body.fuel.chem / need;
    force.multiplyScalar(k); torque.multiplyScalar(k);
    body.used.chem += body.fuel.chem; body.fuel.chem = 0;
  } else { body.fuel.chem -= need; body.used.chem += need; }
  if (cmd.ion && body.fuel.ion > 0) {                                                        // 离子电推进：0.2 N 持续微推
    const m = P.ionThrust / (P.ionIsp * G0) * dt;
    force.z += P.ionThrust; body.fuel.ion = Math.max(0, body.fuel.ion - m); body.used.ion += m;
  }
  if (cmd.drill) force.y += P.anchorDrill;                                                   // 锚固钻压 5 N 的反作用力：把探测器往上顶
}

// 半隐式欧拉积分。引力取点质量近似 a = −μ r / |r|³（表面引力约 5e-6 m/s²，几乎为零）；
// 角运动 I·ω̇ = τ − ω × (Iω)（本体坐标系，含陀螺项，所以转起来要反向喷气才能停）。
export function integrate(body, forceBody, torqueBody, mu, dt) {
  const r = body.pos.length(), g = -mu / (r * r * r);
  _f.copy(forceBody).applyQuaternion(body.quat);
  body.vel.addScaledVector(body.pos, g * dt).addScaledVector(_f, dt / body.mass);
  body.pos.addScaledVector(body.vel, dt);
  const I = body.inertia, w = body.omega;
  _w.set(I.x * w.x, I.y * w.y, I.z * w.z);
  _a.crossVectors(w, _w);
  w.x += (torqueBody.x - _a.x) / I.x * dt; w.y += (torqueBody.y - _a.y) / I.y * dt; w.z += (torqueBody.z - _a.z) / I.z * dt;
  // 姿态更新用指数映射：增量四元数 = (ω̂·sin(|ω|dt/2), cos(|ω|dt/2))，右乘 q ← q ⊗ Δq（ω 为本体坐标系角速度）。
  // 【陷阱】增量四元数的 w 分量必须是 cos(θ/2) ≈ 1。写成 0 的话，q ⊗ (ω·dt/2, 0) 归一化后会变成
  // 一次约 180° 的乱转（ω = 0 时更会把姿态直接清成单位阵），而角速度本身完全看不出来。
  const wl = Math.hypot(w.x, w.y, w.z);
  if (wl > 1e-12) {
    const half = wl * dt * 0.5, s = Math.sin(half) / wl;
    _q.set(w.x * s, w.y * s, w.z * s, Math.cos(half));
    body.quat.multiply(_q).normalize();
  }
}

// 沿方向 dir 的等效质量倒数：1/m + dir·((I⁻¹(r×dir))×r)。调用前 _qi 必须是当前机体的逆四元数。
function effMass(body, I, r, dir) {
  _t1.crossVectors(r, dir);
  _t2.copy(_t1).applyQuaternion(_qi);
  _t2.set(_t2.x / I.x, _t2.y / I.y, _t2.z / I.z).applyQuaternion(body.quat);
  return 1 / body.mass + _t3.crossVectors(_t2, r).dot(dir);
}
// 在接触点（相对质心 r）施加世界系冲量 J
function applyImpulse(body, I, r, J) {
  body.vel.addScaledVector(J, 1 / body.mass);
  _t3.crossVectors(r, J).applyQuaternion(_qi);
  body.omega.x += _t3.x / I.x; body.omega.y += _t3.y / I.y; body.omega.z += _t3.z / I.z;
}

// 接触求解：对每个接触点做「小球 vs 小行星符号距离」检测，再用顺序冲量法迭代求解（恢复系数 + 库仑摩擦），
// 最后把位置推出穿透深度。返回本步内速度最大的一次接触事件（供任务流程判定），没有接触（或全部正在分离）返回 null。
//
// 【为什么必须迭代】单遍求解时，排在前面的着陆腿会吃下全部冲量 —— 它一推，后面的腿再算就看到 vn ≥ 0 而被跳过，
// 结果是「一条腿顶住、其余悬空」的假平衡：附着采样接触后相对角速度误差能冲到 0.8 % 以上，姿态匹配一直报警。
// 现在做 4 轮迭代并累积冲量（法向冲量 ≥ 0、|切向冲量| ≤ μ·法向冲量），四条腿分担的冲量之和才是解；
// 位置修正也只按最深的一处整体推出一次（逐点推出会把同一次穿透叠加成 4 倍过冲）。
export function resolveContacts(body, probe, ast, tSim) {
  const C = CONFIG.contact, I = body.inertia;
  const qa = ast.quatAt(tSim, _qa);
  _qai.copy(qa).invert();
  _qi.copy(body.quat).invert();
  _ow.copy(ast.spinAxis).multiplyScalar(ast.omega);          // 小行星角速度（世界系）
  _cs.length = 0;
  let deepest = 0, deep = null;
  for (const c of probe.contactPoints) {
    if (c.kind === 'arm') continue;                          // 机械臂末端是采样工具，允许插入表层
    _r.copy(c.p).applyQuaternion(body.quat);
    _p.copy(_r).add(body.pos);
    _pb.copy(_p).applyQuaternion(_qai);
    const pen = ast.sd(_pb.x, _pb.y, _pb.z, _so) + c.r;
    if (pen <= 0) continue;
    const k = {
      name: c.name, kind: c.kind, r: _r.clone(), p: _p.clone(), pen,
      n: new THREE.Vector3(_so.nx, _so.ny, _so.nz).applyQuaternion(qa),   // 指向实体外部的法向（世界系）
      kn: 0, jn: 0, jt: new THREE.Vector3(), jtApplied: new THREE.Vector3(), vn0: 0, speed: 0, e: 0,
    };
    k.kn = effMass(body, I, k.r, k.n);
    if (!deep || pen > deepest) { deepest = pen; deep = k; }
    _cs.push(k);
  }
  if (!_cs.length) return null;
  // 位置修正：只按最深的一处整体推出一次
  body.pos.addScaledVector(deep.n, Math.max(0, deepest - C.slop) * 0.8);
  // 速度：4 轮顺序冲量 + 累积冲量
  for (let it = 0; it < 4; it++) {
    for (const k of _cs) {
      _wb.copy(body.omega).applyQuaternion(body.quat);
      _vp.crossVectors(_wb, k.r).add(body.vel);
      _vs.crossVectors(_ow, k.p);                             // 小行星表面点的速度
      _vr.subVectors(_vp, _vs);
      const vn = _vr.dot(k.n);
      if (it === 0) {                                         // 恢复系数只在第一轮按初始接近速度取定
        k.vn0 = vn; k.speed = Math.max(0, -vn);
        k.e = k.speed > C.bounceSpeed ? C.restitutionBounce : (k.speed < 0.01 ? 0 : C.restitution);
      }
      const j0 = k.jn;
      k.jn = Math.max(0, j0 + (-k.e * k.vn0 - vn) / k.kn);    // 目标法向速度 = −e·vn0；累积冲量不能为负（接触只推不拉）
      applyImpulse(body, I, k.r, _t1.copy(k.n).multiplyScalar(k.jn - j0));
      // 切向：库仑摩擦，累积切向冲量限制在摩擦锥内
      _wb.copy(body.omega).applyQuaternion(body.quat);
      _vp.crossVectors(_wb, k.r).add(body.vel);
      _vr.subVectors(_vp, _vs);
      _t4.copy(_vr).addScaledVector(k.n, -_vr.dot(k.n));
      const vtl = _t4.length();
      if (vtl > 1e-9) {
        _t4.multiplyScalar(1 / vtl);
        k.jt.addScaledVector(_t4, -vtl / effMass(body, I, k.r, _t4));   // 抵消切向相对速度所需的冲量
        const lim = C.friction * k.jn, jl = k.jt.length();
        if (jl > lim) k.jt.multiplyScalar(lim / jl);
        applyImpulse(body, I, k.r, _t1.subVectors(k.jt, k.jtApplied));
        k.jtApplied.copy(k.jt);
      }
    }
  }
  let worst = null;
  for (const k of _cs) if (!worst || k.speed > worst.speed) worst = k;
  if (!worst || worst.speed <= 0) return null;
  if (worst.speed > C.bounceSpeed) {                          // 弹开并造成姿态扰动（每个物理步只加一次）
    const s = Math.min(0.06, 0.15 * worst.speed);
    body.omega.x += (Math.random() - 0.5) * s; body.omega.y += (Math.random() - 0.5) * s; body.omega.z += (Math.random() - 0.5) * s;
  }
  return { name: worst.name, kind: worst.kind, speed: worst.speed, n: worst.n.clone(), p: worst.p.clone() };
}

// 姿态自动驾驶（M 键）：把姿态拉到 targetQ（世界系），角速度匹配到 targetOmega（世界系）。
// 只管姿态力矩；平移漂移仍由玩家手动抵消。输出 −1..1 的三轴力矩指令。
export function attitudeControl(body, targetQ, targetOmega, out) {
  _qe.copy(body.quat).invert().multiply(targetQ);
  if (_qe.w < 0) { _qe.x = -_qe.x; _qe.y = -_qe.y; _qe.z = -_qe.z; _qe.w = -_qe.w; }
  _e.set(_qe.x, _qe.y, _qe.z).multiplyScalar(2);
  _we.copy(targetOmega).applyQuaternion(_qi.copy(body.quat).invert()).sub(body.omega);
  // 力矩 = I·(kp·e + kd·(ω目标 − ω))：角速度偏低（_we > 0）时要加力矩，所以阻尼项是「加」不是「减」。
  // 【陷阱】写成减号就是正反馈，一接通就会发散（倾角 5 秒内冲到 20° 以上）。
  // 增益按 I/5000 归一，三轴自然频率与阻尼比一致（ωn ≈ 0.35 rad/s，ζ ≈ 1，临界阻尼，仿真秒）。
  const I = body.inertia, kp = 30, kd = 175;
  out.rx = clamp((kp * _e.x + kd * _we.x) * I.x / 5000, -1, 1);
  out.ry = clamp((kp * _e.y + kd * _we.y) * I.y / 5000, -1, 1);
  out.rz = clamp((kp * _e.z + kd * _we.z) * I.z / 5000, -1, 1);
}

export class Physics {
  constructor(probe, ast) {
    this.body = new RigidBody();
    this.probe = probe;
    this.ast = ast;
    this.tSim = 0;                 // 仿真时间，s
    this.acc = 0;
  }
  // 推进一帧：frameDt 为真实秒。内部按固定步长 physStep（仿真秒）积分，渲染帧率与物理解耦。
  // 返回本帧内速度最大的一次接触事件（或 null）。
  advance(frameDt, cmd) {
    const T = CONFIG.time;
    this.acc += Math.min(frameDt, T.maxFrameDt) * T.compression;
    const body = this.body;
    let worst = null;
    while (this.acc >= T.physStep) {
      this.acc -= T.physStep;
      thrustForce(body, cmd, T.physStep, _f, _t);
      integrate(body, _f, _t, this.ast.mu, T.physStep);
      const c = resolveContacts(body, this.probe, this.ast, this.tSim);
      if (c && (!worst || c.speed > worst.speed)) worst = c;
      this.tSim += T.physStep;
    }
    return worst;
  }
}
