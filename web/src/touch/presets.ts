// Built-in, read-only key layouts. Designed on a landscape phone (~740–850 × 360–390
// safe area). Kept clear: the session dock (always shown on touch, top centre,
// x ≈ 18–82 %, y < ~66 px) and the floating control's default spot (left edge, ~30 %).
import type { El, Kind, Layout } from './types.ts';
import { cod23, officePro, officeNav } from './advanced-presets.ts';

let n = 0;
const E = (k: Kind, x: number, y: number, w: number, h: number, extra: Partial<El> = {}): El => ({ id: 'p' + (n++).toString(36), k, x, y, w, h, ...extra });
const B = (x: number, y: number, w: number, h: number, codes: string[], label?: string, extra: Partial<El> = {}) => E('button', x, y, w, h, { codes, label, ...extra });

const office: Layout = {
  id: 'office',
  name: '办公',
  op: 0.85,
  preset: true,
  els: [
    B(0.08, 0.94, 48, 44, ['Mouse1'], '右键'),
    B(0.22, 0.94, 48, 44, ['ControlLeft', 'KeyC'], '复制'),
    B(0.36, 0.94, 48, 44, ['ControlLeft', 'KeyV'], '粘贴'),
    B(0.5, 0.94, 48, 44, ['ControlLeft', 'KeyZ'], '撤销'),
    B(0.64, 0.94, 48, 44, ['Enter'], '回车'),
    B(0.78, 0.94, 48, 44, ['Escape'], 'Esc'),
    B(0.92, 0.94, 48, 44, ['MetaLeft'], 'Win'),
    E('scroll', 0.955, 0.45, 40, 176, { sens: 1 }),
  ],
};

const fps: Layout = {
  id: 'fps',
  name: 'FPS 射击',
  op: 0.8,
  preset: true,
  els: [
    E('look', 0.66, 0.44, 432, 288, { sens: 1.2, label: '视角' }),
    E('stick', 0.14, 0.66, 152, 152, { mode: 'wasd', edge: 'ShiftLeft', label: '移动' }),
    B(0.86, 0.64, 88, 88, ['Mouse0'], '开火', { drag: true }),
    B(0.94, 0.36, 64, 64, ['Mouse1'], '瞄准'),
    B(0.94, 0.86, 64, 56, ['Space'], '跳'),
    E('toggle', 0.84, 0.9, 64, 48, { codes: ['ControlLeft'], label: '蹲' }),
    B(0.74, 0.86, 56, 56, ['KeyR'], '换弹'),
    B(0.74, 0.66, 56, 48, ['KeyE'], 'E 交互'),
    B(0.36, 0.25, 44, 40, ['Digit1']),
    B(0.42, 0.25, 44, 40, ['Digit2']),
    B(0.48, 0.25, 44, 40, ['Digit3']),
    B(0.54, 0.25, 44, 40, ['Digit4']),
    B(0.6, 0.25, 44, 40, ['Digit5']),
    B(0.14, 0.08, 56, 40, ['Tab']),
    E('switch', 0.14, 0.21, 56, 40, { to: 'office', label: '办公' }),
    B(0.94, 0.08, 56, 40, ['Escape'], 'Esc'),
  ],
};

const moba: Layout = {
  id: 'moba',
  name: 'MOBA',
  op: 0.8,
  preset: true,
  els: [
    E('point', 0.52, 0.56, 480, 256, { codes: ['Mouse1'], label: '右键 走位/攻击' }),
    B(0.7, 0.87, 64, 56, ['KeyQ']),
    B(0.79, 0.87, 64, 56, ['KeyW']),
    B(0.88, 0.87, 64, 56, ['KeyE']),
    B(0.955, 0.62, 64, 64, ['KeyR'], 'R 大招'),
    B(0.955, 0.4, 56, 48, ['KeyD'], 'D'),
    B(0.955, 0.23, 56, 48, ['KeyF'], 'F'),
    B(0.84, 0.62, 64, 56, ['Mouse0'], '左键'),
    B(0.6, 0.87, 56, 48, ['KeyB'], '回城'),
    B(0.14, 0.9, 64, 48, ['Space'], '镜头'),
    B(0.26, 0.92, 44, 44, ['Digit1']),
    B(0.33, 0.92, 44, 44, ['Digit2']),
    B(0.4, 0.92, 44, 44, ['Digit3']),
    B(0.14, 0.08, 56, 40, ['Tab'], '战绩'),
    B(0.14, 0.21, 56, 40, ['KeyP'], '商店'),
    B(0.94, 0.08, 56, 40, ['Escape'], 'Esc'),
  ],
};

