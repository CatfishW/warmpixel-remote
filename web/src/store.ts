import { api, isLocal } from './local.ts';
import { loadAccount, pullVault, pushVault } from './net/account.ts';
// Local persistence: recent/favourite devices, pairings ("remember this device"),
// viewer preferences. Pairing secrets never leave this browser except inside the PAKE.

export interface Device {
  id: string;
  name: string;
  os?: string;
  version?: string; // host version last seen in an authenticated session
  note?: string;
  fav?: boolean;
  last: number;
  pairing?: { id: string; secret: string };
  savedPassword?: string; // only when the user ticks "remember password"
}

export interface ViewPrefs {
  brightness: number; // local video presentation, 50–120 percent
  quality: 'auto' | 'text' | 'smooth' | 'hd' | 'ultra' | 'uhd' | 'original';
  fps: number;
  motionClarity?: boolean; // preserve the viewport and budget bits per frame during fast motion
  maxKbps: number; // 0 = auto
  codec: 'auto' | 'H264' | 'H265' | 'AV1';
  cursor: 'local' | 'embed';
  scale: 'fit' | 'cover' | 'stretch' | '1:1';
  sharpen?: 'off' | 'std' | 'high'; // client GPU FidelityFX CAS sharpening (defaults to 'off')
  prefsVer?: number; // internal schema version for one-time preference migrations
  matchRes?: boolean; // auto-match host resolution in fullscreen / mobile (UU-Remote style)
  audio: boolean;
  clipboard: boolean;
  stats: boolean;
  macToWin: boolean; // swap Cmd/Ctrl when a Mac controls Windows/Linux
  touchMode: 'trackpad' | 'direct' | 'game'; // phone pointer mode: 触控板 / 直接点击 / 游戏视角
  layout: string; // active touch-key layout id
  touchKeys: boolean; // show the custom touch-key layout over the picture
  touchHaptics: boolean; // vibrate on touch-key press (where supported)
  touchSpeed: number; // trackpad cursor speed multiplier
  touchLook: number; // 游戏视角 pointer-mode sensitivity multiplier
  touchStyle?: 'uu' | 'pixel'; // overlay visual language: 现代圆键 (UU) / 像素方键
  touchRail?: boolean; // show the UU-style right-edge quick rail on touch sessions
  name: string; // how we introduce ourselves to hosts
  forceRelay: boolean; // always go through the nearest relay (bad P2P paths, strict firewalls)
  dockHidden: boolean; // phones: the session toolbar is folded away (a pull-tab brings it back)
}

const KEY_DEV = 'wpr.devices';
const KEY_PREFS = 'wpr.prefs';

const cleanDeviceId = (id: string) => String(id || '').replace(/\D/g, '');

function mergeDeviceEntry(prev: Device, next: Device): Device {
  const newer = (next.last || 0) >= (prev.last || 0) ? next : prev;
  const older = newer === next ? prev : next;
  return {
    ...older,
    ...newer,
    id: cleanDeviceId(newer.id || older.id),
    name: newer.name || older.name || '',
    os: newer.os || older.os,
    version: newer.version || older.version,
    pairing: newer.pairing || older.pairing,
    savedPassword: newer.savedPassword || older.savedPassword,
    note: newer.note !== undefined ? newer.note : older.note,
    fav: newer.fav !== undefined ? newer.fav : older.fav,
    last: Math.max(newer.last || 0, older.last || 0),
  };
}

export function loadDevices(): Device[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY_DEV) || '[]');
    if (!Array.isArray(raw)) return [];
    const byId = new Map<string, Device>();
    for (const d of raw) {
      const id = cleanDeviceId(d?.id);
      if (!id) continue;
      const entry = { ...d, id };
      const prev = byId.get(id);
      byId.set(id, prev ? mergeDeviceEntry(prev, entry) : entry);
    }
    return [...byId.values()].sort((a, b) => (b.last || 0) - (a.last || 0));
  } catch {
    return [];
  }
}

