import { randomBytes } from 'node:crypto';
import type { Db } from './db/index.ts';
import type { SecretBox } from './secretbox.ts';
import type { BuildSettings, DeployStatus, SiteBuildSettings } from './agent/deploy-spec.ts';
import { generateDeployKey } from './ssh-key.ts';

export interface DeployConfig {
  /** An application's name, or "site:<name>". */
  app: string;
  /** SiteBuildSettings for a site, BuildSettings for an application. */
  settings: BuildSettings | SiteBuildSettings;
  publicKey: string;
  hookId: string;
  auto: boolean;
  deployedAt: number | null;
}

export type DeployTrigger = 'manual' | 'webhook' | 'rollback';

export interface DeploymentRecord {
  id: number;
  app: string;
  trigger: DeployTrigger;
  status: DeployStatus;
  release: string | null;
  commit: string | null;
  subject: string | null;
  step: string | null;
  message: string | null;
  actor: string | null;
  startedAt: number;
  finishedAt: number | null;
}

interface ConfigRow {
  app: string;
  settings: string;
  key_sealed: string;
  public_key: string;
  hook_id: string;
  secret_sealed: string;
  auto: number;
  env_sealed: string | null;
  deployed_at: number | null;
}

interface RunRow {
  id: number;
  app: string;
  trigger: DeployTrigger;
  job_id: string | null;
  status: DeployStatus;
  release: string | null;
  commit_sha: string | null;
  subject: string | null;
  step: string | null;
  message: string | null;
  log: string | null;
  actor: string | null;
  started_at: number;
  finished_at: number | null;
}

/** Deployments kept per application. */
const HISTORY = 30;

const toRecord = (r: RunRow): DeploymentRecord => ({
  id: r.id,
  app: r.app,
  trigger: r.trigger,
  status: r.status,
  release: r.release,
  commit: r.commit_sha,
  subject: r.subject,
  step: r.step,
  message: r.message,
  actor: r.actor,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export class DeploysStore {
  private readonly db: Db;
  private readonly box: SecretBox;
  constructor(db: Db, box: SecretBox) {
    this.db = db;
    this.box = box;
  }

  private row(app: string): ConfigRow | undefined {
    return this.db.prepare('SELECT * FROM app_deploys WHERE app = ?').get(app) as ConfigRow | undefined;
  }

  private toConfig(r: ConfigRow): DeployConfig {
    return {
      app: r.app,
      settings: JSON.parse(r.settings) as BuildSettings | SiteBuildSettings,
      publicKey: r.public_key,
      hookId: r.hook_id,
      auto: r.auto === 1,
      deployedAt: r.deployed_at,
    };
  }

  get(app: string): DeployConfig | null {
    const r = this.row(app);
    return r ? this.toConfig(r) : null;
  }

  byHook(hookId: string): DeployConfig | null {
    const r = this.db.prepare('SELECT * FROM app_deploys WHERE hook_id = ?').get(hookId) as ConfigRow | undefined;
    return r ? this.toConfig(r) : null;
  }

  /** Create or change the settings. The deploy key and webhook address are made once. */
  save(app: string, settings: BuildSettings | SiteBuildSettings, auto: boolean): DeployConfig {
    const now = Date.now();
    if (this.row(app)) {
      this.db.prepare('UPDATE app_deploys SET settings = ?, auto = ?, updated_at = ? WHERE app = ?').run(JSON.stringify(settings), auto ? 1 : 0, now, app);
    } else {
      const key = generateDeployKey(`openvps-${app}`);
      this.db
        .prepare(
          `INSERT INTO app_deploys (app, settings, key_sealed, public_key, hook_id, secret_sealed, auto, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          app,
          JSON.stringify(settings),
          this.box.sealJson(key.privateKey),
          key.publicKey,
          randomBytes(16).toString('hex'),
          this.box.sealJson(randomBytes(24).toString('hex')),
          auto ? 1 : 0,
          now,
          now,
        );
    }
    return this.get(app)!;
  }

  /** A site's build variables. Decrypted only to hand to the agent; never returned by the API. */
  env(app: string): Record<string, string> {
    const sealed = this.row(app)?.env_sealed;
    return sealed ? this.box.openJson<Record<string, string>>(sealed) : {};
  }

  setEnv(app: string, env: Record<string, string>): void {
    this.db.prepare('UPDATE app_deploys SET env_sealed = ? WHERE app = ?').run(this.box.sealJson(env), app);
  }

  markDeployed(app: string): void {
    this.db.prepare('UPDATE app_deploys SET deployed_at = ? WHERE app = ?').run(Date.now(), app);
  }

  privateKey(app: string): string {
    return this.box.openJson<string>(this.row(app)!.key_sealed);
  }

  webhookSecret(app: string): string {
    return this.box.openJson<string>(this.row(app)!.secret_sealed);
  }

  remove(app: string): void {
    this.db.prepare('DELETE FROM app_deploys WHERE app = ?').run(app);
    this.db.prepare('DELETE FROM deployments WHERE app = ?').run(app);
  }

  createRun(app: string, trigger: DeployTrigger, jobId: string, actor: string): DeploymentRecord {
    const r = this.db
      .prepare(`INSERT INTO deployments (app, trigger, job_id, status, actor, started_at) VALUES (?, ?, ?, 'running', ?, ?)`)
      .run(app, trigger, jobId, actor, Date.now());
    this.db
      .prepare('DELETE FROM deployments WHERE app = ? AND id NOT IN (SELECT id FROM deployments WHERE app = ? ORDER BY id DESC LIMIT ?)')
      .run(app, app, HISTORY);
    return this.run(Number(r.lastInsertRowid))!.record;
  }

  run(id: number): { record: DeploymentRecord; log: string; jobId: string | null } | null {
    const r = this.db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as RunRow | undefined;
    return r ? { record: toRecord(r), log: r.log ?? '', jobId: r.job_id } : null;
  }

  runs(app: string): DeploymentRecord[] {
    return (this.db.prepare('SELECT * FROM deployments WHERE app = ? ORDER BY id DESC').all(app) as unknown as RunRow[]).map(toRecord);
  }

  runningRuns(): { id: number; app: string; jobId: string | null }[] {
    return (this.db.prepare(`SELECT * FROM deployments WHERE status = 'running'`).all() as unknown as RunRow[]).map((r) => ({ id: r.id, app: r.app, jobId: r.job_id }));
  }

  updateRun(id: number, v: { status: DeployStatus; step: string; message: string | null; release: string | null; commit: string | null; subject: string | null; log: string | null; finishedAt: number | null }): void {
    this.db
      .prepare(
        `UPDATE deployments SET status = ?, step = ?, message = ?, release = ?, commit_sha = ?, subject = ?,
           log = COALESCE(?, log), finished_at = ? WHERE id = ?`,
      )
      .run(v.status, v.step, v.message, v.release, v.commit, v.subject, v.log, v.finishedAt, id);
  }
}
