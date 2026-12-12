// Key-layout elements: how they look (ElView) and what a touch on them does
// (startEl). Handlers act on pointerdown immediately and keep running per
// pointer, so a stick, a look area, mouse widgets, radial wheels and buttons
// all work smoothly together.
import * as P from '../input/proto.ts';
import type { ViewPrefs } from '../store.ts';
import type { VideoGeom } from '../ui/SessionView.tsx';
import { runMacro, runTurbo, type Keys, type Rel, type Sess, type Wheel } from './engine.ts';
import { MouseIcon, mouseCodeIcon, TouchIcon, VecArrow, type TouchIconId } from './icons.tsx';
import { PixArrow } from './pix.tsx';
import { ACTION_INFO, clamp, DIRS, elLabel, folderItemLabel, wheelSliceIndex, type ActionId, type El, type FolderItem } from './types.ts';

export interface Track {
  move?(e: PointerEvent): void;
  up?(e: PointerEvent): void;
  cancel(): void;
}

export interface FolderPopupState {
  el: El;
  cx: number;
  cy: number;
  hover: number;
  sticky: boolean;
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
  /** built-in action dispatcher */
  runAction: (act: ActionId, e?: PointerEvent) => void;
  /** currently active action ids (zoom, peek, rmode, keyboard) */
  activeActions: Set<ActionId>;
  /** current zoom factor (1..4) */
  zoomLevel: number;
  /** currently opened folder popup */
  openFolder: FolderPopupState | null;
  setOpenFolder: (f: FolderPopupState | null) => void;
  /** running macros by element id → cancel */
  macros: Map<string, () => void>;
  /** a point area moved the remote cursor */
  setCursor: (q: [number, number]) => void;
}

/** Gap kept between elements and the screen edge so borders stay visible. */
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

