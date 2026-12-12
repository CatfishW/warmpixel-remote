// Controller-side session: PAKE handshake over signaling, then a WebRTC peer
// with the host. Media arrives as normal tracks (rendered with zero playout
// delay); input and control go over pre-negotiated data channels.
import initClient, { Handshake, BrowserPeer, AdaptiveVideo } from '../generated/client.js';
import wasmURL from '../generated/client_bg.wasm?url';
import {
  CODEC_FALLBACK_MIN_BYTES,
  CODEC_FALLBACK_MIN_PACKETS,
  PictureWatch,
  type PictureState,
  RttTracker,
  computeJitterBufferTargetMs,
  computeMeasuredRefreshHz,
  detectHardwareCodecs,
  isCellularNetwork,
  isTransportFreeze,
  normalizeNativeRefreshHz,
  shouldFallbackCodec,
} from './video-settings.ts';
import type { MotionKind } from '../input/proto.ts';
import { Signal, rankRelays, pickIce } from './signal.ts';
import { readRelaySettings } from './relay-store.ts';
import { browserIceServers } from './turn.ts';
import { routeFor } from './relay-route.ts';
import { loadAccount } from './account.ts';
import { api, isLocal } from '../local.ts';

declare global {
  interface Window {
    __wprRefreshHz?: number;
  }
}

let cachedLanIPs: string[] = [];
let lanIPsAt = 0;

/** Discover real local LAN IPv4 addresses from the native shell (desktop/Android/iOS) so
 *  we can pair real IPv4 host candidates alongside browser mDNS (.local) candidates. */
async function getLocalLanIPs(): Promise<string[]> {
  if (typeof window === 'undefined') return [];
  if (Array.isArray(window.__wprLanIPs) && window.__wprLanIPs.length > 0) {
    return window.__wprLanIPs.slice(0, 3);
  }
  const now = performance.now();
  if (cachedLanIPs.length > 0 && now - lanIPsAt < 15000) return cachedLanIPs;
  if (isLocal()) {
    try {
      const st = await api<{ lanIPs?: string[] }>('state');
      if (Array.isArray(st?.lanIPs)) {
        cachedLanIPs = st.lanIPs.filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)).slice(0, 3);
        lanIPsAt = now;
        return cachedLanIPs;
      }
    } catch {}
  }
  return cachedLanIPs;
}

/** Synthesize real LAN IPv4 sibling host candidates when WebRTC obscures them as *.local mDNS. */
function expandMdnsCandidate(c: RTCIceCandidateInit, lanIPs: string[]): RTCIceCandidateInit[] {
  const line = c.candidate || '';
  if (!line || lanIPs.length === 0) return [];
  const parts = line.trim().split(/\s+/);
  // RFC 5245: candidate:<foundation> <component> <proto> <priority> <addr> <port> typ <type> ...
  if (parts.length < 8) return [];
  if (parts[2].toLowerCase() !== 'udp' || parts[6] !== 'typ' || parts[7] !== 'host') return [];
  if (!/\.local$/i.test(parts[4])) return [];
  const out: RTCIceCandidateInit[] = [];
  for (let i = 0; i < lanIPs.length; i++) {
    const next = [...parts];
    next[0] = `candidate:lan${i}`;
    next[4] = lanIPs[i];
    out.push({ ...c, candidate: next.join(' ') });
  }
  return out;
}

let wasmReady: Promise<unknown> | null = null;
let cachedCodecs: Promise<string[]> | null = null;

function probeCodecs(): Promise<string[]> {
  return (cachedCodecs ??= (async () => {
    try {
      const rc = RTCRtpReceiver.getCapabilities('video');
      const receiverMimes = (rc?.codecs || []).map((c) => c.mimeType);
      const mc = navigator.mediaCapabilities;
      const decodingInfo = mc && typeof mc.decodingInfo === 'function'
        ? (cfg: any) => mc.decodingInfo(cfg)
        : undefined;
      const canPlayType = (mime: string) => {
        if (typeof document === 'undefined') return '';
        return document.createElement('video').canPlayType(mime);
      };
      return await detectHardwareCodecs({
        receiverMimes,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        decodingInfo,
        canPlayType,
      });
    } catch {
      return ['H264'];
    }
  })());
}

/** Pre-compile WASM + probe display Hz + probe hardware codecs in idle time so Connect starts in <5 ms. */
export function preloadClient(): Promise<unknown> {
  if (typeof window !== 'undefined') {
    void displayRefresh().catch(() => {});
    void probeCodecs().catch(() => {});
  }
  return (wasmReady ??= initClient({ module_or_path: wasmURL }).catch((e) => {
    wasmReady = null;
    throw e;
  }));
}

export type SessionState = 'connecting' | 'knocking' | 'waiting' | 'verifying' | 'negotiating' | 'connected' | 'closed';

export interface Credentials {
  password?: string;
  pairing?: { id: string; secret: string };
  ask?: boolean;
}

export interface Caps {
  motion?: boolean;
  relayId?: string;
  detail?: boolean;
  view?: boolean;
  viewAuth?: boolean;
  freshRoute?: boolean;
  allRegions?: boolean;
  matchRes?: boolean;
  codecs: string[];
  w: number;
  h: number;
  aspectW?: number;
  aspectH?: number;
  fps: number;
  touch: boolean;
  kbps?: number;
  /** '' = remote desktop, 'terminal' = shell only (no screen capture), 'tunnel' = port mapping */
  mode?: '' | 'terminal' | 'tunnel';
}

