// Controller-side session: PAKE handshake over signaling, then a WebRTC peer
// with the host. Media arrives as normal tracks (rendered with zero playout
// delay); input and control go over pre-negotiated data channels.
import initClient, { Handshake, BrowserPeer, AdaptiveVideo } from '../generated/client.js';
import wasmURL from '../generated/client_bg.wasm?url';
import { PictureWatch, type PictureState } from './video-settings.ts';
import type { MotionKind } from '../input/proto.ts';
import { Signal, rankRelays, pickIce } from './signal.ts';
import { readRelaySettings } from './relay-store.ts';
import { browserIceServers } from './turn.ts';
import { routeFor } from './relay-route.ts';
import { loadAccount } from './account.ts';

let wasmReady: Promise<unknown> | null = null;
let cachedCodecs: Promise<string[]> | null = null;

function probeCodecs(): Promise<string[]> {
  return (cachedCodecs ??= (async () => {
    const codecs: string[] = [];
    try {
      const rc = RTCRtpReceiver.getCapabilities('video');
      const mimes = new Set((rc?.codecs || []).map((c) => c.mimeType.toUpperCase()));
      const hw = async (contentType: string) => {
        try {
          const r = await navigator.mediaCapabilities.decodingInfo({
            type: 'webrtc',
            video: { contentType, width: 1920, height: 1080, framerate: 60, bitrate: 20_000_000 },
          } as any);
          return r.supported && r.powerEfficient;
        } catch {
          return false;
        }
      };
      const [hevc, av1] = await Promise.all([
        mimes.has('VIDEO/H265') ? hw('video/h265') : Promise.resolve(false),
        mimes.has('VIDEO/AV1') ? hw('video/av1') : Promise.resolve(false),
      ]);
      if (hevc) codecs.push('H265');
      if (av1) codecs.push('AV1');
      if (mimes.has('VIDEO/H264')) codecs.push('H264');
    } catch {
      codecs.push('H264');
    }
    return codecs.length ? codecs : ['H264'];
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
  detail?: boolean;
  view?: boolean;
  viewAuth?: boolean;
  freshRoute?: boolean;
  allRegions?: boolean;
  codecs: string[];
  w: number;
  h: number;
  fps: number;
  touch: boolean;
  kbps?: number;
  /** '' = remote desktop, 'terminal' = shell only (no screen capture), 'tunnel' = port mapping */
  mode?: '' | 'terminal' | 'tunnel';
}

export interface Stats {
  picture: PictureState;
  rtt: number; // ms, ICE round trip
  fps: number;
  kbps: number;
  decodeMs: number;
  jitterMs: number;
  lossPct: number;
  path: string; // "P2P 直连" / "中转 · region"
  codec: string;
  res: string;
  hostEncMs: number;
  hostMs: number;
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

// Sample the compositor only once, while the tab is visible.
let refresh: Promise<number> | null = null;
function displayRefresh(): Promise<number> {
  if (document.hidden) return Promise.resolve(60);
  return refresh ??= new Promise(resolve => {
    const samples: number[] = [];
    let previous = 0, id = 0;
    const finish = () => {
      clearTimeout(timer);
      cancelAnimationFrame(id);
      samples.sort((a,b) => a-b);
      const delta = samples[Math.floor(samples.length / 2)] || 1000 / 60;
      resolve(Math.max(30, Math.min(240, Math.round(1000 / delta))));
    };
    const timer = setTimeout(finish, 250);
    const tick = (now: number) => {
      if (previous && now > previous) samples.push(now-previous);
      previous = now;
      if (samples.length >= 6) finish(); else id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
  });
}

export async function localCaps(): Promise<Caps> {
  const [codecs, fps] = await Promise.all([probeCodecs(), displayRefresh()]);
  // Same sizing rule as SessionView.requestVideo, so the host's first capture
  // already matches and no restart is needed after connecting.
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const touch = matchMedia('(pointer: coarse)').matches;
  let w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr);
  if (touch) {
    w = Math.min(2048, Math.round(Math.max(w, h) * 1.35));
    h = w;
  }
  return { codecs: [...codecs], w, h, fps, touch };
}

export class RemoteSession extends EventTarget {
  state: SessionState = 'connecting';
  hostId: string;
  sig: Signal;
  pc: RTCPeerConnection | null = null;
  ch: Record<keyof typeof DC, RTCDataChannel | null> = { ctl: null, in: null, key: null, file: null, term: null, cur: null };
  stream = new MediaStream();
  hello: any = null;
  vstate: any = null;
  hstats: any = {};
  stats: Partial<Stats> = {};
  authKind = '';
  displayHz = 60;
  error = '';
  transportFailed = false;
  private disconnectTimer = 0;
  private sid = '';
  private auth: Handshake | null = null;
  private peer: BrowserPeer | null = null;
  private adaptation: AdaptiveVideo | null = null;
  private autoSize: { w: number; h: number } | null = null;
  private requestedVideo = '';
  private desiredFPS = 60;
  private textMode = false;
  private picture = new PictureWatch();
  private lastRefresh = -Infinity;
  private hostReportAt = -Infinity;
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
  private totalFramesDecoded = 0;
  private codecFallbackFired = false;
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
    this.routeTask = readRelaySettings().then(cfg => routeFor(cfg, ice, signal)).then(async route => {
      if (!caps.allRegions && !route.name && route.servers.length && ice.length > 1) {
        const rank = await rankRelays(ice, 1800, caps.freshRoute).catch(() => []);
        if (!signal.aborted) route.servers = browserIceServers(pickIce(ice, rank));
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
    window.addEventListener('pagehide', leavePage);
    this.offs.push(() => window.removeEventListener('pagehide', leavePage));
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
    const route = await this.routeTask;
    if (!route || !this.auth || this.routeAbort.signal.aborted) return;
    this.relayName = route.name;
    this.relayFallback = route.fallback;
    this.mark(route.fallback ? 'ice-system-fallback' : 'ice-ready');
    const peer = new BrowserPeer(this.auth, sdp, mac, { iceServers: route.servers,
      bundlePolicy: 'max-bundle', iceTransportPolicy: route.force ? 'relay' : 'all' });
    this.peer = peer;
    this.auth.free();
    this.auth = null;
    this.armTimeout(25000, '连接超时（无法打通网络）');
    this.mark('offer');
    const pc = this.pc = peer.connection;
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
      this.pingTimer = window.setInterval(() => this.ctl({ t: 'ping', t0: performance.now() }), 1000);
    };
    pc.ontrack = (e) => {
      const tuneReceiver = () => {
        // Render as soon as frames decode: no jitter buffer target (Chrome) / playout hint.
        try { (e.receiver as any).jitterBufferTarget = 0; } catch {}
        try { (e.receiver as any).playoutDelayHint = 0; } catch {}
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
    pc.onicecandidate = (e) => {
      if (e.candidate) this.sig.send(this.hostId, { k: 'ice', s: this.sid, c: e.candidate.toJSON() });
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
        this.statsTimer = window.setInterval(() => {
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
      case 'vstate':
        this.vstate = m.v;
        break;
      case 'hstats':
        this.hstats = m;
        this.hostReportAt = performance.now();
        break;
      case 'pong': {
        this.stats.rtt = performance.now() - m.t0;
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

  setVideo(v: Partial<{ display: number; w: number; h: number; fps: number; maxKbps: number; kbps: number; cursor: string; detail: boolean }>, automatic?: boolean, text = false) {
    if (automatic !== undefined) {
      const next = automatic || text ? { w: v.w ?? 0, h: v.h ?? 0 } : null;
      if (this.textMode !== text || this.autoSize?.w !== next?.w || this.autoSize?.h !== next?.h || (v.fps && this.desiredFPS !== v.fps)) {
        this.adaptation?.reset();
      }
      this.autoSize = next;
      this.textMode = text;
      if (v.fps) this.desiredFPS = v.fps;
    }
    const out = { ...this.vstate, ...v, kbps: v.kbps ?? 0 };
    if (this.autoSize && this.adaptation) {
      const scale = this.textMode ? 1 : this.adaptation.percent / 100;
      out.w = this.autoSize.w * scale;
      out.h = this.autoSize.h * scale;
      out.fps = this.adaptation.delivery_fps(this.desiredFPS);
    }
    this.sendVideo(out);
  }

  private sendVideo(out: any) {
    if (this.ch.ctl?.readyState !== 'open') return;
    for (const k of ['w', 'h', 'fps', 'maxKbps', 'kbps']) if (typeof out[k] === 'number') out[k] = Math.round(out[k]);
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
    let decoded = 0, incoming = false, freeze = false;
    delete this.stats.decodeMs;
    delete this.stats.jitterMs;
    this.stats.fps = 0;
    this.stats.kbps = 0;
    r.forEach((s: any) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      if (!pairId && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pairId = s.id;
      if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'video') {
        const now = { id: s.id, ts: s.timestamp, frames: s.framesDecoded || 0, bytes: s.bytesReceived || 0,
          lost: s.packetsLost || 0, received: s.packetsReceived || 0, decode: s.totalDecodeTime || 0,
          delay: s.jitterBufferDelay || 0, emitted: s.jitterBufferEmittedCount || 0 };
        const old = this.previousSample;
        if (old && old.id === now.id && now.ts > old.ts && now.frames >= old.frames && now.bytes >= old.bytes) {
          const ms = now.ts - old.ts, frames = now.frames - old.frames, emitted = now.emitted - old.emitted;
          decoded = frames;
          incoming = now.bytes > old.bytes;
          this.stats.kbps = Math.round((now.bytes - old.bytes) * 8 / ms);
          this.stats.fps = Math.round(frames * 1000 / ms);
          const lost = Math.max(0, now.lost - old.lost), received = Math.max(0, now.received - old.received);
          this.stats.lossPct = lost + received ? Math.round(lost * 1000 / (lost + received)) / 10 : 0;
          if (frames && s.totalDecodeTime != null) this.stats.decodeMs = Math.max(0, Math.round((now.decode - old.decode) * 10000 / frames) / 10);
          if (emitted > 0) this.stats.jitterMs = Math.max(0, Math.round((now.delay - old.delay) * 10000 / emitted) / 10);
        }
        if (old?.id !== now.id && now.frames > 0) decoded = 1;
        if (now.frames > this.totalFramesDecoded) this.totalFramesDecoded = now.frames;
        freeze = old?.id === now.id && (s.freezeCount || 0) > (this.stats.freeze ?? 0);
        this.previousSample = now;
        if (s.frameWidth && s.frameHeight) this.stats.res = `${s.frameWidth}×${s.frameHeight}`;
        this.stats.freeze = s.freezeCount || 0;
        const codec = r.get(s.codecId);
        if (codec) this.stats.codec = codec.mimeType.replace('video/', '');
      }
    });
    const pair = r.get(pairId);
    if (pair) {
      if (pair.currentRoundTripTime != null) this.stats.rtt = Math.round(pair.currentRoundTripTime * 1000 * 10) / 10;
      const lc = r.get(pair.localCandidateId);
      const rc = r.get(pair.remoteCandidateId);
      const remoteName = typeof this.hstats?.relayName === 'string' ? this.hstats.relayName : '';
      const relayed = lc?.candidateType === 'relay' || rc?.candidateType === 'relay' || !!remoteName || this.hstats?.relayFallback === true;
      const lan = lc?.candidateType === 'host' && rc?.candidateType === 'host';
      const name = lc?.candidateType === 'relay' ? this.relayName : '';
      const fallback = (lc?.candidateType === 'relay' && this.relayFallback) || this.hstats?.relayFallback === true;
      const region = this.sig.welcome?.relays?.find(node => {
        const urls = this.sig.welcome?.ice.find(srv => srv.relay === node.id)?.urls || [];
        const server = typeof lc?.url === 'string' && lc.candidateType === 'relay' ? lc.url.split('?')[0] : '';
        return (server && (Array.isArray(urls) ? urls : [urls]).some(u => u.split('?')[0] === server)) ||
          (rc?.candidateType === 'relay' && rc.address === node.host);
      });
      if (this.hello?.caps?.videoRecovery && this.stats.rtt != null && performance.now() - this.lastPathReport > 1800) {
        this.lastPathReport = performance.now();
        this.ctl({ t: 'delivery', rtt: Math.max(1,Math.round(this.stats.rtt)), relayed: !!relayed });
      }
      const label = name || remoteName || (fallback ? '系统备用' : region?.name || '');
      this.stats.path = relayed ? (label ? '中转 · ' + label : '中转') : lan ? 'P2P · 局域网' : 'P2P 直连';
    }
    const time = performance.now();
    const h = time - this.hostReportAt < 3500 ? this.hstats : {};
    this.stats.hostEncMs = h.encMs == null ? undefined : Math.round(h.encMs * 10) / 10;
    this.stats.hostMs = h.hostMs == null ? undefined : Math.round(h.hostMs * 10) / 10;
    this.stats.bwe = h.bwe;
    if (!decoded || time - this.captureSampleAt > 2500) delete (this.stats as any).captureToDisplayMs;
    this.stats.e2eMs = decoded > 0 && this.stats.hostMs != null && this.stats.rtt != null && this.stats.decodeMs != null && this.stats.jitterMs != null
      ? Math.round(this.stats.hostMs + this.stats.rtt / 2 + this.stats.jitterMs + this.stats.decodeMs + 500 / this.displayHz) : undefined;
    if (this.hello && this.pc?.getReceivers().some(rx => rx.track?.kind === 'video')) {
      if (this.picture.update(time, decoded, incoming, (h.sourceUpdates ?? h.encodedFrames ?? h.fps) > 1 || h.queueDrops > 0, !document.hidden)) this.refreshPicture(false);
      this.stats.picture = h.sourceUpdates === 0 && this.picture.state === 'moving' ? 'quiet' : this.picture.state;
      // Automatic H.264 fallback: if connected >3.5 s on H.265/AV1 with <=1 decoded frame
      // (or decoder stalled without producing usable picture dimensions), switch to universal H.264.
      const activeCodec = (this.stats.codec || this.vstate?.codec || this.requestedCodecs[0] || 'H264').toUpperCase();
      if (
        !this.codecFallbackFired &&
        !document.hidden &&
        this.connectedAt > 0 &&
        time - this.connectedAt >= 3500 &&
        (this.totalFramesDecoded === 0 || (this.totalFramesDecoded <= 1 && !this.stats.res && (this.previousSample?.bytes || 0) > 20000)) &&
        activeCodec !== 'H264' &&
        this.requestedCodecs.some(c => c.toUpperCase() === 'H264')
      ) {
        this.codecFallbackFired = true;
        this.fire('codec-fallback', { from: activeCodec, to: 'H264', reason: 'no-frames-decoded' });
      }
    }
    if (this.autoSize && this.adaptation && this.vstate && h.fps != null && this.hostReportAt !== this.lastAdaptedReport) {
      this.lastAdaptedReport = this.hostReportAt;
      const v = this.vstate;
      const cadence = this.adaptation.delivery(this.desiredFPS, v.fps, v.w * v.h, Math.max(h.fps, h.sourceUpdates || 0), this.stats.fps,
        h.kbps || 0, h.bwe || 0, this.stats.lossPct || 0, freeze, h.queueDrops || 0);
      const resize = !this.textMode && !cadence && this.adaptation.sample(v.fps, h.fps, Math.max(h.encMs || 0, (h.hostMs || 0) - (h.sendMs || 0)), this.stats.decodeMs || 0,
        v.fps <= 24 ? (this.stats.lossPct || 0) : 0);
      if (cadence || resize) this.setVideo({});
    }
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
