import { join } from 'node:path';
import { AgentCallError, AgentUnavailableError, type AgentClient } from './agent-client.ts';
import type { Audit } from './audit.ts';
import type { Logger } from './logger.ts';
import type { AppsStore } from './apps-store.ts';
import type { DeploysStore, DeploymentRecord, DeployTrigger } from './deploys-store.ts';
import type { DeployJobView } from './agent/deploy-spec.ts';
import type { DeployJobSpec } from './agent/deploy.ts';
import type { AppSpec } from './agent/spec.ts';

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
  private readonly pollMs: number;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /** Pushes waiting for the agent to be free. Each is deployed once, with the branch's newest commit. */
  private readonly queued = new Set<string>();

  constructor(deps: { agent: AgentClient; audit: Audit; log: Logger; store: DeploysStore; apps: AppsStore; dir: string; pollMs?: number }) {
    this.agent = deps.agent;
    this.audit = deps.audit;
    this.log = deps.log;
    this.store = deps.store;
    this.apps = deps.apps;
    this.dir = deps.dir;
    this.pollMs = deps.pollMs ?? 1500;
  }

  /** Where a deployed app runs from. */
  appCwd(name: string): string {
    return join(this.dir, name, 'current');
  }

  isRunning(app: string): boolean {
    return this.store.runningRuns().some((r) => r.app === app);
  }

  isQueued(app: string): boolean {
    return this.queued.has(app);
  }

  /** Deploy the newest commit of the configured branch. */
  deploy(name: string, trigger: DeployTrigger, actor: string, ip: string | null): Promise<DeploymentRecord> {
    const config = this.store.get(name)!;
    return this.start(name, trigger, actor, ip, {
      type: 'git',
      build: config.settings,
      key: this.store.privateKey(name),
    });
  }

  rollback(name: string, release: string, actor: string, ip: string | null): Promise<DeploymentRecord> {
    return this.start(name, 'rollback', actor, ip, { type: 'release', release, health: this.store.get(name)!.settings.health });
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

  private async start(name: string, trigger: DeployTrigger, actor: string, ip: string | null, source: DeployJobSpec['source']): Promise<DeploymentRecord> {
    const app = this.apps.get(name)!;
    const spec: AppSpec = { ...app.spec, cwd: this.appCwd(name) };
    const details = { trigger, ...(source.type === 'release' ? { release: source.release } : { branch: source.build.branch }) };
    let view: DeployJobView;
    try {
      view = await this.agent.call<DeployJobView>({
        action: 'deploy.run',
        // Until the first deployment succeeds the app still runs from its own folder: go back there on failure.
        params: { spec, env: this.apps.env(name), previousSpec: app.spec.cwd !== spec.cwd && app.lastAppliedAt ? app.spec : null, source },
      });
    } catch (e) {
      if (!(e instanceof AgentCallError && e.code === 'busy')) {
        this.audit.record({ actor, ip, action: 'app.deploy', target: name, outcome: 'failure', details: { ...details, error: (e as Error).message.slice(0, 300) } });
      }
      throw e;
    }
    const run = this.store.createRun(name, trigger, view.id, actor);
    this.audit.record({ actor, ip, action: 'app.deploy', target: name, outcome: 'success', details: { ...details, run: run.id } });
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
    const record = this.apps.get(app);
    if (record && view.status === 'succeeded') {
      // The app now runs from the release folder: later restarts and env changes must use it.
      this.apps.update(app, { ...record.spec, cwd: this.appCwd(app) }, this.apps.env(app), true);
    } else if (record) {
      this.apps.markApplied(app, view.message ?? 'Deployment failed.');
    }
    if (view.status !== 'succeeded') {
      this.audit.record({ actor: 'agent', action: 'app.deploy_result', target: app, outcome: 'failure', details: { status: view.status, error: view.message?.slice(0, 300) } });
    }
  }

  private async next(): Promise<void> {
    const [name] = this.queued;
    if (!name) return;
    this.queued.delete(name);
    if (!this.store.get(name) || !this.apps.get(name)) return;
    try {
      await this.deploy(name, 'webhook', 'webhook', null);
    } catch (e) {
      if (e instanceof AgentCallError && e.code === 'busy') this.queued.add(name);
      else this.log.warn('queued deployment could not start', { app: name, error: (e as Error).message });
    }
  }
}
