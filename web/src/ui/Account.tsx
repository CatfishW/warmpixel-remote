import { useEffect, useState } from 'preact/hooks';
import { Modal, toast } from './common.tsx';
import { Icon } from './icons.tsx';
import { ACCOUNT_USER_RE, Account, deleteAccount, loadAccount, login, logout, register } from '../net/account.ts';
import { loadDevices, syncAccount } from '../store.ts';
import { api, isLocal, LocalState } from '../local.ts';

export function AccountModal({ onClose }: { onClose: () => void }) {
  const [acct, setAcct] = useState<Account | null>(loadAccount());
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [user, setUser] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState('');
  const [hostLinked, setHostLinked] = useState<boolean | null>(null);

  useEffect(() => {
    const on = (e: any) => setAcct(e.detail);
    window.addEventListener('wpr-account', on);
    return () => window.removeEventListener('wpr-account', on);
  }, []);
  useEffect(() => {
    if (!acct || !isLocal()) return;
    const t = setTimeout(() => api<LocalState & { account?: { linked: boolean } }>('state').then((s) => setHostLinked(!!s.account?.linked)), 1500);
    return () => clearTimeout(t);
  }, [acct]);

  const submit = async () => {
    const cleanUser = user.trim();
    if (!ACCOUNT_USER_RE.test(cleanUser)) return toast('账号名需 3–40 位字母、数字或 _.@-', 'err');
    if (tab === 'register' && pw !== pw2) return toast('两次输入的密码不一致', 'err');
    if (pw.length < 8) return toast('密码至少 8 位', 'err');
    setBusy(tab === 'login' ? '登录中…' : '注册中…');
    try {
      await (tab === 'login' ? login(cleanUser, pw) : register(cleanUser, pw));
      setBusy('同步设备中…');
      try {
        await syncAccount();
        toast(`${tab === 'register' ? '注册成功，' : ''}已登录并同步（${loadDevices().length} 台设备）`, 'ok');
      } catch {
        toast(`${tab === 'register' ? '注册成功，' : ''}已登录（设备列表将在稍后同步）`, 'ok');
      }
      setPw('');
      setPw2('');
      onClose();
    } catch (e: any) {
      toast(e.message || String(e), 'err');
    } finally {
      setBusy('');
    }
  };

  if (acct)
    return (
      <Modal title="我的账号" onClose={onClose}>
        <div class="well" style={{ marginBottom: 14 }}>
          <div class="row" style={{ gap: 10 }}>
            <span class="lamp on" />
            <span class="big account-address">{acct.user}</span>
          </div>
          <div class="small dim" style={{ marginTop: 6 }}>
            已保存的设备会在所有登录此账号的设备间自动同步。
            {isLocal() && (hostLinked === null ? ' 本机正在加入账号…' : hostLinked ? ' 本机已加入账号：同账号的设备可免码连接本机。' : ' 本机尚未加入账号（检查网络后重试）。')}
          </div>
        </div>
        <div class="small dim" style={{ marginBottom: 12 }}>
          端到端加密：设备列表（含免密配对密钥）在本机用你的密码派生的密钥加密后才上传，服务器无法读取，也无法连接你的设备。
        </div>
        <div class="row wrap">
          <button
            class="btn primary"
            disabled={!!busy}
            onClick={async () => {
              setBusy('同步中…');
              try {
                await syncAccount();
                toast(`已同步（${loadDevices().length} 台设备）`, 'ok');
              } catch (e: any) {
                toast(e.message || '同步失败', 'err');
              } finally {
                setBusy('');
              }
            }}
          >
            <Icon name="refresh" size="sm" /> {busy || '立即同步'}
          </button>
          <button class="btn" onClick={() => logout().then(() => toast('已退出登录'))}>
            退出登录
          </button>
          <button
            class="btn danger"
            onClick={() =>
              confirm(`永久删除账号 ${acct.user}？云端同步的设备列表会被清除（各设备本地保存的不受影响）。`) &&
              deleteAccount().then(() => toast('账号已删除'), (e) => toast(e.message, 'err'))
            }
          >
            删除账号
          </button>
        </div>
      </Modal>
    );

  return (
    <Modal title="账号" onClose={onClose}>
      <div class="seg" style={{ marginBottom: 14 }}>
        <button class={tab === 'login' ? 'on' : ''} onClick={() => setTab('login')}>
          登录
        </button>
        <button class={tab === 'register' ? 'on' : ''} onClick={() => setTab('register')}>
          注册
        </button>
      </div>
      <div class="field">
        <label>账号</label>
        <input class="input" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellcheck={false} placeholder="3–40 位字母、数字或 _.@-" value={user} onInput={(e) => setUser((e.target as HTMLInputElement).value)} />
      </div>
      <div class="field">
        <label>密码（至少 8 位）</label>
        <input class="input" type="password" autoComplete={tab === 'login' ? 'current-password' : 'new-password'} value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && tab === 'login' && submit()} />
      </div>
      {tab === 'register' && (
        <div class="field">
          <label>确认密码</label>
          <input class="input" type="password" autoComplete="new-password" value={pw2} onInput={(e) => setPw2((e.target as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        </div>
      )}
      <button class="btn primary wide lg" disabled={!!busy || !user || !pw} onClick={submit}>
        {busy || (tab === 'login' ? '登录' : '注册并登录')}
      </button>
      <div class="small dim" style={{ marginTop: 12, lineHeight: 1.6 }}>
        登录后：所有连接过的设备在你登录此账号的电脑和手机间自动同步；登录同一账号的电脑和手机会自动出现在「我的设备」，免验证码直连。
        <br />
        密码只在本机用于派生密钥，不会发送到服务器；忘记密码将无法找回云端的加密设备列表（本地保存的不受影响）。
      </div>
    </Modal>
  );
}
