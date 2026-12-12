import type { ActionId, El, FolderItem, Kind, Layout, Step } from './types.ts';

function element(id: string, k: Kind, x: number, y: number, w: number, h: number, label?: string, options: Partial<El> = {}): El {
  return { id, k, x, y, w, h, ...(label ? { label } : {}), ...options };
}

type Binding = readonly [label: string, ...codes: string[]];
const cmd = (label: string, ...codes: string[]): Binding => [label, 'MetaLeft', ...codes];
const button = (id: string, x: number, y: number, w: number, h: number, [label, ...codes]: Binding, options: Partial<El> = {}) =>
  element(id, 'button', x, y, w, h, label, { codes, ...options });
const act = (id: string, x: number, y: number, w: number, h: number, action: ActionId, label?: string, options: Partial<El> = {}) =>
  element(id, 'action', x, y, w, h, label, { act: action, ...options });
const macro = (id: string, x: number, y: number, w: number, h: number, label: string, steps: Step[], options: Partial<El> = {}) =>
  element(id, 'macro', x, y, w, h, label, { steps, ...options });
const strip = (id: string, y: number, bindings: readonly Binding[]) =>
  bindings.map((binding, i) => button(`${id}-${i}`, 0.132 + 0.075 * i, y, 42, 42, binding));

const macEditItems: FolderItem[] = [
  { id: 'me-c', label: '复制', codes: ['MetaLeft', 'KeyC'] },
  { id: 'me-v', label: '粘贴', codes: ['MetaLeft', 'KeyV'] },
  { id: 'me-z', label: '撤销', codes: ['MetaLeft', 'KeyZ'] },
  { id: 'me-a', label: '全选', codes: ['MetaLeft', 'KeyA'] },
  { id: 'me-s', label: '保存', codes: ['MetaLeft', 'KeyS'] },
  { id: 'me-f', label: '查找', codes: ['MetaLeft', 'KeyF'] },
];

const macToolItems: FolderItem[] = [
  { id: 'mt-s4', label: '截图4', codes: ['MetaLeft', 'ShiftLeft', 'Digit4'] },
  { id: 'mt-s3', label: '截图3', codes: ['MetaLeft', 'ShiftLeft', 'Digit3'] },
  { id: 'mt-rec', label: '录屏', codes: ['MetaLeft', 'ShiftLeft', 'Digit5'] },
  { id: 'mt-spot', label: '聚焦', codes: ['MetaLeft', 'Space'] },
  { id: 'mt-newt', label: '新标签', codes: ['MetaLeft', 'KeyT'] },
  { id: 'mt-app', label: '切应用', codes: ['MetaLeft', 'Tab'] },
  { id: 'mt-ref', label: '刷新', codes: ['MetaLeft', 'KeyR'] },
  { id: 'mt-txt', label: '短语', steps: [{ a: 'text', s: '12345' }] },
];

const winEditItems: FolderItem[] = [
  { id: 'we-c', label: '复制', codes: ['ControlLeft', 'KeyC'] },
  { id: 'we-v', label: '粘贴', codes: ['ControlLeft', 'KeyV'] },
  { id: 'we-z', label: '撤销', codes: ['ControlLeft', 'KeyZ'] },
  { id: 'we-a', label: '全选', codes: ['ControlLeft', 'KeyA'] },
  { id: 'we-s', label: '保存', codes: ['ControlLeft', 'KeyS'] },
  { id: 'we-f', label: '查找', codes: ['ControlLeft', 'KeyF'] },
];

const winToolItems: FolderItem[] = [
  { id: 'wt-shot', label: '截图', codes: ['MetaLeft', 'ShiftLeft', 'KeyS'] },
  { id: 'wt-task', label: '任务管理', codes: ['ControlLeft', 'ShiftLeft', 'Escape'] },
  { id: 'wt-alt', label: '切应用', codes: ['AltLeft', 'Tab'] },
  { id: 'wt-close', label: '关窗', codes: ['AltLeft', 'F4'] },
  { id: 'wt-exp', label: '文件管理', codes: ['MetaLeft', 'KeyE'] },
  { id: 'wt-run', label: '运行', codes: ['MetaLeft', 'KeyR'] },
  { id: 'wt-ref', label: '刷新', codes: ['F5'] },
  { id: 'wt-txt', label: '短语', steps: [{ a: 'text', s: '12345' }] },
];

