import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon, Mark } from './icons.tsx';
import { Check, FpsPicker, Modal, toast } from './common.tsx';
import { HeroScene } from './fx/HeroScene.tsx';
import { CodeInput, Decode, EmptyDevicesArt, GetAppArt, floatText } from './fx/bits.tsx';
import { stagger, takeReturning } from './fx/motion.ts';
import { resolvedTheme, setTheme, themePref, ThemePref } from './fx/theme.ts';
import { setSound, sfx, soundOn } from './fx/sound.ts';
import { Device, ViewPrefs, fmtId, loadDevices, removeDevice, savePrefs, syncAccount, syncDevices, upsertDevice } from '../store.ts';
import { useLocalCode } from './useLocalCode.ts';
import { api, events, isLocal, LocalState } from '../local.ts';
import { appUpdates, copyText, nativeShell } from '../native.ts';
import { Relays } from './Relays.tsx';
import { AccountModal } from './Account.tsx';
import { accountDevices, AccountDevice, loadAccount, tellHost } from '../net/account.ts';
import { AppUpdateBanner, AppUpdateRow, HostUpdateRow } from './Updates.tsx';
import type { Signal } from '../net/signal.ts';
import type { Credentials } from '../net/session.ts';

interface Props {
  sig: Signal | null;
  sigError: string;
  prefs: ViewPrefs;
  setPrefs: (p: ViewPrefs) => void;
  connect: (id: string, cred: Credentials, remember: boolean, mode?: '' | 'terminal' | 'view') => void;
  busy: string;
}

const DEVICE_ICON: Record<string, string> = { darwin: 'laptop', windows: 'windows', linux: 'linux', ios: 'phone', android: 'phone' };
const OS_LABEL: Record<string, string> = { darwin: 'macOS', windows: 'Windows', linux: 'Linux', ios: 'iOS', android: 'Android' };

let booted = false; // the logo assembles only on the very first paint of the app

function useTheme(): ['light' | 'dark', () => void] {
  const [t, setT] = useState(resolvedTheme());
  useEffect(() => {
    const f = () => setT(resolvedTheme());
    window.addEventListener('wpr-theme', f);
    return () => window.removeEventListener('wpr-theme', f);
  }, []);
  return [t, () => setTheme(t === 'dark' ? 'light' : 'dark')];
}

