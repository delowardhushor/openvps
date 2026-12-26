/**
 * Git deployments: the shared model and its validation. The panel validates for
 * good error messages; the agent validates again because it is the privilege boundary.
 */
import { APP_NAME, SpecError } from './spec.ts';

export interface GitSource {
  repo: string;
  branch: string;
}

export interface HealthCheck {
  /** Port to request on 127.0.0.1 after the app starts; null = only check that PM2 keeps it running. */
  port: number | null;
  path: string;
}

/** How one application is built from Git. */
export interface BuildSettings extends GitSource {
  /** Run "npm ci" (or "npm install" without a lockfile). */
  install: boolean;
  /** package.json scripts run after installing, in order. */
  scripts: string[];
  health: HealthCheck;
}

export const RELEASE_ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
export const JOB_ID = /^[0-9a-f]{16}$/;
const NPM_SCRIPT = /^[A-Za-z0-9_][A-Za-z0-9:_.-]{0,63}$/;
const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?';
const REPO_PATH = '[A-Za-z0-9_~][A-Za-z0-9._~/-]{0,200}';
const REPO_FORMS = [
  new RegExp(`^https://${HOST}(?::\\d{1,5})?/${REPO_PATH}$`),
  new RegExp(`^ssh://[a-z_][a-z0-9._-]{0,31}@${HOST}(?::\\d{1,5})?/${REPO_PATH}$`),
  new RegExp(`^[a-z_][a-z0-9._-]{0,31}@${HOST}:${REPO_PATH}$`),
];

export const usesSsh = (repo: string): boolean => !repo.startsWith('https://') && !repo.startsWith('/');

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** `allowLocal` permits an absolute path as repository; used by tests only. */
export function parseRepo(v: unknown, allowLocal = false): string {
  if (typeof v !== 'string' || !v) throw new SpecError('repo', 'Repository address is required.');
  const repo = v.trim();
  if (allowLocal && /^\/[A-Za-z0-9._/-]+$/.test(repo)) return repo;
  if (repo.length > 300 || repo.includes('..') || !REPO_FORMS.some((r) => r.test(repo))) {
    throw new SpecError('repo', 'Use an SSH address (git@github.com:you/app.git) or a public HTTPS address (https://github.com/you/app.git), without a password or token in it.');
  }
  return repo;
}

export function parseBranch(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/.test(v) || v.includes('..') || v.endsWith('/') || v.endsWith('.lock')) {
    throw new SpecError('branch', 'Invalid branch name.');
  }
  return v;
}

export function parseHealth(input: unknown): HealthCheck {
  const health = isObj(input) ? input : {};
  const port = health.port ?? null;
  if (port !== null && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new SpecError('healthPort', 'Port must be between 1 and 65535.');
  }
  const path = health.path ?? '/';
  if (typeof path !== 'string' || !/^\/[A-Za-z0-9._~/?=&%-]{0,200}$/.test(path)) {
    throw new SpecError('healthPath', 'Health check path must start with "/".');
  }
  return { port: port as number | null, path };
}

export function parseBuildSettings(input: unknown, allowLocal = false): BuildSettings {
  if (!isObj(input)) throw new SpecError('git', 'Expected an object.');
  const scripts = input.scripts ?? [];
  if (!Array.isArray(scripts) || scripts.length > 5 || !scripts.every((s) => typeof s === 'string' && NPM_SCRIPT.test(s))) {
    throw new SpecError('scripts', 'Build steps must be up to 5 package.json script names, such as "build".');
  }
  return {
    repo: parseRepo(input.repo, allowLocal),
    branch: parseBranch(input.branch),
    install: input.install !== false,
    scripts: scripts as string[],
    health: parseHealth(input.health),
  };
}

export function parseDeployKey(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string' || v.length > 4096 || !/^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END OPENSSH PRIVATE KEY-----\n$/.test(v)) {
    throw new SpecError('key', 'Invalid deploy key.');
  }
  return v;
}

export function parseAppName(v: unknown): string {
  if (typeof v !== 'string' || !APP_NAME.test(v)) throw new SpecError('name', 'Invalid app name.');
  return v;
}

export function parseRelease(v: unknown): string {
  if (typeof v !== 'string' || !RELEASE_ID.test(v)) throw new SpecError('release', 'Invalid release.');
  return v;
}

export interface ReleaseInfo {
  id: string;
  commit: string;
  subject: string;
  createdAt: number;
  current: boolean;
}

export type DeployStatus = 'running' | 'succeeded' | 'failed' | 'rolled_back';

export interface DeployJobView {
  id: string;
  app: string;
  status: DeployStatus;
  step: string;
  message: string | null;
  release: string | null;
  commit: string | null;
  subject: string | null;
  log: string;
  startedAt: number;
  finishedAt: number | null;
}