// Built-in 1:1 recreation of the user's UU Remote macOS screenshot preset:
// preserves exact muscle-memory zones (left Esc/所有桌面/左键/切览/方向盘/放大镜,
// central modifiers + letters + 录屏/内存/截图4/截图3/关窗/12345/;qw,
// right 右键/Back/Enter/键盘 + unobstructed 滚轮↑/中键/滚轮↓/hp/列表 clear of the right rail).
export const uuMacShot: Layout = {
  id: 'uu-mac-shot',
  name: 'Mac 截图同款',
  desc: '按截图还原全套键位 · 鼠标/滚轮/方向盘/放大镜/截图录屏/短语宏',
  cat: 'office',
  os: 'darwin',
  op: 0.84,
  preset: true,
  els: [
    // Left column & mouse / dpad / zoom
    button('us-esc', 0.072, 0.125, 48, 48, ['Esc', 'Escape']),
    button('us-alldesk', 0.075, 0.3, 52, 52, ['所有桌面', 'ControlLeft', 'ArrowUp']),
    element('us-lclick', 'button', 0.182, 0.175, 82, 82, undefined, { codes: ['Mouse0'] }),
    button('us-tabsw', 0.155, 0.375, 50, 50, ['切览', 'ControlLeft', 'Tab']),
    button('us-b', 0.208, 0.465, 46, 46, ['B', 'KeyB']),
    act('us-peek', 0.262, 0.45, 38, 38, 'peek'),
    button('us-c2', 0.258, 0.565, 46, 46, ['C', 'KeyC']),
    element('us-dpad', 'dpad', 0.165, 0.755, 132, 132, undefined, { mode: 'arrows' }),
    act('us-zoom', 0.072, 0.915, 44, 44, 'zoom'),

    // Left-center column
    button('us-space', 0.298, 0.21, 70, 70, ['Space', 'Space']),
    button('us-n', 0.338, 0.085, 48, 48, ['N', 'KeyN']),
    button('us-shift', 0.25, 0.34, 50, 50, ['Shift', 'ShiftLeft']),
    button('us-tab', 0.312, 0.36, 48, 48, ['Tab', 'Tab']),
    button('us-z', 0.324, 0.495, 46, 46, ['Z', 'KeyZ']),
    button('us-h', 0.316, 0.625, 46, 46, ['H', 'KeyH']),
    button('us-minus', 0.316, 0.77, 46, 46, ['-', 'Minus']),
    button('us-eq', 0.388, 0.815, 46, 46, ['=', 'Equal']),

    // Center-left modifiers & keys
    button('us-opt', 0.394, 0.13, 48, 48, ['Opt', 'AltLeft']),
    button('us-cmd', 0.372, 0.265, 48, 48, ['Cmd', 'MetaLeft']),
    button('us-c', 0.38, 0.39, 46, 46, ['C', 'KeyC']),
    button('us-closew', 0.39, 0.515, 48, 48, ['关窗', 'MetaLeft', 'KeyW']),
    button('us-d', 0.384, 0.65, 46, 46, ['D', 'KeyD']),

    // Center cluster
    button('us-r', 0.464, 0.17, 46, 46, ['R', 'KeyR']),
    button('us-v', 0.44, 0.3, 46, 46, ['V', 'KeyV']),
    button('us-ctrl', 0.444, 0.42, 48, 48, ['Ctrl', 'ControlLeft']),
    button('us-g', 0.448, 0.555, 46, 46, ['G', 'KeyG']),

    button('us-rec', 0.514, 0.072, 50, 50, ['录屏', 'MetaLeft', 'ShiftLeft', 'Digit5']),
    button('us-mem', 0.524, 0.225, 48, 48, ['内存', 'MetaLeft', 'AltLeft', 'Escape']),
    button('us-t', 0.502, 0.345, 46, 46, ['T', 'KeyT']),
    button('us-f', 0.504, 0.495, 46, 46, ['F', 'KeyF']),
    button('us-y', 0.556, 0.345, 46, 46, ['Y', 'KeyY']),
    button('us-s', 0.56, 0.475, 46, 46, ['S', 'KeyS']),

    // Center-right shortcuts, letters & text macros
    button('us-fn', 0.618, 0.13, 48, 48, ['Fn', 'F12']),
    button('us-del', 0.635, 0.265, 48, 48, ['Del', 'Delete']),
    button('us-u', 0.622, 0.395, 46, 46, ['U', 'KeyU']),
    button('us-s4', 0.672, 0.16, 52, 52, ['截图4', 'MetaLeft', 'ShiftLeft', 'Digit4']),
    button('us-s3', 0.708, 0.255, 50, 50, ['截图3', 'MetaLeft', 'ShiftLeft', 'Digit3']),
    button('us-a', 0.678, 0.365, 48, 48, ['A', 'KeyA']),
    button('us-e', 0.742, 0.35, 48, 48, ['E', 'KeyE']),
    macro('us-semi', 0.768, 0.475, 50, 50, ';qw', [{ a: 'text', s: ';qw' }]),
    macro('us-12345', 0.802, 0.36, 52, 52, '12345', [{ a: 'text', s: '12345' }]),

    // Right mouse + Back / Enter / Keyboard + unobstructed Scroll / Middle / hp / List
    element('us-rclick', 'button', 0.788, 0.165, 82, 82, undefined, { codes: ['Mouse1'] }),
    button('us-back', 0.874, 0.225, 48, 48, ['Back', 'Backspace']),
    button('us-enter', 0.86, 0.345, 48, 48, ['Enter', 'Enter']),
    act('us-kbd', 0.874, 0.465, 48, 48, 'keyboard'),

    // The 5 right-edge controls (moved cleanly left of the quick rail so nothing is covered!)
    element('us-wup', 'button', 0.874, 0.59, 40, 40, undefined, { codes: ['WheelUp'] }),
    element('us-mclick', 'button', 0.874, 0.705, 40, 40, undefined, { codes: ['Mouse2'] }),
    element('us-wdown', 'button', 0.874, 0.82, 40, 40, undefined, { codes: ['WheelDown'] }),
    macro('us-hp', 0.802, 0.76, 46, 46, 'hp', [{ a: 'text', s: 'hp' }]),
    element('us-list', 'folder', 0.802, 0.895, 44, 44, undefined, { fstyle: 'list', items: macToolItems }),
  ],
};