export interface Stats {
  picture: PictureState;
  rtt: number; // latest fresh round trip in ms
  rttSource: 'ICE' | 'SCTP';
  fps: number;
  kbps: number;
  decodeMs: number;
  jitterMs: number;
  lossPct: number;
  relayTransport?: string;
  path: string; // "P2P 直连" / "中转 · region"
  codec: string;
  res: string;
  hostEncMs: number;
  hostMs: number;
  captureToDisplayMs?: number;
  e2eMs: number; // estimated capture -> display
  bwe: number;
  freeze: number;
}

const DC = { ctl: 0, in: 1, key: 2, file: 3, term: 4, cur: 5 } as const;

const DENY: Record<string, string> = {
  nopass: '对方未开启该验证方式',
  'mode-disabled': '被控端未允许这种连接方式',
  'code-changed': '对方已更换验证码，请输入新码',
  badpass: '验证码错误',
  locked: '尝试次数过多，对方已暂时锁定密码登录',
  rejected: '对方拒绝了你的请求',
  'host-error': '对方设备出错，无法开始远控',
};

// Honor native shell refresh rate (macOS/iOS ProMotion, Android high-Hz) first, and
// re-probe on session start / screen changes instead of caching 60Hz forever.
let refresh: Promise<number> | null = null;
let refreshKey = '';
let refreshAt = 0;
let lastMeasuredHz = 60;

export function nativeRefreshHz(): number {
  if (typeof window === 'undefined') return 0;
  return normalizeNativeRefreshHz(window.__wprRefreshHz);
}

function screenRefreshKey(): string {
  if (typeof window === 'undefined') return '';
  const scr = window.screen;
  return `${scr?.width || 0}x${scr?.height || 0}@${window.devicePixelRatio || 1}`;
}

