// Layout picker sheet: categorized presets + custom layouts with modern circular
// thumbnails, new / rename / delete / edit, and WPK1 键位分享码 import & export.
import { useState } from 'preact/hooks';
import { Icon } from '../ui/icons.tsx';
import { clamp, type Kind, type Layout } from './types.ts';

const FILL: Record<Kind, string> = {
  button: 'rgba(235, 240, 248, 0.72)',
  toggle: 'rgba(130, 196, 152, 0.78)',
  turbo: 'rgba(236, 134, 114, 0.78)',
  macro: 'rgba(241, 199, 91, 0.78)',
  action: 'rgba(116, 168, 255, 0.78)',
  mouse: 'rgba(92, 134, 214, 0.84)',
  folder: 'rgba(156, 132, 242, 0.82)',
  stick: 'rgba(126, 178, 138, 0.55)',
  dpad: 'rgba(196, 206, 224, 0.45)',
  look: 'rgba(241, 199, 91, 0.22)',
  point: 'rgba(126, 158, 118, 0.25)',
  scroll: 'rgba(180, 192, 212, 0.58)',
  switch: 'rgba(241, 199, 91, 0.72)',
};

/** Thumbnail rendered with circles/pills on a reference 844×390 landscape canvas. */
export function Thumb({ l, w = 112 }: { l: Layout; w?: number }) {
  const W = 844,
    H = 390;
  return (
    <svg class="tl-thumb" width={w} height={Math.round((w * H) / W)} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <rect width={W} height={H} rx={16} fill="#101319" />
      {/* subtle right-rail bar preview */}
      <rect x={W - 58} y={24} width={44} height={H - 48} rx={14} fill="rgba(255,255,255,0.06)" />
      {l.els.map((e, i) => {
        const ew = Math.min(e.w, W),
          eh = Math.min(e.h, H);
        const x = clamp(e.x * W - ew / 2, 4, W - ew - 4);
        const y = clamp(e.y * H - eh / 2, 4, H - eh - 4);
        const cx = x + ew / 2;
        const cy = y + eh / 2;
        if (e.k === 'look' || e.k === 'point' || e.k === 'scroll' || e.shape === 'round' || e.shape === 'rect') {
          const rx = e.shape === 'rect' ? 6 : e.k === 'scroll' || e.shape === 'round' ? Math.min(ew, eh) / 2 : 14;
          return <rect key={i} x={x} y={y} width={ew} height={eh} rx={rx} fill={FILL[e.k]} stroke="rgba(255,255,255,0.35)" stroke-width={4} />;
        }
        const r = Math.min(ew, eh) / 2;
        return <circle key={i} cx={cx} cy={cy} r={r} fill={FILL[e.k]} stroke="rgba(255,255,255,0.4)" stroke-width={4} />;
      })}
    </svg>
  );
}

export interface PickerProps {
  presets: Layout[];
  custom: Layout[];
  active: string;
  keysOn: boolean;
  mac?: boolean;
  onUse: (id: string) => void;
  onEdit: (l: Layout) => void;
  onNew: () => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onImport: (code: string) => Promise<boolean>;
  onShare: (l: Layout) => Promise<string>;
  onToggleKeys: () => void;
  onClose: () => void;
}

type Tab = 'all' | 'office' | 'game' | 'custom';

