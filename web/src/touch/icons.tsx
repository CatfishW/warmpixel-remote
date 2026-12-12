// Crisp minimalist vector icons & interactive widget graphics for Android / touch sessions,
// inspired by UU Remote's translucent circular overlay and right-rail line-art design.
import { h } from 'preact';

export type TouchIconId =
  | 'mouse-left'
  | 'mouse-right'
  | 'mouse-middle'
  | 'mouse-back'
  | 'mouse-fwd'
  | 'wheel-up'
  | 'wheel-down'
  | 'ops'
  | 'keyboard'
  | 'desktop'
  | 'windows'
  | 'zoom'
  | 'zoom-out'
  | 'eye'
  | 'eye-off'
  | 'ime'
  | 'rmode'
  | 'wheel-folder'
  | 'list-folder'
  | 'macro'
  | 'switch'
  | 'fit'
  | 'mode'
  | 'chevron-right'
  | 'chevron-left';

export const TOUCH_ICON_LIST: { id: TouchIconId; label: string }[] = [
  { id: 'mouse-left', label: '鼠标左键' },
  { id: 'mouse-right', label: '鼠标右键' },
  { id: 'mouse-middle', label: '鼠标中键' },
  { id: 'mouse-back', label: '鼠标后退' },
  { id: 'mouse-fwd', label: '鼠标前进' },
  { id: 'wheel-up', label: '滚轮上' },
  { id: 'wheel-down', label: '滚轮下' },
  { id: 'keyboard', label: '键盘' },
  { id: 'ime', label: '输入法' },
  { id: 'zoom', label: '放大镜' },
  { id: 'desktop', label: '显示桌面' },
  { id: 'windows', label: '所有窗口' },
  { id: 'eye', label: '透视/视角' },
  { id: 'rmode', label: '右键模式' },
  { id: 'wheel-folder', label: '轮盘夹' },
  { id: 'list-folder', label: '列表夹' },
  { id: 'macro', label: '宏/短语' },
  { id: 'switch', label: '切键位' },
  { id: 'ops', label: '操作' },
  { id: 'fit', label: '完整桌面' },
  { id: 'mode', label: '指针模式' },
];

/** Map a single mouse/wheel code to its semantic UU-style vector icon. */
export function mouseCodeIcon(codes?: string[]): TouchIconId | null {
  if (!codes || codes.length !== 1) return null;
  switch (codes[0]) {
    case 'Mouse0': return 'mouse-left';
    case 'Mouse1': return 'mouse-right';
    case 'Mouse2': return 'mouse-middle';
    case 'Mouse3': return 'mouse-back';
    case 'Mouse4': return 'mouse-fwd';
    case 'WheelUp': return 'wheel-up';
    case 'WheelDown': return 'wheel-down';
    default: return null;
  }
}

