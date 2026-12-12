import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdUpdateDuringSession, initLocal, isUpdateActivityHeld } from '../local.ts';
import { copyText, nativeSession, nativeShell, nativeTheme, nativeVideoAspect } from '../native.ts';
import { loadPrefs, savePrefs } from '../store.ts';
import { applyTheme, setSessionThemeColor, setTheme } from '../ui/fx/theme.ts';
import { CasRenderer } from './cas-renderer.ts';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(k: string) { return map.has(k) ? map.get(k)! : null; },
    setItem(k: string, v: string) { map.set(k, String(v)); },
    removeItem(k: string) { map.delete(k); },
    clear() { map.clear(); },
  };
}

test('store prefs default sharpen to off, migrate legacy std default, and preserve explicit user opt-in', () => {
  const prevStorage = (globalThis as any).localStorage;
  const storage = createMemoryStorage();
  (globalThis as any).localStorage = storage;
  try {
    // Fresh user: sharpen defaults to 'off' for zero-copy low latency
    assert.equal(loadPrefs().sharpen, 'off');

    // Legacy v0.5.10 prefs without prefsVer where sharpen was auto-saved as 'std' -> migrated to 'off'
    storage.setItem('wpr.prefs', JSON.stringify({ quality: 'ultra', sharpen: 'std' }));
    assert.equal(loadPrefs().sharpen, 'off');

    // Legacy explicit 'high' choice stays 'high'
    storage.setItem('wpr.prefs', JSON.stringify({ quality: 'ultra', sharpen: 'high' }));
    assert.equal(loadPrefs().sharpen, 'high');

    // New explicit user opt-in to 'std' via savePrefs() is preserved across reloads
    savePrefs({ ...loadPrefs(), sharpen: 'std' });
    assert.equal(loadPrefs().sharpen, 'std');

    // Invalid value falls back to 'off'
    storage.setItem('wpr.prefs', JSON.stringify({ prefsVer: 2, sharpen: 'unknown' }));
    assert.equal(loadPrefs().sharpen, 'off');
  } finally {
    if (prevStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevStorage;
  }
});

test('holdUpdateDuringSession only opens /local/api/update/activity during active sessions and closes cleanly', () => {
  const prevWindow = (globalThis as any).window;
  const prevLocation = (globalThis as any).location;
  const prevHistory = (globalThis as any).history;
  const prevSessionStorage = (globalThis as any).sessionStorage;

  const listeners = new Map<string, Set<() => void>>();
  const fakeWindow = {
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) || [])]) fn();
    },
  };

  (globalThis as any).window = fakeWindow;
  (globalThis as any).location = { search: '?local=tok123', pathname: '/' };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).sessionStorage = createMemoryStorage();

  const opened: { url: string; closed: boolean }[] = [];
  class MockEventSource {
    url: string;
    closed = false;
    constructor(url: string) {
      this.url = url;
      opened.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  try {
    assert.equal(initLocal(), true);

    // Idle home screen (active = false): NEVER opens /local/api/update/activity
    assert.equal(holdUpdateDuringSession(false, MockEventSource), undefined);
    assert.equal(opened.length, 0);
    assert.equal(isUpdateActivityHeld(), false);

    // Remote control session becomes active: opens exactly one SSE stream
    const release = holdUpdateDuringSession(true, MockEventSource);
    assert.equal(typeof release, 'function');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, '/local/api/update/activity?token=tok123');
    assert.equal(opened[0].closed, false);
    assert.equal(isUpdateActivityHeld(), true);

    // Re-entering while active does NOT leak a duplicate stream
    const release2 = holdUpdateDuringSession(true, MockEventSource);
    assert.equal(release2, release);
    assert.equal(opened.length, 1);

    // Returning to home screen closes the SSE stream cleanly
    release!();
    assert.equal(opened[0].closed, true);
    assert.equal(isUpdateActivityHeld(), false);

    // Closing tab (pagehide) also closes an active hold immediately
    holdUpdateDuringSession(true, MockEventSource);
    assert.equal(opened.length, 2);
    assert.equal(opened[1].closed, false);
    fakeWindow.dispatch('pagehide');
    assert.equal(opened[1].closed, true);
    assert.equal(isUpdateActivityHeld(), false);
  } finally {
    holdUpdateDuringSession(false, MockEventSource);
    if (prevWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWindow;
    if (prevLocation === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLocation;
    if (prevHistory === undefined) delete (globalThis as any).history; else (globalThis as any).history = prevHistory;
    if (prevSessionStorage === undefined) delete (globalThis as any).sessionStorage; else (globalThis as any).sessionStorage = prevSessionStorage;
  }
});

test('CasRenderer skips WebGL2 when off, uses NEAREST + preserveDrawingBuffer + texSubImage2D on steady frames', () => {
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2 };

  const texImageCalls: number[] = [];
  const texSubImageCalls: number[] = [];
  const texParams: [number, number][] = [];
  const shaderSources: string[] = [];
  let ctxOpts: any = null;
  let getContextCalls = 0;
  let rvfcCb: ((now: number, meta: any) => void) | null = null;

  const mockGL: any = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    TEXTURE0: 5,
    TEXTURE_2D: 6,
    TEXTURE_WRAP_S: 7,
    TEXTURE_WRAP_T: 8,
    CLAMP_TO_EDGE: 9,
    TEXTURE_MIN_FILTER: 10,
    TEXTURE_MAG_FILTER: 11,
    NEAREST: 12,
    LINEAR: 13,
    UNPACK_FLIP_Y_WEBGL: 14,
    BLEND: 15,
    DEPTH_TEST: 16,
    CULL_FACE: 17,
    MAX_RENDERBUFFER_SIZE: 18,
    RGBA: 19,
    UNSIGNED_BYTE: 20,
    COLOR_BUFFER_BIT: 21,
    TRIANGLES: 22,
    isContextLost: () => false,
    createShader: () => ({}),
    shaderSource: (_sh: any, src: string) => shaderSources.push(src),
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteProgram: () => {},
    createVertexArray: () => ({}),
    deleteVertexArray: () => {},
    bindVertexArray: () => {},
    createTexture: () => ({}),
    deleteTexture: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: (_t: number, p: number, v: number) => texParams.push([p, v]),
    pixelStorei: () => {},
    disable: () => {},
    getUniformLocation: (_p: any, name: string) => name,
    getParameter: () => 8192,
    texImage2D: () => texImageCalls.push(1),
    texSubImage2D: () => texSubImageCalls.push(1),
    useProgram: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    uniform1i: () => {},
    uniform2i: () => {},
    uniform1f: () => {},
    uniform4f: () => {},
    drawArrays: () => {},
  };

  const canvas: any = {
    width: 0,
    height: 0,
    clientWidth: 1512,
    clientHeight: 982,
    addEventListener() {},
    removeEventListener() {},
    getContext(kind: string, opts: any) {
      getContextCalls++;
      ctxOpts = opts;
      return kind === 'webgl2' ? mockGL : null;
    },
  };
  const video: any = {
    readyState: 4,
    videoWidth: 2560,
    videoHeight: 1440,
    clientWidth: 1512,
    clientHeight: 982,
    requestVideoFrameCallback(cb: (now: number, meta: any) => void) {
      rvfcCb = cb;
      return 1;
    },
    cancelVideoFrameCallback() {
      rvfcCb = null;
    },
  };

  try {
    // 1. Default sharpness = 0 ('off'): does NOT even create a WebGL2 context!
    const offRenderer = new CasRenderer(canvas, video, { sharpness: 0, scale: 'fit' });
    assert.equal(getContextCalls, 0);

    // 2. Enabling sharpness creates WebGL2 with preserveDrawingBuffer:true, NEAREST filter, texelFetch shader
    offRenderer.setSharpness(0.42);
    assert.equal(getContextCalls, 1);
    assert.equal(ctxOpts.preserveDrawingBuffer, true);
    assert.ok(texParams.some(([p, v]) => p === mockGL.TEXTURE_MIN_FILTER && v === mockGL.NEAREST));
    assert.ok(texParams.some(([p, v]) => p === mockGL.TEXTURE_MAG_FILTER && v === mockGL.NEAREST));
    assert.ok(shaderSources.some((src) => src.includes('texelFetch(u_video')));
    assert.equal(texImageCalls.length, 1);
    assert.equal(texSubImageCalls.length, 0);
    // Backing store capped to source-texel-space 2560x1663 instead of 6 MP 3024x1964
    assert.equal(canvas.width, 2560);
    assert.equal(canvas.height, 1663);

    // 3. Steady-dimension video frame uses texSubImage2D (no texture reallocation!)
    rvfcCb!(16, {});
    assert.equal(texImageCalls.length, 1);
    assert.equal(texSubImageCalls.length, 1);

    // 4. Resolution change reallocates cleanly via texImage2D once, then returns to texSubImage2D
    video.videoWidth = 1920;
    video.videoHeight = 1200;
    rvfcCb!(32, {});
    assert.equal(texImageCalls.length, 2);
    assert.equal(texSubImageCalls.length, 1);
    assert.equal(canvas.width, 1920);
    assert.equal(canvas.height, 1247);

    rvfcCb!(48, {});
    assert.equal(texImageCalls.length, 2);
    assert.equal(texSubImageCalls.length, 2);

    offRenderer.dispose();
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWindow;
  }
});

