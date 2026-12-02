// Pixel virtual keyboard (sticky modifiers, autorepeat, two pages, narrow/wide
// variants) and the native-IME bar that forwards committed text.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import * as P from '../input/proto.ts';
import { keyLabel } from '../input/keys.ts';
import type { Keys, Sess } from './engine.ts';
import type { Track } from './elements.tsx';

const MODS = new Set(['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft', 'ControlRight', 'ShiftRight', 'AltRight', 'MetaRight']);

/** Keyboard state: modifiers are sticky (tap = next key only, tap twice = lock, again = off). */
export class Kbd {
  mods = new Map<string, 'once' | 'lock'>();
  private fingers = new Set<string>();
  private chord = new Set<string>();
  listeners = new Set<() => void>();
  constructor(private keys: Keys) {}
  private emit() {
    this.listeners.forEach((f) => f());
  }

  press(code: string, node: HTMLElement): Track {
    const k = this.keys;
    k.buzz(6);
    node.classList.add('on');
    if (MODS.has(code)) {
      const st = this.mods.get(code);
      if (!st) {
        k.down(code);
        this.mods.set(code, 'once');
      } else if (st === 'once') this.mods.set(code, 'lock');
      else {
        this.mods.delete(code);
        k.up(code);
      }
      this.fingers.add(code);
      this.chord.delete(code);
      this.emit();
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        node.classList.remove('on');
        this.fingers.delete(code);
        // held with a finger while another key was pressed: behave like a real modifier
        if (this.chord.has(code) && this.mods.get(code) === 'once') {
          this.mods.delete(code);
          k.up(code);
          this.emit();
        }
        this.chord.delete(code);
      };
      return { up: end, cancel: end };
    }
    this.fingers.forEach((m) => this.chord.add(m));
    k.down(code);
    let rep = 0;
    const t = window.setTimeout(() => {
      rep = window.setInterval(() => {
        k.up(code);
        k.down(code);
      }, 55);
    }, 420);
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      clearInterval(rep);
      node.classList.remove('on');
      k.up(code);
      this.releaseOnce();
    };
    return { up: end, cancel: end };
  }

  /** Release one-shot modifiers (after a key or a click). */
  releaseOnce() {
    let ch = false;
    for (const [c, st] of [...this.mods]) {
      if (st === 'once' && !this.fingers.has(c)) {
        this.mods.delete(c);
        this.keys.up(c);
        ch = true;
      }
    }
    if (ch) this.emit();
  }

  /** Forget modifier state (the engine already released the keys). */
  reset() {
    if (!this.mods.size && !this.fingers.size) return;
    this.mods.clear();
    this.fingers.clear();
    this.chord.clear();
    this.emit();
  }
}

type K = [string, number?] | number; // [code, width units] or a gap (number)
const row = (s: string, w = 1): K[] => s.split(' ').map((c) => [c, w]);
const L = (s: string) => s.split('').map((c): K => [/\d/.test(c) ? 'Digit' + c : 'Key' + c, 1]);

