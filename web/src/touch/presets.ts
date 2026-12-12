// Built-in, read-only key layouts. Designed for landscape phones (640×320..1024×600)
// and tablets, with UU-style circular translucent widgets and right-rail clearance.
import type { El, Kind, Layout } from './types.ts';
import { cod23, macFull, macPro, officeNav, officePro, uuMacShot, winPro } from './advanced-presets.ts';

let n = 0;
const E = (k: Kind, x: number, y: number, w: number, h: number, extra: Partial<El> = {}): El => ({ id: 'p' + (n++).toString(36), k, x, y, w, h, ...extra });
const B = (x: number, y: number, w: number, h: number, codes: string[], label?: string, extra: Partial<El> = {}) => E('button', x, y, w, h, { codes, label, ...extra });

const office: Layout = {
  id: 'office',
  name: '轻量办公',
  desc: '极简零遮挡 · 三键鼠标 + 编辑轮盘 + 放大镜 + 常用键',
  cat: 'office',
  op: 0.86,
  preset: true,
  els: [
    E('action', 0.06, 0.9, 44, 44, { act: 'zoom' }),
    B(0.18, 0.9, 46, 46, ['Escape'], 'Esc'),
    B(0.32, 0.9, 46, 46, ['Backspace'], 'Back'),
    B(0.46, 0.9, 46, 46, ['Enter'], 'Enter'),
    E('folder', 0.6, 0.9, 48, 48, {
      fstyle: 'wheel',
      label: '编辑',
      items: [
        { id: 'oe-c', label: '复制', codes: ['ControlLeft', 'KeyC'] },
        { id: 'oe-v', label: '粘贴', codes: ['ControlLeft', 'KeyV'] },
        { id: 'oe-z', label: '撤销', codes: ['ControlLeft', 'KeyZ'] },
        { id: 'oe-a', label: '全选', codes: ['ControlLeft', 'KeyA'] },
        { id: 'oe-s', label: '保存', codes: ['ControlLeft', 'KeyS'] },
        { id: 'oe-f', label: '查找', codes: ['ControlLeft', 'KeyF'] },
      ],
    }),
    E('action', 0.74, 0.9, 46, 46, { act: 'rmode' }),
    E('mouse', 0.84, 0.24, 72, 72, { sens: 1 }),
    E('action', 0.85, 0.68, 46, 46, { act: 'keyboard' }),
    E('action', 0.85, 0.9, 44, 44, { act: 'peek' }),
  ],
};

const fps: Layout = {
  id: 'fps',
  name: 'FPS 射击',
  desc: 'WASD 摇杆（推边冲刺）+ 滑动开火瞄准 + 武器数字键',
  cat: 'game',
  op: 0.82,
  preset: true,
  els: [
    E('look', 0.58, 0.46, 360, 240, { sens: 1.2, label: '视角' }),
    E('stick', 0.14, 0.68, 144, 144, { mode: 'wasd', edge: 'ShiftLeft', label: '移动' }),
    B(0.82, 0.62, 82, 82, ['Mouse0'], '开火', { drag: true }),
    B(0.86, 0.34, 60, 60, ['Mouse1'], '瞄准'),
    B(0.86, 0.86, 56, 56, ['Space'], '跳'),
    E('toggle', 0.75, 0.88, 52, 52, { codes: ['ControlLeft'], label: '蹲' }),
    B(0.65, 0.86, 52, 52, ['KeyR'], '换弹'),
    B(0.68, 0.64, 52, 52, ['KeyE'], '交互'),
    B(0.32, 0.16, 42, 42, ['Digit1']),
    B(0.4, 0.16, 42, 42, ['Digit2']),
    B(0.48, 0.16, 42, 42, ['Digit3']),
    B(0.56, 0.16, 42, 42, ['Digit4']),
    B(0.64, 0.16, 42, 42, ['Digit5']),
    B(0.08, 0.16, 48, 44, ['Tab']),
    E('switch', 0.18, 0.16, 48, 44, { to: 'office', label: '办公' }),
    B(0.86, 0.14, 46, 44, ['Escape'], 'Esc'),
  ],
};

const moba: Layout = {
  id: 'moba',
  name: 'MOBA',
  desc: '右键点按走位区 + QWER 技能弧 + 召唤师与物品键',
  cat: 'game',
  op: 0.82,
  preset: true,
  els: [
    E('point', 0.46, 0.54, 400, 236, { codes: ['Mouse1'], label: '右键 走位/攻击' }),
    B(0.65, 0.86, 56, 56, ['KeyQ']),
    B(0.75, 0.86, 56, 56, ['KeyW']),
    B(0.85, 0.84, 56, 56, ['KeyE']),
    B(0.86, 0.58, 60, 60, ['KeyR'], 'R'),
    B(0.86, 0.36, 48, 48, ['KeyD'], 'D'),
    B(0.76, 0.36, 48, 48, ['KeyF'], 'F'),
    B(0.75, 0.6, 54, 54, ['Mouse0']),
    B(0.55, 0.86, 48, 48, ['KeyB'], '回城'),
    B(0.11, 0.88, 56, 46, ['Space'], '镜头', { shape: 'round' }),
    B(0.24, 0.88, 44, 44, ['Digit1']),
    B(0.32, 0.88, 44, 44, ['Digit2']),
    B(0.4, 0.88, 44, 44, ['Digit3']),
    B(0.08, 0.16, 48, 44, ['Tab'], '战绩'),
    B(0.18, 0.16, 48, 44, ['KeyP'], '商店'),
    B(0.86, 0.14, 46, 44, ['Escape'], 'Esc'),
  ],
};

