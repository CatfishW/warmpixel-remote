// Upgraded non-blocking key-layout editor (loaded on demand):
// - Two-stage selection: tap shows compact quick-action bar without covering the canvas;
//   tap "属性" (or double-tap) opens the compact side inspector
// - Magnetic alignment snapping + live guide lines (inspired by moonlight-vplus & Artemis)
// - Right-rail safe-zone visualization so custom keys never collide with the sidebar
// - Undo & Redo (80 steps), global batch scale, live transparency preview
// - Categorized 3-tab quick-add palette (鼠标与功能 / 常用快捷 / 高级控件)
// - Full editors for Function Folders (轮盘 / 列表), Text/Action Macros, Shape & Vector Icons
import { useEffect, useRef, useState } from 'preact/hooks';
import { HID } from '../input/keys.ts';
import { Icon } from '../ui/icons.tsx';
import { EDGE, ElView, place } from './elements.tsx';
import { TOUCH_ICON_LIST, TouchIcon, type TouchIconId } from './icons.tsx';
import {
  ACTION_INFO,
  ACTION_ORDER,
  clamp,
  codeLabel,
  comboLabel,
  elLabel,
  folderItemLabel,
  KIND_INFO,
  KIND_ORDER,
  uid,
  type ActionId,
  type El,
  type FolderItem,
  type Kind,
  type Layout,
  type Shape,
  type Step,
} from './types.ts';

const GRID = 4;
const SNAP_PX = 8;
const snapGrid = (v: number) => Math.round(v / GRID) * GRID;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

interface PickReq {
  title: string;
  multi: boolean;
  mouse: boolean;
  value: string[];
  apply: (codes: string[]) => void;
}

interface QuickTemplate {
  name: string;
  hint: string;
  icon?: TouchIconId;
  make: () => Omit<El, 'id' | 'x' | 'y'>;
}

const WIDGET_TEMPLATES: QuickTemplate[] = [
  { name: '鼠标左键', hint: '左键高亮图形', icon: 'mouse-left', make: () => ({ k: 'button', w: 56, h: 56, codes: ['Mouse0'] }) },
  { name: '鼠标右键', hint: '右键高亮图形', icon: 'mouse-right', make: () => ({ k: 'button', w: 56, h: 56, codes: ['Mouse1'] }) },
  { name: '鼠标中键', hint: '滚轮中键图形', icon: 'mouse-middle', make: () => ({ k: 'button', w: 46, h: 46, codes: ['Mouse2'] }) },
  { name: '滚轮向上', hint: '向上滚动胶囊', icon: 'wheel-up', make: () => ({ k: 'button', w: 44, h: 44, codes: ['WheelUp'] }) },
  { name: '滚轮向下', hint: '向下滚动胶囊', icon: 'wheel-down', make: () => ({ k: 'button', w: 44, h: 44, codes: ['WheelDown'] }) },
  { name: '三键一体鼠标', hint: '左/右点击 + 滑动滚轮', icon: 'mouse-left', make: () => ({ k: 'mouse', w: 74, h: 74, sens: 1 }) },
  { name: '功能夹 · 轮盘', hint: '按住滑选 6 格常用键', icon: 'wheel-folder', make: () => ({ k: 'folder', w: 52, h: 52, fstyle: 'wheel', label: '编辑', items: clone(KIND_INFO.folder.def.items!) }) },
  { name: '功能夹 · 列表', hint: '展开式 2 列快捷面板', icon: 'list-folder', make: () => ({ k: 'folder', w: 50, h: 50, fstyle: 'list', label: '工具', items: clone(KIND_INFO.folder.def.items!) }) },
  { name: '虚拟键盘键', hint: '一键唤起虚拟键盘', icon: 'keyboard', make: () => ({ k: 'action', w: 48, h: 48, act: 'keyboard' }) },
  { name: '放大镜缩放', hint: '循环 1×/1.75×/2.5×', icon: 'zoom', make: () => ({ k: 'action', w: 46, h: 46, act: 'zoom' }) },
  { name: '透视隐显键', hint: '隐藏其余按键看画面', icon: 'eye', make: () => ({ k: 'action', w: 44, h: 44, act: 'peek' }) },
  { name: '右键点击模式', hint: '开启后轻点画面=右键', icon: 'rmode', make: () => ({ k: 'action', w: 46, h: 46, act: 'rmode' }) },
  { name: '显示桌面', hint: '自动适配 Mac / Win', icon: 'desktop', make: () => ({ k: 'action', w: 46, h: 46, act: 'desktop' }) },
  { name: '展示所有窗口', hint: '调度中心 / 任务视图', icon: 'windows', make: () => ({ k: 'action', w: 46, h: 46, act: 'windows' }) },
  { name: '系统输入法', hint: '手机键盘发中文', icon: 'ime', make: () => ({ k: 'action', w: 46, h: 46, act: 'ime' }) },
  { name: '圆形方向盘', hint: '四向箭头 + 斜角', icon: 'mode', make: () => ({ k: 'dpad', w: 108, h: 108, mode: 'arrows' }) },
];

