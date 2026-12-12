import { QUALITY, type ViewPrefs } from '../store.ts';

const STANDARD_REFRESH_RATES = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240];

/** Snap a measured or fractional refresh rate (e.g. 59.94, 118.5, 143.85) to the
 *  nearest standard display refresh tier when within 4%. */
export function snapDisplayHz(rawHz: number): number {
  if (!Number.isFinite(rawHz) || rawHz <= 0) return 60;
  const clamped = Math.max(30, Math.min(240, rawHz));
  for (const std of STANDARD_REFRESH_RATES) {
    if (Math.abs(clamped - std) / std <= 0.04) return std;
  }
  return Math.round(clamped);
}

/** Normalize a native shell refresh hint (window.__wprRefreshHz or wpr-refresh-hz detail). */
export function normalizeNativeRefreshHz(raw: unknown): number {
  const hz = Number(raw);
  if (!Number.isFinite(hz) || hz < 30 || hz > 480) return 0;
  return snapDisplayHz(Math.min(240, hz));
}

/** Estimate display refresh rate from requestAnimationFrame inter-frame deltas.
 *  Discards initial warmup ticks so adaptive ProMotion/VRR displays ramping from
 *  60 Hz -> 120 Hz do not bias the steady-state median back down to 60 Hz. */
export function computeMeasuredRefreshHz(deltasMs: number[]): number {
  const valid = deltasMs.filter((d) => Number.isFinite(d) && d > 1 && d < 100);
  if (valid.length === 0) return 60;
  const steady = valid.length >= 5 ? valid.slice(2) : valid;
  const sorted = [...steady].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1000 / 60;
  return snapDisplayHz(1000 / median);
}

export interface FreezeCheckInput {
  sameStream: boolean;
  prevFreezeCount: number | undefined;
  nextFreezeCount: number;
  prevDecoded: number;
  prevHostFps: number;
  decoded: number;
  hostFps: number;
  lossPct: number;
  queueDrops: number;
}

/** Distinguish real mid-motion / transport freezes from benign WebRTC freezeCount
 *  ticks emitted when a change-driven static desktop wakes up after an idle pause. */
export function isTransportFreeze(input: FreezeCheckInput): boolean {
  if (!input.sameStream || input.nextFreezeCount <= (input.prevFreezeCount ?? 0)) return false;
  if (input.lossPct > 0 || input.queueDrops > 0) return true;
  if (input.prevDecoded >= 4 || input.prevHostFps >= 4) return true;
  if (input.hostFps >= 4 && input.decoded < input.hostFps * 0.75) return true;
  return false;
}

/** Best-effort check for metered / cellular links (Android WebView, Chromium). */
export function isCellularNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as any).connection;
  if (!conn) return false;
  if (conn.saveData === true || conn.type === 'cellular') return true;
  return ['slow-2g', '2g', '3g'].includes(String(conn.effectiveType || '').toLowerCase());
}

/** Host display-mode matching is only safe in fullscreen, touch devices, or native mobile shells
 *  (never in windowed desktop browser tabs, which would unexpectedly resize the remote display). */
export function canMatchHostResolution(
  isFullscreen: boolean,
  touch: boolean,
  shell: '' | 'ios' | 'android' | 'desktop',
): boolean {
  return isFullscreen || touch || shell === 'ios' || shell === 'android';
}

