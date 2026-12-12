import { useEffect, useRef, useState, useCallback } from 'preact/hooks';
import { RemoteSession, nativeRefreshHz, platformName, refreshDisplayHz } from '../net/session.ts';
import { pictureRect } from '../net/video-geometry.ts';
import { canMatchHostResolution, isCellularNetwork, normalizeNativeRefreshHz, videoRequest } from '../net/video-settings.ts';
import { CasRenderer, sharpenStrength } from '../net/cas-renderer.ts';
import * as P from '../input/proto.ts';
import { Icon } from './icons.tsx';
import { toast } from './common.tsx';
import { ViewPrefs, savePrefs, upsertDevice } from '../store.ts';
import { haptic, nativeShell, nativeVideoAspect } from '../native.ts';
import { DisplayPanel, KeysPanel, FilesPanel, TermPanel, ChatPanel, PowerPanel, MorePanel, StatsOverlay } from './panels.tsx';
import { TouchLayer } from '../touch/TouchLayer.tsx';
import { usePresence } from './fx/motion.ts';

export interface VideoGeom {
  // content rect of the video inside the viewport (CSS px)
  x: number;
  y: number;
  w: number;
  h: number;
}

type PanelId = 'display' | 'keys' | 'files' | 'term' | 'chat' | 'power' | 'more' | null;

const isMacClient = platformName() === 'macos';

