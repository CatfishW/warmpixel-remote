// Touch-key layout model (键位). Positions are normalised to the safe area so a
// layout adapts to any screen; sizes are CSS px so keys stay finger-sized.
import { keyLabel } from '../input/keys.ts';

export type Kind = 'button' | 'toggle' | 'turbo' | 'macro' | 'stick' | 'dpad' | 'look' | 'point' | 'scroll' | 'switch';

/** One macro step. Codes are KeyboardEvent.code names or the pseudo codes below. */
export type Step = { a: 'tap' | 'down' | 'up'; c: string } | { a: 'wait'; ms: number } | { a: 'text'; s: string };

export interface El {
  id: string;
  k: Kind;
  /** centre, 0..1 across the safe area */
  x: number;
  y: number;
  /** size in CSS px */
  w: number;
  h: number;
  label?: string;
  /** element opacity 0..1 (multiplied by the layout opacity) */
  op?: number;
  /** button/toggle/turbo: held together (combo). look/point: held while touching. */
  codes?: string[];
  /** turbo: taps per second */
  rate?: number;
  /** macro */
  steps?: Step[];
  /** stick / dpad */
  mode?: 'wasd' | 'arrows' | 'mouse' | 'custom';
  /** custom directions: up, left, down, right */
  dirs?: string[];
  /** stick: extra key while pushed to the rim (e.g. sprint) */
  edge?: string;
  /** look / stick-mouse / scroll speed multiplier */
  sens?: number;
  /** look: code tapped on a quick tap ("fire on tap") */
  fire?: string;
  /** button: dragging the finger also turns the camera */
  drag?: boolean;
  /** scroll strip: horizontal */
  horiz?: boolean;
  /** switch: target layout id */
  to?: string;
}

export interface Layout {
  id: string;
  name: string;
  /** global opacity 0..1 */
  op: number;
  els: El[];
  preset?: boolean;
  /** last modified (ms) */
  t?: number;
}

/** Pseudo key codes for mouse buttons and wheel notches. */
export const MOUSE_CODES = ['Mouse0', 'Mouse1', 'Mouse2', 'Mouse3', 'Mouse4', 'WheelUp', 'WheelDown'];
const MOUSE_LABEL: Record<string, string> = {
  Mouse0: '左键',
  Mouse1: '右键',
  Mouse2: '中键',
  Mouse3: '后退',
  Mouse4: '前进',
  WheelUp: '滚轮↑',
  WheelDown: '滚轮↓',
  WheelLeft: '滚轮←',
  WheelRight: '滚轮→',
};
const EXTRA_LABEL: Record<string, string> = {
  MetaLeft: 'Win',
  MetaRight: 'RWin',
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  NumpadMultiply: 'Num*',
  NumpadDivide: 'Num/',
  NumpadDecimal: 'Num.',
  NumpadEnter: 'NumEnt',
  NumLock: 'NumLk',
  ScrollLock: 'ScrLk',
  AudioVolumeMute: '静音',
  AudioVolumeUp: '音量+',
  AudioVolumeDown: '音量-',
};

export function codeLabel(c: string): string {
  return MOUSE_LABEL[c] || EXTRA_LABEL[c] || keyLabel(c);
}
export function comboLabel(codes?: string[]): string {
  if (!codes || !codes.length) return '未绑定';
  return codes.map(codeLabel).join('+');
}

export const KIND_INFO: Record<Kind, { name: string; hint: string; w: number; h: number; def: Partial<El> }> = {
  button: { name: '按键', hint: '按住=按下，松开=松开。可绑定单键、组合键或鼠标键', w: 64, h: 64, def: { codes: ['Space'] } },
  toggle: { name: '锁定键', hint: '点一下保持按住，再点一下松开（如蹲下、冲刺）', w: 64, h: 64, def: { codes: ['ShiftLeft'] } },
  turbo: { name: '连发', hint: '按住时按设定频率连续点按', w: 64, h: 64, def: { codes: ['Mouse0'], rate: 10 } },
  macro: {
    name: '宏',
    hint: '点一下按顺序执行一串按键，可加延时；执行中再点可中止',
    w: 64,
    h: 64,
    def: {
      steps: [
        { a: 'tap', c: 'KeyQ' },
        { a: 'wait', ms: 80 },
        { a: 'tap', c: 'KeyE' },
      ],
    },
  },
  stick: { name: '摇杆', hint: '方形摇杆：WASD / 方向键 / 鼠标移动', w: 144, h: 144, def: { mode: 'wasd' } },
  dpad: { name: '十字键', hint: '九宫格方向键，斜角同时按两个方向', w: 128, h: 128, def: { mode: 'arrows' } },
  look: { name: '视角区', hint: '拖动=转动视角（相对鼠标），可设轻点开火', w: 296, h: 200, def: { sens: 1 } },
  point: { name: '点按区', hint: '按下=光标移到手指处并按住绑定键（如 MOBA 右键走位）', w: 296, h: 200, def: { codes: ['Mouse1'] } },
  scroll: { name: '滚轮条', hint: '上下拖动=滚轮；轻点上半/下半=滚一格', w: 48, h: 176, def: { sens: 1 } },
  switch: { name: '切换键位', hint: '点一下切换到另一套键位', w: 72, h: 48, def: { to: 'office' } },
};

export const KIND_ORDER: Kind[] = ['button', 'toggle', 'turbo', 'macro', 'stick', 'dpad', 'look', 'point', 'scroll', 'switch'];

export const DIRS: Record<'wasd' | 'arrows', string[]> = {
  wasd: ['KeyW', 'KeyA', 'KeyS', 'KeyD'],
  arrows: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'],
};

export function stepLabel(st: Step): string {
  if (st.a === 'wait') return `等待 ${st.ms}ms`;
  if (st.a === 'text') return `文字「${st.s}」`;
  return ({ tap: '点按', down: '按下', up: '松开' } as const)[st.a] + ' ' + codeLabel(st.c);
}

/** What a key element shows when it has no custom label. */
export function elLabel(e: El, layoutName?: (id: string) => string | undefined): string {
  if (e.label) return e.label;
  switch (e.k) {
    case 'macro':
      return '宏';
    case 'stick':
      return e.mode === 'mouse' ? '鼠标' : e.mode === 'arrows' ? '方向' : e.mode === 'custom' ? '摇杆' : 'WASD';
    case 'dpad':
      return '';
    case 'look':
      return '视角';
    case 'point':
      return comboLabel(e.codes) + ' 区';
    case 'scroll':
      return '滚轮';
    case 'switch':
      return '→' + (layoutName?.(e.to || '') || '键位');
    default:
      return comboLabel(e.codes);
  }
}

export const uid = () => Math.random().toString(36).slice(2, 8);
export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