/** Shared by the initial offer and later viewport/preference changes. */
export function videoRequest(
  p: ViewPrefs,
  hz: number,
  width: number,
  height: number,
  deviceScale: number,
  touch: boolean,
  view: boolean,
  cellular = false,
) {
  const preset = QUALITY[p.quality] || QUALITY.auto;
  const dpr = Math.min(Math.max(deviceScale || 1, 1), 3);
  const aspectW = Math.round(Math.max(0, width) * dpr);
  const aspectH = Math.round(Math.max(0, height) * dpr);
  let w = aspectW, h = aspectH;
  if (touch) {
    // Keep a square bounding box for touch so landscape desktops aren't shrunk to a portrait
    // phone's narrow width, while aspectW/aspectH carry the true non-square viewport ratio.
    const overscan = Math.round(Math.max(w, h) * 1.35);
    const isTablet = Math.min(width, height) >= 600;
    const autoCap = cellular ? 2048 : isTablet ? 2880 : 2560;
    w = h = preset.edge === 0 ? Math.min(autoCap, overscan) : Math.max(w, h, preset.edge);
  }
  const longEdge = Math.max(w, h);
  if (preset.edge > 0 && longEdge > preset.edge) {
    const k = preset.edge / longEdge;
    const alignEven = (v: number) => (v > 0 ? Math.max(2, Math.round(v / 2) * 2) : 0);
    w = alignEven(w * k);
    h = alignEven(h * k);
  }
  if (p.quality === 'original' || p.quality === 'text') w = h = 0;
  const fps = Math.max(1, Math.min(p.fps || hz || 60, p.quality === 'text' ? 30 : 240));
  return {
    w,
    h,
    aspectW,
    aspectH,
    fps,
    ...(p.motionClarity !== false && p.quality !== 'text' ? { motion: true } : {}),
    detail: p.quality === 'text',
    maxKbps: p.maxKbps || preset.kbps,
    cursor: view ? 'embed' : p.cursor,
  };
}

export interface JitterInput {
  lan: boolean;
  rttMs?: number;
  rtpJitterSec: number;
  lossPct: number;
  freeze: boolean;
  prevMs: number;
}

/** Compute smoothed RTCRtpReceiver.jitterBufferTarget in ms:
 *  0 ms on clean LAN / <8 ms links; 5 ms on clean low-jitter WAN (0% loss, jitter < 5 ms);
 *  smoothly adapts up to 35 ms on jittery/lossy WAN/4G paths. */
export function computeJitterBufferTargetMs({ lan, rttMs, rtpJitterSec, lossPct, freeze, prevMs }: JitterInput): number {
  const jitter = Number.isFinite(rtpJitterSec) && rtpJitterSec > 0 ? rtpJitterSec : 0;
  const loss = Number.isFinite(lossPct) && lossPct > 0 ? lossPct : 0;
  const prev = Number.isFinite(prevMs) && prevMs > 0 ? prevMs : 0;
  const ultraNear = lan || (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0 && rttMs < 8);

  if (ultraNear && jitter < 0.005 && loss < 0.3 && !freeze) {
    if (prev <= 4) return 0;
    return Math.max(0, Math.round(prev * 0.5));
  }

  if (jitter < 0.005 && loss === 0 && !freeze) {
    const desired = 5;
    if (prev === 0 || prev <= desired) return desired;
    return Math.max(desired, Math.min(prev - 1, Math.round(prev + (desired - prev) * 0.35)));
  }

  const raw = jitter * 1000 * 2.5 + Math.min(18, loss * 4) + (freeze ? 10 : 0);
  const desired = Math.max(8, Math.min(35, Math.round(raw)));
  if (prev === 0) return desired;
  if (desired > prev) {
    return Math.max(5, Math.min(35, Math.round(prev + (desired - prev) * 0.6)));
  }
  if (desired < prev) {
    return Math.max(desired, Math.min(prev - 1, Math.round(prev + (desired - prev) * 0.25)));
  }
  return prev;
}

export const CODEC_FALLBACK_MIN_BYTES = 20_000;
export const CODEC_FALLBACK_MIN_PACKETS = 20;
export const CODEC_FALLBACK_DELAY_MS = 6_000;
export const CODEC_FALLBACK_TTL_MS = 10 * 60_000;

export interface CodecFallbackCheck {
  alreadyFired: boolean;
  hidden: boolean;
  connectedAt: number;
  rtpReceivedAt: number;
  now: number;
  bytesReceived: number;
  packetsReceived: number;
  totalFramesDecoded: number;
  videoWidth: number;
  activeCodec: string;
  requestedCodecs: string[];
}

/** Strict decoder-failure gate for automatic H.265/AV1 -> H.264 fallback.
 *  Requires substantial RTP video bytes (>20 KB and >20 packets) with zero decoded frames
 *  and zero <video>.videoWidth for >= 6000 ms, preventing false fallbacks on idle/slow hosts
 *  or 1-frame static desktops. */
