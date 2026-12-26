/**
 * Deployment helper. The agent starts it as the apps user (never as root), so cloning,
 * installing, building and every change inside the deployment folder happen with that
 * user's permissions and nothing more.
 *
 * Input: one JSON object on stdin. Progress goes to stdout/stderr as plain text (the
 * deployment log). The result is one JSON object on file descriptor 3.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { RELEASE_ID, type ReleaseInfo } from './deploy-spec.ts';

export type WorkerRequest =
  | {
      command: 'prepare';
      dir: string;
      repo: string;
      branch: string;
      key: string | null;
      node: string;
      npmCli: string;
      install: boolean;
      scripts: string[];
      env: Record<string, string>;
      allowLocal: boolean;
      /** Static sites: the folder that must hold index.html after the build. */
      output?: string;
    }
  | { command: 'activate'; dir: string; release: string; output?: string }
  | { command: 'discard'; dir: string; release: string; restore: string | null }
  | { command: 'commit'; dir: string; release: string; commit: string; subject: string; keep: number }
  | { command: 'list'; dir: string }
  | { command: 'remove'; dir: string };

const MARKER = '.openvps-release.json';

class Failure extends Error {}

const releasesDir = (dir: string) => join(dir, 'releases');

function releasePath(dir: string, release: string): string {
  if (!RELEASE_ID.test(release)) throw new Failure('Invalid release.');
  return join(releasesDir(dir), release);
}

function newReleaseId(): string {
  const t = new Date().toISOString().replace(/[-:]/g, '');
  return `${t.slice(0, 8)}-${t.slice(9, 15)}-${randomBytes(2).toString('hex')}`;
}

