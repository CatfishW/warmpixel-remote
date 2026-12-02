// Key-layout elements: how they look (ElView) and what a touch on them does
// (startEl). Handlers act on pointerdown immediately and keep running per
// pointer, so a stick, a look area and buttons all work at the same time.
import * as P from '../input/proto.ts';
import type { ViewPrefs } from '../store.ts';
import type { VideoGeom } from '../ui/SessionView.tsx';
import { runMacro, runTurbo, type Keys, type Rel, type Sess, type Wheel } from './engine.ts';
import { PixArrow } from './pix.tsx';
import { clamp, DIRS, elLabel, type El } from './types.ts';

export interface Track {
  move?(e: PointerEvent): void;
  up?(e: PointerEvent): void;
  cancel(): void;
}

export interface ElCtx {
  s: Sess;
  keys: Keys;
  rel: Rel;
  wheel: Wheel;
  geom: { current: VideoGeom };
  prefs: () => ViewPrefs;
  /** locked toggle element ids */
  toggles: Set<string>;
  onToggle: () => void;
  switchTo: (id: string) => void;
  /** running macros by element id → cancel */
  macros: Map<string, () => void>;
  /** a point area moved the remote cursor */
  setCursor: (q: [number, number]) => void;
}

/** Gap kept between elements and the screen edge so the pixel border stays visible. */
export const EDGE = 4;
/** CSS placement: centre at (x, y) of the safe area, clamped on screen. */
export function place(el: El) {
  return {
    left: `clamp(${EDGE}px, calc(${(el.x * 100).toFixed(2)}% - ${el.w / 2}px), calc(100% - ${el.w + EDGE}px))`,
    top: `clamp(${EDGE}px, calc(${(el.y * 100).toFixed(2)}% - ${el.h / 2}px), calc(100% - ${el.h + EDGE}px))`,
    width: el.w + 'px',
    height: el.h + 'px',
  };
}

const lit = new WeakMap<HTMLElement, number>();
function light(node: HTMLElement, on: boolean) {
  const n = Math.max(0, (lit.get(node) || 0) + (on ? 1 : -1));
  lit.set(node, n);
  node.classList.toggle('on', n > 0);
}

export function dirCodes(el: El): string[] {
  if (el.mode === 'custom' && el.dirs?.length === 4) return el.dirs;
  return DIRS[el.mode === 'arrows' ? 'arrows' : 'wasd'];
}