// UU-inspired flagship macOS productivity layout:
// - Semantic mouse L/R/M + scroll up/down icons, circular 4-way arrow wheel, magnifier zoom, keyboard & peek eye
// - Zero overlaps across 640×320..1024×600 and strictly clear of the right-edge quick rail
export const macPro: Layout = {
  id: 'mac-pro',
  name: 'Mac 效率全能',
  desc: 'UU 同款圆键 · 鼠标图形 + 方向盘 + 编辑轮盘 + 截图工具夹',
  cat: 'office',
  os: 'darwin',
  op: 0.88,
  preset: true,
  els: [
    button('mp-esc', 0.052, 0.14, 44, 44, ['Esc', 'Escape']),
    button('mp-alldesk', 0.052, 0.36, 46, 46, ['所有桌面', 'ControlLeft', 'ArrowUp']),
    element('mp-lclick', 'button', 0.155, 0.21, 56, 56, undefined, { codes: ['Mouse0'] }),
    button('mp-tabsw', 0.155, 0.43, 44, 44, ['切览', 'ControlLeft', 'Tab']),
    element('mp-dpad', 'dpad', 0.175, 0.74, 100, 100, undefined, { mode: 'arrows' }),
    act('mp-zoom', 0.048, 0.9, 44, 44, 'zoom'),

    button('mp-tab', 0.265, 0.14, 44, 44, ['Tab', 'Tab']),
    button('mp-closew', 0.265, 0.34, 44, 44, ['关窗', 'MetaLeft', 'KeyW']),
    act('mp-peek', 0.29, 0.53, 42, 42, 'peek'),

    button('mp-cmd', 0.305, 0.89, 44, 44, ['Cmd', 'MetaLeft']),
    button('mp-opt', 0.382, 0.89, 42, 42, ['Opt', 'AltLeft']),
    button('mp-ctrl', 0.458, 0.89, 42, 42, ['Ctrl', 'ControlLeft']),
    button('mp-shift', 0.535, 0.89, 44, 44, ['Shift', 'ShiftLeft']),
    button('mp-space', 0.635, 0.89, 66, 42, ['Space', 'Space'], { shape: 'round' }),

    element('mp-rclick', 'button', 0.755, 0.2, 56, 56, undefined, { codes: ['Mouse1'] }),
    button('mp-back', 0.755, 0.44, 44, 44, ['Back', 'Backspace']),
    button('mp-enter', 0.755, 0.65, 46, 46, ['Enter', 'Enter']),
    element('mp-editwheel', 'folder', 0.755, 0.87, 48, 48, '编辑', { fstyle: 'wheel', items: macEditItems }),

    element('mp-wup', 'button', 0.855, 0.14, 40, 40, undefined, { codes: ['WheelUp'] }),
    element('mp-mclick', 'button', 0.855, 0.31, 40, 40, undefined, { codes: ['Mouse2'] }),
    element('mp-wdown', 'button', 0.855, 0.48, 40, 40, undefined, { codes: ['WheelDown'] }),
    act('mp-kbd', 0.855, 0.66, 44, 44, 'keyboard'),
    element('mp-tools', 'folder', 0.855, 0.86, 44, 44, '工具', { fstyle: 'list', items: macToolItems }),
  ],
};