const PAGES: Record<'wide' | 'narrow', K[][][]> = {
  wide: [
    [
      [['Backquote', 1], ...L('1234567890'), ['Minus', 1], ['Equal', 1], ['Backspace', 2]],
      [['Tab', 1.5], ...L('QWERTYUIOP'), ['BracketLeft', 1], ['BracketRight', 1], ['Backslash', 1.5]],
      [['CapsLock', 1.75], ...L('ASDFGHJKL'), ['Semicolon', 1], ['Quote', 1], ['Enter', 2.25]],
      [['ShiftLeft', 2.25], ...L('ZXCVBNM'), ['Comma', 1], ['Period', 1], ['Slash', 1], ['ShiftRight', 2.75]],
      [
        ['ControlLeft', 1.25],
        ['MetaLeft', 1.25],
        ['AltLeft', 1.25],
        ['Space', 7.25],
        ['ArrowLeft', 1],
        ['ArrowUp', 1],
        ['ArrowDown', 1],
        ['ArrowRight', 1],
      ],
    ],
    [
      [['Escape', 1], ...row('F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12'), ['PrintScreen', 1], ['Delete', 1]],
      [...row('Insert Home PageUp'), 1, ...row('Numpad7 Numpad8 Numpad9 NumpadSubtract'), 1, ...row('Backquote Minus Equal BracketLeft BracketRight Backslash')],
      [...row('Delete End PageDown'), 1, ...row('Numpad4 Numpad5 Numpad6 NumpadAdd'), 1, ...row('Semicolon Quote Comma Period Slash ContextMenu')],
      [1, ['ArrowUp', 1], 1, 1, ...row('Numpad1 Numpad2 Numpad3 NumpadEnter'), 1, ['ShiftLeft', 2], ['ControlLeft', 1.5], ['AltLeft', 1.5], ['Backspace', 1]],
      [...row('ArrowLeft ArrowDown ArrowRight'), 1, ['Numpad0', 2], ['NumpadDecimal', 1], ['NumLock', 1], 1, ['MetaLeft', 2], ['Tab', 1.5], ['Enter', 2.5]],
    ],
  ],
  narrow: [
    [
      L('1234567890'),
      L('QWERTYUIOP'),
      [0.5, ...L('ASDFGHJKL'), 0.5],
      [['ShiftLeft', 1.5], ...L('ZXCVBNM'), ['Backspace', 1.5]],
      [
        ['Escape', 1],
        ['ControlLeft', 1.25],
        ['MetaLeft', 1.25],
        ['AltLeft', 1.25],
        ['Space', 3.5],
        ['Enter', 1.75],
      ],
    ],
    [
      [['Escape', 1], ...row('F1 F2 F3 F4 F5 F6', 1.5)],
      [['Tab', 1], ...row('F7 F8 F9 F10 F11 F12', 1.5)],
      row('Backquote Minus Equal BracketLeft BracketRight Backslash Semicolon Quote Comma Period'),
      row('Slash Insert Delete Home End PageUp PageDown PrintScreen CapsLock Backspace'),
      [['ControlLeft', 1], ['ShiftLeft', 1.25], ['AltLeft', 1], ['MetaLeft', 1], ...row('ArrowLeft ArrowUp ArrowDown ArrowRight'), ['Enter', 1.75]],
    ],
  ],
};

function vkLabel(code: string, mac: boolean): string {
  switch (code) {
    case 'MetaLeft':
      return mac ? '⌘' : 'Win';
    case 'AltLeft':
      return mac ? '⌥' : 'Alt';
    case 'ControlLeft':
      return 'Ctrl';
    case 'ShiftLeft':
    case 'ShiftRight':
      return 'Shift';
    case 'Space':
      return '空格';
    case 'Enter':
    case 'NumpadEnter':
      return code === 'Enter' ? 'Enter' : 'N⏎';
    case 'NumpadSubtract':
      return 'N-';
    case 'NumpadAdd':
      return 'N+';
    case 'NumpadDecimal':
      return 'N.';
    case 'NumLock':
      return 'NmLk';
    case 'ContextMenu':
      return '菜单';
  }
  if (code.startsWith('Numpad')) return 'N' + code.slice(6);
  return keyLabel(code);
}

