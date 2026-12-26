/**
 * Deployments, agent side. One background job at a time: a helper running as the apps
 * user fetches and builds a new release, then the agent switches the app to it, checks
 * that it stays up, and switches back if it does not. The agent itself never writes
 * inside the deployment folder.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Logger } from '../logger.ts';
import { AgentError, type Pm2Target } from './pm2.ts';
import type { AppsManager } from './apps.ts';
import type { RuntimeDetector } from './runtimes.ts';
import type { AppSpec } from './spec.ts';
import type { SiteSpec } from './sites-spec.ts';
import type { SitesManager } from './sites.ts';
import { usesSsh, type BuildSettings, type DeployJobView, type GitSource, type HealthCheck, type ReleaseInfo, type SiteBuildSettings } from './deploy-spec.ts';
import type { WorkerRequest } from './deployworker.ts';

export interface DeployOptions {
  /** Holds one folder per deployed app; inside apps.allowedRoots. */
  dir: string;
  keepReleases: number;
  timeoutMs: number;
  allowLocalRepos: boolean;
  workerPath: string;
  nodeBin: string;
  /** Account the helper runs as. null = the agent's own (development). */
  account: { uid: number; gid: number; home: string } | null;
  home: string;
  manager: AppsManager;
  runtimes: RuntimeDetector;
  target: Pm2Target;
  sites: Pick<SitesManager, 'apply' | 'readSiteConfig'>;
  log: Logger;
  /** How long a new release must stay up, and how long to wait for its health check. */
  settleMs?: number;
  healthTimeoutMs?: number;
}

export interface DeployJobSpec {
  spec: AppSpec;
  env: Record<string, string>;
  /** Where the app ran before its first deployment, to go back to if that one fails. */
  previousSpec: AppSpec | null;
  source: { type: 'git'; build: BuildSettings; key: string | null } | { type: 'release'; release: string; health: HealthCheck };
}

/** A static or single-page site: `site.root` is the output folder under its `current` release. */
export interface SiteDeployJobSpec {
  site: SiteSpec;
  env: Record<string, string>;
  source: { type: 'git'; build: SiteBuildSettings; key: string | null } | { type: 'release'; release: string; output: string };
}

/** Runs `fn` while holding the agent's PM2/Nginx lock. */
export type Lock = <T>(fn: () => Promise<T>) => Promise<T>;

