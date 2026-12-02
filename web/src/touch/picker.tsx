// Layout picker sheet: presets + custom layouts with rectangle thumbnails,
// new / rename / delete / edit, 键位分享码 export & import.
import { useState } from 'preact/hooks';
import { Icon } from '../ui/icons.tsx';
import { clamp, type Kind, type Layout } from './types.ts';

const FILL: Record<Kind, string> = {
  button: '#f3ead8',
  toggle: '#dbe7d4',
  turbo: '#f6d9cf',
  macro: '#fbefc9',
  stick: '#7e9e76',
  dpad: '#7e9e76',
  look: 'rgba(241,199,91,.28)',
  point: 'rgba(126,158,118,.3)',
  scroll: '#a3987f',
  switch: '#f1c75b',
};

/** Thumbnail drawn with rectangles on a reference 800×370 landscape screen. */
export function Thumb({ l, w = 104 }: { l: Layout; w?: number }) {
  const W = 800,
    H = 370;
  return (
    <svg class="tl-thumb" width={w} height={Math.round((w * H) / W)} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <rect width={W} height={H} fill="#15130f" />
      {l.els.map((e) => {
        const ew = Math.min(e.w, W),
          eh = Math.min(e.h, H);
        return <rect x={clamp(e.x * W - ew / 2, 0, W - ew)} y={clamp(e.y * H - eh / 2, 0, H - eh)} width={ew} height={eh} fill={FILL[e.k]} stroke="#000" stroke-width={6} />;
      })}
    </svg>
  );
}

export interface PickerProps {
  presets: Layout[];
  custom: Layout[];
  active: string;
  keysOn: boolean;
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

export function Picker(p: PickerProps) {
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

  const row = (l: Layout) => (
    <div key={l.id} class={`tl-lrow${p.active === l.id ? ' on' : ''}`}>
      <button class="tl-lmain" onClick={() => p.onUse(l.id)} aria-label={`使用 ${l.name}`}>
        <Thumb l={l} />
        <span class="col" style={{ gap: 2, alignItems: 'flex-start', minWidth: 0 }}>
          {renaming?.id === l.id ? null : <span class="ellipsis">{l.name}</span>}
          <span class="small dim">
            {l.preset ? '预设' : '自定义'} · {l.els.length} 个按键{p.active === l.id ? ' · 使用中' : ''}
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
            {l.preset ? '复制编辑' : '编辑'}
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

  return (
    <div class="tl-sheet pop tl-ui">
      <div class="row between tl-sheet-h">
        <h3 style={{ margin: 0 }}>键位方案</h3>
        <button class="btn sm icon-only" onClick={p.onClose} aria-label="关闭">
          <Icon name="close" size="sm" />
        </button>
      </div>
      <div class="row wrap" style={{ gap: 4 }}>
        <button class="btn sm primary" onClick={p.onNew}>
          <Icon name="plus" size="sm" /> 新建空白
        </button>
        <button class="btn sm" onClick={() => setImp(imp == null ? '' : null)}>
          导入分享码
        </button>
        <button class={`btn sm${p.keysOn ? ' active' : ''}`} onClick={p.onToggleKeys}>
          {p.keysOn ? '键位：显示中' : '键位：已隐藏'}
        </button>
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
            「{share.name}」的键位分享码（{share.code.length} 字符），发给朋友，在「导入分享码」里粘贴即可：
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
        <div class="small dim tl-sec">预设（只读模板，编辑会创建副本）</div>
        {p.presets.map(row)}
        <div class="small dim tl-sec">我的键位</div>
        {p.custom.length ? (
          p.custom.map(row)
        ) : (
          <div class="small dim" style={{ padding: '6px 4px' }}>
            还没有自定义键位 — 新建、复制预设或导入分享码
          </div>
        )}
      </div>
    </div>
  );
}
