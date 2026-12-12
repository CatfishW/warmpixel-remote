// Accounts with end-to-end encrypted device sync. The password never leaves this
// device: we derive a login key (sent), an encryption key and a host-access key
// (never sent). The server stores only an argon2 hash of the login key and an
// AES-GCM blob it cannot read. See internal/signal/accounts.go.
import { DEFAULT_ENDPOINTS, endpoints, lastEndpoint, toWS } from './signal.ts';

export interface Account {
  user: string;
  token: string;
  enc: string; // base64 AES-256 key
  access: string; // hex; hosts signed in to this account accept it (PAKE kind "acct")
  base: string; // https://… where the account lives
}

export interface AccountDevice {
  id: string;
  name: string;
  os: string;
  online: boolean;
  seen: number;
}

const KEY = 'wpr.account';
const te = new TextEncoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function loadAccount(): Account | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) || 'null');
  } catch {
    return null;
  }
}
function saveAccount(a: Account | null) {
  if (a) localStorage.setItem(KEY, JSON.stringify(a));
  else localStorage.removeItem(KEY);
  window.dispatchEvent(new CustomEvent('wpr-account', { detail: a }));
}

export const ACCOUNT_USER_RE = /^[a-zA-Z0-9_.@-]{3,40}$/;

function wsToHttpBase(ep: string): string {
  return ep.replace(/^ws/i, 'http').replace(/\/ws$/, '');
}

function publicDefaultBases(): string[] {
  const out: string[] = [];
  const add = (wsUrl: string) => {
    try {
      const b = wsToHttpBase(toWS(wsUrl));
      if (!out.includes(b)) out.push(b);
    } catch {}
  };
  for (const ep of DEFAULT_ENDPOINTS) add(ep);
  return out;
}

/** https base of the rendezvous server we are connected to (works for the China edge too). */
export function apiBase(): string {
  const custom = typeof localStorage !== 'undefined' ? localStorage.getItem('wpr.server') : null;
  if (custom) return wsToHttpBase(toWS(custom));
  const ep = lastEndpoint || 'wss://remote.warmpix.com/ws';
  return wsToHttpBase(ep);
}

/** Ordered account API bases: custom server stays isolated; public endpoints fall back across regions. */
export function apiBases(preferred?: string): string[] {
  const custom = typeof localStorage !== 'undefined' ? localStorage.getItem('wpr.server') : null;
  if (custom) return [wsToHttpBase(toWS(custom))];
  const defaults = publicDefaultBases();
  const list: string[] = [];
  const add = (base: string) => {
    try {
      const norm = wsToHttpBase(toWS(base));
      if (!list.includes(norm)) list.push(norm);
    } catch {}
  };
  if (preferred) {
    const normPref = (() => {
      try { return wsToHttpBase(toWS(preferred)); } catch { return ''; }
    })();
    if (normPref) {
      add(normPref);
      // If the persisted account lives on a private/self-hosted server, never leak its token to public servers.
      if (!defaults.includes(normPref)) return list;
    }
  }
  if (lastEndpoint) add(lastEndpoint);
  try {
    for (const ep of endpoints()) add(ep);
  } catch {}
  for (const b of defaults) add(b);
  return list;
}

async function hmac(key: Uint8Array, label: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, te.encode(label)));
}

export async function deriveKeys(user: string, password: string) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('当前环境不支持安全加密接口，请使用 HTTPS 打开');
  }
  const pw = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  const master = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 310000, salt: te.encode('wpr-account-v1|' + user.toLowerCase()) }, pw, 256),
  );
  return { auth: hex(await hmac(master, 'auth')), enc: b64(await hmac(master, 'enc')), access: hex(await hmac(master, 'host-access')) };
}

async function callOne<T>(path: string, init: RequestInit & { token?: string }, base: string): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (init.token) headers.Authorization = 'Bearer ' + init.token;
  toWS(base); // Revalidate persisted account endpoints before sending bearer credentials.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(base + path, { ...init, headers, redirect: 'error', signal: init.signal ?? ctrl.signal });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e: any = new Error(body.error || `请求失败 (${r.status})`);
      e.status = r.status;
      e.body = body;
      throw e;
    }
    return body as T;
  } finally {
    clearTimeout(timer);
  }
}