let pushTimer = 0;
let acctTimer = 0;
export function saveDevices(list: Device[]) {
  saveDevicesLocal(list);
  window.dispatchEvent(new CustomEvent('wpr-devices', { detail: list }));
  // Signed in: push the change to the account (end-to-end encrypted), debounced.
  if (loadAccount()) {
    clearTimeout(acctTimer);
    acctTimer = window.setTimeout(() => syncAccount().catch(() => {}), 800);
  }
}

function saveDevicesLocal(list: Device[]) {
  localStorage.setItem(KEY_DEV, JSON.stringify(list.slice(0, 200)));
  // Local host app (desktop or Android host): also persist in the host's data folder.
  if (isLocal()) {
    clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => api('devices', list.slice(0, 200)).catch(() => {}), 300);
  }
}

/** Local host app: merge the agent's saved devices with this view's copy, newest wins. */
export async function syncDevices(): Promise<Device[]> {
  if (!isLocal()) return loadDevices();
  let remote: Device[] = [];
  try {
    remote = await api<Device[]>('devices');
  } catch {
    return loadDevices();
  }
  const del = loadDeleted();
  const merged = mergeDevices(Array.isArray(remote) ? remote : [], loadDevices(), del);
  saveDevicesLocal(merged);
  window.dispatchEvent(new CustomEvent('wpr-devices', { detail: merged }));
  return merged;
}

export function upsertDevice(d: Partial<Device> & { id: string }): Device[] {
  const id = cleanDeviceId(d.id);
  if (!id) return loadDevices();
  const list = loadDevices();
  const i = list.findIndex((x) => x.id === id);
  const existing = i >= 0 ? list[i] : undefined;
  const incoming: Device = {
    last: Date.now(),
    ...(existing || {}),
    ...d,
    id,
    name: d.name || existing?.name || '',
    os: d.os || existing?.os,
    version: d.version || existing?.version,
    pairing: d.pairing || existing?.pairing,
    savedPassword: d.savedPassword || existing?.savedPassword,
  };
  if (i >= 0) list.splice(i, 1);
  list.unshift(incoming);
  // Resurrect if this device had a delete tombstone before reconnecting.
  const del = loadDeleted();
  if (del[id] && del[id] <= (incoming.last || Date.now())) {
    delete del[id];
    saveDeleted(del);
  }
  saveDevices(list);
  return list;
}

export function removeDevice(id: string): Device[] {
  const clean = cleanDeviceId(id);
  const list = loadDevices().filter((d) => d.id !== clean);
  const del = loadDeleted();
  del[clean] = Date.now(); // tombstone, so other signed-in devices drop it too
  saveDeleted(del);
  saveDevices(list);
  return list;
}

// ---- account sync (end-to-end encrypted vault; see net/account.ts)

const KEY_DEL = 'wpr.deleted';
function loadDeleted(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY_DEL) || '{}');
  } catch {
    return {};
  }
}
function saveDeleted(d: Record<string, number>) {
  localStorage.setItem(KEY_DEL, JSON.stringify(d));
}

function mergeDevices(a: Device[], b: Device[], deleted: Record<string, number>): Device[] {
  const byId = new Map<string, Device>();
  for (const raw of [...a, ...b]) {
    const id = cleanDeviceId(raw?.id);
    if (!id) continue;
    const d = { ...raw, id };
    const prev = byId.get(id);
    byId.set(id, prev ? mergeDeviceEntry(prev, d) : d);
  }
  return [...byId.values()]
    .filter((d) => !(deleted[d.id] && deleted[d.id] >= (d.last || 0)))
    .sort((x, y) => (y.last || 0) - (x.last || 0));
}

function vaultSignature(devices: Device[], deleted: Record<string, number>): string {
  const delKeys = Object.keys(deleted).sort();
  const normDel: Record<string, number> = {};
  for (const k of delKeys) normDel[k] = deleted[k];
  return JSON.stringify({ devices, deleted: normDel });
}