/** Begin handling a pointer that went down on element `el` (DOM node `node`). */
export function startEl(el: El, node: HTMLElement, e: PointerEvent, c: ElCtx): Track | null {
  const k = c.keys;
  switch (el.k) {
    case 'button': {
      k.buzz();
      light(node, true);
      k.press(el.codes);
      let lx = e.clientX,
        ly = e.clientY;
      const sens = 1.5 * (el.sens ?? 1);
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        light(node, false);
        k.release(el.codes);
      };
      return {
        move: el.drag
          ? (ev) => {
              c.rel.send((ev.clientX - lx) * sens, (ev.clientY - ly) * sens);
              lx = ev.clientX;
              ly = ev.clientY;
            }
          : undefined,
        up: end,
        cancel: end,
      };
    }
    case 'toggle': {
      k.buzz();
      if (c.toggles.has(el.id)) {
        c.toggles.delete(el.id);
        k.release(el.codes);
      } else {
        c.toggles.add(el.id);
        k.press(el.codes);
      }
      c.onToggle();
      return { cancel() {} };
    }
    case 'turbo': {
      k.buzz();
      light(node, true);
      const stop = runTurbo(k, el.codes || [], el.rate || 10);
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        stop();
        light(node, false);
      };
      return { up: end, cancel: end };
    }
    case 'macro': {
      k.buzz();
      const running = c.macros.get(el.id);
      if (running) {
        running();
        return null;
      }
      node.classList.add('on');
      const cancel = runMacro(k, el.steps || [], () => {
        c.macros.delete(el.id);
        node.classList.remove('on');
      });
      c.macros.set(el.id, cancel);
      return { cancel() {} };
    }
    case 'stick': {
      k.buzz();
      const r = node.getBoundingClientRect();
      const cx = r.left + r.width / 2,
        cy = r.top + r.height / 2;
      const knob = node.querySelector('.tl-knob') as HTMLElement | null;
      const ks = Math.min(r.width, r.height) * 0.4;
      const tx = Math.max(8, (r.width - ks) / 2),
        ty = Math.max(8, (r.height - ks) / 2);
      const dirs = dirCodes(el);
      const mouse = el.mode === 'mouse';
      const on = [false, false, false, false];
      let edgeOn = false;
      let vx = 0,
        vy = 0,
        raf = 0,
        last = performance.now();
      node.classList.add('on');
      const upd = (x: number, y: number) => {
        vx = clamp((x - cx) / tx, -1, 1);
        vy = clamp((y - cy) / ty, -1, 1);
        if (knob) knob.style.transform = `translate(${Math.round(vx * tx)}px, ${Math.round(vy * ty)}px)`;
        if (mouse) return;
        const T = 0.3;
        const want = [vy < -T, vx < -T, vy > T, vx > T];
        for (let i = 0; i < 4; i++)
          if (want[i] !== on[i]) {
            on[i] = want[i];
            want[i] ? k.down(dirs[i]) : k.up(dirs[i]);
          }
        if (el.edge) {
          const m = Math.max(Math.abs(vx), Math.abs(vy));
          const e2 = edgeOn ? m > 0.85 : m > 0.97;
          if (e2 !== edgeOn) {
            edgeOn = e2;
            e2 ? k.down(el.edge) : k.up(el.edge);
          }
        }
      };
      if (mouse) {
        const sp = 0.9 * (el.sens ?? 1); // px per ms at full deflection
        const tick = (t: number) => {
          const dt = Math.min(50, t - last);
          last = t;
          const f = (v: number) => (Math.abs(v) < 0.08 ? 0 : v * Math.abs(v));
          c.rel.send(f(vx) * sp * dt, f(vy) * sp * dt);
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      }
      upd(e.clientX, e.clientY);
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        cancelAnimationFrame(raf);
        for (let i = 3; i >= 0; i--) if (on[i]) k.up(dirs[i]);
        if (edgeOn && el.edge) k.up(el.edge);
        if (knob) knob.style.transform = '';
        node.classList.remove('on');
      };
      return { move: (ev) => upd(ev.clientX, ev.clientY), up: end, cancel: end };
    }
    case 'dpad': {
      k.buzz();
      const r = node.getBoundingClientRect();
      const dirs = dirCodes(el);
      const arms = [...node.querySelectorAll('[data-arm]')] as HTMLElement[];
      const on = [false, false, false, false];
      const upd = (x: number, y: number) => {
        const fx = (x - r.left) / r.width,
          fy = (y - r.top) / r.height;
        const want = [fy < 1 / 3, fx < 1 / 3, fy > 2 / 3, fx > 2 / 3];
        for (let i = 0; i < 4; i++)
          if (want[i] !== on[i]) {
            on[i] = want[i];
            want[i] ? k.down(dirs[i]) : k.up(dirs[i]);
            arms[i]?.classList.toggle('on', want[i]);
          }
      };
      upd(e.clientX, e.clientY);
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        for (let i = 3; i >= 0; i--)
          if (on[i]) {
            k.up(dirs[i]);
            arms[i]?.classList.remove('on');
          }
      };
      return { move: (ev) => upd(ev.clientX, ev.clientY), up: end, cancel: end };
    }
    case 'look': {
      light(node, true);
      k.press(el.codes);
      const sens = 1.5 * (el.sens ?? 1);
      const x0 = e.clientX,
        y0 = e.clientY,
        t0 = performance.now();
      let lx = x0,
        ly = y0,
        moved = false,
        done = false;
      const end = (tapOk: boolean) => {
        if (done) return;
        done = true;
        light(node, false);
        k.release(el.codes);
        if (tapOk && el.fire && !moved && performance.now() - t0 < 220) {
          k.buzz();
          k.tap([el.fire], 30);
        }
      };
      return {
        move(ev) {
          if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) moved = true;
          c.rel.send((ev.clientX - lx) * sens, (ev.clientY - ly) * sens);
          lx = ev.clientX;
          ly = ev.clientY;
        },
        up: () => end(true),
        cancel: () => end(false),
      };
    }
    case 'point': {
      k.buzz();
      light(node, true);
      const g = () => c.geom.current;
      const norm = (x: number, y: number): [number, number] => [clamp((x - g().x) / g().w, 0, 1), clamp((y - g().y) / g().h, 0, 1)];
      let q = norm(e.clientX, e.clientY);
      c.s.motion(P.MotionKind.Absolute, q[0], q[1]);
      c.setCursor(q);
      k.press(el.codes, q);
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        light(node, false);
        k.release(el.codes, q);
      };
      return {
        move(ev) {
          q = norm(ev.clientX, ev.clientY);
          c.s.motion(P.MotionKind.Absolute, q[0], q[1]);
          c.setCursor(q);
        },
        up: end,
        cancel: end,
      };
    }
    case 'scroll': {
      light(node, true);
      const r = node.getBoundingClientRect();
      const kk = 2.2 * (el.sens ?? 1);
      const x0 = e.clientX,
        y0 = e.clientY,
        t0 = performance.now();
      let lx = x0,
        ly = y0,
        moved = false,
        done = false;
      const end = (tapOk: boolean) => {
        if (done) return;
        done = true;
        light(node, false);
        if (tapOk && !moved && performance.now() - t0 < 300) {
          k.buzz();
          const first = el.horiz ? (x0 - r.left) / r.width < 0.5 : (y0 - r.top) / r.height < 0.5;
          const n = first ? -100 : 100;
          c.s.motion(P.MotionKind.Wheel, el.horiz ? n : 0, el.horiz ? 0 : n);
        }
      };
      return {
        move(ev) {
          if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 6) moved = true;
          // behaves like a scrollbar / mouse wheel: drag down = scroll down
          if (el.horiz) c.wheel.send((ev.clientX - lx) * kk, 0);
          else c.wheel.send(0, (ev.clientY - ly) * kk);
          lx = ev.clientX;
          ly = ev.clientY;
        },
        up: () => end(true),
        cancel: () => end(false),
      };
    }
    case 'switch': {
      k.buzz(14);
      if (el.to) c.switchTo(el.to);
      return { cancel() {} };
    }
  }
  return null;
}

