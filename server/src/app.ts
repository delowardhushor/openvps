import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, Router, parseCookies, readJsonBody, sendJson, type Ctx } from './http/core.ts';
import { createStaticHandler, securityHeaders } from './http/static.ts';
import { registerAuthRoutes, sessionCookieName } from './routes/auth.ts';
import { registerSystemRoutes } from './routes/system.ts';
import { registerAppRoutes } from './routes/apps.ts';
import { registerSiteRoutes } from './routes/sites.ts';
import { registerBackupRoutes } from './routes/backups.ts';
import { registerMongoRoutes } from './routes/mongo.ts';
import { registerFileRoutes } from './routes/files.ts';
import { registerSecurityRoutes } from './routes/security.ts';
import { registerDeployRoutes } from './routes/deploys.ts';
import { registerTerminalRoutes } from './routes/terminal.ts';
import type { AppContext } from './context.ts';

/** Header the SPA sends on every state-changing request. See checkCsrf. */
export const CSRF_HEADER = 'x-openvps-request';

function peer(req: IncomingMessage): string {
  return (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

/**
 * Requests from the local machine are trusted as coming from Nginx (the panel's own
 * domain is served through it), as are all requests when `trustProxy` is set.
 */
function viaProxy(req: IncomingMessage, trustProxy: boolean): boolean {
  const p = peer(req);
  return trustProxy || p === '127.0.0.1' || p === '::1';
}

/**
 * The visitor's address. Behind a proxy we use X-Real-IP or the last X-Forwarded-For
 * entry: those are written by the proxy itself, unlike earlier entries, which the
 * client can forge.
 */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (viaProxy(req, trustProxy)) {
    const real = req.headers['x-real-ip'];
    const realIp = (Array.isArray(real) ? real[0] : real)?.trim();
    if (realIp && /^[0-9a-fA-F:.]{2,45}$/.test(realIp)) return realIp;
    const xff = req.headers['x-forwarded-for'];
    const last = (Array.isArray(xff) ? xff.join(',') : xff)?.split(',').at(-1)?.trim();
    if (last && /^[0-9a-fA-F:.]{2,45}$/.test(last)) return last;
  }
  return peer(req);
}

/** A request made on the server itself, not one relayed by Nginx or another proxy. */
function isDirectLocal(req: IncomingMessage): boolean {
  const p = peer(req);
  return (p === '127.0.0.1' || p === '::1') && !req.headers['x-real-ip'] && !req.headers['x-forwarded-for'];
}

function isSecure(req: IncomingMessage, app: AppContext): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  return viaProxy(req, app.config.trustProxy) && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim() === 'https';
}

/**
 * Cross-site request forgery defence for state-changing requests, layered on
 * top of SameSite=Strict cookies:
 *  1. A custom header is required. Browsers will not send it cross-origin
 *     without a CORS preflight, and OpenVPS never answers preflights.
 *  2. If the browser reports Sec-Fetch-Site, it must be same-origin.
 *  3. If an Origin header is present, its host must match the Host header.
 */
function checkCsrf(ctx: Ctx & { viaProxy: boolean }): void {
  const h = ctx.req.headers;
  if (h[CSRF_HEADER] !== '1') throw new HttpError(403, 'csrf', 'Missing request verification header.');
  const site = h['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'csrf', 'Cross-site request blocked.');
  const origin = h.origin;
  if (origin && origin !== 'null') {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      throw new HttpError(403, 'csrf', 'Invalid Origin header.');
    }
    const allowed = [h.host];
    if (ctx.viaProxy && typeof h['x-forwarded-host'] === 'string') allowed.push(h['x-forwarded-host'].split(',')[0]!.trim());
    if (!allowed.includes(host)) throw new HttpError(403, 'csrf', 'Cross-origin request blocked.');
  } else if (origin === 'null') {
    throw new HttpError(403, 'csrf', 'Cross-origin request blocked.');
  }
}