export function shouldFallbackCodec(input: CodecFallbackCheck): boolean {
  if (input.alreadyFired || input.hidden) return false;
  if (input.connectedAt <= 0 || input.now - input.connectedAt < CODEC_FALLBACK_DELAY_MS) return false;
  if (input.bytesReceived <= CODEC_FALLBACK_MIN_BYTES || input.packetsReceived <= CODEC_FALLBACK_MIN_PACKETS) return false;
  if (input.rtpReceivedAt <= 0 || input.now - input.rtpReceivedAt < CODEC_FALLBACK_DELAY_MS) return false;
  if (input.totalFramesDecoded !== 0 || input.videoWidth !== 0) return false;
  const codec = (input.activeCodec || 'H264').toUpperCase();
  if (codec === 'H264') return false;
  return input.requestedCodecs.some((c) => c.toUpperCase() === 'H264');
}

/** Check whether a non-expired H.264 fallback entry exists for a host in a TTL map. */
export function hasActiveCodecFallback(map: Map<string, number>, hostId: string, now = Date.now()): boolean {
  const exp = map.get(hostId);
  if (exp == null) return false;
  if (now >= exp) {
    map.delete(hostId);
    return false;
  }
  return true;
}

/** Record a TTL-bounded H.264 fallback entry for a host after genuine decoder/encoder failure. */
export function markCodecFallback(
  map: Map<string, number>,
  hostId: string,
  now = Date.now(),
  ttlMs = CODEC_FALLBACK_TTL_MS,
): void {
  if (!hostId) return;
  map.set(hostId, now + ttlMs);
}

/** Separates pure UDP ICE candidate-pair RTT from SCTP DataChannel ping/pong RTT
 *  so JS/WebGL main-thread stalls never pollute host delivery/BWE RTT estimates. */
export class RttTracker {
  iceRttMs: number | undefined = undefined;
  lastIceAt = -Infinity;
  pongRttMs: number | undefined = undefined;
  lastPongAt = -Infinity;

  reset() {
    this.iceRttMs = undefined;
    this.lastIceAt = -Infinity;
    this.pongRttMs = undefined;
    this.lastPongAt = -Infinity;
  }

  observeIce(currentRoundTripTimeSec: number | null | undefined, now: number): number | undefined {
    if (typeof currentRoundTripTimeSec !== 'number' || !Number.isFinite(currentRoundTripTimeSec) || currentRoundTripTimeSec < 0) {
      return this.displayRtt(now);
    }
    this.iceRttMs = Math.round(currentRoundTripTimeSec * 1000 * 10) / 10;
    this.lastIceAt = now;
    return this.iceRttMs;
  }

  observePong(rttMs: number, now: number): number | undefined {
    if (!Number.isFinite(rttMs) || rttMs < 0) return this.displayRtt(now);
    this.pongRttMs = Math.round(rttMs * 10) / 10;
    this.lastPongAt = now;
    return this.displayRtt(now);
  }

  /** Pure ICE RTT (rounded >= 1 ms) for host delivery/BWE reports; undefined if no fresh ICE RTT. */
  deliveryRtt(now: number, maxAgeMs = 3000): number | undefined {
    if (this.iceRttMs != null && now - this.lastIceAt < maxAgeMs) {
      return Math.max(1, Math.round(this.iceRttMs));
    }
    return undefined;
  }

  /** Pure ICE RTT when fresh; falls back to pong RTT for UI HUD only when ICE RTT is unavailable. */
  displayRtt(now: number, maxAgeMs = 3000): number | undefined {
    if (this.iceRttMs != null && now - this.lastIceAt < maxAgeMs) return this.iceRttMs;
    if (this.pongRttMs != null && now - this.lastPongAt < maxAgeMs) return this.pongRttMs;
    return undefined;
  }
}

export interface CodecProbeEnv {
  receiverMimes: string[];
  userAgent: string;
  decodingInfo?: (config: any) => Promise<{ supported: boolean; powerEfficient?: boolean }>;
  canPlayType?: (mime: string) => string;
}