const rpg: Layout = {
  id: 'rpg',
  name: 'RPG / MMO',
  op: 0.8,
  preset: true,
  els: [
    E('look', 0.62, 0.42, 400, 260, { codes: ['Mouse1'], sens: 1, label: '拖动转视角' }),
    E('stick', 0.14, 0.64, 144, 144, { mode: 'wasd' }),
    ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((d, i) => B(0.3 + i * 0.06, 0.92, 44, 40, ['Digit' + d])),
    B(0.82, 0.22, 44, 40, ['KeyJ'], '任务'),
    B(0.88, 0.22, 44, 40, ['KeyI'], '背包'),
    B(0.94, 0.22, 44, 40, ['KeyM'], '地图'),
    B(0.93, 0.08, 52, 40, ['Escape'], 'Esc'),
    B(0.93, 0.72, 64, 56, ['Space'], '跳'),
    B(0.93, 0.52, 64, 48, ['Tab'], '选目标'),
    B(0.84, 0.72, 56, 56, ['Mouse0'], '左键'),
    B(0.84, 0.52, 56, 48, ['KeyF'], 'F 交互'),
  ],
};

const racing: Layout = {
  id: 'racing',
  name: '赛车',
  op: 0.8,
  preset: true,
  els: [
    B(0.1, 0.72, 104, 112, ['KeyA'], '◀ A'),
    B(0.26, 0.72, 104, 112, ['KeyD'], 'D ▶'),
    B(0.9, 0.7, 104, 128, ['KeyW'], '油门 W'),
    B(0.76, 0.76, 96, 96, ['KeyS'], '刹车 S'),
    B(0.9, 0.28, 96, 64, ['ShiftLeft'], '氮气'),
    B(0.76, 0.42, 88, 64, ['Space'], '手刹'),
    B(0.14, 0.08, 56, 40, ['KeyR'], '复位'),
    B(0.14, 0.21, 56, 40, ['KeyC'], '视角'),
    B(0.94, 0.08, 56, 40, ['Escape'], 'Esc'),
  ],
};

const gamepad: Layout = {
  id: 'gamepad',
  name: '手柄',
  op: 0.8,
  preset: true,
  els: [
    E('stick', 0.175, 0.44, 136, 136, { mode: 'wasd', label: 'L' }),
    E('dpad', 0.3, 0.8, 112, 112, { mode: 'arrows' }),
    E('stick', 0.68, 0.78, 120, 120, { mode: 'mouse', sens: 1, label: 'R' }),
    B(0.88, 0.66, 60, 52, ['Space'], 'A'),
    B(0.955, 0.5, 60, 52, ['KeyE'], 'B'),
    B(0.805, 0.5, 60, 52, ['KeyR'], 'X'),
    B(0.88, 0.34, 60, 52, ['KeyQ'], 'Y'),
    B(0.12, 0.08, 80, 40, ['Mouse1'], 'LB 右键'),
    B(0.88, 0.08, 80, 40, ['Mouse0'], 'RB 左键'),
    B(0.42, 0.25, 56, 36, ['Tab'], 'Back'),
    B(0.58, 0.25, 56, 36, ['Escape'], 'Start'),
  ],
};

export const PRESETS: Layout[] = [office, cod23, officePro, officeNav, fps, moba, rpg, racing, gamepad];