export function Keyboard({
  kbd,
  mac,
  page,
  setPage,
  onIme,
  onClose,
  onHeight,
}: {
  kbd: Kbd;
  mac: boolean;
  page: number;
  setPage: (n: number) => void;
  onIme: () => void;
  onClose: () => void;
  onHeight: (h: number) => void;
}) {
  const [, force] = useState(0);
  const [wide, setWide] = useState(innerWidth >= 600);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const f = () => force((x) => x + 1);
    kbd.listeners.add(f);
    const r = () => setWide(innerWidth >= 600);
    addEventListener('resize', r);
    return () => {
      kbd.listeners.delete(f);
      removeEventListener('resize', r);
    };
  }, [kbd]);
  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => onHeight(el.offsetHeight));
    ro.observe(el);
    onHeight(el.offsetHeight);
    return () => {
      ro.disconnect();
      onHeight(0);
    };
  }, []);
  const rows = PAGES[wide ? 'wide' : 'narrow'][page] || PAGES.narrow[0];
  return (
    <div class="tl-kbd" ref={ref} data-block>
      <div class="tl-kbd-bar tl-ui">
        <div class="seg">
          <button class={page === 0 ? 'on' : ''} onClick={() => setPage(0)}>
            ABC
          </button>
          <button class={page === 1 ? 'on' : ''} onClick={() => setPage(1)}>
            {wide ? 'F键·小键盘' : 'F键·符号'}
          </button>
        </div>
        <span class="grow" />
        <button class="btn sm" onClick={onIme}>
          输入法
        </button>
        <button class="btn sm" onClick={onClose} aria-label="收起键盘">
          收起
        </button>
      </div>
      {rows.map((r, i) => (
        <div class="tl-krow" key={i}>
          {r.map((k, j) =>
            typeof k === 'number' ? (
              <i key={j} style={{ flex: `${k} 1 0` }} />
            ) : (
              <div
                key={j}
                class={`tl-key${MODS.has(k[0]) ? ' mod' : ''}${vkLabel(k[0], mac).length >= 4 ? ' sm' : ''}${kbd.mods.get(k[0]) === 'once' ? ' once' : kbd.mods.get(k[0]) === 'lock' ? ' lockd' : ''}`}
                data-vk={k[0]}
                style={{ flex: `${k[1] ?? 1} 1 0` }}
              >
                {vkLabel(k[0], mac)}
              </div>
            ),
          )}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ native IME bar
const SENT = '\u200b'; // sentinel so Backspace on an "empty" field still produces an input event
/** Button props that act on press without stealing focus from the IME input. */
const keep = (f: () => void) => ({
  onPointerDown: (e: PointerEvent) => (e.preventDefault(), f()),
  onMouseDown: (e: MouseEvent) => e.preventDefault(),
  onTouchStart: (e: TouchEvent) => e.preventDefault(),
});
const KEYS_THROUGH: Record<string, string> = {
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
};

export function ImeBar({ s, keys, show, inputRef, onHide }: { s: Sess; keys: Keys; show: boolean; inputRef: { current: HTMLInputElement | null }; onHide: () => void }) {
  const composing = useRef(false);
  const [echo, setEcho] = useState('');
  const sendText = (t: string) => {
    const parts = t.split(/\r?\n/);
    parts.forEach((part, i) => {
      if (i) keys.tap(['Enter']);
      if (part) s.input(P.text(part));
    });
    setEcho((e) => (e + t.replace(/\n/g, '⏎')).slice(-24));
  };
  const reset = () => {
    const el = inputRef.current;
    if (!el) return;
    el.value = SENT;
    try {
      el.setSelectionRange(1, 1);
    } catch {}
  };
  const flush = () => {
    const el = inputRef.current;
    if (!el || composing.current) return;
    const v = el.value;
    if (v === SENT) return;
    if (v.startsWith(SENT)) sendText(v.slice(SENT.length));
    else if (!v.includes(SENT) && v.length === 0) {
      keys.tap(['Backspace']);
      setEcho((e) => e.slice(0, -1));
    } else sendText(v.replace(SENT, ''));
    reset();
  };
  useEffect(() => {
    const el = inputRef.current!;
    reset();
    const cs = () => (composing.current = true);
    const ce = () => {
      composing.current = false;
      setTimeout(flush, 0);
    };
    const inp = (e: Event) => {
      if ((e as InputEvent).isComposing || composing.current) return;
      flush();
    };
    const kd = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const code = KEYS_THROUGH[e.key];
      if (code) {
        e.preventDefault();
        keys.tap([code]);
        if (code === 'Enter') setEcho((x) => (x + '⏎').slice(-24));
      } else if (e.key === 'Backspace' && inputRef.current?.value === SENT && inputRef.current.selectionStart === 0) {
        // caret before the sentinel: nothing to delete locally, forward anyway
        e.preventDefault();
        keys.tap(['Backspace']);
      }
    };
    const blur = () => setTimeout(() => document.activeElement !== el && onHide(), 120);
    el.addEventListener('compositionstart', cs);
    el.addEventListener('compositionend', ce);
    el.addEventListener('input', inp);
    el.addEventListener('keydown', kd);
    el.addEventListener('blur', blur);
    return () => {
      el.removeEventListener('compositionstart', cs);
      el.removeEventListener('compositionend', ce);
      el.removeEventListener('input', inp);
      el.removeEventListener('keydown', kd);
      el.removeEventListener('blur', blur);
    };
  }, [s, keys]);
  return (
    <div class={`tl-ime pop tl-ui${show ? ' show' : ''}`}>
      <div class="row" style={{ gap: 6 }}>
        <input
          ref={inputRef}
          class="input grow"
          type="text"
          inputMode="text"
          enterKeyHint="send"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellcheck={false}
          aria-label="输入文字（直接发送到远程电脑）"
          placeholder="输入的文字会直接发送"
        />
        <button class="btn sm" {...keep(() => keys.tap(['Backspace']))}>
          ⌫
        </button>
        <button class="btn sm" {...keep(() => keys.tap(['Enter']))}>
          ⏎
        </button>
        <button class="btn sm primary" onClick={() => inputRef.current?.blur()}>
          完成
        </button>
      </div>
      <div class="small dim ellipsis" style={{ marginTop: 4 }}>
        已发送：{echo || '—'}
      </div>
    </div>
  );
}