export function SessionView({ s, prefs, setPrefs, onLeave, onReselect }: { onReselect: (region?: string) => void; s: RemoteSession; prefs: ViewPrefs; setPrefs: (p: ViewPrefs) => void; onLeave: () => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const glCanvas = useRef<HTMLCanvasElement>(null);
  const casRef = useRef<CasRenderer | null>(null);
  const [casActive, setCasActive] = useState(false);
  const curImg = useRef<HTMLImageElement>(null);
  const [panel, setPanel] = useState<PanelId>(null);
  const [barVisible, setBarVisible] = useState(true);
  const [locked, setLocked] = useState(false);
  const [needTap, setNeedTap] = useState(false);
  const [needPlay, setNeedPlay] = useState(false);
  const [pictureReset, setPictureReset] = useState(0);
  const [hello, setHello] = useState<any>(s.hello);
  const viewing = s.viewOnly;
  const interactive = !!hello && !viewing;
  const isMobileHost = hello?.host?.os === 'android' || !!hello?.caps?.mobileNav;
  // When controlling another phone from a phone, default to direct touch and keep
  // desktop key overlays hidden unless explicitly enabled inside this session.
  const [mobileOverride, setMobileOverride] = useState<Partial<ViewPrefs>>({});
  const effectivePrefs: ViewPrefs = isMobileHost
    ? { ...prefs, touchMode: 'direct', touchKeys: false, touchRail: false, ...mobileOverride }
    : prefs;
  const sendMobileNav = (action: string) => {
    if (prefs.touchHaptics !== false) haptic(10);
    s.ctl({ t: 'mobile.nav', text: action });
  };
  const [stats, setStats] = useState<any>({});
  // Never auto-pop the performance diagnostic HUD; only open on explicit user toggle or Ctrl+Alt+F3.
  const [showStats, setShowStats] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);
  const [privacy, setPrivacy] = useState(false);
  const [blockInput, setBlockInput] = useState(false);
  const touch = matchMedia('(pointer: coarse)').matches;
  const cursor = useRef({ w: 0, h: 0, hx: 0, hy: 0, scale: 2, url: '' });
  const geom = useRef<VideoGeom>({ x: 0, y: 0, w: 1, h: 1 });
  const lastLocalMove = useRef(0);
  const hideTimer = useRef(0);
  const prefsAudioRef = useRef(prefs.audio);
  prefsAudioRef.current = prefs.audio;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const isFullscreenRef = useRef(isFullscreen);
  isFullscreenRef.current = isFullscreen;
  const helloRef = useRef(hello);
  helloRef.current = hello;
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const showStatsRef = useRef(showStats);
  showStatsRef.current = showStats;
  const barVisibleRef = useRef(barVisible);
  barVisibleRef.current = barVisible;
  const cursorVisRef = useRef<boolean | null>(null);
  const ensurePlayRef = useRef<(fromGesture?: boolean, rebind?: boolean) => void>(() => {});
  const pushClipboardRef = useRef<() => Promise<void>>(async () => {});
  const placeCursorRef = useRef<(x: number, y: number, visible?: boolean) => void>(() => {});
  const videoTimerRef = useRef(0);
  const pendingForceRef = useRef(false);
  const [shownPanel, panelLeaving] = usePresence(panel, 120); // keep the popover mounted while it folds away

  // Dismiss lingering mobile keyboard / scroll offset when entering a session.
  useEffect(() => {
    try { (document.activeElement as HTMLElement | null)?.blur?.(); } catch {}
    try { window.scrollTo(0, 0); } catch {}
  }, [s]);

  // The toolbar can wrap when controls arrive or a phone rotates.
  useEffect(() => {
    const root = wrap.current!;
    const dock = root.querySelector<HTMLElement>('.dock')!;
    const observer = new ResizeObserver(() => root.style.setProperty('--dock-height', `${dock.offsetHeight}px`));
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);

  // ---- media (WebKit / iOS Safari / WeChat WKWebView / Android WebView safe)
  useEffect(() => {
    const v = video.current!;
    s.attachVideoElement(v);
    v.defaultMuted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', 'true');
    v.setAttribute('x5-playsinline', 'true');
    v.setAttribute('x5-video-player-type', 'h5-page');
    v.setAttribute('x5-video-player-fullscreen', 'false');
    v.srcObject = s.stream;
    setNeedPlay(false);
    setNeedTap(false);

    let disposed = false;
    let unmuteBlocked = false;
    let playBlocked = false;
    let attachedVideoId = s.stream.getVideoTracks()[0]?.id || '';
    const ensurePlay = (fromGesture = false, rebind = false) => {
      if (disposed) return;
      if (fromGesture) {
        unmuteBlocked = false;
        playBlocked = false;
      }
      const tracks = s.stream.getTracks();
      const vidId = s.stream.getVideoTracks()[0]?.id || '';
      // Rebind srcObject ONLY when a brand-new video track was added after initial mount (WebKit bug),
      // never during track.onunmute when an IDR frame is already decoding into <video>.
      if (!v.srcObject) {
        v.srcObject = s.stream;
        attachedVideoId = vidId;
      } else if (rebind && vidId && vidId !== attachedVideoId && v.readyState === 0) {
        v.srcObject = new MediaStream(tracks);
        attachedVideoId = vidId;
      }
      const wantAudio = prefsAudioRef.current;
      const kickFrameIfBlank = () => {
        if (!disposed && v.videoWidth === 0) s.refreshPicture(false);
      };
      const tryMuted = () => {
        v.muted = true;
        const p = v.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            if (disposed) return;
            playBlocked = false;
            setNeedPlay(false);
            if (fromGesture) kickFrameIfBlank();
            if (wantAudio && !unmuteBlocked) {
              // Attempt unmuting only after muted playback is running; revert if WebKit pauses on unmute.
              v.muted = false;
              const p2 = v.play();
              if (p2 && typeof p2.then === 'function') {
                p2.then(() => {
                  if (!disposed && v.paused) {
                    unmuteBlocked = true;
                    v.muted = true;
                    v.play().catch(() => { if (!disposed) { playBlocked = true; setNeedPlay(true); } });
                    setNeedTap(true);
                  } else if (!disposed) {
                    setNeedTap(false);
                  }
                }).catch(() => {
                  if (disposed) return;
                  unmuteBlocked = true;
                  v.muted = true;
                  v.play().catch(() => { if (!disposed) { playBlocked = true; setNeedPlay(true); } });
                  setNeedTap(true);
                });
              }
            }
          }).catch(() => {
            if (!disposed) {
              playBlocked = true;
              setNeedPlay(true);
            }
          });
        }
      };
      if (fromGesture && wantAudio) {
        v.muted = false;
        const p = v.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            if (disposed) return;
            playBlocked = false;
            setNeedPlay(false);
            setNeedTap(false);
            kickFrameIfBlank();
          }).catch(() => {
            if (disposed) return;
            unmuteBlocked = true;
            setNeedTap(true);
            tryMuted();
          });
        }
        return;
      }
      tryMuted();
    };
    ensurePlayRef.current = ensurePlay;

    const boundTracks = new WeakSet<MediaStreamTrack>();
    const bindTrack = (track: MediaStreamTrack) => {
      if (boundTracks.has(track)) return;
      boundTracks.add(track);
      const onUnmute = () => {
        if (disposed) return;
        ensurePlay(false, false);
      };
      track.addEventListener('unmute', onUnmute);
    };
    s.stream.getTracks().forEach(bindTrack);

    const onTrack = (e: any) => {
      if (e?.detail) bindTrack(e.detail as MediaStreamTrack);
      // WebKit may miss a video track added after srcObject was set; rebind once per new video track id.
      ensurePlay(false, e?.detail?.kind === 'video');
    };
    // Safety net: if the host flushed its warmup IDR milliseconds before <video> mounted on a static screen,
    // ask once for a fresh keyframe after 350 ms so first paint never stalls waiting for PictureWatch.
    const firstFrameKick = window.setTimeout(() => {
      if (!disposed && v.videoWidth === 0 && !v.paused) s.ctl({ t: 'kf' });
    }, 350);
    const onReady = () => {
      if (v.paused && !playBlocked) ensurePlay(false);
      else if (!v.paused) setNeedPlay(false);
    };
    const onPlaying = () => {
      playBlocked = false;
      setNeedPlay(false);
    };
    const onPause = () => {
      if (!disposed && !document.hidden && !playBlocked && v.muted) ensurePlay(false);
    };
    const onWxReady = () => {
      const wx = (window as any).WeixinJSBridge;
      if (wx?.invoke) wx.invoke('getNetworkType', {}, () => ensurePlay(false));
      else ensurePlay(false);
    };
    // Capture-phase gesture unlock: runs BEFORE TouchLayer's preventDefault() so any tap starts video.
    const onGestureUnlock = () => {
      if (v.paused || v.videoWidth === 0) ensurePlay(true);
    };

    ensurePlay(false);
    if ((window as any).WeixinJSBridge?.invoke) onWxReady();
    document.addEventListener('WeixinJSBridgeReady', onWxReady);
    s.addEventListener('track', onTrack);
    v.addEventListener('loadedmetadata', onReady);
    v.addEventListener('canplay', onReady);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('pause', onPause);
    const root = wrap.current;
    root?.addEventListener('touchstart', onGestureUnlock, { capture: true, passive: true });
    root?.addEventListener('pointerdown', onGestureUnlock, { capture: true, passive: true });
    return () => {
      disposed = true;
      s.attachVideoElement(null);
      clearTimeout(firstFrameKick);
      document.removeEventListener('WeixinJSBridgeReady', onWxReady);
      s.removeEventListener('track', onTrack);
      v.removeEventListener('loadedmetadata', onReady);
      v.removeEventListener('canplay', onReady);
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('pause', onPause);
      root?.removeEventListener('touchstart', onGestureUnlock, true);
      root?.removeEventListener('pointerdown', onGestureUnlock, true);
    };
  }, [s]);

  // Native video playback does not need a JS callback per frame. Sample a
  // single presentation timestamp twice per second while the HUD is open.
  useEffect(() => {
    const v = video.current as any;
    if (!showStats || !v?.requestVideoFrameCallback) return;
    let id = 0, timer = 0, disposed = false;
    const sample = () => {
      id = v.requestVideoFrameCallback((_now: number, meta: any) => {
        if (disposed) return;
        if (meta.captureTime > 0 && meta.expectedDisplayTime >= meta.captureTime) {
          s.stats.captureToDisplayMs = Math.round(meta.expectedDisplayTime - meta.captureTime);
          s.captureSampleAt = performance.now();
        }
        timer = window.setTimeout(sample, 500);
      });
    };
    sample();
    return () => {
      disposed = true;
      clearTimeout(timer);
      v.cancelVideoFrameCallback?.(id);
      delete s.stats.captureToDisplayMs;
    };
  }, [s, showStats]);

  // Client GPU AMD FidelityFX CAS sharpening (driven strictly by rVFC; instant fallback to <video>).
  useEffect(() => {
    const v = video.current;
    const c = glCanvas.current;
    if (!v || !c) return;
    const renderer = new CasRenderer(c, v, {
      sharpness: sharpenStrength(prefs.sharpen),
      scale: prefs.scale,
      onActiveChange: (on) => setCasActive(on),
    });
    casRef.current = renderer;
    return () => {
      casRef.current = null;
      renderer.dispose();
    };
  }, [s]);

  useEffect(() => {
    casRef.current?.setSharpness(sharpenStrength(prefs.sharpen));
  }, [prefs.sharpen]);

  useEffect(() => {
    casRef.current?.setScale(prefs.scale);
  }, [prefs.scale]);

  // Pointer and touch coordinates use the same layout as the rendered picture.
  const measure = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.videoWidth > 0 && v.videoHeight > 0 && !isFullscreen) {
      nativeVideoAspect(v.videoWidth, v.videoHeight);
    }
    if (prefs.scale === '1:1' && v.videoWidth) {
      const dpr = window.devicePixelRatio || 1;
      v.style.width = v.videoWidth / dpr + 'px';
      v.style.height = v.videoHeight / dpr + 'px';
    } else { v.style.width = '100%'; v.style.height = '100%'; }
    const c = glCanvas.current;
    if (c) {
      c.style.width = v.style.width;
      c.style.height = v.style.height;
      c.style.transformOrigin = v.style.transformOrigin;
      c.style.transform = v.style.transform;
    }
    casRef.current?.resize();
    geom.current = pictureRect(v.getBoundingClientRect(), v.videoWidth, v.videoHeight, prefs.scale);
  }, [prefs.scale, isFullscreen]);
  const measureRef = useRef(measure);
  measureRef.current = measure;
  useEffect(() => {
    measure();
    const v = video.current!;
    v.addEventListener('resize', measure);
    v.addEventListener('loadedmetadata', measure);
    const surface = v.parentElement?.parentElement;
    const observer = new ResizeObserver(measure);
    if (surface) observer.observe(surface);
    surface?.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      v.removeEventListener('resize', measure);
      v.removeEventListener('loadedmetadata', measure);
      observer.disconnect();
      surface?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  // Track both DOM fullscreen and macOS native traffic-light fullscreen.
  useEffect(() => {
    const onDomFS = () => setIsFullscreen(!!document.fullscreenElement);
    const onNativeFS = (e: Event) => setIsFullscreen(!!(e as CustomEvent).detail);
    document.addEventListener('fullscreenchange', onDomFS);
    window.addEventListener('wpr-native-fullscreen', onNativeFS);
    return () => {
      document.removeEventListener('fullscreenchange', onDomFS);
      window.removeEventListener('wpr-native-fullscreen', onNativeFS);
    };
  }, []);

  // Ask the host for a stream sized to this viewport.
  // Reads isFullscreen & s.hello via refs so fullscreen transitions never recreate listeners or fire mid-animation.
  const requestVideo = useCallback(() => {
    const liveHz = nativeRefreshHz();
    if (liveHz > 0 && liveHz !== s.displayHz) s.displayHz = liveHz;
    const p = prefsRef.current;
    const h = s.hello ?? helloRef.current;
    const v = videoRequest(p, s.displayHz, innerWidth, innerHeight, devicePixelRatio, touch, viewing, isCellularNetwork());
    // Restrict matchRes on desktop browser tabs to fullscreen only; allow on fullscreen, touch, and native mobile shells.
    const canMatchHost = canMatchHostResolution(isFullscreenRef.current, touch, nativeShell());
    const wantMatchRes = !viewing && p.matchRes !== false && !!h?.caps?.matchRes && canMatchHost;
    lastReq.current = [innerWidth, innerHeight, devicePixelRatio || 1];
    s.setVideo({ ...v, matchRes: wantMatchRes }, p.quality === 'auto', p.quality === 'text');
  }, [s, touch, viewing]);
  const requestVideoRef = useRef(requestVideo);
  requestVideoRef.current = requestVideo;

  // Follow the window / touch orientation / monitor DPR / fullscreen changes: resizing, rotating,
  // entering or exiting full screen, or moving between 1x/2x/3x displays re-negotiates stream
  // resolution and refresh rate ONCE after settling (debounced to prevent capture restart storms).
  const lastReq = useRef<[number, number, number]>([0, 0, 1]);
  const scheduleVideoRef = useRef<(delayMs: number, force: boolean) => void>(() => {});
  useEffect(() => {
    let dprMql: MediaQueryList | null = null;
    let disposed = false;

    const probeAndRequest = (force = false) => {
      if (disposed || !s.hello) return;
      const p = prefsRef.current;
      const h = s.hello ?? helloRef.current;
      const canMatchHost = canMatchHostResolution(isFullscreenRef.current, touch, nativeShell());
      const wantMatchRes = !viewing && p.matchRes !== false && !!h?.caps?.matchRes && canMatchHost;
      if (!force && !wantMatchRes && (p.quality === 'original' || p.quality === 'text')) return;
      const w = window.innerWidth, hPx = window.innerHeight, dpr = window.devicePixelRatio || 1;
      const [lw, lh, ldpr] = lastReq.current;
      const dprChanged = Math.abs(dpr - ldpr) > 0.01;
      const rotated = lw > 0 && lh > 0 && (w > hPx) !== (lw > lh);
      const sizeChanged = !lw || !lh
        || Math.abs(w - lw) / lw > 0.08
        || Math.abs(hPx - lh) / lh > (touch ? 0.2 : 0.08);
      if (force || dprChanged || rotated || sizeChanged) {
        void refreshDisplayHz().then((hz) => {
          if (disposed) return;
          if (hz > 0 && hz !== s.displayHz) s.displayHz = hz;
          requestVideoRef.current();
        });
      }
    };

    const scheduleVideo = (delayMs: number, force: boolean) => {
      if (force) pendingForceRef.current = true;
      clearTimeout(videoTimerRef.current);
      videoTimerRef.current = window.setTimeout(() => {
        const shouldForce = pendingForceRef.current;
        pendingForceRef.current = false;
        probeAndRequest(shouldForce);
      }, delayMs);
    };
    scheduleVideoRef.current = scheduleVideo;

    const onResize = () => {
      scheduleVideo(pendingForceRef.current ? 300 : touch ? 300 : 320, false);
    };

    const bindDpr = () => {
      dprMql?.removeEventListener?.('change', onDprChange);
      if (typeof window.matchMedia !== 'function') return;
      dprMql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMql.addEventListener?.('change', onDprChange);
    };

    const onDprChange = () => {
      bindDpr();
      measureRef.current();
      scheduleVideo(180, true);
    };

    bindDpr();
    // Native shells (e.g. Android session(true) high-Hz switch) may update __wprRefreshHz after mount.
    // Always re-run requestVideo when a valid Hz arrives (RemoteSession.onNativeHz may have already
    // updated s.displayHz before this listener runs; sendVideo() deduplicates identical payloads).
    const hzCheck = window.setTimeout(() => {
      void refreshDisplayHz().then((hz) => {
        if (!disposed && hz > 0) {
          s.displayHz = hz;
          if (s.hello) requestVideoRef.current();
        }
      });
    }, 250);

    const onRefreshHz = (e: Event) => {
      const directHz = normalizeNativeRefreshHz((e as CustomEvent).detail) || nativeRefreshHz();
      if (directHz > 0) {
        if (!disposed) {
          s.displayHz = directHz;
          if (s.hello) requestVideoRef.current();
        }
        return;
      }
      void refreshDisplayHz().then((hz) => {
        if (!disposed && hz > 0) {
          s.displayHz = hz;
          if (s.hello) requestVideoRef.current();
        }
      });
    };

    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    window.addEventListener('wpr-refresh-hz', onRefreshHz);
    window.screen?.orientation?.addEventListener?.('change', onResize);
    return () => {
      disposed = true;
      clearTimeout(videoTimerRef.current);
      pendingForceRef.current = false;
      clearTimeout(hzCheck);
      dprMql?.removeEventListener?.('change', onDprChange);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      window.removeEventListener('wpr-refresh-hz', onRefreshHz);
      window.screen?.orientation?.removeEventListener?.('change', onResize);
    };
  }, [s, touch, viewing]);

  // Debounce fullscreen enter/exit by ~300 ms so macOS window_darwin.m finishes its
  // enter/exit animation & aspect-fit resize and negotiates ONCE instead of 3x in 2 s.
  const prevFullscreenRef = useRef(isFullscreen);
  useEffect(() => {
    if (prevFullscreenRef.current === isFullscreen) return;
    prevFullscreenRef.current = isFullscreen;
    if (s.hello) scheduleVideoRef.current(300, true);
  }, [isFullscreen, s]);

  useEffect(() => {
    if (hello?.host) upsertDevice({ id: s.hostId, name: hello.host.name, os: hello.host.os, version: hello.host.ver });
  }, [hello, s.hostId]);

  // ---- control messages (bound once per session; uses refs so prefs/fullscreen/pointer-lock never re-subscribe)
  useEffect(() => {
    const on = (t: string, f: (m: any) => void) => {
      const h = (e: any) => f(e.detail);
      s.addEventListener(t, h);
      return () => s.removeEventListener(t, h);
    };
    const setCursorShape = (m: any) => {
      cursor.current = { w: m.w, h: m.h, hx: m.hx, hy: m.hy, scale: m.scale || 1, url: 'data:image/png;base64,' + m.png };
      const img = curImg.current;
      if (img) {
        img.src = cursor.current.url;
        img.style.width = m.w / (m.scale || 1) + 'px';
        img.style.height = m.h / (m.scale || 1) + 'px';
      }
    };
    // The initial shape can arrive before the session view mounts.
    if (s.cursorShape) setCursorShape(s.cursorShape);
    const offs = [
      on('hello', (m) => {
        setHello(m);
        requestVideoRef.current();
        if (prefsRef.current.clipboard) void pushClipboardRef.current();
      }),
      on('cursor', setCursorShape),
      on('curpos', (p) => {
        // host-side cursor motion (e.g. the app moved it) — follow when we are idle
        if (performance.now() - lastLocalMove.current < 300) return;
        const g = geom.current;
        placeCursorRef.current(g.x + p.x * g.w, g.y + p.y * g.h, p.visible && p.inside);
      }),
      on('clip', (m) => {
        if (s.viewOnly || !prefsRef.current.clipboard) return;
        if (m.text != null) {
          lastClip.current = m.text;
          navigator.clipboard?.writeText(m.text).catch(() => {});
        } else if (m.png) {
          const blob = new Blob([Uint8Array.from(atob(m.png), (c) => c.charCodeAt(0))], { type: 'image/png' });
          navigator.clipboard?.write?.([new ClipboardItem({ 'image/png': blob })]).catch(() => {});
        }
      }),
      on('stats', (st) => {
        if (showStatsRef.current || panelRef.current === 'display') setStats({ ...st });
      }),
      on('notice', (m) => toast(m.text)),
      on('chat', (m) => toast('对方：' + m.text)),
      on('paired', (m) => {
        upsertDevice({ id: s.hostId, pairing: { id: m.id, secret: m.secret } });
        toast('已记住这台设备，下次免密直连', 'ok');
      }),
      on('privacy', (m) => {
        setPrivacy(m.on);
        if (!m.ok) toast('对方系统不支持隐私屏', 'err');
      }),
      on('block', (m) => {
        setBlockInput(m.on);
        if (!m.ok) toast('无法禁用对方键鼠（缺少权限）', 'err');
      }),
      on('unstable', (unstable) => { if (unstable) toast('网络波动，正在重连…'); }),
    ];
    if (s.hello) {
      setHello(s.hello);
      requestVideoRef.current();
    }
    return () => offs.forEach((f) => f());
  }, [s]);

  useEffect(() => {
    if (showStats || panel === 'display') setStats({ ...s.stats });
  }, [s, showStats, panel]);

  // Apply explicit user video preference changes promptly (skipping initial mount already handled by hello).
  const videoPrefsInit = useRef(false);
  useEffect(() => {
    if (!videoPrefsInit.current) {
      videoPrefsInit.current = true;
      return;
    }
    if (!s.hello) return;
    clearTimeout(videoTimerRef.current);
    pendingForceRef.current = false;
    s.resetAdaptation();
    requestVideoRef.current();
  }, [s, prefs.quality, prefs.motionClarity, prefs.fps, prefs.maxKbps, prefs.cursor, prefs.matchRes]);

  // ---- clipboard (controller -> host): push when we regain focus
  const lastClip = useRef('');
  const pushClipboard = useCallback(async () => {
    if (!s.hello || s.viewOnly || !prefs.clipboard || !navigator.clipboard?.readText) return;
    try {
      const t = await navigator.clipboard.readText();
      if (t && t !== lastClip.current) {
        lastClip.current = t;
        s.ctl({ t: 'clip', text: t });
      }
    } catch {}
  }, [s, prefs.clipboard]);
  pushClipboardRef.current = pushClipboard;
  useEffect(() => {
    const f = () => pushClipboard();
    const resume = () => {
      if (!document.hidden) {
        ensurePlayRef.current(false);
        s.refreshPicture(false);
      }
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', f);
    return () => { window.removeEventListener('focus', f); document.removeEventListener('visibilitychange', resume); };
  }, [pushClipboard, s]);

  useEffect(() => {
    cursorVisRef.current = null;
    if (curImg.current) curImg.current.style.display = 'none';
    if (wrap.current) wrap.current.style.cursor = 'default';
  }, [s, prefs.cursor, locked]);

  // ---- local cursor
  const placeCursor = (x: number, y: number, visible = true) => {
    const img = curImg.current;
    if (!img) return;
    const c = cursor.current;
    const show = visible && !!c.url && img.complete && img.naturalWidth > 0 && prefsRef.current.cursor !== 'embed' && !lockedRef.current && !touch;
    if (cursorVisRef.current !== show) {
      cursorVisRef.current = show;
      if (wrap.current) wrap.current.style.cursor = show ? 'none' : 'default';
      img.style.display = show ? 'block' : 'none';
    }
    if (!show) return;
    img.style.transform = `translate3d(${x - c.hx / c.scale}px, ${y - c.hy / c.scale}px, 0)`;
  };
  placeCursorRef.current = placeCursor;

  const heldButtons = useRef(new Set<number>());

  // ---- desktop mouse / keyboard
  useEffect(() => {
    if (touch || !interactive) return;
    const el = wrap.current!;
    const norm = (e: { clientX: number; clientY: number }): [number, number] | null => {
      const g = geom.current;
      const nx = (e.clientX - g.x) / g.w, ny = (e.clientY - g.y) / g.h;
      if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return null;
      return [nx, ny];
    };
    const isUI = (t: EventTarget | null) => !!(t as HTMLElement)?.closest?.('.ui-layer') || !!(t as HTMLElement)?.matches?.('.native-pixels');
    const move = (e: PointerEvent) => {
      if (isUI(e.target) && !document.pointerLockElement) return;
      if (document.pointerLockElement) {
        if (e.movementX || e.movementY) s.motion(P.MotionKind.Relative, e.movementX, e.movementY);
        return;
      }
      const p = norm(e);
      lastLocalMove.current = performance.now();
      if (!p) {
        placeCursor(0, 0, false);
        return;
      }
      placeCursor(e.clientX, e.clientY, true);
      s.motion(P.MotionKind.Absolute, p[0], p[1]);
      revealBar(e.clientY);
    };
    // pointerrawupdate is delivered as soon as the OS reports motion (not frame-aligned)
    const rawOK = 'onpointerrawupdate' in window && window.isSecureContext;
    const evName = rawOK ? 'pointerrawupdate' : 'pointermove';
    const down = (e: PointerEvent) => {
      if (isUI(e.target)) return;
      e.preventDefault();
      el.focus();
      if (panelRef.current) setPanel(null);
      const p = norm(e);
      if (!p && !document.pointerLockElement) return;
      heldButtons.current.add(e.button);
      s.input(P.button(P.domButton(e.button), true, document.pointerLockElement ? undefined : p!));
    };
    const up = (e: PointerEvent) => {
      // Finish a remote drag even when it ends over the local toolbar.
      if (!heldButtons.current.delete(e.button)) return;
      const p = norm(e);
      s.input(P.button(P.domButton(e.button), false, document.pointerLockElement || !p ? undefined : p));
    };
    const wheel = (e: WheelEvent) => {
      if (isUI(e.target)) return;
      e.preventDefault();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      s.motion(P.MotionKind.Wheel, e.deltaX * k, e.deltaY * k);
    };
    const ctx = (e: Event) => !isUI(e.target) && e.preventDefault();
    const swap = (code: string) => {
      const h = helloRef.current;
      const hostWin = h?.host?.os && h.host.os !== 'darwin';
      if (!(prefsRef.current.macToWin && isMacClient && hostWin)) return code;
      return ({ MetaLeft: 'ControlLeft', MetaRight: 'ControlRight', ControlLeft: 'MetaLeft', ControlRight: 'MetaRight' } as any)[code] || code;
    };
    const kd = (e: KeyboardEvent) => {
      if (isUI(e.target) && (e.target as HTMLElement).matches('input,textarea,select,.xterm-helper-textarea')) return;
      if (e.code === 'F3' && e.ctrlKey && e.altKey) {
        setShowStats((v) => !v);
        e.preventDefault();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyV') void pushClipboardRef.current();
      const b = P.key(swap(e.code), true);
      if (b) {
        e.preventDefault();
        s.input(b);
      }
    };
    const ku = (e: KeyboardEvent) => {
      if (isUI(e.target) && (e.target as HTMLElement).matches('input,textarea,select,.xterm-helper-textarea')) return;
      const b = P.key(swap(e.code), false);
      if (b) {
        e.preventDefault();
        s.input(b);
      }
      // macOS swallows keyup for other keys while Cmd is held
      if (isMacClient && (e.code === 'MetaLeft' || e.code === 'MetaRight')) s.input(P.releaseAll());
    };
    const blur = () => { heldButtons.current.clear(); s.input(P.releaseAll()); };
    const lockChange = () => setLocked(!!document.pointerLockElement);
    el.addEventListener(evName as any, move as any);
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('contextmenu', ctx);
    window.addEventListener('keydown', kd);
    window.addEventListener('keyup', ku);
    window.addEventListener('pointercancel', blur);
    window.addEventListener('blur', blur);
    document.addEventListener('pointerlockchange', lockChange);
    return () => {
      el.removeEventListener(evName as any, move as any);
      el.removeEventListener('pointerdown', down);
      window.removeEventListener('pointerup', up);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('contextmenu', ctx);
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
      window.removeEventListener('pointercancel', blur);
      window.removeEventListener('blur', blur);
      document.removeEventListener('pointerlockchange', lockChange);
    };
  }, [s, touch, interactive]);

  const revealBar = (y: number) => {
    if (y < 14) {
      if (!barVisibleRef.current) setBarVisible(true);
      clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setBarVisible(false), 3000);
    }
  };
  useEffect(() => {
    hideTimer.current = window.setTimeout(() => setBarVisible(false), 1800);
    return () => clearTimeout(hideTimer.current);
  }, []);

  // ---- toolbar actions
  const fullscreen = async () => {
    if (document.fullscreenElement) {
      (navigator as any).keyboard?.unlock?.();
      await document.exitFullscreen();
      return;
    }
    await (document.documentElement.requestFullscreen?.() || (document.documentElement as any).webkitRequestFullscreen?.());
    try {
      await (navigator as any).keyboard?.lock?.(); // capture Esc / Alt+Tab / Win where the browser allows
    } catch {}
  };
  const gameMode = async () => {
    if (document.pointerLockElement) {
      document.exitPointerLock();
      return;
    }
    try {
      await (wrap.current as any).requestPointerLock({ unadjustedMovement: true });
    } catch {
      wrap.current!.requestPointerLock();
    }
    toast('游戏鼠标已开启 · 按 Esc 退出');
  };
  const updPrefs = (k: Partial<ViewPrefs>) => {
    if (isMobileHost && (k.touchMode !== undefined || k.touchKeys !== undefined || k.touchRail !== undefined)) {
      setMobileOverride((prev) => ({ ...prev, ...k }));
    }
    const n = { ...prefs, ...k };
    setPrefs(n);
    savePrefs(n);
    if (k.audio !== undefined && video.current) {
      video.current.muted = !k.audio;
      s.ctl({ t: 'audio', on: k.audio });
    }
  };

  const fitPicture = () => {
    updPrefs({ scale: 'fit' });
    setPictureReset((n) => n + 1);
    setPanel(null);
  };

  const slots: { id: PanelId | 'full' | 'game' | 'leave' | 'sep'; icon: string; label: string; hidden?: boolean }[] = [
    { id: 'display', icon: 'monitor', label: '画面与画质' },
    { id: 'keys', icon: 'keyboard', label: '快捷键 / 输入文字', hidden: !interactive },
    { id: 'game', icon: 'mouse', label: locked ? '退出游戏鼠标 (Esc)' : '游戏鼠标', hidden: touch || !interactive || isMobileHost },
    { id: 'sep', icon: '', label: '' },
    { id: 'files', icon: 'folder', label: '文件传输', hidden: !interactive || !hello?.caps?.files },
    { id: 'term', icon: 'terminal', label: '远程终端', hidden: !interactive || !hello?.caps?.terminal },
    { id: 'chat', icon: 'chat', label: '消息', hidden: !interactive },
    { id: 'power', icon: 'shield', label: '隐私屏 / 电源', hidden: !interactive },
    { id: 'more', icon: 'chart', label: '截图 · 录制 · 性能' },
    { id: 'sep', icon: '', label: '' },
    { id: 'full', icon: 'full', label: '全屏' },
    { id: 'leave', icon: 'exit', label: '断开连接' },
  ];
  const click = (id: (typeof slots)[number]['id']) => {
    if (id === 'full') return fullscreen();
    if (id === 'game') return gameMode();
    if (id === 'leave') return onLeave();
    setPanel(panel === id ? null : (id as PanelId));
  };

  const brightnessFilter = prefs.brightness !== 100 ? `brightness(${Math.max(50, Math.min(120, prefs.brightness || 100))}%)` : undefined;

  return (
    <div class="session" onPointerMove={viewing ? e => revealBar(e.clientY) : undefined} ref={wrap} tabIndex={0} style={{ position: 'fixed', inset: 0, background: '#000', outline: 'none', touchAction: viewing ? 'auto' : 'none' }}>
      <div class={`video-surface ${prefs.scale === '1:1' ? 'native-pixels' : ''}`}><div class="video-canvas">
        <video ref={video} muted playsInline autoPlay disablePictureInPicture
          {...({ 'webkit-playsinline': 'true', 'x5-playsinline': 'true', 'x5-video-player-type': 'h5-page', 'x5-video-player-fullscreen': 'false' } as any)}
          style={{ objectFit: prefs.scale === 'cover' ? 'cover' : prefs.scale === 'stretch' ? 'fill' : 'contain',
            filter: casActive ? undefined : brightnessFilter,
            clipPath: casActive ? 'inset(0 calc(100% - 1px) calc(100% - 1px) 0)' : undefined }} />
        <canvas ref={glCanvas} class="remote-video-gl" aria-hidden="true"
          style={{ display: casActive ? 'block' : 'none', background: '#000', filter: casActive ? brightnessFilter : undefined }} />
      </div></div>
      {!hello && <span class="watch-badge" role="status">正在确认连接权限…</span>}
      {hello && viewing && <span class="watch-badge" role="status"><Icon name="eye" size="sm" /> 只观看</span>}
      <img ref={curImg} alt="" style={{ position: 'fixed', left: 0, top: 0, display: 'none', pointerEvents: 'none', zIndex: 5, willChange: 'transform' }} />
      {touch && interactive && <TouchLayer pictureReset={pictureReset} onFit={fitPicture} s={s} geom={geom} prefs={effectivePrefs} setPrefs={updPrefs} openPanel={(p) => setPanel(p as PanelId)} video={video} remeasure={measure} />}
      {interactive && isMobileHost && (
        <div class="ui-layer mobile-nav-bar" role="toolbar" aria-label="手机导航">
          <button type="button" title="返回" onClick={() => sendMobileNav('back')}>◁ 返回</button>
          <button type="button" title="主页" onClick={() => sendMobileNav('home')}>○ 主页</button>
          <button type="button" title="多任务" onClick={() => sendMobileNav('recents')}>□ 任务</button>
          <button type="button" title="下拉通知栏" onClick={() => sendMobileNav('notifications')}>通知</button>
          <button type="button" title="锁屏" onClick={() => sendMobileNav('lock')}>锁屏</button>
        </div>
      )}
      {showStats && <StatsOverlay s={s} stats={stats} hello={hello} onSettings={() => setPanel("display")} onClose={() => setShowStats(false)} />}
      {needPlay && (
        <div class="ui-layer" style={{ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none', zIndex: 35 }}>
          <button class="btn primary lg attn" style={{ pointerEvents: 'auto' }} onClick={() => ensurePlayRef.current(true, false)}>
            <Icon name="monitor" /> 点击显示画面
          </button>
        </div>
      )}
      {needTap && !needPlay && (
        <button class="btn accent ui-layer attn" style={{ position: 'fixed', bottom: 16, right: 16, zIndex: 30 }} onClick={() => (ensurePlayRef.current(true), setNeedTap(false))}>
          <Icon name="speaker" /> 点击开启声音
        </button>
      )}
      {(privacy || blockInput) && (
        <div class="ui-layer small pop session-chip" style={{ position: 'fixed', bottom: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 20 }}>
          <i class="lamp on" />
          {privacy && '隐私屏开启中 '}
          {blockInput && '· 对方键鼠已禁用'}
        </div>
      )}
      {shownPanel && (
        <div class={`ui-layer pop-wrap panel-${shownPanel} ${panelLeaving ? 'fold' : ''}`} key={shownPanel}>
          {shownPanel === 'display' && <DisplayPanel onFit={touch ? fitPicture : undefined} video={video} onClose={() => setPanel(null)} onReselect={onReselect} s={s} hello={hello} prefs={prefs} setPrefs={updPrefs} />}
          {shownPanel === 'keys' && <KeysPanel s={s} />}
          {shownPanel === 'files' && <FilesPanel s={s} />}
          {shownPanel === 'term' && <TermPanel s={s} />}
          {shownPanel === 'chat' && <ChatPanel s={s} />}
          {shownPanel === 'power' && <PowerPanel s={s} privacy={privacy} block={blockInput} caps={hello?.caps || {}} />}
          {shownPanel === 'more' && <MorePanel s={s} video={video} showStats={showStats} setShowStats={setShowStats} canPair={interactive && !!hello?.caps?.pair} />}
        </div>
      )}
      <div
        class={`ui-layer dock-wrap ${touch ? 'touch' : ''} ${(touch ? !prefs.dockHidden : barVisible) || panel ? '' : 'tucked'}`}
        onPointerEnter={() => (setBarVisible(true), clearTimeout(hideTimer.current))}
        onPointerLeave={() => (hideTimer.current = window.setTimeout(() => !panel && setBarVisible(false), 1500))}
      >
        <div class="dock" role="toolbar" aria-label="远控工具栏">
          {slots
            .filter((x) => !x.hidden)
            .map((x, i) =>
              x.id === 'sep' ? (
                <span key={'sep' + i} class="sep" />
              ) : (
                <button key={x.id} class={`${panel === x.id || (x.id === 'game' && locked) ? 'on' : ''} ${x.id === 'leave' ? 'leave' : ''}`} data-tip={x.label} aria-label={x.label} aria-pressed={panel === x.id} onClick={() => click(x.id as any)}>
                  <Icon variant="vector" name={x.icon} />
                </button>
              ),
            )}
          {touch && (
            <>
              <span class="sep" />
              <button class="fold" data-tip="收起工具栏" aria-label="收起工具栏" onClick={() => (setPanel(null), updPrefs({ dockHidden: true }))}>
                <Icon name="up" />
              </button>
            </>
          )}
        </div>
        {touch ? (
          <button class="dock-tab" aria-label="展开工具栏" onClick={() => updPrefs({ dockHidden: false })} onTouchMove={(e) => e.stopPropagation()}>
            <i />
          </button>
        ) : (
          <div class="dock-tab" aria-hidden="true">
            <i />
          </div>
        )}
      </div>
    </div>
  );
}
