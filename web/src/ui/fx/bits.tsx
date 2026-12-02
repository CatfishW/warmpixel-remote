// Small home-screen effects: decoding readouts, the segmented device-code input,
// the "+1 已复制" float, pixel bursts and the empty-state / download illustrations.
import { useEffect, useRef, useState } from 'preact/hooks';
import { reduced } from './motion.ts';
import { ARROW_DOWN, LAPTOP, MONITOR, PHONE, Sprite } from './sprites.ts';

// ------------------------------------------------------------------ decode
const GLYPHS = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ#%&';
/** Scrambles then resolves left-to-right whenever `text` changes (~0.5 s). */
export function Decode({ text, class: cls }: { text: string; class?: string }) {
  const [out, setOut] = useState(text);
  useEffect(() => {
    if (reduced() || !text) {
      setOut(text);
      return;
    }
    const n = text.length;
    const frames = 14;
    let f = 0;
    const id = setInterval(() => {
      f++;
      const solved = Math.floor((f / frames) * (n + 2)) - 2; // a short all-scrambled lead-in
      let s = '';
      for (let i = 0; i < n; i++) s += i < solved || text[i] === ' ' ? text[i] : GLYPHS[(Math.random() * GLYPHS.length) | 0];
      setOut(s);
      if (solved >= n) clearInterval(id);
    }, 34);
    return () => clearInterval(id);
  }, [text]);
  return (
    <span class={`decode ${cls || ''}`} aria-label={text}>
      {out.split('').map((c, i) => (
        <span key={i} class={c === ' ' ? 'gap' : c !== text[i] ? 'scr' : ''}>
          {c === ' ' ? '' : c}
        </span>
      ))}
    </span>
  );
}

// ------------------------------------------------------------------ segmented device-code input
/**
 * 3×3 digit slots over a transparent native <input> (keeps numeric keyboards,
 * paste, autofill and a11y). Each keystroke pops the new digit and bounces its
 * group; the next slot shows a blinking pixel caret.
 */
export function CodeInput({ value, onInput, placeholder }: { value: string; onInput: (e: Event) => void; placeholder?: string }) {
  const [focus, setFocus] = useState(false);
  const digits = value.replace(/\D/g, '');
  const n = digits.length;
  const prev = useRef(n);
  const grew = n > prev.current;
  useEffect(() => {
    prev.current = n;
  }, [n]);
  const active = Math.min(2, Math.floor(Math.max(0, n - 1) / 3));
  return (
    <div class={`codebox ${focus ? 'focus' : ''} ${n === 9 ? 'full' : ''}`}>
      <div class="codebox-slots" aria-hidden="true">
        {[0, 1, 2].map((g) => (
          <span key={g === active && grew ? `g${g}-${n}` : `g${g}`} class={`cg ${g === active && grew ? 'bump' : ''}`}>
            {[0, 1, 2].map((i) => {
              const k = g * 3 + i;
              const ch = digits[k];
              return (
                <span key={k} class={`cs ${ch ? 'on' : ''} ${focus && k === Math.min(n, 8) && n < 9 ? 'caret' : ''} ${grew && k === n - 1 ? 'new' : ''}`}>
                  {ch || '0'}
                </span>
              );
            })}
          </span>
        ))}
      </div>
      <input
        class="codebox-native"
        inputMode="numeric"
        autoComplete="off"
        aria-label="对方设备代码"
        placeholder={placeholder}
        value={value}
        onInput={onInput}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
      />
    </div>
  );
}

// ------------------------------------------------------------------ float-up text
/** A pixel label that floats up from (x, y) and vanishes. Fire-and-forget DOM node. */
export function floatText(x: number, y: number, text: string, kind: 'ok' | 'info' = 'ok') {
  if (reduced()) return;
  const el = document.createElement('div');
  el.className = `float-tip ${kind}`;
  el.textContent = text;
  el.style.left = Math.round(x) + 'px';
  el.style.top = Math.round(y) + 'px';
  document.body.appendChild(el);
  const kill = () => el.remove();
  el.addEventListener('animationend', kill);
  setTimeout(kill, 1200);
}

// ------------------------------------------------------------------ pixel burst
const BURST_COLS = ['var(--sage)', 'var(--sage-2)', 'var(--butter)', 'var(--clay)', 'var(--card)'];
/** One-shot square confetti. Rendered once per mount; positions are stable for that mount. */
export function Burst({ n = 22, spread = 150, class: cls }: { n?: number; spread?: number; class?: string }) {
  const parts = useRef(
    Array.from({ length: n }, (_, i) => {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.5;
      const d = spread * (0.45 + Math.random() * 0.55);
      const s = Math.random() < 0.35 ? 9 : 6;
      return {
        '--dx': Math.round((Math.cos(a) * d) / 3) * 3 + 'px',
        '--dy': Math.round((Math.sin(a) * d) / 3) * 3 + 'px',
        '--c': BURST_COLS[i % BURST_COLS.length],
        '--s': s + 'px',
        '--d': Math.round(Math.random() * 70) + 'ms',
      };
    }),
  ).current;
  if (reduced()) return null;
  return (
    <div class={`burst ${cls || ''}`} aria-hidden="true">
      {parts.map((st, i) => (
        <i key={i} style={st as any} />
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ illustrations
/** "No devices yet": a sleeping monitor beside a dashed slot waiting for a device. */
export function EmptyDevicesArt() {
  return (
    <div class="illo illo-empty" aria-hidden="true">
      <div class="illo-dev sleep">
        <Sprite def={MONITOR} />
        <span class="zz">
          <i>Z</i>
          <i>z</i>
        </span>
      </div>
      <div class="illo-slot">
        <span>+</span>
      </div>
      <div class="illo-floor" />
    </div>
  );
}

/** Download card: laptop + phone with a bobbing arrow. */
export function GetAppArt() {
  return (
    <div class="illo illo-get" aria-hidden="true">
      <div class="illo-arrow">
        <Sprite def={ARROW_DOWN} />
      </div>
      <Sprite def={LAPTOP} class="illo-laptop" />
      <Sprite def={PHONE} class="illo-phone" />
      <div class="illo-floor" />
    </div>
  );
}
