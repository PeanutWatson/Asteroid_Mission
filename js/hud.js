// HUD 与仪表：航天任务控制台风格（等宽字体、青色描边、半透明深色底），全部为 DOM + 少量 2D 画布。
// 文本类读数 12 Hz 刷新（只在字符串变化时写 DOM），姿态球每帧重绘。
import { CONFIG } from './config.js';
import { clamp, lerp, fmt, fmtSigned, fmtTime, DEG } from './util.js';
import { MODE_NAMES, PHASE_NAMES } from './mission.js';

const KEYS = [
  ['W / S', '前进 / 后退（平移推力）'], ['A / D', '左移 / 右移（平移推力）'],
  ['R / F', '上升 / 下降（平移推力）'], ['I / K', '抬头 / 低头（姿态力矩）'],
  ['J / L', '左偏航 / 右偏航（姿态力矩）'], ['U / O', '左滚 / 右滚（姿态力矩）'],
  ['Shift（按住）', '化学主发动机'], ['Z / X', '主发动机油门 增 / 减'],
  ['G', '离子电推进 开 / 关'], ['M', '姿态匹配（跟随自转）开 / 关'],
  ['E', '执行 / 确认（采样各步骤）'], ['T', '切换采样模式（触碰 / 悬停 / 附着）'],
  ['B', '切换采样点'], ['鼠标左键', '点击小行星表面设为采样点'],
  ['V', '切换视角（第三人称 / 第一人称 / 导航相机）'], ['C', '视角复位'],
  ['1 / 2 / 3', '多光谱相机 / 探测雷达 / 热辐射谱仪'], ['N', '工作灯 开 / 关'],
  ['Enter', '进入下降阶段'], ['P / Esc', '暂停'],
  ['Q', '自动驾驶 接通 / 断开（按住任意飞行键即接管）'], ['[ / ]', '时间加速 8× / 16× / 32×'],
  ['H', '控制说明'], ['鼠标右键拖动', '环绕观察探测器'],
  ['滚轮', '缩放'], ['方向键', '与 I K J L 等效（姿态）'],
];
const IDS = ['phase', 'phaseStep', 'modeChip', 'worldFirst', 'met', 'fAlt', 'fVz', 'fVe', 'fVn', 'fV', 'fW', 'fTilt', 'fDist', 'fCent', 'fTemp',
  'siteId', 'sName', 'sOff', 'sStr', 'sSlope', 'sRho', 'sAtt', 'sMass', 'bChem', 'tChem', 'bIon', 'tIon', 'bThr', 'tThr', 'sIon', 'sAuto', 'sLight', 'rcs',
  'p1', 'p2', 'p3', 'plLabel', 'plScan', 'plCap', 'plCanvas', 'ball', 'warnings', 'clTitle', 'clProg', 'clItems', 'clPrompt', 'logItems', 'fps',
  'siteLabel', 'toast', 'instName', 'instInfo', 'instScale', 'instL0', 'instL1', 'instBar', 'navTc', 'navFt', 'noise', 'start', 'help', 'pause', 'end', 'endBody', 'fade', 'boot',
  'btnSilence', 'btnQuality', 'speedChip', 'apChip', 'btnSpeed', 'btnAuto'];

export class Hud {
  constructor() {
    this.el = {};
    for (const id of IDS) this.el[id] = document.getElementById(id);
    this.root = document.getElementById('hud');
    this.tc = new Map(); this.cc = new Map();
    this.logs = []; this.acc = 1; this.tick = 0; this.view = 'third';
    this.clSig = ''; this.warnSig = ''; this.toastT = 0; this.lastPhase = '';
    this.ballCtx = this.el.ball.getContext('2d');
    this.plCtx = this.el.plCanvas.getContext('2d');
    this.rcsEls = Array.from(this.el.rcs.children);
    const html = KEYS.map((k) => '<div><b>' + k[0] + '</b><span>' + k[1] + '</span></div>').join('');
    document.getElementById('keyTable').innerHTML = html;
    document.getElementById('keyTable2').innerHTML = html;
    this.makeNoise();
  }

