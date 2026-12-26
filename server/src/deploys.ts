import { join } from 'node:path';
import { AgentCallError, AgentUnavailableError, type AgentClient } from './agent-client.ts';
import type { Audit } from './audit.ts';
import type { Logger } from './logger.ts';
import type { AppsStore } from './apps-store.ts';
import type { SitesStore } from './sites-store.ts';
import type { DeploysStore, DeploymentRecord, DeployTrigger } from './deploys-store.ts';
import type { BuildSettings, DeployJobView, SiteBuildSettings } from './agent/deploy-spec.ts';
import type { SiteSpec } from './agent/sites-spec.ts';
import type { AgentRequest, AppSpec } from './agent/spec.ts';

/**
 * Runs deployments for the panel: asks the agent to start one, follows it until it ends,
 * records the outcome, and remembers a push that arrived while another deployment ran.
 * A timer exists only while a deployment is running.
 */
export class DeployService {
  readonly store: DeploysStore;
  readonly dir: string;
  private readonly agent: AgentClient;
  private readonly audit: Audit;
  private readonly log: Logger;
  private readonly apps: AppsStore;
  private readonly sites: SitesStore;
  private readonly pollMs: number;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /** Pushes waiting for the agent to be free. Each is deployed once, with the branch's newest commit. */
  private readonly queued = new Set<string>();

  constructor(deps: { agent: AgentClient; audit: Audit; log: Logger; store: DeploysStore; apps: AppsStore; sites: SitesStore; dir: string; pollMs?: number }) {
    this.sites = deps.sites;
    this.agent = deps.agent;
    this.audit = deps.audit;
    this.log = deps.log;
    this.store = deps.store;
    this.apps = deps.apps;
    this.dir = deps.dir;
    this.pollMs = deps.pollMs ?? 1500;
  }

  // A target is an application's name, or "site:<name>" for a static or single-page site.

  /** Where a deployed app runs from. */
  appCwd(name: string): string {
    return join(this.dir, name, 'current');
  }

  /** The folder a deployed site is served from. */
  siteRoot(name: string, output: string): string {
    const current = join(this.dir, '_sites', name, 'current');
    return output ? join(current, output) : current;
  }

  /** A site created from Git that has no release yet: Nginx has nothing to serve. */
  awaitingFirstDeploy(siteName: string): boolean {
    const config = this.store.get(`site:${siteName}`);
    const root = this.sites.get(siteName)?.spec.root;
    return !!config && !config.deployedAt && !!root && root.startsWith(join(this.dir, '_sites', siteName) + '/');
  }

  isRunning(app: string): boolean {
    return this.store.runningRuns().some((r) => r.app === app);
  }

  isQueued(app: string): boolean {
    return this.queued.has(app);
  }

  /** Deploy the newest commit of the configured branch. */
  deploy(target: string, trigger: DeployTrigger, actor: string, ip: string | null): Promise<DeploymentRecord> {
    return this.start(target, trigger, actor, ip, null);
  }

  rollback(target: string, release: string, actor: string, ip: string | null): Promise<DeploymentRecord> {
    return this.start(target, 'rollback', actor, ip, release);
  }

  /** A push from the Git host: deploy now, or as soon as the running deployment ends. */
  async push(name: string, ip: string | null): Promise<'started' | 'queued'> {
    try {
      await this.deploy(name, 'webhook', 'webhook', ip);
      return 'started';
    } catch (e) {
      if (!(e instanceof AgentCallError && e.code === 'busy')) throw e;
      this.queued.add(name);
      this.watch();
      return 'queued';
    }
  }

  /** The agent request for a new release (`release` null) or a return to an earlier one. */
  private request(target: string, release: string | null): AgentRequest {
    const config = this.store.get(target)!;
    const key = () => this.store.privateKey(target);
    if (target.startsWith('site:')) {
      const settings = config.settings as SiteBuildSettings;
      const site: SiteSpec = { ...this.sites.get(target.slice(5))!.spec, root: this.siteRoot(target.slice(5), settings.output) };
      const source = release
        ? { type: 'release' as const, release, output: settings.output }
        : { type: 'git' as const, build: settings, key: key() };
      return { action: 'deploy.site', params: { site, env: this.store.env(target), source } };
    }
    const app = this.apps.get(target)!;
    const settings = config.settings as BuildSettings;
    const spec: AppSpec = { ...app.spec, cwd: this.appCwd(target) };
    const source = release
      ? { type: 'release' as const, release, health: settings.health }
      : { type: 'git' as const, build: settings, key: key() };
    // Until the first deployment succeeds the app still runs from its own folder: go back there on failure.
    const previousSpec = app.spec.cwd !== spec.cwd && app.lastAppliedAt ? app.spec : null;
    return { action: 'deploy.run', params: { spec, env: this.apps.env(target), previousSpec, source } };
  }