// Direct flat power-user macOS preset inspired by the screenshot's one-tap workflow,
// cleanly aligned with zero overlap and full clearance for the right quick rail.
export const macFull: Layout = {
  id: 'mac-full',
  name: 'Mac 桌面 · 高频直达',
  desc: '一键直达截图/录屏/关窗/短语宏/修饰键与常用字母',
  cat: 'office',
  os: 'darwin',
  op: 0.82,
  preset: true,
  els: [
    button('mf-esc', 0.052, 0.14, 42, 42, ['Esc', 'Escape']),
    button('mf-alldesk', 0.052, 0.35, 44, 44, ['所有桌面', 'ControlLeft', 'ArrowUp']),
    element('mf-lclick', 'button', 0.145, 0.2, 52, 52, undefined, { codes: ['Mouse0'] }),
    button('mf-tabsw', 0.145, 0.42, 42, 42, ['切览', 'ControlLeft', 'Tab']),
    element('mf-dpad', 'dpad', 0.168, 0.74, 96, 96, undefined, { mode: 'arrows' }),
    act('mf-zoom', 0.048, 0.9, 42, 42, 'zoom'),

    // Top row: quick system/capture actions
    button('mf-space', 0.245, 0.14, 46, 42, ['Space', 'Space']),
    button('mf-tab', 0.33, 0.14, 42, 42, ['Tab', 'Tab']),
    button('mf-rec', 0.415, 0.14, 42, 42, ['录屏', 'MetaLeft', 'ShiftLeft', 'Digit5']),
    button('mf-s4', 0.5, 0.14, 42, 42, ['截图4', 'MetaLeft', 'ShiftLeft', 'Digit4']),
    button('mf-s3', 0.585, 0.14, 42, 42, ['截图3', 'MetaLeft', 'ShiftLeft', 'Digit3']),
    button('mf-del', 0.67, 0.14, 42, 42, ['Del', 'Delete']),

    // Second row: modifiers + frequent IDE shortcuts
    button('mf-shift', 0.245, 0.34, 42, 42, ['Shift', 'ShiftLeft']),
    button('mf-cmd', 0.33, 0.34, 42, 42, ['Cmd', 'MetaLeft']),
    button('mf-opt', 0.415, 0.34, 42, 42, ['Opt', 'AltLeft']),
    button('mf-ctrl', 0.5, 0.34, 42, 42, ['Ctrl', 'ControlLeft']),
    button('mf-close', 0.585, 0.34, 42, 42, ['关窗', 'MetaLeft', 'KeyW']),
    macro('mf-phrase', 0.67, 0.34, 44, 42, '12345', [{ a: 'text', s: '12345' }]),

    // Third row: core edit letters & peek
    act('mf-peek', 0.245, 0.505, 40, 40, 'peek'),
    button('mf-c', 0.33, 0.53, 40, 40, ['C', 'KeyC']),
    button('mf-v', 0.415, 0.53, 40, 40, ['V', 'KeyV']),
    button('mf-z', 0.5, 0.53, 40, 40, ['Z', 'KeyZ']),
    button('mf-a', 0.585, 0.53, 40, 40, ['A', 'KeyA']),
    button('mf-s', 0.67, 0.53, 40, 40, ['S', 'KeyS']),

    // Bottom row: secondary frequent letters + symbols
    button('mf-f', 0.33, 0.72, 40, 40, ['F', 'KeyF']),
    button('mf-r', 0.415, 0.72, 40, 40, ['R', 'KeyR']),
    button('mf-t', 0.5, 0.72, 40, 40, ['T', 'KeyT']),
    button('mf-e', 0.585, 0.72, 40, 40, ['E', 'KeyE']),
    button('mf-n', 0.67, 0.72, 40, 40, ['N', 'KeyN']),

    button('mf-minus', 0.33, 0.9, 40, 40, ['-', 'Minus']),
    button('mf-eq', 0.415, 0.9, 40, 40, ['=', 'Equal']),
    button('mf-copy', 0.5, 0.9, 42, 40, ['复制', 'MetaLeft', 'KeyC']),
    button('mf-paste', 0.585, 0.9, 42, 40, ['粘贴', 'MetaLeft', 'KeyV']),
    button('mf-undo', 0.67, 0.9, 42, 40, ['撤销', 'MetaLeft', 'KeyZ']),

    // Right cluster (strictly clear of right rail)
    element('mf-rclick', 'button', 0.765, 0.2, 52, 52, undefined, { codes: ['Mouse1'] }),
    button('mf-back', 0.765, 0.44, 44, 44, ['Back', 'Backspace']),
    button('mf-enter', 0.765, 0.66, 46, 46, ['Enter', 'Enter']),
    element('mf-sw', 'switch', 0.765, 0.88, 44, 44, '全能', { to: 'mac-pro' }),

    element('mf-wup', 'button', 0.86, 0.14, 40, 40, undefined, { codes: ['WheelUp'] }),
    element('mf-mclick', 'button', 0.86, 0.31, 40, 40, undefined, { codes: ['Mouse2'] }),
    element('mf-wdown', 'button', 0.86, 0.48, 40, 40, undefined, { codes: ['WheelDown'] }),
    act('mf-kbd', 0.86, 0.66, 44, 44, 'keyboard'),
    act('mf-ime', 0.86, 0.86, 44, 44, 'ime'),
  ],
};

