// 全部音效用 WebAudio 合成（零音频文件），对应开发文档 §7。
// 真空里没有声音传播 —— 舱内听到的是「结构传导」式的沉闷音效：主总线上挂一个低通。
// 推进器喷流是另一路：气体喷射的嘶声要亮，走独立的喷流总线（绕开低通），但同样受「静音」控制。
// 背景音乐用独立 <audio> 元素循环播放（assets/bgm.mp3），随「静音」一起静音。
import { CONFIG } from './config.js';
import { clamp } from './util.js';

// 两个音量记忆键：存百分数整数（0–100），方便在 devtools 里直接看懂
const VOL_KEY = { bgm: 'tianwen.bgmVolume', sfx: 'tianwen.sfxVolume' };

export class AudioEngine {
  constructor() {
    this.ctx = null; this.ready = false; this.unlocked = false;
    this.trueSilence = CONFIG.audio.trueSilence;
    this.turb = 0;
    this.bgm = null; this.bgmFailed = false;
    this.bgmVolume = this.loadVol(VOL_KEY.bgm, CONFIG.audio.bgm && CONFIG.audio.bgm.volume);
    this.sfxVolume = this.loadVol(VOL_KEY.sfx, CONFIG.audio.master);
    this.startBgm();
  }

  // 背景音乐：页面一打开就预加载，第一次用户手势（按键 / 点击）后开始循环播放
  startBgm() {
    const B = CONFIG.audio.bgm;
    if (!B || !B.src) return;
    try {
      const a = this.bgm = new Audio(B.src);
      a.loop = true; a.preload = 'auto'; a.volume = this.bgmVolume; a.muted = this.trueSilence;
      a.addEventListener('error', () => { this.bgmFailed = true; });
    } catch (e) { this.bgm = null; }
  }

  // 背景音乐 / 音效音量（0–1）：默认值写在 config，玩家调过就记在 localStorage —— 录屏前调好一次，下次打开还是这个音量
  loadVol(key, def) {
    try {
      const v = parseFloat(localStorage.getItem(key));   // 存的是百分数（0–100）
      if (Number.isFinite(v)) return clamp(v / 100, 0, 1);
    } catch (e) { /* 隐私模式 / 禁用存储时会抛异常，退回默认值 */ }
    return clamp(def || 0, 0, 1);
  }
  saveVol(key, v) { try { localStorage.setItem(key, String(Math.round(v * 100))); } catch (e) { /* 忽略 */ } }
  // save = true 才写回 localStorage：拖动滑块时每帧都写没必要，松手 / 按快捷键时写一次就够
  setBgmVolume(v, save) {
    this.bgmVolume = clamp(v, 0, 1);
    if (this.bgm) this.bgm.volume = this.bgmVolume;
    if (save) this.saveVol(VOL_KEY.bgm, this.bgmVolume);
    return this.bgmVolume;
  }
  // 音效音量：推进器 / 喷气 / 蜂鸣 / 钻压共用这一档。主总线与喷流总线同步改（喷流绕开了低通，但增益要跟手）
  setSfxVolume(v, save) {
    this.sfxVolume = clamp(v, 0, 1);
    if (this.ready) {
      const t = this.ctx.currentTime, g = this.trueSilence ? 0 : this.sfxVolume;
      this.master.gain.setTargetAtTime(g, t, 0.03);
      this.jetBus.gain.setTargetAtTime(g, t, 0.03);
    }
    if (save) this.saveVol(VOL_KEY.sfx, this.sfxVolume);
    return this.sfxVolume;
  }
  playBgm() {
    const a = this.bgm;
    if (!a || this.bgmFailed || !a.paused) return;
    const p = a.play();
    if (p && p.catch) p.catch(() => {});            // 被自动播放策略拦下就静默失败，下一次手势再试
  }

  // 浏览器要求在用户手势里创建 / 恢复 AudioContext：第一次按键 / 点击时调用 unlock()
  unlock() { this.unlocked = true; this.resume(); this.playBgm(); }
  resume() {
    if (!this.unlocked) return;
    if (!this.ctx) this.init();
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
  }

