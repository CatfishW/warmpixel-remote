// Background gestures (anything not on a key element): trackpad / direct touch /
// game look, two-finger scroll with inertia, pinch-zoom + pan, three-finger swipe.
import * as P from '../input/proto.ts';
import type { ViewPrefs } from '../store.ts';
import type { VideoGeom } from '../ui/SessionView.tsx';
import { Rel, Wheel, type Keys, type Sess } from './engine.ts';
import { clamp } from './types.ts';

type Ref<T> = { current: T };
const fit = (v: number, a: number, b: number) => clamp(v, Math.min(a, b), Math.max(a, b));

/** Pinch-zoom of the remote picture via a CSS transform on the <video>. */
export class Zoom {
  z = 1;
  tx = 0;
  ty = 0;
  /** px hidden at the bottom (virtual keyboard) — the picture may be panned above it */
  pad = 0;
  private b0: VideoGeom | null = null;
  constructor(
    private video: Ref<HTMLVideoElement | null>,
    private remeasure: () => void,
    private geom: Ref<VideoGeom>,
    private onChange: (z: number) => void,
  ) {}

  private view() {
    const v = this.video.current;
    const surface = v?.closest<HTMLElement>('.video-surface');
    return { W: surface?.clientWidth || v?.clientWidth || innerWidth, H: Math.max(1, (surface?.clientHeight || v?.clientHeight || innerHeight) - this.pad) };
  }
  /** Unzoomed picture rect (measured while the transform is identity). */
  base(): VideoGeom {
    if (!this.b0) {
      this.remeasure();
      this.b0 = { ...this.geom.current };
    }
    return this.b0;
  }
  get active() {
    return this.z > 1.001 || Math.abs(this.tx) > 0.5 || Math.abs(this.ty) > 0.5;
  }
  set(z: number, tx: number, ty: number) {
    const b = this.base();
    const { W, H } = this.view();
    z = clamp(z, 1, 4);
    tx = fit(tx, -z * b.x, W - z * (b.x + b.w));
    ty = fit(ty, -z * b.y, H - z * (b.y + b.h));
    const zc = Math.abs(z - this.z) > 0.001;
    this.z = z;
    this.tx = tx;
    this.ty = ty;
    this.apply();
    if (zc) this.onChange(z);
  }
  private apply() {
    const v = this.video.current;
    if (!v) return;
    const b = this.b0;
    if (!this.active) {
      v.style.transform = '';
      this.b0 = null;
      this.remeasure();
      return;
    }
    v.style.transformOrigin = '0 0';
    v.style.transform = `translate3d(${this.tx}px, ${this.ty}px, 0) scale(${this.z})`;
    this.remeasure();
    // exact even for scale "1:1", where the session's measure ignores transforms
    if (b) this.geom.current = { x: this.tx + this.z * b.x, y: this.ty + this.z * b.y, w: this.z * b.w, h: this.z * b.h };
  }
  pan(dx: number, dy: number) {
    this.set(this.z, this.tx + dx, this.ty + dy);
  }
  reset() {
    this.set(1, 0, 0);
  }
  /** Cycle zoom steps (1× → 1.75× → 2.5× → 1×) around a focal point in client px. */
  cycle(fx?: number, fy?: number): number {
    const next = this.z < 1.35 ? 1.75 : this.z < 2.2 ? 2.5 : 1;
    if (next === 1) {
      this.reset();
      return 1;
    }
    const b = this.base();
    const { W, H } = this.view();
    const cx = fx ?? b.x + b.w / 2;
    const cy = fy ?? b.y + b.h / 2;
    const ux = (cx - this.tx) / this.z;
    const uy = (cy - this.ty) / this.z;
    this.set(next, W / 2 - next * ux, H / 2 - next * uy);
    return this.z;
  }
  setPad(px: number) {
    if (Math.abs(px - this.pad) < 1) return;
    this.pad = px;
    this.set(this.z, this.tx, this.ty);
  }
  /** Drop everything (viewport resized / unmount). */
  invalidate() {
    const v = this.video.current;
    if (v) v.style.transform = '';
    const zc = this.z !== 1;
    this.z = 1;
    this.tx = this.ty = 0;
    this.b0 = null;
    this.remeasure();
    if (zc) this.onChange(1);
  }
  /** Pan so that client point (cx, cy) stays `m` px inside the visible area. */
  ensureVisible(cx: number, cy: number, m = 40) {
    const { W, H } = this.view();
    let dx = 0,
      dy = 0;
    if (cx < m) dx = m - cx;
    else if (cx > W - m) dx = W - m - cx;
    if (cy < m) dy = m - cy;
    else if (cy > H - m) dy = H - m - cy;
    if (dx || dy) this.pan(dx, dy);
  }
}

