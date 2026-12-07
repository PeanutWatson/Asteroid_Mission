// 任务流程与三种采样模式的状态机（对应开发文档 §4、§8）。
// 统一流程：巡航 → 勘察选点 → 下降（30 m 悬停、匹配自转、垂直下降：触碰采样降到 4 m 悬停、悬停 / 附着降到 1 m）→ 采样（触碰 / 悬停 / 附着）→ 复飞 → 返回。
//
// 计时约定（重要）：
//   · 物理量（自转、引力、推力、速度、推进剂消耗）用仿真秒 = 真实时间 × CONFIG.time.compression；
//   · 采样流程里的操作计时（3 s 接触窗口、20 s 悬停、3–10 s 预压等）用玩家的真实秒，
//     否则 8 倍压缩下 3 秒窗口只剩 0.375 秒，根本无法操作。
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { clamp, lerp, fmt, fmtSigned, smoothstep, DEG } from './util.js';
import { attitudeControl } from './physics.js';
import { ARM_REACH } from './probe.js';

const _qa = new THREE.Quaternion(), _qai = new THREE.Quaternion(), _ql = new THREE.Quaternion();
const _o = new THREE.Vector3(), _d = new THREE.Vector3(), _pw = new THREE.Vector3(), _n = new THREE.Vector3();
const _e = new THREE.Vector3(), _nn = new THREE.Vector3(), _vs = new THREE.Vector3(), _vr = new THREE.Vector3(), _w = new THREE.Vector3();
const _up = new THREE.Vector3(), _sw = new THREE.Vector3(), _sn = new THREE.Vector3(), _dp = new THREE.Vector3();
const _fwd = new THREE.Vector3(), _x = new THREE.Vector3(), _m4 = new THREE.Matrix4(), _tq = new THREE.Quaternion();
const _hw = new THREE.Vector3(), _pb = new THREE.Vector3();
const UP_B = new THREE.Vector3(0, 1, 0);
const _ro = { nx: 0, ny: 0, nz: 0, face: -1 };
const _so = { nx: 0, ny: 0, nz: 0, face: -1 };

// 速度保持辅助：速度误差 → 平移推力指令（比例控制 + 死区）。目标速度由玩家按键给出：按住平移键 = vHoriz / vVert，松手 = 0。
// 参考系是「随小行星自转的参考系」（ω × r），所以目标速度为 0 时探测器会跟着地表一起转、相对速度趋于 0 —— 这正是自转匹配缺的另一半。
function velocityHold(b, ast, input, c) {
  const AS = CONFIG.assist, k = AS.kv / (CONFIG.propulsion.rcsForce / CONFIG.probe.mass);
  _vs.crossVectors(ast.spinAxis, b.pos).multiplyScalar(ast.omega);          // 自转参考速度 ω × r
  _vr.subVectors(b.vel, _vs).applyQuaternion(_tq.copy(b.quat).invert());     // 相对速度，转到机体坐标系
  const ex = -input.move.x * AS.vHoriz - _vr.x, ey = input.move.y * AS.vVert - _vr.y, ez = input.move.z * AS.vHoriz - _vr.z;
  c.tx = Math.abs(ex) < AS.band ? 0 : clamp(ex * k, -1, 1);
  c.ty = Math.abs(ey) < AS.band ? 0 : clamp(ey * k, -1, 1);
  c.tz = Math.abs(ez) < AS.band ? 0 : clamp(ez * k, -1, 1);
}
const MODES = ['touch', 'hover', 'anchor'];
export const MODE_NAMES = { touch: '触碰采样', hover: '悬停采样', anchor: '附着采样' };
export const PHASE_NAMES = { cruise: '巡航阶段', survey: '勘察阶段', descent: '下降阶段', sampling: '采样阶段', ascent: '复飞', return: '返回', done: '任务完成', failed: '任务失败' };
const clsText = (cls) => (cls === 'loose' ? '松散' : cls === 'hard' ? '硬岩' : '适宜');
const moveToward = (v, target, step) => (Math.abs(target - v) <= step ? target : v + Math.sign(target - v) * step);
// smoothstep 的反函数：机械臂末端下探量 → 机构参数 t
const invSmooth = (s) => { s = clamp(s, 0, 1); let lo = 0, hi = 1; for (let i = 0; i < 22; i++) { const mid = (lo + hi) / 2; if (mid * mid * (3 - 2 * mid) < s) lo = mid; else hi = mid; } return (lo + hi) / 2; };
const isEnd = (ph) => ph === 'failed' || ph === 'done' || ph === 'return';

