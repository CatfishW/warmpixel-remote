// Floating control ball (optional compact mode) + unified Operations Menu (操作中心).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ViewPrefs } from '../store.ts';
import { Icon } from '../ui/icons.tsx';
import { TouchIcon } from './icons.tsx';
import { PixGlyph } from './pix.tsx';
import { clamp, type Layout } from './types.ts';

const SIZE = 44;
const DOCK = 20;
const PAD = 6;
const at = (f: number) => `calc(${PAD}px + ${f} * (100% - ${SIZE + 2 * PAD}px))`;

export function Ball({
  pos,
  setPos,
  onTap,
  open,
  uu = true,
}: {
  pos: { x: number; y: number };
  setPos: (p: { x: number; y: number }) => void;
  onTap: () => void;
  open: boolean;
  uu?: boolean;
}) {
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
        cur = { x: cur.x < 0.5 ? 0 : 1, y: cur.y };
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
      {uu ? <TouchIcon name="ops" size={20} /> : <PixGlyph name="ball" size={22} />}
    </div>
  );
}

export interface MenuProps {
  ball: { x: number; y: number };
  anchoredRight?: boolean;
  prefs: ViewPrefs;
  setPrefs: (p: Partial<ViewPrefs>) => void;
  layoutId: string;
  layoutName: string;
  quickPresets: Layout[];
  onQuickPreset: (id: string) => void;
  zoomed: boolean;
  kbdOn: boolean;
  rightMode: boolean;
  onToggleRightMode: () => void;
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
  { id: 'display', icon: 'monitor', label: '画面画质' },
  { id: 'keys', icon: 'keyboard', label: '快捷键' },
  { id: 'files', icon: 'folder', label: '文件传输' },
  { id: 'term', icon: 'terminal', label: '远程终端' },
  { id: 'chat', icon: 'chat', label: '消息' },
  { id: 'power', icon: 'shield', label: '隐私电源' },
  { id: 'more', icon: 'chart', label: '录制性能' },
];