// UU-inspired Windows productivity layout
export const winPro: Layout = {
  id: 'win-pro',
  name: 'Windows 办公全能',
  desc: 'Windows 键鼠图形 + 右键模式 + 编辑轮盘 + 系统功能夹',
  cat: 'office',
  os: 'windows',
  op: 0.88,
  preset: true,
  els: [
    button('wp-esc', 0.052, 0.14, 44, 44, ['Esc', 'Escape']),
    button('wp-taskv', 0.052, 0.36, 46, 46, ['任务视图', 'MetaLeft', 'Tab']),
    element('wp-lclick', 'button', 0.155, 0.21, 56, 56, undefined, { codes: ['Mouse0'] }),
    button('wp-alttab', 0.155, 0.43, 44, 44, ['切窗', 'AltLeft', 'Tab']),
    element('wp-dpad', 'dpad', 0.175, 0.74, 100, 100, undefined, { mode: 'arrows' }),
    act('wp-zoom', 0.048, 0.9, 44, 44, 'zoom'),

    button('wp-tab', 0.265, 0.14, 44, 44, ['Tab', 'Tab']),
    act('wp-rmode', 0.265, 0.34, 44, 44, 'rmode'),
    act('wp-peek', 0.29, 0.53, 42, 42, 'peek'),

    button('wp-ctrl', 0.305, 0.89, 44, 44, ['Ctrl', 'ControlLeft']),
    button('wp-win', 0.382, 0.89, 42, 42, ['Win', 'MetaLeft']),
    button('wp-alt', 0.458, 0.89, 42, 42, ['Alt', 'AltLeft']),
    button('wp-shift', 0.535, 0.89, 44, 44, ['Shift', 'ShiftLeft']),
    button('wp-space', 0.635, 0.89, 66, 42, ['Space', 'Space'], { shape: 'round' }),

    element('wp-rclick', 'button', 0.755, 0.2, 56, 56, undefined, { codes: ['Mouse1'] }),
    button('wp-back', 0.755, 0.44, 44, 44, ['Back', 'Backspace']),
    button('wp-enter', 0.755, 0.65, 46, 46, ['Enter', 'Enter']),
    element('wp-editwheel', 'folder', 0.755, 0.87, 48, 48, '编辑', { fstyle: 'wheel', items: winEditItems }),

    element('wp-wup', 'button', 0.855, 0.14, 40, 40, undefined, { codes: ['WheelUp'] }),
    element('wp-mclick', 'button', 0.855, 0.31, 40, 40, undefined, { codes: ['Mouse2'] }),
    element('wp-wdown', 'button', 0.855, 0.48, 40, 40, undefined, { codes: ['WheelDown'] }),
    act('wp-kbd', 0.855, 0.66, 44, 44, 'keyboard'),
    element('wp-tools', 'folder', 0.855, 0.86, 44, 44, '系统', { fstyle: 'list', items: winToolItems }),
  ],
};

