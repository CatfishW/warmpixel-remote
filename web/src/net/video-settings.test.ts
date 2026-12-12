import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEC_FALLBACK_DELAY_MS,
  CODEC_FALLBACK_TTL_MS,
  PictureWatch,
  RttTracker,
  canMatchHostResolution,
  computeJitterBufferTargetMs,
  computeMeasuredRefreshHz,
  detectHardwareCodecs,
  hasActiveCodecFallback,
  isTransportFreeze,
  markCodecFallback,
  normalizeNativeRefreshHz,
  shouldFallbackCodec,
  snapDisplayHz,
  videoRequest,
} from './video-settings.ts';
import { computeCasBackingSize, computeCasViewport, sharpenStrength } from './cas-renderer.ts';
import type { ViewPrefs } from '../store.ts';

test('picture watcher asks for a missing first frame and backs off', () => {
  const w = new PictureWatch(); w.reset(0);
  assert.equal(w.update(1000, 0, false, false, true), false);
  assert.equal(w.update(2000, 0, false, false, true), true);
  assert.equal(w.update(3000, 0, false, false, true), false);
  assert.equal(w.update(4000, 0, false, false, true), true);
  assert.equal(w.update(5000, 1, true, true, true), false);
  assert.equal(w.state, 'moving');
});

test('an unchanged desktop gets one liveness probe until it changes', () => {
  const w = new PictureWatch(); w.reset(0); w.update(1000, 60, true, true, true);
  for (let t = 2; t <= 12; t++) { assert.equal(w.update(t * 1000, 0, false, false, true), false); }
  assert.equal(w.state, 'quiet'); assert.equal(w.update(13000, 0, false, false, true), true);
  w.update(14000, 1, true, true, true);
  assert.equal(w.update(35000, 0, false, false, true), false);
  w.activity(35900); assert.equal(w.update(36000, 0, false, false, true), true);
  assert.equal(w.update(39000, 0, false, false, false), false);
});

test('text preset requests source pixels, carries true aspectW/aspectH, and respects lower FPS', () => {
  const prefs = { quality: 'text', fps: 120, maxKbps: 3000, cursor: 'local' } as ViewPrefs;
  assert.deepEqual(videoRequest(prefs, 144, 800, 450, 2, false, true), {
    w: 0,
    h: 0,
    aspectW: 1600,
    aspectH: 900,
    fps: 30,
    detail: true,
    maxKbps: 3000,
    cursor: 'embed',
  });
  assert.equal(videoRequest({ ...prefs, fps: 15 }, 144, 800, 450, 2, false, false).fps, 15);
});

test('desktop videoRequest supports up to DPR=3 and caps above 3', () => {
  const auto = { quality: 'auto', fps: 0, maxKbps: 0, cursor: 'local' } as ViewPrefs;
  const r3 = videoRequest(auto, 120, 1280, 720, 3, false, false);
  assert.equal(r3.w, 3840);
  assert.equal(r3.h, 2160);
  assert.equal(r3.aspectW, 3840);
  assert.equal(r3.aspectH, 2160);
  assert.equal(r3.fps, 120);
  const r4 = videoRequest(auto, 120, 1000, 500, 4, false, false);
  assert.equal(r4.w, 3000);
  assert.equal(r4.h, 1500);
});

