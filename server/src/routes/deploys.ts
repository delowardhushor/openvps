import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { agentError } from './apps.ts';
import { parseBuildSettings, parseRelease, parseSiteBuildSettings, type BuildSettings, type ReleaseInfo, type SiteBuildSettings } from '../agent/deploy-spec.ts';
import { parseEnv } from '../agent/spec.ts';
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
  const notRunning = (target: string) => {
    if (app.deploys.isRunning(target)) throw new HttpError(409, 'busy', 'A deployment is in progress.');
  };

  /** The same routes serve applications and static sites; only how a target is found differs. */
  const register = (kind: 'apps' | 'sites') => {
    const site = kind === 'sites';
    const base = `/api/${kind}/:name`;
    const action = site ? 'site.deploy_settings' : 'app.deploy_settings';

    const find = (name: string | undefined): { name: string; target: string } => {
      if (site) {
        const s = name ? app.sites.get(name) : null;
        if (!s) throw new HttpError(404, 'not_found', 'Site not found.');
        if (s.spec.type !== 'static' && s.spec.type !== 'spa') {
          throw new HttpError(409, 'conflict', 'Only static and single-page sites are deployed from Git. For an app site, set it up on the application.');
        }
        return { name: s.name, target: `site:${s.name}` };
      }
      const a = name ? app.apps.get(name) : null;
      if (!a) throw new HttpError(404, 'not_found', 'Application not found.');
      return { name: a.name, target: a.name };
    };
    const configured = (name: string | undefined) => {
      const found = find(name);
      const config = app.deploys.store.get(found.target);
      if (!config) throw new HttpError(404, 'not_found', `Git deployment is not set up for this ${site ? 'site' : 'application'}.`);
      return { ...found, config };
    };

    r.get(`${base}/deploy`, async (ctx) => {
      const { target } = find(ctx.params.name);
      const config = app.deploys.store.get(target);
      if (!config) return { config: null, deployments: [], releases: [], queued: false };
      await app.deploys.poll();
      // Listing releases starts a helper process, so it is skipped while the screen follows a build.
      const releases = app.deploys.isRunning(target)
        ? []
        : await app.agent
            .call<{ releases: ReleaseInfo[] }>({ action: 'deploy.releases', params: { name: target } })
            .then((res) => res.releases)
            .catch(() => [] as ReleaseInfo[]);
      return {
        config: {
          settings: config.settings,
          auto: config.auto,
          publicKey: config.publicKey,
          hookPath: `/api/hooks/${config.hookId}`,
          hookSecret: app.deploys.store.webhookSecret(target),
          envKeys: site ? Object.keys(app.deploys.store.env(target)).sort() : [],
        },
        deployments: app.deploys.store.runs(target),
        releases,
        queued: app.deploys.isQueued(target),
      };
    });

    r.add('PUT', `${base}/deploy`, (ctx) => {
      const { name, target } = find(ctx.params.name);
      notRunning(target);
      const b = obj(ctx.body);
      let settings: BuildSettings | SiteBuildSettings;
      let env: Record<string, string> | null = null;
      try {
        settings = (site ? parseSiteBuildSettings : parseBuildSettings)(b.settings, app.config.deploy.allowLocalRepos);
        if (site) {
          // Stored values are never shown, so the screen sends changes, not the whole set.
          const change = b.env ? obj(b.env) : {};
          env = { ...app.deploys.store.env(target) };
          for (const k of Array.isArray(change.unset) ? change.unset : []) delete env[String(k)];
          env = parseEnv({ ...env, ...parseEnv(change.set ?? {}) });
        }
      } catch (e) {
        agentError(e);
      }
      const auto = b.auto !== false;
      app.deploys.store.save(target, settings, auto);
      if (env) app.deploys.store.setEnv(target, env);
      app.audit.record({ actor: ctx.user!.username, ip: ctx.ip, action, target: name, outcome: 'success', details: { repo: settings.repo, branch: settings.branch, auto, ...(env ? { envKeys: Object.keys(env) } : {}) } });
      return { ok: true };
    });

    r.delete(`${base}/deploy`, (ctx) => {
      const { name, target } = configured(ctx.params.name);
      notRunning(target);
      if (site && app.deploys.awaitingFirstDeploy(name)) {
        throw new HttpError(409, 'conflict', 'This site has nothing to serve until it is deployed once. Deploy it, or delete the site.');
      }
      app.deploys.store.remove(target);
      app.audit.record({ actor: ctx.user!.username, ip: ctx.ip, action, target: name, outcome: 'success', details: { removed: true } });
      return { ok: true };
    });

    r.post(`${base}/deploy/run`, async (ctx) => {
      const { target } = configured(ctx.params.name);
      try {
        return { deployment: await app.deploys.deploy(target, 'manual', ctx.user!.username, ctx.ip) };
      } catch (e) {
        agentError(e);
      }
    });

    r.post(`${base}/deploy/rollback`, async (ctx) => {
      const { target } = configured(ctx.params.name);
      const b = obj(ctx.body);
      try {
        return { deployment: await app.deploys.rollback(target, parseRelease(b.release), ctx.user!.username, ctx.ip) };
      } catch (e) {
        agentError(e);
      }
    });

    r.get(`${base}/deployments/:id`, async (ctx) => {
      const { target } = configured(ctx.params.name);
      await app.deploys.poll();
      const id = Number(ctx.params.id);
      const run = Number.isSafeInteger(id) ? app.deploys.store.run(id) : null;
      if (!run || run.record.app !== target) throw new HttpError(404, 'not_found', 'Deployment not found.');
      return { deployment: run.record, log: await app.deploys.logOf(id) };
    });
  };
  register('apps');
  register('sites');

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