// Two thumbs, two index fingers and the right middle finger. Positions are
// checked against the session dock and floating menu at 640 × 320 and above.
export const cod23: Layout = {
  id: 'cod23-five',
  name: 'COD23 · 五指',
  desc: '横屏五指 FPS 键鼠布局，左食指开镜冲刺、右食指开火',
  cat: 'game',
  op: 0.82,
  preset: true,
  els: [
    element('cod-move', 'stick', 0.19, 0.73, 128, 128, '移动', { mode: 'wasd' }),
    element('cod-look', 'look', 0.645, 0.649, 248, 124, '滑动瞄准', { op: 0.55, sens: 1 }),
    button('cod-ads', 0.145, 0.285, 78, 46, ['开镜', 'Mouse1'], { shape: 'round' }),
    button('cod-fire', 0.874, 0.285, 84, 46, ['开火', 'Mouse0'], { shape: 'round' }),
    button('cod-run', 0.19, 0.445, 62, 42, ['冲刺', 'ShiftLeft'], { shape: 'round' }),
    button('cod-jump', 0.924, 0.46, 68, 46, ['跳跃', 'Space'], { shape: 'round' }),
    button('cod-crouch', 0.924, 0.64, 68, 46, ['蹲／滑', 'KeyC'], { shape: 'round' }),
    button('cod-prone', 0.924, 0.82, 68, 46, ['趴／扑', 'ControlLeft'], { shape: 'round' }),
    ...([
      ['战术', 'KeyQ'], ['致命', 'KeyG'], ['战绩', 'Tab'], ['主武', 'Digit1'], ['副武', 'Digit2'], ['地图', 'KeyM'], ['菜单', 'Escape'],
    ] as Binding[]).map((binding, i) => button(`cod-top-${i}`, 0.25 + 0.079 * i, 0.285, 43, 42, binding)),
    ...([
      ['互动', 'KeyF'], ['换弹', 'KeyR'], ['近战', 'KeyV'], ['升级', 'KeyX'], ['火力', 'KeyB'],
    ] as Binding[]).map((binding, i) => button(`cod-bottom-${i}`, 0.39 + 0.101 * i, 0.928, 52, 40, binding)),
  ],
};

const alphabet: Binding[][] = [
  [...'QWERTYUIOP'].map((key) => [key, `Key${key}`]),
  [...[...'ASDFGHJKL'].map((key): Binding => [key, `Key${key}`]), ['退格', 'Backspace']],
  [...[...'ZXCVBNM'].map((key): Binding => [key, `Key${key}`]), [',', 'Comma'], ['.', 'Period'], ['回车', 'Enter']],
];