/** Stylized mouse silhouette with highlighted active lobe/wheel/side button (matches UU Remote). */
export function MouseIcon({
  part,
  size = 42,
  activeLeft,
  activeRight,
  activeMid,
}: {
  part?: 'left' | 'right' | 'middle' | 'back' | 'fwd' | 'multi';
  size?: number;
  activeLeft?: boolean;
  activeRight?: boolean;
  activeMid?: boolean;
}) {
  const hiL = part === 'left' || activeLeft;
  const hiR = part === 'right' || activeRight;
  const hiM = part === 'middle' || activeMid;
  const hiB = part === 'back';
  const hiF = part === 'fwd';
  const body = 'rgba(130, 138, 152, 0.36)';
  const hi = 'var(--tl-mouse-hi, rgba(66, 98, 166, 0.82))';
  const hiHot = 'var(--tl-mouse-hot, rgba(96, 146, 255, 0.92))';
  const cut = 'rgba(10, 12, 16, 0.92)';
  const rim = 'rgba(255, 255, 255, 0.24)';

  return (
    <svg class="tl-vec-ico tl-mouse-svg" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      {/* Left upper button lobe */}
      <path
        d="M23.2 5.5 C15.2 5.7 10 11.4 10 19.2 V22.4 H23.2 V17.4 C21.2 16.8 20.1 15.1 20.1 13.1 V11.7 C20.1 9.7 21.2 8 23.2 7.4 Z"
        fill={activeLeft ? hiHot : hiL ? hi : body}
      />
      {/* Right upper button lobe */}
      <path
        d="M24.8 5.5 C32.8 5.7 38 11.4 38 19.2 V22.4 H24.8 V17.4 C26.8 16.8 27.9 15.1 27.9 13.1 V11.7 C27.9 9.7 26.8 8 24.8 7.4 Z"
        fill={activeRight ? hiHot : hiR ? hi : body}
      />
      {/* Lower palm body */}
      <path
        d="M10 24.2 H38 V29.6 C38 37.3 32.1 42.5 24 42.5 C15.9 42.5 10 37.3 10 29.6 Z"
        fill={body}
      />
      {/* Scroll wheel recess & pill */}
      <rect x="20.6" y="8.2" width="6.8" height="10.4" rx="3.4" fill={cut} />
      <rect
        x="22"
        y="9.6"
        width="4"
        height="7.6"
        rx="2"
        fill={activeMid ? hiHot : hiM ? hi : 'rgba(182, 190, 204, 0.56)'}
        stroke={hiM ? 'rgba(220, 234, 255, 0.7)' : 'none'}
        stroke-width="0.7"
      />
      {/* Crisp divider lines */}
      <line x1="10" y1="23.3" x2="38" y2="23.3" stroke={cut} stroke-width="1.8" />
      <line x1="24" y1="5.5" x2="24" y2="8.4" stroke={cut} stroke-width="1.6" />
      <line x1="24" y1="18.4" x2="24" y2="23.3" stroke={cut} stroke-width="1.6" />
      {/* Side thumb buttons (only for back/fwd) */}
      {(hiB || hiF) && (
        <>
          <rect x="6.8" y="18.2" width="2.6" height="6.2" rx="1.3" fill={hiF ? hiHot : 'rgba(182, 190, 204, 0.48)'} />
          <rect x="6.8" y="25.6" width="2.6" height="6.2" rx="1.3" fill={hiB ? hiHot : 'rgba(182, 190, 204, 0.48)'} />
        </>
      )}
      {/* Subtle outer silhouette rim */}
      <rect x="10" y="5.5" width="28" height="37" rx="14" fill="none" stroke={rim} stroke-width="1.1" />
    </svg>
  );
}

/** Vertical scroll wheel capsule with triple chevrons (matches UU Remote right-side scroll buttons). */
function WheelCapsule({ dir, size = 34 }: { dir: 'up' | 'down'; size?: number }) {
  const tri =
    dir === 'up'
      ? ['M18 11 L22.5 16 H13.5 Z', 'M18 17.5 L22.5 22.5 H13.5 Z', 'M18 24 L22.5 29 H13.5 Z']
      : ['M18 15 L22.5 10 H13.5 Z', 'M18 21.5 L22.5 16.5 H13.5 Z', 'M18 28 L22.5 23 H13.5 Z'];
  return (
    <svg class="tl-vec-ico" width={size} height={size} viewBox="0 0 36 36" aria-hidden="true">
      <rect x="10.5" y="4.5" width="15" height="27" rx="7.5" fill="rgba(140, 148, 162, 0.34)" stroke="rgba(255,255,255,0.28)" stroke-width="1.2" />
      {tri.map((d, i) => (
        <path key={i} d={d} fill="rgba(12, 14, 18, 0.88)" />
      ))}
    </svg>
  );
}