export class Mission {
  constructor({ physics, probe, ast, hud, audio }) {
    this.phys = physics; this.body = physics.body; this.probe = probe; this.ast = ast; this.hud = hud; this.audio = audio;
    this.cmd = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, main: 0, ion: false, press: false, drill: false, gas: false };
    this.targetQ = new THREE.Quaternion();
    this.m = { alt: Infinity, hit: false, vz: 0, ve: 0, vn: 0, relSpeed: 0, omegaErr: 0, tilt: 0, lateral: 0, siteAlt: 0, siteDist: 0, siteRelSpeed: 0, dist: 0, rho: 0, temp: 150,
      closing: 0, surfDist: 0, siteLit: false, siteTemp: 150, nBody: new THREE.Vector3(0, 1, 0) };
    this.sunDir = new THREE.Vector3(...CONFIG.render.sunDir).normalize();
    this.onScanned = () => {};                                   // 扫描完成回调（main.js 挂上「采样方式还没选」的横幅）。
                                                                 // 【只在这里初始化，reset() 不碰】否则重新开局后回调会变成空函数。
    this.reset(false);
  }

  reset(quick) {
    const M = CONFIG.mission, b = this.body, d = new THREE.Vector3(...M.startDir).normalize();
    const dist = quick ? M.quickStartDist : M.startDist;
    if (quick) {
      // 快速开始：直接悬停在 A 采样点上空 quickStartDist 米，采样面朝向星体，已跟转
      const s0 = this.ast.siteAt(this.ast.namedSites[0].pos), qa = this.ast.quatAt(0, _qa);
      _n.copy(s0.normal).applyQuaternion(qa); _sw.copy(s0.pos).applyQuaternion(qa);
      b.pos.copy(_sw).addScaledVector(_n, dist);
      _e.crossVectors(this.ast.spinAxis, _n).normalize(); _x.crossVectors(_n, _e);
      b.quat.setFromRotationMatrix(_m4.makeBasis(_x, _n, _e));
      b.vel.crossVectors(this.ast.spinAxis, b.pos).multiplyScalar(this.ast.omega);
      b.omega.copy(this.ast.spinAxis).multiplyScalar(this.ast.omega).applyQuaternion(_tq.copy(b.quat).invert());
    } else {
      b.pos.copy(d).multiplyScalar(dist);
      b.vel.copy(d).multiplyScalar(-M.closingSpeed);
      // 初始姿态：+Z 指向小行星，+Y 背向太阳一侧（让机身受光）
      _fwd.copy(d).negate(); _x.crossVectors(new THREE.Vector3(0, 1, 0), _fwd).normalize(); _up.crossVectors(_fwd, _x);
      b.quat.setFromRotationMatrix(_m4.makeBasis(_x, _up, _fwd));
      b.omega.set(0, 0, 0);
    }
    b.fuel.chem = CONFIG.propulsion.propellant.chemical; b.fuel.ion = CONFIG.propulsion.propellant.ion; b.used.chem = 0; b.used.ion = 0;
    this.phys.tSim = 0; this.phys.acc = 0;
    this.phase = quick ? 'descent' : 'cruise';
    this.mode = 'touch'; this.sub = null;
    this.modeChosen = false;                                     // 玩家是否在「选择采样方式」卡里明确选过（false 时进入下降会先弹卡）
    this.auto = !!quick; this.ionOn = false;                     // 快速开始：已接通姿态匹配（M 可断开）
    this.hold = true; this.holdSuspended = false;                // 速度保持辅助（Y）：非自动驾驶时默认开启，按 Y 可手动关闭；自动驾驶接通时挂起（不抢它的虚拟按键）
    this.throttle = CONFIG.propulsion.mainThrottleDefault; this.lights = true; this.payload = 0;
    this.scanT = 0; this.scanInFov = false; this.fcV = 0; this.thV = 0;
    this.wingT = quick ? 1 : 0; this.wingTarget = 1;
    this.legsT = 0; this.legsTarget = 0; this.armT = 0; this.armTarget = 0;
    this.tentExt = 0; this.tentHold = false; this.tentRate = 0;      // 采样触手：已伸出长度 / 是否由 updTouch 直接驱动 / 当前伸出速率
    this.t0 = 0; this.realTime = 0; this.grace = 0; this.failReason = ''; this.failPhase = ''; this.warnings = []; this.hint = ''; this.hintT = 0; this.guide = null;
    this.cleared = false; this.clearT = 0; this.matched = false; this.atTouch = false; this.warnedLow = false; this.warnedOther = false;
    this.pressOn = false; this.gasOn = false; this.pressT = 0; this.holdT = 0; this.winT = 0; this.subT = 0; this.point = 0; this.posErr = 0;
    this.sampleMass = 0; this.massTarget = 0; this.aborts = 0; this.lastAbort = ''; this.catapulted = false; this.tSample = 0; this.report = null; this.radar = null;
    const p = this.probe;
    p.reattachCapsule(); p.brushOn = false; p.wingBroken = 0; p.deployWings(this.wingT); p.setLegs(0); p.setArmReach(0); p.setTentacle(0); p.setLights(true);
    this.ast.setFalseColor(0); this.ast.setThermal(0); this.ast.setRingsVisible(false);
    this.checklist = [];
    this.setChecklist(quick ? this.descentList() : this.cruiseList());
    this.setSite(0);
    if (quick) this.site.scanned = true;
    this.note(quick ? '快速开始：直接进入下降阶段（距采样点约 60 m），姿态匹配已接通（M 可断开）· 速度保持默认开启（Y 关闭）· 按 H 查看键位表'
      : '任务开始：巡航阶段，自由飞行接近目标小行星。速度保持默认开启（Y 关闭），按 H 查看键位表。太阳翼展开中…', 'info');
  }

  // ── 检查单 ──
  setChecklist(items) { this.checklist = items.map((it) => ({ id: it[0], text: it[1], state: 'todo' })); }
  check(id, state = 'ok') {
    const it = this.checklist.find((i) => i.id === id);
    if (it && it.state !== state) { it.state = state; return true; }
    return false;
  }
  cruiseList() {
    return [['c1', '接近小行星：距表面 ≤ ' + CONFIG.mission.cruiseDoneDist + ' m'], ['c2', '制动：接近速度 ≤ 0.10 m/s']];
  }
  surveyList() {
    return [['s1', '用多光谱相机（1）扫描候选采样点'], ['s2', '选定采样点（B 切换 / 鼠标左键点表面）'], ['s3', '选择采样模式（T）'], ['s4', '按 Enter 进入下降阶段']];
  }
  descentList() {
    const S = CONFIG.sampling;
    return [
      ['d1', '飞抵采样点上空 ' + S.hoverAltMin + '–' + S.hoverAltMax + ' m（目标 ' + S.hoverAlt + ' m），水平偏差 ≤ ' + S.lateralTol + ' m'],
      ['d2', '按 M 匹配自转：角速度误差 < ' + S.omegaErrPct + ' %、倾角 < ' + S.tiltTolDeg + '°、相对速度 < ' + S.relSpeedTol + ' m/s'],
      ['d3', '垂直下降到 ' + this.hoverAltFor() + ' m（±' + S.touchAltTol + ' m），下降率 ≤ ' + S.descentRateMax + ' m/s'],
      ['d4', this.mode === 'anchor' ? '按 E 展开缓冲腿并开始附着采样（六步全自动）' : '按 E 开始' + MODE_NAMES[this.mode]],
    ];
  }

  // ── 采样点 ──
  setSite(i) {
    const s = this.ast.namedSites[i], info = this.ast.siteAt(s.pos);
    this.siteIndex = i;
    this.site = { ...info, name: s.name, id: s.id, scanned: false, clsText: () => clsText(info.cls) };
    this.onSiteChanged();
  }
  setSiteAt(pBody) {
    const info = this.ast.siteAt(pBody);
    this.siteIndex = -1;
    this.site = { ...info, name: '自定义采样点', id: 'X', scanned: false, clsText: () => clsText(info.cls) };
    this.onSiteChanged();
  }
  onSiteChanged() {
    this.radar = null; this.scanT = 0;
    if (this.phase === 'survey') this.check('s2');
    if (this.phase === 'descent') { this.cleared = false; this.clearT = 0; this.setChecklist(this.descentList()); }
    this.note('采样点 → ' + this.site.name + (this.site.attachable ? '' : '（赤道附近：不可附着）'), 'info');
  }
  cycleSite() {
    if (this.phase === 'sampling' || this.phase === 'ascent' || isEnd(this.phase)) return;
    this.setSite((this.siteIndex + 1) % this.ast.namedSites.length);
  }
  cycleMode() {
    if (this.phase === 'sampling' || this.phase === 'ascent' || isEnd(this.phase)) { this.note('当前阶段不能切换采样模式', 'warn'); return; }
    const next = MODES[(MODES.indexOf(this.mode) + 1) % 3];
    if (next === 'anchor' && !this.site.attachable) { this.note('附着采样只能在两极可附着区执行（距自转轴 ≤ ' + CONFIG.asteroid.attachRho + ' m），当前采样点不可锚固', 'warn'); this.audio.alarm(); return; }
    this.applyMode(next);
  }
  // 设定采样方式：切换卡（主入口）与 T 键（兼容）都走这里，保证检查单 / 状态灯同步刷新。
  // 返回 false 表示当前阶段不允许切换。下降阶段换模式会重置下降检查单（重新核对目标悬停高度）。
  applyMode(m) {
    if (this.mode === m) { this.modeChosen = true; return true; }
    if (this.phase === 'sampling' || this.phase === 'ascent' || isEnd(this.phase)) { this.note('当前阶段不能切换采样模式', 'warn'); return false; }
    if (m === 'anchor' && !this.site.attachable) { this.note('附着采样只能在两极可附着区执行，请先按 B 换点', 'warn'); this.audio.alarm(); return false; }
    this.mode = m; this.modeChosen = true;
    if (this.phase === 'survey') this.check('s3');
    if (this.phase === 'descent') { this.setChecklist(this.descentList()); if (this.cleared) { this.check('d1'); this.check('d2'); } }
    this.note('采样方式 → ' + MODE_NAMES[m], 'info');
    return true;
  }
  beginDescent() {
    if (this.phase !== 'survey' && this.phase !== 'cruise') return;
    if (this.mode === 'anchor' && !this.site.attachable) { this.note('附着采样只能在两极可附着区执行，请先按 B 换点', 'warn'); this.audio.alarm(); return; }
    this.phase = 'descent'; this.cleared = false; this.clearT = 0; this.warnedLow = false;
    this.setChecklist(this.descentList());
    this.note('进入下降阶段：飞抵采样点上空 ' + CONFIG.sampling.hoverAlt + ' m，按 M 匹配自转', 'info');
    this.audio.tripleBeep();
  }
  note(text, kind) { this.hud.log(text, kind); }

  // ── 每帧测量：激光测距、相对速度、相对角速度误差、姿态倾角、相对采样点的偏差 ──
  measure() {
    const b = this.body, ast = this.ast, m = this.m, t = this.phys.tSim, S = this.site;
    const qa = ast.quatAt(t, _qa), qai = _qai.copy(qa).invert();
    m.dist = b.pos.length();
    m.closing = -b.vel.dot(_pw.copy(b.pos).normalize());                    // 径向接近速度（正 = 接近）
    _o.copy(b.pos).applyQuaternion(qai);
    m.surfDist = Math.max(0, -ast.sd(_o.x, _o.y, _o.z, _so));                // 到表面的近似距离（巡航 / 复飞判定）
    // 激光测距：从采样头零点（本体 y = headY）沿本体 −Y 发射
    _hw.set(0, CONFIG.probe.headY, 0).applyQuaternion(b.quat).add(b.pos);     // 采样头零点（世界系）
    _o.copy(_hw).applyQuaternion(qai);
    _d.set(0, -1, 0).applyQuaternion(b.quat).applyQuaternion(qai);
    const dist = ast.raycast(_o.x, _o.y, _o.z, _d.x, _d.y, _d.z, _ro);
    m.hit = dist !== Infinity; m.alt = m.hit ? dist : Infinity;
    if (m.hit) { _pw.copy(_o).addScaledVector(_d, dist).applyQuaternion(qa); _n.set(_ro.nx, _ro.ny, _ro.nz).applyQuaternion(qa); }
    else { _pw.copy(S.pos).applyQuaternion(qa); _n.set(S.normal.x, S.normal.y, S.normal.z).applyQuaternion(qa); }
    // 当地坐标架：up = 法向，east = 地表运动方向（ω × n），north = up × east
    _e.crossVectors(ast.spinAxis, _n);
    if (_e.lengthSq() < 1e-10) _e.set(1, 0, 0).applyQuaternion(qa);
    _e.normalize(); _nn.crossVectors(_n, _e);
    _vs.crossVectors(ast.spinAxis, _pw).multiplyScalar(ast.omega);      // 正下方地表点的速度
    // 近地（≤ 65 m）改用以探测器自身位置为准的自转参考速度 ω × r_probe。
    // 原因：两极采样点的法向与自转轴有夹角（模型上 A 点约 31°），探测器要停在采样点上空就必须以
    // ω × (r_地表 + h·n) 运动，与正下方地表点天然差 ω·h·sinθ —— 30 m 处约 0.06 m/s，
    // 会让「完美跟转」也超过 0.05 m/s 的容限。90 m 以上仍以地表点为准（巡航 / 飞离时读数更直观）。
    if (m.hit) { const w = smoothstep(90, 65, m.alt); if (w > 0) _vs.lerp(_pb.crossVectors(ast.spinAxis, b.pos).multiplyScalar(ast.omega), w); }
    _vr.subVectors(b.vel, _vs);
    m.vz = -_vr.dot(_n); m.ve = _vr.dot(_e); m.vn = _vr.dot(_nn); m.relSpeed = _vr.length();   // vz 正 = 下降
    b.omegaWorld(_w).sub(_vs.copy(ast.spinAxis).multiplyScalar(ast.omega));
    m.omegaErr = _w.length() / ast.omega * 100;                        // 相对角速度误差，%
    m.temp = 150 + 190 * Math.pow(Math.max(0, _n.dot(this.sunDir)), 0.25);
    m.rho = ast.rhoOf(_pb.copy(_pw).applyQuaternion(qai));               // 正下方地表点距自转轴的距离
    m.rSurf = _pw.length();                                          // 正下方地表点到中心的距离（算离心 / 引力之比用）
    // 相对采样点（以采样头零点为准）
    _sw.copy(S.pos).applyQuaternion(qa); _sn.copy(S.normal).applyQuaternion(qa);
    _dp.subVectors(_hw, _sw);
    m.siteDist = _dp.length(); m.siteAlt = _dp.dot(_sn);
    m.lateral = _dp.addScaledVector(_sn, -m.siteAlt).length();
    _vs.crossVectors(ast.spinAxis, _sw).multiplyScalar(ast.omega);
    m.siteRelSpeed = _vr.subVectors(b.vel, _vs).length();               // 相对采样点地表的线速度（含 ω×Δr，仅作参考）
    // 倾角：采样轴相对采样点法向。姿态匹配的目标姿态就是「+Y 对准采样点法向」，
    // 而激光落点的细法向在粗糙地表上会比采样点平滑法向偏十几度，用它做判据会让自动匹配永远超差。
    _up.set(0, 1, 0).applyQuaternion(b.quat);
    m.tilt = Math.acos(clamp(_up.dot(_sn), -1, 1)) / DEG;
    m.nBody.copy(_sn).applyQuaternion(_tq.copy(b.quat).invert());       // 采样点法向在机体坐标系里的方向（姿态球用）
    m.siteLit = _sn.dot(this.sunDir) > 0.05;
    m.siteTemp = 150 + 190 * Math.pow(Math.max(0, _sn.dot(this.sunDir)), 0.25);
    // 姿态匹配目标（世界系）：本体 +Y 对准采样点法向，+Z 沿地表运动方向；角速度 = 小行星自转角速度
    _fwd.crossVectors(ast.spinAxisBody, S.normal);
    if (_fwd.lengthSq() < 1e-8) _fwd.set(1, 0, 0).addScaledVector(S.normal, -S.normal.x);
    _fwd.normalize(); _x.crossVectors(S.normal, _fwd);
    _ql.setFromRotationMatrix(_m4.makeBasis(_x, S.normal, _fwd));
    this.targetQ.copy(qa).multiply(_ql);
  }

  // ── 主循环入口 ──
  // 顺序：输入 → 推力指令 → 物理推进（固定步长）→ 测量 → 流程判定 → 机构动画。
  step(dtReal, input) {
    this.buildCmd(input);
    const contact = this.phys.advance(dtReal, this.cmd);
    this.update(dtReal, input, contact);
  }

  // 输入 → 推力指令（cmd）。指令是推力器开关量，不是速度目标：松手后探测器保持原速度继续漂移。
  buildCmd(input) {
    const c = this.cmd, b = this.body;
    if (isEnd(this.phase)) {
      c.tx = c.ty = c.tz = c.rx = c.ry = c.rz = 0; c.main = 0; c.ion = false; c.press = false; c.drill = false; c.gas = false;
      this.probe.setThrust(c);
      return;
    }
    // 机体坐标：+Z 机头（主发动机推力方向），+Y 顶面；驾驶员视角的右侧是 −X
    c.tx = -input.move.x; c.ty = input.move.y; c.tz = input.move.z;
    c.rx = -input.rot.x; c.ry = -input.rot.y; c.rz = input.rot.z;
    const manual = input.rot.x !== 0 || input.rot.y !== 0 || input.rot.z !== 0;
    if (manual && this.auto) { this.auto = false; this.note('手动姿态输入：自转匹配已断开', 'info'); }
    // M 键姿态匹配（对应真实任务的「自转匹配」）：只管姿态力矩，平移漂移仍由玩家手动抵消
    if (this.auto) attitudeControl(b, this.targetQ, _w.copy(this.ast.spinAxis).multiplyScalar(this.ast.omega), c);
    // 速度保持辅助（Y 键，可选）：主发动机点火时让位（那是玩家要的大推力），贴近地表（着陆 / 接触）时也让位
    if (this.hold && !this.holdSuspended && !input.main && (!this.m.hit || this.m.alt > CONFIG.assist.minAlt)) velocityHold(b, this.ast, input, c);
    c.main = input.main && b.fuel.chem > 0 ? this.throttle : 0;
    c.ion = this.ionOn && b.fuel.ion > 0;
    c.press = this.pressOn; c.drill = this.sub === 'drill'; c.gas = this.gasOn;
    this.probe.setThrust(c);
  }

  // 边沿触发的按键：按一次只响应一次
  handleKeys(input) {
    const P = CONFIG.propulsion;
    if (input.take('auto')) {
      this.auto = !this.auto;
      this.note(this.auto ? '姿态匹配已接通：采样轴对准采样点法向，角速度跟随自转' : '姿态匹配已断开', 'info');
      this.audio.beep();
    }
    // 速度保持（Y）不在这里：它是纯操作辅助，见 update() 里 isEnd 之外的处理
    if (input.take('mode')) this.cycleMode();
    if (input.take('site')) this.cycleSite();
    if (input.take('light')) { this.lights = !this.lights; this.probe.setLights(this.lights); }
    if (input.take('ion')) { this.ionOn = !this.ionOn; this.note(this.ionOn ? '离子电推进开启：0.2 N 持续微推（沿机头方向）' : '离子电推进关闭', 'info'); }
    if (input.take('throttleUp')) this.throttle = clamp(this.throttle + P.mainThrottleStep, 0, 1);
    if (input.take('throttleDown')) this.throttle = clamp(this.throttle - P.mainThrottleStep, 0, 1);
    for (let i = 1; i <= 3; i++) if (input.take('p' + i)) this.setPayload(this.payload === i ? 0 : i);
    if (input.take('exec')) this.onExec();
    if (input.take('enter')) this.onEnter();
  }
  setPayload(i) {
    if (this.payload === i) return;
    this.payload = i; this.scanT = 0;
    this.note(['', '多光谱相机：伪彩色高亮表面成分差异（蓝 = 松散，青绿 / 黄 = 适宜，红 = 硬岩）', '探测雷达：剖面视图显示表层下结构', '热辐射谱仪：表面温度分布与热发射谱'][i], 'info');
    this.audio.beep();
  }

  update(dt, input, contact) {
    this.realTime += dt;
    this.t0 += dt * CONFIG.time.compression;                      // 任务耗时按仿真秒计
    if (!isEnd(this.phase)) this.handleKeys(input);
    if (input.take('hold')) {                                     // 速度保持是操作辅助，不受任务阶段限制（默认开，Y 切换）
      this.hold = !this.hold;
      this.note(this.hold ? '速度保持已接通：按住平移键给目标速度，松手自动刹停' : '速度保持已断开：恢复纯手动（松手保持原速继续漂移）', 'info');
      this.audio.beep();
    }
    this.updateDust(dt);
    this.measure();
    this.updatePayload(dt);
    if (contact) this.onContact(contact);
    switch (this.phase) {
      case 'cruise': this.updCruise(); break;
      case 'survey': this.updSurvey(); break;
      case 'descent': this.updDescent(dt); break;
      case 'sampling': this.updSampling(dt); break;
      case 'ascent': this.updAscent(); break;
    }
    if (!isEnd(this.phase)) this.updateFail(dt);
    this.updateMechanisms(dt);
    this.updateWarnings();
    if ((this.hintT += dt) > 0.15) { this.hintT = 0; this.updateGuide(); }
  }

  // 载荷扫描：采样点进入载荷视场（机体 −Y 方向，半角 scanFovDeg）且距离足够时，扫描 scanTime 秒后给出分析结果
  // 采样扬尘：按当前子步骤告诉探测器「从哪儿喷、多大量」，粒子本身与形态表都在 probe.js。
  // 触碰采样不需要在这里驱动 —— 它的扬尘跟高压气体（gasOn）绑在探测器内部。
  updateDust(dt) {
    const p = this.probe;
    if (this.phase !== 'sampling') return;
    if (this.mode === 'hover') {
      if (this.sub === 'insert' && this.armT > 0.7) p.dust('arm', 0.5);       // 爪尖刚碰到表层：先少量
      else if (this.sub === 'collect') p.dust('arm', 1);                      // 刮削采集：持续扬尘
    } else if (this.mode === 'anchor') {
      if (this.sub === 'settle') p.dust('legs', 0.8);                         // 触地后余尘未落
      else if (this.sub === 'press' && this.pressOn) p.dust('deck', 1);       // 喷气下压：贴地向外吹散
      else if (this.sub === 'drill') p.dust('drill', 1);                      // 锚固钻压
      else if (this.sub === 'collect') p.dust('drill', 0.75);                 // 多点采样：钻孔口持续冒尘
    }
  }

  updatePayload(dt) {
    const P = CONFIG.payload, m = this.m, b = this.body;
    this.scanInFov = false;
    if (!this.payload) { this.scanT = 0; return; }
    _d.set(0, -1, 0).applyQuaternion(b.quat);
    _o.set(0, CONFIG.probe.headY, 0).applyQuaternion(b.quat).add(b.pos);
    _dp.copy(this.site.pos).applyQuaternion(this.ast.quatAt(this.phys.tSim, _qa)).sub(_o).normalize();
    this.scanInFov = m.siteDist <= P.scanRange && _dp.dot(_d) >= Math.cos(P.scanFovDeg * DEG);
    if (this.scanInFov && !this.site.scanned) {
      this.scanT += dt;
      if (this.scanT >= P.scanTime) {
        this.site.scanned = true; this.scanT = 0;
        this.note('扫描完成：' + this.site.name + ' · 承载强度 ' + Math.round(this.site.strengthKPa) + ' kPa（' + this.site.clsText() + '）· 坡度 ' + fmt(this.site.slopeDeg, 1) + '°', 'ok');
        this.audio.beep();
        this.onScanned();                                        // 通知界面：该提醒玩家选采样方式了（由 main.js 决定怎么提示）
      }
    } else if (!this.site.scanned) this.scanT = Math.max(0, this.scanT - dt * 2);
  }

  // 机构动画：太阳翼展开、缓冲腿、机械臂、触碰采样头、载荷伪彩色淡入淡出
  updateMechanisms(dt) {
    const p = this.probe, fast = this.mode === 'anchor' && this.sub === 'collect';
    if (this.wingT !== this.wingTarget) { this.wingT = moveToward(this.wingT, this.wingTarget, dt / 3.2); p.deployWings(this.wingT); }
    if (this.legsT !== this.legsTarget) { this.legsT = moveToward(this.legsT, this.legsTarget, dt / 2.0); p.setLegs(this.legsT); }
    if (this.armT !== this.armTarget) { this.armT = moveToward(this.armT, this.armTarget, dt / (fast ? 0.5 : CONFIG.sampling.hover.armTime)); p.setArmReach(this.armT); }
    // 采样触手：触碰采样的 approach / window 阶段由 updTouch 直接驱动；其余时候（中止 / 完成后）按 retractRate 收回
    if (!this.tentHold && this.tentExt > 0) { this.tentExt = Math.max(0, this.tentExt - CONFIG.sampling.touch.retractRate * dt); p.setTentacle(this.tentExt); }
    const fc = this.payload === 1 ? 1 : 0, th = this.payload === 3 ? 1 : 0;
    if (this.fcV !== fc) { this.fcV = moveToward(this.fcV, fc, dt * 2.5); this.ast.setFalseColor(this.fcV); }
    if (this.thV !== th) { this.thV = moveToward(this.thV, th, dt * 2.5); this.ast.setThermal(this.thV); }
  }

  // 危险告警（每帧重建）
  updateWarnings() {
    const W = this.warnings, m = this.m, S = CONFIG.sampling, P = CONFIG.propulsion, b = this.body, C = CONFIG.contact;
    W.length = 0;
    if (isEnd(this.phase)) return;
    if (this.phase === 'cruise' || this.phase === 'survey') {
      if (m.surfDist < 150 && m.closing > C.damageSpeed * 0.7) W.push('接近速度过快 ' + fmt(m.closing, 2) + ' m/s');
    } else if (this.phase === 'descent' || this.phase === 'sampling') {
      const landed = this.phase === 'sampling' && this.mode === 'anchor' && this.sub !== 'legs' && this.sub !== 'descend';   // 已着陆：姿态由缓冲腿保持
      if (m.siteAlt < S.hoverAltMin) {
        if (m.vz > S.descentRateMax * 1.5) W.push('下降率过大 ' + fmt(m.vz, 2) + ' m/s');
        if (!landed) {
          if (m.omegaErr > S.omegaErrPct) W.push('自转匹配超差 ' + fmt(m.omegaErr, 2) + ' %');
          if (m.tilt > S.tiltTolDeg) W.push('姿态超限 ' + fmt(m.tilt, 1) + '°');
        }
        if (!m.hit) W.push('激光测距无回波');
        if (m.vz < -0.03 && m.relSpeed > 0.05) W.push('正在被甩离表面');
      }
      if (this.phase === 'descent' && !this.cleared && m.siteAlt < S.hoverAltMin) W.push('未获下降许可');
    }
    if (b.fuel.chem < P.propellant.chemical * P.lowWarn) W.push(b.fuel.chem <= 0 ? '化学推进剂耗尽' : '化学推进剂不足 ' + Math.round(P.lowWarn * 100) + ' %');
    if (m.dist > CONFIG.mission.escapeWarnDist) W.push('距小行星 ' + Math.round(m.dist) + ' m，即将飞离');
    if (this.payload && !this.scanInFov && !this.site.scanned) W.push('采样点不在载荷视场内');
  }

  // 真实失败条件：飞离小行星；推进剂耗尽后仍在远离（离子推进器也救不回来）
  updateFail(dt) {
    const b = this.body, m = this.m, M = CONFIG.mission;
    if (m.dist > M.escapeDist) { this.fail('飞离小行星超过 ' + M.escapeDist + ' m，任务中止'); return; }
    const receding = m.closing < -1e-4;
    if (b.fuel.chem <= 0 && receding && !(this.ionOn && b.fuel.ion > 0)) this.grace += dt; else this.grace = 0;
    if (this.grace > M.fuelOutGrace) this.fail('化学推进剂耗尽，探测器无法返回');
  }
  fail(reason) {
    if (this.phase === 'failed' || this.phase === 'done') return;
    this.failPhase = this.phase; this.phase = 'failed'; this.failReason = reason; this.sub = null; this.hint = '';
    this.probe.brushOn = false; this.gasOn = false; this.pressOn = false;
    this.audio.gas(false); this.audio.drill(false); this.audio.fail();
    this.note('任务失败：' + reason, 'fail');
  }

  // ── 阶段：巡航 / 勘察 / 下降 ──
  updCruise() {
    const m = this.m;
    this.check('c2', m.surfDist < 400 && m.closing <= 0.1 ? 'ok' : 'todo');
    if (m.surfDist <= CONFIG.mission.cruiseDoneDist) { this.check('c1'); this.enterSurvey(); }
  }
  enterSurvey() {
    this.phase = 'survey'; this.setChecklist(this.surveyList()); this.ast.setRingsVisible(true);
    this.note('进入勘察阶段：绕飞小行星，用多光谱（1）/ 雷达（2）/ 热谱（3）找一块平坦、承载强度足够的采样区', 'info');
    this.note('绿色色带 = 两极可附着区（距自转轴 ≤ ' + CONFIG.asteroid.attachRho + ' m，离心力才小于引力约束）', 'info');
    this.audio.tripleBeep();
  }
  updSurvey() { this.check('s1', this.site.scanned ? 'ok' : 'todo'); }

  updDescent(dt) {
    const m = this.m, S = CONFIG.sampling;
    // 第 1、2 项：30 m 悬停 + 匹配自转（对应真实任务「30 米高度匹配自转后垂直下降」）。
    // 判据用「相对角速度误差」「采样轴对采样点法向的倾角」和「相对自转坐标系的线速度」（近地以探测器位置为准，见 measure()）。
    const inBand = m.siteAlt >= S.hoverAltMin && m.siteAlt <= S.hoverAltMax && m.lateral <= S.lateralTol;
    this.matched = m.omegaErr <= S.omegaErrPct && m.tilt <= S.tiltTolDeg && m.relSpeed <= S.relSpeedTol;
    if (!this.cleared) {
      if (inBand && this.matched) {
        this.clearT += dt;
        if (this.clearT >= 1) {
          this.cleared = true; this.check('d1'); this.check('d2');
          this.note('下降许可：自转已匹配，可垂直下降到 ' + this.hoverAltFor() + ' m', 'ok'); this.audio.beep();
        }
      } else this.clearT = 0;
      if (m.siteAlt < S.hoverAltMin) {
        if (!this.warnedLow) { this.warnedLow = true; this.note('低于 ' + S.hoverAltMin + ' m 但尚未完成自转匹配：请回到 ' + S.hoverAltMin + ' m 以上，按 M 并把相对速度压到 ' + S.relSpeedTol + ' m/s 以内', 'warn'); }
      } else this.warnedLow = false;
    }
    const atAlt = m.hit && Math.abs(m.alt - this.hoverAltFor()) <= S.touchAltTol;
    this.atTouch = this.cleared && atAlt && m.lateral <= 1.0;
    this.check('d3', this.cleared && atAlt && m.vz <= S.descentRateMax ? 'ok' : 'todo');
  }

  // 三种模式「下降到多高才能开始采样」：触碰采样是采样触手伸下去触地，探测器悬停在 touch.hoverAlt（4 m）；
  // 悬停 / 附着仍是机腹贴近到 1 m。
  hoverAltFor() { const S = CONFIG.sampling; return this.mode === 'touch' ? S.touch.hoverAlt : S.touchAlt; }

  // ── 采样：三种模式共用「下降到各自的目标高度」的前置条件，之后各自走不同的状态机 ──
  startSampling() {
    const m = this.m, S = CONFIG.sampling;
    const deny = (msg) => { this.note(msg, 'warn'); this.audio.alarm(); };
    if (!this.cleared) return deny('尚未获得下降许可：先在 20–40 m 高度完成自转匹配（按 M）');
    if (!m.hit || Math.abs(m.alt - this.hoverAltFor()) > S.touchAltTol) return deny('当前高度 ' + (m.hit ? fmt(m.alt, 2) + ' m' : '无回波') + '：需先垂直下降到 ' + this.hoverAltFor() + ' m（±' + S.touchAltTol + ' m）');
    if (m.omegaErr > S.omegaErrPct || m.tilt > S.tiltTolDeg) return deny('自转匹配超差（角速度误差 ' + fmt(m.omegaErr, 2) + ' %，倾角 ' + fmt(m.tilt, 1) + '°），无法开始采样');
    if (m.lateral > 1.0) return deny('水平偏差 ' + fmt(m.lateral, 2) + ' m 超过 1 m，修正后再开始');
    if (this.mode === 'anchor' && !this.site.attachable) return deny('附着采样只能在两极可附着区执行，请按 B 换点');
    this.phase = 'sampling'; this.tSample = 0; this.sampleMass = 0; this.subT = 0; this.warnedOther = false; this.posErr = 0;
    this.check('d4');
    if (this.mode === 'touch') {
      const T = S.touch;
      this.sub = 'approach'; this.tentHold = true; this.tentExt = 0; this.tentRate = 0; this.probe.setTentacle(0);
      this.setChecklist([
        ['t1', '采样触手自动伸出：触地时接触速度 ≤ ' + T.contactSpeedMax + ' m/s'],
        ['t2', '接触窗口 ' + T.window + ' s：毛刷反向旋转 + 高压气体激励'],
        ['t3', '触手收回，自动弹开复飞'],
      ]);
      this.note('触碰采样开始：采样触手自动伸出（离地表越近伸得越慢），触地后毛刷 + 高压气体采集 ' + T.window + ' s', 'info');
    } else if (this.mode === 'hover') {
      const H = S.hover;
      this.sub = 'hold'; this.holdT = 0;
      this.massTarget = lerp(H.massMax, H.massMin, this.site.strength);     // 越松散的风化层可收集的颗粒越多
      this.setChecklist([
        ['h1', '保持悬停 ' + H.hold + ' s：位置误差 ≤ ' + H.posTol + ' m'],
        ['h2', '机械臂下探 5 cm 插入表层'],
        ['h3', '采集表层风化物 + 记录承载强度'],
        ['h4', '机械臂收回'],
      ]);
      this.note('悬停采样开始：保持位置（误差 ≤ ' + H.posTol + ' m）' + H.hold + ' s —— 采样点会随自转从脚下移走，用 RCS 跟住', 'info');
    } else {
      const A = S.anchor, P = CONFIG.propulsion;
      this.sub = 'legs'; this.legsTarget = 1;
      this.setChecklist([
        ['a1', '① 微重力悬吊：姿态已与自转匹配'],
        ['a2', '② 着陆缓冲：缓冲腿接触表面（接触速度 ≤ ' + A.contactSpeedMax + ' m/s）'],
        ['a3', '③ 喷气下压：总推力 ' + P.pressThrust + ' N，预压 ' + A.pressMin + '–' + A.pressMax + ' s'],
        ['a4', '④ 附着固定：锚固钻压 ' + P.anchorDrill + ' N'],
        ['a5', '⑤ 取样：多点采样 ' + A.points + ' × ' + A.pointTime + ' s'],
        ['a6', '⑥ 放样：释放前推力须归零'],
      ]);
      this.check('a1');
      this.note('附着采样开始（首次附着）：展开缓冲腿，用 F 缓慢下降直到缓冲腿接触表面', 'info');
    }
    this.audio.beep();
  }
  updSampling(dt) {
    this.tSample += dt;
    if (this.mode === 'touch') this.updTouch(dt);
    else if (this.mode === 'hover') this.updHover(dt);
    else this.updAnchor(dt);
  }

  // 模式一 · 触碰采样：approach（采样触手自动慢慢伸出）→ window（3 s 窗口：毛刷反向旋转 + 高压气体把样品吹进容器）
  // → 触手收回并自动弹开。探测器全程悬停在 touch.hoverAlt，不下降到地表。
  updTouch(dt) {
    const T = CONFIG.sampling.touch, m = this.m;
    if (this.sub === 'approach') {
      // 触手沿机体 −Y 伸出，末端到地表的间隙 = 激光测距读数（采样头零平面 → 地表）− 已伸出长度
      const gap0 = m.hit ? m.alt - this.tentExt : 1e3;
      const rate = clamp(T.extendGain * Math.max(gap0, 0), T.extendMin, T.extendRate);   // 离地表越近伸得越慢，接触速度自然达标
      this.tentRate = rate;
      this.tentExt = Math.min(this.tentExt + rate * dt, T.maxReach, m.hit ? m.alt : T.maxReach);   // 末端不穿到地表以下
      this.probe.setTentacle(this.tentExt);
      const gap = m.hit ? m.alt - this.tentExt : 1e3;
      if (gap > T.contactGap && this.tentExt >= T.maxReach - 1e-6) { this.abortSampling('采样触手已伸到极限 ' + T.maxReach + ' m 仍未触地：这里地形有凹陷，请按 B 换点'); return; }
      if (gap <= T.contactGap) {
        const sp = Math.abs(m.vz) + rate;                              // 接触速度 = 探测器下降率 + 触手伸出速率
        if (sp > T.contactSpeedMax) { this.abortSampling('接触速度 ' + fmt(sp, 3) + ' m/s 超过 ' + T.contactSpeedMax + ' m/s，样品被吹散'); return; }
        this.sub = 'window'; this.winT = 0; this.tentRate = 0; this.probe.brushOn = true; this.gasOn = true;
        this.massTarget = lerp(T.massMin, T.massMax, Math.random());
        this.check('t1');
        this.note('接触！毛刷反向旋转 + 高压气体激励，窗口 ' + T.window + ' s', 'ok');
        this.audio.contact(); this.audio.gas(true);
      }
      return;
    }
    if (this.sub !== 'window') return;
    this.winT += dt;
    this.sampleMass = this.massTarget * clamp(this.winT / T.window, 0, 1);
    // 窗口内触手跟着地表走（探测器缓慢漂移时末端仍贴着表面）；脱离太多或探测器飞走了就中止
    this.tentExt = m.hit ? Math.min(m.alt, T.maxReach) : this.tentExt;
    this.probe.setTentacle(this.tentExt);
    const gap = m.hit ? m.alt - this.tentExt : 1e3;
    if (gap > 0.3 || Math.abs(m.alt - T.hoverAlt) > 1.5) { this.abortSampling('采样头脱离表面（' + fmt(gap, 2) + ' m），接触中断'); return; }
    if (m.lateral > 1.0) { this.abortSampling('水平偏差 ' + fmt(m.lateral, 2) + ' m 超过 1 m：采样点已从脚下移走，用 RCS 跟住再试'); return; }
    if (this.winT >= T.window) {
      this.check('t2'); this.check('t3');
      this.tentHold = false;                                           // 触手开始收回（updateMechanisms 里按 retractRate 收）
      this.applyDv(UP_B, T.bounceDv);                                  // 窗口结束：自动弹开复飞
      this.finishSampling();
    }
  }

  // 模式二 · 悬停采样：hold（稳住）→ insert（机械臂下探 5 cm）→ collect（采集到 20 s）→ retract（收回）
  updHover(dt) {
    const H = CONFIG.sampling.hover, m = this.m, S = CONFIG.sampling;
    this.holdT += dt;
    this.posErr = Math.hypot(m.lateral, m.alt - S.touchAlt);
    if (this.posErr > H.posTol) { this.abortSampling('位置误差 ' + fmt(this.posErr, 2) + ' m 超过 ' + H.posTol + ' m，悬停中止'); return; }
    if (this.sub === 'hold' && this.holdT >= 3) { this.sub = 'insert'; this.note('机械臂下探：插入表层 5 cm', 'info'); }
    if (this.sub === 'insert' || this.sub === 'collect') {
      this.armTarget = invSmooth(clamp((m.alt + H.insertDepth) / ARM_REACH, 0, 1));   // 爪尖保持在表面以下 insertDepth（5 cm）
      if (this.sub === 'insert' && Math.abs(this.armT - this.armTarget) < 1e-3) {
        this.sub = 'collect'; this.check('h2'); this.probe.brushOn = true;
        this.note('采集表层风化物…  承载强度 ' + Math.round(this.site.strengthKPa) + ' kPa（' + this.site.clsText() + '）', 'ok');
        this.hud.toast('承载强度', Math.round(this.site.strengthKPa) + ' kPa · ' + this.site.clsText(), 'ok');
      }
      if (this.sub === 'collect') {
        this.sampleMass = this.massTarget * clamp((this.holdT - 5) / (H.hold - 5), 0, 1);
        if (this.holdT >= H.hold) {
          this.sub = 'retract'; this.armTarget = 0; this.probe.brushOn = false;
          this.check('h1'); this.check('h3'); this.note('采集完成，机械臂收回', 'info');
        }
      }
    } else if (this.sub === 'retract' && this.armT === 0) { this.check('h4'); this.finishSampling(); }
  }

  // 模式三 · 附着采样（ref-04 地面试验六步，每一步都可能失败）
  // legs（展开）→ descend（下降）→ settle（接触稳定）→ press（20 N 下压预压）→ drill（5 N 锚固）→ collect（多点采样）→ release（放样）
  updAnchor(dt) {
    const A = CONFIG.sampling.anchor, m = this.m, P = CONFIG.propulsion;
    if (this.sub !== 'legs' && this.sub !== 'descend' && m.alt > 0.9) { this.abortSampling('探测器脱离表面（' + fmt(m.alt, 2) + ' m），附着失败'); return; }
    switch (this.sub) {
      case 'legs':
        if (this.legsT >= 1) { this.sub = 'descend'; this.note('缓冲腿已展开：用 F 缓慢下降，使缓冲腿接触表面（接触速度 ≤ ' + A.contactSpeedMax + ' m/s）', 'info'); }
        break;
      case 'settle':
        this.subT += dt;
        if (this.subT >= A.settleTime) {
          this.check('a2'); this.sub = 'press'; this.pressT = 0;
          // 着陆后探测器由缓冲腿支撑：姿态控制关机（否则它会顶着一条腿把另一条腿撬起来）
          if (this.auto) { this.auto = false; this.note('着陆缓冲完成：探测器已由缓冲腿支撑，姿态控制关机（重新匹配按 M）', 'info'); }
          this.note('着陆缓冲完成。按 E 开启 ' + P.pressThrust + ' N 喷气下压', 'ok'); this.audio.beep();
        }
        break;
      case 'press':
        if (this.pressOn) {
          this.pressT += dt;
          if (this.pressT > A.pressMax) this.abortSampling('预压 ' + fmt(this.pressT, 1) + ' s 过长，表层碎屑被吹散');
        }
        break;
      case 'drill':
        this.subT += dt;
        if (this.subT >= 2.5) {
          this.audio.drill(false);
          const kPa = Math.round(this.site.strengthKPa);
          if (this.site.cls === 'hard') { this.cleared = false; this.abortSampling('锚固机构遇到硬岩层（承载强度 ' + kPa + ' kPa），' + P.anchorDrill + ' N 钻压无法扎入，需按 B 换点'); return; }
          if (this.site.cls === 'loose') { this.cleared = false; this.abortSampling('表层过于松散（承载强度 ' + kPa + ' kPa），锚固力不足，需按 B 换点'); return; }
          this.check('a4'); this.sub = 'collect'; this.subT = 0; this.point = 0; this.probe.brushOn = true;
          this.note('锚固完成：多点采样 ' + A.points + ' × ' + A.pointTime + ' s', 'ok');
        }
        break;
      case 'collect': {
        this.subT += dt;
        const k = Math.min(A.points, Math.floor(this.subT / A.pointTime));
        if (k >= A.points) {
          this.armTarget = 0; this.probe.brushOn = false; this.sampleMass = A.points * A.massPerPoint;
          this.check('a5'); this.sub = 'release'; this.subT = 0;
          this.note('⑥ 放样：3 s 内按 E 关闭下压推力，否则释放时会被弹射出去！', 'warn'); this.audio.alarm();
          break;
        }
        const ph = this.subT / A.pointTime - k;
        this.point = k + 1;
        this.sampleMass = (k + ph) * A.massPerPoint;
        this.armTarget = invSmooth(clamp((m.alt + CONFIG.sampling.hover.insertDepth) / ARM_REACH, 0, 1)) * (ph < 0.15 ? ph / 0.15 : ph > 0.85 ? (1 - ph) / 0.15 : 1);   // 逐点下探 / 抬起
        break;
      }
      case 'release':
        this.subT += dt;
        if (this.subT >= 3) {
          if (this.pressOn) { this.pressOn = false; this.catapulted = true; this.applyDv(UP_B, A.catapultDv); this.note('推力未归零即释放 —— 探测器被弹射出去（' + A.catapultDv + ' m/s）！', 'fail'); this.audio.alarm(); }
          this.check('a6'); this.finishSampling();
        }
        break;
    }
  }
  // 采样阶段的 E 键：附着采样第 3 步（开下压 / 满 3 s 后启动锚固）与第 6 步（关闭下压推力）
  samplingExec() {
    const A = CONFIG.sampling.anchor, P = CONFIG.propulsion;
    if (this.mode !== 'anchor') return;
    if (this.sub === 'press') {
      if (!this.pressOn) { this.pressOn = true; this.note('③ 喷气下压 ' + P.pressThrust + ' N 已开启：预压 ' + A.pressMin + '–' + A.pressMax + ' s 后再按 E 启动锚固', 'info'); this.audio.gas(true); }
      else if (this.pressT < A.pressMin) { this.note('预压不足 ' + A.pressMin + ' s（当前 ' + fmt(this.pressT, 1) + ' s），锚固机构扎不进', 'warn'); this.audio.alarm(); }
      else { this.check('a3'); this.sub = 'drill'; this.subT = 0; this.note('④ 锚固钻压 ' + P.anchorDrill + ' N：锚固机构扎入表层…', 'info'); this.audio.drill(true); }
    } else if (this.sub === 'release' && this.pressOn) { this.pressOn = false; this.note('下压推力已归零，等待锚固机构释放', 'ok'); this.audio.gas(false); }
  }
  onExec() {
    if (this.phase === 'descent') this.startSampling();
    else if (this.phase === 'sampling') this.samplingExec();
    else if (this.phase === 'ascent') {
      if (this.checklist[0].state === 'ok') this.startReturn();
      else { this.note('先拉起并飞离表面至 ' + CONFIG.sampling.ascentAlt + ' m', 'warn'); this.audio.alarm(); }
    }
  }
  onEnter() { if (this.phase === 'cruise' || this.phase === 'survey') this.beginDescent(); }

  // 接触事件（物理层返回本帧速度最大的一次接触）
  onContact(c) {
    const C = CONFIG.contact, b = this.body;
    // 硬着陆：太阳翼折断，任务失败
    if (c.speed > C.damageSpeed) {
      const side = _x.copy(c.p).sub(b.pos).applyQuaternion(_tq.copy(b.quat).invert()).x >= 0 ? 1 : -1;
      this.probe.breakWing(side);
      this.fail('接触速度 ' + fmt(c.speed, 2) + ' m/s，太阳翼结构损伤');
      return;
    }
    if (this.phase !== 'sampling') return;
    if (c.kind === 'wing' && c.speed > 0.02) { this.abortSampling('太阳翼拍地（' + fmt(c.speed, 3) + ' m/s），姿态失稳'); return; }
    if (this.mode === 'touch' && this.sub === 'approach') {
      // 触碰采样由 updTouch 用「触手末端间隙」判定触地；这里只拦「先碰到别的部件」的情况
      if (c.kind !== 'head' && !this.warnedOther) { this.warnedOther = true; this.note('先碰到的是「' + c.name + '」而不是采样触手：修正姿态后重试', 'warn'); }
      return;
    } else if (this.mode === 'anchor' && (this.sub === 'legs' || this.sub === 'descend')) {
      const A = CONFIG.sampling.anchor;
      if (c.speed > A.contactSpeedMax) { this.abortSampling('缓冲腿接触速度 ' + fmt(c.speed, 3) + ' m/s 超过 ' + A.contactSpeedMax + ' m/s，回弹中止'); return; }
      this.sub = 'settle'; this.subT = 0;
      this.probe.dustBurst('legs', 90);                          // 缓冲腿触地：把表层浮尘掀起来一圈
      this.note('缓冲腿接触（' + fmt(c.speed, 3) + ' m/s），稳定中…', 'ok');
      this.audio.contact();
    }
  }
  // 采样步骤失败：中止并回退到下降阶段（可重试）
  abortSampling(reason) {
    this.aborts++; this.lastAbort = reason;          // 自动驾驶据此判断是换点还是重试
    this.probe.brushOn = false; this.gasOn = false; this.pressOn = false; this.armTarget = 0; this.legsTarget = 0;
    this.tentHold = false; this.tentRate = 0;                    // 采样触手开始收回
    this.audio.gas(false); this.audio.drill(false); this.audio.alarm();
    this.sub = null; this.phase = 'descent'; this.sampleMass = 0;
    this.setChecklist(this.descentList());
    if (this.cleared) { this.check('d1'); this.check('d2'); }
    this.note('采样中止：' + reason, 'fail');
    this.note(this.cleared ? '已回退到下降阶段：' + (this.auto ? '回到 1 m 高度后按 E 重试' : '按 M 重新接通姿态匹配，回到 1 m 高度后按 E 重试')
      : '已回退到下降阶段：换点后需重新完成自转匹配（飞回 20 m 以上）', 'info');
  }
  finishSampling() {
    this.phase = 'ascent'; this.sub = null;
    if (this.mode === 'anchor') this.probe.dustBurst('legs', 70);   // 锚固机构释放 + 缓冲腿离地：掀起一层浮尘
    this.probe.brushOn = false; this.gasOn = false; this.pressOn = false; this.armTarget = 0; this.legsTarget = 0;
    this.tentHold = false; this.tentRate = 0;                    // 采样触手开始收回
    this.audio.gas(false); this.audio.drill(false); this.audio.success();
    this.setChecklist([['u1', '拉起：飞离表面至 ' + CONFIG.sampling.ascentAlt + ' m'], ['u2', '按 E 启动返回程序（返回舱分离）']]);
    this.note('采样完成：' + fmt(this.sampleMass, 0) + ' g。拉起并飞离表面至 ' + CONFIG.sampling.ascentAlt + ' m', 'ok');
  }
  updAscent() {
    const m = this.m, S = CONFIG.sampling;
    if (m.surfDist >= S.ascentAlt || (m.hit && m.alt >= S.ascentAlt)) {
      if (this.check('u1')) { this.note('已飞离表面 ' + S.ascentAlt + ' m：按 E 启动返回程序', 'ok'); this.audio.beep(); }
    }
  }
  startReturn() {
    this.phase = 'return'; this.sub = null; this.auto = false; this.ionOn = true;
    this.payload = 0; this.report = this.buildReport();
    this.note('返回程序启动：返回舱分离，样品容器已封装', 'ok');
    this.audio.tripleBeep();
  }
  finish() { this.phase = 'done'; this.audio.success(); }

  // 任务报告：采样质量、耗时、燃料消耗、评级
  buildReport() {
    const b = this.body, P = CONFIG.propulsion, mass = this.sampleMass;
    const chemLeft = b.fuel.chem / P.propellant.chemical;
    let score = 60 * clamp(mass / CONFIG.sampling.goalMass, 0, 1) + 25 * clamp(chemLeft, 0, 1) + 15;
    score -= Math.min(15, 5 * this.aborts);
    if (this.catapulted) score -= 15;
    score = clamp(score, 0, 100);
    const rating = score >= 90 ? 'S' : score >= 75 ? 'A' : score >= 60 ? 'B' : 'C';
    return {
      mode: this.mode, modeName: MODE_NAMES[this.mode], mass, goal: CONFIG.sampling.goalMass, time: this.t0, realTime: this.realTime,
      chemUsed: b.used.chem, ionUsed: b.used.ion, chemLeft, aborts: this.aborts, catapulted: this.catapulted,
      site: this.site.name, strengthKPa: this.site.strengthKPa, rating, score,
    };
  }
  // 沿本体某轴瞬间改变速度（触碰采样后的自动弹开 / 推力未归零时的弹射）
  applyDv(axisBody, dv) { this.body.vel.addScaledVector(_x.copy(axisBody).applyQuaternion(this.body.quat), dv); }

  // 探测雷达剖面（载荷 2）：沿采样点东西向切一条 8 m 的剖面，返回地表起伏、风化层厚度与砾石分布
  radarProfile() {
    const S = this.site, ast = this.ast, N = 64, len = 8, n = S.normal;
    _e.crossVectors(ast.spinAxisBody, n); if (_e.lengthSq() < 1e-6) _e.set(1, 0, 0).cross(n); _e.normalize();
    const out = { n: N, len, depth: 5, surf: new Float32Array(N), rego: new Float32Array(N), strength: new Float32Array(N), rocks: [], cls: S.cls };
    const seed = Math.abs(S.pos.x * 12.9898 + S.pos.y * 78.233 + S.pos.z * 37.719);
    const hash = (k) => { const h = Math.sin(seed + k * 91.7) * 43758.5453; return h - Math.floor(h); };
    for (let i = 0; i < N; i++) {
      const x = (i / (N - 1) - 0.5) * len;
      _o.copy(S.pos).addScaledVector(_e, x).addScaledVector(n, 6);
      const t = ast.raycast(_o.x, _o.y, _o.z, -n.x, -n.y, -n.z, _ro);
      out.surf[i] = t === Infinity ? NaN : 6 - t;
      const p = t === Infinity ? S.pos : _pw.copy(_o).addScaledVector(n, -t);
      const s = ast.strengthAt(p.x, p.y, p.z);
      out.strength[i] = s;
      // 风化层厚度：越松散越厚（2.8 m → 0.12 m），叠加一点起伏
      out.rego[i] = clamp(lerp(2.8, 0.12, Math.pow(s, 1.15)) + 0.25 * (hash(i) - 0.5), 0.05, 4);
    }
    const nRocks = Math.round(lerp(7, 1, S.strength));
    for (let k = 0; k < nRocks; k++) out.rocks.push({ x: (hash(100 + k) - 0.5) * len * 0.9, d: 0.25 + hash(200 + k) * 2.2, r: 0.12 + hash(300 + k) * 0.4 });
    return out;
  }
  // 热发射谱（载荷 3）：2–20 μm 的发射率曲线，含 2.7 μm 含水矿物吸收带与 9.2 μm 硅酸盐 Christiansen 特征
  spectrumData() {
    const S = this.site, N = 72, out = { n: N, e: new Float32Array(N), temp: this.m.siteTemp, band: lerp(0.34, 0.05, S.strength) };
    for (let i = 0; i < N; i++) {
      const w = 2 + 18 * i / (N - 1);
      out.e[i] = 1 - 0.12 * Math.exp(-(((w - 9.2) / 1.2) ** 2)) - out.band * Math.exp(-(((w - 2.7) / 0.22) ** 2)) - 0.05 * Math.exp(-(((w - 12.5) / 2.2) ** 2));
    }
    return out;
  }

  // 当前该做什么、要做到什么、正在做什么 —— 中央引导卡的结构化数据（HUD 只渲染，不做逻辑判断）
  //   guide.status   正在做什么（阶段 · 子状态）
  //   guide.goal     要做到什么（一句话目标）
  //   guide.conds    达成条件，逐条亮灯：[{ label, value, limit, ok }]（limit 为空串表示没有目标值）
  //   guide.action   现在该做什么
  //   guide.keys     当前用得上的按键：[[键, 作用], ...]
  //   guide.progress 计时类步骤的进度：{ label, text, t, max, urgent } 或 null
  // this.hint 保留为 action 的纯文本（兜底 / 日志用）。
  updateGuide() {
    const m = this.m, S = CONFIG.sampling, A = S.anchor, T = S.touch, H = S.hover, P = CONFIG.payload, PR = CONFIG.propulsion;
    const g = { status: PHASE_NAMES[this.phase] || '', goal: '', conds: [], action: '', keys: [], progress: null };
    const cond = (label, value, limit, ok) => g.conds.push({ label, value, limit, ok: !!ok });   // limit 为空串表示没有目标值
    const prog = (label, text, t, max, urgent) => { g.progress = { label, text, t, max, urgent: !!urgent }; };
    const altNum = m.hit ? fmt(m.alt, 2) : '无回波';
    const lateralOk = m.lateral <= 1.0;
    switch (this.phase) {
      case 'cruise': {
        const M = CONFIG.mission;
        g.status = '巡航阶段 · 接近小行星';
        g.goal = '接近到距表面 ≤ ' + M.cruiseDoneDist + ' m，并把接近速度压到 ≤ 0.10 m/s';
        cond('距表面', fmt(m.surfDist, 1), '≤ ' + M.cruiseDoneDist + ' m', m.surfDist <= M.cruiseDoneDist);
        cond('接近速度', fmtSigned(m.closing, 2), '≤ 0.10 m/s', m.closing <= 0.1);
        if (m.surfDist < 300 && m.closing > 0.15) {
          g.action = '接近速度偏快：掉头反推，或用 RCS 制动';
          g.keys = [['I K J L', '掉头'], ['Shift', '反推'], ['S', '后退制动']];
        } else {
          g.action = '自由飞行接近小行星';
          g.keys = [['W S A D', '平移'], ['R F', '升降'], ['Shift', '主发动机']];
        }
        break;
      }
      case 'survey': {
        const pct = Math.round(clamp(this.scanT / P.scanTime, 0, 1) * 100);
        g.status = '勘察阶段 · 绕飞选点';
        g.goal = '用载荷扫描候选采样点，然后选采样方式（F1）并进入下降';
        cond('扫描采样点', this.site.scanned ? '已完成' : this.payload ? (this.scanInFov ? '扫描中 ' + pct + ' %' : '不在视场内') : '按 1 打开载荷', '', this.site.scanned);
        cond('距采样点', fmt(m.siteDist, 1), '≤ ' + P.scanRange + ' m', m.siteDist <= P.scanRange);
        cond('采样点在视场内', this.scanInFov ? '是' : '否', '', this.scanInFov);
        if (this.site.scanned) {
          // 采样方式是全局决策：还没选过时，把「选方式」放在最前面，按 Enter 会自动弹卡
          if (!this.modeChosen) {
            g.action = '先选采样方式（触碰 / 悬停 / 附着）';
            g.keys = [['F1', '选择采样方式'], ['B', '换采样点'], ['Enter', '进入下降']];
          } else {
            g.action = '当前：' + MODE_NAMES[this.mode] + ' —— 进入下降阶段';
            g.keys = [['Enter', '进入下降'], ['F1', '换采样方式'], ['B', '换采样点']];
          }
        } else if (!this.payload) {
          g.action = '打开多光谱相机，把机腹对准采样点';
          g.keys = [['1', '多光谱'], ['2', '雷达'], ['3', '热谱']];
        } else if (m.siteDist > P.scanRange) {
          g.action = '飞近采样点（当前 ' + fmt(m.siteDist, 1) + ' m）';
          g.keys = [['W S A D', '平移'], ['R F', '升降']];
        } else if (!this.scanInFov) {
          g.action = '把机腹（采样面）对准采样点';
          g.keys = [['I K J L', '姿态'], ['B', '换采样点']];
        } else {
          g.action = '保持对准，扫描中…';
          prog('扫描', pct + ' %', this.scanT, P.scanTime);
        }
        break;
      }
      case 'descent': {
        const hT = this.hoverAltFor();
        g.status = '下降阶段 · ' + MODE_NAMES[this.mode] + (this.cleared ? '' : ' · 等待自转匹配');
        if (!this.cleared) {
          g.goal = '在采样点上空 ' + S.hoverAltMin + '–' + S.hoverAltMax + ' m 完成自转匹配，取得下降许可（F1 可换采样方式）';
          cond('高度', fmt(m.siteAlt, 1), S.hoverAltMin + '–' + S.hoverAltMax + ' m', m.siteAlt >= S.hoverAltMin && m.siteAlt <= S.hoverAltMax);
          cond('水平偏差', fmt(m.lateral, 2), '≤ ' + S.lateralTol + ' m', m.lateral <= S.lateralTol);
          cond('角速度误差', fmt(m.omegaErr, 2), '≤ ' + S.omegaErrPct + ' %', m.omegaErr <= S.omegaErrPct);
          cond('倾角', fmt(m.tilt, 1), '≤ ' + S.tiltTolDeg + '°', m.tilt <= S.tiltTolDeg);
          cond('相对速度', fmt(m.relSpeed, 3), '≤ ' + S.relSpeedTol + ' m/s', m.relSpeed <= S.relSpeedTol);
          if (m.siteAlt > S.hoverAltMax) {
            g.action = '飞抵采样点上空 ' + S.hoverAlt + ' m';
            g.keys = [['W S A D', '平移'], ['R F', '升降']];
          } else if (m.siteAlt < S.hoverAltMin) {
            g.action = '回到 ' + S.hoverAltMin + ' m 以上再匹配自转';
            g.keys = [['R', '上升']];
          } else if (!this.auto) {
            g.action = '按 M 接通姿态匹配';
            g.keys = [['M', '姿态匹配']];
          } else {
            g.action = '用 RCS 压低相对速度，修正水平偏差';
            g.keys = [['W S A D', '平移'], ['R F', '升降']];
          }
          if (this.clearT > 0) prog('下降许可确认', fmt(this.clearT, 1) + ' / 1 s', this.clearT, 1);
        } else {
          const atAlt = m.hit && Math.abs(m.alt - hT) <= S.touchAltTol;
          g.status = this.atTouch ? '下降阶段 · 已到达采样高度' : '下降阶段 · 垂直下降';
          g.goal = '垂直下降到 ' + hT + ' m（±' + S.touchAltTol + ' m），然后按 E 开始' + MODE_NAMES[this.mode];
          cond('高度', altNum, hT + ' ±' + S.touchAltTol + ' m', atAlt);
          cond('下降率', fmtSigned(m.vz, 3), '≤ ' + S.descentRateMax + ' m/s', m.vz <= S.descentRateMax);
          cond('水平偏差', fmt(m.lateral, 2), '≤ 1 m', lateralOk);
          if (this.atTouch) {
            g.action = this.mode === 'anchor' ? '按 E：展开缓冲腿并开始附着采样'
              : this.mode === 'hover' ? '按 E：开始悬停采样（机械臂下探）'
                : '按 E：开始触碰采样（采样触手伸出）';
            g.keys = [['E', this.mode === 'anchor' ? '展开腿并采样' : '开始采样'], ['F1', '换方式']];
          } else { g.action = '按住 F 垂直下降，接近 ' + hT + ' m 时按 R 制动'; g.keys = [['F', '下降'], ['R', '制动'], ['F1', '换方式']]; }
        }
        break;
      }
      case 'sampling': {
        g.status = '采样阶段 · ' + MODE_NAMES[this.mode];
        if (this.mode === 'touch') {
          if (this.sub === 'approach') {
            g.status += ' · 采样触手伸出中';
            g.goal = '保持悬停，采样触手触地后自动采集';
            cond('高度', altNum, T.hoverAlt + ' m 附近', m.hit && Math.abs(m.alt - T.hoverAlt) <= 1.5);
            cond('水平偏差', fmt(m.lateral, 2), '≤ 1 m', lateralOk);
            g.action = '保持悬停，采样触手自动伸出';
            g.keys = [['W S A D', '平移'], ['R F', '升降']];
            if (m.hit) prog('触手伸出', '已伸出 ' + fmt(this.tentExt, 2) + ' m', this.tentExt, Math.max(this.tentExt, m.alt));
          } else {
            const gap = m.hit ? m.alt - this.tentExt : 1e3;
            g.status += ' · 接触窗口';
            g.goal = '保持悬停 ' + T.window + ' s：毛刷旋转 + 高压气体激励';
            cond('采样头离地', m.hit ? fmt(Math.max(0, gap), 2) : '无回波', '≤ 0.3 m', gap <= 0.3);
            cond('水平偏差', fmt(m.lateral, 2), '≤ 1 m', lateralOk);
            g.action = '保持悬停，不要移动';
            prog('接触窗口', fmt(this.winT, 1) + ' / ' + T.window + ' s · 已收集 ' + fmt(this.sampleMass, 0) + ' g', this.winT, T.window);
          }
        } else if (this.mode === 'hover') {
          g.status += ' · ' + ({ hold: '稳住位置', insert: '机械臂下探', collect: '采集中', retract: '机械臂收回' }[this.sub] || '');
          g.goal = '保持悬停 ' + H.hold + ' s，位置误差 ≤ ' + H.posTol + ' m';
          cond('位置误差', fmt(this.posErr, 2), '≤ ' + H.posTol + ' m', this.posErr <= H.posTol);
          cond('水平偏差', fmt(m.lateral, 2), '≤ 1 m', lateralOk);
          // 离心漂移的方向提示：vz 正 = 下降 → R 顶起；ve / vn 是相对正下方地表的东西 / 南北向速度
          const k = [];
          if (m.vz > 0.002) k.push('R'); else if (m.vz < -0.002) k.push('F');
          if (m.ve > 0.002) k.push('S'); else if (m.ve < -0.002) k.push('W');
          if (m.vn > 0.002) k.push('D'); else if (m.vn < -0.002) k.push('A');
          if (k.length) { g.action = '正在漂移'; g.keys = [[k.join(' '), '点按抵消漂移']]; }
          else g.action = '保持位置，不要移动';
          prog('悬停保持', fmt(this.holdT, 1) + ' / ' + H.hold + ' s · 已收集 ' + fmt(this.sampleMass, 0) + ' g', this.holdT, H.hold);
        } else {
          g.status += ' · ' + ({
            legs: '展开缓冲腿', descend: '着陆下降', settle: '接触稳定中', press: '喷气下压', drill: '锚固机构扎入中', collect: '多点采样', release: '放样',
          }[this.sub] || '');
          switch (this.sub) {
            case 'legs':
              g.goal = '缓冲腿展开后按住 F 缓慢下降，直到缓冲腿接触表面';
              g.action = '缓冲腿自动展开中…展开完按住 F 下降';
              g.keys = [['F', '下降']];
              prog('缓冲腿展开', Math.round(this.legsT * 100) + ' %', this.legsT, 1);
              break;
            case 'descend':
              g.goal = '缓冲腿接触表面，接触速度 ≤ ' + A.contactSpeedMax + ' m/s';
              cond('下降率', fmtSigned(m.vz, 3), '≤ ' + A.contactSpeedMax + ' m/s', m.vz <= A.contactSpeedMax);
              cond('水平偏差', fmt(m.lateral, 2), '≤ 1 m', lateralOk);
              g.action = '按住 F 缓慢下降，缓冲腿触地后自动进入稳定';
              g.keys = [['F', '下降（保持按住）'], ['R', '上升']];
              break;
            case 'settle':
              g.goal = '等待缓冲腿稳定';
              g.action = '接触稳定中…（自动，无需按键）';
              prog('接触稳定', fmt(this.subT, 1) + ' / ' + A.settleTime + ' s', this.subT, A.settleTime);
              break;
            case 'press':
              g.goal = '预压 ' + A.pressMin + '–' + A.pressMax + ' s 后启动锚固';
              if (!this.pressOn) { g.action = '按 E 开启 ' + PR.pressThrust + ' N 喷气下压'; g.keys = [['E', '开下压']]; }
              else if (this.pressT < A.pressMin) {
                g.action = '预压中，满 ' + A.pressMin + ' s 后再按 E';
                prog('预压', fmt(this.pressT, 1) + ' s（需 ' + A.pressMin + '–' + A.pressMax + ' s）', this.pressT, A.pressMax);
              } else {
                g.action = '按 E 启动锚固';
                g.keys = [['E', '启动锚固']];
                prog('预压', fmt(this.pressT, 1) + ' s（上限 ' + A.pressMax + ' s）', this.pressT, A.pressMax, this.pressT > A.pressMax - 2);
              }
              break;
            case 'drill':
              g.goal = '锚固钻压 ' + PR.anchorDrill + ' N 扎入表层';
              g.action = '锚固机构扎入中…（自动，无需按键）';
              prog('锚固', fmt(this.subT, 1) + ' / 2.5 s', this.subT, 2.5);
              break;
            case 'collect':
              g.goal = '逐点下探，采集表层样品';
              g.action = '多点采样中…（自动，无需按键）';
              prog('多点采样', this.point + ' / ' + A.points + ' 点 · 已收集 ' + fmt(this.sampleMass, 0) + ' g', this.subT, A.points * A.pointTime);
              break;
            case 'release':
              g.goal = '释放前下压推力必须归零，否则会被弹射';
              if (this.pressOn) {
                g.action = '立即按 E 关闭下压推力！';
                g.keys = [['E', '关闭下压']];
                prog('放样倒计时', fmt(Math.max(0, 3 - this.subT), 1) + ' s', 3 - this.subT, 3, true);
              } else {
                g.action = '推力已归零，锚固机构释放中…';
                prog('释放', fmt(this.subT, 1) + ' / 3 s', this.subT, 3);
              }
              break;
          }
        }
        break;
      }
      case 'ascent': {
        const done = !!(this.checklist[0] && this.checklist[0].state === 'ok');
        const dist = Math.max(m.surfDist, m.hit ? m.alt : 0);
        g.status = done ? '复飞 · 等待返回' : '复飞 · 拉起';
        g.goal = '飞离表面至 ' + S.ascentAlt + ' m，然后启动返回程序';
        cond('距表面', fmt(dist, 1), '≥ ' + S.ascentAlt + ' m', done);
        if (done) { g.action = '按 E 启动返回程序（返回舱分离）'; g.keys = [['E', '启动返回']]; }
        else { g.action = '按住 R 拉起，飞离表面'; g.keys = [['R', '拉起']]; prog('飞离', fmt(dist, 1) + ' / ' + S.ascentAlt + ' m', dist, S.ascentAlt); }
        break;
      }
      case 'return': g.status = '返回程序 · 返回舱分离'; g.goal = '样品容器已封装，再入地球大气'; g.action = '返回舱分离 · 再入地球大气'; break;
      case 'done': g.status = '任务完成'; g.goal = '样品已封装进返回舱'; break;
      case 'failed': g.status = '任务失败'; g.goal = this.failReason || ''; break;
    }
    this.guide = g;
    this.hint = g.action;
  }
}
