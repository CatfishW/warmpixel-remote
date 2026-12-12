// Persistence for custom layouts, per-host defaults and touch UI state, plus the
// 键位分享码 share-code format:
//   "WPK1-" + base64url( deflate( compact JSON ) )       (zlib "deflate" format)
//   "WPK1-" + base64url( compact JSON )                  (when CompressionStream is missing)
// The decoder tells the two apart by the first byte (0x78 = zlib header, '{' = JSON).
import type { TouchIconId } from './icons.tsx';
import { PRESETS } from './presets.ts';
import { ACTION_ORDER, clamp, KIND_ORDER, uid, type ActionId, type El, type FolderItem, type Kind, type Layout, type Shape, type Step } from './types.ts';

const K_LAYOUTS = 'wpr.touch.layouts';
const K_HOSTS = 'wpr.touch.hosts';
const K_UI = 'wpr.touch.ui';

function read<T>(k: string, d: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
}
function write(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {}
}

export function loadLayouts(): Layout[] {
  const l = read<Layout[]>(K_LAYOUTS, []);
  return Array.isArray(l) ? l.filter((x) => x && x.id && Array.isArray(x.els)).map((x) => ({ ...x, preset: false })) : [];
}
export function saveLayouts(list: Layout[]) {
  write(K_LAYOUTS, list.filter((l) => !l.preset).slice(0, 100));
}
export function allLayouts(custom: Layout[]): Layout[] {
  return [...PRESETS, ...custom];
}
export function findLayout(custom: Layout[], id: string): Layout | undefined {
  return PRESETS.find((l) => l.id === id) || custom.find((l) => l.id === id);
}

export function hostLayout(hostId: string): string | undefined {
  return read<Record<string, string>>(K_HOSTS, {})[hostId];
}
export function setHostLayout(hostId: string, id: string) {
  if (!hostId) return;
  const m = read<Record<string, string>>(K_HOSTS, {});
  m[hostId] = id;
  const keys = Object.keys(m);
  if (keys.length > 200) delete m[keys[0]];
  write(K_HOSTS, m);
}

export interface TouchUI {
  /** floating control position (portrait / landscape), 0..1 of the free space */
  ball: { x: number; y: number };
  ballL: { x: number; y: number };
  kpage: number;
  railCollapsed?: boolean;
}
export function loadUI(): TouchUI {
  const d: TouchUI = { ball: { x: 0, y: 0.3 }, ballL: { x: 0, y: 0.3 }, kpage: 0, railCollapsed: false };
  const u = read<Partial<TouchUI>>(K_UI, {});
  return { ...d, ...u, ball: { ...d.ball, ...(u.ball || {}) }, ballL: { ...d.ballL, ...(u.ballL || {}) } };
}
export function saveUI(u: TouchUI) {
  write(K_UI, u);
}

/** Deep copy with fresh ids (for "edit a preset" and imports). */
export function cloneLayout(l: Layout, name?: string): Layout {
  return {
    id: 'u' + uid(),
    name: name ?? l.name,
    op: l.op,
    cat: l.cat,
    els: l.els.map((e) => ({
      ...e,
      id: uid(),
      codes: e.codes && [...e.codes],
      dirs: e.dirs && [...e.dirs],
      steps: e.steps?.map((s) => ({ ...s })),
      items: e.items?.map((it) => ({
        ...it,
        id: uid(),
        codes: it.codes && [...it.codes],
        steps: it.steps?.map((s) => ({ ...s })),
      })),
    })),
    t: Date.now(),
  };
}

// ------------------------------------------------------------------ share code
const ab = (c: string) => (/^Key[A-Z]$/.test(c) ? c[3] : /^Digit\d$/.test(c) ? c[5] : c);
const unab = (c: string) => (/^[A-Z]$/.test(c) ? 'Key' + c : /^\d$/.test(c) ? 'Digit' + c : c);
const r2 = (v: number) => Math.round(v * 100) / 100;

function packStep(s: Step): string {
  if (s.a === 'wait') return 'w' + s.ms;
  if (s.a === 'text') return 'x' + s.s;
  return s.a[0] + ab(s.c);
}
function unpackStep(s: string): Step | null {
  if (typeof s !== 'string' || !s) return null;
  const t = s[0],
    v = s.slice(1);
  if (t === 'w') return { a: 'wait', ms: clamp(+v || 0, 0, 10000) };
  if (t === 'x') return { a: 'text', s: v.slice(0, 500) };
  const a = ({ t: 'tap', d: 'down', u: 'up' } as const)[t as 't' | 'd' | 'u'];
  return a && v ? { a, c: unab(v) } : null;
}

function packFolderItem(it: FolderItem) {
  const o: Record<string, unknown> = {};
  if (it.label) o.l = it.label;
  if (it.codes?.length) o.c = it.codes.map(ab).join(' ');
  if (it.steps?.length) o.s = it.steps.map(packStep);
  if (it.act) o.ac = it.act;
  if (it.icon) o.ic = it.icon;
  return o;
}

function unpackFolderItem(o: any): FolderItem | null {
  if (!o || typeof o !== 'object') return null;
  const it: FolderItem = { id: uid() };
  if (typeof o.l === 'string') it.label = o.l.slice(0, 16);
  if (typeof o.c === 'string' && o.c) it.codes = o.c.split(' ').filter(Boolean).slice(0, 8).map(unab);
  if (Array.isArray(o.s)) it.steps = o.s.slice(0, 100).map(unpackStep).filter(Boolean) as Step[];
  if (typeof o.ac === 'string' && ACTION_ORDER.includes(o.ac as ActionId)) it.act = o.ac as ActionId;
  if (typeof o.ic === 'string') it.icon = o.ic.slice(0, 24) as TouchIconId;
  return it;
}