/** Crisp minimalist 24×24 vector icons matching UU Remote's Android line-art language. */
export function TouchIcon({ name, size = 24, class: cls }: { name: TouchIconId; size?: number; class?: string }) {
  if (name === 'mouse-left') return <MouseIcon part="left" size={size} />;
  if (name === 'mouse-right') return <MouseIcon part="right" size={size} />;
  if (name === 'mouse-middle') return <MouseIcon part="middle" size={size} />;
  if (name === 'mouse-back') return <MouseIcon part="back" size={size} />;
  if (name === 'mouse-fwd') return <MouseIcon part="fwd" size={size} />;
  if (name === 'wheel-up') return <WheelCapsule dir="up" size={size} />;
  if (name === 'wheel-down') return <WheelCapsule dir="down" size={size} />;

  const common = {
    class: `tl-vec-ico ${cls || ''}`,
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round' as const,
    'stroke-linejoin': 'round' as const,
    'aria-hidden': true as const,
  };

  switch (name) {
    case 'ops':
      // Exact dual toggle-slider pills from UU Remote's "操作" icon
      return (
        <svg {...common}>
          <rect x="3" y="4.5" width="18" height="6" rx="3" />
          <circle cx="8" cy="7.5" r="1.4" fill="currentColor" stroke="none" />
          <rect x="3" y="13.5" width="18" height="6" rx="3" />
          <circle cx="16" cy="16.5" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'keyboard':
      // Clean rounded keyboard with key matrix & spacebar
      return (
        <svg {...common}>
          <rect x="2.5" y="5" width="19" height="14" rx="2.6" />
          <line x1="6" y1="9" x2="7.5" y2="9" />
          <line x1="10" y1="9" x2="11.5" y2="9" />
          <line x1="14" y1="9" x2="15.5" y2="9" />
          <line x1="17.8" y1="9" x2="18.2" y2="9" />
          <line x1="6" y1="12.2" x2="7.5" y2="12.2" />
          <line x1="10" y1="12.2" x2="11.5" y2="12.2" />
          <line x1="14" y1="12.2" x2="15.5" y2="12.2" />
          <line x1="17.8" y1="12.2" x2="18.2" y2="12.2" />
          <line x1="8" y1="15.5" x2="16" y2="15.5" />
        </svg>
      );
    case 'desktop':
      // Clean monitor with desktop app icons on left + bottom stand (UU "显示桌面")
      return (
        <svg {...common}>
          <rect x="2.5" y="4" width="19" height="13" rx="2.4" />
          <line x1="8" y1="20.2" x2="16" y2="20.2" />
          <rect x="5.5" y="6.8" width="2" height="2" rx="0.4" fill="currentColor" stroke="none" />
          <rect x="8.8" y="6.8" width="2" height="2" rx="0.4" fill="currentColor" stroke="none" />
          <rect x="5.5" y="10.2" width="2" height="2" rx="0.4" fill="currentColor" stroke="none" />
          <rect x="8.8" y="10.2" width="2" height="2" rx="0.4" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'windows':
      // Clean 4-pane window grid (UU "展示所有窗口")
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2.4" />
          <line x1="3" y1="12" x2="21" y2="12" />
          <line x1="12" y1="4" x2="12" y2="12" />
          <line x1="14.5" y1="12" x2="14.5" y2="20" />
        </svg>
      );
    case 'zoom':
      // Magnifying glass with + (UU bottom-left zoom button)
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="6.8" />
          <line x1="16" y1="16" x2="20.5" y2="20.5" />
          <line x1="11" y1="8.2" x2="11" y2="13.8" />
          <line x1="8.2" y1="11" x2="13.8" y2="11" />
        </svg>
      );
    case 'zoom-out':
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="6.8" />
          <line x1="16" y1="16" x2="20.5" y2="20.5" />
          <line x1="8.2" y1="11" x2="13.8" y2="11" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...common}>
          <path d="M2.5 12 C5 7.4 8.3 5.5 12 5.5 C15.7 5.5 19 7.4 21.5 12 C19 16.6 15.7 18.5 12 18.5 C8.3 18.5 5 16.6 2.5 12 Z" />
          <circle cx="12" cy="12" r="2.8" />
        </svg>
      );
    case 'eye-off':
      return (
        <svg {...common}>
          <path d="M3 3 L21 21" />
          <path d="M10.6 5.7 C11.1 5.6 11.5 5.5 12 5.5 C15.7 5.5 19 7.4 21.5 12 C20.6 13.7 19.4 15.1 18 16.2" />
          <path d="M6.4 7.6 C4.8 8.8 3.5 10.2 2.5 12 C5 16.6 8.3 18.5 12 18.5 C13.5 18.5 14.9 18.2 16.2 17.5" />
        </svg>
      );
    case 'ime':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="M12 7.5 V16.5" />
          <rect x="7.5" y="9.5" width="9" height="4.2" rx="1" />
        </svg>
      );
    case 'rmode':
      return (
        <svg {...common}>
          <rect x="6" y="3.5" width="12" height="17" rx="6" />
          <line x1="12" y1="3.5" x2="12" y2="11" />
          <line x1="6" y1="11" x2="18" y2="11" />
          <path d="M12.8 4.4 C15.6 4.7 17.2 6.8 17.2 10.2 H12.8 Z" fill="currentColor" stroke="none" opacity="0.72" />
        </svg>
      );
    case 'wheel-folder':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="3" />
          <line x1="12" y1="3.5" x2="12" y2="9" />
          <line x1="19.4" y1="16.2" x2="14.6" y2="13.5" />
          <line x1="4.6" y1="16.2" x2="9.4" y2="13.5" />
        </svg>
      );
    case 'list-folder':
      return (
        <svg {...common}>
          <rect x="4" y="4" width="16" height="16" rx="2.6" />
          <line x1="8" y1="8.8" x2="16" y2="8.8" />
          <line x1="8" y1="12" x2="16" y2="12" />
          <line x1="8" y1="15.2" x2="13.5" y2="15.2" />
        </svg>
      );
    case 'macro':
      return (
        <svg {...common}>
          <path d="M13 2.8 L5.5 13 H12 L11 21.2 L18.5 11 H12 Z" />
        </svg>
      );
    case 'switch':
      return (
        <svg {...common}>
          <path d="M7 8 H18 L15 5" />
          <path d="M17 16 H6 L9 19" />
        </svg>
      );
    case 'fit':
      return (
        <svg {...common}>
          <path d="M4 9 V4 H9" />
          <path d="M15 4 H20 V9" />
          <path d="M20 15 V20 H15" />
          <path d="M9 20 H4 V15" />
        </svg>
      );
    case 'mode':
      return (
        <svg {...common}>
          <path d="M6 4 L18 11 L12.5 12.6 L10.2 18.2 Z" />
          <circle cx="17.5" cy="17.5" r="2.2" />
        </svg>
      );
    case 'chevron-right':
      return (
        <svg {...common}>
          <path d="M9.5 6.5 L15 12 L9.5 17.5" />
        </svg>
      );
    case 'chevron-left':
      return (
        <svg {...common}>
          <path d="M14.5 6.5 L9 12 L14.5 17.5" />
        </svg>
      );
  }
}

/** Smooth rounded directional arrow for the UU-style circular D-pad (0 up, 1 left, 2 down, 3 right). */
export function VecArrow({ dir = 0, size = 18 }: { dir?: number; size?: number }) {
  return (
    <svg
      class="tl-vec-arrow"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      style={{ transform: `rotate(${[0, -90, 180, 90][dir]}deg)` }}
      aria-hidden="true"
    >
      <path d="M10 3.2 L16.2 9.8 H12.4 V16.4 H7.6 V9.8 H3.8 Z" fill="currentColor" />
    </svg>
  );
}

/** Clean modern pointer cursor for trackpad mode in UU-modern overlay style. */
export function VecCursor() {
  return (
    <svg width="18" height="24" viewBox="0 0 18 24" aria-hidden="true" style="display:block;shape-rendering:geometricPrecision">
      <path
        d="M2.2 1.8 L15.4 13.4 L9.8 14.1 L12.6 20.6 L9.9 21.8 L7.1 15.3 L2.2 19.6 Z"
        fill="#ffffff"
        stroke="#0b0d12"
        stroke-width="1.6"
        stroke-linejoin="round"
      />
    </svg>
  );
}