test('touch auto keeps non-square aspectW/aspectH, unlocks iPad Pro clarity, and protects cellular', () => {
  const auto = { quality: 'auto', fps: 120, maxKbps: 0, cursor: 'local' } as ViewPrefs;

  // Flagship 3x phone on Wi-Fi: crisp 2560 ceiling + true non-square 1290x2796 aspect
  const phoneWifi = videoRequest(auto, 120, 430, 932, 3, true, false, false);
  assert.equal(phoneWifi.w, 2560);
  assert.equal(phoneWifi.h, 2560);
  assert.equal(phoneWifi.aspectW, 1290);
  assert.equal(phoneWifi.aspectH, 2796);
  assert.notEqual(phoneWifi.aspectW, phoneWifi.aspectH);

  // Flagship 3x phone on cellular: stays bounded at 2048 to avoid 3K IDR bursts on 4G
  const phoneCell = videoRequest(auto, 60, 430, 932, 3, true, false, true);
  assert.ok(phoneCell.w <= 2048 && phoneCell.h <= 2048, `expected <=2048 on cellular, got ${phoneCell.w}x${phoneCell.h}`);
  assert.equal(phoneCell.aspectW, 1290);
  assert.equal(phoneCell.aspectH, 2796);

  // iPad Pro 12.9" (1366x1024 @ 2x = 2732x2048): tablet ceiling allows full native edge (<=2880)
  const ipad = videoRequest(auto, 120, 1366, 1024, 2, true, false, false);
  assert.ok(ipad.w >= 2732 && ipad.w <= 2880, `expected iPad Pro auto edge in [2732..2880], got ${ipad.w}`);
  assert.equal(ipad.aspectW, 2732);
  assert.equal(ipad.aspectH, 2048);

  // Explicit UHD preset still requests 3840
  const uhd = videoRequest({ ...auto, quality: 'uhd' }, 60, 430, 932, 3, true, false, false);
  assert.equal(uhd.w, 3840);
  assert.equal(uhd.aspectW, 1290);
  assert.equal(uhd.aspectH, 2796);
});

test('canMatchHostResolution restricts desktop browser tabs to fullscreen only', () => {
  assert.equal(canMatchHostResolution(false, false, ''), false);
  assert.equal(canMatchHostResolution(true, false, ''), true);
  assert.equal(canMatchHostResolution(false, false, 'desktop'), false);
  assert.equal(canMatchHostResolution(true, false, 'desktop'), true);
  assert.equal(canMatchHostResolution(false, true, ''), true);
  assert.equal(canMatchHostResolution(false, false, 'ios'), true);
  assert.equal(canMatchHostResolution(false, false, 'android'), true);
});

test('preset.edge clamps proportionally with even alignment and never distorts MacBook Pro 3024x1964 aspect ratio', () => {
  const base = { fps: 120, maxKbps: 0, cursor: 'local' } as ViewPrefs;
  const mbpAr = 3024 / 1964; // 1.5397

  // ultra (edge 2560): 3024x1964 -> 2560x1662 (NOT 4:3 2560x1964!)
  const ultra = videoRequest({ ...base, quality: 'ultra' }, 120, 1512, 982, 2, false, false);
  assert.equal(ultra.w, 2560);
  assert.equal(ultra.h, 1662);
  assert.equal(ultra.w % 2, 0);
  assert.equal(ultra.h % 2, 0);
  assert.ok(Math.abs(ultra.w / ultra.h - mbpAr) < 0.005, `ultra AR drifted: ${ultra.w / ultra.h}`);
  assert.equal(ultra.aspectW, 3024);
  assert.equal(ultra.aspectH, 1964);

  // hd (edge 1920): 3024x1964 -> 1920x1246 (NOT 1:1 1920x1920!)
  const hd = videoRequest({ ...base, quality: 'hd' }, 120, 1512, 982, 2, false, false);
  assert.equal(hd.w, 1920);
  assert.equal(hd.h, 1246);
  assert.equal(hd.w % 2, 0);
  assert.equal(hd.h % 2, 0);
  assert.ok(Math.abs(hd.w / hd.h - mbpAr) < 0.005, `hd AR drifted: ${hd.w / hd.h}`);

  // smooth (edge 1280): 3024x1964 -> 1280x832
  const smooth = videoRequest({ ...base, quality: 'smooth' }, 120, 1512, 982, 2, false, false);
  assert.equal(smooth.w, 1280);
  assert.equal(smooth.h, 832);
  assert.ok(Math.abs(smooth.w / smooth.h - mbpAr) < 0.005);

  // auto / uhd preserve full 3024x1964; original requests native host pixels (0x0) with true aspectW/aspectH
  const auto = videoRequest({ ...base, quality: 'auto' }, 120, 1512, 982, 2, false, false);
  assert.equal(auto.w, 3024);
  assert.equal(auto.h, 1964);
  const uhd = videoRequest({ ...base, quality: 'uhd' }, 120, 1512, 982, 2, false, false);
  assert.equal(uhd.w, 3024);
  assert.equal(uhd.h, 1964);
  const orig = videoRequest({ ...base, quality: 'original' }, 120, 1512, 982, 2, false, false);
  assert.equal(orig.w, 0);
  assert.equal(orig.h, 0);
  assert.equal(orig.aspectW, 3024);
  assert.equal(orig.aspectH, 1964);

  // Portrait desktop: long edge is height, width scales proportionally
  const portrait = videoRequest({ ...base, quality: 'ultra' }, 60, 982, 1512, 2, false, false);
  assert.equal(portrait.w, 1662);
  assert.equal(portrait.h, 2560);
});

