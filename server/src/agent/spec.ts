import { DOMAIN, SITE_NAME, parseEmail, parseSiteSpec, type SiteSpec } from './sites-spec.ts';
import { JOB_ID, parseBuildSettings, parseDeployKey, parseHealth, parseOutput, parseRelease, parseSiteBuildSettings, parseTarget } from './deploy-spec.ts';
import type { DeployJobSpec, SiteDeployJobSpec } from './deploy.ts';
import { FILE_ACTIONS, FileSpecError, parseFileRequest, type FileAction, type FileRequest } from './files-spec.ts';
import {
  PLAN_NAME,
  parseArtifactRef,
  parseJobSpec,
  parseRestoreSpec,
  parseS3Access,
  type ArtifactRef,
  type BackupJobSpec,
  type RestoreSpec,
  type S3Access,
} from './backup-spec.ts';

/**
 * Shared definitions for the panel <-> agent protocol and the validation of
 * application specs. Both sides validate: the panel to give good error
 * messages, the agent because it is the privilege boundary and trusts nothing.
 */

export type Owner = 'root' | 'apps';
export const OWNERS: readonly Owner[] = ['root', 'apps'];

export type ControlOp = 'start' | 'stop' | 'restart' | 'reload';
export const CONTROL_OPS: readonly ControlOp[] = ['start', 'stop', 'restart', 'reload'];

export type LogStream = 'out' | 'err';

/** The complete list of things the agent will do. Nothing else is accepted. */
export type AgentRequest =
  | { action: 'agent.info'; params?: Record<string, never> }
  | { action: 'pm2.list'; params: { owner: Owner } }
  | { action: 'pm2.control'; params: { owner: Owner; name: string; op: ControlOp } }
  | { action: 'pm2.logs'; params: { owner: Owner; name: string; stream: LogStream; lines: number } }
  | { action: 'app.apply'; params: { spec: AppSpec; env: Record<string, string>; start: boolean } }
  | { action: 'app.remove'; params: { name: string } }
  | { action: 'terminal.open'; params: { cols: number; rows: number } }
  | { action: 'deploy.run'; params: DeployJobSpec }
  | { action: 'deploy.site'; params: SiteDeployJobSpec }
  | { action: 'deploy.job'; params: { id: string } }
  | { action: 'deploy.releases'; params: { name: string } }
  | { action: 'nginx.status'; params?: Record<string, never> }
  | { action: 'cert.list'; params?: Record<string, never> }
  | { action: 'site.apply'; params: { spec: SiteSpec } }
  | { action: 'site.remove'; params: { name: string; deleteCertificate: boolean } }
  | { action: 'site.config'; params: { spec: SiteSpec } }
  | { action: 'site.check'; params: { name: string; domains: string[] } }
  | { action: 'cert.issue'; params: { spec: SiteSpec; email: string | null } }
  | { action: 'site.states'; params: { specs: SiteSpec[] } }
  | { action: 'backup.status'; params?: Record<string, never> }
  | { action: 'backup.run'; params: { job: BackupJobSpec } }
  | { action: 'backup.job'; params: { id: string } }
  | { action: 'backup.list'; params: { plan: string | null; s3: S3Access | null } }
  | { action: 'backup.inspect'; params: { ref: ArtifactRef; s3: S3Access | null } }
  | { action: 'backup.restore'; params: { restore: RestoreSpec } }
  | { action: 'backup.verify'; params: { ref: ArtifactRef; s3: S3Access | null; deep: boolean } }
  | { action: 'backup.delete'; params: { ref: ArtifactRef; s3: S3Access | null } }
  | { action: 'backup.s3test'; params: { s3: S3Access } }
  | FileRequest;