test('native bridge posts theme, session, video-aspect, and copy fallback to WebView2 and preserves shell priority', async () => {
  const prevWindow = (globalThis as any).window;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const webviewMsgs: unknown[] = [];
  const webkitMsgs: unknown[] = [];
  const storage = createMemoryStorage();
  (globalThis as any).sessionStorage = storage;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => { throw new Error('denied'); },
      },
    },
  });

  try {
    // 1. Plain browser -> ''
    (globalThis as any).window = {};
    assert.equal(nativeShell(), '');

    // 2. WebView2 present BEFORE sessionStorage 'wpr.local' is set -> 'desktop'
    (globalThis as any).window = {
      chrome: { webview: { postMessage: (m: unknown) => webviewMsgs.push(m) } },
    };
    assert.equal(nativeShell(), 'desktop');

    // 3. sessionStorage 'wpr.local' alone (macOS WKWebView / Edge --app fallback) -> 'desktop'
    (globalThis as any).window = {};
    storage.setItem('wpr.local', 'tok');
    assert.equal(nativeShell(), 'desktop');

    // 4. Android & iOS checks stay ahead of desktop
    (globalThis as any).window = {
      WPRNative: { session() {}, haptic() {}, platform: () => 'android' },
      chrome: { webview: { postMessage: (m: unknown) => webviewMsgs.push(m) } },
    };
    assert.equal(nativeShell(), 'android');

    (globalThis as any).window = {
      __wprNative: 'ios',
      webkit: { messageHandlers: { wpr: { postMessage: (m: unknown) => webkitMsgs.push(m) } } },
      chrome: { webview: { postMessage: (m: unknown) => webviewMsgs.push(m) } },
    };
    assert.equal(nativeShell(), 'ios');

    // 5. postNative sends to BOTH webkit and chrome.webview for theme, session, video-aspect, copy
    nativeTheme('#1f1c18');
    nativeSession(true);
    nativeSession(false);
    nativeVideoAspect(2560, 1440);
    nativeVideoAspect(0, 1440); // ignored when dimension is 0
    const copied = await copyText('123456');
    assert.equal(copied, true);

    const expected = [
      { t: 'theme', bg: '#1f1c18' },
      { t: 'session', on: true },
      { t: 'session', on: false },
      { t: 'video-aspect', w: 2560, h: 1440 },
      { t: 'copy', text: '123456' },
    ];
    assert.deepEqual(webviewMsgs, expected);
    assert.deepEqual(webkitMsgs, expected);

    // 6. If webkit postMessage throws, chrome.webview still receives the message
    webviewMsgs.length = 0;
    (globalThis as any).window = {
      webkit: { messageHandlers: { wpr: { postMessage: () => { throw new Error('boom'); } } } },
      chrome: { webview: { postMessage: (m: unknown) => webviewMsgs.push(m) } },
    };
    nativeTheme('#f3ead8');
    assert.deepEqual(webviewMsgs, [{ t: 'theme', bg: '#f3ead8' }]);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWindow;
    if (prevSessionStorage === undefined) delete (globalThis as any).sessionStorage; else (globalThis as any).sessionStorage = prevSessionStorage;
    if (prevNavigatorDesc) Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    else delete (globalThis as any).navigator;
  }
});

