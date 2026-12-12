// Signaling client. Races every known rendezvous endpoint (global + China edge)
// and keeps the first that answers, so the connection setup path is always the
// fastest one reachable from this network.

import { probeTurnDetail } from './turn.ts';

export interface IceServerX extends RTCIceServer {
  relay?: string;
}
export interface RelayInfo {
  id: string;
  name: string;
  host: string;
  port: number;
  region: string;
}
export interface Welcome {
  id: string;
  ice: IceServerX[];
  relays: RelayInfo[];
  ip: string;
}

type Handler = (msg: any) => void;

/** The rendezvous endpoint currently in use (the account API lives on the same host). */
export let lastEndpoint = '';

/** Default rendezvous endpoints; the page origin is tried first when served by a wpr-server. */
export const DEFAULT_ENDPOINTS = [
  'wss://remote.warmpix.com/ws',
  'wss://8.137.174.59:26421/wpr/ws', // China edge (aliyun Chengdu)
];

const isLocalApp = () => !!sessionStorage.getItem('wpr.local') || !!(window as any).__wprNative || !!(window as any).WPRNative;

export function endpoints(): string[] {
  // A self-hosted server has its own device registry: never race it against the
  // public servers, or a device code could be looked up on the wrong registry.
  const custom = localStorage.getItem('wpr.server');
  if (custom) return [toWS(custom)];
  const list: string[] = [];
  const loc = location;
  if (loc.protocol === 'https:' || (loc.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(loc.hostname))) {
    // Same origin + same path prefix (the China edge serves the client under /wpr/).
    if (!isLocalApp()) {
      const u = new URL('ws', loc.href.replace(/[?#].*$/, '').replace(/[^/]*$/, ''));
      u.protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
      list.push(u.toString());
    }
  }
  for (const e of DEFAULT_ENDPOINTS) if (!list.includes(e)) list.push(e);
  return list;
}

export function toWS(u: string): string {
  const url = new URL(u.trim());
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(['https:', 'wss:'].includes(url.protocol) || (local && ['http:', 'ws:'].includes(url.protocol)))) {
    throw new Error('公网服务器需要 HTTPS 或 WSS');
  }
  url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:';
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/ws')) url.pathname = url.pathname.replace(/\/+$/, '') + '/ws';
  return url.toString();
}

export class Signal {
  ws: WebSocket | null = null;
  welcome: Welcome | null = null;
  endpoint = '';
  private handlers = new Map<string, Set<Handler>>();
  private closed = false;
  private pingTimer = 0;
  private iceTimer = 0;
  private aliveTimer = 0;
  private iceRefreshedAt = 0;
  rtt = 0;

  on(t: string, h: Handler) {
    if (!this.handlers.has(t)) this.handlers.set(t, new Set());
    this.handlers.get(t)!.add(h);
    return () => this.handlers.get(t)!.delete(h);
  }
  private emit(t: string, m: any) {
    this.handlers.get(t)?.forEach((h) => h(m));
    this.handlers.get('*')?.forEach((h) => h(m));
  }

  /** Connect as an anonymous controller, racing all endpoints. */
  connect(name: string, os: string, timeoutMs = 8000): Promise<Welcome> {
    let eps: string[];
    try { eps = endpoints(); } catch (err) { return Promise.reject(err); }
    return new Promise((resolve, reject) => {
      let settled = false;
      let failures = 0;
      const sockets: WebSocket[] = [];
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sockets.forEach((s) => s.close());
          reject(new Error('无法连接到服务器'));
        }
      }, timeoutMs);
      for (const ep of eps) {
        let ws: WebSocket;
        try {
          ws = new WebSocket(ep);
        } catch {
          failures++;
          continue;
        }
        sockets.push(ws);
        ws.onopen = () => !settled && ws.send(JSON.stringify({ t: 'ctl', name, os, ver: __WPR_VERSION__ }));
        ws.onmessage = (ev) => {
          let m: any;
          try {
            m = JSON.parse(ev.data);
          } catch {
            return;
          }
          if (!settled && m.t === 'welcome') {
            settled = true;
            clearTimeout(timer);
            sockets.forEach((s) => s !== ws && s.close());
            this.adopt(ws, ep, m);
            resolve(m);
          }
        };
        ws.onerror = () => {
          if (++failures === eps.length && !settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error('无法连接到服务器'));
          }
        };
      }
    });
  }

  private adopt(ws: WebSocket, ep: string, welcome: Welcome) {
    this.ws = ws;
    this.endpoint = ep;
    lastEndpoint = ep;
    this.welcome = welcome;
    this.iceRefreshedAt = Date.now();
    // Pre-warm relay latency ranking immediately so clicking Connect has 0 ms probe delay.
    if (welcome.ice?.length > 1) void rankRelays(welcome.ice, 1800, false).catch(() => {});
    ws.onmessage = (ev) => {
      if (this.aliveTimer) {
        clearTimeout(this.aliveTimer);
        this.aliveTimer = 0;
      }
      let m: any;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.t === 'pong') this.rtt = performance.now() - m.ts;
      if (m.t === 'ice' && Array.isArray(m.ice) && this.welcome) {
        this.welcome = { ...this.welcome, ice: m.ice };
        this.iceRefreshedAt = Date.now();
      }
      this.emit(m.t, m);
    };
    ws.onclose = () => {
      clearInterval(this.pingTimer);
      clearInterval(this.iceTimer);
      clearTimeout(this.aliveTimer);
      this.aliveTimer = 0;
      this.ws = null;
      if (!this.closed) this.emit('close', {});
    };
    this.pingTimer = window.setInterval(() => {
      this.raw({ t: 'ping', ts: performance.now() });
      // Also refresh TURN credentials after sleep/hibernate when >3.5 h elapsed.
      if (Date.now() - this.iceRefreshedAt > 3.5 * 3600_000) this.raw({ t: 'ice' });
    }, 15000);
    // Proactively refresh 12 h TURN credentials every 4 h so long-lived tabs/apps never expire.
    this.iceTimer = window.setInterval(() => this.raw({ t: 'ice' }), 4 * 3600_000);
    this.raw({ t: 'ping', ts: performance.now() });
  }

  raw(m: any) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }
  send(to: string, body: any) {
    this.raw({ t: 'to', to, body });
  }
  query(ids: string[]): Promise<Record<string, boolean>> {
    return new Promise((resolve) => {
      const off = this.on('presence', (m) => {
        off();
        resolve(m.online || {});
      });
      this.raw({ t: 'query', ids });
      setTimeout(() => {
        off();
        resolve({});
      }, 4000);
    });
  }
  /** Called when a phone/tab returns from background: force-close zombie sockets quickly. */
  probeAlive(timeoutMs = 1500) {
    if (this.closed) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      try { this.ws?.close(); } catch {}
      return;
    }
    if (this.aliveTimer) return;
    this.raw({ t: 'ping', ts: performance.now() });
    this.aliveTimer = window.setTimeout(() => {
      this.aliveTimer = 0;
      try { this.ws?.close(); } catch {}
    }, timeoutMs);
  }
  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearInterval(this.iceTimer);
    clearTimeout(this.aliveTimer);
    this.aliveTimer = 0;
    this.ws?.close();
  }
}

