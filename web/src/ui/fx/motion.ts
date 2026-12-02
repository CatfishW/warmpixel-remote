// Motion system helpers. Durations mirror the CSS tokens in styles/tokens.css
// (--t-1 … --t-5); keep the two in sync. Everything here is idle-cost: no
// requestAnimationFrame loops, only CSS animations + one-shot timers.
import { useEffect, useState } from 'preact/hooks';

export const T = { instant: 60, fast: 120, base: 180, slow: 260, scene: 420 } as const;

const rmq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
/** True when the user asked the OS for reduced motion. */
export const reduced = () => !!rmq?.matches;
/** A duration that collapses to 0 under reduced motion (use for JS-sequenced steps). */
export const ms = (n: number) => (reduced() ? 0 : n);

/**
 * Keep a value mounted for `exitMs` after it turns falsy so it can animate out.
 * Returns [valueToRender, leaving].
 */
export function usePresence<T>(value: T | null | false | undefined, exitMs: number): [T | null, boolean] {
  const [kept, setKept] = useState<T | null>(value || null);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (value) {
      setKept(value);
      setLeaving(false);
      return;
    }
    if (!kept) return;
    setLeaving(true);
    const t = setTimeout(() => {
      setKept(null);
      setLeaving(false);
    }, ms(exitMs));
    return () => clearTimeout(t);
  }, [value]);
  return [value || kept, !value && leaving];
}

/** Stagger index for CSS (`.stagger > *` reads --i). */
export const stagger = (i: number) => ({ '--i': i }) as any;

/** Restart a CSS animation class on an element (one-shot effects). */
export function replay(el: Element | null | undefined, cls: string) {
  if (!el) return;
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth; // flush so the animation restarts
  el.classList.add(cls);
}

// When the user leaves a session we run the TV-off outro; Home reads this once
// so its own entrance waits for the outro to clear.
let returning = false;
export const markReturning = () => (returning = true);
export const takeReturning = () => {
  const r = returning;
  returning = false;
  return r;
};
