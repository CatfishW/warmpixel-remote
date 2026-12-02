// Tiny pixel-map glyphs for the touch layer (drawn with rects, crisp edges).
import { h } from 'preact';

const PAL: Record<string, string> = { k: '#1f1c18', w: '#f3ead8', s: '#7e9e76', y: '#f1c75b' };
const cache = new Map<string, any[]>();

function rects(key: string, rows: string[]) {
  const hit = cache.get(key);
  if (hit) return hit;
  const out: any[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const c = row[x];
      if (!PAL[c] && c !== 'c') {
        x++;
        continue;
      }
      let w = 1;
      while (x + w < row.length && row[x + w] === c) w++;
      out.push(h('rect', { x, y, width: w, height: 1, fill: c === 'c' ? 'currentColor' : PAL[c] }));
      x += w;
    }
  });
  cache.set(key, out);
  return out;
}

const ARROW = ['...c...', '..ccc..', '.ccccc.', 'ccccccc', '..ccc..', '..ccc..', '..ccc..'];
/** Pixel arrow pointing up; rotate with `dir` (0 up, 1 left, 2 down, 3 right). */
export function PixArrow({ dir = 0, size = 14 }: { dir?: number; size?: number }) {
  return h('svg', { class: 'tl-arrow', width: size, height: size, viewBox: '0 0 7 7', style: `transform:rotate(${[0, -90, 180, 90][dir]}deg)`, 'aria-hidden': 'true' }, rects('arrow', ARROW));
}

const CURSOR = [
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
  '.....kkk..',
];
/** The local cursor indicator (trackpad mode). Hotspot is the top-left pixel. */
export function PixCursor() {
  return h('svg', { width: 15, height: 24, viewBox: '0 0 10 16', 'aria-hidden': 'true', style: 'display:block' }, rects('cursor', CURSOR));
}

const MOVE = ['...c...', '..ccc..', '...c...', 'cc.c.cc', '...c...', '..ccc..', '...c...'];
const BALL = ['cccc..cccc', 'c........c', 'c.ss..ss.c', '..ss..ss..', '..........', '..........', '..ss..ss..', 'c.ss..ss.c', 'c........c', 'cccc..cccc'];
export function PixGlyph({ name, size = 20 }: { name: 'move' | 'ball'; size?: number }) {
  const rows = name === 'move' ? MOVE : BALL;
  return h('svg', { width: size, height: size, viewBox: `0 0 ${rows[0].length} ${rows.length}`, 'aria-hidden': 'true', style: 'display:block;shape-rendering:crispEdges' }, rects(name, rows));
}