// ---- relay ranking: time a TURN allocation per region (≈ 2 RTT) and keep the best.

const RELAY_CACHE = 'wpr.relayRank.v3';
export type RelayRank = { relay: string; ms: number; udp?: boolean; score?: number };
const probesByRegion = new Map<string, Promise<RelayRank[]>>();

if (typeof window !== 'undefined') {
  const clearRankCache = () => { try { sessionStorage.removeItem(RELAY_CACHE); } catch {} };
  window.addEventListener('online', clearRankCache);
  (navigator as any).connection?.addEventListener?.('change', clearRankCache);
}

export async function rankRelays(ice: IceServerX[], timeoutMs = 1800, fresh = false): Promise<RelayRank[]> {
  const key = JSON.stringify(ice.map(s => [s.relay, s.urls]));
  const running = probesByRegion.get(key);
  if (running) return running;
  try {
    const c = JSON.parse(sessionStorage.getItem(RELAY_CACHE) || 'null');
    if (!fresh && c && Date.now() - c.at < 90_000 && c.key === key) return c.rank;
  } catch {}
  const result = (async () => {
    const abort = new AbortController();
    const hits: RelayRank[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let endWindow!: () => void;
    const windowClosed = new Promise<void>(ok => { endWindow = ok; });
    const all = ice.slice(0, 12).map(async srv => {
      const urls = (Array.isArray(srv.urls) ? srv.urls : [srv.urls]).filter(u => /^turns?:/i.test(u));
      if (!urls.length || !srv.relay) return;
      try {
        const { ms, udp } = await probeTurnDetail([{ urls, username: srv.username, credential: srv.credential }], timeoutMs, abort.signal);
        // Prefer UDP TURN over TCP-only TURN on close RTTs to avoid TCP head-of-line blocking.
        const score = ms + (udp ? 0 : 12);
        hits.push({ relay: srv.relay, ms, udp, score });
        if (hits.length === 1) timer = setTimeout(endWindow, Math.max(120, Math.min(280, ms * 1.5)));
      } catch {}
    });
    await Promise.race([Promise.all(all), windowClosed]);
    clearTimeout(timer);
    abort.abort();
    const rank = hits.sort((a, b) => (a.score ?? a.ms) - (b.score ?? b.ms));
    if (rank.length) {
      try { sessionStorage.setItem(RELAY_CACHE, JSON.stringify({ at: Date.now(), key, rank })); } catch {}
    }
    return rank;
  })().finally(() => probesByRegion.delete(key));
  probesByRegion.set(key, result);
  return result;
}

/** ICE servers to use: STUN from every region + TURN from the best three regions (fastest first). */
export function pickIce(ice: IceServerX[], rank: RelayRank[], keepUDP = false): RTCIceServer[] {
  const best = new Set(rank.filter((r) => r.ms < 1e9).slice(0, 3).map((r) => r.relay));
  const out: RTCIceServer[] = [];
  const ordered = [...ice].sort((a, b) => {
    const score = (s: IceServerX) => {
      const hit = rank.find(r => r.relay === s.relay);
      return hit ? (hit.score ?? hit.ms) : Infinity;
    };
    return score(a) - score(b);
  });
  for (const s of ordered) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    const stun = urls.filter(u => /^stuns?:/i.test(u));
    const udp = keepUDP && ice.length <= 4 ? urls.filter(u => /^turn:/i.test(u) && !/transport=tcp/i.test(u)) : [];
    if (best.size === 0 || best.has(s.relay || '')) {
      out.push({ urls, username: s.username, credential: s.credential });
    } else if (udp.length) {
      out.push({ urls: [...stun, ...udp], username: s.username, credential: s.credential });
    } else if (stun.length) {
      out.push({ urls: stun });
    }
  }
  return out;
}

/** Scope TURN credentials to an explicitly selected system site. */
export function selectRegion(ice: IceServerX[], id: string): RTCIceServer[] {
  if (!id || !ice.some(s => s.relay === id)) return ice;
  return pickIce(ice, [{ relay: id, ms: 0 }]);
}