test('adaptive jitter buffer stays 0ms on clean LAN/<8ms, 5ms on clean WAN, and adapts up to 35ms on lossy links', () => {
  // Clean LAN -> 0ms
  assert.equal(computeJitterBufferTargetMs({ lan: true, rttMs: 2, rtpJitterSec: 0.001, lossPct: 0, freeze: false, prevMs: 0 }), 0);

  // Clean ultra-near (<8ms RTT) -> 0ms
  assert.equal(computeJitterBufferTargetMs({ lan: false, rttMs: 5, rtpJitterSec: 0.002, lossPct: 0, freeze: false, prevMs: 0 }), 0);

  // Clean low-jitter WAN (e.g. 18ms relay, 0% loss, jitter < 5ms) -> ultra-low 5ms
  const wanLow = computeJitterBufferTargetMs({ lan: false, rttMs: 18, rtpJitterSec: 0.002, lossPct: 0, freeze: false, prevMs: 0 });
  assert.equal(wanLow, 5);

  // Lossy/jittery 4G WAN -> rises smoothly within [5..35]ms
  let cur = wanLow;
  for (let i = 0; i < 4; i++) {
    cur = computeJitterBufferTargetMs({ lan: false, rttMs: 45, rtpJitterSec: 0.014, lossPct: 3.0, freeze: false, prevMs: cur });
    assert.ok(cur >= 5 && cur <= 35, `expected jitter target in [5..35], got ${cur}`);
  }
  assert.ok(cur >= 32, `expected high jitter/loss to approach 35ms ceiling, got ${cur}`);

  // Returning to clean WAN decays smoothly back to 5ms
  for (let i = 0; i < 12; i++) {
    cur = computeJitterBufferTargetMs({ lan: false, rttMs: 18, rtpJitterSec: 0.002, lossPct: 0, freeze: false, prevMs: cur });
  }
  assert.equal(cur, 5);

  // Returning to clean LAN decays smoothly back to 0ms
  for (let i = 0; i < 8; i++) {
    cur = computeJitterBufferTargetMs({ lan: true, rttMs: 2, rtpJitterSec: 0.0008, lossPct: 0, freeze: false, prevMs: cur });
  }
  assert.equal(cur, 0);
});

