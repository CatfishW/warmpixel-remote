// Mobile touch input for Warmpixel Remote — see docs/TOUCH.md & docs/UU-TOUCH-ANALYSIS.md.
// Pointer modes (触控板 / 直接点击 / 游戏视角), pinch-zoom, virtual keyboard + IME,
// UU-style translucent circular key layouts with semantic mouse/scroll/action widgets,
// radial wheel & list folders, right-edge quick rail, and a non-blocking key customizer.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as P from '../input/proto.ts';
import type { RemoteSession } from '../net/session.ts';
import type { ViewPrefs } from '../store.ts';
import type { VideoGeom } from '../ui/SessionView.tsx';
import { toast } from '../ui/common.tsx';
import '../styles/touch.css';
import { Ball, Menu } from './ball.tsx';
import { ElView, fireFolderItem, FolderOverlay, startEl, type ElCtx, type FolderPopupState, type Track } from './elements.tsx';
import { Keys, Rel, Wheel, type Sess } from './engine.ts';
import { Pad, Zoom } from './gestures.ts';
import { VecCursor } from './icons.tsx';
import { ImeBar, Kbd, Keyboard } from './keyboard.tsx';
import { Picker } from './picker.tsx';
import { PixCursor } from './pix.tsx';
import { PRESETS } from './presets.ts';
import { QuickRail } from './rail.tsx';
import { allLayouts, cloneLayout, decodeShare, encodeShare, findLayout, hostLayout, loadLayouts, loadUI, saveLayouts, saveUI, setHostLayout, type TouchUI } from './storage.ts';
import { uid, type ActionId, type Layout } from './types.ts';

type MutableRef<T> = { current: T };

export interface TouchProps {
  s: RemoteSession;
  geom: MutableRef<VideoGeom>;
  prefs: ViewPrefs;
  setPrefs: (p: Partial<ViewPrefs>) => void;
  openPanel: (p: string) => void;
  /** Refit the remote desktop after an explicit request from the toolbar. */
  pictureReset?: number;
  onFit?: () => void;
  /** The remote picture element (apply CSS transform here for pinch-zoom / pan). */
  video: { current: HTMLVideoElement | null };
  /** Recompute geom after changing the video's transform. */
  remeasure: () => void;
}

type Route = { t: Track; kind: 'bg' | 'el' | 'vk' };
const isUI = (t: EventTarget | null) => !!(t as Element | null)?.closest?.('.tl-ui');
const isField = (t: EventTarget | null) => !!(t as Element | null)?.closest?.('input,textarea,select,[contenteditable],.xterm');

