// Pixel sprites shared by the DOM (crisp SVG) and the hero canvas.
// Palette keys → CSS tokens (see --sp-* in styles/tokens.css):
//   k line · w body · g body shade · s screen · S deep screen · l screen light
//   y butter · r clay · d dark screen · . transparent
import { h } from 'preact';
import { runs } from './dither.ts';

export interface SpriteDef {
  map: string[];
  /** screen rect in cells: x, y, w, h */
  screen?: [number, number, number, number];
}

const rep = (row: string, n: number) => Array(n).fill(row);

export const LAPTOP: SpriteDef = {
  map: [
    '..kkkkkkkkkkkkkkkkkkkk..',
    '..kwwwwwwwwwwwwwwwwwwk..',
    ...rep('..kw' + 's'.repeat(16) + 'wk..', 9),
    '..kwwwwwwwwwwwwwwwwwwk..',
    'kkkkkkkkkkkkkkkkkkkkkkkk',
    'kggggggggggkkggggggggggk',
    '.kkkkkkkkkkkkkkkkkkkkkk.',
  ],
  screen: [4, 2, 16, 9],
};

export const MONITOR: SpriteDef = {
  map: [
    '.kkkkkkkkkkkkkkkkkkkkkk.',
    'kwwwwwwwwwwwwwwwwwwwwwwk',
    ...rep('kw' + 's'.repeat(20) + 'wk', 12),
    'kwwwwwwwwwwwyywwwwwwwwwk',
    '.kkkkkkkkkkkkkkkkkkkkkk.',
    '..........kggk..........',
    '..........kggk..........',
    '......kkkkkkkkkkkk......',
  ],
  screen: [2, 2, 20, 12],
};

export const PHONE: SpriteDef = {
  map: [
    '.kkkkkkkkkk.',
    'kwwwwwwwwwwk',
    'kwwwwggwwwwk',
    ...rep('kw' + 's'.repeat(8) + 'wk', 13),
    'kwwwwwwwwwwk',
    'kwwwwkkwwwwk',
    'kwwwwwwwwwwk',
    '.kkkkkkkkkk.',
  ],
  screen: [2, 3, 8, 13],
};

export const ARROW_DOWN: SpriteDef = {
  map: [
    '..kkkkk..',
    '..kyyyk..',
    '..kyyyk..',
    '..kyyyk..',
    'kkkyyykkk',
    '.kyyyyyk.',
    '..kyyyk..',
    '...kyk...',
    '....k....',
  ],
};

export const CURSOR_MINI: SpriteDef = {
  map: ['k...', 'kk..', 'kwk.', 'kwwk', 'kkk.'],
};

const KEYS = 'kwgsSlyrd';

/** Crisp SVG of a sprite; one <path> per palette colour, sized by CSS (`--px` = CSS px per cell). */
export function Sprite({ def, class: cls, px }: { def: SpriteDef; class?: string; px?: number }) {
  const m = def.map;
  const w = m[0].length,
    ht = m.length;
  const paths = KEYS.split('').map((c) => {
    const d = runs(w, ht, (x, y) => m[y][x] === c);
    return d ? h('path', { class: 'c-' + c, d }) : null;
  });
  return h(
    'svg',
    {
      class: `sprite ${cls || ''}`,
      viewBox: `0 0 ${w} ${ht}`,
      'aria-hidden': 'true',
      style: { '--sw': w, '--sh': ht, ...(px ? { '--px': px + 'px' } : {}) },
    },
    paths,
  );
}

/** Draw a sprite on a 2D canvas at integer cell coords with a resolved palette. */
export function drawSprite(ctx: CanvasRenderingContext2D, def: SpriteDef, ox: number, oy: number, pal: Record<string, string>) {
  const m = def.map;
  for (let y = 0; y < m.length; y++) {
    const row = m[y];
    let x = 0;
    while (x < row.length) {
      const c = row[x];
      const col = pal[c];
      if (!col) {
        x++;
        continue;
      }
      let n = 1;
      while (x + n < row.length && row[x + n] === c) n++;
      ctx.fillStyle = col;
      ctx.fillRect(ox + x, oy + y, n, 1);
      x += n;
    }
  }
}

/** Resolve the sprite palette from the live CSS tokens. */
export function spritePalette(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return { k: v('--sp-k'), w: v('--sp-w'), g: v('--sp-g'), s: v('--sp-s'), S: v('--sp-S'), l: v('--sp-l'), y: v('--butter'), r: v('--clay'), d: v('--sp-d') };
}