export type AgentAction = AgentRequest['action'];
export const AGENT_ACTIONS: readonly AgentAction[] = [
  'agent.info',
  'pm2.list',
  'pm2.control',
  'pm2.logs',
  'app.apply',
  'app.remove',
  'terminal.open',
  'deploy.run',
  'deploy.site',
  'deploy.job',
  'deploy.releases',
  'nginx.status',
  'cert.list',
  'site.apply',
  'site.remove',
  'site.config',
  'site.check',
  'cert.issue',
  'site.states',
  'backup.status',
  'backup.run',
  'backup.job',
  'backup.list',
  'backup.inspect',
  'backup.restore',
  'backup.verify',
  'backup.delete',
  'backup.s3test',
  ...FILE_ACTIONS,
];

export type AgentResponse<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; error: { code: string; message: string; field?: string } };

export interface ProcessInfo {
  name: string;
  owner: Owner;
  status: 'online' | 'stopped' | 'errored' | 'launching' | 'stopping' | 'one-launch-status' | 'unknown';
  instances: number;
  pids: number[];
  cpu: number;
  memoryBytes: number;
  /** Epoch ms when the (oldest running) instance started, or null. */
  startedAt: number | null;
  restarts: number;
  unstableRestarts: number;
  execMode: 'fork' | 'cluster' | 'unknown';
  script: string | null;
  cwd: string | null;
  interpreter: string | null;
  nodeVersion: string | null;
}

export interface Pm2Status {
  available: boolean;
  /** Why it is unavailable, for display. */
  reason: string | null;
  version: string | null;
}

export interface Runtime {
  path: string;
  version: string;
  /** Path to npm-cli.js if npm is installed alongside this Node.js. */
  npmCli: string | null;
}

export interface AgentInfo {
  version: string;
  root: Pm2Status & { manage: boolean };
  apps: Pm2Status & { user: string | null };
  runtimes: Runtime[];
  allowedRoots: string[];
}

export type StartType = 'file' | 'npm';

/** A managed application as the panel stores it (without env values). */
export interface AppSpec {
  name: string;
  cwd: string;
  startType: StartType;
  /** startType "file": path of the entry file relative to cwd. */
  script: string | null;
  /** startType "npm": the package.json script to run (npm run <npmScript>). */
  npmScript: string | null;
  args: string[];
  runtime: string;
  instances: number;
  execMode: 'fork' | 'cluster';
  maxMemoryMb: number | null;
}

export class SpecError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

export const APP_NAME = /^[a-z][a-z0-9-]{1,39}$/;
/** PM2 process names (root's existing apps can be named almost anything). */
export const PROCESS_NAME = /^[A-Za-z0-9@._:-][A-Za-z0-9@._: -]{0,99}$/;
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NPM_SCRIPT = /^[A-Za-z0-9:_.-]{1,64}$/;
/** Env keys that would break PM2 or how OpenVPS runs the app. */
const RESERVED_ENV = /^(PM2_.*|pm_id|NODE_APP_INSTANCE|HOME|USER|LOGNAME|SHELL)$/;

