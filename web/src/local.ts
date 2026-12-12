// Client for the local host API:
//  - Desktop app: wpr-agent HTTP API on 127.0.0.1 with ?local=<token>.
//  - Android app: embedded Go host engine bridged via WPRNative.hostApi().
import { hasNativeHost } from './native.ts';

let token = '';

export function initLocal(): boolean {
  const q = new URLSearchParams(location.search);
  const t = q.get('local');
  if (t) {
    sessionStorage.setItem('wpr.local', t);
    history.replaceState(null, '', location.pathname);
  }
  token = sessionStorage.getItem('wpr.local') || '';
  return isLocal();
}

export const isDesktopLocal = () => !!token;
export const isLocal = () => !!token || hasNativeHost();

export async function api<T = any>(path: string, body?: any): Promise<T> {
  if (!token && hasNativeHost()) {
    const raw = window.WPRNative!.hostApi!(path, body === undefined ? null : JSON.stringify(body));
    let parsed: { ok?: boolean; data?: T; error?: string };
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      throw new Error('本机服务响应异常');
    }
    if (!parsed.ok) throw new Error(parsed.error || '本机操作失败');
    return parsed.data as T;
  }
  const r = await fetch('/local/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-WPR-Token': token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401 || r.status === 403) throw new Error('本机窗口授权已过期，请从客户端重新打开窗口');
  if (!r.ok) throw new Error((await r.text()).trim() || '本机操作失败');
  return r.json();
}

export interface LocalState {
  id: string;
  temp: string;
  tempRevision?: number;
  online: boolean;
  server: string;
  name: string;
  os?: string;
  mobileHost?: boolean;
  elevation?: '' | 'standard' | 'admin';
  hasPerm: boolean;
  sessions: { view?: boolean; id: string; name: string; os: string; ip: string; auth: string; since: number; video: any }[];
  pairings: { id: string; name: string; created: number; lastUsed: number }[];
  perms: { screen: boolean; input: boolean };
  settings: Record<string, any>;
  version: string;
  lanIPs?: string[];
  account?: { user: string; linked: boolean };
  update?: import('./ui/Updates.tsx').HostUpdate;
}

type EventSourceLike = { close(): void };
type EventSourceCtor = new (url: string) => EventSourceLike;

let activeUpdateHold: { stream: EventSourceLike; release: () => void } | null = null;

/** Desktop local updater defers automatic restarts ONLY while a remote control
 *  session is actively connecting or connected (never on the idle home/device list screen). */
export function holdUpdateDuringSession(
  active = true,
  EventSourceImpl: EventSourceCtor | undefined = typeof EventSource === 'function' ? EventSource : undefined,
): (() => void) | undefined {
  if (!active || !isDesktopLocal() || !EventSourceImpl) {
    activeUpdateHold?.release();
    return undefined;
  }
  if (activeUpdateHold) return activeUpdateHold.release;
  const stream = new EventSourceImpl('/local/api/update/activity?token=' + encodeURIComponent(token));
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    if (activeUpdateHold?.stream === stream) activeUpdateHold = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', release);
      window.removeEventListener('beforeunload', release);
    }
    try {
      stream.close();
    } catch {}
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', release);
    window.addEventListener('beforeunload', release);
  }
  activeUpdateHold = { stream, release };
  return release;
}

/** True while an active remote-control session currently holds /local/api/update/activity open. */
export function isUpdateActivityHeld(): boolean {
  return activeUpdateHold !== null;
}

export function events(onEvent: (e: any) => void): () => void {
  if (!token && hasNativeHost()) {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      if (detail) onEvent(detail);
    };
    window.addEventListener('wpr-host-event', handler);
    return () => window.removeEventListener('wpr-host-event', handler);
  }
  const es = new EventSource('/local/api/events?token=' + encodeURIComponent(token));
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data));
    } catch {}
  };
  return () => es.close();
}
