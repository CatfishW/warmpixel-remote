// Home header scene: a low-res canvas (one cell = 2–3 CSS px, integer device px)
// with a warm dithered sky, a rising pixel sun, drifting rect clouds, twinkles,
// and two devices trading packets along a stepped route. 12 fps on setTimeout
// (no rAF), paused when offscreen / tab hidden, static under reduced motion.
// It only lives on the Home screen, so nothing runs during a remote session.
import { useEffect, useRef } from 'preact/hooks';
import { CURSOR_MINI, LAPTOP, MONITOR, PHONE, SpriteDef, drawSprite, spritePalette } from './sprites.ts';
import { bayer } from './dither.ts';
import { reduced } from './motion.ts';
import { platformName } from '../../net/session.ts';

const FPS = 12;

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SUN_INSET = [4, 2, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 2, 4];

export function HeroScene() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current!;
    const box = cv.parentElement!;
    const ctx = cv.getContext('2d', { alpha: false })!;
    const mobile = /ios|android/.test(platformName());
    const local: SpriteDef = mobile ? PHONE : LAPTOP;
    const lw = local.map[0].length, lh = local.map.length;
    const mw = MONITOR.map[0].length, mh = MONITOR.map.length;

    let W = 0, H = 0, horizon = 0, f = 0, dark = false;
    let lx = 0, ly = 0, rx = 0, ry = 0, sunX = 0, sunY = 0, topY = 0;
    let pal: Record<string, string> = {};
    let sp: Record<string, string> = {};
    let bg: HTMLCanvasElement | null = null;
    let route: [number, number][] = [];
    let stars: { x: number; y: number; p: number; ph: number }[] = [];
    let clouds: { x: number; y: number; w: number; v: number }[] = [];
    let packets: { i: number; c: number; back: boolean }[] = [];
    let flash = 0;
    const trail: [number, number][] = [];

    const readPal = () => {
      const cs = getComputedStyle(document.documentElement);
      const v = (n: string) => cs.getPropertyValue('--' + n).trim();
      dark = document.documentElement.dataset.theme === 'dark';
      pal = {
        s1: v('sky-1'), s2: v('sky-2'), s3: v('sky-3'), s4: v('sky-4'), sun: v('sun'), sun2: v('sun-2'), glow: v('sun-glow'),
        g1: v('ground'), g2: v('ground-2'), star: v('star'), route: v('route'), cloud: v('cloud'), cloud2: v('cloud-2'),
        p0: v('sage-2'), p1: v('butter'), p2: v('clay'), ack: v('ink-3'),
      };
      sp = spritePalette();
    };

    const buildBg = () => {
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const g = c.getContext('2d')!;
      const sky = [pal.s1, pal.s2, pal.s3, pal.s4];
      // ordered-dither gradient down to the horizon
      for (let y = 0; y < horizon; y++) {
        const t = (y / Math.max(1, horizon - 1)) * (sky.length - 1);
        const i = Math.min(sky.length - 2, Math.floor(t));
        const fr = t - i;
        for (let x = 0; x < W; x++) {
          g.fillStyle = fr * 16 > bayer(x, y) + 0.5 ? sky[i + 1] : sky[i];
          g.fillRect(x, y, 1, 1);
        }
      }
      // dithered halo behind the sun: octagonal falloff (pixel-stepped, never a box)
      const cx = sunX + 7, cy = sunY + 7;
      for (let y = Math.max(0, cy - 18); y < horizon; y++)
        for (let x = Math.max(0, cx - 30); x < Math.min(W, cx + 30); x++) {
          const ax = Math.abs(x - cx) * 0.6, ay = Math.abs(y - cy);
          const d = Math.max(ax, ay, (ax + ay) * 0.74);
          const k = 10 * (1 - (d - 7) / 11);
          if (d > 7 && k > bayer(x, y) + 0.5) {
            g.fillStyle = pal.glow;
            g.fillRect(x, y, 1, 1);
          }
        }
      // ground: horizon line, dithered fade, device shadows
      g.fillStyle = pal.g1;
      g.fillRect(0, horizon, W, H - horizon);
      g.fillStyle = pal.g2;
      g.fillRect(0, horizon, W, 1);
      for (let y = horizon + 1; y < H; y++)
        for (let x = 0; x < W; x++) if (bayer(x, y) < Math.max(0, 5 - (y - horizon))) g.fillRect(x, y, 1, 1);
      g.fillRect(lx + 1, ly + lh, lw - 1, 1);
      g.fillRect(rx + 4, ry + mh, mw - 6, 1);
      bg = c;
    };

    const layout = () => {
      const r = box.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dpr = window.devicePixelRatio || 1;
      const wide = r.width >= 720 && window.innerWidth > 840;
      const dev = Math.max(1, Math.round((wide ? 3 : 2) * dpr)); // device px per cell — always an integer
      const css = dev / dpr;
      W = Math.ceil(r.width / css);
      H = Math.ceil(r.height / css);
      cv.width = W;
      cv.height = H;
      cv.style.width = W * css + 'px';
      cv.style.height = H * css + 'px';
      horizon = H - 9;
      ly = horizon + 2 - lh;
      ry = horizon + 2 - mh;
      if (wide) {
        lx = Math.round(W * 0.56);
        rx = W - mw - 12;
      } else {
        lx = 7;
        rx = W - mw - 7;
      }
      sunX = Math.round((lx + lw + rx) / 2) - 7;
      sunY = horizon - 11;
      // stepped route: up out of the local device, across, down into the remote
      const top = (topY = ry - 7);
      const sx = mobile ? lx + (lw >> 1) : lx + lw - 6;
      const ex = rx + 5;
      route = [];
      for (let y = ly - 1; y >= top; y--) route.push([sx, y]);
      for (let x = sx + 1; x <= ex; x++) route.push([x, top]);
      for (let y = top + 1; y <= ry - 1; y++) route.push([ex, y]);
      // keep twinkles out of the brand / tool rows so text stays clean
      const keepOut = Array.from(box.querySelectorAll('.brand, .hero-tools')).map((el) => {
        const b = el.getBoundingClientRect();
        return [(b.left - r.left) / css - 3, (b.top - r.top) / css - 3, (b.right - r.left) / css + 3, (b.bottom - r.top) / css + 3];
      });
      const R = rng(7 + W);
      const n = dark ? 18 : 7;
      stars = [];
      for (let t = 0; t < n * 6 && stars.length < n; t++) {
        const x = Math.floor(R() * W), y = 1 + Math.floor(R() * (top - 3));
        if (keepOut.some(([a, b, c, d]) => x >= a && x <= c && y >= b && y <= d)) continue;
        stars.push({ x, y, p: 40 + Math.floor(R() * 60), ph: Math.floor(R() * 100) });
      }
      clouds = [
        { x: Math.floor(W * 0.18), y: 4, w: 16, v: 9 },
        { x: Math.floor(W * 0.62), y: 9, w: 12, v: 13 },
        { x: Math.floor(W * 0.9), y: 3, w: 10, v: 17 },
      ];
      buildBg();
      if (!packets.length) packets = [{ i: Math.floor(route.length * 0.3), c: 0, back: false }, { i: Math.floor(route.length * 0.75), c: 1, back: false }];
    };

    const cloud = (x: number, y: number, w: number) => {
      ctx.fillStyle = pal.cloud;
      ctx.fillRect(x + 3, y, w - 7, 1);
      ctx.fillRect(x + 1, y + 1, w - 2, 1);
      ctx.fillRect(x, y + 2, w, 1);
      ctx.fillStyle = pal.cloud2;
      ctx.fillRect(x + 1, y + 3, w - 2, 1);
    };

    const sun = () => {
      const bob = [0, 0, 1, 1][Math.floor(f / (FPS * 3)) % 4];
      const phase = Math.floor(f / 8) % 3;
      for (let y = 0; y < 14; y++) {
        const yy = sunY + y + bob;
        if (yy >= horizon) break;
        if (y >= 7 && (y + phase) % 3 === 0) continue; // retro sun stripes
        const ins = SUN_INSET[y];
        ctx.fillStyle = y < 6 ? pal.sun : pal.sun2;
        ctx.fillRect(sunX + ins, yy, 14 - ins * 2, 1);
      }
    };

    const screen = (def: SpriteDef, ox: number, oy: number, cx: number, cy: number, lit: boolean) => {
      const [sx, sy, sw, sh] = def.screen!;
      const x0 = ox + sx, y0 = oy + sy;
      if (lit) {
        ctx.fillStyle = sp.l;
        ctx.fillRect(x0, y0, sw, sh);
      }
      // a tiny window with a title bar
      ctx.fillStyle = sp.w;
      ctx.fillRect(x0 + 2, y0 + 1, sw - 5, 1);
      ctx.fillStyle = lit ? sp.s : sp.l;
      ctx.fillRect(x0 + 2, y0 + 2, sw - 5, sh - 4);
      drawSprite(ctx, CURSOR_MINI, x0 + Math.round(cx * (sw - 4)), y0 + Math.round(cy * (sh - 5)), sp);
    };

    const draw = () => {
      if (!bg) return;
      ctx.drawImage(bg, 0, 0);
      sun();
      for (const c of clouds) {
        const span = W + c.w + 8;
        const x = (((c.x + Math.floor(f / c.v)) % span) + span) % span - c.w - 4;
        cloud(x, c.y, c.w);
      }
      for (const s of stars) {
        const t = (f + s.ph) % s.p;
        if (dark ? t >= s.p - 2 : t < s.p - 6 || t >= s.p - 2) continue;
        ctx.fillStyle = pal.star;
        if (t >= s.p - 6 && t < s.p - 3) {
          ctx.fillRect(s.x - 1, s.y, 3, 1);
          ctx.fillRect(s.x, s.y - 1, 1, 3);
        } else ctx.fillRect(s.x, s.y, 1, 1);
      }
      // marching dotted route
      ctx.fillStyle = pal.route;
      const off = Math.floor(f / 2);
      for (let i = 0; i < route.length; i++) if ((i + off) % 3 === 0) ctx.fillRect(route[i][0], route[i][1], 1, 1);
      drawSprite(ctx, local, lx, ly, sp);
      drawSprite(ctx, MONITOR, rx, ry, sp);
      // the local cursor wanders; the remote one mirrors it a beat later
      const a = f / 10;
      const cur: [number, number] = [0.5 + 0.42 * Math.sin(a), 0.5 + 0.4 * Math.sin(a * 1.7 + 1)];
      trail.push(cur);
      if (trail.length > 3) trail.shift();
      screen(local, lx, ly, cur[0], cur[1], false);
      screen(MONITOR, rx, ry, trail[0][0], trail[0][1], flash > 0);
      if (flash > 0) flash--;
      // packets
      const cols = [pal.p0, pal.p1, pal.p2];
      for (const p of packets) {
        const pt = route[Math.max(0, Math.min(route.length - 1, Math.floor(p.i)))];
        if (!pt) continue;
        const hop = pt[1] === topY && Math.floor(p.i / 3) % 2 ? 1 : 0; // packets hop along the top run
        if (p.back) {
          ctx.fillStyle = pal.ack;
          ctx.fillRect(pt[0], pt[1] - hop + 2, 2, 2);
        } else {
          ctx.fillStyle = sp.k;
          ctx.fillRect(pt[0] - 1, pt[1] - 1 - hop, 3, 3);
          ctx.fillStyle = cols[p.c % 3];
          ctx.fillRect(pt[0] - 1, pt[1] - 1 - hop, 2, 2);
        }
      }
    };

    const step = () => {
      for (const p of packets) p.i += p.back ? -2 : 3;
      let arrived = false;
      packets = packets.filter((p) => {
        if (!p.back && p.i >= route.length) arrived = true;
        return p.back ? p.i > 0 : p.i < route.length;
      });
      if (arrived) flash = 1; // remote screen blinks as each packet lands
      if (f % 14 === 0) packets.push({ i: 0, c: f / 14, back: false });
      if (f % 46 === 23) packets.push({ i: route.length - 1, c: 0, back: true });
    };

    let timer = 0;
    let visible = true;
    const running = () => visible && !document.hidden && !reduced();
    const tick = () => {
      timer = 0;
      f++;
      step();
      draw();
      schedule();
    };
    const schedule = () => {
      if (!timer && running()) timer = window.setTimeout(tick, 1000 / FPS);
    };

    readPal();
    layout();
    draw();
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      schedule();
    });
    io.observe(cv);
    const ro = new ResizeObserver(() => {
      layout();
      draw();
    });
    ro.observe(box);
    const onTheme = () => {
      readPal();
      layout();
      draw();
    };
    window.addEventListener('wpr-theme', onTheme);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      io.disconnect();
      ro.disconnect();
      window.removeEventListener('wpr-theme', onTheme);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, []);

  return <canvas ref={ref} class="hero-canvas" aria-hidden="true" />;
}