export const LIMITS = { args: 20, argLength: 200, envKeys: 100, envValueLength: 8192, maxInstances: 16 };

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Validate shape and simple rules. Filesystem checks happen in the agent. */
export function parseAppSpec(input: unknown): AppSpec {
  if (!isObj(input)) throw new SpecError('spec', 'Expected an object.');
  const s = input;
  const str = (k: string, max = 512): string => {
    const v = s[k];
    if (typeof v !== 'string' || v.length === 0) throw new SpecError(k, `"${k}" is required.`);
    if (v.length > max || v.includes('\0')) throw new SpecError(k, `"${k}" is invalid.`);
    return v;
  };

  const name = str('name', 40);
  if (!APP_NAME.test(name)) {
    throw new SpecError('name', 'Name must be 2–40 characters: lowercase letters, digits and dashes, starting with a letter.');
  }
  const cwd = str('cwd');
  if (!cwd.startsWith('/')) throw new SpecError('cwd', 'Directory must be an absolute path.');

  const startType = s.startType;
  if (startType !== 'file' && startType !== 'npm') throw new SpecError('startType', 'Start type must be "file" or "npm".');

  let script: string | null = null;
  let npmScript: string | null = null;
  if (startType === 'file') {
    script = str('script', 256);
    if (script.startsWith('/') || script.split('/').includes('..')) {
      throw new SpecError('script', 'Entry file must be a path inside the app directory, e.g. dist/server.js.');
    }
  } else {
    npmScript = str('npmScript', 64);
    if (!NPM_SCRIPT.test(npmScript)) throw new SpecError('npmScript', 'Invalid npm script name.');
  }

  const rawArgs = s.args ?? [];
  if (!Array.isArray(rawArgs) || rawArgs.length > LIMITS.args) {
    throw new SpecError('args', `Arguments must be a list of at most ${LIMITS.args} items.`);
  }
  const args = rawArgs.map((a) => {
    if (typeof a !== 'string' || a.length > LIMITS.argLength || a.includes('\0')) {
      throw new SpecError('args', `Each argument must be text of at most ${LIMITS.argLength} characters.`);
    }
    return a;
  });

  const runtime = str('runtime');
  if (!runtime.startsWith('/')) throw new SpecError('runtime', 'Runtime must be an absolute path to a Node.js binary.');

  const instances = s.instances ?? 1;
  if (typeof instances !== 'number' || !Number.isInteger(instances) || instances < 1 || instances > LIMITS.maxInstances) {
    throw new SpecError('instances', `Instances must be between 1 and ${LIMITS.maxInstances}.`);
  }
  const execMode = s.execMode ?? 'fork';
  if (execMode !== 'fork' && execMode !== 'cluster') throw new SpecError('execMode', 'Mode must be "fork" or "cluster".');
  if (execMode === 'cluster' && startType !== 'file') {
    throw new SpecError('execMode', 'Cluster mode needs a Node.js entry file (start type "file").');
  }
  if (execMode === 'fork' && instances > 1) {
    throw new SpecError('instances', 'Running several instances needs cluster mode.');
  }

  const mm = s.maxMemoryMb ?? null;
  if (mm !== null && (typeof mm !== 'number' || !Number.isInteger(mm) || mm < 32 || mm > 65536)) {
    throw new SpecError('maxMemoryMb', 'Memory limit must be between 32 and 65536 MB.');
  }

  return { name, cwd, startType, script, npmScript, args, runtime, instances, execMode, maxMemoryMb: mm as number | null };
}

export function parseEnv(input: unknown): Record<string, string> {
  if (input === undefined || input === null) return {};
  if (!isObj(input)) throw new SpecError('env', 'Environment must be an object of name/value pairs.');
  const keys = Object.keys(input);
  if (keys.length > LIMITS.envKeys) throw new SpecError('env', `At most ${LIMITS.envKeys} environment variables.`);
  const out: Record<string, string> = {};
  for (const k of keys) {
    if (!ENV_KEY.test(k)) throw new SpecError('env', `Invalid variable name "${k.slice(0, 64)}". Use letters, digits and underscores.`);
    if (RESERVED_ENV.test(k)) throw new SpecError('env', `"${k}" is managed by OpenVPS and cannot be set.`);
    const v = input[k];
    if (typeof v !== 'string' || v.length > LIMITS.envValueLength || v.includes('\0')) {
      throw new SpecError('env', `Value of "${k}" must be text of at most ${LIMITS.envValueLength} characters.`);
    }
    out[k] = v;
  }
  return out;
}

