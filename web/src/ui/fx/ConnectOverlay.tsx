// Full-screen connect experience: local → remote devices with packets on a
// stepped wire, stage chips (呼叫 → 验证 → 打通网络 → 已连接), an indeterminate
// pixel bar and cancel. Errors shake the card and break the wire; success fires a
// pixel burst, then the whole layer dither-wipes away to reveal the session that
// was mounted underneath at 'connected' (so the stream starts with zero delay).
// Everything animates in CSS; the only JS is a couple of one-shot timers.
import { useEffect, useState } from 'preact/hooks';
import { Icon } from '../icons.tsx';
import { LAPTOP, MONITOR, PHONE, Sprite, SpriteDef } from './sprites.ts';
import { Burst } from './bits.tsx';
import { ms } from './motion.ts';
import { sfx } from './sound.ts';
import { platformName } from '../../net/session.ts';

export interface ConnectState {
  id: string; // formatted device code
  stage: string; // RemoteSession state
  label: string; // human status line
  err?: string;
  name?: string; // remote device name, if known
  os?: string; // remote os, if known
  tries: number; // bumps on every retry (re-keys the shake)
}

interface Props {
  cx: ConnectState;
  /** Abort the in-flight session (called immediately). */
  onCancel: () => void;
  onRetry: () => void;
  /** Overlay finished animating out after cancel / dismiss. */
  onClose: () => void;
  /** Success wipe finished; the session is already on screen. */
  onDone: () => void;
}

const STEPS = ['呼叫', '验证', '打通网络', '已连接'];
const IDX: Record<string, number> = { connecting: 0, knocking: 0, waiting: 0, verifying: 1, negotiating: 2, connected: 3 };
const mobileOs = (os?: string) => !!os && /ios|android/.test(os);

const MINI_LOCK = ['.kkk.', 'k...k', 'kkkkk', 'kyyyk', 'kykyk', 'kkkkk'];
const MINI_X = ['k...k', '.k.k.', '..k..', '.k.k.', 'k...k'];

function Device({ def, side, name }: { def: SpriteDef; side: 'local' | 'remote'; name: string }) {
  const [sx, sy, sw, sh] = def.screen!;
  const cell = (n: number) => `calc(${n} * var(--px))`;
  return (
    <div class={`cx-dev ${side}`}>
      <div class="cx-dev-art">
        <Sprite def={def} />
        <div class="cx-scr" style={{ left: cell(sx), top: cell(sy), width: cell(sw), height: cell(sh) }}>
          <i class="win" />
          <i class="cur" />
          <span class="ring">
            <i />
            <i />
            <i />
          </span>
          <i class="bang" />
          <Sprite def={{ map: MINI_LOCK }} class="lock" />
          <Sprite def={{ map: MINI_X }} class="x" />
        </div>
      </div>
      <div class="cx-name small ellipsis">{name}</div>
    </div>
  );
}

export function ConnectOverlay({ cx, onCancel, onRetry, onClose, onDone }: Props) {
  const [phase, setPhase] = useState<'run' | 'burst' | 'wipe' | 'out'>('run');
  const done = cx.stage === 'connected' && !cx.err;
  const idx = IDX[cx.stage] ?? 0;

  useEffect(() => {
    if (!done) return;
    sfx('ok');
    setPhase('burst');
    // Snappy post-connect reveal (320 ms total instead of 1100 ms) so the live desktop appears immediately.
    const a = setTimeout(() => setPhase('wipe'), ms(140));
    const b = setTimeout(onDone, ms(320));
    return () => (clearTimeout(a), clearTimeout(b));
  }, [done]);

  useEffect(() => {
    if (cx.err) sfx('err');
  }, [cx.err, cx.tries]);

  const leave = (fn: () => void) => {
    setPhase('out');
    setTimeout(fn, ms(200));
  };
  const cancel = () => {
    onCancel();
    leave(onClose);
  };
  const dismiss = () => leave(onClose);
  const retry = () => {
    setPhase('run');
    onRetry();
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || done) return;
      cx.err ? dismiss() : cancel();
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [cx.err, done]);

  const localDef = mobileOs(platformName()) ? PHONE : LAPTOP;
  const remoteDef = mobileOs(cx.os) ? PHONE : MONITOR;
  const chip = (i: number) => (cx.err && i === idx ? 'err' : done || i < idx ? 'done' : i === idx ? 'now' : 'todo');
  const title = cx.err ? '连接失败' : done ? '已连接' : cx.stage === 'waiting' ? '等待对方同意' : '正在连接';

  return (
    <div
      class={`cx ${phase === 'out' ? 'dither-out' : phase === 'wipe' ? 'wipe-out' : 'dither-in'}`}
      data-stage={cx.err ? 'err' : cx.stage}
      data-phase={phase}
      role="dialog"
      aria-modal="true"
      aria-live="polite"
      aria-label={title}
    >
      <div class={`cx-card card ${cx.err ? 'shake' : ''}`} key={cx.err ? 'e' + cx.tries : 'ok'}>
        <div class="row between cx-head">
          <div>
            <div class="eyebrow">远程控制</div>
            <h2>{title}</h2>
          </div>
          <span class="tag mono cx-id">{cx.id}</span>
        </div>

        <div class="cx-scene">
          <Device def={localDef} side="local" name="本机" />
          <div class="cx-linkcol">
          <div class="cx-link" aria-hidden="true">
            <i class="w w1" />
            <i class="w w2" />
            <i class="w w3" />
            <i class="w w4" />
            <i class="w w5" />
            <span class="pk-lane">
              {[0, 1, 2].map((i) => (
                <span key={i} class={`pk pk${i}`}>
                  <b />
                </span>
              ))}
            </span>
            <span class="cx-break">
              <Icon name="close" size="sm" />
            </span>
            {phase !== 'run' && !cx.err && <Burst class="cx-burst" n={26} spread={170} />}
          </div>
          <div class="cx-name" />
          </div>
          <Device def={remoteDef} side="remote" name={cx.name || cx.id} />
        </div>

        <ol class="cx-steps">
          {STEPS.map((t, i) => {
            const st = chip(i);
            return (
              <li key={i + st} class={`chip ${st}`}>
                <span class="chip-ic">{st === 'done' ? <Icon name="check" size="sm" /> : st === 'err' ? <Icon name="close" size="sm" /> : st === 'now' ? <i class="lamp wait" /> : <b>{i + 1}</b>}</span>
                {t}
              </li>
            );
          })}
        </ol>

        <div class={`cx-bar ${cx.err ? 'err' : done ? 'full' : ''}`}>
          <i />
        </div>
        <div class={`cx-status ${cx.err ? 'err' : ''}`}>
          {cx.err && <Icon name="alert" size="sm" />}
          <span>{cx.err || (done ? '画面马上就到' : cx.label)}</span>
        </div>

        <div class="row cx-actions">
          {cx.err ? (
            <>
              <button class="btn grow" onClick={dismiss}>
                返回
              </button>
              <button class="btn primary grow" onClick={retry}>
                <Icon name="refresh" size="sm" /> 重试
              </button>
            </>
          ) : (
            !done && (
              <button class="btn wide" onClick={cancel}>
                取消
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
}

/** Session outro: the picture collapses to a line, then the black dithers away. */
export function TvOff({ onDone }: { onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, ms(680));
    return () => clearTimeout(t);
  }, []);
  return (
    <div class="tvoff" aria-hidden="true">
      <i />
    </div>
  );
}
