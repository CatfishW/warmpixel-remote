import * as Wire from '../input/proto.ts';
// Touch Lab — dev harness for the touch layer. Mounts <TouchLayer> over a fake
// remote desktop (a canvas streamed into a <video>, so zoom transforms behave
// exactly like a real session) with a MOCK session that decodes every input
// message, draws the resulting cursor / keys on the fake desktop and logs it.
//   npx vite --port 5199  →  http://localhost:5199/touch-lab.html
//   ?reset   clear touch layouts / prefs first      ?nolog   hide the log overlay
// window.__lab exposes { events, clear(), held, buttons, cur, rel, wheel, text } for scripted checks,
// window.__touch dispatches synthetic touch pointers, window.__labMount(false) unmounts the layer.
import { render } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import '../styles/pixel.css';
import { HID } from '../input/keys.ts';
import { loadPrefs, savePrefs, type ViewPrefs } from '../store.ts';
import { Toasts, toast } from '../ui/common.tsx';
import { Icon } from '../ui/icons.tsx';
import type { VideoGeom } from '../ui/SessionView.tsx';
import { TouchLayer } from './TouchLayer.tsx';

const q = new URLSearchParams(location.search);
if (q.has('reset')) {
  for (const k of Object.keys(localStorage)) if (k.startsWith('wpr.')) localStorage.removeItem(k);
}
// ?timer: drive requestAnimationFrame from a 16 ms timer (background tabs pause rAF)
if (q.has('timer')) {
  window.requestAnimationFrame = (cb) => window.setTimeout(() => cb(performance.now()), 16);
  window.cancelAnimationFrame = (id) => clearTimeout(id);
}

