// 自动驾驶（完整版）
//
// 【设计原则】自动驾驶不直接改任何物理量，只往输入层写「虚拟按键」（input.virtual / input.pressed），
// 走与手动完全相同的物理、判定与流程状态机 —— 玩家看到的每一次许可、中止、接触判定都和手动操作时一致。
// 玩家按住任意飞行键（W A S D R F I K J L U O 方向键 Shift 空格）即接管；按 Q 重新接通。
//
// 【制导分两段】
//   1. 绕飞：与目标的夹角 > 30°（或直线航线会擦过小行星）时，把探测器保持在半径 90–110 m 的安全球上，
//      沿大圆切向绕向目标；径向速度按高度限幅（巡航段还要满足「接近速度 ≤ 0.1 m/s」的制动检查）。
//   2. 直线进场：夹角 ≤ 30° 后直飞采样点上空的悬停点，速度按「刹车曲线」收敛 ——
//      v ≤ sqrt(2·brakeK·a_rcs·距离)。a_rcs 只有 3.8e-3 m/s²（仿真秒），刹停 0.1 m/s 要 26 仿真秒、1.3 m，
//      不按刹车曲线走就一定会冲过头。
//
// 【参考系】速度一律相对「随小行星自转的参考系」：v_rel = v_采样头 − ω × p_采样头。
// 目标点在这个参考系里是静止的，所以位置误差与速度误差可以直接相减。
// 位置误差用采样头零点（本体 y = headY）计算，与任务流程的激光测距 / 水平偏差判据完全一致。
//
// 【按键映射】RCS 平移是开关量：A → 机体 +X，R → 机体 +Y，W → 机体 +Z（与手动一致，见 mission.buildCmd）。
// 因此把世界系的速度误差转到机体坐标系，逐轴与死区比较即可；死区取「一帧推力能给的 Δv 的 1.3 倍」，
// 小于它不喷气（喷了必过冲），大于它才喷。
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { clamp, smoothstep, DEG } from './util.js';

const _qa = new THREE.Quaternion(), _qai = new THREE.Quaternion();
const _sw = new THREE.Vector3(), _sn = new THREE.Vector3(), _rh = new THREE.Vector3(), _hw = new THREE.Vector3();
const _pt = new THREE.Vector3(), _e = new THREE.Vector3(), _vr = new THREE.Vector3(), _vd = new THREE.Vector3();
const _w = new THREE.Vector3(), _vh = new THREE.Vector3(), _u = new THREE.Vector3(), _t = new THREE.Vector3(), _x = new THREE.Vector3(), _cr = new THREE.Vector3();
const _t1 = new THREE.Vector3(), _t2 = new THREE.Vector3(), _t3 = new THREE.Vector3(), _t4 = new THREE.Vector3();
const _nW = new THREE.Vector3(), _d = new THREE.Vector3();   // 转移平面法向（世界系）/ 参考系自带的漂移速度
// 把角度折回 [0, 2π)：绕飞段用它算「沿行进方向还剩多少弧度」，恒为正、单调递减
const mod2pi = (x) => { const m = x % (2 * Math.PI); return m < 0 ? m + 2 * Math.PI : m; };
const ANCHOR_INFO = { settle: '接触稳定', press: '喷气下压', drill: '锚固钻压', collect: '多点采样', release: '放样' };

export class Autopilot {
  constructor({ mission, phys, ast, input, hud }) {
    this.mission = mission; this.phys = phys; this.ast = ast; this.input = input; this.hud = hud;
    this.engaged = false;
    this.speedCap = 99;        // 当前允许的最大时间倍率（由 main.js 读取并应用）
    this.retries = 0; this.abortsSeen = 0; this.surveyT = 0; this.lastPhase = '';
    this.stageKey = ''; this.stageT = 0;
    this.farDir = 0; this.farSite = null;                    // 绕飞方向（+1 沿 +planeN / −1 沿 −planeN），选定后本段不再改
    this.planeN = new THREE.Vector3(); this.e1 = new THREE.Vector3();   // 转移大圆的法向 / 平面内基准方向（小行星本体坐标系）
    this.farTargetL = new THREE.Vector3();                             // 绕飞瞄准点（勘察悬停点）的方向，本体坐标系
    this.tapAt = {};
    this.info = '';            // 当前动作（HUD 显示用）
  }

