import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { agentError } from './apps.ts';
import { parseBuildSettings, parseRelease, type BuildSettings, type ReleaseInfo } from '../agent/deploy-spec.ts';
import { HttpError, obj, readRawBody, type Router } from '../http/core.ts';
import type { AppContext } from '../context.ts';

const WEBHOOK_LIMIT = 5 * 1024 * 1024;

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** GitHub, Gitea/Forgejo and anything else signing with HMAC-SHA256; GitLab sends the secret itself. */
export function verifyWebhook(headers: IncomingHttpHeaders, body: Buffer, secret: string): boolean {
  const hmac = () => createHmac('sha256', secret).update(body).digest('hex');
  const one = (name: string) => (typeof headers[name] === 'string' ? (headers[name] as string) : null);
  const hub = one('x-hub-signature-256');
  if (hub !== null) return same(hub, `sha256=${hmac()}`);
  const gitea = one('x-gitea-signature');
  if (gitea !== null) return same(gitea, hmac());
  const gitlab = one('x-gitlab-token');
  return gitlab !== null && same(gitlab, secret);
}

/** Why a verified webhook call should not deploy, or null when it should. */
function ignored(headers: IncomingHttpHeaders, body: Buffer, branch: string): string | null {
  const event = headers['x-github-event'] ?? headers['x-gitea-event'];
  if (event !== undefined && event !== 'push') return 'not a push';
  if (headers['x-gitlab-event'] !== undefined && headers['x-gitlab-event'] !== 'Push Hook') return 'not a push';
  let payload: Record<string, unknown>;
  try {
    const text = body.toString('utf8');
    const form = String(headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
    payload = JSON.parse(form ? (new URLSearchParams(text).get('payload') ?? '') : text) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'invalid_json', 'The webhook body is not valid JSON.');
  }
  if (payload?.ref !== `refs/heads/${branch}`) return `not the ${branch} branch`;
  if (payload.deleted === true || /^0+$/.test(String(payload.after ?? 'x'))) return 'branch deleted';
  return null;
}

export function registerDeployRoutes(r: Router, app: AppContext): void {
  const find = (name: string | undefined) => {
    const a = name ? app.apps.get(name) : null;
    if (!a) throw new HttpError(404, 'not_found', 'Application not found.');
    return a;
  };
  const configured = (name: string | undefined) => {
    const a = find(name);
    const config = app.deploys.store.get(a.name);
    if (!config) throw new HttpError(404, 'not_found', 'Git deployment is not set up for this application.');
    return { name: a.name, config };
  };
  const notRunning = (name: string) => {
    if (app.deploys.isRunning(name)) throw new HttpError(409, 'busy', 'A deployment is in progress.');
  };

  r.get('/api/apps/:name/deploy', async (ctx) => {
    const { name } = find(ctx.params.name);
    const config = app.deploys.store.get(name);
    if (!config) return { config: null, deployments: [], releases: [], queued: false };
    await app.deploys.poll();
    // Listing releases starts a helper process, so it is skipped while the screen follows a build.
    const releases = app.deploys.isRunning(name)
      ? []
      : await app.agent
          .call<{ releases: ReleaseInfo[] }>({ action: 'deploy.releases', params: { name } })
          .then((res) => res.releases)
          .catch(() => [] as ReleaseInfo[]);
    return {
      config: {
        settings: config.settings,
        auto: config.auto,
        publicKey: config.publicKey,
        hookPath: `/api/hooks/${config.hookId}`,
        hookSecret: app.deploys.store.webhookSecret(name),
      },
      deployments: app.deploys.store.runs(name),
      releases,
      queued: app.deploys.isQueued(name),
    };
  });

  r.add('PUT', '/api/apps/:name/deploy', (ctx) => {
    const { name } = find(ctx.params.name);
    notRunning(name);
    const b = obj(ctx.body);
    let settings: BuildSettings;
    try {
      settings = parseBuildSettings(b.settings, app.config.deploy.allowLocalRepos);
    } catch (e) {
      agentError(e);
    }
    const auto = b.auto !== false;
    app.deploys.store.save(name, settings, auto);
    app.audit.record({ actor: ctx.user!.username, ip: ctx.ip, action: 'app.deploy_settings', target: name, outcome: 'success', details: { repo: settings.repo, branch: settings.branch, auto } });
    return { ok: true };
  });

  r.delete('/api/apps/:name/deploy', (ctx) => {
    const { name } = configured(ctx.params.name);
    notRunning(name);
    app.deploys.store.remove(name);
    app.audit.record({ actor: ctx.user!.username, ip: ctx.ip, action: 'app.deploy_settings', target: name, outcome: 'success', details: { removed: true } });
    return { ok: true };
  });

  r.post('/api/apps/:name/deploy/run', async (ctx) => {
    const { name } = configured(ctx.params.name);
    try {
      return { deployment: await app.deploys.deploy(name, 'manual', ctx.user!.username, ctx.ip) };
    } catch (e) {
      agentError(e);
    }
  });

  r.post('/api/apps/:name/deploy/rollback', async (ctx) => {
    const { name } = configured(ctx.params.name);
    const b = obj(ctx.body);
    try {
      return { deployment: await app.deploys.rollback(name, parseRelease(b.release), ctx.user!.username, ctx.ip) };
    } catch (e) {
      agentError(e);
    }
  });

  r.get('/api/apps/:name/deployments/:id', async (ctx) => {
    const { name } = configured(ctx.params.name);
    await app.deploys.poll();
    const id = Number(ctx.params.id);
    const run = Number.isSafeInteger(id) ? app.deploys.store.run(id) : null;
    if (!run || run.record.app !== name) throw new HttpError(404, 'not_found', 'Deployment not found.');
    return { deployment: run.record, log: await app.deploys.logOf(id) };
  });

  // Called by the Git host. No session: the signature made with the app's secret is the proof.
  r.post(
    '/api/hooks/:id',
    async (ctx) => {
      if (!app.hookLimiter.hit(ctx.ip).allowed) throw new HttpError(429, 'rate_limited', 'Too many requests.');
      const config = app.deploys.store.byHook(ctx.params.id!);
      if (!config) throw new HttpError(404, 'not_found', 'Not found.');
      const body = await readRawBody(ctx.req, WEBHOOK_LIMIT);
      if (!verifyWebhook(ctx.req.headers, body, app.deploys.store.webhookSecret(config.app))) {
        app.audit.record({ ip: ctx.ip, action: 'app.webhook', target: config.app, outcome: 'failure', details: { reason: 'bad_signature' } });
        throw new HttpError(401, 'bad_signature', 'The webhook secret does not match.');
      }
      const reason = ignored(ctx.req.headers, body, config.settings.branch) ?? (config.auto ? null : 'automatic deployment is off');
      if (reason) return { ok: true, deploy: 'ignored', reason };
      try {
        return { ok: true, deploy: await app.deploys.push(config.app, ctx.ip) };
      } catch (e) {
        agentError(e);
      }
    },
    { auth: false, csrf: false, body: false },
  );
}
