import { AllowlistError, matches, normaliseEntries } from '../auth/ip-allowlist.ts';
import { verifyPassword } from '../auth/password.ts';
import { HttpError, obj, reqString, type Router } from '../http/core.ts';
import type { AppContext } from '../context.ts';

export function registerSecurityRoutes(r: Router, app: AppContext): void {
  r.get('/api/security/ip-allowlist', (ctx) => ({ entries: app.ipAllowlist.entries(), yourIp: ctx.ip }));

  r.put('/api/security/ip-allowlist', async (ctx) => {
    const b = obj(ctx.body);
    const password = reqString(b, 'password', 256);
    if (!Array.isArray(b.entries)) throw new HttpError(400, 'invalid_field', '"entries" must be a list.', { field: 'entries' });
    let entries: string[];
    try {
      entries = normaliseEntries(b.entries);
    } catch (e) {
      if (e instanceof AllowlistError) throw new HttpError(400, 'invalid_field', e.message, { field: 'entries' });
      throw e;
    }
    // A stolen session must not be enough to open the panel up to another address.
    const actor = ctx.user!.username;
    if (!(await verifyPassword(password, ctx.user!.password_hash))) {
      app.audit.record({ actor, ip: ctx.ip, action: 'security.ip_allowlist_update', outcome: 'failure', details: { reason: 'bad_password' } });
      throw new HttpError(400, 'invalid_field', 'Password is incorrect.', { field: 'password' });
    }
    if (entries.length > 0 && !matches(entries, ctx.ip)) {
      throw new HttpError(400, 'would_lock_out', `Your own address (${ctx.ip}) is not in the list, so saving it would lock you out.`, { field: 'entries' });
    }
    app.ipAllowlist.set(entries);
    app.audit.record({ actor, ip: ctx.ip, action: 'security.ip_allowlist_update', outcome: 'success', details: { entries } });
    return { entries, yourIp: ctx.ip };
  });
}
