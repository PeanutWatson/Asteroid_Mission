// 键盘 / 鼠标输入。
// 移动与姿态是「按住持续生效」的轴（WASD / R F 平移，IJKL / UO 姿态）；
// 其余是按一次触发一次的动作（由 take() 取出，取出即清除）。
import { clamp } from './util.js';

const BIND = {
  KeyV: 'view', KeyM: 'auto', KeyT: 'mode', KeyE: 'exec', KeyB: 'site', KeyN: 'light', KeyG: 'ion', KeyY: 'hold',   // L 留给右偏航，工作灯改用 N；Y = 速度保持辅助
  F1: 'pick',                                                                                                     // F1 = 采样方式选择卡（浏览器里 F1 不会开帮助页）
  KeyZ: 'throttleUp', KeyX: 'throttleDown', Digit1: 'p1', Digit2: 'p2', Digit3: 'p3', Numpad1: 'p1', Numpad2: 'p2', Numpad3: 'p3',
  Enter: 'enter', NumpadEnter: 'enter', KeyP: 'pause', KeyH: 'help', Escape: 'pause', KeyC: 'camReset', Tab: 'detail',
  KeyQ: 'autopilot', BracketLeft: 'speedDown', BracketRight: 'speedUp',          // Q 自动驾驶；[ ] 时间加速档位
  Minus: 'volDown', Equal: 'volUp',                                              // - / = 背景音乐音量微调（录屏配解说用）
  Comma: 'sfxDown', Period: 'sfxUp',                                             // , / . 音效音量微调（推进器 / 喷气）
};
// 「飞行键」：按住任意一个即视为玩家要手动接管（自动驾驶据此断开）
export const FLY_KEYS = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyR', 'KeyF', 'Space', 'KeyI', 'KeyK', 'KeyJ', 'KeyL', 'KeyU', 'KeyO',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight'];
// 采样方式卡的独占键：卡片打开时，这些键只用来操作卡片（选 / 关 / 进下降），不能漏出去开载荷或切模式
export const PICK_KEYS = ['p1', 'p2', 'p3', 'mode', 'enter', 'exec'];
const BLOCK = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Tab', 'F1'];

export class Input {
  constructor(dom) {
    this.dom = dom;
    this.keys = new Set(); this.pressed = new Set();
    this.virtual = new Set();      // 自动驾驶写入的虚拟按键：与物理按键同等参与轴计算，但不会与玩家抢键
    this.move = { x: 0, y: 0, z: 0 }; this.rot = { x: 0, y: 0, z: 0 }; this.main = false;
    this.orbit = { yaw: 0, pitch: 0, zoom: 1, dragging: false, touch: -1e9 };   // touch = 最近一次玩家动过视角的时刻（ms）
    this.onClick = null;            // 鼠标左键单击（未拖动）：(x, y) 视口像素坐标
    this.onGesture = null;          // 第一次用户手势（用来解锁 AudioContext）
    this._l = null;
    window.addEventListener('keydown', (e) => this.keydown(e));
    window.addEventListener('keyup', (e) => { this.keys.delete(e.code); });
    window.addEventListener('blur', () => { this.keys.clear(); this._l = null; this.orbit.dragging = false; });
    dom.addEventListener('contextmenu', (e) => e.preventDefault());
    dom.addEventListener('mousedown', (e) => this.mousedown(e));
    window.addEventListener('mousemove', (e) => this.mousemove(e));
    window.addEventListener('mouseup', (e) => this.mouseup(e));
    dom.addEventListener('wheel', (e) => { e.preventDefault(); this.orbit.zoom = clamp(this.orbit.zoom * Math.exp(e.deltaY * 0.0012), 0.45, 4); this.orbit.touch = performance.now(); }, { passive: false });
  }
  keydown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (BLOCK.includes(e.code)) e.preventDefault();
    if (this.onGesture) this.onGesture();
    if (e.repeat) return;
    this.keys.add(e.code);
    const a = BIND[e.code];
    if (a) this.pressed.add(a);
  }
  take(name) { if (this.pressed.has(name)) { this.pressed.delete(name); return true; } return false; }
  clearPressed() { this.pressed.clear(); }
  // 由当前按住的键算出各轴（每帧调用一次）
  update() {
    const k = this.keys, v = this.virtual, m = this.move, r = this.rot;
    const has = (c) => k.has(c) || v.has(c);
    m.x = (has('KeyD') ? 1 : 0) - (has('KeyA') ? 1 : 0);                           // 右 / 左
    m.z = (has('KeyW') ? 1 : 0) - (has('KeyS') ? 1 : 0);                           // 前 / 后
    m.y = (has('KeyR') || has('Space') ? 1 : 0) - (has('KeyF') ? 1 : 0);           // 上 / 下
    r.x = (has('KeyI') || has('ArrowUp') ? 1 : 0) - (has('KeyK') || has('ArrowDown') ? 1 : 0);      // 抬头 / 低头
    r.y = (has('KeyL') || has('ArrowRight') ? 1 : 0) - (has('KeyJ') || has('ArrowLeft') ? 1 : 0);   // 右偏航 / 左偏航
    r.z = (has('KeyO') ? 1 : 0) - (has('KeyU') ? 1 : 0);                           // 右滚 / 左滚
    this.main = has('ShiftLeft') || has('ShiftRight');
    this.manual = false;
    for (const c of FLY_KEYS) if (k.has(c)) { this.manual = true; break; }        // 只看物理按键：虚拟按键不算手动
  }
  // 选中采样方式卡时，把卡片专属键从「按一次触发一次」的队列里摘掉，避免漏给任务状态机
  drop(keys) { for (const k of keys) this.pressed.delete(k); }
  mousedown(e) {
    if (this.onGesture) this.onGesture();
    if (e.button === 2) this.orbit.dragging = true;
    else if (e.button === 0) this._l = { x: e.clientX, y: e.clientY, moved: false };
  }
  mousemove(e) {
    const o = this.orbit;
    if (o.dragging) {
      o.yaw -= e.movementX * 0.006;
      o.pitch = clamp(o.pitch + e.movementY * 0.005, -1.35, 1.45);
      o.touch = performance.now();
    }
    if (this._l && Math.hypot(e.clientX - this._l.x, e.clientY - this._l.y) > 5) this._l.moved = true;
  }
  mouseup(e) {
    if (e.button === 2) this.orbit.dragging = false;
    else if (e.button === 0 && this._l) {
      if (!this._l.moved && this.onClick) this.onClick(e.clientX, e.clientY);
      this._l = null;
    }
  }
}