export const officePro: Layout = {
  id: 'office-pro',
  name: 'Mac 办公 · 全字母',
  desc: '左右分体 A–Z 全字母 + 修饰键 + 中央触控区',
  cat: 'office',
  os: 'darwin',
  op: 0.86,
  preset: true,
  els: [
    ...strip('office-edit', 0.275, [
      cmd('剪切', 'KeyX'), cmd('复制', 'KeyC'), cmd('粘贴', 'KeyV'), cmd('撤销', 'KeyZ'),
      cmd('重做', 'ShiftLeft', 'KeyZ'), cmd('全选', 'KeyA'), cmd('查找', 'KeyF'), cmd('保存', 'KeyS'),
      cmd('地址', 'KeyL'), cmd('新标签', 'KeyT'), cmd('重开', 'ShiftLeft', 'KeyT'),
    ]),
    ...strip('office-nav', 0.432, [
      ['Ctrl', 'ControlLeft'], ['⌥', 'AltLeft'], ['⌘', 'MetaLeft'], ['⇧', 'ShiftLeft'],
      ['Esc', 'Escape'], ['Tab', 'Tab'], ['右键', 'Mouse1'],
      ['←', 'ArrowLeft'], ['↑', 'ArrowUp'], ['↓', 'ArrowDown'], ['→', 'ArrowRight'],
    ]),
    ...alphabet.flatMap((row, j) => row.map((binding, i) => {
      const x = i < 5 ? 0.07 + 0.076 * i : 0.626 + 0.076 * (i - 5);
      return button(`office-letter-${j}-${i}`, x, 0.582 + 0.157 * j, 42, 42, binding);
    })),
    button('office-space', 0.5, 0.896, 102, 42, ['空格', 'Space'], { shape: 'round' }),
    element('office-more', 'switch', 0.957, 0.275, 42, 42, '更多', { to: 'office-pro-nav' }),
  ],
};

export const officeNav: Layout = {
  id: 'office-pro-nav',
  name: 'Mac 办公 · 系统与浏览',
  desc: '浏览器标签、调度中心、截图与文件操作全覆盖',
  cat: 'office',
  os: 'darwin',
  op: 0.86,
  preset: true,
  els: [
    ...strip('nav-tabs', 0.275, [
      cmd('新标签', 'KeyT'), cmd('关标签', 'KeyW'), cmd('重开', 'ShiftLeft', 'KeyT'),
      ['上标签', 'ControlLeft', 'ShiftLeft', 'Tab'], ['下标签', 'ControlLeft', 'Tab'],
      cmd('后退', 'BracketLeft'), cmd('前进', 'BracketRight'), cmd('刷新', 'KeyR'),
      cmd('地址', 'KeyL'), cmd('查找', 'KeyF'), cmd('书签', 'KeyD'),
    ]),
    ...strip('nav-system', 0.432, [
      cmd('聚焦', 'Space'), cmd('切应用', 'Tab'), cmd('切窗', 'Backquote'), ['调度', 'ControlLeft', 'ArrowUp'],
      ['左桌面', 'ControlLeft', 'ArrowLeft'], ['右桌面', 'ControlLeft', 'ArrowRight'], cmd('最小化', 'KeyM'),
      cmd('隐藏', 'KeyH'), ['全屏', 'ControlLeft', 'MetaLeft', 'KeyF'], cmd('设置', 'Comma'),
      ['工具', 'MetaLeft', 'AltLeft', 'KeyI'],
    ]),
    ...strip('nav-files', 0.75, [
      cmd('新窗口', 'KeyN'), cmd('无痕', 'ShiftLeft', 'KeyN'), cmd('打开', 'KeyO'), cmd('打印', 'KeyP'),
      cmd('历史', 'KeyY'), cmd('放大', 'Equal'), cmd('缩小', 'Minus'), cmd('原倍率', 'Digit0'),
      cmd('截全屏', 'ShiftLeft', 'Digit3'), cmd('截区域', 'ShiftLeft', 'Digit4'), cmd('截图栏', 'ShiftLeft', 'Digit5'),
    ]),
    ...strip('nav-keys', 0.91, [
      ['Esc', 'Escape'], ['页上', 'PageUp'], ['页下', 'PageDown'], cmd('页首', 'ArrowUp'), cmd('页末', 'ArrowDown'),
      ['拖选', 'Mouse0'], ['右键', 'Mouse1'], ['退格', 'Backspace'], ['删除', 'Delete'], ['空格', 'Space'], ['回车', 'Enter'],
    ]),
    element('nav-back', 'switch', 0.957, 0.275, 42, 42, '字母', { to: 'office-pro' }),
  ],
};
