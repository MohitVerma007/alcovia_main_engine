import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getDb, withTx } from '../db/client.js';
import { submitParentFormTx } from '../domain/parent-form.js';
import { lookupToken } from '../domain/tokens.js';
import { normalizePhone } from '../lib/validate.js';

const tokenParam = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const limit = 30;
const windowMs = 60_000;
const requestsByIpAndRoute = new Map<string, number[]>();

const phoneSchema = z.string().trim().transform((value, context) => {
  try {
    return normalizePhone(value);
  } catch (error) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: error instanceof Error ? error.message : 'Invalid phone number' });
    return z.NEVER;
  }
});
const optionalPhoneSchema = z.preprocess((value) => value === '' || value === undefined ? undefined : value, phoneSchema.optional());
const parentFormSchema = z.object({
  parent_name: z.string().trim().min(1).max(200),
  parent_phone: phoneSchema,
  parent_email: z.string().trim().email().transform((email) => email.toLowerCase()),
  student_phone: optionalPhoneSchema,
  data: z.record(z.string(), z.unknown()).default({}),
  school_or_grade: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(5000).optional(),
}).strict().transform((body) => ({
  parentName: body.parent_name,
  parentPhone: body.parent_phone,
  parentEmail: body.parent_email,
  ...(body.student_phone ? { studentPhone: body.student_phone } : {}),
  data: {
    ...body.data,
    ...(body.school_or_grade ? { school_or_grade: body.school_or_grade } : {}),
    ...(body.notes ? { notes: body.notes } : {}),
  },
}));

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

function formResultPage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1><p>${message}</p></main></body></html>`;
}

export function registerParentRoutes(app: FastifyInstance): void {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    const values = Object.fromEntries(new URLSearchParams(raw).entries());
    done(null, values);
  });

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

  app.post('/api/parent/:token/submit', async (request, reply) => {
    if (!allowed(request)) {
      const isHtml = request.headers['content-type']?.startsWith('application/x-www-form-urlencoded');
      return isHtml
        ? reply.code(429).type('text/html; charset=utf-8').send(formResultPage('Please wait', 'Too many submissions. Try again shortly.'))
        : reply.code(429).send({ error: 'rate limit exceeded' });
    }
    const params = tokenParam.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ state: 'unknown' });
    const parsed = parentFormSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid parent form', issues: parsed.error.issues });

    try {
      const result = await withTx((tx) => submitParentFormTx(tx, params.data.token, parsed.data));
      if (result === 'not_found') return reply.code(404).send({ state: 'unknown' });
      if (result === 'gone') return reply.code(410).send({ state: 'unavailable' });
      if (result === 'conflict') return reply.code(409).send({ state: 'conflict' });

      const isHtml = request.headers['content-type']?.startsWith('application/x-www-form-urlencoded')
        || request.headers.accept?.includes('text/html');
      if (isHtml) {
        const message = result === 'submitted'
          ? 'Thank you. We received your details and will help you get started with Alcovia.'
          : 'Thank you. This onboarding form has already been received.';
        return reply.code(result === 'submitted' ? 201 : 200)
          .type('text/html; charset=utf-8')
          .send(formResultPage('Thank you', message));
      }
      return reply.code(result === 'submitted' ? 201 : 200).send({ status: result });
    } catch (error) {
      request.log.error({ err: error }, 'Parent form submission failed');
      return reply.code(500).send({ error: 'parent form submission failed' });
    }
  });
}
