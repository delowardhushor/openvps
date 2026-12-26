import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type DeployInfo, type DeployKind, type Deployment, type GitSettings, type Runtime, type SiteGitSettings } from '../api';
import { dateTime } from '../format';
import { EnvEditor, rowsHaveErrors, type EnvRow } from './EnvEditor';

export interface GitFormValue {
  repo: string;
  branch: string;
  install: boolean;
  scripts: string;
  healthPort: string;
  healthPath: string;
  /** Sites only. */
  output: string;
  runtime: string;
  auto: boolean;
}

export const initialGit = (s?: Partial<GitSettings & SiteGitSettings>, auto = true, site = false): GitFormValue => ({
  repo: s?.repo ?? '',
  branch: s?.branch ?? 'main',
  install: s?.install ?? true,
  scripts: s?.scripts?.join(', ') ?? (site ? 'build' : ''),
  healthPort: s?.health?.port ? String(s.health.port) : '',
  healthPath: s?.health?.path ?? '/',
  output: s?.output ?? (site ? 'dist' : ''),
  runtime: s?.runtime ?? '',
  auto,
});

export const toGitSettings = (v: GitFormValue): GitSettings => ({
  repo: v.repo.trim(),
  branch: v.branch.trim(),
  install: v.install,
  scripts: v.scripts.split(/[\s,]+/).filter(Boolean),
  health: { port: v.healthPort.trim() ? Number(v.healthPort) : null, path: v.healthPath.trim() || '/' },
});

export const toSiteGitSettings = (v: GitFormValue): SiteGitSettings => {
  const { repo, branch, install, scripts } = toGitSettings(v);
  return { repo, branch, install, scripts, output: v.output.trim(), runtime: v.runtime };
};

export const GIT_FIELDS = ['repo', 'branch', 'scripts', 'healthPort', 'healthPath', 'output', 'runtime'];

/** Node.js versions a site can be built with. */
function useRuntimes(enabled: boolean): Runtime[] {
  const [runtimes, setRuntimes] = useState<Runtime[]>([]);
  useEffect(() => {
    if (!enabled) return;
    api.agent().then((a) => a.available && setRuntimes(a.info.runtimes.filter((r) => r.npmCli)), () => undefined);
  }, [enabled]);
  return runtimes;
}

export function GitFields({
  value,
  onChange,
  error,
  site = false,
}: {
  value: GitFormValue;
  onChange: (v: GitFormValue) => void;
  error: { field?: string; message: string } | null;
  /** A static or single-page site: built, then served by Nginx. */
  site?: boolean;
}) {
  const set = (patch: Partial<GitFormValue>) => onChange({ ...value, ...patch });
  const runtimes = useRuntimes(site);
  useEffect(() => {
    // Prefer a system Node.js over OpenVPS's own.
    const preferred = runtimes.find((r) => !r.path.startsWith('/opt/openvps/')) ?? runtimes[0];
    if (site && !value.runtime && preferred) set({ runtime: preferred.path });
  }, [runtimes, value.runtime]); // eslint-disable-line react-hooks/exhaustive-deps
  const text = (key: 'repo' | 'branch' | 'scripts' | 'healthPort' | 'healthPath' | 'output', label: string, placeholder: string, hint: string) => (
    <div className={`field ${error?.field === key ? 'has-error' : ''}`}>
      <label htmlFor={`git-${key}`}>{label}</label>
      <input id={`git-${key}`} className="mono" value={value[key]} placeholder={placeholder} spellCheck={false} autoComplete="off" onChange={(e) => set({ [key]: e.target.value })} />
      <div className={error?.field === key ? 'field-error' : 'field-hint'}>{error?.field === key ? error.message : hint}</div>
    </div>
  );
  return (
    <div className="form-grid">
      {text('repo', 'Repository', 'git@github.com:you/app.git', 'SSH address for private repositories, or a public https:// address.')}
      {text('branch', 'Branch', 'main', 'Pushes to this branch are deployed.')}
      <label className="check check-block">
        <input type="checkbox" checked={value.install} onChange={(e) => set({ install: e.target.checked })} />
        <span>Install dependencies (npm ci)</span>
      </label>
      {text('scripts', 'Build steps', 'build', 'package.json scripts to run after installing, in order. Leave empty if none.')}
      {site ? (
        <>
          {text('output', 'Output folder', 'dist', 'Where index.html is after the build: dist (Vite), build (Create React App). Empty for a plain HTML repository.')}
          <div className={`field ${error?.field === 'runtime' ? 'has-error' : ''}`}>
            <label htmlFor="git-runtime">Node.js used to build</label>
            <select id="git-runtime" value={value.runtime} onChange={(e) => set({ runtime: e.target.value })}>
              {!runtimes.some((r) => r.path === value.runtime) && <option value={value.runtime}>{value.runtime || 'Loading…'}</option>}
              {runtimes.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.version} — {r.path}
                </option>
              ))}
            </select>
            {error?.field === 'runtime' && <div className="field-error">{error.message}</div>}
          </div>
        </>
      ) : (
        <>
          {text('healthPort', 'Health check port', '3000', 'The port your app listens on. A release that does not answer is rolled back. Empty: only check that it keeps running.')}
          {text('healthPath', 'Health check path', '/', 'Any answer below HTTP 500 counts as healthy.')}
        </>
      )}
      <label className="check check-block">
        <input type="checkbox" checked={value.auto} onChange={(e) => set({ auto: e.target.checked })} />
        <span>Deploy automatically on push (webhook)</span>
      </label>
    </div>
  );
}