export function Home(p: Props) {
  const [devices, setDevices] = useState<Device[]>(loadDevices());
  const shell = nativeShell();
  const mobileApp = shell === 'android' || shell === 'ios';
  const localHost = isLocal();
  const [mobileTab, setMobileTab] = useState<'devices' | 'connect' | 'host'>(() => (devices.length === 0 ? 'connect' : 'devices'));
  const [online, setOnline] = useState<Record<string, boolean>>({});
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [remember, setRemember] = useState(true);
  const [settings, setSettings] = useState(false);
  const [acctOpen, setAcctOpen] = useState(false);
  const [acct, setAcct] = useState(loadAccount());
  const [acctDevs, setAcctDevs] = useState<AccountDevice[]>([]);
  const [selfId, setSelfId] = useState('');
  const devicesReady = useRef<Promise<Device[]>>(Promise.resolve(devices));

  useEffect(() => {
    const on = (e: any) => setDevices(e.detail);
    window.addEventListener('wpr-devices', on);
    devicesReady.current = syncDevices();
    return () => window.removeEventListener('wpr-devices', on);
  }, []);

  useEffect(() => {
    const on = (e: any) => setAcct(e.detail);
    window.addEventListener('wpr-account', on);
    if (localHost) {
      api<LocalState>('state')
        .then((s) => {
          if (s.id) setSelfId(s.id);
          const cur = loadAccount();
          if (cur && s.account?.user !== cur.user) {
            tellHost(cur).catch(() => {});
          }
        })
        .catch(() => {});
    }
    return () => window.removeEventListener('wpr-account', on);
  }, [localHost]);

  // Signed in: automatically sync all connected & account devices on login, startup,
  // foreground resume, network reconnect, and periodic polling.
  useEffect(() => {
    if (!acct) {
      setAcctDevs([]);
      return;
    }
    let alive = true;
    const syncAll = async () => {
      await devicesReady.current.catch(() => {});
      if (!alive) return;
      syncAccount().catch(() => {});
      accountDevices()
        .then((list) => alive && setAcctDevs(list))
        .catch(() => {});
    };
    if (localHost) {
      api<LocalState>('state')
        .then((s) => {
          if (s.id) setSelfId(s.id);
          if (s.account?.user !== acct.user) return tellHost(acct);
        })
        .catch(() => {});
    }
    void syncAll();
    const acctTimer = setInterval(() => accountDevices().then((list) => alive && setAcctDevs(list)).catch(() => {}), 15000);
    const vaultTimer = setInterval(() => syncAccount().catch(() => {}), 30000);
    const onResume = () => {
      if (!document.hidden) void syncAll();
    };
    const onOnline = () => void syncAll();
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('focus', onResume);
    window.addEventListener('online', onOnline);
    return () => {
      alive = false;
      clearInterval(acctTimer);
      clearInterval(vaultTimer);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('focus', onResume);
      window.removeEventListener('online', onOnline);
    };
  }, [acct?.user, acct?.token, localHost]);
  const pwRef = useRef<HTMLInputElement>(null);
  const [intro] = useState(() => (takeReturning() ? 'from-session' : booted ? '' : ((booted = true), 'boot')));
  const [theme, toggleTheme] = useTheme();
  const [favPop, setFavPop] = useState('');

  useEffect(() => {
    if (!p.sig || devices.length === 0) return;
    const ids = devices.map((d) => d.id);
    const tick = () => p.sig!.query(ids).then(setOnline);
    tick();
    const t = setInterval(tick, 15000);
    return () => clearInterval(t);
  }, [p.sig, devices.length]);

  const [watch, setWatch] = useState(false);
  const digits = code.replace(/\D/g, '');
  const go = (ask = false, mode: '' | 'terminal' | 'view' = watch ? 'view' : '') => {
    if (digits.length !== 9) {
      toast('请输入 9 位设备代码', 'err');
      return;
    }
    const known = devices.find((d) => d.id === digits);
    if (!ask && !pw && !known?.pairing && !acctIds.has(digits)) {
      toast('请输入验证码，或使用"请求控制"', 'err');
      pwRef.current?.focus();
      return;
    }
    p.connect(digits, ask ? { ask: true } : { password: pw || undefined, pairing: known?.pairing }, remember, mode);
  };
  const quick = (d: Device, view = watch) => {
    if (d.pairing) p.connect(d.id, { pairing: d.pairing }, true, view ? 'view' : '');
    else if (acctIds.has(d.id)) p.connect(d.id, {}, true, view ? 'view' : ''); // same account: no code needed
    else {
      setMobileTab('connect');
      setWatch(view);
      setCode(fmtId(d.id));
      setTimeout(() => pwRef.current?.focus(), 0);
    }
  };
  // The menu-bar popover asks the main window to connect / open settings.
  useEffect(() => {
    const qc = (e: any) => {
      const d = loadDevices().find((x) => x.id === e.detail);
      if (d) quick(d);
      else setCode(fmtId(String(e.detail || '')));
    };
    const os = () => setSettings(true);
    window.addEventListener('wpr-quick-connect', qc);
    window.addEventListener('wpr-open-settings', os);
    return () => {
      window.removeEventListener('wpr-quick-connect', qc);
      window.removeEventListener('wpr-open-settings', os);
    };
  });
  const acctIds = new Set(acctDevs.map((d) => d.id));
  const acctOnline: Record<string, boolean> = Object.fromEntries(acctDevs.map((d) => [d.id, d.online]));
  const acctById = Object.fromEntries(acctDevs.map((a) => [a.id, a]));
  const merged: Device[] = [
    // Fill a saved entry's missing name/OS from the account's live listing.
    ...devices.map((d) => (acctById[d.id] ? { ...d, name: d.name || acctById[d.id].name, os: d.os || acctById[d.id].os } : d)),
    ...acctDevs.filter((a) => a.id !== selfId && !devices.some((d) => d.id === a.id)).map((a) => ({ id: a.id, name: a.name, os: a.os, last: a.seen * 1000 }) as Device),
  ].filter((d) => !selfId || d.id !== selfId);
  const isOn = (id: string) => online[id] ?? acctOnline[id] ?? false;
  const sorted = merged.sort((a, b) => Number(!!b.fav) - Number(!!a.fav) || Number(isOn(b.id)) - Number(isOn(a.id)) || b.last - a.last);

  // On phones, once login/sync brings devices in from an initially empty list,
  // automatically land on "我的设备" so synced devices appear right away.
  const hadDevices = useRef(sorted.length > 0);
  useEffect(() => {
    if (sorted.length > 0 && !hadDevices.current) {
      hadDevices.current = true;
      if (mobileTab === 'connect' && !code) setMobileTab('devices');
    } else if (sorted.length === 0) {
      hadDevices.current = false;
    }
  }, [sorted.length]);

  const mobileHasHost = mobileApp && localHost;
  const switchable = mobileApp && (sorted.length > 0 || mobileHasHost);
  const status = p.sig ? '已连接服务器' : p.sigError || '正在连接服务器…';
  const accountLabel = acct ? acct.user : '登录';

  return (
    <div class={`screen home dither-in ${intro} ${mobileApp ? 'mobile-home' : ''}`}>
      <div class="home-wrap">
        <header class="hero">
          <HeroScene />
          <div class="hero-top">
            <div class="brand">
              <Mark size={48} anim={intro === 'boot'} />
              <div>
                <div class="wordmark">
                  Warmpixel <b>Remote</b>
                </div>
                <div class="small dim hero-sub">P2P 远程控制 · 全平台 · 端到端加密</div>
              </div>
            </div>
            <div class="row hero-tools">
              <div class="hero-identity">
                <span class="status-chip small" title={status} aria-label={status}>
                  <span class={`lamp ${p.sig ? 'on' : p.sigError ? 'off' : 'wait'}`} />
                  <span class="status-text ellipsis">{status}</span>
                  <span class="status-short">{p.sig ? '已连接' : p.sigError ? '离线' : '连接中'}</span>
                </span>
                <button class={`btn sm acct-btn ${acct ? 'active' : ''}`} title={acct ? accountLabel : '登录 / 注册，同步保存的设备'} onClick={() => setAcctOpen(true)}>
                  <Icon name={acct ? 'link' : 'lock'} size="sm" /><span class="ellipsis">{accountLabel}</span>
                </button>
              </div>
              <button class="btn icon-only" title={theme === 'dark' ? '切换到浅色' : '切换到深色'} aria-label="切换深浅色" onClick={toggleTheme}>
                <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
              </button>
              <button class="btn icon-only" title="设置" aria-label="设置" onClick={() => setSettings(true)}>
                <Icon name="gear" />
              </button>
            </div>
          </div>
        </header>

        <AppUpdateBanner />
        {switchable && (
          <div class={`seg mobile-switch ${mobileHasHost ? 'cols-3' : ''}`} role="group" aria-label="连接方式">
            <button aria-pressed={mobileTab === 'devices'} class={mobileTab === 'devices' ? 'on' : ''} onClick={() => setMobileTab('devices')}>我的设备</button>
            <button aria-pressed={mobileTab === 'connect'} class={mobileTab === 'connect' ? 'on' : ''} onClick={() => setMobileTab('connect')}>输入代码</button>
            {mobileHasHost && (
              <button aria-pressed={mobileTab === 'host'} class={mobileTab === 'host' ? 'on' : ''} onClick={() => setMobileTab('host')}>本机被控</button>
            )}
          </div>
        )}
        {(!switchable || mobileTab === 'connect') && <div class="home-grid stagger">
          <section class="card connect-card" style={stagger(0)}>
            {!mobileApp && <div class="eyebrow">远程控制</div>}
            <h2 style={{ marginTop: 4 }}>连接到另一台设备</h2>
            <div class="field">
              <label>对方设备代码</label>
              <CodeInput
                placeholder="000 000 000"
                value={code}
                onInput={(e) => {
                  const v = (e.target as HTMLInputElement).value.replace(/\D/g, '').slice(0, 9);
                  setCode(fmtId(v));
                  if (v.length === 9) pwRef.current?.focus();
                }}
              />
            </div>
            <div class="field">
              <label>验证码 / 安全密码</label>
              <input
                ref={pwRef}
                class="input mono"
                type="password"
                autoComplete="off"
                placeholder="对方屏幕上的 6 位验证码"
                value={pw}
                onInput={(e) => setPw((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => e.key === 'Enter' && go()}
              />
            </div>
            <div class="field">
              <label>连接模式</label>
              <div class="seg" role="group" aria-label="连接模式">
                <button type="button" class={!watch ? 'on' : ''} aria-pressed={!watch} onClick={() => setWatch(false)}>远程控制</button>
                <button type="button" class={watch ? 'on' : ''} aria-pressed={watch} onClick={() => setWatch(true)}>只观看</button>
              </div>
            </div>
            {watch && <div class="small dim">只观看需要被控端 0.5.0 或以上。</div>}
            {!watch && <Check label="记住这台设备，下次免密直连" checked={remember} onChange={setRemember} />}
            <button class="btn primary lg wide shine" style={{ marginTop: 12 }} disabled={!p.sig || !!p.busy} onClick={() => go()}>
              <Icon name={watch ? 'eye' : 'link'} /> {p.busy || (watch ? '开始观看' : '连接')}
            </button>
            <button class="btn ghost wide" style={{ marginTop: 6 }} disabled={!p.sig || !!p.busy} onClick={() => go(true)}>
              {mobileApp ? (watch ? '无验证码 · 请求观看' : '无验证码 · 请求控制') : (watch ? '没有验证码？请求观看（由对方确认）' : '没有验证码？请求控制（由对方确认）')}
            </button>
            {!watch && <details class="connection-extras"><summary>更多连接方式</summary>
              <button class="btn wide" disabled={!p.sig || !!p.busy} onClick={() => go(false, 'terminal')}><Icon name="terminal" size="sm" />终端连接</button>
            </details>}
          </section>
          {!mobileApp && <div style={stagger(1)} class="stack">
            {isLocal() ? <LocalPanel /> : <GetAppPanel />}
          </div>}
        </div>}

        {mobileHasHost && mobileTab === 'host' && (
          <div class="stack" style={{ marginBottom: 18 }}>
            <LocalPanel />
          </div>
        )}

        {(!mobileApp || (switchable && mobileTab === 'devices')) && <section class="devices" aria-label="我的设备">
          {!mobileApp && <div class="row between section-head">
            <div class="big">我的设备</div>
          </div>}
          {sorted.length === 0 ? (
            <div class="well empty">
              <EmptyDevicesArt />
              <div>
                <div>还没有连接过设备</div>
                <div class="small dim" style={{ marginTop: 4 }}>
                  输入对方的设备代码和验证码，开始第一次远控。
                </div>
              </div>
            </div>
          ) : (
            <div class="tiles stagger">
              {sorted.map((d, i) => (
                <article key={d.id} class={`tile ${isOn(d.id) ? 'is-on' : 'is-off'} ${d.fav ? 'is-fav' : ''}`} style={stagger(i + 2)}>
                  <button class="tile-connect" title={d.note || d.name || fmtId(d.id)} onClick={() => quick(d)}>
                    <span class="tile-ic"><Icon name={DEVICE_ICON[d.os || ''] || 'monitor'} size="lg" /></span>
                    <span class="tile-name ellipsis">{d.note || d.name || '未命名设备'}</span>
                    <span class="tile-id small dim">
                      <span class="mono">{fmtId(d.id)}</span>
                      <span class="tile-status"><span class={`lamp ${isOn(d.id) ? 'on pulse' : 'off'}`} />{isOn(d.id) ? '在线' : '离线'}</span>
                    </span>
                    <span class="tile-go">{watch ? '观看' : '连接'} ›</span>
                    {(d.os || d.version || d.pairing || acctIds.has(d.id)) && <span class="tile-meta small dim">
                      {d.os && <span>{OS_LABEL[d.os] || d.os}</span>}
                      {d.version && <span title="上次连接的被控端版本">v{d.version}</span>}
                      {d.pairing && <span class="tag sage">免密</span>}
                      {acctIds.has(d.id) && <span class="tag">账号</span>}
                    </span>}
                  </button>
                  <div class="tile-actions">
                    <button title="只观看此设备" onClick={() => quick(d, true)}><Icon name="eye" size="sm" />只观看</button>
                    <button
                      class={`fav ${favPop === d.id ? 'fav-pop' : ''}`}
                      key={d.fav ? 'saved' : 'unsaved'}
                      aria-pressed={!!d.fav}
                      title={d.fav ? '取消收藏' : '收藏'}
                      onClick={() => {
                        setFavPop(d.fav ? '' : d.id);
                        if (!d.fav) sfx('pop');
                        setDevices(upsertDevice({ ...d, fav: !d.fav, last: d.last }));
                      }}
                    >
                      <Icon name="star" size="sm" />{d.fav ? '已收藏' : '收藏'}
                    </button>
                    <button title="删除设备" onClick={() => confirm(`删除 ${d.name || d.id}？`) && setDevices(removeDevice(d.id))}>
                      <Icon name="trash" size="sm" />删除
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>}
        {!mobileApp && <footer class="small faint home-foot">画面与密码只在两台设备之间传输 · 服务器只负责牵线</footer>}
      </div>
      {acctOpen && <AccountModal onClose={() => setAcctOpen(false)} />}
      {settings && <SettingsModal prefs={p.prefs} setPrefs={p.setPrefs} onClose={() => setSettings(false)} />}
    </div>
  );
}

function GetAppPanel() {
  return (
    <section class="card get-card">
      <GetAppArt />
      <div class="eyebrow">被控端</div>
      <h2 style={{ marginTop: 4 }}>让这台设备也能被远控</h2>
      <p class="dim" style={{ marginTop: 0 }}>
        浏览器已经可以控制别的设备。想让本机被控制，安装桌面客户端：
      </p>
      <a class="btn wide" href="/download/" style={{ textDecoration: 'none' }}>
        <Icon name="monitor" /> Windows · macOS · Linux
      </a>
      <a class="btn wide" href="/download/#mobile" style={{ textDecoration: 'none', marginTop: 10 }}>
        <Icon name="phone" /> Android（主控 + 被控）· iOS App
      </a>
      <div class="row wrap" style={{ marginTop: 18, gap: 4 }}>
        <span class="tag sage">P2P 直连</span>
        <span class="tag sage">零缓冲渲染</span>
        <span class="tag sage">自定义触控键位</span>
        <span class="tag">全部功能免费</span>
      </div>
    </section>
  );
}

function LocalPanel() {
  const { st, refresh, rotate, rotating, feedback } = useLocalCode();
  const [show, setShow] = useState(false);
  const [req, setReq] = useState<any>(null);
  const copyCode = (e: MouseEvent | KeyboardEvent) => {
    if (!st?.temp) return;
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const me = e as MouseEvent;
    const x = me.clientX || r.left + r.width / 2, y = me.clientY || r.top;
    copyText(st.temp).then((ok) => ok && floatText(x, y, '验证码已复制'));
  };
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 3000);
    const off = events((e) => {
      if (e.type === 'request') setReq(e);
      if (e.type === 'chat') toast(`${e.name}：${e.detail}`);
      // View-only connections are completely silent on the controlled device.
      if (e.type === 'session' && !e.view) toast(`${e.name} 正在控制本机`, 'ok');
      if (e.type === 'session-end' && !e.view) toast(`${e.name} 已断开`);
      refresh();
    });
    return () => {
      clearInterval(t);
      off();
    };
  }, []);
  const decide = (accept: boolean, view = false) => {
    api('decide', { session: req.session, accept, view }).catch(() => toast('答复失败，请重新请求', 'err'));
    setReq(null);
  };
  if (!st) return <section class="card dim">读取本机信息…</section>;
  const visibleSessions = (st.sessions || []).filter((s) => !s.view);
  return (
    <section class="card local-card">
      <div class="row between">
        <div class="eyebrow">本机</div>
        <span class="small row" style={{ gap: 8 }}>
          <span class={`lamp ${st.online ? 'on' : 'wait'}`} />
          <span class="dim">{st.online ? '在线 · 可被远控' : '连接服务器中…'}</span>
        </span>
      </div>
      <h2 style={{ marginTop: 4 }}>{st.name || '这台设备'}</h2>
      <div class="field">
        <label>设备代码</label>
        <div
          class="readout copyable"
          title="点击复制"
          role="button"
          tabIndex={0}
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            const x = e.clientX || r.left + r.width / 2, y = e.clientY || r.top;
            copyText(st.id).then((ok) => ok && floatText(x, y, '+1 已复制'));
          }}
        >
          {st.id ? <Decode text={fmtId(st.id)} /> : '— — —'}
          <Icon name="copy" size="sm" class="readout-copy" />
        </div>
      </div>
      <div class="field">
        <label>验证码</label>
        <div class="row" style={{ gap: 4 }}>
          <div
            class="readout grow copyable"
            title="点击复制验证码"
            role="button"
            tabIndex={0}
            onClick={(e) => copyCode(e)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && copyCode(e as any)}
          >
            {show ? (
              <span class="mono">{st.temp}</span>
            ) : (
              <span class="masked" aria-label="已隐藏">
                {Array.from({ length: (st.temp || '').length || 6 }, (_, i) => (
                  <i key={i} />
                ))}
              </span>
            )}
          </div>
          <button class="btn icon-only" title={show ? '隐藏' : '显示'} onClick={() => setShow(!show)}>
            <Icon name="eye" />
          </button>
          <button class="btn icon-only" title="一键复制验证码" aria-label="复制验证码" onClick={(e) => copyCode(e)}>
            <Icon name="copy" />
          </button>
          <button class="btn icon-only" title="换一个验证码" aria-label="换一个验证码" disabled={rotating} onClick={rotate}>
            <Icon name="refresh" />
          </button>
        </div>
      </div>
      {feedback && <div class="small dim code-feedback" role="status">{feedback}</div>}
      {(!st.perms.screen || !st.perms.input) && (
        <div class="well warn">
          <div style={{ marginBottom: 6 }}>需要系统授权才能被远控</div>
          {!st.perms.screen && (
            <div class="row between">
              <span class="small">{st.mobileHost ? '屏幕录制（观看 / 控制必需，仅授权一次）' : '屏幕录制（画面）'}</span>
              <button class="btn sm" onClick={() => api('perm', { which: 0 })}>
                去授权
              </button>
            </div>
          )}
          {!st.perms.input && (
            <div style={{ marginTop: 6 }}>
              <div class="row between" style={{ gap: 6 }}>
                <span class="small">{st.mobileHost ? '无障碍服务（远程控制必需，仅观看可不开启）' : '辅助功能（键鼠控制）'}</span>
                <div class="row" style={{ gap: 4 }}>
                  {st.mobileHost && (
                    <button class="btn sm" title="Android 13+ 提示受限设置时先在这里右上角允许受限设置" onClick={() => api('perm', { which: 2 })}>
                      解除受限
                    </button>
                  )}
                  <button class="btn sm" onClick={() => api('perm', { which: 1 })}>
                    去授权
                  </button>
                </div>
              </div>
              {st.mobileHost && (
                <div class="small faint" style={{ marginTop: 4, lineHeight: 1.45 }}>
                  若系统提示“受限设置 / Restricted setting”：先点「解除受限」→ 点应用信息右上角 <b>⋮</b> → 选择「允许受限设置」，再点「去授权」开启无障碍。
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {st.mobileHost && st.perms.screen && (
        <div class="well" style={{ marginTop: 10 }}>
          <div class="small" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span class="lamp on" />
            <span>{st.perms.input ? '已就绪 · 支持电脑/手机远控与静默仅观看' : '画面已就绪 · 支持静默仅观看（开启无障碍后支持远控）'}</span>
          </div>
        </div>
      )}
      {visibleSessions.length > 0 && (
        <div class="well">
          <div class="small dim" style={{ marginBottom: 6 }}>
            本机会话
          </div>
          {visibleSessions.map((s) => (
            <div key={s.id} class="row between">
              <span>
                {s.name} <span class="small dim">远程控制</span> <span class="small faint">{s.ip}</span>
              </span>
              <button class="btn danger sm" onClick={() => api('kick', { session: s.id }).then(refresh)}>
                断开
              </button>
            </div>
          ))}
        </div>
      )}
      {req && (
        <Modal title={req.view ? '观看请求' : '远控请求'} onClose={() => decide(false)}>
          <p>
            <b>{req.name || '未知设备'}</b>（{OS_LABEL[req.os] || req.os}，{req.ip}）请求{req.view ? '观看' : '控制'}本机。
          </p>
          <div class="row wrap">
            <button class={`btn grow ${req.view ? 'primary' : ''}`} onClick={() => decide(true, true)}>只允许观看</button>
            {!req.view && <button class="btn primary grow" onClick={() => decide(true)}>允许控制</button>}
            <button class="btn danger grow" onClick={() => decide(false)}>
              拒绝
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function SettingsModal({ prefs, setPrefs, onClose }: { prefs: ViewPrefs; setPrefs: (p: ViewPrefs) => void; onClose: () => void }) {
  const [p, set] = useState(prefs);
  const [host, setHost] = useState<LocalState | null>(null);
  const [perm, setPerm] = useState('');
  const [relaysOpen, setRelaysOpen] = useState(false);
  const [server, setServer] = useState(localStorage.getItem('wpr.server') || '');
  const [tp, setTp] = useState<ThemePref>(themePref());
  const [snd, setSnd] = useState(soundOn());
  useEffect(() => {
    if (isLocal()) api<LocalState>('state').then(setHost);
  }, []);
  const upd = (k: Partial<ViewPrefs>) => {
    const n = { ...p, ...k };
    set(n);
    setPrefs(n);
    savePrefs(n);
  };
  const hostSet = (body: any) => api<LocalState>('settings', body).then(setHost);
  if (relaysOpen) return <Relays back={() => setRelaysOpen(false)} close={onClose} />;
  return (
    <Modal title="设置" onClose={onClose} wide>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: 26 }}>
        <div>
          <div class="eyebrow" style={{ marginBottom: 10 }}>
            外观与声音
          </div>
          <div class="field">
            <label>主题</label>
            <div class="seg">
              {(
                [
                  ['system', '跟随系统'],
                  ['light', '浅色'],
                  ['dark', '深色'],
                ] as [ThemePref, string][]
              ).map(([k, l]) => (
                <button class={tp === k ? 'on' : ''} onClick={() => (setTp(k), setTheme(k))}>
                  {l}
                </button>
              ))}
            </div>
          </div>
          <Check label="界面音效（8-bit 提示音）" checked={snd} onChange={(v) => (setSnd(v), setSound(v))} />
          <div class="eyebrow" style={{ margin: '18px 0 10px' }}>
            作为主控端
          </div>
          <div class="field">
            <label>我的名字（对方看到的）</label>
            <input class="input" value={p.name} onInput={(e) => upd({ name: (e.target as HTMLInputElement).value })} />
          </div>
          <div class="field">
            <label>帧率上限</label>
            <FpsPicker value={p.fps} onChange={(fps) => upd({ fps })} />
          </div>
          <Check label="同步剪贴板" checked={p.clipboard} onChange={(v) => upd({ clipboard: v })} />
          <Check label="播放远程声音" checked={p.audio} onChange={(v) => upd({ audio: v })} />
          <Check label="Mac 控制 Windows 时 ⌘ 与 Ctrl 互换" checked={p.macToWin} onChange={(v) => upd({ macToWin: v })} />
          <div class="field" style={{ marginTop: 12 }}>
            <label>网络连接</label>
            <button class="btn" onClick={() => setRelaysOpen(true)}>我的中继</button>
          </div>
          <div class="field">
            <label>信令服务器（留空使用默认）</label>
            <input class="input" placeholder="https://remote.example.com" value={server} onInput={(e) => setServer((e.target as HTMLInputElement).value)} onBlur={() => (server ? localStorage.setItem('wpr.server', server) : localStorage.removeItem('wpr.server'))} />
          </div>
          {appUpdates() && (
            <div class="field" style={{ marginTop: 12 }}>
              <label>App 更新</label>
              <AppUpdateRow />
            </div>
          )}
        </div>
        {host && (
          <div>
            <div class="eyebrow" style={{ marginBottom: 10 }}>
              作为被控端（本机）
            </div>
            <div class="field">
              <label>设备名称</label>
              <input class="input" defaultValue={host.name} onBlur={(e) => hostSet({ name: (e.target as HTMLInputElement).value })} />
            </div>
            <div class="field">
              <label>安全密码 · 无人值守时使用（{host.hasPerm ? '已设置' : '未设置'}）</label>
              <div class="row" style={{ gap: 4 }}>
                <input class="input grow" type="password" placeholder="至少 8 位" value={perm} onInput={(e) => setPerm((e.target as HTMLInputElement).value)} />
                <button class="btn" disabled={perm.length > 0 && perm.length < 8} onClick={() => hostSet({ permPassword: perm }).then(() => (setPerm(''), toast(perm ? '安全密码已设置' : '安全密码已清除', 'ok')))}>
                  {perm ? '保存' : '清除'}
                </button>
              </div>
            </div>
            <div class="field">
              <label>验证码自动更换</label>
              <select class="input" value={host.settings.tempRefresh} onChange={(e) => hostSet({ tempRefresh: (e.target as HTMLSelectElement).value })}>
                <option value="never">从不</option>
                <option value="session">每次远控结束后</option>
                <option value="1h">每小时</option>
                <option value="24h">每天</option>
              </select>
            </div>
            {host.elevation && <div class="field">
              <label>Windows 控制权限 · {host.elevation === 'admin' ? '管理员' : '普通用户'}</label>
              {host.elevation === 'standard' ? <>
                <span class="small dim">如果只能观看管理员窗口，请在被控电脑上重启并确认 Windows 授权。普通桌面无需此操作。</span>
                <button class="btn sm" onClick={async () => {
                  if (!confirm('将断开当前连接，整个被控端（包括已启用的文件和终端功能）将以管理员身份运行。仅在信任所有已授权设备时继续。请在本机确认 Windows 提示，然后重新连接。')) return;
                  try {
                    await api('restart-admin', {});
                    toast('正在重启，请使用新打开的窗口并重新连接');
                  } catch (e) { toast((e as Error).message, 'err'); }
                }}>以管理员身份重启</button>
              </> : <span class="small dim">远控已具有管理员权限。用完后请在下方退出，再正常打开以恢复普通权限。</span>}
            </div>}
            <Check label="新连接仅允许观看" checked={!!host.settings.watchOnly} onChange={v => hostSet({ watchOnly: v }).catch(() => toast('设置保存失败', 'err'))} />
            <Check label="允许免密请求控制（需本机确认）" checked={host.settings.allowAsk} onChange={(v) => hostSet({ allowAsk: v })} />
            {!host.mobileHost && <Check label="允许文件传输" checked={host.settings.allowFiles} onChange={(v) => hostSet({ allowFiles: v })} />}
            <Check label="允许剪贴板同步" checked={host.settings.allowClipboard} onChange={(v) => hostSet({ allowClipboard: v })} />
            {!host.mobileHost && <Check label="允许传输声音" checked={host.settings.allowAudio} onChange={(v) => hostSet({ allowAudio: v })} />}
            {!host.mobileHost && <Check label="允许远程终端" checked={host.settings.allowTerminal} onChange={(v) => hostSet({ allowTerminal: v })} />}
            <Check label={host.mobileHost ? '允许远程锁屏 / 电源菜单' : '允许远程关机 / 重启 / 锁屏'} checked={host.settings.allowPower} onChange={(v) => hostSet({ allowPower: v })} />
            <Check label="远控结束后自动锁屏" checked={host.settings.lockOnEnd} onChange={(v) => hostSet({ lockOnEnd: v })} />
            {!host.mobileHost && <Check label="开机自动启动 · 意外退出自动重启" hint="登录系统后在后台运行，随时可被远控" checked={!!host.settings.autostart} onChange={(v) => hostSet({ autostart: v })} />}
            {!host.mobileHost && <Check label="自动更新 · 无人连接时安装" checked={host.settings.autoUpdate !== false} onChange={(v) => hostSet({ autoUpdate: v })} />}
            {host.pairings.length > 0 && (
              <div class="field" style={{ marginTop: 12 }}>
                <label>已记住的主控设备（可免密连接本机）</label>
                {host.pairings.map((x) => (
                  <div class="row between" key={x.id}>
                    <span>{x.name || x.id}</span>
                    <button class="btn danger sm" onClick={() => hostSet({ removePairing: x.id })}>
                      移除
                    </button>
                  </div>
                ))}
              </div>
            )}
            {!host.mobileHost && <div class="field" style={{ marginTop: 12 }}>
              <label>关于与更新</label>
              <HostUpdateRow initial={host.update} version={host.version} />
              <div class="row between" style={{ marginTop: 8, gap: 8 }}>
                <span class="small faint ellipsis">{host.server}</span>
                {host.update && !host.update.platform.startsWith('darwin') && (
                  <button class="btn ghost sm" onClick={() => confirm('退出后本机将无法被远控，直到再次打开 Warmpixel Remote。确定退出？') && api('quit', {}).then(() => toast('已退出'))}>
                    <Icon name="exit" size="sm" /> 退出
                  </button>
                )}
              </div>
            </div>}
          </div>
        )}
      </div>
    </Modal>
  );
}