function parseDeployJob(p: Record<string, unknown>, allowLocalRepos: boolean): DeployJobSpec {
  const src = isObj(p.source) ? p.source : {};
  let source: DeployJobSpec['source'];
  if (src.type === 'git') {
    source = { type: 'git', build: parseBuildSettings(src.build, allowLocalRepos), key: parseDeployKey(src.key) };
  } else if (src.type === 'release') {
    source = { type: 'release', release: parseRelease(src.release), health: parseHealth(src.health) };
  } else {
    throw new SpecError('source', 'Unknown deployment source.');
  }
  return {
    spec: parseAppSpec(p.spec),
    env: parseEnv(p.env),
    previousSpec: p.previousSpec ? parseAppSpec(p.previousSpec) : null,
    source,
  };
}

function parseSiteDeployJob(p: Record<string, unknown>, allowLocalRepos: boolean): SiteDeployJobSpec {
  const src = isObj(p.source) ? p.source : {};
  let source: SiteDeployJobSpec['source'];
  if (src.type === 'git') source = { type: 'git', build: parseSiteBuildSettings(src.build, allowLocalRepos), key: parseDeployKey(src.key) };
  else if (src.type === 'release') source = { type: 'release', release: parseRelease(src.release), output: parseOutput(src.output) };
  else throw new SpecError('source', 'Unknown deployment source.');
  return { site: parseSiteSpec(p.site), env: parseEnv(p.env), source };
}