test('codec-fallback requires >20KB & >20 RTP video packets with 0 decoded frames and videoWidth=0 for >=6s', () => {
  const base = {
    alreadyFired: false,
    hidden: false,
    connectedAt: 1000,
    rtpReceivedAt: 1000,
    now: 1000 + CODEC_FALLBACK_DELAY_MS,
    bytesReceived: 50_000,
    packetsReceived: 45,
    totalFramesDecoded: 0,
    videoWidth: 0,
    activeCodec: 'H265',
    requestedCodecs: ['H265', 'H264'],
  };

  // Genuine H.265 decoder failure: >20KB & >20 packets, 0 decoded, videoWidth=0, >=6s -> fallback
  assert.equal(shouldFallbackCodec(base), true);

  // Host idle / recovering (bytesReceived === 0) -> NEVER fallback
  assert.equal(shouldFallbackCodec({ ...base, bytesReceived: 0, packetsReceived: 0, rtpReceivedAt: 0, now: 20_000 }), false);

  // Below substantial RTP threshold -> NEVER fallback
  assert.equal(shouldFallbackCodec({ ...base, bytesReceived: 18_000, packetsReceived: 50 }), false);
  assert.equal(shouldFallbackCodec({ ...base, bytesReceived: 50_000, packetsReceived: 15 }), false);

  // 1-frame static desktop (totalFramesDecoded === 1, even if res/videoWidth missing) -> NEVER fallback
  assert.equal(shouldFallbackCodec({ ...base, totalFramesDecoded: 1, videoWidth: 0, now: 20_000 }), false);

  // Active <video> frame dimensions -> NEVER fallback
  assert.equal(shouldFallbackCodec({ ...base, totalFramesDecoded: 0, videoWidth: 2560 }), false);

  // Under 6000ms threshold (both connected time and RTP arrival duration) -> NEVER fallback
  assert.equal(shouldFallbackCodec({ ...base, now: 1000 + CODEC_FALLBACK_DELAY_MS - 1 }), false);
  assert.equal(shouldFallbackCodec({ ...base, rtpReceivedAt: 4000, now: 8000 }), false);

  // Hidden tab or already H264 or already fired -> NEVER fallback
  assert.equal(shouldFallbackCodec({ ...base, hidden: true }), false);
  assert.equal(shouldFallbackCodec({ ...base, activeCodec: 'H264' }), false);
  assert.equal(shouldFallbackCodec({ ...base, alreadyFired: true }), false);

  // TTL-bounded h264Hosts map expires cleanly after 10 min and clears on manual reset
  const map = new Map<string, number>();
  markCodecFallback(map, '123456789', 1000);
  assert.equal(hasActiveCodecFallback(map, '123456789', 1000 + CODEC_FALLBACK_TTL_MS - 1), true);
  assert.equal(hasActiveCodecFallback(map, '123456789', 1000 + CODEC_FALLBACK_TTL_MS), false);
  assert.equal(map.has('123456789'), false);
});

test('RttTracker isolates pure ICE RTT from SCTP ping/pong stalls in host delivery reports', () => {
  const tracker = new RttTracker();

  // Only SCTP pong observed (no ICE RTT yet): HUD can display pong, but delivery MUST NOT send pong RTT
  assert.equal(tracker.observePong(42.3, 1000), 42.3);
  assert.equal(tracker.deliveryRtt(1100), undefined);
  assert.equal(tracker.displayRtt(1100), 42.3);

  // Pure ICE RTT arrives (18.4 ms), then a JS/WebGL-stalled pong arrives (130 ms)
  assert.equal(tracker.observeIce(0.0184, 1200), 18.4);
  assert.equal(tracker.observePong(130.5, 1400), 18.4);
  assert.equal(tracker.iceRttMs, 18.4);
  assert.equal(tracker.pongRttMs, 130.5);
  assert.equal(tracker.deliveryRtt(1500), 18);
  assert.equal(tracker.displayRtt(1500), 18.4);

  // Once ICE RTT becomes stale (>= 3000ms), deliveryRtt omits RTT rather than falling back to pong
  assert.equal(tracker.deliveryRtt(4300), undefined);
  assert.equal(tracker.displayRtt(4300), 130.5);
});

test('WebKit/WKWebView HEVC probe recovers from type:webrtc false-negative while preserving H.264 fallback', async () => {
  const iosUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  // Case 1: WebKit throws TypeError on type:'webrtc' but supports HW HEVC on type:'file'
  const iosCodecs = await detectHardwareCodecs({
    receiverMimes: ['video/H265', 'video/H264'],
    userAgent: iosUA,
    decodingInfo: async (cfg) => {
      if (cfg.type === 'webrtc') throw new TypeError('unsupported type webrtc');
      if (cfg.type === 'file' && String(cfg.video?.contentType).includes('hvc1')) {
        return { supported: true, powerEfficient: true };
      }
      return { supported: false, powerEfficient: false };
    },
  });
  assert.deepEqual(iosCodecs, ['H265', 'H264']);

  // Case 2: WebKit returns supported:false on type:'webrtc' for video/H265, true on type:'file'
  const safariCodecs = await detectHardwareCodecs({
    receiverMimes: ['video/H265', 'video/H264'],
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    decodingInfo: async (cfg) => {
      if (cfg.type === 'webrtc') return { supported: false, powerEfficient: false };
      if (cfg.type === 'file' && String(cfg.video?.contentType).includes('hvc1')) {
        return { supported: true, powerEfficient: true };
      }
      return { supported: false, powerEfficient: false };
    },
  });
  assert.deepEqual(safariCodecs, ['H265', 'H264']);

  // Case 3: Old WebKit device without HEVC in RTCRtpReceiver -> H.264 fallback only
  const oldSafari = await detectHardwareCodecs({
    receiverMimes: ['video/H264'],
    userAgent: iosUA,
    decodingInfo: async () => ({ supported: true, powerEfficient: true }),
  });
  assert.deepEqual(oldSafari, ['H264']);

  // Case 4: Chromium respects powerEfficient:false (skips SW AV1, keeps HW H265 + H264)
  const chromeCodecs = await detectHardwareCodecs({
    receiverMimes: ['video/H265', 'video/AV1', 'video/H264'],
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    decodingInfo: async (cfg) => {
      if (cfg.video?.contentType === 'video/H265') return { supported: true, powerEfficient: true };
      if (cfg.video?.contentType === 'video/AV1') return { supported: true, powerEfficient: false };
      return { supported: false, powerEfficient: false };
    },
  });
  assert.deepEqual(chromeCodecs, ['H265', 'H264']);
});

