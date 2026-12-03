import type { El, Kind, Layout } from './types.ts';

function element(id: string, k: Kind, x: number, y: number, w: number, h: number, label: string, options: Partial<El> = {}): El {
  return { id, k, x, y, w, h, label, ...options };
}

type Binding = readonly [label: string, ...codes: string[]];
const cmd = (label: string, ...codes: string[]): Binding => [label, 'MetaLeft', ...codes];
const button = (id: string, x: number, y: number, w: number, h: number, [label, ...codes]: Binding, options: Partial<El> = {}) =>
  element(id, 'button', x, y, w, h, label, { codes, ...options });
const strip = (id: string, y: number, bindings: readonly Binding[]) =>
  bindings.map((binding, i) => button(`${id}-${i}`, 0.132 + 0.075 * i, y, 42, 42, binding));

// Two thumbs, two index fingers and the right middle finger. Positions are
// checked against the session dock and floating menu at 640 × 320 and above.
export const cod23: Layout = {
  id: 'cod23-five',
  name: 'COD23 · 五指',
  op: 0.82,
  preset: true,
  els: [
    element('cod-move', 'stick', 0.19, 0.73, 128, 128, '移动', { mode: 'wasd' }),
    element('cod-look', 'look', 0.645, 0.649, 248, 124, '滑动瞄准', { op: 0.55, sens: 1 }),
    button('cod-ads', 0.145, 0.285, 78, 46, ['开镜', 'Mouse1']),
    button('cod-fire', 0.874, 0.285, 84, 46, ['开火', 'Mouse0']),
    button('cod-run', 0.19, 0.445, 62, 42, ['冲刺', 'ShiftLeft']),
    button('cod-jump', 0.924, 0.46, 68, 46, ['跳跃', 'Space']),
    button('cod-crouch', 0.924, 0.64, 68, 46, ['蹲／滑', 'KeyC']),
    button('cod-prone', 0.924, 0.82, 68, 46, ['趴／扑', 'ControlLeft']),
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
  name: 'Mac 办公 · 进阶',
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
    button('office-space', 0.5, 0.896, 102, 42, ['空格', 'Space']),
    element('office-more', 'switch', 0.957, 0.275, 42, 42, '更多', { to: 'office-pro-nav' }),
  ],
};

export const officeNav: Layout = {
  id: 'office-pro-nav',
  name: 'Mac 办公 · 系统与浏览',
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