  // 镜头噪点：程序生成一张小噪声图，用 CSS 抖动（零外部素材）
  makeNoise() {
    const c = document.createElement('canvas'); c.width = c.height = 160;
    const x = c.getContext('2d'), img = x.createImageData(160, 160), d = img.data;
    for (let i = 0; i < d.length; i += 4) { const v = Math.random() * 255; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
    x.putImageData(img, 0, 0);
    this.el.noise.style.backgroundImage = 'url(' + c.toDataURL() + ')';
  }

  set(id, text, cls) {
    const e = this.el[id];
    if (this.tc.get(id) !== text) { this.tc.set(id, text); e.textContent = text; }
    if (cls !== undefined && this.cc.get(id) !== cls) { this.cc.set(id, cls); e.className = cls; }
  }
  setView(view, payload) {
    this.view = view;
    // 保留 cine（结局演出时隐藏除字幕外的全部 HUD）—— 直接重写 className 会把它冲掉
    this.root.className = 'view-' + view + (payload ? ' payload' : '') + (this.root.classList.contains('cine') ? ' cine' : '');
  }

  // 事件日志（保留最近 7 条）
  log(text, kind = 'info') {
    this.logs.push({ text, kind });
    if (this.logs.length > 7) this.logs.shift();
    this.el.logItems.innerHTML = this.logs.map((l) => '<div class="k-' + l.kind + '">' + l.text + '</div>').join('');
  }
  toast(title, text) {
    this.el.toast.innerHTML = '<small>' + title + '</small>' + text;
    this.el.toast.classList.add('show'); this.toastT = 3.5;
  }
  // 采样点标签：跟随 3D 标记的屏幕投影
  setSiteLabel(x, y, visible, text) {
    const e = this.el.siteLabel;
    if (!visible) { if (!e.classList.contains('hidden')) e.classList.add('hidden'); return; }
    if (e.classList.contains('hidden')) e.classList.remove('hidden');
    e.style.left = x.toFixed(1) + 'px'; e.style.top = y.toFixed(1) + 'px';
    if (this.tc.get('siteLabel') !== text) { this.tc.set('siteLabel', text); e.textContent = text; }
  }
  show(name, on) { this.el[name].classList.toggle('hidden', !on); }
  fade(v) { this.el.fade.style.opacity = v; }
  booted() { window.__twBooted = true; this.el.boot.classList.remove('show'); }

  // 结局：任务报告 / 失败原因
  showEnd(ms) {
    const e = this.el.endBody;
    if (ms.phase === 'failed') {
      e.innerHTML = '<h1>任务失败</h1><p class="lead">' + ms.failReason + '</p>' +
        '<p class="tip">真实任务里，采样窗口一旦错过就要等下一个窗口期。重新开始后可以先用「快速开始」在 60 米处练一遍下降与采样。</p>';
    } else {
      const r = ms.report;
      e.innerHTML = '<div class="rating">' + r.rating + '<small>评级 ' + Math.round(r.score) + ' 分</small></div>' +
        '<h1>任务完成</h1><p class="lead">样品已封装进返回舱，再入地球大气，预计 2027 年底着陆。</p>' +
        '<table class="rep">' +
        '<tr><td>采样方式</td><td>' + r.modeName + (r.mode === 'anchor' ? '（世界首次）' : '') + '</td></tr>' +
        '<tr><td>采样质量</td><td>' + fmt(r.mass, 0) + ' g（目标 ≥ ' + r.goal + ' g）</td></tr>' +
        '<tr><td>任务耗时</td><td>仿真 ' + fmtTime(r.time) + '（真实 ' + fmtTime(r.realTime) + '）</td></tr>' +
        '<tr><td>推进剂消耗</td><td>化学 ' + fmt(r.chemUsed, 2) + ' kg · 离子 ' + fmt(r.ionUsed, 3) + ' kg</td></tr>' +
        '<tr><td>采样点</td><td>' + r.site + '（承载强度 ' + Math.round(r.strengthKPa) + ' kPa）</td></tr>' +
        '<tr><td>中止重试</td><td>' + r.aborts + ' 次</td></tr>' +
        (r.catapulted ? '<tr><td>弹射离场</td><td>推力未归零即释放（评级已扣分）</td></tr>' : '') +
        '</table><p class="tip">主探测器将借地球引力飞往主带彗星 311P。' +
        (r.mass >= r.goal ? '样品量达到 100 克目标。' : '只有附着采样能拿满 100 克 —— 风险与收益的取舍。') + '</p>';
    }
    this.show('end', true);
  }

  bar(id, v, cls = '') {
    const k = id + '#w', w = (clamp(v, 0, 1) * 100).toFixed(1) + '%';
    if (this.tc.get(k) !== w) { this.tc.set(k, w); this.el[id].style.width = w; }
    if (this.cc.get(id) !== cls) { this.cc.set(id, cls); this.el[id].className = cls; }
  }

  // 每帧刷新。info: { fps, fov, viewH }
  update(ms, dt, info) {
    const m = ms.m, b = ms.body, P = CONFIG.propulsion, S = ms.site, SM = CONFIG.sampling, e = this.el;
    this.drawBall(m.nBody);
    if (this.toastT > 0) { this.toastT -= dt; if (this.toastT <= 0) e.toast.classList.remove('show'); }
    if ((this.acc += dt) < 0.08) return;
    this.acc = 0; this.tick++;
    const near = ms.phase === 'descent' || ms.phase === 'sampling';

    // 顶栏
    this.set('phase', PHASE_NAMES[ms.phase] || '');
    this.set('phaseStep', '检查单 ' + ms.checklist.filter((i) => i.state === 'ok').length + ' / ' + ms.checklist.length);
    this.set('modeChip', MODE_NAMES[ms.mode]);
    e.worldFirst.classList.toggle('hidden', ms.mode !== 'anchor');
    this.set('met', fmtTime(ms.t0));
    this.set('fps', info.fps ? 'FPS ' + Math.round(info.fps) : '');

    // 飞行数据
    this.set('fAlt', m.hit ? fmt(m.alt, 2) + ' m' : '—— m', m.hit ? 'v' : 'v warn');
    this.set('fVz', fmtSigned(m.vz, 3) + ' m/s');
    this.set('fVe', fmtSigned(m.ve, 3) + ' m/s');
    this.set('fVn', fmtSigned(m.vn, 3) + ' m/s');
    this.set('fV', fmt(m.relSpeed, 3) + ' m/s');
    this.set('fW', fmt(m.omegaErr, 2) + ' %', 'v' + (m.omegaErr <= SM.omegaErrPct ? ' ok' : near ? ' bad' : ' warn'));
    this.set('fTilt', fmt(m.tilt, 1) + '°', 'v' + (m.tilt <= SM.tiltTolDeg ? '' : near ? ' bad' : ' warn'));
    this.set('fDist', fmt(m.dist, 1) + ' m');
    this.set('fCent', fmt(ms.ast.omega * ms.ast.omega * m.rho * m.rSurf * m.rSurf / ms.ast.mu, 1) + ' 倍');
    this.set('fTemp', Math.round(m.temp) + ' K');

    // 采样点
    this.set('siteId', S.id);
    this.set('sName', S.name);
    this.set('sOff', fmt(m.lateral, 2) + ' m / ' + fmtSigned(m.siteAlt, 2) + ' m');
    this.set('sStr', S.scanned ? Math.round(S.strengthKPa) + ' kPa · ' + S.clsText() : '未扫描', 'v' + (!S.scanned ? ' warn' : S.cls === 'good' ? ' ok' : ' bad'));
    this.set('sSlope', (S.scanned ? fmt(S.slopeDeg, 1) + '°' : '—') + ' / ' + (m.siteLit ? '受光' : '阴影'));
    this.set('sRho', fmt(S.rho, 2) + ' m');
    this.set('sAtt', S.attachable ? '是（两极）' : '否（赤道附近）', 'v' + (S.attachable ? ' ok' : ''));
    this.set('sMass', fmt(ms.sampleMass, 0) + ' g / ' + SM.goalMass + ' g');

    // 推进
    const low = P.propellant.chemical * P.lowWarn;
    this.bar('bChem', b.fuel.chem / P.propellant.chemical, b.fuel.chem < low ? 'low' : '');
    this.bar('bIon', b.fuel.ion / P.propellant.ion, b.fuel.ion < P.propellant.ion * P.lowWarn ? 'low' : '');
    this.bar('bThr', ms.throttle, ms.cmd.main > 0 ? 'on' : '');
    this.set('tChem', fmt(b.fuel.chem, 2) + ' kg'); this.set('tIon', fmt(b.fuel.ion, 2) + ' kg'); this.set('tThr', Math.round(ms.throttle * 100) + ' %');
    this.set('sIon', ms.ionOn ? '开' : '关', 'v' + (ms.ionOn ? ' ok' : ''));
    this.set('sAuto', ms.auto ? '开' : '关', 'v' + (ms.auto ? ' ok' : ''));
    this.set('sLight', ms.lights ? '开' : '关');
    const c = ms.cmd, rc = [c.tx, c.ty, c.tz, c.rx, c.ry, c.rz];
    for (let i = 0; i < 6; i++) this.rcsEls[i].classList.toggle('on', Math.abs(rc[i]) > 0.05);

    // 载荷
    for (let i = 1; i <= 3; i++) this.set('p' + i, ['1 多光谱', '2 雷达', '3 热谱'][i - 1], ms.payload === i ? 'on' : '');
    this.set('plScan', !ms.payload ? '按 1 / 2 / 3 打开载荷' : S.scanned ? '已完成' : ms.scanInFov ? '扫描中 ' + Math.round(clamp(ms.scanT / CONFIG.payload.scanTime, 0, 1) * 100) + ' %' : m.siteDist > CONFIG.payload.scanRange ? '超出扫描距离' : '采样点不在视场内');
    if (this.tick % 2 === 0 || this.lastPl !== ms.payload || this.lastSite !== S) {
      this.lastPl = ms.payload; this.lastSite = S;
      if (ms.payload === 2) this.drawRadar(ms.radar || (ms.radar = ms.radarProfile()), this.tick);
      else if (ms.payload === 3) this.drawSpectrum(ms.spectrumData());
      else if (ms.payload === 1) this.drawReflectance(S);
      else this.drawIdle();
    }
    this.set('plCap', ['', '反射光谱 0.4–2.5 μm · 1 μm 吸收带', '雷达剖面 8 m 宽 × 5 m 深 · 亮线 = 地表 / 基岩', '热发射谱 2–20 μm · 2.7 μm 含水矿物吸收带'][ms.payload]);
    if (ms.payload) {
      const pl = ms.payload;
      this.set('instName', ['', '多光谱相机 · 伪彩色', '探测雷达 · 剖面', '热辐射谱仪'][pl]);
      this.set('instInfo', ['', '0.45–2.5 μm · 8 通道', 'L 波段 · 5 m 深度', '8–14 μm 亮温'][pl]);
      this.set('instL0', ['', '松散', '剖面见右侧载荷面板', '150 K'][pl]);
      this.set('instL1', ['', '硬岩', '', '340 K'][pl]);
      const grad = ['', 'linear-gradient(90deg,#1a40f2,#1ad9bf,#f2e626,#f2261a)', 'none', 'linear-gradient(90deg,#08033a,#9e0f6b,#f56b14,#fff273)'][pl];
      if (this.cc.get('instBar') !== grad) { this.cc.set('instBar', grad); e.instBar.style.background = grad; }
      // 比例尺：按目标距离与当前视场角换算屏幕像素
      const pxPerM = (info.viewH / 2) / Math.tan(info.fov * DEG / 2) / Math.max(1, m.siteDist);
      let L = 100;
      for (const v of [0.5, 1, 2, 5, 10, 20, 50, 100]) { L = v; if (v * pxPerM > 70) break; }
      const w = Math.round(clamp(L * pxPerM, 20, 400)) + 'px';
      if (this.tc.get('instScale#w') !== w) { this.tc.set('instScale#w', w); e.instScale.style.width = w; }
      this.set('instScale', L + ' m');
    }
    if (this.view === 'nav') {
      const t = 11 * 3600 + 59 * 60 + ms.realTime, p2 = (v) => String(v).padStart(2, '0');
      this.set('navTc', 'NAV-CAM 2026-12-05 ' + p2(Math.floor(t / 3600) % 24) + ':' + p2(Math.floor(t / 60) % 60) + ':' + p2(Math.floor(t % 60)) + '.' + Math.floor((t % 1) * 10));
      this.set('navFt', 'ALT ' + (m.hit ? fmt(m.alt, 2) + ' m' : '—— m') + ' · 帧 ' + String(Math.floor(ms.realTime * 12)).padStart(5, '0'));
    }

    // 告警
    const ws = ms.warnings, wsig = ws.join('|');
    if (wsig !== this.warnSig) {
      this.warnSig = wsig;
      e.warnings.innerHTML = ws.map((w) => '<div class="warnchip' + (/过大|超差|超限|耗尽|无回波|未获|飞离/.test(w) ? ' bad' : '') + '">' + w + '</div>').join('');
    }
    // 检查单
    const sig = ms.phase + '|' + ms.checklist.map((i) => i.state[0]).join('');
    if (sig !== this.clSig) {
      this.clSig = sig;
      let first = true;
      e.clItems.innerHTML = ms.checklist.map((i) => {
        const act = i.state === 'todo' && first;
        if (act) first = false;
        const bx = i.state === 'ok' ? '☑' : i.state === 'fail' ? '☒' : act ? '▶' : '☐';
        return '<div class="st-' + i.state + (act ? ' active' : '') + '"><span class="bx">' + bx + '</span><span>' + i.text + '</span></div>';
      }).join('');
    }
    this.set('clTitle', (PHASE_NAMES[ms.phase] || '') + '检查单');
    this.set('clPrompt', ms.hint || '');
  }

  // 姿态指示球：从机体 +Y（采样轴）上方俯视的球；亮点 = 表面法向在机体坐标系里的方向，纬线 = 等倾角圈（90° 即当地地平）
  drawBall(n) {
    const c = this.ballCtx, W = 192, R = 84, cx = W / 2, cy = W / 2;
    c.clearRect(0, 0, W, W);
    const g = c.createRadialGradient(cx - 24, cy - 28, 8, cx, cy, R);
    g.addColorStop(0, '#0f4054'); g.addColorStop(1, '#03121a');
    c.fillStyle = g; c.beginPath(); c.arc(cx, cy, R, 0, 6.2832); c.fill();
    c.strokeStyle = 'rgba(79,227,255,0.75)'; c.lineWidth = 1.5; c.stroke();
    // 屏幕映射：右 = 机体 −X，上 = 机体 +Z，近半球 = +Y
    const X = (v) => cx - v.x * R, Y = (v) => cy - v.z * R;
    let ux, uy, uz;
    if (Math.abs(n.z) < 0.9) { const l = Math.hypot(n.x, n.y); ux = n.y / l; uy = -n.x / l; uz = 0; } else { const l = Math.hypot(n.y, n.z); ux = 0; uy = n.z / l; uz = -n.y / l; }
    const vx = n.y * uz - n.z * uy, vy = n.z * ux - n.x * uz, vz = n.x * uy - n.y * ux;
    for (const a of [15, 30, 45, 60, 75, 90]) {
      const sa = Math.sin(a * DEG), ca = Math.cos(a * DEG);
      c.beginPath(); let pen = false;
      for (let i = 0; i <= 72; i++) {
        const ph = (i / 72) * 6.2832, cp = Math.cos(ph) * sa, sp = Math.sin(ph) * sa;
        const x = n.x * ca + ux * cp + vx * sp, y = n.y * ca + uy * cp + vy * sp, z = n.z * ca + uz * cp + vz * sp;
        if (y >= -0.02) { if (pen) c.lineTo(cx - x * R, cy - z * R); else { c.moveTo(cx - x * R, cy - z * R); pen = true; } } else pen = false;
      }
      c.strokeStyle = a === 90 ? 'rgba(255,255,255,0.9)' : 'rgba(79,227,255,0.38)'; c.lineWidth = a === 90 ? 2 : 1; c.stroke();
    }
    const nx = X(n), ny = Y(n);
    c.strokeStyle = 'rgba(77,255,181,0.95)'; c.lineWidth = 1.5; c.beginPath(); c.arc(nx, ny, R * Math.sin(CONFIG.sampling.tiltTolDeg * DEG), 0, 6.2832); c.stroke();
    c.fillStyle = n.y >= 0 ? '#ffffff' : 'rgba(255,255,255,0.25)'; c.beginPath(); c.arc(nx, ny, 3.6, 0, 6.2832); c.fill();
    c.strokeStyle = 'rgba(255,178,36,0.95)'; c.lineWidth = 1.5; c.beginPath(); c.moveTo(cx - 11, cy); c.lineTo(cx + 11, cy); c.moveTo(cx, cy - 11); c.lineTo(cx, cy + 11); c.stroke();
  }

  // 载荷 2：雷达剖面图（风化层散斑 / 基岩层理 / 砾石 / 地表亮线）
  drawRadar(p, tick) {
    const c = this.plCtx, W = 280, H = 140, sx = W / p.len, sy = (H - 10) / p.depth, y0 = 34;
    const img = c.createImageData(W, H), d = img.data;
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const k = Math.min(p.n - 1, Math.floor(i / sx)), s = p.surf[k], o = (j * W + i) * 4;
      if (isNaN(s)) { d[o] = 2; d[o + 1] = 8; d[o + 2] = 14; d[o + 3] = 255; continue; }
      const depth = (j - y0) / sy + s;                         // 地表以下深度（m），负 = 空中
      const nz = Math.sin(i * 12.9898 + j * 78.233) * 43758.5453, n = nz - Math.floor(nz);
      let r, g, b;
      if (depth < 0) { r = 4; g = 12; b = 20; }
      else if (depth < p.rego[k]) { const v = 34 + 52 * n * (1 - 0.5 * depth / p.rego[k]); r = v * 1.15; g = v * 0.85; b = v * 0.4; }
      else { const v = 96 + 58 * (0.5 + 0.5 * Math.sin(depth * 9 + k * 0.15)) + 30 * n; r = v; g = v * 0.8; b = v * 0.45; }
      d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255;
    }
    c.putImageData(img, 0, 0);
    c.fillStyle = 'rgba(255,240,190,0.92)';
    for (const rk of p.rocks) { c.beginPath(); c.ellipse(W / 2 + rk.x * sx, y0 + rk.d * sy, Math.max(1.5, rk.r * sx), Math.max(1.5, rk.r * sy), 0, 0, 6.2832); c.fill(); }
    c.strokeStyle = '#ffffff'; c.lineWidth = 1.5; c.beginPath(); let pen = false;
    for (let k = 0; k < p.n; k++) {
      if (isNaN(p.surf[k])) { pen = false; continue; }
      const x = k * sx + sx / 2, y = y0 - p.surf[k] * sy;
      if (pen) c.lineTo(x, y); else { c.moveTo(x, y); pen = true; }
    }
    c.stroke();
    c.fillStyle = 'rgba(79,227,255,0.6)'; c.fillRect(((tick % 24) / 24) * W, 0, 1.5, H);
    c.fillStyle = 'rgba(185,244,255,0.85)'; c.font = '10px Consolas, monospace';
    c.fillText('0', 3, y0 + 10); c.fillText('5 m', 3, H - 4); c.fillText('-4 m', W - 30, y0 + 10);
  }
  // 载荷 3：热发射谱
  drawSpectrum(s) {
    const c = this.plCtx, W = 280, H = 140, x0 = 26, x1 = W - 8, yT = 12, yB = H - 20;
    const X = (w) => x0 + (x1 - x0) * (w - 2) / 18, Y = (v) => yB - (yB - yT) * clamp((v - 0.5) / 0.55, 0, 1);
    c.fillStyle = '#020a10'; c.fillRect(0, 0, W, H);
    c.strokeStyle = 'rgba(79,227,255,0.22)'; c.lineWidth = 1;
    for (let i = 0; i <= 4; i++) { const y = yT + (yB - yT) * i / 4; c.beginPath(); c.moveTo(x0, y); c.lineTo(x1, y); c.stroke(); }
    c.strokeStyle = '#ffb224'; c.lineWidth = 2; c.beginPath();
    for (let i = 0; i < s.n; i++) { const w = 2 + 18 * i / (s.n - 1); if (i) c.lineTo(X(w), Y(s.e[i])); else c.moveTo(X(w), Y(s.e[i])); }
    c.stroke();
    c.fillStyle = 'rgba(185,244,255,0.85)'; c.font = '10px Consolas, monospace';
    c.fillText('2.7 μm 含水矿物', X(2.7) + 4, yB - 6); c.fillText('9.2 μm', X(9.2) - 10, yT + 10);
    c.fillText('2', x0 - 4, H - 6); c.fillText('20 μm', x1 - 28, H - 6); c.fillText('ε', 8, yT + 8);
    c.fillStyle = '#ffffff'; c.fillText(Math.round(s.temp) + ' K', W - 44, yT + 10);
  }
  // 载荷 1：采样点的反射光谱（1 μm 吸收带越深 = 硅酸盐颗粒越粗、越硬）+ 伪彩色图例
  drawReflectance(S) {
    const c = this.plCtx, W = 280, H = 140, x0 = 26, x1 = W - 8, yT = 12, yB = H - 34, N = 80, band = lerp(0.036, 0.012, S.strength);
    const X = (w) => x0 + (x1 - x0) * (w - 0.4) / 2.1, Y = (v) => yB - (yB - yT) * clamp(v / 0.17, 0, 1);
    c.fillStyle = '#020a10'; c.fillRect(0, 0, W, H);
    c.strokeStyle = 'rgba(79,227,255,0.22)'; c.lineWidth = 1;
    for (let i = 0; i <= 3; i++) { const y = yT + (yB - yT) * i / 3; c.beginPath(); c.moveTo(x0, y); c.lineTo(x1, y); c.stroke(); }
    c.strokeStyle = '#4fe3ff'; c.lineWidth = 2; c.beginPath();
    for (let i = 0; i <= N; i++) {
      const w = 0.4 + 2.1 * i / N, v = 0.05 + 0.09 * i / N - band * Math.exp(-(((w - 1.0) / 0.22) ** 2));
      if (i) c.lineTo(X(w), Y(v)); else c.moveTo(X(w), Y(v));
    }
    c.stroke();
    const stops = [[0.10, 0.25, 0.95], [0.10, 0.85, 0.75], [0.95, 0.90, 0.15], [0.95, 0.15, 0.10]];
    for (let i = 0; i < 40; i++) {
      const t = i / 39 * 3, k = Math.min(2, Math.floor(t)), f = t - k;
      c.fillStyle = 'rgb(' + stops[k].map((v, q) => Math.round(255 * lerp(v, stops[k + 1][q], f))).join(',') + ')';
      c.fillRect(x0 + (x1 - x0) * i / 40, H - 22, (x1 - x0) / 40 + 1, 8);
    }
    c.fillStyle = 'rgba(185,244,255,0.85)'; c.font = '10px Consolas, monospace';
    c.fillText('1 μm 吸收带', X(1.0) - 24, yT + 10); c.fillText('0.4', x0 - 6, H - 25); c.fillText('2.5 μm', x1 - 30, H - 25);
    c.fillText('松散', x0, H - 3); c.fillText('硬岩', x1 - 20, H - 3);
  }
  drawIdle() {
    const c = this.plCtx, W = 280, H = 140;
    c.fillStyle = '#020a10'; c.fillRect(0, 0, W, H);
    c.strokeStyle = 'rgba(79,227,255,0.14)'; c.lineWidth = 1;
    for (let i = 1; i < 8; i++) { c.beginPath(); c.moveTo(i * 35, 0); c.lineTo(i * 35, H); c.stroke(); }
    for (let j = 1; j < 4; j++) { c.beginPath(); c.moveTo(0, j * 35); c.lineTo(W, j * 35); c.stroke(); }
    c.fillStyle = 'rgba(185,244,255,0.6)'; c.font = '12px Consolas, monospace'; c.textAlign = 'center';
    c.fillText('载荷待机', W / 2, H / 2 + 4); c.textAlign = 'start';
  }
}