  private async start(target: string, trigger: DeployTrigger, actor: string, ip: string | null, release: string | null): Promise<DeploymentRecord> {
    const site = target.startsWith('site:');
    const action = site ? 'site.deploy' : 'app.deploy';
    const name = site ? target.slice(5) : target;
    const details = { trigger, ...(release ? { release } : { branch: this.store.get(target)!.settings.branch }) };
    let view: DeployJobView;
    try {
      view = await this.agent.call<DeployJobView>(this.request(target, release));
    } catch (e) {
      if (!(e instanceof AgentCallError && e.code === 'busy')) {
        this.audit.record({ actor, ip, action, target: name, outcome: 'failure', details: { ...details, error: (e as Error).message.slice(0, 300) } });
      }
      throw e;
    }
    const run = this.store.createRun(target, trigger, view.id, actor);
    this.audit.record({ actor, ip, action, target: name, outcome: 'success', details: { ...details, run: run.id } });
    this.watch();
    return run;
  }

  /** Called at start-up: deployments that were running when the panel stopped are followed again. */
  resume(): void {
    if (this.store.runningRuns().length) this.watch();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private watch(): void {
    this.timer ??= setInterval(() => void this.poll(), this.pollMs);
    this.timer.unref();
  }

  /** The live log of a running deployment, or the stored one. */
  async logOf(id: number): Promise<string> {
    const run = this.store.run(id);
    if (!run) return '';
    if (run.record.status !== 'running' || !run.jobId) return run.log;
    try {
      return (await this.agent.call<DeployJobView>({ action: 'deploy.job', params: { id: run.jobId } })).log;
    } catch {
      return run.log;
    }
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const run of this.store.runningRuns()) await this.follow(run.id, run.app, run.jobId);
      if (!this.store.runningRuns().length) await this.next();
    } catch (e) {
      this.log.error('deployment tracking failed', { error: e as Error });
    } finally {
      this.polling = false;
      if (!this.queued.size && !this.store.runningRuns().length) this.stop();
    }
  }

  private async follow(id: number, app: string, jobId: string | null): Promise<void> {
    let view: DeployJobView;
    try {
      view = await this.agent.call<DeployJobView>({ action: 'deploy.job', params: { id: jobId ?? '' } });
    } catch (e) {
      if (e instanceof AgentUnavailableError) return; // try again; the agent may be restarting
      if (e instanceof AgentCallError && e.code === 'timeout') return;
      this.store.updateRun(id, { status: 'failed', step: 'Interrupted', message: 'The deployment was interrupted (the agent restarted).', release: null, commit: null, subject: null, log: null, finishedAt: Date.now() });
      return;
    }
    const done = view.status !== 'running';
    this.store.updateRun(id, {
      status: view.status,
      step: view.step,
      message: view.message,
      release: view.release,
      commit: view.commit,
      subject: view.subject,
      log: done ? view.log : null,
      finishedAt: view.finishedAt,
    });
    if (!done) return;
    if (view.status === 'succeeded') this.store.markDeployed(app);
    else {
      this.audit.record({ actor: 'agent', action: app.startsWith('site:') ? 'site.deploy_result' : 'app.deploy_result', target: app.replace(/^site:/, ''), outcome: 'failure', details: { status: view.status, error: view.message?.slice(0, 300) } });
    }
    if (app.startsWith('site:')) {
      this.recordSite(app, view);
      return;
    }
    const record = this.apps.get(app);
    if (record && view.status === 'succeeded') {
      // The app now runs from the release folder: later restarts and env changes must use it.
      this.apps.update(app, { ...record.spec, cwd: this.appCwd(app) }, this.apps.env(app), true);
    } else if (record) {
      this.apps.markApplied(app, view.message ?? 'Deployment failed.');
    }
  }

  private recordSite(target: string, view: DeployJobView): void {
    const name = target.slice(5);
    const site = this.sites.get(name);
    const config = this.store.get(target);
    if (!site || !config) return;
    if (view.status === 'succeeded') {
      // The site is now served from the release folder: later changes must keep it there.
      this.sites.upsert({ ...site.spec, root: this.siteRoot(name, (config.settings as SiteBuildSettings).output) });
    } else {
      this.sites.setError(name, view.message ?? 'Deployment failed.');
    }
  }

  private async next(): Promise<void> {
    const [name] = this.queued;
    if (!name) return;
    this.queued.delete(name);
    const exists = name.startsWith('site:') ? this.sites.get(name.slice(5)) : this.apps.get(name);
    if (!this.store.get(name) || !exists) return;
    try {
      await this.deploy(name, 'webhook', 'webhook', null);
    } catch (e) {
      if (e instanceof AgentCallError && e.code === 'busy') this.queued.add(name);
      else this.log.warn('queued deployment could not start', { app: name, error: (e as Error).message });
    }
  }
}
