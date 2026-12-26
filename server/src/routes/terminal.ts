import { agentError } from './apps.ts';
import { verifyPassword } from '../auth/password.ts';
import { HttpError, obj, reqString, type Router } from '../http/core.ts';
import type { AppContext } from '../context.ts';

const ID = /^[0-9a-f]{32}$/;

function size(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 2 || v > 1000) throw new HttpError(400, 'invalid_field', `Invalid ${name}.`, { field: name });
  return v;
}

export function registerTerminalRoutes(r: Router, app: AppContext): void {
  const gone = () => new HttpError(404, 'not_found', 'That terminal has ended.');
  const id = (v: string | undefined) => {
    if (!v || !ID.test(v)) throw gone();
    return v;
  };

  // Opening a shell asks for the password again: an unattended or stolen session is not enough.
  r.post('/api/terminal', async (ctx) => {
    if (!app.config.terminal.enabled) throw new HttpError(403, 'forbidden', 'The web terminal is turned off in the configuration (terminal.enabled).');
    const b = obj(ctx.body);
    const password = reqString(b, 'password', 256);
    const cols = size(b.cols, 'cols');
    const rows = size(b.rows, 'rows');
    const user = ctx.user!;
    const limit = app.loginLimiter.hit(ctx.ip);
    if (!limit.allowed) throw new HttpError(429, 'rate_limited', 'Too many attempts. Try again later.', { retryAfterSeconds: Math.ceil(limit.retryAfterMs / 1000) });
    if (!(await verifyPassword(password, user.password_hash))) {
      app.audit.record({ actor: user.username, ip: ctx.ip, action: 'terminal.open', outcome: 'failure', details: { reason: 'bad_password' } });
      throw new HttpError(400, 'invalid_field', 'Password is incorrect.', { field: 'password' });
    }
    try {
      return { id: await app.terminals.open({ sessionId: ctx.session!.id, token: ctx.sessionToken!, user: user.username, ip: ctx.ip }, cols, rows) };
    } catch (e) {
      agentError(e);
    }
  });

  r.get('/api/terminal/:id/stream', (ctx) => {
    // Reading a shell's output from another site is already impossible (no CORS); refuse it outright.
    const site = ctx.req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') throw new HttpError(403, 'csrf', 'Cross-site request blocked.');
    if (!app.terminals.attach(id(ctx.params.id), ctx.session!.id, ctx.res)) throw gone();
  });

  r.post('/api/terminal/:id/input', (ctx) => {
    const data = reqString(obj(ctx.body), 'data', 16 * 1024);
    if (!app.terminals.input(id(ctx.params.id), ctx.session!.id, Buffer.from(data, 'utf8'))) throw gone();
    return { ok: true };
  });

  r.post('/api/terminal/:id/resize', (ctx) => {
    const b = obj(ctx.body);
    if (!app.terminals.resize(id(ctx.params.id), ctx.session!.id, size(b.cols, 'cols'), size(b.rows, 'rows'))) throw gone();
    return { ok: true };
  });

  r.delete('/api/terminal/:id', (ctx) => {
    if (!app.terminals.closeOwn(id(ctx.params.id), ctx.session!.id)) throw gone();
    return { ok: true };
  });
}
