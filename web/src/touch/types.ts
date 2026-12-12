// Touch-key layout model (键位). Positions are normalised to the safe area so a
// layout adapts to any screen; sizes are CSS px so keys stay finger-sized.
import { keyLabel } from '../input/keys.ts';
import type { TouchIconId } from './icons.tsx';

export type Kind =
  | 'button'
  | 'toggle'
  | 'turbo'
  | 'macro'
  | 'action'
  | 'mouse'
  | 'folder'
  | 'stick'
  | 'dpad'
  | 'look'
  | 'point'
  | 'scroll'
  | 'switch';

export type Shape = 'circle' | 'round' | 'rect';
export type FolderStyle = 'wheel' | 'list';
export type PresetCategory = 'office' | 'game';

export type ActionId =
  | 'keyboard'
  | 'ime'
  | 'zoom'
  | 'desktop'
  | 'windows'
  | 'peek'
  | 'rmode'
  | 'ops'
  | 'mode'
  | 'fit';

/** One macro step. Codes are KeyboardEvent.code names or the pseudo codes below. */
export type Step = { a: 'tap' | 'down' | 'up'; c: string } | { a: 'wait'; ms: number } | { a: 'text'; s: string };

/** One slot inside a folder (功能夹 — 轮盘 / 列表). */
export interface FolderItem {
  id: string;
  label?: string;
  codes?: string[];
  steps?: Step[];
  act?: ActionId;
  icon?: TouchIconId;
}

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
  /** visual shape override (defaults to circular in UU style) */
  shape?: Shape;
  /** optional semantic vector icon */
  icon?: TouchIconId;
  /** button/toggle/turbo: held together (combo). look/point: held while touching. */
  codes?: string[];
  /** turbo: taps per second */
  rate?: number;
  /** macro */
  steps?: Step[];
  /** action: built-in touch/system shortcut */
  act?: ActionId;
  /** folder: wheel (radial 4–8) or list (compact 2-col drawer up to 10) */
  fstyle?: FolderStyle;
  /** folder sub-items */
  items?: FolderItem[];
  /** stick / dpad */
  mode?: 'wasd' | 'arrows' | 'mouse' | 'custom';
  /** custom directions: up, left, down, right */
  dirs?: string[];
  /** stick: extra key while pushed to the rim (e.g. sprint) */
  edge?: string;
  /** look / stick-mouse / scroll / mouse-wheel speed multiplier */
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
  cat?: PresetCategory;
  desc?: string;
  os?: 'darwin' | 'windows';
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
  MetaLeft: 'Cmd/Win',
  MetaRight: 'RCmd',
  AltLeft: 'Opt/Alt',
  AltRight: 'ROpt',
  Backspace: 'Back',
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

export const ACTION_INFO: Record<ActionId, { name: string; short: string; icon: TouchIconId; hint: string }> = {
  keyboard: { name: '虚拟键盘', short: '键盘', icon: 'keyboard', hint: '呼出或收起屏幕虚拟键盘' },
  ime: { name: '系统输入法', short: '输入法', icon: 'ime', hint: '调起手机输入法发送中文/文本' },
  zoom: { name: '放大镜缩放', short: '缩放', icon: 'zoom', hint: '循环切换 1× / 1.75× / 2.5× 画面放大' },
  desktop: { name: '显示桌面', short: '桌面', icon: 'desktop', hint: '自动按对方系统发送显示桌面快捷键' },
  windows: { name: '展示所有窗口', short: '窗口', icon: 'windows', hint: 'Mac 调度中心 / Win 任务视图' },
  peek: { name: '透视隐显键位', short: '透视', icon: 'eye', hint: '一键暂时隐藏其余按键查看底层画面' },
  rmode: { name: '右键点击模式', short: '右键模式', icon: 'rmode', hint: '开启后轻点画面任意处即发送右键' },
  ops: { name: '操作菜单', short: '操作', icon: 'ops', hint: '打开触控与会话操作面板' },
  mode: { name: '切换指针模式', short: '指针', icon: 'mode', hint: '循环切换触控板 / 直接点击 / 游戏视角' },
  fit: { name: '完整桌面', short: '适配', icon: 'fit', hint: '复位缩放并等比容纳完整远程桌面' },
};

export const ACTION_ORDER: ActionId[] = ['keyboard', 'ime', 'zoom', 'desktop', 'windows', 'peek', 'rmode', 'mode', 'fit', 'ops'];

export function codeLabel(c: string): string {
  return MOUSE_LABEL[c] || EXTRA_LABEL[c] || keyLabel(c);
}
export function comboLabel(codes?: string[]): string {
  if (!codes || !codes.length) return '未绑定';
  return codes.map(codeLabel).join('+');
}

