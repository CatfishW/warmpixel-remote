import { useEffect, useRef, useState } from 'preact/hooks';
import { Check, Modal } from './common.tsx';
import { Icon } from './icons.tsx';
import { MissingRelaySettings, readRelaySettings, saveRelaySettings } from '../net/relay-store.ts';
import { nodeServers } from '../net/relay-route.ts';
import { defaultRelays, normalizeNode, probeTurn, turnEndpoint, type RelayNode, type RelaySettings, type TurnTransport } from '../net/turn.ts';

interface Editor {
  id: string; kind: RelayNode['kind']; name: string; address: string; transport: TurnTransport; username: string; password: string; joinToken: string;
}

function editorFor(node?: RelayNode): Editor {
  const endpoint = node?.kind === 'turn' ? turnEndpoint(node.address) : null;
  return {
    id: node?.id ?? crypto.randomUUID(), kind: node?.kind ?? 'warmpixel', name: node?.name ?? '',
    address: endpoint?.authority ?? node?.address ?? '', transport: endpoint?.mode ?? 'udp',
    username: node?.username ?? '', password: node?.password ?? '', joinToken: node?.joinToken ?? '',
  };
}

function fromEditor(d: Editor): RelayNode {
  const address = d.kind === 'turn' ? turnEndpoint(d.address, d.transport).address : d.address.trim();
  return normalizeNode({ ...d, address });
}
function endpointLabel(n: RelayNode) {
  if (n.kind === 'warmpixel') return n.address;
  const e = turnEndpoint(n.address);
  return e.mode.toUpperCase() + ' · ' + e.authority;
}

