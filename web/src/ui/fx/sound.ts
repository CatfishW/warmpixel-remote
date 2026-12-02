// Optional 8-bit UI blips, synthesized with WebAudio (no assets).
// Off by default; toggled in Settings and stored as localStorage 'wpr.sound' = '1'.
type Kind = 'ok' | 'err' | 'toast' | 'tick' | 'pop';
const KEY = 'wpr.sound';
let ctx: AudioContext | null = null;

export function soundOn(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}
export function setSound(on: boolean) {
  try {
    on ? localStorage.setItem(KEY, '1') : localStorage.removeItem(KEY);
  } catch {}
  if (on) sfx('pop');
}

// [frequency Hz, duration s] notes, played back-to-back on a square wave.
const SEQ: Record<Kind, [number, number][]> = {
  ok: [[523, 0.055], [659, 0.055], [784, 0.055], [1047, 0.14]],
  err: [[392, 0.07], [330, 0.07], [247, 0.18]],
  toast: [[988, 0.035], [1319, 0.05]],
  tick: [[1568, 0.02]],
  pop: [[659, 0.03], [988, 0.05]],
};

export function sfx(kind: Kind) {
  if (!soundOn()) return;
  try {
    ctx ||= new AudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    let t = ctx.currentTime + 0.01;
    for (const [f, d] of SEQ[kind]) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'square';
      o.frequency.setValueAtTime(f, t);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.05, t + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + d + 0.01);
      t += d;
    }
  } catch {}
}