  engage() {
    if (this.engaged) return;
    const ms = this.mission;
    this.engaged = true; this.retries = 0; this.abortsSeen = ms.aborts; this.surveyT = 0; this.lastPhase = ms.phase;
    this.stageKey = ''; this.stageT = 0; this.tapAt = {};
    this.input.virtual.clear();
    this.hud.log('自动驾驶已接通：按 Q 或任意飞行键接管', 'ok');
    this.hud.toast('自动驾驶', '已接通 · 按 Q 或任意飞行键接管');
  }
  disengage(why) {
    if (!this.engaged) return;
    this.engaged = false; this.input.virtual.clear(); this.speedCap = 99; this.info = '';
    this.hud.log('自动驾驶已断开' + (why ? '：' + why : ''), 'info');
    if (why) this.hud.toast('自动驾驶', '已断开 · ' + why);
  }
  toggle() { if (this.engaged) this.disengage('手动关闭'); else this.engage(); }

  // 绕飞切向速度上限：维持圆轨道要付向心加速度 ((c+v)² + |d|² − c²)/R，
  // 其中 d = 参考系自带的漂移速度（kRef·ω×p，纯切向），c = d 在行进方向上的分量。
  // 顺自转走 c > 0（要额外付钱），逆自转走 c < 0（几乎白送）。解出 v 的上限。
  orbitVmax(c, d2, R, rcsAcc) {
    const A = CONFIG.autopilot;
    return -c + Math.sqrt(Math.max(0, A.orbitK * rcsAcc * R - d2 + c * c));
  }

  // 按一次动作键（带冷却：被流程拒绝时不至于每帧刷屏）
  tap(action, every = 1) {
    const now = this.mission.realTime, at = this.tapAt[action];
    if (at !== undefined && now - at < every) return;
    this.tapAt[action] = now;
    this.input.pressed.add(action);
  }