export function packLayout(l: Layout) {
  return {
    v: 1,
    n: l.name,
    o: r2(l.op),
    e: l.els.map((e) => {
      const o: Record<string, unknown> = { k: e.k, x: Math.round(e.x * 1000), y: Math.round(e.y * 1000), w: Math.round(e.w), h: Math.round(e.h) };
      if (e.label) o.l = e.label;
      if (e.op != null && e.op !== 1) o.p = r2(e.op);
      if (e.shape) o.sh = e.shape;
      if (e.icon) o.ic = e.icon;
      if (e.codes?.length) o.c = e.codes.map(ab).join(' ');
      if (e.rate) o.r = e.rate;
      if (e.steps?.length) o.s = e.steps.map(packStep);
      if (e.act) o.ac = e.act;
      if (e.fstyle) o.fs = e.fstyle === 'list' ? 'l' : 'w';
      if (e.items?.length) o.it = e.items.map(packFolderItem);
      if (e.mode) o.m = e.mode;
      if (e.dirs?.length) o.d = e.dirs.map(ab).join(' ');
      if (e.edge) o.g = ab(e.edge);
      if (e.sens != null && e.sens !== 1) o.v = r2(e.sens);
      if (e.fire) o.f = ab(e.fire);
      if (e.drag) o.dr = 1;
      if (e.horiz) o.hz = 1;
      if (e.to) o.t = e.to;
      return o;
    }),
  };
}

export function unpackLayout(j: any): Layout {
  if (!j || typeof j !== 'object' || !Array.isArray(j.e)) throw new Error('不是有效的键位数据');
  const codes = (s: unknown) => (typeof s === 'string' && s ? s.split(' ').filter(Boolean).slice(0, 8).map(unab) : undefined);
  const num = (v: unknown, d: number, a: number, b: number) => (typeof v === 'number' && isFinite(v) ? clamp(v, a, b) : d);
  const els: El[] = [];
  for (const o of j.e.slice(0, 100)) {
    if (!o || !KIND_ORDER.includes(o.k)) continue;
    const e: El = {
      id: uid(),
      k: o.k as Kind,
      x: num(o.x, 500, 0, 1000) / 1000,
      y: num(o.y, 500, 0, 1000) / 1000,
      w: num(o.w, 56, 24, 2000),
      h: num(o.h, 56, 24, 2000),
    };
    if (typeof o.l === 'string') e.label = o.l.slice(0, 24);
    if (o.p != null) e.op = num(o.p, 1, 0, 1);
    if (['circle', 'round', 'rect'].includes(o.sh)) e.shape = o.sh as Shape;
    if (typeof o.ic === 'string') e.icon = o.ic.slice(0, 24) as TouchIconId;
    if (o.c) e.codes = codes(o.c);
    if (o.r != null) e.rate = num(o.r, 10, 1, 30);
    if (Array.isArray(o.s)) e.steps = o.s.slice(0, 200).map(unpackStep).filter(Boolean) as Step[];
    if (typeof o.ac === 'string' && ACTION_ORDER.includes(o.ac as ActionId)) e.act = o.ac as ActionId;
    if (o.fs === 'l' || o.fs === 'list') e.fstyle = 'list';
    else if (o.fs === 'w' || o.fs === 'wheel') e.fstyle = 'wheel';
    if (Array.isArray(o.it)) e.items = o.it.slice(0, 10).map(unpackFolderItem).filter(Boolean) as FolderItem[];
    if (['wasd', 'arrows', 'mouse', 'custom'].includes(o.m)) e.mode = o.m;
    if (o.d) e.dirs = codes(o.d);
    if (typeof o.g === 'string') e.edge = unab(o.g);
    if (o.v != null) e.sens = num(o.v, 1, 0.05, 10);
    if (typeof o.f === 'string') e.fire = unab(o.f);
    if (o.dr) e.drag = true;
    if (o.hz) e.horiz = true;
    if (typeof o.t === 'string') e.to = o.t.slice(0, 40);
    els.push(e);
  }
  return { id: 'u' + uid(), name: (typeof j.n === 'string' && j.n.slice(0, 24)) || '导入的键位', op: num(j.o, 0.85, 0.05, 1), els, t: Date.now() };
}

const b64u = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (s: string) => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '==='.slice((t.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

async function pipe(b: Uint8Array, ts: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> {
  const stream = new Blob([b as BlobPart]).stream().pipeThrough(ts as any);
  return new Uint8Array(await new Response(stream as ReadableStream).arrayBuffer());
}

export async function encodeShare(l: Layout): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(packLayout(l)));
  let body: Uint8Array = json;
  if (typeof CompressionStream === 'function') {
    try {
      const z = await pipe(json, new CompressionStream('deflate') as any);
      if (z.length < json.length) body = z;
    } catch {}
  }
  return 'WPK1-' + b64u(body);
}

export async function decodeShare(code: string): Promise<Layout> {
  const m = /WPK1-([A-Za-z0-9_-]+)/i.exec(code.replace(/\s+/g, ''));
  if (!m) throw new Error('分享码应以 WPK1- 开头');
  let bytes: Uint8Array;
  try {
    bytes = unb64u(m[1]);
  } catch {
    throw new Error('分享码已损坏');
  }
  if (bytes[0] === 0x78) {
    if (typeof DecompressionStream !== 'function') throw new Error('此浏览器无法解压分享码，请升级浏览器');
    try {
      bytes = await pipe(bytes, new DecompressionStream('deflate') as any);
    } catch {
      throw new Error('分享码已损坏');
    }
  }
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('分享码已损坏');
  }
  return unpackLayout(j);
}
