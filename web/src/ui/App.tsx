import { holdUpdateDuringSession } from '../local.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { nativeSession } from '../native.ts';
import { Home } from './Home.tsx';
import { SessionView } from './SessionView.tsx';
import { TerminalView } from './TerminalView.tsx';
import { Toasts, toast } from './common.tsx';
import { videoRequest } from '../net/video-settings.ts';
import { Signal } from '../net/signal.ts';
import { RemoteSession, Credentials, localCaps, platformName, preloadClient } from '../net/session.ts';
import { fmtId, loadDevices, loadPrefs, upsertDevice, ViewPrefs } from '../store.ts';
import { ConnectOverlay, ConnectState, TvOff } from './fx/ConnectOverlay.tsx';
import { markReturning } from './fx/motion.ts';
import './fx/theme.ts';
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
  // Native shells: immersive full-screen + keep-awake while a session is open.
  useEffect(() => {
    nativeSession(!!sess);
    if (sess) return holdUpdateDuringSession();
  }, [sess]);
  const [busy, setBusy] = useState('');
  const sigRef = useRef<Signal | null>(null);
  // connect overlay + session outro (visual only)
  const [cx, setCx] = useState<ConnectState | null>(null);
  const [outro, setOutro] = useState(0);
  const pending = useRef<RemoteSession | null>(null);
  const sessMode = useRef<'' | 'terminal' | 'view'>('');
  const lastArgs = useRef<[string, Credentials, boolean, ('' | 'terminal' | 'view')?] | null>(null);
  const tries = useRef(0);
  const generation = useRef(0);
  const recoveryTimer = useRef(0);
  const h264Hosts = useRef(new Set<string>());

  useEffect(() => {
    let stop = false;
    let retry = 0, timer = 0;
    const open = () => {
      if (stop) return;
      const s = new Signal();
      s.connect(prefs.name, platformName())
        .then(() => {
          if (stop) return s.close();
          sigRef.current = s;
          setSig(s);
          setSigErr('');
          retry = 0;
          s.on('close', () => {
            if (stop) return;
            sigRef.current = null;
            setSig(null);
            timer = window.setTimeout(open, 1000);
          });
        })
        .catch((e) => {
          if (stop) return;
          setSigErr(e.message);
          timer = window.setTimeout(open, Math.min(15000, 1000 * 2 ** retry++));
        });
    };
    open();
    // Warm up the Rust WASM session core while the user views the device list.
    const warm = window.setTimeout(() => void preloadClient().catch(() => {}), 50);
    return () => {
      stop = true;
      generation.current++;
      clearTimeout(warm);
      clearTimeout(timer);
      clearTimeout(recoveryTimer.current);
      sigRef.current?.close();
    };
  }, []);

  const connect = async (id: string, cred: Credentials, remember: boolean, mode: '' | 'terminal' | 'view' = '', recovering = false, route: 'normal' | 'fresh' | 'all' = 'normal', forceH264 = false) => {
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
    const initial = videoRequest(prefs, s.displayHz, innerWidth, innerHeight, devicePixelRatio, caps.touch, mode === 'view');
    Object.assign(caps, { w: initial.w, h: initial.h, fps: initial.fps, kbps: initial.maxKbps, detail: initial.detail });
    if (forceH264 || (prefs.codec === 'auto' && h264Hosts.current.has(cleanId))) {
      caps.codecs = ['H264'];
    } else if (prefs.codec !== 'auto') {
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
        upsertDevice({ id, ...(remember && cred.password && !cred.pairing ? {} : {}) });
        live = true;
        sessMode.current = mode;
        setSess(s);
        if (pending.current === s) setCx({ ...base, stage: 'connected', label: '' });
      }
    });
    s.addEventListener('error', (e: any) => {
      if (attempt !== generation.current) return;
      if (live && !recovering && s.transportFailed && s.authKind && s.authKind !== 'ask' && !cred.ask) {
        setSess(null);
        setCx({ ...base, stage: 'connecting', label: '网络中断，正在重新连接' });
        const deadline = performance.now() + 20000;
        const resume = () => {
          if (generation.current !== attempt) return;
          if (sigRef.current?.ws?.readyState === WebSocket.OPEN) {
            const paired = loadDevices().find(d => d.id === s.hostId)?.pairing;
            tries.current++;
            void connect(id, paired ? { pairing: paired } : cred, remember, s.viewOnly ? 'view' : mode, true, 'all');
          } else if (performance.now() < deadline) {
            recoveryTimer.current = window.setTimeout(resume, 500);
          } else { setBusy(''); fail('信令尚未恢复，可以重试'); }
        };
        recoveryTimer.current = window.setTimeout(resume, 750);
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
      if (!s.viewOnly && remember && s.hello?.caps?.pair && !cred.pairing) s.ctl({ t: 'pair', name: prefs.name });
    });
    s.addEventListener('codec-fallback', () => {
      if (attempt !== generation.current || forceH264) return;
      h264Hosts.current.add(cleanId);
      const paired = loadDevices().find((d) => d.id === s.hostId)?.pairing;
      const nextMode = s.viewOnly ? 'view' : mode;
      toast('正在切换兼容编码（H.264）以显示画面…');
      s.close();
      setSess(null);
      void connect(id, paired && !cred.ask ? { pairing: paired } : cred, remember, nextMode, recovering, route, true);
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

  const cancel = () => {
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

  const reselect = () => {
    if (!sess || !lastArgs.current || !sigRef.current?.ws) { toast('信令正在恢复，请稍后重试', 'err'); return; }
    const [id, cred, remember, mode] = lastArgs.current;
    const nextMode = sess.viewOnly ? 'view' : mode;
    const pair = loadDevices().find(d => d.id === sess.hostId)?.pairing;
    sess.close(); setSess(null);
    void connect(id, pair && !cred.ask ? {pairing:pair} : cred, remember, nextMode, false, 'fresh');
  };

  const leave = () => {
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
