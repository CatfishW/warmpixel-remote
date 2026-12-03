// Bridge to the native shells (iOS WKWebView app, Android WebView app, desktop app).
declare global {
  interface Window {
    __wprNative?: string;
    WPRNative?: {
      session(on: boolean): void;
      theme?(dark: boolean): void;
      haptic(): void;
      platform(): string;
      appVersion?(): string;
      updateState?(): string;
      checkUpdate?(): void;
      installUpdate?(): void;
    };
    webkit?: { messageHandlers?: { wpr?: { postMessage(m: unknown): void } } };
  }
}

export function nativeShell(): 'ios' | 'android' | 'desktop' | '' {
  if (window.WPRNative) return 'android';
  if (window.__wprNative === 'ios' && window.webkit?.messageHandlers?.wpr) return 'ios';
  if (sessionStorage.getItem('wpr.local')) return 'desktop';
  return '';
}

/** Session started/ended: immersive mode + keep the screen awake on phones. */
export function nativeSession(on: boolean) {
  try {
    window.WPRNative?.session(on);
    window.webkit?.messageHandlers?.wpr?.postMessage({ t: 'session', on });
  } catch {}
}

/** Light tap feedback (iOS has no navigator.vibrate). */
export function haptic() {
  try {
    if (window.WPRNative) return window.WPRNative.haptic();
    if (window.webkit?.messageHandlers?.wpr) return window.webkit.messageHandlers.wpr.postMessage({ t: 'haptic' });
    navigator.vibrate?.(8);
  } catch {}
}

/** Copy text: async clipboard API, then the native shell, then the legacy fallback. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  try {
    const h = window.webkit?.messageHandlers?.wpr;
    if (h) {
      h.postMessage({ t: 'copy', text });
      return true;
    }
  } catch {}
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
    window.WPRNative?.theme?.(document.documentElement.dataset.theme === 'dark');
    window.webkit?.messageHandlers?.wpr?.postMessage({ t: 'theme', bg });
  } catch {}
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
