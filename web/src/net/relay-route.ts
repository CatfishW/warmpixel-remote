import { browserIceServers, unsupportedTurn, normalizeNode, probeTurn, turnEndpoint, type RelayNode, type RelaySettings } from './turn.ts';
import { selectRegion, toWS, type IceServerX } from './signal.ts';

type Route = { servers: RTCIceServer[]; force: boolean; name: string; fallback: boolean };

function advertisedServers(entries: any[]): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  for (const entry of entries.slice(0, 8)) {
    if (!entry || typeof entry.username !== 'string' || !entry.username || entry.username.length > 512 ||
        typeof entry.credential !== 'string' || !entry.credential || entry.credential.length > 1024) continue;
    const urls: string[] = [];
    for (const raw of (Array.isArray(entry.urls) ? entry.urls : [entry.urls]).slice(0, 8)) {
      if (typeof raw !== 'string' || !/^turns?:/i.test(raw)) continue;
      try { urls.push(turnEndpoint(raw).address); } catch {}
      if (urls.length === 3) break;
    }
    if (urls.length) servers.push({ urls, username: entry.username, credential: entry.credential });
    if (servers.length === 4) break;
  }
  return servers;
}

async function privateSite(node: RelayNode, signal: AbortSignal): Promise<RTCIceServer[]> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (signal.aborted) cancel();
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 4000);
  try {
    const resp = await fetch(node.address + '/api/relay/credentials', {
      method: 'POST', headers: { Authorization: 'Bearer ' + node.joinToken },
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: abort.signal,
    });
    if (resp.status === 401 || resp.status === 403) throw new Error('节点拒绝加入，请检查加入码和站点访问权限');
    if (!resp.ok || !resp.body) throw new Error('节点未签发临时凭据');
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let size = 0, text = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 65536) { await reader.cancel(); throw new Error('节点响应过大'); }
      text += decoder.decode(part.value, { stream: true });
    }
    const data = JSON.parse(text + decoder.decode());
    const servers = advertisedServers(Array.isArray(data.ice) ? data.ice : []);
    if (!servers.length) throw new Error('节点没有可用的 TURN 中继');
    return servers;
  } finally {
    clearTimeout(timer); signal.removeEventListener('abort', cancel);
  }
}

function discoverSite(address: string, signal: AbortSignal): Promise<RTCIceServer[]> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('已取消连接')); return; }
    const ws = new WebSocket(toWS(address));
    const done = (servers?: RTCIceServer[], message = '无法从站点获取临时中继凭据') => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      ws.onclose = ws.onerror = ws.onopen = ws.onmessage = null;
      ws.close();
      if (servers?.length) resolve(servers); else reject(new Error(message));
    };
    const cancel = () => done(undefined, '已取消连接');
    const timer = setTimeout(() => done(), 4000);
    signal.addEventListener('abort', cancel, { once: true });
    ws.onopen = () => ws.send(JSON.stringify({ t: 'ctl', name: 'Warmpixel Relay', os: 'client' }));
    ws.onclose = ws.onerror = () => done();
    ws.onmessage = event => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 65536) return done();
        const m = JSON.parse(event.data);
        if (m.t !== 'welcome' || !Array.isArray(m.ice)) return done();
        const servers = advertisedServers(m.ice);
        done(servers, '该站点没有提供可用的 TURN 中继');
      } catch { done(); }
    };
  });
}
export function nodeServers(draft: RelayNode, signal: AbortSignal): Promise<RTCIceServer[]> {
  const n = normalizeNode(draft);
  if (n.kind === 'warmpixel') return n.joinToken ? privateSite(n, signal) : discoverSite(n.address, signal);
  return Promise.resolve([{ urls: n.address, username: n.username, credential: n.password }]);
}

export async function routeFor(cfg: RelaySettings, system: IceServerX[], signal: AbortSignal, regionId = ''): Promise<Route> {
  const n = cfg.nodes.find(item => item.id === cfg.active);
  const normal = { servers: system, name: '', force: cfg.force, fallback: false };
  const systemRoute = (fallback: boolean) => {
    const servers = browserIceServers(system);
    const hasTurn = servers.some(s => (Array.isArray(s.urls) ? s.urls : [s.urls]).some(u => /^turns?:/i.test(u)));
    if (cfg.force && !hasTurn) throw new Error(fallback ? '所选节点不可用，信令服务器也没有备用 TURN 中继' : '当前信令服务器没有提供 TURN 中继');
    return { ...normal, servers, fallback };
  };
  // A manual selection applies to this reconnect only. It must not silently
  // pick a different site, override a private relay or modify saved settings.
  if (!n && regionId) {
    if (!system.some(s => s.relay === regionId)) throw new Error('所选中继已下线，请重试自动选线');
    const servers = browserIceServers(selectRegion(system, regionId));
    if (!servers.some(s => (Array.isArray(s.urls) ? s.urls : [s.urls]).some(u => /^turns?:/i.test(u)))) {
      throw new Error(unsupportedTurn);
    }
    return { ...normal, servers, force: true };
  }
  if (!n) return systemRoute(false);
  try {
    const servers = browserIceServers(await nodeServers(n, signal));
    if (!servers.length) throw new Error(unsupportedTurn);
    if (cfg.fallback || cfg.force) await probeTurn(servers, 4000, signal);
    return { servers, name: n.name, force: cfg.force, fallback: false };
  } catch (e) {
    if (signal.aborted) throw e;
    if (cfg.fallback) return systemRoute(true);
    if (!cfg.force) return { ...normal, servers: [] };
    throw e;
  }
}
