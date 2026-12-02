import { api, isLocal } from '../local.ts';
import { defaultRelays, validateSettings, type RelaySettings } from './turn.ts';

// Static credentials stay separate from account synchronization. Non-extractable
// Web Crypto keys and encrypted records are stored together in a local IDB origin.
type Saved = { revision: number; key: CryptoKey; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
export class MissingRelaySettings extends Error {
  constructor() { super('本机保存的中继配置已丢失。请确认是否恢复系统线路。'); }
}
const marker = 'wpr.hasPersonalRelays';
let database: Promise<IDBDatabase> | undefined;
function openDB() {
  if (!database) database = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('warmpixel-relays', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('config');
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); database = undefined; };
      resolve(req.result);
    };
    req.onerror = () => reject(new Error('无法打开本机中继存储'));
    req.onblocked = () => reject(new Error('请关闭其他设置窗口后重试'));
  }).catch(e => { database = undefined; throw e; });
  return database;
}
function defaults(): RelaySettings {
  try { return defaultRelays(!!JSON.parse(localStorage.getItem('wpr.prefs') || '{}').forceRelay); }
  catch { return defaultRelays(); }
}
export async function readRelaySettings(): Promise<RelaySettings> {
  if (isLocal()) {
    const v = validateSettings(await api<RelaySettings>('relays'));
    return v.revision ? v : defaults();
  }
  // Browsers without durable storage can still use their default system route.
  let db: IDBDatabase;
  try { db = await openDB(); }
  catch (e) {
    if (localStorage.getItem(marker)) throw e;
    return defaults();
  }
  const saved = await new Promise<Saved | undefined>((resolve, reject) => {
    const req = db.transaction('config').objectStore('config').get('route');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error('无法读取已保存的中继'));
  });
  if (!saved) {
    if (localStorage.getItem(marker)) throw new MissingRelaySettings();
    return defaults();
  }
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv }, saved.key, saved.data);
  return validateSettings(JSON.parse(new TextDecoder().decode(data)));
}

export async function saveRelaySettings(draft: RelaySettings): Promise<RelaySettings> {
  const cfg = validateSettings(draft);
  if (isLocal()) return validateSettings(await api<RelaySettings>('relays', cfg));
  const db = await openDB();
  const next = { ...cfg, revision: cfg.revision + 1 };
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(next)));
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('config', 'readwrite');
    const store = tx.objectStore('config');
    const req = store.get('route');
    let conflict = false;
    req.onsuccess = () => {
      if ((req.result?.revision || 0) !== cfg.revision) { conflict = true; tx.abort(); return; }
      try { store.put({ revision: next.revision, key, iv, data } satisfies Saved, 'route'); }
      catch { tx.abort(); }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new Error(conflict ? '设置已在其他窗口更新，请重新打开后再保存' : '无法保存中继到本机'));
  });
  // The marker is only for failing closed if IndexedDB becomes unavailable.
  // The encrypted record itself is authoritative, including after a partial write.
  localStorage.setItem(marker, '1');
  return next;
}