/** Request validation done by the agent on every message. */
export function parseRequest(input: unknown, opts: { allowLocalRepos?: boolean } = {}): AgentRequest {
  if (!isObj(input)) throw new SpecError('request', 'Malformed request.');
  const action = input.action;
  if (typeof action !== 'string' || !(AGENT_ACTIONS as readonly string[]).includes(action)) {
    throw new SpecError('action', 'Unknown action.');
  }
  const p = isObj(input.params) ? input.params : {};
  const owner = (): Owner => {
    if (p.owner !== 'root' && p.owner !== 'apps') throw new SpecError('owner', 'owner must be "root" or "apps".');
    return p.owner;
  };
  const pname = (): string => {
    if (typeof p.name !== 'string' || !PROCESS_NAME.test(p.name)) throw new SpecError('name', 'Invalid process name.');
    return p.name;
  };
  switch (action as AgentAction) {
    case 'agent.info':
      return { action: 'agent.info' };
    case 'pm2.list':
      return { action: 'pm2.list', params: { owner: owner() } };
    case 'pm2.control': {
      const op = p.op;
      if (typeof op !== 'string' || !(CONTROL_OPS as readonly string[]).includes(op)) throw new SpecError('op', 'Invalid operation.');
      return { action: 'pm2.control', params: { owner: owner(), name: pname(), op: op as ControlOp } };
    }
    case 'pm2.logs': {
      const stream = p.stream === 'err' ? 'err' : p.stream === 'out' ? 'out' : null;
      if (!stream) throw new SpecError('stream', 'stream must be "out" or "err".');
      const lines = typeof p.lines === 'number' && Number.isInteger(p.lines) ? Math.min(Math.max(p.lines, 1), 2000) : 200;
      return { action: 'pm2.logs', params: { owner: owner(), name: pname(), stream, lines } };
    }
    case 'app.apply':
      return {
        action: 'app.apply',
        params: { spec: parseAppSpec(p.spec), env: parseEnv(p.env), start: p.start !== false },
      };
    case 'app.remove': {
      const name = p.name;
      if (typeof name !== 'string' || !APP_NAME.test(name)) throw new SpecError('name', 'Invalid app name.');
      return { action: 'app.remove', params: { name } };
    }
    case 'terminal.open': {
      const size = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 2 && v <= 1000 ? v : fallback);
      return { action: 'terminal.open', params: { cols: size(p.cols, 80), rows: size(p.rows, 24) } };
    }
    case 'deploy.run':
      return { action: 'deploy.run', params: parseDeployJob(p, opts.allowLocalRepos ?? false) };
    case 'deploy.site':
      return { action: 'deploy.site', params: parseSiteDeployJob(p, opts.allowLocalRepos ?? false) };
    case 'deploy.job': {
      if (typeof p.id !== 'string' || !JOB_ID.test(p.id)) throw new SpecError('id', 'Invalid task id.');
      return { action: 'deploy.job', params: { id: p.id } };
    }
    case 'deploy.releases':
      return { action: 'deploy.releases', params: { name: parseTarget(p.name) } };
    case 'nginx.status':
      return { action: 'nginx.status' };
    case 'cert.list':
      return { action: 'cert.list' };
    case 'site.apply':
      return { action: 'site.apply', params: { spec: parseSiteSpec(p.spec) } };
    case 'site.config':
      return { action: 'site.config', params: { spec: parseSiteSpec(p.spec) } };
    case 'site.remove': {
      if (typeof p.name !== 'string' || !SITE_NAME.test(p.name)) throw new SpecError('name', 'Invalid site name.');
      return { action: 'site.remove', params: { name: p.name, deleteCertificate: p.deleteCertificate === true } };
    }
    case 'site.check': {
      if (typeof p.name !== 'string' || !SITE_NAME.test(p.name)) throw new SpecError('name', 'Invalid site name.');
      const domains = Array.isArray(p.domains) ? p.domains : [];
      if (domains.length === 0 || domains.length > 10 || !domains.every((d) => typeof d === 'string' && DOMAIN.test(d))) {
        throw new SpecError('domains', 'Invalid domain list.');
      }
      return { action: 'site.check', params: { name: p.name, domains: domains as string[] } };
    }
    case 'cert.issue':
      return { action: 'cert.issue', params: { spec: parseSiteSpec(p.spec), email: parseEmail(p.email) } };
    case 'site.states': {
      const specs = Array.isArray(p.specs) ? p.specs : [];
      if (specs.length > 200) throw new SpecError('specs', 'Too many sites.');
      return { action: 'site.states', params: { specs: specs.map((s) => parseSiteSpec(s)) } };
    }
    case 'files.list':
    case 'files.mkdir':
    case 'files.move':
    case 'files.delete':
    case 'files.upload':
    case 'files.download':
      try {
        return parseFileRequest(action as FileAction, p);
      } catch (e) {
        if (e instanceof FileSpecError) throw new SpecError(e.field, e.message);
        throw e;
      }
    case 'backup.status':
      return { action: 'backup.status' };
    case 'backup.run':
      return { action: 'backup.run', params: { job: parseJobSpec(p.job) } };
    case 'backup.job': {
      if (typeof p.id !== 'string' || !/^[0-9a-f]{16}$/.test(p.id)) throw new SpecError('id', 'Invalid task id.');
      return { action: 'backup.job', params: { id: p.id } };
    }
    case 'backup.list': {
      if (p.plan !== null && p.plan !== undefined && (typeof p.plan !== 'string' || !PLAN_NAME.test(p.plan))) throw new SpecError('plan', 'Invalid plan name.');
      return { action: 'backup.list', params: { plan: (p.plan as string | null | undefined) ?? null, s3: p.s3 ? parseS3Access('s3', p.s3) : null } };
    }
    case 'backup.inspect':
      return { action: 'backup.inspect', params: { ref: parseArtifactRef(p.ref), s3: p.s3 ? parseS3Access('s3', p.s3) : null } };
    case 'backup.restore':
      return { action: 'backup.restore', params: { restore: parseRestoreSpec(p.restore) } };
    case 'backup.verify':
      return { action: 'backup.verify', params: { ref: parseArtifactRef(p.ref), s3: p.s3 ? parseS3Access('s3', p.s3) : null, deep: p.deep === true } };
    case 'backup.delete':
      return { action: 'backup.delete', params: { ref: parseArtifactRef(p.ref), s3: p.s3 ? parseS3Access('s3', p.s3) : null } };
    case 'backup.s3test':
      return { action: 'backup.s3test', params: { s3: parseS3Access('s3', p.s3) } };
  }
}
