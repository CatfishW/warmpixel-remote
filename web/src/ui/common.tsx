import { ComponentChildren } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { Icon } from './icons.tsx';
import { ms, T } from './fx/motion.ts';
import { sfx } from './fx/sound.ts';

// ---- toasts: step in from the top with a pixel bounce, carry a life bar, step out
type Kind = 'err' | 'ok' | 'info';
type Toast = { id: number; text: string; kind?: Kind; life: number; out?: boolean };
let pushToast: (t: Toast) => void = () => {};
let seq = 0;
export function toast(text: string, kind?: 'err' | 'ok' | 'info') {
  pushToast({ id: ++seq, text, kind, life: kind === 'err' ? 4500 : 2600 });
}
const TOAST_ICON: Record<Kind, string> = { ok: 'check', err: 'alert', info: 'info' };
export function Toasts() {
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => {
    pushToast = (t) => {
      setList((l) => [...l.slice(-3), t]);
      sfx(t.kind === 'err' ? 'err' : 'toast');
      setTimeout(() => setList((l) => l.map((x) => (x.id === t.id ? { ...x, out: true } : x))), t.life);
      setTimeout(() => setList((l) => l.filter((x) => x.id !== t.id)), t.life + ms(T.base));
    };
  }, []);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={`toast ${t.kind || 'info'} ${t.out ? 'out' : ''}`} style={{ '--life': t.life + 'ms' } as any}>
          <Icon name={TOAST_ICON[t.kind || 'info']} size="sm" />
          <span>{t.text}</span>
          <i class="toast-life" />
        </div>
      ))}
    </div>
  );
}

// ---- modal: the whole layer (scrim + card) dissolves in/out through a Bayer dither
export function Modal({ title, onClose, children, wide }: { title: string; onClose?: () => void; children: ComponentChildren; wide?: boolean }) {
  const [closing, setClosing] = useState(false);
  const close = useCallback(() => {
    if (!onClose || closing) return;
    setClosing(true);
    setTimeout(onClose, ms(T.base));
  }, [onClose, closing]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  return (
    <div class={`modal-back ${closing ? 'dither-out' : 'dither-in'}`} onClick={(e) => e.target === e.currentTarget && close()}>
      <div class={`card modal ${closing ? 'out' : ''}`} role="dialog" aria-modal="true" aria-label={title} style={wide ? { width: 'min(880px, 100%)' } : undefined}>
        <div class="row between modal-head">
          <h2 style={{ margin: 0 }}>{title}</h2>
          {onClose && (
            <button class="btn icon-only" onClick={close} aria-label="关闭">
              <Icon name="close" />
            </button>
          )}
        </div>
        {children}
      </div>
    </div>
  );
}

// ---- checkbox: native input kept for a11y/keyboard, visual box draws its tick in pixels
export function Check({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label class="check">
      <input type="checkbox" class="check-native" checked={checked} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
      <span class="check-box" aria-hidden="true">
        <svg viewBox="0 0 7 6" class="tick">
          <path d="M6 0h1v1h-1zM5 1h2v1h-2zM0 2h1v1h-1zM4 2h2v1h-2zM0 3h2v1h-2zM3 3h2v1h-2zM1 4h3v1h-3zM2 5h1v1h-1z" />
        </svg>
      </span>
      <span>
        {label}
        {hint && <span class="small dim"> · {hint}</span>}
      </span>
    </label>
  );
}

const FPS_PRESETS = [0, 30, 60, 90, 120, 144, 165, 240];

/** Frame-rate picker: presets plus a free value (1–240). */
export function FpsPicker({ value, onChange, variant = 'seg' }: { value: number; onChange: (fps: number) => void; variant?: 'seg' | 'btns' }) {
  const custom = !FPS_PRESETS.includes(value);
  const commit = (raw: string) => {
    const n = Math.round(Number(raw));
    if (Number.isFinite(n) && n >= 1) onChange(Math.min(240, n));
  };
  const input = (
    <label class="row fps-custom" style={{ gap: 6 }} title="1–240，超过屏幕刷新率时按屏幕上限">
      <span class="small dim">自定义</span>
      <input
        class="input mono"
        type="number"
        min={1}
        max={240}
        step={1}
        inputMode="numeric"
        style={{ width: 84, minHeight: 36, padding: '4px 8px', outline: custom ? '3px solid var(--sage)' : undefined }}
        value={custom ? value : ''}
        placeholder={String(value)}
        onKeyDown={(e) => e.key === 'Enter' && commit((e.target as HTMLInputElement).value)}
        onBlur={(e) => (e.target as HTMLInputElement).value && commit((e.target as HTMLInputElement).value)}
      />
      <span class="small dim">fps</span>
    </label>
  );
  if (variant === 'btns')
    return (
      <div class="row wrap">
        {FPS_PRESETS.map((f) => (
          <button class={`btn ${value === f ? 'active' : ''}`} onClick={() => onChange(f)}>
            {f || '自动'}
          </button>
        ))}
        {input}
      </div>
    );
  return (
    <div class="row wrap" style={{ gap: 8 }}>
      <div class="seg">
        {FPS_PRESETS.map((f) => (
          <button class={value === f ? 'on' : ''} onClick={() => onChange(f)}>
            {f || '自动'}
          </button>
        ))}
      </div>
      {input}
    </div>
  );
}
