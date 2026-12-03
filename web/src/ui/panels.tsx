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
export function DisplayPanel({ s, hello, prefs, setPrefs, onReselect, onClose, onFit, video }: { onFit?: () => void; video: RefObject<HTMLVideoElement>; s: RemoteSession; hello: any; prefs: ViewPrefs; setPrefs: (p: Partial<ViewPrefs>) => void; onReselect: () => void; onClose: () => void }) {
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
          <button type="button" class="btn ghost sm icon-only" aria-label="关闭画面面板" onClick={onClose}><Icon name="close" size="sm" /></button>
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
            <option value="fit">适应窗口</option><option value="cover">等比铺满（裁边）</option>
            <option value="1:1">原始像素</option><option value="stretch">拉伸（改变比例）</option>
          </select>
        </label>
      </div>
      <div class="display-field">帧率上限
        <FpsPicker value={prefs.fps} onChange={fps => setPrefs({ fps })} />
        {prefs.quality === 'text' && <span class="small dim">文字优先最高 30 FPS</span>}
      </div>
      <div class="display-columns display-sliders">
        <label class="display-field" for="remote-bitrate"><span>码率上限 <b>{prefs.maxKbps ? prefs.maxKbps / 1000 + ' Mbps' : '自动'}</b></span>
          <input id="remote-bitrate" type="range" min={0} max={200} step={2} value={prefs.maxKbps / 1000} style={{ '--v': prefs.maxKbps / 200000 }}
            onInput={e => setPrefs({ maxKbps: Number(e.currentTarget.value) * 1000 })} />
        </label>
        <div class="display-field"><div class="display-brightness"><label for="remote-luminance">观看亮度 <b>{prefs.brightness}%</b></label>
          {prefs.brightness !== 100 && <button type="button" class="display-reset" aria-label="恢复默认亮度" title="恢复默认亮度" onClick={() => setPrefs({ brightness: 100 })}><Icon name="refresh" size="sm" /></button>}
          </div>
          <input id="remote-luminance" type="range" min={50} max={120} step={5} value={prefs.brightness} style={{ '--v': (prefs.brightness - 50) / 70 }}
            onInput={e => setPrefs({ brightness: Number(e.currentTarget.value) })} />
        </div>
      </div>
      <div class="display-options">
        {!s.viewOnly && <Check label="本地绘制鼠标" checked={prefs.cursor === 'local'} onChange={on => setPrefs({ cursor: on ? 'local' : 'embed' })} />}
        <Check label="远程声音" checked={prefs.audio} onChange={on => setPrefs({ audio: on })} />
      </div>
      <footer class="display-foot">
        <div class="display-readout">
          <span>{received ? `实收 ${received}` : '等待首帧'}{received && fps != null && kbps != null && ` · ${fps} FPS · ${(kbps / 1000).toFixed(1)} Mbps`}</span>
          {v?.fps > 0 && <span>编码目标 {v.fps} FPS{v.codec || codec ? ` · ${v.codec || codec}` : ''}</span>}
          {s.hstats.colorMode && <span>{s.hstats.colorMode === 'hdr-sdr' ? 'HDR → SDR · GPU 色调映射' : s.hstats.colorMode === 'system-sdr' ? 'HDR 显示器 · 系统 SDR 采集' : 'SDR · BT.709'}</span>}
        </div>
        <div class="display-actions"><button type="button" class="btn sm" onClick={() => s.refreshPicture()}>刷新画面</button>
          <button type="button" class="btn sm" title="断开当前会话并重新探测可用线路" onClick={onReselect}>重新选线连接</button></div>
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
          <Icon name="plus" size="sm" /> 上传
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
              <Icon name={e.dir ? 'folder' : 'file'} size="sm" />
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
          <Icon name="shield" size="sm" /> {privacy ? '关闭隐私屏' : '开启隐私屏（对方屏幕黑屏，你仍可看到）'}
        </button>
        <button class={`btn ${block ? 'active' : ''}`} onClick={() => s.ctl({ t: 'block', on: !block })}>
          <Icon name="lock" size="sm" /> {block ? '恢复对方键鼠' : '禁用对方本地键鼠'}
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
    <Panel title="更多">
      <div class="col">
        <button class="btn" onClick={shot}>
          <Icon name="eye" size="sm" /> 截图
        </button>
        <button class={`btn ${rec ? 'danger' : ''}`} onClick={record}>
          <Icon name="disc" size="sm" /> {rec ? '停止录制并保存' : '录制远程画面'}
        </button>
        <button class={`btn ${showStats ? 'active' : ''}`} onClick={() => setShowStats(!showStats)}>
          <Icon name="chart" size="sm" /> 性能浮层（Ctrl+Alt+F3）
        </button>
        {canPair && (
          <button class="btn primary" onClick={() => s.ctl({ t: 'pair', name: localStorage.getItem('wpr.name') || navigator.platform })}>
            记住这台设备（以后免密直连）
          </button>
        )}
        <div class="small dim">连接耗时 {Math.round(s.connectMs)} ms · 验证方式 {s.authKind.split(':')[0]}</div>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------ performance overlay
// A pixel HUD. Stats arrive at 1 Hz; sparklines are plain DOM bars re-rendered on
// that tick only — nothing runs per frame.
const HIST = 24;
type Hist = Record<'rtt' | 'fps' | 'mbps' | 'loss', number[]>;
const hudHist: Hist = { rtt: [], fps: [], mbps: [], loss: [] };
let hudLast: any = null;
let hudSess: RemoteSession | null = null;

function Spark({ label, value, unit, data, tone, max }: { label: string; value: string; unit: string; data: number[]; tone: string; max?: number }) {
  const top = Math.max(max || 0, ...data, 1);
  return (
    <div class={`hud-cell ${tone}`}>
      <div class="hud-k">{label}</div>
      <div class="hud-v">
        {value}
        <small>{unit}</small>
      </div>
      <div class="spark">
        {Array.from({ length: HIST }, (_, i) => {
          const v = data[data.length - HIST + i];
          return <i key={i} style={v == null ? { height: 0 } : { height: Math.max(8, Math.round((v / top) * 8) * 12.5) + '%' }} />;
        })}
      </div>
    </div>
  );
}

export function StatsOverlay({ s, stats, hello }: { s: RemoteSession; stats: any; hello: any }) {
  const v = s.vstate || {};
  const x = s.stats as any;
  if (hudSess !== s) {
    hudSess = s;
    hudLast = null;
    (Object.keys(hudHist) as (keyof Hist)[]).forEach((k) => (hudHist[k] = []));
  }
  if (hudLast !== stats && stats && stats.rtt != null) {
    hudLast = stats;
    const push = (k: keyof Hist, n: number) => {
      hudHist[k].push(n);
      if (hudHist[k].length > HIST) hudHist[k].shift();
    };
    push('rtt', stats.rtt ?? 0);
    push('fps', stats.fps ?? 0);
    push('mbps', (stats.kbps || 0) / 1000);
    push('loss', stats.lossPct ?? 0);
  }
  const rows: [string, string][] = [
    ['画面', `${stats.codec || v.codec || '?'} · ${stats.res || `${v.w}×${v.h}`} · ${stats.fps ?? 0} fps`],
    ['网络延迟', `${stats.rtt ?? '?'} ms · ${stats.path || '…'}`],
    ['画面状态', ({ waiting: '等待首帧', moving: '正在更新', quiet: '本秒没有新画面', recovering: '正在请求新画面' } as Record<string,string>)[stats.picture] || '等待采样'],
    ['端到端', x.captureToDisplayMs != null ? `采集到显示 ${x.captureToDisplayMs} ms` : stats.e2eMs != null ? `≈ ${stats.e2eMs} ms` : '—'],
    ['被控编码', stats.hostEncMs != null ? `${stats.hostEncMs} ms · 采集→发出 ${stats.hostMs ?? '—'} ms` : '—'],
    ...(stats.hostMs != null && s.hstats?.sendMs != null ? [['发送队列', `写入 RTP ${s.hstats.sendMs.toFixed(1)} ms · 本秒丢弃 ${s.hstats.queueDrops || 0} 帧`] as [string, string]] : []),
    ['本机解码', stats.decodeMs != null ? `${stats.decodeMs} ms · 缓冲 ${stats.jitterMs ?? '—'} ms` : '—'],
    ['码率', `${((stats.kbps || 0) / 1000).toFixed(1)} / ${((s.hstats?.target ?? v.kbps ?? 0) / 1000).toFixed(1)} Mbps · 估计带宽 ${stats.bwe ? (stats.bwe / 1000).toFixed(1) + ' Mbps' : '—'}`],
    ['丢包', `${stats.lossPct ?? 0}% · 卡顿 ${stats.freeze ?? 0}`],
  ];
  const rtt = stats.rtt ?? 0;
  const loss = stats.lossPct ?? 0;
  const fps = stats.fps ?? 0;
  const target = v.fps || 60;
  return (
    <div class="ui-layer pop hud">
      <div class="row between hud-head">
        <span class="hud-host ellipsis">{hello?.host?.name || '远程设备'}</span>
        <span class="row" style={{ gap: 6 }}>
          <span class={`lamp ${rtt < 30 ? 'on' : rtt < 80 ? 'wait' : 'off'}`} />
          {stats.path || 'P2P'}
        </span>
      </div>
      <div class="hud-grid">
        <Spark label="延迟" value={String(rtt)} unit="ms" data={hudHist.rtt} max={60} tone={rtt < 30 ? 'ok' : rtt < 80 ? 'warn' : 'bad'} />
        <Spark label="帧率" value={String(fps)} unit="fps" data={hudHist.fps} max={target} tone={fps >= target * 0.8 ? 'ok' : fps >= target * 0.5 ? 'warn' : 'bad'} />
        <Spark label="码率" value={((stats.kbps || 0) / 1000).toFixed(1)} unit="Mbps" data={hudHist.mbps} tone="ok" />
        <Spark label="丢包" value={String(loss)} unit="%" data={hudHist.loss} max={5} tone={loss < 1 ? 'ok' : loss < 5 ? 'warn' : 'bad'} />
      </div>
      <div class="hud-rows">
        {rows.map(([k, val]) => (
          <div class="row" style={{ gap: 10 }}>
            <span class="dim" style={{ width: 64, flex: 'none' }}>
              {k}
            </span>
            <span>{val}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