const rpg: Layout = {
  id: 'rpg',
  name: 'RPG / MMO',
  desc: 'WASD 摇杆 + 右键转视角 + 技能轮盘 + 快捷菜单列表',
  cat: 'game',
  op: 0.82,
  preset: true,
  els: [
    E('look', 0.54, 0.44, 340, 224, { codes: ['Mouse1'], sens: 1, label: '拖动转视角' }),
    E('stick', 0.14, 0.68, 136, 136, { mode: 'wasd' }),
    ...['1', '2', '3', '4', '5'].map((d, i) => B(0.3 + i * 0.082, 0.89, 44, 44, ['Digit' + d])),
    E('folder', 0.72, 0.87, 52, 52, {
      fstyle: 'wheel',
      label: '技能6-0',
      items: [
        { id: 'r6', label: '6', codes: ['Digit6'] },
        { id: 'r7', label: '7', codes: ['Digit7'] },
        { id: 'r8', label: '8', codes: ['Digit8'] },
        { id: 'r9', label: '9', codes: ['Digit9'] },
        { id: 'r0', label: '0', codes: ['Digit0'] },
        { id: 'rq', label: 'Q', codes: ['KeyQ'] },
      ],
    }),
    E('folder', 0.85, 0.28, 46, 46, {
      fstyle: 'list',
      label: '菜单',
      items: [
        { id: 'rj', label: '任务 J', codes: ['KeyJ'] },
        { id: 'ri', label: '背包 I', codes: ['KeyI'] },
        { id: 'rm', label: '地图 M', codes: ['KeyM'] },
        { id: 'rc', label: '角色 C', codes: ['KeyC'] },
        { id: 'rk', label: '技能 K', codes: ['KeyK'] },
        { id: 'ro', label: '社交 O', codes: ['KeyO'] },
      ],
    }),
    B(0.85, 0.12, 46, 42, ['Escape'], 'Esc'),
    B(0.85, 0.74, 56, 56, ['Space'], '跳'),
    B(0.85, 0.52, 52, 52, ['Tab'], '选目标'),
    B(0.74, 0.68, 52, 52, ['Mouse0']),
    B(0.74, 0.46, 48, 48, ['KeyF'], '交互'),
  ],
};

const racing: Layout = {
  id: 'racing',
  name: '赛车',
  desc: '左右转向大键 + 油门刹车 + 氮气与手刹',
  cat: 'game',
  op: 0.82,
  preset: true,
  els: [
    B(0.1, 0.72, 92, 96, ['KeyA'], '◀ A', { shape: 'round' }),
    B(0.25, 0.72, 92, 96, ['KeyD'], 'D ▶', { shape: 'round' }),
    B(0.84, 0.7, 88, 112, ['KeyW'], '油门', { shape: 'round' }),
    B(0.7, 0.76, 82, 82, ['KeyS'], '刹车', { shape: 'round' }),
    B(0.84, 0.28, 76, 56, ['ShiftLeft'], '氮气', { shape: 'round' }),
    B(0.7, 0.42, 72, 56, ['Space'], '手刹', { shape: 'round' }),
    B(0.08, 0.16, 48, 44, ['KeyR'], '复位'),
    B(0.18, 0.16, 48, 44, ['KeyC'], '视角'),
    B(0.85, 0.12, 46, 44, ['Escape'], 'Esc'),
  ],
};

const gamepad: Layout = {
  id: 'gamepad',
  name: '手柄',
  desc: '双摇杆 + 圆形方向盘 + ABXY + 肩键',
  cat: 'game',
  op: 0.82,
  preset: true,
  els: [
    E('stick', 0.16, 0.44, 128, 128, { mode: 'wasd', label: 'L' }),
    E('dpad', 0.28, 0.79, 108, 108, { mode: 'arrows' }),
    E('stick', 0.63, 0.78, 116, 116, { mode: 'mouse', sens: 1, label: 'R' }),
    B(0.8, 0.72, 54, 54, ['Space'], 'A'),
    B(0.875, 0.54, 54, 54, ['KeyE'], 'B'),
    B(0.725, 0.54, 54, 54, ['KeyR'], 'X'),
    B(0.8, 0.36, 54, 54, ['KeyQ'], 'Y'),
    B(0.11, 0.12, 76, 42, ['Mouse1'], 'LB', { shape: 'round' }),
    B(0.83, 0.12, 76, 42, ['Mouse0'], 'RB', { shape: 'round' }),
    B(0.42, 0.18, 56, 38, ['Tab'], 'Back', { shape: 'round' }),
    B(0.56, 0.18, 56, 38, ['Escape'], 'Start', { shape: 'round' }),
  ],
};

export const PRESETS: Layout[] = [
  uuMacShot,
  macPro,
  macFull,
  winPro,
  office,
  officePro,
  officeNav,
  cod23,
  fps,
  moba,
  rpg,
  racing,
  gamepad,
];
