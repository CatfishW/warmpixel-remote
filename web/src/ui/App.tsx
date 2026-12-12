import { holdUpdateDuringSession } from '../local.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { nativeSession, nativeShell } from '../native.ts';
import { Home } from './Home.tsx';
import { SessionView } from './SessionView.tsx';
import { TerminalView } from './TerminalView.tsx';
import { Toasts, toast } from './common.tsx';
import { canMatchHostResolution, hasActiveCodecFallback, isCellularNetwork, markCodecFallback, videoRequest } from '../net/video-settings.ts';
import { Signal } from '../net/signal.ts';
import { RemoteSession, Credentials, localCaps, platformName, preloadClient } from '../net/session.ts';
import { fmtId, loadDevices, loadPrefs, upsertDevice, ViewPrefs } from '../store.ts';
import { ConnectOverlay, ConnectState, TvOff } from './fx/ConnectOverlay.tsx';
import { markReturning } from './fx/motion.ts';
import { setSessionThemeColor } from './fx/theme.ts';
import './fx/dither.ts';
import './fx/cursors.ts';

const STAGE: Record<string, string> = {
  connecting: '连接中…', knocking: '呼叫对方…', waiting: '等待对方同意…', verifying: '验证中…', negotiating: '打通网络…',
};

export function App() {
  const [prefs, setPrefs] = useState<ViewPrefs>(loadPrefs());
  const [sig, setSig] = useState<Signal | null>(null);
  const [sigErr, setSigErr] = useState('');
  const [sess, setSess] = useState<RemoteSession | null>(null);
  const [busy, setBusy] = useState('');
  // Native shells: immersive full-screen + keep-awake while a session is open.
  useEffect(() => {
    nativeSession(!!sess);
    setSessionThemeColor(!!sess);
  }, [sess]);
  // Hold /local/api/update/activity SSE ONLY while a remote session is actively connecting or
  // connected, closing cleanly when returning to the idle home/device list screen.
  const sessionActive = !!sess || !!busy;
  useEffect(() => {
    if (!sessionActive) {
      holdUpdateDuringSession(false);
      return;
    }
    return holdUpdateDuringSession(true);
  }, [sessionActive]);
  const sigRef = useRef<Signal | null>(null);
  // connect overlay + session outro (visual only)
  const [cx, setCx] = useState<ConnectState | null>(null);
  const [outro, setOutro] = useState(0);
  const pending = useRef<RemoteSession | null>(null);
  const sessRef = useRef<RemoteSession | null>(null);
  sessRef.current = sess;
  const sessMode = useRef<'' | 'terminal' | 'view'>('');
  const lastArgs = useRef<[string, Credentials, boolean, ('' | 'terminal' | 'view')?] | null>(null);
  // Armed while a non-ask session is active so switching back from another app on phones
  // automatically restores the session without making the user tap Retry.
  const resumeTarget = useRef<{ id: string; cred: Credentials; remember: boolean; mode: '' | 'terminal' | 'view' } | null>(null);
  const wakeReconnect = useRef<(() => void) | null>(null);
  const tries = useRef(0);
  const generation = useRef(0);
  const recoveryTimer = useRef(0);
  const h264Hosts = useRef(new Map<string, number>());

  // Clear temporary H.264 fallback entries whenever the user explicitly changes codec preference.
  useEffect(() => {
    h264Hosts.current.clear();
  }, [prefs.codec]);

  useEffect(() => {
    let stop = false;
    let retry = 0, timer = 0;
    let connecting = false;
    const open = () => {
      if (stop || connecting || sigRef.current?.ws?.readyState === WebSocket.OPEN) return;
      clearTimeout(timer);
      connecting = true;
      const s = new Signal();
      s.connect(prefs.name, platformName())
        .then(() => {
          connecting = false;
          if (stop) return s.close();
          sigRef.current = s;
          setSig(s);
          setSigErr('');
          retry = 0;
          s.on('close', () => {
            if (stop) return;
            if (sigRef.current === s) {
              sigRef.current = null;
              setSig(null);
            }
            timer = window.setTimeout(open, document.hidden ? 2500 : 600);
          });
        })
        .catch((e) => {
          connecting = false;
          if (stop) return;
          setSigErr(e.message);
          timer = window.setTimeout(open, Math.min(12000, 800 * 2 ** retry++));
        });
    };
    wakeReconnect.current = () => {
      retry = 0;
      if (sigRef.current) {
        sigRef.current.probeAlive(1500);
      } else {
        open();
      }
    };
    open();
    // Warm up the Rust WASM session core while the user views the device list.
    const warm = window.setTimeout(() => void preloadClient().catch(() => {}), 50);
    return () => {
      stop = true;
      wakeReconnect.current = null;
      generation.current++;
      clearTimeout(warm);
      clearTimeout(timer);
      clearTimeout(recoveryTimer.current);
      sigRef.current?.close();
    };
  }, []);

  const connect = async (id: string, cred: Credentials, remember: boolean, mode: '' | 'terminal' | 'view' = '', recovering = false, route: 'normal' | 'fresh' | 'all' = 'normal', forceH264 = false, relayId = '') => {
    const signal = sigRef.current;
    if (!signal) return;
    clearTimeout(recoveryTimer.current);
    const attempt = ++generation.current;
    lastArgs.current = [id, cred, remember, mode];
    const cleanId = id.replace(/\D/g, '');
    const s = new RemoteSession(id, signal, mode === 'view');
    pending.current = s;
    const known = loadDevices().find((d) => d.id === cleanId);
    const base = { id: fmtId(id), name: known?.note || known?.name || undefined, os: known?.os, tries: tries.current };
    const fail = (msg: string) => setCx((c) => ({ ...base, stage: c?.stage || 'connecting', label: '', err: msg }));
    let live = false; // the session is on screen
    setCx({ ...base, stage: 'connecting', label: STAGE.connecting });
    const caps = await localCaps();
    caps.mode = mode === 'view' ? '' : mode;
    caps.allRegions = route === 'all'; caps.freshRoute = route === 'fresh';
    if (mode === 'view') { caps.view = true; caps.viewAuth = true; }
    if (pending.current !== s) return; // cancelled while probing codecs
    s.displayHz = caps.fps;
    const initial = videoRequest(prefs, s.displayHz, innerWidth, innerHeight, devicePixelRatio, caps.touch, mode === 'view', isCellularNetwork());
    const wantMatchRes = mode !== 'view' && prefs.matchRes !== false && canMatchHostResolution(!!document.fullscreenElement, caps.touch, nativeShell());
    Object.assign(caps, {
      w: initial.w,
      h: initial.h,
      aspectW: initial.aspectW,
      aspectH: initial.aspectH,
      matchRes: wantMatchRes || undefined,
      fps: initial.fps,
      kbps: initial.maxKbps,
      detail: initial.detail,
      motion: initial.motion,
      relayId: relayId || undefined,
    });
    if (forceH264 || (prefs.codec === 'auto' && hasActiveCodecFallback(h264Hosts.current, cleanId))) {
      caps.codecs = ['H264'];
    } else if (prefs.codec !== 'auto') {
      h264Hosts.current.delete(cleanId);
      caps.codecs = [prefs.codec, 'H264'];
    }
    s.addEventListener('state', (e: any) => {
      const st = e.detail as string;
      if (STAGE[st]) {
        setBusy(STAGE[st]);
        if (pending.current === s) setCx({ ...base, stage: st, label: STAGE[st] });
      }
      if (st === 'connected') {
        setBusy('');
        upsertDevice({ id: cleanId });
        live = true;
        tries.current = 0;
        sessMode.current = mode;
        setSess(s);
        if (s.authKind && s.authKind !== 'ask' && !cred.ask) {
          const paired = loadDevices().find((d) => d.id === cleanId)?.pairing;
          resumeTarget.current = { id: cleanId, cred: paired ? { pairing: paired } : cred, remember, mode: s.viewOnly ? 'view' : mode };
        }
        if (pending.current === s) setCx({ ...base, stage: 'connected', label: '' });
      }
      if (st === 'closed') {
        if (sessRef.current === s) setSess(null);
        if (pending.current === s) setBusy('');
      }
    });
    s.addEventListener('error', (e: any) => {
      if (attempt !== generation.current) return;
      const canAutoResume = !!(resumeTarget.current && resumeTarget.current.id === cleanId);
      const shouldRecover = canAutoResume && (live || recovering || document.hidden) && (s.transportFailed || document.hidden || recovering);
      if (shouldRecover && tries.current < 6) {
        setSess(null);
        pending.current = null;
        setCx({ ...base, stage: 'connecting', label: document.hidden ? '回到应用后自动重连…' : '网络中断，正在重新连接' });
        // Do not burn retry deadline while the phone app is frozen in the background;
        // foreground resume (visibilitychange / wpr-app-resume / sig reconnect) kicks it immediately.
        if (document.hidden) return;
        wakeReconnect.current?.();
        const deadline = performance.now() + 20000;
        const resume = () => {
          if (generation.current !== attempt || !resumeTarget.current) return;
          if (document.hidden) return;
          if (sigRef.current?.ws?.readyState === WebSocket.OPEN) {
            const tgt = resumeTarget.current;
            const paired = loadDevices().find((d) => d.id === tgt.id)?.pairing;
            tries.current++;
            void connect(tgt.id, paired ? { pairing: paired } : tgt.cred, tgt.remember, tgt.mode, true, 'all');
          } else if (performance.now() < deadline) {
            recoveryTimer.current = window.setTimeout(resume, 400);
          } else { setBusy(''); fail('信令尚未恢复，可以重试'); }
        };
        recoveryTimer.current = window.setTimeout(resume, 450);
        return;
      }
      setBusy('');
      setSess(null);
      if (!live && pending.current === s) fail(String(e.detail));
      else {
        toast(e.detail, 'err');
        if (live) {
          markReturning();
          setOutro((n) => n + 1);
        }
      }
    });
    s.addEventListener('hello', () => {
      if (s.hello?.host) {
        upsertDevice({ id: cleanId, name: s.hello.host.name, os: s.hello.host.os, version: s.hello.host.ver });
      }
      if (!s.viewOnly && remember && s.hello?.caps?.pair && !cred.pairing) s.ctl({ t: 'pair', name: prefs.name });
    });
    s.addEventListener('codec-fallback', (e: any) => {
      if (attempt !== generation.current || forceH264) return;
      if (e?.detail?.reason) {
        markCodecFallback(h264Hosts.current, cleanId);
      }
      const paired = loadDevices().find((d) => d.id === s.hostId)?.pairing;
      const nextMode = s.viewOnly ? 'view' : mode;
      toast('正在切换兼容编码（H.264）以显示画面…');
      s.close();
      setSess(null);
      void connect(id, paired && !cred.ask ? { pairing: paired } : cred, remember, nextMode, recovering, route, true, relayId);
    });
    setBusy('连接中…');
    s.start(cred, prefs.name, caps).catch((err) => {
      setBusy('');
      s.close(false);
      const msg = String(err?.message || err);
      if (pending.current === s) fail(msg);
      else toast(msg, 'err');
    });
  };

  const triggerAutoResume = () => {
    const tgt = resumeTarget.current;
    if (!tgt || document.hidden || sessRef.current || pending.current) return;
    if (sigRef.current?.ws?.readyState !== WebSocket.OPEN) {
      wakeReconnect.current?.();
      return;
    }
    const paired = loadDevices().find((d) => d.id === tgt.id)?.pairing;
    tries.current = Math.min(tries.current + 1, 3);
    void connect(tgt.id, paired ? { pairing: paired } : tgt.cred, tgt.remember, tgt.mode, true, 'all');
  };

  // Whenever signaling finishes reconnecting while a mobile/backgrounded session is waiting,
  // auto-resume immediately instead of leaving the user stuck on "信令尚未恢复，可以重试".
  useEffect(() => {
    if (sig && resumeTarget.current && !sessRef.current && !pending.current && !document.hidden) {
      clearTimeout(recoveryTimer.current);
      recoveryTimer.current = window.setTimeout(triggerAutoResume, 200);
    }
  }, [sig]);

  // Mobile app-switch / sleep resume: probe signaling immediately and auto-reconnect dead WebRTC sessions.
  useEffect(() => {
    let checkTimer = 0;
    const onForeground = () => {
      if (document.hidden) return;
      wakeReconnect.current?.();
      if (resumeTarget.current && !sessRef.current && !pending.current) {
        clearTimeout(recoveryTimer.current);
        recoveryTimer.current = window.setTimeout(triggerAutoResume, 300);
        return;
      }
      const cur = sessRef.current;
      if (cur && resumeTarget.current) {
        clearTimeout(checkTimer);
        checkTimer = window.setTimeout(() => {
          if (document.hidden || sessRef.current !== cur || !resumeTarget.current) return;
          const st = cur.pc?.connectionState;
          const ctlOpen = cur.ch.ctl?.readyState === 'open';
          if (st === 'failed' || st === 'closed' || st === 'disconnected' || !ctlOpen) {
            cur.close(false);
            setSess(null);
            pending.current = null;
            triggerAutoResume();
          }
        }, 1200);
      }
    };
    const onVis = () => { if (!document.hidden) onForeground(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onForeground);
    window.addEventListener('online', onForeground);
    window.addEventListener('wpr-app-resume', onForeground);
    return () => {
      clearTimeout(checkTimer);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onForeground);
      window.removeEventListener('online', onForeground);
      window.removeEventListener('wpr-app-resume', onForeground);
    };
  }, []);

  const cancel = () => {
    resumeTarget.current = null;
    generation.current++;
    clearTimeout(recoveryTimer.current);
    const s = pending.current;
    pending.current = null;
    setBusy('');
    s?.close();
  };
  const retry = () => {
    tries.current++;
    if (lastArgs.current) {
      const [id, cred, remember, mode] = lastArgs.current;
      void connect(id, cred, remember, mode, false, 'all');
    }
  };

  const reselect = (region = '') => {
    if (!sess || !lastArgs.current || !sigRef.current?.ws) { toast('信令正在恢复，请稍后重试', 'err'); return; }
    const [id, cred, remember, mode] = lastArgs.current;
    h264Hosts.current.delete(id.replace(/\D/g, ''));
    const nextMode = sess.viewOnly ? 'view' : mode;
    const pair = loadDevices().find(d => d.id === sess.hostId)?.pairing;
    sess.close(); setSess(null);
    void connect(id, pair && !cred.ask ? {pairing:pair} : cred, remember, nextMode, false, 'fresh', false, region);
  };

  const leave = () => {
    resumeTarget.current = null;
    generation.current++;
    clearTimeout(recoveryTimer.current);
    sess?.close();
    setSess(null);
    if (document.fullscreenElement) document.exitFullscreen();
    markReturning();
    setOutro((n) => n + 1);
  };

  return (
    <>
      {sess ? (
        sessMode.current === 'terminal' ? (
          <TerminalView s={sess} onLeave={leave} />
        ) : (
          <SessionView onReselect={reselect} s={sess} prefs={prefs} setPrefs={setPrefs} onLeave={leave} />
        )
      ) : (
        <Home sig={sig} sigError={sigErr} prefs={prefs} setPrefs={setPrefs} connect={connect} busy={busy} />
      )}
      {cx && (
        <ConnectOverlay
          cx={cx}
          onCancel={cancel}
          onRetry={retry}
          onClose={() => {
            resumeTarget.current = null;
            pending.current = null;
            setCx(null);
          }}
          onDone={() => {
            pending.current = null;
            setCx(null);
          }}
        />
      )}
      {outro > 0 && <TvOff key={outro} onDone={() => setOutro(0)} />}
      <Toasts />
    </>
  );
}
