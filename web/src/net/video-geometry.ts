import type { ViewPrefs } from '../store.ts';

/** Full source-image bounds in viewport coordinates, including cropped edges. */
export function pictureRect(r: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>, width: number, height: number, mode: ViewPrefs['scale']) {
  if (mode === 'stretch' || !width || !height) return { x: r.left, y: r.top, w: r.width, h: r.height };
  const scale = mode === 'cover' ? Math.max(r.width / width, r.height / height) : Math.min(r.width / width, r.height / height);
  const w = width * scale, h = height * scale;
  return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
}