test('applyTheme updates all meta theme-color tags, strips conflicting media, and notifies chrome.webview on load and toggles', () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevMatchMedia = (globalThis as any).matchMedia;

  const storage = createMemoryStorage();
  const webviewMsgs: unknown[] = [];
  const themeEvents: string[] = [];

  const makeMeta = (content: string, media?: string) => {
    const attrs = new Map<string, string>([['name', 'theme-color'], ['content', content]]);
    if (media) attrs.set('media', media);
    return {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => { attrs.set(k, String(v)); },
      removeAttribute: (k: string) => { attrs.delete(k); },
    };
  };

  const metaLight = makeMeta('#f3ead8', '(prefers-color-scheme: light)');
  const metaDark = makeMeta('#1f1c18', '(prefers-color-scheme: dark)');
  const root = { dataset: { theme: 'dark' } as Record<string, string>, style: { colorScheme: '' } };

  (globalThis as any).localStorage = storage;
  (globalThis as any).matchMedia = () => ({ matches: false });
  (globalThis as any).document = {
    documentElement: root,
    querySelectorAll: (sel: string) => (sel === 'meta[name="theme-color"]' ? [metaLight, metaDark] : []),
    querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? metaLight : null),
  };
  (globalThis as any).window = {
    chrome: { webview: { postMessage: (m: unknown) => webviewMsgs.push(m) } },
    dispatchEvent: (ev: Event) => {
      if (ev.type === 'wpr-theme') themeEvents.push((ev as CustomEvent).detail);
      return true;
    },
  };

  try {
    // 1. Initial load: saved pref is 'dark' AND root.dataset.theme is ALREADY 'dark' —
    // must STILL sync meta tags and notify chrome.webview once on startup!
    storage.setItem('wpr.theme', 'dark');
    assert.equal(applyTheme(), 'dark');
    assert.equal(root.dataset.theme, 'dark');
    assert.equal(root.style.colorScheme, 'dark');
    assert.equal(metaLight.getAttribute('content'), '#1f1c18');
    assert.equal(metaDark.getAttribute('content'), '#1f1c18');
    assert.equal(metaLight.getAttribute('media'), null);
    assert.equal(metaDark.getAttribute('media'), null);
    assert.deepEqual(webviewMsgs, [{ t: 'theme', bg: '#1f1c18' }]);

    // Redundant non-forced apply with no change is a no-op
    assert.equal(applyTheme(), 'dark');
    assert.equal(webviewMsgs.length, 1);

    // 2. Toggle Dark -> Light updates all meta tags + notifies chrome.webview + dispatches event
    setTheme('light');
    assert.equal(root.dataset.theme, 'light');
    assert.equal(root.style.colorScheme, 'light');
    assert.equal(metaLight.getAttribute('content'), '#f3ead8');
    assert.equal(metaDark.getAttribute('content'), '#f3ead8');
    assert.deepEqual(webviewMsgs, [
      { t: 'theme', bg: '#1f1c18' },
      { t: 'theme', bg: '#f3ead8' },
    ]);
    assert.deepEqual(themeEvents, ['light']);

    // 3. Toggle Light -> Dark updates all meta tags + notifies chrome.webview + dispatches event
    setTheme('dark');
    assert.equal(root.dataset.theme, 'dark');
    assert.equal(root.style.colorScheme, 'dark');
    assert.equal(metaLight.getAttribute('content'), '#1f1c18');
    assert.equal(metaDark.getAttribute('content'), '#1f1c18');
    assert.deepEqual(webviewMsgs, [
      { t: 'theme', bg: '#1f1c18' },
      { t: 'theme', bg: '#f3ead8' },
      { t: 'theme', bg: '#1f1c18' },
    ]);
    assert.deepEqual(themeEvents, ['light', 'dark']);

    // 4. Session meta sync sets #0f0f0f without overwriting native shell's saved home theme, then restores
    setSessionThemeColor(true);
    assert.equal(metaLight.getAttribute('content'), '#0f0f0f');
    assert.equal(metaDark.getAttribute('content'), '#0f0f0f');
    assert.equal(webviewMsgs.length, 3);

    setSessionThemeColor(false);
    assert.equal(metaLight.getAttribute('content'), '#1f1c18');
    assert.equal(metaDark.getAttribute('content'), '#1f1c18');
    assert.equal(webviewMsgs.length, 3);
  } finally {
    setSessionThemeColor(false);
    if (prevWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as any).document; else (globalThis as any).document = prevDocument;
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage; else (globalThis as any).localStorage = prevLocalStorage;
    if (prevMatchMedia === undefined) delete (globalThis as any).matchMedia; else (globalThis as any).matchMedia = prevMatchMedia;
  }
});