/** Fire one folder sub-item (combo / macro / action). */
export function fireFolderItem(item: FolderItem, c: ElCtx) {
  c.keys.buzz(10);
  if (item.act) {
    c.runAction(item.act);
    return;
  }
  if (item.steps?.length) {
    runMacro(c.keys, item.steps);
    return;
  }
  if (item.codes?.length) {
    void c.keys.tap(item.codes, 28);
  }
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
    case 'action': {
      k.buzz(10);
      light(node, true);
      if (el.act) c.runAction(el.act, e);
      const end = () => light(node, false);
      return { up: end, cancel: end };
    }
    case 'mouse': {
      // Three-zone interactive mouse widget:
      // - Top-left: Left click (Mouse0)
      // - Top-right: Right click (Mouse1)
      // - Center wheel pill: Middle click on tap, smooth vertical scroll on drag!
      k.buzz();
      const r = node.getBoundingClientRect();
      const fx = (e.clientX - r.left) / Math.max(1, r.width);
      const fy = (e.clientY - r.top) / Math.max(1, r.height);
      const isWheel = fx >= 0.34 && fx <= 0.66 && fy <= 0.58;
      if (isWheel) {
        node.classList.add('on', 'm-mid');
        const y0 = e.clientY;
        let ly = y0;
        let scrolled = false;
        const kk = 2.4 * (el.sens ?? 1);
        let done = false;
        const end = (fireTap: boolean) => {
          if (done) return;
          done = true;
          node.classList.remove('on', 'm-mid');
          if (fireTap && !scrolled) void k.tap(['Mouse2'], 24);
        };
        return {
          move(ev) {
            if (!scrolled && Math.abs(ev.clientY - y0) > 6) scrolled = true;
            if (scrolled) c.wheel.send(0, (ev.clientY - ly) * kk);
            ly = ev.clientY;
          },
          up: () => end(true),
          cancel: () => end(false),
        };
      }
      const right = fx >= 0.5;
      const code = right ? 'Mouse1' : 'Mouse0';
      const cls = right ? 'm-right' : 'm-left';
      node.classList.add('on', cls);
      k.down(code);
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        node.classList.remove('on', cls);
        k.up(code);
      };
      return { up: end, cancel: end };
    }
    case 'folder': {
      k.buzz(8);
      const items = el.items || [];
      if (!items.length) return { cancel() {} };
      const r = node.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;

      if (el.fstyle === 'list') {
        if (c.openFolder?.el.id === el.id) c.setOpenFolder(null);
        else c.setOpenFolder({ el, cx, cy, hover: -1, sticky: true });
        return { cancel() {} };
      }

      // Radial wheel: press to pop open, slide to slice & release to fire; quick tap pins open!
      const alreadyOpen = c.openFolder?.el.id === el.id && c.openFolder.sticky;
      if (alreadyOpen) {
        c.setOpenFolder(null);
        return { cancel() {} };
      }
      const clampedCx = clamp(cx, 114, Math.max(114, innerWidth - 114));
      const clampedCy = clamp(cy, 114, Math.max(114, innerHeight - 114));
      const t0 = performance.now();
      let hover = -1;
      let moved = false;
      let done = false;
      c.setOpenFolder({ el, cx: clampedCx, cy: clampedCy, hover: -1, sticky: false });
      return {
        move(ev) {
          const dx = ev.clientX - clampedCx;
          const dy = ev.clientY - clampedCy;
          if (!moved && Math.hypot(dx, dy) > 16) moved = true;
          const idx = wheelSliceIndex(dx, dy, items.length, 24);
          if (idx !== hover) {
            hover = idx;
            if (idx >= 0) k.buzz(5);
            c.setOpenFolder({ el, cx: clampedCx, cy: clampedCy, hover, sticky: false });
          }
        },
        up() {
          if (done) return;
          done = true;
          if (hover >= 0 && items[hover]) {
            fireFolderItem(items[hover], c);
            c.setOpenFolder(null);
          } else if (!moved && performance.now() - t0 < 260) {
            // Quick tap keeps wheel open so user can tap a slice directly
            c.setOpenFolder({ el, cx: clampedCx, cy: clampedCy, hover: -1, sticky: true });
          } else {
            c.setOpenFolder(null);
          }
        },
        cancel() {
          if (done) return;
          done = true;
          c.setOpenFolder(null);
        },
      };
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
      const circular = c.prefs().touchStyle !== 'pixel';
      const on = [false, false, false, false];
      let edgeOn = false;
      let vx = 0,
        vy = 0,
        raf = 0,
        last = performance.now();
      node.classList.add('on');
      const upd = (x: number, y: number) => {
        let nx = (x - cx) / tx;
        let ny = (y - cy) / ty;
        if (circular) {
          const mag = Math.hypot(nx, ny);
          if (mag > 1) {
            nx /= mag;
            ny /= mag;
          }
        } else {
          nx = clamp(nx, -1, 1);
          ny = clamp(ny, -1, 1);
        }
        vx = nx;
        vy = ny;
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
          const m = circular ? Math.hypot(vx, vy) : Math.max(Math.abs(vx), Math.abs(vy));
          const e2 = edgeOn ? m > 0.85 : m > 0.96;
          if (e2 !== edgeOn) {
            edgeOn = e2;
            node.classList.toggle('edge', e2);
            e2 ? k.down(el.edge) : k.up(el.edge);
          }
        }
      };
      if (mouse) {
        const sp = 0.9 * (el.sens ?? 1);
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
        node.classList.remove('on', 'edge');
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
          void k.tap([el.fire], 30);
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

function resolveIcon(el: El, activeAction?: boolean): TouchIconId | null {
  if (el.icon) return el.icon;
  if (el.k === 'action') {
    const act = el.act || 'zoom';
    if (act === 'peek' && activeAction) return 'eye-off';
    if (act === 'zoom' && activeAction) return 'zoom-out';
    return ACTION_INFO[act]?.icon || 'zoom';
  }
  if ((el.k === 'button' || el.k === 'toggle' || el.k === 'turbo') && !el.label) {
    return mouseCodeIcon(el.codes);
  }
  return null;
}

/** Visual of one element (runtime and editor share it). */
export function ElView({
  el,
  op,
  locked,
  active,
  zoomLevel,
  names,
  edit,
  sel,
  uu = true,
}: {
  el: El;
  op: number;
  locked?: boolean;
  active?: boolean;
  zoomLevel?: number;
  names?: (id: string) => string | undefined;
  edit?: boolean;
  sel?: boolean;
  uu?: boolean;
}) {
  const label = elLabel(el, names);
  const minDim = Math.min(el.w, el.h);
  const autoIcon = uu ? resolveIcon(el, active) : null;
  const shapeCls = el.shape ? ` sh-${el.shape}` : '';
  const big = (el.k === 'button' || el.k === 'toggle' || el.k === 'turbo' || el.k === 'macro') && minDim >= 76;
  const dense = !autoIcon && label.length >= 4;
  const cls =
    `tl-el tl-k-${el.k}${shapeCls}${locked ? ' lock' : ''}${active ? ' act-on' : ''}${edit ? ' edit' : ''}${sel ? ' sel' : ''}` +
    `${el.horiz ? ' hz' : ''}${big ? ' big' : ''}${dense ? ' dense' : ''}${autoIcon ? ' has-ico' : ''}`;
  const style = { ...place(el), opacity: edit ? Math.max(0.6, op) : op };

  let inner: any = <span class="tl-lab">{label}</span>;

  if (el.k === 'mouse') {
    const icoSize = Math.max(32, Math.round(minDim * 0.84));
    inner = <MouseIcon part="multi" size={icoSize} />;
  } else if (el.k === 'folder') {
    const ico: TouchIconId = el.icon || (el.fstyle === 'list' ? 'list-folder' : 'wheel-folder');
    const icoSize = Math.max(16, Math.round(minDim * 0.42));
    inner = (
      <span class="tl-fbtn">
        <TouchIcon name={ico} size={icoSize} />
        {el.label && <span class="tl-flab">{el.label}</span>}
      </span>
    );
  } else if (autoIcon) {
    const isMouseIco = autoIcon.startsWith('mouse-') || autoIcon.startsWith('wheel-');
    const icoSize = Math.max(18, Math.round(minDim * (isMouseIco ? 0.78 : 0.52)));
    inner = (
      <>
        <TouchIcon name={autoIcon} size={icoSize} />
        {el.k === 'action' && el.act === 'zoom' && zoomLevel && zoomLevel > 1.05 && (
          <b class="tl-ztag">{zoomLevel.toFixed(1)}×</b>
        )}
        {el.k === 'action' && el.label && !isMouseIco && <span class="tl-sublab">{el.label}</span>}
      </>
    );
  } else if (el.k === 'stick') {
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
        <i class="tl-knob">{el.mode === 'mouse' || el.label ? <span class="tl-lab">{label}</span> : null}</i>
      </>
    );
  } else if (el.k === 'dpad') {
    const asize = Math.max(12, Math.round(minDim * (uu ? 0.19 : 0.12)));
    inner = (
      <>
        {[0, 1, 2, 3].map((d) => (
          <i key={d} class={`tl-arm a${d}`} data-arm={d}>
            {uu ? <VecArrow dir={d} size={asize} /> : <PixArrow dir={d} size={asize} />}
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
        {uu ? <VecArrow dir={el.horiz ? 1 : 0} size={13} /> : <PixArrow dir={el.horiz ? 1 : 0} size={12} />}
        <i class="tl-ridges" />
        {uu ? <VecArrow dir={el.horiz ? 3 : 2} size={13} /> : <PixArrow dir={el.horiz ? 3 : 2} size={12} />}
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

/** Floating overlay for an expanded folder (radial wheel OR 2-column drawer list). */
export function FolderOverlay({
  popup,
  onPick,
  onClose,
}: {
  popup: FolderPopupState;
  onPick: (item: FolderItem) => void;
  onClose: () => void;
}) {
  const { el, cx, cy, hover, sticky } = popup;
  const items = el.items || [];
  if (!items.length) return null;

  if (el.fstyle === 'list') {
    const cols = items.length <= 4 ? 2 : 2;
    const w = 212;
    const h = Math.ceil(items.length / cols) * 44 + 44;
    const left = clamp(cx - w / 2, 10, Math.max(10, innerWidth - w - 72));
    const top = cy > innerHeight * 0.55 ? clamp(cy - h - 34, 10, Math.max(10, innerHeight - h - 10)) : clamp(cy + 34, 10, Math.max(10, innerHeight - h - 10));
    return (
      <>
        <div class="tl-fbackdrop tl-ui" onPointerDown={onClose} />
        <div class="tl-flist tl-ui" style={{ left: `${left}px`, top: `${top}px`, width: `${w}px` }}>
          <div class="tl-flist-head">
            <span>{el.label || '功能夹'}</span>
            <button type="button" class="tl-flist-x" onClick={onClose} aria-label="关闭">
              ✕
            </button>
          </div>
          <div class="tl-flist-grid">
            {items.map((it) => (
              <button
                type="button"
                key={it.id}
                class="tl-flist-item"
                onClick={() => {
                  onPick(it);
                  onClose();
                }}
              >
                {it.icon && <TouchIcon name={it.icon} size={15} />}
                <span>{folderItemLabel(it)}</span>
              </button>
            ))}
          </div>
        </div>
      </>
    );
  }

  // Radial Wheel (4–8 sectors, centered on clamped (cx, cy))
  const R = 104;
  const rIn = 34;
  const count = items.length;
  const sweep = (Math.PI * 2) / count;
  const gap = 0.035;

  const arcPath = (i: number) => {
    const a0 = i * sweep - Math.PI / 2 - sweep / 2 + gap;
    const a1 = (i + 1) * sweep - Math.PI / 2 - sweep / 2 - gap;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const ox0 = R + Math.cos(a0) * R,
      oy0 = R + Math.sin(a0) * R;
    const ox1 = R + Math.cos(a1) * R,
      oy1 = R + Math.sin(a1) * R;
    const ix1 = R + Math.cos(a1) * rIn,
      iy1 = R + Math.sin(a1) * rIn;
    const ix0 = R + Math.cos(a0) * rIn,
      iy0 = R + Math.sin(a0) * rIn;
    return `M${ox0.toFixed(1)},${oy0.toFixed(1)} A${R},${R} 0 ${large} 1 ${ox1.toFixed(1)},${oy1.toFixed(1)} L${ix1.toFixed(1)},${iy1.toFixed(1)} A${rIn},${rIn} 0 ${large} 0 ${ix0.toFixed(1)},${iy0.toFixed(1)} Z`;
  };

  const centerText = hover >= 0 && items[hover] ? folderItemLabel(items[hover]) : el.label || '松手取消';

  return (
    <>
      {sticky && <div class="tl-fbackdrop tl-ui" onPointerDown={onClose} />}
      <div
        class={`tl-wheel${sticky ? ' tl-ui sticky' : ''}`}
        style={{ left: `${cx - R}px`, top: `${cy - R}px`, width: `${R * 2}px`, height: `${R * 2}px` }}
      >
        <svg class="tl-wheel-svg" width={R * 2} height={R * 2} viewBox={`0 0 ${R * 2} ${R * 2}`}>
          {items.map((it, i) => (
            <path
              key={it.id}
              d={arcPath(i)}
              class={`tl-wheel-slice${hover === i ? ' on' : ''}`}
              onClick={
                sticky
                  ? () => {
                      onPick(it);
                      onClose();
                    }
                  : undefined
              }
            />
          ))}
          <circle cx={R} cy={R} r={rIn - 3} class="tl-wheel-hub" onClick={sticky ? onClose : undefined} />
        </svg>
        {items.map((it, i) => {
          const mid = i * sweep - Math.PI / 2;
          const dist = (R + rIn) * 0.52;
          const lx = R + Math.cos(mid) * dist;
          const ly = R + Math.sin(mid) * dist;
          return (
            <span
              key={it.id}
              class={`tl-wheel-lab${hover === i ? ' on' : ''}`}
              style={{ left: `${lx}px`, top: `${ly}px` }}
            >
              {folderItemLabel(it)}
            </span>
          );
        })}
        <span class="tl-wheel-center">{centerText}</span>
      </div>
    </>
  );
}