const SHORTCUT_TEMPLATES: { name: string; label: string; codes?: string[]; steps?: Step[]; w?: number; shape?: Shape }[] = [
  { name: 'Esc', label: 'Esc', codes: ['Escape'] },
  { name: 'Space', label: 'Space', codes: ['Space'], w: 68, shape: 'round' },
  { name: 'Enter', label: 'Enter', codes: ['Enter'] },
  { name: 'Back 退格', label: 'Back', codes: ['Backspace'] },
  { name: 'Del 删除', label: 'Del', codes: ['Delete'] },
  { name: 'Tab', label: 'Tab', codes: ['Tab'] },
  { name: 'Cmd / Win', label: 'Cmd', codes: ['MetaLeft'] },
  { name: 'Opt / Alt', label: 'Opt', codes: ['AltLeft'] },
  { name: 'Ctrl', label: 'Ctrl', codes: ['ControlLeft'] },
  { name: 'Shift', label: 'Shift', codes: ['ShiftLeft'] },
  { name: '复制 (Mac)', label: '复制', codes: ['MetaLeft', 'KeyC'] },
  { name: '粘贴 (Mac)', label: '粘贴', codes: ['MetaLeft', 'KeyV'] },
  { name: '撤销 (Mac)', label: '撤销', codes: ['MetaLeft', 'KeyZ'] },
  { name: '关窗 (Mac)', label: '关窗', codes: ['MetaLeft', 'KeyW'] },
  { name: '所有桌面', label: '所有桌面', codes: ['ControlLeft', 'ArrowUp'] },
  { name: '切览标签', label: '切览', codes: ['ControlLeft', 'Tab'] },
  { name: '截图区域4', label: '截图4', codes: ['MetaLeft', 'ShiftLeft', 'Digit4'] },
  { name: '截图全屏3', label: '截图3', codes: ['MetaLeft', 'ShiftLeft', 'Digit3'] },
  { name: 'Mac 录屏', label: '录屏', codes: ['MetaLeft', 'ShiftLeft', 'Digit5'] },
  { name: '复制 (Win)', label: '复制', codes: ['ControlLeft', 'KeyC'] },
  { name: '粘贴 (Win)', label: '粘贴', codes: ['ControlLeft', 'KeyV'] },
  { name: '切窗 (Win)', label: '切窗', codes: ['AltLeft', 'Tab'] },
  { name: '任务管理', label: '任务管理', codes: ['ControlLeft', 'ShiftLeft', 'Escape'] },
  { name: '一键短语宏', label: '12345', steps: [{ a: 'text', s: '12345' }] },
];

