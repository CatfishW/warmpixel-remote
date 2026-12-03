// The floating control (悬浮球 — square here): drag to move (snaps to a side
// edge), tap to open the mini menu.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ViewPrefs } from '../store.ts';
import { Icon } from '../ui/icons.tsx';
import { PixGlyph } from './pix.tsx';
import { clamp } from './types.ts';

const SIZE = 44;
const DOCK = 64;
const PAD = 4; // keeps the pixel border on screen at the edges
const at = (f: number) => `calc(${PAD}px + ${f} * (100% - ${SIZE + 2 * PAD}px))`;

export function Ball({ pos, setPos, onTap, open }: { pos: { x: number; y: number }; setPos: (p: { x: number; y: number }) => void; onTap: () => void; open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [idle, setIdle] = useState(false);
  const idleT = useRef(0);
  const wake = () => {
    setIdle(false);
    clearTimeout(idleT.current);
    idleT.current = window.setTimeout(() => setIdle(true), 2600);
  };
  useEffect(() => {
    wake();
    return () => clearTimeout(idleT.current);
  }, [open]);

  const down = (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    wake();
    const node = ref.current!;
    const box = node.parentElement!.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    const ox = e.clientX - r.left,
      oy = e.clientY - r.top;
    const x0 = e.clientX,
      y0 = e.clientY,
      id = e.pointerId;
    let moved = false;
    let cur = pos;
    const mv = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
      moved = true;
      cur = {
        x: clamp((ev.clientX - ox - box.left - PAD) / Math.max(1, box.width - SIZE - 2 * PAD), 0, 1),
        y: clamp((ev.clientY - oy - box.top - PAD) / Math.max(1, box.height - SIZE - 2 * PAD), 0, 1),
      };
      node.style.left = at(cur.x);
      node.style.top = at(cur.y);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      removeEventListener('pointermove', mv);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      if (moved) {
        cur = { x: cur.x < 0.5 ? 0 : 1, y: cur.y }; // snap to the nearest side so it stays out of the way
        node.style.left = at(cur.x);
        setPos(cur);
      } else if (ev.type === 'pointerup') onTap();
      wake();
    };
    addEventListener('pointermove', mv);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };

  return (
    <div
      ref={ref}
      class={`tl-ball tl-ui${open ? ' on' : ''}${idle && !open ? ' idle' : ''}`}
      style={{ left: at(pos.x), top: at(pos.y) }}
      onPointerDown={down}
      onTouchStart={(e) => e.preventDefault()}
      role="button"
      aria-label="触控菜单"
    >
      <PixGlyph name="ball" size={22} />
    </div>
  );
}

export interface MenuProps {
  ball: { x: number; y: number };
  prefs: ViewPrefs;
  setPrefs: (p: Partial<ViewPrefs>) => void;
  layoutName: string;
  zoomed: boolean;
  kbdOn: boolean;
  onKbd: () => void;
  onIme: () => void;
  onLayouts: () => void;
  onEdit: () => void;
  onZoomReset: () => void;
  onFit?: () => void;
  onRelease: () => void;
  openPanel: (p: string) => void;
  onClose: () => void;
}

const MODES: { id: ViewPrefs['touchMode']; label: string }[] = [
  { id: 'trackpad', label: '触控板' },
  { id: 'direct', label: '直接点击' },
  { id: 'game', label: '游戏视角' },
];
const PANELS: { id: string; icon: string; label: string }[] = [
  { id: 'display', icon: 'monitor', label: '画面' },
  { id: 'keys', icon: 'keyboard', label: '快捷键' },
  { id: 'files', icon: 'folder', label: '文件' },
  { id: 'chat', icon: 'chat', label: '消息' },
  { id: 'power', icon: 'shield', label: '电源' },
  { id: 'more', icon: 'chart', label: '更多' },
];