/** Detect hardware-accelerated WebRTC decode codecs with WebKit/WKWebView HEVC fallback. */
export async function detectHardwareCodecs(env: CodecProbeEnv): Promise<string[]> {
  const codecs: string[] = [];
  const byUpper = new Map<string, string>();
  for (const m of env.receiverMimes || []) {
    const up = String(m || '').toUpperCase();
    if (up && !byUpper.has(up)) byUpper.set(up, m);
  }

  const ua = env.userAgent || '';
  const isWebKit = /AppleWebKit/i.test(ua) && !/(Chrome|Chromium|CriOS|Edg|EdgiOS|FxiOS|Firefox|Android)/i.test(ua);

  const probeCodec = async (upperMime: string, fileContentType: string, webkitHevcFallback: boolean): Promise<boolean> => {
    const exactMime = byUpper.get(upperMime);
    if (!exactMime) return false;

    let webrtcThrew = false;
    let webrtcSupported = false;
    if (env.decodingInfo) {
      try {
        const r = await env.decodingInfo({
          type: 'webrtc',
          video: { contentType: exactMime, width: 1920, height: 1080, framerate: 60, bitrate: 20_000_000 },
        });
        if (r?.supported && r.powerEfficient) return true;
        webrtcSupported = !!r?.supported;
      } catch {
        webrtcThrew = true;
      }

      if (webrtcThrew || (isWebKit && webkitHevcFallback)) {
        for (const kind of ['file', 'media-source'] as const) {
          try {
            const r = await env.decodingInfo({
              type: kind,
              video: { contentType: fileContentType, width: 1920, height: 1080, framerate: 60, bitrate: 20_000_000 },
            });
            if (r?.supported && r.powerEfficient) return true;
          } catch {}
        }
      }
    }

    if (isWebKit && webkitHevcFallback) {
      if (webrtcSupported) return true;
      if (!env.decodingInfo || webrtcThrew) {
        try {
          if (env.canPlayType?.(fileContentType)) return true;
        } catch {}
      }
    }
    return false;
  };

  const [hevc, av1] = await Promise.all([
    probeCodec('VIDEO/H265', 'video/mp4; codecs="hvc1.1.6.L120.90"', true),
    probeCodec('VIDEO/AV1', 'video/mp4; codecs="av01.0.08M.08"', false),
  ]);
  if (hevc) codecs.push('H265');
  if (av1) codecs.push('AV1');
  if (byUpper.has('VIDEO/H264')) codecs.push('H264');
  return codecs.length ? codecs : ['H264'];
}

export type PictureState = 'waiting' | 'moving' | 'quiet' | 'recovering';

/** No video at rest is normal for a change-driven capturer. Only ask for fresh
 * content on first paint, on user activity, or when transport/source counters advance. */
export class PictureWatch {
  private start = 0;
  private lastDecoded = 0;
  private decoded = false;
  private lastEvidence = -Infinity;
  private nextRequest = 0;
  private attempts = 0;
  private idleChecked = false;
  state: PictureState = 'waiting';
  reset(now: number) {
    this.start = this.lastDecoded = now;
    this.decoded = false; this.lastEvidence = -Infinity;
    this.nextRequest = now + 1800; this.attempts = 0; this.idleChecked = false; this.state = 'waiting';
  }
  activity(now: number) { this.lastEvidence = now; }
  update(now: number, decodedFrames: number, incoming: boolean, sourceActive: boolean, visible: boolean): boolean {
    if (decodedFrames > 0) {
      this.decoded = true; this.lastDecoded = now; this.lastEvidence = -Infinity; this.attempts = 0;
      this.nextRequest = now + 1800; this.state = 'moving';
      // A forced, isolated refresh must not itself start another idle probe.
      if (decodedFrames > 1) this.idleChecked = false;
      return false;
    }
    if (incoming || sourceActive) this.activity(now);
    const age = now - (this.decoded ? this.lastDecoded : this.start);
    const evidence = now - this.lastEvidence < 3500;
    const idleProbe = this.decoded && !this.idleChecked && age >= 12000;
    const stalled = !this.decoded || evidence || this.attempts > 0;
    this.state = !this.decoded ? 'waiting' : stalled && age >= 1800 ? 'recovering' : 'quiet';
    if (!visible || age < 1800 || now < this.nextRequest || (!stalled && !idleProbe)) return false;
    if (idleProbe) this.idleChecked = true;
    this.attempts++;
    this.state = 'recovering';
    this.nextRequest = now + Math.min(30000, 2000 * 2 ** Math.min(4, this.attempts - 1));
    return true;
  }
}