export function createApp(app: AppContext) {
  const router = new Router();
  registerAuthRoutes(router, app);
  registerSystemRoutes(router, app);
  registerAppRoutes(router, app);
  registerSiteRoutes(router, app);
  registerBackupRoutes(router, app);
  registerMongoRoutes(router, app);
  registerFileRoutes(router, app);
  registerSecurityRoutes(router, app);
  registerDeployRoutes(router, app);
  registerTerminalRoutes(router, app);
  const serveStatic = createStaticHandler(app.config.webRoot);

  // One activity-log entry per blocked address per 10 minutes, so a scanner cannot flood the log.
  const blocked = new Map<string, number>();
  function refuse(req: IncomingMessage, res: ServerResponse, ip: string, pathname: string): void {
    const now = Date.now();
    if (now - (blocked.get(ip) ?? 0) > 600_000) {
      if (blocked.size >= 1000) blocked.clear();
      blocked.set(ip, now);
      app.audit.record({ ip, action: 'security.ip_blocked', outcome: 'failure', details: { path: pathname.slice(0, 100) } });
    }
    const message = `Access from your IP address (${ip}) is not allowed.`;
    res.setHeader('Connection', 'close');
    if (pathname.startsWith('/api/')) sendJson(res, 403, { error: { code: 'ip_not_allowed', message } });
    else {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : message + '\n');
    }
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
    const secure = isSecure(req, app);
    securityHeaders(res, secure);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: { code: 'bad_request', message: 'Invalid URL.' } });
      return;
    }
    const pathname = url.pathname;

    // Checked before anything else is served. The installer and upgrader poll the health
    // route from the server itself, which stays possible.
    const ip = clientIp(req, app.config.trustProxy);
    // Git hosts call the webhook from addresses of their own; it is protected by its signature.
    const webhook = req.method === 'POST' && /^\/api\/hooks\/[0-9a-f]{32}$/.test(pathname);
    if (!webhook && !(pathname === '/api/health' && isDirectLocal(req)) && !app.ipAllowlist.allows(ip)) {
      refuse(req, res, ip, pathname);
      return;
    }

    if (!pathname.startsWith('/api/') && pathname !== '/api') {
      // The terminal's renderer (xterm.js) adds its own style elements. Only that page allows it;
      // scripts stay limited to our own files everywhere.
      if (pathname === '/terminal') {
        res.setHeader('Content-Security-Policy', String(res.getHeader('Content-Security-Policy')).replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"));
      }
      serveStatic(req, res, pathname);
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const ctx: Ctx = {
      req,
      res,
      method,
      url,
      params: {},
      ip,
      secure,
      cookies: parseCookies(req.headers.cookie),
      body: undefined,
    };

    try {
      if (method === 'OPTIONS') throw new HttpError(405, 'method_not_allowed', 'CORS is not supported.');
      const m = router.match(method, pathname);
      if ('status' in m) {
        if (m.status === 405) {
          throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
        }
        throw new HttpError(404, 'not_found', 'Not found.');
      }
      ctx.params = m.params;

      const mutating = !['GET', 'HEAD'].includes(method);
      if (mutating && m.route.opts.csrf) checkCsrf({ ...ctx, viaProxy: viaProxy(req, app.config.trustProxy) });

      // Resolve the session on every API request so even public routes (logout) see it.
      const token = ctx.cookies[sessionCookieName(secure)];
      if (token) {
        const session = app.sessions.validate(token);
        if (session) {
          const user = app.users.byId(session.user_id);
          if (user) {
            ctx.session = session;
            ctx.user = user;
            ctx.sessionToken = token;
          }
        }
      }
      if (m.route.opts.auth && !ctx.user) throw new HttpError(401, 'unauthenticated', 'Sign in required.');

      if (m.route.opts.body) ctx.body = await readJsonBody(req, m.route.opts.bodyLimit);

      const result = await m.route.handler(ctx);
      if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) {
        const headers: Record<string, string> = {};
        const retry = e.extra?.retryAfterSeconds;
        if (typeof retry === 'number') headers['Retry-After'] = String(Math.max(1, retry));
        if (!res.headersSent) sendJson(res, e.status, { error: { code: e.code, message: e.message, ...e.extra } }, headers);
      } else {
        app.log.error('unhandled request error', { method, path: pathname, error: e as Error, stack: (e as Error).stack });
        if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal', message: 'Internal server error.' } });
      }
    } finally {
      app.log.debug('request', {
        method,
        path: pathname,
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
        ip: ctx.ip,
      });
    }
  };
}
