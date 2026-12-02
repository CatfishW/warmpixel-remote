// Update UI: the desktop host's self-updater (local API) and the Android app's
// APK updater (native bridge). Both share one compact pixel row.
import { useEffect, useState } from 'preact/hooks';
import { Icon } from './icons.tsx';
import { toast } from './common.tsx';
import { api, events } from '../local.ts';
import { AppUpdate, appUpdateState, appUpdates, appVersion, checkAppUpdate, installAppUpdate, onAppUpdate } from '../native.ts';

export interface HostUpdate {
  state: '' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'installing' | 'error' | 'unsupported';
  current: string;
  latest: string;
  notes: string;
  error: string;
  progress: number;
  lastCheck: number;
  auto: boolean;
  platform: string;
  updatedFrom?: string;
  updatedAt?: number;
}

function when(sec: number): string {
  const d = new Date(sec * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date().toDateString() === d.toDateString();
  return `${today ? '今天' : `${d.getMonth() + 1}月${d.getDate()}日`} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function label(u: { state: string; latest?: string; progress?: number; error?: string }, auto: boolean): string {
  switch (u.state) {
    case 'checking':
      return '正在检查更新…';
    case 'latest':
      return '已是最新版本';
    case 'available':
      return u.error ? `发现新版本 ${u.latest} · ${u.error}` : `发现新版本 ${u.latest}`;
    case 'downloading':
      return `正在下载 ${u.latest} · ${Math.round((u.progress || 0) * 100)}%`;
    case 'ready':
      return auto ? `${u.latest} 已下载，无人连接时自动安装` : `${u.latest} 已下载，可以安装`;
    case 'installing':
      return `正在安装 ${u.latest}，稍后自动重启…`;
    case 'unsupported':
      return `新版本 ${u.latest} 暂无本平台安装包`;
    case 'error':
      return u.error || '检查更新失败';
  }
  return '';
}

function Bar({ p }: { p: number }) {
  return (
    <div class="upd-bar" aria-hidden="true">
      <i style={{ width: `${Math.max(4, Math.round(p * 100))}%` }} />
    </div>
  );
}

/** Desktop host (本机被控端) — settings → 关于与更新. */
export function HostUpdateRow({ initial, version }: { initial?: HostUpdate; version: string }) {
  const [u, setU] = useState<HostUpdate | undefined>(initial);
  useEffect(() => {
    const refresh = () => api<{ update: HostUpdate }>('state').then((s) => setU(s.update)).catch(() => {});
    const off = events((e) => e.type === 'update' && refresh());
    const t = setInterval(refresh, 4000);
    return () => (off(), clearInterval(t));
  }, []);
  const busy = u?.state === 'checking' || u?.state === 'downloading' || u?.state === 'installing';
  const canInstall = u?.state === 'available' || u?.state === 'ready';
  return (
    <div class="upd">
      <div class="row between" style={{ gap: 8 }}>
        <span class="small">
          <b>版本 {version}</b>
          {u && label(u, u.auto) && <span class="dim"> · {label(u, u.auto)}</span>}
        </span>
        <div class="row" style={{ gap: 4 }}>
          {canInstall && (
            <button class="btn sm primary" onClick={() => api('update/install', {}).then(() => toast('开始安装更新，期间远控会短暂断开'))}>
              <Icon name="download" size="sm" /> 立即更新
            </button>
          )}
          <button class="btn sm" disabled={busy} onClick={() => api<HostUpdate>('update/check', {}).then(setU)}>
            <Icon name="refresh" size="sm" /> 检查更新
          </button>
        </div>
      </div>
      {u?.state === 'downloading' && <Bar p={u.progress} />}
      {u?.notes && (u.state === 'available' || u.state === 'ready') && <div class="small faint upd-notes">{u.notes}</div>}
      {!!u?.updatedAt && !canInstall && !busy && (
        <div class="small upd-done">
          <Icon name="check" size="sm" />
          <span>
            {when(u.updatedAt)} 已自动更新到 {u.current}
            {u.updatedFrom ? `（原 ${u.updatedFrom}）` : ''}
            {u.notes && u.latest === u.current && <span class="faint"> · {u.notes}</span>}
          </span>
        </div>
      )}
    </div>
  );
}

/** Android app — settings row. */
export function AppUpdateRow() {
  const [u, setU] = useState<AppUpdate>(appUpdateState());
  useEffect(() => onAppUpdate(setU), []);
  if (!appUpdates()) return null;
  const busy = u.state === 'checking' || u.state === 'downloading' || u.state === 'installing';
  return (
    <div class="upd">
      <div class="row between" style={{ gap: 8 }}>
        <span class="small">
          <b>App 版本 {u.current || appVersion()}</b>
          {label(u, false) && <span class="dim"> · {label(u, false)}</span>}
        </span>
        <div class="row" style={{ gap: 4 }}>
          {u.state === 'ready' && (
            <button class="btn sm primary" onClick={installAppUpdate}>
              <Icon name="download" size="sm" /> 安装
            </button>
          )}
          <button class="btn sm" disabled={busy} onClick={checkAppUpdate}>
            <Icon name="refresh" size="sm" /> 检查更新
          </button>
        </div>
      </div>
      {u.state === 'downloading' && <Bar p={u.progress || 0} />}
      {u.needsPermission && <div class="small faint upd-notes">允许“安装未知应用”后回到这里，再点一次“安装”。</div>}
    </div>
  );
}

/** Android app — home-screen banner once a new APK is downloaded and verified. */
export function AppUpdateBanner() {
  const [u, setU] = useState<AppUpdate>(appUpdateState());
  const [hidden, setHidden] = useState(false);
  useEffect(() => onAppUpdate(setU), []);
  if (!appUpdates() || hidden || u.state !== 'ready') return null;
  return (
    <div class="upd-banner pop" role="status">
      <Icon name="download" />
      <div class="grow">
        <b>新版本 {u.latest} 已准备好</b>
        {u.notes && <div class="small dim ellipsis">{u.notes}</div>}
      </div>
      <button class="btn sm primary" onClick={installAppUpdate}>
        安装
      </button>
      <button class="btn ghost sm icon-only" aria-label="稍后" onClick={() => setHidden(true)}>
        <Icon name="close" size="sm" />
      </button>
    </div>
  );
}