export function Relays({ back, close }: { back: () => void; close: () => void }) {
  const [config, setConfig] = useState<RelaySettings | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [test, setTest] = useState<{ id: string; text: string; state: 'busy' | 'ok' | 'error' } | null>(null);
  const [remove, setRemove] = useState('');
  const testing = useRef<AbortController | null>(null);
  const cancelTest = () => { testing.current?.abort(); testing.current = null; setTest(null); };
  useEffect(() => {
    let mounted = true;
    readRelaySettings().then(v => { if (mounted) setConfig(v); }).catch(e => {
      if (mounted) { setError(String(e?.message || e)); setMissing(e instanceof MissingRelaySettings); }
    });
    return () => { mounted = false; testing.current?.abort(); };
  }, []);

  const edit = (node?: RelayNode) => {
    cancelTest(); setRemove(''); setError(''); setEditor(editorFor(node));
  };
  const patch = (values: Partial<Editor>) => {
    cancelTest(); setError(''); setEditor(d => d && { ...d, ...values });
  };
  const save = async (next: RelaySettings) => {
    setError(''); setSaving(true);
    try {
      const saved = await saveRelaySettings(next);
      setConfig(saved); setMissing(false); setEditor(null); setRemove(''); cancelTest();
    } catch (e: any) { setError(String(e?.message || e)); }
    finally { setSaving(false); }
  };
  const check = async (n: RelayNode) => {
    cancelTest(); setError('');
    const task = new AbortController(); testing.current = task;
    setTest({ id: n.id, text: '正在测试中继…', state: 'busy' });
    try {
      const servers = await nodeServers(n, task.signal);
      const ms = await probeTurn(servers, 5000, task.signal);
      if (!task.signal.aborted) setTest({ id: n.id, text: `可用 · TURN 分配 ${ms} ms`, state: 'ok' });
    } catch (e: any) {
      if (!task.signal.aborted) setTest({ id: n.id, text: String(e?.message || '测试失败'), state: 'error' });
    }
  };
  const editorAction = (action: 'test' | 'save') => {
    if (!editor || !config) return;
    try {
      const n = fromEditor(editor);
      if (action === 'test') { void check(n); return; }
      const exists = config.nodes.some(v => v.id === n.id);
      const nodes = exists ? config.nodes.map(v => v.id === n.id ? n : v) : [...config.nodes, n];
      void save({ ...config, nodes, active: exists ? config.active : n.id });
    } catch (e: any) { setError(String(e?.message || e)); }
  };
  const backFromEditor = () => { cancelTest(); setEditor(null); setRemove(''); setError(''); };
  const result = (id: string) => test?.id === id && <div class={`relay-result ${test.state}`} role="status">{test.text}</div>;
  const isEdit = !!editor && config?.nodes.some(v => v.id === editor.id);
  return (
    <Modal title={editor ? (isEdit ? '编辑中继' : '添加中继') : '我的中继'} onClose={close}>
      <div class="relay-manager">
        {config && !editor && <>
          <div class="relay-group-head"><span class="relay-label">中继服务器</span>
            <button class="btn sm" disabled={saving || config.nodes.length >= 8} onClick={() => edit()}><Icon name="plus" size="sm" />添加中继</button>
          </div>
          <fieldset class="relay-list" disabled={saving} aria-label="中继服务器">
            {[null, ...config.nodes].map(node => {
              const id = node?.id || '';
              return <div key={id} class={`relay-row ${id === config.active ? 'chosen' : ''}`}>
                <label class="relay-choice">
                  <input type="radio" name="relay-node" checked={config.active === id} onChange={() => void save({ ...config, active: id })} />
                  <span><strong>{node?.name || '系统中继'}</strong><small>{node ? endpointLabel(node) : '由当前信令服务器提供'}</small></span>
                </label>
                {node && <div class="relay-actions">
                  <button class="btn sm" disabled={test?.state === 'busy' && test.id === id} aria-label={`测试 ${node.name}`} onClick={() => void check(node)}>测试</button>
                  <button class="btn sm" aria-label={`编辑 ${node.name}`} onClick={() => edit(node)}>编辑</button>
                </div>}
                {node && result(id)}
              </div>;
            })}
          </fieldset>
          <label class="relay-field">连接方式
            <select class="input" aria-label="连接方式" disabled={saving} value={config.force ? 'relay' : 'direct'} onChange={e => void save({ ...config, force: e.currentTarget.value === 'relay' })}>
              <option value="direct">优先 P2P 直连</option><option value="relay">始终通过中继</option>
            </select>
          </label>
          {config.active && <div>
            <Check label="允许系统中继备用" checked={config.fallback} onChange={v => { if (!saving) void save({ ...config, fallback: v }); }} />
            <div class="small dim">所选节点无法分配中继地址时启用。</div>
          </div>}
          <div class="small dim">设置保存在本设备，于下次连接生效。</div>
          <div><button class="btn" onClick={back}>返回设置</button></div>
        </>}
        {editor && config && <form class="relay-editor" onSubmit={e => { e.preventDefault(); editorAction('save'); }}>
          <label class="relay-field">节点类型<select class="input" aria-label="节点类型" value={editor.kind}
            onChange={e => patch({ kind: e.currentTarget.value as RelayNode['kind'], address: '', password: '', username: '', joinToken: '' })}>
            <option value="warmpixel">Warmpixel 站点</option><option value="turn">标准 TURN 服务器</option>
          </select></label>
          <label class="relay-field">名称<input class="input" required maxLength={48} placeholder="例如：家里的中继" value={editor.name} onInput={e => patch({ name: e.currentTarget.value })} /></label>
          {editor.kind === 'warmpixel' ? <div key="warmpixel" class="relay-provider">
            <label class="relay-field">站点地址<input class="input" inputMode="url" required maxLength={1024} autoCapitalize="none" spellcheck={false}
              placeholder="https://remote.example.com" value={editor.address} onInput={e => patch({ address: e.currentTarget.value })} /></label>
            <label class="relay-field">加入码（可选）<input class="input" type="password" autoComplete="new-password" maxLength={512}
              placeholder="私有节点由管理员提供" value={editor.joinToken} onInput={e => patch({ joinToken: e.currentTarget.value })} /></label>
            <div class="small dim">从该站点获取临时 TURN 凭据，设备代码仍由原信令服务器管理。</div>
          </div> : <div key="turn" class="relay-provider">
            <div class="relay-endpoint">
              <label class="relay-field">主机与端口<input class="input" required maxLength={1024} autoCapitalize="none" spellcheck={false}
                placeholder={editor.transport === 'tls' ? 'relay.example.com:5349' : 'relay.example.com:3478'}
                value={editor.address} onInput={e => patch({ address: e.currentTarget.value })} onBlur={e => {
                  const address = e.currentTarget.value;
                  if (/^turns?:/i.test(address)) {
                    try { const parsed = turnEndpoint(address); patch({ address: parsed.authority, transport: parsed.mode }); } catch {}
                  }
                }} /></label>
              <label class="relay-field">传输方式<select class="input" aria-label="传输方式" value={editor.transport} onChange={e => patch({ transport: e.currentTarget.value as TurnTransport })}>
                <option value="udp">UDP</option><option value="tcp">TCP</option><option value="tls">TLS</option>
              </select></label>
            </div>
            <label class="relay-field">TURN 用户名<input class="input" required maxLength={512} autoComplete="off" autoCapitalize="none" spellcheck={false} value={editor.username} onInput={e => patch({ username: e.currentTarget.value })} /></label>
            <label class="relay-field">TURN 密码<input class="input" type="password" required maxLength={1024} autoComplete="new-password" value={editor.password} onInput={e => patch({ password: e.currentTarget.value })} /></label>
            <div class="small dim">填写服务器为客户端签发的凭据。管理员共享密钥应留在服务器上。</div>
          </div>}
          {result(editor.id)}
          <div class="relay-editor-actions">
            <button type="button" class="btn" disabled={saving} onClick={backFromEditor}>返回</button>
            <button type="button" class="btn" disabled={saving || test?.state === 'busy'} onClick={() => editorAction('test')}>测试连接</button>
            <button type="submit" class="btn primary" disabled={saving}>{isEdit ? '保存修改' : '保存并使用'}</button>
          </div>
          {isEdit && (remove === editor.id ?
            <div class="relay-remove"><span>{config.active === editor.id ? '删除后将使用系统中继。' : '从本机删除此中继？'}</span>
              <button type="button" class="btn danger sm" disabled={saving} onClick={() => void save({ ...config, nodes: config.nodes.filter(n => n.id !== editor.id), active: config.active === editor.id ? '' : config.active })}>确认删除</button>
              <button type="button" class="btn sm" onClick={() => setRemove('')}>取消</button></div>
            : <button type="button" class="relay-delete" onClick={() => setRemove(editor.id)}>删除中继</button>)}
        </form>}
        {error && <div class="relay-result error" role="alert">{error}</div>}
        {!config && !error && <div role="status">正在读取本机设置…</div>}
        {!config && missing && <button class="btn" disabled={saving} onClick={() => void save(defaultRelays())}>恢复系统线路</button>}
        {!config && error && <button class="btn" onClick={back}>返回设置</button>}
      </div>
    </Modal>
  );
}
