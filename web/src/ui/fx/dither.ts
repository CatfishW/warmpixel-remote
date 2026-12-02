// Ordered (4×4 Bayer) dither masks for screen transitions.
// Generates, once at import, a tiny stylesheet with:
//   @keyframes wpr-dither   — 17-level uniform dissolve (use forwards / reverse)
//   @keyframes wpr-wipe-out — a dithered front that sweeps left→right and
//                             erases the element (used to reveal the session)
// Masks are SVG data URIs drawn with crisp rects, so they stay pixel-sharp at
// any devicePixelRatio. Only ever apply them to full-screen layers: a mask clips
// box-shadows, which is where our pixel frames live.

const B4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
export const bayer = (x: number, y: number) => B4[(y & 3) * 4 + (x & 3)];

/** Rect-run SVG path for a w×h grid where on(x,y) is filled. */
export function runs(w: number, h: number, on: (x: number, y: number) => boolean) {
  let d = '';
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!on(x, y)) {
        x++;
        continue;
      }
      let n = 1;
      while (x + n < w && on(x + n, y)) n++;
      d += `M${x} ${y}h${n}v1h-${n}z`;
      x += n;
    }
  }
  return d;
}

/** SVG data-URI `url(...)`; dw/dh set the intrinsic size (defaults to one px per cell). */
export const svgUrl = (w: number, h: number, body: string, dw = w, dh = h) =>
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${dw}' height='${dh}' viewBox='0 0 ${w} ${h}' shape-rendering='crispEdges'>${body}</svg>`)}")`;

const level = (k: number) => svgUrl(4, 4, `<path d='${runs(4, 4, (x, y) => bayer(x, y) < k)}'/>`);

const RAMP = 32; // columns in the wipe front
const ramp = () => svgUrl(RAMP, 4, `<path d='${runs(RAMP, 4, (x, y) => bayer(x, y) + 0.5 < (16 * (x + 0.5)) / RAMP)}'/>`);

function install() {
  if (typeof document === 'undefined' || document.getElementById('wpr-dither')) return;
  const frames: string[] = [];
  for (let k = 0; k <= 16; k++) {
    const m = level(k);
    frames.push(`${((k / 16) * 100).toFixed(2)}%{-webkit-mask-image:${m};mask-image:${m}}`);
  }
  const cell = 'var(--dither-cell, 6px)';
  const rw = `calc(${RAMP} * ${cell})`;
  const css = `
@keyframes wpr-dither{${frames.join('')}}
.dither-in,.dither-out{-webkit-mask-size:calc(4 * ${cell}) calc(4 * ${cell});mask-size:calc(4 * ${cell}) calc(4 * ${cell});-webkit-mask-repeat:repeat;mask-repeat:repeat}
.dither-in{animation:wpr-dither var(--dither-dur, 220ms) linear var(--dither-delay, 0ms) backwards}
.dither-out{animation:wpr-dither var(--dither-dur, 220ms) linear var(--dither-delay, 0ms) reverse forwards}
.wipe-out{
  -webkit-mask-image:${ramp()},linear-gradient(#000 0 0);mask-image:${ramp()},linear-gradient(#000 0 0);
  -webkit-mask-repeat:repeat-y,no-repeat;mask-repeat:repeat-y,no-repeat;
  -webkit-mask-size:${rw} calc(4 * ${cell}),100vw 100%;mask-size:${rw} calc(4 * ${cell}),100vw 100%;
  animation:wpr-wipe-out var(--wipe-dur, 520ms) steps(14, end) forwards}
@keyframes wpr-wipe-out{
  from{-webkit-mask-position:calc(-1 * ${rw}) 0,0 0;mask-position:calc(-1 * ${rw}) 0,0 0}
  to{-webkit-mask-position:100vw 0,calc(100vw + ${rw}) 0;mask-position:100vw 0,calc(100vw + ${rw}) 0}}
@media (prefers-reduced-motion: reduce){.dither-in,.dither-out,.wipe-out{animation-duration:1ms}}`;
  const st = document.createElement('style');
  st.id = 'wpr-dither';
  st.textContent = css;
  document.head.appendChild(st);
}
install();
