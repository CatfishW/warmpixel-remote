// Pixel cursors (arrow, hand, I-beam) generated once as crisp SVG data URIs and
// exposed as CSS variables --cur / --cur-hand / --cur-text. Applied to the home UI
// and to session panels — never over the remote picture, where the host's own
// cursor is drawn.
import { runs, svgUrl } from './dither.ts';

const ARROW = [
  'k.........',
  'kk........',
  'kwk.......',
  'kwwk......',
  'kwwwk.....',
  'kwwwwk....',
  'kwwwwwk...',
  'kwwwwwwk..',
  'kwwwwwwwk.',
  'kwwwwwwwwk',
  'kwwwwwkkkk',
  'kwwkwwk...',
  'kwk.kwwk..',
  'kk..kwwk..',
  'k....kwwk.',
  '.....kwwk.',
  '......kk..',
];

const HAND = [
  '....kk......',
  '...kwwk.....',
  '...kwwk.....',
  '...kwwk.....',
  '...kwwkkk...',
  '...kwwkwwkk.',
  '.kkkwwkwwkwk',
  'kwwkwwwwwwwk',
  'kwwwwwwwwwwk',
  '.kwwwwwwwwwk',
  '..kwwwwwwwwk',
  '..kwwwwwwwk.',
  '...kwwwwwwk.',
  '...kssssssk.',
  '...kkkkkkkk.',
];

const BEAM = [
  'www.www',
  'wkkwkkw',
  '.wwkww.',
  ...Array(11).fill('..wkw..'),
  '.wwkww.',
  'wkkwkkw',
  'www.www',
];

const COL: Record<string, string> = { k: '#2a2520', w: '#fffaf0', s: '#7e9e76' };

function cursor(map: string[], scale: number, hx: number, hy: number, fallback: string) {
  const w = map[0].length,
    ht = map.length;
  const body = Object.keys(COL)
    .map((c) => {
      const d = runs(w, ht, (x, y) => map[y][x] === c);
      return d ? `<path fill='${COL[c]}' d='${d}'/>` : '';
    })
    .join('');
  // intrinsic size in CSS px; the viewBox keeps one map cell = `scale` px
  const url = svgUrl(w, ht, body, w * scale, ht * scale);
  return `${url} ${hx} ${hy}, ${fallback}`;
}

if (typeof document !== 'undefined' && matchMedia('(pointer: fine)').matches) {
  const s = document.documentElement.style;
  s.setProperty('--cur', cursor(ARROW, 2, 1, 1, 'default'));
  s.setProperty('--cur-hand', cursor(HAND, 2, 9, 1, 'pointer'));
  s.setProperty('--cur-text', cursor(BEAM, 2, 7, 17, 'text'));
}
