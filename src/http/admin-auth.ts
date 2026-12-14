import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { getDb } from '../db/client.js';
import {
  createAdminSession, cookieValue, CSRF_COOKIE, safeCookie, safeEqual, SESSION_COOKIE,
  signAdminSession, verifyAdminSession, verifyPassword,
} from '../admin/auth.js';

declare module 'fastify' {
  interface FastifyRequest {
    adminUser: { id: string; email: string } | null;
    adminSession: ReturnType<typeof verifyAdminSession>;
    adminAuthType: 'session' | 'api_key' | null;
  }
}

const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  password: z.string().min(1).max(200),
}).strict();
const DUMMY_PASSWORD_HASH = `scrypt$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(64).toString('base64url')}`;
const LIMIT = 20;
const WINDOW_MS = 60_000;
const loginAttempts = new Map<string, number[]>();

function isProtectedPath(url: string): boolean {
  const path = url.split('?', 1)[0] ?? '';
  return path === '/admin' || path.startsWith('/admin/')
    || path.startsWith('/api/admin/') || path.startsWith('/api/worker/');
}

function isPublicLogin(url: string): boolean {
  const path = url.split('?', 1)[0] ?? '';
  return path === '/admin/login';
}

function apiKeyMatches(request: FastifyRequest): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '');
  return Boolean(match && safeEqual(match[1]!, getEnv().ADMIN_API_KEY));
}

function submittedCsrf(request: FastifyRequest): string | null {
  const header = request.headers['x-csrf-token'];
  if (typeof header === 'string') return header;
  if (typeof request.body === 'object' && request.body !== null && '_csrf' in request.body) {
    const value = (request.body as { _csrf?: unknown })._csrf;
    if (typeof value === 'string') return value;
  }
  return null;
}

function csrfMatches(request: FastifyRequest): boolean {
  const sessionCsrf = request.adminSession?.csrfToken;
  const cookieCsrf = cookieValue(request.headers.cookie, CSRF_COOKIE);
  const submitted = submittedCsrf(request);
  return Boolean(sessionCsrf && cookieCsrf && submitted
    && safeEqual(sessionCsrf, cookieCsrf) && safeEqual(sessionCsrf, submitted));
}

function redirectOrUnauthorized(request: FastifyRequest, reply: FastifyReply): void {
  const path = request.url.split('?', 1)[0] ?? '';
  if (path.startsWith('/api/')) void reply.code(401).send({ error: 'unauthorized' });
  else void reply.code(302).redirect('/admin/login');
}

export function installAdminAuth(app: FastifyInstance): void {
  app.decorateRequest('adminUser', null);
  app.decorateRequest('adminSession', null);
  app.decorateRequest('adminAuthType', null);
  app.addHook('onRequest', async (request, reply) => {
    if (!isProtectedPath(request.url) || isPublicLogin(request.url)) return;
    const path = request.url.split('?', 1)[0] ?? '';
    if (path.startsWith('/api/') && apiKeyMatches(request)) {
      request.adminAuthType = 'api_key';
      return;
    }

    const token = cookieValue(request.headers.cookie, SESSION_COOKIE);
    const session = token ? verifyAdminSession(token) : null;
    if (!session) {
      redirectOrUnauthorized(request, reply);
      return;
    }
    try {
      const [admin] = await getDb()< { id: string; email: string }[]>`
        SELECT id, email FROM admin_users WHERE id = ${session.adminId}
      `;
      if (!admin) {
        redirectOrUnauthorized(request, reply);
        return;
      }
      request.adminUser = admin;
      request.adminSession = session;
      request.adminAuthType = 'session';
    } catch (error) {
      request.log.error({ err: error }, 'Admin session lookup failed');
      await reply.code(503).send({ error: 'admin authentication unavailable' });
    }
  });
  app.addHook('preValidation', async (request, reply) => {
    const path = request.url.split('?', 1)[0] ?? '';
    if (!isProtectedPath(request.url) || request.adminAuthType !== 'session'
      || ['GET', 'HEAD', 'OPTIONS'].includes(request.method) || csrfMatches(request)) return;
    if (path.startsWith('/api/')) await reply.code(403).send({ error: 'csrf validation failed' });
    else await reply.code(403).type('text/html; charset=utf-8').send(loginPage('This form expired. Reload and try again.'));
  });
}

function loginPage(error = ''): string {
  const message = error ? `<p role="alert">${error}</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin sign in · Alcovia</title><style>body{font:16px system-ui;max-width:28rem;margin:10vh auto;padding:0 1rem;color:#17212b}label{display:block;margin:1rem 0}input{display:block;width:100%;box-sizing:border-box;padding:.65rem;margin-top:.3rem}button{padding:.65rem 1rem}p[role=alert]{color:#a12626}</style></head><body><main><h1>Alcovia admin</h1>${message}<form method="post" action="/admin/login"><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button type="submit">Sign in</button></form></main></body></html>`;
}

function rateLimitAllows(ip: string): boolean {
  const now = Date.now();
  const recent = (loginAttempts.get(ip) ?? []).filter((timestamp) => now - timestamp < WINDOW_MS);
  if (recent.length >= LIMIT) {
    loginAttempts.set(ip, recent);
    return false;
  }
  recent.push(now);
  loginAttempts.set(ip, recent);
  if (loginAttempts.size > 5_000) {
    for (const [key, times] of loginAttempts) if (!times.length || now - times.at(-1)! >= WINDOW_MS) loginAttempts.delete(key);
  }
  return true;
}

export function registerAdminAuthRoutes(app: FastifyInstance): void {
  app.get('/admin/login', async (_request, reply) => reply.type('text/html; charset=utf-8').send(loginPage()));

  app.post('/admin/login', async (request, reply) => {
    if (!rateLimitAllows(request.ip)) {
      return reply.code(429).header('retry-after', '60').type('text/html; charset=utf-8').send(loginPage('Too many sign-in attempts. Try again shortly.'));
    }
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).type('text/html; charset=utf-8').send(loginPage('Enter a valid email and password.'));
    try {
      const [admin] = await getDb()< { id: string; password_hash: string }[]>`
        SELECT id, password_hash FROM admin_users WHERE email = ${parsed.data.email}
      `;
      const validPassword = await verifyPassword(parsed.data.password, admin?.password_hash ?? DUMMY_PASSWORD_HASH);
      if (!admin || !validPassword) return reply.code(401).type('text/html; charset=utf-8').send(loginPage('Email or password is incorrect.'));

      const session = createAdminSession(admin.id);
      return reply
        .header('set-cookie', [
          safeCookie(SESSION_COOKIE, signAdminSession(session), 12 * 60 * 60, { httpOnly: true }),
          safeCookie(CSRF_COOKIE, session.csrfToken, 12 * 60 * 60, { httpOnly: false }),
        ])
        .code(303).redirect('/admin');
    } catch (error) {
      request.log.error({ err: error }, 'Admin login failed');
      return reply.code(503).type('text/html; charset=utf-8').send(loginPage('Sign-in is temporarily unavailable.'));
    }
  });

  app.post('/admin/logout', async (_request, reply) => {
    return reply.header('set-cookie', [
      safeCookie(SESSION_COOKIE, '', 0, { httpOnly: true }),
      safeCookie(CSRF_COOKIE, '', 0, { httpOnly: false }),
    ]).code(303).redirect('/admin/login');
  });
}
