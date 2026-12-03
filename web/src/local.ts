// Client for the desktop app's local host API (only present when the page is
// served by wpr-agent at 127.0.0.1 with ?local=<token>).

let token = '';

export function initLocal(): boolean {
  const q = new URLSearchParams(location.search);
  const t = q.get('local');
  if (t) {
    sessionStorage.setItem('wpr.local', t);
    history.replaceState(null, '', location.pathname);
  }
  token = sessionStorage.getItem('wpr.local') || '';
  return !!token;
}

export const isLocal = () => !!token;

export async function api<T = any>(path: string, body?: any): Promise<T> {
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
  hasPerm: boolean;
  sessions: { view?: boolean; id: string; name: string; os: string; ip: string; auth: string; since: number; video: any }[];
  pairings: { id: string; name: string; created: number; lastUsed: number }[];
  perms: { screen: boolean; input: boolean };
  settings: Record<string, any>;
  version: string;
  update?: import('./ui/Updates.tsx').HostUpdate;
}

/** The local updater defers automatic restarts until all controller windows leave. */
export function holdUpdateDuringSession() {
  if (!isLocal()) return;
  const stream = new EventSource('/local/api/update/activity?token=' + encodeURIComponent(token));
  return () => stream.close();
}

export function events(onEvent: (e: any) => void): () => void {
  const es = new EventSource('/local/api/events?token=' + encodeURIComponent(token));
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data));
    } catch {}
  };
  return () => es.close();
}