export function Menu(m: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const box = (el.offsetParent as HTMLElement | null)?.getBoundingClientRect() || new DOMRect(0, 0, innerWidth, innerHeight);
    const w = el.offsetWidth,
      h = el.offsetHeight;
    const bx = PAD + m.ball.x * (box.width - SIZE - 2 * PAD),
      by = PAD + m.ball.y * (box.height - SIZE - 2 * PAD);
    let left = m.ball.x < 0.5 ? bx + SIZE + 10 : bx - w - 10;
    if (left < 4 || left + w > box.width - 4) left = (box.width - w) / 2;
    // stay below the session dock (top centre, above this layer)
    const top = clamp(by - 12, DOCK, Math.max(DOCK, box.height - h - 4));
    setPos({ left, top });
  }, [m.ball.x, m.ball.y]);
  const tip = {
    trackpad: '单指移动光标 · 轻点左键 · 双指轻点右键 · 双指滑动滚动 · 点两下再拖动=拖拽',
    direct: '手指在哪光标就在哪 · 轻点点击 · 长按右键 · 拖动=按住左键拖',
    game: '拖动=转动视角（相对移动）· 轻点=左键开火',
  }[m.prefs.touchMode || 'trackpad'];
  return (
    <div ref={ref} class="tl-menu pop tl-ui scroll" style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden' }}>
      <div class="row between" style={{ marginBottom: 8 }}>
        <span>触控</span>
        <button class="btn sm icon-only" onClick={m.onClose} aria-label="关闭">
          <Icon name="close" size="sm" />
        </button>
      </div>
      <div class="tl-mcols">
        <div class="tl-mcol">
          <div class="seg tl-modes">
            {MODES.map((x) => (
              <button class={m.prefs.touchMode === x.id ? 'on' : ''} onClick={() => m.setPrefs({ touchMode: x.id })}>
                {x.label}
              </button>
            ))}
          </div>
          <div class="small dim tl-tip">{tip}</div>
          <div class="tl-mgrid">
            <button class={`btn${m.kbdOn ? ' active' : ''}`} onClick={m.onKbd}>
              <Icon name="keyboard" size="sm" />
              键盘
            </button>
            <button class="btn" onClick={m.onIme}>
              <Icon name="chat" size="sm" />
              输入法
            </button>
            <button class="btn" onClick={m.onLayouts}>
              <Icon name="game" size="sm" />
              <span class="ellipsis">{m.layoutName}</span>
            </button>
            <button class="btn" onClick={m.onEdit}>
              <Icon name="gear" size="sm" />
              编辑键位
            </button>
            <button class="btn" onClick={() => m.setPrefs({ touchKeys: m.prefs.touchKeys === false })}>
              <Icon name="eye" size="sm" />
              {m.prefs.touchKeys !== false ? '隐藏键位' : '显示键位'}
            </button>
            <button class="btn" onClick={m.onFit ?? m.onZoomReset} disabled={!m.onFit && !m.zoomed}>
              <Icon name="full" size="sm" />
              {m.onFit ? '完整桌面' : '缩放复位'}
            </button>
          </div>
        </div>
        <div class="tl-mcol">
          <div class="tl-mgrid six">
            {PANELS.map((p) => (
              <button class="btn" onClick={() => m.openPanel(p.id)} aria-label={p.label}>
                <Icon name={p.icon} size="sm" />
                {p.label}
              </button>
            ))}
          </div>
          <label class="tl-sl">
            <span>光标速度 {(m.prefs.touchSpeed || 1).toFixed(1)}×</span>
            <input type="range" min={0.4} max={3} step={0.1} value={m.prefs.touchSpeed || 1} onInput={(e) => m.setPrefs({ touchSpeed: +(e.target as HTMLInputElement).value })} />
          </label>
          <label class="tl-sl">
            <span>视角灵敏度 {(m.prefs.touchLook || 1).toFixed(1)}×</span>
            <input type="range" min={0.2} max={4} step={0.1} value={m.prefs.touchLook || 1} onInput={(e) => m.setPrefs({ touchLook: +(e.target as HTMLInputElement).value })} />
          </label>
          <div class="row between">
            <label class="check" style={{ margin: 0 }}>
              <input type="checkbox" checked={m.prefs.touchHaptics !== false} onChange={(e) => m.setPrefs({ touchHaptics: (e.target as HTMLInputElement).checked })} />
              <span class="small">按键震动</span>
            </label>
            <button class="btn sm" onClick={m.onRelease}>
              松开所有按键
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
