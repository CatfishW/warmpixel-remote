// Terminal-only connection (终端连接): a full-window shell on the remote device.
// The host starts no screen capture for these sessions, so it is light enough
// for slow links and headless machines.
import { useEffect, useRef, useState } from 'preact/hooks';
import { RemoteSession } from '../net/session.ts';
import { Icon, Mark } from './icons.tsx';
import { FilesPanel } from './panels.tsx';
import { fmtId, upsertDevice } from '../store.ts';

const OS: Record<string, string> = { darwin: 'macOS', windows: 'Windows', linux: 'Linux' };

export function TerminalView({ s, onLeave }: { s: RemoteSession; onLeave: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const termRef = useRef<any>(null);
  const fitRef = useRef<any>(null);
  const [hello, setHello] = useState<any>(s.hello);
  const [rtt, setRtt] = useState(0);
  const [files, setFiles] = useState(false);
  const [problem, setProblem] = useState('');
  const [state, setState] = useState<'starting' | 'ok' | 'exit' | 'denied' | 'error'>('starting');
  const [font, setFont] = useState(() => Number(localStorage.getItem('wpr.termFont') || 15));

  useEffect(() => {
    const h = (e: any) => {
      setHello(e.detail);
      const host = e.detail?.host;
      if (host) upsertDevice({ id: s.hostId, name: host.name, os: host.os });
    };
    const st = () => setRtt(Math.round(s.stats.rtt || 0));
    s.addEventListener('hello', h);
    s.addEventListener('stats', st);
    // The hello can land between the first render and this subscription.
    if (s.hello) h({ detail: s.hello });
    return () => {
      s.removeEventListener('hello', h);
      s.removeEventListener('stats', st);
    };
  }, [s]);

  useEffect(() => {
    if (!hello) return;
    if (!hello.caps?.terminal) {
      setState('denied');
      return;
    }
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      await import('@xterm/xterm/css/xterm.css');
      if (disposed) return;
      const dark = { background: '#15130f', foreground: '#f3ead8', cursor: '#7e9e76', cursorAccent: '#15130f', selectionBackground: '#62825c88',
        black: '#2c2823', red: '#c8553d', green: '#7e9e76', yellow: '#f1c75b', blue: '#8fa8a0', magenta: '#b48ead', cyan: '#88b8a8', white: '#e8dcc0',
        brightBlack: '#6f6557', brightRed: '#e0745c', brightGreen: '#a9c3a0', brightYellow: '#fbe08a', brightBlue: '#a8c0b8', brightMagenta: '#c8a8c8', brightCyan: '#a8d8c8', brightWhite: '#fffaf0' };
      const term = new Terminal({ fontFamily: "'SF Mono', Menlo, Consolas, 'Fusion Pixel', monospace", fontSize: font, cursorBlink: true, allowProposedApi: true, scrollback: 10000, theme: dark });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(box.current!);
      fit.fit();
      termRef.current = term;
      fitRef.current = fit;
      const te = new TextEncoder();
      term.onData((d) => s.termSend(te.encode(d)));
      const onData = (e: any) => term.write(e.detail);
      const onOk = () => setState('ok');
      const onExit = () => {
        setState('exit');
        term.write('\r\n\x1b[33m[远程 shell 已退出 · 按任意键重新打开]\x1b[0m\r\n');
      };
      const onErr = (e: any) => {
        setState('error');
        setProblem(e.detail?.err || '被控端未能打开终端');
        term.write('\r\n\x1b[31m无法打开终端：' + (e.detail?.err || '') + '\x1b[0m\r\n');
      };
      s.addEventListener('termdata', onData);
      s.addEventListener('term.ok', onOk);
      s.addEventListener('term.exit', onExit);
      s.addEventListener('term.err', onErr);
      // After the shell exits, the next keystroke opens a fresh one.
      const reopen = term.onKey(() => {
        if (stateRef.current === 'exit') {
          s.ctl({ t: 'term.open', cols: term.cols, rows: term.rows });
          setState('starting');
        }
      });
      s.ctl({ t: 'term.open', cols: term.cols, rows: term.rows });
      const ro = new ResizeObserver(() => {
        fit.fit();
        s.ctl({ t: 'term.size', cols: term.cols, rows: term.rows });
      });
      ro.observe(box.current!);
      term.focus();
      cleanup = () => {
        ro.disconnect();
        reopen.dispose();
        s.removeEventListener('termdata', onData);
        s.removeEventListener('term.ok', onOk);
        s.removeEventListener('term.exit', onExit);
        s.removeEventListener('term.err', onErr);
        term.dispose();
      };
    })().catch(() => {
      if (!disposed) { setState('error'); setProblem('终端组件加载失败，请重新打开窗口'); }
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [hello]);

  const stateRef = useRef(state);
  stateRef.current = state;

  const zoom = (d: number) => {
    const f = Math.max(10, Math.min(26, font + d));
    setFont(f);
    localStorage.setItem('wpr.termFont', String(f));
    if (termRef.current) {
      termRef.current.options.fontSize = f;
      fitRef.current?.fit();
      s.ctl({ t: 'term.size', cols: termRef.current.cols, rows: termRef.current.rows });
    }
  };

  const host = hello?.host;
  return (
    <div class="term-view night" data-theme="dark">
      <div class="term-bar">
        <div class="row" style={{ gap: 10, minWidth: 0 }}>
          <Mark size={24} />
          <Icon name="terminal" size="sm" />
          <span class="ellipsis">{host?.name || fmtId(s.hostId)}</span>
          {host?.os && <span class="small dim">{OS[host.os] || host.os}</span>}
          <span class="small dim mono">{fmtId(s.hostId)}</span>
        </div>
        <div class="row" style={{ gap: 6 }}>
          <span class="small row" style={{ gap: 6 }} title="网络往返延迟">
            <span class={`lamp ${rtt < 40 ? 'on' : rtt < 120 ? 'wait' : 'off'}`} />
            {rtt ? `${rtt} ms` : '…'} · {s.stats.path || 'P2P'}
          </span>
          <button class="btn sm" title="缩小字号" onClick={() => zoom(-1)}>
            A−
          </button>
          <button class="btn sm" title="放大字号" onClick={() => zoom(1)}>
            A+
          </button>
          {hello?.caps?.files && (
            <button class={`btn sm ${files ? 'active' : ''}`} onClick={() => setFiles(!files)}>
              <Icon name="folder" size="sm" /> 文件
            </button>
          )}
          <button class="btn danger sm" onClick={onLeave}>
            <Icon name="exit" size="sm" /> 断开
          </button>
        </div>
      </div>
      {state === 'starting' && <div class="small dim" role="status">正在等待被控端打开终端…</div>}
      {state === 'error' && <div class="term-msg" role="alert">{problem}</div>}
      <div class="term-body">
        {state === 'denied' ? (
          <div class="term-msg">对方关闭了"允许远程终端"，或系统不支持。可在对方设备的设置中开启。</div>
        ) : (
          <div ref={box} class="term-host" />
        )}
        {files && (
          <div class="term-files">
            <FilesPanel s={s} />
          </div>
        )}
      </div>
    </div>
  );
}
