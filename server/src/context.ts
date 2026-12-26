import type { Config } from './config.ts';
import type { Db } from './db/index.ts';
import type { Logger } from './logger.ts';
import type { Audit } from './audit.ts';
import type { Users } from './auth/users.ts';
import type { Sessions } from './auth/sessions.ts';
import type { RateLimiter } from './auth/ratelimit.ts';
import type { IpAllowlist } from './auth/ip-allowlist.ts';
import type { MetricsCollector, HostInfo } from './metrics/collector.ts';
import type { Runner } from './system/exec.ts';
import type { AgentClient } from './agent-client.ts';
import type { AppsStore } from './apps-store.ts';
import type { SitesStore } from './sites-store.ts';
import type { BackupService } from './backups.ts';
import type { DeployService } from './deploys.ts';
import type { TerminalService } from './terminals.ts';
import type { MongoStore } from './mongo-store.ts';
import type { MongoPool } from './mongo/pool.ts';

/** Shared services handed to route modules. */
export interface AppContext {
  config: Config;
  db: Db;
  log: Logger;
  audit: Audit;
  users: Users;
  sessions: Sessions;
  loginLimiter: RateLimiter;
  setupLimiter: RateLimiter;
  ipAllowlist: IpAllowlist;
  metrics: MetricsCollector;
  host: HostInfo;
  run: Runner;
  agent: AgentClient;
  apps: AppsStore;
  sites: SitesStore;
  backups: BackupService;
  deploys: DeployService;
  terminals: TerminalService;
  hookLimiter: RateLimiter;
  mongo: MongoStore;
  mongoPool: MongoPool;
  startedAt: number;
}
