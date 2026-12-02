// Input engine shared by every touch surface: reference-counted key/button
// state (so a stick and a button can both hold W), relative-motion and wheel
// accumulators that keep sub-pixel remainders, macros, turbo and haptics.
import * as P from '../input/proto.ts';
import type { Step } from './types.ts';

/** The subset of RemoteSession the touch layer uses (the lab passes a mock). */
export interface Sess extends EventTarget {
  hostId: string;
  hello?: any;
  motion(kind: P.MotionKind, x: number, y: number): void;
  input(b: Uint8Array | null): void;
}

const MOUSE = /^Mouse([0-4])$/;
const WHEEL: Record<string, [number, number]> = { WheelUp: [0, -100], WheelDown: [0, 100], WheelLeft: [-100, 0], WheelRight: [100, 0] };

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Keys {
  held = new Map<string, number>();
  constructor(
    public s: Sess,
    private hapticOn: () => boolean,
  ) {}

  buzz(ms = 8) {
    if (!this.hapticOn()) return;
    const ua = (navigator as any).userActivation;
    if (ua && !ua.hasBeenActive) return; // Chrome blocks (and logs) vibrate before the first real tap
    (navigator as any).vibrate?.(ms);
  }

  private raw(code: string, down: boolean, pos?: [number, number]) {
    const m = MOUSE.exec(code);
    if (m) return this.s.input(P.button(+m[1], down, pos));
    this.s.input(P.key(code, down));
  }

  isHeld(code: string) {
    return (this.held.get(code) || 0) > 0;
  }

  down(code: string, pos?: [number, number]) {
    const w = WHEEL[code];
    if (w) return void this.s.motion(P.MotionKind.Wheel, w[0], w[1]);
    const n = this.held.get(code) || 0;
    this.held.set(code, n + 1);
    if (n === 0) this.raw(code, true, pos);
  }

  up(code: string, pos?: [number, number]) {
    if (WHEEL[code]) return;
    const n = this.held.get(code) || 0;
    if (n <= 0) return;
    if (n === 1) {
      this.held.delete(code);
      this.raw(code, false, pos);
    } else this.held.set(code, n - 1);
  }

  press(codes: string[] | undefined, pos?: [number, number]) {
    codes?.forEach((c) => this.down(c, pos));
  }
  release(codes: string[] | undefined, pos?: [number, number]) {
    if (!codes) return;
    for (let i = codes.length - 1; i >= 0; i--) this.up(codes[i], pos);
  }

  /** Press then release after `hold` ms (0 = back-to-back). */
  async tap(codes: string[] | undefined, hold = 0) {
    if (!codes?.length) return;
    this.press(codes);
    if (hold) await sleep(hold);
    this.release(codes);
  }

  /** Release everything this engine holds (and optionally ask the host to drop all state). */
  releaseAll(hostToo = false) {
    const codes = [...this.held.keys()].reverse();
    this.held.clear();
    for (const c of codes) this.raw(c, false);
    if (hostToo) this.s.input(P.releaseAll());
  }
}

/** Sub-pixel accumulator for relative mouse motion (game look). */
export class Rel {
  private ax = 0;
  private ay = 0;
  constructor(private s: Sess) {}
  send(dx: number, dy: number) {
    this.ax += dx;
    this.ay += dy;
    const ix = Math.trunc(this.ax),
      iy = Math.trunc(this.ay);
    if (!ix && !iy) return;
    this.ax -= ix;
    this.ay -= iy;
    this.s.motion(P.MotionKind.Relative, Math.max(-32000, Math.min(32000, ix)), Math.max(-32000, Math.min(32000, iy)));
  }
}

/** Sub-pixel accumulator for wheel deltas (DOM pixel units, ~100 per notch). */
export class Wheel {
  private ax = 0;
  private ay = 0;
  constructor(private s: Sess) {}
  send(dx: number, dy: number) {
    this.ax += dx;
    this.ay += dy;
    const ix = Math.trunc(this.ax),
      iy = Math.trunc(this.ay);
    if (!ix && !iy) return;
    this.ax -= ix;
    this.ay -= iy;
    this.s.motion(P.MotionKind.Wheel, ix, iy);
  }
}

/** Run a macro; returns a cancel function that also releases whatever the macro still holds. */
export function runMacro(keys: Keys, steps: Step[], done?: () => void): () => void {
  let dead = false;
  const mine: string[] = [];
  const drop = (c: string) => {
    const i = mine.lastIndexOf(c);
    if (i >= 0) mine.splice(i, 1);
  };
  (async () => {
    for (const st of steps.slice(0, 200)) {
      if (dead) return;
      if (st.a === 'wait') await sleep(Math.max(0, Math.min(10000, st.ms)));
      else if (st.a === 'text') st.s && keys.s.input(P.text(st.s));
      else if (st.a === 'down') {
        keys.down(st.c);
        mine.push(st.c);
      } else if (st.a === 'up') {
        if (mine.includes(st.c)) {
          keys.up(st.c);
          drop(st.c);
        }
      } else {
        keys.down(st.c);
        mine.push(st.c);
        await sleep(18); // some games poll key state once per frame
        if (dead) return;
        keys.up(st.c);
        drop(st.c);
      }
    }
    if (!dead) {
      // never leave a key stuck because a macro forgot its "up"
      mine
        .splice(0)
        .reverse()
        .forEach((c) => keys.up(c));
      dead = true;
      done?.();
    }
  })();
  return () => {
    if (dead) return;
    dead = true;
    mine
      .splice(0)
      .reverse()
      .forEach((c) => keys.up(c));
    done?.();
  };
}

/** Turbo (连发): tap `codes` at `rate` Hz until stopped. */
export function runTurbo(keys: Keys, codes: string[], rate: number): () => void {
  const period = 1000 / Math.max(1, Math.min(30, rate || 10));
  const hold = Math.max(10, Math.min(40, period / 2));
  let down = false;
  let t1 = 0;
  const tick = () => {
    keys.press(codes);
    down = true;
    t1 = window.setTimeout(() => {
      keys.release(codes);
      down = false;
    }, hold);
  };
  tick();
  const iv = window.setInterval(tick, period);
  return () => {
    clearInterval(iv);
    clearTimeout(t1);
    if (down) keys.release(codes);
    down = false;
  };
}