export const KIND_INFO: Record<Kind, { name: string; hint: string; w: number; h: number; def: Partial<El> }> = {
  button: { name: '按键', hint: '按住=按下，松开=松开。支持单键、组合键或鼠标图形键', w: 56, h: 56, def: { codes: ['Space'] } },
  toggle: { name: '锁定键', hint: '点一下保持按住，再点一下松开（如蹲下、冲刺、按住修饰键）', w: 56, h: 56, def: { codes: ['ShiftLeft'] } },
  turbo: { name: '连发', hint: '按住时按设定频率连续点按', w: 56, h: 56, def: { codes: ['Mouse0'], rate: 10 } },
  macro: {
    name: '宏 / 短语',
    hint: '一键输入常用文本/密码或顺序执行连招步骤',
    w: 56,
    h: 56,
    def: {
      steps: [{ a: 'text', s: '12345' }],
    },
  },
  action: {
    name: '功能键',
    hint: '虚拟键盘、放大镜、显示桌面、所有窗口、透视隐显、右键模式',
    w: 52,
    h: 52,
    def: { act: 'zoom' },
  },
  mouse: {
    name: '三键鼠标',
    hint: '一体式鼠标图形：左上左键、右上右键、中轮中键且可上下滑动滚轮',
    w: 76,
    h: 76,
    def: { sens: 1 },
  },
  folder: {
    name: '功能夹',
    hint: '收纳多枚常用快捷键：支持按住滑选「轮盘」或展开「列表」',
    w: 56,
    h: 56,
    def: {
      fstyle: 'wheel',
      label: '编辑',
      items: [
        { id: 'f1', label: '复制', codes: ['ControlLeft', 'KeyC'] },
        { id: 'f2', label: '粘贴', codes: ['ControlLeft', 'KeyV'] },
        { id: 'f3', label: '撤销', codes: ['ControlLeft', 'KeyZ'] },
        { id: 'f4', label: '全选', codes: ['ControlLeft', 'KeyA'] },
        { id: 'f5', label: '保存', codes: ['ControlLeft', 'KeyS'] },
        { id: 'f6', label: '查找', codes: ['ControlLeft', 'KeyF'] },
      ],
    },
  },
  stick: { name: '摇杆', hint: '圆形摇杆：WASD / 方向键 / 鼠标移动，支持推边冲刺', w: 136, h: 136, def: { mode: 'wasd' } },
  dpad: { name: '方向盘', hint: '圆形四向方向键，支持斜向同时按两键', w: 120, h: 120, def: { mode: 'arrows' } },
  look: { name: '视角区', hint: '拖动=转动视角（相对鼠标），可设轻点开火', w: 280, h: 184, def: { sens: 1 } },
  point: { name: '点按区', hint: '按下=光标移到手指处并按住绑定键（如 MOBA 右键走位）', w: 280, h: 184, def: { codes: ['Mouse1'] } },
  scroll: { name: '滚轮条', hint: '上下拖动=滚轮；轻点上半/下半=滚一格', w: 44, h: 168, def: { sens: 1 } },
  switch: { name: '切换键位', hint: '点一下切换到另一套键位方案', w: 56, h: 56, def: { to: 'office' } },
};

export const KIND_ORDER: Kind[] = [
  'button',
  'folder',
  'action',
  'mouse',
  'macro',
  'toggle',
  'turbo',
  'dpad',
  'stick',
  'look',
  'point',
  'scroll',
  'switch',
];

export const DIRS: Record<'wasd' | 'arrows', string[]> = {
  wasd: ['KeyW', 'KeyA', 'KeyS', 'KeyD'],
  arrows: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'],
};

export function stepLabel(st: Step): string {
  if (st.a === 'wait') return `等待 ${st.ms}ms`;
  if (st.a === 'text') return `文字「${st.s}」`;
  return ({ tap: '点按', down: '按下', up: '松开' } as const)[st.a] + ' ' + codeLabel(st.c);
}

export function folderItemLabel(it: FolderItem): string {
  if (it.label) return it.label;
  if (it.act) return ACTION_INFO[it.act]?.short || it.act;
  if (it.steps?.length) {
    const first = it.steps[0];
    return first.a === 'text' ? first.s.slice(0, 6) || '短语' : '宏';
  }
  return comboLabel(it.codes);
}

/** What a key element shows when it has no custom label. */
export function elLabel(e: El, layoutName?: (id: string) => string | undefined): string {
  if (e.label) return e.label;
  switch (e.k) {
    case 'macro': {
      if (e.steps?.length === 1 && e.steps[0].a === 'text' && e.steps[0].s) return e.steps[0].s.slice(0, 8);
      return '宏';
    }
    case 'action':
      return ACTION_INFO[e.act || 'zoom']?.short || '功能';
    case 'mouse':
      return '鼠标';
    case 'folder':
      return e.fstyle === 'list' ? '列表' : '轮盘';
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
      return layoutName?.(e.to || '')?.slice(0, 4) || '切键位';
    default:
      return comboLabel(e.codes);
  }
}

export const uid = () => Math.random().toString(36).slice(2, 8);
export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** Radial wheel slice index from center offset (slice 0 centered at top, clockwise). */
export function wheelSliceIndex(dx: number, dy: number, count: number, innerDeadzone = 24): number {
  if (count <= 0) return -1;
  if (Math.hypot(dx, dy) < innerDeadzone) return -1;
  const sweep = 360 / count;
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90 + sweep / 2;
  deg = ((deg % 360) + 360) % 360;
  return Math.floor(deg / sweep) % count;
}
