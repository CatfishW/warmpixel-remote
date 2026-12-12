export type TurnTransport = 'udp' | 'tcp' | 'tls';
export type RelayNode = {
  id: string;
  name: string;
  kind: 'turn' | 'warmpixel';
  address: string;
  username?: string;
  password?: string;
  joinToken?: string;
};
export type RelaySettings = { revision: number; active: string; force: boolean; fallback: boolean; nodes: RelayNode[] };

export function defaultRelays(force = false): RelaySettings {
  return { revision: 0, active: '', force, fallback: true, nodes: [] };
}

/** RFC 7065 uses an opaque URI. URL.host is empty for turn:host:port. */
export function turnEndpoint(input: string, protocol: TurnTransport = 'udp') {
  const raw = input.trim();
  if (raw.length > 1024 || /[\s@/#\\%]/.test(raw)) throw new Error('地址只需主机和端口，凭据请填在下方');
  const match = /^(?:(turns?):)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i.exec(raw);
  if (!match) throw new Error('请输入域名、IP 或完整 TURN 地址');
  const [, scheme, hostname, explicitPort, query] = match;
  const mode: TurnTransport = scheme?.toLowerCase() === 'turns' ? 'tls'
    : (query?.toLowerCase() as TurnTransport | undefined) || (scheme ? 'udp' : protocol);
  if (mode === 'tls' && query?.toLowerCase() === 'udp') throw new Error('TLS 中继使用 TCP 传输');
  const host = hostname.toLowerCase();
  if (host.startsWith('[')) {
    try { new URL('http://' + host); } catch { throw new Error('IPv6 地址格式无效'); }
  } else if (host.length > 253 || host.split('.').some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) {
    throw new Error('域名或 IP 地址格式无效');
  }
  const port = explicitPort ? Number(explicitPort) : mode === 'tls' ? 5349 : 3478;
  if (port < 1 || port > 65535) throw new Error('端口必须在 1–65535 之间');
  const authority = `${host}:${port}`;
  const address = mode === 'tls' ? `turns:${authority}?transport=tcp` : `turn:${authority}?transport=${mode}`;
  return { address, authority, mode };
}

export function siteEndpoint(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new Error('请输入完整的 HTTPS 站点地址'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url.hostname || url.port === '0' || url.href.length > 1024 || url.username || url.password || url.search || url.hash ||
      !(['https:', 'wss:'].includes(url.protocol) || (local && ['http:', 'ws:'].includes(url.protocol)))) {
    throw new Error('公网 Warmpixel 节点需要 HTTPS 地址');
  }
  url.protocol = (url.protocol === 'https:' || url.protocol === 'wss:') ? 'https:' : 'http:';
  url.pathname = url.pathname.replace(/\/ws\/?$/, '/').replace(/\/+$/, '');
  return url.href.replace(/\/$/, '');
}

export function normalizeNode(node: RelayNode): RelayNode {
  const name = node.name.trim();
  if (!/^[a-z0-9_-]{1,64}$/i.test(node.id) || !name || Array.from(name).length > 48 || /[\u0000-\u001F\u007F]/.test(name)) throw new Error('请填写 1–48 字的中继名称');
  if (node.kind === 'warmpixel') {
    const joinToken = (node.joinToken || '').trim();
    if (/[^!-~]/.test(joinToken) || joinToken.length > 512) throw new Error('加入码包含不可用字符');
    return { id: node.id, name, kind: node.kind, address: siteEndpoint(node.address), ...(joinToken ? { joinToken } : {}) };
  }
  if (node.kind !== 'turn') throw new Error('未知的中继类型');
  if (!node.username?.trim() || !node.password) throw new Error('请输入 TURN 用户名和密码');
  const bytes = new TextEncoder();
  if (bytes.encode(node.username).length > 512 || bytes.encode(node.password).length > 1024) throw new Error('TURN 凭据过长');
  return { id: node.id, name, kind: node.kind, address: turnEndpoint(node.address).address, username: node.username.trim(), password: node.password };
}

export function validateSettings(raw: RelaySettings): RelaySettings {
  if (!raw || !Number.isSafeInteger(raw.revision) || raw.revision < 0 || !Array.isArray(raw.nodes) ||
      raw.nodes.length > 8 || typeof raw.force !== 'boolean' || typeof raw.fallback !== 'boolean' || typeof raw.active !== 'string') {
    throw new Error('无法读取中继设置');
  }
  const nodes = raw.nodes.map(normalizeNode);
  if (new Set(nodes.map(n => n.id)).size !== nodes.length || (raw.active && !nodes.some(n => n.id === raw.active))) throw new Error('无效的中继选择');
  return { revision: raw.revision, active: raw.active, fallback: raw.fallback, force: raw.force, nodes };
}

let explicitTcpSupported: boolean | undefined;
function supportsExplicitTcp(): boolean {
  if (explicitTcpSupported === undefined) {
    // Some WebKit versions reject every TURN query. Construction validates the
    // URI synchronously; without gathering this check sends no network traffic.
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'turn:127.0.0.1:3478?transport=tcp', username: 'check', credential: 'check' }] });
      pc.close();
      explicitTcpSupported = true;
    } catch (e) {
      if (!(e instanceof DOMException) || e.name !== 'SyntaxError') throw e;
      explicitTcpSupported = false;
    }
  }
  return explicitTcpSupported;
}