  // ctx 可传入（自动化测试用 OfflineAudioContext 离线渲染喷流声）；默认新建实时上下文
  init(ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!ctx && !AC) return;
    ctx = this.ctx = ctx || new AC();
    this.master = ctx.createGain();
    this.master.gain.value = this.trueSilence ? 0 : this.sfxVolume;
    this.muffle = ctx.createBiquadFilter(); this.muffle.type = 'lowpass'; this.muffle.frequency.value = 2400; this.muffle.Q.value = 0.4;
    this.comp = ctx.createDynamicsCompressor(); this.comp.threshold.value = -16; this.comp.ratio.value = 5;
    this.master.connect(this.muffle); this.muffle.connect(this.comp); this.comp.connect(ctx.destination);
    // 喷流总线：绕开 2.4 kHz 低通（嘶声要亮），增益与主总线同步
    this.jetBus = ctx.createGain();
    this.jetBus.gain.value = this.trueSilence ? 0 : this.sfxVolume;
    this.jetBus.connect(this.comp);
    this.noiseBuf = this.makeNoise(2.5);
    this.whiteBuf = this.makeWhite(2.5);

    // 化学主发动机：白噪声 → 低通（燃气主体的低沉轰鸣）+ 带通（喷口的嘶声）。不叠锯齿波、不做爆燃抖动
    const e = this.eng = {};
    e.src = this.loopWhite();
    e.lp = ctx.createBiquadFilter(); e.lp.type = 'lowpass'; e.lp.frequency.value = 700; e.lp.Q.value = 0.7;
    e.bp = ctx.createBiquadFilter(); e.bp.type = 'bandpass'; e.bp.frequency.value = 2600; e.bp.Q.value = 0.5;
    e.gh = ctx.createGain(); e.gh.gain.value = 0.55;
    e.g = ctx.createGain(); e.g.gain.value = 0;
    e.src.connect(e.lp); e.lp.connect(e.g);
    e.src.connect(e.bp); e.bp.connect(e.gh); e.gh.connect(e.g);
    e.g.connect(this.jetBus);

    // 离子电推进：高频持续嗡鸣（三个不成整数比的振荡器叠加）
    const ion = this.ion = { g: ctx.createGain() }; ion.g.gain.value = 0; ion.g.connect(this.master);
    for (const [f, type, v] of [[1860, 'sine', 1], [2790, 'sine', 0.5], [3730, 'triangle', 0.22]]) {
      const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; o.frequency.value = f; og.gain.value = v;
      o.connect(og); og.connect(ion.g); o.start();
    }

    // RCS 喷口 / 高压气体 / 下压喷气：白噪声 → 高通 + 带通（气嘴的嘶声）+ 少量低通（气流冲击感）
    const j = this.jet = {};
    j.src = this.loopWhite();
    j.hp = ctx.createBiquadFilter(); j.hp.type = 'highpass'; j.hp.frequency.value = 1500; j.hp.Q.value = 0.5;
    j.bp = ctx.createBiquadFilter(); j.bp.type = 'bandpass'; j.bp.frequency.value = 4800; j.bp.Q.value = 0.6;
    j.lp = ctx.createBiquadFilter(); j.lp.type = 'lowpass'; j.lp.frequency.value = 380; j.lp.Q.value = 0.6;
    j.gh = ctx.createGain(); j.gh.gain.value = 1;
    j.gl = ctx.createGain(); j.gl.gain.value = 0.5;
    j.g = ctx.createGain(); j.g.gain.value = 0;
    j.src.connect(j.hp); j.hp.connect(j.bp); j.bp.connect(j.gh); j.gh.connect(j.g);
    j.src.connect(j.lp); j.lp.connect(j.gl); j.gl.connect(j.g);
    j.g.connect(this.jetBus);

