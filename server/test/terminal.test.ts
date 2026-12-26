/** Web terminal through the panel API: real agent, real pseudo-terminal and shell. */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Client, GOOD_PASSWORD, startTestServer, type TestServer } from './helpers.ts';
import { startAgentFixture, type AgentFixture } from './agent-fixture.ts';

const noPython = !['/usr/bin/python3', '/usr/local/bin/python3'].some((p) => existsSync(p)) && 'python3 not installed';

describe('web terminal', { skip: noPython }, () => {
  let fx: AgentFixture;
  let srv: TestServer;
  let c: Client;

  before(async () => {
    fx = await startAgentFixture();
    srv = await startTestServer({ agent: { socket: fx.socket } });
    c = new Client(srv.url);
    assert.equal((await c.post('/api/setup', { setupToken: srv.setupToken, username: 'admin', password: GOOD_PASSWORD })).status, 200);
  });
  after(async () => {
    srv.app.terminals.closeAll();
    await srv.close();
    await fx.close();
  });

  const open = async () => (await c.post('/api/terminal', { password: GOOD_PASSWORD, cols: 80, rows: 24 })).json.id as string;

  /** Read the event stream until the output matches. */
  async function reader(id: string) {
    const res = await fetch(`${srv.url}/api/terminal/${id}/stream`, { headers: { cookie: c.cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const body = res.body!.getReader();
    let pending = '';
    let output = '';
    let exit: string | null = null;
    const pump = async () => {
      const { value, done } = await body.read();
      if (done) return false;
      pending += Buffer.from(value).toString('utf8');
      const events = pending.split('\n\n');
      pending = events.pop()!;
      for (const e of events) {
        if (e.startsWith('event: exit')) exit = e.split('data: ')[1]!;
        else if (e.startsWith('data: ')) output += Buffer.from(e.slice(6), 'base64').toString('utf8');
      }
      return true;
    };
    return {
      async until(pattern: RegExp) {
        const timer = setTimeout(() => void body.cancel(), 10_000);
        while (!pattern.test(output)) if (!(await pump())) break;
        clearTimeout(timer);
        assert.match(output, pattern);
      },
      async ended() {
        const timer = setTimeout(() => void body.cancel(), 10_000);
        while (await pump());
        clearTimeout(timer);
        return exit;
      },
    };
  }

  test('needs a session and the password', async () => {
    assert.equal((await new Client(srv.url).post('/api/terminal', { password: GOOD_PASSWORD, cols: 80, rows: 24 })).status, 401);
    const bad = await c.post('/api/terminal', { password: 'not the password', cols: 80, rows: 24 });
    assert.equal(bad.json.error.field, 'password');
    assert.equal((await c.post('/api/terminal', { password: GOOD_PASSWORD, cols: 0, rows: 24 })).status, 400);
  });

  test('runs a shell, resizes it, and ends when the shell exits', async () => {
    const id = await open();
    const out = await reader(id);
    const type = (data: string) => c.post(`/api/terminal/${id}/input`, { data });
    assert.equal((await type('echo sum=$((40+2)); tty\n')).status, 200);
    await out.until(/sum=42/);
    assert.equal((await c.post(`/api/terminal/${id}/resize`, { cols: 101, rows: 33 })).status, 200);
    await type('stty size\n');
    await out.until(/33 101/);
    await type('exit\n');
    assert.equal(await out.ended(), 'ended');
    assert.equal((await type('x')).status, 404);
    const audit = await c.get('/api/audit?action=terminal.');
    assert.ok(audit.json.entries.some((e: any) => e.action === 'terminal.close'));
    assert.ok(!audit.text.includes('sum='), 'what is typed is not logged');
  });

  test('belongs to the sign-in that opened it, and limits how many are open', async () => {
    const id = await open();
    const other = new Client(srv.url);
    assert.equal((await other.post('/api/auth/login', { username: 'admin', password: GOOD_PASSWORD })).status, 200);
    assert.equal((await other.post(`/api/terminal/${id}/input`, { data: 'x' })).status, 404);
    assert.equal((await other.get(`/api/terminal/${id}/stream`)).status, 404);
    await open();
    await open();
    const full = await c.post('/api/terminal', { password: GOOD_PASSWORD, cols: 80, rows: 24 });
    assert.equal(full.status, 409, full.text);
    assert.equal((await c.req('DELETE', `/api/terminal/${id}`)).status, 200);
    assert.equal((await c.req('DELETE', `/api/terminal/${id}`)).status, 404);
  });

  test('only the terminal page may add styles', async () => {
    assert.match((await c.get('/terminal')).headers.get('content-security-policy')!, /style-src 'self' 'unsafe-inline'/);
    assert.match((await c.get('/')).headers.get('content-security-policy')!, /style-src 'self';/);
  });
});