function currentRelease(dir: string): string | null {
  try {
    const id = basename(readlinkSync(join(dir, 'current')));
    return RELEASE_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** A site is only switched to a release that really contains a page. */
function requireIndex(release: string, output: string): void {
  const where = output || 'the repository';
  let index: string;
  try {
    index = realpathSync(join(release, output, 'index.html'));
  } catch {
    throw new Failure(`There is no index.html in ${where} after the build. Check the output folder setting.`);
  }
  if (!index.startsWith(realpathSync(release) + sep)) throw new Failure(`index.html in ${where} points outside the repository.`);
}

/** Point `current` at a release in one step, so it is never missing. */
function pointAt(dir: string, release: string): void {
  const tmp = join(dir, `.current-${randomBytes(4).toString('hex')}`);
  symlinkSync(join('releases', release), tmp);
  renameSync(tmp, join(dir, 'current'));
}

function run(file: string, args: string[], cwd: string, env: Record<string, string>, capture = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      if (capture) out += d.toString('utf8');
      else process.stdout.write(d);
    });
    child.stderr.on('data', (d: Buffer) => process.stdout.write(d));
    child.on('error', (e: NodeJS.ErrnoException) => reject(new Failure(e.code === 'ENOENT' ? `${basename(file)} is not installed on the server. Run: sudo openvps provision` : e.message)));
    child.on('close', (code, signal) => {
      if (code === 0) resolve(out);
      else reject(new Failure(`"${basename(file)} ${args.filter((a) => !a.startsWith('-')).slice(0, 2).join(' ')}" failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

const step = (name: string) => process.stdout.write(`\n==> ${name}\n`);

async function prepare(req: Extract<WorkerRequest, { command: 'prepare' }>): Promise<unknown> {
  const home = process.env.HOME ?? '/tmp';
  const base = { HOME: home, LANG: 'C.UTF-8', PATH: `${dirname(req.node)}:/usr/local/bin:/usr/bin:/bin` };
  mkdirSync(releasesDir(req.dir), { recursive: true, mode: 0o755 });
  // Nginx has to be able to pass through these to serve static sites.
  for (const d of [dirname(req.dir), req.dir, releasesDir(req.dir)]) {
    try {
      chmodSync(d, 0o755);
    } catch {
      /* not ours (the shared parent of a custom deploy.dir) */
    }
  }
  const release = newReleaseId();
  const target = releasePath(req.dir, release);
  const keyFile = join(req.dir, `.key-${release}`);
  let done = false;
  try {
    step(`Fetching ${req.repo} (${req.branch})`);
    const gitEnv: Record<string, string> = {
      ...base,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: req.allowLocal ? 'https:ssh:file' : 'https:ssh',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const ssh = ['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${join(req.dir, 'known_hosts')}`];
    if (req.key) {
      writeFileSync(keyFile, req.key, { mode: 0o600, flag: 'wx' });
      ssh.push('-i', keyFile, '-o', 'IdentitiesOnly=yes');
    }
    gitEnv.GIT_SSH_COMMAND = ssh.join(' ');
    try {
      await run('git', ['clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', req.branch, '--', req.repo, target], req.dir, gitEnv);
    } finally {
      // The key is gone before any code from the repository runs.
      rmSync(keyFile, { force: true });
    }
    const [commit = '', subject = ''] = (await run('git', ['log', '-1', '--format=%H%n%s'], target, gitEnv, true)).split('\n');
    process.stdout.write(`Commit ${commit.slice(0, 7)} ${subject}\n`);
    rmSync(join(target, '.git'), { recursive: true, force: true });

    const npm = (args: string[], env: Record<string, string>) => run(req.node, [req.npmCli, ...args], target, env);
    const hasPackage = existsSync(join(target, 'package.json'));
    if ((req.install || req.scripts.length) && !hasPackage) throw new Failure('The repository has no package.json. Turn off "install" and remove the build steps, or choose the right repository.');
    if (req.install) {
      const locked = existsSync(join(target, 'package-lock.json')) || existsSync(join(target, 'npm-shrinkwrap.json'));
      step(locked ? 'Installing dependencies (npm ci)' : 'Installing dependencies (npm install; commit a package-lock.json for repeatable builds)');
      // Development dependencies are needed to build, whatever NODE_ENV the app uses.
      await npm([locked ? 'ci' : 'install', '--include=dev', '--no-audit', '--no-fund'], { ...req.env, ...base });
    }
    for (const script of req.scripts) {
      step(`npm run ${script}`);
      await npm(['run', script], { NODE_ENV: 'production', ...req.env, ...base });
    }
    if (req.output !== undefined) requireIndex(target, req.output);
    done = true;
    return { release, commit, subject: subject.slice(0, 200) };
  } finally {
    if (!done) rmSync(target, { recursive: true, force: true });
  }
}

/** Releases that once ran successfully, newest first. */
function list(dir: string): ReleaseInfo[] {
  let names: string[];
  try {
    names = readdirSync(releasesDir(dir));
  } catch {
    return [];
  }
  const current = currentRelease(dir);
  const out: ReleaseInfo[] = [];
  for (const id of names.filter((n) => RELEASE_ID.test(n)).sort().reverse()) {
    try {
      const m = JSON.parse(readFileSync(join(releasesDir(dir), id, MARKER), 'utf8')) as Partial<ReleaseInfo>;
      out.push({ id, commit: String(m.commit ?? ''), subject: String(m.subject ?? ''), createdAt: Number(m.createdAt ?? 0), current: id === current });
    } catch {
      /* never finished */
    }
  }
  return out;
}

async function handle(req: WorkerRequest): Promise<unknown> {
  switch (req.command) {
    case 'prepare':
      return prepare(req);
    case 'activate': {
      if (!existsSync(releasePath(req.dir, req.release))) throw new Failure('That release no longer exists.');
      if (req.output !== undefined) requireIndex(releasePath(req.dir, req.release), req.output);
      const previous = currentRelease(req.dir);
      pointAt(req.dir, req.release);
      return { previous };
    }
    case 'discard': {
      // Undo an activation and delete the release that did not work.
      if (req.restore) pointAt(req.dir, req.restore);
      else rmSync(join(req.dir, 'current'), { force: true });
      if (req.release !== req.restore && !list(req.dir).some((r) => r.id === req.release)) {
        rmSync(releasePath(req.dir, req.release), { recursive: true, force: true });
      }
      return {};
    }
    case 'commit': {
      const marker = join(releasePath(req.dir, req.release), MARKER);
      if (!existsSync(marker)) writeFileSync(marker, JSON.stringify({ commit: req.commit, subject: req.subject, createdAt: Date.now() }));
      const keep = new Set([req.release, ...list(req.dir).slice(0, req.keep).map((r) => r.id)]);
      for (const id of readdirSync(releasesDir(req.dir))) {
        if (RELEASE_ID.test(id) && !keep.has(id)) rmSync(join(releasesDir(req.dir), id), { recursive: true, force: true });
      }
      return {};
    }
    case 'list':
      return { releases: list(req.dir) };
    case 'remove':
      rmSync(req.dir, { recursive: true, force: true });
      return {};
  }
}

async function main(): Promise<void> {
  // The agent's umask is private; code and build output should be readable (Nginx may serve it).
  process.umask(0o022);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let out: { ok: boolean; result?: unknown; message?: string };
  try {
    out = { ok: true, result: await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')) as WorkerRequest) };
  } catch (e) {
    out = { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  writeSync(3, JSON.stringify(out));
}

await main();
