// Signaling client. Races every known rendezvous endpoint (global + China edge)
// and keeps the first that answers, so the connection setup path is always the
// fastest one reachable from this network.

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
        ws.onopen = () => !settled && ws.send(JSON.stringify({ t: 'ctl', name, os, ver: '0.3.0' }));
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
    ws.onmessage = (ev) => {
      let m: any;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.t === 'pong') this.rtt = performance.now() - m.ts;
      this.emit(m.t, m);
    };
    ws.onclose = () => {
      clearInterval(this.pingTimer);
      this.ws = null;
      if (!this.closed) this.emit('close', {});
    };
    this.pingTimer = window.setInterval(() => this.raw({ t: 'ping', ts: performance.now() }), 15000);
    this.raw({ t: 'ping', ts: performance.now() });
    // Rank relay regions in the background so connecting never waits for it.
    setTimeout(() => rankRelays(welcome.ice || []).catch(() => {}), 50);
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
  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.ws?.close();
  }
}

// ---- relay ranking: time a TURN allocation per region (≈ 2 RTT) and keep the best.

const RELAY_CACHE = 'wpr.relayRank';
const probesByRegion = new Map<string, Promise<{relay:string; ms:number}[]>>();

export async function rankRelays(ice: IceServerX[], timeoutMs = 2500): Promise<{ relay: string; ms: number }[]> {
  const key = JSON.stringify(ice.map(s => [s.relay, s.urls]));
  const running = probesByRegion.get(key);
  if (running) return running;
  try {
    const c = JSON.parse(sessionStorage.getItem(RELAY_CACHE) || 'null');
    if (c && Date.now() - c.at < 10 * 60_000 && c.key === key) return c.rank;
  } catch {}
  const probes = ice.slice(0, 8).map(
    (srv) =>
      new Promise<{ relay: string; ms: number }>((resolve) => {
        const t0 = performance.now();
        const turnOnly = { ...srv, urls: (Array.isArray(srv.urls) ? srv.urls : [srv.urls]).filter((u) => u.startsWith('turn:') && u.includes('udp')) };
        let pc: RTCPeerConnection;
        try {
          pc = new RTCPeerConnection({ iceServers: [turnOnly], iceTransportPolicy: 'relay' });
        } catch {
          resolve({ relay: srv.relay || '', ms: 1e9 });
          return;
        }
        const done = (ms: number) => {
          pc.close();
          resolve({ relay: srv.relay || '', ms });
        };
        const timer = setTimeout(() => done(1e9), timeoutMs);
        pc.onicecandidate = (e) => {
          if (e.candidate && e.candidate.type === 'relay') {
            clearTimeout(timer);
            done(performance.now() - t0);
          }
        };
        pc.createDataChannel('p');
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => { clearTimeout(timer); done(1e9); });
      }),
  );
  const result = Promise.all(probes).then(entries => {
    const rank = entries.sort((a,b) => a.ms-b.ms);
    try { sessionStorage.setItem(RELAY_CACHE, JSON.stringify({at: Date.now(), key, rank})); } catch {}
    return rank;
  }).finally(() => probesByRegion.delete(key));
  probesByRegion.set(key, result);
  return result;
}

/** ICE servers to use: STUN from every region + TURN from the best two regions. */
export function pickIce(ice: IceServerX[], rank: { relay: string; ms: number }[]): RTCIceServer[] {
  const best = new Set(rank.filter((r) => r.ms < 1e9).slice(0, 2).map((r) => r.relay));
  const out: RTCIceServer[] = [];
  for (const s of ice) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    const stun = urls.filter((u) => u.startsWith('stun:'));
    if (best.size === 0 || best.has(s.relay || '')) {
      out.push({ urls, username: s.username, credential: s.credential });
    } else if (stun.length) {
      out.push({ urls: stun });
    }
  }
  return out;
}