export function Menu(m: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const box = (el.offsetParent as HTMLElement | null)?.getBoundingClientRect() || new DOMRect(0, 0, innerWidth, innerHeight);
    const w = el.offsetWidth,
      h = el.offsetHeight;
    if (m.anchoredRight) {
      const left = clamp(box.width - w - 70, 8, Math.max(8, box.width - w - 8));
      const top = clamp((box.height - h) / 2, DOCK, Math.max(DOCK, box.height - h - 8));
      setPos({ left, top });
      return;
    }
    const bx = PAD + m.ball.x * (box.width - SIZE - 2 * PAD),
      by = PAD + m.ball.y * (box.height - SIZE - 2 * PAD);
    let left = m.ball.x < 0.5 ? bx + SIZE + 10 : bx - w - 10;
    if (left < 4 || left + w > box.width - 4) left = (box.width - w) / 2;
    const top = clamp(by - 12, DOCK, Math.max(DOCK, box.height - h - 4));
    setPos({ left, top });
  }, [m.ball.x, m.ball.y, m.anchoredRight]);

  const tip = {
    trackpad: '单指移光标 · 轻点左键 · 双指轻点右键 · 双指滑滚轮 · 双击拖动=拖拽',
    direct: '指哪点哪 · 轻点左键 · 长按右键 · 拖动=按住左键拖',
    game: '拖动=相对视角转动 · 轻点=左键开火',
  }[m.prefs.touchMode || 'trackpad'];

  const isUU = m.prefs.touchStyle !== 'pixel';
  const railOn = m.prefs.touchRail !== false;

  return (
    <div ref={ref} class="tl-menu pop tl-ui scroll" style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden' }}>
      <div class="row between" style={{ marginBottom: 8 }}>
        <span class="row" style={{ gap: 6 }}>
          <Icon name="ops" size="sm" />
          <span>操作中心</span>
        </span>
        <div class="row" style={{ gap: 4 }}>
          <button
            class={`btn sm${!m.prefs.dockHidden ? ' active' : ''}`}
            onClick={() => m.setPrefs({ dockHidden: !m.prefs.dockHidden })}
          >
            {m.prefs.dockHidden ? '显示顶栏' : '隐藏顶栏'}
          </button>
          <button class="btn sm icon-only" onClick={m.onClose} aria-label="关闭">
            <Icon name="close" size="sm" />
          </button>
        </div>
      </div>

      {/* Quick preset strip */}
      <div class="tl-qpresets">
        {m.quickPresets.map((l) => (
          <button
            key={l.id}
            class={`tl-qchip${m.layoutId === l.id && m.prefs.touchKeys !== false ? ' on' : ''}`}
            onClick={() => m.onQuickPreset(l.id)}
          >
            {l.name}
          </button>
        ))}
        <button class="tl-qchip more" onClick={m.onLayouts}>
          全部方案 ›
        </button>
      </div>

      <div class="tl-mcols">
        <div class="tl-mcol">
          <div class="seg tl-modes">
            {MODES.map((x) => (
              <button key={x.id} class={m.prefs.touchMode === x.id ? 'on' : ''} onClick={() => m.setPrefs({ touchMode: x.id })}>
                {x.label}
              </button>
            ))}
          </div>
          <div class="small dim tl-tip">{tip}</div>
          <div class="tl-mgrid">
            <button class={`btn${m.kbdOn ? ' active' : ''}`} onClick={m.onKbd}>
              <Icon name="keyboard" size="sm" />
              虚拟键盘
            </button>
            <button class="btn" onClick={m.onIme}>
              <Icon name="chat" size="sm" />
              系统输入法
            </button>
            <button class="btn" onClick={m.onEdit}>
              <Icon name="gear" size="sm" />
              自定义编辑
            </button>
            <button class={`btn${m.rightMode ? ' active' : ''}`} onClick={m.onToggleRightMode}>
              <Icon name="mouse" size="sm" />
              {m.rightMode ? '右键模式：开' : '右键模式'}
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
              <button key={p.id} class="btn" onClick={() => m.openPanel(p.id)} aria-label={p.label}>
                <Icon name={p.icon} size="sm" />
                {p.label}
              </button>
            ))}
            <button class="btn" onClick={m.onRelease} aria-label="松开所有按键">
              <Icon name="refresh" size="sm" />
              松开按键
            </button>
          </div>
          <label class="tl-sl">
            <span>光标速度 {(m.prefs.touchSpeed || 1).toFixed(1)}×</span>
            <input type="range" min={0.4} max={3} step={0.1} value={m.prefs.touchSpeed || 1} onInput={(e) => m.setPrefs({ touchSpeed: +(e.target as HTMLInputElement).value })} />
          </label>
          <label class="tl-sl">
            <span>视角灵敏度 {(m.prefs.touchLook || 1).toFixed(1)}×</span>
            <input type="range" min={0.2} max={4} step={0.1} value={m.prefs.touchLook || 1} onInput={(e) => m.setPrefs({ touchLook: +(e.target as HTMLInputElement).value })} />
          </label>
          <div class="row wrap" style={{ gap: '6px 12px', marginTop: 4 }}>
            <label class="check" style={{ margin: 0 }}>
              <input type="checkbox" checked={isUU} onChange={(e) => m.setPrefs({ touchStyle: (e.target as HTMLInputElement).checked ? 'uu' : 'pixel' })} />
              <span class="small">现代圆键</span>
            </label>
            <label class="check" style={{ margin: 0 }}>
              <input type="checkbox" checked={railOn} onChange={(e) => m.setPrefs({ touchRail: (e.target as HTMLInputElement).checked })} />
              <span class="small">右侧边栏</span>
            </label>
            <label class="check" style={{ margin: 0 }}>
              <input type="checkbox" checked={m.prefs.touchHaptics !== false} onChange={(e) => m.setPrefs({ touchHaptics: (e.target as HTMLInputElement).checked })} />
              <span class="small">震动反馈</span>
            </label>
          </div>
        </div>
      </div>
    </div>
  );
}
