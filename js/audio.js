// 全部音效用 WebAudio 合成（零音频文件），对应开发文档 §7。
// 真空里没有声音传播 —— 这里保留的是「结构传导」式的沉闷音效：总线上挂一个低通，所有声音都像隔着舱壁听到的。
// 设置里的「真实静音」开关会把总增益拉到 0（CONFIG.audio.trueSilence）。
import { CONFIG } from './config.js';
import { clamp } from './util.js';

export class AudioEngine {
  constructor() {
    this.ctx = null; this.ready = false; this.unlocked = false;
    this.trueSilence = CONFIG.audio.trueSilence;
    this.lastRcs = [false, false, false, false, false, false];
    this.puffT = 0; this.crk = 1;
  }

  // 浏览器要求在用户手势里创建 / 恢复 AudioContext：第一次按键 / 点击时调用 unlock()
  unlock() { this.unlocked = true; this.resume(); }
  resume() {
    if (!this.unlocked) return;
    if (!this.ctx) this.init();
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
  }

  init() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = this.ctx = new AC();
    this.master = ctx.createGain();
    this.master.gain.value = this.trueSilence ? 0 : CONFIG.audio.master;
    this.muffle = ctx.createBiquadFilter(); this.muffle.type = 'lowpass'; this.muffle.frequency.value = 2400; this.muffle.Q.value = 0.4;
    this.comp = ctx.createDynamicsCompressor(); this.comp.threshold.value = -16; this.comp.ratio.value = 5;
    this.master.connect(this.muffle); this.muffle.connect(this.comp); this.comp.connect(ctx.destination);
    this.noiseBuf = this.makeNoise(2.5);

    // 化学主发动机：棕噪声低通（轰鸣）+ 次低频振荡（推力感），音量随机抖动 = 爆燃感
    const e = this.eng = {};
    e.src = this.loopNoise(); e.lp = ctx.createBiquadFilter(); e.lp.type = 'lowpass'; e.lp.frequency.value = 140; e.lp.Q.value = 0.9;
    e.g = ctx.createGain(); e.g.gain.value = 0;
    e.src.connect(e.lp); e.lp.connect(e.g); e.g.connect(this.master);
    e.o1 = ctx.createOscillator(); e.o1.type = 'sawtooth'; e.o1.frequency.value = 41;
    e.o2 = ctx.createOscillator(); e.o2.type = 'triangle'; e.o2.frequency.value = 62.5;
    e.olp = ctx.createBiquadFilter(); e.olp.type = 'lowpass'; e.olp.frequency.value = 170;
    e.og = ctx.createGain(); e.og.gain.value = 0;
    e.o1.connect(e.olp); e.o2.connect(e.olp); e.olp.connect(e.og); e.og.connect(this.master);
    e.o1.start(); e.o2.start();

    // 离子电推进：高频持续嗡鸣（三个不成整数比的振荡器叠加）
    const ion = this.ion = { g: ctx.createGain() }; ion.g.gain.value = 0; ion.g.connect(this.master);
    for (const [f, type, v] of [[1860, 'sine', 1], [2790, 'sine', 0.5], [3730, 'triangle', 0.22]]) {
      const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; o.frequency.value = f; og.gain.value = v;
      o.connect(og); og.connect(ion.g); o.start();
    }

    // 高压气体 / 下压喷气：带通噪声嘶声
    const gas = this.gasV = {};
    gas.src = this.loopNoise(); gas.bp = ctx.createBiquadFilter(); gas.bp.type = 'bandpass'; gas.bp.frequency.value = 2300; gas.bp.Q.value = 0.5;
    gas.g = ctx.createGain(); gas.g.gain.value = 0;
    gas.src.connect(gas.bp); gas.bp.connect(gas.g); gas.g.connect(this.master);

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
  loopNoise() { const s = this.ctx.createBufferSource(); s.buffer = this.noiseBuf; s.loop = true; s.start(); return s; }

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

  // 每帧：按推进器状态驱动持续音；RCS 每次喷气是一声短促的「噗」
  update(dt, s) {
    if (!this.ready) return;
    const t = this.ctx.currentTime, e = this.eng, main = clamp(s.main, 0, 1);
    if (main > 0.001) {
      this.crk += (Math.random() * 1.5 - 0.75 - this.crk) * Math.min(1, dt * 14);       // 随机爆燃
      e.g.gain.setTargetAtTime((0.35 + 0.5 * main) * this.crk, t, 0.02);
      e.og.gain.setTargetAtTime(0.2 * main * this.crk, t, 0.03);
      e.lp.frequency.setTargetAtTime(110 + 520 * main * this.crk, t, 0.04);
    } else { e.g.gain.setTargetAtTime(0, t, 0.05); e.og.gain.setTargetAtTime(0, t, 0.05); }
    this.ion.g.gain.setTargetAtTime(s.ion ? 0.045 : 0, t, 0.25);
    this.gasV.g.gain.setTargetAtTime(s.gas || s.press ? 0.12 : 0, t, 0.04);
    this.drillV.g.gain.setTargetAtTime(s.drill ? 0.1 : 0, t, 0.05);
    let any = false;
    for (let i = 0; i < 6; i++) {
      const v = Math.abs(s.rcs[i]) > 0.05;
      if (v && !this.lastRcs[i]) this.puff(0.22);
      if (v) any = true;
      this.lastRcs[i] = v;
    }
    if (any) { this.puffT -= dt; if (this.puffT <= 0) { this.puffT = 0.17; this.puff(0.1); } } else this.puffT = 0;
  }
  puff(v = 0.2) { this.burst(1500, 0.8, 0.09, v); }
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
    if (this.ready) this.master.gain.setTargetAtTime(on ? 0 : CONFIG.audio.master, this.ctx.currentTime, 0.05);
  }
}