export function Editor({
  layout,
  all,
  uu = true,
  showRail = true,
  onSave,
  onExit,
}: {
  layout: Layout;
  all: Layout[];
  uu?: boolean;
  showRail?: boolean;
  onSave: (l: Layout) => void;
  onExit: () => void;
}) {
  const [d, setD] = useState<Layout>(layout);
  const dRef = useRef(d);
  dRef.current = d;
  const undo = useRef<string[]>([]);
  const redo = useRef<string[]>([]);
  const lastRec = useRef({ key: '', t: 0 });
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'props' | 'add' | null>(null);
  const [addTab, setAddTab] = useState<'widgets' | 'shortcuts' | 'kinds'>('widgets');
  const [pick, setPick] = useState<PickReq | null>(null);
  const [dirty, setDirty] = useState(false);
  const [armExit, setArmExit] = useState(false);
  const [low, setLow] = useState(false);
  const [snapOn, setSnapOn] = useState(true);
  const [preview, setPreview] = useState(false);
  const [guides, setGuides] = useState<{ vx: number | null; hy: number | null; hud: string | null }>({ vx: null, hy: null, hud: null });
  const lastTapRef = useRef<{ id: string; t: number }>({ id: '', t: 0 });
  const box = useRef<HTMLDivElement>(null);
  const toolRef = useRef<HTMLDivElement>(null);

  const syncStacks = () => {
    setCanUndo(undo.current.length > 0);
    setCanRedo(redo.current.length > 0);
  };

  const record = (key = '') => {
    const now = performance.now();
    if (key && key === lastRec.current.key && now - lastRec.current.t < 900) {
      lastRec.current.t = now;
      return;
    }
    lastRec.current = { key, t: now };
    undo.current.push(JSON.stringify(dRef.current));
    if (undo.current.length > 80) undo.current.shift();
    redo.current.length = 0;
    syncStacks();
  };

  const commit = (next: Layout, key: string | false = '') => {
    if (key !== false) record(key);
    dRef.current = next;
    setD(next);
    setDirty(true);
  };

  const setEl = (id: string, patch: Partial<El>, key: string | false = '') =>
    commit({ ...dRef.current, els: dRef.current.els.map((e) => (e.id === id ? { ...e, ...patch } : e)) }, key);

  const doUndo = () => {
    const s = undo.current.pop();
    if (!s) return;
    redo.current.push(JSON.stringify(dRef.current));
    const l = JSON.parse(s) as Layout;
    dRef.current = l;
    setD(l);
    lastRec.current = { key: '', t: 0 };
    syncStacks();
    if (sel && !l.els.some((e) => e.id === sel)) {
      setSel(null);
      setSheet(null);
    }
  };

  const doRedo = () => {
    const s = redo.current.pop();
    if (!s) return;
    undo.current.push(JSON.stringify(dRef.current));
    const l = JSON.parse(s) as Layout;
    dRef.current = l;
    setD(l);
    lastRec.current = { key: '', t: 0 };
    syncStacks();
  };

  const rect = () => box.current?.getBoundingClientRect() || new DOMRect(0, 0, innerWidth, innerHeight);

  // Place newly added elements in an open spot near center without stacking on top of each other
  const placeNew = (el: Omit<El, 'id' | 'x' | 'y'>) => {
    const jitter = (dRef.current.els.length % 5) * 0.032 - 0.064;
    const created: El = { id: uid(), x: clamp(0.46 + jitter, 0.12, 0.8), y: clamp(0.5 + jitter * 0.8, 0.2, 0.82), ...el };
    const els = created.k === 'look' || created.k === 'point' ? [created, ...dRef.current.els] : [...dRef.current.els, created];
    commit({ ...dRef.current, els });
    setSel(created.id);
    setSheet(null);
  };

  const addKind = (k: Kind) => {
    const info = KIND_INFO[k];
    placeNew({ k, w: info.w, h: info.h, ...clone(info.def) });
  };

  const scaleAll = (factor: number) => {
    const els = dRef.current.els.map((e) => {
      if (e.k === 'look' || e.k === 'point') return e;
      const w = clamp(snapGrid(e.w * factor), 32, 220);
      const h = clamp(snapGrid(e.h * factor), 32, 220);
      return { ...e, w, h: e.k === 'stick' || e.k === 'dpad' ? w : h };
    });
    commit({ ...dRef.current, els }, 'scale');
  };

  const dup = (id: string) => {
    const e = d.els.find((x) => x.id === id);
    if (!e) return;
    const b = rect();
    const c: El = {
      ...clone(e),
      id: uid(),
      x: clamp(e.x + (e.w + 10) / b.width, 0.04, showRail ? 0.88 : 0.96),
      y: clamp(e.y, 0.06, 0.94),
    };
    commit({ ...d, els: [...d.els, c] });
    setSel(c.id);
  };

  const del = (id: string) => {
    commit({ ...d, els: d.els.filter((e) => e.id !== id) });
    setSel(null);
    setSheet(null);
  };

  const order = (id: string, top: boolean) => {
    const e = d.els.find((x) => x.id === id)!;
    const rest = d.els.filter((x) => x.id !== id);
    commit({ ...d, els: top ? [...rest, e] : [e, ...rest] });
  };

  // ---- drag to move (with magnetic alignment snapping) / corner to resize
  const startDrag = (e: PointerEvent, el: El, resize: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    const b = rect();
    const left0 = clamp(el.x * b.width - el.w / 2, EDGE, Math.max(EDGE, b.width - el.w - EDGE));
    const top0 = clamp(el.y * b.height - el.h / 2, EDGE, Math.max(EDGE, b.height - el.h - EDGE));
    const x0 = e.clientX,
      y0 = e.clientY,
      id = e.pointerId;
    const before = JSON.stringify(dRef.current);
    let moved = false;

    // Precompute snap targets from screen centers + other elements
    const xGuides: number[] = [b.width / 2];
    const yGuides: number[] = [b.height / 2];
    if (showRail) xGuides.push(b.width - 66);
    for (const o of dRef.current.els) {
      if (o.id === el.id) continue;
      const ol = clamp(o.x * b.width - o.w / 2, EDGE, Math.max(EDGE, b.width - o.w - EDGE));
      const ot = clamp(o.y * b.height - o.h / 2, EDGE, Math.max(EDGE, b.height - o.h - EDGE));
      xGuides.push(ol + o.w / 2, ol, ol + o.w);
      yGuides.push(ot + o.h / 2, ot, ot + o.h);
    }

    const mv = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      const dx = ev.clientX - x0,
        dy = ev.clientY - y0;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      if (!moved) {
        moved = true;
        undo.current.push(before);
        redo.current.length = 0;
        syncStacks();
        lastRec.current = { key: '', t: 0 };
        setSel(el.id);
      }
      if (resize) {
        let w = Math.max(32, snapGrid(el.w + dx)),
          h = Math.max(32, snapGrid(el.h + dy));
        if (el.k === 'stick' || el.k === 'dpad' || el.k === 'mouse') w = h = Math.max(w, h);
        w = Math.min(w, Math.floor((b.width - 2 * EDGE) / GRID) * GRID);
        h = Math.min(h, Math.floor((b.height - 2 * EDGE) / GRID) * GRID);
        const nx = clamp((left0 + w / 2) / b.width, 0, 1);
        const ny = clamp((top0 + h / 2) / b.height, 0, 1);
        setEl(el.id, { w, h, x: nx, y: ny }, false);
        setGuides({ vx: null, hy: null, hud: `${w}×${h} px` });
      } else {
        let L = clamp(snapGrid(left0 + dx), EDGE, Math.max(EDGE, b.width - el.w - EDGE));
        let T = clamp(snapGrid(top0 + dy), EDGE, Math.max(EDGE, b.height - el.h - EDGE));
        let vx: number | null = null;
        let hy: number | null = null;
        if (snapOn) {
          let bestDx = SNAP_PX + 1;
          for (const gx of xGuides) {
            for (const off of [el.w / 2, 0, el.w]) {
              const diff = Math.abs(L + off - gx);
              if (diff < bestDx) {
                bestDx = diff;
                L = clamp(gx - off, EDGE, Math.max(EDGE, b.width - el.w - EDGE));
                vx = gx;
              }
            }
          }
          let bestDy = SNAP_PX + 1;
          for (const gy of yGuides) {
            for (const off of [el.h / 2, 0, el.h]) {
              const diff = Math.abs(T + off - gy);
              if (diff < bestDy) {
                bestDy = diff;
                T = clamp(gy - off, EDGE, Math.max(EDGE, b.height - el.h - EDGE));
                hy = gy;
              }
            }
          }
        }
        const nx = (L + el.w / 2) / b.width;
        const ny = (T + el.h / 2) / b.height;
        setEl(el.id, { x: nx, y: ny }, false);
        setGuides({ vx, hy, hud: `X ${Math.round(nx * 100)}% · Y ${Math.round(ny * 100)}%` });
      }
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      removeEventListener('pointermove', mv);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      setGuides({ vx: null, hy: null, hud: null });
      if (!moved && ev.type === 'pointerup') {
        const now = performance.now();
        const isDouble = lastTapRef.current.id === el.id && now - lastTapRef.current.t < 360;
        lastTapRef.current = { id: el.id, t: now };
        setSel(el.id);
        setPick(null);
        // Two-stage UX: first tap selects & reveals compact quick bar (no screen blocking);
        // second tap (or tapping "属性" in quick bar) opens the detailed inspector drawer.
        if (isDouble || sheet === 'props') setSheet('props');
        else setSheet(null);
      } else if (moved) {
        setSel(el.id);
      }
    };
    addEventListener('pointermove', mv);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };

  const save = () => onSave({ ...d, preset: false, t: Date.now() });
  const exit = () => {
    if (!dirty || armExit) return onExit();
    setArmExit(true);
    setTimeout(() => setArmExit(false), 3000);
  };

  const cur = d.els.find((e) => e.id === sel) || null;
  const names = (id: string) => all.find((l) => l.id === id)?.name;
  const land = typeof matchMedia === 'function' && matchMedia('(orientation: landscape)').matches;
  const side = !cur ? '' : land ? (cur.x > 0.5 ? 'left' : '') : cur.y > 0.5 ? 'top' : '';
  const toolCls = side === 'left' && sheet === 'props' ? ' tr' : low ? ' low' : '';
  const sheetTop = side === 'top' && !low && toolRef.current ? { top: toolRef.current.getBoundingClientRect().bottom + 8 + 'px' } : undefined;
  const qbarTop = cur && cur.y > 0.68;

  return (
    <div class={`tl-editor tl-ui${preview ? ' preview' : ''}`}>
      <div
        class={`tl-safe${preview ? '' : ' tl-egrid'}`}
        ref={box}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            setSel(null);
            setSheet(null);
            setPick(null);
          }
        }}
      >
        {/* Right-rail safe-zone hint so users never bury buttons behind the sidebar */}
        {showRail && !preview && (
          <div class="tl-rail-zone" aria-hidden="true">
            <span>右侧快捷栏</span>
          </div>
        )}

        {/* Magnetic alignment guide lines */}
        {guides.vx != null && <i class="tl-guide-v" style={{ left: `${guides.vx}px` }} />}
        {guides.hy != null && <i class="tl-guide-h" style={{ top: `${guides.hy}px` }} />}
        {guides.hud && <div class="tl-drag-hud">{guides.hud}</div>}

        {d.els.map((el) => (
          <div key={el.id} style={{ display: 'contents' }} onPointerDown={(e) => !preview && startDrag(e, el, false)}>
            <ElView el={el} op={(el.op ?? 1) * d.op} names={names} edit={!preview} sel={!preview && el.id === sel} uu={uu} />
          </div>
        ))}

        {cur && !preview && (
          <div
            class="tl-handle"
            style={{
              left: `calc(${place(cur).left} + ${Math.min(cur.w, rect().width - 2 * EDGE) - 18}px)`,
              top: `calc(${place(cur).top} + ${Math.min(cur.h, rect().height - 2 * EDGE) - 18}px)`,
            }}
            onPointerDown={(e) => startDrag(e, cur, true)}
            aria-label="拖动调整大小"
          />
        )}
        {!d.els.length && <div class="tl-empty small">点击「+ 添加」放置圆键、鼠标图形、功能夹轮盘或摇杆…</div>}
      </div>

      {/* Main compact editor toolbar */}
      <div class={`tl-etool pop${toolCls}`} ref={toolRef}>
        <input class="input tl-name" value={d.name} maxLength={24} aria-label="键位名称" onInput={(e) => commit({ ...d, name: (e.target as HTMLInputElement).value }, 'name')} />
        <button class={`btn sm${sheet === 'add' ? ' active' : ' primary'}`} onClick={() => (setPreview(false), setSheet(sheet === 'add' ? null : 'add'), setPick(null))}>
          <Icon name="plus" size="sm" />
          添加
        </button>
        <button class="btn sm icon-only" disabled={!canUndo} onClick={doUndo} aria-label="撤销" title="撤销">
          <Icon name="undo" size="sm" />
        </button>
        <button class="btn sm icon-only" disabled={!canRedo} onClick={doRedo} aria-label="重做" title="重做">
          <Icon name="redo" size="sm" />
        </button>
        <button class={`btn sm${snapOn ? ' active' : ''}`} onClick={() => setSnapOn((v) => !v)} title="磁吸对齐辅助线">
          <Icon name="align" size="sm" />
          磁吸
        </button>
        <span class="row" style={{ gap: 2 }} title="整体缩放所有按键">
          <button class="btn sm icon-only" onClick={() => scaleAll(0.92)} aria-label="整体缩小">
            A−
          </button>
          <button class="btn sm icon-only" onClick={() => scaleAll(1.08)} aria-label="整体放大">
            A+
          </button>
        </span>
        <label class="tl-op small">
          透明
          <input type="range" min={0.15} max={1} step={0.05} value={d.op} onInput={(e) => commit({ ...d, op: +(e.target as HTMLInputElement).value }, 'op')} />
        </label>
        <button class={`btn sm${preview ? ' active' : ''}`} onClick={() => (setPreview((v) => !v), setSheet(null))}>
          <Icon name="eye" size="sm" />
          {preview ? '继续改' : '预览'}
        </button>
        <button class="btn sm icon-only" onClick={() => setLow(!low)} aria-label="工具栏换边" title="工具栏上下切换">
          ⇅
        </button>
        <button class="btn sm primary" onClick={save}>
          保存
        </button>
        <button class={`btn sm${armExit ? ' danger' : ''}`} onClick={exit}>
          {armExit ? '放弃？' : '退出'}
        </button>
      </div>

      {/* Non-blocking compact floating Quick-Action Bar for the selected element */}
      {cur && !sheet && !preview && (
        <div class={`tl-qbar pop${qbarTop ? ' top' : ''}`}>
          <span class="tl-qbar-title ellipsis">
            {KIND_INFO[cur.k].name} · {elLabel(cur, names)}
          </span>
          {(cur.k === 'button' || cur.k === 'toggle' || cur.k === 'turbo' || cur.k === 'point') && (
            <button
              class="btn sm"
              onClick={() => {
                setSheet('props');
                setPick({
                  title: '绑定按键 / 组合键 / 鼠标',
                  multi: true,
                  mouse: true,
                  value: cur.codes || [],
                  apply: (c) => setEl(cur.id, { codes: c }),
                });
              }}
            >
              改按键
            </button>
          )}
          <button class="btn sm primary" onClick={() => setSheet('props')}>
            属性
          </button>
          <button class="btn sm icon-only" onClick={() => setEl(cur.id, sq(cur, { w: Math.max(32, cur.w - 6), h: Math.max(32, cur.h - 6) }), 'sz')} aria-label="缩小">
            −
          </button>
          <button class="btn sm icon-only" onClick={() => setEl(cur.id, sq(cur, { w: cur.w + 6, h: cur.h + 6 }), 'sz')} aria-label="放大">
            +
          </button>
          <button class="btn sm" onClick={() => dup(cur.id)}>
            复制
          </button>
          <button class="btn sm danger" onClick={() => del(cur.id)}>
            删除
          </button>
        </div>
      )}

      {/* Categorized 3-tab Add Palette */}
      {sheet === 'add' && (
        <div class="tl-esheet pop scroll">
          <div class="row between tl-sheet-h">
            <h3 style={{ margin: 0 }}>添加按键与控件</h3>
            <button class="btn sm icon-only" onClick={() => setSheet(null)} aria-label="关闭">
              <Icon name="close" size="sm" />
            </button>
          </div>
          <div class="tl-tabs" style={{ marginBottom: 8 }}>
            <button class={`tl-tab${addTab === 'widgets' ? ' on' : ''}`} onClick={() => setAddTab('widgets')}>
              鼠标与功能
            </button>
            <button class={`tl-tab${addTab === 'shortcuts' ? ' on' : ''}`} onClick={() => setAddTab('shortcuts')}>
              常用快捷
            </button>
            <button class={`tl-tab${addTab === 'kinds' ? ' on' : ''}`} onClick={() => setAddTab('kinds')}>
              高级控件
            </button>
          </div>

          {addTab === 'widgets' && (
            <div class="tl-palette">
              {WIDGET_TEMPLATES.map((t) => (
                <button key={t.name} class="tl-pal" onClick={() => placeNew(t.make())}>
                  <span class="tl-pal-vec">{t.icon && <TouchIcon name={t.icon} size={26} />}</span>
                  <span class="col" style={{ gap: 2, alignItems: 'flex-start' }}>
                    <span>{t.name}</span>
                    <span class="small dim">{t.hint}</span>
                  </span>
                </button>
              ))}
            </div>
          )}

          {addTab === 'shortcuts' && (
            <div class="tl-sgrid">
              {SHORTCUT_TEMPLATES.map((t) => (
                <button
                  key={t.name}
                  class="tl-sbtn"
                  onClick={() =>
                    placeNew(
                      t.steps
                        ? { k: 'macro', w: 52, h: 52, label: t.label, steps: clone(t.steps) }
                        : { k: 'button', w: t.w || 48, h: 48, label: t.label, codes: [...(t.codes || [])], shape: t.shape },
                    )
                  }
                >
                  <span class="tl-sbtn-main">{t.label}</span>
                  <span class="small dim">{t.name}</span>
                </button>
              ))}
            </div>
          )}

          {addTab === 'kinds' && (
            <div class="tl-palette">
              {KIND_ORDER.map((k) => (
                <button key={k} class="tl-pal" onClick={() => addKind(k)}>
                  <span class={`tl-pal-ico k-${k}`} />
                  <span class="col" style={{ gap: 2, alignItems: 'flex-start' }}>
                    <span>{KIND_INFO[k].name}</span>
                    <span class="small dim">{KIND_INFO[k].hint}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Compact Property Drawer */}
      {sheet === 'props' && cur && (
        <div class={`tl-esheet pop scroll ${side}`} style={sheetTop}>
          {pick ? (
            <BindPicker req={pick} onClose={() => setPick(null)} />
          ) : (
            <Props
              el={cur}
              all={all}
              self={d.id}
              setEl={(p, key) => setEl(cur.id, p, key)}
              setPick={setPick}
              onDup={() => dup(cur.id)}
              onDel={() => del(cur.id)}
              onOrder={(top) => order(cur.id, top)}
              onClose={() => setSheet(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ properties
function Slider({
  label,
  min,
  max,
  step,
  value,
  onInput,
  fmt = (v: number) => v.toFixed(1),
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onInput: (v: number) => void;
  fmt?: (v: number) => string;
}) {
  return (
    <label class="tl-sl">
      <span>
        {label} <b>{fmt(value)}</b>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onInput={(e) => onInput(+(e.target as HTMLInputElement).value)} />
    </label>
  );
}

function Bind({ label, codes, onPick, onClear }: { label: string; codes?: string[]; onPick: () => void; onClear?: () => void }) {
  return (
    <div class="field">
      <label>{label}</label>
      <div class="row" style={{ gap: 4 }}>
        <button class="btn grow tl-bindbtn" onClick={onPick}>
          {comboLabel(codes)}
        </button>
        {onClear && codes?.length ? (
          <button class="btn sm" onClick={onClear}>
            清除
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Props({
  el,
  all,
  self,
  setEl,
  setPick,
  onDup,
  onDel,
  onOrder,
  onClose,
}: {
  el: El;
  all: Layout[];
  self: string;
  setEl: (p: Partial<El>, key?: string | false) => void;
  setPick: (r: PickReq) => void;
  onDup: () => void;
  onDel: () => void;
  onOrder: (top: boolean) => void;
  onClose: () => void;
}) {
  const info = KIND_INFO[el.k];
  const [armDel, setArmDel] = useState(false);
  const [showIcons, setShowIcons] = useState(false);
  const pickCodes = (title: string, multi: boolean, value: string[] | undefined, apply: (c: string[]) => void, mouse = true) =>
    setPick({ title, multi, mouse, value: value || [], apply });
  const steps = el.steps || [];
  const setSteps = (s: Step[]) => setEl({ steps: s });
  const items = el.items || [];
  const setItems = (it: FolderItem[]) => setEl({ items: it });
  const maxItems = el.fstyle === 'list' ? 10 : 8;
  const shapeable = ['button', 'toggle', 'turbo', 'macro', 'action', 'folder', 'switch'].includes(el.k);

  return (
    <div class="col" style={{ gap: 8 }}>
      <div class="row between tl-sheet-h">
        <h3 style={{ margin: 0 }}>{info.name}</h3>
        <button class="btn sm icon-only" onClick={onClose} aria-label="收起属性">
          <Icon name="close" size="sm" />
        </button>
      </div>
      <div class="small dim">{info.hint}</div>

      <div class="field">
        <label>显示名称（留空自动显示图标或键名）</label>
        <input class="input" value={el.label || ''} maxLength={12} onInput={(e) => setEl({ label: (e.target as HTMLInputElement).value || undefined }, 'label')} />
      </div>

      {/* Built-in Action picker */}
      {el.k === 'action' && (
        <div class="field">
          <label>快捷功能</label>
          <div class="tl-act-grid">
            {ACTION_ORDER.map((a) => (
              <button key={a} class={`tl-act-opt${(el.act || 'zoom') === a ? ' on' : ''}`} onClick={() => setEl({ act: a })}>
                <TouchIcon name={ACTION_INFO[a].icon} size={18} />
                <span>{ACTION_INFO[a].short}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Folder (功能夹 — 轮盘 / 列表) editor */}
      {el.k === 'folder' && (
        <>
          <div class="field">
            <label>展开形式</label>
            <div class="seg">
              <button class={el.fstyle !== 'list' ? 'on' : ''} onClick={() => setEl({ fstyle: 'wheel', items: items.slice(0, 8) })}>
                轮盘（按住滑选 · ≤8）
              </button>
              <button class={el.fstyle === 'list' ? 'on' : ''} onClick={() => setEl({ fstyle: 'list' })}>
                列表（2列展开 · ≤10）
              </button>
            </div>
          </div>
          <div class="field">
            <label>收纳项（{items.length}/{maxItems}）</label>
            {items.map((it, i) => (
              <div class="tl-step" key={it.id}>
                <input
                  class="input tl-fitem-name"
                  value={it.label || ''}
                  placeholder={folderItemLabel(it)}
                  maxLength={8}
                  onInput={(e) => {
                    const n = items.slice();
                    n[i] = { ...it, label: (e.target as HTMLInputElement).value || undefined };
                    setEl({ items: n }, 'fl' + i);
                  }}
                />
                {it.steps?.length && it.steps[0].a === 'text' ? (
                  <input
                    class="input grow"
                    value={it.steps[0].s}
                    placeholder="发送文字"
                    onInput={(e) => {
                      const n = items.slice();
                      n[i] = { ...it, steps: [{ a: 'text', s: (e.target as HTMLInputElement).value }] };
                      setEl({ items: n }, 'ft' + i);
                    }}
                  />
                ) : (
                  <button
                    class="btn sm grow"
                    onClick={() =>
                      pickCodes(`项 ${i + 1} 绑定`, true, it.codes, (c) => {
                        const n = items.slice();
                        n[i] = { ...it, codes: c, steps: undefined, act: undefined };
                        setItems(n);
                      })
                    }
                  >
                    {it.act ? ACTION_INFO[it.act].short : comboLabel(it.codes)}
                  </button>
                )}
                <button class="btn sm icon-only" disabled={i === 0} onClick={() => setItems(move(items, i, -1))} aria-label="上移">
                  ↑
                </button>
                <button class="btn sm icon-only" disabled={i === items.length - 1} onClick={() => setItems(move(items, i, 1))} aria-label="下移">
                  ↓
                </button>
                <button class="btn sm icon-only" onClick={() => setItems(items.filter((_, j) => j !== i))} aria-label="删除项">
                  ✕
                </button>
              </div>
            ))}
            {items.length < maxItems && (
              <div class="row wrap" style={{ gap: 4, marginTop: 4 }}>
                <button
                  class="btn sm"
                  onClick={() =>
                    pickCodes('添加收纳按键', true, [], (c) => setItems([...items, { id: uid(), codes: c }]))
                  }
                >
                  + 按键/组合键
                </button>
                <button
                  class="btn sm"
                  onClick={() => setItems([...items, { id: uid(), label: '短语', steps: [{ a: 'text', s: '12345' }] }])}
                >
                  + 短语文字
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {(el.k === 'button' || el.k === 'toggle' || el.k === 'turbo') && (
        <Bind label="绑定（单键 / 组合键 / 鼠标图形键）" codes={el.codes} onPick={() => pickCodes('绑定按键', true, el.codes, (c) => setEl({ codes: c }))} />
      )}
      {el.k === 'point' && <Bind label="按下时按住" codes={el.codes} onPick={() => pickCodes('点按区按住的键', true, el.codes, (c) => setEl({ codes: c }))} />}
      {el.k === 'turbo' && <Slider label="连发频率（次/秒）" min={2} max={30} step={1} value={el.rate || 10} fmt={(v) => String(v)} onInput={(v) => setEl({ rate: v }, 'rate')} />}
      {el.k === 'mouse' && <Slider label="中轮滑动速度" min={0.3} max={3} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />}
      {el.k === 'button' && (
        <label class="check">
          <input type="checkbox" checked={!!el.drag} onChange={(e) => setEl({ drag: (e.target as HTMLInputElement).checked || undefined })} />
          <span>按住时拖动可转视角（开火键常用）</span>
        </label>
      )}
      {el.k === 'button' && el.drag && <Slider label="拖动灵敏度" min={0.2} max={4} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />}

      {el.k === 'macro' && (
        <div class="field">
          <label>快捷文字 / 宏步骤（按顺序执行，结束自动松开按键）</label>
          {steps.map((st, i) => (
            <div class="tl-step" key={i}>
              <select
                class="input tl-ssel"
                value={st.a}
                onChange={(e) => {
                  const a = (e.target as HTMLSelectElement).value as Step['a'];
                  const n = steps.slice();
                  n[i] = a === 'wait' ? { a, ms: 80 } : a === 'text' ? { a, s: '' } : { a, c: 'c' in st ? st.c : 'Space' };
                  setSteps(n);
                }}
              >
                <option value="text">文字</option>
                <option value="tap">点按</option>
                <option value="down">按下</option>
                <option value="up">松开</option>
                <option value="wait">等待</option>
              </select>
              {'c' in st && (
                <button
                  class="btn sm grow"
                  onClick={() =>
                    pickCodes(`步骤 ${i + 1}`, false, [st.c], ([c]) => {
                      const n = steps.slice();
                      n[i] = { ...st, c };
                      setSteps(n);
                    })
                  }
                >
                  {codeLabel(st.c)}
                </button>
              )}
              {st.a === 'wait' && (
                <span class="row grow" style={{ gap: 4 }}>
                  <input
                    class="input tl-num"
                    type="number"
                    min={0}
                    max={10000}
                    step={10}
                    value={st.ms}
                    onInput={(e) => {
                      const n = steps.slice();
                      n[i] = { a: 'wait', ms: clamp(+(e.target as HTMLInputElement).value || 0, 0, 10000) };
                      setEl({ steps: n }, 'step' + i);
                    }}
                  />
                  <span class="small">ms</span>
                </span>
              )}
              {st.a === 'text' && (
                <input
                  class="input grow"
                  value={st.s}
                  placeholder="要一键输入的文字或指令"
                  onInput={(e) => {
                    const n = steps.slice();
                    n[i] = { a: 'text', s: (e.target as HTMLInputElement).value };
                    setEl({ steps: n }, 'step' + i);
                  }}
                />
              )}
              <button class="btn sm icon-only" disabled={i === 0} onClick={() => setSteps(move(steps, i, -1))} aria-label="上移">
                ↑
              </button>
              <button class="btn sm icon-only" disabled={i === steps.length - 1} onClick={() => setSteps(move(steps, i, 1))} aria-label="下移">
                ↓
              </button>
              <button class="btn sm icon-only" onClick={() => setSteps(steps.filter((_, j) => j !== i))} aria-label="删除步骤">
                ✕
              </button>
            </div>
          ))}
          <div class="row wrap" style={{ gap: 4 }}>
            <button class="btn sm" onClick={() => setSteps([...steps, { a: 'text', s: '' }])}>
              + 文字
            </button>
            <button class="btn sm" onClick={() => pickCodes('添加按键步骤', false, [], ([c]) => setSteps([...steps, { a: 'tap', c }]))}>
              + 按键
            </button>
            <button class="btn sm" onClick={() => setSteps([...steps, { a: 'wait', ms: 80 }])}>
              + 延时
            </button>
          </div>
        </div>
      )}

      {(el.k === 'stick' || el.k === 'dpad') && (
        <div class="field">
          <label>模式</label>
          <div class="seg">
            {(el.k === 'stick' ? (['wasd', 'arrows', 'mouse', 'custom'] as const) : (['arrows', 'wasd', 'custom'] as const)).map((m) => (
              <button
                key={m}
                class={(el.mode || (el.k === 'stick' ? 'wasd' : 'arrows')) === m ? 'on' : ''}
                onClick={() => setEl({ mode: m, dirs: m === 'custom' ? el.dirs || ['KeyW', 'KeyA', 'KeyS', 'KeyD'] : el.dirs })}
              >
                {{ wasd: 'WASD', arrows: '方向键', mouse: '鼠标', custom: '自定义' }[m]}
              </button>
            ))}
          </div>
        </div>
      )}
      {(el.k === 'stick' || el.k === 'dpad') && el.mode === 'custom' && (
        <div class="tl-dirs">
          {['上', '左', '下', '右'].map((n, i) => (
            <button
              key={n}
              class="btn sm"
              onClick={() =>
                pickCodes(`方向「${n}」`, false, [(el.dirs || [])[i]], ([c]) => {
                  const ds = (el.dirs || ['KeyW', 'KeyA', 'KeyS', 'KeyD']).slice();
                  ds[i] = c;
                  setEl({ dirs: ds });
                })
              }
            >
              {n}：{codeLabel((el.dirs || [])[i] || '?')}
            </button>
          ))}
        </div>
      )}
      {el.k === 'stick' && el.mode !== 'mouse' && (
        <Bind
          label="推到边缘额外按下（如冲刺 Shift）"
          codes={el.edge ? [el.edge] : []}
          onPick={() => pickCodes('推到边缘时按下', false, el.edge ? [el.edge] : [], ([c]) => setEl({ edge: c }))}
          onClear={() => setEl({ edge: undefined })}
        />
      )}
      {el.k === 'stick' && el.mode === 'mouse' && <Slider label="鼠标速度" min={0.2} max={4} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />}

      {el.k === 'look' && (
        <>
          <Slider label="视角灵敏度" min={0.2} max={5} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />
          <label class="check">
            <input type="checkbox" checked={!!el.fire} onChange={(e) => setEl({ fire: (e.target as HTMLInputElement).checked ? 'Mouse0' : undefined })} />
            <span>轻点开火</span>
          </label>
          {el.fire && <Bind label="轻点时点按" codes={[el.fire]} onPick={() => pickCodes('轻点时点按', false, [el.fire!], ([c]) => setEl({ fire: c }))} />}
          <Bind
            label="拖动时按住（如 MMO 右键转镜头）"
            codes={el.codes}
            onPick={() => pickCodes('拖动时按住', true, el.codes, (c) => setEl({ codes: c.length ? c : undefined }))}
            onClear={() => setEl({ codes: undefined })}
          />
        </>
      )}

      {el.k === 'scroll' && (
        <>
          <div class="field">
            <label>方向</label>
            <div class="seg">
              <button class={!el.horiz ? 'on' : ''} onClick={() => setEl({ horiz: undefined, w: Math.min(el.w, el.h), h: Math.max(el.w, el.h) })}>
                竖向
              </button>
              <button class={el.horiz ? 'on' : ''} onClick={() => setEl({ horiz: true, w: Math.max(el.w, el.h), h: Math.min(el.w, el.h) })}>
                横向
              </button>
            </div>
          </div>
          <Slider label="滚动速度" min={0.2} max={4} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />
        </>
      )}

      {el.k === 'switch' && (
        <div class="field">
          <label>切换到</label>
          <select class="input" value={el.to} onChange={(e) => setEl({ to: (e.target as HTMLSelectElement).value })}>
            {all
              .filter((l) => l.id !== self)
              .map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
          </select>
        </div>
      )}

      {/* Shape & custom vector icon */}
      {shapeable && (
        <div class="field">
          <label>外观形状与图标</label>
          <div class="row wrap" style={{ gap: 4 }}>
            <div class="seg" style={{ flex: 1 }}>
              {(
                [
                  ['circle', '圆形'],
                  ['round', '胶囊'],
                  ['rect', '圆角方'],
                ] as [Shape, string][]
              ).map(([sh, name]) => (
                <button key={sh} class={(el.shape || 'circle') === sh ? 'on' : ''} onClick={() => setEl({ shape: sh === 'circle' ? undefined : sh })}>
                  {name}
                </button>
              ))}
            </div>
            <button class={`btn sm${showIcons ? ' active' : ''}`} onClick={() => setShowIcons((v) => !v)}>
              {el.icon ? '已设图标' : '选图标'}
            </button>
          </div>
          {showIcons && (
            <div class="tl-ico-grid">
              <button class={`tl-ico-opt${!el.icon ? ' on' : ''}`} onClick={() => setEl({ icon: undefined })}>
                <span class="small">自动</span>
              </button>
              {TOUCH_ICON_LIST.map((ic) => (
                <button key={ic.id} class={`tl-ico-opt${el.icon === ic.id ? ' on' : ''}`} title={ic.label} onClick={() => setEl({ icon: ic.id })}>
                  <TouchIcon name={ic.id} size={22} />
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Quick size presets + fine controls */}
      <div class="field">
        <label>
          尺寸 {el.w}×{el.h}
        </label>
        <div class="row wrap" style={{ gap: 4 }}>
          {[
            ['S', 42],
            ['M', 52],
            ['L', 64],
            ['XL', 80],
          ].map(([tag, sz]) => (
            <button key={tag} class="btn sm" onClick={() => setEl({ w: sz as number, h: sz as number }, 'sz')}>
              {tag}
            </button>
          ))}
          <span class="small" style={{ marginLeft: 4 }}>
            宽
          </span>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { w: Math.max(32, el.w - 4) }), 'w')}>
            −
          </button>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { w: el.w + 4 }), 'w')}>
            +
          </button>
          <span class="small">高</span>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { h: Math.max(32, el.h - 4) }), 'h')}>
            −
          </button>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { h: el.h + 4 }), 'h')}>
            +
          </button>
        </div>
      </div>

      <Slider label="单独透明度" min={0.1} max={1} step={0.05} value={el.op ?? 1} fmt={(v) => Math.round(v * 100) + '%'} onInput={(v) => setEl({ op: v }, 'op')} />

      <div class="row wrap" style={{ gap: 4 }}>
        <button class="btn sm" onClick={onDup}>
          复制
        </button>
        <button class="btn sm" onClick={() => onOrder(true)}>
          置顶
        </button>
        <button class="btn sm" onClick={() => onOrder(false)}>
          置底
        </button>
        <span class="grow" />
        <button class={`btn sm${armDel ? ' danger' : ''}`} onClick={() => (armDel ? onDel() : (setArmDel(true), setTimeout(() => setArmDel(false), 3000)))}>
          {armDel ? '确认删除' : '删除'}
        </button>
      </div>
    </div>
  );
}

const sq = (el: El, p: { w?: number; h?: number }): Partial<El> => {
  if (el.k === 'stick' || el.k === 'dpad' || el.k === 'mouse') {
    const v = p.w ?? p.h!;
    return { w: v, h: v };
  }
  return p;
};
const move = <T,>(a: T[], i: number, d: number): T[] => {
  const n = a.slice();
  const [x] = n.splice(i, 1);
  n.splice(i + d, 0, x);
  return n;
};

// ------------------------------------------------------------------ binding picker
const GROUPS: [string, string[]][] = [
  ['鼠标', ['Mouse0', 'Mouse1', 'Mouse2', 'Mouse3', 'Mouse4', 'WheelUp', 'WheelDown']],
  ['字母', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => 'Key' + c)],
  ['数字', '1234567890'.split('').map((c) => 'Digit' + c)],
  ['F键', Array.from({ length: 12 }, (_, i) => 'F' + (i + 1))],
  ['修饰', ['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft', 'ControlRight', 'ShiftRight', 'AltRight', 'MetaRight']],
  ['功能', ['Space', 'Enter', 'Escape', 'Tab', 'Backspace', 'CapsLock', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'PrintScreen', 'ContextMenu', 'Pause', 'ScrollLock']],
  ['方向', ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']],
  ['符号', ['Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash']],
  ['小键盘', [...'0123456789'.split('').map((c) => 'Numpad' + c), 'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal', 'NumpadEnter', 'NumLock']],
  ['媒体', ['AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp']],
];
const isMouse = (c?: string) => !!c && /^(Mouse|Wheel)/.test(c);

function BindPicker({ req, onClose }: { req: PickReq; onClose: () => void }) {
  const [codes, setCodes] = useState<string[]>(req.value.filter(Boolean));
  const [combo, setCombo] = useState(req.multi && req.value.length > 1);
  const groups = req.mouse ? GROUPS : GROUPS.slice(1);
  const first = req.value[0];
  const [g, setG] = useState(
    () =>
      Math.max(
        0,
        groups.findIndex((x) => x[1].includes(first)),
      ) || (req.mouse ? (isMouse(first) ? 0 : 1) : 0),
  );
  const tap = (c: string) => {
    if (combo) setCodes((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c].slice(0, 6)));
    else {
      req.apply([c]);
      onClose();
    }
  };
  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      if (!HID[e.code] || (e.target as HTMLElement)?.matches?.('input,textarea,select')) return;
      e.preventDefault();
      tap(e.code);
    };
    addEventListener('keydown', kd);
    return () => removeEventListener('keydown', kd);
  });
  return (
    <div class="tl-bind col" style={{ gap: 6 }}>
      <div class="row between tl-sheet-h">
        <h3 style={{ margin: 0 }}>{req.title}</h3>
        <button class="btn sm" onClick={onClose}>
          返回
        </button>
      </div>
      {req.multi && (
        <div class="seg">
          <button class={!combo ? 'on' : ''} onClick={() => setCombo(false)}>
            单键
          </button>
          <button class={combo ? 'on' : ''} onClick={() => setCombo(true)}>
            组合键
          </button>
        </div>
      )}
      {combo && (
        <div class="well tl-combo">
          <div class="tl-chips">{codes.length ? codes.map((c) => <span key={c} class="tag sage">{codeLabel(c)}</span>) : <span class="small dim">依次点击要同时按下的键（按下顺序 = 点击顺序）</span>}</div>
          <div class="row" style={{ gap: 4 }}>
            <button class="btn sm" onClick={() => setCodes([])}>
              清空
            </button>
            <span class="grow" />
            <button
              class="btn sm primary"
              disabled={!codes.length}
              onClick={() => {
                req.apply(codes);
                onClose();
              }}
            >
              完成：{comboLabel(codes)}
            </button>
          </div>
        </div>
      )}
      <div class="tl-groups">
        {groups.map((x, i) => (
          <button key={x[0]} class={g === i ? 'on' : ''} onClick={() => setG(i)}>
            {x[0]}
          </button>
        ))}
      </div>
      <div class="tl-kgrid">
        {groups[g][1].map((c) => (
          <button key={c} class={`tl-kb${codes.includes(c) ? ' on' : ''}`} onClick={() => tap(c)}>
            {codeLabel(c)}
          </button>
        ))}
      </div>
      <div class="small dim">提示：外接键盘时直接按键也能录入。</div>
    </div>
  );
}