/** Synthetic touch pointers for scripted checks: __touch.down(id, x, y) … */
const touchTargets = new Map<number, Element>();
const firePtr = (type: string, id: number, x: number, y: number, el: Element) =>
  el.dispatchEvent(
    new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true, isPrimary: id === 1, buttons: type === 'pointerup' ? 0 : 1 }),
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
(window as any).__touch = {
  sleep,
  down(id: number, x: number, y: number) {
    const el = document.elementFromPoint(x, y)!;
    touchTargets.set(id, el);
    firePtr('pointerdown', id, x, y, el);
    return el;
  },
  move: (id: number, x: number, y: number) => firePtr('pointermove', id, x, y, touchTargets.get(id)!),
  up(id: number, x: number, y: number) {
    firePtr('pointerup', id, x, y, touchTargets.get(id)!);
    touchTargets.delete(id);
  },
  cancel(id: number, x: number, y: number) {
    firePtr('pointercancel', id, x, y, touchTargets.get(id)!);
    touchTargets.delete(id);
  },
  async drag(id: number, x0: number, y0: number, x1: number, y1: number, steps = 10, ms = 16) {
    this.down(id, x0, y0);
    for (let i = 1; i <= steps; i++) {
      await sleep(ms);
      this.move(id, x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
    }
  },
  async tap(id: number, x: number, y: number, ms = 40) {
    this.down(id, x, y);
    await sleep(ms);
    this.up(id, x, y);
  },
  /** decoded events since the last __lab.clear(), without timestamps */
  ev: () => mock.events.map(({ t, ch, ...r }) => JSON.stringify(r)),
};

const HIDNAME: Record<number, string> = {};
for (const [k, v] of Object.entries(HID)) HIDNAME[v] ??= k;
const BTN = ['L', 'R', 'M', 'Back', 'Fwd'];

export interface LabEvent {
  t: number;
  ch: 'motion' | 'input' | 'ctl';
  type: string;
  [k: string]: any;
}

class MockSession extends EventTarget {
  hostId = '520131400';
  hello = { host: { name: 'Lab PC', os: q.get('os') || 'windows' } };
  events: LabEvent[] = [];
  lines: { s: string; n: number }[] = [];
  held = new Set<string>();
  buttons = new Set<string>();
  cur = [0.5, 0.5];
  rel = [0, 0];
  look = [0, 0];
  wheel = [0, 0];
  text = '';
  ver = 0;
  private push(ev: Omit<LabEvent, 't'>, line: string, coalesce = false) {
    this.events.push({ t: Math.round(performance.now()), ...ev } as LabEvent);
    if (this.events.length > 4000) this.events.splice(0, 1000);
    const last = this.lines[this.lines.length - 1];
    const key = line.split(' ')[0];
    if (coalesce && last && last.s.split(' ')[0] === key) {
      last.s = line;
      last.n++;
    } else this.lines.push({ s: line, n: 1 });
    if (this.lines.length > 60) this.lines.shift();
    this.ver++;
  }
  motion(kind: Wire.MotionKind, x: number, y: number) {
    const encode = kind === Wire.MotionKind.Absolute ? Wire.absMove : kind === Wire.MotionKind.Relative ? Wire.relMove : Wire.wheel;
    this.decode(encode(x, y), 'motion');
  }
  input(b: Uint8Array | null) {
    if (b) this.decode(b, 'input');
  }
  ctl(m: any) {
    this.push({ ch: 'ctl', type: 'ctl', m }, 'ctl ' + JSON.stringify(m));
  }
  note(s: string) {
    this.push({ ch: 'ctl', type: 'note', s }, s);
  }
  clear() {
    this.events.length = 0;
    this.lines.length = 0;
    this.rel = [0, 0];
    this.wheel = [0, 0];
    this.ver++;
  }
  private decode(b: Uint8Array, ch: 'motion' | 'input') {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const f3 = (n: number) => n.toFixed(3);
    switch (b[0]) {
      case 0x01: {
        const x = v.getUint16(1, true) / 65535,
          y = v.getUint16(3, true) / 65535;
        this.cur = [x, y];
        return this.push({ ch, type: 'abs', x, y }, `abs ${f3(x)} ${f3(y)}`, true);
      }
      case 0x02: {
        const dx = v.getInt16(1, true),
          dy = v.getInt16(3, true);
        this.rel[0] += dx;
        this.rel[1] += dy;
        this.look = [this.look[0] + dx, this.look[1] + dy];
        return this.push({ ch, type: 'rel', dx, dy }, `rel Σ ${this.rel[0]},${this.rel[1]}`, true);
      }
      case 0x03: {
        const dx = v.getInt16(1, true),
          dy = v.getInt16(3, true);
        this.wheel[0] += dx;
        this.wheel[1] += dy;
        return this.push({ ch, type: 'wheel', dx, dy }, `wheel Σ ${this.wheel[0]},${this.wheel[1]}`, true);
      }
      case 0x10: {
        const btn = b[1],
          down = !!b[2],
          hasPos = !!b[3];
        const pos = hasPos ? [v.getUint16(4, true) / 65535, v.getUint16(6, true) / 65535] : null;
        if (pos) this.cur = pos;
        down ? this.buttons.add(BTN[btn]) : this.buttons.delete(BTN[btn]);
        return this.push({ ch, type: 'button', btn, down, pos }, `btn ${BTN[btn]} ${down ? '↓' : '↑'}${pos ? ` @${f3(pos[0])},${f3(pos[1])}` : ''}`);
      }
      case 0x11: {
        const hid = v.getUint16(1, true),
          down = !!b[3];
        const code = HIDNAME[hid] || '0x' + hid.toString(16);
        down ? this.held.add(code) : this.held.delete(code);
        return this.push({ ch, type: 'key', code, down }, `key ${code} ${down ? '↓' : '↑'}`);
      }
      case 0x12: {
        const s = new TextDecoder().decode(b.subarray(1));
        this.text = (this.text + s).slice(-80);
        return this.push({ ch, type: 'text', s }, `text 「${s}」`);
      }
      case 0x13:
        this.held.clear();
        this.buttons.clear();
        return this.push({ ch, type: 'releaseAll' }, 'releaseAll');
      case 0x14: {
        const n = b[1];
        const codes = Array.from({ length: n }, (_, i) => HIDNAME[v.getUint16(2 + i * 2, true)]);
        return this.push({ ch, type: 'combo', codes }, `combo ${codes.join('+')}`);
      }
    }
    this.push({ ch, type: 'unknown', b: [...b] }, 'unknown ' + b[0]);
  }
}

const mock = new MockSession();
(window as any).__lab = mock;

// ---- the fake remote desktop (1600×900), streamed into the <video>
function drawDesk(c: HTMLCanvasElement) {
  const g = c.getContext('2d')!;
  const W = c.width,
    H = c.height;
  g.imageSmoothingEnabled = false;
  g.fillStyle = '#5d7a6a';
  g.fillRect(0, 0, W, H);
  g.fillStyle = 'rgba(255,255,255,.06)';
  for (let x = 0; x < W; x += 100) g.fillRect(x, 0, 2, H);
  for (let y = 0; y < H; y += 100) g.fillRect(0, y, W, 2);
  // a window
  const win = (x: number, y: number, w: number, h: number, title: string) => {
    g.fillStyle = '#000';
    g.fillRect(x - 4, y - 4, w + 8, h + 8);
    g.fillStyle = '#fffaf0';
    g.fillRect(x, y, w, h);
    g.fillStyle = '#62825c';
    g.fillRect(x, y, w, 40);
    g.fillStyle = '#fffaf0';
    g.font = '24px monospace';
    g.fillText(title, x + 12, y + 28);
  };
  win(120, 120, 760, 460, 'notepad.txt');
  g.fillStyle = '#2a2520';
  g.font = '28px monospace';
  g.fillText((mock.text || '在这里输入…').slice(-40), 140, 210);
  g.font = '22px monospace';
  g.fillText('held: ' + [...mock.held].join(' '), 140, 270);
  g.fillText('buttons: ' + [...mock.buttons].join(' '), 140, 310);
  g.fillText(`wheel Σ ${mock.wheel.join(',')}   rel Σ ${mock.rel.join(',')}`, 140, 350);
  g.fillText(`cursor ${mock.cur.map((v) => v.toFixed(3)).join(', ')}`, 140, 390);
  win(960, 160, 520, 420, 'game view');
  // "camera" crosshair driven by relative motion
  const cx = 1220 + (((mock.look[0] % 400) + 600) % 400) - 200,
    cy = 380 + Math.max(-150, Math.min(150, mock.look[1] / 2));
  g.fillStyle = '#c8553d';
  g.fillRect(cx - 20, cy - 3, 40, 6);
  g.fillRect(cx - 3, cy - 20, 6, 40);
  // taskbar
  g.fillStyle = '#1f1c18';
  g.fillRect(0, H - 56, W, 56);
  g.fillStyle = '#f1c75b';
  g.fillRect(16, H - 44, 32, 32);
  // remote cursor (where the host thinks it is)
  const x = mock.cur[0] * W,
    y = mock.cur[1] * H;
  g.fillStyle = '#000';
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x, y + 34);
  g.lineTo(x + 10, y + 25);
  g.lineTo(x + 24, y + 25);
  g.closePath();
  g.fill();
  g.fillStyle = mock.buttons.size ? '#f1c75b' : '#fff';
  g.fillRect(x + 2, y + 6, 4, 18);
}

