import { useEffect, useRef, useState, type ReactNode } from 'react';
import { KeyRound } from 'lucide-react';
import type { AuthStatus } from '@z/shared';
import { api, ApiError, errorText, post } from './api';
import { Brand } from './ui';

async function bootstrap() {
  const pairToken = new URLSearchParams(location.hash.slice(1)).get('pairToken');
  let pairMessage = '';
  if (pairToken !== null) {
    try {
      await post('/api/auth/login', { pairToken });
    } catch (error) {
      pairMessage = error instanceof ApiError && error.status === 429
        ? errorText(error)
        : '配对码已失效，请输入电脑上显示的 PIN。';
    } finally {
      history.replaceState(history.state, '', location.pathname + location.search);
    }
  }
  const status = await api<AuthStatus>('/api/auth/status');
  return { status, pairMessage };
}

export function AuthGate({ children }: { children: (status: AuthStatus) => ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>();
  const [message, setMessage] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const pending = useRef<ReturnType<typeof bootstrap> | null>(null);
  useEffect(() => {
    let disposed = false;
    const check = () => {
      setMessage('');
      // StrictMode can replay this effect while the one-time login request is pending.
      const request = pending.current ??= bootstrap();
      request.then(({ status, pairMessage }) => {
        if (disposed) return;
        setStatus(status);
        if (pairMessage && status.requiresPin) setMessage(pairMessage);
      }).catch(error => {
        if (disposed) return;
        // A failed reconnect probe alone must not unmount drafts or cancel the SSE retry.
        if (error instanceof ApiError && [401, 403].includes(error.status)) setStatus(undefined);
        setMessage(error instanceof ApiError && error.status === 403
          ? '电脑尚未开启局域网访问，请在电脑本机的设置中开启。' : errorText(error));
      }).finally(() => { if (pending.current === request) pending.current = null; });
    };
    check();
    window.addEventListener('z:reauth', check);
    return () => { disposed = true; window.removeEventListener('z:reauth', check); };
  }, [retry]);

  if (status?.authenticated && !status.requiresPin) return children(status);
  const blocked = status && !status.isLoopback && !status.lanEnabled;
  return <main className="unlock">
    <section>
      <Brand />
      {status?.requiresPin ? <form onSubmit={async e => {
        e.preventDefault();
        if (busy || pin.length !== 6) return;
        setBusy(true);
        setMessage('');
        try {
          setStatus(await post<AuthStatus>('/api/auth/login', { pin }));
          setPin('');
        } catch (error) {
          if (error instanceof ApiError && error.status === 403) setRetry(n => n + 1);
          else setMessage(error instanceof ApiError && error.status === 401 ? 'PIN 有误，请重新输入。' : errorText(error));
        } finally { setBusy(false); }
      }}>
        <label htmlFor="pin">输入电脑上显示的 6 位 PIN</label>
        <input id="pin" type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus
          aria-describedby={message ? 'pin-message' : undefined}
          value={pin} onChange={e => { setPin(e.target.value.replace(/\D/g, '').slice(0, 6)); setMessage(''); }} />
        {message && <p id="pin-message" role="alert" className="error">{message}</p>}
        <button disabled={busy || pin.length !== 6} className="btn primary w-full"><KeyRound size={17} />{busy ? '正在解锁…' : '解锁'}</button>
      </form> : blocked || message ? <>
        <p role="alert">{blocked ? '电脑尚未开启局域网访问，请在电脑本机的设置中开启。' : message}</p>
        <button onClick={() => setRetry(n => n + 1)} className="btn">重新连接</button>
      </> : <p className="muted" role="status">正在连接 Z…</p>}
    </section>
  </main>;
}
