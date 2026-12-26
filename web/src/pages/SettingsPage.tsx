import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type SessionInfo, type User } from '../api';
import { ago, dateTime, shortUserAgent } from '../format';
import { Field } from './AuthPages';

export function SettingsPage({ user }: { user: User }) {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">Signed in as {user.username}.</p>
        </div>
      </div>
      <div className="grid-2">
        <div className="col">
          <PasswordForm />
          <IpAllowlistForm />
        </div>
        <div className="col">
          <SessionList />
          <section className="card">
            <h2>Recovery</h2>
            <p className="muted">If you lose access to the panel, run these on the server over SSH:</p>
            <dl className="kv kv-cmd">
              <dt>Reset a password</dt>
              <dd><code>sudo openvps reset-password {user.username}</code></dd>
              <dt>Unlock after failed logins</dt>
              <dd><code>sudo openvps unlock {user.username}</code></dd>
              <dt>Sign out everyone</dt>
              <dd><code>sudo openvps revoke-sessions</code></dd>
              <dt>Blocked by the IP restriction</dt>
              <dd><code>sudo openvps allow-ip add YOUR-IP</code></dd>
              <dt>Remove the IP restriction</dt>
              <dd><code>sudo openvps allow-ip off</code></dd>
            </dl>
          </section>
        </div>
      </div>
    </>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState<ApiError | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = confirm.length > 0 && confirm !== next;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setErr(null);
    setOk(null);
    try {
      const r = await api.changePassword(current, next);
      setOk(
        r.otherSessionsRevoked
          ? `Password changed. ${r.otherSessionsRevoked} other session(s) were signed out.`
          : 'Password changed.',
      );
      setCurrent('');
      setNext('');
      setConfirm('');
    } catch (e) {
      setErr(e as ApiError);
    } finally {
      setBusy(false);
    }
  };

  const fieldErr = (f: string) => (err?.field === f ? err.message : null);
  return (
    <section className="card">
      <h2>Change password</h2>
      <form onSubmit={submit}>
        <Field label="Current password" name="currentPassword" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} error={fieldErr('currentPassword')} required />
        <Field label="New password" name="newPassword" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} error={fieldErr('newPassword') ?? fieldErr('password')} hint="At least 12 characters. Other sessions will be signed out." required />
        <Field label="Confirm new password" name="confirmPassword" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} error={mismatch ? 'Passwords do not match.' : null} required />
        {err && !err.field && <div className="alert alert-error">{err.message}</div>}
        {ok && <div className="alert alert-ok" role="status">{ok}</div>}
        <button className="btn btn-primary" disabled={busy || !current || !next || mismatch}>
          {busy ? 'Saving…' : 'Change password'}
        </button>
      </form>
    </section>
  );
}

function IpAllowlistForm() {
  const [yourIp, setYourIp] = useState('');
  const [text, setText] = useState('');
  const [saved, setSaved] = useState<string[]>([]);
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<ApiError | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const show = (r: { entries: string[]; yourIp: string }) => {
    setSaved(r.entries);
    setText(r.entries.join('\n'));
    setYourIp(r.yourIp);
  };
  useEffect(() => {
    api.ipAllowlist().then(show, (e) => setErr(e as ApiError));
  }, []);

  const lines = text.split(/[\s,]+/).filter(Boolean);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setOk(null);
    try {
      const r = await api.saveIpAllowlist(lines, password);
      show(r);
      setPassword('');
      setOk(r.entries.length ? 'Saved. Only the listed addresses can open the panel.' : 'Saved. The restriction is off.');
    } catch (e) {
      setErr(e as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>Allowed IP addresses</h2>
        <span className={`pill ${saved.length ? 'pill-success' : ''}`}>{saved.length ? 'Restricted' : 'Off'}</span>
      </div>
      <p className="muted">
        When this list has entries, the panel can only be opened from them. Leave it empty to allow any address. Your address
        is <code>{yourIp || '…'}</code>.
      </p>
      <form onSubmit={submit}>
        <div className={`field ${err?.field === 'entries' ? 'has-error' : ''}`}>
          <label htmlFor="ip-entries">One address or range per line</label>
          <textarea id="ip-entries" className="mono" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder={'203.0.113.7\n198.51.100.0/24'} spellCheck={false} />
        </div>
        {yourIp && !lines.includes(yourIp) && (
          <p>
            <button type="button" className="btn btn-small" onClick={() => setText([...lines, yourIp].join('\n'))}>
              Add my address
            </button>
          </p>
        )}
        <p className="muted small">
          Home and mobile connections often change address. If that locks you out, connect with SSH and run{' '}
          <code>sudo openvps allow-ip off</code>.
        </p>
        <Field label="Your password" name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={err?.field === 'password' ? err.message : null} required />
        {err && err.field !== 'password' && <div className="alert alert-error">{err.message}</div>}
        {ok && <div className="alert alert-ok" role="status">{ok}</div>}
        <button className="btn btn-primary" disabled={busy || !password}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </form>
    </section>
  );
}

function SessionList() {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setSessions((await api.sessions()).sessions);
      setError(null);
    } catch (e) {
      setError((e as ApiError).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (id: string) => {
    try {
      await api.revokeSession(id);
      await load();
    } catch (e) {
      setError((e as ApiError).message);
    }
  };
  const revokeOthers = async () => {
    try {
      await api.revokeOtherSessions();
      await load();
    } catch (e) {
      setError((e as ApiError).message);
    }
  };
  const others = sessions.filter((s) => !s.current).length;

  return (
    <section className="card">
      <div className="card-head">
        <h2>Active sessions</h2>
        {others > 0 && (
          <button className="btn btn-small" onClick={revokeOthers}>
            Sign out other sessions
          </button>
        )}
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      <ul className="sessions">
        {sessions.map((s) => (
          <li key={s.id}>
            <div>
              <div>
                {shortUserAgent(s.userAgent)} {s.current && <span className="pill pill-success">This browser</span>}
              </div>
              <div className="muted small">
                <code>{s.ip ?? 'unknown IP'}</code> · signed in {dateTime(s.createdAt)} · active {ago(s.lastSeenAt)}
              </div>
            </div>
            {!s.current && (
              <button className="btn btn-small" onClick={() => void revoke(s.id)}>
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