export function Picker(p: PickerProps) {
  const [tab, setTab] = useState<Tab>('all');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [delArm, setDelArm] = useState('');
  const [share, setShare] = useState<{ name: string; code: string } | null>(null);
  const [imp, setImp] = useState<string | null>(null);
  const copy = async (t: string) => {
    try {
      await navigator.clipboard.writeText(t);
      return true;
    } catch {
      return false;
    }
  };
  const [copied, setCopied] = useState(false);

  const hostOs = p.mac ? 'darwin' : 'windows';
  const filteredPresets = p.presets.filter((l) => tab === 'all' || (tab === 'office' && l.cat !== 'game') || (tab === 'game' && l.cat === 'game'));
  const showPresets = tab !== 'custom';
  const showCustom = tab === 'all' || tab === 'custom';

  const row = (l: Layout) => {
    const rec = l.preset && l.os === hostOs && (l.id === 'mac-pro' || l.id === 'win-pro');
    const shot = l.id === 'uu-mac-shot';
    return (
      <div key={l.id} class={`tl-lrow${p.active === l.id ? ' on' : ''}`}>
        <button class="tl-lmain" onClick={() => p.onUse(l.id)} aria-label={`使用 ${l.name}`}>
          <Thumb l={l} />
          <span class="col" style={{ gap: 3, alignItems: 'flex-start', minWidth: 0 }}>
            {renaming?.id === l.id ? null : (
              <span class="row" style={{ gap: 6, maxWidth: '100%' }}>
                <span class="ellipsis">{l.name}</span>
                {shot && <span class="tl-pill-rec">截图同款</span>}
                {rec && <span class="tl-pill-rec">推荐</span>}
                {p.active === l.id && <span class="tl-pill-on">使用中</span>}
              </span>
            )}
            {l.desc && <span class="small dim tl-ldesc">{l.desc}</span>}
            <span class="small dim">
              {l.preset ? (l.cat === 'game' ? '游戏预设' : '办公预设') : '自定义'} · {l.els.length} 个控件
            </span>
          </span>
        </button>
        {renaming?.id === l.id ? (
          <div class="row" style={{ gap: 4, width: '100%' }}>
            <input
              class="input grow"
              value={renaming.name}
              maxLength={24}
              onInput={(e) => setRenaming({ id: l.id, name: (e.target as HTMLInputElement).value })}
              onKeyDown={(e) => e.key === 'Enter' && (p.onRename(l.id, renaming.name.trim() || l.name), setRenaming(null))}
            />
            <button class="btn sm primary" onClick={() => (p.onRename(l.id, renaming.name.trim() || l.name), setRenaming(null))}>
              确定
            </button>
          </div>
        ) : (
          <div class="tl-lact">
            <button class="btn sm" onClick={() => p.onEdit(l)}>
              {l.preset ? '复制自定义' : '编辑'}
            </button>
            <button class="btn sm" onClick={async () => (setCopied(false), setShare({ name: l.name, code: await p.onShare(l) }))}>
              分享码
            </button>
            {!l.preset && (
              <>
                <button class="btn sm" onClick={() => setRenaming({ id: l.id, name: l.name })}>
                  重命名
                </button>
                <button
                  class={`btn sm${delArm === l.id ? ' danger' : ''}`}
                  onClick={() => {
                    if (delArm === l.id) {
                      p.onDelete(l.id);
                      setDelArm('');
                    } else {
                      setDelArm(l.id);
                      setTimeout(() => setDelArm((x) => (x === l.id ? '' : x)), 3000);
                    }
                  }}
                >
                  {delArm === l.id ? '确认删除' : '删除'}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div class="tl-sheet pop tl-ui">
      <div class="row between tl-sheet-h">
        <h3 style={{ margin: 0 }}>键位预设与自定义</h3>
        <button class="btn sm icon-only" onClick={p.onClose} aria-label="关闭">
          <Icon name="close" size="sm" />
        </button>
      </div>
      <div class="row between wrap" style={{ gap: 6 }}>
        <div class="tl-tabs">
          {(
            [
              ['all', '全部'],
              ['office', '办公效率'],
              ['game', '游戏键位'],
              ['custom', `我的 (${p.custom.length})`],
            ] as [Tab, string][]
          ).map(([id, label]) => (
            <button key={id} class={`tl-tab${tab === id ? ' on' : ''}`} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
        <div class="row wrap" style={{ gap: 4 }}>
          <button class="btn sm primary" onClick={p.onNew}>
            <Icon name="plus" size="sm" /> 新建空白
          </button>
          <button class="btn sm" onClick={() => setImp(imp == null ? '' : null)}>
            导入分享码
          </button>
          <button class={`btn sm${p.keysOn ? ' active' : ''}`} onClick={p.onToggleKeys}>
            {p.keysOn ? '显示中' : '已隐藏'}
          </button>
        </div>
      </div>

      {imp != null && (
        <div class="well tl-box">
          <textarea class="input" rows={3} placeholder="粘贴 WPK1- 开头的键位分享码" value={imp} onInput={(e) => setImp((e.target as HTMLTextAreaElement).value)} />
          <div class="row" style={{ gap: 4 }}>
            <button
              class="btn sm"
              onClick={async () => {
                try {
                  setImp(await navigator.clipboard.readText());
                } catch {}
              }}
            >
              从剪贴板粘贴
            </button>
            <span class="grow" />
            <button class="btn sm primary" disabled={!imp.trim()} onClick={async () => (await p.onImport(imp)) && setImp(null)}>
              导入
            </button>
          </div>
        </div>
      )}
      {share && (
        <div class="well tl-box">
          <div class="small dim">
            「{share.name}」的键位分享码（{share.code.length} 字符），在「导入分享码」粘贴即可还原：
          </div>
          <textarea class="input tl-code" rows={3} readOnly value={share.code} onFocus={(e) => (e.target as HTMLTextAreaElement).select()} />
          <div class="row" style={{ gap: 4 }}>
            <button class="btn sm primary" onClick={async () => setCopied(await copy(share.code))}>
              {copied ? '已复制' : '复制'}
            </button>
            <span class="grow" />
            <button class="btn sm" onClick={() => setShare(null)}>
              关闭
            </button>
          </div>
        </div>
      )}
      <div class="tl-list scroll">
        {showCustom && p.custom.length > 0 && (
          <>
            <div class="small dim tl-sec">我的自定义键位</div>
            {p.custom.map(row)}
          </>
        )}
        {showPresets && (
          <>
            <div class="small dim tl-sec">内置预设（点击立即应用，「复制自定义」可基于预设微调）</div>
            {filteredPresets.map(row)}
          </>
        )}
        {tab === 'custom' && !p.custom.length && (
          <div class="small dim" style={{ padding: '16px 4px', textAlign: 'center' }}>
            还没有自定义键位 — 点击「新建空白」、复制任意预设或导入分享码即可创建
          </div>
        )}
      </div>
    </div>
  );
}
