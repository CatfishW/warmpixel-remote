// Key-layout editor (loaded on demand): drag to move, corner handle to resize,
// tap for properties, palette, undo, global opacity, binding picker
// (key grid / combo builder / mouse buttons) and a macro step list.
import { useEffect, useRef, useState } from 'preact/hooks';
import { HID } from '../input/keys.ts';
import { Icon } from '../ui/icons.tsx';
import { EDGE, ElView, place } from './elements.tsx';
import { clamp, codeLabel, comboLabel, KIND_INFO, KIND_ORDER, uid, type El, type Kind, type Layout, type Step } from './types.ts';

const GRID = 8;
const snap = (v: number) => Math.round(v / GRID) * GRID;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

interface PickReq {
  title: string;
  multi: boolean;
  mouse: boolean;
  value: string[];
  apply: (codes: string[]) => void;
}

export function Editor({ layout, all, onSave, onExit }: { layout: Layout; all: Layout[]; onSave: (l: Layout) => void; onExit: () => void }) {
  const [d, setD] = useState<Layout>(layout);
  const dRef = useRef(d);
  dRef.current = d;
  const undo = useRef<string[]>([]);
  const lastRec = useRef({ key: '', t: 0 });
  const [canUndo, setCanUndo] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'props' | 'add' | null>(null);
  const [pick, setPick] = useState<PickReq | null>(null);
  const [dirty, setDirty] = useState(false);
  const [armExit, setArmExit] = useState(false);
  const [low, setLow] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const toolRef = useRef<HTMLDivElement>(null);

  const record = (key = '') => {
    const now = performance.now();
    if (key && key === lastRec.current.key && now - lastRec.current.t < 900) {
      lastRec.current.t = now;
      return;
    }
    lastRec.current = { key, t: now };
    undo.current.push(JSON.stringify(dRef.current));
    if (undo.current.length > 80) undo.current.shift();
    setCanUndo(true);
  };
  const commit = (next: Layout, key: string | false = '') => {
    if (key !== false) record(key);
    dRef.current = next;
    setD(next);
    setDirty(true);
  };
  const setEl = (id: string, patch: Partial<El>, key: string | false = '') => commit({ ...dRef.current, els: dRef.current.els.map((e) => (e.id === id ? { ...e, ...patch } : e)) }, key);
  const doUndo = () => {
    const s = undo.current.pop();
    if (!s) return;
    const l = JSON.parse(s) as Layout;
    dRef.current = l;
    setD(l);
    setCanUndo(undo.current.length > 0);
    lastRec.current = { key: '', t: 0 };
    if (sel && !l.els.some((e) => e.id === sel)) {
      setSel(null);
      setSheet(null);
    }
  };
  const rect = () => box.current?.getBoundingClientRect() || new DOMRect(0, 0, innerWidth, innerHeight);

  const add = (k: Kind) => {
    const info = KIND_INFO[k];
    const el: El = { id: uid(), k, x: 0.5, y: 0.5, w: info.w, h: info.h, ...clone(info.def) };
    // big areas go underneath everything else
    const els = k === 'look' || k === 'point' ? [el, ...d.els] : [...d.els, el];
    commit({ ...d, els });
    setSel(el.id);
    setSheet(null);
  };
  const dup = (id: string) => {
    const e = d.els.find((x) => x.id === id);
    if (!e) return;
    const b = rect();
    const c: El = { ...clone(e), id: uid(), x: clamp(e.x + 16 / b.width, 0, 1), y: clamp(e.y + 16 / b.height, 0, 1) };
    commit({ ...d, els: [...d.els, c] });
    setSel(c.id);
  };
  const del = (id: string) => {
    commit({ ...d, els: d.els.filter((e) => e.id !== id) });
    setSel(null);
    setSheet(null);
  };
  const order = (id: string, top: boolean) => {
    const e = d.els.find((x) => x.id === id)!;
    const rest = d.els.filter((x) => x.id !== id);
    commit({ ...d, els: top ? [...rest, e] : [e, ...rest] });
  };

  // ---- drag to move / corner to resize (8 px grid)
  const startDrag = (e: PointerEvent, el: El, resize: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    const b = rect();
    const left0 = clamp(el.x * b.width - el.w / 2, EDGE, Math.max(EDGE, b.width - el.w - EDGE));
    const top0 = clamp(el.y * b.height - el.h / 2, EDGE, Math.max(EDGE, b.height - el.h - EDGE));
    const x0 = e.clientX,
      y0 = e.clientY,
      id = e.pointerId;
    const before = JSON.stringify(dRef.current);
    let moved = false;
    const mv = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      const dx = ev.clientX - x0,
        dy = ev.clientY - y0;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      if (!moved) {
        moved = true;
        undo.current.push(before);
        setCanUndo(true);
        lastRec.current = { key: '', t: 0 };
      }
      if (resize) {
        let w = Math.max(32, snap(el.w + dx)),
          h = Math.max(32, snap(el.h + dy));
        if (el.k === 'stick' || el.k === 'dpad') w = h = Math.max(w, h);
        w = Math.min(w, Math.floor((b.width - 2 * EDGE) / GRID) * GRID);
        h = Math.min(h, Math.floor((b.height - 2 * EDGE) / GRID) * GRID);
        setEl(el.id, { w, h, x: clamp((left0 + w / 2) / b.width, 0, 1), y: clamp((top0 + h / 2) / b.height, 0, 1) }, false);
      } else {
        const L = clamp(snap(left0 + dx), EDGE, Math.max(EDGE, b.width - el.w - EDGE));
        const T = clamp(snap(top0 + dy), EDGE, Math.max(EDGE, b.height - el.h - EDGE));
        setEl(el.id, { x: (L + el.w / 2) / b.width, y: (T + el.h / 2) / b.height }, false);
      }
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      removeEventListener('pointermove', mv);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      if (!moved && ev.type === 'pointerup') {
        setSel(el.id);
        setSheet('props');
        setPick(null);
      } else if (moved) setSel(el.id);
    };
    addEventListener('pointermove', mv);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };

  const save = () => onSave({ ...d, preset: false, t: Date.now() });
  const exit = () => {
    if (!dirty || armExit) return onExit();
    setArmExit(true);
    setTimeout(() => setArmExit(false), 3000);
  };
  const cur = d.els.find((e) => e.id === sel) || null;
  const names = (id: string) => all.find((l) => l.id === id)?.name;
  // open the sheet on the side away from the selected element so it stays reachable
  const land = matchMedia('(orientation: landscape)').matches;
  const side = !cur ? '' : land ? (cur.x > 0.5 ? 'left' : '') : cur.y > 0.5 ? 'top' : '';
  const toolCls = side === 'left' ? ' tr' : low ? ' low' : '';
  // portrait, element in the lower half: sheet goes to the top, under the toolbar
  const sheetTop = side === 'top' && !low && toolRef.current ? { top: toolRef.current.getBoundingClientRect().bottom + 8 + 'px' } : undefined;

  return (
    <div class="tl-editor tl-ui">
      <div
        class="tl-safe tl-egrid"
        ref={box}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            setSel(null);
            setSheet(null);
            setPick(null);
          }
        }}
      >
        {d.els.map((el) => (
          <div key={el.id} style={{ display: 'contents' }} onPointerDown={(e) => startDrag(e, el, false)}>
            <ElView el={el} op={(el.op ?? 1) * d.op} names={names} edit sel={el.id === sel} />
          </div>
        ))}
        {cur && (
          <div
            class="tl-handle"
            style={{ left: `calc(${place(cur).left} + ${Math.min(cur.w, rect().width - 2 * EDGE) - 22}px)`, top: `calc(${place(cur).top} + ${Math.min(cur.h, rect().height - 2 * EDGE) - 22}px)` }}
            onPointerDown={(e) => startDrag(e, cur, true)}
            aria-label="拖动调整大小"
          />
        )}
        {!d.els.length && <div class="tl-empty small">点「添加」放置按键、摇杆、视角区……</div>}
      </div>

      <div class={`tl-etool pop${toolCls}`} ref={toolRef}>
        <input class="input tl-name" value={d.name} maxLength={24} aria-label="键位名称" onInput={(e) => commit({ ...d, name: (e.target as HTMLInputElement).value }, 'name')} />
        <button class={`btn sm${sheet === 'add' ? ' active' : ' primary'}`} onClick={() => (setSheet(sheet === 'add' ? null : 'add'), setPick(null))}>
          <Icon name="plus" size="sm" />
          添加
        </button>
        <button class="btn sm" disabled={!canUndo} onClick={doUndo}>
          撤销
        </button>
        <label class="tl-op small">
          透明度
          <input type="range" min={0.1} max={1} step={0.05} value={d.op} onInput={(e) => commit({ ...d, op: +(e.target as HTMLInputElement).value }, 'op')} />
        </label>
        <button class="btn sm icon-only" onClick={() => setLow(!low)} aria-label="工具栏换到另一边">
          ⇅
        </button>
        <button class="btn sm primary" onClick={save}>
          保存
        </button>
        <button class={`btn sm${armExit ? ' danger' : ''}`} onClick={exit}>
          {armExit ? '放弃修改？' : '退出'}
        </button>
      </div>

      {sheet === 'add' && (
        <div class="tl-esheet pop scroll">
          <div class="row between tl-sheet-h">
            <h3 style={{ margin: 0 }}>添加元素</h3>
            <button class="btn sm icon-only" onClick={() => setSheet(null)} aria-label="关闭">
              <Icon name="close" size="sm" />
            </button>
          </div>
          <div class="tl-palette">
            {KIND_ORDER.map((k) => (
              <button class="tl-pal" onClick={() => add(k)}>
                <span class={`tl-pal-ico k-${k}`} />
                <span class="col" style={{ gap: 2, alignItems: 'flex-start' }}>
                  <span>{KIND_INFO[k].name}</span>
                  <span class="small dim">{KIND_INFO[k].hint}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {sheet === 'props' && cur && (
        <div class={`tl-esheet pop scroll ${side}`} style={sheetTop}>
          {pick ? (
            <BindPicker req={pick} onClose={() => setPick(null)} />
          ) : (
            <Props
              el={cur}
              all={all}
              self={d.id}
              setEl={(p, key) => setEl(cur.id, p, key)}
              setPick={setPick}
              onDup={() => dup(cur.id)}
              onDel={() => del(cur.id)}
              onOrder={(top) => order(cur.id, top)}
              onClose={() => (setSheet(null), setSel(null))}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ properties
function Slider({
  label,
  min,
  max,
  step,
  value,
  onInput,
  fmt = (v: number) => v.toFixed(1),
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onInput: (v: number) => void;
  fmt?: (v: number) => string;
}) {
  return (
    <label class="tl-sl">
      <span>
        {label} <b>{fmt(value)}</b>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onInput={(e) => onInput(+(e.target as HTMLInputElement).value)} />
    </label>
  );
}

function Bind({ label, codes, onPick, onClear }: { label: string; codes?: string[]; onPick: () => void; onClear?: () => void }) {
  return (
    <div class="field">
      <label>{label}</label>
      <div class="row" style={{ gap: 4 }}>
        <button class="btn grow tl-bindbtn" onClick={onPick}>
          {comboLabel(codes)}
        </button>
        {onClear && codes?.length ? (
          <button class="btn sm" onClick={onClear}>
            清除
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Props({
  el,
  all,
  self,
  setEl,
  setPick,
  onDup,
  onDel,
  onOrder,
  onClose,
}: {
  el: El;
  all: Layout[];
  self: string;
  setEl: (p: Partial<El>, key?: string | false) => void;
  setPick: (r: PickReq) => void;
  onDup: () => void;
  onDel: () => void;
  onOrder: (top: boolean) => void;
  onClose: () => void;
}) {
  const info = KIND_INFO[el.k];
  const [armDel, setArmDel] = useState(false);
  const pickCodes = (title: string, multi: boolean, value: string[] | undefined, apply: (c: string[]) => void, mouse = true) => setPick({ title, multi, mouse, value: value || [], apply });
  const steps = el.steps || [];
  const setSteps = (s: Step[]) => setEl({ steps: s });
  return (
    <div class="col" style={{ gap: 6 }}>
      <div class="row between tl-sheet-h">
        <h3 style={{ margin: 0 }}>{info.name}</h3>
        <button class="btn sm icon-only" onClick={onClose} aria-label="关闭">
          <Icon name="close" size="sm" />
        </button>
      </div>
      <div class="small dim">{info.hint}</div>
      <div class="field">
        <label>显示名称（留空自动）</label>
        <input class="input" value={el.label || ''} maxLength={12} onInput={(e) => setEl({ label: (e.target as HTMLInputElement).value || undefined }, 'label')} />
      </div>

      {(el.k === 'button' || el.k === 'toggle' || el.k === 'turbo') && (
        <Bind label="绑定（单键 / 组合键 / 鼠标键）" codes={el.codes} onPick={() => pickCodes('绑定按键', true, el.codes, (c) => setEl({ codes: c }))} />
      )}
      {el.k === 'point' && <Bind label="按下时按住" codes={el.codes} onPick={() => pickCodes('点按区按住的键', true, el.codes, (c) => setEl({ codes: c }))} />}
      {el.k === 'turbo' && <Slider label="连发频率（次/秒）" min={2} max={30} step={1} value={el.rate || 10} fmt={(v) => String(v)} onInput={(v) => setEl({ rate: v }, 'rate')} />}
      {el.k === 'button' && (
        <label class="check">
          <input type="checkbox" checked={!!el.drag} onChange={(e) => setEl({ drag: (e.target as HTMLInputElement).checked || undefined })} />
          <span>按住时拖动可转视角（开火键常用）</span>
        </label>
      )}
      {el.k === 'button' && el.drag && <Slider label="拖动灵敏度" min={0.2} max={4} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />}

      {el.k === 'macro' && (
        <div class="field">
          <label>宏步骤（按顺序执行，结束时自动松开未松开的键）</label>
          {steps.map((st, i) => (
            <div class="tl-step" key={i}>
              <select
                class="input tl-ssel"
                value={st.a}
                onChange={(e) => {
                  const a = (e.target as HTMLSelectElement).value as Step['a'];
                  const n = steps.slice();
                  n[i] = a === 'wait' ? { a, ms: 80 } : a === 'text' ? { a, s: '' } : { a, c: 'c' in st ? st.c : 'Space' };
                  setSteps(n);
                }}
              >
                <option value="tap">点按</option>
                <option value="down">按下</option>
                <option value="up">松开</option>
                <option value="wait">等待</option>
                <option value="text">文字</option>
              </select>
              {'c' in st && (
                <button
                  class="btn sm grow"
                  onClick={() =>
                    pickCodes(`步骤 ${i + 1}`, false, [st.c], ([c]) => {
                      const n = steps.slice();
                      n[i] = { ...st, c };
                      setSteps(n);
                    })
                  }
                >
                  {codeLabel(st.c)}
                </button>
              )}
              {st.a === 'wait' && (
                <span class="row grow" style={{ gap: 4 }}>
                  <input
                    class="input tl-num"
                    type="number"
                    min={0}
                    max={10000}
                    step={10}
                    value={st.ms}
                    onInput={(e) => {
                      const n = steps.slice();
                      n[i] = { a: 'wait', ms: clamp(+(e.target as HTMLInputElement).value || 0, 0, 10000) };
                      setEl({ steps: n }, 'step' + i);
                    }}
                  />
                  <span class="small">ms</span>
                </span>
              )}
              {st.a === 'text' && (
                <input
                  class="input grow"
                  value={st.s}
                  placeholder="要输入的文字"
                  onInput={(e) => {
                    const n = steps.slice();
                    n[i] = { a: 'text', s: (e.target as HTMLInputElement).value };
                    setEl({ steps: n }, 'step' + i);
                  }}
                />
              )}
              <button class="btn sm icon-only" disabled={i === 0} onClick={() => setSteps(move(steps, i, -1))} aria-label="上移">
                ↑
              </button>
              <button class="btn sm icon-only" disabled={i === steps.length - 1} onClick={() => setSteps(move(steps, i, 1))} aria-label="下移">
                ↓
              </button>
              <button class="btn sm icon-only" onClick={() => setSteps(steps.filter((_, j) => j !== i))} aria-label="删除步骤">
                ✕
              </button>
            </div>
          ))}
          <div class="row wrap" style={{ gap: 4 }}>
            <button class="btn sm" onClick={() => pickCodes('添加按键步骤', false, [], ([c]) => setSteps([...steps, { a: 'tap', c }]))}>
              + 按键
            </button>
            <button class="btn sm" onClick={() => setSteps([...steps, { a: 'wait', ms: 80 }])}>
              + 延时
            </button>
            <button class="btn sm" onClick={() => setSteps([...steps, { a: 'text', s: '' }])}>
              + 文字
            </button>
          </div>
        </div>
      )}

      {(el.k === 'stick' || el.k === 'dpad') && (
        <div class="field">
          <label>模式</label>
          <div class="seg">
            {(el.k === 'stick' ? (['wasd', 'arrows', 'mouse', 'custom'] as const) : (['arrows', 'wasd', 'custom'] as const)).map((m) => (
              <button
                class={(el.mode || (el.k === 'stick' ? 'wasd' : 'arrows')) === m ? 'on' : ''}
                onClick={() => setEl({ mode: m, dirs: m === 'custom' ? el.dirs || ['KeyW', 'KeyA', 'KeyS', 'KeyD'] : el.dirs })}
              >
                {{ wasd: 'WASD', arrows: '方向键', mouse: '鼠标移动', custom: '自定义' }[m]}
              </button>
            ))}
          </div>
        </div>
      )}
      {(el.k === 'stick' || el.k === 'dpad') && el.mode === 'custom' && (
        <div class="tl-dirs">
          {['上', '左', '下', '右'].map((n, i) => (
            <button
              class="btn sm"
              onClick={() =>
                pickCodes(`方向「${n}」`, false, [(el.dirs || [])[i]], ([c]) => {
                  const ds = (el.dirs || ['KeyW', 'KeyA', 'KeyS', 'KeyD']).slice();
                  ds[i] = c;
                  setEl({ dirs: ds });
                })
              }
            >
              {n}：{codeLabel((el.dirs || [])[i] || '?')}
            </button>
          ))}
        </div>
      )}
      {el.k === 'stick' && el.mode !== 'mouse' && (
        <Bind
          label="推到边缘时额外按下（如冲刺 Shift，可留空）"
          codes={el.edge ? [el.edge] : []}
          onPick={() => pickCodes('推到边缘时按下', false, el.edge ? [el.edge] : [], ([c]) => setEl({ edge: c }))}
          onClear={() => setEl({ edge: undefined })}
        />
      )}
      {el.k === 'stick' && el.mode === 'mouse' && <Slider label="鼠标速度" min={0.2} max={4} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />}

      {el.k === 'look' && (
        <>
          <Slider label="视角灵敏度" min={0.2} max={5} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />
          <label class="check">
            <input type="checkbox" checked={!!el.fire} onChange={(e) => setEl({ fire: (e.target as HTMLInputElement).checked ? 'Mouse0' : undefined })} />
            <span>轻点开火</span>
          </label>
          {el.fire && <Bind label="轻点时点按" codes={[el.fire]} onPick={() => pickCodes('轻点时点按', false, [el.fire!], ([c]) => setEl({ fire: c }))} />}
          <Bind
            label="拖动时按住（如 MMO 右键转镜头，可留空）"
            codes={el.codes}
            onPick={() => pickCodes('拖动时按住', true, el.codes, (c) => setEl({ codes: c.length ? c : undefined }))}
            onClear={() => setEl({ codes: undefined })}
          />
        </>
      )}

      {el.k === 'scroll' && (
        <>
          <div class="field">
            <label>方向</label>
            <div class="seg">
              <button class={!el.horiz ? 'on' : ''} onClick={() => setEl({ horiz: undefined, w: Math.min(el.w, el.h), h: Math.max(el.w, el.h) })}>
                竖向
              </button>
              <button class={el.horiz ? 'on' : ''} onClick={() => setEl({ horiz: true, w: Math.max(el.w, el.h), h: Math.min(el.w, el.h) })}>
                横向
              </button>
            </div>
          </div>
          <Slider label="滚动速度" min={0.2} max={4} step={0.1} value={el.sens ?? 1} onInput={(v) => setEl({ sens: v }, 'sens')} />
        </>
      )}

      {el.k === 'switch' && (
        <div class="field">
          <label>切换到</label>
          <select class="input" value={el.to} onChange={(e) => setEl({ to: (e.target as HTMLSelectElement).value })}>
            {all
              .filter((l) => l.id !== self)
              .map((l) => (
                <option value={l.id}>{l.name}</option>
              ))}
          </select>
        </div>
      )}

      <div class="field">
        <label>
          尺寸 {el.w}×{el.h}
        </label>
        <div class="row wrap" style={{ gap: 4 }}>
          <span class="small">宽</span>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { w: Math.max(32, el.w - GRID) }), 'w')}>
            −
          </button>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { w: el.w + GRID }), 'w')}>
            +
          </button>
          <span class="small" style={{ marginLeft: 8 }}>
            高
          </span>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { h: Math.max(32, el.h - GRID) }), 'h')}>
            −
          </button>
          <button class="btn sm icon-only" onClick={() => setEl(sq(el, { h: el.h + GRID }), 'h')}>
            +
          </button>
        </div>
      </div>
      <Slider label="透明度" min={0.1} max={1} step={0.05} value={el.op ?? 1} fmt={(v) => Math.round(v * 100) + '%'} onInput={(v) => setEl({ op: v }, 'op')} />
      <div class="row wrap" style={{ gap: 4 }}>
        <button class="btn sm" onClick={onDup}>
          复制
        </button>
        <button class="btn sm" onClick={() => onOrder(true)}>
          置顶
        </button>
        <button class="btn sm" onClick={() => onOrder(false)}>
          置底
        </button>
        <span class="grow" />
        <button class={`btn sm${armDel ? ' danger' : ''}`} onClick={() => (armDel ? onDel() : (setArmDel(true), setTimeout(() => setArmDel(false), 3000)))}>
          {armDel ? '确认删除' : '删除'}
        </button>
      </div>
    </div>
  );
}

const sq = (el: El, p: { w?: number; h?: number }): Partial<El> => {
  if (el.k === 'stick' || el.k === 'dpad') {
    const v = p.w ?? p.h!;
    return { w: v, h: v };
  }
  return p;
};
const move = <T,>(a: T[], i: number, d: number): T[] => {
  const n = a.slice();
  const [x] = n.splice(i, 1);
  n.splice(i + d, 0, x);
  return n;
};

// ------------------------------------------------------------------ binding picker
const GROUPS: [string, string[]][] = [
  ['鼠标', ['Mouse0', 'Mouse1', 'Mouse2', 'Mouse3', 'Mouse4', 'WheelUp', 'WheelDown']],
  ['字母', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => 'Key' + c)],
  ['数字', '1234567890'.split('').map((c) => 'Digit' + c)],
  ['F键', Array.from({ length: 12 }, (_, i) => 'F' + (i + 1))],
  ['修饰', ['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft', 'ControlRight', 'ShiftRight', 'AltRight', 'MetaRight']],
  ['功能', ['Space', 'Enter', 'Escape', 'Tab', 'Backspace', 'CapsLock', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'PrintScreen', 'ContextMenu', 'Pause', 'ScrollLock']],
  ['方向', ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']],
  ['符号', ['Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash']],
  ['小键盘', [...'0123456789'.split('').map((c) => 'Numpad' + c), 'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal', 'NumpadEnter', 'NumLock']],
  ['媒体', ['AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp']],
];
const isMouse = (c?: string) => !!c && /^(Mouse|Wheel)/.test(c);

function BindPicker({ req, onClose }: { req: PickReq; onClose: () => void }) {
  const [codes, setCodes] = useState<string[]>(req.value.filter(Boolean));
  const [combo, setCombo] = useState(req.multi && req.value.length > 1);
  const groups = req.mouse ? GROUPS : GROUPS.slice(1);
  const first = req.value[0];
  const [g, setG] = useState(
    () =>
      Math.max(
        0,
        groups.findIndex((x) => x[1].includes(first)),
      ) || (req.mouse ? (isMouse(first) ? 0 : 1) : 0),
  );
  const tap = (c: string) => {
    if (combo) setCodes((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : [...cs, c].slice(0, 6)));
    else {
      req.apply([c]);
      onClose();
    }
  };
  // a hardware keyboard (tablet) can record directly
  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      if (!HID[e.code] || (e.target as HTMLElement)?.matches?.('input,textarea,select')) return;
      e.preventDefault();
      tap(e.code);
    };
    addEventListener('keydown', kd);
    return () => removeEventListener('keydown', kd);
  });
  return (
    <div class="tl-bind col" style={{ gap: 6 }}>
      <div class="row between tl-sheet-h">
        <h3 style={{ margin: 0 }}>{req.title}</h3>
        <button class="btn sm" onClick={onClose}>
          返回
        </button>
      </div>
      {req.multi && (
        <div class="seg">
          <button class={!combo ? 'on' : ''} onClick={() => setCombo(false)}>
            单键
          </button>
          <button class={combo ? 'on' : ''} onClick={() => setCombo(true)}>
            组合键
          </button>
        </div>
      )}
      {combo && (
        <div class="well tl-combo">
          <div class="tl-chips">{codes.length ? codes.map((c) => <span class="tag sage">{codeLabel(c)}</span>) : <span class="small dim">依次点击要同时按下的键（按下顺序 = 点击顺序）</span>}</div>
          <div class="row" style={{ gap: 4 }}>
            <button class="btn sm" onClick={() => setCodes([])}>
              清空
            </button>
            <span class="grow" />
            <button
              class="btn sm primary"
              disabled={!codes.length}
              onClick={() => {
                req.apply(codes);
                onClose();
              }}
            >
              完成：{comboLabel(codes)}
            </button>
          </div>
        </div>
      )}
      <div class="tl-groups">
        {groups.map((x, i) => (
          <button class={g === i ? 'on' : ''} onClick={() => setG(i)}>
            {x[0]}
          </button>
        ))}
      </div>
      <div class="tl-kgrid">
        {groups[g][1].map((c) => (
          <button class={`tl-kb${codes.includes(c) ? ' on' : ''}`} onClick={() => tap(c)}>
            {codeLabel(c)}
          </button>
        ))}
      </div>
      <div class="small dim">提示：连接了实体键盘时，直接按键也能录入。</div>
    </div>
  );
}