function displayRefresh(fresh = false): Promise<number> {
  const nativeHz = nativeRefreshHz();
  if (nativeHz > 0) {
    lastMeasuredHz = nativeHz;
    return Promise.resolve(nativeHz);
  }
  if (typeof document !== 'undefined' && document.hidden) return Promise.resolve(lastMeasuredHz || 60);
  const now = performance.now();
  const key = screenRefreshKey();
  if (!fresh && refresh && key === refreshKey && now - refreshAt < 5000) return refresh;
  refreshKey = key;
  refreshAt = now;
  refresh = new Promise((resolve) => {
    const samples: number[] = [];
    let previous = 0, id = 0;
    const finish = () => {
      clearTimeout(timer);
      cancelAnimationFrame(id);
      const nativeNow = nativeRefreshHz();
      if (nativeNow > 0) {
        lastMeasuredHz = nativeNow;
        resolve(nativeNow);
        return;
      }
      const hz = computeMeasuredRefreshHz(samples);
      lastMeasuredHz = hz;
      resolve(hz);
    };
    const timer = setTimeout(finish, 280);
    const tick = (t: number) => {
      if (previous && t > previous) samples.push(t - previous);
      previous = t;
      if (samples.length >= 12) finish(); else id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
  });
  return refresh;
}

/** Re-probe display refresh rate (e.g. after monitor change, DPR switch, or native session mode). */
export function refreshDisplayHz(): Promise<number> {
  return displayRefresh(true);
}

export async function localCaps(): Promise<Caps> {
  const [codecs, fps] = await Promise.all([probeCodecs(), displayRefresh(true)]);
  // Same sizing rule as SessionView.requestVideo, so the host's first capture
  // already matches and no restart is needed after connecting.
  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
  const touch = matchMedia('(pointer: coarse)').matches;
  const aspectW = Math.round(window.innerWidth * dpr);
  const aspectH = Math.round(window.innerHeight * dpr);
  let w = aspectW, h = aspectH;
  if (touch) {
    const isTablet = Math.min(window.innerWidth, window.innerHeight) >= 600;
    const autoCap = isCellularNetwork() ? 2048 : isTablet ? 2880 : 2560;
    w = Math.min(autoCap, Math.round(Math.max(w, h) * 1.35));
    h = w;
  }
  return { codecs: [...codecs], w, h, aspectW, aspectH, fps, touch };
}

export class RemoteSession extends EventTarget {
  state: SessionState = 'connecting';
  hostId: string;
  sig: Signal;
  pc: RTCPeerConnection | null = null;
  ch: Record<keyof typeof DC, RTCDataChannel | null> = { ctl: null, in: null, key: null, file: null, term: null, cur: null };
  stream = new MediaStream();
  hello: any = null;
  cursorShape: any = null;
  vstate: any = null;
  hstats: any = {};
  stats: Partial<Stats> = {};
  authKind = '';
  displayHz = nativeRefreshHz() || 60;
  error = '';
  transportFailed = false;
  private disconnectTimer = 0;
  private sid = '';
  private auth: Handshake | null = null;
  private peer: BrowserPeer | null = null;
  private adaptation: AdaptiveVideo | null = null;
  private autoSize: { w: number; h: number } | null = null;
  private lastAspect: { w: number; h: number } | null = null;
  private videoReceiver: RTCRtpReceiver | null = null;
  private jitterTargetMs = 0;
  private appliedJitterMs = -1;
  private requestedVideo = '';
  private desiredFPS = nativeRefreshHz() || 60;
  private prevDecodedDelta = 0;
  private prevHostFps = 0;
  private textMode = false;
  private motionClarity = false;
  private selectedPair = '';
  private lastIceResponses?: number;
  relayId = '';
  systemRelays = true;
  private picture = new PictureWatch();
  private lastRefresh = -Infinity;
  private hostReportAt = -Infinity;
  private rtt = new RttTracker();
  private lastPathReport = -Infinity;
  private lastAdaptedReport = -Infinity;
  captureSampleAt = -Infinity;
  private setupTimer = 0;
  private sampling = false;
  private askOnly = false;
  private routeTask?: Promise<Awaited<ReturnType<typeof routeFor>> | null>;
  private routeAbort = new AbortController();
  private relayName = '';
  private relayFallback = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private statsTimer = 0;
  private pingTimer = 0;
  private requestedCodecs: string[] = [];
  private connectedAt = 0;
  private rtpVideoSince = 0;
  private totalFramesDecoded = 0;
  private codecFallbackFired = false;
  private videoElement: HTMLVideoElement | null = null;
  private previousSample?: { id: string; ts: number; bytes: number; frames: number; lost: number; received: number; decode: number; delay: number; emitted: number };
  private offs: (() => void)[] = [];
  t0 = performance.now();
  connectMs = 0;
  /** Connection timeline for the stats panel: [label, ms since start]. */
  timeline: [string, number][] = [];
  mark(label: string) {
    this.timeline.push([label, Math.round(performance.now() - this.t0)]);
  }

  private readonly requestedView: boolean;
  get viewOnly() { return this.requestedView || this.hello?.caps?.viewOnly === true; }

  /** Attach the rendered <video> element so codec-fallback checks verify actual videoWidth === 0. */
  attachVideoElement(v: HTMLVideoElement | null) {
    this.videoElement = v;
  }

  constructor(hostId: string, sig: Signal, requestedView = false) {
    super();
    this.hostId = hostId.replace(/\D/g, '');
    this.sig = sig;
    this.requestedView = requestedView;
  }

  private set(s: SessionState) {
    this.state = s;
    this.dispatchEvent(new CustomEvent('state', { detail: s }));
  }
  private fire(type: string, detail?: any) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  fail(msg: string, transportFailed = false) {
    if (this.state === 'closed') return;
    this.error = msg;
    this.transportFailed = transportFailed;
    this.close(false);
    this.fire('error', msg);
  }

  async start(cred: Credentials, name: string, caps: Caps) {
    const ice = this.sig.welcome?.ice || [];
    const signal = this.routeAbort.signal;
    this.relayId = caps.relayId || '';
    this.routeTask = readRelaySettings().then(cfg => routeFor(cfg, ice, signal, caps.relayId)).then(async route => {
      this.systemRelays = !route.name && route.servers.length > 0;
      if (this.systemRelays && caps.relayId) {
        route.name = this.sig.welcome?.relays?.find(node => node.id === caps.relayId)?.name || '';
      } else if (!caps.allRegions && this.systemRelays && ice.length > 1) {
        const rank = rankRelays(ice, 1800, caps.freshRoute).catch(() => []);
        // Cached results are synchronous. A cold TURN ranking must not gate direct ICE.
        const ranked = caps.freshRoute || route.force ? await rank : await Promise.race([
          rank, new Promise<[]>(resolve => setTimeout(() => resolve([]), 60)),
        ]);
        if (!signal.aborted) route.servers = browserIceServers(pickIce(ice, ranked, true));
      }
      return route;
    }).catch(e => {
      if (!signal.aborted) {
        if (this.sid) this.sig.send(this.hostId, { k: 'bye', s: this.sid });
        this.fail(String(e?.message || e));
      }
      return null;
    });
    await preloadClient();
    if (this.state === 'closed') return;
    const leavePage = (e: PageTransitionEvent) => { if (!e.persisted) this.close(); };
    const onNativeHz = (e: Event) => {
      const hz = normalizeNativeRefreshHz((e as CustomEvent).detail) || nativeRefreshHz();
      if (hz > 0) this.displayHz = hz;
    };
    window.addEventListener('pagehide', leavePage);
    window.addEventListener('wpr-refresh-hz', onNativeHz);
    this.offs.push(
      () => window.removeEventListener('pagehide', leavePage),
      () => window.removeEventListener('wpr-refresh-hz', onNativeHz),
    );
    if (caps.fps > 0) this.desiredFPS = caps.fps;
    this.auth = new Handshake(this.hostId);
    if (this.requestedView) this.auth.restrict_to_view();
    this.adaptation = new AdaptiveVideo();
    this.sid = this.auth.id;
    this.offs.push(
      this.sig.on('from', (m) => m.from === this.hostId && m.body?.s === this.sid && this.onSignal(m.body)),
      this.sig.on('err', (m) => {
        if (m.code === 'offline' && m.to === this.hostId) this.fail('对方设备不在线');
      }),
      this.sig.on('gone', (m) => {
        if (m.id === this.hostId && this.state !== 'connected') this.fail('对方设备已离线');
      }),
    );
    const auth: { kind: string; y: string }[] = [];
    const add = (kind: string, password: string) => auth.push({ kind, y: this.auth!.add(kind, password) });
    if (cred.pairing) add('pair:' + cred.pairing.id, cred.pairing.secret);
    if (cred.password) {
      const pw = cred.password.trim();
      if (/^[0-9a-zA-Z]{6}$/.test(pw)) add('temp', pw.toUpperCase());
      add('perm', pw);
    }
    // Signed in: hosts of the same account accept the account access key (no code).
    const acct = loadAccount();
    if (acct && !cred.ask) add('acct', acct.access);
    if (cred.ask || auth.length === 0) add('ask', '');
    this.askOnly = auth.length === 1 && auth[0].kind === 'ask';
    this.requestedCodecs = [...(caps.codecs || ['H264'])];
    this.set('knocking');
    this.mark('knock');
    this.sig.send(this.hostId, { k: 'knock', s: this.sid, name, os: platformName(), auth, caps });
    this.armTimeout(15000, '对方没有响应');
  }

  private armTimeout(ms: number, reason: string) {
    clearTimeout(this.setupTimer);
    this.setupTimer = window.setTimeout(() => this.fail(reason), ms);
  }

  private onSignal(b: any) {
    switch (b.k) {
      case 'wait':
        if (this.state !== 'knocking') break;
        this.armTimeout(90000, '等待对方同意超时');
        this.set('waiting');
        break;
      case 'deny':
        this.fail(DENY[b.reason] || '连接被拒绝');
        break;
      case 'pake':
        if ((this.state === 'knocking' || this.state === 'waiting') && Array.isArray(b.auth)) this.onPake(b.auth.slice(0, 5));
        break;
      case 'offer':
        if (this.state === 'verifying') void this.onOffer(b.sdp, b.mac).catch(err => this.fail(String(err)));
        break;
      case 'ice':
        if (!b.c || typeof b.c.candidate !== 'string' || b.c.candidate.length > 4096) break;
        if (this.pc?.remoteDescription) this.pc.addIceCandidate(b.c).catch(() => {});
        else if (this.pendingIce.length < 128) this.pendingIce.push(b.c);
        break;
      case 'bye':
        if (this.state !== 'closed') this.fail(b.reason === 'host relay unavailable' ? '对方设备配置的中继不可用' : b.reason === 'controller left' ? '已断开' : '对方结束了远控');
        break;
    }
  }

  private onPake(list: { kind: string; y: string; tag: string }[]) {
    for (const a of list) {
      if (!a || typeof a.kind !== 'string' || typeof a.tag !== 'string' || typeof a.y !== 'string') continue;
      const tag = this.auth?.confirm(a.kind, a.y, a.tag);
      if (!tag) continue;
      this.authKind = a.kind;
      this.mark('pake-ok');
      this.set('verifying');
      this.armTimeout(15000, '等待加密连接超时');
      this.sig.send(this.hostId, { k: 'confirm', s: this.sid, kind: a.kind, tag });
      return;
    }
    this.fail(this.requestedView ? '只观看验证失败，请检查验证码并确认被控端已升级到 0.5.0 或以上' : this.askOnly ? '握手失败' : '验证码错误');
  }

  private async onOffer(sdp: string, mac: string) {
    if (!this.auth || typeof sdp !== 'string' || sdp.length > 131072 || typeof mac !== 'string' || mac.length !== 44) {
      this.fail('无效的加密连接请求');
      return;
    }
    this.set('negotiating');
    // Gathering starts at setLocalDescription. Pre-pooling here would only
    // create duplicate TURN allocations after the offer has already arrived.
    const route = await this.routeTask;
    if (!route || !this.auth || this.routeAbort.signal.aborted) return;
    const lanTask = route.force ? Promise.resolve([] as string[]) : getLocalLanIPs();
    this.relayName = route.name;
    this.relayFallback = route.fallback;
    this.mark(route.fallback ? 'ice-system-fallback' : 'ice-ready');
    const iceServers = route.force
      ? route.servers
      : [...route.servers, { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.miwifi.com:3478'] }];
    const peer = new BrowserPeer(this.auth, sdp, mac, { iceServers,
      iceCandidatePoolSize: 0,
      bundlePolicy: 'max-bundle', iceTransportPolicy: route.force ? 'relay' : 'all' });
    this.peer = peer;
    this.auth.free();
    this.auth = null;
    this.armTimeout(25000, '连接超时（无法打通网络）');
    this.mark('offer');
    const pc = this.pc = peer.connection;
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      const json = e.candidate.toJSON();
      this.sig.send(this.hostId, { k: 'ice', s: this.sid, c: json });
      if (!route.force && json.candidate?.includes('.local')) void lanTask.then(ips => {
        if (this.pc !== pc) return;
        for (const sibling of expandMdnsCandidate(json, ips)) {
          this.sig.send(this.hostId, { k: 'ice', s: this.sid, c: sibling });
        }
      });
    };
    for (const label of Object.keys(DC) as (keyof typeof DC)[]) this.ch[label] = peer.channel(DC[label])!;
    const { ctl, file, term, cur } = this.ch;
    this.ch.in!.onbufferedamountlow = () => this.peer?.flush_motion();
    ctl!.onmessage = (e) => this.onCtl(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data));
    file!.onmessage = (e) => this.fire('filedata', new Uint8Array(e.data));
    term!.onmessage = (e) => this.fire('termdata', new Uint8Array(e.data));
    cur!.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer) || e.data.byteLength !== 6) return;
      const v = new DataView(e.data);
      if (v.getUint8(0) === 1) this.fire('curpos', { x: v.getUint16(1, true) / 65535, y: v.getUint16(3, true) / 65535, visible: !!(v.getUint8(5) & 1), inside: !!(v.getUint8(5) & 2) });
    };
    ctl!.onopen = () => {
      this.pingTimer = window.setInterval(() => this.ctl({ t: 'ping', t0: performance.now(), needHello: !this.hello || undefined }), 1000);
    };
    pc.ontrack = (e) => {
      const tuneReceiver = () => {
        if (e.track.kind === 'video') {
          this.videoReceiver = e.receiver;
          this.appliedJitterMs = -1;
          this.applyJitterBuffer(e.receiver, this.jitterTargetMs);
          return;
        }
        // Keep audio playout minimal as before.
        try { (e.receiver as any).playoutDelayHint = 0; } catch {}
        try { (e.receiver as any).jitterBufferTarget = 0; } catch {}
      };
      tuneReceiver();
      this.stream.addTrack(e.track);
      if (e.track.kind === 'video') {
        e.track.addEventListener('unmute', () => {
          tuneReceiver();
          this.mark('first-frame');
        }, { once: true });
      }
      this.fire('track', e.track);
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (this.pc !== pc) return;
      if (s === 'connected') {
        clearTimeout(this.disconnectTimer);
        this.fire('unstable', false);
        if (this.state === 'connected' || this.pc !== pc) return;
        clearTimeout(this.setupTimer);
        this.connectMs = performance.now() - this.t0;
        this.connectedAt = performance.now();
        this.mark('connected');
        this.picture.reset(performance.now());
        this.set('connected');
        // Video can start before SCTP. A missing permissions reply or a
        // closed input channel must not leave a silent, permanent spectator.
        let missingSince: number | undefined;
        this.statsTimer = window.setInterval(() => {
          const ready = this.hello && this.ch.ctl?.readyState === 'open' &&
            (this.viewOnly || (this.ch.key?.readyState === 'open' && this.ch.in?.readyState === 'open'));
          if (ready || pc.connectionState !== 'connected') missingSince = undefined;
          else if (performance.now() - (missingSince ??= performance.now()) >= 10000) {
            this.fail('控制通道未就绪，请重新连接', true);
            return;
          }
          if (this.sampling) return;
          this.sampling = true;
          void this.pollStats().catch(() => {}).finally(() => { this.sampling = false; });
        }, 1000);
      } else if (s === 'failed') {
        this.fail('连接失败（网络不可达）', true);
      } else if (s === 'disconnected') {
        this.fire('unstable', true);
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = window.setTimeout(() => {
          if (this.pc === pc && pc.connectionState === 'disconnected') this.fail('网络连接中断', true);
        }, 15000);
      }
    };
    const [answer, answerTag] = await peer.answer() as [string, string];
    if (this.pc !== pc) return;
    for (const candidate of this.pendingIce) void pc.addIceCandidate(candidate).catch(() => {});
    this.pendingIce = [];
    this.sig.send(this.hostId, { k: 'answer', s: this.sid, sdp: answer, mac: answerTag });
  }

  private onCtl(text: string) {
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    switch (m.t) {
      case 'hello':
        if (this.requestedView && (!m.caps?.enforcedView || !m.caps?.viewOnly)) { this.fail('被控端未确认只观看权限'); return; }
        if (this.hello) return;
        this.hello = m;
        break;
      case 'cursor':
        this.cursorShape = m;
        break;
      case 'vstate':
        this.vstate = m.v;
        break;
      case 'hstats':
        this.hstats = m;
        this.hostReportAt = performance.now();
        break;
      case 'pong': {
        const now = performance.now();
        const display = this.rtt.observePong(now - m.t0, now);
        if (display != null) {
          this.stats.rtt = display;
          this.stats.rttSource = this.rtt.deliveryRtt(now) != null ? 'ICE' : 'SCTP';
        }
        break;
      }
      case 'codec-fallback': {
        if (!this.codecFallbackFired) {
          this.codecFallbackFired = true;
          this.fire('codec-fallback', m);
        }
        return;
      }
      case 'bye':
        this.fail(m.reason === 'host ended the session' ? '对方结束了远控' : '会话已结束');
        return;
    }
    this.fire('ctl', m);
    this.fire(m.t, m);
  }

  // ---- outgoing
  ctl(m: any) {
    if ((!this.hello || this.viewOnly) && !['ping','video','audio','kf','recover-video','delivery','bye'].includes(m.t)) return;
    const c = this.ch.ctl;
    if (c?.readyState === 'open') c.send(JSON.stringify(m));
  }
  /** Unreliable, unordered: pointer motion. */
  motion(kind: MotionKind, x: number, y: number) {
    if (!this.hello || this.viewOnly) return;
    this.picture.activity(performance.now());
    this.peer?.motion(kind, x, y);
  }
  /** Reliable, ordered: buttons / keys / text. */
  input(b: Uint8Array | null) {
    if (!this.hello || this.viewOnly) return;
    this.picture.activity(performance.now());
    const c = this.ch.key;
    if (b && c?.readyState === 'open') c.send(b as any);
  }
  fileSend(b: Uint8Array) {
    if (!this.hello || this.viewOnly) return;
    this.ch.file?.send(b as any);
  }
  termSend(b: Uint8Array) {
    if (!this.hello || this.viewOnly) return;
    if (this.ch.term?.readyState === 'open') this.ch.term.send(b as any);
  }

  refreshPicture(manual = true) {
    const now = performance.now();
    if (!this.hello || this.state !== 'connected' || now - this.lastRefresh < 750) return;
    this.lastRefresh = now;
    this.picture.activity(now);
    this.ctl({ t: this.hello.caps?.videoRecovery ? 'recover-video' : 'kf', restart: manual });
  }

  private applyJitterBuffer(rx: RTCRtpReceiver | null, targetMs: number) {
    if (!rx) return;
    const ms = Math.max(0, Math.min(35, Math.round(targetMs)));
    if (ms === this.appliedJitterMs) return;
    this.appliedJitterMs = ms;
    // Set legacy playoutDelayHint first so W3C jitterBufferTarget wins when both exist.
    try { (rx as any).playoutDelayHint = ms / 1000; } catch {}
    try { (rx as any).jitterBufferTarget = ms; } catch {}
  }

  /** Clear adaptive downscale/FPS throttle (e.g. after explicit user FPS/quality selection). */
  resetAdaptation() {
    this.adaptation?.reset();
    this.requestedVideo = '';
  }

  setVideo(v: Partial<{ display: number; w: number; h: number; aspectW: number; aspectH: number; fps: number; maxKbps: number; kbps: number; cursor: string; motion: boolean; detail: boolean; matchRes: boolean }>, automatic?: boolean, text = false) {
    if (v.aspectW && v.aspectH) this.lastAspect = { w: v.aspectW, h: v.aspectH };
    if (automatic !== undefined) {
      this.motionClarity = !!v.motion;
      const next = automatic || text || this.motionClarity ? { w: v.w ?? 0, h: v.h ?? 0 } : null;
      if (this.textMode !== text || this.autoSize?.w !== next?.w || this.autoSize?.h !== next?.h || (v.fps && this.desiredFPS !== v.fps)) {
        this.adaptation?.reset();
      }
      this.autoSize = next;
      this.textMode = text;
      if (v.fps) this.desiredFPS = v.fps;
    }
    const out = { ...this.vstate, ...v, motion: this.motionClarity, kbps: v.kbps ?? 0 };
    if (out.matchRes && this.lastAspect && (!out.aspectW || !out.aspectH)) {
      out.aspectW = this.lastAspect.w;
      out.aspectH = this.lastAspect.h;
    }
    if (this.autoSize && this.adaptation) {
      const scale = this.textMode || this.motionClarity ? 1 : this.adaptation.percent / 100;
      out.w = this.autoSize.w * scale;
      out.h = this.autoSize.h * scale;
      out.fps = this.adaptation.delivery_fps(this.desiredFPS);
    }
    this.sendVideo(out);
  }

  private sendVideo(out: any) {
    if (this.ch.ctl?.readyState !== 'open') return;
    for (const k of ['w', 'h', 'aspectW', 'aspectH', 'fps', 'maxKbps', 'kbps']) if (typeof out[k] === 'number') out[k] = Math.round(out[k]);
    const wire = JSON.stringify(out);
    if (wire === this.requestedVideo) return;
    this.requestedVideo = wire;
    this.ctl({ t: 'video', v: out });
  }

  private async pollStats() {
    const pc = this.pc;
    if (!pc) return;
    const r = await pc.getStats();
    if (pc !== this.pc) return;
    let pairId = '';
    let decoded = 0, incoming = false, sawVideo = false, advancedVideo = false;
    let sameStream = false, nextFreezeCount = this.stats.freeze ?? 0;
    const prevFreezeCount = this.stats.freeze;
    let rtpJitterSec = 0;
    r.forEach((s: any) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      if (!pairId && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pairId = s.id;
      if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'video') {
        sawVideo = true;
        if (typeof s.jitter === 'number' && Number.isFinite(s.jitter)) rtpJitterSec = s.jitter;
        const now = { id: s.id, ts: s.timestamp, frames: s.framesDecoded || 0, bytes: s.bytesReceived || 0,
          lost: s.packetsLost || 0, received: s.packetsReceived || 0, decode: s.totalDecodeTime || 0,
          delay: s.jitterBufferDelay || 0, emitted: s.jitterBufferEmittedCount || 0 };
        const old = this.previousSample;
        sameStream = old?.id === now.id;
        nextFreezeCount = s.freezeCount || 0;
        if (old && sameStream && now.ts > old.ts && now.frames >= old.frames && now.bytes >= old.bytes) {
          advancedVideo = true;
          delete this.stats.decodeMs;
          delete this.stats.jitterMs;
          const ms = now.ts - old.ts, frames = now.frames - old.frames, emitted = now.emitted - old.emitted;
          decoded = frames;
          incoming = now.bytes > old.bytes;
          this.stats.kbps = Math.round((now.bytes - old.bytes) * 8 / ms);
          this.stats.fps = Math.round(frames * 1000 / ms);
          const lost = Math.max(0, now.lost - old.lost), received = Math.max(0, now.received - old.received);
          this.stats.lossPct = lost + received ? Math.round(lost * 1000 / (lost + received)) / 10 : 0;
          if (frames && s.totalDecodeTime != null) this.stats.decodeMs = Math.max(0, Math.round((now.decode - old.decode) * 10000 / frames) / 10);
          if (emitted > 0) this.stats.jitterMs = Math.max(0, Math.round((now.delay - old.delay) * 10000 / emitted) / 10);
        } else if (!old || !sameStream || now.frames < old.frames || now.bytes < old.bytes) {
          // Stream reset or initial sample (preserve previous values when WebKit returns a cached timestamp).
          advancedVideo = true;
          delete this.stats.decodeMs;
          delete this.stats.jitterMs;
          this.stats.fps = 0;
          this.stats.kbps = 0;
        }
        if (old?.id !== now.id && now.frames > 0) decoded = 1;
        if (now.frames > this.totalFramesDecoded) this.totalFramesDecoded = now.frames;
        this.previousSample = now;
        if (s.frameWidth && s.frameHeight) this.stats.res = `${s.frameWidth}×${s.frameHeight}`;
        this.stats.freeze = nextFreezeCount;
        const codec = r.get(s.codecId);
        if (codec) this.stats.codec = codec.mimeType.replace('video/', '');
      }
    });
    if (!sawVideo) {
      delete this.stats.decodeMs;
      delete this.stats.jitterMs;
      this.stats.fps = 0;
      this.stats.kbps = 0;
    }
    const pair = r.get(pairId);
    const nowMs = performance.now();
    const h = nowMs - this.hostReportAt < 3500 ? this.hstats : {};
    const freeze = isTransportFreeze({
      sameStream,
      prevFreezeCount,
      nextFreezeCount,
      prevDecoded: this.prevDecodedDelta,
      prevHostFps: this.prevHostFps,
      decoded,
      hostFps: h.fps || 0,
      lossPct: this.stats.lossPct || 0,
      queueDrops: h.queueDrops || 0,
    });
    if (pair) {
      if (this.selectedPair !== pairId) {
        this.selectedPair = pairId;
        this.rtt.reset();
        this.adaptation?.reset_path();
        this.lastIceResponses = undefined;
        this.lastPathReport = -Infinity;
        delete this.stats.rtt;
      }
      const fresh = pair.responsesReceived == null || this.lastIceResponses !== pair.responsesReceived ||
        (pair.currentRoundTripTime != null && Math.round(pair.currentRoundTripTime * 10000) / 10 !== this.rtt.iceRttMs);
      this.lastIceResponses = pair.responsesReceived;
      const displayRtt = this.rtt.observeIce(fresh ? pair.currentRoundTripTime : undefined, nowMs);
      if (fresh && pair.currentRoundTripTime > 0) this.adaptation?.observe_rtt(pair.currentRoundTripTime * 1000);
      if (displayRtt != null) {
        this.stats.rtt = displayRtt;
        this.stats.rttSource = this.rtt.deliveryRtt(nowMs) != null ? 'ICE' : 'SCTP';
      } else {
        delete this.stats.rtt;
        delete this.stats.rttSource;
      }
      const lc = r.get(pair.localCandidateId);
      const rc = r.get(pair.remoteCandidateId);
      const remoteName = typeof this.hstats?.relayName === 'string' ? this.hstats.relayName : '';
      const relayed = lc?.candidateType === 'relay' || rc?.candidateType === 'relay' || !!remoteName || this.hstats?.relayFallback === true;
      const isPriv = (ip?: string) => !!ip && (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /\.local$/i.test(ip));
      const lan = !relayed &&
        (lc?.candidateType === 'host' || lc?.candidateType === 'prflx') &&
        (rc?.candidateType === 'host' || rc?.candidateType === 'prflx') &&
        (isPriv(lc?.address) || isPriv(rc?.address) || (lc?.candidateType === 'host' && rc?.candidateType === 'host'));
      const name = lc?.candidateType === 'relay' ? this.relayName : '';
      const fallback = (lc?.candidateType === 'relay' && this.relayFallback) || this.hstats?.relayFallback === true;
      const region = this.sig.welcome?.relays?.find(node => {
        const urls = this.sig.welcome?.ice.find(srv => srv.relay === node.id)?.urls || [];
        const server = typeof lc?.url === 'string' && lc.candidateType === 'relay' ? lc.url.split('?')[0] : '';
        return (server && (Array.isArray(urls) ? urls : [urls]).some(u => u.split('?')[0] === server)) ||
          (rc?.candidateType === 'relay' && rc.address === node.host);
      });
      if (this.hello?.caps?.videoRecovery && nowMs - this.lastPathReport > 1800) {
        const pureIceRtt = this.rtt.deliveryRtt(nowMs);
        if (pureIceRtt != null) {
          this.lastPathReport = nowMs;
          this.ctl({ t: 'delivery', rtt: pureIceRtt, relayed: !!relayed });
        }
      }
      this.stats.relayTransport = lc?.candidateType === 'relay' ? lc.relayProtocol?.toUpperCase() : undefined;
      const label = name || remoteName || (fallback ? '系统备用' : region?.name || '');
      this.stats.path = relayed ? (label ? '中转 · ' + label : '中转') : lan ? 'P2P · 局域网' : 'P2P 直连';
      if (this.videoReceiver) {
        this.jitterTargetMs = computeJitterBufferTargetMs({
          lan,
          rttMs: this.rtt.iceRttMs,
          rtpJitterSec,
          lossPct: this.stats.lossPct || 0,
          freeze,
          prevMs: this.jitterTargetMs,
        });
        this.applyJitterBuffer(this.videoReceiver, this.jitterTargetMs);
      }
    }
    const time = performance.now();
    this.stats.hostEncMs = h.encMs == null ? undefined : Math.round(h.encMs * 10) / 10;
    this.stats.hostMs = h.hostMs == null ? undefined : Math.round(h.hostMs * 10) / 10;
    this.stats.bwe = h.bwe;
    if (!decoded || time - this.captureSampleAt > 2500) delete this.stats.captureToDisplayMs;
    this.stats.e2eMs = decoded > 0 && this.stats.hostMs != null && this.stats.rtt != null && this.stats.rttSource === 'ICE' && this.stats.decodeMs != null && this.stats.jitterMs != null
      ? Math.round(this.stats.hostMs + this.stats.rtt / 2 + this.stats.jitterMs + this.stats.decodeMs + 500 / this.displayHz) : undefined;
    if (this.hello && this.pc?.getReceivers().some(rx => rx.track?.kind === 'video')) {
      if (this.picture.update(time, decoded, incoming, (h.sourceUpdates ?? h.encodedFrames ?? h.fps) > 1 || h.queueDrops > 0, !document.hidden)) this.refreshPicture(false);
      this.stats.picture = h.sourceUpdates === 0 && this.picture.state === 'moving' ? 'quiet' : this.picture.state;
      // Automatic H.264 fallback: only fire on genuine decoder failure — substantial RTP video
      // bytes (>20 KB & >20 packets) received for >=6 s with 0 decoded frames and 0 videoWidth.
      const videoWidth = this.videoElement?.videoWidth || 0;
      const bytesReceived = this.previousSample?.bytes || 0;
      const packetsReceived = this.previousSample?.received || 0;
      if (this.totalFramesDecoded > 0 || videoWidth > 0) {
        this.rtpVideoSince = 0;
      } else if (bytesReceived > CODEC_FALLBACK_MIN_BYTES && packetsReceived > CODEC_FALLBACK_MIN_PACKETS) {
        if (this.rtpVideoSince === 0) this.rtpVideoSince = time;
      }
      const activeCodec = (this.stats.codec || this.vstate?.codec || this.requestedCodecs[0] || 'H264').toUpperCase();
      if (
        shouldFallbackCodec({
          alreadyFired: this.codecFallbackFired,
          hidden: document.hidden,
          connectedAt: this.connectedAt,
          rtpReceivedAt: this.rtpVideoSince,
          now: time,
          bytesReceived,
          packetsReceived,
          totalFramesDecoded: this.totalFramesDecoded,
          videoWidth,
          activeCodec,
          requestedCodecs: this.requestedCodecs,
        })
      ) {
        this.codecFallbackFired = true;
        this.fire('codec-fallback', { from: activeCodec, to: 'H264', reason: 'no-frames-decoded' });
      }
    }
    if (!document.hidden && this.autoSize && this.adaptation && this.vstate && h.fps != null && this.hostReportAt !== this.lastAdaptedReport) {
      this.lastAdaptedReport = this.hostReportAt;
      const v = this.vstate;
      const fallback = this.motionClarity && !h.motionFps && h.target > 0 && this.adaptation.motion_budget(
        this.desiredFPS, v.w * v.h, h.target, h.kbps || 0, h.fps, /^(H265|HEVC|AV1)$/i.test(h.codec || v.codec),
        (this.stats.lossPct || 0) >= 2 || h.queueDrops > 0 || h.queueMs >= 35);
      const cadence = this.adaptation.delivery(this.desiredFPS, v.fps, v.w * v.h, h.fps, this.stats.fps || 0,
        h.kbps || 0, h.bwe || 0, this.stats.lossPct || 0, freeze, h.queueDrops || 0);
      const resize = !this.motionClarity && !this.textMode && !cadence && this.adaptation.sample(v.fps, h.fps, Math.max(h.encMs || 0, (h.hostMs || 0) - (h.sendMs || 0)), this.stats.decodeMs || 0,
        v.fps <= 24 ? (this.stats.lossPct || 0) : 0);
      if (fallback || cadence || resize) this.setVideo({});
    }
    if (advancedVideo) this.prevDecodedDelta = decoded;
    if (h.fps != null) this.prevHostFps = h.fps;
    this.fire('stats', this.stats);
  }

  close(notify = true) {
    if (this.state === 'closed') return;
    if (notify) {
      this.ctl({ t: 'bye' });
      this.sig.send(this.hostId, { k: 'bye', s: this.sid });
    }
    clearTimeout(this.disconnectTimer);
    clearInterval(this.statsTimer);
    clearInterval(this.pingTimer);
    this.offs.forEach((f) => f());
    clearTimeout(this.setupTimer);
    this.pc = null;
    this.routeAbort.abort();
    this.routeTask = undefined;
    this.peer?.free();
    this.peer = null;
    this.auth?.free();
    this.auth = null;
    this.adaptation?.free();
    this.adaptation = null;
    this.videoReceiver = null;
    this.jitterTargetMs = 0;
    this.appliedJitterMs = -1;
    this.prevDecodedDelta = 0;
    this.prevHostFps = 0;
    this.lastAspect = null;
    this.rtt.reset();
    this.rtpVideoSince = 0;
    this.videoElement = null;
    this.pendingIce = [];
    this.offs = [];
    for (const label of Object.keys(DC) as (keyof typeof DC)[]) this.ch[label] = null;
    this.stream.getTracks().forEach((t) => t.stop());
    this.set('closed');
  }
}

export function platformName(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Mac/.test(ua)) return 'macos';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux/.test(ua)) return 'linux';
  return 'web';
}