let syncing: Promise<void> | null = null;
/** Pull the account vault, merge with this device's list, and push only when changed. */
export function syncAccount(): Promise<void> {
  if (syncing) return syncing;
  syncing = (async () => {
    const acct = loadAccount();
    if (!acct) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { ver, data } = await pullVault(acct);
      const remoteDevices = Array.isArray(data?.devices) ? data!.devices : [];
      const remoteDeleted = data?.deleted || {};
      const del: Record<string, number> = { ...remoteDeleted };
      for (const [id, t] of Object.entries(loadDeleted())) {
        const clean = cleanDeviceId(id);
        if (clean) del[clean] = Math.max(del[clean] || 0, t);
      }
      const localBefore = loadDevices();
      const merged = mergeDevices(remoteDevices, localBefore, del);
      const normalizedRemote = mergeDevices(remoteDevices, [], remoteDeleted);
      const localChanged = JSON.stringify(localBefore) !== JSON.stringify(merged);
      saveDevicesLocal(merged);
      saveDeleted(del);
      if (localChanged || attempt === 0) {
        window.dispatchEvent(new CustomEvent('wpr-devices', { detail: merged }));
      }
      // Skip writing when the remote vault already matches the merged state.
      if (data && vaultSignature(merged, del) === vaultSignature(normalizedRemote, remoteDeleted)) {
        return;
      }
      try {
        await pushVault(acct, ver, { v: 1, devices: merged, deleted: del });
        return;
      } catch (e: any) {
        if (e.status !== 409) throw e; // someone else synced in between: merge again
      }
    }
  })().finally(() => (syncing = null));
  return syncing;
}

const defaultName = () => {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Linux PC';
};

const PREFS_VER = 2;

export function loadPrefs(): ViewPrefs {
  const isTouch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const d: ViewPrefs = {
    quality: 'auto', motionClarity: true, brightness: 100, fps: 0, maxKbps: 0, codec: 'auto', cursor: 'local', scale: 'fit', sharpen: 'off', prefsVer: PREFS_VER, matchRes: true, audio: true, clipboard: true,
    stats: false, macToWin: true, touchMode: 'trackpad', layout: 'office', name: defaultName(),
    touchKeys: true, touchHaptics: true, touchSpeed: 1, touchLook: 1, touchStyle: 'uu', touchRail: true, forceRelay: false, dockHidden: isTouch,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY_PREFS) || '{}');
    const p: ViewPrefs = { ...d, ...saved, stats: false };
    // The old fill preference distorted ultrawide desktops on laptop screens.
    if (!['fit', 'cover', 'stretch', '1:1'].includes(p.scale)) p.scale = 'fit';
    // Migrate pre-v2 saved prefs where sharpen defaulted to 'std' so users get zero-copy
    // direct video out of the box unless they explicitly re-enable GPU sharpening.
    if ((saved.prefsVer ?? 0) < PREFS_VER && saved.sharpen === 'std') {
      p.sharpen = 'off';
    }
    if (!['off', 'std', 'high'].includes(p.sharpen as string)) p.sharpen = 'off';
    p.prefsVer = PREFS_VER;
    return p;
  } catch {
    return d;
  }
}

export function savePrefs(p: ViewPrefs) {
  localStorage.setItem(KEY_PREFS, JSON.stringify({ ...p, prefsVer: PREFS_VER }));
}

export const fmtId = (id: string) => id.replace(/\D/g, '').replace(/(\d{3})(?=\d)/g, '$1 ').trim();

/** Quality presets → (max long edge in px, max kbps). */
export const QUALITY: Record<ViewPrefs['quality'], { label: string; edge: number; kbps: number }> = {
  text: { label: '文字优先', edge: 0, kbps: 0 },
  auto: { label: '自动 · 跟随窗口', edge: 0, kbps: 0 },
  smooth: { label: '流畅 720P', edge: 1280, kbps: 8000 },
  hd: { label: '高清 1080P', edge: 1920, kbps: 24000 },
  ultra: { label: '超清 2K', edge: 2560, kbps: 45000 },
  uhd: { label: '蓝光 4K', edge: 3840, kbps: 90000 },
  original: { label: '原画 · 原生分辨率', edge: 99999, kbps: 150000 },
};
