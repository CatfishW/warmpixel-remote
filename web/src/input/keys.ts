// KeyboardEvent.code -> USB HID usage (page 7). Mirrors internal/native/keymap.go.
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const HID: Record<string, number> = {};
for (let i = 0; i < 26; i++) HID['Key' + letters[i]] = 0x04 + i;
for (let i = 1; i <= 9; i++) HID['Digit' + i] = 0x1e + i - 1;
HID.Digit0 = 0x27;
Object.assign(HID, {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
  BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35,
  Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39,
  PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49, Home: 0x4a, PageUp: 0x4b, Delete: 0x4c,
  End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
  NumLock: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56, NumpadAdd: 0x57,
  NumpadEnter: 0x58, NumpadDecimal: 0x63, IntlBackslash: 0x64, ContextMenu: 0x65, NumpadEqual: 0x67,
  AudioVolumeMute: 0x7f, AudioVolumeUp: 0x80, AudioVolumeDown: 0x81,
  IntlRo: 0x87, KanaMode: 0x88, IntlYen: 0x89, Convert: 0x8a, NonConvert: 0x8b, Lang1: 0x90, Lang2: 0x91,
  ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
  ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
});
for (let i = 1; i <= 12; i++) HID['F' + i] = 0x3a + i - 1;
for (let i = 13; i <= 24; i++) HID['F' + i] = 0x68 + i - 13;
for (let i = 1; i <= 9; i++) HID['Numpad' + i] = 0x59 + i - 1;
HID.Numpad0 = 0x62;

/** Friendly labels for the key picker / touch buttons. */
export const KEY_LABEL: Record<string, string> = {
  ControlLeft: 'Ctrl', ShiftLeft: 'Shift', AltLeft: 'Alt', MetaLeft: 'Win/⌘', ControlRight: 'RCtrl',
  ShiftRight: 'RShift', AltRight: 'RAlt', MetaRight: 'RWin', Escape: 'Esc', Backspace: '⌫', Enter: 'Enter',
  Space: 'Space', Tab: 'Tab', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Delete: 'Del',
  CapsLock: 'Caps', PageUp: 'PgUp', PageDown: 'PgDn', PrintScreen: 'PrtSc', Backquote: '`', Minus: '-',
  Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',',
  Period: '.', Slash: '/', Insert: 'Ins', Home: 'Home', End: 'End', ContextMenu: 'Menu',
};
export function keyLabel(code: string): string {
  if (KEY_LABEL[code]) return KEY_LABEL[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return 'Num' + code.slice(6);
  return code;
}
