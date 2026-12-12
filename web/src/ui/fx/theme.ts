// Light / warm-dark theme. Stored in localStorage 'wpr.theme' ('system' | 'light' | 'dark').
// We always resolve to an explicit html[data-theme] so CSS only needs one dark block;
// 'system' follows prefers-color-scheme live.
import { nativeTheme } from '../../native.ts';

export type ThemePref = 'system' | 'light' | 'dark';
export const THEME_LIGHT_BG = '#f3ead8';
export const THEME_DARK_BG = '#1f1c18';
export const THEME_SESSION_BG = '#0f0f0f';

const KEY = 'wpr.theme';
const darkQuery = () => (typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null);
const mq = darkQuery();

let syncedRoot: HTMLElement | null = null;
let inSession = false;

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
  return p === 'system' ? (darkQuery()?.matches ? 'dark' : 'light') : p;
};

export const themeBg = (t: 'light' | 'dark' = resolvedTheme()): string =>
  t === 'dark' ? THEME_DARK_BG : THEME_LIGHT_BG;

function syncMetaThemeColor(bg: string) {
  if (typeof document === 'undefined') return;
  const metas = typeof document.querySelectorAll === 'function'
    ? Array.from(document.querySelectorAll('meta[name="theme-color"]'))
    : [];
  if (metas.length > 0) {
    for (const meta of metas) {
      meta.setAttribute('content', bg);
      meta.removeAttribute?.('media');
    }
    return;
  }
  const meta = document.querySelector?.('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', bg);
    meta.removeAttribute?.('media');
  }
}

export function applyTheme(force = false): 'light' | 'dark' {
  const t = resolvedTheme();
  if (typeof document === 'undefined') return t;
  const root = document.documentElement;
  const changed = root.dataset.theme !== t;
  const firstSync = syncedRoot !== root;
  if (!changed && !force && !firstSync) return t;
  const bg = themeBg(t);
  root.dataset.theme = t;
  root.style.colorScheme = t;
  syncMetaThemeColor(inSession ? THEME_SESSION_BG : bg);
  nativeTheme(bg);
  syncedRoot = root;
  if (changed && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('wpr-theme', { detail: t }));
  }
  return t;
}

/** Sync `<meta name="theme-color">` for active remote sessions (`#0f0f0f`) vs home theme without overwriting the native shell's saved home theme. */
export function setSessionThemeColor(active: boolean) {
  inSession = active;
  syncMetaThemeColor(active ? THEME_SESSION_BG : themeBg());
}

export function setTheme(p: ThemePref) {
  try {
    if (p === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, p);
  } catch {}
  applyTheme();
}

if (typeof document !== 'undefined') {
  applyTheme(true);
  mq?.addEventListener?.('change', () => applyTheme());
}
