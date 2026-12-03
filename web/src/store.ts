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
  maxKbps: number; // 0 = auto
  codec: 'auto' | 'H264' | 'H265' | 'AV1';
  cursor: 'local' | 'embed';
  scale: 'fit' | 'cover' | 'stretch' | '1:1';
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
  name: string; // how we introduce ourselves to hosts
  forceRelay: boolean; // always go through the nearest relay (bad P2P paths, strict firewalls)
  dockHidden: boolean; // phones: the session toolbar is folded away (a pull-tab brings it back)
}

const KEY_DEV = 'wpr.devices';
const KEY_PREFS = 'wpr.prefs';

export function loadDevices(): Device[] {
  try {
    return JSON.parse(localStorage.getItem(KEY_DEV) || '[]');
  } catch {
    return [];
  }
}

let pushTimer = 0;
let acctTimer = 0;
export function saveDevices(list: Device[]) {
  saveDevicesLocal(list);
  // Signed in: push the change to the account (end-to-end encrypted), debounced.
  if (loadAccount()) {
    clearTimeout(acctTimer);
    acctTimer = window.setTimeout(() => syncAccount().catch(() => {}), 800);
  }
}

function saveDevicesLocal(list: Device[]) {
  localStorage.setItem(KEY_DEV, JSON.stringify(list.slice(0, 200)));
  // Desktop app: also persist in the agent's data folder (survives restarts / port changes).
  if (isLocal()) {
    clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => api('devices', list.slice(0, 200)).catch(() => {}), 300);
  }
}

/** Desktop app: merge the agent's saved devices with this view's copy, newest wins. */
export async function syncDevices(): Promise<Device[]> {
  if (!isLocal()) return loadDevices();
  let remote: Device[] = [];
  try {
    remote = await api<Device[]>('devices');
  } catch {
    return loadDevices();
  }
  const byId = new Map<string, Device>();
  for (const d of [...remote, ...loadDevices()]) {
    const prev = byId.get(d.id);
    if (!prev) byId.set(d.id, d);
    else {
      const newer = (d.last || 0) >= (prev.last || 0) ? d : prev;
      byId.set(d.id, { ...prev, ...newer, pairing: newer.pairing || prev.pairing || d.pairing, note: newer.note || prev.note, fav: newer.fav ?? prev.fav });
    }
  }
  const merged = [...byId.values()].sort((a, b) => (b.last || 0) - (a.last || 0));
  saveDevices(merged);
  window.dispatchEvent(new CustomEvent('wpr-devices', { detail: merged }));
  return merged;
}

export function upsertDevice(d: Partial<Device> & { id: string }): Device[] {
  const list = loadDevices();
  const i = list.findIndex((x) => x.id === d.id);
  const merged: Device = { name: '', last: Date.now(), ...(i >= 0 ? list[i] : {}), ...d } as Device;
  if (i >= 0) list.splice(i, 1);
  list.unshift(merged);
  saveDevices(list);
  return list;
}

export function removeDevice(id: string): Device[] {
  const list = loadDevices().filter((d) => d.id !== id);
  const del = loadDeleted();
  del[id] = Date.now(); // tombstone, so other signed-in devices drop it too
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
  for (const d of [...a, ...b]) {
    const prev = byId.get(d.id);
    if (!prev) {
      byId.set(d.id, d);
      continue;
    }
    const newer = (d.last || 0) >= (prev.last || 0) ? d : prev;
    const older = newer === d ? prev : d;
    byId.set(d.id, { ...older, ...newer, pairing: newer.pairing || older.pairing, note: newer.note ?? older.note });
  }
  return [...byId.values()].filter((d) => !(deleted[d.id] && deleted[d.id] >= (d.last || 0))).sort((x, y) => (y.last || 0) - (x.last || 0));
}

let syncing: Promise<void> | null = null;
/** Pull the account vault, merge with this device's list, push the result. */
export function syncAccount(): Promise<void> {
  if (syncing) return syncing;
  syncing = (async () => {
    const acct = loadAccount();
    if (!acct) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { ver, data } = await pullVault(acct);
      const del = { ...(data?.deleted || {}) };
      for (const [id, t] of Object.entries(loadDeleted())) del[id] = Math.max(del[id] || 0, t);
      const merged = mergeDevices(data?.devices || [], loadDevices(), del);
      saveDevicesLocal(merged);
      saveDeleted(del);
      window.dispatchEvent(new CustomEvent('wpr-devices', { detail: merged }));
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
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Linux PC';
};

export function loadPrefs(): ViewPrefs {
  const d: ViewPrefs = {
    quality: 'auto', brightness: 100, fps: 0, maxKbps: 0, codec: 'auto', cursor: 'local', scale: 'fit', audio: true, clipboard: true,
    stats: false, macToWin: true, touchMode: 'trackpad', layout: 'office', name: defaultName(),
    touchKeys: true, touchHaptics: true, touchSpeed: 1, touchLook: 1, forceRelay: false, dockHidden: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY_PREFS) || '{}');
    const p = { ...d, ...saved };
    // The old fill preference distorted ultrawide desktops on laptop screens.
    if (!['fit', 'cover', 'stretch', '1:1'].includes(p.scale)) p.scale = 'fit';
    return p;
  } catch {
    return d;
  }
}

export function savePrefs(p: ViewPrefs) {
  localStorage.setItem(KEY_PREFS, JSON.stringify(p));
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
