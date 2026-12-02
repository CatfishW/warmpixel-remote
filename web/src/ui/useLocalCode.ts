import { useCallback, useRef, useState } from 'preact/hooks';
import { api, type LocalState } from '../local.ts';

/** Polling, tray events and a manual rotation can finish in any order. */
export function useLocalCode() {
  const [st, update] = useState<LocalState | null>(null);
  const [rotating, setRotating] = useState(false);
  const [feedback, setFeedback] = useState('');
  const busy = useRef(false);
  const accept = useCallback((next: LocalState) => {
    if (next.version && next.version !== __WPR_VERSION__ && sessionStorage.getItem('wpr.uiVersionReload') !== next.version) {
      sessionStorage.setItem('wpr.uiVersionReload', next.version);
      location.reload();
      return;
    }
    update(current => !current || (next.tempRevision ?? 0) >= (current.tempRevision ?? 0) ? next : current);
  }, []);
  const refresh = useCallback(() => api<LocalState>('state').then(accept).catch((e: Error) => {
    if (e.message.includes('窗口授权已过期')) setFeedback(e.message);
  }), [accept]);
  const rotate = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setRotating(true);
    setFeedback('');
    try {
      accept(await api<LocalState>('temp/refresh', {}));
      setFeedback('验证码已更换，旧码已失效');
    } catch (e: any) {
      setFeedback(e?.message || '更换失败，请重试');
    } finally {
      busy.current = false;
      setRotating(false);
    }
  }, [accept]);
  return { st, refresh, rotate, rotating, feedback };
}
