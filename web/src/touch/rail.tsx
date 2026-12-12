// UU-style right-edge quick action rail for Android / touch remote sessions:
// sits cleanly along the right letterbox margin (never blocking the macOS menu bar)
// with crisp minimalist vector line-art icons: 操作 / 键盘 / 显示桌面 / 展示所有窗口.
import { useRef } from 'preact/hooks';
import { haptic } from '../native.ts';
import { TouchIcon } from './icons.tsx';

export interface RailProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  menuOpen: boolean;
  kbdOn: boolean;
  hasActiveMode: boolean;
  onOps: () => void;
  onKbd: () => void;
  onIme: () => void;
  onDesktop: () => void;
  onWindows: () => void;
}

export function QuickRail(p: RailProps) {
  const holdT = useRef(0);
  const heldIme = useRef(false);

  const kbdDown = (e: PointerEvent) => {
    e.stopPropagation();
    heldIme.current = false;
    clearTimeout(holdT.current);
    holdT.current = window.setTimeout(() => {
      heldIme.current = true;
      haptic(14);
      p.onIme();
    }, 420);
  };
  const kbdUp = (e: PointerEvent) => {
    e.stopPropagation();
    clearTimeout(holdT.current);
    if (!heldIme.current && e.type === 'pointerup') {
      haptic(8);
      p.onKbd();
    }
    heldIme.current = false;
  };
  const kbdCancel = () => {
    clearTimeout(holdT.current);
    heldIme.current = false;
  };

  if (p.collapsed) {
    return (
      <button
        type="button"
        class={`tl-rail-tab tl-ui${p.hasActiveMode ? ' accent' : ''}`}
        onClick={p.onToggleCollapse}
        aria-label="展开右侧快捷栏"
      >
        <TouchIcon name="chevron-left" size={16} />
      </button>
    );
  }

  return (
    <aside class="tl-rail tl-ui" aria-label="快捷操作栏">
      <button
        type="button"
        class={`tl-rail-btn${p.menuOpen ? ' on' : ''}`}
        onClick={() => { haptic(8); p.onOps(); }}
        aria-label="操作"
        aria-pressed={p.menuOpen}
      >
        <span class="tl-rail-ico">
          <TouchIcon name="ops" size={22} />
          {p.hasActiveMode && <i class="tl-rail-dot" />}
        </span>
        <span class="tl-rail-lab">操作</span>
      </button>

      <button
        type="button"
        class={`tl-rail-btn${p.kbdOn ? ' on' : ''}`}
        onPointerDown={kbdDown}
        onPointerUp={kbdUp}
        onPointerCancel={kbdCancel}
        onPointerLeave={kbdCancel}
        aria-label="键盘（长按打开输入法）"
        aria-pressed={p.kbdOn}
      >
        <span class="tl-rail-ico">
          <TouchIcon name="keyboard" size={22} />
        </span>
        <span class="tl-rail-lab">键盘</span>
      </button>

      <button type="button" class="tl-rail-btn" onClick={p.onDesktop} aria-label="显示桌面">
        <span class="tl-rail-ico">
          <TouchIcon name="desktop" size={22} />
        </span>
        <span class="tl-rail-lab">显示桌面</span>
      </button>

      <button type="button" class="tl-rail-btn" onClick={p.onWindows} aria-label="展示所有窗口">
        <span class="tl-rail-ico">
          <TouchIcon name="windows" size={22} />
        </span>
        <span class="tl-rail-lab">
          展示所有
          <br />
          窗口
        </span>
      </button>

      <button
        type="button"
        class="tl-rail-fold"
        onClick={p.onToggleCollapse}
        aria-label="收起快捷栏"
        title="收起快捷栏"
      >
        <TouchIcon name="chevron-right" size={14} />
      </button>
    </aside>
  );
}
