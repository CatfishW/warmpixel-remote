import { QUALITY, type ViewPrefs } from '../store.ts';

/** Shared by the initial offer and later viewport/preference changes. */
export function videoRequest(p: ViewPrefs, hz: number, width: number, height: number, deviceScale: number, touch: boolean, view: boolean) {
  const preset = QUALITY[p.quality] || QUALITY.auto;
  const dpr = Math.min(deviceScale || 1, 2);
  let w = Math.round(width * dpr), h = Math.round(height * dpr);
  if (touch) {
    const overscan = Math.round(Math.max(w, h) * 1.35);
    w = h = preset.edge === 0 ? Math.min(2048, overscan) : Math.max(w, h, preset.edge);
  }
  if (preset.edge > 0) { w = Math.min(w, preset.edge); h = Math.min(h, preset.edge); }
  if (p.quality === 'original' || p.quality === 'text') w = h = 0;
  const fps = Math.max(1, Math.min(p.fps || hz || 60, p.quality === 'text' ? 30 : 240));
  return { w, h, fps, detail: p.quality === 'text', maxKbps: p.maxKbps || preset.kbps, cursor: view ? 'embed' : p.cursor };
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