test('CAS sharpenStrength defaults to off and backing/viewport runs 1:1 in source texel space when upscaling', () => {
  assert.equal(sharpenStrength('off'), 0);
  assert.equal(sharpenStrength(undefined), 0);
  assert.equal(sharpenStrength('std'), 0.42);
  assert.equal(sharpenStrength('high'), 0.68);

  // MBP Retina fullscreen (3024x1964) displaying 2560x1440 in fit mode:
  // backing store caps to 2560x1663 so CAS shades exact 1:1 source texels (2560x1440) instead of 6 MP
  const [bw, bh] = computeCasBackingSize(3024, 1964, 2560, 1440, 'fit');
  assert.deepEqual([bw, bh], [2560, 1663]);
  const mbpFit = computeCasViewport(bw, bh, 2560, 1440, 'fit');
  assert.equal(mbpFit.vw, 2560);
  assert.equal(mbpFit.vh, 1440);

  // Downscaling (1280x720 display, 2560x1440 video) stays capped at display physical pixels
  assert.deepEqual(computeCasBackingSize(1280, 720, 2560, 1440, 'fit'), [1280, 720]);

  // Fit: 16:9 video inside 16:10 canvas -> letterboxed vertically
  const fit = computeCasViewport(2560, 1600, 1920, 1080, 'fit');
  assert.deepEqual(fit, { vx: 0, vy: 80, vw: 2560, vh: 1440, uvRect: [0, 0, 1, 1] });

  // Cover: 21:9 video inside 16:9 canvas -> horizontal UV crop
  const cover = computeCasViewport(1920, 1080, 2520, 1080, 'cover');
  assert.equal(cover.vx, 0);
  assert.equal(cover.vy, 0);
  assert.equal(cover.vw, 1920);
  assert.equal(cover.vh, 1080);
  assert.ok(Math.abs(cover.uvRect[2] - 1920 / 2520) < 1e-6);
  assert.ok(Math.abs(cover.uvRect[0] - (1 - 1920 / 2520) / 2) < 1e-6);

  // 1:1 & stretch fill full backing store with unit UVs
  assert.deepEqual(computeCasViewport(1920, 1080, 1920, 1080, '1:1'), {
    vx: 0,
    vy: 0,
    vw: 1920,
    vh: 1080,
    uvRect: [0, 0, 1, 1],
  });
});