export interface PadCtx {
  s: Sess;
  keys: Keys;
  geom: Ref<VideoGeom>;
  zoom: Zoom;
  prefs: () => ViewPrefs;
  /** cursor estimate changed */
  onCursor: () => void;
  toggleKbd: (show?: boolean) => void;
  flash: (x: number, y: number, kind: 'tap' | 'long' | 'two') => void;
  /** a click was sent — release one-shot sticky modifiers */
  afterClick: () => void;
  /** when true, primary taps/drags emit right mouse button (UU 右键点击模式) */
  rightMode?: () => boolean;
}

interface Pt {
  x0: number;
  y0: number;
  x: number;
  y: number;
  t0: number;
  game: boolean;
  moved: boolean;
}
type Phase = 'idle' | 'one' | 'drag' | 'two' | 'scroll' | 'pinch' | 'three' | 'done';

const TAP_MS = 300;
const LONG_MS = 480;
const WHEEL_K = 2.2;

export class Pad {
  pts = new Map<number, Pt>();
  phase: Phase = 'idle';
  /** estimated remote cursor (0..1 of the picture) */
  cur: [number, number] = [0.5, 0.5];
  lastLocal = 0;
  private moved = false;
  private tapDrag = false;
  private lastTap = { t: 0, x: 0, y: 0 };
  private longT = 0;
  private dragBtn = 0;
  private dragging = false;
  private primary = -1;
  private vel = 0;
  private lastMoveT = 0;
  private t2 = 0;
  private c0 = { x: 0, y: 0 };
  private cl = { x: 0, y: 0 };
  private d0 = 1;
  private z0 = 1;
  private u = { x: 0, y: 0 };
  private hist: { t: number; x: number; y: number }[] = [];
  private inertia = 0;
  private pendingRC = 0;
  private rel: Rel;
  private wheel: Wheel;

  constructor(private c: PadCtx) {
    this.rel = new Rel(c.s);
    this.wheel = new Wheel(c.s);
  }