export function browserIceServers(servers: RTCIceServer[], supportsTcp = supportsExplicitTcp): RTCIceServer[] {
  const result: RTCIceServer[] = [];
  for (const s of servers) {
    const urls = new Set<string>();
    for (const url of Array.isArray(s.urls) ? s.urls : [s.urls]) {
      if (!/^turns?:/i.test(url)) { urls.add(url); continue; }
      const { mode, authority, address } = turnEndpoint(url);
      if (mode === 'udp') urls.add('turn:' + authority);
      else if (mode === 'tls') urls.add('turns:' + authority);
      else if (supportsTcp()) urls.add(address);
    }
    if (urls.size) result.push({ ...s, urls: [...urls] });
  }
  return result;
}

export const unsupportedTurn = '当前浏览器无法使用此 TURN 传输方式，请选择 UDP 或已启用 TLS 的节点';

export function probeTurnDetail(servers: RTCIceServer[], timeoutMs = 4500, signal?: AbortSignal): Promise<{ ms: number; udp: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('测试已取消')); return; }
    if (!servers.length) { reject(new Error('节点没有提供 TURN 中继')); return; }
    const iceServers = browserIceServers(servers);
    if (!iceServers.length) { reject(new Error(unsupportedTurn)); return; }
    const start = performance.now();
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
    let settled = false;
    const finish = (error?: string, udp = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      pc.onicecandidate = null;
      pc.onicegatheringstatechange = null;
      pc.close();
      if (error) reject(new Error(error)); else resolve({ ms: Math.max(1, Math.round(performance.now() - start)), udp });
    };
    const cancel = () => finish('测试已取消');
    const unavailable = '未能分配中继地址，请检查地址、传输方式和凭据';
    const timer = setTimeout(() => finish('中继分配超时，请检查网络和端口'), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && (candidate.type === 'relay' || / typ relay(?: |$)/.test(candidate.candidate || ''))) {
        const raw = candidate.candidate || '';
        const hasUdpUrl = iceServers.some(s => (Array.isArray(s.urls) ? s.urls : [s.urls]).some(u => /^turn:/i.test(u) && !/transport=tcp/i.test(u)));
        const isTcpCand = /\b(?:tcp|tcptype)\b/i.test(raw) || candidate.protocol === 'tcp';
        // A TCP connection to TURN can still yield a UDP relay candidate.
        const transport = (candidate as RTCIceCandidate & { relayProtocol?: string }).relayProtocol;
        finish(undefined, transport ? transport === 'udp' : hasUdpUrl && !isTcpCand);
      } else if (!candidate) finish(unavailable);
    };
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') finish(unavailable); };
    try {
      pc.createDataChannel('check');
      void pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => finish(unavailable));
    } catch { finish(unavailable); }
  });
}

export function probeTurn(servers: RTCIceServer[], timeoutMs = 4500, signal?: AbortSignal): Promise<number> {
  return probeTurnDetail(servers, timeoutMs, signal).then(r => r.ms);
}