    // 锚固钻压 / 毛刷：低频锯齿 + 带通噪声
    const dr = this.drillV = {};
    dr.o = ctx.createOscillator(); dr.o.type = 'sawtooth'; dr.o.frequency.value = 96;
    dr.lp = ctx.createBiquadFilter(); dr.lp.type = 'lowpass'; dr.lp.frequency.value = 520;
    dr.g = ctx.createGain(); dr.g.gain.value = 0;
    dr.o.connect(dr.lp); dr.lp.connect(dr.g); dr.g.connect(this.master); dr.o.start();
    this.ready = true;
  }

  makeNoise(sec) {
    const ctx = this.ctx, n = Math.floor(ctx.sampleRate * sec), buf = ctx.createBuffer(1, n, ctx.sampleRate), d = buf.getChannelData(0);
    let b = 0;
    for (let i = 0; i < n; i++) { const w = Math.random() * 2 - 1; b = (b + 0.04 * w) / 1.04; d[i] = b * 3.2 + w * 0.25; }   // 棕噪声为主，掺少量白噪声
    return buf;
  }
  makeWhite(sec) {
    const ctx = this.ctx, n = Math.floor(ctx.sampleRate * sec), buf = ctx.createBuffer(1, n, ctx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;                                   // 喷流用：嘶声要高频成分
    return buf;
  }
  loopNoise() { const s = this.ctx.createBufferSource(); s.buffer = this.noiseBuf; s.loop = true; s.start(); return s; }
  loopWhite() { const s = this.ctx.createBufferSource(); s.buffer = this.whiteBuf; s.loop = true; s.start(); return s; }

  // 一次性噪声脉冲
  burst(freq, q, dur, vol, type = 'bandpass') {
    if (!this.ready) return;
    const ctx = this.ctx, t = ctx.currentTime, s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = this.noiseBuf; s.loop = true;
    f.type = type; f.frequency.value = freq; f.Q.value = q;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.004); g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    s.connect(f); f.connect(g); g.connect(this.master);
    s.start(t, Math.random() * 2); s.stop(t + dur + 0.03);
  }
  // 一次性音调（when 为延迟秒；slideTo 给出时做滑音）
  tone(freq, dur, vol, type = 'sine', when = 0, slideTo = 0) {
    if (!this.ready) return;
    const ctx = this.ctx, t = ctx.currentTime + when, o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.006); g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    o.connect(g); g.connect(this.master); o.start(t); o.stop(t + dur + 0.03);
  }

  // 每帧：按推进器状态驱动持续音。喷口一打开就是连续的嘶声（不再是一声一声的「噗」），关掉后几十毫秒内收掉
  update(dt, s) {
    if (!this.ready) return;
    const t = this.ctx.currentTime, e = this.eng, j = this.jet, main = clamp(s.main, 0, 1);
    this.turb += ((Math.random() - 0.5) * 0.24 - this.turb) * Math.min(1, dt * 10);          // 气流湍动：幅度缓慢起伏，不产生爆音
    if (main > 0.001) {
      e.g.gain.setTargetAtTime((0.09 + 0.2 * main) * (1 + this.turb), t, 0.03);
      e.lp.frequency.setTargetAtTime(380 + 620 * main, t, 0.05);
    } else { e.g.gain.setTargetAtTime(0, t, 0.07); }
    this.ion.g.gain.setTargetAtTime(s.ion ? 0.045 : 0, t, 0.25);
    let n = 0, mag = 0;
    for (let i = 0; i < 6; i++) { const v = Math.abs(s.rcs[i]); if (v > 0.05) { n++; if (v > mag) mag = v; } }
    const jet = n > 0 ? (0.045 + 0.02 * n) * (0.55 + 0.45 * mag) : (s.gas || s.press ? 0.11 : 0);
    j.g.gain.setTargetAtTime(jet * (1 + this.turb), t, jet > 0 ? 0.012 : 0.06);
    this.drillV.g.gain.setTargetAtTime(s.drill ? 0.1 : 0, t, 0.05);
  }
  beep() { this.tone(1175, 0.08, 0.11); }
  tripleBeep() { for (let i = 0; i < 3; i++) this.tone(1175, 0.07, 0.11, 'sine', i * 0.13); }      // 任务控制中心：三声短促哔
  alarm() { this.tone(660, 0.12, 0.12, 'square'); this.tone(495, 0.14, 0.12, 'square', 0.14); }
  // 采样头接触表面：金属摩擦（非谐波泛音）+ 短噪声
  contact() {
    this.burst(2600, 2, 0.28, 0.3);
    for (const [f, d, v] of [[740, 0.36, 0.1], [1130, 0.3, 0.08], [1790, 0.22, 0.06], [2630, 0.15, 0.04]]) this.tone(f, d, v, 'triangle');
  }
  // 高压气瓶泄压
  gas(on) { if (on) this.burst(3200, 0.6, 1.1, 0.28, 'highpass'); }
  drill(on) { if (on) this.burst(700, 3, 0.12, 0.25); }
  success() { [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 0.22, 0.1, 'triangle', i * 0.11)); }
  fail() { this.tone(300, 0.9, 0.14, 'sawtooth', 0, 110); this.burst(400, 1, 0.6, 0.2); }
  deploy() { this.tone(170, 1.7, 0.045, 'sawtooth', 0, 430); }
  setTrueSilence(on) {
    this.trueSilence = on;
    if (this.ready) {
      const t = this.ctx.currentTime, v = on ? 0 : this.sfxVolume;
      this.master.gain.setTargetAtTime(v, t, 0.05); this.jetBus.gain.setTargetAtTime(v, t, 0.05);
    }
    if (this.bgm) this.bgm.muted = on;
  }
}
