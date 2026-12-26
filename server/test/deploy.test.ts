/**
 * Git deployments end to end with real git and npm, a local repository, the real agent
 * (unprivileged) and the fake PM2.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, GOOD_PASSWORD, startTestServer, type TestServer } from './helpers.ts';
import { helloSpec, startAgentFixture, type AgentFixture } from './agent-fixture.ts';
import { generateDeployKey } from '../src/ssh-key.ts';
import { parseBranch, parseRepo } from '../src/agent/deploy-spec.ts';

describe('deployment input', () => {
  test('repository addresses and branches', () => {
    for (const ok of ['git@github.com:me/app.git', 'https://github.com/me/app', 'ssh://git@host.example:2222/me/app.git']) {
      assert.equal(parseRepo(ok), ok);
    }
    for (const bad of ['-oProxyCommand=x', 'ext::sh -c x', 'file:///etc', '/srv/repo', 'https://user:token@github.com/me/app', 'git@-host:x', 'git@github.com:-x', 'https://github.com/a b', 'ssh://-oProxyCommand=x/a']) {
      assert.throws(() => parseRepo(bad), bad);
    }
    assert.equal(parseBranch('release/1.x'), 'release/1.x');
    for (const bad of ['-b', 'a..b', 'a b', 'x.lock', '']) assert.throws(() => parseBranch(bad), bad);
  });

  test('deploy keys are readable by OpenSSH', () => {
    const { privateKey, publicKey } = generateDeployKey('openvps-test');
    const file = join(process.env.TMPDIR ?? '/tmp', `openvps-key-${process.pid}-${Date.now()}`);
    writeFileSync(file, privateKey, { mode: 0o600 });
    chmodSync(file, 0o600);
    const derived = execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).trim();
    assert.equal(derived.split(' ').slice(0, 2).join(' '), publicKey.split(' ').slice(0, 2).join(' '));
  });
});

describe('Git deployments', () => {
  let fx: AgentFixture;
  let srv: TestServer;
  let c: Client;
  let repo: string;
  let deployDir: string;

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (files: Record<string, string>, message: string) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
    git('add', '-A');
    git('commit', '-m', message);
  };
  const build = (text: string) => ({
    'build.js': `require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/server.js', ${JSON.stringify(`// ${text}\n`)});console.log('token is', process.env.API_TOKEN)`,
  });

  const spec = () => helloSpec(fx.appsRoot, { name: 'shop', cwd: '/ignored' });
  const settings = () => ({ repo, branch: 'main', install: true, scripts: ['build'], health: { port: null, path: '/' } });
  const state = async () => (await c.get('/api/apps/shop/deploy')).json;

  /** Wait for the newest deployment to end and return it with its log. */
  async function finished(count: number) {
    for (let i = 0; i < 400; i++) {
      const s = await state();
      if (s.deployments.length >= count && s.deployments.every((d: any) => d.status !== 'running')) {
        const d = (await c.get(`/api/apps/shop/deployments/${s.deployments[0].id}`)).json;
        return { ...d.deployment, log: d.log as string, releases: s.releases, total: s.deployments.length };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('deployment did not finish');
  }

  const served = () => readFileSync(join(deployDir, 'shop', 'current', 'dist', 'server.js'), 'utf8');

  before(async () => {
    fx = await startAgentFixture({ deploy: true });
    deployDir = join(fx.appsRoot, '_deploy');
    repo = join(fx.dir, 'repo');
    mkdirSync(repo);
    git('init', '-b', 'main');
    commit(
      {
        'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { build: 'node build.js' } }),
        'package-lock.json': JSON.stringify({ name: 'shop', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'shop', version: '1.0.0' } } }),
        ...build('one'),
      },
      'first version',
    );
    srv = await startTestServer({ agent: { socket: fx.socket }, deploy: { dir: deployDir, allowLocalRepos: true } });
    c = new Client(srv.url);
    assert.equal((await c.post('/api/setup', { setupToken: srv.setupToken, username: 'admin', password: GOOD_PASSWORD })).status, 200);
  });
  after(async () => {
    await srv.close();
    await fx.close();
  });

  test('creates an app from a repository without starting anything', async () => {
    const r = await c.post('/api/apps', { spec: spec(), env: { API_TOKEN: 'super-secret-value' }, git: settings() });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.app.spec.cwd, join(deployDir, 'shop', 'current'));
    const env = await c.req('PUT', '/api/apps/shop/env', { set: { OTHER: 'x' } });
    assert.equal(env.status, 200, env.text);
    const s = await state();
    assert.match(s.config.publicKey, /^ssh-ed25519 /);
    assert.match(s.config.hookPath, /^\/api\/hooks\/[0-9a-f]{32}$/);
  });

  test('builds and starts the first release, hiding env values in the log', async () => {
    const r = await c.post('/api/apps/shop/deploy/run');
    assert.equal(r.status, 200, r.text);
    const d = await finished(1);
    assert.equal(d.status, 'succeeded', d.log);
    assert.equal(d.subject, 'first version');
    assert.ok(d.log.includes('token is [hidden]'), d.log);
    assert.ok(!d.log.includes('super-secret-value'));
    assert.match(served(), /one/);
    assert.equal(d.releases.length, 1);
    assert.ok(!existsSync(join(deployDir, 'shop', 'current', '.git')));
    assert.deepEqual(readdirSync(join(deployDir, 'shop')).filter((f) => f.startsWith('.key')), []);
  });

  async function hook(body: unknown, headers: Record<string, string> = {}, secret?: string) {
    const s = await state();
    const raw = JSON.stringify(body);
    const signature = `sha256=${createHmac('sha256', secret ?? s.config.hookSecret).update(raw).digest('hex')}`;
    const res = await fetch(srv.url + s.config.hookPath, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': signature, ...headers } });
    return { status: res.status, json: (await res.json()) as any };
  }

  test('a signed push deploys, even from an address the panel is closed to', async () => {
    commit(build('two'), 'second version');
    assert.equal((await hook({ ref: 'refs/heads/main' }, {}, 'wrong secret')).status, 401);
    assert.equal((await hook({ ref: 'refs/heads/dev' })).json.deploy, 'ignored');
    assert.equal((await hook({ ref: 'refs/heads/main' }, { 'x-github-event': 'ping' })).json.deploy, 'ignored');

    const path = (await state()).config;
    srv.app.ipAllowlist.set(['127.0.0.1']);
    const raw = JSON.stringify({ ref: 'refs/heads/main' });
    const res = await fetch(srv.url + path.hookPath, { method: 'POST', body: raw, headers: { 'x-real-ip': '192.0.2.1', 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': path.hookSecret } });
    srv.app.ipAllowlist.set([]);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).deploy, 'started');

    const d = await finished(2);
    assert.equal(d.status, 'succeeded', d.log);
    assert.equal(d.trigger, 'webhook');
    assert.match(served(), /two/);
  });

  test('a failing build changes nothing', async () => {
    commit({ 'build.js': 'process.exit(3)' }, 'broken build');
    await c.post('/api/apps/shop/deploy/run');
    const d = await finished(3);
    assert.equal(d.status, 'failed');
    assert.match(d.message, /exit 3/);
    assert.match(served(), /two/);
    assert.equal(d.releases.length, 2);
  });

  test('a release that cannot start is rolled back', async () => {
    commit({ 'build.js': 'console.log("builds nothing")' }, 'no entry file');
    await c.post('/api/apps/shop/deploy/run');
    const d = await finished(4);
    assert.equal(d.status, 'rolled_back', d.log);
    assert.match(served(), /two/);
    assert.equal(d.releases.length, 2);
  });

  test('rolls back to an earlier release on request, and keeps only the newest ones', async () => {
    const older = (await state()).releases.find((r: any) => !r.current);
    const r = await c.post('/api/apps/shop/deploy/rollback', { release: older.id });
    assert.equal(r.status, 200, r.text);
    const d = await finished(5);
    assert.equal(d.status, 'succeeded', d.log);
    assert.match(served(), /one/);
    assert.equal((await c.post('/api/apps/shop/deploy/rollback', { release: '../..' })).status, 400);

    for (const [i, name] of ['three', 'four'].entries()) {
      commit(build(name), name);
      await c.post('/api/apps/shop/deploy/run');
      assert.equal((await finished(6 + i)).status, 'succeeded');
    }
    assert.equal(readdirSync(join(deployDir, 'shop', 'releases')).length, 3);
  });

  test('deleting the app removes its releases', async () => {
    const r = await c.req('DELETE', '/api/apps/shop');
    assert.equal(r.status, 200, r.text);
    assert.ok(!existsSync(join(deployDir, 'shop')));
  });
});