export function TouchLayer(props: TouchProps) {
  const { s, geom, prefs, setPrefs, openPanel, video } = props;
  const sess = s as unknown as Sess;
  const live = useRef(props);
  live.current = props;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const [custom, setCustom] = useState<Layout[]>(loadLayouts);
  const customRef = useRef(custom);
  customRef.current = custom;
  const [ui, setUIState] = useState<TouchUI>(loadUI);
  const [kbdOn, setKbdOn] = useState(false);
  const [imeOn, setImeOn] = useState(false);
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const [editing, setEditing] = useState<Layout | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [Ed, setEd] = useState<any>(null);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [peeking, setPeeking] = useState(false);
  const [rightMode, setRightMode] = useState(false);
  const rightModeRef = useRef(false);
  rightModeRef.current = rightMode;
  const [openFolder, setOpenFolderState] = useState<FolderPopupState | null>(null);
  const openFolderRef = useRef<FolderPopupState | null>(null);
  openFolderRef.current = openFolder;
  const [land, setLand] = useState(() => innerWidth > innerHeight);
  const [, setTick] = useState(0);

  const layout = findLayout(custom, prefs.layout) || PRESETS[0];
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const root = useRef<HTMLDivElement>(null);
  const curRef = useRef<HTMLDivElement>(null);
  const fxRef = useRef<HTMLDivElement>(null);
  const imeRef = useRef<HTMLInputElement>(null);
  const routes = useRef(new Map<number, Route>()).current;

  const mac = (s as any).hello?.host?.os === 'darwin';
  const macRef = useRef(mac);
  macRef.current = mac;

  const setUI = (u: Partial<TouchUI>) =>
    setUIState((o) => {
      const n = { ...o, ...u };
      saveUI(n);
      return n;
    });

  const setOpenFolder = (f: FolderPopupState | null) => {
    openFolderRef.current = f;
    setOpenFolderState(f);
  };

  const openIme = () => {
    imeRef.current?.focus({ preventScroll: true });
    setImeOn(true);
    setKbdOn(false);
    setMenu(false);
  };

  // ---- per-session engine
  const eng = useMemo(() => {
    const keys = new Keys(sess, () => prefsRef.current.touchHaptics !== false);
    const kbd = new Kbd(keys);
    const placeCursor = () => {
      const c = curRef.current;
      if (!c) return;
      if ((prefsRef.current.touchMode || 'trackpad') !== 'trackpad' || editingRef.current) {
        c.style.display = 'none';
        return;
      }
      const [x, y] = pad.cursorClient();
      c.style.display = 'block';
      c.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    };
    const zoom = new Zoom(
      video,
      () => live.current.remeasure(),
      geom,
      (z) => {
        setZoomLevel(z);
        placeCursor();
      },
    );
    const flash = (x: number, y: number, kind: string) => {
      const fx = fxRef.current;
      if (!fx) return;
      const d = document.createElement('i');
      d.className = 'tl-flash ' + kind;
      d.style.left = x + 'px';
      d.style.top = y + 'px';
      fx.appendChild(d);
      setTimeout(() => d.remove(), 420);
    };
    const pad = new Pad({
      s: sess,
      keys,
      geom,
      zoom,
      prefs: () => prefsRef.current,
      onCursor: placeCursor,
      toggleKbd: (show) => setKbdOn((v) => show ?? !v),
      flash,
      afterClick: () => kbd.releaseOnce(),
      rightMode: () => rightModeRef.current,
    });
    const toggles = new Set<string>();
    const macros = new Map<string, () => void>();

    const sendDesktop = () => {
      keys.buzz(10);
      if (macRef.current) void keys.tap(['F11'], 28);
      else void keys.tap(['MetaLeft', 'KeyD'], 28);
    };
    const sendWindows = () => {
      keys.buzz(10);
      if (macRef.current) void keys.tap(['ControlLeft', 'ArrowUp'], 28);
      else void keys.tap(['MetaLeft', 'Tab'], 28);
    };

    const runAction = (act: ActionId) => {
      switch (act) {
        case 'keyboard':
          setKbdOn((v) => !v);
          setMenu(false);
          break;
        case 'ime':
          openIme();
          break;
        case 'zoom': {
          const [cx, cy] = pad.cursorClient();
          const z = zoom.cycle(cx, cy);
          toast(z > 1.05 ? `缩放 ${z.toFixed(2).replace(/\.00$/, '')}×` : '缩放已复位');
          break;
        }
        case 'desktop':
          sendDesktop();
          break;
        case 'windows':
          sendWindows();
          break;
        case 'peek':
          setPeeking((v) => !v);
          break;
        case 'rmode':
          setRightMode((v) => {
            const next = !v;
            toast(next ? '已开启右键点击模式（轻点即右键）' : '已恢复左键点击');
            return next;
          });
          break;
        case 'ops':
          setMenu((m) => !m);
          break;
        case 'mode': {
          const order: ViewPrefs['touchMode'][] = ['trackpad', 'direct', 'game'];
          const names: Record<ViewPrefs['touchMode'], string> = { trackpad: '触控板', direct: '直接点击', game: '游戏视角' };
          const cur = prefsRef.current.touchMode || 'trackpad';
          const next = order[(order.indexOf(cur) + 1) % order.length];
          live.current.setPrefs({ touchMode: next });
          toast('指针模式：' + names[next]);
          break;
        }
        case 'fit':
          if (live.current.onFit) live.current.onFit();
          else {
            zoom.reset();
            placeCursor();
          }
          break;
      }
    };

    const ctx: ElCtx = {
      s: sess,
      keys,
      rel: new Rel(sess),
      wheel: new Wheel(sess),
      geom,
      prefs: () => prefsRef.current,
      toggles,
      onToggle: () => setTick((t) => t + 1),
      switchTo: (id) => {
        const l = findLayout(customRef.current, id);
        if (!l) return toast('目标键位不存在（可能是别人的自定义键位）', 'err');
        live.current.setPrefs({ layout: id, touchKeys: true });
        setHostLayout(sess.hostId, id);
        toast('键位：' + l.name);
      },
      runAction,
      activeActions: new Set<ActionId>(),
      zoomLevel: 1,
      openFolder: null,
      setOpenFolder,
      macros,
      setCursor: (q) => {
        pad.cur = q;
        pad.lastLocal = performance.now();
        placeCursor();
      },
    };
    const releaseAll = (hostToo: boolean) => {
      for (const r of routes.values()) r.t.cancel();
      routes.clear();
      pad.cancelAll();
      setOpenFolder(null);
      for (const c of [...macros.values()]) c();
      macros.clear();
      if (toggles.size) {
        toggles.clear();
        setTick((t) => t + 1);
      }
      kbd.reset();
      keys.releaseAll(hostToo);
    };
    return { keys, kbd, zoom, pad, ctx, placeCursor, releaseAll, sendDesktop, sendWindows };
  }, [s]);

  // Keep live visual refs on ctx synchronized
  eng.ctx.openFolder = openFolder;
  eng.ctx.zoomLevel = zoomLevel;
  eng.ctx.activeActions.clear();
  if (zoomLevel > 1.05) eng.ctx.activeActions.add('zoom');
  if (peeking) eng.ctx.activeActions.add('peek');
  if (rightMode) eng.ctx.activeActions.add('rmode');
  if (kbdOn) eng.ctx.activeActions.add('keyboard');

  // ---- pointer router + safety nets
  useEffect(() => {
    const el = root.current!;
    const { pad, kbd, ctx, zoom, placeCursor, releaseAll, keys } = eng;
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (isUI(t)) return;
      e.preventDefault();
      const old = routes.get(e.pointerId);
      if (old) {
        routes.delete(e.pointerId);
        old.t.cancel();
      }
      const vk = t.closest?.('[data-vk]') as HTMLElement | null;
      if (vk) {
        routes.set(e.pointerId, { t: kbd.press(vk.dataset.vk!, vk), kind: 'vk' });
        return;
      }
      const en = t.closest?.('[data-eid]') as HTMLElement | null;
      if (en) {
        const def = layoutRef.current.els.find((x) => x.id === en.dataset.eid);
        const tr = def && startEl(def, en, e, ctx);
        if (tr) routes.set(e.pointerId, { t: tr, kind: 'el' });
        return;
      }
      if (t.closest?.('[data-block]')) return;
      setMenu(false);
      if (openFolderRef.current?.sticky) setOpenFolder(null);
      pad.down(e);
      const id = e.pointerId;
      routes.set(id, { t: { move: (ev) => pad.move(ev), up: (ev) => pad.up(ev), cancel: () => pad.cancel(id) }, kind: 'bg' });
    };
    const move = (e: PointerEvent) => {
      const r = routes.get(e.pointerId);
      if (!r?.t.move) return;
      const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
      if (list && list.length > 1) {
        for (let i = 0; i < list.length; i++) r.t.move(list[i]);
      } else {
        r.t.move(e);
      }
    };
    const up = (e: PointerEvent) => {
      const r = routes.get(e.pointerId);
      if (!r) return;
      routes.delete(e.pointerId);
      r.t.up ? r.t.up(e) : r.t.cancel();
    };
    const cancel = (e: PointerEvent) => {
      const r = routes.get(e.pointerId);
      if (!r) return;
      routes.delete(e.pointerId);
      r.t.cancel();
    };
    const touch = (e: TouchEvent) => {
      if (!isUI(e.target) && e.cancelable) e.preventDefault();
    };
    const touchEnd = (e: TouchEvent) => {
      if (e.touches.length) return;
      setTimeout(() => {
        for (const [id, r] of [...routes]) {
          routes.delete(id);
          r.t.cancel();
        }
      }, 0);
    };
    const noGesture = (e: Event) => e.preventDefault();
    const ctxMenu = (e: Event) => !isUI(e.target) && e.preventDefault();
    const hw = new Set<string>();
    const hide = () => {
      if (!document.hidden) return;
      hw.clear();
      releaseAll(true);
    };
    const panic = () => {
      hw.clear();
      releaseAll(true);
    };
    const resize = () => {
      setLand(innerWidth > innerHeight);
      zoom.invalidate();
      setOpenFolder(null);
      requestAnimationFrame(placeCursor);
    };
    const v = video.current;
    const curpos = (ev: Event) => {
      const p = (ev as CustomEvent).detail;
      if (p && typeof p.x === 'number') pad.hostCursor(p.x, p.y);
    };
    const kd = (e: KeyboardEvent) => {
      if (isField(e.target) || e.isComposing || editingRef.current) return;
      const b = P.key(e.code, true);
      if (!b) return;
      e.preventDefault();
      if (!hw.has(e.code)) {
        hw.add(e.code);
        keys.down(e.code);
      } else sess.input(b);
    };
    const ku = (e: KeyboardEvent) => {
      if (!hw.delete(e.code)) return;
      e.preventDefault();
      keys.up(e.code);
    };
    el.addEventListener('pointerdown', down);
    addEventListener('pointermove', move, { passive: true });
    addEventListener('pointerup', up);
    addEventListener('pointercancel', cancel);
    el.addEventListener('touchstart', touch, { passive: false });
    el.addEventListener('touchmove', touch, { passive: false });
    el.addEventListener('touchend', touchEnd);
    el.addEventListener('touchcancel', touchEnd);
    el.addEventListener('gesturestart', noGesture as any);
    el.addEventListener('contextmenu', ctxMenu);
    document.addEventListener('visibilitychange', hide);
    addEventListener('pagehide', panic);
    addEventListener('blur', panic);
    addEventListener('resize', resize);
    v?.addEventListener('resize', resize);
    s.addEventListener('curpos', curpos);
    addEventListener('keydown', kd);
    addEventListener('keyup', ku);
    requestAnimationFrame(placeCursor);
    return () => {
      el.removeEventListener('pointerdown', down);
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', cancel);
      el.removeEventListener('touchstart', touch);
      el.removeEventListener('touchmove', touch);
      el.removeEventListener('touchend', touchEnd);
      el.removeEventListener('touchcancel', touchEnd);
      el.removeEventListener('gesturestart', noGesture as any);
      el.removeEventListener('contextmenu', ctxMenu);
      document.removeEventListener('visibilitychange', hide);
      removeEventListener('pagehide', panic);
      removeEventListener('blur', panic);
      removeEventListener('resize', resize);
      v?.removeEventListener('resize', resize);
      s.removeEventListener('curpos', curpos);
      removeEventListener('keydown', kd);
      removeEventListener('keyup', ku);
      releaseAll(true);
      zoom.invalidate();
    };
  }, [eng]);

  useEffect(() => () => eng.releaseAll(false), [layout, eng]);
  useEffect(() => eng.placeCursor(), [prefs.touchMode, editing, eng]);

  // Per-host default layout (plus smart first-time macOS preset recommendation)
  useEffect(() => {
    const id = hostLayout(s.hostId);
    if (id && id !== prefsRef.current.layout && findLayout(customRef.current, id)) {
      setPrefs({ layout: id });
    } else if (!id && mac && prefsRef.current.layout === 'office') {
      setPrefs({ layout: 'mac-pro' });
    }
  }, [s, mac]);

  // ---- actions
  const nameOf = (id: string) => findLayout(custom, id)?.name;
  const useLayout = (id: string) => {
    setPrefs({ layout: id, touchKeys: true });
    setHostLayout(s.hostId, id);
    setPicker(false);
    setPeeking(false);
    setOpenFolder(null);
    const l = findLayout(custom, id);
    if (l) toast('键位：' + l.name);
  };
  const edit = async (l: Layout) => {
    const draft: Layout = l.preset ? cloneLayout(l, l.name + ' · 我的') : JSON.parse(JSON.stringify(l));
    eng.releaseAll(false);
    if (!Ed) {
      try {
        const m = await import('./editor.tsx');
        setEd(() => m.Editor);
      } catch {
        return toast('编辑器加载失败，请检查网络', 'err');
      }
    }
    setPicker(false);
    setMenu(false);
    setKbdOn(false);
    setPeeking(false);
    setEditing(draft);
  };
  const saveEdit = (l: Layout) => {
    const list = customRef.current.some((x) => x.id === l.id) ? customRef.current.map((x) => (x.id === l.id ? l : x)) : [...customRef.current, l];
    setCustom(list);
    saveLayouts(list);
    setPrefs({ layout: l.id, touchKeys: true });
    setHostLayout(s.hostId, l.id);
    setEditing(null);
    toast('键位已保存', 'ok');
  };
  const rename = (id: string, name: string) => {
    const list = custom.map((x) => (x.id === id ? { ...x, name, t: Date.now() } : x));
    setCustom(list);
    saveLayouts(list);
  };
  const remove = (id: string) => {
    const list = custom.filter((x) => x.id !== id);
    setCustom(list);
    saveLayouts(list);
    if (prefs.layout === id) setPrefs({ layout: mac ? 'mac-pro' : 'office' });
    toast('已删除');
  };
  const importCode = async (code: string) => {
    try {
      const l = await decodeShare(code);
      const names = new Set(allLayouts(custom).map((x) => x.name));
      while (names.has(l.name)) l.name += '′';
      const list = [...custom, l];
      setCustom(list);
      saveLayouts(list);
      useLayout(l.id);
      setPicker(true);
      toast(`已导入「${l.name}」`, 'ok');
      return true;
    } catch (err: any) {
      toast(err?.message || '导入失败', 'err');
      return false;
    }
  };
  const releaseKeys = () => {
    eng.releaseAll(true);
    setMenu(false);
    toast('已松开所有按键');
  };

  useEffect(() => {
    eng.zoom.invalidate();
    eng.placeCursor();
  }, [eng, prefs.scale, props.pictureReset]);

  const uu = prefs.touchStyle !== 'pixel';
  const showRail = prefs.touchRail !== false;
  const quickIds = mac ? ['uu-mac-shot', 'mac-pro', 'mac-full', 'office'] : ['win-pro', 'office', 'uu-mac-shot', 'fps'];
  const quickPresets = quickIds.map((id) => PRESETS.find((x) => x.id === id)).filter(Boolean) as Layout[];
  const zoomed = zoomLevel > 1.001;
  const hasActiveMode = rightMode || peeking || zoomed;

  return (
    <div class={`tl-root${uu ? ' tl-uu' : ''}`} ref={root}>
      <div class="tl-safe">
        {!editing &&
          prefs.touchKeys !== false &&
          layout.els.map((el) => {
            if (peeking && !(el.k === 'action' && el.act === 'peek')) return null;
            const actOn = el.k === 'action' && el.act ? eng.ctx.activeActions.has(el.act) : openFolder?.el.id === el.id;
            return (
              <ElView
                key={el.id}
                el={el}
                op={(el.op ?? 1) * layout.op}
                locked={eng.ctx.toggles.has(el.id)}
                active={actOn}
                zoomLevel={zoomLevel}
                names={nameOf}
                uu={uu}
              />
            );
          })}

        {!editing && rightMode && (
          <button type="button" class="tl-status-pill tl-ui" onClick={() => setRightMode(false)}>
            右键点击模式 · 点此退出
          </button>
        )}

        {!editing && showRail && (
          <QuickRail
            collapsed={!!ui.railCollapsed}
            onToggleCollapse={() => setUI({ railCollapsed: !ui.railCollapsed })}
            menuOpen={menu}
            kbdOn={kbdOn}
            hasActiveMode={hasActiveMode}
            onOps={() => setMenu((m) => !m)}
            onKbd={() => (setKbdOn((v) => !v), setMenu(false))}
            onIme={openIme}
            onDesktop={() => eng.sendDesktop()}
            onWindows={() => eng.sendWindows()}
          />
        )}

        {!editing && !showRail && (
          <Ball
            pos={land ? ui.ballL : ui.ball}
            setPos={(b) => setUI(land ? { ballL: b } : { ball: b })}
            onTap={() => setMenu((m) => !m)}
            open={menu}
            uu={uu}
          />
        )}

        {menu && !editing && (
          <Menu
            ball={land ? ui.ballL : ui.ball}
            anchoredRight={showRail}
            prefs={prefs}
            setPrefs={setPrefs}
            layoutId={layout.id}
            layoutName={prefs.touchKeys === false ? '键位（已隐藏）' : layout.name}
            quickPresets={quickPresets}
            onQuickPreset={(id) => {
              useLayout(id);
              setMenu(false);
            }}
            zoomed={zoomed}
            kbdOn={kbdOn}
            rightMode={rightMode}
            onToggleRightMode={() => setRightMode((v) => !v)}
            onKbd={() => (setKbdOn((v) => !v), setMenu(false))}
            onIme={openIme}
            onLayouts={() => (setPicker(true), setMenu(false))}
            onEdit={() => edit(layout)}
            onZoomReset={() => (eng.zoom.reset(), eng.placeCursor(), setMenu(false))}
            onFit={props.onFit && (() => { props.onFit?.(); setMenu(false); })}
            onRelease={releaseKeys}
            openPanel={(p) => (setMenu(false), openPanel(p))}
            onClose={() => setMenu(false)}
          />
        )}
      </div>

      {!editing && openFolder && (
        <FolderOverlay
          popup={openFolder}
          onPick={(it) => fireFolderItem(it, eng.ctx)}
          onClose={() => setOpenFolder(null)}
        />
      )}

      <div class="tl-cursor" ref={curRef}>
        {uu ? <VecCursor /> : <PixCursor />}
      </div>
      <div class="tl-fx" ref={fxRef} />
      {kbdOn && !editing && (
        <Keyboard kbd={eng.kbd} mac={mac} page={ui.kpage} setPage={(n) => setUI({ kpage: n })} onIme={openIme} onClose={() => setKbdOn(false)} onHeight={(h) => eng.zoom.setPad(h)} />
      )}
      <ImeBar s={sess} keys={eng.keys} show={imeOn} inputRef={imeRef} onHide={() => setImeOn(false)} />
      {picker && !editing && (
        <Picker
          presets={PRESETS}
          custom={custom}
          active={layout.id}
          keysOn={prefs.touchKeys !== false}
          mac={mac}
          onUse={useLayout}
          onEdit={edit}
          onNew={() => edit({ id: 'u' + uid(), name: '我的键位 ' + (custom.length + 1), op: 0.85, els: [] })}
          onRename={rename}
          onDelete={remove}
          onImport={importCode}
          onShare={encodeShare}
          onToggleKeys={() => setPrefs({ touchKeys: prefs.touchKeys === false })}
          onClose={() => setPicker(false)}
        />
      )}
      {editing && Ed && <Ed layout={editing} all={allLayouts(custom)} uu={uu} showRail={showRail} onSave={saveEdit} onExit={() => setEditing(null)} />}
    </div>
  );
}