  private mode() {
    return this.c.prefs().touchMode || 'trackpad';
  }
  /** Client px → picture-normalised; null when outside the picture (unless clamped). */
  norm(x: number, y: number, clampIt = false): [number, number] | null {
    const g = this.c.geom.current;
    const nx = (x - g.x) / g.w,
      ny = (y - g.y) / g.h;
    if (clampIt) return [clamp(nx, 0, 1), clamp(ny, 0, 1)];
    return nx < 0 || ny < 0 || nx > 1 || ny > 1 ? null : [nx, ny];
  }
  cursorClient(): [number, number] {
    const g = this.c.geom.current;
    return [g.x + this.cur[0] * g.w, g.y + this.cur[1] * g.h];
  }
  private centroid() {
    let x = 0,
      y = 0;
    for (const p of this.pts.values()) {
      x += p.x;
      y += p.y;
    }
    const n = this.pts.size || 1;
    return { x: x / n, y: y / n };
  }
  private spread() {
    const [a, b] = [...this.pts.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 1;
  }

  down(e: PointerEvent) {
    this.stopInertia();
    const now = performance.now();
    const mode = this.mode();
    const p: Pt = { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: now, game: mode === 'game', moved: false };
    this.pts.set(e.pointerId, p);
    if (p.game) return; // every finger looks independently
    const n = [...this.pts.values()].filter((q) => !q.game).length;
    if (n === 1) {
      this.phase = 'one';
      this.primary = e.pointerId;
      this.moved = false;
      this.vel = 0;
      this.lastMoveT = now;
      this.tapDrag = mode === 'trackpad' && now - this.lastTap.t < 320 && Math.hypot(e.clientX - this.lastTap.x, e.clientY - this.lastTap.y) < 56;
      if (mode === 'direct') {
        const q = this.norm(e.clientX, e.clientY);
        if (q) this.setCur(q);
      }
      clearTimeout(this.longT);
      this.longT = window.setTimeout(() => this.longPress(), LONG_MS);
    } else if (n === 2) {
      clearTimeout(this.longT);
      if (this.phase === 'drag') return; // extra finger while dragging: ignore
      this.phase = 'two';
      this.t2 = now;
      this.c0 = this.cl = this.centroid();
      this.d0 = this.spread();
      this.hist = [];
    } else if (n === 3) {
      if (this.phase === 'drag') return;
      this.phase = 'three';
      this.c0 = this.centroid();
    } else if (this.phase !== 'drag') this.phase = 'done';
  }

  move(e: PointerEvent) {
    const p = this.pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x,
      dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (!dx && !dy) return;
    if (Math.hypot(p.x - p.x0, p.y - p.y0) > 8) p.moved = true;
    if (p.game) {
      const k = 1.6 * (this.c.prefs().touchLook || 1);
      this.rel.send(dx * k, dy * k);
      return;
    }
    const mode = this.mode();
    const now = performance.now();
    switch (this.phase) {
      case 'one':
      case 'drag': {
        if (e.pointerId !== this.primary) return;
        if (!this.moved) {
          const dist = Math.hypot(p.x - p.x0, p.y - p.y0);
          if (dist <= (mode === 'direct' ? 10 : 6)) return;
          this.moved = true;
          clearTimeout(this.longT);
          if (mode === 'direct') {
            const q0 = this.norm(p.x0, p.y0, true)!;
            this.dragBtn = this.c.rightMode?.() ? 1 : 0;
            this.c.s.input(P.button(this.dragBtn, true, q0));
            this.dragging = true;
            this.phase = 'drag';
          } else if (this.tapDrag) {
            this.dragBtn = this.c.rightMode?.() ? 1 : 0;
            this.c.s.input(P.button(this.dragBtn, true, this.cur));
            this.dragging = true;
            this.phase = 'drag';
            this.c.keys.buzz(10);
          }
          if (mode !== 'direct') {
            // apply the slop we swallowed so the cursor does not lag the finger
            this.moveCursor(p.x - p.x0, p.y - p.y0, now);
            return;
          }
        }
        if (mode === 'direct') this.setCur(this.norm(p.x, p.y, true)!);
        else this.moveCursor(dx, dy, now);
        break;
      }
      case 'two': {
        const c = this.centroid(),
          d = this.spread();
        if (Math.abs(d - this.d0) > 28) this.beginPinch(c, d);
        else if (Math.hypot(c.x - this.c0.x, c.y - this.c0.y) > 10) {
          this.phase = 'scroll';
          this.cl = c;
          this.hist = [{ t: now, x: c.x, y: c.y }];
        }
        break;
      }
      case 'scroll': {
        const c = this.centroid();
        const ddx = c.x - this.cl.x,
          ddy = c.y - this.cl.y;
        this.cl = c;
        this.wheel.send(-ddx * WHEEL_K, -ddy * WHEEL_K); // natural direction: content follows the fingers
        this.hist.push({ t: now, x: c.x, y: c.y });
        while (this.hist.length > 2 && now - this.hist[0].t > 120) this.hist.shift();
        break;
      }
      case 'pinch': {
        const c = this.centroid(),
          d = this.spread();
        const z = clamp((this.z0 * d) / this.d0, 1, 4);
        this.c.zoom.set(z, c.x - z * this.u.x, c.y - z * this.u.y);
        this.c.onCursor();
        break;
      }
      case 'three': {
        if (this.pts.size < 3) return;
        const dyc = this.centroid().y - this.c0.y;
        if (dyc < -48) {
          this.c.toggleKbd();
          this.phase = 'done';
        } else if (dyc > 48) {
          this.c.toggleKbd(false);
          this.phase = 'done';
        }
        break;
      }
    }
  }

  up(e: PointerEvent) {
    const id = e.pointerId;
    const p = this.pts.get(id);
    if (!p) return;
    this.pts.delete(id);
    const now = performance.now();
    if (p.game) {
      if (!p.moved && now - p.t0 < 220) {
        this.c.s.input(P.button(0, true));
        this.c.s.input(P.button(0, false));
        this.c.flash(p.x, p.y, 'tap');
        this.c.afterClick();
      }
      return;
    }
    const mode = this.mode();
    switch (this.phase) {
      case 'one':
        clearTimeout(this.longT);
        if (!this.moved && now - p.t0 < TAP_MS) this.tap(p, mode);
        this.phase = 'idle';
        break;
      case 'drag':
        if (id === this.primary) {
          this.endDrag(p);
          this.phase = 'done';
        }
        break;
      case 'two':
        if (now - this.t2 < TAP_MS) this.twoTap();
        this.phase = 'done';
        break;
      case 'scroll':
        this.startInertia();
        this.phase = 'done';
        break;
      case 'pinch':
        if (this.c.zoom.z < 1.06) this.c.zoom.set(1, this.c.zoom.tx, this.c.zoom.ty);
        this.phase = 'done';
        break;
      case 'three':
        this.phase = 'done';
        break;
    }
    if (![...this.pts.values()].some((q) => !q.game)) {
      if (this.phase === 'drag') this.endDrag(p);
      this.phase = 'idle';
    }
  }

  cancel(id: number) {
    const p = this.pts.get(id);
    this.pts.delete(id);
    if (!p || p.game) return;
    clearTimeout(this.longT);
    if (this.dragging && ![...this.pts.values()].some((q) => !q.game)) this.endDrag(p);
    this.phase = this.pts.size ? 'done' : 'idle';
  }

  cancelAll() {
    for (const id of [...this.pts.keys()]) this.cancel(id);
    this.stopInertia();
    clearTimeout(this.pendingRC);
    this.pendingRC = 0;
    this.phase = 'idle';
  }

  /** Host reported its cursor position (e.g. an app moved it). */
  hostCursor(x: number, y: number) {
    if (this.pts.size || performance.now() - this.lastLocal < 500) return;
    this.cur = [clamp(x, 0, 1), clamp(y, 0, 1)];
    this.c.onCursor();
  }

  // ---------------------------------------------------------------- internals
  private setCur(q: [number, number]) {
    this.cur = q;
    this.lastLocal = performance.now();
    this.c.s.motion(P.MotionKind.Absolute, q[0], q[1]);
    this.c.onCursor();
  }

  private moveCursor(dx: number, dy: number, now: number) {
    const dt = Math.max(4, now - this.lastMoveT);
    this.lastMoveT = now;
    const v = Math.hypot(dx, dy) / dt; // px per ms
    this.vel = this.vel * 0.6 + v * 0.4;
    const gain = (this.c.prefs().touchSpeed || 1) * clamp(0.55 + this.vel * 1.1, 0.55, 3.2);
    const g = this.c.geom.current;
    this.cur = [clamp(this.cur[0] + (dx * gain) / g.w, 0, 1), clamp(this.cur[1] + (dy * gain) / g.h, 0, 1)];
    this.lastLocal = now;
    this.c.s.motion(P.MotionKind.Absolute, this.cur[0], this.cur[1]);
    const z = this.c.zoom;
    if (z.active || z.pad) {
      const [cx, cy] = this.cursorClient();
      z.ensureVisible(cx, cy);
    }
    this.c.onCursor();
  }

  private tap(p: Pt, mode: string) {
    const now = performance.now();
    const btn = this.c.rightMode?.() ? 1 : 0;
    const flashKind = btn === 1 ? 'long' : 'tap';
    if (mode === 'trackpad') {
      this.c.s.input(P.button(btn, true, this.cur));
      this.c.s.input(P.button(btn, false, this.cur));
      this.lastTap = { t: now, x: p.x, y: p.y };
      const [cx, cy] = this.cursorClient();
      this.c.flash(cx, cy, flashKind);
    } else {
      const q = this.norm(p.x0, p.y0);
      if (!q) return;
      this.c.s.input(P.button(btn, true, q));
      this.c.s.input(P.button(btn, false, q));
      this.c.flash(p.x0, p.y0, flashKind);
    }
    this.c.afterClick();
  }

  private longPress() {
    if (this.phase !== 'one' || this.moved || this.pts.size !== 1) return;
    const p = [...this.pts.values()][0];
    const q = this.mode() === 'direct' ? this.norm(p.x0, p.y0) : this.cur;
    if (!q) return;
    this.c.s.input(P.button(1, true, q));
    this.c.s.input(P.button(1, false, q));
    this.c.keys.buzz(24);
    const [fx, fy] = this.mode() === 'direct' ? [p.x0, p.y0] : this.cursorClient();
    this.c.flash(fx, fy, 'long');
    this.c.afterClick();
    this.phase = 'done';
  }

  private rightClick() {
    let q: [number, number] | null = this.cur;
    let at = this.cursorClient();
    if (this.mode() === 'direct') {
      q = this.norm(this.c0.x, this.c0.y) || this.cur;
      at = [this.c0.x, this.c0.y];
    }
    this.c.s.input(P.button(1, true, q));
    this.c.s.input(P.button(1, false, q));
    this.c.flash(at[0], at[1], 'two');
    this.c.afterClick();
  }

  private twoTap() {
    if (this.c.zoom.active) {
      // zoomed: a second two-finger tap within 300 ms resets the zoom instead of right-clicking
      if (this.pendingRC) {
        clearTimeout(this.pendingRC);
        this.pendingRC = 0;
        this.c.zoom.reset();
        this.c.keys.buzz(12);
        this.c.onCursor();
        return;
      }
      this.pendingRC = window.setTimeout(() => {
        this.pendingRC = 0;
        this.rightClick();
      }, 300);
      return;
    }
    this.rightClick();
  }

  private endDrag(p: Pt) {
    if (!this.dragging) return;
    this.dragging = false;
    const q = this.mode() === 'direct' ? this.norm(p.x, p.y, true)! : this.cur;
    this.c.s.input(P.button(this.dragBtn, false, q));
    this.c.afterClick();
  }

  private beginPinch(c: { x: number; y: number }, d: number) {
    const z = this.c.zoom;
    this.phase = 'pinch';
    this.z0 = z.z;
    this.d0 = d;
    z.base();
    this.u = { x: (c.x - z.tx) / z.z, y: (c.y - z.ty) / z.z };
  }

  private startInertia() {
    const h = this.hist;
    if (h.length < 2) return;
    const a = h[0],
      b = h[h.length - 1];
    const dt = b.t - a.t;
    if (dt < 8 || performance.now() - b.t > 80) return;
    let vx = (b.x - a.x) / dt,
      vy = (b.y - a.y) / dt;
    if (Math.hypot(vx, vy) < 0.15) return;
    let last = performance.now();
    const step = (t: number) => {
      const d = Math.min(48, t - last);
      last = t;
      const f = Math.pow(0.94, d / 16.7);
      vx *= f;
      vy *= f;
      this.wheel.send(-vx * d * WHEEL_K, -vy * d * WHEEL_K);
      this.inertia = Math.hypot(vx, vy) > 0.03 ? requestAnimationFrame(step) : 0;
    };
    this.inertia = requestAnimationFrame(step);
  }

  stopInertia() {
    if (this.inertia) cancelAnimationFrame(this.inertia);
    this.inertia = 0;
  }
}