test('refresh rate helpers snap ProMotion 120Hz warmup and fractional rates cleanly', () => {
  assert.equal(snapDisplayHz(59.94), 60);
  assert.equal(snapDisplayHz(119.88), 120);
  assert.equal(snapDisplayHz(143.85), 144);
  assert.equal(snapDisplayHz(118.2), 120);
  assert.equal(normalizeNativeRefreshHz(120), 120);
  assert.equal(normalizeNativeRefreshHz(119.88), 120);
  assert.equal(normalizeNativeRefreshHz(360), 240);
  assert.equal(normalizeNativeRefreshHz(undefined), 0);
  assert.equal(normalizeNativeRefreshHz(15), 0);

  // Adaptive ProMotion display starts with two 60Hz (16.67ms) warmup ticks before ramping to 120Hz (8.33ms).
  const promotionWarmup = [16.67, 16.67, 8.33, 8.34, 8.33, 8.32, 8.33, 8.34, 8.33, 8.33];
  assert.equal(computeMeasuredRefreshHz(promotionWarmup), 120);

  // Standard 60Hz display with one jittery tick still resolves cleanly to 60Hz.
  const steady60 = [16.7, 16.6, 16.7, 16.6, 12.0, 16.7, 16.6, 16.7, 16.7, 16.6];
  assert.equal(computeMeasuredRefreshHz(steady60), 60);

  // 144Hz monitor resolves cleanly to 144Hz.
  const steady144 = [16.6, 10.0, 6.94, 6.95, 6.94, 6.94, 6.95, 6.93, 6.94, 6.95];
  assert.equal(computeMeasuredRefreshHz(steady144), 144);
});

test('isTransportFreeze filters benign static-desktop wake freezeCount ticks while catching real stalls', () => {
  // Static desktop quiet -> user starts scrolling at 35 fps with 0% loss and 0 drops -> NOT a transport freeze
  assert.equal(isTransportFreeze({
    sameStream: true,
    prevFreezeCount: 2,
    nextFreezeCount: 3,
    prevDecoded: 0,
    prevHostFps: 0,
    decoded: 35,
    hostFps: 35,
    lossPct: 0,
    queueDrops: 0,
  }), false);

  // Real >1s network stall during 60 fps motion (prevHostFps=60, prevDecoded=0) -> IS a transport freeze
  assert.equal(isTransportFreeze({
    sameStream: true,
    prevFreezeCount: 2,
    nextFreezeCount: 3,
    prevDecoded: 0,
    prevHostFps: 60,
    decoded: 1,
    hostFps: 60,
    lossPct: 0,
    queueDrops: 0,
  }), true);

  // Mid-motion stutter (prevDecoded=60) -> IS a transport freeze
  assert.equal(isTransportFreeze({
    sameStream: true,
    prevFreezeCount: 0,
    nextFreezeCount: 1,
    prevDecoded: 60,
    prevHostFps: 60,
    decoded: 45,
    hostFps: 60,
    lossPct: 0,
    queueDrops: 0,
  }), true);

  // Packet loss or partial frame delivery during wake -> IS a transport freeze
  assert.equal(isTransportFreeze({
    sameStream: true,
    prevFreezeCount: 0,
    nextFreezeCount: 1,
    prevDecoded: 0,
    prevHostFps: 0,
    decoded: 15,
    hostFps: 40,
    lossPct: 0,
    queueDrops: 0,
  }), true);

  // No freezeCount increment -> false
  assert.equal(isTransportFreeze({
    sameStream: true,
    prevFreezeCount: 3,
    nextFreezeCount: 3,
    prevDecoded: 60,
    prevHostFps: 60,
    decoded: 60,
    hostFps: 60,
    lossPct: 2.0,
    queueDrops: 1,
  }), false);
});

test('motion clarity preserves the requested viewport across presets and supports explicit opt-out', () => {
  const auto = { quality: 'auto', fps: 0, maxKbps: 0, cursor: 'local' } as ViewPrefs;
  const req = (p: ViewPrefs) => videoRequest(p, 240, 1990, 1242, 1, false, false);
  assert.deepEqual([req(auto).w, req(auto).h, req(auto).fps, req(auto).motion], [1990, 1242, 240, true]);
  assert.equal(req({ ...auto, motionClarity: false }).motion, undefined);
  assert.equal(req({ ...auto, quality: 'original' }).motion, true);
  assert.equal(req({ ...auto, quality: 'text' }).motion, undefined);
});

test('stale ICE and SCTP samples expire instead of pinning a historic spike', () => {
  const r = new RttTracker();
  r.observeIce(1.566, 0);
  r.observePong(250, 500);
  assert.equal(r.displayRtt(4000), undefined);
  assert.equal(r.deliveryRtt(4000), undefined);
});