function Lab() {
  const video = useRef<HTMLVideoElement>(null);
  const geom = useRef<VideoGeom>({ x: 0, y: 0, w: 1, h: 1 });
  const [prefs, setPrefsState] = useState<ViewPrefs>(loadPrefs);
  const [, force] = useState(0);
  const [mounted, setMounted] = useState(true);
  (window as any).__labMount = setMounted; // __labMount(false) unmounts the touch layer (checks the unmount release)
  const measure = useCallback(() => {
    // same maths as SessionView (scale "fit")
    const v = video.current;
    if (!v) return;
    const r = v.getBoundingClientRect();
    const vw = v.videoWidth || 16,
      vh = v.videoHeight || 9;
    const k = Math.min(r.width / vw, r.height / vh);
    geom.current = { x: r.left + (r.width - vw * k) / 2, y: r.top + (r.height - vh * k) / 2, w: vw * k, h: vh * k };
  }, []);
  useEffect(() => {
    const c = document.createElement('canvas');
    c.width = 1600;
    c.height = 900;
    drawDesk(c);
    const v = video.current!;
    v.srcObject = (c as any).captureStream(30);
    v.muted = true;
    v.play().catch(() => {});
    let raf = 0,
      ver = -1;
    const loop = () => {
      if (ver !== mock.ver) {
        ver = mock.ver;
        force((x) => x + 1);
      }
      drawDesk(c);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    // keep drawing at a low rate even when rAF is throttled (hidden pane)
    const iv = setInterval(() => drawDesk(c), 250);
    v.addEventListener('resize', measure);
    addEventListener('resize', measure);
    measure();
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(iv);
      v.removeEventListener('resize', measure);
      removeEventListener('resize', measure);
    };
  }, []);
  const setPrefs = (p: Partial<ViewPrefs>) => {
    setPrefsState((o) => {
      const n = { ...o, ...p };
      savePrefs(n);
      return n;
    });
    mock.note('prefs ' + JSON.stringify(p));
  };
  return (
    <div class="session" style={{ position: 'fixed', inset: 0, background: '#000', touchAction: 'none' }}>
      <video ref={video} playsInline autoPlay muted style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }} />
      {mounted && (
        <TouchLayer
          s={mock as any}
          geom={geom}
          prefs={prefs}
          setPrefs={setPrefs}
          openPanel={(p) => {
            mock.note('openPanel ' + p);
            toast('（Lab）打开面板：' + p);
          }}
          video={video}
          remeasure={measure}
        />
      )}
      {/* stand-in for the session dock (z 41) when unfolded */}
      {!prefs.dockHidden && !q.has('nodock') && (
        <div class="ui-layer" style={{ position: 'fixed', left: '50%', top: 10, transform: 'translateX(-50%)', zIndex: 41 }}>
          <div class="dock">
            {['monitor', 'keyboard', 'chat', 'shield', 'chart', 'full', 'exit'].map((i) => (
              <button key={i} onClick={() => mock.note('dock ' + i)}>
                <Icon name={i} />
              </button>
            ))}
          </div>
        </div>
      )}
      {!q.has('nolog') && (
        <div
          class="lab-log"
          style={{
            position: 'fixed',
            right: 6,
            bottom: 6,
            zIndex: 20,
            pointerEvents: 'none',
            font: '12px/1.3 var(--font)',
            color: '#f3ead8',
            background: 'rgba(0,0,0,.55)',
            padding: '4px 6px',
            maxWidth: '46vw',
            whiteSpace: 'pre',
          }}
        >
          {mock.lines
            .slice(-9)
            .map((l) => l.s + (l.n > 1 ? ` ×${l.n}` : ''))
            .join('\n') || 'lab: 等待输入…'}
        </div>
      )}
      <Toasts />
    </div>
  );
}

render(<Lab />, document.getElementById('app')!);
