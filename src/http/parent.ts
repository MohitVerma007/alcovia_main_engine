import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { lookupToken } from '../domain/tokens.js';

const tokenParam = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const limit = 30;
const windowMs = 60_000;
const requestsByIpAndRoute = new Map<string, number[]>();

function allowed(request: FastifyRequest): boolean {
  const route = request.routeOptions.url ?? 'parent-token';
  const key = `${route}:${request.ip}`;
  const now = Date.now();
  const recent = (requestsByIpAndRoute.get(key) ?? []).filter((timestamp) => now - timestamp < windowMs);
  if (recent.length >= limit) {
    requestsByIpAndRoute.set(key, recent);
    return false;
  }
  recent.push(now);
  requestsByIpAndRoute.set(key, recent);
  // Opportunistically discard stale buckets so this process-local guard stays bounded.
  if (requestsByIpAndRoute.size > 10_000) {
    for (const [bucket, times] of requestsByIpAndRoute) {
      if (times.length === 0 || now - times[times.length - 1]! >= windowMs) requestsByIpAndRoute.delete(bucket);
    }
  }
  return true;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}

async function pageData(token: string): Promise<{ state: string; studentFirstName?: string }> {
  const lookup = await lookupToken(getDb(), token);
  if (lookup.state !== 'valid' || !lookup.studentId) return { state: lookup.state };
  const [student] = await getDb()<{ firstName: string }[]>`
    SELECT split_part(name, ' ', 1) AS "firstName" FROM students WHERE id = ${lookup.studentId}
  `;
  if (!student) return { state: 'unknown' };
  return { state: 'valid', studentFirstName: student.firstName };
}

function unavailableMessage(state: string): string {
  switch (state) {
    case 'expired': return 'This onboarding link has expired. Please contact your Alcovia coordinator for a new link.';
    case 'used': return 'This onboarding link has already been used.';
    case 'revoked': return 'This onboarding link is no longer active. Please use the latest link you received.';
    default: return 'This onboarding link is not valid.';
  }
}

export function registerParentRoutes(app: FastifyInstance): void {
  app.get('/api/parent/:token', async (request, reply) => {
    if (!allowed(request)) return reply.code(429).send({ error: 'rate limit exceeded' });
    const parsed = tokenParam.safeParse(request.params);
    if (!parsed.success) return reply.code(404).send({ state: 'unknown' });
    const result = await pageData(parsed.data.token);
    if (result.state !== 'valid') return reply.code(404).send({ state: result.state });
    return reply.send(result);
  });

  app.get('/parent/:token', async (request, reply) => {
    if (!allowed(request)) return reply.code(429).type('text/html; charset=utf-8').send('<!doctype html><title>Too many requests</title><p>Too many requests. Please try again shortly.</p>');
    const parsed = tokenParam.safeParse(request.params);
    if (!parsed.success) {
      return reply.code(404).type('text/html; charset=utf-8').send('<!doctype html><title>Link unavailable</title><p>This onboarding link is not valid.</p>');
    }
    const result = await pageData(parsed.data.token);
    if (result.state !== 'valid' || !result.studentFirstName) {
      return reply.code(404).type('text/html; charset=utf-8').send(`<!doctype html><title>Link unavailable</title><main><h1>Onboarding link</h1><p>${unavailableMessage(result.state)}</p></main>`);
    }
    const firstName = escapeHtml(result.studentFirstName);
    return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${firstName}'s Alcovia onboarding</title></head>
<body><main><h1>Welcome to Alcovia, ${firstName}!</h1><p>Please complete the parent details below.</p>
<form method="post" action="/api/parent/${parsed.data.token}/submit">
<label>Parent name <input name="parent_name" autocomplete="name" required></label>
<label>Parent phone <input name="parent_phone" type="tel" autocomplete="tel" required></label>
<label>Parent email <input name="parent_email" type="email" autocomplete="email" required></label>
<label>Student phone (optional) <input name="student_phone" type="tel"></label>
<label>School or grade <input name="school_or_grade"></label>
<label>What would you like us to know? <textarea name="notes"></textarea></label>
<button type="submit">Continue</button></form></main></body></html>`);
  });
}