describe('static and single-page sites from Git', () => {
  let fx: AgentFixture;
  let srv: TestServer;
  let c: Client;
  let repo: string;
  let siteDir: string;
  /** Stands in for Nginx: remembers what was written and can be told to refuse. */
  const nginx = { configs: new Map<string, string>(), applies: 0, broken: false };

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const page = (text: string) => {
    writeFileSync(join(repo, 'build.js'), `const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html', ${JSON.stringify(text)} + ' ' + process.env.VITE_API_URL)`);
    git('add', '-A');
    git('commit', '-m', text);
  };
  const settings = (over: Record<string, unknown> = {}) => ({ repo, branch: 'main', install: true, scripts: ['build'], output: 'dist', runtime: process.execPath, ...over });
  const spec = { name: 'blog', domains: ['blog.example.com'], type: 'spa', upstreamPort: null, root: null, https: false, forceHttps: false, hsts: false, maxBodyMb: 25 };
  const served = () => readFileSync(join(siteDir, 'current', 'dist', 'index.html'), 'utf8');

  async function finished(count: number) {
    for (let i = 0; i < 400; i++) {
      const s = (await c.get('/api/sites/blog/deploy')).json;
      if (s.deployments.length >= count && s.deployments.every((d: any) => d.status !== 'running')) {
        const d = (await c.get(`/api/sites/blog/deployments/${s.deployments[0].id}`)).json;
        return { ...d.deployment, log: d.log as string, releases: s.releases };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('deployment did not finish');
  }
  const deploy = async (count: number) => {
    const r = await c.post('/api/sites/blog/deploy/run');
    assert.equal(r.status, 200, r.text);
    return finished(count);
  };

  before(async () => {
    fx = await startAgentFixture({
      deploy: true,
      buildSites: () =>
        ({
          readSiteConfig: (name: string) => nginx.configs.get(name) ?? null,
          apply: async (s: { name: string; root: string }) => {
            nginx.applies++;
            if (nginx.broken) throw new Error('nginx says no');
            nginx.configs.set(s.name, `root ${s.root};`);
            return { state: null, warnings: [], reload: 'ok' };
          },
          remove: async (name: string) => (nginx.configs.delete(name), { reload: 'ok', certificateDeleted: false }),
        }) as never,
    });
    siteDir = join(fx.appsRoot, '_deploy', '_sites', 'blog');
    repo = join(fx.dir, 'site-repo');
    mkdirSync(repo);
    git('init', '-b', 'main');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'blog', version: '1.0.0', scripts: { build: 'node build.js' } }));
    page('one');
    srv = await startTestServer({ agent: { socket: fx.socket }, deploy: { dir: join(fx.appsRoot, '_deploy'), allowLocalRepos: true } });
    c = new Client(srv.url);
    assert.equal((await c.post('/api/setup', { setupToken: srv.setupToken, username: 'admin', password: GOOD_PASSWORD })).status, 200);
  });
  after(async () => {
    await srv.close();
    await fx.close();
  });

  test('a new site waits for its first build before Nginx is touched', async () => {
    const r = await c.post('/api/sites', { spec, git: settings(), env: { VITE_API_URL: 'https://api.example.com' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.site.spec.root, join(siteDir, 'current', 'dist'));
    assert.equal(nginx.applies, 0);
    const s = (await c.get('/api/sites/blog/deploy')).json;
    assert.deepEqual(s.config.envKeys, ['VITE_API_URL']);
    assert.ok(!JSON.stringify(s).includes('api.example.com'), 'values are not returned');
    assert.equal((await c.post('/api/sites/blog/certificate', {})).status, 409);
    assert.equal((await c.req('DELETE', '/api/sites/blog/deploy')).status, 409);
  });

  test('builds, publishes and writes the Nginx site once', async () => {
    let d = await deploy(1);
    assert.equal(d.status, 'succeeded', d.log);
    assert.equal(served(), 'one https://api.example.com');
    assert.equal(nginx.configs.get('blog'), `root ${join(siteDir, 'current', 'dist')};`);
    page('two');
    d = await deploy(2);
    assert.equal(d.status, 'succeeded', d.log);
    assert.equal(served(), 'two https://api.example.com');
    assert.equal(nginx.applies, 1, 'later releases only move the link');
  });

  test('a build without index.html keeps the old site', async () => {
    writeFileSync(join(repo, 'build.js'), 'console.log("forgot to write anything")');
    git('commit', '-am', 'empty');
    const d = await deploy(3);
    assert.equal(d.status, 'failed');
    assert.match(d.message, /no index\.html in dist/);
    assert.match(served(), /two/);
    assert.equal(d.releases.length, 2);
  });

  test('rolls back, takes new build variables, and undoes a switch Nginx rejects', async () => {
    const older = (await c.get('/api/sites/blog/deploy')).json.releases.find((r: any) => !r.current);
    assert.equal((await c.post('/api/sites/blog/deploy/rollback', { release: older.id })).status, 200);
    assert.equal((await finished(4)).status, 'succeeded');
    assert.match(served(), /one/);

    page('three');
    const save = await c.req('PUT', '/api/sites/blog/deploy', { settings: settings(), auto: true, env: { set: { VITE_API_URL: 'https://new.example.com' }, unset: [] } });
    assert.equal(save.status, 200, save.text);
    // Make Nginx need rewriting, and refuse it.
    nginx.configs.delete('blog');
    nginx.broken = true;
    let d = await deploy(5);
    assert.equal(d.status, 'rolled_back', d.log);
    assert.match(served(), /one/);
    nginx.broken = false;
    d = await deploy(6);
    assert.equal(d.status, 'succeeded', d.log);
    assert.equal(served(), 'three https://new.example.com');
  });

  test('refuses other site types, and deleting the site removes its releases', async () => {
    assert.equal((await c.post('/api/sites', { spec: { ...spec, name: 'p', type: 'proxy', upstreamPort: 3000 }, git: settings() })).status, 400);
    assert.equal((await c.post('/api/sites', { spec: { ...spec, name: 'q' }, git: settings({ output: '../etc' }) })).json.error.field, 'output');
    const r = await c.req('DELETE', '/api/sites/blog');
    assert.equal(r.status, 200, r.text);
    assert.ok(!existsSync(siteDir));
    assert.equal((await c.get('/api/sites/blog/deploy')).status, 404);
  });
});