  // 每帧调用（必须在 input.update() 之前）
  update(dt) {
    if (!this.engaged) return;
    const ms = this.mission, b = ms.body, A = CONFIG.autopilot, S = CONFIG.sampling, input = this.input, m = ms.m;
    input.virtual.clear();
    if (ms.phase === 'return' || ms.phase === 'done' || ms.phase === 'failed') { this.disengage(ms.phase === 'failed' ? '任务失败' : '任务流程已结束'); return; }
    if (b.fuel.chem <= 0) { this.disengage('化学推进剂耗尽'); return; }
    if (ms.phase !== this.lastPhase) {
      if (ms.phase === 'ascent') this.retries = 0;
      if (ms.phase === 'survey') this.surveyT = 0;
      this.lastPhase = ms.phase;
    }
    // 采样中止：硬岩 / 松散是「这个点不行」→ 交还给玩家；其余是「这次没做好」→ 自动重试
    if (ms.aborts !== this.abortsSeen) {
      this.abortsSeen = ms.aborts;
      const why = ms.lastAbort || '';
      if (why.indexOf('硬岩') >= 0 || why.indexOf('松散') >= 0) { this.disengage('该采样点不适合附着采样：' + why); return; }
      if (this.retries >= A.maxRetries) { this.disengage('连续中止 ' + this.retries + ' 次'); return; }
      this.retries++;
      this.hud.log('自动驾驶：采样中止，自动重试 ' + this.retries + ' / ' + A.maxRetries, 'warn');
    }
    const site = ms.site;
    if (ms.mode === 'anchor' && !site.attachable && ms.phase !== 'sampling' && ms.phase !== 'ascent') {
      this.disengage('当前采样点不可附着（需在两极可附着区），请按 B 换点或按 T 换模式'); return;
    }
    const qa = this.ast.quatAt(this.phys.tSim, _qa);
    _sw.copy(site.pos).applyQuaternion(qa);                 // 采样点（世界系）
    _sn.copy(site.normal).applyQuaternion(qa);              // 采样点法向（世界系）
    _rh.set(0, CONFIG.probe.headY, 0).applyQuaternion(b.quat);
    _hw.copy(b.pos).add(_rh);                               // 采样头零点（世界系）
    b.omegaWorld(_w);
    _vh.crossVectors(_w, _rh).add(b.vel);                   // 采样头速度 = 质心速度 + ω × r
    const dtSim = dt * CONFIG.time.compression;
    const rcsAcc = CONFIG.propulsion.rcsForce / b.mass;

    // ── 时间倍率上限：贴近地表时把仿真时钟放慢（姿态匹配回路与接触判定都要足够的采样率）──
    const alt = m.hit ? m.alt : m.surfDist;
    this.speedCap = (ms.phase === 'sampling' || ms.phase === 'ascent' || alt < 45 || m.siteAlt < 45) ? A.speedNear : (m.dist < 200 ? A.speedMid : 99);

    // ── 姿态匹配（M）：200 m 以内接管；坐在表面上或已由缓冲腿支撑时不碰 ──
    const landed = ms.phase === 'sampling' && ms.mode === 'anchor' && ms.sub !== 'legs' && ms.sub !== 'descend';
    const onSurface = m.hit && m.alt < 3;
    if (!landed && !onSurface && !ms.auto && m.dist < 200) this.tap('auto', 1.5);

    // ── 勘察：开多光谱相机扫描采样点，扫完关掉并进入下降阶段 ──
    if (ms.phase === 'survey') {
      this.surveyT += dt;
      if (!site.scanned && ms.payload !== 1) this.tap('p1', 1);
      else if (site.scanned && ms.payload === 1) this.tap('p1', 1);
      if (site.scanned || this.surveyT > A.surveyTimeout) this.tap('enter', 2);
    }

    // 触碰采样时「先碰到别的部件而不是采样触手」：交还给玩家（4 m 悬停下正常不会发生，属于兜底）
    if (ms.phase === 'sampling' && ms.mode === 'touch' && ms.sub === 'approach' && ms.warnedOther) {
      this.disengage('机体先碰到了表面而不是采样触手：请手动微调姿态后重试'); return;
    }

    // ── 目标点：采样点上空 h 处的采样头位置；hold = 已着陆（缓冲腿支撑）或接触窗口内，不喷气 ──
    // 触碰采样：探测器悬停在 touch.hoverAlt，采样触手自己伸下去触地（不再把机腹压到地表）
    const touchAlt = S.touch.hoverAlt;
    let h = S.hoverAlt, vCap = A.vFar, hold = false, info = '';
    if (ms.phase === 'cruise' || ms.phase === 'survey') { h = A.surveyAlt; info = '绕飞接近'; }
    else if (ms.phase === 'descent') { h = ms.cleared ? (ms.mode === 'touch' ? touchAlt : S.touchAlt) : S.hoverAlt; info = ms.cleared ? '垂直下降到 ' + h + ' m' : '飞抵 30 m 悬停点'; }
    else if (ms.phase === 'sampling') {
      if (ms.mode === 'touch') { h = touchAlt; vCap = 0.06; info = ms.sub === 'approach' ? '保持悬停 · 采样触手伸出中' : '接触窗口 · 保持悬停'; }
      else if (ms.mode === 'hover') { h = S.touchAlt; vCap = 0.08; info = '悬停保持'; }
      else if (ms.sub === 'legs') { h = S.touchAlt; vCap = 0.03; info = '展开缓冲腿'; }
      else if (ms.sub === 'descend') { h = -0.6; vCap = A.anchorRate; info = '附着下降'; }
      else { hold = true; info = ANCHOR_INFO[ms.sub] || '附着采样'; }
    } else if (ms.phase === 'ascent') { h = 45; vCap = A.climbRate; info = '复飞拉起'; }

    // 看门狗：某一步卡住太久（地形异常、流程拒绝）就交还给玩家
    const key = ms.phase + '|' + ms.mode + '|' + ms.sub;
    if (key !== this.stageKey) { this.stageKey = key; this.stageT = 0; }
    this.stageT += dt;
    if (this.stageT > A.stageTimeout && ms.phase !== 'cruise' && ms.phase !== 'survey') { this.disengage('「' + info + '」超过 ' + A.stageTimeout + ' 秒仍未完成'); return; }

    _pt.copy(_sw).addScaledVector(_sn, h);
    _e.subVectors(_pt, _hw);                                // 位置误差（采样头 → 目标）
    const dist = _e.length();
    const rP = Math.max(1e-6, b.pos.length()), rT = Math.max(1e-6, _pt.length());
    const theta = Math.acos(clamp(b.pos.dot(_pt) / (rP * rT), -1, 1));
    _cr.crossVectors(_hw, _pt);
    const perp = _cr.length() / Math.max(1e-6, dist);       // 直线航线到小行星中心的垂距
    const far = dist > 30 && (theta > A.coneDeg * DEG || perp < A.safePerp);
    if (!far || site !== this.farSite) { this.farDir = 0; this.farSite = site; }   // 退出绕飞 / 换点 → 下次重新选定转移平面
    // 参考系混合系数 k：远处用惯性系（k = 0，不付自转的向心代价），近处完全随自转（k = 1）。
    // 【为什么不能远处也用自转系】随自转参考系要求探测器以 ω×r 运动，向心加速度 ω²r：200 m 处 2.8e-3、
    // 500 m 处 7e-3 m/s²，已经超过 RCS 的 3.8e-3 —— 控制器会一直饱和、探测器被甩出去。
    const kRef = smoothstep(A.refFar, A.refNear, rP);

    // ── 期望速度（世界系，随自转参考系）──
    if (far) {
      // ── 绕飞：沿一条「转移大圆」把探测器送到采样点上空 ──
      // 大圆平面在进入绕飞段时选定一次（由探测器方向与瞄准点方向张成），整段绕飞都沿它走：
      // 行进切向 = ±(平面法向 × 探测器径向)，只取决于平面法向与当前径向，**永远不会翻转**。
      // 【为什么不能用「指向目标的切向」】探测器在瞄准点的对跖点附近时，指向目标的切向分量趋于 0、
      // 方向每帧乱跳；越过对跖点后它还会整体反向 180°，控制器就会在两点之间来回刹车、永远到不了
      // （实测夹角在 137°–179° 之间反复往返，切向速度在 +0.6 / −0.5 之间跳变）。
      const R = clamp(rP, A.safeRMin, A.safeRMax);
      _u.copy(b.pos).divideScalar(rP);
      _qai.copy(qa).invert();
      if (this.farDir === 0) {
        // 首次进入绕飞：选定大圆平面与绕行方向，此后整段不再改主意（夹角一变就换方向会来回横跳）
        _t1.copy(b.pos).applyQuaternion(_qai).normalize();                                        // 探测器方向（本体系）
        this.farTargetL.copy(site.pos).addScaledVector(site.normal, A.surveyAlt).normalize();      // 瞄准点 = 勘察悬停点，不随阶段变化
        this.e1.copy(_t1);
        _t3.crossVectors(_t1, this.farTargetL);
        if (_t3.lengthSq() < 1e-4) {                                                              // 几乎正对跖点：过两点的平面不唯一，取含自转轴的那个
          _t4.copy(this.ast.spinAxis).applyQuaternion(_qai);
          _t3.crossVectors(_t1, _t4);
        }
        this.planeN.copy(_t3).normalize();
        // 两个方向各算一遍耗时：顺自转走要付 (u0+v)²/R 的向心代价，逆自转走只付 (u0−v)²/R，几乎白送
        _nW.copy(this.planeN).applyQuaternion(qa);
        _t.crossVectors(_nW, _u).normalize();                                                     // +planeN 方向的切向
        _d.crossVectors(this.ast.spinAxis, b.pos).multiplyScalar(this.ast.omega * kRef);          // 参考系自带的漂移速度
        const d2 = _d.lengthSq(), c0 = _d.dot(_t);
        const vP = Math.max(0.02, this.orbitVmax(c0, d2, R, rcsAcc));
        const vN = Math.max(0.02, this.orbitVmax(-c0, d2, R, rcsAcc));
        const th0 = Math.acos(clamp(_t1.dot(this.farTargetL), -1, 1));
        this.farDir = (th0 / vP <= (2 * Math.PI - th0) / vN) ? 1 : -1;
      }
      // 本体坐标系下的相位（e1 = 进入绕飞时的径向，e2 = planeN × e1）→ 沿行进方向的剩余角（恒为正、单调递减）
      _t1.copy(b.pos).applyQuaternion(_qai);
      _t2.crossVectors(this.planeN, this.e1);
      const phi = Math.atan2(_t1.dot(_t2), _t1.dot(this.e1));
      const phiT = Math.atan2(this.farTargetL.dot(_t2), this.farTargetL.dot(this.e1));
      let rem = this.farDir > 0 ? mod2pi(phiT - phi) : mod2pi(phi - phiT);
      if (rem > 2 * Math.PI - 0.6) rem = 0;                                                      // 已经越过瞄准点（剩余角回绕）：不再绕，等平面保持把探测器拉回来
      const arc = rem * R;
      // 行进切向 = ±(平面法向 × 探测器径向)：平面法向固定、径向连续变化，所以这个方向连续且永不翻转
      _nW.copy(this.planeN).applyQuaternion(qa);
      _t.crossVectors(_nW, _u);
      if (_t.lengthSq() < 1e-12) _t.copy(this.e1).applyQuaternion(qa);
      _t.normalize();
      if (this.farDir < 0) _t.negate();
      // 切向速度上限：向心预算（orbitVmax）+ 刹车曲线（剩下的弧长要来得及刹住，交给直线进场时速度已经压下来了）
      _d.crossVectors(this.ast.spinAxis, b.pos).multiplyScalar(this.ast.omega * kRef);
      const vMax = Math.max(0.02, this.orbitVmax(_d.dot(_t), _d.lengthSq(), R, rcsAcc));
      const vTan = Math.min(A.vFar, vMax, Math.sqrt(2 * A.brakeK * 0.5 * rcsAcc * arc)) * smoothstep(A.safeRMin - 8, A.safeRMin, rP);
      let vRadMax = 0.2;
      // 巡航段：400 m 以上可以快，200 m 以下逐步压到 0.08 m/s —— 巡航结束（距表面 ≤ 150 m）时「接近速度 ≤ 0.1」才算完成
      if (ms.phase === 'cruise') vRadMax = m.surfDist > 420 ? 0.6 : m.surfDist > 200 ? 0.4 : 0.08 + 0.32 * smoothstep(160, 200, m.surfDist);
      const vRad = clamp((R - rP) * 0.25, -vRadMax, vRadMax);
      _vd.copy(_t).multiplyScalar(vTan).addScaledVector(_u, vRad);
      // 平面保持：把探测器拉回转移大圆所在的平面（偏离平面的余弦 × 半径 = 偏离距离，增益 0.1 1/s）
      const off = b.pos.dot(_nW) / rP;
      _x.copy(_nW).addScaledVector(_u, -off);
      const xl = _x.length();
      if (xl > 1e-6) _vd.addScaledVector(_x, clamp(-off * rP * 0.1, -0.15, 0.15) / xl);
      this.dbgRem = rem; this.dbgOff = off;
      info = '绕飞接近';
    } else {
      // 直线进场：比例项 + 刹车曲线 + 阶段上限，三者取最小
      const v = Math.min(vCap, A.kp * dist, Math.sqrt(2 * A.brakeK * rcsAcc * dist));
      if (dist > 1e-6) _vd.copy(_e).multiplyScalar(v / dist); else _vd.set(0, 0, 0);
      // 近处按「法向 / 水平」分别限幅：进带后法向 ≤ 0.1 m/s（下降率上限），水平 ≤ 0.15 m/s
      if (m.siteAlt < 60) {
        const vn = _vd.dot(_sn);
        _x.copy(_vd).addScaledVector(_sn, -vn);
        const hl = _x.length();
        const inBand = m.siteAlt < 45;
        const capV = ms.phase === 'ascent' ? A.climbRate : Math.min(inBand ? A.vBand : A.vVert, vCap);
        const capH = Math.min(inBand ? A.vHoriz : A.vVert, vCap);
        if (hl > 1e-9) _x.multiplyScalar(Math.min(hl, capH) / hl); else _x.set(0, 0, 0);
        _vd.copy(_x).addScaledVector(_sn, clamp(vn, -capV, capV));
      }
    }

    // ── 速度误差 → 虚拟按键 ──
    _vr.copy(_vh).sub(_x.crossVectors(this.ast.spinAxis, _hw).multiplyScalar(this.ast.omega * kRef));
    this.dbg = { vd: _vd.toArray(), vr: _vr.toArray(), tan: _t.toArray(), kRef, far, dist, theta, rP, hold, info, rem: far ? this.dbgRem : 0, off: far ? this.dbgOff : 0 };   // 调试用：制导内部量
    if (!hold) {
      _qai.copy(b.quat).invert();
      _vd.sub(_vr).applyQuaternion(_qai);                   // 机体坐标系下的速度误差
      const hi = Math.max(A.band, 1.3 * rcsAcc * dtSim);    // 一帧推力能给的 Δv 的 1.3 倍
      const v = input.virtual;
      if (_vd.x > hi) v.add('KeyA'); else if (_vd.x < -hi) v.add('KeyD');       // A → 机体 +X，D → −X
      if (_vd.y > hi) v.add('KeyR'); else if (_vd.y < -hi) v.add('KeyF');       // R → 机体 +Y，F → −Y
      if (_vd.z > hi) v.add('KeyW'); else if (_vd.z < -hi) v.add('KeyS');       // W → 机体 +Z，S → −Z
    }

    // ── 流程按键（E / Enter）──
    if (ms.phase === 'descent') {
      // 到达采样高度就按 E。附着采样是一个动作包办「展开缓冲腿 + 进入六步流程」，
      // 所以这里只判高度与下降许可，不再套 atTouch 的水平偏差门限（那会让 E 迟迟不按，玩家以为要手动放腿）。
      const atAlt = m.hit && Math.abs(m.alt - ms.hoverAltFor()) <= S.touchAltTol;
      if (ms.cleared && atAlt) this.tap('exec', 1);
    }
    else if (ms.phase === 'sampling' && ms.mode === 'anchor') {
      if (ms.sub === 'press') { if (!ms.pressOn) this.tap('exec', 1); else if (ms.pressT >= A.pressWait) this.tap('exec', 1); }
      else if (ms.sub === 'release' && ms.pressOn) this.tap('exec', 0.2);
    } else if (ms.phase === 'ascent') {
      if (ms.checklist.length && ms.checklist[0].state === 'ok') this.tap('exec', 1);
    }
    this.info = info;
  }
}
