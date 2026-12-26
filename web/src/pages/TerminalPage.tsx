import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Terminal } from '@xterm/xterm';
import { api, ApiError } from '../api';
import { Field } from './AuthPages';

interface Live {
  id: string;
  events: EventSource;
}

const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** The address the current document was loaded from (not the one the app has since moved to). */
function documentPath(): string {
  const entry = performance.getEntriesByType('navigation')[0];
  return entry ? new URL(entry.name).pathname : window.location.pathname;
}

export function TerminalPage() {
  // Reached with the back button, say: reload to get this page's own security policy.
  useEffect(() => {
    if (documentPath() !== '/terminal') window.location.reload();
  }, []);
  const [password, setPassword] = useState('');
  const [state, setState] = useState<'closed' | 'opening' | 'open'>('closed');
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const live = useRef<Live | null>(null);
  const cleanup = useRef<() => void>(() => undefined);

  const end = (message: string) => {
    live.current?.events.close();
    live.current = null;
    setState('closed');
    setNote(message);
  };

  useEffect(
    () => () => {
      const current = live.current;
      current?.events.close();
      if (current) api.closeTerminal(current.id).catch(() => undefined);
      cleanup.current();
    },
    [],
  );

  const open = async (e: FormEvent) => {
    e.preventDefault();
    setState('opening');
    setErr(null);
    setNote(null);
    try {
      // Loaded only here, so the rest of the panel does not carry the terminal's code.
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/xterm/css/xterm.css')]);
      cleanup.current();
      const t = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', theme: { background: '#0b0f14' }, scrollback: 5000 });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(box.current!);
      fit.fit();
      term.current = t;

      const { id } = await api.openTerminal(password, t.cols, t.rows);
      setPassword('');

      // Keys are sent one request at a time, in order; what is typed meanwhile goes in the next.
      let queued = '';
      let sending = false;
      const flush = async () => {
        if (sending) return;
        sending = true;
        while (queued && live.current?.id === id) {
          const data = queued.slice(0, 4000);
          queued = queued.slice(data.length);
          try {
            await api.terminalInput(id, data);
          } catch {
            break;
          }
        }
        sending = false;
      };
      const keys = t.onData((data) => {
        queued += data;
        void flush();
      });
      const sizes = t.onResize(({ cols, rows }) => {
        api.resizeTerminal(id, cols, rows).catch(() => undefined);
      });
      const onWindow = () => fit.fit();
      window.addEventListener('resize', onWindow);
      cleanup.current = () => {
        window.removeEventListener('resize', onWindow);
        keys.dispose();
        sizes.dispose();
        t.dispose();
        cleanup.current = () => undefined;
      };

      const events = new EventSource(`/api/terminal/${id}/stream`);
      live.current = { id, events };
      events.onmessage = (m) => t.write(decode(m.data as string));
      events.addEventListener('exit', (m) => end(`The terminal ended (${(m as MessageEvent).data}).`));
      // A dropped stream cannot be resumed: the shell was closed with it.
      events.onerror = () => end('The connection to the terminal was lost.');
      setState('open');
      t.focus();
    } catch (e) {
      cleanup.current();
      setState('closed');
      setErr(e instanceof ApiError ? e : new ApiError(0, 'terminal', 'The terminal could not be opened.'));
    }
  };

  const close = () => {
    const id = live.current?.id;
    end('Terminal closed.');
    if (id) api.closeTerminal(id).catch(() => undefined);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Terminal</h1>
          <p className="muted">
            A shell on this server as the apps user. It has no root access, so <code>sudo</code> and <code>apt</code> are not available.
          </p>
        </div>
        {state === 'open' && (
          <button className="btn" onClick={close}>
            Close terminal
          </button>
        )}
      </div>
      {note && <div className="alert alert-info" role="status">{note}</div>}
      {state !== 'open' && (
        <section className="card terminal-gate">
          <form onSubmit={open}>
            <Field label="Your password" name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={err?.field === 'password' ? err.message : null} required />
            {err && err.field !== 'password' && <div className="alert alert-error">{err.message}</div>}
            <button className="btn btn-primary" disabled={state === 'opening' || !password}>
              {state === 'opening' ? 'Opening…' : 'Open terminal'}
            </button>
          </form>
        </section>
      )}
      {/* Always in the page so the terminal can measure itself before it is shown. */}
      <div className={`terminal-box ${state === 'closed' && !term.current ? 'terminal-empty' : ''}`} ref={box} />
    </>
  );
}