const DIR_TXT: Record<string, string[]> = { wasd: ['W', 'A', 'S', 'D'], arrows: ['↑', '←', '↓', '→'] };

/** Visual of one element (runtime and editor share it). */
export function ElView({ el, op, locked, names, edit, sel }: { el: El; op: number; locked?: boolean; names?: (id: string) => string | undefined; edit?: boolean; sel?: boolean }) {
  const label = elLabel(el, names);
  const big = (el.k === 'button' || el.k === 'toggle' || el.k === 'turbo' || el.k === 'macro') && Math.min(el.w, el.h) >= 84;
  const cls = `tl-el tl-k-${el.k}${locked ? ' lock' : ''}${edit ? ' edit' : ''}${sel ? ' sel' : ''}${el.horiz ? ' hz' : ''}${big ? ' big' : ''}`;
  const style = { ...place(el), opacity: edit ? Math.max(0.55, op) : op };
  let inner: any = <span class="tl-lab">{label}</span>;
  if (el.k === 'stick') {
    const t = el.mode === 'custom' ? (el.dirs || []).map((d) => d.replace(/^Key|^Digit|^Arrow/, '')) : DIR_TXT[el.mode || 'wasd'];
    inner = (
      <>
        <i class="tl-grid" />
        {t && t.length === 4 && (
          <>
            <b class="tl-dl u">{t[0]}</b>
            <b class="tl-dl l">{t[1]}</b>
            <b class="tl-dl d">{t[2]}</b>
            <b class="tl-dl r">{t[3]}</b>
          </>
        )}
        <i class="tl-knob">{el.mode === 'mouse' ? <span class="tl-lab">{label}</span> : el.label ? <span class="tl-lab">{el.label}</span> : null}</i>
      </>
    );
  } else if (el.k === 'dpad') {
    inner = (
      <>
        {[0, 1, 2, 3].map((d) => (
          <i class={`tl-arm a${d}`} data-arm={d}>
            <PixArrow dir={d} size={Math.max(10, Math.round(Math.min(el.w, el.h) / 9))} />
          </i>
        ))}
        <i class="tl-hub" />
      </>
    );
  } else if (el.k === 'look' || el.k === 'point') {
    inner = (
      <>
        <span class="tl-lab tl-cap">{label}</span>
        <i class="tl-cross" />
      </>
    );
  } else if (el.k === 'scroll') {
    inner = (
      <>
        <PixArrow dir={el.horiz ? 1 : 0} size={12} />
        <i class="tl-ridges" />
        <PixArrow dir={el.horiz ? 3 : 2} size={12} />
      </>
    );
  } else if (el.k === 'turbo' || el.k === 'macro' || el.k === 'toggle') {
    inner = (
      <>
        <span class="tl-lab">{label}</span>
        <b class="tl-badge">{el.k === 'turbo' ? '连' : el.k === 'macro' ? '宏' : '锁'}</b>
      </>
    );
  } else if (el.k === 'switch') {
    inner = (
      <>
        <span class="tl-lab">{label}</span>
        <b class="tl-badge sw">⇄</b>
      </>
    );
  }
  return (
    <div class={cls} data-eid={el.id} style={style}>
      {inner}
    </div>
  );
}
