// Menu-bar popover (desktop app): status, device code, verification code with
// one-click copy, who is controlling this Mac, quick connect, quick actions.
import { useEffect, useState } from 'preact/hooks';
import { Icon, Mark } from './icons.tsx';
import { useLocalCode } from './useLocalCode.ts';
import { api, events } from '../local.ts';
import { copyText } from '../native.ts';
import { Device, fmtId, syncDevices } from '../store.ts';

const post = (m: any) => {
  try {
    window.webkit?.messageHandlers?.wpr?.postMessage(m);
  } catch {}
};

const OS: Record<string, string> = { darwin: 'macOS', windows: 'Windows', linux: 'Linux' };

export function Tray() {
  const { st, refresh, rotate, rotating, feedback } = useLocalCode();
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState('');
  const [devices, setDevices] = useState<Device[]>([]);

  useEffect(() => {
    refresh();
    syncDevices().then(setDevices);
    const t = setInterval(refresh, 2000);
    const off = events(() => refresh());
    // Re-sync when the popover is shown again.
    const vis = () => document.visibilityState === 'visible' && (refresh(), syncDevices().then(setDevices));
    document.addEventListener('visibilitychange', vis);
    return () => {
      clearInterval(t);
      off();
      document.removeEventListener('visibilitychange', vis);
    };
  }, []);

  // Keep the popover sized to its content.
  useEffect(() => {
    const h = Math.ceil(document.getElementById('tray')?.getBoundingClientRect().height || 0);
    if (h) post({ t: 'tray-size', h });
  });

  const copy = (what: string, text: string) =>
    copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(what);
      setTimeout(() => setCopied(''), 1400);
    });

  if (!st) return <div id="tray" class="tray dim">读取中…</div>;
  const sessions = st.sessions || [];
  const invite = `Warmpixel Remote 远程协助\n设备代码：${fmtId(st.id)}\n验证码：${st.temp}\n打开 https://remote.warmpix.com 即可连接`;

  return (
    <div id="tray" class="tray">
      <div class="row between tray-head">
        <div class="row" style={{ gap: 10 }}>
          <Mark size={28} />
          <div>
            <div class="tray-title">
              Warmpixel <b>Remote</b>
            </div>
            <div class="small dim ellipsis" style={{ maxWidth: 170 }}>
              {st.name}
            </div>
          </div>
        </div>
        <span class={`tray-status ${sessions.length ? 'live' : st.online ? 'on' : 'off'}`}>
          <span class={`lamp ${sessions.length ? 'wait' : st.online ? 'on' : 'off'}`} />
          {sessions.length ? '被远控中' : st.online ? '在线' : '离线'}
        </span>
      </div>

      <div class="tray-label">设备代码</div>
      <div class="row" style={{ gap: 4 }}>
        <button class="readout grow tray-code copyable" title="点击复制" onClick={() => copy('id', st.id)}>
          {st.id ? fmtId(st.id) : '— — —'}
        </button>
        <button class="btn icon-only" title="复制设备代码" onClick={() => copy('id', st.id)}>
          <Icon name={copied === 'id' ? 'check' : 'copy'} />
        </button>
      </div>

      <div class="tray-label">验证码</div>
      <div class="row" style={{ gap: 4 }}>
        <button class="readout grow tray-code copyable" title="点击复制验证码" onClick={() => copy('code', st.temp)}>
          {show ? st.temp : '● ● ● ● ● ●'}
        </button>
        <button class="btn icon-only" title={show ? '隐藏' : '显示'} onClick={() => setShow(!show)}>
          <Icon name="eye" />
        </button>
        <button class="btn icon-only" title="一键复制验证码" onClick={() => copy('code', st.temp)}>
          <Icon name={copied === 'code' ? 'check' : 'copy'} />
        </button>
        <button class="btn icon-only" title="换一个验证码" aria-label="换一个验证码" disabled={rotating} onClick={rotate}>
          <Icon name="refresh" />
        </button>
      </div>
      {feedback && <div class="small dim" role="status">{feedback}</div>}
      <button class="btn primary wide" style={{ marginTop: 10 }} onClick={() => copy('both', invite)}>
        <Icon name={copied === 'both' ? 'check' : 'copy'} size="sm" /> {copied === 'both' ? '已复制，发给对方即可' : '一键复制 代码 + 验证码'}
      </button>

      {sessions.length > 0 && (
        <>
          <div class="tray-label">本机会话</div>
          {sessions.map((s) => (
            <div class="row between tray-row" key={s.id}>
              <span class="ellipsis">
                <Icon name="eye" size="sm" /> {s.name} <span class="small dim">{s.view ? '只观看' : '远程控制'}</span> <span class="small faint">{s.ip}</span>
              </span>
              <button class="btn danger sm" onClick={() => api('kick', { session: s.id }).then(refresh)}>
                断开
              </button>
            </div>
          ))}
        </>
      )}

      {devices.length > 0 && (
        <>
          <div class="tray-label">我的设备</div>
          {devices.slice(0, 4).map((d) => (
            <button class="row between tray-row tray-dev" key={d.id} title={d.pairing ? '免密直连' : '打开主窗口输入验证码'} onClick={() => post({ t: 'connect', id: d.id })}>
              <span class="row ellipsis" style={{ gap: 8 }}>
                <Icon name="monitor" size="sm" />
                <span class="ellipsis">{d.note || d.name || fmtId(d.id)}</span>
                <span class="small faint">{OS[d.os || ''] || ''}</span>
              </span>
              <span class="small dim">{d.pairing ? '连接 ›' : '›'}</span>
            </button>
          ))}
        </>
      )}

      <div class="row tray-actions">
        <button class="btn grow sm" onClick={() => post({ t: 'open' })}>
          <Icon name="monitor" size="sm" /> 主窗口
        </button>
        <button class="btn grow sm" onClick={() => post({ t: 'open', settings: true })}>
          <Icon name="gear" size="sm" /> 设置
        </button>
        <button class="btn sm icon-only" title="退出 Warmpixel Remote" onClick={() => post({ t: 'quit' })}>
          <Icon name="power" size="sm" />
        </button>
      </div>
    </div>
  );
}
