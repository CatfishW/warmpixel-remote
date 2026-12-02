// Binary input messages — see internal/host/input.go.
import { HID } from './keys.ts';

export enum MotionKind { Absolute = 1, Relative = 2, Wheel = 3 }

const clamp16 = (v: number) => Math.max(0, Math.min(65535, Math.round(v * 65535)));
const i16 = (v: number) => Math.max(-32768, Math.min(32767, Math.round(v)));

export function absMove(nx: number, ny: number): Uint8Array {
  const b = new Uint8Array(5), v = new DataView(b.buffer);
  b[0] = 0x01; v.setUint16(1, clamp16(nx), true); v.setUint16(3, clamp16(ny), true);
  return b;
}
export function relMove(dx: number, dy: number): Uint8Array {
  const b = new Uint8Array(5), v = new DataView(b.buffer);
  b[0] = 0x02; v.setInt16(1, i16(dx), true); v.setInt16(3, i16(dy), true);
  return b;
}
export function wheel(dx: number, dy: number): Uint8Array {
  const b = new Uint8Array(5), v = new DataView(b.buffer);
  b[0] = 0x03; v.setInt16(1, i16(dx), true); v.setInt16(3, i16(dy), true);
  return b;
}
/** btn: 0 left, 1 right, 2 middle, 3 back, 4 forward */
export function button(btn: number, down: boolean, pos?: [number, number]): Uint8Array {
  const b = new Uint8Array(8), v = new DataView(b.buffer);
  b[0] = 0x10; b[1] = btn; b[2] = down ? 1 : 0; b[3] = pos ? 1 : 0;
  if (pos) { v.setUint16(4, clamp16(pos[0]), true); v.setUint16(6, clamp16(pos[1]), true); }
  return b;
}
export function keyHID(hid: number, down: boolean): Uint8Array {
  const b = new Uint8Array(4), v = new DataView(b.buffer);
  b[0] = 0x11; v.setUint16(1, hid, true); b[3] = down ? 1 : 0;
  return b;
}
export function key(code: string, down: boolean): Uint8Array | null {
  const h = HID[code];
  return h ? keyHID(h, down) : null;
}
export function text(s: string): Uint8Array {
  const t = new TextEncoder().encode(s);
  const b = new Uint8Array(1 + t.length);
  b[0] = 0x12; b.set(t, 1);
  return b;
}
export const releaseAll = () => new Uint8Array([0x13]);
/** Press codes in order, release in reverse (e.g. ['ControlLeft','AltLeft','Delete']). */
export function combo(codes: string[]): Uint8Array {
  const hids = codes.map((c) => HID[c]).filter(Boolean).slice(0, 8);
  const b = new Uint8Array(2 + hids.length * 2), v = new DataView(b.buffer);
  b[0] = 0x14; b[1] = hids.length;
  hids.forEach((h, i) => v.setUint16(2 + i * 2, h, true));
  return b;
}
/** Mouse button index from a DOM MouseEvent.button. */
export const domButton = (b: number) => [0, 2, 1, 3, 4][b] ?? 0;
