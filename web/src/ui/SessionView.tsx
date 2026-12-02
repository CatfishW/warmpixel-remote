import { useEffect, useRef, useState, useCallback } from 'preact/hooks';
import { RemoteSession, platformName } from '../net/session.ts';
import * as P from '../input/proto.ts';
import { Icon } from './icons.tsx';
import { toast } from './common.tsx';
import { ViewPrefs, savePrefs, upsertDevice } from '../store.ts';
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

export function SessionView({ s, prefs, setPrefs, onLeave }: { s: RemoteSession; prefs: ViewPrefs; setPrefs: (p: ViewPrefs) => void; onLeave: () => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const curImg = useRef<HTMLImageElement>(null);
  const [panel, setPanel] = useState<PanelId>(null);
  const [barVisible, setBarVisible] = useState(true);
  const [locked, setLocked] = useState(false);
  const [needTap, setNeedTap] = useState(false);
  const [hello, setHello] = useState<any>(s.hello);
  const [stats, setStats] = useState<any>({});
  const [showStats, setShowStats] = useState(prefs.stats);
  const [privacy, setPrivacy] = useState(false);
  const [blockInput, setBlockInput] = useState(false);
  const touch = matchMedia('(pointer: coarse)').matches;
  const cursor = useRef({ w: 0, h: 0, hx: 0, hy: 0, scale: 2, url: '' });
  const geom = useRef<VideoGeom>({ x: 0, y: 0, w: 1, h: 1 });
  const lastLocalMove = useRef(0);
  const hideTimer = useRef(0);
  const [shownPanel, panelLeaving] = usePresence(panel, 120); // keep the popover mounted while it folds away

  // ---- media
  useEffect(() => {
    const v = video.current!;
    v.srcObject = s.stream;
    v.muted = !prefs.audio;
    const play = () =>
      v.play().catch(() => {
        v.muted = true;
        v.play().catch(() => {});
        if (prefs.audio) setNeedTap(true);
      });
    play();
    const onTrack = () => play();
    s.addEventListener('track', onTrack);
    return () => s.removeEventListener('track', onTrack);
  }, [s]);

  // Lowest-latency render path: draw each frame as soon as it is decoded.
  useEffect(() => {
    const v = video.current as any;
    if (!v?.requestVideoFrameCallback) return;
    let id = 0;
    let n = 0;
    const cb = (_now: number, meta: any) => {
      if (++n % 30 === 0 && meta.receiveTime && meta.expectedDisplayTime) {
        (s.stats as any).recvToDisplayMs = Math.round((meta.expectedDisplayTime - meta.receiveTime) * 10) / 10;
        if (meta.captureTime) (s.stats as any).captureToDisplayMs = Math.round(meta.expectedDisplayTime - meta.captureTime);
      }
      id = v.requestVideoFrameCallback(cb);
    };
    id = v.requestVideoFrameCallback(cb);
    return () => v.cancelVideoFrameCallback?.(id);
  }, [s]);

  // ---- geometry of the visible picture (object-fit: contain)
  const measure = useCallback(() => {
    const v = video.current;
    if (!v) return;
    const r = v.getBoundingClientRect();
    const vw = v.videoWidth || 16, vh = v.videoHeight || 9;
    if (prefs.scale === 'fill') {
      geom.current = { x: r.left, y: r.top, w: r.width, h: r.height };
      return;
    }
    if (prefs.scale === '1:1') {
      const dpr = window.devicePixelRatio || 1;
      const w = vw / dpr, h = vh / dpr;
      geom.current = { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
      return;
    }
    const k = Math.min(r.width / vw, r.height / vh);
    geom.current = { x: r.left + (r.width - vw * k) / 2, y: r.top + (r.height - vh * k) / 2, w: vw * k, h: vh * k };
  }, [prefs.scale]);
  useEffect(() => {
    measure();
    const v = video.current!;
    v.addEventListener('resize', measure);
    window.addEventListener('resize', measure);
    return () => {
      v.removeEventListener('resize', measure);
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  // Ask the host for a stream sized to this viewport.
  const requestVideo = useCallback(() => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const q = { smooth: 1280, hd: 1920, ultra: 2560, uhd: 3840, original: 99999, auto: 0 }[prefs.quality];
    let w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr);
    if (touch) {
      // phones: stream at a size that stays sharp when zoomed in
      w = Math.max(w, h) * 1.6;
      h = w;
    }
    if (q && q < 99999) {
      w = Math.min(w, q);
      h = Math.min(h, q);
    }
    if (prefs.quality === 'original') {
      w = 0;
      h = 0;
    }
    const kb = prefs.maxKbps || { smooth: 8000, hd: 24000, ultra: 45000, uhd: 90000, original: 150000, auto: 0 }[prefs.quality];
    lastReq.current = [w, h];
    s.setVideo({ w, h, fps: prefs.fps || s.displayHz, maxKbps: kb || 0, cursor: prefs.cursor }, prefs.quality === 'auto');
  }, [prefs.quality, prefs.fps, prefs.maxKbps, prefs.cursor]);

  // Follow the window: resizing or entering full screen asks the host for a stream
  // that matches the new size (debounced; only for real changes, since the host
  // restarts capture to resize).
  const lastReq = useRef<[number, number]>([0, 0]);
  useEffect(() => {
    if (touch) return;
    let t = 0;
    const onResize = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        if (!s.hello || prefs.quality === 'original') return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = window.innerWidth * dpr, h = window.innerHeight * dpr;
        const [lw, lh] = lastReq.current;
        if (!lw || Math.abs(w - lw) / lw > 0.08 || Math.abs(h - lh) / lh > 0.08) requestVideo();
      }, 450);
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('fullscreenchange', onResize);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onResize);
    };
  }, [requestVideo, prefs.quality]);

  // ---- control messages
  useEffect(() => {
    const on = (t: string, f: (m: any) => void) => {
      const h = (e: any) => f(e.detail);
      s.addEventListener(t, h);
      return () => s.removeEventListener(t, h);
    };
    const offs = [
      on('hello', (m) => {
        setHello(m);
        upsertDevice({ id: s.hostId, name: m.host?.name, os: m.host?.os });
        requestVideo();
        if (prefs.clipboard) pushClipboard();
      }),
      on('cursor', (m) => {
        cursor.current = { w: m.w, h: m.h, hx: m.hx, hy: m.hy, scale: m.scale || 1, url: 'data:image/png;base64,' + m.png };
        const img = curImg.current;
        if (img) {
          img.src = cursor.current.url;
          img.style.width = m.w / (m.scale || 1) + 'px';
          img.style.height = m.h / (m.scale || 1) + 'px';
        }
      }),
      on('curpos', (p) => {
        // host-side cursor motion (e.g. the app moved it) — follow when we are idle
        if (performance.now() - lastLocalMove.current < 300) return;
        const g = geom.current;
        placeCursor(g.x + p.x * g.w, g.y + p.y * g.h, p.visible && p.inside);
      }),
      on('clip', (m) => {
        if (!prefs.clipboard) return;
        if (m.text != null) {
          lastClip.current = m.text;
          navigator.clipboard?.writeText(m.text).catch(() => {});
        } else if (m.png) {
          const blob = new Blob([Uint8Array.from(atob(m.png), (c) => c.charCodeAt(0))], { type: 'image/png' });
          navigator.clipboard?.write?.([new ClipboardItem({ 'image/png': blob })]).catch(() => {});
        }
      }),
      on('stats', (st) => setStats({ ...st })),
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
      requestVideo();
    }
    return () => offs.forEach((f) => f());
  }, [s, requestVideo]);

  useEffect(() => {
    if (hello) requestVideo();
  }, [requestVideo]);

  // ---- clipboard (controller -> host): push when we regain focus
  const lastClip = useRef('');
  const pushClipboard = useCallback(async () => {
    if (!prefs.clipboard || !navigator.clipboard?.readText) return;
    try {
      const t = await navigator.clipboard.readText();
      if (t && t !== lastClip.current) {
        lastClip.current = t;
        s.ctl({ t: 'clip', text: t });
      }
    } catch {}
  }, [prefs.clipboard]);
  useEffect(() => {
    const f = () => pushClipboard();
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, [pushClipboard]);

  // ---- local cursor
  const placeCursor = (x: number, y: number, visible = true) => {
    const img = curImg.current;
    if (!img) return;
    const c = cursor.current;
    if (!visible || !c.url || prefs.cursor === 'embed' || locked || touch) {
      img.style.display = 'none';
      return;
    }
    img.style.display = 'block';
    img.style.transform = `translate3d(${x - c.hx / c.scale}px, ${y - c.hy / c.scale}px, 0)`;
  };

  // ---- desktop mouse / keyboard
  useEffect(() => {
    if (touch) return;
    const el = wrap.current!;
    const norm = (e: { clientX: number; clientY: number }): [number, number] | null => {
      const g = geom.current;
      const nx = (e.clientX - g.x) / g.w, ny = (e.clientY - g.y) / g.h;
      if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return null;
      return [nx, ny];
    };
    const isUI = (t: EventTarget | null) => !!(t as HTMLElement)?.closest?.('.ui-layer');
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
      if (panel) setPanel(null);
      const p = norm(e);
      if (!p && !document.pointerLockElement) return;
      s.input(P.button(P.domButton(e.button), true, document.pointerLockElement ? undefined : p!));
    };
    const up = (e: PointerEvent) => {
      if (isUI(e.target) && !document.pointerLockElement) return;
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
      const hostWin = hello?.host?.os && hello.host.os !== 'darwin';
      if (!(prefs.macToWin && isMacClient && hostWin)) return code;
      return ({ MetaLeft: 'ControlLeft', MetaRight: 'ControlRight', ControlLeft: 'MetaLeft', ControlRight: 'MetaRight' } as any)[code] || code;
    };
    const kd = (e: KeyboardEvent) => {
      if (isUI(e.target) && (e.target as HTMLElement).matches('input,textarea,select,.xterm-helper-textarea')) return;
      if (e.code === 'F3' && e.ctrlKey && e.altKey) {
        setShowStats((v) => !v);
        e.preventDefault();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyV') pushClipboard();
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
    const blur = () => s.input(P.releaseAll());
    const lockChange = () => setLocked(!!document.pointerLockElement);
    el.addEventListener(evName as any, move as any);
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('contextmenu', ctx);
    window.addEventListener('keydown', kd);
    window.addEventListener('keyup', ku);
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
      window.removeEventListener('blur', blur);
      document.removeEventListener('pointerlockchange', lockChange);
    };
  }, [s, panel, prefs, hello, locked]);

  const revealBar = (y: number) => {
    if (y < 14) {
      setBarVisible(true);
      clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setBarVisible(false), 3000);
    }
  };
  useEffect(() => {
    hideTimer.current = window.setTimeout(() => setBarVisible(false), 4000);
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
    const n = { ...prefs, ...k };
    setPrefs(n);
    savePrefs(n);
    if (k.audio !== undefined && video.current) {
      video.current.muted = !k.audio;
      s.ctl({ t: 'audio', on: k.audio });
    }
  };

  const slots: { id: PanelId | 'full' | 'game' | 'leave' | 'sep'; icon: string; label: string; hidden?: boolean }[] = [
    { id: 'display', icon: 'monitor', label: '画面与画质' },
    { id: 'keys', icon: 'keyboard', label: '快捷键 / 输入文字' },
    { id: 'game', icon: 'mouse', label: locked ? '退出游戏鼠标 (Esc)' : '游戏鼠标', hidden: touch },
    { id: 'sep', icon: '', label: '' },
    { id: 'files', icon: 'folder', label: '文件传输', hidden: !hello?.caps?.files },
    { id: 'term', icon: 'terminal', label: '远程终端', hidden: !hello?.caps?.terminal },
    { id: 'chat', icon: 'chat', label: '消息' },
    { id: 'power', icon: 'shield', label: '隐私屏 / 电源' },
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

  return (
    <div class="session" ref={wrap} tabIndex={0} style={{ position: 'fixed', inset: 0, background: '#000', outline: 'none', cursor: touch || prefs.cursor === 'embed' ? 'default' : 'none', touchAction: 'none' }}>
      <video
        ref={video}
        playsInline
        autoPlay
        disablePictureInPicture
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: prefs.scale === 'fill' ? 'fill' : prefs.scale === '1:1' ? 'none' : 'contain', pointerEvents: 'none' }}
      />
      <img ref={curImg} alt="" style={{ position: 'fixed', left: 0, top: 0, display: 'none', pointerEvents: 'none', zIndex: 5, willChange: 'transform' }} />
      {touch && <TouchLayer s={s} geom={geom} prefs={prefs} setPrefs={updPrefs} openPanel={(p) => setPanel(p as PanelId)} video={video} remeasure={measure} />}
      {showStats && <StatsOverlay s={s} stats={stats} hello={hello} />}
      {needTap && (
        <button class="btn accent ui-layer attn" style={{ position: 'fixed', bottom: 16, right: 16, zIndex: 30 }} onClick={() => (video.current!.muted = false, video.current!.play(), setNeedTap(false))}>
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
        <div class={`ui-layer pop-wrap ${panelLeaving ? 'fold' : ''}`} key={shownPanel} style={{ position: 'fixed', left: '50%', top: 72, transform: 'translateX(-50%)', zIndex: 40, width: shownPanel === 'term' || shownPanel === 'files' ? 'min(900px, 96vw)' : 'min(520px, 96vw)', maxHeight: 'calc(100vh - 90px)', display: 'flex' }}>
          {shownPanel === 'display' && <DisplayPanel s={s} hello={hello} prefs={prefs} setPrefs={updPrefs} />}
          {shownPanel === 'keys' && <KeysPanel s={s} />}
          {shownPanel === 'files' && <FilesPanel s={s} />}
          {shownPanel === 'term' && <TermPanel s={s} />}
          {shownPanel === 'chat' && <ChatPanel s={s} />}
          {shownPanel === 'power' && <PowerPanel s={s} privacy={privacy} block={blockInput} caps={hello?.caps || {}} />}
          {shownPanel === 'more' && <MorePanel s={s} video={video} showStats={showStats} setShowStats={setShowStats} canPair={!!hello?.caps?.pair} />}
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
                  <Icon name={x.icon} />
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
