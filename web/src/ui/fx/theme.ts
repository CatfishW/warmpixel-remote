// Light / warm-dark theme. Stored in localStorage 'wpr.theme' ('system' | 'light' | 'dark').
// We always resolve to an explicit html[data-theme] so CSS only needs one dark block;
// 'system' follows prefers-color-scheme live.
import { nativeTheme } from '../../native.ts';

export type ThemePref = 'system' | 'light' | 'dark';
const KEY = 'wpr.theme';
const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;

export function themePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export const resolvedTheme = (): 'light' | 'dark' => {
  const p = themePref();
  return p === 'system' ? (mq?.matches ? 'dark' : 'light') : p;
};

function apply() {
  const t = resolvedTheme();
  const root = document.documentElement;
  if (root.dataset.theme === t) return;
  root.dataset.theme = t;
  root.style.colorScheme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#1f1c18' : '#f3ead8');
  nativeTheme(t === 'dark' ? '#1f1c18' : '#f3ead8');
  window.dispatchEvent(new CustomEvent('wpr-theme', { detail: t }));
}

export function setTheme(p: ThemePref) {
  try {
    if (p === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, p);
  } catch {}
  apply();
}

if (typeof document !== 'undefined') {
  apply();
  mq?.addEventListener?.('change', apply);
}
