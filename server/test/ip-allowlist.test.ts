import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { matches, normaliseEntries, normaliseEntry } from '../src/auth/ip-allowlist.ts';
import { Client, GOOD_PASSWORD, startTestServer, type TestServer } from './helpers.ts';

describe('address matching', () => {
  test('normalises and rejects', () => {
    assert.equal(normaliseEntry(' 203.0.113.7 '), '203.0.113.7');
    assert.equal(normaliseEntry('203.0.113.7/32'), '203.0.113.7');
    assert.equal(normaliseEntry('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(normaliseEntry('2001:DB8::/48'), '2001:db8::/48');
    assert.deepEqual(normaliseEntries(['10.0.0.1', '', '10.0.0.1']), ['10.0.0.1']);
    for (const bad of ['example.com', '10.0.0.256', '10.0.0.0/0', '10.0.0.0/33', '10.0.0.0/', 'fe80::1%eth0']) {
      assert.throws(() => normaliseEntry(bad), bad);
    }
    assert.throws(() => normaliseEntries([5]));
  });

  test('addresses and ranges', () => {
    assert.ok(matches(['198.51.100.0/24'], '198.51.100.200'));
    assert.ok(!matches(['198.51.100.0/24'], '198.51.101.1'));
    assert.ok(matches(['2001:db8::/48'], '2001:db8:0:1::5'));
    assert.ok(matches(['203.0.113.7'], '::ffff:203.0.113.7'));
    assert.ok(!matches(['203.0.113.7'], 'unknown'));
  });
});

describe('IP restriction', () => {
  let srv: TestServer;
  let c: Client;
  const from = (ip: string) => ({ 'x-real-ip': ip });
  const ME = '203.0.113.7';
  const save = (entries: string[], password = GOOD_PASSWORD) => c.req('PUT', '/api/security/ip-allowlist', { entries, password }, from(ME));

  before(async () => {
    srv = await startTestServer();
    c = new Client(srv.url);
    const r = await c.post('/api/setup', { setupToken: srv.setupToken, username: 'admin', password: GOOD_PASSWORD });
    assert.equal(r.status, 200);
  });
  after(() => srv.close());

  test('is off by default and needs the password and the own address', async () => {
    const r = await c.req('GET', '/api/security/ip-allowlist', undefined, from(ME));
    assert.deepEqual(r.json, { entries: [], yourIp: ME });
    assert.equal((await save([ME], 'wrong password here')).json.error.field, 'password');
    assert.equal((await save(['198.51.100.1'])).json.error.code, 'would_lock_out');
    assert.equal((await save(['not-an-ip'])).status, 400);
    assert.deepEqual(srv.app.ipAllowlist.entries(), []);
  });

  test('blocks other addresses everywhere, even with a valid session', async () => {
    assert.equal((await save([ME])).status, 200);
    assert.equal((await c.req('GET', '/api/auth/me', undefined, from(ME))).status, 200);

    const api = await c.req('GET', '/api/auth/me', undefined, from('198.51.100.9'));
    assert.equal(api.status, 403);
    assert.equal(api.json.error.code, 'ip_not_allowed');
    const login = await c.post('/api/auth/login', { username: 'admin', password: GOOD_PASSWORD }, from('198.51.100.9'));
    assert.equal(login.status, 403);
    assert.deepEqual(login.setCookie, []);
    const page = await c.req('GET', '/', undefined, from('198.51.100.9'));
    assert.equal(page.status, 403);
    assert.ok(page.text.includes('198.51.100.9'));

    const audit = await c.req('GET', '/api/audit?action=security.ip_blocked', undefined, from(ME));
    assert.equal(audit.json.entries.length, 1, 'repeats from one address are logged once');
  });

  test('the health route stays reachable from the server itself only', async () => {
    assert.equal((await c.get('/api/health')).status, 200);
    assert.equal((await c.req('GET', '/api/health', undefined, from('198.51.100.9'))).status, 403);
    assert.equal((await c.get('/api/auth/me')).status, 403, 'other routes are not exempt');
  });

  test('a change from the CLI (another process) applies at once, and an empty list turns it off', async () => {
    srv.app.ipAllowlist.set([ME, '127.0.0.1']);
    assert.equal((await c.get('/api/auth/me')).status, 200);
    assert.equal((await save([])).status, 200);
    assert.equal((await c.req('GET', '/api/auth/me', undefined, from('198.51.100.9'))).status, 200);
  });
});