const PILL: Record<Deployment['status'], string> = { running: 'pill-info', succeeded: 'pill-success', failed: 'pill-failure', rolled_back: 'pill-warn' };

function Copy({ value }: { value: string }) {
  return <code className="copy-line">{value}</code>;
}

export function DeployPanel({ kind, name, onChanged }: { kind: DeployKind; name: string; onChanged: (message: string) => void }) {
  const site = kind === 'sites';
  const [vars, setVars] = useState<EnvRow[] | null>(null);
  const [data, setData] = useState<DeployInfo | null>(null);
  const [form, setForm] = useState<GitFormValue | null>(null);
  const [log, setLog] = useState<{ id: number; text: string } | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [showSecret, setShowSecret] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await api.deployInfo(kind, name);
      setData(d);
      setForm((f) => f ?? initialGit(d.config?.settings, d.config?.auto ?? true, site));
      setVars((v) => v ?? (d.config?.envKeys ?? []).map((key) => ({ key, value: '', stored: true })));
      return d;
    } catch (e) {
      setErr(e as ApiError);
      return null;
    }
  }, [kind, name, site]);

  const running = data?.deployments.find((d) => d.status === 'running') ?? null;
  const shownId = log?.id;
  const logBox = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (logBox.current) logBox.current.scrollTop = logBox.current.scrollHeight;
  }, [log?.text]);

  useEffect(() => {
    void load();
  }, [load]);

  // Follow a running deployment; nothing is polled otherwise.
  useEffect(() => {
    if (!running && !data?.queued) return;
    const t = setInterval(async () => {
      const d = await load();
      const id = shownId ?? running?.id;
      if (id) api.deployment(kind, name, id).then((r) => setLog({ id, text: r.log }), () => undefined);
      if (d && !d.deployments.some((x) => x.status === 'running')) onChanged('Deployment finished.');
    }, 2000);
    return () => clearInterval(t);
  }, [running?.id, data?.queued, shownId, load, name]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr(e as ApiError);
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    act(async () => {
      let env: { set: Record<string, string>; unset: string[] } | undefined;
      if (site) {
        const rows = vars ?? [];
        env = {
          set: Object.fromEntries(rows.filter((r) => !r.removed && r.key && (!r.stored || r.value !== '')).map((r) => [r.key, r.value])),
          unset: rows.filter((r) => r.removed && r.stored).map((r) => r.key),
        };
      }
      await api.saveDeploy(kind, name, site ? toSiteGitSettings(form!) : toGitSettings(form!), form!.auto, env);
      setVars(null);
      onChanged('Git settings saved.');
    });
  const turnOff = () =>
    act(async () => {
      await api.removeDeploy(kind, name);
      setForm(initialGit(undefined, true, site));
      setVars([]);
      setLog(null);
      onChanged(site ? 'Git deployment turned off. The site keeps serving the current release.' : 'Git deployment turned off. The app keeps running the current release.');
    });
  const showLog = (id: number) => act(async () => setLog({ id, text: (await api.deployment(kind, name, id)).log }));

  if (!data || !form) return <section className="card muted">{err ? err.message : 'Loading…'}</section>;
  const config = data.config;
  const hookUrl = config ? `${location.origin}${config.hookPath}` : '';

  return (
    <>
      {err && !GIT_FIELDS.includes(err.field ?? '') && <div className="alert alert-error" role="alert">{err.message}</div>}
      {config && (
        <section className="card">
          <div className="card-head">
            <h2>Deployments</h2>
            <button className="btn btn-primary btn-small" disabled={busy || !!running} onClick={() => void act(async () => setLog({ id: (await api.runDeploy(kind, name)).deployment.id, text: '' }))}>
              {running ? 'Deploying…' : 'Deploy now'}
            </button>
          </div>
          {data.queued && <div className="alert alert-info">Another push is waiting and will be deployed next.</div>}
          {!data.deployments.length && <p className="muted">Nothing deployed yet. Add the deploy key below to your repository first if it is private.</p>}
          <ul className="sessions">
            {data.deployments.slice(0, 8).map((d) => (
              <li key={d.id}>
                <div>
                  <div>
                    <span className={`pill ${PILL[d.status]}`}>{d.status.replace('_', ' ')}</span> {d.commit ? <code>{d.commit.slice(0, 7)}</code> : null} {d.subject}
                  </div>
                  <div className="muted small">
                    {d.trigger} · {d.actor} · {dateTime(d.startedAt)}
                    {d.status === 'running' && d.step ? ` · ${d.step}` : ''}
                    {d.message ? ` · ${d.message}` : ''}
                  </div>
                </div>
                <button className="btn btn-small" onClick={() => void showLog(d.id)}>
                  Log
                </button>
              </li>
            ))}
          </ul>
          {log && <pre ref={logBox} className="logbox">{log.text || 'Waiting for output…'}</pre>}
        </section>
      )}

      {config && data.releases.length > 1 && (
        <section className="card">
          <h2>Releases</h2>
          <ul className="sessions">
            {data.releases.map((r) => (
              <li key={r.id}>
                <div>
                  <code>{r.commit.slice(0, 7)}</code> {r.subject} {r.current && <span className="pill pill-success">Live</span>}
                  <div className="muted small">{dateTime(r.createdAt)}</div>
                </div>
                {!r.current && (
                  <button className="btn btn-small" disabled={busy || !!running} onClick={() => void act(() => api.rollbackDeploy(kind, name, r.id))}>
                    Roll back to this
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {config && (
        <section className="card">
          <h2>Connect your repository</h2>
          <p className="muted small">
            <strong>1. Deploy key</strong> (private repositories): add it in GitHub under the repository's Settings → Deploy keys. Read access is enough.
          </p>
          <Copy value={config.publicKey} />
          <p className="muted small">
            <strong>2. Webhook</strong> (deploy on push): in Settings → Webhooks add this URL, choose content type <code>application/json</code>, paste the secret and send only push events.
          </p>
          <Copy value={hookUrl} />
          {showSecret ? (
            <Copy value={config.hookSecret} />
          ) : (
            <button className="btn btn-small" onClick={() => setShowSecret(true)}>
              Show secret
            </button>
          )}
          <p className="muted small">
            The Git host must be able to reach this address. With the panel's self-signed certificate it reports an SSL error; serve the panel on a domain (Sites → Panel) to fix that. The webhook is not affected by the allowed IP list.
          </p>
        </section>
      )}

      <section className="card">
        <h2>{config ? 'Git settings' : 'Deploy from Git'}</h2>
        {!config && (
          <p className="muted small">
            {site ? 'The site keeps serving its current folder' : 'The app keeps running from its current folder'} until the first deployment succeeds.
          </p>
        )}
        <GitFields value={form} onChange={setForm} error={err} site={site} />
        {site && vars && (
          <div className="field">
            <label>Build variables</label>
            <div className="field-hint">
              For example <code>VITE_API_URL</code>. Stored encrypted and never shown again, but anything your build puts into the pages is public.
            </div>
            <EnvEditor rows={vars} onChange={setVars} />
          </div>
        )}
        <div className="btn-row">
          <button className="btn btn-primary" disabled={busy || !!running || !form.repo.trim() || (site && (!form.runtime || rowsHaveErrors(vars ?? [])))} onClick={() => void save()}>
            Save
          </button>
          {config && (
            <button className="btn" disabled={busy || !!running} onClick={() => void turnOff()}>
              Turn off Git deployment
            </button>
          )}
        </div>
      </section>
    </>
  );
}