async function callWithFallback<T>(path: string, init: RequestInit & { token?: string } = {}, preferredBase?: string): Promise<{ data: T; base: string }> {
  const bases = apiBases(preferredBase);
  let lastErr: any = null;
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i];
    try {
      const data = await callOne<T>(path, init, base);
      return { data, base };
    } catch (e: any) {
      lastErr = e;
      // Only fall back to another public region on transport/CORS errors or upstream 5xx.
      const retryable = !e?.status || e.status >= 502;
      if (!retryable || i === bases.length - 1) break;
    }
  }
  if (!lastErr?.status) {
    throw new Error('无法连接账号服务器，请检查网络后重试');
  }
  throw lastErr;
}

async function call<T>(path: string, init: RequestInit & { token?: string } = {}, base?: string): Promise<T> {
  return (await callWithFallback<T>(path, init, base)).data;
}

async function signIn(mode: 'login' | 'register', user: string, password: string): Promise<Account> {
  const cleanUser = user.trim();
  if (!ACCOUNT_USER_RE.test(cleanUser)) {
    throw new Error('账号名需 3–40 位字母、数字或 _.@-');
  }
  const k = await deriveKeys(cleanUser, password);
  const { data: r, base } = await callWithFallback<{ token: string; user: string }>(
    '/api/account/' + mode,
    { method: 'POST', body: JSON.stringify({ user: cleanUser, auth: k.auth }) },
  );
  const acct: Account = { user: r.user, token: r.token, enc: k.enc, access: k.access, base };
  saveAccount(acct);
  await tellHost(acct);
  return acct;
}

export const login = (u: string, p: string) => signIn('login', u, p);
export const register = (u: string, p: string) => signIn('register', u, p);

export async function logout() {
  const a = loadAccount();
  if (a) call('/api/account/logout', { method: 'POST', token: a.token }, a.base).catch(() => {});
  saveAccount(null);
  await tellHost(null);
}

/** Local host (desktop or mobile host): sign this host in too, so it lists itself and trusts the account. */
export async function tellHost(a: Account | null) {
  const { api, isLocal } = await import('../local.ts');
  if (!isLocal()) return;
  await api('account', a ? { user: a.user, token: a.token, access: a.access } : { logout: true }).catch(() => {});
}

// ---- encrypted vault

async function aesKey(a: Account) {
  return crypto.subtle.importKey('raw', unb64(a.enc) as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export interface VaultData {
  v: 1;
  devices: any[];
  deleted: Record<string, number>;
}

export async function pullVault(a: Account): Promise<{ ver: number; data: VaultData | null }> {
  const r = await call<{ ver: number; blob: string }>('/api/account/vault', { token: a.token }, a.base);
  if (!r.blob) return { ver: r.ver, data: null };
  const raw = unb64(r.blob);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await aesKey(a), raw.slice(12));
  return { ver: r.ver, data: JSON.parse(new TextDecoder().decode(pt)) };
}

export async function pushVault(a: Account, ver: number, data: VaultData): Promise<number> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(a), te.encode(JSON.stringify(data))));
  const blob = new Uint8Array(12 + ct.length);
  blob.set(iv);
  blob.set(ct, 12);
  const r = await call<{ ver: number }>('/api/account/vault', { method: 'PUT', token: a.token, body: JSON.stringify({ ver, blob: b64(blob) }) }, a.base);
  return r.ver;
}

export async function accountDevices(): Promise<AccountDevice[]> {
  const a = loadAccount();
  if (!a) return [];
  try {
    return await call<AccountDevice[]>('/api/account/devices', { token: a.token }, a.base);
  } catch (e: any) {
    if (e.status === 401) saveAccount(null); // token revoked/expired: sign out locally
    return [];
  }
}

export async function deleteAccount() {
  const a = loadAccount();
  if (!a) return;
  await call('/api/account/delete', { method: 'POST', token: a.token }, a.base);
  saveAccount(null);
  await tellHost(null);
}
