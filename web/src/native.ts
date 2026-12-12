// Bridge to the native shells (iOS WKWebView app, Android WebView app, desktop app).
declare global {
  interface Window {
    __wprNative?: string;
    __wprLanIPs?: string[];
    WPRNative?: {
      session(on: boolean): void;
      theme?(dark: boolean): void;
      haptic(): void;
      hapticMs?(ms: number): void;
      platform(): string;
      hasHost?(): boolean;
      hostApi?(path: string, bodyJson?: string | null): string;
      appVersion?(): string;
      updateState?(): string;
      checkUpdate?(): void;
      installUpdate?(): void;
    };
    webkit?: { messageHandlers?: { wpr?: { postMessage(m: unknown): void } } };
    chrome?: { webview?: { postMessage(m: unknown): void } };
  }
}

function postNative(msg: Record<string, unknown>): boolean {
  if (typeof window === 'undefined') return false;
  let sent = false;
  try {
    const h = window.webkit?.messageHandlers?.wpr;
    if (typeof h?.postMessage === 'function') {
      h.postMessage(msg);
      sent = true;
    }
  } catch {}
  try {
    const wv = window.chrome?.webview;
    if (typeof wv?.postMessage === 'function') {
      wv.postMessage(msg);
      sent = true;
    }
  } catch {}
  return sent;
}

export function nativeShell(): 'ios' | 'android' | 'desktop' | '' {
  if (typeof window === 'undefined') return '';
  if (window.WPRNative) return 'android';
  if (window.__wprNative === 'ios' && window.webkit?.messageHandlers?.wpr) return 'ios';
  if (typeof window.chrome?.webview?.postMessage === 'function') return 'desktop';
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('wpr.local')) return 'desktop';
  } catch {}
  return '';
}

/** True when running inside the Android shell with the embedded native host engine. */
export function hasNativeHost(): boolean {
  try {
    return typeof window.WPRNative?.hostApi === 'function' && !!window.WPRNative.hasHost?.();
  } catch {
    return false;
  }
}

/** Session started/ended: immersive mode + keep the screen awake on phones. */
export function nativeSession(on: boolean) {
  try {
    window.WPRNative?.session(on);
  } catch {}
  postNative({ t: 'session', on });
}

/** Tell desktop shell the remote video aspect ratio so windowed mode fits cleanly without black bars. */
export function nativeVideoAspect(w: number, h: number) {
  if (!w || !h) return;
  postNative({ t: 'video-aspect', w, h });
}

/** Tactile tap feedback across Android Vibrator, iOS Taptic Engine, and Web Vibrate API. */
export function haptic(ms = 8) {
  if (typeof window === 'undefined') return;
  const dur = Math.max(4, Math.min(40, Math.round(ms)));
  try {
    if (window.WPRNative) {
      if (typeof window.WPRNative.hapticMs === 'function') return window.WPRNative.hapticMs(dur);
      return window.WPRNative.haptic();
    }
    if (window.webkit?.messageHandlers?.wpr) {
      return window.webkit.messageHandlers.wpr.postMessage({ t: 'haptic', ms: dur });
    }
    const ua = (navigator as any).userActivation;
    if (ua && !ua.hasBeenActive) return;
    navigator.vibrate?.(dur);
  } catch {}
}

/** Copy text: async clipboard API, then the native shell, then the legacy fallback. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  if (postNative({ t: 'copy', text })) return true;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Tell the desktop shell the page colour so the title bar strip matches the theme. */
export function nativeTheme(bg: string) {
  try {
    if (typeof window !== 'undefined' && typeof window.WPRNative?.theme === 'function') {
      const dark = typeof document !== 'undefined'
        ? document.documentElement.dataset.theme === 'dark'
        : bg.toLowerCase() === '#1f1c18';
      window.WPRNative.theme(dark);
    }
  } catch {}
  postNative({ t: 'theme', bg });
}

// ---- Android app updates (the APK checks download/latest.json itself; see Updater.kt)

export interface AppUpdate {
  state: '' | 'checking' | 'latest' | 'downloading' | 'ready' | 'installing' | 'error';
  current?: string;
  latest?: string;
  notes?: string;
  progress?: number;
  error?: string;
  needsPermission?: boolean;
}

/** True inside the Android app build that can update itself. */
export const appUpdates = () => typeof window.WPRNative?.updateState === 'function';

export function appUpdateState(): AppUpdate {
  try {
    return { state: '', ...JSON.parse(window.WPRNative?.updateState?.() || '{}') };
  } catch {
    return { state: '' };
  }
}

export function onAppUpdate(cb: (u: AppUpdate) => void): () => void {
  const h = (e: any) => cb(e.detail);
  window.addEventListener('wpr-app-update', h);
  return () => window.removeEventListener('wpr-app-update', h);
}

export const checkAppUpdate = () => window.WPRNative?.checkUpdate?.();
export const installAppUpdate = () => window.WPRNative?.installUpdate?.();
export const appVersion = () => window.WPRNative?.appVersion?.() || '';