const LOG_LIMIT = 120_000;
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning', '--max-old-space-size=64', '--v8-pool-size=0'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DeployManager {
  private readonly o: DeployOptions;
  private readonly jobs = new Map<string, DeployJobView>();
  private running: DeployJobView | null = null;

  constructor(o: DeployOptions) {
    this.o = o;
  }

  /** The folder of a target: an application's name, or "site:<name>". */
  appDir(name: string): string {
    return name.startsWith('site:') ? join(this.o.dir, '_sites', name.slice(5)) : join(this.o.dir, name);
  }

  isRunning(name: string): boolean {
    return this.running?.app === name;
  }

  job(id: string): DeployJobView {
    const j = this.jobs.get(id);
    if (!j) throw new AgentError('not_found', 'That deployment is no longer known to the agent (it may have restarted).');
    return j;
  }

  async releases(name: string): Promise<ReleaseInfo[]> {
    return (await this.worker<{ releases: ReleaseInfo[] }>({ command: 'list', dir: this.appDir(name) })).releases;
  }

  async removeApp(name: string): Promise<void> {
    await this.worker({ command: 'remove', dir: this.appDir(name) });
  }

  start(job: DeployJobSpec, lock: Lock): DeployJobView {
    const name = job.spec.name;
    if (job.spec.cwd !== join(this.appDir(name), 'current')) {
      throw new AgentError('invalid', `A deployed app must run from ${join(this.appDir(name), 'current')}.`, 'cwd');
    }
    return this.track(name, (view) => this.execute(view, job, lock));
  }

  startSite(job: SiteDeployJobSpec, lock: Lock): DeployJobView {
    const name = `site:${job.site.name}`;
    if (job.site.type !== 'static' && job.site.type !== 'spa') {
      throw new AgentError('invalid', 'Only static and single-page sites are deployed from Git. For an app, set it up on the application.', 'type');
    }
    const current = join(this.appDir(name), 'current');
    const output = job.source.type === 'git' ? job.source.build.output : job.source.output;
    if (job.site.root !== (output ? join(current, output) : current)) {
      throw new AgentError('invalid', `A deployed site must be served from ${current}.`, 'root');
    }
    return this.track(name, (view) => this.executeSite(view, job, output, lock));
  }

  private track(target: string, run: (view: DeployJobView) => Promise<void>): DeployJobView {
    if (this.running) throw new AgentError('busy', `A deployment of "${this.running.app}" is in progress.`);
    const view: DeployJobView = {
      id: randomBytes(8).toString('hex'),
      app: target,
      status: 'running',
      step: 'Starting',
      message: null,
      release: null,
      commit: null,
      subject: null,
      log: '',
      startedAt: Date.now(),
      finishedAt: null,
    };
    for (const id of [...this.jobs.keys()].slice(0, -20)) this.jobs.delete(id);
    this.jobs.set(view.id, view);
    this.running = view;
    void run(view)
      .catch((e: unknown) => {
        view.status = view.status === 'rolled_back' ? 'rolled_back' : 'failed';
        view.message = e instanceof Error ? e.message : String(e);
        this.say(view, `\nFAILED: ${view.message}\n`);
        this.o.log.warn('deployment failed', { target, error: view.message });
      })
      .finally(() => {
        view.finishedAt = Date.now();
        this.running = null;
      });
    return view;
  }

  private say(view: DeployJobView, text: string): void {
    view.log = (view.log + text).slice(-LOG_LIMIT);
  }

  /** Output of a job, with the values of its variables hidden. */
  private scrubber(env: Record<string, string>): (text: string) => string {
    const secrets = Object.values(env).filter((v) => v.length >= 6);
    return (text) => secrets.reduce((t, s) => t.split(s).join('[hidden]'), text);
  }

  private async build(
    view: DeployJobView,
    source: GitSource & { install: boolean; scripts: string[] },
    key: string | null,
    runtime: string,
    env: Record<string, string>,
    output: string | undefined,
  ): Promise<string> {
    const needsNpm = source.install || source.scripts.length > 0;
    const rt = (await this.o.runtimes.list()).find((r) => r.path === runtime);
    if (needsNpm && !rt) throw new AgentError('invalid', 'That Node.js runtime is not available to the apps user.', 'runtime');
    if (needsNpm && !rt!.npmCli) throw new AgentError('invalid', `npm was not found next to ${runtime}.`, 'runtime');
    const scrub = this.scrubber(env);
    view.step = 'Fetching and building';
    const built = await this.worker<{ release: string; commit: string; subject: string }>(
      {
        command: 'prepare',
        dir: this.appDir(view.app),
        repo: source.repo,
        branch: source.branch,
        key: usesSsh(source.repo) ? key : null,
        node: rt?.path ?? this.o.nodeBin,
        npmCli: rt?.npmCli ?? '',
        install: source.install,
        scripts: source.scripts,
        env,
        allowLocal: this.o.allowLocalRepos,
        output,
      },
      (text) => this.say(view, scrub(text)),
    );
    view.commit = built.commit;
    view.subject = built.subject;
    return built.release;
  }

  /** An earlier release chosen for a rollback. */
  private async known(view: DeployJobView, release: string): Promise<string> {
    const found = (await this.releases(view.app)).find((r) => r.id === release);
    if (!found) throw new AgentError('not_found', 'That release no longer exists.');
    view.commit = found.commit;
    view.subject = found.subject;
    return release;
  }

  private async finish(view: DeployJobView, release: string): Promise<void> {
    await this.worker({ command: 'commit', dir: this.appDir(view.app), release, commit: view.commit ?? '', subject: view.subject ?? '', keep: this.o.keepReleases });
    view.step = 'Done';
    view.status = 'succeeded';
    this.say(view, '\n==> Deployed\n');
  }

  private async executeSite(view: DeployJobView, job: SiteDeployJobSpec, output: string, lock: Lock): Promise<void> {
    const dir = this.appDir(view.app);
    const release = job.source.type === 'git'
      ? await this.build(view, job.source.build, job.source.key, job.source.build.runtime, job.env, output)
      : await this.known(view, job.source.release);
    view.release = release;

    view.step = 'Publishing';
    this.say(view, `\n==> Switching to release ${release}\n`);
    const { previous } = await this.worker<{ previous: string | null }>({ command: 'activate', dir, release, output });
    try {
      await lock(async () => {
        // Moving the link already changed what Nginx serves; its configuration only
        // needs writing when the site does not point here yet.
        if (this.o.sites.readSiteConfig(job.site.name)?.includes(`root ${job.site.root};`)) return;
        const applied = await this.o.sites.apply(job.site);
        for (const w of applied.warnings) this.say(view, `Warning: ${w}\n`);
      });
    } catch (e) {
      const restore = previous !== release ? previous : null;
      await this.worker({ command: 'discard', dir, release, restore });
      view.status = restore ? 'rolled_back' : 'failed';
      throw new AgentError('deploy_failed', `Nginx could not serve the new release: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.finish(view, release);
  }

  private async execute(view: DeployJobView, job: DeployJobSpec, lock: Lock): Promise<void> {
    const dir = this.appDir(view.app);
    const scrub = this.scrubber(job.env);

    let release: string;
    let health: HealthCheck;
    if (job.source.type === 'git') {
      health = job.source.build.health;
      release = await this.build(view, job.source.build, job.source.key, job.spec.runtime, job.env, undefined);
    } else {
      health = job.source.health;
      release = await this.known(view, job.source.release);
    }
    view.release = release;

    view.step = 'Starting the new release';
    this.say(view, `\n==> Switching to release ${release}\n`);
    const { previous } = await this.worker<{ previous: string | null }>({ command: 'activate', dir, release });
    try {
      await lock(() => this.o.manager.apply(job.spec, job.env, true));
      view.step = 'Health check';
      await this.healthCheck(view, health);
    } catch (e) {
      this.say(view, `\n==> The new release did not work: ${scrub(e instanceof Error ? e.message : String(e))}\n`);
      view.step = 'Rolling back';
      const restore = previous !== release ? previous : null;
      try {
        await this.worker({ command: 'discard', dir, release, restore });
        await lock(async () => {
          if (restore) await this.o.manager.apply(job.spec, job.env, true);
          else if (job.previousSpec) await this.o.manager.apply(job.previousSpec, job.env, true);
          // Nothing to go back to: stopping it is tidying up, and must not replace the real error.
          else await this.o.manager.remove(view.app).catch(() => undefined);
        });
      } catch (undo) {
        throw new AgentError('deploy_failed', `The new release failed and the previous one could not be restored: ${(undo as Error).message}`);
      }
      view.status = 'rolled_back';
      const back = restore ? `back on release ${restore}` : job.previousSpec ? 'back on the previous version' : 'no earlier version, so the app is stopped';
      throw new AgentError('deploy_failed', `The new release did not stay up (${back}).`);
    }
    await this.finish(view, release);
  }

  private async healthCheck(view: DeployJobView, health: HealthCheck): Promise<void> {
    const look = async () => {
      this.o.target.invalidate();
      const p = await this.o.target.find(view.app);
      if (!p || p.status !== 'online') throw new AgentError('unhealthy', `The app is ${p?.status ?? 'not running'}. Check its error log.`);
      return p.restarts;
    };
    const settle = this.o.settleMs ?? 8000;
    await sleep(Math.min(1000, settle));
    const restarts = await look();
    if (health.port !== null) {
      this.say(view, `Waiting for http://127.0.0.1:${health.port}${health.path}\n`);
      const deadline = Date.now() + (this.o.healthTimeoutMs ?? 60_000);
      let last = 'no answer';
      for (;;) {
        const status = await probe(health.port, health.path);
        if (status !== null && status < 500) break;
        last = status === null ? 'no answer' : `HTTP ${status}`;
        if (Date.now() > deadline) throw new AgentError('unhealthy', `Health check failed: ${last} from port ${health.port}.`);
        await sleep(Math.min(2000, settle));
      }
    }
    await sleep(settle);
    if ((await look()) > restarts) throw new AgentError('unhealthy', 'The app keeps restarting. Check its error log.');
    this.say(view, 'The app is running.\n');
  }

  private worker<T>(req: WorkerRequest, onOutput?: (text: string) => void): Promise<T> {
    const { account } = this.o;
    const drop = account && process.getuid?.() === 0 ? { uid: account.uid, gid: account.gid } : {};
    return new Promise<T>((resolve, reject) => {
      const child = spawn(this.o.nodeBin, [...NODE_FLAGS, this.o.workerPath], {
        ...drop,
        // Its own process group, so a timeout also stops npm and everything it started.
        detached: true,
        cwd: '/',
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: account?.home ?? this.o.home },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
      let result = '';
      let errors = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, this.o.timeoutMs);
      child.stdout!.on('data', (d: Buffer) => onOutput?.(d.toString('utf8')));
      child.stderr!.on('data', (d: Buffer) => (errors = (errors + d.toString('utf8')).slice(-2000)));
      (child.stdio[3] as Readable).on('data', (d: Buffer) => (result += d.toString('utf8')));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new AgentError('deploy_failed', `Could not start the deployment helper: ${e.message}`));
      });
      child.on('close', () => {
        clearTimeout(timer);
        if (timedOut) return reject(new AgentError('timeout', `Stopped after ${Math.round(this.o.timeoutMs / 60_000)} minutes.`));
        let out: { ok: boolean; result?: T; message?: string };
        try {
          out = JSON.parse(result) as typeof out;
        } catch {
          this.o.log.error('deployment helper failed', { stderr: errors });
          return reject(new AgentError('deploy_failed', 'The deployment helper stopped unexpectedly (out of memory?).'));
        }
        if (out.ok) resolve(out.result as T);
        else reject(new AgentError('deploy_failed', out.message ?? 'Deployment failed.'));
      });
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(JSON.stringify(req));
    });
  }
}

/** HTTP status from the app, or null when nothing answered. */
function probe(port: number, path: string): Promise<number | null> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
    req.end();
  });
}
