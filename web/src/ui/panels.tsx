import { useEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import { RemoteSession } from '../net/session.ts';
import * as P from '../input/proto.ts';
import { Icon } from './icons.tsx';
import { Check, toast, FpsPicker } from './common.tsx';
import { QUALITY, ViewPrefs } from '../store.ts';

const Panel = ({ title, children, wide }: { title: string; children: any; wide?: boolean }) => (
  <div class="pop scroll" style={{ width: '100%', overflow: 'auto' }}>
    <h3>{title}</h3>
    {children}
  </div>
);

// ------------------------------------------------------------------ display / quality
export function DisplayPanel({ s, hello, prefs, setPrefs, onReselect, onClose, onFit, video }: { onFit?: () => void; video: RefObject<HTMLVideoElement>; s: RemoteSession; hello: any; prefs: ViewPrefs; setPrefs: (p: Partial<ViewPrefs>) => void; onReselect: (region?: string) => void; onClose: () => void }) {
  const [region, setRegion] = useState(s.relayId);
  const sites = s.systemRelays ? s.sig.welcome?.relays || [] : [];
  const v = s.vstate;
  const displays: any[] = hello?.displays || [];
  const { res, fps, kbps, codec } = s.stats;
  const frame = video.current;
  const received = frame && frame.readyState >= 2 && frame.videoWidth ? `${frame.videoWidth}×${frame.videoHeight}` : res;
  return (
    <section class="pop scroll display-panel" aria-label="画面与画质">
      <header class="display-heading">
        <h3>画面与画质</h3>
        <div class="row">
          {onFit && <button type="button" class="btn sm" onClick={onFit}>完整桌面</button>}
          <button type="button" class="btn ghost sm icon-only" aria-label="关闭画面面板" onClick={onClose}><Icon variant="vector" name="close" size="sm" /></button>
        </div>
      </header>
      {displays.length > 1 && <label class="display-field">显示器
        <select class="input" value={v?.display} onChange={e => s.setVideo({ display: Number(e.currentTarget.value) })}>
          {displays.map((d, i) => <option key={d.id} value={d.id}>{i + 1}. {d.name}</option>)}
        </select>
      </label>}
      <div class="display-columns">
        <label class="display-field">画质
          <select class="input" value={prefs.quality} onChange={e => setPrefs({ quality: e.currentTarget.value as ViewPrefs['quality'] })}>
            {(Object.keys(QUALITY) as ViewPrefs['quality'][]).map(q => <option key={q} value={q}>{QUALITY[q].label}</option>)}
          </select>
        </label>
        <label class="display-field">显示方式
          <select class="input" value={prefs.scale} onChange={e => setPrefs({ scale: e.currentTarget.value as ViewPrefs['scale'] })}>
            <option value="fit">适应窗口</option><option value="cover">等比铺满</option>
            <option value="1:1">原始像素</option><option value="stretch">拉伸铺满</option>
          </select>
        </label>
      </div>
      {prefs.quality !== 'text' && <div class="display-priority">
        <div class="seg" role="group" aria-label="动态画质策略">
          {([true, false] as const).map(lock => (
            <button key={String(lock)} class={(prefs.motionClarity !== false) === lock ? 'on' : ''}
              aria-pressed={(prefs.motionClarity !== false) === lock}
              onClick={() => setPrefs({ motionClarity: lock })}>{lock ? '动态清晰' : '流畅优先'}</button>
          ))}
        </div>
        <span class="small dim">{prefs.motionClarity !== false
          ? '快速移动时保持画面尺寸，带宽不足时先降帧率。'
          : '优先追随刷新率，自动画质可按负载调整分辨率。'}</span>
      </div>}
      <div class="display-field">帧率上限
        <FpsPicker value={prefs.fps} onChange={fps => setPrefs({ fps })} />
        {prefs.quality === 'text' && <span class="small dim">文字优先最高 30 FPS</span>}
      </div>
      <div class="display-field">GPU 锐化
        <div class="seg" role="group" aria-label="GPU 锐化">
          {([['off', '关'], ['std', '标准'], ['high', '超清']] as const).map(([mode, label]) => (
            <button key={mode} type="button" class={(prefs.sharpen ?? 'off') === mode ? 'on' : ''} aria-pressed={(prefs.sharpen ?? 'off') === mode} onClick={() => setPrefs({ sharpen: mode })}>{label}</button>
          ))}
        </div>
        <span class="small dim">关闭锐化可减少一次 GPU 绘制。</span>
      </div>
      <div class="display-columns display-sliders">
        <label class="display-field" for="remote-bitrate"><span>码率上限 <b>{prefs.maxKbps ? prefs.maxKbps / 1000 + ' Mbps' : '自动'}</b></span>
          <input id="remote-bitrate" type="range" min={0} max={200} step={2} value={prefs.maxKbps / 1000} style={{ '--v': prefs.maxKbps / 200000 }}
            onInput={e => setPrefs({ maxKbps: Number(e.currentTarget.value) * 1000 })} />
        </label>
        <div class="display-field"><div class="display-brightness"><label for="remote-luminance">观看亮度 <b>{prefs.brightness}%</b></label>
          {prefs.brightness !== 100 && <button type="button" class="display-reset" aria-label="恢复默认亮度" title="恢复默认亮度" onClick={() => setPrefs({ brightness: 100 })}><Icon variant="vector" name="refresh" size="sm" /></button>}
          </div>
          <input id="remote-luminance" type="range" min={50} max={120} step={5} value={prefs.brightness} style={{ '--v': (prefs.brightness - 50) / 70 }}
            onInput={e => setPrefs({ brightness: Number(e.currentTarget.value) })} />
        </div>
      </div>
      <div class="display-options">
        {!s.viewOnly && !!hello?.caps?.matchRes && <Check label="匹配被控分辨率" checked={prefs.matchRes !== false} onChange={on => setPrefs({ matchRes: on })} />}
        {!s.viewOnly && <Check label="本地光标" checked={prefs.cursor === 'local'} onChange={on => setPrefs({ cursor: on ? 'local' : 'embed' })} />}
        <Check label="远程声音" checked={prefs.audio} onChange={on => setPrefs({ audio: on })} />
      </div>
      <footer class="display-foot">
        <div class="display-readout">
          <span>{received ? `实收 ${received}` : '等待首帧'}{received && fps != null && kbps != null && ` · ${fps} FPS · ${(kbps / 1000).toFixed(1)} Mbps`}</span>
          {v?.fps > 0 && <span>编码目标 {s.hstats.motionFps || v.fps} FPS{v.codec || codec ? ` · ${v.codec || codec}` : ''}</span>}
          {s.hstats.colorMode && <span>{s.hstats.colorMode === 'hdr-sdr' ? 'HDR → SDR · GPU 色调映射' : s.hstats.colorMode === 'system-sdr' ? 'HDR 显示器 · 系统 SDR 采集' : 'SDR · BT.709'}</span>}
        </div>
        <div class="route-info"><span class="ellipsis">{s.stats.path || '正在检测线路'}</span>
          {s.stats.rtt != null && <b>{s.stats.rtt} ms</b>}
          <button type="button" class="btn sm ghost" onClick={() => s.refreshPicture()}>刷新画面</button></div>
        <div class="display-actions">
          {sites.length > 0 && <select aria-label="中继线路" class="input" value={region} onChange={e => setRegion(e.currentTarget.value)}>
            <option value="">自动选线</option>
            {sites.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
          </select>}
          <button type="button" class="btn sm" title="断开后重新建立连接" onClick={() => onReselect(region)}>重新选线连接</button>
        </div>
        {region && <span class="small dim">本次重连将通过所选中继，恢复自动选线可再次尝试直连。</span>}
      </footer>
    </section>
  );
}

// ------------------------------------------------------------------ shortcut keys
const COMBOS: { label: string; keys: string[] }[] = [
  { label: 'Ctrl+Alt+Del', keys: ['ControlLeft', 'AltLeft', 'Delete'] },
  { label: 'Win', keys: ['MetaLeft'] },
  { label: 'Alt+Tab', keys: ['AltLeft', 'Tab'] },
  { label: 'Win+D 桌面', keys: ['MetaLeft', 'KeyD'] },
  { label: 'Win+E 资源管理器', keys: ['MetaLeft', 'KeyE'] },
  { label: 'Win+R 运行', keys: ['MetaLeft', 'KeyR'] },
  { label: 'Ctrl+Shift+Esc 任务管理器', keys: ['ControlLeft', 'ShiftLeft', 'Escape'] },
  { label: 'Alt+F4', keys: ['AltLeft', 'F4'] },
  { label: 'PrtSc 截图', keys: ['PrintScreen'] },
  { label: '⌘+Space 聚焦', keys: ['MetaLeft', 'Space'] },
  { label: '⌘+Tab', keys: ['MetaLeft', 'Tab'] },
  { label: '⌘+Q 退出', keys: ['MetaLeft', 'KeyQ'] },
  { label: 'Esc', keys: ['Escape'] },
  { label: 'F11', keys: ['F11'] },
];

export function KeysPanel({ s }: { s: RemoteSession }) {
  const [txt, setTxt] = useState('');
  return (
    <Panel title="快捷键">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 6 }}>
        {COMBOS.map((c) => (
          <button class="btn" onClick={() => s.input(P.combo(c.keys))}>
            {c.label}
          </button>
        ))}
      </div>
      <div class="field" style={{ marginTop: 12 }}>
        <label>发送文字（支持中文，直接输入到对方光标处）</label>
        <div class="row">
          <input class="input grow" value={txt} onInput={(e) => setTxt((e.target as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && txt && (s.input(P.text(txt)), setTxt(''))} />
          <button class="btn primary" onClick={() => txt && (s.input(P.text(txt)), setTxt(''))}>
            发送
          </button>
        </div>
      </div>
      <button class="btn wide" onClick={() => s.input(P.releaseAll())}>
        松开所有按键（按键卡住时用）
      </button>
    </Panel>
  );
}

// ------------------------------------------------------------------ files
interface Ent {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
}
let xidSeq = 1;
const fmtSize = (n: number) => (n < 1024 ? n + ' B' : n < 1 << 20 ? (n / 1024).toFixed(1) + ' KB' : n < 1 << 30 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB');

interface Xfer {
  xid: number;
  name: string;
  size: number;
  done: number;
  dir: 'up' | 'down';
  state: 'run' | 'ok' | 'err';
}

export function FilesPanel({ s }: { s: RemoteSession }) {
  const [path, setPath] = useState('');
  const [ents, setEnts] = useState<Ent[]>([]);
  const [roots, setRoots] = useState<string[]>([]);
  const [sep, setSep] = useState('/');
  const [parent, setParent] = useState('');
  const [xfers, setXfers] = useState<Xfer[]>([]);
  const downs = useRef(new Map<number, { chunks: Uint8Array[]; name: string; size: number; got: number; writer?: any }>());
  const ups = useRef(new Map<number, File>());
  const fileInput = useRef<HTMLInputElement>(null);

  const upd = (xid: number, patch: Partial<Xfer>) => setXfers((l) => l.map((x) => (x.xid === xid ? { ...x, ...patch } : x)));
  const list = (p: string) => s.ctl({ t: 'fs.list', path: p });

  useEffect(() => {
    const on = (t: string, f: (m: any) => void) => {
      const h = (e: any) => f(e.detail);
      s.addEventListener(t, h);
      return () => s.removeEventListener(t, h);
    };
    const offs = [
      on('fs.list', (m) => {
        setPath(m.path);
        setEnts(m.entries || []);
        setRoots(m.roots || []);
        setSep(m.sep || '/');
        setParent(m.parent);
      }),
      on('fs.err', (m) => {
        toast('文件错误：' + m.err, 'err');
        if (m.xid) upd(m.xid, { state: 'err' });
      }),
      on('fs.begin', (m) => {
        const d = downs.current.get(m.xid);
        if (d) d.size = m.size;
        upd(m.xid, { size: m.size });
      }),
      on('filedata', (b: Uint8Array) => {
        const xid = new DataView(b.buffer, b.byteOffset).getUint32(0, true);
        const d = downs.current.get(xid);
        if (!d) return;
        const chunk = b.slice(4);
        d.got += chunk.length;
        if (d.writer) d.writer.write(chunk);
        else d.chunks.push(chunk);
        upd(xid, { done: d.got });
      }),
      on('fs.end', async (m) => {
        const d = downs.current.get(m.xid);
        if (!d) return;
        downs.current.delete(m.xid);
        if (d.writer) await d.writer.close();
        else {
          const url = URL.createObjectURL(new Blob(d.chunks as BlobPart[]));
          const a = document.createElement('a');
          a.href = url;
          a.download = d.name;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
        }
        upd(m.xid, { state: 'ok', done: d.got });
        toast('已下载 ' + d.name, 'ok');
      }),
      on('fs.ready', (m) => sendFile(m.xid)),
      on('fs.saved', (m) => {
        upd(m.xid, { state: 'ok' });
        toast('已发送到对方：' + m.path, 'ok');
        list(path);
      }),
    ];
    list('');
    return () => offs.forEach((f) => f());
  }, [s]);

  const download = async (e: Ent) => {
    const xid = xidSeq++;
    const full = path + (path.endsWith(sep) ? '' : sep) + e.name;
    const rec: any = { chunks: [], name: e.name, size: e.size, got: 0 };
    // Stream large files straight to disk where the File System Access API exists.
    if (e.size > 200 << 20 && (window as any).showSaveFilePicker) {
      try {
        const h = await (window as any).showSaveFilePicker({ suggestedName: e.name });
        rec.writer = await h.createWritable();
      } catch {
        return;
      }
    }
    downs.current.set(xid, rec);
    setXfers((l) => [{ xid, name: e.name, size: e.size, done: 0, dir: 'down' as const, state: 'run' as const }, ...l].slice(0, 20));
    s.ctl({ t: 'fs.get', xid, path: full });
  };

  const upload = (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      const xid = xidSeq++;
      ups.current.set(xid, f);
      setXfers((l) => [{ xid, name: f.name, size: f.size, done: 0, dir: 'up' as const, state: 'run' as const }, ...l].slice(0, 20));
      s.ctl({ t: 'fs.put', xid, name: f.name, size: f.size, dir: path });
    }
  };

  const sendFile = async (xid: number) => {
    const f = ups.current.get(xid);
    const ch = s.ch.file;
    if (!f || !ch) return;
    ups.current.delete(xid);
    const CH = 60 << 10;
    let off = 0;
    ch.bufferedAmountLowThreshold = 2 << 20;
    while (off < f.size) {
      if (ch.bufferedAmount > 8 << 20) {
        await new Promise<void>((r) => {
          const done = () => (ch.removeEventListener('bufferedamountlow', done), r());
          ch.addEventListener('bufferedamountlow', done);
        });
      }
      const part = new Uint8Array(await f.slice(off, off + CH).arrayBuffer());
      const pkt = new Uint8Array(4 + part.length);
      new DataView(pkt.buffer).setUint32(0, xid, true);
      pkt.set(part, 4);
      if (ch.readyState !== 'open') return upd(xid, { state: 'err' });
      ch.send(pkt);
      off += part.length;
      upd(xid, { done: off });
    }
  };

  return (
    <div
      class="pop"
      style={{ width: '100%', display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 120px)' }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer?.files.length) upload(e.dataTransfer.files);
      }}
    >
      <h3>文件传输 · 拖拽文件到这里发送</h3>
      <div class="row wrap" style={{ marginBottom: 8 }}>
        <button class="btn icon-only" title="上一级" onClick={() => list(parent)}>
          ↑
        </button>
        <input class="input grow mono small" value={path} onKeyDown={(e) => e.key === 'Enter' && list((e.target as HTMLInputElement).value)} />
        <button class="btn primary" onClick={() => fileInput.current?.click()}>
          <Icon variant="vector" name="plus" size="sm" /> 上传
        </button>
        <input ref={fileInput} type="file" multiple class="hidden" onChange={(e) => (e.target as HTMLInputElement).files && upload((e.target as HTMLInputElement).files!)} />
      </div>
      <div class="row wrap small" style={{ gap: 4, marginBottom: 6 }}>
        {roots.map((r) => (
          <button class="btn sm" onClick={() => list(r)}>
            {r.split(/[\\/]/).filter(Boolean).pop() || r}
          </button>
        ))}
      </div>
      <div class="scroll file-list" style={{ flex: 1, minHeight: 160 }}>
        {ents.map((e) => (
          <div class={`row between file-row ${e.dir ? 'is-dir' : ''}`} onDblClick={() => e.dir && list(path + (path.endsWith(sep) ? '' : sep) + e.name)} onClick={() => e.dir && list(path + (path.endsWith(sep) ? '' : sep) + e.name)}>
            <span class="row" style={{ gap: 8, minWidth: 0 }}>
              <Icon variant="vector" name={e.dir ? 'folder' : 'file'} size="sm" />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.name}</span>
            </span>
            {!e.dir && (
              <span class="row small" style={{ gap: 8 }}>
                <span class="dim">{fmtSize(e.size)}</span>
                <button class="btn sm" onClick={(ev) => (ev.stopPropagation(), download(e))}>
                  下载
                </button>
              </span>
            )}
          </div>
        ))}
      </div>
      {xfers.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {xfers.slice(0, 4).map((x) => (
            <div class="small" style={{ marginBottom: 4 }}>
              <div class="row between">
                <span>
                  {x.dir === 'up' ? '↑' : '↓'} {x.name}
                </span>
                <span class="dim">{x.state === 'ok' ? '完成' : x.state === 'err' ? '失败' : fmtSize(x.done) + ' / ' + fmtSize(x.size)}</span>
              </div>
              <div class="progress">
                <i style={{ width: (x.size ? Math.min(100, (x.done / x.size) * 100) : x.state === 'ok' ? 100 : 0) + '%' }} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ terminal
export function TermPanel({ s }: { s: RemoteSession }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      await import('@xterm/xterm/css/xterm.css');
      if (disposed) return;
      const term = new Terminal({ fontFamily: "'Fusion Pixel', Menlo, monospace", fontSize: 14, cursorBlink: true, theme: { background: '#15130f', foreground: '#f3ead8', cursor: '#7e9e76', selectionBackground: '#62825c' } });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(box.current!);
      fit.fit();
      const te = new TextEncoder();
      term.onData((d) => s.termSend(te.encode(d)));
      const onData = (e: any) => term.write(e.detail);
      const onExit = () => term.write('\r\n\x1b[33m[会话已结束]\x1b[0m\r\n');
      s.addEventListener('termdata', onData);
      s.addEventListener('term.exit', onExit);
      s.ctl({ t: 'term.open', cols: term.cols, rows: term.rows });
      const ro = new ResizeObserver(() => {
        fit.fit();
        s.ctl({ t: 'term.size', cols: term.cols, rows: term.rows });
      });
      ro.observe(box.current!);
      term.focus();
      cleanup = () => {
        ro.disconnect();
        s.removeEventListener('termdata', onData);
        s.removeEventListener('term.exit', onExit);
        term.dispose();
      };
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [s]);
  return (
    <div class="pop" style={{ width: '100%' }}>
      <h3>远程终端 · 会话保留，关闭面板后可继续</h3>
      <div ref={box} style={{ height: 'min(460px, 55vh)', background: '#15130f', padding: 6 }} />
    </div>
  );
}

// ------------------------------------------------------------------ chat
const chatLog: { me: boolean; text: string; at: number }[] = [];
export function ChatPanel({ s }: { s: RemoteSession }) {
  const [, force] = useState(0);
  const [txt, setTxt] = useState('');
  useEffect(() => {
    const h = (e: any) => {
      chatLog.push({ me: false, text: e.detail.text, at: Date.now() });
      force((n) => n + 1);
    };
    s.addEventListener('chat', h);
    return () => s.removeEventListener('chat', h);
  }, [s]);
  const send = () => {
    if (!txt.trim()) return;
    s.ctl({ t: 'chat', text: txt });
    chatLog.push({ me: true, text: txt, at: Date.now() });
    setTxt('');
  };
  return (
    <Panel title="消息（对方桌面会弹出提示）">
      <div class="scroll" style={{ maxHeight: 240, marginBottom: 8 }}>
        {chatLog.length === 0 && <div class="dim small">还没有消息</div>}
        {chatLog.map((m) => (
          <div class={`chat-line ${m.me ? 'me' : ''}`}>
            <span class="small who">{m.me ? '我' : '对方'}</span>
            <span class="said">{m.text}</span>
          </div>
        ))}
      </div>
      <div class="row">
        <input class="input grow" value={txt} onInput={(e) => setTxt((e.target as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && send()} placeholder="输入消息，回车发送" />
        <button class="btn primary" onClick={send}>
          发送
        </button>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------ privacy / power
export function PowerPanel({ s, privacy, block, caps }: { s: RemoteSession; privacy: boolean; block: boolean; caps: any }) {
  const power = (a: number, name: string) => confirm(`确定要让对方设备${name}吗？`) && s.ctl({ t: 'power', action: a });
  return (
    <Panel title="隐私与电源">
      <div class="col">
        <button class={`btn ${privacy ? 'active' : ''}`} onClick={() => s.ctl({ t: 'privacy', on: !privacy })}>
          <Icon variant="vector" name="shield" size="sm" /> {privacy ? '关闭隐私屏' : '开启隐私屏（对方屏幕黑屏，你仍可看到）'}
        </button>
        <button class={`btn ${block ? 'active' : ''}`} onClick={() => s.ctl({ t: 'block', on: !block })}>
          <Icon variant="vector" name="lock" size="sm" /> {block ? '恢复对方键鼠' : '禁用对方本地键鼠'}
        </button>
        {caps.power && (
          <div class="row wrap" style={{ marginTop: 6 }}>
            <button class="btn" onClick={() => s.ctl({ t: 'power', action: 0 })}>
              锁屏
            </button>
            <button class="btn" onClick={() => power(4, '睡眠')}>
              睡眠
            </button>
            <button class="btn" onClick={() => power(1, '注销')}>
              注销
            </button>
            <button class="btn danger" onClick={() => power(2, '重启')}>
              重启
            </button>
            <button class="btn danger" onClick={() => power(3, '关机')}>
              关机
            </button>
          </div>
        )}
        <button class="btn" onClick={() => s.input(P.combo(['ControlLeft', 'AltLeft', 'Delete']))}>
          发送 Ctrl+Alt+Del
        </button>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------ more: record / screenshot / pair / stats
export function MorePanel({ s, video, showStats, setShowStats, canPair }: { s: RemoteSession; video: RefObject<HTMLVideoElement | null>; showStats: boolean; setShowStats: (v: boolean) => void; canPair: boolean }) {
  const [rec, setRec] = useState<MediaRecorder | null>((window as any).__wprRec || null);
  const shot = () => {
    const v = video.current!;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d')!.drawImage(v, 0, 0);
    c.toBlob((b) => {
      if (!b) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = `warmpixel-${Date.now()}.png`;
      a.click();
    });
  };
  const record = () => {
    if (rec) {
      rec.stop();
      (window as any).__wprRec = null;
      setRec(null);
      return;
    }
    const chunks: Blob[] = [];
    const mime = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
    const r = new MediaRecorder(s.stream, mime ? { mimeType: mime, videoBitsPerSecond: 12_000_000 } : undefined);
    r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    r.onstop = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(chunks, { type: r.mimeType }));
      a.download = `warmpixel-${Date.now()}.${r.mimeType.includes('mp4') ? 'mp4' : 'webm'}`;
      a.click();
    };
    r.start(1000);
    (window as any).__wprRec = r;
    setRec(r);
    toast('开始录制');
  };
  return (
    <Panel title="会话工具">
      <div class="col">
        <button class="btn" onClick={shot}>
          <Icon variant="vector" name="eye" size="sm" /> 保存截图
        </button>
        <button class={`btn ${rec ? 'danger' : ''}`} onClick={record}>
          <Icon variant="vector" name="disc" size="sm" /> {rec ? '停止录制并保存' : '录制远程画面'}
        </button>
        <button class={`btn ${showStats ? 'active' : ''}`} onClick={() => setShowStats(!showStats)}>
          <Icon variant="vector" name="chart" size="sm" /> 性能浮层 <kbd>Ctrl + Alt + F3</kbd>
        </button>
        {canPair && (
          <button class="btn primary" onClick={() => s.ctl({ t: 'pair', name: localStorage.getItem('wpr.name') || navigator.platform })}>
            <Icon variant="vector" name="lock" size="sm" /> 记住这台设备
          </button>
        )}
        <div class="small dim">连接用时 {(s.connectMs / 1000).toFixed(2)} 秒 · {({ pair: '已配对', temp: '临时验证码', perm: '安全密码', acct: '账号验证', ask: '手动授权' } as Record<string, string>)[s.authKind.split(':')[0]] || '已验证'}</div>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------ performance overlay
// Keep history local to this overlay. Four paths update once a second.
const HIST = 24;
function Spark({ label, value, unit, data, tone, max = 1 }: {
  label: string; value: string; unit: string; data: number[]; tone: string; max?: number
}) {
  const top = Math.max(max, ...data, 1);
  const points = data.map((v, i) => `${3 * (HIST - data.length + i)},${18 - 16 * v / top}`).join(' ');
  return <div class={`hud-cell ${tone}`}>
    <div class="hud-k">{label}</div>
    <div class="hud-v">{value}<small>{unit}</small></div>
    <svg viewBox="0 0 69 20" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={`${3 * (HIST - data.length)},20 ${points} 69,20`} opacity=".12" fill="currentColor" />
      <polyline points={points} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
    </svg>
  </div>;
}

export function StatsOverlay({ s, stats, hello, onSettings, onClose }: {
  s: RemoteSession; stats: any; hello: any; onSettings: () => void; onClose: () => void
}) {
  const [expanded, setExpanded] = useState(false);
  const history = useRef<{ last?: object; samples: number[][] }>({ samples: [] });
  const { rtt, fps, kbps, lossPct: loss } = stats;
  const h = s.hstats || {}, v = s.vstate || {};
  const target = h.motionFps || v.fps || 60;
  const samples = history.current.samples;
  if (history.current.last !== stats && rtt != null) {
    history.current.last = stats;
    samples.push([rtt, fps || 0, (kbps || 0) / 1000, loss || 0]);
    if (samples.length > HIST) samples.shift();
  }
  const quiet = stats.picture === 'quiet';
  const congested = h.queueMs >= 35 || loss >= 2;
  const transport = stats.relayTransport ? ` · ${stats.relayTransport}` : '';
  const res = stats.res || (v.w && v.h ? `${v.w}×${v.h}` : '等待首帧');
  const ms = (n?: number) => n == null ? '—' : `${n.toFixed(1)} ms`;
  const rate = (n?: number) => n ? `${(n / 1000).toFixed(1)} Mbps` : '—';
  const rows = [
    ['采集到显示', stats.captureToDisplayMs != null ? ms(stats.captureToDisplayMs) : stats.e2eMs != null ? `估算 ${ms(stats.e2eMs)}` : '—'],
    ['编码 · 采集到发出', `${ms(stats.hostEncMs)} / ${ms(stats.hostMs)}`],
    ['写入 RTP · 本秒丢帧', `${ms(h.sendMs)} / ${h.queueDrops ?? 0} 帧`],
    ['解码 · 接收缓冲', `${ms(stats.decodeMs)} / ${ms(stats.jitterMs)}`],
    ['基础 RTT · 额外延迟', `${ms(h.baseRtt || undefined)} / ${ms(h.queueMs)}`],
    ['编码目标 · 带宽估计', `${rate(h.target || v.kbps)} / ${rate(h.rawBwe ?? stats.bwe)}`],
    ['本次卡顿', `${stats.freeze ?? 0} 次`],
  ];
  return <aside class="ui-layer pop hud" aria-label="会话性能">
    <div class="hud-head">
      <i class={congested || rtt >= 150 ? 'warn' : ''} />
      <strong class="ellipsis">{hello?.host?.name || '远程设备'}</strong>
      <span class="ellipsis">{stats.path || '正在选线'}{transport}</span>
      <button aria-label="关闭性能浮层" onClick={onClose}><Icon variant="vector" name="close" size="sm" /></button>
    </div>
    <div class="hud-grid">
      <Spark label={stats.rttSource === 'SCTP' ? '控制往返' : '网络往返'} value={String(rtt ?? '—')} unit="ms" data={samples.map(v => v[0])} max={60} tone={rtt >= 150 ? 'bad' : rtt >= 60 ? 'warn' : ''} />
      <Spark label="解码帧率" value={String(fps ?? '—')} unit="fps" data={samples.map(v => v[1])} max={target} tone={quiet || fps >= target * 0.7 ? 'cool' : 'warn'} />
      <Spark label="接收码率" value={kbps == null ? '—' : (kbps / 1000).toFixed(1)} unit="Mbps" data={samples.map(v => v[2])} tone="cool" />
      <Spark label="丢包" value={String(loss ?? '—')} unit="%" data={samples.map(v => v[3])} max={5} tone={loss >= 5 ? 'bad' : loss >= 1 ? 'warn' : ''} />
    </div>
    <div class="hud-foot">
      <span>{res} · {stats.codec || v.codec || '—'}</span>
      <span>{quiet ? '静止' : stats.picture === 'recovering' ? '恢复中' : `目标 ${target} fps`}</span>
      <button onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>{expanded ? '收起' : '详情'}<Icon variant="vector" name="up" size="sm" /></button>
    </div>
    {expanded && <div class="hud-rows">
      {rows.map(([label, value]) => <div key={label}><span>{label}</span><b>{value}</b></div>)}
      <button class="hud-settings" onClick={onSettings}>{congested ? '检测到拥塞 · 调整画质与线路' : '画质与线路设置'} <span>›</span></button>
    </div>}
  </aside>;
}
